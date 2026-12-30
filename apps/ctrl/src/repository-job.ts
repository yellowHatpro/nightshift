import crypto from "node:crypto";
import { jobBranch, type ExecutionPlan, type Job, type RunResult, type TaskNode } from "@nightshift/core";
import { makeChoice } from "./agent-loop.js";
import type { NightshiftDB } from "./db.js";
import type { RunnerBroker } from "./runner-broker.js";

const MAX_ATTEMPTS = 2;
const CLEAR = { outputSummary: undefined, error: undefined, completedAt: undefined };

/** Every repository job has the same two steps. The agent plans its own work inside the first step. */
export const REPOSITORY_PLAN: ExecutionPlan = {
  rationale: "An agent on your computer changes a copy of the repository. Then the runner runs the tests.",
  tasks: [
    { key: "change", title: "Change the code", dependsOn: [] as string[] },
    { key: "check", title: "Run the tests", dependsOn: ["change"] },
  ].map((step) => ({
    ...step,
    instructions: step.title,
    capabilityId: "software-engineer",
    runtime: "local_runner",
    connectorScopes: [],
    riskLevel: "WORKSPACE_WRITE",
    verifiers: [],
  })),
};

/** Runs a job in a real repository, through a Local Runner. */
export class RepositoryJobs {
  constructor(
    private readonly db: NightshiftDB,
    private readonly broker: RunnerBroker,
  ) {}

  canRun(job: Job): boolean {
    return Boolean(job.repository && this.broker.repositories().includes(job.repository.name));
  }

  onReady(handler: () => void): void {
    this.broker.onReady(handler);
  }

  stop(jobId: string): void {
    this.broker.stop(jobId);
  }

  async run(jobId: string, isStopped: () => boolean): Promise<Job> {
    const job = this.db.getJob(jobId)!;
    const [change, check] = this.db.listTasksForJob(jobId) as [TaskNode, TaskNode];
    this.db.updateJob(jobId, { status: "RUNNING", startedAt: job.startedAt ?? new Date().toISOString() });
    const deadline = Date.now() + job.constraints.maxDurationSec * 1000;
    let feedback: string | undefined;

    for (let attempt = 1; ; attempt += 1) {
      const now = new Date().toISOString();
      this.db.updateTask(change.id, { status: "RUNNING", attempts: attempt, startedAt: change.startedAt ?? now, ...CLEAR });
      this.db.updateTask(check.id, { status: "PENDING", ...CLEAR });
      this.log(jobId, change.id, "info", "task.started", `The agent starts attempt ${attempt} of ${MAX_ATTEMPTS} on branch ${jobBranch(jobId)}.`);

      let result: RunResult;
      try {
        const spent = this.db.getJob(jobId)!.spentUsd;
        result = await this.broker.run(
          {
            jobId,
            repository: job.repository!.name,
            startFrom: job.repository!.startFrom,
            title: job.title,
            objective: job.objective,
            context: job.context,
            feedback,
            lastAttempt: attempt === MAX_ATTEMPTS,
            timeLimitSec: Math.max(1, (deadline - Date.now()) / 1000),
            budgetUsd: Math.max(0.01, job.constraints.maxBudgetUsd - spent),
          },
          (agent) => this.db.updateJob(jobId, { agent }),
          ({ step, activity }) => this.showProgress(jobId, step === "change" ? change : check, change.id, activity),
        );
      } catch (err) {
        if (isStopped()) return this.db.getJob(jobId)!;
        return this.fail(jobId, change.id, err instanceof Error ? err.message : String(err));
      }

      this.save(jobId, change.id, attempt, result);
      if (isStopped()) return this.db.getJob(jobId)!;
      if (result.error) return this.fail(jobId, change.id, result.error);
      if (result.timedOut) {
        this.db.updateTask(change.id, { status: "PENDING", outputSummary: result.summary || undefined });
        return this.end(jobId, {
          status: "NEEDS_MORE_TIME",
          summary: `The time limit passed. The work is saved on branch ${jobBranch(jobId)}.`,
        });
      }
      const testStart = new Date(Date.now() - (result.test?.durationMs ?? 0)).toISOString();
      this.db.updateTask(change.id, { status: "SUCCEEDED", outputSummary: result.summary, completedAt: testStart });

      if (result.stoppedBefore) {
        // The tests can pass here, but the user must do or refuse the action first.
        const job = this.end(jobId, { status: "NEEDS_ATTENTION", error: `The agent stopped before this action: ${result.stoppedBefore}` });
        this.db.updateJob(jobId, { place: { column: "needs_you", order: 0, held: true } });
        return { ...job, place: { column: "needs_you", order: 0, held: true } };
      }
      if (!result.changes?.files.length) return this.fail(jobId, change.id, `The agent changed no files. ${result.summary}`);
      if (!result.test) {
        this.db.updateTask(check.id, { status: "SKIPPED" });
        return this.end(jobId, {
          status: "NEEDS_ATTENTION",
          error: `This repository has no test command, so the change is not checked. Review branch ${jobBranch(jobId)}.`,
        });
      }

      const { command, passed, output, durationMs } = result.test;
      this.db.insertVerification({
        id: `ver_${crypto.randomBytes(4).toString("hex")}`,
        jobId,
        taskId: check.id,
        attempt,
        passed,
        deterministicChecks: [{ name: command, type: "shell_exit_zero", passed, evidence: output || "No output." }],
        createdAt: new Date().toISOString(),
      });
      const checked = { attempts: attempt, startedAt: testStart, completedAt: new Date().toISOString() };
      if (passed) {
        this.db.updateTask(check.id, { ...checked, status: "SUCCEEDED", outputSummary: `The tests passed in ${(durationMs / 1000).toFixed(1)} s.` });
        return this.end(jobId, { status: "COMPLETED", summary: result.summary });
      }
      feedback = `The command "${command}" failed after your last change:\n${output.slice(-6000)}`;
      this.log(jobId, check.id, "warn", "verification.failed", `The tests failed after attempt ${attempt}.`);
      if (attempt === MAX_ATTEMPTS) {
        const error = `The tests still fail after ${MAX_ATTEMPTS} attempts. The work is on branch ${jobBranch(jobId)}.`;
        this.db.updateTask(check.id, checked);
        return this.fail(jobId, check.id, error);
      }
    }
  }

