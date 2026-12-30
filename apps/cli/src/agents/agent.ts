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
}

export interface Report {
  summary: string;
  choices: Array<{ question: string; chosen: string; alternatives: string[] }>;
  stoppedBefore: string;
}

export interface AgentResult extends Report {
  costUsd: number;
  timedOut: boolean;
  error?: string;
}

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
- In "summary", say in one to three short sentences what you changed and why.`;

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

/** An error for the board. Login and payment errors can contain account names, so show their text on this computer only. */
export function publicError(agent: string, reason: string): string {
  const seeWindow = "The window of the runner shows the reason. Fix it, then continue this task.";
  if (/\b402\b|credit|billing|payment|insufficient/i.test(reason)) {
    console.error(`${agent}: ${reason}`);
    return `${agent} has no credit left. ${seeWindow}`;
  }
  if (/authenticat|credential|log ?in|unauthorized|not authorized|api key|\b40[13]\b/i.test(reason)) {
    console.error(`${agent}: ${reason}`);
    return `${agent} could not use its login. ${seeWindow}`;
  }
  return `${agent} stopped: ${reason.trim().slice(0, 1500) || "no reason given"}`;
}

export const budgetError = (agent: string) => `${agent} reached the cost limit of this task. The work is saved.`;
