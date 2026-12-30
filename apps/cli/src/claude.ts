import fs from "node:fs";
import path from "node:path";
import { cleanEnv, runCommand } from "./process.js";

export interface AgentTask {
  folder: string;
  prompt: string;
  timeoutMs: number;
  budgetUsd: number;
  model?: string;
  signal: AbortSignal;
  onActivity: (text: string) => void;
}

export interface AgentResult {
  summary: string;
  choices: Array<{ question: string; chosen: string; alternatives: string[] }>;
  stoppedBefore: string;
  costUsd: number;
  timedOut: boolean;
  error?: string;
}

/** An agent adapter. A new agent needs only a new object of this type. */
export interface Agent {
  name: string;
  /** Returns the version, or throws when the agent is not installed. */
  detect(): Promise<string>;
  run(task: AgentTask): Promise<AgentResult>;
}

const RULES = `You work at night for a user who is asleep. No one can answer a question.
Work only in the current folder. It is a separate copy of the repository, on its own branch.
- If a decision is not in the task and is easy to undo, take the safest option, continue, and report it in "choices".
- If an action is not easy to undo (delete data, spend money, publish, push, deploy), do not do it. Finish the other work, and describe the action in "stoppedBefore". If there is no such action, use an empty string.
- Do not weaken or remove a test to make it pass. Do not commit. Nightshift runs the tests and commits after you.
- In "summary", say in one to three short sentences what you changed and why.`;

const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "choices", "stoppedBefore"],
  properties: {
    summary: { type: "string" },
    choices: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "chosen", "alternatives"],
        properties: {
          question: { type: "string" },
          chosen: { type: "string" },
          alternatives: { type: "array", items: { type: "string" } },
        },
      },
    },
    stoppedBefore: { type: "string" },
  },
};

const SETTINGS = {
  // Hooks can start other programs, or wait for a person.
  disableAllHooks: true,
  // Commands can write only in the copy, and they have no network. If the sandbox cannot start, the commands do not run.
  sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
};

interface StreamMessage {
  type: string;
  subtype?: string;
  message?: { content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }> };
  is_error?: boolean;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  structured_output?: Partial<Pick<AgentResult, "summary" | "choices" | "stoppedBefore">>;
}

/** Says what a tool call does, in a few words. */
function describe(name: string, input: Record<string, unknown>, folder: string): string | undefined {
  const file = () => {
    const inside = path.relative(folder, String(input.file_path ?? ""));
    // Do not show the folders of the user on the board.
    return inside.startsWith("..") ? path.basename(inside) : inside;
  };
  switch (name) {
    case "Read":
      return `Reads ${file()}`;
    case "Edit":
    case "Write":
      return `Edits ${file()}`;
    case "Glob":
    case "Grep":
      return `Searches for ${String(input.pattern ?? "")}`;
    case "Bash":
      return `Runs ${String(input.command ?? "").split("\n")[0]}`;
    default:
      return undefined;
  }
}

function errorText(result: StreamMessage): string {
  if (result.subtype === "error_max_budget_usd") return "Claude Code reached the cost limit of this task. The work is saved.";
  const reason = result.result || result.errors?.join(" ") || result.subtype || "no reason given";
  if (/authenticat|credential|log ?in|unauthorized|not authorized|API key|\b40[13]\b/i.test(reason)) {
    // The full text can contain account names, and other people can see the board. Show it on this computer only.
    console.error(`Claude Code: ${reason}`);
    return "Claude Code could not use its login. The window of the runner shows the reason. Fix the login, then continue this task.";
  }
  return `Claude Code stopped: ${reason.slice(0, 1500)}`;
}

export const claudeCode: Agent = {
  name: "Claude Code",

  async detect() {
    const res = await runCommand("claude", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.stdout.trim();
  },

  async run({ folder, prompt, timeoutMs, budgetUsd, model, signal, onActivity }) {
    let last: StreamMessage | undefined;
    const realFolder = fs.realpathSync(folder);
    const args = [
      "--print",
      "--output-format=stream-json",
      "--verbose",
      "--no-session-persistence",
      // Without an MCP config, this turns off all MCP servers of the user.
      "--strict-mcp-config",
      "--permission-mode=acceptEdits",
      "--tools=Read,Edit,Write,Glob,Grep,Bash",
      `--settings=${JSON.stringify(SETTINGS)}`,
      `--max-budget-usd=${budgetUsd}`,
      `--json-schema=${JSON.stringify(RESULT_SCHEMA)}`,
      `--append-system-prompt=${RULES}`,
    ];
    if (model) args.push(`--model=${model}`);
    const res = await runCommand("claude", args, {
      cwd: folder,
      env: cleanEnv({ forAgent: true }),
      input: prompt,
      timeoutMs,
      signal,
      onLine: (line) => {
        let message: StreamMessage;
        try {
          message = JSON.parse(line) as StreamMessage;
        } catch {
          return;
        }
        if (message.type === "result") last = message;
        for (const part of (message.type === "assistant" && message.message?.content) || []) {
          const text = part.type === "tool_use" && describe(part.name ?? "", part.input ?? {}, realFolder);
          if (text) onActivity(text.slice(0, 200));
        }
      },
    });

    const report = last?.structured_output;
    return {
      summary: report?.summary ?? (last?.is_error ? "" : (last?.result ?? "")),
      choices: report?.choices ?? [],
      stoppedBefore: report?.stoppedBefore?.trim() ?? "",
      costUsd: last?.total_cost_usd ?? 0,
      timedOut: res.timedOut,
      error: res.timedOut
        ? undefined
        : !last
          ? `Claude Code ended with no result (exit code ${res.code}). ${res.output.trim().slice(-800)}`
          : last.is_error || last.subtype !== "success"
            ? errorText(last)
            : undefined,
    };
  },
};
