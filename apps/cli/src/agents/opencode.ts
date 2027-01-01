import os from "node:os";
import path from "node:path";
import process from "node:process";
import { runCommand } from "../process.js";
import { NO_REPORT, overBudget, readFailure, readReport, REPORT_RULE, RULES, spoken, type Agent } from "./agent.js";
import { describe } from "./describe.js";
import { privateEnv, sandboxed } from "./sandbox.js";

interface OpenCodeEvent {
  type: string;
  part?: { text?: string; tool?: string; state?: { input?: Record<string, unknown> }; cost?: number; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { write?: number } }; reason?: string };
  error?: { name?: string; message?: string; data?: { message?: string } } | string;
}

export const openCode: Agent = {
  name: "OpenCode",
  needsSandbox: true,

  async detect() {
    const res = await runCommand("opencode", ["--version"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(res.output);
    return res.stdout.trim().replace(/^opencode\s+/i, "");
  },

  async run({ folder, scratch, prompt, timeoutMs, budgetUsd, model, sandbox, signal, onActivity, onSay, onUse }) {
    // OpenCode keeps its login in its data folder. All its other folders are new and empty for each run.
    const data = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
    const state = path.join(data, "opencode");
    const env = {
      ...privateEnv(scratch),
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: path.join(scratch, "config"),
      XDG_STATE_HOME: path.join(scratch, "state"),
      XDG_CACHE_HOME: path.join(scratch, "cache"),
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    };
    // Without --standalone, the work runs in a background service outside the sandbox.
    const args = ["run", "--standalone", "--auto", "--archived", "--format=json"];
    if (model) args.push(`--model=${model}`);
    args.push("--", `${RULES}\n${REPORT_RULE}\n\n${prompt}`);
    const [command, all] = sandbox
      ? sandboxed("opencode", args, { folder, scratch, readable: state, writable: [`${state}/`] })
      : ["opencode", args];

    let cost = 0;
    let tokens = 0;
    let tooExpensive = false;
    let message = "";
    let failure: string | undefined;
    const res = await runCommand(command, all, {
      cwd: folder,
      env,
      timeoutMs,
      signal,
      onLine: (line) => {
        const { type, part, error } = JSON.parse(line) as OpenCodeEvent;
        if (type === "text" && part?.text) {
          message = part.text;
          onSay(spoken(message));
        }
        if (type === "tool_use") onActivity(describe(part?.tool ?? "", part?.state?.input ?? {}, folder));
        if (type === "error") failure = typeof error === "string" ? error : (error?.data?.message ?? error?.message ?? error?.name ?? "error");
        if (type !== "step_finish") return;
        const { input = 0, output = 0, reasoning = 0, cache } = part?.tokens ?? {};
        cost += part?.cost ?? 0;
        tokens += input + output + reasoning + (cache?.write ?? 0);
        onUse(tokens, cost);
        tooExpensive = cost > budgetUsd && part?.reason === "tool-calls";
        return tooExpensive ? "stop" : undefined;
      },
    });

    if (res.timedOut) return { ...NO_REPORT, timedOut: true };
    if (tooExpensive) return { ...NO_REPORT, timedOut: false, ...overBudget("OpenCode") };
    if (!failure && (res.code !== 0 || !message)) failure = res.output.trim().slice(-800);
    if (failure !== undefined) return { ...NO_REPORT, timedOut: false, ...readFailure("OpenCode", failure) };
    return { ...readReport(message), timedOut: false };
  },
};
