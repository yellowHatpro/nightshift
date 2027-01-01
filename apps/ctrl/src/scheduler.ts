import crypto from "node:crypto";
import {
  boardColumn,
  getBlockedTasks,
  getRunnableTasks,
  jobBranch,
  selectNextJob,
  waitingScore,
  type BoardColumn,
  type ConnectorGrant,
  type CreateJobInput,
  type Job,
  type JobFeedback,
  type ReviewJobInput,
  type TaskNode,
} from "@nightshift/core";
import { isTestedWithProblem, listBoard } from "./board.js";
import type { TaskExecutor } from "./agent-loop.js";
import type { CapabilityRegistry } from "./capabilities.js";
import type { NightshiftDB } from "./db.js";
import { isFinished } from "./goals.js";
import { repositoryPlan, type RepositoryJobs } from "./repository-job.js";
import type { DagPlanner } from "./planner.js";
import type { ResourceGovernor } from "./resource-governor.js";
import { withSpriteKeepAwake } from "./sprite-task.js";
import type { TaskVerifier } from "./verifier.js";
import type { WorkerClient } from "./worker-client.js";

const DEFAULT_GRANTS: ConnectorGrant[] = [
  { connector: "openrouter", allowedEndpoints: ["POST /chat/*"], blockedEndpoints: [] },
  {
    connector: "github",
    allowedEndpoints: ["GET /repos/*/pulls", "POST /repos/*/pulls", "GET /repos/*/issues*", "GET /repos/*/contents/*"],
    blockedEndpoints: ["/repos/*/merges*", "/repos/*/pulls/*/merge", "/admin/*"],
  },
  { connector: "search", allowedEndpoints: ["POST /search*"], blockedEndpoints: [] },
];

/** Why a waiting task does not start while the user stopped all work. */
export const STOPPED_NOTE = "All agents are stopped. Select Resume all to continue.";

const COLUMN_TITLE: Record<BoardColumn, string> = {
  tonight: "Tonight",
  working: "Working",
  more_time: "Needs more time",
  attention: "Needs attention",
  needs_you: "Needs you",
  done: "Done",
};

/** A job that was interrupted this many times is stopped, so it cannot restart forever. */
const MAX_RECOVERIES = 3;

export class JobScheduler {
  private readonly activeJobs = new Set<string>();
  private readonly waiters = new Map<string, Array<(job: Job) => void>>();
  private readonly stoppedJobs = new Set<string>();
  private cronTimer?: NodeJS.Timeout;
  private jobStarts = 0;
  /** Set while the whole worker is restored. A new job waits for it. */
  private wholeRestore?: Promise<unknown>;

  constructor(
    private readonly db: NightshiftDB,
    private readonly capabilities: CapabilityRegistry,
    private readonly planner: DagPlanner,
    private readonly executor: TaskExecutor,
    private readonly verifier: TaskVerifier,
    private readonly worker: WorkerClient,
    private readonly maxParallel = 3,
    private readonly repositoryJobs?: RepositoryJobs,
    private readonly governor?: ResourceGovernor,
  ) {
    repositoryJobs?.onReady(() => this.pump());
  }

  startCronLoop(intervalMs = 60_000): void {
    if (this.cronTimer) return;
    this.cronTimer = setInterval(() => {
      void this.tickSchedules();
    }, intervalMs);
    this.cronTimer.unref();
  }

  stopCronLoop(): void {
    if (this.cronTimer) {
      clearInterval(this.cronTimer);
      this.cronTimer = undefined;
    }
  }

  private async tickSchedules(): Promise<void> {
    const now = new Date();
    for (const s of this.db.listSchedules()) {
      if (!s.enabled) continue;
      if (!this.cronMatchesMinute(s.cronExpr, now)) continue;
      if (s.lastRunAt && now.getTime() - new Date(s.lastRunAt).getTime() < 55_000) continue;
      this.db.markScheduleRan(s.id, now.toISOString());
      this.createAndDispatchJob({
        ...s.jobTemplate,
        trigger: { type: "cron", schedule: s.cronExpr },
      });
    }
  }

  private cronMatchesMinute(expr: string, d: Date): boolean {
    const parts = expr.trim().split(/\s+/);
    if (parts.length !== 5) return false;
    const vals = [d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];
    return parts.every((field, idx) => {
      if (field === "*") return true;
      if (field.startsWith("*/")) {
        const step = Number(field.slice(2));
        return step > 0 && vals[idx] % step === 0;
      }
      return Number(field) === vals[idx];
    });
  }

  /** `part` links the job to the goal that it is a part of. */
  createAndDispatchJob(input: CreateJobInput, part?: Pick<Job, "id" | "goalId" | "after">): { job: Job; donePromise: Promise<Job> } {
    const now = new Date().toISOString();
    const job: Job = {
      id: `job_${crypto.randomBytes(4).toString("hex")}`,
      title: input.title,
      objective: input.objective,
      context: input.context,
      domainHint: input.domainHint,
      constraints: {
        maxBudgetUsd: input.constraints?.maxBudgetUsd ?? 1.5,
        maxDurationSec: input.constraints?.maxDurationSec ?? 900,
        maxTasks: input.constraints?.maxTasks ?? 6,
        deadline: input.constraints?.deadline,
        approvalMode: input.constraints?.approvalMode ?? "stage_for_briefing",
      },
      allowedConnectors: input.allowedConnectors?.length ? input.allowedConnectors : DEFAULT_GRANTS,
      expectedDeliverables: input.expectedDeliverables ?? [],
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      trigger: input.trigger ?? { type: "on_demand" },
      status: "QUEUED",
      acceptance: "UNREVIEWED",
      revision: 1,
      externalRef: input.externalRef,
      spentUsd: 0,
      simulateFailureOnce: Boolean(input.simulateFailureOnce),
      priority: input.priority ?? "normal",
      source: input.source,
      repository: input.repository,
      preferredAgent: input.preferredAgent,
      goal: input.goal ? { parts: [], approved: false } : undefined,
      choices: [],
      createdAt: now,
      ...part,
    };

    if (input.hold) {
      const held: Job = { ...job, status: "READY" };
      this.db.insertJob(held);
      this.db.appendEvent({
        jobId: job.id,
        level: "info",
        type: "job.ready",
        message: "Added to the board. It starts when you start the night.",
      });
      return { job: held, donePromise: Promise.resolve(held) };
    }

    this.db.insertJob(job);
    this.db.appendEvent({
      jobId: job.id,
      level: "info",
      type: "job.queued",
      message: `Job "${job.title}" queued (budget $${job.constraints.maxBudgetUsd.toFixed(2)}, mode=${job.constraints.approvalMode})`,
    });

    return { job, donePromise: this.enqueue(job.id) };
  }

