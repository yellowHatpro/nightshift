import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CreateJobInputSchema, type JobEvent } from "@nightshift/core";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { CapabilityRegistry } from "./capabilities.js";
import type { NightshiftConfig } from "./config.js";
import type { ConnectorGateway } from "./connectors/index.js";
import type { NightshiftDB } from "./db.js";
import type { PolicyAndBriefingService } from "./policy.js";
import type { JobScheduler } from "./scheduler.js";
import { isRunningOnSprite } from "./sprite-task.js";
import type { WorkerClient } from "./worker-client.js";

export interface ApiDeps {
  config: NightshiftConfig;
  db: NightshiftDB;
  capabilities: CapabilityRegistry;
  connectors: ConnectorGateway;
  scheduler: JobScheduler;
  policy: PolicyAndBriefingService;
  worker: WorkerClient;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function createApiApp(deps: ApiDeps): Hono {
  const { config, db, capabilities, connectors, scheduler, policy, worker } = deps;
  const app = new Hono();

  // Lightweight auth gate for mutating endpoints when publicDemo is false (or when password header is enforced)
  const requireWriteAuth = (authHeader?: string): boolean => {
    if (config.publicDemo) return true;
    const token = (authHeader ?? "").replace(/^Bearer\s+/i, "").trim();
    const a = Buffer.from(token);
    const b = Buffer.from(config.password);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  app.get("/api/health", async (c) => {
    let workerHealth: unknown = { ok: false, error: "unreachable" };
    try {
      workerHealth = await worker.health();
    } catch (err) {
      workerHealth = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return c.json({
      ok: true,
      service: "nightshift-ctrl",
      onSprite: isRunningOnSprite(),
      publicDemo: config.publicDemo,
      worker: workerHealth,
      connectors: connectors.statusSummary(),
      capabilitiesCount: capabilities.list().length,
    });
  });

  app.get("/api/capabilities", (c) => c.json({ capabilities: capabilities.list() }));

  app.get("/api/briefing", (c) => c.json(policy.buildMorningBriefing()));

  app.get("/api/jobs", (c) => {
    const jobs = db.listJobs(50);
    return c.json({ jobs });
  });

  app.get("/api/jobs/:id", (c) => {
    const id = c.req.param("id");
    const job = db.getJob(id);
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({
      job,
      tasks: db.listTasksForJob(id),
      artifacts: db.listArtifactsForJob(id),
      stagedActions: db.listStagedActions(id),
      verifications: db.listVerificationsForJob(id),
      events: db.listEventsForJob(id, 300),
    });
  });

  app.post("/api/jobs", async (c) => {
    if (!requireWriteAuth(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const raw = await c.req.json();
    const parsed = CreateJobInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid job payload", details: parsed.error.flatten() }, 400);
    }
    const { job } = scheduler.createAndDispatchJob(parsed.data, false);
    return c.json({ job }, 201);
  });

  app.post("/api/jobs/:id/approve-plan", async (c) => {
    if (!requireWriteAuth(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const id = c.req.param("id");
    try {
      void scheduler.approvePlanAndResume(id);
      return c.json({ ok: true, jobId: id });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/jobs/:id/cancel", (c) => {
    if (!requireWriteAuth(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const job = scheduler.cancelJob(c.req.param("id"));
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({ job });
  });

  app.get("/api/jobs/:id/stream", (c) => {
    const jobId = c.req.param("id");
    return streamSSE(c, async (stream) => {
      const existing = db.listEventsForJob(jobId, 200);
      for (const ev of existing) {
        await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
      }

      const handler = (ev: JobEvent) => {
        void stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
      };
      db.events.on(`job:${jobId}`, handler);

      const keepAlive = setInterval(() => {
        void stream.writeSSE({ event: "ping", data: "{}" });
      }, 15_000);

      stream.onAbort(() => {
        clearInterval(keepAlive);
        db.events.off(`job:${jobId}`, handler);
      });

      // Keep open until client disconnects
      await new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
      });
    });
  });

  app.post("/api/staged-actions/:id/:decision", async (c) => {
    if (!requireWriteAuth(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const id = c.req.param("id");
    const decision = c.req.param("decision");
    if (decision !== "approve" && decision !== "reject") {
      return c.json({ error: "Decision must be approve or reject" }, 400);
    }
    try {
      const out = await policy.decideStagedAction(id, decision);
      return c.json(out);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/memories", (c) => {
    const q = c.req.query("q") ?? "";
    const memories = q ? db.searchMemories(q, 20) : db.listMemories(30);
    return c.json({ memories });
  });

  app.get("/api/schedules", (c) => c.json({ schedules: db.listSchedules() }));

  app.post("/api/schedules", async (c) => {
    if (!requireWriteAuth(c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const body = (await c.req.json()) as {
      name: string;
      cronExpr: string;
      jobTemplate: unknown;
    };
    const parsedTemplate = CreateJobInputSchema.safeParse(body.jobTemplate);
    if (!body.name || !body.cronExpr || !parsedTemplate.success) {
      return c.json({ error: "name, cronExpr, and valid jobTemplate are required" }, 400);
    }
    const schedule = {
      id: `sched_${crypto.randomBytes(4).toString("hex")}`,
      name: body.name,
      cronExpr: body.cronExpr,
      jobTemplate: parsedTemplate.data,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    db.insertSchedule(schedule);
    return c.json({ schedule }, 201);
  });

  // Event-triggered webhook (e.g. GitHub Issue labeled "nightshift")
  app.post("/api/webhooks/github", async (c) => {
    const secret = c.req.header("x-nightshift-webhook-secret") ?? "";
    if (config.webhookSecret && secret !== config.webhookSecret) {
      return c.json({ error: "Invalid webhook secret" }, 401);
    }
    const payload = (await c.req.json()) as {
      action?: string;
      issue?: { number?: number; title?: string; body?: string; html_url?: string };
      repository?: { full_name?: string };
    };
    const title = payload.issue?.title ?? "GitHub Webhook Engineering Task";
    const { job } = scheduler.createAndDispatchJob({
      title: `GitHub #${payload.issue?.number ?? "event"}: ${title}`,
      objective: `${payload.issue?.body ?? title}\nRepository: ${payload.repository?.full_name ?? "unknown"}`,
      domainHint: "engineering",
      trigger: { type: "webhook", webhookSource: "github" },
    });
    return c.json({ accepted: true, jobId: job.id }, 202);
  });

  // Safe interactive security & policy drill for Hack-mas judges (no login required, never calls live APIs)
  app.post("/api/drill/security", async (c) => {
    const workerDrill = await worker.runSecurityDrill();
    // Prove connector policy hard-blocks unauthorized merge & admin endpoints even on ctrl
    const blockedMerge = connectors.checkPolicy("github", "/repos/acme/app/pulls/42/merge", [
      {
        connector: "github",
        allowedEndpoints: ["/repos/acme/app/pulls"],
        blockedEndpoints: ["/repos/*/pulls/*/merge", "/admin/*"],
      },
    ]);
    const allowedDraftPr = connectors.checkPolicy("github", "/repos/acme/app/pulls", [
      {
        connector: "github",
        allowedEndpoints: ["/repos/acme/app/pulls"],
        blockedEndpoints: ["/repos/*/pulls/*/merge", "/admin/*"],
      },
    ]);
    return c.json({
      ok: true,
      workerDrill,
      connectorPolicyDrill: {
        draftPrAllowed: allowedDraftPr,
        mergeBlocked: blockedMerge,
      },
    });
  });

  // One-click Nightshift Demo Batch: queues all 3 distinct workflows sequentially/concurrently!
  app.post("/api/demo/run-nightshift-batch", async (c) => {
    const research = scheduler.createAndDispatchJob({
      title: "Cloud Agent Sandbox Competitive Brief",
      objective:
        "Research the top 5 cloud agent sandbox platforms in 2026 (Fly.io Sprites, E2B, Modal, Daytona, Devin/Codex Cloud), compare isolation, checkpoints, and pricing, and deliver a cited executive brief.",
      domainHint: "research",
      constraints: { maxBudgetUsd: 1.0, maxDurationSec: 300, maxTasks: 5, approvalMode: "stage_for_briefing" },
    });

    const engineering = scheduler.createAndDispatchJob({
      title: "Fix Retry Backoff Exhaustion Bug (#12)",
      objective:
        "Reproduce the off-by-one retry backoff bug in src/retry.mjs, fix exponential backoff and error propagation, pass all unit tests, and stage a Draft PR.",
      domainHint: "engineering",
      simulateFailureOnce: true,
      constraints: { maxBudgetUsd: 1.5, maxDurationSec: 300, maxTasks: 5, approvalMode: "stage_for_briefing" },
    });

    // Wait briefly for research + engineering to seed Shared Memory before dispatching Content job
    void Promise.allSettled([research.donePromise, engineering.donePromise]).then(() => {
      scheduler.createAndDispatchJob({
        title: "Nightshift Multi-Channel Launch Pack",
        objective:
          "Using verified findings from our Shared Memory (research brief and engineering changelog), write a launch blog post, a 5-post X/Bluesky thread (<280 chars each), and stage a Slack announcement.",
        domainHint: "content",
        constraints: { maxBudgetUsd: 1.0, maxDurationSec: 300, maxTasks: 5, approvalMode: "stage_for_briefing" },
      });
    });

    return c.json(
      {
        queued: [research.job.id, engineering.job.id],
        note: "Research & Engineering queued immediately; Content job will automatically follow once they populate Shared Memory.",
      },
      202,
    );
  });

  // Serve built Web UI static assets (SPA fallback)
  app.get("*", (c) => {
    if (!fs.existsSync(config.webDistDir)) {
      return c.text("Nightshift API is running. Build apps/web (`npm run build`) to serve the UI.", 200);
    }
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const candidate = path.resolve(config.webDistDir, `.${reqPath}`);
    const safeFile =
      candidate.startsWith(config.webDistDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(config.webDistDir, "index.html");
    const ext = path.extname(safeFile);
    return new Response(fs.readFileSync(safeFile), {
      headers: { "Content-Type": MIME[ext] ?? "application/octet-stream" },
    });
  });

  return app;
}
