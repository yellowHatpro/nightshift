import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function waitForHealth(url) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Service at ${url} did not become healthy`);
}

function sendRpc(proc, msg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout for ${msg.method}`)), 10_000);
    const onData = (chunk) => {
      const lines = chunk.toString("utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === msg.id) {
            clearTimeout(timer);
            proc.stdout.off("data", onData);
            resolve(parsed);
            return;
          }
        } catch {
          // Ignore partial chunks
        }
      }
    };
    proc.stdout.on("data", onData);
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  });
}

test("MCP server and CLI delegate jobs, read Kanban board, and fetch Morning Briefing over stdio", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-mcp-"));
  const workerPort = 18101;
  const ctrlPort = 18100;
  const ctrlUrl = `http://127.0.0.1:${ctrlPort}`;

  const worker = spawn("node", ["apps/worker/dist/index.js"], {
    env: {
      ...process.env,
      WORKER_PORT: String(workerPort),
      NIGHTSHIFT_WORKER_KEY: "mcp-test-key",
      WORKER_ROOT: path.join(tmp, "work"),
      WORKER_CHECKPOINTS_DIR: path.join(tmp, "cp"),
    },
    stdio: "pipe",
  });

  const ctrl = spawn("node", ["apps/ctrl/dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(ctrlPort),
      NIGHTSHIFT_DATA_DIR: path.join(tmp, "data"),
      NIGHTSHIFT_WORKER_URL: `http://127.0.0.1:${workerPort}`,
      NIGHTSHIFT_WORKER_KEY: "mcp-test-key",
      AI_GATEWAY_URL: "",
      OPENROUTER_GATEWAY_URL: "",
      OPENROUTER_API_KEY: "",
    },
    stdio: "pipe",
  });

  const mcp = spawn("node", ["apps/mcp/dist/index.js"], {
    env: {
      ...process.env,
      NIGHTSHIFT_URL: ctrlUrl,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    await waitForHealth(ctrlUrl);

    // 1. MCP initialize & tools/list
    const initRes = await sendRpc(mcp, { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "test-agent" } } });
    assert.equal(initRes.result.serverInfo.name, "nightshift-mcp");

    const listRes = await sendRpc(mcp, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("nightshift_delegate_jobs"));
    assert.ok(toolNames.includes("nightshift_morning_briefing"));
    assert.ok(toolNames.includes("nightshift_board"));

    // 2. Delegate a job naturally through MCP
    const delRes = await sendRpc(mcp, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "nightshift_delegate_jobs",
        arguments: {
          jobs: [
            {
              // The checks of this workflow need no network.
              title: "Fix the retry bug",
              objective: "Fix the off-by-one retry bug, and pass all unit tests.",
              domainHint: "engineering",
            },
          ],
        },
      },
    });
    assert.equal(delRes.result.isError, undefined);
    const delegated = JSON.parse(delRes.result.content[0].text);
    assert.equal(delegated.dispatchedCount, 1);

    // The task waits on the board until the user starts the night
    const readBoard = async () => (await fetch(`${ctrlUrl}/api/board`)).json();
    const before = await readBoard();
    assert.equal(before.ready, 1);
    assert.equal(before.cards[0].source, "test-agent");

    await sendRpc(mcp, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "nightshift_start_night", arguments: {} },
    });
    for (let i = 0; i < 300 && !(await readBoard()).cards[0].completedAt; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }

    // 3. Query Morning Briefing via MCP
    const briefRes = await sendRpc(mcp, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "nightshift_morning_briefing", arguments: {} },
    });
    const briefing = JSON.parse(briefRes.result.content[0].text);
    assert.ok(briefing.headline.completedJobs >= 1);

    // 4. Verify CLI board & briefing commands
    const { stdout: boardOut } = await execFileAsync(
      "node",
      ["apps/cli/dist/index.js", "board", "--json"],
      { env: { ...process.env, NIGHTSHIFT_URL: ctrlUrl } },
    );
    const boardJson = JSON.parse(boardOut);
    assert.equal(Object.values(boardJson).flat().length, 1);

    // 5. Select the planner, then review and approve the plan of a goal, all through MCP
    let rpcId = 100;
    const tool = async (name, args) => {
      const { result } = await sendRpc(mcp, { jsonrpc: "2.0", id: (rpcId += 1), method: "tools/call", params: { name, arguments: args } });
      const { text } = result.content[0];
      return result.isError ? { error: text } : JSON.parse(text);
    };
    const runner = async (route, body) => {
      const res = await fetch(`${ctrlUrl}/api/runner/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer nightshift-local" },
        body: JSON.stringify(body),
      });
      return res.json();
    };
    const poll = () => runner("poll", { runnerId: "test-runner", agents: ["Codex", "Claude Code"], repositories: ["my-app"], can: ["goals"] });
    const goal = (agent) => tool("nightshift_delegate_jobs", { jobs: [{ title: "Large work", objective: "Do the large work", repository: "my-app", goal: true, agent }] });

    assert.match((await goal("claude")).error, /No runner is connected/);
    await poll();
    assert.match((await goal("gemini")).error, /knows .*Codex/);
    const { jobs } = await goal("claude");
    const jobId = jobs[0].job?.id ?? jobs[0].jobId ?? jobs[0].id;
    const { start } = await poll();
    assert.equal(start[0].mode, "plan");
    assert.equal(start[0].agents[0], "Claude Code");

    const review = (args) => tool("nightshift_review_plan", { jobId, ...args });
    assert.match((await review({ decision: "show" })).nextStep, /not ready/);
    const part = (key, after = []) => ({ key, title: `Part ${key}`, objective: "- Do this part", after });
    await runner(`runs/${start[0].id}/result`, { plan: JSON.stringify({ parts: [part("a"), part("b", ["a"]), part("c")] }) });
    let plan;
    for (let i = 0; i < 50 && !plan?.parts?.length; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      plan = await review({ decision: "show" });
    }
    assert.deepEqual(plan.parts.map((p) => p.key).sort(), ["a", "b", "c"]);
    assert.match((await review({ decision: "approve", removeParts: ["z"] })).error, /no part z/);
    assert.equal((await review({ decision: "approve", removeParts: ["c"] })).parts.length, 2);
    assert.equal((await review({ decision: "show" })).approved, true);

    // 6. Rules, the report, and the controls of a task
    assert.deepEqual(await tool("nightshift_stop_all", { action: "stop" }), { paused: [] });
    assert.deepEqual(await tool("nightshift_stop_all", { action: "resume" }), { resumed: [] });
    assert.equal((await tool("nightshift_rules", {})).rules, "");
    await tool("nightshift_rules", { rules: "- Use pnpm" });
    assert.equal((await tool("nightshift_rules", {})).rules, "- Use pnpm");
    assert.match((await tool("nightshift_morning_briefing", {})).report, /^# Nightshift report/);
    const { stdout: report } = await execFileAsync("node", ["apps/cli/dist/index.js", "report"], { env: { ...process.env, NIGHTSHIFT_URL: ctrlUrl } });
    assert.match(report, /Fix the retry bug/);
    assert.match((await tool("nightshift_control_job", { jobId: before.cards[0].id, action: "pause" })).error, /No agent works/);
  } finally {
    mcp.kill("SIGTERM");
    ctrl.kill("SIGTERM");
    worker.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