  /** Puts a job in the queue. The promise resolves when the job stops for any reason. */
  private enqueue(jobId: string): Promise<Job> {
    this.db.updateJob(jobId, {
      status: "QUEUED",
      queuedAt: new Date().toISOString(),
      summary: undefined,
      error: undefined,
      completedAt: undefined,
      place: undefined,
    });
    const done = new Promise<Job>((resolve) => {
      this.waiters.set(jobId, [...(this.waiters.get(jobId) ?? []), resolve]);
    });
    this.pump();
    return done;
  }

  /** Starts waiting jobs while there is a free place and deterministic shift reserves allow it. */
  private pump(): void {
    if (this.db.getStop()) return;
    for (;;) {
      if (this.governor) {
        const gate = this.governor.checkShiftGate(0);
        if (!gate.allowed) return;
      }
      // A job that waits for a runner must not take a place from the other jobs.
      const canStart = (j: Job) => !j.repository || Boolean(this.repositoryJobs?.canRun(j));
      const waiting = this.db.listJobsByStatus(["QUEUED"]).filter((j) => !this.activeJobs.has(j.id) && canStart(j));
      const running = [...this.activeJobs].map((id) => this.db.getJob(id)).filter((j): j is Job => j !== null);
      const next = selectNextJob(waiting, running, this.maxParallel);
      if (!next) return;
      this.activeJobs.add(next.id);
      this.db.updateJob(next.id, { place: undefined });
      void this.runJob(next.id).then((job) => {
        // A job that waits for an agent did not end. It starts again from the queue.
        if (job.status !== "QUEUED") this.settle(job);
        this.pump();
      });
    }
  }

  private settle(job: Job): void {
    for (const resolve of this.waiters.get(job.id) ?? []) resolve(job);
    this.waiters.delete(job.id);
  }

  /** Starts every job that the user agreed to on the board. A goal starts with all its parts. */
  startNight(ids?: Set<string>): Job[] {
    const ready = this.db.listJobsByStatus(["READY"]).filter((job) => !ids || ids.has(job.id) || ids.has(job.goalId ?? ""));
    const queuedAt = new Date().toISOString();
    for (const job of ready) {
      this.db.updateJob(job.id, { status: "QUEUED", queuedAt, completedAt: undefined });
      this.db.appendEvent({
        jobId: job.id,
        level: "info",
        type: "job.queued",
        message: "The night started. This job waits for a free place.",
      });
    }
    this.pump();
    return ready;
  }

  /** Continues a stopped job. Finished steps are kept, and the job gets a new time limit. */
  continueJob(jobId: string): Job {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error("Job not found");
    if (job.place?.paused && job.status === "NEEDS_MORE_TIME") return this.resumeJob(job);
    if (!["NEEDS_MORE_TIME", "NEEDS_ATTENTION", "FAILED"].includes(job.status) || this.activeJobs.has(jobId)) {
      throw new Error("This job cannot continue now");
    }
    this.db.appendEvent({ jobId, level: "info", type: "job.continued", message: "You continued this job." });
    void this.enqueue(jobId);
    return this.db.getJob(jobId)!;
  }

  /** Stops the agent now and keeps its work. The job keeps its place on the board, and another job can use the free place. */
  pauseJob(jobId: string): Job {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error("Job not found");
    if (!job.repository || !this.hasAgent(jobId)) throw new Error("No agent works on this task now");
    return this.pauseRun(job);
  }

  /** Stops all work on all computers, and saves it. Nothing starts until resumeAll, also after a restart. */
  stopAll(): Job[] {
    const jobs = this.db.listJobsByStatus(["QUEUED", "PLANNING", "RUNNING", "VERIFYING"]).filter((j) => this.hasAgent(j.id));
    const before = this.db.getStop();
    // Save this first, so that no other task takes a free place.
    this.db.saveStop({ at: before?.at ?? new Date().toISOString(), jobs: [...new Set([...(before?.jobs ?? []), ...jobs.map((j) => j.id)])] });
    return jobs.map((j) => this.pauseRun(j));
  }

  /** Continues the tasks that stopAll paused. A task that the user paused before stays paused. */
  resumeAll(): Job[] {
    const ids = this.db.getStop()?.jobs ?? [];
    this.db.saveStop(undefined);
    const jobs = ids.flatMap((id) => this.db.getJob(id) ?? []).filter((j) => j.place?.paused && j.status === "NEEDS_MORE_TIME");
    const resumed = jobs.map((j) => this.resumeJob(j));
    this.pump();
    return resumed;
  }

  private pauseRun(job: Job): Job {
    const jobId = job.id;
    this.stopRun(jobId);
    // A step on the worker ends first, and its result counts.
    if (job.repository) this.waitAtStep(jobId);
    this.db.updateJob(jobId, {
      status: "NEEDS_MORE_TIME",
      summary: "You paused this task. Its work is saved.",
      completedAt: new Date().toISOString(),
      place: { column: "working", order: job.place?.column === "working" ? job.place.order : 0, held: true, paused: true },
    });
    this.db.appendEvent({ jobId, level: "info", type: "job.paused", message: "You paused this task. The agent stopped, and its work is saved." });
    return this.db.getJob(jobId)!;
  }

