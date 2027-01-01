import crypto from "node:crypto";
import { RunResultSchema, type PullRequest, type PullRequestOrder, type PullRequestResult, type RunRequest, type RunResult, type RunnerOrders, type RunnerPoll } from "@nightshift/core";
import type { AgentLimits, AgentState } from "./agent-limits.js";
import type { NightshiftDB } from "./db.js";
import type { ResourceGovernor } from "./resource-governor.js";

export type Progress = RunnerPoll["runs"][number];

interface Run {
  request: RunRequest;
  /** The runner that does the work. Not set until a runner takes the run. */
  runnerId?: string;
  /** The agent that the user selected, or the agent that must continue its own work. */
  prefer?: string;
  /** The agents that must not do this run, because they must not review their own change. */
  avoid?: string[];
  /** The agent that starts the run. The progress has the agent that works now. */
  agent?: string;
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

type Runner = Pick<RunnerPoll, "agents" | "repositories" | "onGitHub" | "can"> & { seenAt: number };

const knowsGoals = ({ can }: Pick<Runner, "can">) => can.includes("goals");
const needsGoals = (request: RunRequest) => (request.mode && request.mode !== "review") || Boolean(request.merge?.length);
/** A review that no runner takes in this time does not hold the task. */
const REVIEW_START_MS = 30_000;

const newId = (kind: string) => `${kind}_${crypto.randomBytes(8).toString("hex")}`;

/** Connects jobs to the Local Runners. A runner asks for work, and the control service never calls it. */
export class RunnerBroker {
  private readonly runners = new Map<string, Runner>();
  private readonly runs = new Map<string, Run>();
  /** The runs that stopped early. Their usage still counts. `pending` is true while the runner still saves the work. */
  private readonly stopped = new Map<string, { jobId: string; runnerId?: string; pending: boolean }>();
  /** Runs from before a restart of the control service. Their runner still works on them, and their result counts. */
  private readonly earlier = new Map<string, { jobId: string; runnerId: string; waitUntil?: number }>();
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
    private readonly db?: Pick<NightshiftDB, "events" | "getJob" | "updateJob" | "activeRunJob" | "listActiveRuns" | "saveActiveRun" | "takeActiveRun" | "deleteActiveRun" | "deleteActiveRunsForJob">,
    private readonly idlePollMs = 3_000,
    private readonly governor?: ResourceGovernor,
  ) {
    // The runner of each saved run gets time to connect again. A different runner must not start the job in that time.
    for (const run of db?.listActiveRuns() ?? []) this.earlier.set(run.id, { ...run, waitUntil: Date.now() + lostAfterMs });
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
  canRun(repository: string, goals = false): boolean {
    this.dropLostRunners();
    return this.runnersFor(repository).some((r) => (!goals || knowsGoals(r)) && r.agents.some((a) => this.limits.isOn(a) && !this.pausedState(a)));
  }

  /** True when runners offer the repository, but all of them are too old to plan a goal or to combine its parts. */
  tooOldForGoals(repository: string): boolean {
    const runners = this.runnersFor(repository);
    return runners.length > 0 && !runners.some(knowsGoals);
  }

  /** When the first agent for this repository can work again. Undefined when no runner offers it, or when an agent can work now. */
  waitsUntil(repository: string): string | undefined {
    const times = this.runnersFor(repository).flatMap((r) => r.agents.filter((a) => this.limits.isOn(a)).map((a) => this.pausedState(a)?.until));
    return times.length > 0 && times.every((t) => t !== undefined) ? times.sort()[0] : undefined;
  }

  /** True when runners offer the repository, but the user turned off all their agents. */
  allOff(repository: string): boolean {
    const agents = this.runnersFor(repository).flatMap((r) => r.agents);
    return agents.length > 0 && !agents.some((a) => this.limits.isOn(a));
  }

  agents(): AgentState[] {
    return this.limits.list(this.offered((r) => r.agents, false), (a) => this.tokensInProgress(a));
  }

  /** Waits for a runner to take the work and to finish it. */
  run(request: Omit<RunRequest, "id" | "agents">, onProgress: Run["onProgress"], prefer?: string): Promise<RunResult> {
    return this.add(newId("run"), { request, prefer, onProgress });
  }

  /** True while a runner completes a run of this job that started before a restart, or can still connect again with it. */
  finishesEarlierRun(jobId: string): boolean {
    return [...this.earlier.values()].some((r) => r.jobId === jobId);
  }

  /** True when an agent that is not in `authors` can review a change in this repository now. */
  canReview(repository: string, authors: string[]): boolean {
    this.dropLostRunners();
    return this.runnersFor(repository).some((r) => r.can.includes("review") && r.agents.some((a) => !authors.includes(a) && this.limits.isOn(a) && !this.pausedState(a)));
  }

  /** Lets an agent that is not in `authors` read a change. Fails soon when no agent is free for it. */
  review(request: Omit<RunRequest, "id" | "agents" | "mode">, authors: string[], onProgress: Run["onProgress"]): Promise<RunResult> {
    const id = newId("run");
    const timer = setTimeout(() => {
      if (this.runs.get(id) && !this.runs.get(id)!.runnerId) this.fail(id, "No other agent was free");
    }, REVIEW_START_MS);
    return this.add(id, { request: { ...request, mode: "review" }, avoid: authors, onProgress }).finally(() => clearTimeout(timer));
  }

  private add(id: string, run: Pick<Run, "prefer" | "avoid" | "onProgress"> & { request: Omit<RunRequest, "id" | "agents"> }): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      this.runs.set(id, { ...run, request: { ...run.request, id }, resolve, reject });
    });
  }

  /** The agent that works on a job now, and the tokens that it used in this run until now. */
  liveOf(jobId: string): { agent?: string; tokens: number } | undefined {
    const run = [...this.runs.values()].find((r) => r.request.jobId === jobId && r.runnerId);
    return run && { agent: run.progress?.agent ?? run.agent, tokens: run.progress?.tokens ?? 0 };
  }

  /** Stops the run of a job. The runner learns this at its next poll, because the run is then unknown. */
  stop(jobId: string): void {
    for (const [id, run] of this.runs) {
      if (run.request.jobId !== jobId) continue;
      this.fail(id, "The run was stopped");
    }
    for (const [id, run] of this.earlier) if (run.jobId === jobId) this.forget(id, run.jobId, run.runnerId);
    this.db?.deleteActiveRunsForJob(jobId);
    for (const id of [...this.stopped.keys()].slice(0, -100)) this.stopped.delete(id);
  }

  /** The late answer of this run must not count as a result. Only its usage counts. */
  private forget(id: string, jobId: string, runnerId?: string): void {
    this.stopped.set(id, { jobId, runnerId, pending: runnerId !== undefined });
    this.earlier.delete(id);
    this.db?.deleteActiveRun(id);
  }

  poll({ runnerId, agents, repositories, onGitHub, can = [], runs }: RunnerPoll): RunnerOrders {
    this.runners.set(runnerId, { agents, repositories, onGitHub, can, seenAt: Date.now() });
    const stop: string[] = [];
    for (const progress of runs) {
      const run = this.runs.get(progress.id);
      if (run?.runnerId === runnerId) {
        run.progress = progress;
        run.onProgress(progress);
        continue;
      }
      const jobId = this.db?.activeRunJob(progress.id);
      if (jobId && !this.hasRun(jobId)) {
        // An agent works on it, so it is not a task that waits for the night.
        if (this.earlier.get(progress.id)?.waitUntil !== undefined || !this.earlier.has(progress.id)) this.db!.updateJob(jobId, { place: { column: "working", order: 0, held: true } });
        this.earlier.set(progress.id, { jobId, runnerId });
        continue;
      }
      if (jobId) this.forget(progress.id, jobId, runnerId);
      stop.push(progress.id);
    }
    // A run that is not in the list any more left its copy of the repository.
    const listed = new Set(runs.map((r) => r.id));
    for (const [id, run] of this.stopped) if (run.runnerId === runnerId && !listed.has(id)) run.pending = false;
    for (const [id, run] of this.earlier) {
      if (run.runnerId !== runnerId || listed.has(id)) continue;
      this.earlier.delete(id);
      this.ready = "";
    }
    this.checkReady();

    const paused = agents.flatMap((agent) => {
      const state = this.pausedState(agent);
      if (!state) return [];
      // Map morning cutoff onto "allowance" on the wire so the Local Runner halts cleanly without schema breaks.
      return [{ agent, why: state.why === "limit" ? ("limit" as const) : ("allowance" as const) }];
    });
    const start: RunRequest[] = [];
    for (const run of this.runs.values()) {
      if (run.runnerId || !repositories.includes(run.request.repository)) continue;
      // The run before this one must save its work and report its cost first.
      if ([...this.stopped.values()].some((s) => s.pending && s.jobId === run.request.jobId && this.runners.has(s.runnerId!))) continue;
      if (needsGoals(run.request) && !knowsGoals({ can })) continue;
      if (run.request.mode === "review" && !can.includes("review")) continue;
      const order = this.agentOrder(agents, run.prefer).filter((agent) => !run.avoid?.includes(agent));
      const first = order.find((agent) => !this.pausedState(agent) && this.reserve(run.request.jobId, agent));
      if (!first) continue;
      run.agent = first;
      run.request.agents = [first, ...order.filter((agent) => agent !== first)];
      run.runnerId = runnerId;
      // After a restart, the result of a review alone has no use.
      if (run.request.mode !== "review") {
        this.db?.deleteActiveRunsForJob(run.request.jobId);
        this.db?.saveActiveRun(run.request.id, run.request.jobId, runnerId);
      }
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
    return { start, stop, paused, off: agents.filter((a) => !this.limits.isOn(a)), pullRequests, nextPollMs };
  }

  finish(id: string, result: RunResult): boolean {
    const run = this.runs.get(id);
    const persistedJobId = !run ? this.db?.takeActiveRun(id) : null;
    if (run) this.db?.deleteActiveRun(id);
    // This runner takes no more work. It still sends the results of its other runs.
    const runner = result.runnerStopped ? this.runners.get(run?.runnerId ?? this.earlier.get(id)?.runnerId ?? this.stopped.get(id)?.runnerId ?? "") : undefined;
    if (runner) {
      Object.assign(runner, { repositories: [], onGitHub: [] });
      // The next runner that connects must start the tasks that wait.
      this.ready = "";
    }
    const stoppedJobId = this.stopped.get(id)?.jobId;
    const jobId = run?.request.jobId ?? stoppedJobId ?? persistedJobId;
    if (!jobId) return false;
    this.governor?.releaseForJob(jobId, "RECONCILED");
    this.limits.record(id, jobId, result.usage);
    this.stopped.delete(id);
    this.runs.delete(id);
    this.earlier.delete(id);
    if (run) {
      if (result.log?.length) run.onProgress({ id, step: "change", activity: "", tokens: 0, ...run.progress, log: result.log });
      run.resolve(result);
    } else if (stoppedJobId) {
      this.countCost(stoppedJobId, result);
    } else if (persistedJobId) {
      if (this.hasRun(persistedJobId)) this.countCost(persistedJobId, result);
      else this.recoveredHandler?.(persistedJobId, result);
      this.agentsChanged();
    }
    return true;
  }

  private hasRun(jobId: string): boolean {
    return [...this.runs.values()].some((r) => r.request.jobId === jobId);
  }

  /** The cost of a stopped run is a part of the budget of its job. The next run can wait already. */
  private countCost(jobId: string, result: RunResult): void {
    const cost = result.usage.reduce((sum, u) => sum + u.costUsd, 0);
    const job = this.db?.getJob(jobId);
    if (!job || cost <= 0) return;
    this.db!.updateJob(jobId, { spentUsd: Number((job.spentUsd + cost).toFixed(5)) });
    for (const run of this.runs.values()) {
      if (run.request.jobId === jobId && !run.runnerId) run.request.budgetUsd = Math.max(0.01, run.request.budgetUsd - cost);
    }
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

  /**
   * The agents that are on, in the order in which they work on one run.
   * The selected agent is first. Then a free agent comes before a busy one, so that tasks go to different agents.
   */
  private agentOrder(agents: string[], prefer?: string): string[] {
    const tasks = (agent: string) => [...this.runs.values()].filter((r) => r.runnerId && (r.progress?.agent ?? r.agent) === agent).length;
    const rank = (agent: string) => (agent === prefer ? -1 : tasks(agent));
    return this.limits.inOrder(agents.filter((a) => this.limits.isOn(a))).sort((a, b) => rank(a) - rank(b));
  }

  /** Reserves tokens for a new run. False when the run would cross a limit of the user. */
  private reserve(jobId: string, agent: string): boolean {
    if (!this.governor) return true;
    const eff = this.governor.effectiveWindowsFor(agent);
    const cap = eff.fiveHours?.usableMax ?? eff.week?.usableMax;
    const estimatedTokens = cap !== undefined ? Math.min(500, Math.max(100, Math.floor(cap * 0.1))) : 500;
    return this.governor.tryReserve({ jobId, agent, phase: "execution", estimatedTokens, estimatedCostUsd: 0 }, this.tokensInProgress(agent)).allowed;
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

  /** Starts the tasks that wait, after the user turned an agent on or off. */
  agentsChanged(): void {
    this.ready = "";
    this.checkReady();
  }

  private checkReady(): void {
    const folders = this.repositories();
    const offered = folders.join("\n");
    // A paused agent can still offer a folder during setup.
    if (offered !== this.offeredFolders) {
      this.offeredFolders = offered;
      this.db?.events.emit("change");
    }
    const now = folders.filter((r) => this.canRun(r)).map((r) => `${r} ${this.canRun(r, true)}`).join("\n");
    if (now === this.ready) return;
    this.ready = now;
    for (const handler of this.readyHandlers) handler();
  }

  private fail(id: string, message: string): void {
    const run = this.runs.get(id);
    if (run) {
      this.governor?.releaseForJob(run.request.jobId, "RELEASED");
      if (run.runnerId) this.forget(id, run.request.jobId, run.runnerId);
    }
    this.runs.delete(id);
    run?.reject(new Error(message));
  }

  private dropLostRunners(): void {
    const now = Date.now();
    for (const [id, runner] of this.runners) {
      if (now - runner.seenAt > this.lostAfterMs) this.runners.delete(id);
    }
    for (const [id, run] of this.earlier) {
      if (this.runners.has(run.runnerId) || now < (run.waitUntil ?? 0)) continue;
      this.forget(id, run.jobId, run.runnerId);
      // The job can start again on a different runner.
      this.ready = "";
    }
    for (const [id, run] of this.runs) {
      if (run.runnerId) {
        if (!this.runners.has(run.runnerId)) this.fail(id, "The runner on your computer stopped. Start it again, then continue this task.");
      } else if (this.runnersFor(run.request.repository).length === 0) {
        // No runner took this run, so nothing is lost. The job waits for the next runner.
        this.governor?.releaseForJob(run.request.jobId, "RELEASED");
        this.runs.delete(id);
        this.ready = "";
        run.resolve(RunResultSchema.parse({ runnerStopped: true }));
      }
    }
  }
}
