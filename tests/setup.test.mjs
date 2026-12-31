import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultCommands, repoCommand } from "../apps/cli/dist/runner.js";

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
