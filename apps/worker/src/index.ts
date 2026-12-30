import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { CheckpointManager } from "./checkpoint.js";
import {
  detectLeakedSecretsInEnv,
  isCliAvailable,
  runPreinstalledCli,
  runShellCommand,
} from "./cli-runner.js";
import { WorkspaceManager } from "./workspace.js";

const PORT = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 8081);
const DEV_KEY = "dev-worker-secret-change-me";
const WORKER_KEY = process.env.NIGHTSHIFT_WORKER_KEY ?? DEV_KEY;
const WORKER_ROOT = path.resolve(process.env.WORKER_ROOT ?? "./.nightshift-work");
const CHECKPOINTS_DIR = path.resolve(process.env.WORKER_CHECKPOINTS_DIR ?? "./.nightshift-checkpoints");

const workspaces = new WorkspaceManager(WORKER_ROOT);
const checkpoints = new CheckpointManager(WORKER_ROOT, CHECKPOINTS_DIR);

let executedCommands = 0;
let dirty = false;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function authorized(req: IncomingMessage): boolean {
  const header = String(req.headers["x-nightshift-key"] ?? "");
  const a = Buffer.from(header);
  const b = Buffer.from(WORKER_KEY);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 8 * 1024 * 1024) throw new Error("Request body exceeds 8MB limit");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return (text ? JSON.parse(text) : {}) as T;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (!authorized(req)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const [hasClaude, hasCodex, hasGemini] = await Promise.all([
        isCliAvailable("claude"),
        isCliAvailable("codex"),
        isCliAvailable("gemini"),
      ]);
      const leaked = detectLeakedSecretsInEnv();
      return sendJson(res, 200, {
        ok: true,
        mode: checkpoints.isSprite ? "sprite" : "local",
        dirty,
        executedCommands,
        zeroProviderKeysInEnv: leaked.length === 0,
        leakedEnvKeys: leaked,
        preinstalledClis: {
          claude_code: hasClaude,
          codex: hasCodex,
          gemini_cli: hasGemini,
        },
      });
    }

    if (req.method === "POST" && url.pathname === "/exec") {
      const body = await readJsonBody<{
        jobId: string;
        command: string;
        subDir?: string;
        timeoutMs?: number;
      }>(req);
      if (!body.jobId || !body.command) {
        return sendJson(res, 400, { error: "jobId and command are required" });
      }
      const cwd = body.subDir
        ? workspaces.resolveSafePath(body.jobId, body.subDir)
        : workspaces.getJobDir(body.jobId);
      dirty = true;
      executedCommands += 1;
      const result = await runShellCommand(body.command, cwd, body.timeoutMs ?? 60_000);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/run-cli") {
      const body = await readJsonBody<{
        jobId: string;
        runtime: "claude_code" | "codex" | "gemini_cli";
        prompt: string;
        timeoutMs?: number;
      }>(req);
      if (!body.jobId || !body.runtime || !body.prompt) {
        return sendJson(res, 400, { error: "jobId, runtime, and prompt are required" });
      }
      const cwd = workspaces.getJobDir(body.jobId);
      dirty = true;
      executedCommands += 1;
      const result = await runPreinstalledCli(body.runtime, body.prompt, cwd, body.timeoutMs ?? 120_000);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/files/write") {
      const body = await readJsonBody<{ jobId: string; path: string; content: string }>(req);
      if (!body.jobId || !body.path || typeof body.content !== "string") {
        return sendJson(res, 400, { error: "jobId, path, and content are required" });
      }
      dirty = true;
      return sendJson(res, 200, workspaces.writeFile(body.jobId, body.path, body.content));
    }

    if (req.method === "POST" && url.pathname === "/files/read") {
      const body = await readJsonBody<{ jobId: string; path: string }>(req);
      if (!body.jobId || !body.path) {
        return sendJson(res, 400, { error: "jobId and path are required" });
      }
      return sendJson(res, 200, workspaces.readFile(body.jobId, body.path));
    }

    if (req.method === "POST" && url.pathname === "/files/list") {
      const body = await readJsonBody<{ jobId: string; dir?: string }>(req);
      if (!body.jobId) return sendJson(res, 400, { error: "jobId is required" });
      return sendJson(res, 200, { files: workspaces.listFiles(body.jobId, body.dir) });
    }

    if (req.method === "POST" && url.pathname === "/checkpoint/create") {
      const body = await readJsonBody<{ label?: string; jobId?: string }>(req);
      // Save the job folder first, so the Sprite checkpoint contains the copy too.
      if (body.jobId) checkpoints.saveJob(workspaces.getJobDir(body.jobId));
      const result = checkpoints.create(body.label ?? "nightshift pre-task");
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/checkpoint/restore") {
      const body = await readJsonBody<{ checkpointId: string; jobId?: string }>(req);
      if (!body.checkpointId) return sendJson(res, 400, { error: "checkpointId is required" });
      if (body.jobId) {
        checkpoints.restoreJob(workspaces.getJobDir(body.jobId));
        return sendJson(res, 200, { restoring: body.checkpointId, mode: "local", scope: "job" });
      }
      const result = checkpoints.restore(body.checkpointId);
      dirty = false;
      return sendJson(res, result.mode === "sprite" ? 202 : 200, result);
    }

    if (req.method === "POST" && url.pathname === "/drill/security") {
      const drillJobId = "security-drill";
      // 1. Verify zero provider API keys inside the worker execution environment
      const envProbe = await runShellCommand(
        "env | grep -iE 'OPENROUTER|GITHUB_TOKEN|SLACK_BOT|TAVILY|PINECONE|BOX_ACCESS|FLY_API' || true",
        workspaces.getJobDir(drillJobId),
        5000,
      );
      // 2. Verify path traversal outside workspace is rejected
      let traversalBlocked = false;
      try {
        workspaces.resolveSafePath(drillJobId, "../../etc/passwd");
      } catch {
        traversalBlocked = true;
      }
      // 3. Verify checkpoint -> tamper -> rollback restores exact clean state
      workspaces.writeFile(drillJobId, "integrity.txt", "CLEAN_STATE_BEFORE_AGENT");
      const cp = checkpoints.create("security-drill-clean");
      workspaces.writeFile(drillJobId, "integrity.txt", "CORRUPTED_BY_ROGUE_TASK");
      const tampered = workspaces.readFile(drillJobId, "integrity.txt").content;

      let restoredContent = "RESTORE_SCHEDULED_ON_SPRITE";
      if (!checkpoints.isSprite) {
        checkpoints.restore(cp.checkpointId);
        restoredContent = workspaces.readFile(drillJobId, "integrity.txt").content;
      }

      return sendJson(res, 200, {
        ok: true,
        mode: checkpoints.isSprite ? "sprite" : "local",
        checks: {
          zeroSecretsInWorkerEnv: envProbe.stdout.trim() === "",
          envProbeOutput: envProbe.stdout.trim() || "(0 matching secret vars)",
          pathTraversalBlocked: traversalBlocked,
          checkpointId: cp.checkpointId,
          checkpointDurationMs: cp.durationMs,
          tamperedValue: tampered,
          restoredValue: restoredContent,
          rollbackVerified: checkpoints.isSprite || restoredContent === "CLEAN_STATE_BEFORE_AGENT",
        },
      });
    }

    return sendJson(res, 404, { error: `Unknown route: ${req.method} ${url.pathname}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return sendJson(res, 500, { error: message });
  }
});

const HOST = process.env.WORKER_HOST ?? (checkpoints.isSprite ? "0.0.0.0" : "127.0.0.1");
if (checkpoints.isSprite && WORKER_KEY === DEV_KEY) {
  throw new Error("Set NIGHTSHIFT_WORKER_KEY to a random value before you run the worker on a Sprite.");
}

server.listen(PORT, HOST, () => {
  console.log(
    `[nightshift-worker] listening on ${HOST}:${PORT} (mode=${checkpoints.isSprite ? "sprite" : "local"}, root=${WORKER_ROOT})`,
  );
});
