#!/usr/bin/env node
/**
 * Nightshift MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
 * Connects Nightshift natively into Claude Code, Codex, Antigravity (AGY), Cursor, and Gemini CLI
 * so users can delegate overnight jobs and review their Morning Briefing in plain English.
 */
import process from "node:process";
import readline from "node:readline";

import { loadConfig } from "../../cli/dist/config.js";

const { url: BASE_URL, password: AUTH_TOKEN } = loadConfig();


interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/** Name of the connected agent, from the MCP initialize request. */
let clientName = "";

const TOOLS = [
  {
    name: "nightshift_delegate_jobs",
    description:
      "Add one or more tasks to the Nightshift board (running on Fly.io Sprites). Use this when the user asks to work on tasks overnight, in the background, or while they sleep. Before you call it, ask the user every question that could stop the work at night. The tasks wait on the board until the user agrees and you call nightshift_start_night.",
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
              repository: {
                type: "string",
                description:
                  "Set this when the task changes code in a Git repository on the user's computer. Use the folder name only, for example my-app. The user must run `nightshift runner --agent <claude|codex|opencode|pi>` in that folder. The result is a tested branch, and nothing is pushed.",
              },
              goal: {
                type: "boolean",
                description:
                  "Set true for a large goal that needs more than one agent. Needs a repository. An agent makes a plan with parts now, and the user approves it before the night, here with nightshift_review_plan or on the board. Do not set it for a small task.",
              },
              agent: {
                type: "string",
                description:
                  "The agent of the runner that works first, for example Claude Code. For a goal, this agent makes the plan. Needs a repository. Set it only when the user names an agent.",
              },
              domainHint: {
                type: "string",
                enum: ["engineering", "research", "content"],
                description: "Optional domain hint; Nightshift also infers capabilities automatically.",
              },
              priority: { type: "string", enum: ["high", "normal", "low"], description: "Order of the work. Default normal." },
              timeLimitMinutes: {
                type: "number",
                description: "Time limit for the task, 5 to 240 minutes. A task at its limit moves aside, so it does not block the others. Default 15.",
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
        startNow: {
          type: "boolean",
          description: "Start without waiting for the user to agree to the board. Use only when the user asks for it. Default false.",
        },
      },
      required: ["jobs"],
    },
  },
  {
    name: "nightshift_review_plan",
    description:
      "Show, approve, or change the plan of a large goal. First use show, and give the user the parts as a short numbered list. Use approve or change only when the user says so, never by your own decision.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job ID of the goal." },
        decision: { type: "string", enum: ["show", "approve", "change"] },
        removeParts: { type: "array", items: { type: "string" }, description: "For approve: the keys of the parts that the user does not want." },
        comment: { type: "string", description: "For change: what the user wants in the new plan. An agent then makes the plan again." },
      },
      required: ["jobId", "decision"],
    },
  },
  {
    name: "nightshift_start_night",
    description:
      "Start all tasks that wait on the Nightshift board. Call this only after the user saw the board and agreed to it. Then tell the user that they can go to sleep.",
    inputSchema: { type: "object", properties: {} },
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
    name: "nightshift_rules",
    description:
      "Read or replace the standing rules that every Nightshift coding agent must follow, for example \"Use pnpm\" or \"Do not edit the migrations folder\". Without `rules`, it reads them. To add a rule, read first, then send the old rules together with the new one.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Repository folder name or GitHub owner/name. Leave it out for the rules of all projects." },
        rules: { type: "string", description: "The full new text, with one rule in each line. An empty text removes all rules." },
      },
    },
  },
  {
    name: "nightshift_board",
    description:
      "Show the Nightshift board: tonight, working, more_time, attention (review a choice or a failure), needs_you (stopped before an action that is not easy to undo), and done.",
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
    name: "nightshift_control_job",
    description:
      "Pause a task that an agent works on, resume it, or send the agent a message. Use this when the user wants to stop, continue, or correct the work, for example 'tell it to keep the old API'. With a message, the agent saves its work and continues with the message. A task that did not start yet keeps the message for its start. To see what the agent does now, use nightshift_job_status.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job ID from nightshift_board." },
        action: { type: "string", enum: ["pause", "resume", "message"] },
        message: { type: "string", description: "For message: what the agent must know or change." },
      },
      required: ["jobId", "action"],
    },
  },
  {
    name: "nightshift_stop_all",
    description:
      "Stop all Nightshift agents on all computers and save their work, for example when the user says 'stop everything'. No task starts until you call it with resume. For one task, use nightshift_control_job.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["stop", "resume"] } },
      required: ["action"],
    },
  },
  {
    name: "nightshift_set_allowance",
    description:
      "Set how many tokens an agent of the runner can use, so that Nightshift does not use the full plan of the user. Ask the user for the amount before the night starts. nightshift_board shows the agents, their use, and their allowance. At its allowance, an agent stops, its work is saved, and the next agent continues.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The name from nightshift_board, for example Claude Code." },
        tokensPer5Hours: { type: "number", description: "The most tokens in 5 hours. Omit it for no allowance." },
        tokensPerWeek: { type: "number", description: "The most tokens in 7 days. Omit it for no allowance." },
      },
      required: ["agent"],
    },
  },
  {
    name: "nightshift_open_pull_request",
    description:
      "Push the tested branch of a completed task and open a draft pull request, with the GitHub login on the user's computer. Call this only when the user asks for it.",
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
  },
  {
    name: "nightshift_decide_action",
    description:
      "Approve and execute (or reject) a staged external action from the Nightshift Morning Briefing (such as opening a Draft PR via the GitHub Connector).",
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
    name: "nightshift_review_job",
    description:
      "Record explicit human acceptance of a verified job, or request changes so Nightshift preserves job identity and continues revision N+1 on the next shift.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The Nightshift job ID (e.g., job_a1b2c3d4)." },
        decision: { type: "string", enum: ["accept", "request_changes"] },
        comment: { type: "string", description: "Human review feedback or changes requested." },
        addedCriteria: {
          type: "array",
          items: { type: "string" },
          description: "Optional new acceptance criteria to append for the next shift.",
        },
        hold: {
          type: "boolean",
          description: "When requesting changes, hold in Tonight for the next shift (default true).",
        },
      },
      required: ["jobId", "decision"],
    },
  },
  {
    name: "nightshift_triage_github",
    description:
      "Inspect open untriaged GitHub issues (excluding issues already marked with nightshift-triaged), evaluate clarity/staleness/labels deterministically (with optional LLM enrichment), and return batched MCQs to ask the user before queuing work.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "GitHub repository in owner/name format." },
        repositoryName: { type: "string", description: "Optional connected Local Runner folder name." },
        useLlm: { type: "boolean", description: "Optional LLM enrichment (consumes budget; default false)." },
        staleDays: { type: "number", description: "Days of inactivity before an issue counts as stale (default 30)." },
      },
      required: ["repo"],
    },
  },
  {
    name: "nightshift_apply_triage",
    description:
      "Apply the user's MCQ answers from nightshift_triage_github to queue selected issues on the board, stage stale-issue replies/closures, and stage (or optionally auto-apply) the reversible nightshift-triaged label.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The triage session ID returned by nightshift_triage_github." },
        answers: {
          type: "object",
          description: "Map of questionId -> array of chosen option IDs (e.g. { focus: ['cat:bug'], stale: ['skip'], triaged_label: ['stage_label'] }).",
        },
        repositoryName: { type: "string", description: "Optional Local Runner folder name to link queued jobs to." },
        autoApplyTriageLabels: {
          type: "boolean",
          description: "Optional per-workspace opt-in to auto-apply ONLY the reversible nightshift-triaged label (default false).",
        },
      },
      required: ["sessionId", "answers"],
    },
  },
  {
    name: "nightshift_governance",
    description:
      "Inspect or update Nightshift's deterministic resource governance policy: daytime reserve % (default 20%), graceful checkpoint headroom % (default 5%), morning cutoff (HH:MM), reported vs estimated usage, and active reservations.",
    inputSchema: {
      type: "object",
      properties: {
        daytimeReservePct: { type: "number", description: "Optional: update daytime reserve percentage (0-80)." },
        gracefulHeadroomPct: { type: "number", description: "Optional: update checkpoint headroom percentage (0-25)." },
        morningCutoff: { type: "string", description: "Optional: update morning cutoff in HH:MM 24h format (or empty string to clear)." },
        maxShiftCostUsd: { type: "number", description: "Optional: set shift USD cap across API providers." },
        agentReview: { type: "boolean", description: "Optional: let a different agent review each tested change (default true)." },
      },
    },
  },
  {
    name: "nightshift_search_memory",
    description:
      "Search Nightshift's centralized Shared Memory (FTS5) built across agents and shifts — use this when continuing work from another agent or checking workspace conventions, architecture decisions, and handoff notes.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (leave empty for most recent memories)." },
        workspace: { type: "string", description: "Optional project slug or repository name to filter by." },
        scope: { type: "string", enum: ["task", "workspace", "user"], description: "Optional memory scope filter." },
      },
    },
  },
  {
    name: "nightshift_save_memory",
    description:
      "Save a scoped handoff note, architectural decision, convention, or rejected approach into Nightshift's centralized cross-agent memory so another agent (OpenCode, Claude Code, Codex, AGY) can continue seamlessly if you hit a context or token limit.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short summary title of the memory or handoff note." },
        content: { type: "string", description: "Concrete details: what was done, what remains, decisions made, or conventions to follow." },
        scope: { type: "string", enum: ["task", "workspace", "user"], description: "Default 'workspace'. Use 'task' for one-off handoffs and 'user' for cross-project preferences." },
        workspace: { type: "string", description: "Project slug or repository name (e.g. my-app or owner/repo)." },
        category: {
          type: "string",
          enum: ["handoff", "convention", "architecture", "preference", "rejected_approach", "verification", "general"],
          description: "Memory category (default 'handoff').",
        },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title", "content"],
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
    redirect: "error",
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

