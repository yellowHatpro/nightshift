import type { AgentUse } from "@nightshift/core";
import type { NightshiftDB } from "./db.js";

const HOUR_MS = 60 * 60 * 1000;
export const WINDOWS = { fiveHours: 5 * HOUR_MS, week: 7 * 24 * HOUR_MS } as const;
/** The wait when an agent is at its limit but does not say when the limit ends. */
const UNKNOWN_LIMIT_MS = HOUR_MS;

/** The most tokens that the user lets an agent use in each window. Without a value, only the plan of the agent limits it. */
export interface Allowance {
  fiveHours?: number;
  week?: number;
}

export interface AgentState {
  name: string;
  connected: boolean;
  /** Set when the agent must not work now. */
  paused?: { why: "limit" | "allowance"; until: string };
  /** The last run failed because the agent has no login or no credit. */
  needsAccess: boolean;
  allowance: Allowance;
  used: { fiveHours: number; week: number };
  /** The cost in the last 7 days that the agent reported. Some agents report no cost. */
  costUsd: number;
  tasks: number;
}

/** Knows how much each agent used, and when it must stop. All numbers come from the agents. */
export class AgentLimits {
  constructor(private readonly db: NightshiftDB) {}

  record(runId: string, jobId: string, usage: AgentUse[], now = Date.now()): void {
    for (const use of usage) {
      this.db.saveAgentUse({ ...use, runId, jobId, endedAt: new Date(now).toISOString() });
      if (use.stopped === "limit") {
        const until = use.resetsAt ? Date.parse(use.resetsAt) : now + UNKNOWN_LIMIT_MS;
        this.db.updateAgent(use.agent, { limitedUntil: new Date(Math.max(until, now + 60_000)).toISOString() });
      }
      if (use.stopped !== "limit" && use.stopped !== "allowance") this.db.updateAgent(use.agent, { needsAccess: use.stopped === "access" });
    }
  }

  /** `inProgress` are the tokens of the runs that did not end yet. */
  paused(agent: string, inProgress = 0, now = Date.now()): AgentState["paused"] {
    const { limitedUntil, allowance } = this.db.getAgent(agent);
    if (limitedUntil && Date.parse(limitedUntil) > now) return { why: "limit", until: limitedUntil };
    let until = 0;
    for (const [name, length] of Object.entries(WINDOWS) as Array<[keyof Allowance, number]>) {
      const max = allowance[name];
      if (max === undefined) continue;
      const uses = this.db.listAgentUse(agent, new Date(now - length).toISOString());
      let left = uses.reduce((sum, u) => sum + u.tokens, 0) + inProgress;
      if (left < max) continue;
      // Old usage leaves the window first. Find when there is room again.
      let free = now + length;
      for (const u of uses) {
        left -= u.tokens;
        if (left < max) {
          free = Date.parse(u.endedAt) + length;
          break;
        }
      }
      until = Math.max(until, free);
    }
    return until > 0 ? { why: "allowance", until: new Date(until).toISOString() } : undefined;
  }

  list(connected: string[], inProgress: (agent: string) => number, now = Date.now()): AgentState[] {
    const known = [...new Set([...connected, ...this.db.listAgentNames()])];
    return known.map((name) => {
      const { needsAccess, allowance } = this.db.getAgent(name);
      const week = this.db.listAgentUse(name, new Date(now - WINDOWS.week).toISOString());
      const recent = new Date(now - WINDOWS.fiveHours).toISOString();
      const active = inProgress(name);
      const sum = (rows: typeof week) => rows.reduce((total, u) => total + u.tokens, active);
      return {
        name,
        connected: connected.includes(name),
        paused: this.paused(name, active, now),
        needsAccess,
        allowance,
        used: { fiveHours: sum(week.filter((u) => u.endedAt >= recent)), week: sum(week) },
        costUsd: week.reduce((total, u) => total + u.costUsd, 0),
        tasks: new Set(week.map((u) => u.jobId)).size,
      };
    });
  }
}
