import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import type { Agent, AgentResult } from "./agents/agent.js";
import { AGENTS } from "./agents/index.js";
import { sandboxWorks } from "./agents/sandbox.js";
import { runCommand } from "./process.js";
import { openRepository, Workspace, type Changes, type Repository } from "./workspace.js";

/** The parts of the runner messages that this file uses. The full types are in packages/core/src/runner.ts. */
interface RunRequest {
  id: string;
  jobId: string;
  repository: string;
  startFrom?: string;
  title: string;
  objective: string;
  context?: string;
  feedback?: string;
  lastAttempt: boolean;
  timeLimitSec: number;
  budgetUsd: number;
}

interface RunResult extends Partial<AgentResult> {
  changes?: Changes;
  diff?: string;
  test?: { command: string; passed: boolean; output: string; durationMs: number };
}

interface ActiveRun {
  jobId: string;
  step: "change" | "check";
  activity: string;
  stop: AbortController;
  done: Promise<void>;
}

type Send = <T>(method: string, path: string, body?: unknown) => Promise<T>;

interface OfferedRepository extends Repository {
  test?: string;
  setup?: string;
}

interface AgentChoice {
  agent: Agent;
  model?: string;
  sandbox: boolean;
}

const HELP = `Usage: nightshift runner [--agent <name>] [--model <name>] [--repo <folder>]... [--test "<command>"] [--setup "<command>"]

Lets Nightshift change code in your repositories with an agent on this computer.
Each task works in a separate copy, on its own branch. Your folder does not change, and nothing is pushed.

  --agent  The agent that does the work: ${Object.keys(AGENTS).join(", ")}. You can omit this if only one is installed.
  --model  The model of the agent, for example openrouter/<model> for pi. The default is the model of the agent.
  --repo   A Git repository to offer. Use it again for more repositories. The default is the current folder.
  --test   The command that checks a change. The default is "npm test", if package.json has a test script.
  --setup  The command that prepares a new copy. The default is "npm ci", if the repository has a package-lock.json.

  --no-sandbox  Run pi or opencode without the sandbox of Nightshift. The agent can then change every file of your user.`;

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** Texts from the computer can go to a board that other people see, so take out the name of the home folder. */
const hideHome = (text: string) => text.replaceAll(os.homedir(), "~");

const say = (text: string) => console.log(`${new Date().toLocaleTimeString()}  ${text}`);

/** The commands come from the user or from the user's own files. They never come from the control service. */
function defaultCommands(root: string): { test?: string; setup?: string } {
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: typeof scripts }).scripts ?? {};
  } catch {
    // Not a Node.js project.
  }
  return {
    test: scripts.test ? "npm test" : undefined,
    setup: fs.existsSync(path.join(root, "package-lock.json")) ? "npm ci" : undefined,
  };
}

