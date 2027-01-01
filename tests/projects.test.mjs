import assert from "node:assert/strict";
import test from "node:test";
import { createApiApp } from "../apps/ctrl/dist/api.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";
import { PolicyAndBriefingService } from "../apps/ctrl/dist/policy.js";

function fixture(callConnector) {
  const db = new NightshiftDB(":memory:");
  const scheduler = new JobScheduler(db, { list: () => [], get: () => undefined }, {}, {}, {}, {});
  const connectors = { callConnector };
  const policy = new PolicyAndBriefingService(db, connectors);
  const app = createApiApp({ db, scheduler, config: { publicView: true, password: "test" }, connectors, policy });
  const call = (path, method = "GET", data) => app.request(path, {
    method, headers: { authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify(data),
  });
  return { db, scheduler, app, call };
}

test("repo picker requires auth, uses a narrow grant and exposes only metadata", async () => {
  const path = "/api/github/repos";
  const { app, call } = fixture(async (...args) => {
    assert.deepEqual(args, ["github", "GET", "/user/repos?sort=updated&per_page=100&page=1", undefined,
      [{ connector: "github", allowedEndpoints: ["GET /user/repos*"], blockedEndpoints: [] }]]);
    return { ok: true, data: [{ full_name: "acme/app", name: "app", private: true, open_issues_count: 2, updated_at: "today", extra: 1 }] };
  });
  assert.equal((await app.request(path)).status, 401);
  assert.deepEqual(await (await call(path)).json(), { repos: [{ fullName: "acme/app", name: "app", private: true, openIssuesCount: 2, updatedAt: "today" }] });
  const simulated = fixture(async () => ({ mode: "simulated" }));
  assert.deepEqual(await (await simulated.call(path)).json(), { repos: [], simulated: true });
});

test("repo picker reads every page", async () => {
  const pages = [];
  const { call } = fixture(async (_c, _m, endpoint) => {
    const page = Number(new URL(endpoint, "http://x").searchParams.get("page"));
    pages.push(page);
    return { ok: true, data: Array.from({ length: page < 3 ? 100 : 7 }, (_, i) => ({ full_name: `acme/r${page}-${i}` })) };
  });
  const { repos } = await (await call("/api/github/repos")).json();
  assert.equal(new Set(repos.map((r) => r.fullName)).size, 207);
  assert.deepEqual(pages, [1, 2, 3]);
});

test("a partial settings change keeps the other settings", async () => {
  const { db, call } = fixture();
  const put = async (path, data, method = "PUT") => {
    const res = await call(path, method, data);
    assert.equal(res.status, 200);
    return res.json();
  };
  const night = { daytimeReservePct: 35, gracefulHeadroomPct: 9, morningCutoff: "07:15", maxShiftCostUsd: 3 };
  await put("/api/governance/policy", night);
  const { policy } = await put("/api/governance/policy", { timezoneOffsetMin: 330 });
  assert.deepEqual(policy, { ...night, timezoneOffsetMin: 330 });
  await put("/api/governance/providers/openrouter", { daytimeReservePct: 50 });
  const provider = await put("/api/governance/providers/openrouter", { maxShiftCostUsd: 2 });
  assert.equal(provider.policy.daytimeReservePct, 50);
  assert.equal(provider.policy.gracefulHeadroomPct, 9);

  const labels = { autoApplyTriageLabels: true, triagedLabel: "seen", staleDays: 10 };
  db.upsertWorkspace({ id: "ws", provider: "github", slug: "acme/app", policy: labels, createdAt: "", updatedAt: "" });
  const { workspace } = await put("/api/workspaces/ws/policy", { repositoryName: "app" }, "PATCH");
  assert.equal(workspace.repositoryName, "app");
  assert.deepEqual(workspace.policy, labels);
});

test("workspace unlink and deletion preserve job history", async () => {
  const { db, scheduler, call, app } = fixture();
  const { job } = scheduler.createAndDispatchJob({ title: "Work", objective: "Test objective", hold: true });
  db.upsertWorkspace({ id: "ws", provider: "github", slug: "acme/app", repositoryName: "app", policy: {}, createdAt: "", updatedAt: "" });
  const path = "/api/workspaces/ws";
  assert.equal((await app.request(path, { method: "DELETE" })).status, 401);
  assert.equal((await call(path + "/policy", "PATCH", { repositoryName: null })).status, 200);
  assert.equal(db.getWorkspace("ws").repositoryName, undefined);
  assert.equal((await call(path, "DELETE")).status, 200);
  assert.equal((await call(path, "DELETE")).status, 404);
  assert.equal(db.getWorkspace("ws"), null);
  assert.equal(db.getJob(job.id).title, job.title);
});

test("batch approval rechecks policy and sends only selected pending reversible labels", async () => {
  const calls = [];
  const { db, scheduler, call, app } = fixture(async (...args) => {
    calls.push(args);
    return { ok: !args[2].includes("/2/"), status: 200, mode: "direct_token", data: {} };
  });
  const { job } = scheduler.createAndDispatchJob({ title: "Label issues", objective: "Review issues", hold: true });
  const stage = (id, suffix, payloadPreview, method = "POST") => db.insertStagedAction({
    id, jobId: job.id, taskId: "t", title: id, description: "", connector: "github", method,
    endpoint: "/repos/acme/app/" + suffix, payloadPreview, status: "PENDING_APPROVAL", createdAt: "",
  });
  const label = { labels: ["nightshift-triaged"] };
  stage("label", "issues/1/labels", label);
  stage("blocked", "issues/2/labels", label);
  stage("later", "issues/3/labels", label);
  stage("draft", "pulls", { draft: true });
  stage("comment", "issues/1/comments", { body: "Hello" });
  stage("close", "issues/1", { state: "closed" }, "PATCH");
  stage("mixed", "issues/1/labels", { ...label, state: "closed" });
  const route = "/api/briefing/approve-labels";
  assert.equal((await app.request(route, { method: "POST" })).status, 401);
  const briefing = await (await call("/api/briefing")).json();
  assert.equal(briefing.pendingActions.filter((a) => a.reversibleLabel).length, 3);
  const ids = ["label", "label", "blocked", "draft", "comment", "close", "mixed"];
  const response = await (await call(route, "POST", { ids })).json();
  assert.deepEqual(response.results.map((r) => r.status), ["APPROVED_EXECUTED", "FAILED", "SKIPPED", "SKIPPED", "SKIPPED", "SKIPPED"]);
  await call(route, "POST", { ids });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["github", "POST", "/repos/acme/app/issues/1/labels", label, job.allowedConnectors]);
  for (const id of ["later", "draft", "comment", "close", "mixed"]) assert.equal(db.getStagedAction(id).status, "PENDING_APPROVAL");
});

test("full issue reader requires authentication, uses the job grant and leaves the saved excerpt intact", async () => {
  const body = "## Details\n" + "a".repeat(700);
  const calls = [];
  const { db, scheduler, app, call } = fixture(async (...args) => {
    calls.push(args);
    return { ok: true, mode: "sprite_gateway", data: { body, extra: "ignored" } };
  });
  const { job } = scheduler.createAndDispatchJob({
    title: "Read issue", objective: "Saved excerpt", hold: true,
    externalRef: { provider: "github", workspace: "acme/app", externalId: "17" },
    allowedConnectors: [{ connector: "github", allowedEndpoints: ["GET /repos/acme/app/issues*"], blockedEndpoints: [] }],
  });
  const route = "/api/github/issues/" + job.id;
  assert.equal((await app.request(route)).status, 401);
  assert.equal((await call("/api/github/issues/missing")).status, 404);
  const result = await call(route);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { body });
  assert.deepEqual(calls, [["github", "GET", "/repos/acme/app/issues/17", undefined, job.allowedConnectors]]);
  assert.equal(db.getJob(job.id).objective, "Saved excerpt");
});
