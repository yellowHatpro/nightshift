import type {
  Artifact,
  BoardColumn,
  ChangeSet,
  Choice,
  Job,
  JobEvent,
  MemoryRecord,
  Priority,
  PullRequest,
  StagedAction,
  TaskNode,
  VerificationReport,
} from "@nightshift/core";

export type { Artifact, BoardColumn, ChangeSet, Choice, MemoryRecord, Priority, StagedAction };

export interface BoardCard {
  id: string;
  title: string;
  column: BoardColumn;
  status: Job["status"];
  priority: Priority;
  source: string;
  domain?: string;
  repository?: string;
  /** The agent that works in the repository. */
  agent?: string;
  changes?: ChangeSet;
  /** The task writes prepared content, because no model is connected. */
  sample: boolean;
  steps: {
    done: number;
    total: number;
    current?: string;
    items: Array<{ title: string; status: TaskNode["status"]; attempts: number; startedAt?: string; completedAt?: string }>;
  };
  checks: { passed: number; total: number };
  timeLimitSec: number;
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  note?: string;
  /** When an agent can work on this task again. */
  waitsUntil?: string;
  pullRequest?: PullRequest;
  canOpenPr: boolean;
  choices: Choice[];
  actions: Array<{ id: string; title: string; description: string; easyToUndo: boolean; target: string }>;
  simulatedAction: boolean;
}

export interface Allowance {
  fiveHours?: number;
  week?: number;
}

export interface AgentState {
  name: string;
  connected: boolean;
  paused?: { why: "limit" | "allowance"; until: string };
  needsAccess: boolean;
  allowance: Allowance;
  used: { fiveHours: number; week: number };
  costUsd: number;
  tasks: number;
}

export interface AgentUse {
  runId: string;
  agent: string;
  tokens: number;
  costUsd: number;
  stopped?: "limit" | "allowance" | "access";
}

export interface Board {
  agents: AgentState[];
  cards: BoardCard[];
  counts: Record<BoardColumn, number>;
  ready: number;
  maxParallel: number;
  /** The repositories that the connected runners offer. */
  repositories: string[];
}

export interface JobDetail {
  job: Job;
  usage: AgentUse[];
  tasks: TaskNode[];
  artifacts: Artifact[];
  stagedActions: StagedAction[];
  verifications: VerificationReport[];
  events: JobEvent[];
}

export interface Health {
  onSprite: boolean;
  worker: { ok: boolean; mode?: "sprite" | "local"; zeroProviderKeysInEnv?: boolean };
  connectors: Array<{ connector: string; mode: "sprite_gateway" | "direct_token" | "simulated" }>;
}

export interface DrillResult {
  workerDrill: {
    checks: { zeroSecretsInWorkerEnv: boolean; pathTraversalBlocked: boolean; rollbackVerified: boolean };
  };
  connectorPolicyDrill: { draftPrAllowed: { allowed: boolean }; mergeBlocked: { allowed: boolean } };
}

const PASSWORD_KEY = "nightshift-password";

/** Shows the password dialog. The promise rejects when the user closes the dialog. */
type AskPassword = (wasWrong: boolean) => Promise<string>;
let askPassword: AskPassword = () => Promise.reject(new Error("Enter the Nightshift password to continue"));
let asking: Promise<void> | undefined;

export function onPasswordNeeded(ask: AskPassword): void {
  askPassword = ask;
}

const authHeader = (): Record<string, string> => {
  const password = sessionStorage.getItem(PASSWORD_KEY);
  return password ? { Authorization: `Bearer ${password}` } : {};
};

/** Sends a request. If the server needs the password, asks for it once and tries again. */
async function send(url: string, init: RequestInit = {}): Promise<Response> {
  for (;;) {
    const used = sessionStorage.getItem(PASSWORD_KEY);
    const res = await fetch(url, { ...init, headers: { ...init.headers, ...authHeader() } });
    if (res.status !== 401) return res;
    // Another request can store a new password while this one waits for its answer.
    if (used !== sessionStorage.getItem(PASSWORD_KEY)) continue;
    asking ??= askPassword(used !== null)
      .then((password) => sessionStorage.setItem(PASSWORD_KEY, password))
      .finally(() => (asking = undefined));
    await asking;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await send(url, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `The request failed (${res.status})`);
  return data;
}

export interface NewTask {
  title: string;
  objective: string;
  priority: Priority;
  timeLimitSec: number;
  repository?: string;
}

export const api = {
  board: () => request<Board>("GET", "/api/board"),
  health: () => request<Health>("GET", "/api/health"),
  files: () => request<{ artifacts: Array<Artifact & { jobTitle: string }> }>("GET", "/api/artifacts"),
  memories: () => request<{ memories: MemoryRecord[] }>("GET", "/api/memories"),
  job: (id: string) => request<JobDetail>("GET", `/api/jobs/${id}`),
  addTask: ({ title, objective, priority, timeLimitSec, repository }: NewTask) =>
    request("POST", "/api/jobs", {
      title,
      objective,
      priority,
      source: "You",
      hold: true,
      repository: repository ? { name: repository } : undefined,
      constraints: { maxDurationSec: timeLimitSec },
    }),
  addGitHubIssues: (repo: string) => request<{ added: number }>("POST", "/api/import/github", { repo }),
  startNight: () => request("POST", "/api/night/start"),
  runSamples: () => request("POST", "/api/demo/run-nightshift-batch"),
  setPriority: (id: string, priority: Priority) => request("PATCH", `/api/jobs/${id}`, { priority }),
  moveJob: (id: string, to: BoardColumn, before?: string) =>
    request<{ message?: string }>("POST", `/api/jobs/${id}/move`, { to, before }),
  continueJob: (id: string) => request("POST", `/api/jobs/${id}/continue`),
  approvePlan: (id: string) => request("POST", `/api/jobs/${id}/approve-plan`),
  cancelJob: (id: string) => request("POST", `/api/jobs/${id}/cancel`),
  reviewChoice: (id: string, choiceId: string, decision: "keep" | "change", instead?: string) =>
    request("POST", `/api/jobs/${id}/choices/${choiceId}`, { decision, instead }),
  decideAction: (id: string, decision: "approve" | "reject") => request("POST", `/api/staged-actions/${id}/${decision}`),
  openPullRequest: (id: string) => request("POST", `/api/jobs/${id}/pull-request`),
  setAllowance: (agent: string, allowance: Allowance) => request("PUT", `/api/agents/${encodeURIComponent(agent)}/allowance`, allowance),
  drill: () => request<DrillResult>("POST", "/api/drill/security"),
};

/**
 * Calls onChange each time the board changes, until the signal aborts.
 * This uses fetch because EventSource cannot send the password header.
 */
export async function watchBoard(onChange: () => void, onLost: () => void, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const res = await send("/api/board/stream", { signal });
      if (!res.ok || !res.body) throw new Error("The live connection failed");
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const messages = (buffer + value).split("\n\n");
        buffer = messages.pop() ?? "";
        if (messages.some((m) => m.includes("event: change"))) onChange();
      }
    } catch {
      // Falls through to the retry below.
    }
    if (signal.aborted) return;
    onLost();
    await new Promise((r) => setTimeout(r, 3000));
  }
}
