import crypto from "node:crypto";
import {
  getBlockedTasks,
  getRunnableTasks,
  type ConnectorGrant,
  type CreateJobInput,
  type Job,
  type TaskNode,
} from "@nightshift/core";
import type { TaskExecutor } from "./agent-loop.js";
import type { CapabilityRegistry } from "./capabilities.js";
import type { NightshiftDB } from "./db.js";
import type { DagPlanner } from "./planner.js";
import { withSpriteKeepAwake } from "./sprite-task.js";
import type { TaskVerifier } from "./verifier.js";
import type { WorkerClient } from "./worker-client.js";

const DEFAULT_GRANTS: ConnectorGrant[] = [
  { connector: "openrouter", allowedEndpoints: ["/chat/*"], blockedEndpoints: [] },
  {
    connector: "github",
    allowedEndpoints: ["/repos/*/pulls", "/repos/*/issues*", "/repos/*/contents/*"],
    blockedEndpoints: ["/repos/*/merges*", "/repos/*/pulls/*/merge", "/admin/*"],
  },
  { connector: "slack", allowedEndpoints: ["/chat.postMessage"], blockedEndpoints: ["/admin.*"] },
  { connector: "search", allowedEndpoints: ["/search*"], blockedEndpoints: [] },
];

export class JobScheduler {
  private readonly activeJobs = new Set<string>();
  private readonly cancelledJobs = new Set<string>();
  private cronTimer?: NodeJS.Timeout;

  constructor(
    private readonly db: NightshiftDB,
    private readonly capabilities: CapabilityRegistry,
    private readonly planner: DagPlanner,
    private readonly executor: TaskExecutor,
    private readonly verifier: TaskVerifier,
    private readonly worker: WorkerClient,
  ) {}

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

  createAndDispatchJob(input: CreateJobInput, waitForCompletion = false): { job: Job; donePromise: Promise<Job> } {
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
      spentUsd: 0,
      simulateFailureOnce: Boolean(input.simulateFailureOnce),
      createdAt: now,
    };

    this.db.insertJob(job);
    this.db.appendEvent({
      jobId: job.id,
      level: "info",
      type: "job.queued",
      message: `Job "${job.title}" queued (budget $${job.constraints.maxBudgetUsd.toFixed(2)}, mode=${job.constraints.approvalMode})`,
    });

