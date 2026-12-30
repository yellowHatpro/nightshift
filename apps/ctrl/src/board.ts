import {
  boardColumn,
  compareWaiting,
  isEasyToUndo,
  type BoardColumn,
  type ChangeSet,
  type Choice,
  type Job,
  type Priority,
  type StagedAction,
  type TaskNode,
} from "@nightshift/core";
import type { NightshiftDB } from "./db.js";

export interface BoardCard {
  id: string;
  title: string;
  column: BoardColumn;
  status: Job["status"];
  priority: Priority;
  source: string;
  domain?: string;
  repository?: string;
  agent?: string;
  changes?: ChangeSet;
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
  /** Why the job is in its column, in one sentence. */
  note?: string;
  choices: Choice[];
  actions: Array<{ id: string; title: string; description: string; easyToUndo: boolean; target: string }>;
  /** Set when an approved action ran against a simulated connector, so nothing was sent. */
  simulatedAction: boolean;
}

function noteFor(job: Job, open: StagedAction[], repositories: string[], taskError?: string): string | undefined {
  // The checks did not pass, so say that this is the decision of the user.
  if (job.place?.held && job.place.column === "done" && job.status !== "COMPLETED") return "Marked done by you.";
  switch (job.status) {
    case "NEEDS_MORE_TIME":
    case "COMPLETED":
      return open[0] && !isEasyToUndo(open[0]) ? open[0].description : job.summary;
    case "AWAITING_PLAN_APPROVAL":
      return "The plan is ready. Work starts when you approve it.";
    case "NEEDS_ATTENTION":
    case "FAILED":
      return job.error ?? taskError ?? job.summary;
    case "READY":
    case "QUEUED":
      if (job.repository && !repositories.includes(job.repository.name)) {
        return `Waits for a runner. In ${job.repository.name}, run: nightshift runner`;
      }
      if (job.status === "READY") return undefined;
      return job.place?.column === "working" ? "Starts when a place is free." : undefined;
    default:
      return undefined;
  }
}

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

/** `repositories` are the names that the connected runners offer. */
export function buildBoard(
  db: NightshiftDB,
  repositories: string[] = [],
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

  for (const { job, actions, column } of listBoard(db)) {
    counts[column] += 1;

    const tasks = db.listTasksForJob(job.id);
    const open = actions.filter((a) => a.status === "PENDING_APPROVAL");
    // While a step runs, its summary says what the agent does now.
    const running = tasks.find((t) => t.status === "RUNNING" || t.status === "VERIFYING");

    // Count the last verification of each step only. An earlier failed attempt was replaced.
    const lastByTask = new Map(db.listVerificationsForJob(job.id).map((v) => [v.taskId, v]));
    const checks = [...lastByTask.values()].flatMap((v) => v.deterministicChecks);

    cards.push({
      id: job.id,
      title: job.title,
      column,
      status: job.status,
      priority: job.priority,
      source: job.source ?? job.trigger.webhookSource ?? (job.trigger.type === "cron" ? "Schedule" : "Nightshift"),
      domain: job.domainHint,
      repository: job.repository?.name,
      agent: job.agent,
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
      timeLimitSec: job.constraints.maxDurationSec,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      note: noteFor(job, open, repositories, tasks.find((t) => t.status === "FAILED")?.error),
      choices: job.choices,
      actions: open.map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        easyToUndo: isEasyToUndo(a),
        target: `${a.connector} ${a.method} ${a.endpoint}`,
      })),
      simulatedAction: actions.some(
        (a) => a.status === "APPROVED_EXECUTED" && (a.executionResult ?? "").startsWith('{"mode":"simulated"'),
      ),
    });
  }

  return { cards, counts, ready: cards.filter((c) => c.status === "READY").length };
}
