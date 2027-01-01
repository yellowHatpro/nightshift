import {
  boardColumn,
  compareWaiting,
  isEasyToUndo,
  type AcceptanceStatus,
  type BoardColumn,
  type ChangeSet,
  type Choice,
  type CriticReview,
  type Job,
  type Priority,
  type PullRequest,
  type StagedAction,
  type TaskNode,
} from "@nightshift/core";
import type { NightshiftDB } from "./db.js";
import { isFinished } from "./goals.js";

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
  agent?: string;
  preferredAgent?: string;
  /** The goal that this task is a part of, and its progress. */
  goal?: { id: string; title: string; done: number; total: number };
  /** The parts of this goal. Empty until the user approves the plan. */
  parts?: Array<{ id: string; title: string; column: BoardColumn; status: Job["status"]; paused: boolean }>;
  changes?: ChangeSet;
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
  /** Why the job is in its column, in one sentence. */
  note?: string;
  /** When a waiting task can start again, because an agent is at its limit until then. */
  waitsUntil?: string;
  pullRequest?: PullRequest;
  /** True when the tests passed but a review found a problem, so the user can accept the change as it is. */
  canAccept: boolean;
  /** True when a runner can open a draft pull request for this task now. */
  canOpenPr: boolean;
  choices: Choice[];
  actions: Array<{ id: string; title: string; description: string; easyToUndo: boolean; target: string }>;
  /** Set when an approved action ran against a simulated connector, so nothing was sent. */
  simulatedAction: boolean;
}

function noteFor(job: Job, open: StagedAction[], waits?: string, taskError?: string): string | undefined {
  // The checks did not pass, so say that this is the decision of the user.
  if (job.place?.held && job.place.column === "done" && job.status !== "COMPLETED") return "Marked done by you.";
  switch (job.status) {
    case "NEEDS_MORE_TIME":
    case "COMPLETED":
      return open[0] && !isEasyToUndo(open[0]) ? open[0].description : job.summary;
    case "AWAITING_PLAN_APPROVAL":
      return job.goal ? `The plan has ${job.goal.parts.length} ${job.goal.parts.length === 1 ? "part" : "parts"}. Open it, then approve it.` : "The plan is ready. Work starts when you approve it.";
    case "NEEDS_ATTENTION":
    case "FAILED":
      return job.error ?? taskError ?? job.summary;
    case "READY":
    case "QUEUED":
      if (waits) return waits;
      if (job.status === "READY") return undefined;
      return job.place?.column === "working" ? "Starts when a place is free." : undefined;
    default:
      return undefined;
  }
}

/** The review of the current change. A step that runs again makes its earlier review old. */
export function reviewOf(db: NightshiftDB, jobId: string): CriticReview | undefined {
  const ended = new Set(db.listTasksForJob(jobId).filter((t) => t.status === "SUCCEEDED" || t.status === "FAILED").map((t) => t.id));
  const last = new Map(db.listVerificationsForJob(jobId).map((v) => [v.taskId, v]));
  return [...last.values()].filter((v) => v.criticReview && ended.has(v.taskId)).at(-1)?.criticReview;
}

export const isTestedWithProblem = (db: NightshiftDB, job: Job): boolean =>
  job.status === "NEEDS_ATTENTION" && Boolean(job.repository) && reviewOf(db, job.id)?.verdict === "REVISE";

/** Only for work that passed its tests, and only when the user reviewed all choices. A part goes out with its goal. */
export const canOpenPr = (job: Job, onGitHub: string[]): boolean =>
  job.status === "COMPLETED" &&
  !job.pullRequest &&
  !job.goalId &&
  Boolean(job.changes?.files.length && job.repository && onGitHub.includes(job.repository.name)) &&
  !job.choices.some((c) => c.review === "open");

/** All jobs on the board, in the order of the cards. Waiting jobs are in the order in which they run. */
export function listBoard(db: NightshiftDB): Array<{ job: Job; actions: StagedAction[]; column: BoardColumn }> {
  const now = Date.now();
  const rows = db.listJobs(200).flatMap((job) => {
    const actions = db.listStagedActions(job.id);
    const column = boardColumn(job, actions);
    return column ? [{ job, actions, column }] : [];
  });
  const waiting = rows
    .filter((r) => r.column === "tonight")
    .reverse()
    .map((r) => ({ ...r, job: { ...r.job, queuedAt: r.job.queuedAt ?? new Date(now).toISOString() } }))
    .sort((a, b) => compareWaiting(a.job, b.job, now));
  // A card that the user did not place comes first, and the newest is at the top.
  const order = (r: (typeof rows)[number]) => (r.job.place?.column === r.column ? r.job.place.order : -1);
  return [...waiting, ...rows.filter((r) => r.column !== "tonight").sort((a, b) => order(a) - order(b))];
}

