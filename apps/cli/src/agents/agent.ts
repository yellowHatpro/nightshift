export interface AgentTask {
  /** The copy of the repository. The agent works only here. */
  folder: string;
  /** An empty folder for temporary files. Nightshift removes it after the run. */
  scratch: string;
  prompt: string;
  timeoutMs: number;
  budgetUsd: number;
  model?: string;
  /** False when the user turned off the sandbox of Nightshift. */
  sandbox: boolean;
  signal: AbortSignal;
  onActivity: (text: string) => void;
  /** Called with each message that the agent writes during its work. */
  onSay: (text: string) => void;
  /** Called with the total of this run each time it changes. Tokens do not include cached input. */
  onUse: (tokens: number, costUsd: number) => void;
}

export interface Report {
  summary: string;
  choices: Array<{ question: string; chosen: string; alternatives: string[] }>;
  stoppedBefore: string;
}

export interface Failure {
  error: string;
  /** limit: the plan is at its limit. access: no login or no credit. Another agent can continue in both cases. */
  stopped?: "limit" | "access";
  resetsAt?: string;
}

export interface AgentResult extends Report, Partial<Failure> {
  timedOut: boolean;
}

export const NO_REPORT: Report = { summary: "", choices: [], stoppedBefore: "" };

/** An agent adapter. A new agent needs only a new object of this type. */
export interface Agent {
  name: string;
  /** True when the agent has no sandbox of its own, so Nightshift must supply one. */
  needsSandbox: boolean;
  /** Returns the version, or throws when the agent is not installed. */
  detect(): Promise<string>;
  run(task: AgentTask): Promise<AgentResult>;
}

export const RULES = `You work at night for a user who is asleep. No one can answer a question.
Work only in the current folder. It is a separate copy of the repository, on its own branch.
- If a decision is not in the task and is easy to undo, take the safest option, continue, and report it in "choices".
- If an action is not easy to undo (delete data, spend money, publish, push, deploy), do not do it. Finish the other work, and describe the action in "stoppedBefore". If there is no such action, use an empty string.
- Do not weaken or remove a test to make it pass. Do not commit. Nightshift runs the tests and commits after you.
- People read little. In "summary", write one to three lines that start with "- ". Use at most 12 words in each line. Say what changed and why.`;

export const REPORT_SCHEMA = {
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

/** For agents that cannot promise a result in a fixed form. */
export const REPORT_RULE = `When the work is complete, end with one message that contains only this JSON object:
{"summary": "...", "choices": [{"question": "...", "chosen": "...", "alternatives": ["..."]}], "stoppedBefore": ""}`;

/** The part of a message that is for people. The report at its end has its own place on the board. */
export function spoken(message: string): string {
  const report = message.search(/(```(json)?\s*)?\{\s*"(summary|choices|stoppedBefore)"/);
  return (report < 0 ? message : message.slice(0, report)).trim();
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Reads the report from the last message of an agent. */
export function readReport(message: string): Report {
  try {
    const raw = JSON.parse(message.slice(message.indexOf("{"), message.lastIndexOf("}") + 1)) as Record<string, unknown>;
    if (typeof raw.summary !== "string") throw new Error("No summary");
    const choices = (Array.isArray(raw.choices) ? raw.choices : []) as Array<Record<string, unknown>>;
    return {
      summary: raw.summary.trim(),
      choices: choices
        .filter((c) => text(c?.question) && text(c?.chosen))
        .map((c) => ({
          question: text(c.question),
          chosen: text(c.chosen),
          alternatives: (Array.isArray(c.alternatives) ? c.alternatives : []).map(text).filter(Boolean),
        })),
      stoppedBefore: text(raw.stoppedBefore),
    };
  } catch {
    // Without a report, Nightshift does not know if the agent made a choice. The user must look at the change.
    return {
      summary: message.trim().slice(0, 2000),
      choices: [
        { question: "The agent did not say if it made a choice. Is this change correct?", chosen: "Keep the change", alternatives: [] },
      ],
      stoppedBefore: "",
    };
  }
}

const HOUR = 60 * 60 * 1000;

/** Reads when a limit ends from the text of an agent. Agents use different forms, so an unknown form gives undefined. */
export function readReset(reason: string, now = new Date()): string | undefined {
  const at = (ms: number) => (ms > now.getTime() && ms < now.getTime() + 8 * 24 * HOUR ? new Date(ms).toISOString() : undefined);
  const epoch = /\b(1[7-9]\d{8}|2\d{9})\b/.exec(reason)?.[1];
  if (epoch) return at(Number(epoch) * 1000);

  const wait = /\bin ((?:~?\d+ ?(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[ ,]*(?:and )?)+)/i.exec(reason)?.[1];
  if (wait) {
    let ms = 0;
    for (const [, n, unit] of wait.matchAll(/(\d+) ?([dhms])/gi)) ms += Number(n) * { d: 24 * HOUR, h: HOUR, m: 60_000, s: 1000 }[unit!.toLowerCase() as "d" | "h" | "m" | "s"];
    return at(now.getTime() + ms);
  }

  const time = /\b(?:resets?|again)(?: at)? (\d{1,2})(?::(\d{2}))? ?([ap]m)\b/i.exec(reason);
  if (!time) return undefined;
  const next = new Date(now);
  next.setHours((Number(time[1]) % 12) + (time[3]!.toLowerCase() === "pm" ? 12 : 0), Number(time[2] ?? 0), 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return at(next.getTime());
}

/** An error for the board. Login and payment errors can contain account names, so show their text on this computer only. */
export function readFailure(agent: string, reason: string): Failure {
  const seeWindow = "The window of the runner shows the reason. Fix it, then continue this task.";
  const noCredit = /\b402\b|insufficient|credit balance|more credits|billing|payment/i.test(reason);
  if (!noCredit && /(usage|session|weekly|hour|rate)[ _-]?limit|hit your [\w -]{0,20}limit|too many requests|quota|\b429\b/i.test(reason)) {
    console.error(`${agent}: ${reason}`);
    return { error: `${agent} is at its limit.`, stopped: "limit", resetsAt: readReset(reason) };
  }
  if (noCredit) {
    console.error(`${agent}: ${reason}`);
    return { error: `${agent} has no credit left. ${seeWindow}`, stopped: "access" };
  }
  if (/authenticat|credential|log ?in|unauthorized|not authorized|api key|\b40[13]\b/i.test(reason)) {
    console.error(`${agent}: ${reason}`);
    return { error: `${agent} could not use its login. ${seeWindow}`, stopped: "access" };
  }
  return { error: `${agent} stopped: ${reason.trim().slice(0, 1500) || "no reason given"}` };
}

export const overBudget = (agent: string): Failure => ({ error: `${agent} reached the cost limit of this task. The work is saved.` });