  /**
   * Gives the agent a message from the user. An agent cannot read during its work,
   * so it stops, its work is saved, and it continues with the message. A paused or stopped job continues too.
   */
  messageJob(jobId: string, text: string): Job {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error("Job not found");
    if (!job.repository) throw new Error("Only a task in a project can get a message");
    if (["COMPLETED", "CANCELLED", "AWAITING_PLAN_APPROVAL"].includes(job.status)) throw new Error("No agent will work on this task again. Ask for changes instead");
    if (job.goal?.approved) throw new Error("This step only combines the parts. Send the message to a part");
    const works = this.hasAgent(jobId);
    const context = [job.context, `Message from the user during the work. It is newer than the task text, so it comes first:\n${text}`].filter(Boolean).join("\n\n").slice(-16000);
    this.db.updateJob(jobId, { context });
    this.db.appendEvent({ jobId, level: "info", type: "user.message", message: text });
    if (works) this.stopRun(jobId);
    if (works || job.place?.paused) return this.resumeJob(this.db.getJob(jobId)!);
    if (["NEEDS_MORE_TIME", "NEEDS_ATTENTION", "FAILED"].includes(job.status) && !this.activeJobs.has(jobId)) void this.enqueue(jobId);
    return this.db.getJob(jobId)!;
  }

  private resumeJob(job: Job): Job {
    this.waitAtStep(job.id);
    this.db.updateJob(job.id, {
      status: "QUEUED",
      queuedAt: new Date().toISOString(),
      completedAt: undefined,
      summary: undefined,
      error: undefined,
      place: { column: "working", order: job.place?.column === "working" ? job.place.order : 0, held: true },
    });
    this.db.appendEvent({ jobId: job.id, level: "info", type: "job.resumed", message: "The task continues from its saved work." });
    this.pump();
    return this.db.getJob(job.id)!;
  }

  /** A step that stopped is not in progress. */
  private waitAtStep(jobId: string): void {
    for (const t of this.db.listTasksForJob(jobId)) {
      if (t.status === "RUNNING" || t.status === "VERIFYING") this.db.updateTask(t.id, { status: "PENDING", outputSummary: undefined, completedAt: new Date().toISOString() });
    }
  }

