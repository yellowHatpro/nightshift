import type { BoardColumn, Job, StagedAction } from "./schemas.js";

/** Jobs at or below this time limit count as short, so they can use the place kept free for them. */
export const SHORT_JOB_SEC = 30 * 60;
/** A waiting job moves up one priority level each time this much time passes. */
export const AGING_STEP_MS = 60 * 60 * 1000;

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 } as const;

/**
 * A draft pull request or reversible GitHub issue label can be undone cleanly with no code mutation.
 * Every other external write (comments, closures, merges, edits) is treated as not easy to undo.
 */
export function isEasyToUndo(action: Pick<StagedAction, "connector" | "method" | "endpoint" | "payloadPreview">): boolean {
  if (action.connector !== "github" || action.method !== "POST") return false;
  if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(action.endpoint) && action.payloadPreview.draft === true) return true;
  if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/labels$/.test(action.endpoint)) return true;
  return false;
}

/** Returns the board column for a job, or null when the job is not shown on the board. */
export function boardColumn(job: Pick<Job, "status" | "choices" | "place">, actions: StagedAction[]): BoardColumn | null {
  if (job.place?.held && job.status !== "CANCELLED") return job.place.column;
  switch (job.status) {
    case "READY":
    case "QUEUED":
      return "tonight";
    case "PLANNING":
    case "RUNNING":
    case "VERIFYING":
      return "working";
    case "NEEDS_MORE_TIME":
      return "more_time";
    case "AWAITING_PLAN_APPROVAL":
      return "needs_you";
    case "NEEDS_ATTENTION":
    case "FAILED":
      return "attention";
    case "CANCELLED":
      return null;
    case "COMPLETED": {
      const open = actions.filter((a) => a.status === "PENDING_APPROVAL");
      if (open.some((a) => !isEasyToUndo(a))) return "needs_you";
      if (actions.some((a) => a.status === "FAILED")) return "attention";
      if (job.choices.some((c) => c.review === "open")) return "attention";
      return "done";
    }
  }
}

type QueueJob = Pick<Job, "id" | "priority" | "createdAt" | "queuedAt" | "constraints" | "place">;

/** A lower score runs first. Priority sets the score, and time in the queue makes it lower. */
export function waitingScore(j: QueueJob, nowMs: number): number {
  const waitedMs = Math.max(0, nowMs - Date.parse(j.queuedAt ?? j.createdAt));
  return PRIORITY_RANK[j.priority] - Math.floor(waitedMs / AGING_STEP_MS);
}

const startsFirst = (j: QueueJob) => j.place?.column === "working";

export function compareWaiting(a: QueueJob, b: QueueJob, nowMs: number): number {
  const order = (j: QueueJob) => j.place?.order ?? Number.MAX_SAFE_INTEGER;
  // The jobs that the user moved to Working start first.
  if (startsFirst(a) || startsFirst(b)) return Number(startsFirst(b)) - Number(startsFirst(a)) || order(a) - order(b);
  return waitingScore(a, nowMs) - waitingScore(b, nowMs) || order(a) - order(b) || a.createdAt.localeCompare(b.createdAt);
}

/**
 * Selects the next job, or null when nothing can start now.
 * The last free place is kept for short jobs, so long jobs cannot use every place.
 * A job that the user moved to Working can use it.
 */
export function selectNextJob<T extends QueueJob>(
  waiting: T[],
  running: QueueJob[],
  maxParallel: number,
  nowMs = Date.now(),
): T | null {
  if (running.length >= maxParallel) return null;
  const isLong = (j: QueueJob) => j.constraints.maxDurationSec > SHORT_JOB_SEC;
  const longAllowed = maxParallel === 1 || running.filter(isLong).length < maxParallel - 1;
  const candidates = waiting.filter((j) => longAllowed || !isLong(j) || startsFirst(j));
  return candidates.sort((a, b) => compareWaiting(a, b, nowMs))[0] ?? null;
}
