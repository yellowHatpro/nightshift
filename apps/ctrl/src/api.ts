import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ApplyTriageInputSchema,
  BOARD_COLUMNS,
  CreateJobInputSchema,
  CreateMemoryInputSchema,
  CutoffTimeSchema,
  MemoryScopeSchema,
  PrioritySchema,
  PullRequestResultSchema,
  ReservePolicySchema,
  ReviewJobInputSchema,
  RunResultSchema,
  RunnerPollSchema,
  StartGitHubTriageInputSchema,
  UpdateMemoryInputSchema,
  WorkspacePolicySchema,
  jobBranch,
  type ConnectorGrant,
  type CriticReview,
  type Job,
  type JobEvent,
} from "@nightshift/core";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { installScript } from "./install-script.js";
import { AgentLimits } from "./agent-limits.js";
import { buildReport } from "./report.js";
import { buildBoard, canOpenPr, reviewOf } from "./board.js";
import type { CapabilityRegistry } from "./capabilities.js";
import type { NightshiftConfig } from "./config.js";
import type { ConnectorGateway } from "./connectors/index.js";
import type { NightshiftDB } from "./db.js";
import type { PolicyAndBriefingService } from "./policy.js";
import type { RepositoryJobs } from "./repository-job.js";
import { ResourceGovernor } from "./resource-governor.js";
import type { RunnerBroker } from "./runner-broker.js";
import { STOPPED_NOTE, type JobScheduler } from "./scheduler.js";
import { isRunningOnSprite } from "./sprite-task.js";
import { TriageService } from "./triage.js";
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
  repositoryJobs: RepositoryJobs;
  governor?: ResourceGovernor;
  triage?: TriageService;
}

interface Issue {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
}

const GitHubIssueEventSchema = z.object({
  action: z.literal("labeled"),
  label: z.object({ name: z.string() }),
  issue: z.object({ number: z.number(), title: z.string(), body: z.string().nullish(), html_url: z.string() }),
  repository: z.object({ full_name: z.string() }),
});

const issueTask = (repo: string, issue: Issue) => ({
  title: `#${issue.number} ${issue.title}`.slice(0, 140),
  objective: `Fix this issue in ${repo}.\n\n${issue.title}\n\n${issue.body ?? ""}`.slice(0, 8000),
  context: issue.html_url,
  domainHint: "engineering",
  source: "GitHub",
  externalRef: {
    provider: "github",
    workspace: repo,
    externalId: String(issue.number),
    url: issue.html_url,
  },
});

/** Keeps only the fields that the request contains. Zod adds the default values to a partial schema. */
const sentFields = <T extends object>(data: T, body: unknown): Partial<T> =>
  Object.fromEntries(Object.entries(data).filter(([key]) => key in (body as object))) as Partial<T>;

const TokensSchema = z.number().int().min(1000).max(1_000_000_000).nullish();
const AllowanceSchema = z.object({
  fiveHours: TokensSchema,
  week: TokensSchema,
  daytimeReservePct: z.number().min(0).max(80).nullish(),
  gracefulHeadroomPct: z.number().min(0).max(25).nullish(),
  morningCutoff: z.union([CutoffTimeSchema, z.literal("")]).nullish(),
});

const pullRequestBody = (job: Job, review?: CriticReview): string =>
  [
    job.summary,
    job.choices.length > 0 && `## Choices\n${job.choices.map((x) => `- ${x.question} **${x.chosen}**`).join("\n")}`,
    `The tests passed before Nightshift opened this pull request.${job.agent ? ` Agent: ${job.agent}.` : ""}${review?.verdict === "PASS" ? ` ${review.model} reviewed the change and found no problem.` : ""}`,
  ]
    .filter(Boolean)
    .join("\n\n");

