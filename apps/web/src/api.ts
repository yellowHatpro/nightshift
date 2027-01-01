import type {
  AcceptanceStatus,
  AccountingPhase,
  Artifact,
  BoardColumn,
  ChangeSet,
  Choice,
  EffectiveAllowance,
  Job,
  JobEvent,
  JobFeedback,
  MemoryRecord,
  Priority,
  PullRequest,
  ReservePolicy,
  ResourceReservation,
  StagedAction,
  TaskNode,
  TriageSession,
  VerificationReport,
  Workspace,
} from "@nightshift/core";

export type {
  AcceptanceStatus,
  Artifact,
  BoardColumn,
  ChangeSet,
  Choice,
  EffectiveAllowance,
  JobFeedback,
  MemoryRecord,
  Priority,
  ReservePolicy,
  StagedAction,
  TriageSession,
  Workspace,
};

export interface BoardCard {
  id: string;
  title: string;
  column: BoardColumn;
  status: Job["status"];
  acceptance: AcceptanceStatus;
  revision: number;
  priority: Priority;
  source: string;
  domain?: string;
  repository?: string;
  workspace?: string;
  /** The agent that works in the repository. */
  agent?: string;
  /** The agent that the user selected to work first. */
  preferredAgent?: string;
  /** The goal that this task is a part of, and its progress. */
  goal?: { id: string; title: string; done: number; total: number };
  /** The parts of this goal. Empty until the user approves the plan. */
  parts?: Array<{ id: string; title: string; column: BoardColumn; status: Job["status"]; paused: boolean }>;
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
  /** The last review by a different agent or model. */
  review?: { by: string; passed: boolean };
  /** The user paused the task in its place. */
  paused: boolean;
  timeLimitSec: number;
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  note?: string;
  /** When an agent can work on this task again. */
  waitsUntil?: string;
  pullRequest?: PullRequest;
  canOpenPr: boolean;
  canAccept: boolean;
  choices: Choice[];
  actions: Array<{ id: string; title: string; description: string; easyToUndo: boolean; target: string }>;
  simulatedAction: boolean;
}

export interface Allowance {
  fiveHours?: number;
  week?: number;
  daytimeReservePct?: number;
  gracefulHeadroomPct?: number;
  morningCutoff?: string;
}

export interface AgentState {
  name: string;
  connected: boolean;
  enabled: boolean;
  paused?: { why: "limit" | "allowance" | "cutoff"; until: string };
  needsAccess: boolean;
  allowance: Allowance;
  effectiveAllowance: { fiveHours?: EffectiveAllowance; week?: EffectiveAllowance };
  daytimeReservePct: number;
  gracefulHeadroomPct: number;
  morningCutoff?: string;
  used: { fiveHours: number; week: number };
  reservedEstimatedTokens: number;
  usageSource: "reported";
  costUsd: number;
  tasks: number;
}

export interface GovernanceSummary {
  policy: ReservePolicy;
  morningCutoffStatus: { blocked: boolean; reason?: string; resumesAt?: string };
  visibilityNotice: string;
  activeReservations: ResourceReservation[];
  phaseUsage24h: Record<AccountingPhase, { reportedTokens: number; estimatedTokens: number; costUsd: number }>;
  totalShiftCost24hUsd: number;
  agents: AgentState[];
}

export interface ApplyTriageResult {
  session: TriageSession;
  workspace: Workspace;
  queuedJobs: Array<{ id: string; title: string; issueNumber: string; repository?: string }>;
  stagedActions: Array<{ id: string; title: string; endpoint: string }>;
  autoAppliedLabels: Array<{ issueNumber: string; label: string; ok: boolean; status: number }>;
  deferredCount: number;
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
  /** The user stopped all agents. */
  stopped?: boolean;
}

