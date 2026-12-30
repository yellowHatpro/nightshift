import { serve } from "@hono/node-server";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { sandboxed, sandboxWorks } from "../apps/cli/dist/agents/sandbox.js";
import { createApiApp } from "../apps/ctrl/dist/api.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { RepositoryJobs } from "../apps/ctrl/dist/repository-job.js";
import { RunnerBroker } from "../apps/ctrl/dist/runner-broker.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";

const PASSWORD = "test-password";
const later = (ms) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for all the agents. The task text tells it what to do, so no test uses a real agent. */
const FAKE_AGENT = `#!/usr/bin/env node
const fs = require("node:fs");
const agent = require("node:path").basename(process.argv[1]);
if (process.argv.includes("--version")) { console.log("0.0.0 (fake)"); process.exit(0); }
// The real Pi rejects "--name=value".
if (agent === "pi" && process.argv.some((a) => /^--[a-z-]+=/.test(a))) { console.error("Unknown options"); process.exit(1); }
const prompt = agent === "opencode" ? process.argv.at(-1) : fs.readFileSync(0, "utf8");
const say = (m) => console.log(JSON.stringify(m));
const does = (word) => prompt.includes(word);
const use = {
  claude: (name, input) => say({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } }),
  codex: (name, input) => say({ type: "item.completed", item: { type: "file_change", changes: [{ path: input.file_path }] } }),
  opencode: (name, input) => {
    say({ type: "tool_use", part: { tool: name.toLowerCase(), state: { input: { path: input.file_path } } } });
    say({ type: "step_finish", part: { reason: "tool-calls", cost: does("EXPENSIVE") ? 99 : 0.01 } });
  },
  pi: (name, input) => say({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { cost: { total: does("EXPENSIVE") ? 99 : 0.01 } },
    content: [{ type: "toolCall", name: name.toLowerCase(), arguments: { path: input.file_path } }] } }),
}[agent];
const answer = (extra) => {
  const report = { summary: "Fixed the sum.", choices: [], stoppedBefore: "", ...extra };
  const text = does("NO-REPORT") ? "I fixed it." : "Here it is:\u2028\\n" + JSON.stringify(report);
  ({
    claude: () => say({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, structured_output: report }),
    codex: () => { say({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(report) } }); say({ type: "turn.completed", usage: {} }); },
    opencode: () => { say({ type: "text", part: { text } }); say({ type: "step_finish", part: { reason: "stop", cost: 0.01 } }); },
    // No line end after the last event.
    pi: () => process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { cost: { total: 0.01 } }, content: [{ type: "text", text }] } })),
  })[agent]();
};
const write = (text) => { fs.writeFileSync("sum.js", text); use("Edit", { file_path: process.cwd() + "/sum.js" }); };
const good = "module.exports = (a, b) => a + b;\\n";
if (does("NOT-LOGGED-IN") && agent !== "claude") {
  const message = "402 This request needs more credits. Account 123456789012";
  say(agent === "pi" ? { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: message } }
    : agent === "codex" ? { type: "turn.failed", error: { message } } : { type: "error", error: { name: "APIError", data: { message } } });
  process.exit(0);
}
if (does("NOT-LOGGED-IN")) { say({ type: "result", subtype: "success", is_error: true, total_cost_usd: 0, result: "Not authorized: account 123456789012" }); process.exit(1); }
if (does("SLOW")) { write("// part of the work\\n"); setInterval(() => {}, 1000); return; }
if (does("NO-CHANGE")) return answer();
if (does("RETRY") && !does("The last attempt failed")) { write("module.exports = () => 0;\\n"); return answer(); }
if (does("CHECK-ENV")) fs.writeFileSync("env.json", JSON.stringify(process.env));
if (does("ATTACK")) { fs.rmSync(".git"); fs.writeFileSync(".git", "gitdir: /nowhere\\n"); }
write(good);
if (does("EXPENSIVE")) { setInterval(() => {}, 1000); return; }
answer({
  ...(does("CHOICE") && { choices: [{ question: "Which name?", chosen: "sum", alternatives: ["add"] }] }),
  ...(does("STOP-BEFORE") && { stoppedBefore: "Publish the package." }),
});
`;

