import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultCommands, repoCommand } from "../apps/cli/dist/runner.js";
import { installScript } from "../apps/ctrl/dist/install-script.js";

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-setup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("stack defaults, local overrides and ordered per-repo command flags", (t) => {
  for (const [marker, command] of [
    ["pytest.ini", "python -m pytest"], ["pyproject.toml", "python -m pytest"],
    ["go.mod", "go test ./..."], ["Cargo.toml", "cargo test"],
  ]) {
    const root = temporary(t);
    fs.writeFileSync(path.join(root, marker), "");
    assert.equal(defaultCommands(root).test, command);
  }
  const root = temporary(t);
  const write = (file, value = {}) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write("project.godot");
  assert.equal(defaultCommands(root).test, undefined);
  fs.mkdirSync(path.join(root, "scripts/tests"), { recursive: true });
  write("scripts/tests/smoke_test.gd");
  assert.match(defaultCommands(root).test, /^godot --headless .*smoke_test.gd$/);
  write("package.json", { scripts: { test: "node --test" } });
  write("package-lock.json");
  assert.deepEqual(defaultCommands(root), { setup: "npm ci", test: "npm test" });
  write(".nightshift.json", { setup: "", test: "make test" });
  assert.deepEqual(defaultCommands(root), { setup: "", test: "make test" });
  assert.equal(repoCommand(["a", "b"], 1, 2), "b");
  assert.equal(repoCommand(["all"], 1, 2), "all");
  assert.throws(() => repoCommand(["a", "b"], 0, 3));
});

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";

async function invoke(home, args, input = "", env = {}, app = "cli") {
  const child = spawn(process.execPath, [`apps/${app}/dist/index.js`, ...args], {
    env: { HOME: home, PATH: home, ...env },
  });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, output };
}

test("login verifies auth even on public health, protects config and shares it with CLI and MCP", async (t) => {
  const home = temporary(t);
  const seen = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (req.url === "/api/auth/check" && req.headers.authorization !== "Bearer fixture") res.statusCode = 401;
    res.end(JSON.stringify({ ok: true, cards: [], worker: { ok: true }, connectors: [{ connector: "github", mode: "simulated" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const args = ["login", url];
  const file = path.join(home, ".config/nightshift/config.json");
  assert.equal((await invoke(home, args, "wrong\n")).code, 1);
  assert.equal(fs.existsSync(file), false);
  const login = await invoke(home, args, "fixture\n");
  assert.equal(login.code, 0, login.output);
  assert.doesNotMatch(login.output, /fixture/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { url, password: "fixture" });
  assert.equal((await invoke(home, ["board"])).code, 0);
  assert.deepEqual(seen.at(-1), ["/api/board", "Bearer fixture"]);
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nightshift_morning_briefing", arguments: {} } };
  await invoke(home, [], JSON.stringify(message) + "\n", {}, "mcp");
  assert.deepEqual(seen.at(-1), ["/api/briefing", "Bearer fixture"]);
  await invoke(home, ["board"], "", { NIGHTSHIFT_PASSWORD: "override" });
  assert.deepEqual(seen.at(-1), ["/api/board", "Bearer override"]);
  await invoke(home, ["board"], "", { NIGHTSHIFT_URL: url + "/other" });
  assert.deepEqual(seen.at(-1), ["/other/api/board", undefined]);
  const doctor = await invoke(home, ["doctor"]);
  assert.match(doctor.output, /Worker: healthy[\s\S]*GitHub: simulated[\s\S]*OS sandbox/);
});

test("MCP installation preserves unrelated settings and keeps credentials out of client files", async (t) => {
  const home = temporary(t);
  const files = [".config/opencode/opencode.json", ".gemini/antigravity/mcp_config.json"];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), '{"other":true}');
  }
  for (const agent of ["claude", "codex"]) {
    fs.writeFileSync(path.join(home, agent), '#!/bin/sh\n[ "$2" = get ] && exit 1\necho "$@" >> "$HOME/calls"\n', { mode: 0o700 });
  }
  const result = await invoke(home, ["setup-mcp", "--install"], "", { NIGHTSHIFT_PASSWORD: "fixture" });
  assert.equal(result.code, 0, result.output);
  for (const file of files) {
    const data = fs.readFileSync(path.join(home, file), "utf8");
    assert.equal(JSON.parse(data).other, true);
    assert.match(data, /nightshift/);
    assert.doesNotMatch(data, /fixture/);
  }
  const calls = fs.readFileSync(path.join(home, "calls"), "utf8");
  assert.match(calls, /mcp add --scope user nightshift -- /);
  assert.match(calls, /mcp add nightshift -- /);
});

test("one file installs the CLI with its MCP server", { skip: !fs.existsSync("apps/web/dist/nightshift.tgz") && "Run npm run build first" }, async (t) => {
  const home = temporary(t);
  const { status, stderr } = spawnSync("npm", ["install", "--global", "--offline", "--no-audit", "--no-fund", `--prefix=${home}/npm`, `--cache=${home}/cache`, path.resolve("apps/web/dist/nightshift.tgz")], { encoding: "utf8" });
  assert.equal(status, 0, stderr);
  const run = (...args) => spawnSync(path.join(home, "npm/bin/nightshift"), args, { encoding: "utf8", env: { HOME: home, PATH: path.dirname(process.execPath) } });
  assert.match(run("--help").stdout, /nightshift login <url>/);
  const [, server] = /"([^"]+mcp[^"]+index\.js)"/.exec(run("setup-mcp").stdout);
  assert.ok(fs.existsSync(server));
});

test("the install script accepts only a plain host", () => {
  for (const host of ["", "a.com$(id)", "a.com;id", "a.com/x", 'a.com"', "a.com\nid"]) assert.equal(installScript(host), undefined);
  const script = installScript("night.example.com");
  assert.match(script, /url="https:\/\/night\.example\.com"/);
  assert.match(installScript("127.0.0.1:8080"), /url="http:\/\/127\.0\.0\.1:8080"/);
  assert.equal(spawnSync("sh", ["-n"], { input: script }).status, 0);
});