  /**
   * Records explicit human acceptance or a multi-night revision request without losing job identity.
   * Verification passing sets `PENDING_REVIEW`; only this method sets `ACCEPTED` or schedules Revision N+1.
   */
  reviewJob(jobId: string, input: ReviewJobInput): { job: Job; feedback: JobFeedback } {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error("Job not found");
    if (this.activeJobs.has(jobId) || ["PLANNING", "RUNNING", "VERIFYING"].includes(job.status)) {
      throw new Error("Wait until this task finishes before reviewing it");
    }

    const comment = (input.comment ?? "").trim();
    const addedCriteria = (input.addedCriteria ?? []).map((c) => c.trim()).filter(Boolean);
    const now = new Date().toISOString();

    if (input.decision === "accept") {
      // The user decides when a review found a problem in a change that passed its tests.
      if (isTestedWithProblem(this.db, job)) this.db.updateJob(job.id, { status: "COMPLETED", error: undefined, place: undefined });
      else if (job.status !== "COMPLETED") {
        throw new Error("Only a verified, completed task can be accepted");
      }
      const feedback: JobFeedback = {
        id: `fb_${crypto.randomBytes(4).toString("hex")}`,
        jobId: job.id,
        revision: job.revision,
        decision: "accept",
        comment,
        addedCriteria: [],
        createdAt: now,
      };
      this.db.insertJobFeedback(feedback);
      if (comment) {
        this.db.insertMemory({
          id: `mem_${crypto.randomBytes(4).toString("hex")}`,
          namespace: job.repository?.name ?? job.domainHint ?? "feedback",
          title: `Accepted note (rev ${job.revision}): ${job.title}`.slice(0, 140),
          content: comment.slice(0, 1200),
          sourceJobId: job.id,
          tags: ["accepted", "feedback"],
          scope: "task",
          workspace: job.externalRef?.workspace ?? job.repository?.name,
          category: "preference",
          sourceAgent: "You",
          confidence: 0.95,
          createdAt: now,
        });
      }
      for (const done of [job, ...this.db.listParts(job.id).filter((p) => p.status === "COMPLETED")]) this.db.updateJob(done.id, { acceptance: "ACCEPTED" });
      this.db.appendEvent({
        jobId: job.id,
        level: "success",
        type: "job.accepted",
        message: comment ? `Accepted revision ${job.revision}: ${comment}` : `Accepted revision ${job.revision}.`,
      });
      return { job: this.db.getJob(job.id)!, feedback };
    }

    if (!comment && addedCriteria.length === 0) {
      throw new Error("Describe the changes or additional requirements needed for the next shift");
    }

    const feedback: JobFeedback = {
      id: `fb_${crypto.randomBytes(4).toString("hex")}`,
      jobId: job.id,
      revision: job.revision,
      decision: "request_changes",
      comment,
      addedCriteria,
      createdAt: now,
    };
    this.db.insertJobFeedback(feedback);
    // Keep one-time feedback scoped to the task by default so it never silently becomes a global preference.
    this.db.insertMemory({
      id: `mem_${crypto.randomBytes(4).toString("hex")}`,
      namespace: job.repository?.name ?? job.domainHint ?? "feedback",
      title: `Review feedback (rev ${job.revision}): ${job.title}`.slice(0, 140),
      content: [comment, ...addedCriteria.map((c) => `Requirement: ${c}`)].filter(Boolean).join(" | ").slice(0, 1200),
      sourceJobId: job.id,
      tags: ["feedback", "revision", `rev-${job.revision}`],
      scope: "task",
      workspace: job.externalRef?.workspace ?? job.repository?.name,
      category: "preference",
      sourceAgent: "You",
      confidence: 0.95,
      createdAt: now,
    });

    const nextRevision = job.revision + 1;
    const mergedCriteria = [...new Set([...job.acceptanceCriteria, ...addedCriteria])];
    const feedbackNote = [
      `[Revision ${nextRevision} feedback from user review of rev ${job.revision}]`,
      comment || undefined,
      addedCriteria.length > 0 ? `Additional requirements:\n${addedCriteria.map((c) => `- ${c}`).join("\n")}` : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    const nextContext = [job.context, feedbackNote].filter(Boolean).join("\n\n").slice(-16000);

    // Keep prior artifacts, verifications, and job identity; reset task nodes for the next revision.
    for (const t of this.db.listTasksForJob(job.id)) {
      this.db.updateTask(t.id, {
        status: "PENDING",
        attempts: 0,
        outputSummary: undefined,
        error: undefined,
        startedAt: undefined,
        completedAt: undefined,
      });
    }
    for (const a of this.db.listStagedActions(job.id)) {
      if (a.status === "PENDING_APPROVAL") {
        this.db.updateStagedAction(a.id, "REJECTED", `Superseded by revision ${nextRevision}`);
      }
    }

    const nextRepo = job.repository
      ? { ...job.repository, startFrom: job.changes ? jobBranch(job.id) : job.repository.startFrom }
      : undefined;

    this.db.updateJob(job.id, {
      status: input.hold ? "READY" : "QUEUED",
      acceptance: "CHANGES_REQUESTED",
      revision: nextRevision,
      context: nextContext,
      acceptanceCriteria: mergedCriteria,
      repository: nextRepo,
      error: undefined,
      completedAt: undefined,
      place: undefined,
      queuedAt: input.hold ? undefined : now,
    });
    this.db.appendEvent({
      jobId: job.id,
      level: "info",
      type: "job.revision_requested",
      message: `Prepared revision ${nextRevision} from human feedback${input.hold ? " (waiting in Tonight)" : " (queued)"}.`,
    });

    if (!input.hold) {
      void this.enqueue(job.id);
    }
    return { job: this.db.getJob(job.id)!, feedback };
  }

  /**
   * Moves a job to a place on the board. The user can move every job to every column.
   * A move never approves an action outside Nightshift.
   * Returns a message when the result is not clear from the board.
   */
  moveJob(jobId: string, to: BoardColumn, beforeId?: string): { message?: string } {
    const job = this.db.getJob(jobId);
    const from = job && boardColumn(job, this.db.listStagedActions(jobId));
    if (!job || !from) throw new Error("This task is not on the board");
    if (job.goal && job.status === "AWAITING_PLAN_APPROVAL" && (to === "tonight" || to === "working")) {
      const parts = this.approveGoal(jobId);
      if (to === "working") this.startNight(new Set([jobId]));
      return { message: `You approved the plan. Its ${parts.length === 1 ? "part is" : `${parts.length} parts are`} on the board.` };
    }
    const starts = this.isStarting(jobId);

    let message: string | undefined;
    // A job that starts now can still show in Tonight for a moment.
    if (starts ? to !== "working" && (from !== to || to === "tonight") : from !== to) {
      if (to === "tonight" || to === "working") message = this.queueAgain(job, to);
      else this.holdIn(job, to);
    }
    this.placeOnBoard(jobId, to, beforeId);
    if (to === "working" && job.goal?.approved) this.startNight(new Set([jobId]));
    this.pump();
    if (to === "working" && from !== to && this.db.getJob(jobId)?.status === "QUEUED" && !this.isStarting(jobId)) {
      message = this.db.getStop()
        ? STOPPED_NOTE
        : job.repository && !this.repositoryJobs?.canRun(job)
          ? (this.repositoryJobs?.whyWaits(job)?.note ?? "This task waits for a runner.")
          : "All places are in use. This task starts when a place is free.";
    }
    return { message };
  }

  private isStarting(jobId: string): boolean {
    return this.activeJobs.has(jobId) && !this.stoppedJobs.has(jobId);
  }

  /** True while an agent works on the job, also in a run from before a restart. */
  private hasAgent(jobId: string): boolean {
    return this.isStarting(jobId) || Boolean(this.repositoryJobs?.finishesEarlierRun(jobId));
  }

  /** Stops the current run. A step on the worker ends first. Work on the runner stops now, and its changes are saved. */
  private stopRun(jobId: string): void {
    if (this.activeJobs.has(jobId)) {
      this.stoppedJobs.add(jobId);
      this.repositoryJobs?.stop(jobId);
    } else {
      // A runner can still work on it, when the run started before a restart.
      this.repositoryJobs?.stop(jobId);
      this.settle(this.db.getJob(jobId)!);
    }
  }

  /** Lets a job wait for the night, or start at the next free place. */
  private queueAgain(job: Job, to: "tonight" | "working"): string | undefined {
    const again = job.status === "COMPLETED";
    if (again) this.resetJob(job);
    else if (["PLANNING", "RUNNING", "VERIFYING", "QUEUED"].includes(job.status)) this.stopRun(job.id);
    this.db.updateJob(job.id, {
      status: to === "tonight" ? "READY" : "QUEUED",
      queuedAt: to === "tonight" ? undefined : new Date().toISOString(),
      error: undefined,
      completedAt: to === "tonight" && !again ? new Date().toISOString() : undefined,
      place: { column: to, order: 0, held: to === "working" },
    });
    this.db.appendEvent({
      jobId: job.id,
      level: "info",
      type: to === "tonight" ? "job.held" : "job.queued",
      message: `You moved this job to ${to === "tonight" ? "Tonight" : "Working"}.${job.status === "AWAITING_PLAN_APPROVAL" ? " This approves its plan." : ""}`,
    });
    return again ? "This task runs again from its first step." : undefined;
  }

  /** Prepares a completed job to run again. Its files stay. Actions that still wait are rejected, because the new run makes new ones. */
  private resetJob(job: Job): void {
    for (const t of this.db.listTasksForJob(job.id)) {
      this.db.updateTask(t.id, {
        status: "PENDING",
        attempts: 0,
        outputSummary: undefined,
        error: undefined,
        startedAt: undefined,
        completedAt: undefined,
      });
    }
    for (const a of this.db.listStagedActions(job.id)) {
      if (a.status === "PENDING_APPROVAL") this.db.updateStagedAction(a.id, "REJECTED", "The job runs again");
    }
    this.db.updateJob(job.id, { choices: [], changes: undefined, pullRequest: undefined, summary: undefined, spentUsd: 0, startedAt: undefined });
  }

  /** Keeps a job in a column where work does not run. Work in progress stops. */
  private holdIn(job: Job, to: BoardColumn): void {
    const patch: Partial<Job> = {};
    if (["READY", "QUEUED", "PLANNING", "RUNNING", "VERIFYING"].includes(job.status)) {
      this.stopRun(job.id);
      const tasks = this.db.listTasksForJob(job.id);
      const done = tasks.filter((t) => t.status === "SUCCEEDED").length;
      patch.status = "NEEDS_MORE_TIME";
      patch.completedAt = new Date().toISOString();
      patch.summary = tasks.length > 0 ? `You stopped this task. ${done} of ${tasks.length} steps are finished.` : "You moved this task here. It did not start.";
    }
    if (to === "done" && job.status === "COMPLETED") {
      patch.choices = job.choices.map((c) => (c.review === "open" ? { ...c, review: "kept" } : c));
    }
    const natural = boardColumn({ ...job, ...patch, place: undefined }, this.db.listStagedActions(job.id));
    this.db.updateJob(job.id, { ...patch, place: { column: to, order: 0, held: natural !== to } });
    this.db.appendEvent({
      jobId: job.id,
      level: "info",
      type: "job.moved",
      message: `You moved this job to ${COLUMN_TITLE[to]}.`,
    });
  }

  /**
   * Puts a job before another one in its column, or at the end.
   * In Tonight, if the new place needs another priority, the job takes the priority of the job next to it.
   */
  private placeOnBoard(jobId: string, column: BoardColumn, beforeId?: string): void {
    const now = Date.now();
    const all = listBoard(this.db).filter((r) => r.column === column || r.job.id === jobId).map((r) => r.job);
    const moved = all.find((j) => j.id === jobId);
    if (!moved) return;
    const order = all.filter((j) => j !== moved);
    const found = order.findIndex((j) => j.id === beforeId);
    const index = found < 0 ? order.length : found;
    const [previous, next] = [order[index - 1], order[index]];
    order.splice(index, 0, moved);
    order.forEach((j, i) => {
      const { held = false, paused } = j.place?.column === column ? j.place : {};
      this.db.updateJob(j.id, { place: { column, order: i, held, paused } });
    });
    if (column !== "tonight") return;
    const score = waitingScore(moved, now);
    const like =
      previous && score < waitingScore(previous, now) ? previous : next && score > waitingScore(next, now) ? next : undefined;
    if (like) {
      this.db.updateJob(jobId, {
        priority: like.priority,
        queuedAt: moved.status === "QUEUED" ? like.queuedAt : undefined,
      });
    }
  }

  /** Puts interrupted work back in the queue, for example after the Sprite restarted. */
  recoverInterruptedJobs(): void {
    this.db.failInterruptedActions();
    for (const job of this.db.listJobsByStatus(["PLANNING", "RUNNING", "VERIFYING"])) {
      const recoveries = this.db.countEvents(job.id, "job.recovered");
      if (recoveries >= MAX_RECOVERIES) {
        this.db.updateJob(job.id, {
          status: "FAILED",
          error: `Stopped after ${MAX_RECOVERIES} interruptions.`,
          completedAt: new Date().toISOString(),
        });
        this.repositoryJobs?.stop(job.id);
        continue;
      }
      this.db.updateJob(job.id, { status: "QUEUED" });
      this.db.appendEvent({
        jobId: job.id,
        level: "warn",
        type: "job.recovered",
        message: "Nightshift restarted. This job continues from its last finished step.",
      });
    }
    this.pump();
  }

  cancelJob(jobId: string): Job | null {
    const job = this.db.getJob(jobId);
    if (!job) return null;
    if (this.activeJobs.has(jobId)) this.stopRun(jobId);
    else this.repositoryJobs?.stop(jobId);
    this.db.updateJob(jobId, {
      status: "CANCELLED",
      place: undefined,
      completedAt: new Date().toISOString(),
    });
    this.db.appendEvent({
      jobId,
      level: "warn",
      type: "job.cancelled",
      message: "Job cancelled by user.",
    });
    const cancelled = this.db.getJob(jobId)!;
    if (!this.activeJobs.has(jobId)) this.settle(cancelled);
    // Without its goal, the rest of the work has no use. Finished parts stay.
    for (const part of this.db.listParts(jobId)) if (!isFinished(part)) this.cancelJob(part.id);
    // A part that waited for this one can start now.
    this.pump();
    return cancelled;
  }

  /** Makes one task for each part of the plan. `keep` has the keys of the parts that the user wants. The default is all parts. */
  approveGoal(jobId: string, keep?: string[]): Job[] {
    const job = this.db.getJob(jobId);
    if (!job?.goal || job.status !== "AWAITING_PLAN_APPROVAL") throw new Error("This goal has no plan that waits for approval");
    const all = new Map(job.goal.parts.map((p) => [p.key, p]));
    const parts = job.goal.parts.filter((p) => !keep || keep.includes(p.key));
    if (parts.length === 0) throw new Error("Select one or more parts");
    const ids = new Map(parts.map((p) => [p.key, `job_${crypto.randomBytes(4).toString("hex")}`]));
    // When a part is not wanted, the parts before it take its place.
    const before = (key: string): string[] => (ids.has(key) ? [ids.get(key)!] : (all.get(key)?.after ?? []).flatMap(before));

    this.db.deleteTasksForJob(jobId);
    this.db.updateJob(jobId, {
      status: "READY",
      goal: { parts, approved: true },
      place: undefined,
      queuedAt: undefined,
      startedAt: undefined,
      completedAt: undefined,
    });
    this.db.appendEvent({ jobId, level: "success", type: "plan.approved", message: `You approved the plan with ${parts.length} ${parts.length === 1 ? "part" : "parts"}.` });
    return parts.map((p, i) => {
      const others = parts.filter((o) => o !== p).map((o) => `- ${o.title}`);
      return this.createAndDispatchJob(
        {
          title: p.title,
          objective: p.objective,
          context: [
            `This is part ${i + 1} of ${parts.length} of a larger goal. Do only this part.`,
            others.length > 0 && `Other agents do these parts:\n${others.join("\n")}`,
            `The full goal, for your information only:\n${job.title}\n${job.objective}`,
            job.context,
          ]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, 16000),
          domainHint: job.domainHint,
          constraints: { ...job.constraints, approvalMode: "stage_for_briefing" },
          allowedConnectors: job.allowedConnectors,
          priority: job.priority,
          source: job.source,
          repository: job.repository,
          hold: true,
        },
        { id: ids.get(p.key)!, goalId: jobId, after: [...new Set(p.after.flatMap(before))] },
      ).job;
    });
  }

