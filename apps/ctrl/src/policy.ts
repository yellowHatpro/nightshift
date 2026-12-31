import { isEasyToUndo } from "@nightshift/core";
import type { Artifact, Job, MemoryRecord, StagedAction, TaskNode, VerificationReport } from "@nightshift/core";
import type { ConnectorGateway } from "./connectors/index.js";
import type { NightshiftDB } from "./db.js";

/** Draft pull requests also pass isEasyToUndo, but always require their own approval. */
function reversibleLabel(action: StagedAction): boolean {
  const { labels } = action.payloadPreview;
  return action.status === "PENDING_APPROVAL" && isEasyToUndo(action) &&
    /^\/repos\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/labels$/.test(action.endpoint) &&
    Object.keys(action.payloadPreview).length === 1 && Array.isArray(labels) && labels.length > 0 &&
    labels.every((name) => typeof name === "string" && name.trim().length > 0);
}

export interface MorningBriefing {
  generatedAt: string;
  headline: {
    completedJobs: number;
    acceptedJobs: number;
    pendingReviewJobs: number;
    runningJobs: number;
    needsAttentionJobs: number;
    pendingDecisions: number;
    totalSpentUsd: number;
    verifiedChecksPassed: number;
    totalMemories: number;
  };
  pendingActions: Array<StagedAction & { jobTitle: string; reversibleLabel: boolean }>;
  completedBriefs: Array<{
    job: Job;
    tasks: TaskNode[];
    artifacts: Artifact[];
    verifications: VerificationReport[];
    stagedActions: StagedAction[];
  }>;
  attentionItems: Array<{
    job: Job;
    tasks: TaskNode[];
    verifications: VerificationReport[];
  }>;
  recentMemories: MemoryRecord[];
}

export class PolicyAndBriefingService {
  constructor(
    private readonly db: NightshiftDB,
    private readonly connectors: ConnectorGateway,
  ) {}

  async decideStagedAction(
    actionId: string,
    decision: "approve" | "reject",
  ): Promise<{ action: StagedAction; connectorResponse?: unknown }> {
    const action = this.db.getStagedAction(actionId);
    if (!action) {
      throw new Error(`Staged action not found: ${actionId}`);
    }
    // Two fast clicks must not send the action twice.
    if (!this.db.claimStagedAction(actionId)) {
      throw new Error("This action was already decided");
    }

    const job = this.db.getJob(action.jobId);
    if (!job) {
      throw new Error(`Parent job not found: ${action.jobId}`);
    }

    if (decision === "reject") {
      const updated = this.db.updateStagedAction(actionId, "REJECTED", "Rejected by the user")!;
      this.db.appendEvent({
        jobId: job.id,
        taskId: action.taskId,
        level: "warn",
        type: "staged_action.rejected",
        message: `User rejected staged action: "${action.title}"`,
      });
      return { action: updated };
    }

    // Re-check Job-scoped Connector Access Policy before executing!
    const result = await this.connectors
      .callConnector(action.connector, action.method, action.endpoint, action.payloadPreview, job.allowedConnectors)
      .catch((err: Error) => ({
        ok: false,
        status: 0,
        mode: "direct_token" as const,
        data: undefined,
        policyReason: `No answer (${err.message}). Look at ${action.connector} before you try again, because the action can be complete.`,
      }));

    if (!result.ok) {
      const updated = this.db.updateStagedAction(
        actionId,
        "FAILED",
        `Policy/connector rejected (${result.status}): ${result.policyReason}`,
      )!;
      this.db.appendEvent({
        jobId: job.id,
        taskId: action.taskId,
        level: "error",
        type: "staged_action.blocked",
        message: `Staged action "${action.title}" blocked: ${result.policyReason}`,
      });
      return { action: updated, connectorResponse: result.data };
    }

    const summary = JSON.stringify({ mode: result.mode, status: result.status, data: result.data }).slice(0, 1200);
    const simulated = result.mode === "simulated";
    const updated = this.db.updateStagedAction(actionId, simulated ? "SIMULATED" : "APPROVED_EXECUTED", summary)!;
    this.db.appendEvent({
      jobId: job.id,
      taskId: action.taskId,
      level: "success",
      type: "staged_action.executed",
      message: simulated ? `Approved "${action.title}". This was a simulation, so nothing was sent.` : `Approved "${action.title}" and sent it to ${action.connector}.`,
    });
    return { action: updated, connectorResponse: result.data };
  }

  async approveLabels(ids: string[]) {
    const results: Array<{ id: string; status: string }> = [];
    for (const id of new Set(ids)) {
      const action = this.db.getStagedAction(id);
      if (!action || !reversibleLabel(action)) {
        results.push({ id, status: "SKIPPED" });
        continue;
      }
      try {
        const result = await this.decideStagedAction(id, "approve");
        results.push({ id, status: result.action.status });
      } catch {
        results.push({ id, status: "FAILED" });
      }
    }
    return { results };
  }

  buildMorningBriefing(): MorningBriefing {
    const jobs = this.db.listJobs(50);
    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const allActions = this.db.listStagedActions();
    const pendingActions = allActions
      .filter((a) => a.status === "PENDING_APPROVAL")
      .map((a) => ({
        ...a,
        reversibleLabel: reversibleLabel(a),
        jobTitle: jobById.get(a.jobId)?.title ?? a.jobId,
      }));

    const completedBriefs: MorningBriefing["completedBriefs"] = [];
    const attentionItems: MorningBriefing["attentionItems"] = [];
    let verifiedChecksPassed = 0;
    let totalSpentUsd = 0;

    for (const job of jobs) {
      totalSpentUsd += job.spentUsd;
      const tasks = this.db.listTasksForJob(job.id);
      const artifacts = this.db.listArtifactsForJob(job.id);
      const verifications = this.db.listVerificationsForJob(job.id);
      const stagedActions = allActions.filter((a) => a.jobId === job.id);

      for (const v of verifications) {
        verifiedChecksPassed += v.deterministicChecks.filter((c) => c.passed).length;
      }

      if (job.status === "COMPLETED") {
        completedBriefs.push({ job, tasks, artifacts, verifications, stagedActions });
      } else if (
        job.status === "NEEDS_ATTENTION" ||
        job.status === "FAILED" ||
        job.status === "AWAITING_PLAN_APPROVAL"
      ) {
        attentionItems.push({ job, tasks, verifications });
      }
    }

    const memories = this.db.listMemories(25);
    return {
      generatedAt: new Date().toISOString(),
      headline: {
        completedJobs: completedBriefs.length,
        acceptedJobs: completedBriefs.filter((b) => b.job.acceptance === "ACCEPTED").length,
        pendingReviewJobs: completedBriefs.filter((b) => b.job.acceptance !== "ACCEPTED").length,
        runningJobs: jobs.filter((j) => j.status === "RUNNING" || j.status === "PLANNING" || j.status === "QUEUED")
          .length,
        needsAttentionJobs: attentionItems.length,
        pendingDecisions: pendingActions.length,
        totalSpentUsd: Number(totalSpentUsd.toFixed(4)),
        verifiedChecksPassed,
        totalMemories: memories.length,
      },
      pendingActions,
      completedBriefs,
      attentionItems,
      recentMemories: memories,
    };
  }
}
