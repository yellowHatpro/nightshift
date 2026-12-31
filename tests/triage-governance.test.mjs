import assert from "node:assert/strict";
import test from "node:test";
import { boardColumn, checkMorningCutoff, computeEffectiveAllowance, isEasyToUndo } from "../packages/core/dist/index.js";
import { AgentLimits } from "../apps/ctrl/dist/agent-limits.js";
import { CapabilityRegistry } from "../apps/ctrl/dist/capabilities.js";
import { ConnectorGateway } from "../apps/ctrl/dist/connectors/index.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { ResourceGovernor } from "../apps/ctrl/dist/resource-governor.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";
import { TriageService } from "../apps/ctrl/dist/triage.js";

function makeTriageHarness(connectedRepos = ["app"]) {
  const db = new NightshiftDB(":memory:");
  const connectors = new ConnectorGateway({
    openrouterGatewayUrl: "",
    openrouterApiKey: "",
    openrouterDefaultModel: "anthropic/claude-sonnet-4",
    githubGatewayUrl: "",
    githubToken: "",
    searchGatewayUrl: "",
    tavilyApiKey: "",
  });
  const limits = new AgentLimits(db);
  const governor = new ResourceGovernor(db, limits);
  const capabilities = new CapabilityRegistry(new URL("../capabilities", import.meta.url).pathname);
  const noopPlanner = { plan: async () => ({ rationale: "test", tasks: [] }) };
  const noopExec = { execute: async () => ({ summary: "ok", artifacts: [], costUsd: 0, runtimeUsed: "test" }) };
  const noopVerify = { verify: async () => ({ id: "v", jobId: "j", taskId: "t", attempt: 1, passed: true, deterministicChecks: [], createdAt: new Date().toISOString() }) };
  const noopWorker = { createCheckpoint: async () => ({ checkpointId: "cp", mode: "local", durationMs: 1 }), restoreCheckpoint: async () => ({ restored: "cp", waitMs: 1 }) };
  const scheduler = new JobScheduler(db, capabilities, noopPlanner, noopExec, noopVerify, noopWorker, 2, undefined, governor);
  const triage = new TriageService(db, connectors, scheduler, governor, () => connectedRepos);
  return { db, connectors, limits, governor, scheduler, triage };
}

