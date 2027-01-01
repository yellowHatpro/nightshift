import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskExecutor } from "../apps/ctrl/dist/agent-loop.js";
import { createApiApp } from "../apps/ctrl/dist/api.js";
import { buildBoard } from "../apps/ctrl/dist/board.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { buildReport } from "../apps/ctrl/dist/report.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";
import { CheckpointManager } from "../apps/worker/dist/checkpoint.js";
import { boardColumn, isEndpointAllowed, selectNextJob } from "../packages/core/dist/index.js";

const capability = { id: "any" };
const later = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until the check is true. Fails after 5 seconds, so a broken test cannot hang. */
async function until(check) {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return;
    await later(5);
  }
  assert.fail(`Timed out: ${check}`);
}

/** A scheduler with a fake worker. `run` receives each step and can delay or fail it. */
function setup({ steps = 1, maxParallel = 3, run = async () => {}, riskLevel = "READ_ONLY", worker } = {}) {
  const db = new NightshiftDB(":memory:");
  const planner = {
    planJob: async () => ({
      mode: "test",
      costUsd: 0,
      plan: {
        rationale: "test",
        tasks: Array.from({ length: steps }, (_, i) => ({
          key: `s${i}`,
          title: `Step ${i}`,
          instructions: "test",
          dependsOn: i ? [`s${i - 1}`] : [],
          capabilityId: "any",
          runtime: "openrouter_loop",
          connectorScopes: [],
          riskLevel,
          verifiers: [],
        })),
      },
    }),
  };
  const executor = {
    execute: async (ctx) => {
      await run(ctx);
      return { summary: "ok", costUsd: 0, artifacts: [] };
    },
  };
  let n = 0;
  const verifier = {
    verify: async (job, task, attempt) => ({
      id: `v${(n += 1)}`,
      jobId: job.id,
      taskId: task.id,
      attempt,
      passed: true,
      deterministicChecks: [],
      createdAt: new Date().toISOString(),
    }),
  };
  worker ??= { health: async () => ({ mode: "local", zeroProviderKeysInEnv: true }) };
  const capabilities = { list: () => [capability], get: () => capability };
  const scheduler = new JobScheduler(db, capabilities, planner, executor, verifier, worker, maxParallel);
  const add = (title, extra = {}) => scheduler.createAndDispatchJob({ title, objective: "Test objective", ...extra });
  return { db, scheduler, add };
}

const action = (over = {}) => ({
  connector: "github",
  method: "POST",
  endpoint: "/repos/acme/app/pulls",
  payloadPreview: { draft: true },
  status: "PENDING_APPROVAL",
  ...over,
});

test("board column follows how easy an action is to undo", () => {
  const job = { status: "COMPLETED", choices: [] };
  assert.equal(boardColumn(job, []), "done");
  assert.equal(boardColumn(job, [action()]), "done");
  assert.equal(boardColumn(job, [action({ payloadPreview: {} })]), "needs_you");
  assert.equal(boardColumn(job, [action({ connector: "other", endpoint: "/messages" })]), "needs_you");
  assert.equal(boardColumn(job, [action({ endpoint: "/repos/acme/app/pulls/1/merge" })]), "needs_you");
  assert.equal(boardColumn({ ...job, choices: [{ review: "open" }] }, []), "attention");
  assert.equal(boardColumn({ ...job, choices: [{ review: "kept" }] }, []), "done");
  assert.equal(boardColumn({ status: "FAILED", choices: [] }, []), "attention");
  assert.equal(boardColumn({ status: "NEEDS_MORE_TIME", choices: [] }, []), "more_time");
});

test("selection uses priority, keeps a place for short jobs, and lets old jobs move up", () => {
  const now = Date.parse("2026-01-01T06:00:00Z");
  const job = (id, priority, minutes, waitedHours = 0) => ({
    id,
    priority,
    createdAt: "2026-01-01T00:00:00Z",
    queuedAt: new Date(now - waitedHours * 3_600_000).toISOString(),
    constraints: { maxDurationSec: minutes * 60 },
  });
  assert.equal(selectNextJob([job("a", "low", 10), job("b", "high", 10)], [], 3, now).id, "b");
  const long = [job("x", "high", 120), job("y", "high", 120)];
  assert.equal(selectNextJob([job("z", "high", 120)], long, 3, now), null);
  assert.equal(selectNextJob([job("z", "high", 120), job("s", "low", 10)], long, 3, now).id, "s");
  assert.equal(selectNextJob([job("old", "low", 10, 3), job("new", "high", 10)], [], 3, now).id, "old");
  assert.equal(selectNextJob([job("a", "high", 10)], [...long, job("s", "low", 10)], 3, now), null);
});

