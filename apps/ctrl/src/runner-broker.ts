import crypto from "node:crypto";
import type { PullRequest, PullRequestOrder, PullRequestResult, RunRequest, RunResult, RunnerOrders, RunnerPoll } from "@nightshift/core";
import type { AgentLimits, AgentState } from "./agent-limits.js";
import type { NightshiftDB } from "./db.js";
import type { ResourceGovernor } from "./resource-governor.js";

export type Progress = RunnerPoll["runs"][number];

interface Run {
  request: RunRequest;
  /** The runner that does the work. Not set until a runner takes the run. */
  runnerId?: string;
  progress?: Progress;
  onProgress: (progress: Progress) => void;
  resolve: (result: RunResult) => void;
  reject: (error: Error) => void;
}

interface OpenOrder {
  order: PullRequestOrder;
  sent: boolean;
  promise: Promise<PullRequest>;
  settle: (result: PullRequestResult) => void;
}

type Runner = Pick<RunnerPoll, "agents" | "repositories" | "onGitHub"> & { seenAt: number };

const newId = (kind: string) => `${kind}_${crypto.randomBytes(8).toString("hex")}`;

/** Connects jobs to the Local Runners. A runner asks for work, and the control service never calls it. */
export class RunnerBroker {
  private readonly runners = new Map<string, Runner>();
  private readonly runs = new Map<string, Run>();
  /** The jobs of the runs that the user stopped. Their usage still counts. */
  private readonly stopped = new Map<string, string>();
  private readonly orders = new Map<string, OpenOrder>();
  private readonly readyHandlers: Array<() => void> = [];
  private recoveredHandler?: (jobId: string, result: RunResult) => void;
  private ready = "";
  private offeredFolders = "";
  private readonly watch: NodeJS.Timeout;

  /** A runner that is silent for `lostAfterMs` counts as stopped. */
  constructor(
    private readonly limits: AgentLimits,
    private readonly lostAfterMs = 60_000,
    private readonly answerMs = 55_000,
    private readonly db?: Pick<NightshiftDB, "events" | "saveActiveRun" | "takeActiveRun" | "deleteActiveRun" | "deleteActiveRunsForJob">,
    private readonly idlePollMs = 3_000,
    private readonly governor?: ResourceGovernor,
  ) {
    this.watch = setInterval(() => {
      this.dropLostRunners();
      this.checkReady();
    }, Math.min(5_000, lostAfterMs / 2)).unref();
  }

  /** Stops the check for lost runners. Call this before the database closes. */
  close(): void {
    clearInterval(this.watch);
  }

  /** Called when a result arrives for a run persisted before a ctrl restart. */
  onRecoveredResult(handler: (jobId: string, result: RunResult) => void): void {
    this.recoveredHandler = handler;
  }

  /** Calls the handler when a repository can get work that could not get work before. */
  onReady(handler: () => void): void {
    this.readyHandlers.push(handler);
  }

  repositories(): string[] {
    return this.offered((r) => r.repositories);
  }

  /** The repositories in which a runner can open a pull request. */
  onGitHub(): string[] {
    return this.offered((r) => r.onGitHub);
  }

  /** True when a runner offers the repository, and one of its agents is not at a limit. */
  canRun(repository: string): boolean {
    this.dropLostRunners();
    return this.runnersFor(repository).some((r) => r.agents.some((a) => !this.pausedState(a)));
  }

  /** When the first agent for this repository can work again. Undefined when no runner offers it, or when an agent can work now. */
  waitsUntil(repository: string): string | undefined {
    const times = this.runnersFor(repository).flatMap((r) => r.agents.map((a) => this.pausedState(a)?.until));
    return times.length > 0 && times.every((t) => t !== undefined) ? times.sort()[0] : undefined;
  }

  agents(): AgentState[] {
    return this.limits.list(this.offered((r) => r.agents, false), (a) => this.tokensInProgress(a));
  }

  /** Waits for a runner to take the work and to finish it. */
  run(request: Omit<RunRequest, "id">, onProgress: Run["onProgress"]): Promise<RunResult> {
    const id = newId("run");
    return new Promise((resolve, reject) => {
      this.runs.set(id, { request: { ...request, id }, onProgress, resolve, reject });
    });
  }

  /** Stops the run of a job. The runner learns this at its next poll, because the run is then unknown. */
  stop(jobId: string): void {
    for (const [id, run] of this.runs) {
      if (run.request.jobId !== jobId) continue;
      this.stopped.set(id, jobId);
      this.fail(id, "The run was stopped");
    }
    for (const id of [...this.stopped.keys()].slice(0, -100)) this.stopped.delete(id);
  }

