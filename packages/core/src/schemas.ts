import { z } from "zod";
import { GoalSchema } from "./goal.js";
import { ChangeSetSchema, PullRequestSchema, REPOSITORY_NAME } from "./runner.js";

export const RiskLevelSchema = z.enum([
  "READ_ONLY",
  "WORKSPACE_WRITE",
  "STAGED_EXTERNAL",
  "IRREVERSIBLE",
]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RuntimeKindSchema = z.enum([
  "openrouter_loop",
  "claude_code",
  /** The agent of a Local Runner, on the computer of the user. */
  "local_runner",
  "codex",
  "gemini_cli",
]);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const ApprovalModeSchema = z.enum([
  "stage_for_briefing",
  "approve_plan",
  "auto_safe",
]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const PrioritySchema = z.enum(["high", "normal", "low"]);
export type Priority = z.infer<typeof PrioritySchema>;

/** Distinguishes machine verification from human acceptance across multi-night revisions. */
export const AcceptanceStatusSchema = z.enum([
  "UNREVIEWED",
  "PENDING_REVIEW",
  "ACCEPTED",
  "CHANGES_REQUESTED",
]);
export type AcceptanceStatus = z.infer<typeof AcceptanceStatusSchema>;

/** Provider-agnostic reference to an external item (GitHub issue, Jira ticket, Notion page, etc.). */
export const ExternalRefSchema = z.object({
  provider: z.string().min(1).max(40),
  workspace: z.string().min(1).max(160),
  externalId: z.string().min(1).max(120),
  url: z.string().max(500).optional(),
  etag: z.string().max(200).optional(),
  externalUpdatedAt: z.string().optional(),
  triagedLabel: z.string().max(80).optional(),
});
export type ExternalRef = z.infer<typeof ExternalRefSchema>;

export const JobFeedbackDecisionSchema = z.enum(["accept", "request_changes", "clarify"]);
export type JobFeedbackDecision = z.infer<typeof JobFeedbackDecisionSchema>;

/** Structured human review or requirement update attached to a persistent Job across shifts. */
export const JobFeedbackSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  revision: z.number().int().min(1),
  decision: JobFeedbackDecisionSchema,
  comment: z.string().max(4000).default(""),
  addedCriteria: z.array(z.string().min(1).max(400)).max(20).default([]),
  createdAt: z.string(),
});
export type JobFeedback = z.infer<typeof JobFeedbackSchema>;

export const ReviewJobInputSchema = z.object({
  decision: z.enum(["accept", "request_changes"]),
  comment: z.string().max(4000).optional(),
  addedCriteria: z.array(z.string().min(1).max(400)).max(20).optional(),
  /** When true (default), a revised job waits in Tonight for the next shift instead of starting immediately. */
  hold: z.boolean().default(true),
});
export type ReviewJobInput = z.infer<typeof ReviewJobInputSchema>;

/** A choice that an agent made without the user, because it is easy to undo. */
export const ChoiceSchema = z.object({
  id: z.string(),
  question: z.string(),
  chosen: z.string(),
  alternatives: z.array(z.string()).default([]),
  review: z.enum(["open", "kept", "changed"]).default("open"),
  createdAt: z.string(),
});
export type Choice = z.infer<typeof ChoiceSchema>;

