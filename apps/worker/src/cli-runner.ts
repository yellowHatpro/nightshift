import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SENSITIVE_ENV_PATTERNS = [
  /KEY$/i,
  /TOKEN$/i,
  /SECRET$/i,
  /PASSWORD$/i,
  /^FLY_/i,
  /^OPENROUTER_/i,
  /^GITHUB_/i,
  /^SLACK_/i,
  /^TAVILY_/i,
  /^PINECONE_/i,
  /^BOX_/i,
  /^DEEPGRAM_/i,
  /^NIGHTSHIFT_WORKER_KEY$/i,
  /^NODE_TEST_/i,
];

export function sanitizedEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_PATTERNS.some((re) => re.test(k))) continue;
    clean[k] = v;
  }
  clean.NIGHTSHIFT_SANDBOX = "1";
  return clean;
}

export function detectLeakedSecretsInEnv(): string[] {
  const forbidden = [
    "OPENROUTER_API_KEY",
    "GITHUB_TOKEN",
    "SLACK_BOT_TOKEN",
    "TAVILY_API_KEY",
    "PINECONE_API_KEY",
    "BOX_ACCESS_TOKEN",
    "DEEPGRAM_API_KEY",
    "FLY_API_TOKEN",
  ];
  return forbidden.filter((k) => Boolean(process.env[k] && process.env[k]!.trim().length > 0));
}

/** Stops a command and all its child processes. A child that keeps the output open would block the answer. */
function killGroup(pid: number | undefined): void {
  try {
    if (pid) process.kill(-pid, "SIGKILL");
  } catch {
    // The group already ended.
  }
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 60_000,
  maxBytes = 128_000,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: sanitizedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length);
    });

    // A command must not leave a server behind.
    child.on("exit", () => setTimeout(() => killGroup(child.pid), 200));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - t0,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        timedOut,
        durationMs: Date.now() - t0,
      });
    });
  });
}

export async function isCliAvailable(binary: string): Promise<boolean> {
  try {
    await execFileAsync("which", [binary], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function runPreinstalledCli(
  runtime: "claude_code" | "codex" | "gemini_cli",
  prompt: string,
  cwd: string,
  timeoutMs = 120_000,
): Promise<ExecResult & { available: boolean; binary: string }> {
  const binaryMap = {
    claude_code: "claude",
    codex: "codex",
    gemini_cli: "gemini",
  } as const;

  const binary = binaryMap[runtime];
  const available = await isCliAvailable(binary);
  if (!available) {
    return {
      available: false,
      binary,
      exitCode: 127,
      stdout: "",
      stderr: `Pre-installed CLI "${binary}" is not available on this host.`,
      timedOut: false,
      durationMs: 0,
    };
  }

  const argsMap = {
    claude_code: ["-p", prompt, "--output-format", "text"],
    codex: ["exec", prompt],
    gemini_cli: ["-p", prompt],
  } as const;

  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(binary, [...argsMap[runtime]], {
      cwd,
      env: sanitizedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);

    child.stdout.on("data", (c: Buffer) => {
      if (stdout.length < 128_000) stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 64_000) stderr += c.toString("utf8");
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        available: true,
        binary,
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - t0,
      });
    });
  });
}
