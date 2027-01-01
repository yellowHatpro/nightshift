import fs from "node:fs";
import path from "node:path";
import { cleanEnv, runCommand } from "../process.js";
import { NO_REPORT, readFailure, readReport, REPORT_SCHEMA, RULES, spoken, type Agent } from "./agent.js";
import { describe } from "./describe.js";

interface CodexEvent {
  type: string;
  message?: string;
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  item?: { type: string; text?: string; command?: string; changes?: Array<{ path: string }> };
}

export const codex: Agent = {
  name: "Codex",
  needsSandbox: false,

  async detect() {
    const res = await runCommand("codex", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.stdout.trim().replace(/^codex(-cli)?\s+/i, "");
  },

  async run({ folder, scratch, prompt, timeoutMs, model, signal, onActivity, onSay, onUse }) {
    const schema = path.join(scratch, "report.json");
    fs.writeFileSync(schema, JSON.stringify(REPORT_SCHEMA));
    const args = [
      "exec",
      "--json",
      "--ephemeral",
      // Codex has its own sandbox. Commands can write only in the copy, and they have no network.
      // Live web search is opt-in (--search), so omitting it keeps web search disabled.
      "--sandbox=workspace-write",
      // This also turns off the MCP servers of the user. The login stays.
      "--ignore-user-config",
      `--output-schema=${schema}`,
    ];
    if (model) args.push(`--model=${model}`);
    args.push("-");

    let message = "";
    let failure: string | undefined;
    const res = await runCommand("codex", args, {
      cwd: folder,
      env: cleanEnv({ forAgent: true }),
      input: `${RULES}\n\n${prompt}`,
      timeoutMs,
      signal,
      onLine: (line) => {
        const event = JSON.parse(line) as CodexEvent;
        const { item } = event;
        if (event.type === "turn.failed" || event.type === "error") failure = event.error?.message ?? event.message ?? "error";
        if (event.type === "turn.completed") {
          failure = undefined;
          // Codex counts cached input as input. It reports tokens at the end only, and no price.
          const { input_tokens = 0, cached_input_tokens = 0, output_tokens = 0 } = event.usage ?? {};
          onUse(Math.max(0, input_tokens - cached_input_tokens) + output_tokens, 0);
        }
        if (event.type === "item.started" && item?.command) onActivity(describe("bash", { command: item.command }, folder));
        if (event.type !== "item.completed") return;
        if (item?.type === "agent_message") {
          message = item.text ?? "";
          onSay(spoken(message));
        }
        for (const change of item?.changes?.slice(0, 1) ?? []) onActivity(describe("edit", { path: change.path }, folder));
      },
    });

    if (res.timedOut) return { ...NO_REPORT, timedOut: true };
    if (!failure && (res.code !== 0 || !message)) failure = res.output.trim().slice(-800);
    if (failure !== undefined) return { ...NO_REPORT, timedOut: false, ...readFailure("Codex", failure) };
    return { ...readReport(message), timedOut: false };
  },
};