test("GitHub triage runs deterministically offline, caches unchanged issues, skips nightshift-triaged, and stages label writes by default", async () => {
  const { db, triage } = makeTriageHarness(["app"]);
  const nowMs = Date.parse("2026-12-31T20:00:00Z");
  const issues = [
    {
      number: 1,
      title: "Fix crash in retry loop",
      body: "## Problem\nIn `src/retry.ts`, loop throws on zero attempts.\n\n## Acceptance Criteria\n- Add unit test in tests/retry.test.ts and verify exit 0.",
      html_url: "https://github.com/acme/app/issues/1",
      updated_at: "2026-12-30T10:00:00Z",
      labels: [{ name: "bug" }],
    },
    {
      number: 2,
      title: "Already triaged item",
      body: "Already processed previously.",
      html_url: "https://github.com/acme/app/issues/2",
      updated_at: "2026-12-29T10:00:00Z",
      labels: [{ name: "bug" }, { name: "nightshift-triaged" }],
    },
    {
      number: 3,
      title: "Old unattended feature request",
      body: "Please support dark mode exports in `src/export.ts` with verification tests and expected output check.",
      html_url: "https://github.com/acme/app/issues/3",
      updated_at: "2026-10-01T10:00:00Z",
      labels: [{ name: "enhancement" }],
    },
    {
      number: 4,
      title: "Vague idea",
      body: "Make it better",
      html_url: "https://github.com/acme/app/issues/4",
      updated_at: "2026-12-31T10:00:00Z",
      labels: [{ name: "enhancement" }],
    },
    {
      number: 5,
      title: "Open pull request",
      body: "PR should be ignored",
      html_url: "https://github.com/acme/app/pull/5",
      updated_at: "2026-12-31T10:00:00Z",
      pull_request: { url: "https://api.github.com/repos/acme/app/pulls/5" },
    },
  ];

  // First scan: deterministic, no LLM required, 3 untriaged candidates (#1, #3, #4), #2 skipped as already triaged, #5 ignored as PR
  const s1 = await triage.startGitHubTriage({ repo: "acme/app", useLlm: false }, { issuesOverride: issues, nowMs });
  assert.equal(s1.llmUsed, false);
  assert.equal(s1.alreadyTriagedCount, 1);
  assert.equal(s1.cachedCount, 0);
  assert.equal(s1.autoApplyTriageLabels, false, "per-workspace auto-apply must be disabled by default");
  assert.deepEqual(
    s1.candidates.map((c) => c.externalId),
    ["1", "3", "4"],
  );
  assert.equal(s1.candidates[0].category, "bug");
  assert.equal(s1.candidates[1].isStale, true);
  assert.equal(s1.candidates[2].eligibility.clarity, "ambiguous");

  const qIds = s1.questions.map((q) => q.id);
  assert.deepEqual(qIds, ["focus", "stale", "ambiguous", "triaged_label"]);

  // Second scan with identical issues hits discovery cache (zero re-analysis)
  const s2 = await triage.startGitHubTriage({ repo: "acme/app", useLlm: false }, { issuesOverride: issues, nowMs });
  assert.equal(s2.cachedCount, 3, "unchanged issues must be served from discovery cache");

  // Apply triage: focus bugs, stage stale reply, defer ambiguous, stage triaged label (default)
  const applied = await triage.applyTriageSession(s2.id, {
    answers: {
      focus: ["cat:bug"],
      stale: ["stage_reply"],
      ambiguous: ["defer"],
      triaged_label: ["stage_label"],
    },
  });

  assert.equal(applied.queuedJobs.length, 1);
  assert.equal(applied.queuedJobs[0].issueNumber, "1");
  assert.equal(applied.queuedJobs[0].repository, "app", "auto-links to connected Local Runner repository");
  assert.equal(applied.autoAppliedLabels.length, 0, "labels are staged by default, not auto-applied");
  assert.equal(applied.deferredCount, 1, "ambiguous issue #4 deferred");

  // Both the triaged label for #1 AND the stale check-in reply for #3 must be staged for approval
  assert.equal(applied.stagedActions.length, 2);
  assert.ok(applied.stagedActions.some((a) => a.endpoint === "/repos/acme/app/issues/1/labels"));
  assert.ok(applied.stagedActions.some((a) => a.endpoint === "/repos/acme/app/issues/3/comments"));

  // Check job has externalRef attached and stays held in READY
  const job = db.getJob(applied.queuedJobs[0].id);
  assert.equal(job.status, "READY");
  assert.equal(job.externalRef.externalId, "1");
  assert.equal(job.externalRef.triagedLabel, "nightshift-triaged");
  db.close();
});

test("Per-workspace autoApplyTriageLabels applies ONLY the reversible triage label and still stages stale comments/closures", async () => {
  const { db, connectors, triage } = makeTriageHarness(["app"]);
  const calls = [];
  const origCall = connectors.callConnector.bind(connectors);
  connectors.callConnector = async (connector, method, endpoint, payload, grants) => {
    calls.push({ connector, method, endpoint, payload, grants });
    return origCall(connector, method, endpoint, payload, grants);
  };

  const nowMs = Date.parse("2026-12-31T20:00:00Z");
  const issues = [
    {
      number: 10,
      title: "Fix null pointer in parser",
      body: "In `src/parser.ts`, null input crashes. Acceptance criteria: handle null cleanly and add unit test.",
      html_url: "https://github.com/acme/app/issues/10",
      updated_at: "2026-12-31T10:00:00Z",
      labels: [{ name: "bug" }],
    },
    {
      number: 11,
      title: "Old stale ticket",
      body: "Untouched for months.",
      html_url: "https://github.com/acme/app/issues/11",
      updated_at: "2026-08-01T10:00:00Z",
      labels: [{ name: "enhancement" }],
    },
  ];

  const session = await triage.startGitHubTriage({ repo: "acme/app", useLlm: false }, { issuesOverride: issues, nowMs });
  const result = await triage.applyTriageSession(session.id, {
    answers: {
      focus: ["cat:bug"],
      stale: ["stage_close"],
      triaged_label: ["auto_label"],
    },
    autoApplyTriageLabels: true,
  });

  // Only the reversible label call executed directly; stale closure is STILL staged for approval!
  assert.equal(result.autoAppliedLabels.length, 1);
  assert.equal(result.autoAppliedLabels[0].label, "nightshift-triaged");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].endpoint, "/repos/acme/app/issues/10/labels");
  assert.deepEqual(calls[0].payload, { labels: ["nightshift-triaged"] });

  assert.equal(result.stagedActions.length, 1);
  assert.equal(result.stagedActions[0].endpoint, "/repos/acme/app/issues/11");
  db.close();
});

