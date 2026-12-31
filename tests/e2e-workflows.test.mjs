import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskExecutor } from "../apps/ctrl/dist/agent-loop.js";
import { CapabilityRegistry } from "../apps/ctrl/dist/capabilities.js";
import { loadConfig } from "../apps/ctrl/dist/config.js";
import { ConnectorGateway } from "../apps/ctrl/dist/connectors/index.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { DagPlanner } from "../apps/ctrl/dist/planner.js";
import { PolicyAndBriefingService } from "../apps/ctrl/dist/policy.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";
import { TaskVerifier } from "../apps/ctrl/dist/verifier.js";
import { WorkerClient } from "../apps/ctrl/dist/worker-client.js";

async function waitForWorker(url, key) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${url}/health`, { headers: { "X-Nightshift-Key": key } });
      if (res.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Worker failed to boot in time");
}

test("End-to-end Nightshift engine executes 3 distinct workflows, checkpoint rollback, shared memory, and staged approvals", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-e2e-"));
  const workerPort = 18081;
  const workerKey = "test-worker-key";
  const workerUrl = `http://127.0.0.1:${workerPort}`;

  const workerProc = spawn("node", ["apps/worker/dist/index.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WORKER_PORT: String(workerPort),
      NIGHTSHIFT_WORKER_KEY: workerKey,
      WORKER_ROOT: path.join(tmpDir, "work"),
      WORKER_CHECKPOINTS_DIR: path.join(tmpDir, "checkpoints"),
    },
    stdio: "pipe",
  });

  const prevDataDir = process.env.NIGHTSHIFT_DATA_DIR;
  try {
    await waitForWorker(workerUrl, workerKey);

    process.env.NIGHTSHIFT_DATA_DIR = path.join(tmpDir, "data");
    const cfg = loadConfig(process.cwd());
    const db = new NightshiftDB(path.join(tmpDir, "nightshift.db"));
    const capabilities = new CapabilityRegistry(path.join(process.cwd(), "capabilities"));
    const connectors = new ConnectorGateway({
      ...cfg.connectors,
      openrouterGatewayUrl: "",
      openrouterApiKey: "",
      githubGatewayUrl: "",
      githubToken: "",
      searchGatewayUrl: "",
      tavilyApiKey: "",
    });
    const worker = new WorkerClient(workerUrl, workerKey);
    const planner = new DagPlanner(connectors);
    const executor = new TaskExecutor(db, worker, connectors);
    const verifier = new TaskVerifier(worker, connectors, async () => ({ ok: true, status: 200 }));
    const scheduler = new JobScheduler(db, capabilities, planner, executor, verifier, worker);
    const policy = new PolicyAndBriefingService(db, connectors);

    // 1. Security Drill: verify zero secrets in worker env & checkpoint restore works
    const drill = await worker.runSecurityDrill();
    assert.equal(drill.ok, true);
    assert.equal(drill.checks.zeroSecretsInWorkerEnv, true);
    assert.equal(drill.checks.pathTraversalBlocked, true);
    assert.equal(drill.checks.rollbackVerified, true);

    // 2. Workflow 1: Engineering with intentional first-attempt failure -> Checkpoint Rollback -> Recovery!
    const eng = scheduler.createAndDispatchJob(
      {
        title: "Fix retry backoff exhaustion bug",
        objective: "Fix off-by-one retry bug, pass all unit tests, and stage a Draft PR.",
        domainHint: "engineering",
        simulateFailureOnce: true,
      },
      true,
    );
    const engJob = await eng.donePromise;
    assert.equal(engJob.status, "COMPLETED");

    const engEvents = db.listEventsForJob(engJob.id);
    assert.ok(
      engEvents.some((e) => e.type === "checkpoint.restored"),
      "Expected automatic Sprite checkpoint restore after first-attempt test failure",
    );
    const engActions = db.listStagedActions(engJob.id);
    assert.equal(engActions.length, 1);
    assert.equal(engActions[0].connector, "github");

    // 3. Workflow 2: Deep Research with parallel fan-out -> fan-in synthesis -> Shared Memory
    const res = scheduler.createAndDispatchJob(
      {
        title: "Cloud Agent Sandbox Benchmark 2026",
        objective: "Research and compare cloud agent sandbox platforms on architecture, checkpoints, and pricing.",
        domainHint: "research",
      },
      true,
    );
    const resJob = await res.donePromise;
    assert.equal(resJob.status, "COMPLETED");
    const resEvents = db.listEventsForJob(resJob.id);
    assert.ok(
      resEvents.some((e) => e.type === "dag.parallel_batch"),
      "Expected parallel fan-out batch execution in research DAG",
    );

    // Verify Shared Memory was populated by Engineering + Research jobs
    const memories = db.searchMemories("Fly.io Sprites retry");
    assert.ok(memories.length >= 2, `Expected >=2 shared memories, got ${memories.length}`);

    // 4. Workflow 3: Content Creation pulling Shared Memory -> Blog + Social Thread
    const content = scheduler.createAndDispatchJob(
      {
        title: "Nightshift Launch Pack",
        objective: "Write a launch blog post, and 5-post X thread.",
        domainHint: "content",
      },
      true,
    );
    const contentJob = await content.donePromise;
    assert.equal(contentJob.status, "COMPLETED");

    // 5. Morning Briefing & 1-click StagedAction Approval
    const briefing = policy.buildMorningBriefing();
    assert.equal(briefing.headline.completedJobs, 3);
    assert.equal(briefing.headline.pendingReviewJobs, 3);
    assert.equal(briefing.headline.acceptedJobs, 0);
    assert.equal(briefing.headline.pendingDecisions, 1); // Draft PR

    const approvedPr = await policy.decideStagedAction(engActions[0].id, "approve");
    assert.equal(approvedPr.action.status, "SIMULATED");

    const briefingAfter = policy.buildMorningBriefing();
    assert.equal(briefingAfter.headline.pendingDecisions, 0);

    db.close();
  } finally {
    if (prevDataDir === undefined) delete process.env.NIGHTSHIFT_DATA_DIR;
    else process.env.NIGHTSHIFT_DATA_DIR = prevDataDir;
    workerProc.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
