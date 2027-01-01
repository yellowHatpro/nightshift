import { serve } from "@hono/node-server";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { sandboxed, sandboxWorks } from "../apps/cli/dist/agents/sandbox.js";
import { readFailure, readReset } from "../apps/cli/dist/agents/agent.js";
import { AgentLimits } from "../apps/ctrl/dist/agent-limits.js";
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
    claude: () => say({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, usage: { input_tokens: 40, cache_read_input_tokens: 5000, output_tokens: 10 }, structured_output: report }),
    codex: () => { say({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(report) } }); say({ type: "turn.completed", usage: { input_tokens: 5040, cached_input_tokens: 5000, output_tokens: 10 } }); },
    opencode: () => { say({ type: "text", part: { text } }); say({ type: "step_finish", part: { reason: "stop", cost: 0.01, tokens: { input: 40, output: 10, cache: { read: 5000, write: 0 } } } }); },
    // No line end after the last event.
    pi: () => process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 40, output: 10, cacheRead: 5000, cost: { total: 0.01 } }, content: [{ type: "text", text }] } })),
  })[agent]();
};
const write = (text) => { fs.writeFileSync("sum.js", text); use("Edit", { file_path: process.cwd() + "/sum.js" }); };
const good = "module.exports = (a, b) => a + b;\\n";
if (does("make a plan, and change no code")) {
  const plan = /PLAN (\\{.*\\})/.exec(prompt)[1];
  const first = does("PLAN-TWICE") && !does("Write the plan again");
  if (does("PLAN-LINK")) fs.symlinkSync(require("node:os").homedir() + "/secret.json", ".nightshift-plan.json");
  else fs.writeFileSync(".nightshift-plan.json", first ? "not a plan" : does("The user wants this change") ? plan.replaceAll("First", "Changed") : plan);
  fs.writeFileSync("sum.js", "// this must not stay\\n");
  return answer({ summary: "Two steps." });
}
if (does("review the change, and change no code")) {
  const diff = fs.readFileSync(".nightshift-change.diff", "utf8");
  if (!/^[+]/m.test(diff)) throw new Error("The reviewer must see the change");
  const bad = does("FIND-ALWAYS") || (does("FIND-ONCE") && !fs.existsSync("repaired.txt"));
  use("Read", { file_path: process.cwd() + "/sum.js" });
  if (!does("NO-REVIEW")) fs.writeFileSync(".nightshift-review.json", JSON.stringify({ verdict: bad ? "REVISE" : "PASS", findings: bad ? ["sum.js: text input gives a wrong sum"] : [] }));
  fs.writeFileSync("sum.js", "// this must not stay\\n");
  return answer({ summary: "Reviewed." });
}
if (does("## Conflicts")) {
  if (!does("LEAVE-CONFLICT")) for (const [, file] of prompt.split("## Conflicts")[1].matchAll(/^- (\\S+)$/gm)) fs.writeFileSync(file, "both\\n");
  return answer({ summary: "Repaired the conflict." });
}
if (does("TALKS") && agent === "claude") say({ type: "assistant", message: { content: [{ type: "text", text: "I found the error in the sign." }] } });
if (does("a different agent reviewed your change") && does("text input gives a wrong sum")) fs.writeFileSync("repaired.txt", "yes\\n");
const order = /WRITE (\\S+) (\\w+)/.exec(prompt);
if (order) fs.writeFileSync(order[1], order[2] + "\\n");
if (does("NOT-LOGGED-IN") && agent !== "claude") {
  const message = "402 This request needs more credits. Account 123456789012";
  say(agent === "pi" ? { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: message } }
    : agent === "codex" ? { type: "turn.failed", error: { message } } : { type: "error", error: { name: "APIError", data: { message } } });
  process.exit(0);
}
if (does("NOT-LOGGED-IN")) { say({ type: "result", subtype: "success", is_error: true, total_cost_usd: 0, result: "Not authorized: account 123456789012" }); process.exit(1); }
if (does("AT-LIMIT") && agent === "claude") {
  write("// part of the work\\n");
  say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 7200 } });
  say({ type: "result", subtype: "success", is_error: true, total_cost_usd: 0.03, usage: { input_tokens: 900, cache_read_input_tokens: 5000, output_tokens: 100 }, result: "You have hit your limit" });
  process.exit(1);
}
if (does("HUNGRY") && agent === "claude") {
  write("// part of the work\\n");
  say({ type: "assistant", message: { id: "m1", usage: { input_tokens: 4000, output_tokens: 1000 }, content: [] } });
  setInterval(() => {}, 1000);
  return;
}
if (does("SLOW") && !does("Hurry up")) { write("// part of the work\\n"); setInterval(() => {}, 1000); return; }
if (does("AT-LIMIT") && !does("An agent started this task")) throw new Error("The next agent must know about the earlier work");
if (does("AT-LIMIT") && !/The last steps of Claude Code[^]*- \\S/.test(prompt)) throw new Error("The next agent must know the last steps");
if (does("NO-CHANGE")) return answer();
if (does("RETRY") && !does("The last attempt failed")) { write("module.exports = () => 0;\\n"); return answer(); }
if (does("SAVE-PROMPT")) fs.writeFileSync("prompt.txt", prompt);
if (does("CHECK-ENV")) fs.writeFileSync("env.json", JSON.stringify(process.env));
if (does("ATTACK")) { fs.rmSync(".git"); fs.writeFileSync(".git", "gitdir: /nowhere\\n"); }
write(good);
if (does("EXPENSIVE")) { setInterval(() => {}, 1000); return; }
answer({
  ...(does("CHOICE") && { choices: [{ question: "Which name?", chosen: "sum", alternatives: ["add"] }] }),
  ...(does("STOP-BEFORE") && { stoppedBefore: "Publish the package." }),
});
`;

/** A stand-in for the GitHub CLI. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "view") process.exit(1);
fs.writeFileSync(__dirname + "/gh.json", JSON.stringify({ args: process.argv.slice(2), body: fs.readFileSync(0, "utf8") }));
console.log("https://github.com/acme/my-app/pull/7");
`;

