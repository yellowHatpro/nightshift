// Packs the CLI and the MCP server as one file. The control service offers it, so a user installs the version that fits.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-pack-"));
try {
  // The CLI finds the MCP server by its relative path, so keep the folders.
  for (const app of ["cli", "mcp"]) fs.cpSync(path.join(root, "apps", app, "dist"), path.join(tmp, "apps", app, "dist"), { recursive: true });
  fs.copyFileSync(path.join(root, "LICENSE"), path.join(tmp, "LICENSE"));
  const { version, license } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const bin = { nightshift: "apps/cli/dist/index.js", "nightshift-mcp": "apps/mcp/dist/index.js" };
  fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "nightshift-cli", version, license, type: "module", bin, engines: { node: ">=22" } }, null, 2));
  execFileSync("npm", ["pack", "--silent"], { cwd: tmp, stdio: ["ignore", "ignore", "inherit"] });
  const target = path.join(root, "apps", "web", "dist", "nightshift.tgz");
  fs.copyFileSync(path.join(tmp, `nightshift-cli-${version}.tgz`), target);
  console.log(`Packed ${path.relative(root, target)}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