test("ResourceGovernor enforces default 20% daytime reserve, 5% checkpoint headroom, atomic concurrent reservations, morning cutoff, and quota resets", () => {
  const { db, limits, governor } = makeTriageHarness();

  // Default policy is 20% daytime reserve + 5% checkpoint headroom -> 75% usable
  const eff = computeEffectiveAllowance(100_000);
  assert.equal(eff.usableMax, 75_000);
  assert.equal(eff.daytimeReserveTokens, 20_000);
  assert.equal(eff.checkpointHeadroomTokens, 5_000);

  db.updateAgent("OpenCode", { allowance: { fiveHours: 100_000, week: 200_000 } });
  const t0 = Date.parse("2026-12-31T02:00:00Z");

  // Worker 1 reserves 40k (estimated), Worker 2 reserves 30k -> total 70k <= 75k usable -> allowed
  const r1 = governor.tryReserve({ jobId: "job_1", agent: "OpenCode", phase: "execution", estimatedTokens: 40_000 }, 0, t0);
  const r2 = governor.tryReserve({ jobId: "job_2", agent: "OpenCode", phase: "execution", estimatedTokens: 30_000 }, 0, t0);
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);

  // Worker 3 requests 10k -> 80k > 75k usable -> MUST BE BLOCKED without touching the 25% protected reserve!
  const r3 = governor.tryReserve({ jobId: "job_3", agent: "OpenCode", phase: "execution", estimatedTokens: 10_000 }, 0, t0);
  assert.equal(r3.allowed, false);
  assert.match(r3.reason, /usable allowance|reserve/);

  // Reconciling Worker 1 with smaller actual reported usage (15k) releases 25k headroom -> Worker 3 now fits!
  governor.reconcile(r1.reservation.id, {
    jobId: "job_1",
    agent: "OpenCode",
    provider: "OpenCode",
    phase: "execution",
    tokens: 15_000,
    costUsd: 0.12,
    source: "reported",
  });
  limits.record("run_1", "job_1", [{ agent: "OpenCode", tokens: 15_000, costUsd: 0.12 }], t0);

  const r3Retry = governor.tryReserve({ jobId: "job_3", agent: "OpenCode", phase: "execution", estimatedTokens: 10_000 }, 0, t0);
  assert.equal(r3Retry.allowed, true);

  // Interrupted job releases reservation immediately
  governor.releaseForJob("job_2", "RELEASED");
  assert.equal(governor.reservedTokensFor("OpenCode"), 10_000);

  // Morning cutoff (07:30 UTC) blocks starting new tasks at 08:00 UTC, allows at 02:00 UTC
  governor.updatePolicy({ morningCutoff: "07:30", timezoneOffsetMin: 0 });
  assert.equal(checkMorningCutoff(Date.parse("2026-12-31T08:00:00Z"), "07:30", 0).blocked, true);
  assert.equal(checkMorningCutoff(Date.parse("2026-12-31T02:00:00Z"), "07:30", 0).blocked, false);
  const blockedByCutoff = governor.tryReserve(
    { jobId: "job_4", agent: "OpenCode", phase: "execution", estimatedTokens: 1_000 },
    0,
    Date.parse("2026-12-31T08:00:00Z"),
  );
  assert.equal(blockedByCutoff.allowed, false);
  assert.match(blockedByCutoff.reason, /Morning cutoff/);

  // Provider reset time (`limitedUntil`) blocks until reset, then clears automatically after reset
  governor.updatePolicy({ morningCutoff: "" });
  const resetAt = new Date(t0 + 2 * 60 * 60 * 1000).toISOString();
  limits.record("run_lim", "job_3", [{ agent: "OpenCode", tokens: 5_000, costUsd: 0, stopped: "limit", resetsAt: resetAt }], t0);
  assert.equal(limits.paused("OpenCode", 0, t0 + 60_000)?.why, "limit");
  assert.equal(limits.paused("OpenCode", 0, Date.parse(resetAt) + 1_000), undefined);

  // Per-provider reserve cap blocks discovery/planning overspend without touching reserve
  governor.updateProviderReserve("openrouter", { maxShiftCostUsd: 1.0, daytimeReservePct: 20, gracefulHeadroomPct: 5 });
  governor.recordPhaseUsage({ provider: "openrouter", phase: "discovery", tokens: 2_000, costUsd: 0.70, source: "reported" });
  assert.equal(governor.canSpendProvider("openrouter", 0.10, t0).allowed, false, "$0.70 + $0.10 > $0.75 usable");
  assert.equal(governor.canSpendProvider("openrouter", 0.04, t0).allowed, true, "$0.70 + $0.04 <= $0.75 usable");

  // Summary distinguishes reported vs estimated and includes external visibility caveat
  const summary = governor.summary(["OpenCode"], () => 0, t0);
  assert.equal(summary.phaseUsage24h.discovery.reportedTokens, 2_000);
  assert.match(summary.visibilityNotice, /cannot observe daytime subscription usage/);
  db.close();
});

