export interface ConnectorStatus {
  connector: string;
  mode: "sprite_gateway" | "direct_token" | "simulated";
  endpoint: string;
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  onSprite: boolean;
  publicDemo: boolean;
  capabilitiesCount: number;
  worker: {
    ok: boolean;
    mode?: "sprite" | "local";
    zeroProviderKeysInEnv?: boolean;
    executedCommands?: number;
    error?: string;
  };
  connectors: ConnectorStatus[];
}

export interface Job {
  id: string;
  title: string;
  objective: string;
  domainHint?: string;
  status: string;
  spentUsd: number;
  summary?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
  constraints: {
    maxBudgetUsd: number;
    maxDurationSec: number;
    maxTasks: number;
    approvalMode: string;
  };
  trigger: {
    type: string;
    schedule?: string;
  };
}

export interface TaskNode {
  id: string;
  jobId: string;
  title: string;
  instructions: string;
  dependsOn: string[];
  capabilityId: string;
  runtime: string;
  riskLevel: string;
  preCheckpointId?: string;
  postCheckpointId?: string;
  attempts: number;
  maxAttempts: number;
  status: string;
  outputSummary?: string;
  error?: string;
}

export interface Artifact {
  id: string;
  jobId: string;
  taskId: string;
  kind: string;
  name: string;
  pathOrUri: string;
  contentPreview?: string;
  summary: string;
  createdAt: string;
}

export interface StagedAction {
  id: string;
  jobId: string;
  taskId: string;
  jobTitle?: string;
  title: string;
  description: string;
  connector: string;
  method: string;
  endpoint: string;
  payloadPreview: Record<string, unknown>;
  status: string;
  executionResult?: string;
  createdAt: string;
}

export interface VerificationReport {
  id: string;
  taskId: string;
  attempt: number;
  passed: boolean;
  deterministicChecks: Array<{
    name: string;
    type: string;
    passed: boolean;
    evidence: string;
  }>;
  criticReview?: {
    model: string;
    score: number;
    verdict: string;
    findings: string[];
  };
}

export interface MemoryRecord {
  id: string;
  namespace: string;
  title: string;
  content: string;
  sourceJobId: string;
  tags: string[];
  createdAt: string;
}

export interface JobEvent {
  id?: number;
  jobId: string;
  taskId?: string;
  level: "info" | "warn" | "error" | "success";
  type: string;
  message: string;
  createdAt: string;
}

export interface MorningBriefing {
  generatedAt: string;
  headline: {
    completedJobs: number;
    runningJobs: number;
    needsAttentionJobs: number;
    pendingDecisions: number;
    totalSpentUsd: number;
    verifiedChecksPassed: number;
    totalMemories: number;
  };
  pendingActions: Array<StagedAction & { jobTitle: string }>;
  completedBriefs: Array<{
    job: Job;
    tasks: TaskNode[];
    artifacts: Artifact[];
    verifications: VerificationReport[];
    stagedActions: StagedAction[];
  }>;
  attentionItems: Array<{
    job: Job;
    tasks: TaskNode[];
    verifications: VerificationReport[];
  }>;
  recentMemories: MemoryRecord[];
}

export interface JobDetail {
  job: Job;
  tasks: TaskNode[];
  artifacts: Artifact[];
  stagedActions: StagedAction[];
  verifications: VerificationReport[];
  events: JobEvent[];
}

export interface SecurityDrillResult {
  ok: boolean;
  workerDrill: {
    ok: boolean;
    mode: string;
    checks: {
      zeroSecretsInWorkerEnv: boolean;
      envProbeOutput: string;
      pathTraversalBlocked: boolean;
      checkpointId: string;
      checkpointDurationMs: number;
      tamperedValue: string;
      restoredValue: string;
      rollbackVerified: boolean;
    };
  };
  connectorPolicyDrill: {
    draftPrAllowed: { allowed: boolean; reason: string };
    mergeBlocked: { allowed: boolean; reason: string };
  };
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  health: () => jsonFetch<HealthResponse>("/api/health"),
  briefing: () => jsonFetch<MorningBriefing>("/api/briefing"),
  listJobs: () => jsonFetch<{ jobs: Job[] }>("/api/jobs"),
  getJob: (id: string) => jsonFetch<JobDetail>(`/api/jobs/${id}`),
  createJob: (payload: Record<string, unknown>) =>
    jsonFetch<{ job: Job }>("/api/jobs", { method: "POST", body: JSON.stringify(payload) }),
  approvePlan: (id: string) => jsonFetch<{ ok: boolean }>(`/api/jobs/${id}/approve-plan`, { method: "POST" }),
  cancelJob: (id: string) => jsonFetch<{ job: Job }>(`/api/jobs/${id}/cancel`, { method: "POST" }),
  decideAction: (id: string, decision: "approve" | "reject") =>
    jsonFetch<{ action: StagedAction }>(`/api/staged-actions/${id}/${decision}`, { method: "POST" }),
  runDemoBatch: () => jsonFetch<{ queued: string[]; note: string }>("/api/demo/run-nightshift-batch", { method: "POST" }),
  runSecurityDrill: () => jsonFetch<SecurityDrillResult>("/api/drill/security", { method: "POST" }),
};
