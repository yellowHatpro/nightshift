import os from "node:os";
import path from "node:path";
import process from "node:process";
import { runCommand } from "../process.js";
import { NO_REPORT, overBudget, readFailure, readReport, REPORT_RULE, RULES, spoken, type Agent } from "./agent.js";
import { describe } from "./describe.js";
import { privateEnv, sandboxed } from "./sandbox.js";

interface PiEvent {
  type: string;
  message?: {
    role: string;
    content?: Array<{ type: string; text?: string; name?: string; arguments?: Record<string, unknown> }>;
    usage?: { input?: number; output?: number; cacheWrite?: number; cost?: { total?: number } };
    stopReason?: string;
    errorMessage?: string;
  };
}

export const pi: Agent = {
  name: "Pi",
  needsSandbox: true,

  async detect() {
    const res = await runCommand("pi", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.output.trim();
  },

  async run({ folder, scratch, prompt, timeoutMs, budgetUsd, model, sandbox, signal, onActivity, onSay, onUse }) {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
    const args = [
      // Pi accepts a value only as a separate argument.
      ...["--mode", "json"],
      "--no-session",
      ...["--agent-dir", agentDir],
      // Extensions, MCP servers, and skills can start other programs, or send private text to the model.
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-approve",
      ...["--append-system-prompt", `${RULES}\n${REPORT_RULE}`],
    ];
    if (model) args.push("--model", model);
    // Pi writes only its login and its model list. It cannot change its settings or extensions, which run outside the sandbox later.
    const writable = ["auth.json", "models-store.json"].map((f) => path.join(agentDir, f));
    const [command, all] = sandbox ? sandboxed("pi", args, { folder, scratch, readable: agentDir, writable }) : ["pi", args];

    let cost = 0;
    let tokens = 0;
    let tooExpensive = false;
    let last: PiEvent["message"];
    const res = await runCommand(command, all, {
      cwd: folder,
      env: privateEnv(scratch),
      input: prompt,
      timeoutMs,
      signal,
      onLine: (line) => {
        const event = JSON.parse(line) as PiEvent;
        if (event.type !== "message_end" || event.message?.role !== "assistant") return;
        last = event.message;
        const { input = 0, output = 0, cacheWrite = 0 } = last.usage ?? {};
        cost += last.usage?.cost?.total ?? 0;
        tokens += input + output + cacheWrite;
        onUse(tokens, cost);
        for (const part of last.content ?? []) {
          if (part.type === "text") onSay(spoken(part.text ?? ""));
          if (part.type === "toolCall") onActivity(describe(part.name ?? "", part.arguments ?? {}, folder));
        }
        tooExpensive = cost > budgetUsd && last.stopReason === "toolUse";
        return tooExpensive ? "stop" : undefined;
      },
    });

    const message = (last?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
    if (res.timedOut) return { ...NO_REPORT, timedOut: true };
    if (tooExpensive) return { ...NO_REPORT, timedOut: false, ...overBudget("Pi") };
    if (!last || last.stopReason === "error" || last.stopReason === "aborted") {
      return { ...NO_REPORT, timedOut: false, ...readFailure("Pi", last?.errorMessage ?? res.output.slice(-800)) };
    }
    return { ...readReport(message), timedOut: false };
  },
};