test("held jobs wait for the night, then run in priority order", async () => {
  const order = [];
  const { db, scheduler, add } = setup({ maxParallel: 1, run: async ({ job }) => void order.push(job.title) });
  add("low", { hold: true, priority: "low" });
  add("high", { hold: true, priority: "high" });
  await later(20);
  assert.deepEqual(order, []);
  assert.equal(buildBoard(db).ready, 2);
  assert.equal(scheduler.startNight().length, 2);
  await until(() => buildBoard(db).counts.done >= 2);
  assert.deepEqual(order, ["high", "low"]);
});

test("a job at its time limit moves aside and continues from its last finished step", async () => {
  const ran = [];
  let slow = true;
  const { db, scheduler, add } = setup({
    steps: 2,
    run: async ({ task }) => {
      ran.push(task.title);
      if (slow) await later(1100);
    },
  });
  const { job, donePromise } = add("slow", { constraints: { maxDurationSec: 1 } });
  assert.equal((await donePromise).status, "NEEDS_MORE_TIME");
  assert.equal(buildBoard(db).cards[0].column, "more_time");
  slow = false;
  scheduler.continueJob(job.id);
  await until(() => db.getJob(job.id).status === "COMPLETED");
  assert.deepEqual(ran, ["Step 0", "Step 1"]);
});

test("a cancelled job stays cancelled and gives its place to the next job", async () => {
  const { db, scheduler, add } = setup({ maxParallel: 1, steps: 2, run: () => later(30) });
  const first = add("first");
  const second = add("second");
  const third = add("third");
  await later(10);
  scheduler.cancelJob(first.job.id);
  scheduler.cancelJob(second.job.id);
  await Promise.all([first.donePromise, second.donePromise, third.donePromise]);
  assert.deepEqual(
    [first, second, third].map((x) => db.getJob(x.job.id).status),
    ["CANCELLED", "CANCELLED", "COMPLETED"],
  );
});

test("work continues after a restart", async () => {
  const { db, scheduler, add } = setup();
  const { job } = add("interrupted", { hold: true });
  db.updateJob(job.id, { status: "RUNNING" });
  scheduler.recoverInterruptedJobs();
  await until(() => db.getJob(job.id).status === "COMPLETED");
  assert.ok(db.listEventsForJob(job.id).some((e) => e.type === "job.recovered"));
});

test("endpoint rules see the normal path", () => {
  const allow = ["/repos/*/pulls", "/repos/*/issues*", "/repos/*/contents/*"];
  const block = ["/repos/*/pulls/*/merge"];
  const ok = (p) => isEndpointAllowed("GET", p, allow, block).allowed;
  assert.equal(ok("/repos/acme/app/issues?state=open"), true);
  assert.equal(ok("/repos/acme/app/contents/README.md"), true);
  assert.equal(ok("/repos/acme/app/issues/../pulls/1/merge?x=1"), false);
  assert.equal(ok("/repos/acme/app/issues/%2e%2e/pulls/1/merge"), false);
  assert.equal(ok("/repos/acme/app/pulls/1/merge?x=1"), false);
});

