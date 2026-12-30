import { cleanEnv, runCommand } from "../process.js";
import { budgetError, publicError, REPORT_SCHEMA, RULES, type Agent, type Report } from "./agent.js";
import { describe } from "./describe.js";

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
  structured_output?: Partial<Report>;
}

function errorText(result: StreamMessage): string {
  if (result.subtype === "error_max_budget_usd") return budgetError("Claude Code");
  return publicError("Claude Code", result.result || result.errors?.join(" ") || result.subtype || "");
}

export const claudeCode: Agent = {
  name: "Claude Code",
  needsSandbox: false,

  async detect() {
    const res = await runCommand("claude", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.stdout.trim();
  },

  async run({ folder, prompt, timeoutMs, budgetUsd, model, signal, onActivity }) {
    let last: StreamMessage | undefined;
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
        if (message.type === "result") last = message;
        for (const part of (message.type === "assistant" && message.message?.content) || []) {
          if (part.type === "tool_use") onActivity(describe(part.name ?? "", part.input ?? {}, folder));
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
