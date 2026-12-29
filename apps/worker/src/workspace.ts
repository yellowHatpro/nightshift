import fs from "node:fs";
import path from "node:path";

export class WorkspaceManager {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  getJobDir(jobId: string): string {
    const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = path.join(this.rootDir, "jobs", safeJobId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  resolveSafePath(jobId: string, relPath: string): string {
    const jobDir = this.getJobDir(jobId);
    const cleaned = relPath.replace(/^\/+/, "");
    const resolved = path.resolve(jobDir, cleaned);
    if (resolved !== jobDir && !resolved.startsWith(jobDir + path.sep)) {
      throw new Error(`Path traversal blocked: "${relPath}" escapes job workspace`);
    }
    return resolved;
  }

  writeFile(jobId: string, relPath: string, content: string): { path: string; bytes: number } {
    const full = this.resolveSafePath(jobId, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return { path: relPath, bytes: Buffer.byteLength(content, "utf8") };
  }

  readFile(jobId: string, relPath: string): { path: string; content: string; bytes: number } {
    const full = this.resolveSafePath(jobId, relPath);
    if (!fs.existsSync(full)) {
      throw new Error(`File not found: ${relPath}`);
    }
    const content = fs.readFileSync(full, "utf8");
    return { path: relPath, content, bytes: Buffer.byteLength(content, "utf8") };
  }

  listFiles(jobId: string, subDir = ""): Array<{ path: string; size: number; isDir: boolean }> {
    const base = subDir ? this.resolveSafePath(jobId, subDir) : this.getJobDir(jobId);
    const jobDir = this.getJobDir(jobId);
    if (!fs.existsSync(base)) return [];

    const results: Array<{ path: string; size: number; isDir: boolean }> = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 6 || results.length >= 200) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(jobDir, full);
        const stat = fs.lstatSync(full);
        results.push({ path: rel, size: stat.size, isDir: entry.isDirectory() });
        if (entry.isDirectory()) walk(full, depth + 1);
      }
    };
    walk(base, 0);
    return results;
  }
}