test("the API needs the password on a Sprite and refuses other websites", async () => {
  const { db, scheduler, add } = setup();
  const make = (over) =>
    createApiApp({
      broker: { repositories: () => [], onGitHub: () => [], agents: () => [], liveOf: () => undefined },
      repositoryJobs: { whyWaits: () => undefined },
      config: { password: "a-long-test-password", webhookSecret: "", webDistDir: "/nope", maxParallel: 3, ...over },
      db,
      scheduler,
      connectors: { statusSummary: () => [] },
    });
  const { job } = add("choice", { hold: true });
  const call = (app, path, method = "GET", headers = {}, body) =>
    app.request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...headers }, body });
  const auth = { authorization: "Bearer a-long-test-password" };

  const sprite = make({ publicDemo: false, publicView: false });
  assert.equal((await call(sprite, "/api/live")).status, 200);
  assert.equal((await call(sprite, "/api/board")).status, 401);
  assert.equal((await call(sprite, "/api/board", "GET", auth)).status, 200);
  assert.equal((await call(sprite, "/api/drill/security", "POST")).status, 401);
  assert.equal((await call(sprite, "/api/demo/run-nightshift-batch", "POST")).status, 401);
  assert.equal((await call(sprite, "/api/webhooks/github", "POST", {}, "{}")).status, 401);

  const board = await call(sprite, "/api/board", "GET", auth);
  assert.match(board.headers.get("content-security-policy"), /default-src 'self'/);

  // Many wrong passwords block the client for a short time, also with the correct password.
  const guarded = make({ publicDemo: false, publicView: false });
  const wrong = { authorization: "Bearer wrong-password-123" };
  for (let i = 0; i < 10; i += 1) assert.equal((await call(guarded, "/api/board", "GET", wrong)).status, 401);
  assert.equal((await call(guarded, "/api/board", "GET", auth)).status, 429);

  const shared = make({ publicDemo: false, publicView: true });
  assert.equal((await call(shared, "/api/board")).status, 200);
  assert.equal((await call(shared, "/api/night/start", "POST")).status, 401);

  // A viewer without the password does not get the words of the user.
  db.updateJob(job.id, { context: "A private message" });
  db.saveRules("", "- A private rule");
  db.insertJobFeedback({ id: "fb_1", jobId: job.id, revision: 1, decision: "request_changes", comment: "Private words", addedCriteria: [], createdAt: new Date().toISOString() });
  for (const type of ["plan.requested", "job.accepted", "user.message", "agent.says"]) db.appendEvent({ jobId: job.id, level: "info", type, message: "Private words" });
  db.insertMemory({ id: "mem_1", namespace: "app", title: "Private words", content: "Private words", sourceJobId: job.id, tags: [], scope: "task", category: "preference", sourceAgent: "You", confidence: 1, createdAt: new Date().toISOString() });
  const read = async (path, headers) => (await call(shared, path, "GET", headers)).json();
  assert.equal((await read("/api/jobs")).jobs.find((j) => j.id === job.id).context, undefined);
  assert.equal((await read("/api/jobs", auth)).jobs.find((j) => j.id === job.id).context, "A private message");
  for (const path of [`/api/jobs/${job.id}`, "/api/memories"]) {
    assert.doesNotMatch(JSON.stringify(await read(path)), /Private words/);
    assert.match(JSON.stringify(await read(path, auth)), /Private words/);
  }
  assert.deepEqual(await read("/api/rules"), { rules: "", hidden: true });
  assert.equal((await read("/api/rules", auth)).rules, "- A private rule");
  // An open page cannot test many passwords. One old password in the browser does not block the user.
  for (let i = 0; i < 20; i += 1) await read("/api/rules", wrong);
  assert.equal((await read("/api/rules", auth)).hidden, false);
  for (let i = 0; i < 12; i += 1) await read("/api/rules", { authorization: `Bearer guess-number-${i}` });
  assert.equal((await read("/api/rules", auth)).hidden, true);

  const local = make({ publicDemo: true, publicView: true });
  assert.equal((await call(local, "/api/night/start", "POST", { origin: "https://example.com" })).status, 403);
  assert.equal((await call(local, "/api/board", "GET", { host: "example.com" })).status, 403);

  // Reviewing a choice moves the job to Done, or adds a follow-up task
  db.updateJob(job.id, {
    status: "COMPLETED",
    choices: [{ id: "c1", question: "Limit?", chosen: "100", alternatives: [], review: "open", createdAt: "" }],
  });
  const review = (body) => call(local, `/api/jobs/${job.id}/choices/c1`, "POST", {}, JSON.stringify(body));
  assert.equal((await review({ decision: "change" })).status, 400);
  assert.equal((await review({ decision: "change", instead: "Use 50" })).status, 200);
  assert.equal((await review({ decision: "keep" })).status, 409);
  const after = buildBoard(db);
  assert.equal(after.cards.find((c) => c.id === job.id).column, "done");
  assert.equal(after.cards.find((c) => c.title === "Change: choice").column, "tonight");
});

test("approving a plan while the worker is offline fails the job, not the process", async () => {
  const { db, scheduler, add } = setup();
  const { job } = add("plan", { constraints: { approvalMode: "approve_plan" } });
  await until(() => db.getJob(job.id).status === "AWAITING_PLAN_APPROVAL");
  assert.equal(buildBoard(db).cards[0].column, "needs_you");
  scheduler.worker.health = async () => {
    throw new Error("offline");
  };
  await scheduler.approvePlanAndResume(job.id);
  assert.equal(buildBoard(db).cards[0].column, "attention");
});