export const JobStatusSchema = z.enum([
  "READY",
  "QUEUED",
  "PLANNING",
  "AWAITING_PLAN_APPROVAL",
  "RUNNING",
  "VERIFYING",
  "NEEDS_ATTENTION",
  "NEEDS_MORE_TIME",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const TaskStatusSchema = z.enum([
  "PENDING",
  "RUNNING",
  "VERIFYING",
  "SUCCEEDED",
  "FAILED",
  "BLOCKED",
  "SKIPPED",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ConnectorGrantSchema = z.object({
  connector: z.enum(["openrouter", "github", "search", "box", "pinecone", "deepgram"]),
  /** For example "GET /repos/owner/name/issues". A rule without a method permits reads only. */
  allowedEndpoints: z.array(z.string()).default([]),
  blockedEndpoints: z.array(z.string()).default([]),
});
export type ConnectorGrant = z.infer<typeof ConnectorGrantSchema>;

export const DeliverableSpecSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["markdown", "code_diff", "file", "json", "url", "audio"]).default("markdown"),
  description: z.string().default(""),
});
export type DeliverableSpec = z.infer<typeof DeliverableSpecSchema>;

export const VerifierSpecSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("shell_exit_zero"),
    name: z.string(),
    command: z.string(),
  }),
  z.object({
    type: z.literal("file_exists"),
    name: z.string(),
    path: z.string(),
    minBytes: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("http_urls_ok"),
    name: z.string(),
    artifactPath: z.string(),
    minUrls: z.number().int().nonnegative().default(1),
  }),
  z.object({
    type: z.literal("text_constraints"),
    name: z.string(),
    artifactPath: z.string(),
    requiredSubstrings: z.array(z.string()).default([]),
    maxLineChars: z.number().int().positive().optional(),
    minWords: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("json_valid"),
    name: z.string(),
    artifactPath: z.string(),
    requiredKeys: z.array(z.string()).default([]),
  }),
  z.object({
    type: z.literal("critic_review"),
    name: z.string(),
    minScore: z.number().min(0).max(100).default(75),
  }),
]);
export type VerifierSpec = z.infer<typeof VerifierSpecSchema>;

/** The Git repository that a job changes. The name must match a folder that a Local Runner offers. */
export const JobRepositorySchema = z.object({
  name: z.string().regex(REPOSITORY_NAME, "Use the folder name of the repository, not its path"),
  startFrom: z.string().regex(/^nightshift\/job_[0-9a-f]{8}$/).optional(),
});
export type JobRepository = z.infer<typeof JobRepositorySchema>;

export const JobConstraintsSchema = z.object({
  maxBudgetUsd: z.number().positive().max(50).default(1.5),
  maxDurationSec: z.number().int().positive().max(14400).default(900),
  maxTasks: z.number().int().min(1).max(10).default(6),
  deadline: z.string().optional(),
  approvalMode: ApprovalModeSchema.default("stage_for_briefing"),
});
export type JobConstraints = z.infer<typeof JobConstraintsSchema>;

export const TriggerSpecSchema = z.object({
  type: z.enum(["on_demand", "cron", "webhook"]).default("on_demand"),
  schedule: z.string().optional(),
  webhookSource: z.string().optional(),
});
export type TriggerSpec = z.infer<typeof TriggerSpecSchema>;

export const CreateJobInputSchema = z.object({
  title: z.string().min(2).max(140),
  objective: z.string().min(5).max(8000),
  context: z.string().max(16000).optional(),
  domainHint: z.string().optional(),
  constraints: JobConstraintsSchema.optional(),
  allowedConnectors: z.array(ConnectorGrantSchema).optional(),
  expectedDeliverables: z.array(DeliverableSpecSchema).optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  trigger: TriggerSpecSchema.optional(),
  simulateFailureOnce: z.boolean().optional(),
  priority: PrioritySchema.optional(),
  /** Name of the client that handed over the job, for example an agent. */
  source: z.string().max(40).optional(),
  repository: JobRepositorySchema.optional(),
  /** Optional link to an external issue/task system (e.g., GitHub, Jira, Notion). */
  externalRef: ExternalRefSchema.optional(),
  /** When true, the job waits on the board until the user starts the night. */
  hold: z.boolean().optional(),
  /** The agent that works first. At its limit, the other agents continue. */
  preferredAgent: z.string().min(1).max(40).optional(),
  /** A large goal. An agent divides it into parts first, and the user approves the plan. */
  goal: z.boolean().optional(),
});
export type CreateJobInput = z.infer<typeof CreateJobInputSchema>;

export const BOARD_COLUMNS = ["tonight", "working", "more_time", "attention", "needs_you", "done"] as const;
export const BoardColumnSchema = z.enum(BOARD_COLUMNS);
export type BoardColumn = z.infer<typeof BoardColumnSchema>;