    const donePromise = this.runJob(job.id);
    if (!waitForCompletion) {
      donePromise.catch(() => {
        // Errors are persisted on the job record and event stream
      });
    }
    return { job, donePromise };
  }

  cancelJob(jobId: string): Job | null {
    this.cancelledJobs.add(jobId);
    const job = this.db.getJob(jobId);
    if (!job) return null;
    this.db.updateJob(jobId, {
      status: "CANCELLED",
      completedAt: new Date().toISOString(),
    });
    this.db.appendEvent({
      jobId,
      level: "warn",
      type: "job.cancelled",
      message: "Job cancelled by user.",
    });
    return this.db.getJob(jobId);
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
    return this.executePlannedDag(jobId);
  }

  async runJob(jobId: string): Promise<Job> {
    if (this.activeJobs.has(jobId)) {
      return this.db.getJob(jobId)!;
    }
    this.activeJobs.add(jobId);

    try {
      return await withSpriteKeepAwake(`nightshift-${jobId}`, async () => {
        const job = this.db.getJob(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);

        // Phase 1: Planning
        this.db.updateJob(jobId, { status: "PLANNING", startedAt: new Date().toISOString() });
        const memories = this.db.searchMemories(`${job.title} ${job.objective}`, 6);
        this.db.appendEvent({
          jobId,
          level: "info",
          type: "plan.started",
          message: `Planning bounded DAG using ${this.capabilities.list().length} capabilities and ${memories.length} shared memory record(s)...`,
        });

        const { plan, mode, costUsd } = await this.planner.planJob(job, this.capabilities.list(), memories);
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

        if (job.constraints.approvalMode === "approve_plan") {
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
      this.cancelledJobs.delete(jobId);
    }
  }

  private async executePlannedDag(jobId: string): Promise<Job> {
    this.db.updateJob(jobId, { status: "RUNNING" });
    const startMs = Date.now();

    // Ensure Worker Sprite is healthy before starting
    const workerHealth = await this.worker.health();
    this.db.appendEvent({
      jobId,
      level: "info",
      type: "worker.ready",
      message: `Connected to Worker Sprite (mode=${workerHealth.mode}, zeroProviderKeysInEnv=${workerHealth.zeroProviderKeysInEnv})`,
    });

    while (true) {
      if (this.cancelledJobs.has(jobId)) {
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
      if ((Date.now() - startMs) / 1000 > job.constraints.maxDurationSec) {
        this.db.appendEvent({
          jobId,
          level: "error",
          type: "timeout.exceeded",
          message: `Job wall-clock cap (${job.constraints.maxDurationSec}s) exceeded.`,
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

      await Promise.all(batch.map((t) => this.runSingleTaskWithRetry(jobId, t.id)));
    }

    const finalTasks = this.db.listTasksForJob(jobId);
    const allSucceeded = finalTasks.length > 0 && finalTasks.every((t) => t.status === "SUCCEEDED");
    const anyFailed = finalTasks.some((t) => t.status === "FAILED" || t.status === "BLOCKED");
    const stagedCount = this.db.listStagedActions(jobId).length;
    const artifactCount = this.db.listArtifactsForJob(jobId).length;

    const finalStatus = allSucceeded ? "COMPLETED" : anyFailed ? "NEEDS_ATTENTION" : "COMPLETED";
    const summary = allSucceeded
      ? `Completed ${finalTasks.length}/${finalTasks.length} verified tasks · ${artifactCount} artifact(s) · ${stagedCount} staged approval(s) ready in Morning Briefing.`
      : `Completed ${finalTasks.filter((t) => t.status === "SUCCEEDED").length}/${finalTasks.length} tasks; review failures in Morning Briefing.`;

    this.db.updateJob(jobId, {
      status: finalStatus,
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

  private async runSingleTaskWithRetry(jobId: string, taskId: string): Promise<void> {
    const job = this.db.getJob(jobId)!;
    const task = this.db.getTask(taskId)!;
    const capability = this.capabilities.get(task.capabilityId) ?? this.capabilities.list()[0];

    let preCheckpointId: string | undefined;
    if (task.riskLevel !== "READ_ONLY") {
      const cp = await this.worker.createCheckpoint(`pre-${jobId}-${taskId}`);
      preCheckpointId = cp.checkpointId;
      this.db.updateTask(taskId, { preCheckpointId });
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
          .join(" | ");
        previousFeedback = `Attempt ${attempt} failed verification: ${failedChecks}`;

        this.db.appendEvent({
          jobId,
          taskId,
          level: "warn",
          type: "verification.failed",
          message: previousFeedback,
        });

        if (attempt < task.maxAttempts && task.rollbackOnRetry && preCheckpointId) {
          const restored = await this.worker.restoreCheckpoint(preCheckpointId);
          this.db.appendEvent({
            jobId,
            taskId,
            level: "warn",
            type: "checkpoint.restored",
            message: `Rolled back Worker Sprite to ${restored.restored} in ${restored.waitMs}ms before retry #${attempt + 1}`,
          });
        }
      } catch (err) {
        previousFeedback = err instanceof Error ? err.message : String(err);
        this.db.appendEvent({
          jobId,
          taskId,
          level: "error",
          type: "task.error",
          message: `Attempt ${attempt} threw error: ${previousFeedback}`,
        });
        if (attempt < task.maxAttempts && task.rollbackOnRetry && preCheckpointId) {
          await this.worker.restoreCheckpoint(preCheckpointId);
        }
      }
    }

    this.db.updateTask(taskId, {
      status: "FAILED",
      error: previousFeedback ?? "Verification failed after max attempts",
      completedAt: new Date().toISOString(),
    });
  }
}