test("an agent cannot write to a connector directly, and its choices reach the board", async () => {
  const { db, add } = setup();
  const { job } = add("agent", { hold: true });
  const replies = [
    { tool: "connector_call", connector: "github", method: "POST", endpoint: "/repos/acme/app/issues", payload: {} },
    { tool: "connector_call", connector: "github", method: "GET", endpoint: "/repos/acme/app/issues" },
    { tool: "record_choice", question: "Which name?", chosen: "limit", alternatives: ["cap"] },
    { tool: "finish", summary: "done" },
  ];
  const sent = [];
  const connectors = {
    statusSummary: () => [{ connector: "openrouter", mode: "direct_token" }],
    chatCompletion: async () => ({ content: JSON.stringify(replies.shift()), estimatedCostUsd: 0 }),
    callConnector: async (connector, method) => {
      sent.push(`${connector} ${method}`);
      return { ok: true, status: 200, data: [], mode: "direct_token" };
    },
  };
  const task = { id: "t1", title: "Step", instructions: "test", dependsOn: [], runtime: "openrouter_loop", verifiers: [] };
  const worker = { listFiles: async () => ({ files: [] }), readFile: async () => ({ content: "" }) };
  await new TaskExecutor(db, worker, connectors).execute({
    job,
    task,
    capability: { id: "any", name: "Any", systemPrompt: "test", tools: [] },
    attempt: 1,
    upstreamTasks: [],
    upstreamArtifacts: [],
    memories: [],
  });
  assert.deepEqual(sent, ["github GET"]);
  assert.equal(db.getJob(job.id).choices[0].chosen, "limit");
});

test("a rollback of one task keeps the work of the other tasks", async () => {
  const folders = new Map();
  const saved = new Map();
  const restores = [];
  const worker = {
    health: async () => ({ mode: "local", zeroProviderKeysInEnv: true }),
    createCheckpoint: async (label, jobId) => {
      if (jobId) saved.set(jobId, folders.get(jobId));
      return { checkpointId: label, mode: "local", durationMs: 0 };
    },
    restoreCheckpoint: async (id, jobId) => {
      restores.push(jobId ?? "whole worker");
      if (jobId) folders.set(jobId, saved.get(jobId));
      else folders.clear();
      return { restored: id, waitMs: 0 };
    },
  };
  let bothStarted;
  const both = new Promise((r) => (bothStarted = r));
  const { db, scheduler, add } = setup({
    riskLevel: "WORKSPACE_WRITE",
    worker,
    run: async ({ job, attempt }) => {
      folders.set(job.id, `work of attempt ${attempt}`);
      if (folders.size === 2) bothStarted();
      if (job.title === "Alone") {
        if (attempt === 1) throw new Error("first attempt fails");
        return;
      }
      await both;
      if (job.title === "Fails once" && attempt === 1) throw new Error("first attempt fails");
      await later(20);
      assert.equal(folders.get(job.id), `work of attempt ${attempt}`, "another task erased this work");
    },
  });

  const { job: failing } = add("Fails once");
  const { job: steady } = add("Steady");
  await until(() => [failing, steady].every((j) => db.getJob(j.id).status === "COMPLETED"));
  assert.deepEqual(restores, [failing.id]);

  const { job: alone } = add("Alone");
  await until(() => db.getJob(alone.id).status === "COMPLETED");
  assert.deepEqual(restores, [failing.id, "whole worker"]);
  scheduler.stopCronLoop();
});

test("the worker puts back one job folder and keeps the others", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-cp-"));
  const [a, b] = ["a", "b"].map((id) => path.join(dir, "work", "jobs", id));
  const write = (job, name, text) => (fs.mkdirSync(job, { recursive: true }), fs.writeFileSync(path.join(job, name), text));
  const manager = new CheckpointManager(path.join(dir, "work"), path.join(dir, "saved"));
  write(a, "x.txt", "before");
  manager.saveJob(a);
  write(a, "x.txt", "after");
  write(a, "new.txt", "after");
  write(b, "x.txt", "work of b");
  manager.restoreJob(a);
  assert.deepEqual(fs.readdirSync(a), ["x.txt"]);
  assert.equal(fs.readFileSync(path.join(a, "x.txt"), "utf8"), "before");
  assert.equal(fs.readFileSync(path.join(b, "x.txt"), "utf8"), "work of b");
  assert.throws(() => manager.restoreJob(b), /no saved folder/);
});

