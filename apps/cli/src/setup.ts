import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS } from "./agents/index.js";
import { sandboxWorks } from "./agents/sandbox.js";
import { checkAuth, checkServer, loadConfig, writePrivate } from "./config.js";
import { runCommand } from "./process.js";

export const server = fileURLToPath(new URL("../../mcp/dist/index.js", import.meta.url));
const command = [process.execPath, server];

function installed(name: string) {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    if (!path.isAbsolute(dir)) return false;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch { return false; }
  });
}

function jsonServer(file: string, key: string, install: boolean): boolean {
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value);
  if (!object(data) || (key in data && !object(data[key]))) throw new Error("Invalid MCP settings");
  const entry = key === "mcp" ? { type: "local", command, enabled: true } : { command: command[0], args: [server] };
  const servers = data[key] ??= {};
  if (servers.nightshift && JSON.stringify(servers.nightshift) === JSON.stringify(entry)) return true;
  if (!install) return false;
  servers.nightshift = entry;
  writePrivate(file, JSON.stringify(data, null, 2) + "\n");
  return true;
}

export async function setupMcp(install: boolean) {
  if (!fs.existsSync(server)) throw new Error("Build the Nightshift MCP server first");
  const home = os.homedir();
  let found = 0;
  for (const name of ["opencode", "claude", "codex", "antigravity"]) {
    const folder = path.join(home, name === "opencode" ? ".config/opencode" : ".gemini/antigravity");
    const json = name === "opencode" || name === "antigravity";
    if (!installed(name) && !(name === "antigravity" && installed("agy")) && !(json && fs.existsSync(folder))) continue;
    found++;
    try {
      let ready: boolean;
      if (json) {
        const open = name === "opencode";
        ready = jsonServer(path.join(folder, open ? "opencode.json" : "mcp_config.json"), open ? "mcp" : "mcpServers", install);
      } else {
        // Let the agent manage its own user settings, including TOML and any unrelated private fields.
        const get = await runCommand(name, ["mcp", "get", "nightshift"], { cwd: home, timeoutMs: 15000 });
        ready = get.code === 0 && get.stdout.includes(server);
        if (install && !ready) {
          const scope = name === "claude" ? ["--scope", "user"] : [];
          const result = await runCommand(name, ["mcp", "add", ...scope, "nightshift", "--", ...command], { cwd: home, timeoutMs: 15000 });
          ready = result.code === 0;
        }
      }
      console.log(`MCP ${name}: ${ready ? "configured" : "not configured"}`);
      if (install && !ready) process.exitCode = 1;
    } catch {
      console.error(`MCP ${name}: could not read or update settings`);
      process.exitCode = 1;
    }
  }
  if (!found) console.log("MCP: no supported clients detected");
}

export async function doctor() {
  const config = loadConfig();
  try {
    const health = await checkServer(config);
    console.log("Control Sprite: healthy");
    console.log("Worker: " + (health.worker?.ok ? "healthy" : "unreachable"));
    console.log("GitHub: " + (health.connectors?.find((c) => c.connector === "github")?.mode ?? "unavailable"));
    if (!health.worker?.ok) process.exitCode = 1;
    if (config.password) {
      await checkAuth(config);
      console.log("Authentication: verified");
    } else console.log("Authentication: no saved password");
  } catch (error) {
    console.error("Control Sprite or authentication check failed", error instanceof Error ? error.message : "");
    process.exitCode = 1;
  }
  const agents = await Promise.all(Object.entries(AGENTS).map(async ([name, agent]) =>
    installed(name) && await agent.detect().then(() => true, () => false) ? name : undefined));
  console.log("Installed agents: " + (agents.filter(Boolean).join(", ") || "none"));
  console.log(`OS sandbox (${process.platform === "darwin" ? "sandbox-exec" : "bwrap"}): ${await sandboxWorks() ? "working" : "unavailable"}`);
  await setupMcp(false);
}
