import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { cleanEnv, runCommand } from "../process.js";

/**
 * A macOS sandbox for agents that have none.
 * The agent and all its commands can write only in the copy, its scratch folder, and the listed paths.
 * They cannot read common key files or the folders of other agents.
 * They can read other files of the user, and they have network access, because the agent must reach its model.
 */
const PROFILE = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "FOLDER")) (subpath (param "SCRATCH")) (subpath "/dev"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))`;

const PRIVATE = [
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", ".npmrc", ".git-credentials", ".config/gh", ".config/gcloud",
  ".claude", ".claude.json", ".codex", ".agents", ".kiro", ".gemini", ".pi/agent/auth.json", ".pi/agent/sessions", ".local/share/opencode", ".config/opencode",
  ".zsh_history", ".bash_history", "Library/Keychains", "Library/Application Support", "Library/Cookies",
];

export interface SandboxPaths {
  folder: string;
  scratch: string;
  /** The folder with the login of this agent. */
  readable: string;
  /** Files that the agent must change, for example to renew its login. Each path also permits names that start with it. */
  writable?: string[];
}

export function sandboxed(command: string, args: string[], { folder, scratch, readable, writable = [] }: SandboxPaths): [string, string[]] {
  const params = [`FOLDER=${fs.realpathSync(folder)}`, `SCRATCH=${fs.realpathSync(scratch)}`];
  const rules = [PROFILE];
  const quote = (p: string) => JSON.stringify(p);
  // The last rule that matches a path decides.
  for (const p of PRIVATE) rules.push(`(deny file-read* file-write* (subpath ${quote(path.join(os.homedir(), p))}))`);
  rules.push(`(allow file-read* (subpath ${quote(readable)}))`);
  for (const p of writable) rules.push(`(allow file-write* (prefix ${quote(p)}))`);
  return ["/usr/bin/sandbox-exec", ["-p", rules.join("\n"), ...params.flatMap((p) => ["-D", p]), command, ...args]];
}

/** Proves that the sandbox works here: a write in the folder succeeds, and a write outside it fails. */
export async function sandboxWorks(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-sandbox-"));
  try {
    const [folder, scratch] = ["folder", "scratch"].map((name) => path.join(root, name)) as [string, string];
    fs.mkdirSync(folder);
    fs.mkdirSync(scratch);
    const [command, args] = sandboxed("/bin/sh", ["-c", "echo x > in.txt; echo x > ../out.txt"], { folder, scratch, readable: folder });
    await runCommand(command, args, { cwd: folder, env: cleanEnv(), timeoutMs: 10_000 });
    return fs.existsSync(path.join(folder, "in.txt")) && !fs.existsSync(path.join(root, "out.txt"));
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The environment of an agent in the sandbox. The home folder is empty, so the agent does not load the personal
 * skills, instructions, and MCP servers of the user, and does not send them to its model.
 */
export function privateEnv(scratch: string): NodeJS.ProcessEnv {
  const home = path.join(scratch, "home");
  const tmp = path.join(scratch, "tmp");
  for (const dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true });
  const env = cleanEnv({ forAgent: true });
  // These tools look in the home folder for their programs.
  for (const [name, folder] of Object.entries({ PYENV_ROOT: ".pyenv", CARGO_HOME: ".cargo", RUSTUP_HOME: ".rustup" })) {
    const real = path.join(os.homedir(), folder);
    if (!env[name] && fs.existsSync(real)) env[name] = real;
  }
  for (const name of Object.keys(env)) if (name.startsWith("XDG_")) delete env[name];
  return { ...env, HOME: home, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}