test("the user can order the waiting jobs, and a job takes the priority of its new place", async () => {
  const order = [];
  const { db, scheduler, add } = setup({ maxParallel: 1, run: async ({ job }) => void order.push(job.title) });
  const [a, b, c, low] = ["a", "b", "c", "low"].map((t) => add(t, { hold: true, priority: t === "low" ? "low" : "normal" }).job.id);
  const titles = () => buildBoard(db).cards.map((x) => x.title);
  scheduler.moveJob(c, "tonight", a);
  assert.deepEqual(titles(), ["c", "a", "b", "low"]);
  scheduler.moveJob(low, "tonight", a);
  assert.deepEqual(titles(), ["c", "low", "a", "b"]);
  assert.equal(db.getJob(low).priority, "normal");
  scheduler.moveJob(c, "tonight");
  assert.deepEqual(titles(), ["low", "a", "b", "c"]);
  assert.equal(db.getJob(b).priority, "normal");
  scheduler.startNight();
  await until(() => order.length === 4);
  assert.deepEqual(order, ["low", "a", "b", "c"]);
});

test("a job moves to Working and back, and keeps its finished steps", async () => {
  const ran = [];
  const { db, scheduler, add } = setup({
    maxParallel: 1,
    steps: 2,
    run: async ({ job, task }) => {
      ran.push(`${job.title} ${task.title}`);
      await later(40);
    },
  });
  const one = add("one", { hold: true }).job.id;
  const two = add("two", { hold: true, priority: "high" }).job.id;
  const three = add("three", { hold: true }).job.id;
  assert.equal(scheduler.moveJob(one, "working").message, undefined);
  assert.match(scheduler.moveJob(two, "working").message, /places are in use/);
  scheduler.moveJob(three, "working", two);
  // The jobs stay in Working and start in the order of the cards.
  assert.equal(buildBoard(db).counts.working, 2 + buildBoard(db).cards.filter((c) => c.id === one && c.column === "working").length);
  await until(() => ran.length === 1);
  scheduler.moveJob(one, "tonight");
  assert.equal(buildBoard(db).cards.find((c) => c.id === one).column, "tonight");
  await until(() => db.getJob(three).status === "COMPLETED" && db.getJob(two).status === "COMPLETED");
  assert.equal(db.getJob(one).status, "READY");
  scheduler.moveJob(one, "working");
  await until(() => db.getJob(one).status === "COMPLETED");
  assert.deepEqual(ran, ["one Step 0", "three Step 0", "three Step 1", "two Step 0", "two Step 1", "one Step 1"]);
});

test("a job that stops during planning asks for approval of its plan again", async () => {
  const { db, scheduler, add } = setup();
  const { job } = add("plan", { constraints: { approvalMode: "approve_plan" } });
  scheduler.moveJob(job.id, "tonight");
  await later(30);
  assert.equal(db.getJob(job.id).status, "READY");
  scheduler.moveJob(job.id, "working");
  await until(() => db.getJob(job.id).status === "AWAITING_PLAN_APPROVAL");
});

const COLUMNS = ["tonight", "working", "more_time", "attention", "needs_you", "done"];
const columnOf = (db, id) => buildBoard(db).cards.find((c) => c.id === id).column;

test("every card can go to every column, and stays there", async () => {
  const { db, scheduler, add } = setup({ run: () => later(400) });
  const ready = () => add("ready", { hold: true }).job.id;
  const running = async () => {
    const { job } = add("running");
    await until(() => db.getJob(job.id).status === "RUNNING");
    return job.id;
  };
  const failed = () => {
    const id = ready();
    db.updateJob(id, { status: "FAILED", error: "broken" });
    return id;
  };
  for (const make of [ready, running, failed]) {
    for (const to of COLUMNS) {
      const id = await make();
      scheduler.moveJob(id, to);
      await later(20);
      assert.equal(columnOf(db, id), to, `${make.name} to ${to}`);
      if (to !== "working") {
        await later(make === running ? 450 : 0);
        assert.equal(columnOf(db, id), to, `${make.name} stays in ${to}`);
      }
      scheduler.cancelJob(id);
    }
  }
});

