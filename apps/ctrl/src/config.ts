import fs from "node:fs";
import path from "node:path";
import { isRunningOnSprite } from "./sprite-task.js";

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export interface NightshiftConfig {
  port: number;
  host: string;
  maxParallel: number;
  repoRoot: string;
  dataDir: string;
  capabilitiesDir: string;
  webDistDir: string;
  password: string;
  /** Writes need no password. Never true on a Sprite. */
  publicDemo: boolean;
  /** Reads need no password. */
  publicView: boolean;
  workerUrl: string;
  workerKey: string;
  workerBaseline: string;
  webhookSecret: string;
  connectors: {
    aiGatewayUrl: string;
    openrouterApiKey: string;
    /** The model for all work in the cloud. When empty, each capability uses its own model. */
    aiModel: string;
    githubGatewayUrl: string;
    githubToken: string;
    searchGatewayUrl: string;
    tavilyApiKey: string;
  };
}

export function loadConfig(repoRootOverride?: string): NightshiftConfig {
  const repoRoot = repoRootOverride ?? path.resolve(process.cwd());
  loadEnvFile(path.join(repoRoot, "nightshift.env"));
  loadEnvFile(path.join(repoRoot, ".env.ctrl"));
  loadEnvFile(path.join(repoRoot, ".env.worker"));
  loadEnvFile(path.join(repoRoot, ".env"));

  const dataDir = path.resolve(repoRoot, process.env.NIGHTSHIFT_DATA_DIR ?? "./data");
  fs.mkdirSync(dataDir, { recursive: true });

  const onSprite = isRunningOnSprite();
  const flag = (name: string, fallback: boolean) => (process.env[name] ?? String(fallback)).toLowerCase() === "true";
  const password = process.env.NIGHTSHIFT_PASSWORD ?? "nightshift-local";
  if (onSprite && (password === "nightshift-local" || password.length < 16)) {
    throw new Error("Set NIGHTSHIFT_PASSWORD to a random value of 16 or more characters before you run on a Sprite.");
  }

  return {
    host: process.env.NIGHTSHIFT_HOST ?? (onSprite ? "0.0.0.0" : "127.0.0.1"),
    maxParallel: Math.max(1, Math.floor(Number(process.env.NIGHTSHIFT_MAX_PARALLEL)) || 3),
    port: Number(process.env.PORT ?? 8080),
    repoRoot,
    dataDir,
    capabilitiesDir: path.resolve(repoRoot, process.env.NIGHTSHIFT_CAPABILITIES_DIR ?? "./capabilities"),
    webDistDir: path.resolve(repoRoot, process.env.NIGHTSHIFT_WEB_DIST ?? "./apps/web/dist"),
    password,
    publicDemo: !onSprite && flag("NIGHTSHIFT_PUBLIC_DEMO", true),
    publicView: flag("NIGHTSHIFT_PUBLIC_VIEW", !onSprite),
    workerUrl: (process.env.NIGHTSHIFT_WORKER_URL ?? "http://127.0.0.1:8081").replace(/\/$/, ""),
    workerKey: process.env.NIGHTSHIFT_WORKER_KEY ?? "dev-worker-secret-change-me",
    workerBaseline: process.env.NIGHTSHIFT_WORKER_BASELINE ?? "v0",
    webhookSecret: process.env.NIGHTSHIFT_WEBHOOK_SECRET ?? "",
    connectors: {
      // The OPENROUTER names are the old names of these settings.
      aiGatewayUrl: (process.env.AI_GATEWAY_URL || process.env.OPENROUTER_GATEWAY_URL || "").replace(/\/$/, ""),
      openrouterApiKey: process.env.OPENROUTER_API_KEY ?? "",
      aiModel: process.env.AI_MODEL || process.env.OPENROUTER_DEFAULT_MODEL || "",
      githubGatewayUrl: (process.env.GITHUB_GATEWAY_URL ?? "").replace(/\/$/, ""),
      githubToken: process.env.GITHUB_TOKEN ?? "",
      searchGatewayUrl: (process.env.SEARCH_GATEWAY_URL ?? "").replace(/\/$/, ""),
      tavilyApiKey: process.env.TAVILY_API_KEY ?? "",
    },
  };
}
