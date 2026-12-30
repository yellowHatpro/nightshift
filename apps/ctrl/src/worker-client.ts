export interface WorkerHealth {
  ok: boolean;
  mode: "sprite" | "local";
  dirty: boolean;
  executedCommands: number;
  zeroProviderKeysInEnv: boolean;
  leakedEnvKeys: string[];
  preinstalledClis: Record<string, boolean>;
}

export interface WorkerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export class WorkerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly workerKey: string,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "X-Nightshift-Key": this.workerKey,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      const parsed = text ? JSON.parse(text) : {};
      if (!res.ok) {
        throw new Error(`Worker ${method} ${path} failed (${res.status}): ${parsed.error ?? text.slice(0, 200)}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  health(): Promise<WorkerHealth> {
    return this.request<WorkerHealth>("GET", "/health", undefined, 15_000);
  }

  exec(jobId: string, command: string, subDir?: string, timeoutMs = 60_000): Promise<WorkerExecResult> {
    return this.request<WorkerExecResult>(
      "POST",
      "/exec",
      { jobId, command, subDir, timeoutMs },
      timeoutMs + 10_000,
    );
  }

  runCli(
    jobId: string,
    runtime: "claude_code" | "codex" | "gemini_cli",
    prompt: string,
    timeoutMs = 120_000,
  ): Promise<WorkerExecResult & { available: boolean; binary: string }> {
    return this.request(
      "POST",
      "/run-cli",
      { jobId, runtime, prompt, timeoutMs },
      timeoutMs + 10_000,
    );
  }

  writeFile(jobId: string, relPath: string, content: string): Promise<{ path: string; bytes: number }> {
    return this.request("POST", "/files/write", { jobId, path: relPath, content }, 20_000);
  }

  readFile(jobId: string, relPath: string): Promise<{ path: string; content: string; bytes: number }> {
    return this.request("POST", "/files/read", { jobId, path: relPath }, 20_000);
  }

  listFiles(jobId: string, dir?: string): Promise<{ files: Array<{ path: string; size: number; isDir: boolean }> }> {
    return this.request("POST", "/files/list", { jobId, dir }, 20_000);
  }

  createCheckpoint(label: string, jobId?: string): Promise<{ checkpointId: string; mode: "sprite" | "local"; durationMs: number }> {
    return this.request("POST", "/checkpoint/create", { label, jobId }, 40_000);
  }

  /** Restores the whole worker. With a job ID, it restores only the folder of that job. */
  async restoreCheckpoint(checkpointId: string, jobId?: string): Promise<{ restored: string; waitMs: number }> {
    const t0 = Date.now();
    const res = await this.request<{ restoring: string; mode: "sprite" | "local" }>(
      "POST",
      "/checkpoint/restore",
      { checkpointId, jobId },
      30_000,
    );

    if (res.mode === "sprite") {
      // Wait for Sprite checkpoint restore & worker service restart (~3-8s)
      await new Promise((r) => setTimeout(r, 1500));
      while (Date.now() - t0 < 45_000) {
        try {
          const h = await this.health();
          if (h.ok) return { restored: checkpointId, waitMs: Date.now() - t0 };
        } catch {
          // Worker still restarting
        }
        await new Promise((r) => setTimeout(r, 600));
      }
      throw new Error(`Worker did not become healthy after restoring checkpoint ${checkpointId}`);
    }

    return { restored: checkpointId, waitMs: Date.now() - t0 };
  }

  runSecurityDrill(): Promise<{
    ok: boolean;
    mode: "sprite" | "local";
    checks: Record<string, unknown>;
  }> {
    return this.request("POST", "/drill/security", {}, 30_000);
  }
}