test("a held card shows who marked it done, does not start with the night, and can continue", async () => {
  const { db, scheduler, add } = setup();
  const { id } = add("work", { hold: true }).job;
  scheduler.moveJob(id, "done");
  const card = buildBoard(db).cards[0];
  assert.equal(card.note, "Marked done by you.");
  assert.equal(scheduler.startNight().length, 0);
  scheduler.moveJob(id, "needs_you");
  assert.equal(columnOf(db, id), "needs_you");
  scheduler.moveJob(id, "working");
  await until(() => db.getJob(id).status === "COMPLETED");
  assert.equal(columnOf(db, id), "done");
  assert.equal(buildBoard(db).cards[0].note, db.getJob(id).summary);
});

test("the user can order the cards in every column", () => {
  const { db, scheduler, add } = setup();
  const [a, b, c] = ["a", "b", "c"].map((t) => add(t, { hold: true }).job.id);
  for (const column of COLUMNS.filter((x) => x !== "working")) {
    for (const id of [a, b, c]) scheduler.moveJob(id, column);
    scheduler.moveJob(c, column, a);
    assert.deepEqual(buildBoard(db).cards.map((x) => x.title), ["c", "a", "b"], column);
  }
});

test("a completed job runs again, and a drop never approves an action", async () => {
  let runs = 0;
  const { db, scheduler, add } = setup({ run: async () => void (runs += 1) });
  const { job, donePromise } = add("work");
  await donePromise;
  const choice = { id: "c1", question: "Q", chosen: "A", alternatives: [], review: "open", createdAt: new Date().toISOString() };
  db.updateJob(job.id, { choices: [choice] });
  scheduler.moveJob(job.id, "done");
  assert.equal(db.getJob(job.id).choices[0].review, "kept");

  const task = db.listTasksForJob(job.id)[0];
  db.insertStagedAction({ ...action(), id: "s1", jobId: job.id, taskId: task.id, title: "T", description: "D", method: "PUT", status: "PENDING_APPROVAL", createdAt: new Date().toISOString() });
  assert.equal(columnOf(db, job.id), "needs_you");
  scheduler.moveJob(job.id, "done");
  assert.equal(columnOf(db, job.id), "done");
  assert.equal(db.listStagedActions(job.id)[0].status, "PENDING_APPROVAL");

  assert.match(scheduler.moveJob(job.id, "working").message, /runs again/);
  await until(() => runs === 2 && db.getJob(job.id).status === "COMPLETED");
  assert.equal(db.listStagedActions(job.id)[0].status, "REJECTED");
  assert.ok(db.getJob(job.id).startedAt);
  assert.equal(buildBoard(db).cards.length, 1);
});

test("verification sets PENDING_REVIEW separately from human ACCEPTED, and request_changes preserves job identity across shifts", async () => {
  const seenContexts = [];
  const { db, scheduler, add } = setup({
    run: async ({ job }) => {
      seenContexts.push(job.context ?? "");
      const task = db.listTasksForJob(job.id)[0];
      db.insertArtifact({
        id: `art_rev_${job.revision}`,
        jobId: job.id,
        taskId: task.id,
        kind: "markdown",
        name: `rev-${job.revision}.md`,
        pathOrUri: `rev-${job.revision}.md`,
        summary: `Output for rev ${job.revision}`,
        createdAt: new Date().toISOString(),
      });
    },
  });

  // Night 1: execution completes and passes verification -> PENDING_REVIEW (NOT auto-ACCEPTED)
  const { job, donePromise } = add("Multi-night task", {
    context: "Original context",
    acceptanceCriteria: ["Passes smoke tests"],
  });
  await donePromise;

  const afterNight1 = db.getJob(job.id);
  assert.equal(afterNight1.status, "COMPLETED");
  assert.equal(afterNight1.acceptance, "PENDING_REVIEW");
  assert.equal(afterNight1.revision, 1);
  assert.equal(buildBoard(db).cards[0].acceptance, "PENDING_REVIEW");

  // Empty change request must be rejected
  assert.throws(
    () => scheduler.reviewJob(job.id, { decision: "request_changes", comment: "   ", hold: true }),
    /Describe the changes/,
  );

  // Day 2: user requests changes + adds new requirement -> same job.id, rev 2, prior artifacts kept, back in Tonight
  const { job: revised, feedback: fb1 } = scheduler.reviewJob(job.id, {
    decision: "request_changes",
    comment: "Handle empty input gracefully",
    addedCriteria: ["Add unit test for empty input"],
    hold: true,
  });
  assert.equal(revised.id, job.id);
  assert.equal(revised.status, "READY");
  assert.equal(revised.acceptance, "CHANGES_REQUESTED");
  assert.equal(revised.revision, 2);
  assert.equal(columnOf(db, job.id), "tonight");
  assert.deepEqual(revised.acceptanceCriteria, ["Passes smoke tests", "Add unit test for empty input"]);
  assert.match(revised.context, /Revision 2 feedback/);
  assert.equal(fb1.revision, 1);
  assert.equal(db.listArtifactsForJob(job.id).length, 1, "prior iteration artifact is preserved");

  // Night 2: shift runs rev 2 with accumulated context -> returns to PENDING_REVIEW
  scheduler.startNight();
  await until(() => db.getJob(job.id).status === "COMPLETED");
  assert.equal(db.getJob(job.id).acceptance, "PENDING_REVIEW");
  assert.equal(db.getJob(job.id).revision, 2);
  assert.equal(db.listArtifactsForJob(job.id).length, 2, "both rev 1 and rev 2 artifacts preserved");
  assert.match(seenContexts[1], /Handle empty input gracefully/);

  // Day 3: user explicitly accepts rev 2 -> ACCEPTED
  const { job: accepted, feedback: fb2 } = scheduler.reviewJob(job.id, {
    decision: "accept",
    comment: "Looks great",
    hold: true,
  });
  assert.equal(accepted.acceptance, "ACCEPTED");
  assert.equal(accepted.revision, 2);
  assert.equal(fb2.decision, "accept");
  assert.equal(db.listJobFeedback(job.id).length, 2);
  assert.equal(buildBoard(db).cards[0].acceptance, "ACCEPTED");
});