function promptFor(request: RunRequest): string {
  return [
    `# ${request.title}`,
    request.objective,
    request.context && `## Context\n${request.context}`,
    request.feedback && `## The last attempt failed\nYour earlier changes are still in the folder. Fix this:\n${request.feedback}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function shell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal) {
  const started = Date.now();
  const res = await runCommand("/bin/sh", ["-c", command], { cwd, timeoutMs, signal });
  return { ...res, durationMs: Date.now() - started };
}

/** Does one attempt: prepares the copy, starts the agent, saves its changes, and runs the tests. */
async function doRun({ agent, model, sandbox }: AgentChoice, repo: OfferedRepository, request: RunRequest, run: ActiveRun): Promise<RunResult> {
  const deadline = Date.now() + request.timeLimitSec * 1000;
  const timeLeft = () => Math.max(1000, deadline - Date.now());
  const { signal } = run.stop;
  const workspace = new Workspace(repo, request.jobId);
  let keep = false;

  run.activity = "Prepares a copy of the repository";
  const isNew = await workspace.open(request.startFrom);
  try {
    if (isNew && repo.setup) {
      run.activity = `Runs ${repo.setup}`;
      const setup = await shell(repo.setup, workspace.folder, timeLeft(), signal);
      if (setup.timedOut) return { timedOut: true };
      if (setup.code !== 0) return { error: `The setup command "${repo.setup}" failed. ${setup.output.trim().slice(-800)}` };
    }

    run.activity = "Reads the task";
    const done = await agent.run({
      folder: workspace.folder,
      scratch: workspace.newScratch(),
      prompt: promptFor(request),
      timeoutMs: timeLeft(),
      budgetUsd: request.budgetUsd,
      model,
      sandbox,
      signal,
      onActivity: (text) => (run.activity = text),
    });
    // Save before the tests, so that files from the tests do not go into the commit.
    await workspace.save(request.title);
    const result: RunResult = { ...done, ...(await workspace.changes()) };
    if (done.error || done.timedOut || !repo.test || !result.changes?.files.length) return result;

    run.step = "check";
    run.activity = `Runs ${repo.test}`;
    const test = await shell(repo.test, workspace.folder, timeLeft(), signal);
    if (test.timedOut) return { ...result, timedOut: true };
    const passed = test.code === 0;
    keep = !passed && !request.lastAttempt;
    return { ...result, test: { command: repo.test, passed, output: hideHome(test.output.trim()).slice(-8000), durationMs: test.durationMs } };
  } finally {
    if (!keep) {
      await workspace.save(`${request.title} (not finished)`).catch(() => undefined);
      await workspace.close().catch((err: Error) => say(`Could not remove the copy: ${err.message}`));
    }
  }
}

async function selectAgent(name?: string): Promise<Agent> {
  if (name !== undefined) {
    if (Object.hasOwn(AGENTS, name)) return AGENTS[name]!;
    throw new Error(`Unknown agent "${name}". Use one of these: ${Object.keys(AGENTS).join(", ")}`);
  }
  const found = await Promise.all(Object.entries(AGENTS).map(([key, a]) => a.detect().then(() => [key], () => [])));
  const names = found.flat();
  if (names.length === 1) return AGENTS[names[0]!]!;
  // Do not guess. Each agent has its own login and its own cost.
  if (names.length > 1) throw new Error(`Select the agent that does the work: --agent ${names.join(" | ")}`);
  throw new Error(`No agent is installed on this computer. Install one of these: ${Object.keys(AGENTS).join(", ")}`);
}

export async function startRunner(args: string[], send: Send): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: "string", multiple: true },
      test: { type: "string" },
      setup: { type: "string" },
      model: { type: "string" },
      agent: { type: "string" },
      "no-sandbox": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(HELP);

  const repositories = new Map<string, OfferedRepository>();
  for (const folder of values.repo ?? ["."]) {
    const repo = await openRepository(folder);
    if (!/^[\w-][\w.-]{0,99}$/.test(repo.name)) throw new Error(`Rename the folder "${repo.name}". Use letters, numbers, "-", "_", and "."`);
    if (repositories.has(repo.name)) throw new Error(`Two repositories have the name ${repo.name}`);
    const defaults = defaultCommands(repo.root);
    repositories.set(repo.name, { ...repo, test: values.test ?? defaults.test, setup: values.setup ?? defaults.setup });
  }
  const agent = await selectAgent(values.agent);
  const version = await agent.detect().catch(() => {
    throw new Error(`${agent.name} is not installed on this computer. Install it, log in, then start the runner again.`);
  });
  const sandbox = agent.needsSandbox && !values["no-sandbox"];
  if (sandbox && !(await sandboxWorks())) {
    throw new Error(
      `${agent.name} has no sandbox, and Nightshift cannot start its own here. It works on macOS, in a normal terminal. To run without a sandbox, add --no-sandbox.`,
    );
  }
  const choice: AgentChoice = { agent, model: values.model, sandbox };

  console.log(`Nightshift runner, with ${agent.name} ${version}${values.model ? `, model ${values.model}` : ""}\n`);
  if (agent.needsSandbox && !sandbox) console.log("  WARNING: The agent has no sandbox. It can change every file of your user.\n");
  for (const r of repositories.values()) {
    console.log(`  ${r.name}\n    Folder  ${r.root}\n    Setup   ${r.setup || "none"}\n    Tests   ${r.test || "none. Nightshift cannot check changes here."}`);
  }
  console.log("\nLeave this window open, and keep the computer awake. Press Ctrl+C to stop.\n");

  const runnerId = crypto.randomUUID();
  const active = new Map<string, ActiveRun>();
  const quit = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => quit.abort());

  const start = (request: RunRequest) => {
    const repo = repositories.get(request.repository);
    if (!repo || !/^job_[0-9a-f]{8}$/.test(request.jobId)) return;
    // A stopped run of the same job must leave the copy first.
    const earlier = [...active.values()].filter((r) => r.jobId === request.jobId).map((r) => r.done);
    const run: ActiveRun = { jobId: request.jobId, step: "change", activity: "", stop: new AbortController(), done: Promise.resolve() };
    active.set(request.id, run);
    run.done = (async () => {
      await Promise.all(earlier);
      say(`Starts  ${request.title}`);
      const result = await doRun(choice, repo, request, run).catch((err: Error): RunResult => ({ error: err.message }));
      if (result.error) result.error = hideHome(result.error);
      if (run.stop.signal.aborted) return say(`Stopped ${request.title}`);
      const state = result.error ? "Failed " : result.timedOut ? "No time" : result.test?.passed ? "Passed " : "Ended  ";
      say(`${state} ${request.title}`);
      for (let i = 0; i < 20 && !run.stop.signal.aborted; i += 1) {
        try {
          return await send("POST", `/api/runner/runs/${request.id}/result`, result);
        } catch (err) {
          if (i === 0) say(`Could not send the result, tries again: ${(err as Error).message}`);
          await wait(3000, run.stop.signal);
        }
      }
    })().finally(() => active.delete(request.id)) as Promise<void>;
  };

  const idleMs = Number(process.env.NIGHTSHIFT_POLL_MS) || 3000;
  let connected: boolean | undefined;
  while (!quit.signal.aborted) {
    try {
      const { start: requests, stop } = await send<{ start: RunRequest[]; stop: string[] }>("POST", "/api/runner/poll", {
        runnerId,
        agent: agent.name,
        repositories: [...repositories.keys()],
        runs: [...active].map(([id, { step, activity }]) => ({ id, step, activity: hideHome(activity).slice(0, 300) })),
      });
      if (!connected) say("Connected. Waits for work.");
      connected = true;
      for (const id of stop) active.get(id)?.stop.abort();
      requests.forEach(start);
    } catch (err) {
      if (connected !== false) say(`No connection to Nightshift, tries again: ${(err as Error).message}`);
      connected = false;
    }
    await wait(active.size > 0 ? Math.min(1000, idleMs) : idleMs, quit.signal);
  }

  say("Stops and saves the work.");
  for (const run of active.values()) run.stop.abort();
  await Promise.all([...active.values()].map((r) => r.done));
  process.exit(0);
}
