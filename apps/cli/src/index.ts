#!/usr/bin/env node
import process from "node:process";
import { startRunner } from "./runner.js";

const BASE_URL = (process.env.NIGHTSHIFT_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const AUTH_TOKEN = process.env.NIGHTSHIFT_PASSWORD ?? "";

async function apiFetch<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (AUTH_TOKEN) headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.error ?? `HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data as T;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  console.log(`Nightshift CLI — Delegate overnight jobs from any terminal or coding agent

Usage:
  nightshift run "<objective>" [--title "..."] [--repo <name>] [--domain engineering|research|content] [--budget 1.5] [--approve-plan] [--hold] [--simulate-rollback] [--wait]
  nightshift runner [--repo <folder>]  Let Nightshift change code in your repositories. See: nightshift runner --help
  nightshift batch                   Queue the 3-workflow Nightshift demo batch
  nightshift start                   Start all tasks that wait on the board
  nightshift board                   Show Kanban status board of all jobs
  nightshift status <job-id>         Inspect tasks, checkpoints, artifacts, and receipts for a job
  nightshift briefing                Print your consolidated Morning Briefing
  nightshift approve <action-id>     Approve and execute a staged external action
  nightshift reject <action-id>      Reject a staged external action
  nightshift memory [query]          Search Shared Memory across jobs
  nightshift drill                   Run the two-Sprite security & checkpoint rollback drill
  nightshift setup-mcp               Print ready-to-paste MCP config for Claude Code, Codex, and Antigravity

Environment:
  NIGHTSHIFT_URL       Control plane URL (default: http://127.0.0.1:8080)
  NIGHTSHIFT_PASSWORD  Password of your Nightshift (needed when it runs on a Sprite)`);
}

async function cmdRun(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const objective = positional.join(" ").trim();
  if (!objective) {
    console.error('Error: objective is required. Example: nightshift run "Fix retry bug and stage Draft PR"');
    process.exit(1);
  }

  const title = typeof flags.title === "string" ? flags.title : objective.slice(0, 72);
  const domainHint = typeof flags.domain === "string" ? flags.domain : undefined;
  const maxBudgetUsd = typeof flags.budget === "string" ? Number(flags.budget) : 1.5;
  const approvalMode = flags["approve-plan"] ? "approve_plan" : "stage_for_briefing";
  const simulateFailureOnce = Boolean(flags["simulate-rollback"]);

  const { job } = await apiFetch<{ job: { id: string; title: string; status: string } }>("POST", "/api/jobs", {
    title,
    objective,
    domainHint,
    simulateFailureOnce,
    source: "CLI",
    repository: typeof flags.repo === "string" ? { name: flags.repo } : undefined,
    hold: Boolean(flags.hold),
    constraints: { maxBudgetUsd, maxDurationSec: 900, maxTasks: 6, approvalMode },
  });

  if (flags.json) {
    console.log(JSON.stringify(job, null, 2));
    return;
  }

  console.log(`Dispatched Nightshift job: ${job.id}`);
  console.log(`  Title:     ${job.title}`);
  console.log(`  Status:    ${job.status}`);
  console.log(`  Dashboard: ${BASE_URL}`);

  if (flags.wait) {
    process.stdout.write("Waiting for completion");
    for (let i = 0; i < 180; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const detail = await apiFetch<{ job: { status: string; summary?: string; error?: string } }>(
        "GET",
        `/api/jobs/${job.id}`,
      );
      if (["COMPLETED", "FAILED", "NEEDS_ATTENTION", "CANCELLED", "AWAITING_PLAN_APPROVAL"].includes(detail.job.status)) {
        console.log(`\nFinished (${detail.job.status}): ${detail.job.summary ?? detail.job.error ?? ""}`);
        return;
      }
      process.stdout.write(".");
    }
    console.log("\nStill running in background. Check with: nightshift status " + job.id);
  }
}

async function cmdBoard(jsonOut: boolean): Promise<void> {
  const { cards } = await apiFetch<{
    cards: Array<{ id: string; title: string; column: string; priority: string; note?: string }>;
  }>("GET", "/api/board");
  const inColumn = (key: string) => cards.filter((c) => c.column === key);
  const columns = {
    Tonight: inColumn("tonight"),
    Working: inColumn("working"),
    "Needs more time": inColumn("more_time"),
    "Needs attention": inColumn("attention"),
    "Needs you": inColumn("needs_you"),
    Done: inColumn("done"),
  };

  if (jsonOut) {
    console.log(JSON.stringify(columns, null, 2));
    return;
  }

  console.log(`Nightshift Kanban Board (${BASE_URL})\n`);
  for (const [col, items] of Object.entries(columns)) {
    console.log(`[${col}] (${items.length})`);
    if (items.length === 0) {
      console.log("  (empty)");
    } else {
      for (const j of items) {
        console.log(`  - ${j.id}  ${j.title}  (${j.priority})`);
      }
    }
    console.log("");
  }
}

async function cmdBriefing(jsonOut: boolean): Promise<void> {
  const b = await apiFetch<{
    headline: {
      completedJobs: number;
      runningJobs: number;
      pendingDecisions: number;
      verifiedChecksPassed: number;
      totalSpentUsd: number;
    };
    pendingActions: Array<{ id: string; title: string; connector: string; method: string; endpoint: string }>;
    completedBriefs: Array<{
      job: { id: string; title: string; summary?: string; changes?: { branch: string } };
      artifacts: Array<{ name: string; pathOrUri: string }>;
    }>;
  }>("GET", "/api/briefing");

  if (jsonOut) {
    console.log(JSON.stringify(b, null, 2));
    return;
  }

  console.log("Nightshift Morning Briefing");
  console.log("===========================");
  console.log(
    `Completed: ${b.headline.completedJobs} | Running: ${b.headline.runningJobs} | Decisions waiting: ${b.headline.pendingDecisions} | Checks passed: ${b.headline.verifiedChecksPassed} | Spend: $${b.headline.totalSpentUsd.toFixed(4)}\n`,
  );

  if (b.pendingActions.length > 0) {
    console.log("Decisions Waiting for Approval:");
    for (const a of b.pendingActions) {
      console.log(`  • [${a.id}] ${a.title} (${a.connector} ${a.method} ${a.endpoint})`);
      console.log(`    Approve: nightshift approve ${a.id}   |   Reject: nightshift reject ${a.id}`);
    }
    console.log("");
  }

  if (b.completedBriefs.length > 0) {
    console.log("Completed Deliverables:");
    for (const item of b.completedBriefs) {
      console.log(`  ✓ ${item.job.title} (${item.job.id})`);
      if (item.job.summary) console.log(`    ${item.job.summary}`);
      if (item.job.changes) console.log(`    Branch: ${item.job.changes.branch}`);
      if (item.artifacts.length > 0) {
        console.log(`    Artifacts: ${item.artifacts.map((x) => x.pathOrUri).join(", ")}`);
      }
    }
  }
}

async function cmdStatus(jobId: string, jsonOut: boolean): Promise<void> {
  if (!jobId) {
    console.error("Usage: nightshift status <job-id>");
    process.exit(1);
  }
  const d = await apiFetch<{
    job: { id: string; title: string; status: string; spentUsd: number; summary?: string };
    tasks: Array<{ title: string; status: string; capabilityId: string; attempts: number; preCheckpointId?: string }>;
    artifacts: Array<{ name: string; pathOrUri: string }>;
    stagedActions: Array<{ id: string; title: string; status: string }>;
  }>("GET", `/api/jobs/${jobId}`);

  if (jsonOut) {
    console.log(JSON.stringify(d, null, 2));
    return;
  }

  console.log(`${d.job.title} (${d.job.id}) — ${d.job.status} ($${d.job.spentUsd.toFixed(4)})`);
  if (d.job.summary) console.log(d.job.summary);
  console.log("\nTasks:");
  for (const t of d.tasks) {
    console.log(
      `  [${t.status}] ${t.title} (${t.capabilityId}, attempts=${t.attempts}${t.preCheckpointId ? `, cp=${t.preCheckpointId}` : ""})`,
    );
  }
  if (d.artifacts.length > 0) {
    console.log("\nArtifacts:");
    for (const a of d.artifacts) console.log(`  - ${a.pathOrUri}`);
  }
  if (d.stagedActions.length > 0) {
    console.log("\nStaged Actions:");
    for (const a of d.stagedActions) console.log(`  - [${a.status}] ${a.id}: ${a.title}`);
  }
}

function printMcpSetup(): void {
  const mcpPath = `${process.cwd()}/apps/mcp/dist/index.js`;
  console.log(`Add Nightshift to Claude Code, Codex, or Antigravity (MCP stdio):

{
  "mcpServers": {
    "nightshift": {
      "command": "node",
      "args": ["${mcpPath}"],
      "env": {
        "NIGHTSHIFT_URL": "${BASE_URL}"
      }
    }
  }
}

Once connected, just talk naturally in Claude / Codex / AGY:
  "Work on these overnight with Nightshift: fix the retry bug in src/retry.mjs,
   research top cloud agent sandboxes, and draft a launch thread from the results."
  "What's in my Nightshift morning briefing?"
  "Approve the staged Draft PR from Nightshift."`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseFlags(rest);
  const jsonOut = Boolean(flags.json);

  try {
    switch (cmd) {
      case "run":
        await cmdRun(rest);
        break;
      case "batch": {
        const res = await apiFetch("POST", "/api/demo/run-nightshift-batch");
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "runner":
        await startRunner(rest, apiFetch);
        break;
      case "start":
        console.log(JSON.stringify(await apiFetch("POST", "/api/night/start"), null, 2));
        break;
      case "board":
        await cmdBoard(jsonOut);
        break;
      case "briefing":
        await cmdBriefing(jsonOut);
        break;
      case "status":
        await cmdStatus(positional[0] ?? "", jsonOut);
        break;
      case "approve": {
        const id = positional[0];
        if (!id) throw new Error("Usage: nightshift approve <action-id>");
        const res = await apiFetch("POST", `/api/staged-actions/${id}/approve`);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "reject": {
        const id = positional[0];
        if (!id) throw new Error("Usage: nightshift reject <action-id>");
        const res = await apiFetch("POST", `/api/staged-actions/${id}/reject`);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "memory": {
        const q = encodeURIComponent(positional.join(" "));
        const res = await apiFetch("GET", `/api/memories${q ? `?q=${q}` : ""}`);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "drill": {
        const res = await apiFetch("POST", "/api/drill/security");
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "setup-mcp":
        printMcpSetup();
        break;
      case "-h":
      case "--help":
      case undefined:
        printHelp();
        break;
      default:
        // Natural-language shorthand: `nightshift "fix bug overnight"` -> delegates directly!
        await cmdRun([cmd, ...rest]);
        break;
    }
  } catch (err) {
    console.error(`Nightshift error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

void main();
