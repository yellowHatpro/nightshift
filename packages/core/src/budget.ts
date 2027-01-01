import { z } from "zod";

/**
 * Deterministic resource governance & reserve schemas.
 * Enforced purely outside LLM decision-making; clearly distinguishes `reported` vs `estimated` usage.
 */

export const DEFAULT_DAYTIME_RESERVE_PCT = 20;
export const DEFAULT_CHECKPOINT_HEADROOM_PCT = 5;

export const UsageSourceSchema = z.enum(["reported", "estimated"]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

export const AccountingPhaseSchema = z.enum([
  "planning",
  "discovery",
  "execution",
  "retry",
  "verification",
  "checkpoint",
]);
export type AccountingPhase = z.infer<typeof AccountingPhaseSchema>;

export const CutoffTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM in 24-hour format");

export const ReservePolicySchema = z.object({
  /** Share of each allowance window reserved for the user's daytime work (default 20%). */
  daytimeReservePct: z.number().min(0).max(80).default(DEFAULT_DAYTIME_RESERVE_PCT),
  /** Additional headroom reserved for graceful checkpointing and final reporting (default 5%). */
  gracefulHeadroomPct: z.number().min(0).max(25).default(DEFAULT_CHECKPOINT_HEADROOM_PCT),
  /** Optional local HH:MM morning cutoff after which Nightshift stops starting new tasks (e.g. "07:30"). */
  morningCutoff: CutoffTimeSchema.optional(),
  /** Optional UTC offset in minutes for evaluating morningCutoff (defaults to host local timezone). */
  timezoneOffsetMin: z.number().int().min(-720).max(840).optional(),
  /** Optional total USD cap for a shift across API providers (planning, discovery, critic, etc.). */
  maxShiftCostUsd: z.number().positive().max(200).optional(),
  /** A different agent reads each tested change before it is done. Without a value, this is on. */
  agentReview: z.boolean().optional(),
});
export type ReservePolicy = z.infer<typeof ReservePolicySchema>;

export const ResourceReservationSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  agent: z.string(),
  phase: AccountingPhaseSchema,
  estimatedTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  source: z.literal("estimated").default("estimated"),
  status: z.enum(["ACTIVE", "RECONCILED", "RELEASED"]),
  createdAt: z.string(),
  releasedAt: z.string().optional(),
});
export type ResourceReservation = z.infer<typeof ResourceReservationSchema>;

export interface EffectiveAllowance {
  rawMax: number;
  /** Tokens safely available for Nightshift autonomous work. */
  usableMax: number;
  /** Tokens protected for user daytime work (e.g. 20%). */
  daytimeReserveTokens: number;
  /** Tokens held back for graceful checkpointing & final reporting (e.g. 5%). */
  checkpointHeadroomTokens: number;
}

/**
 * Computes the deterministic usable portion of an allowance window after subtracting
 * both the protected daytime reserve and graceful checkpoint/reporting headroom.
 */
export function computeEffectiveAllowance(
  rawMax: number,
  daytimeReservePct = DEFAULT_DAYTIME_RESERVE_PCT,
  gracefulHeadroomPct = DEFAULT_CHECKPOINT_HEADROOM_PCT,
): EffectiveAllowance {
  const safeReserve = Math.min(80, Math.max(0, daytimeReservePct));
  const safeHeadroom = Math.min(25, Math.max(0, gracefulHeadroomPct));
  const totalProtectedPct = Math.min(95, safeReserve + safeHeadroom);
  const daytimeReserveTokens = Math.ceil((rawMax * safeReserve) / 100);
  const checkpointHeadroomTokens = Math.ceil((rawMax * safeHeadroom) / 100);
  const usableMax = Math.max(0, Math.floor((rawMax * (100 - totalProtectedPct)) / 100));
  return { rawMax, usableMax, daytimeReserveTokens, checkpointHeadroomTokens };
}

/**
 * Evaluates whether `nowMs` falls inside the morning cutoff window [cutoff, cutoff + quietHours).
 * During the cutoff window (default 4 hours after cutoff, e.g. 07:30 -> 11:30), Nightshift will not
 * start new autonomous tasks so morning quota stays protected.
 */
export function checkMorningCutoff(
  nowMs: number,
  morningCutoff?: string,
  timezoneOffsetMin?: number,
  quietWindowMinutes = 4 * 60,
): { blocked: boolean; reason?: string; resumesAt?: string } {
  if (!morningCutoff) return { blocked: false };
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(morningCutoff);
  if (!match) return { blocked: false };
  const cutoffMinutes = Number(match[1]) * 60 + Number(match[2]);

  const offsetMin = timezoneOffsetMin ?? -new Date(nowMs).getTimezoneOffset();
  const localMs = nowMs + offsetMin * 60_000;
  const localDate = new Date(localMs);
  const currentMinutes = localDate.getUTCHours() * 60 + localDate.getUTCMinutes();

  const elapsedSinceCutoff = (currentMinutes - cutoffMinutes + 1440) % 1440;
  if (elapsedSinceCutoff < quietWindowMinutes) {
    const remainingMin = quietWindowMinutes - elapsedSinceCutoff;
    const resumesAt = new Date(nowMs + remainingMin * 60_000).toISOString();
    return {
      blocked: true,
      reason: `Morning cutoff (${morningCutoff}) active to protect daytime quota`,
      resumesAt,
    };
  }
  return { blocked: false };
}
