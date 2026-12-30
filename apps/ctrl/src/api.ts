import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BOARD_COLUMNS, CreateJobInputSchema, PrioritySchema, RunResultSchema, RunnerPollSchema, jobBranch, type JobEvent } from "@nightshift/core";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { buildBoard } from "./board.js";
import type { CapabilityRegistry } from "./capabilities.js";
import type { NightshiftConfig } from "./config.js";
import type { ConnectorGateway } from "./connectors/index.js";
import type { NightshiftDB } from "./db.js";
import type { PolicyAndBriefingService } from "./policy.js";
import type { RunnerBroker } from "./runner-broker.js";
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
  broker: RunnerBroker;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

export function createApiApp(deps: ApiDeps): Hono {
  const { config, db, capabilities, connectors, scheduler, policy, worker, broker } = deps;
  const app = new Hono();

  const sameSecret = (given: string, expected: string): boolean => {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return expected.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const isLoopbackOrigin = (origin: string): boolean => {
    try {
      return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);
    } catch {
      return false;
    }
  };

  // One gate for every API route, so a new route is protected by default.
  app.use("/api/*", async (c, next) => {
    const isRead = c.req.method === "GET" || c.req.method === "HEAD";

    // The webhook has its own secret, and the liveness route gives no data.
    if (c.req.path === "/api/webhooks/github" || c.req.path === "/api/live") return next();

    // Stop other websites from sending requests through the user's browser.
    const origin = c.req.header("origin");
    if (!isRead && origin) {
      const sameHost = URL.canParse(origin) && new URL(origin).host === c.req.header("host");
      if (!sameHost && !(config.publicDemo && isLoopbackOrigin(origin))) {
        return c.json({ error: "Requests from another website are not allowed" }, 403);
      }
    }
    // Without a password, accept only loopback host names. This stops DNS rebinding.
    const open = isRead ? config.publicView : config.publicDemo;
    if (open && config.publicDemo && !isLoopbackOrigin(`http://${c.req.header("host") ?? ""}`)) {
      return c.json({ error: "Open this address with 127.0.0.1 or localhost" }, 403);
    }

    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (open || sameSecret(token, config.password)) return next();
    return c.json({ error: "Enter the Nightshift password to continue" }, 401);
  });

  app.onError((err, c) => {
    if (err instanceof SyntaxError) return c.json({ error: "The request is not valid JSON" }, 400);
    console.error("[nightshift-ctrl]", err);
    return c.json({ error: "Nightshift could not complete the request" }, 500);
  });

  app.get("/api/live", (c) => c.json({ ok: true }));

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

  app.get("/api/board", (c) => {
    const model = connectors.statusSummary().find((x) => x.connector === "openrouter");
    const board = buildBoard(db, broker.repositories());
    // Without a model, only the tasks in a repository do real work. The others write prepared sample content.
    const sampleMode = model?.mode === "simulated";
    return c.json({
      ...board,
      cards: board.cards.map((card) => ({ ...card, sample: sampleMode && !card.repository })),
      repositories: broker.repositories(),
      maxParallel: config.maxParallel,
    });
  });

  // Tells the board that something changed. The browser then reads /api/board.
  // An open connection keeps a Sprite awake, so the browser closes it when the page is hidden.
  app.get("/api/board/stream", (c) =>
    streamSSE(c, async (stream) => {
      let pending: NodeJS.Timeout | undefined;
      const notify = () => {
        pending ??= setTimeout(() => {
          pending = undefined;
          void stream.writeSSE({ event: "change", data: "{}" });
        }, 200);
      };
      const keepAlive = setInterval(() => void stream.writeSSE({ event: "ping", data: "{}" }), 15_000);
      db.events.on("change", notify);
      await stream.writeSSE({ event: "change", data: "{}" });
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      db.events.off("change", notify);
      clearInterval(keepAlive);
      clearTimeout(pending);
    }),
  );

  // The Local Runner calls out to these routes, so the user's computer opens no port.
  app.post("/api/runner/poll", async (c) => {
    const poll = RunnerPollSchema.safeParse(await c.req.json());
    if (!poll.success) return c.json({ error: "Invalid runner message", details: poll.error.flatten() }, 400);
    return c.json(broker.poll(poll.data));
  });

  app.post("/api/runner/runs/:id/result", async (c) => {
    const result = RunResultSchema.safeParse(await c.req.json());
    if (!result.success) return c.json({ error: "Invalid run result", details: result.error.flatten() }, 400);
    if (!broker.finish(c.req.param("id"), result.data)) return c.json({ error: "This run is not active" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/night/start", (c) => {
    const started = scheduler.startNight();
    if (started.length === 0) return c.json({ error: "Add a task before you start the night" }, 409);
    return c.json({ started: started.map((j) => j.id) });
  });

  // Adds open GitHub issues to the board through the GitHub connector.
  app.post("/api/import/github", async (c) => {
    const { repo } = (await c.req.json()) as { repo?: unknown };
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      return c.json({ error: "Enter the repository as owner/name" }, 400);
    }
    const res = await connectors.callConnector("github", "GET", `/repos/${repo}/issues?state=open&per_page=30`, undefined, [
      { connector: "github", allowedEndpoints: ["/repos/*/issues"], blockedEndpoints: [] },
    ]);
    if (res.mode === "simulated") {
      return c.json({ error: "Set up the GitHub connector first. See the README." }, 409);
    }
    if (!res.ok || !Array.isArray(res.data)) {
      return c.json({ error: `GitHub did not return the issues (status ${res.status})` }, 502);
    }
    const known = new Set(db.listJobs(500).map((j) => j.context));
    const issues = (
      res.data as Array<{ number: number; title: string; body?: string | null; html_url: string; pull_request?: unknown }>
    ).filter((i) => !i.pull_request && !known.has(i.html_url));
    for (const issue of issues) {
      scheduler.createAndDispatchJob({
        title: `#${issue.number} ${issue.title}`.slice(0, 140),
        objective: `Fix this issue in ${repo}.\n\n${issue.title}\n\n${issue.body ?? ""}`.slice(0, 8000),
        context: issue.html_url,
        domainHint: "engineering",
        source: "GitHub",
        hold: true,
      });
    }
    return c.json({ added: issues.length });
  });

  app.patch("/api/jobs/:id", async (c) => {
    const job = db.getJob(c.req.param("id"));
    if (!job) return c.json({ error: "Job not found" }, 404);
    const priority = PrioritySchema.safeParse(((await c.req.json()) as { priority?: unknown }).priority);
    if (!priority.success) return c.json({ error: "Priority must be high, normal, or low" }, 400);
    db.updateJob(job.id, { priority: priority.data });
    return c.json({ job: db.getJob(job.id) });
  });

  // A drop on the board.
  app.post("/api/jobs/:id/move", async (c) => {
    if (!db.getJob(c.req.param("id"))) return c.json({ error: "Job not found" }, 404);
    const { to, before } = (await c.req.json()) as { to?: unknown; before?: unknown };
    const column = BOARD_COLUMNS.find((x) => x === to);
    if (!column) return c.json({ error: "Unknown column" }, 400);
    try {
      return c.json(scheduler.moveJob(c.req.param("id"), column, typeof before === "string" ? before : undefined));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.post("/api/jobs/:id/continue", (c) => {
    try {
      return c.json({ job: scheduler.continueJob(c.req.param("id")) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  // Reviews a choice that an agent made. "change" adds a follow-up task to the board.
  app.post("/api/jobs/:id/choices/:choiceId", async (c) => {
    const job = db.getJob(c.req.param("id"));
    const choice = job?.choices.find((x) => x.id === c.req.param("choiceId"));
    if (!job || !choice) return c.json({ error: "Choice not found" }, 404);
    if (choice.review !== "open") return c.json({ error: "This choice was already reviewed" }, 409);
    const body = (await c.req.json()) as { decision?: string; instead?: unknown };
    const instead = typeof body.instead === "string" ? body.instead.trim().slice(0, 1000) : "";
    if (body.decision !== "keep" && !(body.decision === "change" && instead)) {
      return c.json({ error: "Select keep, or tell Nightshift what to do instead" }, 400);
    }
    const changed = body.decision === "change";
    db.updateJob(job.id, {
      choices: job.choices.map((x) => (x.id === choice.id ? { ...x, review: changed ? "changed" : "kept" } : x)),
    });
    if (changed) {
      scheduler.createAndDispatchJob({
        title: `Change: ${job.title}`.slice(0, 140),
        objective: `Change the result of an earlier job.\nQuestion: ${choice.question}\nEarlier choice: ${choice.chosen}\nUse this instead: ${instead}\n\nOriginal objective:\n${job.objective}`.slice(0, 8000),
        context: job.context,
        domainHint: job.domainHint,
        priority: job.priority,
        source: job.source,
        // Continue from the change that the user looks at, not from the original code.
        repository: job.repository && { name: job.repository.name, startFrom: job.changes ? jobBranch(job.id) : undefined },
        hold: true,
      });
    }
    return c.json({ job: db.getJob(job.id) });
  });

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
    const raw = await c.req.json();
    const parsed = CreateJobInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid job payload", details: parsed.error.flatten() }, 400);
    }
    const { job } = scheduler.createAndDispatchJob(parsed.data);
    return c.json({ job }, 201);
  });

  app.post("/api/jobs/:id/approve-plan", async (c) => {
    const id = c.req.param("id");
    try {
      if (!db.getJob(id)) return c.json({ error: "Job not found" }, 404);
      void scheduler.approvePlanAndResume(id);
      return c.json({ ok: true, jobId: id });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/jobs/:id/cancel", (c) => {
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

  app.get("/api/artifacts", (c) =>
    c.json({
      artifacts: db
        .listJobs(50)
        .flatMap((job) => db.listArtifactsForJob(job.id).map((a) => ({ ...a, jobTitle: job.title }))),
    }),
  );

  app.get("/api/memories", (c) => {
    const q = c.req.query("q") ?? "";
    const memories = q ? db.searchMemories(q, 20) : db.listMemories(30);
    return c.json({ memories });
  });

  app.get("/api/schedules", (c) => c.json({ schedules: db.listSchedules() }));

  app.post("/api/schedules", async (c) => {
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
    if (!sameSecret(secret, config.webhookSecret)) {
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

  // Safe interactive security & policy drill for Hack-mas judges (never calls live APIs)
  app.post("/api/drill/security", async (c) => {
    // The drill restores a worker checkpoint, so it would erase the work of a running job.
    if (buildBoard(db).counts.working > 0) {
      return c.json({ error: "Run the drill when no task is in progress" }, 409);
    }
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
      domainHint: "research", source: "Sample",
      constraints: { maxBudgetUsd: 1.0, maxDurationSec: 300, maxTasks: 5, approvalMode: "stage_for_briefing" },
    });

    const engineering = scheduler.createAndDispatchJob({
      title: "Fix Retry Backoff Exhaustion Bug (#12)",
      objective:
        "Reproduce the off-by-one retry backoff bug in src/retry.mjs, fix exponential backoff and error propagation, pass all unit tests, and stage a Draft PR.",
      domainHint: "engineering", source: "Sample",
      simulateFailureOnce: true,
      constraints: { maxBudgetUsd: 1.5, maxDurationSec: 300, maxTasks: 5, approvalMode: "stage_for_briefing" },
    });

    // Wait briefly for research + engineering to seed Shared Memory before dispatching Content job
    void Promise.allSettled([research.donePromise, engineering.donePromise]).then(() => {
      scheduler.createAndDispatchJob({
        title: "Nightshift Multi-Channel Launch Pack",
        objective:
          "Using verified findings from our Shared Memory (research brief and engineering changelog), write a launch blog post, a 5-post X/Bluesky thread (<280 chars each).",
        domainHint: "content", source: "Sample",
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

  app.all("/api/*", (c) => c.json({ error: "Unknown API route" }, 404));

  // Serve built Web UI static assets (SPA fallback)
  app.get("*", (c) => {
    if (!fs.existsSync(config.webDistDir)) {
      return c.text("Nightshift API is running. Build apps/web (`npm run build`) to serve the UI.", 200);
    }
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const candidate = path.resolve(config.webDistDir, `.${reqPath}`);
    const safeFile =
      candidate.startsWith(config.webDistDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(config.webDistDir, "index.html");
    const ext = path.extname(safeFile);
    return new Response(fs.readFileSync(safeFile), {
      headers: { "Content-Type": MIME[ext] ?? "application/octet-stream" },
    });
  });

  return app;
}
