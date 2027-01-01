import { cleanEnv, runCommand } from "../process.js";
import { NO_REPORT, overBudget, readFailure, REPORT_SCHEMA, RULES, spoken, type Agent, type Failure, type Report } from "./agent.js";
import { describe } from "./describe.js";

const SETTINGS = {
  // Hooks can start other programs, or wait for a person.
  disableAllHooks: true,
  // Commands can write only in the copy, and they have no network. If the sandbox cannot start, the commands do not run.
  sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
};

interface Usage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens?: number;
}

const count = (u: Usage = {}) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);

interface StreamMessage {
  type: string;
  subtype?: string;
  message?: { id?: string; usage?: Usage; content?: Array<{ type: string; text?: string; name?: string; input?: Record<string, unknown> }> };
  usage?: Usage;
  rate_limit_info?: { status?: string; resetsAt?: number };
  is_error?: boolean;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  structured_output?: Partial<Report>;
}

function failureOf(result: StreamMessage): Failure {
  if (result.subtype === "error_max_budget_usd") return overBudget("Claude Code");
  return readFailure("Claude Code", result.result || result.errors?.join(" ") || result.subtype || "");
}

export const claudeCode: Agent = {
  name: "Claude Code",
  needsSandbox: false,

  async detect() {
    const res = await runCommand("claude", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.stdout.trim();
  },

  async run({ folder, prompt, timeoutMs, budgetUsd, model, signal, onActivity, onSay, onUse }) {
    let last: StreamMessage | undefined;
    let limit: StreamMessage["rate_limit_info"];
    // One message can come in more than one part, and each part has the same usage.
    const used = new Map<string, number>();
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
      `--json-schema=${JSON.stringify(REPORT_SCHEMA)}`,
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
        const message = JSON.parse(line) as StreamMessage;
        if (message.type === "rate_limit_event") limit = message.rate_limit_info;
        if (message.type === "result") {
          last = message;
          onUse(count(message.usage), message.total_cost_usd ?? 0);
        } else if (message.message?.id && message.message.usage) {
          used.set(message.message.id, count(message.message.usage));
          onUse([...used.values()].reduce((a, b) => a + b, 0), 0);
        }
        for (const part of (message.type === "assistant" && message.message?.content) || []) {
          if (part.type === "text") onSay(spoken(part.text ?? ""));
          if (part.type === "tool_use") onActivity(describe(part.name ?? "", part.input ?? {}, folder));
        }
      },
    });

    if (res.timedOut) return { ...NO_REPORT, timedOut: true };
    if (!last) return { ...NO_REPORT, timedOut: false, ...readFailure("Claude Code", `No result (exit code ${res.code}). ${res.output.trim().slice(-800)}`) };
    if (last.is_error || last.subtype !== "success") {
      const failure = failureOf(last);
      // The event has the exact time, and the text has only the hour.
      if (limit?.status === "rejected" && !failure.stopped) failure.stopped = "limit";
      if (failure.stopped === "limit" && limit?.resetsAt) failure.resetsAt = new Date(limit.resetsAt * 1000).toISOString();
      return { ...NO_REPORT, timedOut: false, ...failure };
    }
    const report = last.structured_output;
    return {
      summary: report?.summary ?? last.result ?? "",
      choices: report?.choices ?? [],
      stoppedBefore: report?.stoppedBefore?.trim() ?? "",
      timedOut: false,
    };
  },
};
