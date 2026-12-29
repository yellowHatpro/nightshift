import fs from "node:fs";
import path from "node:path";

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
  repoRoot: string;
  dataDir: string;
  capabilitiesDir: string;
  webDistDir: string;
  password: string;
  publicDemo: boolean;
  workerUrl: string;
  workerKey: string;
  workerBaseline: string;
  webhookSecret: string;
  connectors: {
    openrouterGatewayUrl: string;
    openrouterApiKey: string;
    openrouterDefaultModel: string;
    githubGatewayUrl: string;
    githubToken: string;
    slackGatewayUrl: string;
    slackBotToken: string;
    slackDefaultChannel: string;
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

  return {
    port: Number(process.env.PORT ?? 8080),
    repoRoot,
    dataDir,
    capabilitiesDir: path.resolve(repoRoot, process.env.NIGHTSHIFT_CAPABILITIES_DIR ?? "./capabilities"),
    webDistDir: path.resolve(repoRoot, process.env.NIGHTSHIFT_WEB_DIST ?? "./apps/web/dist"),
    password: process.env.NIGHTSHIFT_PASSWORD ?? "nightshift-local",
    publicDemo: (process.env.NIGHTSHIFT_PUBLIC_DEMO ?? "true").toLowerCase() === "true",
    workerUrl: (process.env.NIGHTSHIFT_WORKER_URL ?? "http://127.0.0.1:8081").replace(/\/$/, ""),
    workerKey: process.env.NIGHTSHIFT_WORKER_KEY ?? "dev-worker-secret-change-me",
    workerBaseline: process.env.NIGHTSHIFT_WORKER_BASELINE ?? "v0",
    webhookSecret: process.env.NIGHTSHIFT_WEBHOOK_SECRET ?? "dev-webhook-secret",
    connectors: {
      openrouterGatewayUrl: (process.env.OPENROUTER_GATEWAY_URL ?? "").replace(/\/$/, ""),
      openrouterApiKey: process.env.OPENROUTER_API_KEY ?? "",
      openrouterDefaultModel: process.env.OPENROUTER_DEFAULT_MODEL ?? "anthropic/claude-sonnet-4",
      githubGatewayUrl: (process.env.GITHUB_GATEWAY_URL ?? "").replace(/\/$/, ""),
      githubToken: process.env.GITHUB_TOKEN ?? "",
      slackGatewayUrl: (process.env.SLACK_GATEWAY_URL ?? "").replace(/\/$/, ""),
      slackBotToken: process.env.SLACK_BOT_TOKEN ?? "",
      slackDefaultChannel: process.env.SLACK_DEFAULT_CHANNEL ?? "#nightshift-briefings",
      searchGatewayUrl: (process.env.SEARCH_GATEWAY_URL ?? "").replace(/\/$/, ""),
      tavilyApiKey: process.env.TAVILY_API_KEY ?? "",
    },
  };
}
