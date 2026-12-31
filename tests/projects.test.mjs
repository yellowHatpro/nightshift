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
    assert.deepEqual(args, ["github", "GET", "/user/repos?sort=updated&per_page=30", undefined,
      [{ connector: "github", allowedEndpoints: ["GET /user/repos*"], blockedEndpoints: [] }]]);
    return { ok: true, data: [{ full_name: "acme/app", name: "app", private: true, open_issues_count: 2, updated_at: "today", extra: 1 }] };
  });
  assert.equal((await app.request(path)).status, 401);
  assert.deepEqual(await (await call(path)).json(), { repos: [{ fullName: "acme/app", name: "app", private: true, openIssuesCount: 2, updatedAt: "today" }] });
  const simulated = fixture(async () => ({ mode: "simulated" }));
  assert.deepEqual(await (await simulated.call(path)).json(), { repos: [], simulated: true });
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