export const JobSchema = z.object({
  id: z.string(),
  title: z.string(),
  objective: z.string(),
  context: z.string().optional(),
  domainHint: z.string().optional(),
  constraints: JobConstraintsSchema,
  allowedConnectors: z.array(ConnectorGrantSchema),
  expectedDeliverables: z.array(DeliverableSpecSchema),
  acceptanceCriteria: z.array(z.string()),
  trigger: TriggerSpecSchema,
  status: JobStatusSchema,
  /** Human acceptance is tracked separately from execution/verification status. */
  acceptance: AcceptanceStatusSchema.default("UNREVIEWED"),
  /** Increments each time the user requests changes so a job keeps its identity across shifts. */
  revision: z.number().int().min(1).default(1),
  externalRef: ExternalRefSchema.optional(),
  spentUsd: z.number().nonnegative().default(0),
  summary: z.string().optional(),
  error: z.string().optional(),
  simulateFailureOnce: z.boolean().default(false),
  priority: PrioritySchema.default("normal"),
  source: z.string().optional(),
  choices: z.array(ChoiceSchema).default([]),
  queuedAt: z.string().optional(),
  repository: JobRepositorySchema.optional(),
  /** The agent that the user selected to work first. */
  preferredAgent: z.string().optional(),
  /** Set when this job is a large goal. Its last run combines the work of its parts. */
  goal: GoalSchema.optional(),
  /** The goal that this job is a part of. */
  goalId: z.string().optional(),
  /** The jobs that must be complete before this one can start. */
  after: z.array(z.string()).optional(),
  /** The agent that did the last run in the repository. */
  agent: z.string().optional(),
  /** What the last run changed in the repository. */
  changes: ChangeSetSchema.optional(),
  /** The pull request that the user asked for. */
  pullRequest: PullRequestSchema.optional(),
  /**
   * The place that the user gave the job on the board. The order counts only in this column.
   * When `held` is true, the job stays in this column until the user moves it or continues it.
   */
  place: z
    .object({
      column: BoardColumnSchema,
      order: z.number().int(),
      held: z.boolean(),
      /** The user paused the job. It continues only when the user says so. */
      paused: z.boolean().optional(),
    })
    .optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
});
export type Job = z.infer<typeof JobSchema>;

export const TaskNodeSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  title: z.string(),
  instructions: z.string(),
  dependsOn: z.array(z.string()).default([]),
  capabilityId: z.string(),
  runtime: RuntimeKindSchema.default("openrouter_loop"),
  model: z.string().optional(),
  connectorScopes: z.array(z.string()).default([]),
  riskLevel: RiskLevelSchema.default("WORKSPACE_WRITE"),
  verifiers: z.array(VerifierSpecSchema).default([]),
  preCheckpointId: z.string().optional(),
  postCheckpointId: z.string().optional(),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().min(1).max(4).default(2),
  rollbackOnRetry: z.boolean().default(true),
  status: TaskStatusSchema.default("PENDING"),
  outputSummary: z.string().optional(),
  error: z.string().optional(),
  spentUsd: z.number().nonnegative().default(0),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const PlannedTaskSchema = z.object({
  key: z.string().min(1).max(40),
  title: z.string().min(2).max(140),
  instructions: z.string().min(5),
  dependsOn: z.array(z.string()).default([]),
  capabilityId: z.string(),
  runtime: RuntimeKindSchema.default("openrouter_loop"),
  model: z.string().optional(),
  connectorScopes: z.array(z.string()).default([]),
  riskLevel: RiskLevelSchema.default("WORKSPACE_WRITE"),
  verifiers: z.array(VerifierSpecSchema).default([]),
});
export type PlannedTask = z.infer<typeof PlannedTaskSchema>;

export const ExecutionPlanSchema = z.object({
  rationale: z.string(),
  tasks: z.array(PlannedTaskSchema).min(1).max(10),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

export const CapabilitySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  keywords: z.array(z.string()).default([]),
  systemPrompt: z.string(),
  defaultRuntime: RuntimeKindSchema.default("openrouter_loop"),
  defaultModel: z.string().default("anthropic/claude-sonnet-4"),
  tools: z.array(z.string()).default(["shell", "fs_read", "fs_write", "connector_http", "memory_search", "memory_write", "stage_action"]),
  requiredConnectors: z.array(z.string()).default(["openrouter"]),
  defaultRiskLevel: RiskLevelSchema.default("WORKSPACE_WRITE"),
  defaultVerifiers: z.array(VerifierSpecSchema).default([]),
});
export type Capability = z.infer<typeof CapabilitySchema>;

