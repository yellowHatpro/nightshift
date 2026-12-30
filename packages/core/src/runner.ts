import { z } from "zod";

/**
 * Messages between the control service and the Local Runner.
 * The control service sends the name of a repository only. The runner owns the folder and the commands,
 * so the control service cannot select what runs on the user's computer.
 */

const JobIdSchema = z.string().regex(/^job_[0-9a-f]{8}$/);
export const REPOSITORY_NAME = /^[\w-][\w.-]{0,99}$/;
export const jobBranch = (jobId: string): string => `nightshift/${jobId}`;

export const RunRequestSchema = z.object({
  id: z.string(),
  jobId: JobIdSchema,
  repository: z.string().regex(REPOSITORY_NAME),
  /** An earlier Nightshift branch to start from. The default is the current commit of the repository. */
  startFrom: z.string().optional(),
  title: z.string(),
  objective: z.string(),
  context: z.string().optional(),
  /** What failed in the attempt before this one. */
  feedback: z.string().optional(),
  lastAttempt: z.boolean(),
  timeLimitSec: z.number().positive(),
  budgetUsd: z.number().positive(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const RunnerPollSchema = z.object({
  runnerId: z.string().min(8).max(80),
  /** The agent that does the work of this runner. */
  agent: z.string().min(1).max(40),
  repositories: z.array(z.string().regex(REPOSITORY_NAME)).min(1).max(50),
  runs: z
    .array(z.object({ id: z.string().max(80), step: z.enum(["change", "check"]), activity: z.string().max(300) }))
    .max(50)
    .default([]),
});
export type RunnerPoll = z.infer<typeof RunnerPollSchema>;

export const ChangeSetSchema = z.object({
  branch: z.string().max(200),
  files: z
    .array(z.object({ path: z.string().max(1000), added: z.number().int(), removed: z.number().int() }))
    .max(2000),
});
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

export const RunResultSchema = z.object({
  summary: z.string().max(8000).default(""),
  costUsd: z.number().nonnegative().default(0),
  choices: z
    .array(z.object({ question: z.string(), chosen: z.string(), alternatives: z.array(z.string()).default([]) }))
    .max(50)
    .default([]),
  /** The action that the agent did not take, because it is not easy to undo. */
  stoppedBefore: z.string().max(2000).default(""),
  changes: ChangeSetSchema.optional(),
  diff: z.string().max(300_000).default(""),
  /** Missing when the repository has no test command, or when the tests did not start. */
  test: z
    .object({ command: z.string().max(1000), passed: z.boolean(), output: z.string().max(20_000), durationMs: z.number() })
    .optional(),
  timedOut: z.boolean().default(false),
  /** Set when the agent could not do the work, for example when it is not logged in. */
  error: z.string().max(4000).optional(),
});
export type RunResult = z.infer<typeof RunResultSchema>;
