import type { PlannedTask, TaskNode } from "./schemas.js";

export interface DagValidationResult {
  valid: boolean;
  errors: string[];
  topologicalOrder: string[];
}

/**
 * Validates that a planned DAG has unique keys, valid dependency references,
 * no cycles, and respects maxTasks.
 */
export function validatePlanDag(tasks: PlannedTask[], maxTasks = 10): DagValidationResult {
  const errors: string[] = [];
  if (tasks.length === 0) {
    return { valid: false, errors: ["Plan must include at least one task."], topologicalOrder: [] };
  }
  if (tasks.length > maxTasks) {
    errors.push(`Plan has ${tasks.length} tasks, exceeding maxTasks (${maxTasks}).`);
  }

  const byKey = new Map<string, PlannedTask>();
  for (const t of tasks) {
    if (byKey.has(t.key)) {
      errors.push(`Duplicate task key: "${t.key}".`);
    }
    byKey.set(t.key, t);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const t of tasks) {
    inDegree.set(t.key, 0);
    dependents.set(t.key, []);
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (dep === t.key) {
        errors.push(`Task "${t.key}" cannot depend on itself.`);
        continue;
      }
      if (!byKey.has(dep)) {
        errors.push(`Task "${t.key}" depends on unknown key "${dep}".`);
        continue;
      }
      inDegree.set(t.key, (inDegree.get(t.key) ?? 0) + 1);
      dependents.get(dep)!.push(t.key);
    }
  }

  const queue: string[] = [];
  for (const [k, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(k);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    order.push(curr);
    for (const next of dependents.get(curr) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== byKey.size) {
    errors.push("Plan contains a dependency cycle.");
  }

  return {
    valid: errors.length === 0,
    errors,
    topologicalOrder: order,
  };
}

/**
 * Returns PENDING tasks whose upstream dependencies have all SUCCEEDED.
 */
export function getRunnableTasks(tasks: TaskNode[]): TaskNode[] {
  const statusById = new Map(tasks.map((t) => [t.id, t.status]));
  return tasks.filter((t) => {
    if (t.status !== "PENDING") return false;
    return t.dependsOn.every((depId) => statusById.get(depId) === "SUCCEEDED");
  });
}

/**
 * Returns PENDING tasks that can never run because an upstream dependency FAILED or was SKIPPED/BLOCKED.
 */
export function getBlockedTasks(tasks: TaskNode[]): TaskNode[] {
  const statusById = new Map(tasks.map((t) => [t.id, t.status]));
  return tasks.filter((t) => {
    if (t.status !== "PENDING") return false;
    return t.dependsOn.some((depId) => {
      const s = statusById.get(depId);
      return s === "FAILED" || s === "BLOCKED" || s === "SKIPPED";
    });
  });
}

/**
 * Evaluates Sprites-style endpoint allow/block policy (block rules take precedence).
 */
export function isEndpointAllowed(
  endpointPath: string,
  allowedEndpoints: string[],
  blockedEndpoints: string[],
): { allowed: boolean; reason: string } {
  const [pathOnly] = endpointPath.split(/[?#]/, 1);
  const normalized = pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`;

  // The server can resolve these forms to a different path than the one that the rules see.
  if (/%(2e|2f|5c|25)/i.test(normalized) || /\\|\/\//.test(normalized) || /\/\.{1,2}(\/|$)/.test(normalized)) {
    return { allowed: false, reason: "Blocked: the endpoint path is not in its normal form" };
  }

  for (const pattern of blockedEndpoints) {
    if (matchEndpointPattern(normalized, pattern)) {
      return { allowed: false, reason: `Blocked by policy rule "${pattern}"` };
    }
  }

  if (allowedEndpoints.length === 0) {
    return { allowed: false, reason: "Deny-by-default: no allowed endpoints configured" };
  }

  for (const pattern of allowedEndpoints) {
    if (matchEndpointPattern(normalized, pattern)) {
      return { allowed: true, reason: `Matched allow rule "${pattern}"` };
    }
  }

  return { allowed: false, reason: `Endpoint "${normalized}" did not match any allow rule` };
}

function matchEndpointPattern(path: string, pattern: string): boolean {
  if (pattern === "*" || pattern === "/*") return true;
  if (pattern.endsWith("/*") && pattern.indexOf("*") === pattern.length - 1) {
    const prefix = pattern.slice(0, -1);
    return path.startsWith(prefix);
  }
  if (pattern.endsWith(".*") && pattern.indexOf("*") === pattern.length - 1) {
    const prefix = pattern.slice(0, -2);
    return path.startsWith(prefix);
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(path);
  }
  return path === pattern;
}
