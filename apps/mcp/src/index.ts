#!/usr/bin/env node
/**
 * Nightshift MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
 * Connects Nightshift natively into Claude Code, Codex, Antigravity (AGY), Cursor, and Gemini CLI
 * so users can delegate overnight jobs and review their Morning Briefing in plain English.
 */
import process from "node:process";
import readline from "node:readline";

const BASE_URL = (process.env.NIGHTSHIFT_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const AUTH_TOKEN = process.env.NIGHTSHIFT_PASSWORD ?? "";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "nightshift_delegate_jobs",
    description:
      "Delegate one or more asynchronous background Jobs to Nightshift (running on Fly.io Sprites). Use this whenever the user asks to work on tasks overnight, in the background, while they sleep, or hand off engineering, research, or content deliverables to return to later.",
    inputSchema: {
      type: "object",
      properties: {
        jobs: {
          type: "array",
          description: "One or more independent jobs to queue on Nightshift.",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short clear title for the job." },
              objective: {
                type: "string",
                description: "Full natural-language objective, constraints, and expected deliverables.",
              },
              context: {
                type: "string",
                description: "Optional context such as repo path, branch, notes, or constraints.",
              },
              domainHint: {
                type: "string",
                enum: ["engineering", "research", "content"],
                description: "Optional domain hint; Nightshift also infers capabilities automatically.",
              },
              maxBudgetUsd: { type: "number", description: "Spend cap in USD (default 1.5)." },
              approvalMode: {
                type: "string",
                enum: ["stage_for_briefing", "approve_plan", "auto_safe"],
                description: "Default stage_for_briefing executes autonomously and stages external writes for morning approval.",
              },
              simulateFailureOnce: {
                type: "boolean",
                description: "Optional: simulate a first-attempt test failure to verify Sprite checkpoint rollback.",
              },
            },
            required: ["title", "objective"],
          },
          minItems: 1,
        },
      },
      required: ["jobs"],
    },
  },
  {
    name: "nightshift_morning_briefing",
    description:
      "Retrieve the user's consolidated Nightshift Morning Briefing: completed overnight jobs, verification receipts, pending external decisions awaiting approval, failures, total spend, and shared memories.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "nightshift_board",
    description:
      "List all Nightshift jobs grouped like a Kanban board (Queued, Running, Waiting for Decision, Completed, Failed).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "nightshift_job_status",
    description:
      "Inspect a specific Nightshift job's DAG tasks, Sprite checkpoints, deterministic verification receipts, artifacts, and recent execution logs.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The Nightshift job ID (e.g., job_a1b2c3d4)." },
      },
      required: ["jobId"],
    },
  },
  {
    name: "nightshift_decide_action",
    description:
      "Approve and execute (or reject) a staged external action from the Nightshift Morning Briefing (such as opening a Draft PR via GitHub Connector or posting to Slack).",
    inputSchema: {
      type: "object",
      properties: {
        actionId: { type: "string", description: "The staged action ID (e.g., act_1234abcd)." },
        decision: { type: "string", enum: ["approve", "reject"] },
      },
      required: ["actionId", "decision"],
    },
  },
  {
    name: "nightshift_search_memory",
    description:
      "Search Nightshift's persistent Shared Memory (FTS5) built across previous autonomous jobs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (leave empty for most recent memories)." },
      },
    },
  },
  {
    name: "nightshift_security_drill",
    description:
      "Run Nightshift's live Two-Sprite security & checkpoint rollback drill verifying zero provider API keys inside the worker, path traversal blocking, denied GitHub merges, and checkpoint restore.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

async function apiFetch(method: string, path: string, body?: unknown): Promise<unknown> {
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
    throw new Error(data.error ?? `Nightshift HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "nightshift_delegate_jobs": {
      const jobs = Array.isArray(args.jobs) ? (args.jobs as Array<Record<string, unknown>>) : [];
      if (jobs.length === 0) throw new Error("At least one job is required.");
      const created = [];
      for (const j of jobs) {
        const res = await apiFetch("POST", "/api/jobs", {
          title: String(j.title ?? "Nightshift Job"),
          objective: String(j.objective ?? ""),
          context: j.context ? String(j.context) : undefined,
          domainHint: j.domainHint ? String(j.domainHint) : undefined,
          simulateFailureOnce: Boolean(j.simulateFailureOnce),
          constraints: {
            maxBudgetUsd: typeof j.maxBudgetUsd === "number" ? j.maxBudgetUsd : 1.5,
            maxDurationSec: 900,
            maxTasks: 6,
            approvalMode: String(j.approvalMode ?? "stage_for_briefing"),
          },
        });
        created.push(res);
      }
      return {
        dispatchedCount: created.length,
        dashboardUrl: BASE_URL,
        jobs: created,
      };
    }

    case "nightshift_morning_briefing":
      return apiFetch("GET", "/api/briefing");

    case "nightshift_board": {
      const [{ jobs }, briefing] = (await Promise.all([
        apiFetch("GET", "/api/jobs"),
        apiFetch("GET", "/api/briefing"),
      ])) as [
        { jobs: Array<{ id: string; title: string; status: string; spentUsd: number }> },
        { pendingActions: Array<{ jobId: string }> },
      ];
      const pendingIds = new Set(briefing.pendingActions.map((a) => a.jobId));
      return {
        dashboardUrl: BASE_URL,
        columns: {
          queued_or_planning: jobs.filter((j) => ["QUEUED", "PLANNING"].includes(j.status)),
          running_or_verifying: jobs.filter((j) => ["RUNNING", "VERIFYING"].includes(j.status)),
          waiting_for_decision: jobs.filter(
            (j) =>
              j.status === "AWAITING_PLAN_APPROVAL" ||
              j.status === "NEEDS_ATTENTION" ||
              (j.status === "COMPLETED" && pendingIds.has(j.id)),
          ),
          completed: jobs.filter((j) => j.status === "COMPLETED" && !pendingIds.has(j.id)),
          failed_or_cancelled: jobs.filter((j) => ["FAILED", "CANCELLED"].includes(j.status)),
        },
      };
    }

    case "nightshift_job_status": {
      const jobId = String(args.jobId ?? "").trim();
      if (!jobId) throw new Error("jobId is required");
      return apiFetch("GET", `/api/jobs/${jobId}`);
    }

    case "nightshift_decide_action": {
      const actionId = String(args.actionId ?? "").trim();
      const decision = String(args.decision ?? "").trim();
      if (!actionId || (decision !== "approve" && decision !== "reject")) {
        throw new Error("actionId and decision ('approve' | 'reject') are required");
      }
      return apiFetch("POST", `/api/staged-actions/${actionId}/${decision}`);
    }

    case "nightshift_search_memory": {
      const q = encodeURIComponent(String(args.query ?? "").trim());
      return apiFetch("GET", `/api/memories${q ? `?q=${q}` : ""}`);
    }

    case "nightshift_security_drill":
      return apiFetch("POST", "/api/drill/security");

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  // Notifications have no id and expect no response
  if (req.id === undefined || req.id === null) return;

  try {
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "nightshift-mcp", version: "0.1.0" },
        },
      });
      return;
    }

    if (req.method === "ping") {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      return;
    }

    if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
      return;
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const toolName = String(params.name ?? "");
      const toolArgs = (params.arguments as Record<string, unknown>) ?? {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        });
      } catch (toolErr) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Nightshift tool error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`,
              },
            ],
          },
        });
      }
      return;
    }

    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcRequest;
    void handleRequest(parsed);
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  }
});
