import { z } from "zod";
import { PrioritySchema } from "./schemas.js";
import { REPOSITORY_NAME } from "./runner.js";

/**
 * Provider-agnostic discovery, eligibility, and pre-shift MCQ triage schemas.
 * GitHub is the first provider; Jira, Notion, and local repo scanners plug into the same contract.
 */

export const WorkspaceProviderSchema = z.enum(["github", "local", "generic"]);
export type WorkspaceProvider = z.infer<typeof WorkspaceProviderSchema>;

export const WorkspacePolicySchema = z.object({
  /**
   * Optional per-workspace toggle to auto-apply ONLY the reversible triage marker label (e.g. `nightshift-triaged`).
   * Strictly disabled by default. Never authorizes comments, closures, edits, or issue creation.
   */
  autoApplyTriageLabels: z.boolean().default(false),
  triagedLabel: z.string().min(1).max(60).default("nightshift-triaged"),
  staleDays: z.number().int().min(1).max(365).default(30),
});
export type WorkspacePolicy = z.infer<typeof WorkspacePolicySchema>;

export const WorkspaceSchema = z.object({
  id: z.string(),
  provider: WorkspaceProviderSchema,
  /** External slug (e.g., "owner/repo") or local workspace identifier. */
  slug: z.string().min(1).max(160),
  /** Optional Local Runner repository folder name linked to this workspace. */
  repositoryName: z.string().regex(REPOSITORY_NAME).optional(),
  policy: WorkspacePolicySchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const DiscoveryEligibilitySchema = z.object({
  eligible: z.boolean(),
  confidence: z.number().min(0).max(1),
  clarity: z.enum(["clear", "needs_clarification", "ambiguous"]),
  estimatedValue: z.enum(["high", "medium", "low"]),
  estimatedTokens: z.number().int().nonnegative(),
  risk: z.enum(["low", "medium", "high"]),
  hasVerificationPath: z.boolean(),
  reasons: z.array(z.string()).default([]),
});
export type DiscoveryEligibility = z.infer<typeof DiscoveryEligibilitySchema>;

export const TriageCandidateSchema = z.object({
  externalId: z.string(),
  url: z.string().max(500),
  title: z.string().max(240),
  bodyExcerpt: z.string().max(600).default(""),
  labels: z.array(z.string()).default([]),
  updatedAt: z.string(),
  ageDays: z.number().int().nonnegative(),
  isStale: z.boolean(),
  alreadyTriaged: z.boolean(),
  fingerprint: z.string(),
  category: z.enum(["bug", "enhancement", "docs", "chore", "question", "other"]),
  eligibility: DiscoveryEligibilitySchema,
  analysisSource: z.enum(["deterministic", "deterministic+llm"]).default("deterministic"),
  llmSummary: z.string().max(400).optional(),
  suggestedPriority: PrioritySchema.default("normal"),
  disposition: z
    .enum(["pending", "queued", "deferred", "rejected", "stale_reply_staged", "stale_close_staged"])
    .default("pending"),
});
export type TriageCandidate = z.infer<typeof TriageCandidateSchema>;

export const TriageOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().default(false),
  count: z.number().int().nonnegative().optional(),
});
export type TriageOption = z.infer<typeof TriageOptionSchema>;

export const TriageQuestionSchema = z.object({
  id: z.string(),
  kind: z.enum(["single", "multi"]),
  prompt: z.string(),
  rationale: z.string().optional(),
  options: z.array(TriageOptionSchema).min(1),
  defaultOptionIds: z.array(z.string()).default([]),
});
export type TriageQuestion = z.infer<typeof TriageQuestionSchema>;

export const TriageSessionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  provider: WorkspaceProviderSchema,
  slug: z.string(),
  repositoryName: z.string().optional(),
  triagedLabel: z.string(),
  autoApplyTriageLabels: z.boolean(),
  status: z.enum(["OPEN", "APPLIED", "DISMISSED"]),
  candidates: z.array(TriageCandidateSchema),
  questions: z.array(TriageQuestionSchema),
  answers: z.record(z.string(), z.array(z.string())).default({}),
  alreadyTriagedCount: z.number().int().nonnegative().default(0),
  cachedCount: z.number().int().nonnegative().default(0),
  llmUsed: z.boolean().default(false),
  llmCostUsd: z.number().nonnegative().default(0),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
});
export type TriageSession = z.infer<typeof TriageSessionSchema>;

export const StartGitHubTriageInputSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use the form owner/name"),
  repositoryName: z.string().regex(REPOSITORY_NAME).optional(),
  useLlm: z.boolean().default(false),
  staleDays: z.number().int().min(1).max(365).optional(),
  triagedLabel: z.string().min(1).max(60).optional(),
});
export type StartGitHubTriageInput = z.infer<typeof StartGitHubTriageInputSchema>;

export const ApplyTriageInputSchema = z.object({
  answers: z.record(z.string(), z.array(z.string())).default({}),
  selectedIssueIds: z.array(z.string()).optional(),
  repositoryName: z.string().regex(REPOSITORY_NAME).optional(),
  /** Explicitly opt in/out of reversible `nightshift-triaged` label auto-apply on this workspace. */
  autoApplyTriageLabels: z.boolean().optional(),
});
export type ApplyTriageInput = z.infer<typeof ApplyTriageInputSchema>;