/** What the board must know about the connected runners. */
export interface RunnerState {
  whyWaits: (job: Job) => { note: string; until?: string } | undefined;
  onGitHub: string[];
}

export function buildBoard(
  db: NightshiftDB,
  runners: RunnerState = { whyWaits: () => undefined, onGitHub: [] },
): { cards: BoardCard[]; counts: Record<BoardColumn, number>; ready: number } {
  const counts: Record<BoardColumn, number> = {
    tonight: 0,
    working: 0,
    more_time: 0,
    attention: 0,
    needs_you: 0,
    done: 0,
  };
  const cards: BoardCard[] = [];

  const rows = listBoard(db);
  const progress = (goalId: string) => {
    const goal = db.getJob(goalId);
    if (!goal || goal.status === "CANCELLED") return undefined;
    const parts = db.listParts(goalId);
    return { id: goalId, title: goal.title, done: parts.filter(isFinished).length, total: parts.length };
  };

  for (const { job, actions, column } of rows) {
    counts[column] += 1;

    const tasks = db.listTasksForJob(job.id);
    const waits = job.status === "READY" || job.status === "QUEUED" ? runners.whyWaits(job) : undefined;
    const open = actions.filter((a) => a.status === "PENDING_APPROVAL");
    // While a step runs, its summary says what the agent does now.
    const running = tasks.find((t) => t.status === "RUNNING" || t.status === "VERIFYING");

    // Count the last verification of each step only. An earlier failed attempt was replaced.
    const lastByTask = new Map(db.listVerificationsForJob(job.id).map((v) => [v.taskId, v]));
    const review = reviewOf(db, job.id);
    // A step that runs again makes its earlier result old.
    const ended = new Set(tasks.filter((t) => t.status === "SUCCEEDED" || t.status === "FAILED").map((t) => t.id));
    const checks = [...lastByTask.values()].filter((v) => ended.has(v.taskId)).flatMap((v) => v.deterministicChecks);

    cards.push({
      id: job.id,
      title: job.title,
      column,
      status: job.status,
      acceptance: job.acceptance,
      revision: job.revision,
      priority: job.priority,
      source: job.source ?? job.trigger.webhookSource ?? (job.trigger.type === "cron" ? "Schedule" : "Nightshift"),
      domain: job.domainHint,
      repository: job.repository?.name,
      workspace: job.externalRef?.workspace,
      agent: job.agent,
      preferredAgent: job.preferredAgent,
      goal: job.goalId ? progress(job.goalId) : undefined,
      parts:
        job.goal &&
        db.listParts(job.id).flatMap((part) => {
          const shown = boardColumn(part, db.listStagedActions(part.id));
          return shown ? [{ id: part.id, title: part.title, column: shown, status: part.status, paused: Boolean(part.place?.paused) }] : [];
        }),
      changes: job.changes,
      steps: {
        done: tasks.filter((t) => t.status === "SUCCEEDED").length,
        total: tasks.length,
        current: running && (running.outputSummary ?? running.title),
        items: tasks.map(({ title, status, attempts, startedAt, completedAt }) => ({
          title,
          status,
          attempts,
          startedAt,
          completedAt,
        })),
      },
      checks: { passed: checks.filter((c) => c.passed).length, total: checks.length },
      review: review && { by: review.model, passed: review.verdict === "PASS" },
      paused: Boolean(job.place?.paused),
      timeLimitSec: job.constraints.maxDurationSec,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      note: noteFor(job, open, waits?.note, tasks.find((t) => t.status === "FAILED")?.error),
      waitsUntil: waits?.until,
      pullRequest: job.pullRequest,
      canAccept: isTestedWithProblem(db, job),
      canOpenPr: canOpenPr(job, runners.onGitHub),
      choices: job.choices,
      actions: open.map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        easyToUndo: isEasyToUndo(a),
        target: `${a.connector} ${a.method} ${a.endpoint}`,
      })),
      simulatedAction: actions.some((a) => a.status === "SIMULATED"),
    });
  }

  return { cards, counts, ready: cards.filter((c) => c.status === "READY").length };
}