test("the report counts only what is true for each task", () => {
  const { db, scheduler } = setup();
  const at = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const has = (title, patch, extra = {}, links = {}) => {
    const { job } = scheduler.createAndDispatchJob({ title, objective: "Test objective", hold: true, ...extra }, links);
    db.updateJob(job.id, patch);
    return job.id;
  };
  const code = { repository: { name: "app" } };
  has("Research", { status: "COMPLETED", startedAt: at(2), completedAt: at(1) });
  has("Later", { status: "READY", startedAt: at(2), completedAt: at(1), summary: "Old words" }, code);
  const old = has("Old task", { status: "COMPLETED", startedAt: at(70), completedAt: at(1) }, code);
  db.appendEvent({ jobId: old, level: "info", type: "task.started", message: "The agent starts attempt 1 of 2." });
  // The goal waits for its parts, so the parts are the result.
  const goal = has("Goal", { startedAt: undefined }, code);
  const part = has("Part", { status: "NEEDS_ATTENTION", startedAt: at(2), completedAt: at(1), error: "The tests fail" }, code, { goalId: goal });

  const report = buildReport(db);
  assert.deepEqual([report.tested, report.done, report.needsYou, report.running], [1, 1, 1, 0]);
  assert.deepEqual(report.tasks.filter((t) => t.result === "needs_you").map((t) => t.id), [part]);
  assert.deepEqual(report.moments.filter((m) => m.jobId === old && m.tone === "start").map((m) => m.text), ["Work continued."]);
  assert.match(report.markdown, /1 task done and tested, 1 done without tests, 1 for you to check/);
  assert.match(report.markdown, /## Waits for the next night\n- \*\*Later\*\*/);

  // With the combined work, the parts do not count again.
  db.updateJob(goal, { status: "COMPLETED", startedAt: at(1), completedAt: at(0) });
  assert.deepEqual([buildReport(db).tested, buildReport(db).needsYou], [2, 0]);
});

/** Adds an event with a time in the past. */
const eventAt = (db, time, event) => db.db.prepare("UPDATE job_events SET created_at = ? WHERE id = ?").run(time, db.appendEvent(event).id);

test("the story of a task tells only what happened to its current change", () => {
  const { db, scheduler } = setup();
  const at = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const has = (title, patch, events) => {
    const { job } = scheduler.createAndDispatchJob({ title, objective: "Test objective", hold: true, repository: { name: "app" } });
    db.updateJob(job.id, { agent: "Claude Code", startedAt: at(3), completedAt: at(1), ...patch });
    events.forEach(([type, message], i) => eventAt(db, at(2 - i / 100), { jobId: job.id, level: "info", type, message: message ?? type }));
    return job.id;
  };
  const find = (id) => buildReport(db).tasks.find((t) => t.id === id);
  const passed = ["review.passed", "Codex reviewed the change of Claude Code and found no problem."];
  const failed = ["review.failed", "Codex reviewed the change of Claude Code: A wrong sum."];
  const done = { status: "COMPLETED" };
  const open = { status: "NEEDS_ATTENTION", error: "The tests still fail" };

  assert.equal(find(has("Reviewed", done, [passed])).story, "Codex found no problem. The tests passed.");
  // The review read revision 1, and not this change.
  assert.equal(find(has("Revised", done, [passed, ["job.revision_requested"]])).story, "The tests passed.");
  assert.equal(find(has("Moved back", { ...done, startedAt: at(1.5) }, [passed])).story, "The tests passed.");
  assert.equal(find(has("Repaired", done, [failed])).story, "Codex found a problem. The last change has no review. The tests passed.");
  assert.equal(find(has("No login", done, [["agent.stopped", "Claude Code had no login or no credit. Codex continued its work."]])).story, "Claude Code had no login or no credit, and Codex continued. The tests passed.");
  assert.equal(find(has("Retried", done, [["verification.failed"]])).story, "The tests failed one time first. The tests passed.");
  assert.equal(find(has("Failed", open, [["verification.failed"], ["verification.failed"]])).story, "The tests failed 2 times.");
  assert.equal(find(has("Broken repair", open, [failed, ["verification.failed"]])).story, "Codex found a problem. Then the tests failed one time.");

  // The report agrees with the board about a task that the user paused or marked as done.
  const marked = find(has("Marked", { ...open, place: { column: "done", order: 0, held: true } }, []));
  assert.deepEqual([marked.result, marked.note, marked.story], ["done", undefined, "You marked this task as done."]);
  assert.equal(find(has("Paused", { status: "NEEDS_MORE_TIME", place: { column: "working", order: 0, held: true, paused: true } }, [])).result, "paused");
  assert.equal(buildReport(db).paused, 1);
  assert.match(buildReport(db).markdown, /## Paused\n- \*\*Paused\*\*/);
});

test("the report knows the last work of a task that waits in the queue again", () => {
  const { db, scheduler } = setup();
  const at = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const has = (title, patch) => {
    const { job } = scheduler.createAndDispatchJob({ title, objective: "Test objective", hold: true, repository: { name: "app" } });
    db.updateJob(job.id, patch);
    return job.id;
  };
  const waits = has("Waits", { status: "QUEUED", startedAt: at(40) });
  const stopped = at(2);
  eventAt(db, stopped, { jobId: waits, level: "warn", type: "runner.stopped", message: "The runner stopped." });
  assert.equal(buildReport(db).to, stopped);
  has("Other", { status: "COMPLETED", startedAt: at(3), completedAt: at(1) });
  assert.ok(buildReport(db).tasks.some((t) => t.id === waits));
});

test("no new attempt starts after stop all", async () => {
  let fail;
  let runs = 0;
  const { db, scheduler, add } = setup({ run: () => ((runs += 1) === 1 ? new Promise((_, reject) => (fail = reject)) : undefined) });
  const { job } = add("Research");
  await until(() => fail);
  assert.ok(db.listTasksForJob(job.id)[0].maxAttempts > 1);
  scheduler.stopAll();
  fail(new Error("The site did not answer"));
  await later(50);
  assert.equal(runs, 1);
  assert.equal(db.listTasksForJob(job.id)[0].status, "PENDING");
  scheduler.resumeAll();
  await until(() => db.getJob(job.id).status === "COMPLETED");
  assert.equal(runs, 2);
});

test("stop all also holds the tasks without a repository, and they keep their finished steps", async () => {
  let release;
  let runs = 0;
  const { db, scheduler, add } = setup({ steps: 2, run: () => ((runs += 1) === 1 ? new Promise((resolve) => (release = resolve)) : undefined) });
  const { job } = add("Research");
  await until(() => release);
  assert.deepEqual(scheduler.stopAll().map((j) => j.id), [job.id]);
  release();
  await later(50);
  assert.equal(runs, 1);
  assert.equal(db.getJob(job.id).place.paused, true);
  // A restart does not start the work again.
  scheduler.recoverInterruptedJobs();
  const other = add("Other").job;
  await later(30);
  assert.equal(db.getJob(other.id).status, "QUEUED");
  scheduler.resumeAll();
  await until(() => [job, other].every((j) => db.getJob(j.id).status === "COMPLETED"));
  assert.equal(runs, 4);
});
