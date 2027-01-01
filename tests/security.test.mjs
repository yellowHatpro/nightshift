import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createApiApp } from "../apps/ctrl/dist/api.js";
import { NightshiftDB } from "../apps/ctrl/dist/db.js";
import { checkLink, isPublicAddress } from "../apps/ctrl/dist/link-check.js";
import { PolicyAndBriefingService } from "../apps/ctrl/dist/policy.js";
import { JobScheduler } from "../apps/ctrl/dist/scheduler.js";
import { TaskVerifier } from "../apps/ctrl/dist/verifier.js";
import { ConnectorGateway } from "../apps/ctrl/dist/connectors/index.js";

const later = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scheduler with no agent, for tests that only add jobs. */
function setup(webhookSecret = "") {
  const db = new NightshiftDB(":memory:");
  const scheduler = new JobScheduler(db, { list: () => [], get: () => undefined }, {}, {}, {}, {});
  const app = createApiApp({
    broker: { repositories: () => [], onGitHub: () => [], agents: () => [] },
      repositoryJobs: { whyWaits: () => undefined },
    config: { password: "a-long-test-password", publicDemo: false, publicView: false, webhookSecret, webDistDir: "/nope", maxParallel: 1 },
    db,
    scheduler,
    connectors: { statusSummary: () => [] },
  });
  return { db, scheduler, app };
}

test("two fast approvals send an action one time only", async () => {
  const { db, scheduler } = setup();
  const { job } = scheduler.createAndDispatchJob({ title: "Work", objective: "Test objective", hold: true });
  const add = (id) =>
    db.insertStagedAction({ id, jobId: job.id, taskId: "t", title: "PR", description: "", connector: "github", method: "POST", endpoint: "/repos/acme/app/pulls", payloadPreview: {}, status: "PENDING_APPROVAL", createdAt: "" });
  let calls = 0;
  const policy = new PolicyAndBriefingService(db, {
    callConnector: async () => {
      calls += 1;
      await later(20);
      if (calls > 1) throw new Error("connection lost");
      return { ok: true, status: 201, mode: "direct_token", data: {}, policyReason: "" };
    },
  });
  add("a");
  const results = await Promise.allSettled([policy.decideStagedAction("a", "approve"), policy.decideStagedAction("a", "approve")]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(calls, 1);
  assert.equal(db.getStagedAction("a").status, "APPROVED_EXECUTED");

  // Without an answer, the action can be complete, so it does not wait for approval again.
  add("b");
  const { action } = await policy.decideStagedAction("b", "approve");
  assert.equal(action.status, "FAILED");
  assert.match(action.executionResult, /before you try again/);
});

test("the GitHub webhook needs a signature, and its tasks wait for the user", async () => {
  const { db, app } = setup("webhook-secret");
  const event = (label) =>
    JSON.stringify({
      action: "labeled",
      label: { name: label },
      issue: { number: 7, title: "Broken link", body: "Fix it", html_url: "https://github.com/acme/app/issues/7" },
      repository: { full_name: "acme/app" },
    });
  const send = (body, secret) =>
    app.request("http://127.0.0.1/api/webhooks/github", {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}` },
      body,
    });
  assert.equal((await send(event("nightshift"), "wrong")).status, 401);
  assert.deepEqual(await (await send(event("bug"), "webhook-secret")).json(), { accepted: false });
  assert.deepEqual(await (await send(JSON.stringify({ zen: "ping" }), "webhook-secret")).json(), { accepted: false });
  assert.equal((await send(event("nightshift"), "webhook-secret")).status, 202);
  // GitHub can send the same event again.
  assert.deepEqual(await (await send(event("nightshift"), "webhook-secret")).json(), { accepted: false });
  const jobs = db.listJobs(10);
  assert.deepEqual(jobs.map((j) => [j.status, j.title]), [["READY", "#7 Broken link"]]);
});

test("the link check never reaches a private address", async () => {
  const blocked = ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::ffff:127.0.0.1", "fd00::1", "fe80::1", "2002:7f00:1::", "2001::1"];
  for (const address of blocked) assert.equal(isPublicAddress(address), false, address);
  for (const address of ["1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"]) assert.equal(isPublicAddress(address), true, address);
  for (const link of ["https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://2130706433/"]) {
    assert.deepEqual(await checkLink(link), { ok: false, status: "not a public address" }, link);
  }
  assert.equal((await checkLink("http://example.com/")).status, "not HTTPS");
});

test("a broken link or a missing review does not pass", async () => {
  const worker = { readFile: async () => ({ content: "See https://example.com/a", bytes: 25 }) };
  const task = { id: "t", title: "Step", verifiers: [{ type: "http_urls_ok", name: "links", artifactPath: "a.md", minUrls: 1 }] };
  const job = { id: "j", objective: "", acceptanceCriteria: [], allowedConnectors: [] };
  const live = { statusSummary: () => [{ connector: "openrouter", mode: "direct_token" }] };
  const verify = (connectors, ok, verifiers = task.verifiers) =>
    new TaskVerifier(worker, connectors, async () => ({ ok, status: ok ? 200 : 404 })).verify(job, { ...task, verifiers }, 1, []);
  assert.equal((await verify(live, true)).passed, true);
  assert.equal((await verify(live, false)).passed, false);

  const review = [{ type: "critic_review", name: "review", minScore: 80 }];
  const answer = (content) => ({ ...live, chatCompletion: async () => ({ content, model: "m", mode: "direct_token" }) });
  assert.equal((await verify(answer('{"score": 90, "verdict": "PASS"}'), true, review)).passed, true);
  assert.equal((await verify(answer("Looks good to me"), true, review)).passed, false);
  assert.equal((await verify({ ...live, chatCompletion: async () => { throw new Error("offline"); } }, true, review)).passed, false);
});

test("the AI connector works with a service that has a subscription", async (t) => {
  const seen = [];
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  let usage = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
  globalThis.fetch = async (url, init) => {
    seen.push({ url, headers: init.headers, model: JSON.parse(init.body).model });
    return Response.json({ choices: [{ message: { content: "ok" } }], usage });
  };
  const ask = (cfg, options = {}) =>
    new ConnectorGateway({ aiGatewayUrl: "", openrouterApiKey: "", aiModel: "", ...cfg }).chatCompletion([], { grants: [{ connector: "openrouter", allowedEndpoints: ["POST /chat/*"], blockedEndpoints: [] }], ...options });

  const go = await ask({ aiGatewayUrl: "http://sprite.internal/v1/gateway/custom/abc", aiModel: "kimi-k3" }, { model: "anthropic/claude-sonnet-4", session: "job-1" });
  // The model of the user comes first, and a subscription has no price for each answer.
  assert.deepEqual([go.model, seen[0].model, go.estimatedCostUsd], ["kimi-k3", "kimi-k3", 0]);
  assert.equal(seen[0].url, "http://sprite.internal/v1/gateway/custom/abc/chat/completions");
  assert.equal(seen[0].headers["x-opencode-session"], "job-1");
  assert.match(seen[0].headers["User-Agent"], /^nightshift/);
  assert.equal(seen[0].headers.Authorization, undefined);

  const router = { aiGatewayUrl: "http://sprite.internal/v1/gateway/openrouter/abc" };
  const paid = await ask(router);
  assert.deepEqual([paid.model, paid.estimatedCostUsd], ["anthropic/claude-sonnet-4", 0.018]);
  assert.equal((await ask({ ...router, aiModel: "glm:free" })).estimatedCostUsd, 0);
  usage = { ...usage, cost: 0.5 };
  assert.equal((await ask(router)).estimatedCostUsd, 0.5);
});
