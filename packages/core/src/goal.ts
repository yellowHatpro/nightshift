import { z } from "zod";
import { validatePlanDag } from "./dag.js";

export const MAX_PARTS = 8;

/** One part of a large goal. Each part becomes its own task, so a different agent can do it. */
export const GoalPartSchema = z.object({
  key: z.string().trim().min(1).max(40),
  title: z.string().trim().min(2).max(140),
  objective: z.string().trim().min(5).max(6000),
  /** The keys of the parts that must be complete first. */
  after: z.array(z.string().trim()).max(MAX_PARTS).default([]),
});
export type GoalPart = z.infer<typeof GoalPartSchema>;

export const GoalSchema = z.object({
  /** Empty until an agent made the plan. The parts are in an order in which they can run. */
  parts: z.array(GoalPartSchema),
  approved: z.boolean(),
});
export type Goal = z.infer<typeof GoalSchema>;

/** Reads the plan that an agent wrote. Throws an error that the agent can use to repair the plan. */
export function readGoalPlan(text: string): GoalPart[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    throw new Error(text.trim() ? "The plan is not correct JSON." : "There is no plan file.");
  }
  const parsed = z.object({ parts: z.array(GoalPartSchema).min(1).max(MAX_PARTS) }).safeParse(raw);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "plan"}: ${i.message}`).join(". "));
  }
  const { parts } = parsed.data;
  const { valid, errors, topologicalOrder } = validatePlanDag(parts.map((p) => ({ key: p.key, dependsOn: [...new Set(p.after)] })), MAX_PARTS);
  if (!valid) throw new Error(errors.join(" "));
  return topologicalOrder.map((key) => parts.find((p) => p.key === key)!);
}
