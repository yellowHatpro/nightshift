import crypto from "node:crypto";
import type { RunRequest, RunResult, RunnerPoll } from "@nightshift/core";

type Progress = Pick<RunnerPoll["runs"][number], "step" | "activity">;

interface Run {
  request: RunRequest;
  /** The runner that does the work. Not set until a runner takes the run. */
  runnerId?: string;
  onStart: (agent: string) => void;
  onProgress: (progress: Progress) => void;
  resolve: (result: RunResult) => void;
  reject: (error: Error) => void;
}

/** Connects jobs to the Local Runners. A runner asks for work, and the control service never calls it. */
export class RunnerBroker {
  private readonly runners = new Map<string, { repositories: string[]; seenAt: number }>();
  private readonly runs = new Map<string, Run>();
  private readonly readyHandlers: Array<() => void> = [];

  /** A runner that is silent for `lostAfterMs` counts as stopped. */
  constructor(private readonly lostAfterMs = 60_000) {
    setInterval(() => this.dropLostRunners(), Math.min(5_000, lostAfterMs / 2)).unref();
  }

  /** Calls the handler when a runner offers a repository that was not available before. */
  onReady(handler: () => void): void {
    this.readyHandlers.push(handler);
  }

  repositories(): string[] {
    this.dropLostRunners();
    return [...new Set([...this.runners.values()].flatMap((r) => r.repositories))].sort();
  }

  /** Waits for a runner to take the work and to finish it. */
  run(request: Omit<RunRequest, "id">, onStart: Run["onStart"], onProgress: Run["onProgress"]): Promise<RunResult> {
    const id = `run_${crypto.randomBytes(8).toString("hex")}`;
    return new Promise((resolve, reject) => {
      this.runs.set(id, { request: { ...request, id }, onStart, onProgress, resolve, reject });
    });
  }

  /** Stops the run of a job. The runner learns this at its next poll, because the run is then unknown. */
  stop(jobId: string): void {
    for (const [id, run] of this.runs) {
      if (run.request.jobId === jobId) this.fail(id, "The run was stopped");
    }
  }

  poll({ runnerId, agent, repositories, runs }: RunnerPoll): { start: RunRequest[]; stop: string[] } {
    const before = this.repositories();
    this.runners.set(runnerId, { repositories, seenAt: Date.now() });
    if (repositories.some((r) => !before.includes(r))) for (const handler of this.readyHandlers) handler();

    const stop: string[] = [];
    for (const { id, step, activity } of runs) {
      const run = this.runs.get(id);
      if (run?.runnerId === runnerId) run.onProgress({ step, activity });
      else stop.push(id);
    }
    const start: RunRequest[] = [];
    for (const run of this.runs.values()) {
      if (run.runnerId || !repositories.includes(run.request.repository)) continue;
      run.runnerId = runnerId;
      run.onStart(agent);
      start.push(run.request);
    }
    return { start, stop };
  }

  finish(id: string, result: RunResult): boolean {
    const run = this.runs.get(id);
    if (!run) return false;
    this.runs.delete(id);
    run.resolve(result);
    return true;
  }

  private fail(id: string, message: string): void {
    const run = this.runs.get(id);
    this.runs.delete(id);
    run?.reject(new Error(message));
  }

  private dropLostRunners(): void {
    const now = Date.now();
    for (const [id, runner] of this.runners) {
      if (now - runner.seenAt > this.lostAfterMs) this.runners.delete(id);
    }
    for (const [id, run] of this.runs) {
      const offered = [...this.runners.values()].some((r) => r.repositories.includes(run.request.repository));
      if (run.runnerId ? !this.runners.has(run.runnerId) : !offered) {
        this.fail(id, "The runner on your computer stopped. Start it again, then continue this task.");
      }
    }
  }
}