export const ArtifactSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  taskId: z.string(),
  kind: z.enum(["markdown", "code_diff", "file", "json", "url", "audio"]),
  name: z.string(),
  pathOrUri: z.string(),
  contentPreview: z.string().optional(),
  summary: z.string(),
  createdAt: z.string(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const StagedActionSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  taskId: z.string(),
  title: z.string(),
  description: z.string(),
  connector: z.string(),
  method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
  endpoint: z.string(),
  payloadPreview: z.record(z.string(), z.unknown()),
  status: z.enum(["PENDING_APPROVAL", "EXECUTING", "APPROVED_EXECUTED", "SIMULATED", "REJECTED", "FAILED"]),
  executionResult: z.string().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
});
export type StagedAction = z.infer<typeof StagedActionSchema>;

export const DeterministicCheckResultSchema = z.object({
  name: z.string(),
  type: z.string(),
  passed: z.boolean(),
  evidence: z.string(),
});
export type DeterministicCheckResult = z.infer<typeof DeterministicCheckResultSchema>;

export const CriticReviewSchema = z.object({
  model: z.string(),
  /** An agent of the user gives no score. */
  score: z.number().min(0).max(100).optional(),
  verdict: z.enum(["PASS", "REVISE", "FAIL"]),
  findings: z.array(z.string()),
});
export type CriticReview = z.infer<typeof CriticReviewSchema>;

export const VerificationReportSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  taskId: z.string(),
  attempt: z.number().int().positive(),
  passed: z.boolean(),
  deterministicChecks: z.array(DeterministicCheckResultSchema),
  criticReview: CriticReviewSchema.optional(),
  createdAt: z.string(),
});
export type VerificationReport = z.infer<typeof VerificationReportSchema>;

export const MemoryScopeSchema = z.enum(["task", "workspace", "user"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryCategorySchema = z.enum([
  "handoff",
  "convention",
  "architecture",
  "preference",
  "rejected_approach",
  "verification",
  "general",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryRecordSchema = z.object({
  id: z.string(),
  namespace: z.string(),
  title: z.string(),
  content: z.string(),
  sourceJobId: z.string(),
  tags: z.array(z.string()).default([]),
  scope: MemoryScopeSchema.default("workspace"),
  /** Project/workspace slug or repository name when scope is "workspace" or "task". */
  workspace: z.string().max(160).optional(),
  category: MemoryCategorySchema.default("general"),
  /** Agent or client that contributed this memory (e.g. "OpenCode", "Claude Code", "You"). */
  sourceAgent: z.string().max(60).optional(),
  confidence: z.number().min(0).max(1).default(0.8),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

export const CreateMemoryInputSchema = z.object({
  title: z.string().min(2).max(160),
  content: z.string().min(3).max(4000),
  scope: MemoryScopeSchema.default("workspace"),
  workspace: z.string().max(160).optional(),
  category: MemoryCategorySchema.default("general"),
  namespace: z.string().min(1).max(60).optional(),
  sourceAgent: z.string().max(60).optional(),
  sourceJobId: z.string().max(60).optional(),
  tags: z.array(z.string().min(1).max(40)).max(12).default([]),
  confidence: z.number().min(0).max(1).default(0.85),
});
export type CreateMemoryInput = z.infer<typeof CreateMemoryInputSchema>;

export const UpdateMemoryInputSchema = z.object({
  title: z.string().min(2).max(160).optional(),
  content: z.string().min(3).max(4000).optional(),
  scope: MemoryScopeSchema.optional(),
  workspace: z.string().max(160).nullish(),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().min(1).max(40)).max(12).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type UpdateMemoryInput = z.infer<typeof UpdateMemoryInputSchema>;

export const JobEventSchema = z.object({
  id: z.number().int().optional(),
  jobId: z.string(),
  taskId: z.string().optional(),
  level: z.enum(["info", "warn", "error", "success"]).default("info"),
  type: z.string(),
  message: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
});
export type JobEvent = z.infer<typeof JobEventSchema>;

export const ScheduledJobSchema = z.object({
  id: z.string(),
  name: z.string(),
  cronExpr: z.string(),
  jobTemplate: CreateJobInputSchema,
  enabled: z.boolean().default(true),
  lastRunAt: z.string().optional(),
  createdAt: z.string(),
});
export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;