test("Reversible GitHub triage labels count as easy to undo, while comments and closures remain needs_you", () => {
  const labelAction = {
    connector: "github",
    method: "POST",
    endpoint: "/repos/acme/app/issues/6/labels",
    payloadPreview: { labels: ["nightshift-triaged"] },
    status: "PENDING_APPROVAL",
  };
  const commentAction = {
    connector: "github",
    method: "POST",
    endpoint: "/repos/acme/app/issues/6/comments",
    payloadPreview: { body: "Checking in" },
    status: "PENDING_APPROVAL",
  };
  assert.equal(isEasyToUndo(labelAction), true);
  assert.equal(isEasyToUndo(commentAction), false);

  const completed = { status: "COMPLETED", choices: [] };
  assert.equal(boardColumn(completed, [labelAction]), "done");
  assert.equal(boardColumn(completed, [commentAction]), "needs_you");
});

test("Scoped cross-agent memory isolates workspaces, shares user-wide memories, supports promote/edit/delete", () => {
  const { db } = makeTriageHarness();
  const now = new Date().toISOString();

  db.insertMemory({
    id: "mem_a",
    namespace: "fruit-slice",
    title: "Godot smoke test command",
    content: "Always run godot --headless --path . --script res://scripts/tests/smoke_test.gd",
    sourceJobId: "job_1",
    tags: ["godot", "tests"],
    scope: "workspace",
    workspace: "acme/fruit-slice",
    category: "convention",
    sourceAgent: "OpenCode",
    confidence: 0.9,
    createdAt: now,
  });
  db.insertMemory({
    id: "mem_b",
    namespace: "other-app",
    title: "Other repo pytest rule",
    content: "Run pytest -q on other-app",
    sourceJobId: "job_2",
    tags: ["pytest"],
    scope: "workspace",
    workspace: "acme/other-app",
    category: "convention",
    sourceAgent: "Claude Code",
    confidence: 0.9,
    createdAt: now,
  });
  db.insertMemory({
    id: "mem_u",
    namespace: "user",
    title: "Keep diffs minimal",
    content: "Prefer small focused diffs without unrelated reformatting.",
    sourceJobId: "manual",
    tags: ["style"],
    scope: "user",
    category: "preference",
    sourceAgent: "You",
    confidence: 1.0,
    createdAt: now,
  });

  // Searching inside fruit-slice returns fruit-slice + user-wide, NOT other-app
  const fruitHits = db.searchMemories("godot pytest diffs", 10, { workspace: "fruit-slice" });
  assert.ok(fruitHits.some((m) => m.id === "mem_a"));
  assert.ok(fruitHits.some((m) => m.id === "mem_u"));
  assert.ok(!fruitHits.some((m) => m.id === "mem_b"), "must not leak another workspace's memory");

  // Promote & edit refreshes FTS index
  const updated = db.updateMemory("mem_a", { scope: "user", content: "Updated smoke test guideline for all Godot repos" });
  assert.equal(updated.scope, "user");
  const afterEdit = db.searchMemories("guideline", 10, { workspace: "other-app" });
  assert.ok(afterEdit.some((m) => m.id === "mem_a"), "promoted user memory becomes visible across workspaces");

  // Delete removes from both table and FTS
  assert.equal(db.deleteMemory("mem_a"), true);
  assert.equal(db.getMemory("mem_a"), null);
  assert.ok(!db.searchMemories("guideline", 10).some((m) => m.id === "mem_a"));
  db.close();
});