/** Finds the full name of an agent, so that "claude" also finds "Claude Code". */
async function findAgent(wanted: string): Promise<string> {
  const { agents } = (await apiFetch("GET", "/api/board")) as { agents: Array<{ name: string }> };
  const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const found = agents.filter(({ name }) => plain(name).startsWith(plain(wanted)));
  if (found.length === 1 && plain(wanted)) return found[0]!.name;
  throw new Error(
    agents.length ? `Nightshift does not know the agent "${wanted}". It knows ${agents.map((a) => a.name).join(", ")}.` : 'No runner is connected. Ask the user to run "nightshift runner" in the project folder.',
  );
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "nightshift_delegate_jobs": {
      const jobs = Array.isArray(args.jobs) ? (args.jobs as Array<Record<string, unknown>>) : [];
      if (jobs.length === 0) throw new Error("At least one job is required.");
      const agents = await Promise.all(jobs.map((j) => (j.agent ? findAgent(String(j.agent)) : undefined)));
      const created = [];
      for (const [i, j] of jobs.entries()) {
        const res = await apiFetch("POST", "/api/jobs", {
          title: String(j.title ?? "Nightshift Job"),
          objective: String(j.objective ?? ""),
          context: j.context ? String(j.context) : undefined,
          repository: j.repository ? { name: String(j.repository) } : undefined,
          domainHint: j.domainHint ? String(j.domainHint) : undefined,
          simulateFailureOnce: Boolean(j.simulateFailureOnce),
          priority: j.priority,
          source: clientName || undefined,
          goal: j.goal === true || undefined,
          preferredAgent: agents[i],
          // The plan is made now, so that the user can approve it before the night.
          hold: args.startNow !== true && j.goal !== true,
          constraints: {
            maxBudgetUsd: typeof j.maxBudgetUsd === "number" ? j.maxBudgetUsd : 1.5,
            maxDurationSec:
              typeof j.timeLimitMinutes === "number" ? Math.round(Math.min(240, Math.max(5, j.timeLimitMinutes)) * 60) : 900,
            maxTasks: 6,
            approvalMode: String(j.approvalMode ?? "stage_for_briefing"),
          },
        });
        created.push(res);
      }
      const { repositories } = (await apiFetch("GET", "/api/board")) as { repositories: string[] };
      const wanted = new Set(jobs.flatMap((j) => (j.repository ? [String(j.repository)] : [])));
      const missing = [...wanted].filter((name) => !repositories.includes(name));
      return {
        dispatchedCount: created.length,
        nextStep:
          (missing.length > 0 ? `No runner offers ${missing.join(", ")}. Tell the user to run "nightshift runner" in that folder. ` : "") +
          (jobs.some((j) => j.goal === true) ? "An agent makes the plan for each goal now. When it is ready, show it with nightshift_review_plan and ask the user to approve it. " : "") +
          (args.startNow === true
            ? "The tasks started."
            : "Show this list to the user. When they agree, call nightshift_start_night."),
        dashboardUrl: BASE_URL,
        jobs: created,
      };
    }

    case "nightshift_review_plan": {
      const route = `/api/jobs/${encodeURIComponent(String(args.jobId ?? ""))}`;
      const { job } = (await apiFetch("GET", route)) as {
        job: { title: string; status: string; note?: string; goal?: { approved: boolean; parts: Array<{ key: string; title: string; objective: string; after: string[] }> } };
      };
      if (!job.goal) throw new Error("This task is not a large goal, so it has no plan to approve.");
      if (args.decision === "change") {
        await apiFetch("POST", `${route}/change-plan`, { comment: String(args.comment ?? "") });
        return { nextStep: "An agent makes a new plan now. Show it to the user when it is ready." };
      }
      const { parts, approved } = job.goal;
      if (args.decision === "show") {
        const nextStep = approved ? "The user approved this plan." : parts.length ? "Show the parts. Ask the user to approve, to remove parts, or to change the plan." : "The plan is not ready. Look again later.";
        return { title: job.title, status: job.status, approved, parts, nextStep };
      }
      if (args.decision !== "approve") throw new Error("decision must be show, approve, or change");
      const remove = Array.isArray(args.removeParts) ? args.removeParts.map(String) : [];
      const unknown = remove.filter((key) => !parts.some((p) => p.key === key));
      if (unknown.length) throw new Error(`The plan has no part ${unknown.join(", ")}. The parts are ${parts.map((p) => p.key).join(", ")}.`);
      const result = (await apiFetch("POST", `${route}/approve-plan`, { parts: parts.map((p) => p.key).filter((key) => !remove.includes(key)) })) as object;
      return { ...result, nextStep: "The parts wait on the board. When the user agrees, call nightshift_start_night." };
    }

    case "nightshift_start_night":
      return apiFetch("POST", "/api/night/start");

    case "nightshift_morning_briefing": {
      const [report, briefing] = (await Promise.all([apiFetch("GET", "/api/report"), apiFetch("GET", "/api/briefing")])) as [{ markdown: string }, object];
      return { report: report.markdown, ...briefing };
    }

    case "nightshift_rules": {
      const project = String(args.project ?? "");
      return args.rules === undefined
        ? apiFetch("GET", `/api/rules?project=${encodeURIComponent(project)}`)
        : apiFetch("PUT", "/api/rules", { project, rules: args.rules });
    }

    case "nightshift_board": {
      const board = (await apiFetch("GET", "/api/board")) as { cards: Array<{ column: string }>; repositories: string[]; agents: unknown[] };
      const columns: Record<string, unknown[]> = {};
      for (const card of board.cards) (columns[card.column] ??= []).push(card);
      return { dashboardUrl: BASE_URL, repositories: board.repositories, agents: board.agents, columns };
    }

    case "nightshift_job_status": {
      const jobId = String(args.jobId ?? "").trim();
      if (!jobId) throw new Error("jobId is required");
      return apiFetch("GET", `/api/jobs/${jobId}`);
    }

    case "nightshift_control_job": {
      const route = `/api/jobs/${encodeURIComponent(String(args.jobId ?? ""))}`;
      if (args.action === "message") return apiFetch("POST", `${route}/message`, { text: String(args.message ?? "") });
      if (args.action !== "pause" && args.action !== "resume") throw new Error("action must be pause, resume, or message");
      return apiFetch("POST", `${route}/${args.action === "pause" ? "pause" : "continue"}`);
    }

    case "nightshift_stop_all":
      if (args.action !== "stop" && args.action !== "resume") throw new Error("action must be stop or resume");
      return apiFetch("POST", `/api/${args.action}-all`);

    case "nightshift_set_allowance": {
      const tokens = (value: unknown) => (typeof value === "number" ? Math.round(value) : null);
      return apiFetch("PUT", `/api/agents/${encodeURIComponent(String(args.agent ?? ""))}/allowance`, {
        fiveHours: tokens(args.tokensPer5Hours),
        week: tokens(args.tokensPerWeek),
      });
    }

    case "nightshift_open_pull_request":
      return apiFetch("POST", `/api/jobs/${encodeURIComponent(String(args.jobId ?? ""))}/pull-request`);

    case "nightshift_decide_action": {
      const actionId = String(args.actionId ?? "").trim();
      const decision = String(args.decision ?? "").trim();
      if (!actionId || (decision !== "approve" && decision !== "reject")) {
        throw new Error("actionId and decision ('approve' | 'reject') are required");
      }
      return apiFetch("POST", `/api/staged-actions/${actionId}/${decision}`);
    }

    case "nightshift_review_job": {
      const jobId = String(args.jobId ?? "").trim();
      const decision = String(args.decision ?? "").trim();
      if (!jobId || (decision !== "accept" && decision !== "request_changes")) {
        throw new Error("jobId and decision ('accept' | 'request_changes') are required");
      }
      return apiFetch("POST", `/api/jobs/${encodeURIComponent(jobId)}/review`, {
        decision,
        comment: typeof args.comment === "string" ? args.comment : undefined,
        addedCriteria: Array.isArray(args.addedCriteria) ? args.addedCriteria.map(String) : undefined,
        hold: args.hold !== false,
      });
    }

    case "nightshift_triage_github":
      return apiFetch("POST", "/api/triage/github", {
        repo: String(args.repo ?? "").trim(),
        repositoryName: typeof args.repositoryName === "string" ? args.repositoryName : undefined,
        useLlm: args.useLlm === true,
        staleDays: typeof args.staleDays === "number" ? args.staleDays : undefined,
      });

    case "nightshift_apply_triage": {
      const sessionId = String(args.sessionId ?? "").trim();
      if (!sessionId) throw new Error("sessionId is required");
      return apiFetch("POST", `/api/triage/${encodeURIComponent(sessionId)}/apply`, {
        answers: (args.answers as Record<string, string[]>) ?? {},
        repositoryName: typeof args.repositoryName === "string" ? args.repositoryName : undefined,
        autoApplyTriageLabels:
          typeof args.autoApplyTriageLabels === "boolean" ? args.autoApplyTriageLabels : undefined,
      });
    }

    case "nightshift_governance": {
      const hasUpdate =
        args.daytimeReservePct !== undefined ||
        args.gracefulHeadroomPct !== undefined ||
        args.morningCutoff !== undefined ||
        args.maxShiftCostUsd !== undefined ||
        args.agentReview !== undefined;
      if (hasUpdate) {
        await apiFetch("PUT", "/api/governance/policy", {
          daytimeReservePct: typeof args.daytimeReservePct === "number" ? args.daytimeReservePct : undefined,
          gracefulHeadroomPct: typeof args.gracefulHeadroomPct === "number" ? args.gracefulHeadroomPct : undefined,
          morningCutoff: typeof args.morningCutoff === "string" ? args.morningCutoff : undefined,
          maxShiftCostUsd: typeof args.maxShiftCostUsd === "number" ? args.maxShiftCostUsd : undefined,
          agentReview: typeof args.agentReview === "boolean" ? args.agentReview : undefined,
        });
      }
      return apiFetch("GET", "/api/governance");
    }

    case "nightshift_search_memory": {
      const params = new URLSearchParams();
      if (typeof args.query === "string" && args.query.trim()) params.set("q", args.query.trim());
      if (typeof args.workspace === "string" && args.workspace.trim()) params.set("workspace", args.workspace.trim());
      if (typeof args.scope === "string" && args.scope.trim()) params.set("scope", args.scope.trim());
      const qs = params.toString();
      return apiFetch("GET", `/api/memories${qs ? `?${qs}` : ""}`);
    }

    case "nightshift_save_memory":
      return apiFetch("POST", "/api/memories", {
        title: String(args.title ?? "").trim(),
        content: String(args.content ?? "").trim(),
        scope: typeof args.scope === "string" ? args.scope : "workspace",
        workspace: typeof args.workspace === "string" ? args.workspace.trim() : undefined,
        category: typeof args.category === "string" ? args.category : "handoff",
        sourceAgent: clientName || "MCP Agent",
        tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
      });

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
      const info = req.params?.clientInfo as { name?: unknown; title?: unknown } | undefined;
      clientName = String(info?.title ?? info?.name ?? "").slice(0, 40);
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
