import { z } from "zod";

/**
 * Messages between the control service and the Local Runner.
 * The control service sends the name of a repository only. The runner owns the folder and the commands,
 * so the control service cannot select what runs on the user's computer.
 */

const JobIdSchema = z.string().regex(/^job_[0-9a-f]{8}$/);
export const REPOSITORY_NAME = /^[\w-][\w.-]{0,99}$/;
const AgentNameSchema = z.string().min(1).max(40);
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
  /** The last steps of an agent that started this task in an earlier run. */
  handover: z.object({ agent: z.string().optional(), steps: z.array(z.string()) }).optional(),
  /** The agents for this run, in the order in which they work. Without it, the runner uses its own order. */
  agents: z.array(AgentNameSchema).optional(),
  /**
   * plan: divide the goal into parts, and change nothing.
   * merge: combine the branches in `merge`. An agent works only when there is a conflict or a failed test.
   * review: read the change on the branch of the job, and change nothing.
   */
  mode: z.enum(["plan", "merge", "review"]).optional(),
  /** Branches of other parts to add before the work starts. */
  merge: z.array(z.string()).optional(),
  lastAttempt: z.boolean(),
  timeLimitSec: z.number().positive(),
  budgetUsd: z.number().positive(),
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

const RunLogSchema = z.array(z.object({ kind: z.enum(["does", "says"]), text: z.string().max(600) })).max(40);

export const RunnerPollSchema = z.object({
  runnerId: z.string().min(8).max(80),
  /** The agents of this runner, in its own order. */
  agents: z.array(AgentNameSchema).min(1).max(10),
  repositories: z.array(z.string().regex(REPOSITORY_NAME)).min(1).max(50),
  /** The repositories that come from GitHub, so this runner can open a pull request. */
  onGitHub: z.array(z.string().regex(REPOSITORY_NAME)).max(50).default([]),
  /** What this version of the runner knows. An older runner sends nothing. */
  can: z.array(z.string().max(40)).max(20).default([]),
  runs: z
    .array(
      z.object({
        id: z.string().max(80),
        step: z.enum(["change", "check"]),
        activity: z.string().max(300),
        agent: AgentNameSchema.optional(),
        /** Tokens that the current agent used in this run until now. */
        tokens: z.number().int().nonnegative().default(0),
        /** What the agent did and said since the last poll. An older runner sends only `activity`. */
        log: RunLogSchema.optional(),
      }),
    )
    .max(50)
    .default([]),
});
export type RunnerPoll = z.infer<typeof RunnerPollSchema>;

export interface PullRequestOrder {
  id: string;
  jobId: string;
  repository: string;
  title: string;
  body: string;
}

export interface RunnerOrders {
  start: RunRequest[];
  /** Runs that must stop. */
  stop: string[];
  /** Agents of this runner that are at a limit, so they must not work now. */
  paused: Array<{ agent: string; why: "limit" | "allowance" }>;
  /** Agents that the user turned off. They do not start work, but they finish the work that they do now. */
  off: string[];
  pullRequests: PullRequestOrder[];
  /** True while a task in a repository of this runner is not complete, so more work can come. */
  busy?: boolean;
  /** Suggested wait before the next poll. Longer when idle so a Sprite can sleep. */
  nextPollMs?: number;
}

export const PullRequestSchema = z.object({
  url: z.string().max(500).regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/[\w./?=&%-]+$/),
  /** False when the branch is on GitHub, but the user must open the pull request there. */
  opened: z.boolean(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;
export const PullRequestResultSchema = z.union([PullRequestSchema, z.object({ error: z.string().min(1).max(2000) })]);
export type PullRequestResult = z.infer<typeof PullRequestResultSchema>;

/** What one agent used in one run. The agent reports the numbers. Tokens do not include cached input. */
export const AgentUseSchema = z.object({
  agent: AgentNameSchema,
  tokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  /**
   * Why the agent could not finish.
   * limit: the plan of the agent is at its limit. allowance: the allowance of the user is used.
   * access: the agent has no login or no credit.
   */
  stopped: z.enum(["limit", "allowance", "access"]).optional(),
  /** When the limit of the plan ends, if the agent said so. */
  resetsAt: z.string().datetime().optional(),
});
export type AgentUse = z.infer<typeof AgentUseSchema>;

/** What an agent found in the change of another agent. REVISE means that the change has a real problem. */
export const AgentReviewSchema = z.object({
  verdict: z.enum(["PASS", "REVISE"]),
  findings: z.array(z.string().trim().min(1).max(600)).max(6).default([]),
});
export type AgentReview = z.infer<typeof AgentReviewSchema>;

export const ChangeSetSchema = z.object({
  branch: z.string().max(200),
  files: z
    .array(z.object({ path: z.string().max(1000), added: z.number().int(), removed: z.number().int() }))
    .max(2000),
});
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

export const RunResultSchema = z.object({
  summary: z.string().max(8000).default(""),
  /** All the agents that worked in this run, in order. */
  usage: z.array(AgentUseSchema).max(10).default([]),
  choices: z
    .array(z.object({ question: z.string(), chosen: z.string(), alternatives: z.array(z.string()).default([]) }))
    .max(50)
    .default([]),
  /** The action that the agent did not take, because it is not easy to undo. */
  stoppedBefore: z.string().max(2000).default(""),
  changes: ChangeSetSchema.optional(),
  /** The plan as JSON text, after a run with the mode "plan". */
  plan: z.string().max(100_000).optional(),
  /** The result of a run with the mode "review". Missing when the agent gave no usable review. */
  review: AgentReviewSchema.optional(),
  diff: z.string().max(300_000).default(""),
  /** Missing when the repository has no test command, or when the tests did not start. */
  test: z
    .object({ command: z.string().max(1000), passed: z.boolean(), output: z.string().max(20_000), durationMs: z.number() })
    .optional(),
  /** The last lines of the agent, which no poll sent. */
  log: RunLogSchema.optional(),
  timedOut: z.boolean().default(false),
  /** True when every agent is at a limit. The work is saved, and it continues when an agent can work again. */
  waits: z.boolean().default(false),
  /** True when the user stopped the runner. The work is saved, and it continues when a runner connects again. */
  runnerStopped: z.boolean().default(false),
  /** Set when the user wants a second test run on the worker. The archive is the branch, as a tar.gz file in Base64. */
  onWorker: z.union([z.object({ archive: z.string().min(1).max(7_000_000) }), z.object({ error: z.string().max(500) })]).optional(),
  /** Set when the agent could not do the work, for example when it is not logged in. */
  error: z.string().max(4000).optional(),
});
export type RunResult = z.infer<typeof RunResultSchema>;