  /** Asks an agent for a different plan. */
  changePlan(jobId: string, comment: string): Job {
    const job = this.db.getJob(jobId);
    if (!job?.goal || job.status !== "AWAITING_PLAN_APPROVAL") throw new Error("This goal has no plan that waits for approval");
    const last = job.goal.parts.map((p) => `- ${p.title}${p.after.length > 0 ? ` (after ${p.after.join(", ")})` : ""}`).join("\n");
    this.db.appendEvent({ jobId, level: "info", type: "plan.requested", message: `You asked for a different plan: ${comment}` });
    this.db.updateJob(jobId, {
      goal: { parts: [], approved: false },
      context: [job.context, `The last plan had these parts:\n${last}\nThe user wants this change to the plan:\n${comment}`].filter(Boolean).join("\n\n").slice(-16000),
      startedAt: undefined,
    });
    void this.enqueue(jobId);
    return this.db.getJob(jobId)!;
  }

  approvePlanAndResume(jobId: string): Promise<Job> {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (job.status !== "AWAITING_PLAN_APPROVAL") {
      throw new Error(`Job is not awaiting plan approval (status=${job.status})`);
    }
    this.db.appendEvent({
      jobId,
      level: "success",
      type: "plan.approved",
      message: "Execution plan approved by user. Starting DAG execution.",
    });
    return this.enqueue(jobId);
  }