  private showProgress(jobId: string, task: TaskNode, changeId: string, activity: string): void {
    const current = this.db.getTask(task.id)!;
    if (current.status === "RUNNING" && current.outputSummary === (activity || undefined)) return;
    if (task.id !== changeId) {
      this.db.updateTask(changeId, { status: "SUCCEEDED", outputSummary: undefined, completedAt: new Date().toISOString() });
    }
    this.db.updateTask(task.id, {
      status: "RUNNING",
      startedAt: current.startedAt ?? new Date().toISOString(),
      outputSummary: activity || undefined,
    });
    if (activity) this.log(jobId, task.id, "info", "agent.activity", activity);
  }

  private save(jobId: string, taskId: string, attempt: number, result: RunResult): void {
    const job = this.db.getJob(jobId)!;
    const known = new Set(job.choices.map((c) => c.question));
    this.db.updateJob(jobId, {
      spentUsd: Number((job.spentUsd + result.costUsd).toFixed(5)),
      changes: result.changes ?? job.changes,
      choices: [
        ...job.choices,
        ...result.choices.filter((c) => !known.has(c.question)).map((c) => makeChoice(c.question, c.chosen, c.alternatives)),
      ],
    });
    if (!result.diff) return;
    // One record for each job. A new attempt replaces it.
    this.db.insertArtifact({
      id: `diff_${jobId}`,
      jobId,
      taskId,
      kind: "code_diff",
      name: "changes.diff",
      pathOrUri: jobBranch(jobId),
      contentPreview: result.diff,
      summary: `${result.changes?.files.length ?? 0} changed files, attempt ${attempt}`,
      createdAt: new Date().toISOString(),
    });
  }

  private fail(jobId: string, taskId: string, error: string): Job {
    this.db.updateTask(taskId, { status: "FAILED", error, completedAt: new Date().toISOString() });
    return this.end(jobId, { status: "NEEDS_ATTENTION", error });
  }

  private end(jobId: string, patch: Pick<Job, "status"> & Partial<Job>): Job {
    this.db.updateJob(jobId, { ...patch, completedAt: new Date().toISOString() });
    const good = patch.status === "COMPLETED";
    this.log(jobId, undefined, good ? "success" : "warn", good ? "job.completed" : "job.stopped", patch.error ?? patch.summary ?? "");
    return this.db.getJob(jobId)!;
  }

  private log(jobId: string, taskId: string | undefined, level: "info" | "warn" | "success", type: string, message: string): void {
    this.db.appendEvent({ jobId, taskId, level, type, message });
  }
}
