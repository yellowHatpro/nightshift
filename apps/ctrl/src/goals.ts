import { jobBranch, type Job } from "@nightshift/core";
import type { NightshiftDB } from "./db.js";

type Jobs = Pick<NightshiftDB, "getJob" | "listParts">;

/** A task that the user moved to Done also counts, because that is the decision of the user. */
export const isFinished = (job: Job): boolean => job.status === "COMPLETED" || Boolean(job.place?.held && job.place.column === "done");

/**
 * The tasks that must be complete before this one.
 * When the user removed a part, the parts before it take its place.
 */
function earlier(db: Jobs, job: Job, counts: (job: Job) => boolean): Job[] {
  if (job.goal) return job.goal.approved ? db.listParts(job.id).filter(counts) : [];
  const found = new Map<string, Job>();
  const add = (ids: string[] = []) => {
    for (const id of ids) {
      const before = db.getJob(id);
      if (!before) continue;
      if (counts(before)) found.set(id, before);
      else add(before.after);
    }
  };
  add(job.after);
  return [...found.values()];
}

/** Why this task waits for other parts of its goal. Undefined when it can start. */
export function waitsForParts(db: Jobs, job: Job): string | undefined {
  const open = earlier(db, job, (j) => j.status !== "CANCELLED").filter((j) => !isFinished(j));
  if (open.length === 0) return undefined;
  const stopped = open.find((j) => ["NEEDS_ATTENTION", "FAILED", "NEEDS_MORE_TIME"].includes(j.status));
  if (stopped) return `Waits for "${stopped.title}", which stopped.`;
  return open.length === 1 ? `Waits for "${open[0]!.title}".` : `Waits for ${open.length} parts.`;
}

/** The branches with the work that this task continues from. */
export function startPoint(db: Jobs, job: Job): { startFrom?: string; merge: string[] } {
  const branches = earlier(db, job, (j) => j.status !== "CANCELLED" && Boolean(j.changes)).map((j) => jobBranch(j.id));
  // The goal shows all changes of its parts, so it starts from the original code.
  if (job.goal || branches.length === 0) return { startFrom: job.repository?.startFrom, merge: branches };
  return { startFrom: branches[0], merge: branches.slice(1) };
}