  poll({ runnerId, agents, repositories, onGitHub, runs }: RunnerPoll): RunnerOrders {
    this.runners.set(runnerId, { agents, repositories, onGitHub, seenAt: Date.now() });
    const stop: string[] = [];
    for (const progress of runs) {
      const run = this.runs.get(progress.id);
      if (run?.runnerId === runnerId) {
        run.progress = progress;
        run.onProgress(progress);
      } else stop.push(progress.id);
    }
    this.checkReady();

    const paused = agents.flatMap((agent) => {
      const state = this.pausedState(agent);
      if (!state) return [];
      // Map morning cutoff onto "allowance" on the wire so the Local Runner halts cleanly without schema breaks.
      return [{ agent, why: state.why === "limit" ? ("limit" as const) : ("allowance" as const) }];
    });
    const start: RunRequest[] = [];
    const primaryAgent = agents.find((a) => !this.pausedState(a));
    for (const run of this.runs.values()) {
      if (run.runnerId || !repositories.includes(run.request.repository)) continue;
      if (this.governor && primaryAgent) {
        const eff = this.governor.effectiveWindowsFor(primaryAgent);
        const cap = eff.fiveHours?.usableMax ?? eff.week?.usableMax;
        const estimatedTokens = cap !== undefined ? Math.min(500, Math.max(100, Math.floor(cap * 0.1))) : 500;
        const check = this.governor.tryReserve(
          {
            jobId: run.request.jobId,
            agent: primaryAgent,
            phase: "execution",
            estimatedTokens,
            estimatedCostUsd: 0,
          },
          this.tokensInProgress(primaryAgent),
        );
        if (!check.allowed) continue;
      }
      run.runnerId = runnerId;
      this.db?.saveActiveRun(run.request.id, run.request.jobId, runnerId);
      start.push(run.request);
    }
    const pullRequests: PullRequestOrder[] = [];
    for (const open of this.orders.values()) {
      if (open.sent || !onGitHub.includes(open.order.repository)) continue;
      open.sent = true;
      pullRequests.push(open.order);
    }
    const busy = runs.length > 0 || start.length > 0 || pullRequests.length > 0;
    const nextPollMs = busy ? Math.min(2_000, this.idlePollMs) : this.idlePollMs;
    return { start, stop, paused, pullRequests, nextPollMs };
  }

  finish(id: string, result: RunResult): boolean {
    const run = this.runs.get(id);
    const persistedJobId = !run ? this.db?.takeActiveRun(id) : null;
    if (run) this.db?.deleteActiveRun(id);
    const jobId = run?.request.jobId ?? this.stopped.get(id) ?? persistedJobId;
    if (!jobId) return false;
    this.governor?.releaseForJob(jobId, "RECONCILED");
    this.limits.record(id, jobId, result.usage);
    this.stopped.delete(id);
    this.runs.delete(id);
    if (run) {
      run.resolve(result);
    } else if (persistedJobId && this.recoveredHandler) {
      this.recoveredHandler(persistedJobId, result);
    }
    return true;
  }

  /** Asks a runner to push the branch of a job and to open a draft pull request. A second call for the same job gets the same answer. */
  openPullRequest(order: Omit<PullRequestOrder, "id">): Promise<PullRequest> {
    for (const open of this.orders.values()) if (open.order.jobId === order.jobId) return open.promise;
    const id = newId("pr");
    let settle!: OpenOrder["settle"];
    const promise = new Promise<PullRequest>((resolve, reject) => {
      const timer = setTimeout(
        () => settle({ error: "The runner did not answer in time. Look at the pull requests on GitHub before you try again." }),
        this.answerMs,
      );
      settle = (result) => {
        clearTimeout(timer);
        this.orders.delete(id);
        if ("error" in result) reject(new Error(result.error));
        else resolve(result);
      };
    });
    this.orders.set(id, { order: { ...order, id }, sent: false, promise, settle });
    return promise;
  }

  finishPullRequest(id: string, result: PullRequestResult): boolean {
    const open = this.orders.get(id);
    open?.settle(result);
    return Boolean(open);
  }

  private pausedState(agent: string): AgentState["paused"] {
    const reserved = this.governor?.reservedTokensFor(agent) ?? 0;
    return this.limits.paused(agent, this.tokensInProgress(agent) + reserved);
  }

  private tokensInProgress(agent: string): number {
    let tokens = 0;
    for (const { progress } of this.runs.values()) if (progress?.agent === agent) tokens += progress.tokens;
    return tokens;
  }

  private runnersFor(repository: string): Runner[] {
    return [...this.runners.values()].filter((r) => r.repositories.includes(repository));
  }

  private offered(names: (runner: Runner) => string[], sorted = true): string[] {
    this.dropLostRunners();
    const all = [...new Set([...this.runners.values()].flatMap(names))];
    return sorted ? all.sort() : all;
  }

  private checkReady(): void {
    const folders = this.repositories();
    const offered = folders.join("\n");
    // A paused agent can still offer a folder during setup.
    if (offered !== this.offeredFolders) {
      this.offeredFolders = offered;
      this.db?.events.emit("change");
    }
    const now = folders.filter((r) => this.canRun(r)).join("\n");
    if (now === this.ready) return;
    this.ready = now;
    for (const handler of this.readyHandlers) handler();
  }

  private fail(id: string, message: string): void {
    const run = this.runs.get(id);
    if (run) this.governor?.releaseForJob(run.request.jobId, "RELEASED");
    this.runs.delete(id);
    run?.reject(new Error(message));
  }

  private dropLostRunners(): void {
    const now = Date.now();
    for (const [id, runner] of this.runners) {
      if (now - runner.seenAt > this.lostAfterMs) this.runners.delete(id);
    }
    for (const [id, run] of this.runs) {
      if (run.runnerId ? !this.runners.has(run.runnerId) : this.runnersFor(run.request.repository).length === 0) {
        this.fail(id, "The runner on your computer stopped. Start it again, then continue this task.");
      }
    }
  }
}
