import crypto from "node:crypto";
import {
  checkMorningCutoff,
  computeEffectiveAllowance,
  DEFAULT_CHECKPOINT_HEADROOM_PCT,
  DEFAULT_DAYTIME_RESERVE_PCT,
  ReservePolicySchema,
  type AccountingPhase,
  type EffectiveAllowance,
  type ReservePolicy,
  type ResourceReservation,
  type UsageSource,
} from "@nightshift/core";
import type { AgentLimits, AgentState } from "./agent-limits.js";
import type { NightshiftDB, PhaseUsageRecord } from "./db.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReservationCheck {
  allowed: boolean;
  reason?: string;
  resumesAt?: string;
  reservation?: ResourceReservation;
}

export interface GovernanceSummary {
  policy: ReservePolicy;
  morningCutoffStatus: { blocked: boolean; reason?: string; resumesAt?: string };
  visibilityNotice: string;
  activeReservations: ResourceReservation[];
  phaseUsage24h: Record<AccountingPhase, { reportedTokens: number; estimatedTokens: number; costUsd: number }>;
  totalShiftCost24hUsd: number;
  agents: AgentState[];
}

/**
 * Deterministic Resource Governor (Milestone 3).
 * Operates strictly outside LLM decision-making:
 * - Enforces configurable daytime reserve (default 20%) + graceful checkpoint/reporting headroom (default 5%)
 * - Enforces configurable morning cutoff (HH:MM) per-agent or globally
 * - Accounts for planning, discovery, execution, retries, verification, and checkpointing
 * - Holds atomic reservations across concurrent workers so overlapping runs cannot double-spend shared limits
 * - Never auto-increases budgets or consumes protected reserves
 */
export class ResourceGovernor {
  constructor(
    private readonly db: NightshiftDB,
    private readonly limits: AgentLimits,
  ) {}

  getPolicy(): ReservePolicy {
    return this.db.getReservePolicy();
  }

  updatePolicy(patch: Partial<ReservePolicy>): ReservePolicy {
    const current = this.db.getReservePolicy();
    const merged = ReservePolicySchema.parse({
      ...current,
      ...patch,
      morningCutoff: patch.morningCutoff === "" ? undefined : (patch.morningCutoff ?? current.morningCutoff),
    });
    this.db.saveReservePolicy(merged);
    return merged;
  }

  getProviderReserve(provider: string): ReservePolicy {
    const global = this.db.getReservePolicy();
    const override = this.db.getProviderReserve(provider);
    return {
      daytimeReservePct: override.daytimeReservePct ?? global.daytimeReservePct ?? DEFAULT_DAYTIME_RESERVE_PCT,
      gracefulHeadroomPct: override.gracefulHeadroomPct ?? global.gracefulHeadroomPct ?? DEFAULT_CHECKPOINT_HEADROOM_PCT,
      morningCutoff: override.morningCutoff ?? global.morningCutoff,
      timezoneOffsetMin: override.timezoneOffsetMin ?? global.timezoneOffsetMin,
      maxShiftCostUsd: override.maxShiftCostUsd ?? global.maxShiftCostUsd,
    };
  }

  updateProviderReserve(provider: string, patch: Partial<ReservePolicy>): ReservePolicy {
    const prev = this.db.getProviderReserve(provider);
    const next: Partial<ReservePolicy> = { ...prev, ...patch };
    if (patch.morningCutoff === "") delete next.morningCutoff;
    this.db.saveProviderReserve(provider, next);
    return this.getProviderReserve(provider);
  }

  /** Checks whether a shift may start new autonomous work right now (morning cutoff & shift cost cap). */
  checkShiftGate(estimatedCostUsd = 0, nowMs = Date.now()): { allowed: boolean; reason?: string; resumesAt?: string } {
    const policy = this.db.getReservePolicy();
    const cutoff = checkMorningCutoff(nowMs, policy.morningCutoff, policy.timezoneOffsetMin);
    if (cutoff.blocked) {
      return { allowed: false, reason: cutoff.reason, resumesAt: cutoff.resumesAt };
    }
    return this.canSpendProvider("shift", estimatedCostUsd, nowMs);
  }

  /** Checks whether an API provider (or global shift) has safe budget left without crossing reserves. */
  canSpendProvider(
    provider: string,
    estimatedCostUsd: number,
    nowMs = Date.now(),
  ): { allowed: boolean; reason?: string; usableUsd?: number; spentUsd: number } {
    const policy = provider === "shift" ? this.db.getReservePolicy() : this.getProviderReserve(provider);
    const since = new Date(nowMs - DAY_MS).toISOString();
    const rows = this.db.listPhaseUsage(since, provider === "shift" ? undefined : provider);
    const spentUsd = rows.reduce((sum, r) => sum + r.costUsd, 0);
    const reservedUsd = this.db
      .listActiveReservations()
      .reduce((sum, r) => sum + r.estimatedCostUsd, 0);

    if (policy.maxShiftCostUsd === undefined) {
      return { allowed: true, spentUsd };
    }
    const protectedPct = Math.min(95, policy.daytimeReservePct + policy.gracefulHeadroomPct);
    const usableUsd = Number(((policy.maxShiftCostUsd * (100 - protectedPct)) / 100).toFixed(5));
    if (spentUsd + reservedUsd + estimatedCostUsd > usableUsd) {
      return {
        allowed: false,
        spentUsd,
        usableUsd,
        reason: `Protected reserve reached for ${provider}: $${(spentUsd + reservedUsd).toFixed(3)} used/reserved of $${usableUsd.toFixed(2)} usable (${policy.daytimeReservePct}% daytime reserve + ${policy.gracefulHeadroomPct}% checkpoint headroom).`,
      };
    }
    return { allowed: true, spentUsd, usableUsd };
  }

