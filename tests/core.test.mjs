import assert from "node:assert/strict";
import test from "node:test";
import {
  getBlockedTasks,
  getRunnableTasks,
  isEndpointAllowed,
  validatePlanDag,
} from "../packages/core/dist/index.js";

test("validatePlanDag accepts valid parallel fan-out / fan-in DAG", () => {
  const res = validatePlanDag([
    {
      key: "a",
      title: "Track A",
      instructions: "Research A",
      dependsOn: [],
      capabilityId: "web-researcher",
      runtime: "openrouter_loop",
      connectorScopes: ["search"],
      riskLevel: "WORKSPACE_WRITE",
      verifiers: [],
    },
    {
      key: "b",
      title: "Track B",
      instructions: "Research B",
      dependsOn: [],
      capabilityId: "web-researcher",
      runtime: "openrouter_loop",
      connectorScopes: ["search"],
      riskLevel: "WORKSPACE_WRITE",
      verifiers: [],
    },
    {
      key: "c",
      title: "Synthesize",
      instructions: "Combine A and B",
      dependsOn: ["a", "b"],
      capabilityId: "technical-analyst",
      runtime: "openrouter_loop",
      connectorScopes: ["openrouter"],
      riskLevel: "WORKSPACE_WRITE",
      verifiers: [],
    },
  ]);

  assert.equal(res.valid, true);
  assert.equal(res.topologicalOrder.length, 3);
  assert.equal(res.topologicalOrder[2], "c");
});

test("validatePlanDag rejects dependency cycles and maxTasks overflow", () => {
  const cycleRes = validatePlanDag([
    {
      key: "a",
      title: "A",
      instructions: "Do A",
      dependsOn: ["b"],
      capabilityId: "software-engineer",
      runtime: "openrouter_loop",
      connectorScopes: [],
      riskLevel: "WORKSPACE_WRITE",
      verifiers: [],
    },
    {
      key: "b",
      title: "B",
      instructions: "Do B",
      dependsOn: ["a"],
      capabilityId: "software-engineer",
      runtime: "openrouter_loop",
      connectorScopes: [],
      riskLevel: "WORKSPACE_WRITE",
      verifiers: [],
    },
  ]);
  assert.equal(cycleRes.valid, false);
  assert.ok(cycleRes.errors.some((e) => e.includes("cycle")));

  const overflowRes = validatePlanDag(
    [
      {
        key: "t1",
        title: "T1",
        instructions: "One",
        dependsOn: [],
        capabilityId: "software-engineer",
        runtime: "openrouter_loop",
        connectorScopes: [],
        riskLevel: "READ_ONLY",
        verifiers: [],
      },
      {
        key: "t2",
        title: "T2",
        instructions: "Two",
        dependsOn: ["t1"],
        capabilityId: "software-engineer",
        runtime: "openrouter_loop",
        connectorScopes: [],
        riskLevel: "READ_ONLY",
        verifiers: [],
      },
    ],
    1,
  );
  assert.equal(overflowRes.valid, false);
  assert.ok(overflowRes.errors.some((e) => e.includes("maxTasks")));
});

test("Sprites connector endpoint policy enforces deny-by-default and block-precedence", () => {
  // Block rules must override broad allow rules
  const mergeCheck = isEndpointAllowed(
    "PUT",
    "/repos/acme/app/pulls/14/merge",
    ["PUT /repos/acme/app/*"],
    ["/repos/*/pulls/*/merge", "/admin/*"],
  );
  assert.equal(mergeCheck.allowed, false);

  const draftPrCheck = isEndpointAllowed(
    "POST",
    "/repos/acme/app/pulls",
    ["POST /repos/acme/app/*"],
    ["/repos/*/pulls/*/merge", "/admin/*"],
  );
  assert.equal(draftPrCheck.allowed, true);

  // A rule permits its own method only. Without a method, it permits reads only.
  const ok = (method, rules) => isEndpointAllowed(method, "/repos/acme/app/pulls", rules, []).allowed;
  assert.deepEqual([ok("GET", ["/repos/*"]), ok("POST", ["/repos/*"]), ok("DELETE", ["/repos/*"])], [true, false, false]);
  assert.deepEqual([ok("post", ["POST /repos/*"]), ok("GET", ["POST /repos/*"]), ok("PATCH", ["POST /repos/*"])], [true, false, false]);
  assert.equal(isEndpointAllowed("GET", "/repos/a", ["GET /*"], ["DELETE /*"]).allowed, true);

  // Empty allow list is deny-by-default
  const defaultDeny = isEndpointAllowed("POST", "/chat/completions", [], []);
  assert.equal(defaultDeny.allowed, false);
});

test("getRunnableTasks and getBlockedTasks resolve DAG readiness accurately", () => {
  const base = {
    jobId: "j1",
    instructions: "do work",
    capabilityId: "web-researcher",
    runtime: "openrouter_loop",
    connectorScopes: [],
    riskLevel: "READ_ONLY",
    verifiers: [],
    attempts: 0,
    maxAttempts: 2,
    rollbackOnRetry: true,
    spentUsd: 0,
  };
  const tasks = [
    { ...base, id: "t1", title: "T1", dependsOn: [], status: "SUCCEEDED" },
    { ...base, id: "t2", title: "T2", dependsOn: [], status: "FAILED" },
    { ...base, id: "t3", title: "T3", dependsOn: ["t1"], status: "PENDING" },
    { ...base, id: "t4", title: "T4", dependsOn: ["t2"], status: "PENDING" },
  ];
  assert.deepEqual(
    getRunnableTasks(tasks).map((t) => t.id),
    ["t3"],
  );
  assert.deepEqual(
    getBlockedTasks(tasks).map((t) => t.id),
    ["t4"],
  );
});
