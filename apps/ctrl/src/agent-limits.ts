import {
  checkMorningCutoff,
  computeEffectiveAllowance,
  type AgentUse,
  type EffectiveAllowance,
} from "@nightshift/core";
import type { AgentAllowance, NightshiftDB } from "./db.js";

const HOUR_MS = 60 * 60 * 1000;
export const WINDOWS = { fiveHours: 5 * HOUR_MS, week: 7 * 24 * HOUR_MS } as const;
/** The wait when an agent is at its limit but does not say when the limit ends. */
const UNKNOWN_LIMIT_MS = HOUR_MS;

/** The most tokens that the user lets an agent use in each window. Without a value, only the plan of the agent limits it. */
export type Allowance = AgentAllowance;

export interface AgentState {
  name: string;
  connected: boolean;
  /** False when the user turned the agent off. */
  enabled: boolean;
  /** Set when the agent must not work now. */
  paused?: { why: "limit" | "allowance" | "cutoff"; until: string };
  /** The last run failed because the agent has no login or no credit. */
  needsAccess: boolean;
  allowance: Allowance;
  /** Effective usable windows after subtracting the protected daytime reserve & checkpoint headroom. */
  effectiveAllowance: { fiveHours?: EffectiveAllowance; week?: EffectiveAllowance };
  daytimeReservePct: number;
  gracefulHeadroomPct: number;
  morningCutoff?: string;
  /** Provider-reported tokens used by Nightshift runs (excludes outside daytime usage). */
  used: { fiveHours: number; week: number };
  /** Estimated tokens currently reserved by active/in-flight runs. */
  reservedEstimatedTokens: number;
  usageSource: "reported";
  /** The cost in the last 7 days that the agent reported. Some agents report no cost. */
  costUsd: number;
  tasks: number;
}

/** Knows how much each agent used, and when it must stop. Enforces daytime reserves & morning cutoff deterministically. */
export class AgentLimits {
  constructor(private readonly db: NightshiftDB) {}

  record(runId: string, jobId: string, usage: AgentUse[], now = Date.now()): void {
    const endedAt = new Date(now).toISOString();
    for (const use of usage) {
      this.db.saveAgentUse({ ...use, runId, jobId, endedAt });
      this.db.recordPhaseUsage({
        id: `use_${runId}_${use.agent}`,
        jobId,
        agent: use.agent,
        provider: use.agent,
        phase: "execution",
        tokens: use.tokens,
        costUsd: use.costUsd,
        source: "reported",
        recordedAt: endedAt,
      });
      if (use.stopped === "limit") {
        const until = use.resetsAt ? Date.parse(use.resetsAt) : now + UNKNOWN_LIMIT_MS;
        this.db.updateAgent(use.agent, { limitedUntil: new Date(Math.max(until, now + 60_000)).toISOString() });
      }
      if (use.stopped !== "limit" && use.stopped !== "allowance") this.db.updateAgent(use.agent, { needsAccess: use.stopped === "access" });
    }
  }

  /** `inProgress` includes tokens of runs that did not end yet plus any estimated reservations being tested. */
  paused(agent: string, inProgress = 0, now = Date.now()): AgentState["paused"] {
    const { limitedUntil, allowance } = this.db.getAgent(agent);
    if (limitedUntil && Date.parse(limitedUntil) > now) return { why: "limit", until: limitedUntil };

    const globalPolicy = this.db.getReservePolicy();
    const reservePct = allowance.daytimeReservePct ?? globalPolicy.daytimeReservePct;
    const headroomPct = allowance.gracefulHeadroomPct ?? globalPolicy.gracefulHeadroomPct;
    const cutoffHHMM = allowance.morningCutoff ?? globalPolicy.morningCutoff;
    const cutoff = checkMorningCutoff(now, cutoffHHMM, globalPolicy.timezoneOffsetMin);
    if (cutoff.blocked && cutoff.resumesAt) {
      return { why: "cutoff", until: cutoff.resumesAt };
    }

    let until = 0;
    for (const [name, length] of Object.entries(WINDOWS) as Array<["fiveHours" | "week", number]>) {
      const rawMax = allowance[name];
      if (rawMax === undefined) continue;
      const { usableMax } = computeEffectiveAllowance(rawMax, reservePct, headroomPct);
      const uses = this.db.listAgentUse(agent, new Date(now - length).toISOString());
      let left = uses.reduce((sum, u) => sum + u.tokens, 0) + inProgress;
      if (left < usableMax) continue;
      // Old usage leaves the window first. Find when there is room again inside the usable share.
      let free = now + length;
      for (const u of uses) {
        left -= u.tokens;
        if (left < usableMax) {
          free = Date.parse(u.endedAt) + length;
          break;
        }
      }
      until = Math.max(until, free);
    }
    return until > 0 ? { why: "allowance", until: new Date(until).toISOString() } : undefined;
  }

  isOn(agent: string): boolean {
    return this.db.getAgent(agent).enabled;
  }

  /** Puts agents in the order of the user. An agent without a place comes last. */
  inOrder(agents: string[]): string[] {
    const place = new Map(agents.map((a) => [a, this.db.getAgent(a).place ?? Number.MAX_SAFE_INTEGER]));
    return [...agents].sort((a, b) => place.get(a)! - place.get(b)!);
  }

  list(connected: string[], inProgress: (agent: string) => number, now = Date.now()): AgentState[] {
    const known = this.inOrder([...new Set([...connected, ...this.db.listAgentNames()])]);
    const globalPolicy = this.db.getReservePolicy();
    return known.map((name) => {
      const { needsAccess, allowance, enabled } = this.db.getAgent(name);
      const reservePct = allowance.daytimeReservePct ?? globalPolicy.daytimeReservePct;
      const headroomPct = allowance.gracefulHeadroomPct ?? globalPolicy.gracefulHeadroomPct;
      const morningCutoff = allowance.morningCutoff ?? globalPolicy.morningCutoff;
      const week = this.db.listAgentUse(name, new Date(now - WINDOWS.week).toISOString());
      const recent = new Date(now - WINDOWS.fiveHours).toISOString();
      const active = inProgress(name);
      const reservedEstimatedTokens = this.db
        .listActiveReservations(name)
        .reduce((sum, r) => sum + r.estimatedTokens, 0);
      const sum = (rows: typeof week) => rows.reduce((total, u) => total + u.tokens, active);
      return {
        name,
        connected: connected.includes(name),
        enabled,
        paused: this.paused(name, active + reservedEstimatedTokens, now),
        needsAccess,
        allowance,
        effectiveAllowance: {
          fiveHours:
            allowance.fiveHours !== undefined
              ? computeEffectiveAllowance(allowance.fiveHours, reservePct, headroomPct)
              : undefined,
          week:
            allowance.week !== undefined
              ? computeEffectiveAllowance(allowance.week, reservePct, headroomPct)
              : undefined,
        },
        daytimeReservePct: reservePct,
        gracefulHeadroomPct: headroomPct,
        morningCutoff,
        used: { fiveHours: sum(week.filter((u) => u.endedAt >= recent)), week: sum(week) },
        reservedEstimatedTokens,
        usageSource: "reported",
        costUsd: week.reduce((total, u) => total + u.costUsd, 0),
        tasks: new Set(week.map((u) => u.jobId)).size,
      };
    });
  }
}