  /**
   * Atomically verifies all deterministic limits (cutoff, provider reset, short & weekly windows,
   * daytime reserve, checkpoint headroom, and shift cost cap) and reserves estimated capacity.
   */
  tryReserve(
    req: {
      jobId: string;
      agent: string;
      phase: AccountingPhase;
      estimatedTokens: number;
      estimatedCostUsd?: number;
    },
    inProgressTokens = 0,
    nowMs = Date.now(),
  ): ReservationCheck {
    const estimatedCostUsd = req.estimatedCostUsd ?? 0;
    const shiftGate = this.checkShiftGate(estimatedCostUsd, nowMs);
    if (!shiftGate.allowed) {
      return { allowed: false, reason: shiftGate.reason, resumesAt: shiftGate.resumesAt };
    }

    const activeReservedTokens = this.reservedTokensFor(req.agent);
    const paused = this.limits.paused(req.agent, inProgressTokens + activeReservedTokens + req.estimatedTokens, nowMs);
    if (paused) {
      const whyLabel =
        paused.why === "limit"
          ? `${req.agent} is at its provider plan limit`
          : paused.why === "cutoff"
            ? `Morning cutoff active for ${req.agent}`
            : `${req.agent} would cross its usable allowance (protected daytime reserve & checkpoint headroom)`;
      return { allowed: false, reason: whyLabel, resumesAt: paused.until };
    }

    const reservation: ResourceReservation = {
      id: `res_${crypto.randomBytes(4).toString("hex")}`,
      jobId: req.jobId,
      agent: req.agent,
      phase: req.phase,
      estimatedTokens: Math.max(0, Math.round(req.estimatedTokens)),
      estimatedCostUsd: Math.max(0, estimatedCostUsd),
      source: "estimated",
      status: "ACTIVE",
      createdAt: new Date(nowMs).toISOString(),
    };
    this.db.insertReservation(reservation);
    return { allowed: true, reservation };
  }

  reconcile(
    reservationId: string,
    actual: { provider: string; phase: AccountingPhase; tokens: number; costUsd: number; source: UsageSource; jobId?: string; agent?: string },
  ): void {
    this.db.releaseReservation(reservationId, "RECONCILED");
    this.recordPhaseUsage(actual);
  }

  releaseForJob(jobId: string, status: "RECONCILED" | "RELEASED" = "RELEASED"): void {
    this.db.releaseReservationsForJob(jobId, status);
  }

  recordPhaseUsage(entry: Omit<PhaseUsageRecord, "id" | "recordedAt"> & { recordedAt?: string }): void {
    this.db.recordPhaseUsage({
      id: `use_${crypto.randomBytes(4).toString("hex")}`,
      ...entry,
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
    });
  }

  reservedTokensFor(agent: string): number {
    return this.db
      .listActiveReservations(agent)
      .reduce((sum, r) => sum + r.estimatedTokens, 0);
  }

  effectiveWindowsFor(agent: string): { fiveHours?: EffectiveAllowance; week?: EffectiveAllowance } {
    const global = this.db.getReservePolicy();
    const { allowance } = this.db.getAgent(agent);
    const reservePct = allowance.daytimeReservePct ?? global.daytimeReservePct;
    const headroomPct = allowance.gracefulHeadroomPct ?? global.gracefulHeadroomPct;
    return {
      fiveHours:
        allowance.fiveHours !== undefined
          ? computeEffectiveAllowance(allowance.fiveHours, reservePct, headroomPct)
          : undefined,
      week:
        allowance.week !== undefined
          ? computeEffectiveAllowance(allowance.week, reservePct, headroomPct)
          : undefined,
    };
  }

  summary(connectedAgents: string[], inProgress: (agent: string) => number, nowMs = Date.now()): GovernanceSummary {
    const policy = this.db.getReservePolicy();
    const cutoff = checkMorningCutoff(nowMs, policy.morningCutoff, policy.timezoneOffsetMin);
    const since = new Date(nowMs - DAY_MS).toISOString();
    const rows = this.db.listPhaseUsage(since);
    const phases: AccountingPhase[] = ["planning", "discovery", "execution", "retry", "verification", "checkpoint"];
    const phaseUsage24h = Object.fromEntries(
      phases.map((p) => [p, { reportedTokens: 0, estimatedTokens: 0, costUsd: 0 }]),
    ) as GovernanceSummary["phaseUsage24h"];

    let totalShiftCost24hUsd = 0;
    for (const r of rows) {
      const bucket = phaseUsage24h[r.phase];
      if (!bucket) continue;
      if (r.source === "reported") bucket.reportedTokens += r.tokens;
      else bucket.estimatedTokens += r.tokens;
      bucket.costUsd = Number((bucket.costUsd + r.costUsd).toFixed(5));
      totalShiftCost24hUsd = Number((totalShiftCost24hUsd + r.costUsd).toFixed(5));
    }

    return {
      policy,
      morningCutoffStatus: cutoff,
      visibilityNotice:
        "Reported numbers cover Nightshift runs only; Nightshift cannot observe daytime subscription usage outside Nightshift. The daytime reserve is a conservative safety margin, not a billing guarantee.",
      activeReservations: this.db.listActiveReservations(),
      phaseUsage24h,
      totalShiftCost24hUsd,
      agents: this.limits.list(connectedAgents, inProgress, nowMs),
    };
  }
}
