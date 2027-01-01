import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";

interface Config { url: string; password: string }
const file = path.join(os.homedir(), ".config/nightshift/config.json");

export function loadConfig(): Config {
  let saved: Partial<Config> = {};
  if (fs.existsSync(file)) {
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof saved.url !== "string" || typeof saved.password !== "string") throw new Error();
    } catch {
      throw new Error("Invalid Nightshift config. Run nightshift login --url <url> again.");
    }
  }
  const url = (process.env.NIGHTSHIFT_URL ?? saved.url ?? "http://127.0.0.1:8080").replace(/\/$/, "");
  // A URL override must never redirect the stored password to another server.
  const password = process.env.NIGHTSHIFT_PASSWORD ?? (url === saved.url?.replace(/\/$/, "") ? saved.password : "");
  return { url, password: password ?? "" };
}

export function writePrivate(target: string, contents: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = target + "." + randomUUID();
  try {
    fs.writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function promptPassword(): Promise<string> {
  process.stderr.write("Nightshift password: ");
  const input = createInterface({
    input: process.stdin, terminal: Boolean(process.stdin.isTTY),
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
  });
  input.once("SIGINT", () => input.close());
  try {
    for await (const line of input) return line.trim();
    return "";
  } finally {
    input.close();
    process.stderr.write("\n");
  }
}

interface Health {
  ok: boolean;
  worker?: { ok?: boolean };
  connectors?: Array<{ connector: string; mode: string }>;
}

export async function checkServer({ url, password }: Config): Promise<Health> {
  const headers = password ? { Authorization: `Bearer ${password}` } : undefined;
  const res = await fetch(url + "/api/health", { headers, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Control health failed (HTTP ${res.status})`);
  const health = await res.json() as Health;
  if (!health.ok) throw new Error("Control service is unhealthy");
  return health;
}

export async function checkAuth({ url, password }: Config) {
  const res = await fetch(url + "/api/auth/check", {
    method: "POST", headers: { Authorization: `Bearer ${password}` }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!res.ok || !(await res.json() as { ok: boolean }).ok) throw new Error("Could not verify the Nightshift password");
}

export async function login(value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) throw new Error("Usage: nightshift login <url>");
  const target = new URL(value);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname);
  if ((target.protocol !== "https:" && !(local && target.protocol === "http:")) ||
      target.username || target.password || target.pathname !== "/" || target.search || target.hash) {
    throw new Error("Enter an HTTPS origin or a local HTTP origin");
  }
  const config = { url: target.origin, password: await promptPassword() };
  if (!config.password) throw new Error("A password is required");
  await checkServer(config);
  await checkAuth(config);
  writePrivate(file, JSON.stringify(config) + "\n");
  console.log(`Signed in to ${config.url}

Next:
- Let agents work in a project: open its folder, then run "nightshift runner".
- Use Nightshift from your agent in plain language: run "nightshift setup-mcp --install".`);
}