  /** Runs one job. Only pump() calls this, after it reserves a place in activeJobs. */
  private async runJob(jobId: string): Promise<Job> {
    this.jobStarts += 1;
    try {
      await this.wholeRestore?.catch(() => undefined);
      return await withSpriteKeepAwake(async () => {
        const job = this.db.getJob(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (this.stoppedJobs.has(jobId)) return job;

        // A job that already has a plan continues with its unfinished steps.
        const existingTasks = this.db.listTasksForJob(jobId);
        if (existingTasks.length > 0) {
          for (const t of existingTasks) {
            if (t.status !== "SUCCEEDED" && t.status !== "PENDING") {
              this.db.updateTask(t.id, { status: "PENDING", error: undefined, completedAt: undefined });
            }
          }
          return this.executePlannedDag(jobId);
        }

        // Phase 1: Planning
        this.db.updateJob(jobId, { status: "PLANNING", startedAt: new Date().toISOString() });
        const memories = this.db.searchMemories(`${job.title} ${job.objective}`, 6);
        this.db.appendEvent({
          jobId,
          level: "info",
          type: "plan.started",
          message: `Planning bounded DAG using ${this.capabilities.list().length} capabilities and ${memories.length} shared memory record(s)...`,
        });

        const { plan, mode, costUsd } = job.repository
          ? { plan: repositoryPlan(job), mode: "fixed", costUsd: 0 }
          : await this.planner.planJob(job, this.capabilities.list(), memories);
        // Do not save this plan. A later run must plan again, so that the user can still approve the plan.
        if (this.stoppedJobs.has(jobId)) return this.db.getJob(jobId)!;
        const keyToId = new Map<string, string>();
        for (const pt of plan.tasks) {
          keyToId.set(pt.key, `task_${crypto.randomBytes(4).toString("hex")}`);
        }

        const taskNodes: TaskNode[] = plan.tasks.map((pt) => ({
          id: keyToId.get(pt.key)!,
          jobId,
          title: pt.title,
          instructions: pt.instructions,
          dependsOn: pt.dependsOn.map((k) => keyToId.get(k)!),
          capabilityId: pt.capabilityId,
          runtime: pt.runtime,
          model: pt.model,
          connectorScopes: pt.connectorScopes,
          riskLevel: pt.riskLevel,
          verifiers: pt.verifiers,
          attempts: 0,
          maxAttempts: 2,
          rollbackOnRetry: true,
          status: "PENDING",
          spentUsd: 0,
        }));

        this.db.insertTasks(taskNodes);
        this.db.updateJob(jobId, { spentUsd: Number((job.spentUsd + costUsd).toFixed(5)) });
        this.db.appendEvent({
          jobId,
          level: "success",
          type: "plan.ready",
          message: `Planned ${taskNodes.length}-task DAG (${mode}): ${plan.rationale}`,
          meta: { taskCount: taskNodes.length, mode },
        });

        if (job.constraints.approvalMode === "approve_plan" && !job.goal) {
          this.db.updateJob(jobId, { status: "AWAITING_PLAN_APPROVAL" });
          this.db.appendEvent({
            jobId,
            level: "warn",
            type: "plan.awaiting_approval",
            message: "Paused for user plan approval before dispatching worker tasks.",
          });
          return this.db.getJob(jobId)!;
        }

        return this.executePlannedDag(jobId);
      });
    } catch (err) {
      if (this.stoppedJobs.has(jobId)) return this.db.getJob(jobId)!;
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateJob(jobId, {
        status: "FAILED",
        error: msg,
        completedAt: new Date().toISOString(),
      });
      this.db.appendEvent({
        jobId,
        level: "error",
        type: "job.failed",
        message: `Job failed: ${msg}`,
      });
      return this.db.getJob(jobId)!;
    } finally {
      this.activeJobs.delete(jobId);
      this.stoppedJobs.delete(jobId);
    }
  }

  private async executePlannedDag(jobId: string): Promise<Job> {
    if (this.db.getJob(jobId)?.repository) {
      if (!this.repositoryJobs) throw new Error("This Nightshift cannot run repository tasks");
      return this.repositoryJobs.run(jobId, () => this.stoppedJobs.has(jobId));
    }
    this.db.updateJob(jobId, {
      status: "RUNNING",
      startedAt: this.db.getJob(jobId)?.startedAt ?? new Date().toISOString(),
    });
    const deadline = Date.now() + this.db.getJob(jobId)!.constraints.maxDurationSec * 1000;
    let outOfTime = false;

    // Ensure Worker Sprite is healthy before starting
    const workerHealth = await this.worker.health();
    this.db.appendEvent({
      jobId,
      level: "info",
      type: "worker.ready",
      message: `Connected to Worker Sprite (mode=${workerHealth.mode}, zeroProviderKeysInEnv=${workerHealth.zeroProviderKeysInEnv})`,
    });

    while (true) {
      if (this.stoppedJobs.has(jobId)) {
        return this.db.getJob(jobId)!;
      }

      const job = this.db.getJob(jobId)!;
      const tasks = this.db.listTasksForJob(jobId);

      // Mark tasks blocked by failed upstream dependencies
      for (const blocked of getBlockedTasks(tasks)) {
        this.db.updateTask(blocked.id, {
          status: "BLOCKED",
          error: "Skipped because an upstream dependency failed.",
        });
      }

      const freshTasks = this.db.listTasksForJob(jobId);
      const runnable = getRunnableTasks(freshTasks);
      if (runnable.length === 0) {
        break;
      }

      // Check budget & wall-clock caps
      if (job.spentUsd >= job.constraints.maxBudgetUsd) {
        this.db.appendEvent({
          jobId,
          level: "error",
          type: "budget.exceeded",
          message: `Hard budget cap ($${job.constraints.maxBudgetUsd}) reached; halting remaining tasks.`,
        });
        for (const t of runnable) {
          this.db.updateTask(t.id, { status: "BLOCKED", error: "Job budget cap reached" });
        }
        break;
      }
      if (Date.now() >= deadline) {
        outOfTime = true;
        this.db.appendEvent({
          jobId,
          level: "warn",
          type: "timeout.exceeded",
          message: `Reached the time limit of ${Math.round(job.constraints.maxDurationSec / 60)} min. Finished steps are saved.`,
        });
        break;
      }

      // Execute independent ready tasks concurrently (fan-out parallelism!)
      const batch = runnable.slice(0, 2);
      if (batch.length > 1) {
        this.db.appendEvent({
          jobId,
          level: "info",
          type: "dag.parallel_batch",
          message: `Dispatching ${batch.length} independent tasks in parallel: ${batch.map((b) => `"${b.title}"`).join(" + ")}`,
        });
      }

      await Promise.all(batch.map((t) => this.runSingleTaskWithRetry(jobId, t.id, batch.length > 1, deadline)));
    }

    const finalTasks = this.db.listTasksForJob(jobId);
    if (outOfTime) {
      const done = finalTasks.filter((t) => t.status === "SUCCEEDED").length;
      this.db.updateJob(jobId, {
        status: "NEEDS_MORE_TIME",
        summary: `${done} of ${finalTasks.length} steps are finished and saved.`,
        completedAt: new Date().toISOString(),
      });
      return this.db.getJob(jobId)!;
    }
    const allSucceeded = finalTasks.length > 0 && finalTasks.every((t) => t.status === "SUCCEEDED");
    const anyFailed = finalTasks.some((t) => t.status === "FAILED" || t.status === "BLOCKED");
    const stagedCount = this.db.listStagedActions(jobId).length;
    const artifactCount = this.db.listArtifactsForJob(jobId).length;

    const finalStatus = allSucceeded ? "COMPLETED" : anyFailed ? "NEEDS_ATTENTION" : "COMPLETED";
    const summary = allSucceeded
      ? `All ${finalTasks.length} steps passed their checks. Files saved: ${artifactCount}. Actions that wait for approval: ${stagedCount}.`
      : `Completed ${finalTasks.filter((t) => t.status === "SUCCEEDED").length}/${finalTasks.length} steps. Review the failed step, then continue or remove the task.`;

    this.db.updateJob(jobId, {
      status: finalStatus,
      ...(finalStatus === "COMPLETED" ? { acceptance: "PENDING_REVIEW" as const } : {}),
      summary,
      completedAt: new Date().toISOString(),
    });
    this.db.appendEvent({
      jobId,
      level: allSucceeded ? "success" : "warn",
      type: allSucceeded ? "job.completed" : "job.needs_attention",
      message: summary,
    });
    return this.db.getJob(jobId)!;
  }

  /**
   * Undoes a failed attempt, but never the work of another step or job.
   * A Sprite checkpoint covers the whole worker, so it is safe only when no other job had a turn since then.
   */
  private async rollBack(
    jobId: string,
    taskId: string,
    checkpoint: { id: string; safeForWholeWorker: () => boolean },
    parallelStep: boolean,
    nextAttempt: number,
  ): Promise<void> {
    const log = (type: string, message: string) => this.db.appendEvent({ jobId, taskId, level: "warn", type, message });
    if (parallelStep) {
      log("checkpoint.skipped", `Attempt ${nextAttempt} starts without a rollback, because another step used the same folder.`);
      return;
    }
    if (!checkpoint.safeForWholeWorker()) {
      const { waitMs } = await this.worker.restoreCheckpoint(checkpoint.id, jobId);
      log("checkpoint.restored", `Rolled back only the folder of this task in ${waitMs}ms before attempt ${nextAttempt}. Other tasks continue.`);
      return;
    }
    const restore = this.worker.restoreCheckpoint(checkpoint.id);
    this.wholeRestore = restore;
    try {
      const { restored, waitMs } = await restore;
      log("checkpoint.restored", `Rolled back the worker to ${restored} in ${waitMs}ms before attempt ${nextAttempt}`);
    } finally {
      this.wholeRestore = undefined;
    }
  }

  private async runSingleTaskWithRetry(jobId: string, taskId: string, parallelStep: boolean, deadline: number): Promise<void> {
    const job = this.db.getJob(jobId)!;
    const task = this.db.getTask(taskId)!;
    const capability = this.capabilities.get(task.capabilityId) ?? this.capabilities.list()[0];

    let checkpoint: { id: string; safeForWholeWorker: () => boolean } | undefined;
    if (task.riskLevel !== "READ_ONLY") {
      const alone = this.activeJobs.size === 1;
      const starts = this.jobStarts;
      const cp = await this.worker.createCheckpoint(`pre-${jobId}-${taskId}`, jobId);
      checkpoint = {
        id: cp.checkpointId,
        safeForWholeWorker: () => alone && this.activeJobs.size === 1 && this.jobStarts === starts,
      };
      this.db.updateTask(taskId, { preCheckpointId: cp.checkpointId });
      this.db.appendEvent({
        jobId,
        taskId,
        level: "info",
        type: "checkpoint.created",
        message: `Pre-task checkpoint ${cp.checkpointId} captured in ${cp.durationMs}ms (${cp.mode})`,
      });
    }

    let previousFeedback: string | undefined;

    for (let attempt = 1; attempt <= task.maxAttempts; attempt += 1) {
      // The user stopped the job. The attempt in progress ended, and no new one starts.
      if (this.stoppedJobs.has(jobId)) {
        this.db.updateTask(taskId, { status: "PENDING" });
        return;
      }
      this.db.updateTask(taskId, {
        status: "RUNNING",
        attempts: attempt,
        startedAt: task.startedAt ?? new Date().toISOString(),
      });
      this.db.appendEvent({
        jobId,
        taskId,
        level: "info",
        type: "task.started",
        message: `Running "${task.title}" (attempt ${attempt}/${task.maxAttempts}, capability=${capability.id})`,
      });

      try {
        const upstreamArtifacts = this.db
          .listArtifactsForJob(jobId)
          .filter((a) => task.dependsOn.includes(a.taskId));
        const memories = this.db.searchMemories(`${job.title} ${task.title} ${job.objective}`, 6);

        const execRes = await this.executor.execute({
          job,
          task: this.db.getTask(taskId)!,
          capability,
          attempt,
          previousFailureFeedback: previousFeedback,
          upstreamArtifacts,
          memories,
          deadline,
        });

        // Update job & task spend
        const currentJob = this.db.getJob(jobId)!;
        this.db.updateJob(jobId, {
          spentUsd: Number((currentJob.spentUsd + execRes.costUsd).toFixed(5)),
        });

        // Run Tiered Verifier
        this.db.updateTask(taskId, { status: "VERIFYING" });
        const report = await this.verifier.verify(
          currentJob,
          this.db.getTask(taskId)!,
          attempt,
          execRes.artifacts,
        );
        this.db.insertVerification(report);

        if (report.passed) {
          let postCheckpointId: string | undefined;
          if (task.riskLevel !== "READ_ONLY") {
            const cpPost = await this.worker.createCheckpoint(`post-${jobId}-${taskId}`);
            postCheckpointId = cpPost.checkpointId;
          }
          this.db.updateTask(taskId, {
            status: "SUCCEEDED",
            postCheckpointId,
            outputSummary: execRes.summary,
            spentUsd: Number((task.spentUsd + execRes.costUsd).toFixed(5)),
            completedAt: new Date().toISOString(),
            error: undefined,
          });
          this.db.appendEvent({
            jobId,
            taskId,
            level: "success",
            type: "task.verified",
            message: `Verified "${task.title}" (${report.deterministicChecks.length} deterministic check(s) passed${report.criticReview ? `, critic ${report.criticReview.score}/100` : ""})`,
          });
          return;
        }

        // Verification failed — capture concrete failure evidence
        const failedChecks = report.deterministicChecks
          .filter((c) => !c.passed)
          .map((c) => `${c.name}: ${c.evidence}`)
          .concat(report.criticReview?.verdict === "PASS" ? [] : (report.criticReview?.findings ?? []))
          .join(" | ");
        previousFeedback = `Attempt ${attempt} failed verification: ${failedChecks}`;

        this.db.appendEvent({
          jobId,
          taskId,
          level: "warn",
          type: "verification.failed",
          message: previousFeedback,
        });
      } catch (err) {
        if (Date.now() >= deadline) {
          // The job stops at its limit. This step starts again when the user gives it more time.
          this.db.updateTask(taskId, { status: "PENDING" });
          return;
        }
        previousFeedback = err instanceof Error ? err.message : String(err);
        this.db.appendEvent({
          jobId,
          taskId,
          level: "error",
          type: "task.error",
          message: `Attempt ${attempt} threw error: ${previousFeedback}`,
        });
      }

      if (attempt < task.maxAttempts && task.rollbackOnRetry && checkpoint && !this.stoppedJobs.has(jobId)) {
        await this.rollBack(jobId, taskId, checkpoint, parallelStep, attempt + 1);
      }
    }

    this.db.updateTask(taskId, {
      status: "FAILED",
      error: previousFeedback ?? "Verification failed after max attempts",
      completedAt: new Date().toISOString(),
    });
  }
}
