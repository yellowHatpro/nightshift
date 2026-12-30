import { spawn } from "node:child_process";
import process from "node:process";

const MAX_OUTPUT = 400_000;
const MAX_STDOUT = 8_000_000;
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_KEY|ACCESS_KEY/i;
/** The agent needs these to use its own login. The tests do not get them. */
const AGENT_NAME = /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|OPENROUTER|OPENCODE|PI|AWS|GOOGLE|GEMINI|CLOUD_ML|VERTEX)_/;

/** A copy of the environment without secrets, and without variables that change how Git or an agent works. */
export function cleanEnv({ forAgent = false } = {}): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      if (/^(NIGHTSHIFT|GIT)_/.test(name) || name === "CLAUDECODE" || name === "CLAUDE_CODE_ENTRYPOINT") return false;
      if (AGENT_NAME.test(name)) return forAgent;
      return !SECRET_NAME.test(name);
    }),
  );
}

export interface CommandResult {
  code: number | null;
  /** The last part of stdout and stderr together. */
  output: string;
  /** The first part of stdout. Empty when `onLine` reads it. */
  stdout: string;
  timedOut: boolean;
}

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Reads each JSON line of stdout. Return "stop" to end the command. Other lines are ignored. */
  onLine?: (line: string) => "stop" | void;
}

/** Runs a command and waits for it. At the time limit or on abort, stops the command and all its child processes. */
export function runCommand(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
  const { cwd, env = cleanEnv(), input = "", timeoutMs, signal, onLine } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Stopped"));
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let stdout = "";
    let timedOut = false;

    const kill = (name: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, name);
      } catch {
        // The process group already ended.
      }
    };
    let force: NodeJS.Timeout | undefined;
    const stop = () => {
      kill("SIGTERM");
      force ??= setTimeout(() => kill("SIGKILL"), 3_000);
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => ((timedOut = true), stop()), timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    const cleanUp = () => {
      clearTimeout(timer);
      clearTimeout(force);
      signal?.removeEventListener("abort", stop);
      // A command must not leave a server or another child process behind.
      kill("SIGKILL");
    };

    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        output = (output + text).slice(-MAX_OUTPUT);
        if (stream === child.stdout && !onLine && stdout.length < MAX_STDOUT) stdout += text;
      });
    }
    const readLine = (line: string) => {
      if (!line.startsWith("{")) return;
      try {
        if (onLine?.(line) === "stop") stop();
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
      }
    };
    let rest = "";
    if (onLine) {
      // Do not use readline here. It also splits at Unicode separators, which are valid inside JSON text.
      child.stdout.on("data", (text: string) => {
        const lines = (rest + text).split("\n");
        rest = lines.pop() ?? "";
        lines.forEach(readLine);
      });
    }
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
    child.on("error", (err) => {
      cleanUp();
      reject(err);
    });
    // "exit" comes first. A child process can hold the output open, so stop the group before "close".
    child.on("exit", () => setTimeout(() => kill("SIGKILL"), 200));
    child.on("close", (code) => {
      // The last line can have no line end.
      readLine(rest);
      cleanUp();
      if (signal?.aborted) reject(new Error("Stopped"));
      else resolve({ code, output, stdout, timedOut });
    });
  });
}