export interface JobDetail {
  job: Job;
  usage: AgentUse[];
  tasks: TaskNode[];
  artifacts: Artifact[];
  stagedActions: StagedAction[];
  verifications: VerificationReport[];
  feedback: JobFeedback[];
  events: JobEvent[];
  /** The agent that works now, and its tokens in this run. */
  live?: { agent?: string; tokens: number };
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

function getSavedPassword(): string | null {
  try {
    const saved = localStorage.getItem(PASSWORD_KEY);
    if (saved) return saved;
    const legacy = sessionStorage.getItem(PASSWORD_KEY);
    if (legacy) {
      localStorage.setItem(PASSWORD_KEY, legacy);
      sessionStorage.removeItem(PASSWORD_KEY);
      return legacy;
    }
    return null;
  } catch {
    return null;
  }
}

function setSavedPassword(password: string): void {
  try {
    localStorage.setItem(PASSWORD_KEY, password);
  } catch {
    // Ignore storage quota / private-mode errors
  }
}

export function hasSavedPassword(): boolean {
  return Boolean(getSavedPassword());
}

export function clearSavedPassword(): void {
  try {
    localStorage.removeItem(PASSWORD_KEY);
    sessionStorage.removeItem(PASSWORD_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Shows the password dialog. The promise rejects when the user closes the dialog. */
type AskPassword = (wasWrong: boolean) => Promise<string>;
let askPassword: AskPassword = () => Promise.reject(new Error("Enter the Nightshift password to continue"));
let asking: Promise<void> | undefined;

export function onPasswordNeeded(ask: AskPassword): void {
  askPassword = ask;
}

const authHeader = (): Record<string, string> => {
  const password = getSavedPassword();
  return password ? { Authorization: `Bearer ${password}` } : {};
};

/** Sends a request. If the server needs the password, asks for it once and tries again. */
async function send(url: string, init: RequestInit = {}): Promise<Response> {
  for (;;) {
    const used = getSavedPassword();
    const res = await fetch(url, { ...init, headers: { ...init.headers, ...authHeader() } });
    if (res.status !== 401) return res;
    // Another request can store a new password while this one waits for its answer.
    if (used !== getSavedPassword()) continue;
    asking ??= askPassword(used !== null)
      .then((password) => setSavedPassword(password))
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
  preferredAgent?: string;
  /** An agent makes a plan first. This starts at once, so that the user can approve the plan before the night. */
  goal?: boolean;
}

export interface NightReport {
  from?: string;
  to?: string;
  tested: number;
  done: number;
  needsYou: number;
  running: number;
  paused: number;
  files: number;
  added: number;
  removed: number;
  handovers: number;
  reviewed: number;
  sentBack: number;
  agents: Array<{ name: string; tokens: number; tasks: number }>;
  tasks: Array<{ id: string; title: string; agent?: string; result: "tested" | "done" | "needs_you" | "running" | "paused" | "waiting"; note?: string; change?: string; story: string; files: number; added: number; removed: number }>;
  moments: Array<{ at: string; jobId: string; title: string; tone: "start" | "good" | "warn" | "info"; text: string }>;
  markdown: string;
}

export const api = {
  briefing: () => request<{
    pendingActions: Array<StagedAction & { jobTitle: string; reversibleLabel: boolean }>;
    completedBriefs: Array<{ job: Job }>;
  }>("GET", "/api/briefing"),
  report: () => request<NightReport>("GET", "/api/report"),
  rules: (project: string) => request<{ rules: string; hidden: boolean }>("GET", `/api/rules?project=${encodeURIComponent(project)}`),
  saveRules: (project: string, rules: string) => request<{ rules: string }>("PUT", "/api/rules", { project, rules }),
  approveLabels: (ids: string[]) => request<{ results: Array<{ id: string; status: string }> }>(
    "POST", "/api/briefing/approve-labels", { ids },
  ),
  board: () => request<Board>("GET", "/api/board"),
  health: () => request<Health>("GET", "/api/health"),
  issueBody: (id: string) => request<{ body: string }>("GET", `/api/github/issues/${encodeURIComponent(id)}`),
  githubRepos: () => request<{ repos: Array<{ fullName: string; name: string; openIssuesCount: number; private: boolean; updatedAt: string }> }>("GET", "/api/github/repos"),
  removeWorkspace: (id: string) => request("DELETE", `/api/workspaces/${encodeURIComponent(id)}`),
  startSelected: (ids: string[]) => request("POST", "/api/night/start-selected", ids),
  workspaces: () => request<{ workspaces: Workspace[] }>("GET", "/api/workspaces"),
  updateWorkspacePolicy: (id: string, policy: Partial<Workspace["policy"]>, repositoryName?: string | null) =>
    request<{ workspace: Workspace }>("PATCH", `/api/workspaces/${encodeURIComponent(id)}/policy`, {
      policy,
      repositoryName,
    }),
  files: () => request<{ artifacts: Array<Artifact & { jobTitle: string }> }>("GET", "/api/artifacts"),
  memories: (workspace?: string, scope?: string) => {
    const params = new URLSearchParams();
    if (workspace) params.set("workspace", workspace);
    if (scope) params.set("scope", scope);
    const qs = params.toString();
    return request<{ memories: MemoryRecord[] }>("GET", `/api/memories${qs ? `?${qs}` : ""}`);
  },
  createMemory: (input: {
    title: string;
    content: string;
    scope: MemoryRecord["scope"];
    workspace?: string;
    category: MemoryRecord["category"];
    tags?: string[];
  }) => request<{ memory: MemoryRecord }>("POST", "/api/memories", input),
  updateMemory: (
    id: string,
    patch: { title?: string; content?: string; scope?: MemoryRecord["scope"]; category?: MemoryRecord["category"] },
  ) => request<{ memory: MemoryRecord }>("PATCH", `/api/memories/${encodeURIComponent(id)}`, patch),
  deleteMemory: (id: string) => request<{ ok: boolean }>("DELETE", `/api/memories/${encodeURIComponent(id)}`),
  job: (id: string) => request<JobDetail>("GET", `/api/jobs/${id}`),
  addTask: ({ title, objective, priority, timeLimitSec, repository, preferredAgent, goal }: NewTask) =>
    request("POST", "/api/jobs", {
      title,
      objective,
      priority,
      source: "You",
      hold: !goal,
      goal,
      repository: repository ? { name: repository } : undefined,
      preferredAgent,
      constraints: { maxDurationSec: timeLimitSec },
    }),
  addGitHubIssues: (repo: string) => request<{ added: number }>("POST", "/api/import/github", { repo }),
  startGitHubTriage: (repo: string, repositoryName?: string | null) =>
    request<{ session: TriageSession }>("POST", "/api/triage/github", { repo, repositoryName }),
  applyTriage: (
    sessionId: string,
    answers: Record<string, string[]>,
    repositoryName?: string | null,
    autoApplyTriageLabels?: boolean,
  ) =>
    request<ApplyTriageResult>("POST", `/api/triage/${encodeURIComponent(sessionId)}/apply`, {
      answers,
      repositoryName,
      autoApplyTriageLabels,
    }),
  governance: () => request<GovernanceSummary>("GET", "/api/governance"),
  updateReservePolicy: (policy: Partial<Omit<ReservePolicy, "morningCutoff" | "maxShiftCostUsd">> & { morningCutoff?: string | null; maxShiftCostUsd?: number | null }) =>
    request<{ policy: ReservePolicy }>("PUT", "/api/governance/policy", policy),
  stopAll: () => request("POST", "/api/stop-all"),
  resumeAll: () => request("POST", "/api/resume-all"),
  startNight: () => request("POST", "/api/night/start"),
  runSamples: () => request("POST", "/api/demo/run-nightshift-batch"),
  setPriority: (id: string, priority: Priority) => request("PATCH", `/api/jobs/${id}`, { priority }),
  moveJob: (id: string, to: BoardColumn, before?: string) =>
    request<{ message?: string }>("POST", `/api/jobs/${id}/move`, { to, before }),
  pauseJob: (id: string) => request("POST", `/api/jobs/${id}/pause`),
  messageJob: (id: string, text: string) => request("POST", `/api/jobs/${id}/message`, { text }),
  continueJob: (id: string) => request("POST", `/api/jobs/${id}/continue`),
  /** For a goal, `parts` has the keys of the parts that the user wants. Without it, all parts count. */
  approvePlan: (id: string, parts?: string[]) => request("POST", `/api/jobs/${id}/approve-plan`, { parts }),
  changePlan: (id: string, comment: string) => request("POST", `/api/jobs/${id}/change-plan`, { comment }),
  cancelJob: (id: string) => request("POST", `/api/jobs/${id}/cancel`),
  reviewChoice: (id: string, choiceId: string, decision: "keep" | "change", instead?: string) =>
    request("POST", `/api/jobs/${id}/choices/${choiceId}`, { decision, instead }),
  reviewJob: (id: string, decision: "accept" | "request_changes", comment?: string, addedCriteria?: string[]) =>
    request("POST", `/api/jobs/${id}/review`, { decision, comment, addedCriteria, hold: true }),
  decideAction: (id: string, decision: "approve" | "reject") => request<{ action: StagedAction }>("POST", `/api/staged-actions/${id}/${decision}`),
  openPullRequest: (id: string) => request("POST", `/api/jobs/${id}/pull-request`),
  /** A null value removes the setting. A value that is not in the request does not change. */
  setAllowance: (agent: string, allowance: { [K in keyof Allowance]?: Allowance[K] | null }) => request("PUT", `/api/agents/${encodeURIComponent(agent)}/allowance`, allowance),
  turnAgent: (agent: string, enabled: boolean) => request("PATCH", `/api/agents/${encodeURIComponent(agent)}`, { enabled }),
  /** The first agent works first. */
  orderAgents: (names: string[]) => request("PUT", "/api/agents/order", { names }),
  /** Null means any agent. */
  setPreferredAgent: (id: string, preferredAgent: string | null) => request("PATCH", `/api/jobs/${id}`, { preferredAgent }),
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