/** Wrong passwords that one client can send in one minute. */
const MAX_WRONG = 10;
const MAX_BODY = 12 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".tgz": "application/gzip",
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
  const { config, db, capabilities, connectors, scheduler, policy, worker, broker, repositoryJobs } = deps;
  const governor = deps.governor ?? new ResourceGovernor(db, new AgentLimits(db));
  const triage = deps.triage ?? new TriageService(db, connectors, scheduler, governor, () => broker.repositories());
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

  /** The proxy of Fly.io sets this header. Without the proxy, use the address of the connection. */
  const getClient = (c: Context): string =>
    (isRunningOnSprite() && c.req.header("fly-client-ip")) ||
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ||
    "unknown";
  /** The wrong passwords of each client in the last minute. */
  const wrong = new Map<string, Array<{ at: number; token: string }>>();
  /** The requests that came with the correct password. */
  const users = new WeakSet<Request>();

  app.use("*", secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
    },
    xFrameOptions: "DENY",
    strictTransportSecurity: false,
  }));
  app.use("/api/*", bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "The request is too large" }, 413) }));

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
    const open = isRead && !c.req.path.startsWith("/api/github/") ? config.publicView : config.publicDemo;
    if (open && config.publicDemo && !isLoopbackOrigin(`http://${c.req.header("host") ?? ""}`)) {
      return c.json({ error: "Open this address with 127.0.0.1 or localhost" }, 403);
    }

    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const client = getClient(c);
    const recent = (wrong.get(client) ?? []).filter(({ at }) => at > Date.now() - 60_000);
    const isOpen = open && c.req.path !== "/api/auth/check";
    if (token && recent.length >= MAX_WRONG) return isOpen ? next() : c.json({ error: "Too many wrong passwords. Wait one minute." }, 429);
    if (sameSecret(token, config.password)) {
      wrong.delete(client);
      users.add(c.req.raw);
      return next();
    }
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    // A page with an old password sends it with each read. That is one guess, not many.
    if (token && !(isOpen && recent.some((w) => w.token === hash))) {
      if (wrong.size > 1000) wrong.clear();
      wrong.set(client, [...recent, { at: Date.now(), token: hash }]);
    }
    if (isOpen) return next();
    return c.json({ error: "Enter the Nightshift password to continue" }, 401);
  });

  /** False for a viewer who did not enter the password. */
  const isUser = (c: Context): boolean => config.publicDemo || users.has(c.req.raw);

  /** The context of a job has the messages of the user. */
  const jobFor = (c: Context, job: Job): Job => (isUser(c) ? job : { ...job, context: undefined });

  /** The words of an agent can contain code, so a viewer without the password does not get them. */
  const eventsFor = (c: Context, events: JobEvent[]): JobEvent[] =>
    isUser(c) ? events : events.filter((e) => !["agent.says", "user.message", "plan.requested", "job.accepted"].includes(e.type));

  app.onError((err, c) => {
    if (err instanceof SyntaxError) return c.json({ error: "The request is not valid JSON" }, 400);
    console.error("[nightshift-ctrl]", err);
    return c.json({ error: "Nightshift could not complete the request" }, 500);
  });

  app.post("/api/auth/check", (c) => c.json({ ok: true }));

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

  app.get("/api/briefing", (c) => {
    const briefing = policy.buildMorningBriefing();
    const hide = <T extends { job: Job }>(items: T[]) => items.map((item) => ({ ...item, job: jobFor(c, item.job) }));
    return c.json({ ...briefing, completedBriefs: hide(briefing.completedBriefs), attentionItems: hide(briefing.attentionItems) });
  });

  app.get("/api/report", (c) => c.json(buildReport(db)));

  app.post("/api/briefing/approve-labels", async (c) => {
    const parsed = z.object({ ids: z.array(z.string().min(1)).min(1) }).safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Select pending labels to approve" }, 400);
    return c.json(await policy.approveLabels(parsed.data.ids));
  });

  app.get("/api/board", (c) => {
    const model = connectors.statusSummary().find((x) => x.connector === "openrouter");
    const board = buildBoard(db, { whyWaits: (job) => (job.status === "QUEUED" && db.getStop() ? { note: STOPPED_NOTE } : repositoryJobs.whyWaits(job)), onGitHub: broker.onGitHub() });
    // Without a model, only the tasks in a repository do real work. The others write prepared sample content.
    const sampleMode = model?.mode === "simulated";
    return c.json({
      ...board,
      cards: board.cards.map((card) => ({ ...card, sample: sampleMode && !card.repository })),
      repositories: broker.repositories(),
      agents: broker.agents(),
      maxParallel: config.maxParallel,
      stopped: Boolean(db.getStop()),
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
    const orders = broker.poll(poll.data);
    const busy = db.listJobsByStatus(["PLANNING", "RUNNING", "VERIFYING"]).some((j) => j.repository && poll.data.repositories.includes(j.repository.name));
    return c.json({ ...orders, busy });
  });

  app.post("/api/runner/runs/:id/result", async (c) => {
    const result = RunResultSchema.safeParse(await c.req.json());
    if (!result.success) return c.json({ error: "Invalid run result", details: result.error.flatten() }, 400);
    if (!broker.finish(c.req.param("id"), result.data)) return c.json({ error: "This run is not active" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/runner/pull-requests/:id", async (c) => {
    const result = PullRequestResultSchema.safeParse(await c.req.json());
    if (!result.success) return c.json({ error: "Invalid pull request result" }, 400);
    if (!broker.finishPullRequest(c.req.param("id"), result.data)) return c.json({ error: "Nobody waits for this answer" }, 404);
    return c.json({ ok: true });
  });

  const knowsAgent = (name: unknown): boolean => broker.agents().some((a) => a.name === name);

  // Turns an agent on or off.
  app.patch("/api/agents/:name", async (c) => {
    const name = c.req.param("name");
    if (!knowsAgent(name)) return c.json({ error: "Nightshift does not know this agent" }, 404);
    const body = z.object({ enabled: z.boolean() }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "Set enabled to true or false" }, 400);
    db.updateAgent(name, { enabled: body.data.enabled });
    broker.agentsChanged();
    return c.json({ agents: broker.agents() });
  });

  // Sets the order in which the agents work.
  app.put("/api/agents/order", async (c) => {
    const body = z.object({ names: z.array(z.string()).min(1).max(50) }).safeParse(await c.req.json());
    if (!body.success || !body.data.names.every(knowsAgent)) return c.json({ error: "Send the names of the agents in the new order" }, 400);
    body.data.names.forEach((name, place) => db.updateAgent(name, { place }));
    return c.json({ agents: broker.agents() });
  });

  // Sets how many tokens an agent can use, plus optional per-agent reserve & morning cutoff overrides.
  app.put("/api/agents/:name/allowance", async (c) => {
    const name = c.req.param("name");
    if (!broker.agents().some((a) => a.name === name)) return c.json({ error: "Nightshift does not know this agent" }, 404);
    const allowance = AllowanceSchema.safeParse(await c.req.json());
    if (!allowance.success) return c.json({ error: "Enter a number of tokens from 1,000 to 1,000,000,000" }, 400);
    const { fiveHours, week, daytimeReservePct, gracefulHeadroomPct, morningCutoff } = allowance.data;
    const prev = db.getAgent(name).allowance;
    db.updateAgent(name, {
      allowance: {
        fiveHours: fiveHours === null ? undefined : (fiveHours ?? prev.fiveHours),
        week: week === null ? undefined : (week ?? prev.week),
        daytimeReservePct: daytimeReservePct === null ? undefined : (daytimeReservePct ?? prev.daytimeReservePct),
        gracefulHeadroomPct: gracefulHeadroomPct === null ? undefined : (gracefulHeadroomPct ?? prev.gracefulHeadroomPct),
        morningCutoff:
          morningCutoff === null || morningCutoff === "" ? undefined : (morningCutoff ?? prev.morningCutoff),
      },
    });
    return c.json({ agent: broker.agents().find((a) => a.name === name) });
  });

  // Deterministic resource governance & shift daytime reserve configuration (Milestone 3).
  app.get("/api/governance", (c) => {
    const connected = broker.agents().filter((a) => a.connected).map((a) => a.name);
    return c.json(governor.summary(connected, () => 0));
  });

  app.put("/api/governance/policy", async (c) => {
    const body: unknown = await c.req.json();
    const parsed = ReservePolicySchema.partial()
      .extend({ morningCutoff: z.union([CutoffTimeSchema, z.literal("")]).nullish(), maxShiftCostUsd: z.number().positive().max(200).nullish() })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: "Invalid reserve policy", details: parsed.error.flatten() }, 400);
    const { morningCutoff, maxShiftCostUsd, ...rest } = sentFields(parsed.data, body);
    const current = governor.getPolicy();
    const next = {
      ...current,
      ...rest,
      morningCutoff: morningCutoff === null || morningCutoff === "" ? undefined : (morningCutoff ?? current.morningCutoff),
      maxShiftCostUsd: maxShiftCostUsd === null ? undefined : (maxShiftCostUsd ?? current.maxShiftCostUsd),
    };
    db.saveReservePolicy(next);
    return c.json({ policy: governor.getPolicy() });
  });

  app.put("/api/governance/providers/:provider", async (c) => {
    const provider = c.req.param("provider").trim().slice(0, 60);
    const body: unknown = await c.req.json();
    const parsed = ReservePolicySchema.partial()
      .extend({ morningCutoff: z.union([CutoffTimeSchema, z.literal("")]).nullish(), maxShiftCostUsd: z.number().positive().max(200).nullish() })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: "Invalid provider reserve policy", details: parsed.error.flatten() }, 400);
    const { morningCutoff, maxShiftCostUsd, ...rest } = sentFields(parsed.data, body);
    const policyOut = governor.updateProviderReserve(provider, {
      ...rest,
      ...(morningCutoff !== undefined ? { morningCutoff: morningCutoff === null || morningCutoff === "" ? undefined : morningCutoff } : {}),
      ...(maxShiftCostUsd !== undefined ? { maxShiftCostUsd: maxShiftCostUsd === null ? undefined : maxShiftCostUsd } : {}),
    });
    return c.json({ provider, policy: policyOut });
  });

  // Workspaces & Interactive Pre-Shift Triage (Milestone 2).
  // Fetch the current issue only on request. The saved task remains the original triage snapshot.
  app.get("/api/github/issues/:jobId", async (c) => {
    const job = db.getJob(c.req.param("jobId"));
    const ref = job?.externalRef;
    if (!job || ref?.provider !== "github" || !/^[\w-]+\/[\w.-]+$/.test(ref.workspace) ||
        !/^[1-9]\d*$/.test(ref.externalId) || ["..", "."].includes(ref.workspace.split("/")[1])) {
      return c.json({ error: "No GitHub issue for this task" }, 404);
    }
    const endpoint = `/repos/${ref.workspace}/issues/${ref.externalId}`;
    const res = await connectors.callConnector("github", "GET", endpoint, undefined, job.allowedConnectors);
    const issue = z.object({ body: z.string().nullable() }).safeParse(res.data);
    if (!res.ok || res.mode === "simulated" || !issue.success) {
      return c.json({ error: "Could not load the full issue from GitHub" }, 502);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ body: issue.data.body ?? "" });
  });

  app.get("/api/github/repos", async (c) => {
    // GitHub sends at most 100 repositories in one page. Stop at 1000.
    const found = [];
    for (let page = 1; page <= 10; page++) {
      const res = await connectors.callConnector("github", "GET", `/user/repos?sort=updated&per_page=100&page=${page}`, undefined, [
        { connector: "github", allowedEndpoints: ["GET /user/repos*"], blockedEndpoints: [] },
      ]);
      if (res.mode === "simulated") return c.json({ repos: [], simulated: true });
      if (!res.ok || !Array.isArray(res.data)) return c.json({ error: "Could not list GitHub repositories" }, 502);
      found.push(...res.data);
      if (res.data.length < 100) break;
    }
    c.header("Cache-Control", "no-store");
    return c.json({ repos: found.map((repo) => ({
      fullName: repo.full_name,
      name: repo.name,
      openIssuesCount: repo.open_issues_count,
      private: repo.private,
      updatedAt: repo.updated_at,
    })) });
  });

  app.delete("/api/workspaces/:id", (c) =>
    db.deleteWorkspace(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Workspace not found" }, 404),
  );

  app.get("/api/workspaces", (c) => c.json({ workspaces: db.listWorkspaces() }));

  app.patch("/api/workspaces/:id/policy", async (c) => {
    const ws = db.getWorkspace(c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const body = (await c.req.json()) as { policy?: unknown; repositoryName?: unknown };
    const link = StartGitHubTriageInputSchema.shape.repositoryName.nullish().safeParse(body.repositoryName);
    if (!link.success) return c.json({ error: "Invalid repository name" }, 400);
    const parsedPolicy = WorkspacePolicySchema.partial().safeParse(body.policy ?? body);
    if (!parsedPolicy.success) return c.json({ error: "Invalid workspace policy", details: parsedPolicy.error.flatten() }, 400);
    const saved = db.upsertWorkspace({
      ...ws,
      repositoryName: link.data === undefined ? ws.repositoryName : link.data ?? undefined,
      policy: { ...ws.policy, ...sentFields(parsedPolicy.data, body.policy ?? body) },
      updatedAt: new Date().toISOString(),
    });
    return c.json({ workspace: saved });
  });

  app.post("/api/triage/github", async (c) => {
    const parsed = StartGitHubTriageInputSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Enter the repository as owner/name", details: parsed.error.flatten() }, 400);
    try {
      const session = await triage.startGitHubTriage(parsed.data);
      return c.json({ session }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("Set up the GitHub") ? 409 : 502;
      return c.json({ error: msg }, status);
    }
  });

  app.get("/api/triage/:id", (c) => {
    const session = db.getTriageSession(c.req.param("id"));
    if (!session) return c.json({ error: "Triage session not found" }, 404);
    return c.json({ session });
  });

  app.post("/api/triage/:id/apply", async (c) => {
    const parsed = ApplyTriageInputSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid triage answers", details: parsed.error.flatten() }, 400);
    try {
      const result = await triage.applyTriageSession(c.req.param("id"), parsed.data);
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, msg.includes("not found") ? 404 : 409);
    }
  });

  // The user asks for a draft pull request. The runner pushes the branch with the login on the user's computer.
  app.post("/api/jobs/:id/pull-request", async (c) => {
    const job = db.getJob(c.req.param("id"));
    if (!job) return c.json({ error: "Job not found" }, 404);
    if (job.pullRequest) return c.json({ pullRequest: job.pullRequest });
    if (!canOpenPr(job, broker.onGitHub())) {
      return c.json({ error: "This needs a completed task with changes, and a connected runner with a repository from GitHub" }, 409);
    }
    try {
      const pullRequest = await broker.openPullRequest({
        jobId: job.id,
        repository: job.repository!.name,
        title: job.title,
        body: pullRequestBody(job, reviewOf(db, job.id)),
      });
      db.updateJob(job.id, { pullRequest });
      db.appendEvent({ jobId: job.id, level: "success", type: "pull_request", message: `${pullRequest.opened ? "Opened a draft pull request" : "Pushed the branch"}: ${pullRequest.url}` });
      return c.json({ pullRequest });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  // Stops all agents and saves their work. Nothing starts until the user resumes.
  app.post("/api/stop-all", (c) => c.json({ paused: scheduler.stopAll().map((j) => j.id) }));
  app.post("/api/resume-all", (c) => c.json({ resumed: scheduler.resumeAll().map((j) => j.id) }));

  app.post("/api/night/start-selected", async (c) => {
    if (db.getStop()) return c.json({ error: STOPPED_NOTE }, 409);
    const ids = z.array(z.string()).min(1).safeParse(await c.req.json());
    if (!ids.success) return c.json({ error: "Select tasks to start" }, 400);
    const started = scheduler.startNight(new Set(ids.data));
    if (!started.length) return c.json({ error: "No selected tasks are ready" }, 409);
    return c.json({ started: started.map((j) => j.id) });
  });

  app.post("/api/night/start", (c) => {
    if (db.getStop()) return c.json({ error: STOPPED_NOTE }, 409);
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
      { connector: "github", allowedEndpoints: ["GET /repos/*/issues"], blockedEndpoints: [] },
    ]);
    if (res.mode === "simulated") {
      return c.json({ error: "Set up the GitHub connector first. See the README." }, 409);
    }
    if (!res.ok || !Array.isArray(res.data)) {
      return c.json({ error: `GitHub did not return the issues (status ${res.status})` }, 502);
    }
    const known = new Set(db.listJobs(500).map((j) => j.context));
    const issues = (
      res.data as Array<Issue & { pull_request?: unknown }>
    ).filter((i) => !i.pull_request && !known.has(i.html_url));
    const repoShort = repo.split("/")[1];
    const linkedRepo = repoShort && broker.repositories().includes(repoShort) ? { name: repoShort } : undefined;
    for (const issue of issues) {
      scheduler.createAndDispatchJob({
        ...issueTask(repo, issue),
        repository: linkedRepo,
        hold: true,
      });
    }
    return c.json({ added: issues.length });
  });

  app.patch("/api/jobs/:id", async (c) => {
    const job = db.getJob(c.req.param("id"));
    if (!job) return c.json({ error: "Job not found" }, 404);
    const body = (await c.req.json()) as { priority?: unknown; preferredAgent?: unknown };
    const patch: Partial<Pick<Job, "priority" | "preferredAgent">> = {};
    if (body.preferredAgent !== undefined) {
      if (body.preferredAgent !== null && !knowsAgent(body.preferredAgent)) return c.json({ error: "Nightshift does not know this agent" }, 400);
      patch.preferredAgent = (body.preferredAgent as string | null) ?? undefined;
    }
    if (body.priority !== undefined || !("preferredAgent" in patch)) {
      const priority = PrioritySchema.safeParse(body.priority);
      if (!priority.success) return c.json({ error: "Priority must be high, normal, or low" }, 400);
      patch.priority = priority.data;
    }
    db.updateJob(job.id, patch);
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

  app.post("/api/jobs/:id/pause", (c) => {
    try {
      return c.json({ job: scheduler.pauseJob(c.req.param("id")) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  // A message from the user to the agent. The agent saves its work and continues with it.
  app.post("/api/jobs/:id/message", async (c) => {
    const body = z.object({ text: z.string().trim().min(2).max(2000) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "Write a message of 2 to 2000 characters" }, 400);
    try {
      return c.json({ job: scheduler.messageJob(c.req.param("id"), body.data.text) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  // Records explicit human acceptance or requests a revised iteration across shifts, preserving job identity.
  app.post("/api/jobs/:id/review", async (c) => {
    const id = c.req.param("id");
    if (!db.getJob(id)) return c.json({ error: "Job not found" }, 404);
    const parsed = ReviewJobInputSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid review payload", details: parsed.error.flatten() }, 400);
    }
    try {
      return c.json(scheduler.reviewJob(id, parsed.data));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("Describe the changes") ? 400 : 409;
      return c.json({ error: msg }, status);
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
    return c.json({ jobs: db.listJobs(50).map((job) => jobFor(c, job)) });
  });

  app.get("/api/jobs/:id", (c) => {
    const id = c.req.param("id");
    const job = db.getJob(id);
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({
      job: jobFor(c, job),
      usage: db.listAgentUseForJob(id),
      tasks: db.listTasksForJob(id),
      artifacts: db.listArtifactsForJob(id),
      stagedActions: db.listStagedActions(id),
      verifications: db.listVerificationsForJob(id),
      feedback: isUser(c) ? db.listJobFeedback(id) : [],
      events: eventsFor(c, db.listEventsForJob(id, 300)),
      live: broker.liveOf(id),
    });
  });

  app.post("/api/jobs", async (c) => {
    const raw = await c.req.json();
    const parsed = CreateJobInputSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid job payload", details: parsed.error.flatten() }, 400);
    }
    if (parsed.data.preferredAgent && !knowsAgent(parsed.data.preferredAgent)) return c.json({ error: "Nightshift does not know this agent" }, 400);
    if (parsed.data.goal && !parsed.data.repository) return c.json({ error: "Select a project for this goal" }, 400);
    const { job } = scheduler.createAndDispatchJob(parsed.data);
    return c.json({ job }, 201);
  });

  app.post("/api/jobs/:id/approve-plan", async (c) => {
    const id = c.req.param("id");
    try {
      const job = db.getJob(id);
      if (!job) return c.json({ error: "Job not found" }, 404);
      if (job.goal) {
        // Without a list, the user approves all parts.
        const body = z.object({ parts: z.array(z.string()).optional() }).safeParse(await c.req.json().catch(() => ({})));
        if (!body.success) return c.json({ error: "Send the parts as a list of keys" }, 400);
        return c.json({ ok: true, jobId: id, parts: scheduler.approveGoal(id, body.data.parts).map((p) => p.id) });
      }
      void scheduler.approvePlanAndResume(id);
      return c.json({ ok: true, jobId: id });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/jobs/:id/change-plan", async (c) => {
    const body = z.object({ comment: z.string().trim().min(3).max(4000) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "Say what must change in the plan" }, 400);
    try {
      return c.json({ job: scheduler.changePlan(c.req.param("id"), body.data.comment) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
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
      const existing = eventsFor(c, db.listEventsForJob(jobId, 200));
      for (const ev of existing) {
        await stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) });
      }

      const handler = (ev: JobEvent) => {
        for (const e of eventsFor(c, [ev])) void stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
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

  app.get("/api/rules", (c) => {
    const visible = isUser(c);
    return c.json({ rules: visible ? db.getRules(c.req.query("project") ?? "") : "", hidden: !visible });
  });

  app.put("/api/rules", async (c) => {
    const parsed = z.object({ project: z.string().trim().max(200).default(""), rules: z.string().trim().max(4000) }).safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Write at most 4000 characters" }, 400);
    db.saveRules(parsed.data.project, parsed.data.rules);
    return c.json({ rules: parsed.data.rules, hidden: false });
  });

  app.get("/api/memories", (c) => {
    const q = c.req.query("q") ?? "";
    const workspace = c.req.query("workspace") || undefined;
    const rawScope = c.req.query("scope");
    const scope = rawScope && MemoryScopeSchema.safeParse(rawScope).success ? (rawScope as "task" | "workspace" | "user") : undefined;
    const memories = q ? db.searchMemories(q, 30, { workspace, scope }) : db.listMemories(60, { workspace, scope });
    // The notes and the feedback of the user are private too.
    return c.json({ memories: isUser(c) ? memories : memories.filter((m) => m.sourceAgent !== "You") });
  });

  app.post("/api/memories", async (c) => {
    const parsed = CreateMemoryInputSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid memory payload", details: parsed.error.flatten() }, 400);
    const now = new Date().toISOString();
    const record = {
      id: `mem_${crypto.randomBytes(4).toString("hex")}`,
      namespace: parsed.data.namespace ?? parsed.data.workspace ?? parsed.data.category,
      title: parsed.data.title,
      content: parsed.data.content,
      sourceJobId: parsed.data.sourceJobId ?? "manual",
      tags: parsed.data.tags,
      scope: parsed.data.scope,
      workspace: parsed.data.workspace,
      category: parsed.data.category,
      sourceAgent: parsed.data.sourceAgent ?? "You",
      confidence: parsed.data.confidence,
      createdAt: now,
      updatedAt: now,
    };
    db.insertMemory(record);
    return c.json({ memory: record }, 201);
  });

  app.patch("/api/memories/:id", async (c) => {
    const id = c.req.param("id");
    const parsed = UpdateMemoryInputSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid memory update", details: parsed.error.flatten() }, 400);
    const { workspace, ...rest } = parsed.data;
    const updated = db.updateMemory(id, {
      ...rest,
      ...(workspace !== undefined ? { workspace: workspace ?? undefined } : {}),
    });
    if (!updated) return c.json({ error: "Memory not found" }, 404);
    return c.json({ memory: updated });
  });

  app.delete("/api/memories/:id", (c) => {
    if (!db.deleteMemory(c.req.param("id"))) return c.json({ error: "Memory not found" }, 404);
    return c.json({ ok: true });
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

  // GitHub calls this when an issue gets the "nightshift" label. The task waits on the board,
  // because other people can write the text of an issue.
  app.post("/api/webhooks/github", async (c) => {
    const body = await c.req.text();
    const signature = `sha256=${crypto.createHmac("sha256", config.webhookSecret).update(body).digest("hex")}`;
    if (!config.webhookSecret || !sameSecret(c.req.header("x-hub-signature-256") ?? "", signature)) {
      return c.json({ error: "The signature is not correct" }, 401);
    }
    const event = GitHubIssueEventSchema.safeParse(JSON.parse(body));
    if (!event.success || event.data.label.name.toLowerCase() !== "nightshift") return c.json({ accepted: false });
    const { issue, repository } = event.data;
    if (db.listJobs(500).some((j) => j.context === issue.html_url)) return c.json({ accepted: false });
    const { job } = scheduler.createAndDispatchJob({
      ...issueTask(repository.full_name, issue),
      trigger: { type: "webhook", webhookSource: "github" },
      hold: true,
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
    const rules: ConnectorGrant[] = [
      {
        connector: "github",
        allowedEndpoints: ["POST /repos/acme/app/pulls"],
        blockedEndpoints: ["/repos/*/pulls/*/merge", "/admin/*"],
      },
    ];
    const blockedMerge = connectors.checkPolicy("github", "PUT", "/repos/acme/app/pulls/42/merge", rules);
    const allowedDraftPr = connectors.checkPolicy("github", "POST", "/repos/acme/app/pulls", rules);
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

  app.get("/install", (c) => {
    const script = installScript(c.req.header("host") ?? "");
    return c.text(script ?? "The address is not correct", script ? 200 : 400, { "Cache-Control": "no-store" });
  });

  // Serve built Web UI static assets (SPA fallback)
  app.get("*", compress(), (c) => {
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
    // The name of a file in /assets/ changes when its content changes, so the browser can keep the file.
    const keep = safeFile.startsWith(path.join(config.webDistDir, "assets") + path.sep);
    return new Response(fs.readFileSync(safeFile), {
      headers: {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Cache-Control": keep ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  });

  return app;
}