/** Starts a control service, a Git repository, and a real runner process that finds the fake agent. */
async function setup(t, { runner = true, maxParallel = 3, testScript = "node test.js", agent = "claude", flags = [], origin } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-runner-")));
  const repo = path.join(tmp, "my-app");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  const agents = [agent].flat();
  for (const name of agents) fs.writeFileSync(path.join(bin, name), FAKE_AGENT, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: testScript ? { test: testScript } : {} }));
  fs.writeFileSync(path.join(repo, "sum.js"), "module.exports = (a, b) => a - b;\n");
  fs.writeFileSync(path.join(repo, "test.js"), 'require("node:assert").equal(require("./sum.js")(2, 3), 5);\n');
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "Start");
  if (origin) {
    // A push to this GitHub address goes to a folder of the test.
    execFileSync("git", ["init", "-q", "--bare", path.join(tmp, "github.git")]);
    git("config", "remote.origin.url", origin);
    git("config", `url.${path.join(tmp, "github.git")}.insteadOf`, origin);
    fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  }

  const db = new NightshiftDB(":memory:");
  const broker = new RunnerBroker(new AgentLimits(db), undefined, undefined, db);
  // A stand-in for the worker. It runs the command in a folder of the test.
  const workerDir = path.join(tmp, "worker");
  const worker = {
    writeFile: async (id, file, text) => {
      fs.mkdirSync(path.join(workerDir, id), { recursive: true });
      fs.writeFileSync(path.join(workerDir, id, file), text);
    },
    exec: async (id, command) => {
      const res = spawnSync("bash", ["-c", command], { cwd: path.join(workerDir, id), encoding: "utf8", env: { PATH: process.env.PATH, ON_WORKER: "1" } });
      return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, timedOut: false };
    },
  };
  const repositoryJobs = new RepositoryJobs(db, broker, worker);
  const capability = { id: "any" };
  const plan = { rationale: "test", tasks: [{ key: "a", title: "Step", instructions: "test", dependsOn: [], capabilityId: "any", runtime: "openrouter_loop", connectorScopes: [], riskLevel: "READ_ONLY", verifiers: [] }] };
  const makeScheduler = (jobs) => new JobScheduler(
    db,
    { list: () => [capability], get: () => capability },
    { planJob: async () => ({ mode: "test", costUsd: 0, plan }) },
    { execute: async () => ({ summary: "ok", costUsd: 0, artifacts: [] }) },
    { verify: async (job, task, attempt) => ({ id: `v_${task.id}`, jobId: job.id, taskId: task.id, attempt, passed: true, deterministicChecks: [], createdAt: new Date().toISOString() }) },
    { health: async () => ({ mode: "local", zeroProviderKeysInEnv: true }) },
    maxParallel,
    jobs,
  );
  const scheduler = makeScheduler(repositoryJobs);
  const app = createApiApp({ config: { password: PASSWORD, publicDemo: false, publicView: false, maxParallel, webhookSecret: "" }, db, scheduler, broker, repositoryJobs, connectors: { statusSummary: () => [] }, capabilities: { list: () => [] } });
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
    const child = spawn(process.execPath, [path.resolve("apps/cli/dist/index.js"), "runner", ...agents.flatMap((a) => ["--agent", a]), "--no-sandbox", ...flags], {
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
  return { workerDir, db, broker, scheduler, makeScheduler, call, card, until, add, ended, git, repo, tmp, url, child, startRunner };
}

const show = (s, id, file) => s.git("show", `nightshift/${id}:${file}`);

// Each test has its own folder, repository, and service, so they can run at the same time.
describe("the Local Runner", { concurrency: Math.max(4, os.availableParallelism() - 2) }, () => {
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

  const goal = async (s, parts, words = "") => {
    const id = await s.add(`${words} PLAN ${JSON.stringify({ parts })}`, { title: "The large goal", goal: true });
    return { id, card: await s.until(async () => { const c = await s.card(id); return (c.status === "AWAITING_PLAN_APPROVAL" || c.completedAt) && c; }) };
  };
  const files = (s, ref) => s.git("ls-tree", "--name-only", ref).split("\n");

  test("a different agent reviews the change, and its findings go back to the first agent", async (t) => {
    const s = await setup(t, { agent: ["claude", "codex"] });
    const good = await s.ended(await s.add("Repair it", { preferredAgent: undefined }));
    assert.equal(good.column, "done", good.note);
    assert.deepEqual(good.review, { by: "Codex", passed: true });
    assert.equal(good.agent, "Claude Code");
    assert.deepEqual(good.steps.items.map((i) => i.status), ["SUCCEEDED", "SUCCEEDED", "SUCCEEDED"]);
    // A review cannot change the code, and nothing of its copy stays.
    assert.match(show(s, good.id, "sum.js"), /a \+ b/);
    assert.deepEqual(files(s, `nightshift/${good.id}`), ["package.json", "sum.js", "test.js"]);
    assert.equal(s.git("branch", "--list", "*review*"), "");

    const fixed = await s.ended(await s.add("FIND-ONCE"));
    assert.equal(fixed.column, "done", fixed.note);
    assert.equal(fixed.steps.items[0].attempts, 2);
    assert.match(show(s, fixed.id, "repaired.txt"), /yes/);
    assert.equal(fixed.review.passed, true);

    const open = await s.ended(await s.add("FIND-ALWAYS"));
    assert.equal(open.column, "attention");
    assert.match(open.note, /The tests passed, but Codex still found a problem: sum\.js/);
    assert.deepEqual(open.checks, { passed: 1, total: 1 });

    // Continue gives the saved findings to the agent, and the user can also accept the change as it is.
    assert.equal(open.canAccept, true);
    const before = s.db.countEvents(open.id, "task.started");
    const sent = [];
    const { run } = s.broker;
    s.broker.run = function (request, ...rest) { sent.push(request); return run.call(this, request, ...rest); };
    await s.call("POST", `/api/jobs/${open.id}/continue`);
    await s.until(() => s.db.countEvents(open.id, "task.started") > before);
    await s.until(() => s.db.getJob(open.id).status === "NEEDS_ATTENTION");
    s.broker.run = run;
    assert.match(sent[0].feedback, /a different agent reviewed your change[^]*text input gives a wrong sum/);
    assert.match(show(s, open.id, "repaired.txt"), /yes/);
    await s.call("POST", `/api/jobs/${open.id}/review`, { decision: "accept" });
    const accepted = await s.card(open.id);
    assert.deepEqual([accepted.column, accepted.status, accepted.acceptance], ["done", "COMPLETED", "ACCEPTED"]);
  });

  test("no agent reviews its own work, also after a handover", async (t) => {
    const s = await setup(t, { agent: ["claude", "codex"] });
    // Claude starts the work and reaches its limit, and Codex completes it. No third agent can review it.
    const card = await s.ended(await s.add("AT-LIMIT"));
    assert.equal(card.column, "done", card.note);
    assert.equal(card.review, undefined);
    assert.deepEqual(s.db.listAuthors(card.id).sort(), ["Claude Code", "Codex"]);
  });

  test("the run from before a restart completes, and a second run does not start", async (t) => {
    const s = await setup(t, { runner: false, maxParallel: 9 });
    const poll = (broker, runs = [], runnerId = "runner-one") => broker.poll({ runnerId, agents: ["Pi"], repositories: ["my-app"], onGitHub: [], can: [], runs });
    const first = async (title) => {
      const id = await s.add("Repair it", { title });
      const start = await s.until(() => { const orders = poll(s.broker); return orders.start.length > 0 && orders.start; });
      return { id, run: start[0].id, active: { id: start[0].id, step: "change", activity: "", tokens: 0 } };
    };
    const restart = (lostAfterMs) => {
      const broker = new RunnerBroker(new AgentLimits(s.db), lostAfterMs, undefined, s.db);
      const jobs = new RepositoryJobs(s.db, broker, {});
      t.after(() => broker.close());
      return { broker, jobs };
    };
    const usage = [{ agent: "Pi", tokens: 10, costUsd: 0.4 }];
    const empty = { summary: "", choices: [], stoppedBefore: "", diff: "", timedOut: false, waits: false };

    const a = await first("Complete");
    s.db.updateJob(a.id, { status: "QUEUED" });
    const one = restart();
    assert.deepEqual(poll(one.broker, [a.active]).stop, []);
    assert.equal(one.jobs.canRun(s.db.getJob(a.id)), false);
    assert.equal((await s.card(a.id)).column, "working");
    // The runner stopped before the end, so the job stays in the queue.
    const two = restart();
    poll(two.broker, [a.active]);
    two.broker.finish(a.run, { ...empty, usage });
    assert.equal(s.db.getJob(a.id).status, "QUEUED");
    assert.equal(s.db.getJob(a.id).spentUsd, 0.4);
    assert.equal(two.jobs.canRun(s.db.getJob(a.id)), true);

    // A run that the user stopped after the restart gets a stop order, and its late result does not count.
    const b = await first("Stopped");
    s.db.updateJob(b.id, { status: "QUEUED" });
    const three = restart();
    poll(three.broker, [b.active]);
    three.broker.stop(b.id);
    s.db.updateJob(b.id, { status: "READY" });
    assert.deepEqual(poll(three.broker, [b.active]).stop, [b.run]);
    three.broker.finish(b.run, { ...empty, usage });
    assert.equal(s.db.getJob(b.id).status, "READY");

    // A different runner that connects first does not start the job. The result of the first runner moves the card.
    const c = await first("Two runners");
    s.db.updateJob(c.id, { status: "QUEUED" });
    const four = restart();
    poll(four.broker, [], "runner-two");
    assert.equal(four.jobs.canRun(s.db.getJob(c.id)), false);
    assert.deepEqual(poll(four.broker, [c.active]).stop, []);
    assert.equal((await s.card(c.id)).column, "working");
    four.broker.finish(c.run, { ...empty, usage, summary: "Done.", changes: { branch: `nightshift/${c.id}`, files: [{ path: "sum.js", added: 1, removed: 1 }] }, test: { command: "npm test", passed: true, output: "ok", durationMs: 1 } });
    await s.until(() => s.db.getJob(c.id).status === "COMPLETED");
    assert.equal((await s.card(c.id)).column, "done");

    // A runner that does not connect again, or that lost the run, gives the job free.
    const d = await first("Lost");
    s.db.updateJob(d.id, { status: "QUEUED" });
    const five = restart(40);
    poll(five.broker, [], "runner-two");
    assert.equal(five.jobs.canRun(s.db.getJob(d.id)), false);
    await s.until(() => { poll(five.broker, [], "runner-two"); return five.jobs.canRun(s.db.getJob(d.id)); });
    const e = await first("Forgotten");
    s.db.updateJob(e.id, { status: "QUEUED" });
    const six = restart();
    poll(six.broker);
    assert.equal(six.jobs.canRun(s.db.getJob(e.id)), true);
  });

  test("the user can pause and correct a run from before a restart", async (t) => {
    const s = await setup(t, { runner: false });
    const poll = (broker, runs = []) => broker.poll({ runnerId: "runner-one", agents: ["Pi"], repositories: ["my-app"], onGitHub: [], can: [], runs });
    const ids = [await s.add("Repair it"), await s.add("Repair it")];
    const started = [];
    await s.until(() => { started.push(...poll(s.broker, started.map((r) => ({ id: r.id, step: "change", activity: "", tokens: 0 }))).start); return started.length === 2; });
    for (const id of ids) s.db.updateJob(id, { status: "QUEUED" });
    const broker = new RunnerBroker(new AgentLimits(s.db), undefined, undefined, s.db);
    t.after(() => broker.close());
    const scheduler = s.makeScheduler(new RepositoryJobs(s.db, broker, {}));
    const active = started.map((r) => ({ id: r.id, step: "change", activity: "", tokens: 0 }));
    poll(broker, active);
    assert.equal(scheduler.pauseJob(ids[0]).place.paused, true);
    scheduler.messageJob(ids[1], "Keep the old name");
    assert.deepEqual(poll(broker, active).stop.sort(), started.map((r) => r.id).sort());
    const next = await s.until(() => poll(broker).start[0]);
    assert.equal(next.jobId, ids[1]);
    assert.match(next.context, /Keep the old name/);
  });

  test("the cost of a stopped run counts, and the next run waits for it", async (t) => {
    const s = await setup(t, { runner: false });
    const poll = (runs = []) => s.call("POST", "/api/runner/poll", { runnerId: "runner-one", agents: ["Pi"], repositories: ["my-app"], runs });
    const id = await s.add("Repair it", { constraints: { maxBudgetUsd: 1.5 } });
    await poll();
    const { start } = await poll();
    const active = [{ id: start[0].id, step: "change", activity: "Reads" }];
    await poll(active);
    await s.call("POST", `/api/jobs/${id}/message`, { text: "Keep the old name" });
    await s.until(() => s.db.getJob(id).status === "RUNNING");
    const stopping = await poll(active);
    assert.deepEqual([stopping.stop, stopping.start], [[start[0].id], []]);
    assert.equal(stopping.busy, true);
    await s.call("POST", `/api/runner/runs/${start[0].id}/result`, { usage: [{ agent: "Pi", tokens: 10, costUsd: 1.2 }] });
    const next = (await poll()).start[0];
    assert.match(next.context, /Keep the old name/);
    assert.ok(Math.abs(next.budgetUsd - 0.3) < 0.001, String(next.budgetUsd));
    assert.equal(s.db.getJob(id).spentUsd, 1.2);
  });

  test("a task is done without a review when there is no usable one", async (t) => {
    const s = await setup(t, { agent: ["claude", "codex"] });
    const none = await s.ended(await s.add("NO-REVIEW"));
    assert.equal(none.column, "done", none.note);
    assert.equal(none.review, undefined);
    assert.equal(none.steps.items[2].status, "SKIPPED");
    // The user can turn the review off, and then there is no step for it.
    await s.call("PUT", "/api/governance/policy", { agentReview: false });
    const off = await s.ended(await s.add("Repair it"));
    assert.equal(off.column, "done", off.note);
    assert.equal(off.steps.items.length, 2);
    await s.call("PUT", "/api/governance/policy", { agentReview: true });
    await s.call("PATCH", "/api/agents/Codex", { enabled: false });
    assert.equal((await s.ended(await s.add("Repair it"))).steps.items.length, 2);
  });

  test("each agent gets the rules of the user, and the report tells what happened", async (t) => {
    const s = await setup(t, { agent: ["claude", "codex"] });
    assert.match((await s.call("PUT", "/api/rules", { rules: "x".repeat(4001) })).error, /4000/);
    await s.call("PUT", "/api/rules", { rules: "- Use pnpm" });
    await s.call("PUT", "/api/rules", { project: "my-app", rules: "- Keep the old API" });
    await s.call("PUT", "/api/rules", { project: "other-app", rules: "- A rule of a different project" });
    assert.equal((await s.call("GET", "/api/rules?project=my-app")).rules, "- Keep the old API");

    // A long context must not push out the rules.
    const done = await s.ended(await s.add("SAVE-PROMPT FIND-ONCE", { context: "word ".repeat(3000) }));
    const prompt = show(s, done.id, "prompt.txt");
    assert.match(prompt, /## Rules of the user\nFollow these rules[^\n]*\n- Use pnpm\n- Keep the old API/);
    assert.doesNotMatch(prompt, /different project/);
    await s.ended(await s.add("FIND-ALWAYS"));
    // After this task, Claude is at its limit, so no second agent can review.
    await s.ended(await s.add("AT-LIMIT"));

    const report = await s.call("GET", "/api/report");
    assert.deepEqual([report.tested, report.needsYou, report.running], [2, 1, 0]);
    assert.equal(report.handovers, 1);
    assert.equal(report.sentBack, 3);
    assert.deepEqual(report.agents.map((a) => a.name).sort(), ["Claude Code", "Codex"]);
    assert.ok(report.moments.some((m) => m.jobId === done.id && m.tone === "good" && /The tests passed/.test(m.text)));
    assert.match(report.markdown, /2 tasks done and tested, 1 for you to check/);
    assert.match(report.markdown, /1 handover to a different agent/);
    // Each task has a short story, and the task that needs the user comes first.
    const story = (title) => report.tasks.filter((t) => t.result === title).map((t) => t.story);
    assert.deepEqual(story("tested"), [
      "Codex found a problem. Claude Code repaired it. The tests passed.",
      "Claude Code stopped at its limit, and Codex continued. The tests passed.",
    ]);
    assert.deepEqual(story("needs_you"), ["Codex found a problem 2 times."]);
    assert.ok(report.markdown.indexOf("## For you to check") < report.markdown.indexOf("## Done and tested"));
    assert.match(report.markdown, /: Fixed the sum\.\n  - By Claude Code\. Codex found a problem\./);
    assert.doesNotMatch(report.markdown, /\n\n\n|\b0 /);
  });

  const edited = (s, id) => s.db.listEventsForJob(id, 100).some((e) => e.type === "agent.activity" && /sum\.js/.test(e.message));

  test("stop all pauses each agent and starts nothing until the user resumes", async (t) => {
    const s = await setup(t, { maxParallel: 3 });
    const mine = await s.add("SLOW work");
    await s.until(async () => (await s.call("GET", `/api/jobs/${mine}`)).live);
    await s.call("POST", `/api/jobs/${mine}/pause`);
    const ids = [await s.add("SLOW work"), await s.add("SLOW work")];
    for (const id of ids) await s.until(() => edited(s, id));

    assert.deepEqual((await s.call("POST", "/api/stop-all")).paused.sort(), [...ids].sort());
    assert.equal((await s.call("GET", "/api/board")).stopped, true);
    for (const id of ids) assert.deepEqual([(await s.card(id)).paused, (await s.card(id)).column], [true, "working"]);
    // The runner stops each agent, and the work is on the branches.
    for (const id of ids) await s.until(async () => (await s.call("GET", `/api/jobs/${id}`)).usage.length > 0);
    for (const id of ids) assert.match(show(s, id, "sum.js"), /part of the work/);

    // Nothing starts now: not a new task, not a message, and not the night.
    const next = await s.add("Repair it");
    await s.call("POST", `/api/jobs/${ids[0]}/message`, { text: "Hurry up" });
    assert.match((await s.call("POST", "/api/night/start")).error, /stopped/);
    await later(300);
    assert.equal(s.db.getJob(next).status, "QUEUED");
    assert.match((await s.card(next)).note, /All agents are stopped/);
    // A second stop keeps the list of the first one.
    await s.call("POST", "/api/stop-all");

    assert.deepEqual((await s.call("POST", "/api/resume-all")).resumed, [ids[1]]);
    assert.equal((await s.ended(next)).column, "done");
    assert.equal((await s.ended(ids[0])).column, "done");
    assert.equal(s.db.getJob(ids[1]).status, "RUNNING");
    assert.equal((await s.card(mine)).paused, true);
  });

  test("a runner that the user stops saves its work, and the task continues with the next runner", async (t) => {
    const s = await setup(t);
    const id = await s.add("SLOW work");
    await s.until(() => edited(s, id));
    s.child.kill("SIGINT");
    assert.equal(await new Promise((resolve) => s.child.once("exit", resolve)), 0);
    const card = await s.card(id);
    assert.equal(card.status, "QUEUED");
    assert.match(card.note, /Waits for a runner/);
    assert.match(show(s, id, "sum.js"), /part of the work/);
    s.startRunner();
    await s.until(() => s.db.getJob(id).status === "RUNNING");
    await s.call("POST", `/api/jobs/${id}/message`, { text: "Hurry up" });
    assert.equal((await s.ended(id)).column, "done");
  });

  test("a run that no runner took waits for the next runner", async () => {
    const broker = new RunnerBroker(new AgentLimits(new NightshiftDB(":memory:")), 60_000);
    const poll = { runnerId: "runner-1", agents: ["Pi"], repositories: ["my-app", "other"], onGitHub: [], runs: [] };
    broker.poll(poll);
    const first = broker.run({ jobId: "job_00000000", repository: "my-app" }, () => {});
    const [{ id }] = broker.poll(poll).start;
    const second = broker.run({ jobId: "job_00000001", repository: "other" }, () => {});
    const stopped = { usage: [], runnerStopped: true };
    broker.finish(id, stopped);
    assert.equal((await first).runnerStopped, true);
    assert.equal(broker.canRun("other"), false);
    assert.equal((await second).runnerStopped, true);
  });

  test("a runner that the user stops still sends a complete result", async (t) => {
    const s = await setup(t);
    // The service refuses the first result, as in a restart.
    const finish = s.broker.finish.bind(s.broker);
    let refused = 0;
    s.broker.finish = (id, result) => {
      if (result.test && (refused += 1) === 1) {
        s.child.kill("SIGINT");
        throw new Error("The service restarts");
      }
      return finish(id, result);
    };
    const id = await s.add("Repair it");
    const card = await s.ended(id);
    assert.equal(refused, 2);
    assert.equal(card.column, "done", card.note);
  });

  test("a stop during the review of a connector stays", async () => {
    const db = new NightshiftDB(":memory:");
    let scheduler;
    const broker = {
      onRecoveredResult: () => {},
      onReady: () => {},
      canRun: () => true,
      finishesEarlierRun: () => false,
      stop: () => {},
      canReview: () => false,
      run: async () => ({ usage: [], choices: [], summary: "Fixed.", diff: "+a", changes: { branch: "b", files: [{ path: "a", added: 1, removed: 0 }] }, test: { command: "npm test", passed: true, output: "", durationMs: 1 } }),
    };
    const connectors = {
      statusSummary: () => [{ connector: "openrouter", mode: "sprite_gateway" }],
      chatCompletion: async () => {
        scheduler.stopAll();
        return { content: '{"score":90,"verdict":"PASS","findings":[]}', model: "m", estimatedCostUsd: 0 };
      },
    };
    const jobs = new RepositoryJobs(db, broker, {}, connectors);
    scheduler = new JobScheduler(db, { list: () => [{ id: "any" }] }, {}, {}, {}, {}, 1, jobs);
    const { job, donePromise } = scheduler.createAndDispatchJob({ title: "Fix", objective: "Test objective", repository: { name: "my-app" } });
    assert.equal((await donePromise).status, "NEEDS_MORE_TIME", db.getJob(job.id).error);
    assert.equal(db.getJob(job.id).place.paused, true);
    assert.deepEqual(db.listVerificationsForJob(job.id), []);
  });

  test("the user can see, pause, and correct the work", async (t) => {
    const s = await setup(t, { maxParallel: 1 });
    const id = await s.add("SLOW TALKS SAVE-PROMPT");
    const detail = () => s.call("GET", `/api/jobs/${id}`);
    await s.until(async () => (await detail()).events.some((e) => e.type === "agent.says" && e.message === "I found the error in the sign."));
    assert.equal((await detail()).live.agent, "Claude Code");

    await s.call("POST", `/api/jobs/${id}/pause`);
    const paused = await s.card(id);
    assert.deepEqual([paused.column, paused.paused, paused.status], ["working", true, "NEEDS_MORE_TIME"]);
    assert.match((await s.call("POST", `/api/jobs/${id}/pause`)).error, /No agent works/);
    // The runner sends its last numbers after the stop. They must not change the task.
    await s.until(async () => (await detail()).usage.length > 0);
    assert.match((await s.card(id)).note, /^You paused this task/);
    // A paused task keeps no place, so the next task can run.
    const other = await s.ended(await s.add("Repair it"));
    assert.equal(other.column, "done", other.note);
    await s.call("POST", `/api/jobs/${id}/move`, { to: "working" });
    assert.equal((await s.card(id)).paused, true);

    assert.equal((await fetch(`${s.url}/api/jobs/${id}/message`, { method: "POST", body: "{}" })).status, 401);
    assert.match((await s.call("POST", `/api/jobs/${id}/message`, { text: " " })).error, /Write a message/);
    await s.call("POST", `/api/jobs/${id}/message`, { text: "Hurry up" });
    const done = await s.ended(id);
    assert.equal(done.column, "done", done.note);
    const prompt = show(s, id, "prompt.txt");
    assert.match(prompt, /Message from the user[^]*Hurry up/);
    assert.match(prompt, /An agent started this task and stopped before the end/);
    assert.match((await s.call("POST", `/api/jobs/${id}/message`, { text: "More" })).error, /No agent will work/);
  });

  test("a message to a working agent restarts it, and a paused task can resume without one", async (t) => {
    const s = await setup(t);
    const id = await s.add("SLOW work");
    const edits = () => s.until(async () => (await s.card(id)).steps.current === "Edits sum.js");
    await edits();
    await s.call("POST", `/api/jobs/${id}/pause`);
    await s.call("POST", `/api/jobs/${id}/continue`);
    await edits();
    assert.equal((await s.card(id)).paused, false);
    await s.call("POST", `/api/jobs/${id}/message`, { text: "Hurry up" });
    const done = await s.ended(id);
    assert.equal(done.column, "done", done.note);
    assert.match(show(s, id, "sum.js"), /a \+ b/);
  });

  test("an older runner gets no review", async (t) => {
    const s = await setup(t, { runner: false });
    const poll = (extra) => s.call("POST", "/api/runner/poll", { runnerId: "old-runner", agents: ["Pi", "Codex"], repositories: ["my-app"], ...extra });
    await poll();
    assert.equal(s.broker.canReview("my-app", "Pi"), false);
    await poll({ can: ["review"] });
    assert.equal(s.broker.canReview("my-app", "Pi"), true);
    void s.broker.review({ jobId: "job_00000000", repository: "my-app", title: "t", objective: "o", lastAttempt: true, timeLimitSec: 9, budgetUsd: 1 }, "Pi", () => undefined).catch(() => undefined);
    assert.deepEqual((await poll()).start, []);
    assert.deepEqual((await poll({ can: ["review"] })).start[0].agents, ["Codex"]);
  });

  test("a goal becomes parts, they run in order, and the goal has the work of all of them", async (t) => {
    const s = await setup(t, { agent: ["claude", "codex"] });
    const { id, card } = await goal(s, [
      { key: "d", title: "Last part", objective: "WRITE d.txt d", after: ["b", "c"] },
      { key: "a", title: "First part", objective: "WRITE a.txt a" },
      { key: "b", title: "Part b", objective: "WRITE b.txt b", after: ["a"] },
      { key: "c", title: "Part c", objective: "WRITE c.txt c", after: ["a"] },
    ]);
    assert.equal(card.column, "needs_you", card.note);
    assert.match(card.note, /4 parts/);
    // The planning run leaves no branch and no change.
    assert.equal(s.git("branch", "--list", "nightshift/*"), "");

    const { parts } = await s.call("POST", `/api/jobs/${id}/approve-plan`);
    assert.equal(parts.length, 4);
    const waiting = (await s.call("GET", "/api/board")).cards;
    assert.ok(waiting.every((c) => c.column === "tonight"));
    assert.equal((await s.card(parts[1])).note, 'Waits for "First part".');
    assert.match((await s.card(id)).note, /Waits for 4 parts/);

    await s.call("POST", "/api/night/start-selected", [id]);
    const done = await s.ended(id);
    assert.equal(done.column, "done", done.note);
    assert.deepEqual(done.parts.map((p) => p.column), ["done", "done", "done", "done"]);
    assert.deepEqual(files(s, `nightshift/${id}`), ["a.txt", "b.txt", "c.txt", "d.txt", "package.json", "sum.js", "test.js"]);
    assert.equal(done.changes.files.length, 5);
    // A part shows only its own change, also when it starts from two branches.
    const last = await s.card(parts[3]);
    assert.deepEqual(last.changes.files.map((f) => f.path), ["d.txt"]);
    assert.deepEqual(last.goal, { id, title: "The large goal", done: 4, total: 4 });
    assert.equal(last.canOpenPr, false);
    assert.equal(s.git("status", "--porcelain"), "");

    await s.call("POST", `/api/jobs/${id}/review`, { decision: "accept" });
    assert.equal((await s.card(parts[0])).acceptance, "ACCEPTED");
  });

  test("an agent repairs a conflict between parts, and a conflict that stays is never Done", async (t) => {
    const s = await setup(t);
    const parts = ["one", "two"].map((word) => ({ key: word, title: `Part ${word}`, objective: `WRITE shared.txt ${word}` }));
    for (const [words, column] of [["", "done"], ["LEAVE-CONFLICT", "attention"]]) {
      const { id } = await goal(s, parts, words);
      await s.call("POST", `/api/jobs/${id}/approve-plan`);
      await s.call("POST", "/api/night/start");
      const card = await s.ended(id);
      assert.equal(card.column, column, card.note);
      if (column === "done") assert.equal(show(s, id, "shared.txt"), "both");
      else assert.match(card.note, /conflicts in shared\.txt/);
    }
  });

  test("the user can change a plan, leave a part out, and remove a part", async (t) => {
    const s = await setup(t);
    const { id } = await goal(s, [
      { key: "a", title: "First part", objective: "WRITE a.txt a" },
      { key: "b", title: "Part b", objective: "WRITE b.txt b", after: ["a"] },
      { key: "c", title: "Part c", objective: "WRITE c.txt c", after: ["b"] },
      { key: "d", title: "Part d", objective: "WRITE d.txt d", after: ["c"] },
    ], "PLAN-TWICE");
    assert.equal((await s.call("GET", `/api/jobs/${id}`)).tasks[0].attempts, 2);
    assert.match((await s.call("POST", `/api/jobs/${id}/approve-plan`, { parts: [] })).error, /one or more/);
    const open = await fetch(`${s.url}/api/jobs/${id}/change-plan`, { method: "POST", body: "{}" });
    assert.equal(open.status, 401);

    await s.call("POST", `/api/jobs/${id}/change-plan`, { comment: "Use a better name" });
    const plan = await s.until(async () => { const { job } = await s.call("GET", `/api/jobs/${id}`); return job.status === "AWAITING_PLAN_APPROVAL" && job.goal.parts; });
    assert.equal(plan[0].title, "Changed part");

    const { parts } = await s.call("POST", `/api/jobs/${id}/approve-plan`, { parts: ["a", "c", "d"] });
    assert.equal((await s.card(parts[1])).note, 'Waits for "Changed part".');
    await s.call("POST", `/api/jobs/${parts[1]}/cancel`);
    assert.equal((await s.card(parts[2])).note, 'Waits for "Changed part".');
    await s.call("POST", `/api/jobs/${id}/move`, { to: "working" });
    const done = await s.ended(id);
    assert.equal(done.column, "done", done.note);
    assert.deepEqual(files(s, `nightshift/${id}`), ["a.txt", "d.txt", "package.json", "sum.js", "test.js"]);
  });

  test("a goal needs a correct plan, and it goes away with its parts", async (t) => {
    const s = await setup(t);
    const circle = [["a", "b"], ["b", "a"]].map(([key, after]) => ({ key, title: `Part ${key}`, objective: "Do the work", after: [after] }));
    for (const [parts, words, note] of [[circle, "", /cycle/], [[], "", /parts/], [circle, "PLAN-LINK", /no plan file/]]) {
      const { card } = await goal(s, parts, words);
      assert.equal(card.column, "attention");
      assert.match(card.note, note);
    }
    const { id } = await goal(s, [{ key: "a", title: "Part a", objective: "Do the work" }]);
    await s.call("POST", `/api/jobs/${id}/approve-plan`);
    await s.call("POST", `/api/jobs/${id}/cancel`);
    assert.ok(!(await s.call("GET", "/api/board")).cards.some((c) => c.title === "Part a"));
    assert.match((await s.call("POST", "/api/jobs", { title: "No project", objective: "Do the work", goal: true })).error, /project/);
  });

  test("a runner that does not know goals gets no goal", async (t) => {
    const s = await setup(t, { runner: false });
    const id = await s.add("Large work", { goal: true });
    const poll = (extra) => s.call("POST", "/api/runner/poll", { runnerId: "old-runner", agents: ["Pi"], repositories: ["my-app"], ...extra });
    assert.deepEqual((await poll()).start, []);
    assert.match((await s.card(id)).note, /too old for goals/);
    await poll({ can: ["goals"] });
    const { start } = await poll({ can: ["goals"] });
    assert.equal(start[0].mode, "plan");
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
    // Git can fail for a moment while the runner removes the folder.
    await s.until(() => { try { return s.git("worktree", "list").split("\n").length === 1; } catch { return false; } });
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
    const broker = new RunnerBroker(new AgentLimits(new NightshiftDB(":memory:")), 60);
    const poll = { runnerId: "runner-1", agents: ["Pi"], repositories: ["my-app"], onGitHub: [], runs: [] };
    broker.poll(poll);
    const run = broker.run({ jobId: "job_00000000", repository: "my-app" }, () => {});
    assert.equal(broker.poll(poll).start.length, 1);
    assert.deepEqual(broker.poll({ ...poll, runs: [{ id: "unknown", step: "change", activity: "", tokens: 0 }] }).stop, ["unknown"]);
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
      const { usage } = await s.call("GET", `/api/jobs/${good}`);
      // Cached input does not count.
      assert.deepEqual(usage.map((u) => [u.agent, u.tokens]), [[name, 50]]);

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

  test("the next agent continues when the first one is at its limit", async (t) => {
    const s = await setup(t, { agent: ["claude", "pi"] });
    const id = await s.add("AT-LIMIT");
    const card = await s.ended(id);
    assert.equal(card.column, "done", card.note);
    assert.equal(card.agent, "Pi");
    assert.match(show(s, id, "sum.js"), /a \+ b/);
    const { usage, events, job } = await s.call("GET", `/api/jobs/${id}`);
    assert.deepEqual(usage.map((u) => [u.agent, u.tokens, u.stopped]), [["Claude Code", 1000, "limit"], ["Pi", 50, undefined]]);
    assert.equal(job.spentUsd, 0.05);
    assert.ok(events.some((e) => e.message === "Claude Code reached the limit of its plan. Pi continued its work."));

    const { agents } = await s.call("GET", "/api/board");
    const claude = agents.find((a) => a.name === "Claude Code");
    assert.equal(claude.paused.why, "limit");
    assert.ok(Date.parse(claude.paused.until) > Date.now() + 7_000_000);
    assert.equal(claude.used.fiveHours, 1000);

    // The next task does not try the first agent again.
    const next = await s.add("Repair it");
    await s.ended(next);
    assert.deepEqual((await s.call("GET", `/api/jobs/${next}`)).usage.map((u) => u.agent), ["Pi"]);
  });

  test("an agent gets the memory that a different agent made in the same repository", async (t) => {
    const s = await setup(t, { agent: ["claude", "pi"] });
    const first = await s.ended(await s.add("Repair it"));
    assert.equal(first.agent, "Claude Code");
    const { memories } = await s.call("GET", "/api/memories");
    assert.deepEqual(memories.map((m) => [m.sourceAgent, m.category]), [["Claude Code", "verification"]]);

    // Claude Code is now above its limit, so Pi must take the next task.
    s.db.updateAgent("Claude Code", { allowance: { fiveHours: 1 } });
    const id = await s.add("SAVE-PROMPT");
    assert.equal((await s.ended(id)).agent, "Pi");
    const prompt = show(s, id, "prompt.txt");
    assert.match(prompt, /<advisory_shared_memory>/);
    assert.match(prompt, /by Claude Code\].*Fixed the sum\./);
  });

  test("tasks go to different agents, and the user can select, order, and turn off an agent", async (t) => {
    const s = await setup(t, { agent: ["claude", "pi", "opencode"] });
    const agents = async () => (await s.call("GET", "/api/board")).agents;
    await s.until(async () => (await agents()).length === 3);
    const working = (ids) => s.until(async () => {
      const cards = await Promise.all(ids.map((id) => s.card(id)));
      return cards.every((c) => c.column === "working" && c.agent) && cards.map((c) => c.agent);
    });
    const cancel = (ids) => Promise.all(ids.map((id) => s.call("POST", `/api/jobs/${id}/cancel`)));

    // Three tasks at the same time use three agents.
    const three = [await s.add("SLOW work"), await s.add("SLOW work"), await s.add("SLOW work")];
    assert.deepEqual((await working(three)).sort(), ["Claude Code", "OpenCode", "Pi"]);
    await cancel(three);

    // The order of the user decides who is first. A selected agent comes before the order.
    assert.match((await s.call("PUT", "/api/agents/order", { names: ["Other"] })).error, /names of the agents/);
    await s.call("PUT", "/api/agents/order", { names: ["OpenCode", "Pi", "Claude Code"] });
    assert.deepEqual((await agents()).map((a) => a.name), ["OpenCode", "Pi", "Claude Code"]);
    const byOrder = await s.add("SLOW work");
    assert.deepEqual(await working([byOrder]), ["OpenCode"]);
    await cancel([byOrder]);
    const selected = await s.add("SLOW work", { preferredAgent: "Claude Code" });
    assert.deepEqual(await working([selected]), ["Claude Code"]);
    await cancel([selected]);
    assert.match((await s.call("POST", "/api/jobs", { title: "Fix it", objective: "Fix the sum", preferredAgent: "Other" })).error, /does not know/);
    assert.match((await s.call("PATCH", `/api/jobs/${selected}`, { preferredAgent: "Other" })).error, /does not know/);
    assert.equal((await s.call("PATCH", `/api/jobs/${selected}`, { preferredAgent: null })).job.preferredAgent, undefined);

    // An agent that is off gets no work, also when the task selected it.
    await s.call("PATCH", "/api/agents/OpenCode", { enabled: false });
    const other = await s.add("SLOW work", { preferredAgent: "OpenCode" });
    assert.deepEqual(await working([other]), ["Pi"]);
    await cancel([other]);

    // When all agents are off, the task waits. It starts when one is on again.
    for (const name of ["Pi", "Claude%20Code"]) await s.call("PATCH", `/api/agents/${name}`, { enabled: false });
    const waits = await s.add("SLOW work");
    assert.match((await s.card(waits)).note, /All agents are off/);
    await s.call("PATCH", "/api/agents/Pi", { enabled: true });
    assert.deepEqual(await working([waits]), ["Pi"]);
    await cancel([waits]);
  });

  test("a later run gets the last steps of the agent that stopped", async (t) => {
    const s = await setup(t, { agent: ["claude", "pi"] });
    await s.until(async () => (await s.call("GET", "/api/board")).agents.length === 2);
    const id = await s.add("SLOW SAVE-PROMPT work", { preferredAgent: "Claude Code" });
    await s.until(async () => /sum\.js/.test((await s.card(id)).steps.current ?? ""));
    await s.call("POST", `/api/jobs/${id}/move`, { to: "more_time" });
    s.db.db.prepare("UPDATE jobs SET objective = 'SAVE-PROMPT', preferred_agent = 'Pi'").run();
    await s.call("POST", `/api/jobs/${id}/continue`);
    assert.equal((await s.ended(id)).agent, "Pi");
    assert.match(show(s, id, "prompt.txt"), /The last steps of Claude Code[^]*- .*sum\.js/);
  });

  test("an agent stops at the allowance of the user, and the task continues later", async (t) => {
    const s = await setup(t);
    await s.until(async () => (await s.call("GET", "/api/board")).agents.length === 1);
    assert.match((await s.call("PUT", "/api/agents/Claude%20Code/allowance", { fiveHours: 5 })).error, /number of tokens/);
    assert.match((await s.call("PUT", "/api/agents/Other/allowance", { fiveHours: 5000 })).error, /does not know/);
    await s.call("PUT", "/api/agents/Claude%20Code/allowance", { fiveHours: 5000 });
    const id = await s.add("HUNGRY");
    const waits = await s.until(async () => { const c = await s.card(id); return c.waitsUntil && c.status === "QUEUED" && c; });
    assert.equal(waits.column, "tonight");
    assert.match(waits.note, /at its limit/);
    assert.match(show(s, id, "sum.js"), /part of the work/);

    // The waiting task takes no place. When there is room again, it starts without the user.
    s.db.db.prepare("UPDATE jobs SET objective = 'Repair it'").run();
    await s.call("PUT", "/api/agents/Claude%20Code/allowance", { fiveHours: 1_000_000 });
    const card = await s.ended(id);
    assert.equal(card.column, "done", card.note);
    assert.deepEqual((await s.call("GET", `/api/jobs/${id}`)).usage.map((u) => u.stopped), ["allowance", undefined]);
  });

  test("a draft pull request opens only when the user asks for it", async (t) => {
    const s = await setup(t, { origin: "https://github.com/acme/my-app.git" });
    const id = await s.add("Repair it");
    const card = await s.ended(id);
    assert.equal(card.canOpenPr, true);
    const pushed = () => execFileSync("git", ["branch", "--list"], { cwd: path.join(s.tmp, "github.git"), encoding: "utf8" });
    assert.equal(pushed(), "");

    const { pullRequest } = await s.call("POST", `/api/jobs/${id}/pull-request`);
    assert.deepEqual(pullRequest, { url: "https://github.com/acme/my-app/pull/7", opened: true });
    assert.match(pushed(), new RegExp(`nightshift/${id}`));
    const gh = JSON.parse(fs.readFileSync(path.join(s.tmp, "bin", "gh.json"), "utf8"));
    assert.ok(gh.args.includes("--draft") && gh.args.includes("acme/my-app"));
    assert.match(gh.body, /Fixed the sum/);
    const after = await s.card(id);
    assert.equal(after.canOpenPr, false);
    assert.equal(after.pullRequest.url, pullRequest.url);

    const choice = await s.add("CHOICE");
    await s.ended(choice);
    assert.match((await s.call("POST", `/api/jobs/${choice}/pull-request`)).error, /completed task/);
  });

  test("the worker runs the tests again, when the user wants it", async (t) => {
    const s = await setup(t, { flags: ["--check-on-worker"], testScript: 'node test.js && node -e "if (process.env.ON_WORKER && require(\'fs\').existsSync(\'fail\')) process.exit(1)"' });
    const id = await s.add("Repair it");
    const card = await s.ended(id);
    assert.equal(card.column, "done", card.note);
    assert.deepEqual(card.checks, { passed: 2, total: 2 });
    assert.deepEqual(fs.readdirSync(path.join(s.workerDir, id)), []);

    fs.writeFileSync(path.join(s.repo, "fail"), "");
    s.git("add", "fail");
    s.git("commit", "-qm", "Fail on the worker");
    const other = await s.ended(await s.add("Repair it"));
    assert.equal(other.column, "attention");
    assert.match(other.note, /not on the worker/);
  });

  test("the limit messages of the agents give a time", () => {
    const now = new Date(2026, 0, 5, 14, 0);
    const minutes = (text) => { const at = readReset(text, now); return at && Math.round((Date.parse(at) - now) / 60_000); };
    assert.equal(minutes("Try again in 1 day 2 hours 5 minutes."), 1565);
    assert.equal(minutes("Rate limited, retry in 45s"), 1);
    assert.equal(minutes("You've hit your limit · resets 3pm"), 60);
    assert.equal(minutes("5-hour limit reached. Resets at 1:30 am"), 690);
    assert.equal(minutes(`usage limit reached|${now.getTime() / 1000 + 600}`), 10);
    assert.equal(minutes("Something else"), undefined);
    assert.equal(readFailure("Pi", "429 Too many requests").stopped, "limit");
    assert.equal(readFailure("Pi", "402 insufficient credits").stopped, "access");
    assert.equal(readFailure("Pi", "This model has a token limit of 8000").stopped, undefined);
  });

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
    if (!(await sandboxWorks())) return t.skip("This computer cannot start the sandbox here. Use macOS or Linux with bwrap.");
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-sandbox-")));
    const dirs = Object.fromEntries(["folder", "scratch", "state", "other"].map((name) => [name, path.join(tmp, name)]));
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
    const authFile = path.join(dirs.state, "auth.json");
    fs.writeFileSync(authFile, "{}");
    const writable = [authFile];
    const run = (script) => {
      const [command, args] = sandboxed("/bin/sh", ["-c", script], { ...dirs, readable: dirs.state, writable });
      return spawnSync(command, args, { cwd: dirs.folder }).status === 0;
    };
    if (process.platform === "darwin") {
      assert.ok(run("echo x > a.txt && echo x > ../scratch/a.txt && echo x > ../state/auth.json.lock"));
    } else {
      assert.ok(run("echo x > a.txt && echo x > ../scratch/a.txt && echo x > ../state/auth.json"));
    }
    assert.ok(!run("echo x > ../other/a.txt"));
    assert.ok(!run("echo x > ../state/settings.json"));
    // The names are enough. The test does not show or keep any content.
    for (const name of [".ssh", ".aws", ".claude"]) if (fs.existsSync(path.join(os.homedir(), name))) assert.ok(!run(`ls "${os.homedir()}/${name}"`), name);
  });

  test("persisted runs recover after ctrl restarts and OpenRouter connector reviews diffs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-recover-"));
    const dbPath = path.join(tmp, "nightshift.db");
    const db1 = new NightshiftDB(dbPath);
    const mockConnectors = {
      statusSummary: () => [{ connector: "openrouter", mode: "sprite_gateway", endpoint: "http://sprite.internal/v1/gateway/openrouter/test" }],
      chatCompletion: async () => ({
        content: JSON.stringify({ score: 94, verdict: "PASS", findings: ["Clean diff, tests pass."] }),
        model: "anthropic/claude-sonnet-4",
        mode: "sprite_gateway",
        estimatedCostUsd: 0.004,
        tokensUsed: 320,
      }),
    };
    const broker1 = new RunnerBroker(new AgentLimits(db1), 60_000, 55_000, db1, 45_000);
    const jobId = "job_1234abcd";
    db1.insertJob({
      id: jobId,
      title: "Recoverable fix",
      objective: "Fix addition bug",
      constraints: { maxBudgetUsd: 1.5, maxDurationSec: 300, maxTasks: 6, approvalMode: "stage_for_briefing" },
      allowedConnectors: [{ connector: "openrouter", allowedEndpoints: ["POST /chat/*"], blockedEndpoints: [] }],
      expectedDeliverables: [],
      acceptanceCriteria: [],
      trigger: { type: "on_demand" },
      status: "RUNNING",
      spentUsd: 0,
      simulateFailureOnce: false,
      priority: "normal",
      repository: { name: "demo-repo" },
      choices: [],
      createdAt: new Date().toISOString(),
    });
    db1.insertTasks([
      { id: "task_1", jobId, title: "Change the code", instructions: "Change", dependsOn: [], capabilityId: "software-engineer", runtime: "local_runner", connectorScopes: [], riskLevel: "WORKSPACE_WRITE", verifiers: [], attempts: 1, maxAttempts: 2, rollbackOnRetry: false, status: "RUNNING", spentUsd: 0 },
      { id: "task_2", jobId, title: "Run the tests", instructions: "Test", dependsOn: ["task_1"], capabilityId: "software-engineer", runtime: "local_runner", connectorScopes: [], riskLevel: "WORKSPACE_WRITE", verifiers: [], attempts: 0, maxAttempts: 2, rollbackOnRetry: false, status: "PENDING", spentUsd: 0 },
    ]);

    // Idle poll advises longer backoff so a Sprite can sleep
    const idleOrders = broker1.poll({ runnerId: "runner-alpha-1234", agents: ["Claude Code"], repositories: ["demo-repo"], onGitHub: [], runs: [] });
    assert.equal(idleOrders.nextPollMs, 45_000);

    // Start a run, capture its id, then simulate ctrl restart (fresh broker + repoJobs on same SQLite DB)
    void broker1.run(
      { jobId, repository: "demo-repo", title: "Recoverable fix", objective: "Fix addition bug", lastAttempt: false, timeLimitSec: 120, budgetUsd: 1.5 },
      () => undefined,
    );
    const busyOrders = broker1.poll({ runnerId: "runner-alpha-1234", agents: ["Claude Code"], repositories: ["demo-repo"], onGitHub: [], runs: [] });
    assert.equal(busyOrders.start.length, 1);
    assert.equal(busyOrders.nextPollMs, 2_000);
    const runId = busyOrders.start[0].id;
    broker1.close();
    db1.close();

    // Simulated restart: brand new DB handle, fresh RunnerBroker (empty RAM maps), fresh RepositoryJobs
    const db2 = new NightshiftDB(dbPath);
    const broker2 = new RunnerBroker(new AgentLimits(db2), 60_000, 55_000, db2, 45_000);
    new RepositoryJobs(db2, broker2, { writeFile: async () => ({ path: "", bytes: 0 }), exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }) }, mockConnectors);

    const accepted = broker2.finish(runId, {
      summary: "Fixed addition bug.",
      usage: [{ agent: "Claude Code", tokens: 1200, costUsd: 0.02 }],
      choices: [],
      stoppedBefore: "",
      changes: { branch: `nightshift/${jobId}`, files: [{ path: "sum.js", added: 1, removed: 1 }] },
      diff: "+export const sum = (a, b) => a + b;\n",
      test: { command: "npm test", passed: true, output: "ok", durationMs: 42 },
      timedOut: false,
      waits: false,
    });
    assert.equal(accepted, true);
    await new Promise((r) => setTimeout(r, 40));

    const recoveredJob = db2.getJob(jobId);
    assert.equal(recoveredJob.status, "COMPLETED");
    const verifications = db2.listVerificationsForJob(jobId);
    assert.equal(verifications.length, 1);
    assert.equal(verifications[0].criticReview?.score, 94);
    assert.equal(verifications[0].criticReview?.verdict, "PASS");
    broker2.close();
    db2.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

test("runner setup refreshes the board when offered folders change, even for paused agents", () => {
  const db = new NightshiftDB(":memory:");
  const limits = { paused: () => ({ why: "limit" }), isOn: () => true };
  const broker = new RunnerBroker(limits, 60000, 55000, db);
  const changes = [];
  db.events.on("change", () => changes.push(broker.repositories()));
  const poll = { runnerId: "runner-1", agents: ["Pi"], repositories: ["app"], onGitHub: [], runs: [] };
  broker.poll(poll);
  broker.poll(poll);
  broker.poll({ ...poll, repositories: ["app", "docs"] });
  broker.poll({ ...poll, repositories: ["docs", "app"] });
  assert.deepEqual(changes, [["app"], ["app", "docs"]]);
});