/** Starts a control service, a Git repository, and a real runner process that finds the fake agent. */
async function setup(t, { runner = true, maxParallel = 3, testScript = "node test.js", agent = "claude" } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-runner-")));
  const repo = path.join(tmp, "my-app");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, agent), FAKE_AGENT, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: testScript ? { test: testScript } : {} }));
  fs.writeFileSync(path.join(repo, "sum.js"), "module.exports = (a, b) => a - b;\n");
  fs.writeFileSync(path.join(repo, "test.js"), 'require("node:assert").equal(require("./sum.js")(2, 3), 5);\n');
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "Start");

  const db = new NightshiftDB(":memory:");
  const broker = new RunnerBroker();
  const capability = { id: "any" };
  const plan = { rationale: "test", tasks: [{ key: "a", title: "Step", instructions: "test", dependsOn: [], capabilityId: "any", runtime: "openrouter_loop", connectorScopes: [], riskLevel: "READ_ONLY", verifiers: [] }] };
  const scheduler = new JobScheduler(
    db,
    { list: () => [capability], get: () => capability },
    { planJob: async () => ({ mode: "test", costUsd: 0, plan }) },
    { execute: async () => ({ summary: "ok", costUsd: 0, artifacts: [] }) },
    { verify: async (job, task, attempt) => ({ id: `v_${task.id}`, jobId: job.id, taskId: task.id, attempt, passed: true, deterministicChecks: [], createdAt: new Date().toISOString() }) },
    { health: async () => ({ mode: "local", zeroProviderKeysInEnv: true }) },
    maxParallel,
    new RepositoryJobs(db, broker),
  );
  const app = createApiApp({ config: { password: PASSWORD, publicDemo: false, publicView: false, maxParallel, webhookSecret: "" }, db, scheduler, broker, connectors: { statusSummary: () => [] }, capabilities: { list: () => [] } });
  const server = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const res = await fetch(url + route, { method, headers: { Authorization: `Bearer ${PASSWORD}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
    return res.json();
  };

  let log = "";
  const startRunner = () => {
    const child = spawn(process.execPath, [path.resolve("apps/cli/dist/index.js"), "runner", "--agent", agent, "--no-sandbox"], {
      cwd: repo,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NIGHTSHIFT_URL: url, NIGHTSHIFT_PASSWORD: PASSWORD, NIGHTSHIFT_HOME: path.join(tmp, "home"), NIGHTSHIFT_POLL_MS: "50", GITHUB_TOKEN: "secret-value" },
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (log += d));
    t.after(() => child.kill("SIGTERM"));
    return child;
  };
  const child = runner ? startRunner() : undefined;
  t.after(() => server.closeAllConnections() ?? server.close());

  const card = async (id) => (await call("GET", "/api/board")).cards.find((c) => c.id === id);
  const until = async (check) => {
    for (let i = 0; i < 400; i += 1) {
      const value = await check();
      if (value) return value;
      await later(50);
    }
    assert.fail(`Timed out: ${check}\n${log}`);
  };
  const add = async (objective, extra = {}) =>
    (await call("POST", "/api/jobs", { title: "Fix the sum", objective, repository: { name: "my-app" }, ...extra })).job.id;
  const ended = (id) => until(async () => { const c = await card(id); return c?.completedAt && c; });
  return { db, broker, scheduler, call, card, until, add, ended, git, repo, tmp, url, child, startRunner };
}

const show = (s, id, file) => s.git("show", `nightshift/${id}:${file}`);

// Each test has its own folder, repository, and service, so they can run at the same time.
describe("the Local Runner", { concurrency: 4 }, () => {
  test("a task changes real code on its own branch, and the real tests check it", async (t) => {
    const s = await setup(t);
    // Work of the user that is not committed must stay as it is.
    fs.writeFileSync(path.join(s.repo, "notes.txt"), "mine");
    const id = await s.add("Repair it");
    const card = await s.ended(id);

    assert.equal(card.column, "done", card.note);
    assert.deepEqual(card.changes, { branch: `nightshift/${id}`, files: [{ path: "sum.js", added: 1, removed: 1 }] });
    assert.deepEqual(card.checks, { passed: 1, total: 1 });
    assert.match(show(s, id, "sum.js"), /a \+ b/);
    assert.equal(s.git("branch", "--show-current"), "main");
    assert.equal(s.git("status", "--porcelain"), "?? notes.txt");
    assert.match(fs.readFileSync(path.join(s.repo, "sum.js"), "utf8"), /a - b/);
    // The copy is gone, so the user can open the branch.
    assert.equal(s.git("worktree", "list").split("\n").length, 1);

    const { artifacts, job } = await s.call("GET", `/api/jobs/${id}`);
    assert.match(artifacts[0].contentPreview, /\+module\.exports = \(a, b\) => a \+ b/);
    assert.equal(job.spentUsd, 0.02);
  });

  test("a failed test goes back to the agent, and its earlier change stays", async (t) => {
    const s = await setup(t);
    const id = await s.add("RETRY");
    const card = await s.ended(id);
    assert.equal(card.column, "done", card.note);
    assert.equal(card.steps.items[0].attempts, 2);
    assert.equal(s.git("rev-list", "--count", `main..nightshift/${id}`), "2");
  });

  test("choices and actions that are not easy to undo wait for the user", async (t) => {
    const s = await setup(t);
    const [choice, stop] = [await s.add("CHOICE"), await s.add("STOP-BEFORE")];
    const a = await s.ended(choice);
    assert.equal(a.column, "attention");
    assert.equal(a.choices[0].chosen, "sum");
    const b = await s.until(async () => { const c = await s.card(stop); return c.column === "needs_you" && c; });
    assert.match(b.note, /Publish the package/);

    // The follow-up task starts from the change that the user looked at.
    await s.call("POST", `/api/jobs/${choice}/choices/${a.choices[0].id}`, { decision: "change", instead: "add" });
    await s.call("POST", "/api/night/start");
    const next = await s.until(async () => (await s.call("GET", "/api/board")).cards.find((c) => c.title.startsWith("Change:")));
    await s.ended(next.id);
    assert.match(show(s, next.id, "sum.js"), /a \+ b/);
  });

  test("a task never shows Done without a change and a passed test", async (t) => {
    const s = await setup(t, { testScript: "" });
    const [none, untested, login] = [await s.add("NO-CHANGE"), await s.add("Repair it"), await s.add("NOT-LOGGED-IN")];
    for (const [id, note] of [[none, /changed no files/], [untested, /no test command/], [login, /^Claude Code could not use its login/]]) {
      const card = await s.ended(id);
      assert.equal(card.column, "attention");
      assert.match(card.note, note);
    }
  });

  test("a task that waits for a runner takes no place, and starts when the runner connects", async (t) => {
    const s = await setup(t, { runner: false, maxParallel: 1 });
    const id = await s.add("Repair it");
    const other = await s.add("Other work", { repository: undefined });
    assert.equal((await s.ended(other)).column, "done");
    const card = await s.card(id);
    assert.equal(card.column, "tonight");
    assert.match(card.note, /Waits for a runner/);
    s.startRunner();
    assert.equal((await s.ended(id)).column, "done");
  });

  test("a stopped task saves its work, and it can start again at once", async (t) => {
    const s = await setup(t);
    const id = await s.add("SLOW work");
    await s.until(async () => (await s.card(id)).steps.current === "Edits sum.js");
    await s.call("POST", `/api/jobs/${id}/move`, { to: "tonight" });
    assert.equal((await s.card(id)).column, "tonight");
    await s.call("POST", `/api/jobs/${id}/move`, { to: "working" });
    await s.until(async () => (await s.card(id)).steps.current === "Edits sum.js");
    assert.match(show(s, id, "sum.js"), /part of the work/);
    await s.call("POST", `/api/jobs/${id}/cancel`);
    await s.until(() => s.git("worktree", "list").split("\n").length === 1);
  });

  test("a task at its time limit moves aside with its work", async (t) => {
    const s = await setup(t);
    const id = await s.add("SLOW work", { constraints: { maxDurationSec: 2 } });
    const card = await s.ended(id);
    assert.equal(card.column, "more_time");
    assert.match(show(s, id, "sum.js"), /part of the work/);
  });

  test("the agent gets no secrets, and it cannot redirect the Git commands of the runner", async (t) => {
    const s = await setup(t);
    const id = await s.add("CHECK-ENV ATTACK");
    const card = await s.ended(id);
    assert.equal(card.column, "done", card.note);
    const env = JSON.parse(show(s, id, "env.json"));
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.NIGHTSHIFT_PASSWORD, undefined);
  });

  test("the runner routes need the password, and a run accepts only its own messages", async (t) => {
    const s = await setup(t, { runner: false });
    const res = await fetch(`${s.url}/api/runner/poll`, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    assert.match((await s.call("POST", "/api/runner/runs/run_other/result", {})).error, /not active/);
    assert.match((await s.call("POST", "/api/jobs", { title: "Bad", objective: "Test objective", repository: { name: "../etc" } })).error, /Invalid/);
  });

  test("a run fails with a clear reason when its runner stops", async () => {
    const broker = new RunnerBroker(60);
    const poll = { runnerId: "runner-1", agent: "Pi", repositories: ["my-app"], runs: [] };
    broker.poll(poll);
    const run = broker.run({ jobId: "job_00000000", repository: "my-app" }, () => {}, () => {});
    assert.equal(broker.poll(poll).start.length, 1);
    assert.deepEqual(broker.poll({ ...poll, runs: [{ id: "unknown", step: "change", activity: "" }] }).stop, ["unknown"]);
    const keepOpen = setInterval(() => {}, 20);
    await assert.rejects(run, /runner on your computer stopped/).finally(() => clearInterval(keepOpen));
    assert.deepEqual(broker.repositories(), []);
  });

  for (const [agent, name] of [["codex", "Codex"], ["opencode", "OpenCode"], ["pi", "Pi"]]) {
    test(`${name} does the same work as the other agents`, async (t) => {
      const s = await setup(t, { agent });
      const [good, retry, choice, broke] = [await s.add("CHECK-ENV"), await s.add("RETRY"), await s.add("CHOICE"), await s.add("NOT-LOGGED-IN")];

      const card = await s.ended(good);
      assert.equal(card.column, "done", card.note);
      assert.equal(card.agent, name);
      assert.match(show(s, good, "sum.js"), /a \+ b/);
      const { job } = await s.call("GET", `/api/jobs/${good}`);
      assert.equal(job.summary, "Fixed the sum.");
      assert.equal(job.spentUsd, agent === "codex" ? 0 : 0.02);

      const again = await s.ended(retry);
      assert.equal(again.column, "done", again.note);
      assert.equal(again.steps.items[0].attempts, 2);
      assert.equal((await s.ended(choice)).choices[0].chosen, "sum");

      // The error of the provider can name an account, so it stays on this computer.
      const { column, note } = await s.ended(broke);
      assert.equal(column, "attention");
      assert.match(note, new RegExp(`^${name} has no credit left`));

      const env = JSON.parse(show(s, good, "env.json"));
      assert.equal(env.GITHUB_TOKEN, undefined);
      // These two agents would send the personal skills and instructions of the user to their model.
      if (agent !== "codex") assert.notEqual(env.HOME, os.homedir());
    });
  }

  test("an agent without a report goes to Needs attention, and one that costs too much stops", async (t) => {
    const s = await setup(t, { agent: "pi" });
    const [silent, expensive] = [await s.add("NO-REPORT"), await s.add("EXPENSIVE")];
    const card = await s.ended(silent);
    assert.equal(card.column, "attention");
    assert.match(card.choices[0].question, /did not say/);
    const stopped = await s.ended(expensive);
    assert.equal(stopped.column, "attention");
    assert.match(stopped.note, /cost limit/);
    assert.match(show(s, expensive, "sum.js"), /a \+ b/);
  });

  test("the sandbox blocks writes outside the copy, and reads of keys", async (t) => {
    if (!(await sandboxWorks())) return t.skip("This computer cannot start the sandbox here. Use macOS and a normal terminal.");
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-sandbox-")));
    const dirs = Object.fromEntries(["folder", "scratch", "state", "other"].map((name) => [name, path.join(tmp, name)]));
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
    const writable = [path.join(dirs.state, "auth.json")];
    const run = (script) => {
      const [command, args] = sandboxed("/bin/sh", ["-c", script], { ...dirs, readable: dirs.state, writable });
      return spawnSync(command, args, { cwd: dirs.folder }).status === 0;
    };
    assert.ok(run("echo x > a.txt && echo x > ../scratch/a.txt && echo x > ../state/auth.json.lock"));
    assert.ok(!run("echo x > ../other/a.txt"));
    assert.ok(!run("echo x > ../state/settings.json"));
    // The names are enough. The test does not show or keep any content.
    for (const name of [".ssh", ".aws", ".claude"]) if (fs.existsSync(path.join(os.homedir(), name))) assert.ok(!run(`ls "${os.homedir()}/${name}"`), name);
  });
});
