import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { cleanEnv, runCommand } from "./process.js";

const MAX_DIFF = 200_000;
/** Only branches of Nightshift can be added to a copy. */
const JOB_BRANCH = /^nightshift\/job_[0-9a-f]{8}$/;

export interface Repository {
  name: string;
  root: string;
  gitDir: string;
}

export interface Changes {
  branch: string;
  files: Array<{ path: string; added: number; removed: number }>;
}

async function git(args: string[], cwd?: string): Promise<string> {
  const res = await runCommand("git", args, { cwd, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0" } });
  if (res.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-"))} failed: ${res.output.trim().slice(-500)}`);
  return res.stdout.trim();
}

export async function openRepository(folder: string): Promise<Repository> {
  const root = await git(["rev-parse", "--show-toplevel"], path.resolve(folder)).catch(() => {
    throw new Error(`${folder} is not a Git repository`);
  });
  const gitDir = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  await git(["rev-parse", "--verify", "HEAD"], root).catch(() => {
    throw new Error(`${folder} has no commit yet`);
  });
  return { name: path.basename(root), root, gitDir };
}

/**
 * The folder for the copies. It is not in the home folder, because agents also read instructions and skills
 * from all the folders above the one that they work in.
 */
function privateFolder(): string {
  const folder = process.env.NIGHTSHIFT_HOME ?? `/var/tmp/nightshift-${os.userInfo().uid}`;
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(folder);
  if (!info.isDirectory() || info.uid !== os.userInfo().uid) throw new Error(`Another user owns ${folder}. Set NIGHTSHIFT_HOME to a different folder.`);
  fs.chmodSync(folder, 0o700);
  return folder;
}

/**
 * A separate copy of a repository for one job, on its own branch.
 * The folder and the branch that the user works in do not change, and nothing is pushed.
 */
export class Workspace {
  readonly folder: string;
  /** Temporary files of the agent. */
  readonly scratch: string;
  readonly branch: string;
  private readonly base: string;
  private readonly inCopy: string[];
  private isNewBranch = false;

  constructor(
    private readonly repo: Repository,
    private readonly jobId: string,
  ) {
    const home = privateFolder();
    this.folder = path.join(home, "copies", repo.name, jobId);
    this.scratch = path.join(home, "scratch", jobId);
    this.branch = `nightshift/${jobId}`;
    // Marks the start commit. The name must not end with the branch name, or Git cannot tell them apart.
    this.base = `refs/nightshift-start/${jobId}`;
    // The agent can write to the .git file and to hooks in the copy, so do not read the Git settings from there.
    this.inCopy = [
      `--git-dir=${path.join(repo.gitDir, "worktrees", jobId)}`,
      `--work-tree=${this.folder}`,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Nightshift",
      "-c",
      "user.email=nightshift@localhost",
    ];
  }

  private inRepo(...args: string[]): Promise<string> {
    return git(["-c", "core.hooksPath=/dev/null", ...args], this.repo.root);
  }

  /** Makes a new, empty scratch folder. */
  newScratch(): string {
    fs.rmSync(this.scratch, { recursive: true, force: true });
    fs.mkdirSync(this.scratch, { recursive: true });
    return this.scratch;
  }

  /** Makes the copy, or opens the one from the attempt before. Returns true when the copy is new. */
  async open(startFrom?: string): Promise<boolean> {
    if (fs.existsSync(path.join(this.folder, ".git"))) {
      await this.save("Save interrupted work");
      return false;
    }
    await this.inRepo("worktree", "prune");
    fs.mkdirSync(path.dirname(this.folder), { recursive: true });
    const hasBranch = await this.inRepo("rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}`).catch(() => "");
    if (hasBranch) {
      await this.inRepo("worktree", "add", this.folder, this.branch);
    } else {
      const start = await this.inRepo("rev-parse", "--verify", `${startFrom ?? "HEAD"}^{commit}`);
      await this.inRepo("worktree", "add", "-b", this.branch, this.folder, start);
      await this.inRepo("update-ref", this.base, start);
      this.isNewBranch = true;
    }
    return true;
  }

  /**
   * Adds the work of other branches, and returns the files that have a conflict.
   * The conflict marks go into the commit, so that an agent can see and repair them, also in a later run.
   * With `asStart`, the changes of this job do not include the added work.
   */
  async merge(branches: string[], asStart: boolean): Promise<string[]> {
    const conflicts: string[] = [];
    for (const branch of branches) {
      if (!JOB_BRANCH.test(branch)) throw new Error("Nightshift can add only its own branches");
      try {
        await git([...this.inCopy, "-c", "merge.conflictStyle=merge", "merge", "--quiet", "--no-edit", branch], this.folder);
      } catch (err) {
        const files = (await git([...this.inCopy, "diff", "--name-only", "--diff-filter=U", "-z"], this.folder)).split("\0").filter(Boolean);
        // Without a conflict, Git could not do the merge, for example because the branch is on a different computer.
        if (files.length === 0) throw err;
        conflicts.push(...files);
        await git([...this.inCopy, "add", "--all"], this.folder);
        await git([...this.inCopy, "commit", "--quiet", "--no-verify", "-m", `Add ${branch}`], this.folder);
      }
    }
    if (asStart && this.isNewBranch) await this.inRepo("update-ref", this.base, `refs/heads/${this.branch}`);
    return [...new Set([...conflicts, ...(await this.conflicts())])];
  }

  /** The files of the branch that still have conflict marks from merge(). */
  async conflicts(): Promise<string[]> {
    const branch = `refs/heads/${this.branch}`;
    // Git ends with an error when it finds nothing.
    const found = await this.inRepo("grep", "-l", "-z", "-E", "^>{7} nightshift/job_[0-9a-f]{8}", branch, "--").catch(() => "");
    return found.split("\0").filter(Boolean).map((file) => file.slice(branch.length + 1));
  }

  /** Removes the copy and its branch, so nothing of the run stays. Only for a run that must not change code. */
  async discard(): Promise<void> {
    // A part can be missing, because an earlier run stopped in the middle.
    await this.close().catch(() => undefined);
    await this.inRepo("worktree", "prune");
    await this.inRepo("branch", "-D", this.branch).catch(() => undefined);
    await this.inRepo("update-ref", "-d", this.base).catch(() => undefined);
    if (fs.existsSync(this.folder)) throw new Error(`The folder ${path.basename(this.folder)} is still there`);
  }

  /** Commits all changes to the branch of the job. */
  async save(message: string): Promise<void> {
    await git([...this.inCopy, "add", "--all"], this.folder);
    const changed = await git([...this.inCopy, "status", "--porcelain"], this.folder);
    if (changed) await git([...this.inCopy, "commit", "--quiet", "--no-verify", "-m", message], this.folder);
  }

  /** Everything that the job changed since it started, from all its attempts. */
  async changes(): Promise<{ changes: Changes; diff: string }> {
    const range = [this.base, `refs/heads/${this.branch}`, "--"];
    const numbers = await this.inRepo("diff", "--numstat", "--no-renames", "-z", ...range);
    const files = numbers
      .split("\0")
      .filter(Boolean)
      .slice(0, 2000)
      .map((line) => {
        const [added = "", removed = "", ...name] = line.split("\t");
        // Git writes "-" for a binary file.
        return { path: name.join("\t").slice(0, 1000), added: Number(added) || 0, removed: Number(removed) || 0 };
      });
    let diff = await this.inRepo("diff", "--no-renames", "--no-ext-diff", "--no-textconv", ...range);
    if (diff.length > MAX_DIFF) diff = `${diff.slice(0, MAX_DIFF)}\n\nThe rest is not shown. See branch ${this.branch}.`;
    return { changes: { branch: this.branch, files }, diff };
  }

  /** The files of the branch as a tar.gz file in Base64, or undefined when they are too large for the worker. */
  async archive(maxBytes = 5_000_000): Promise<string | undefined> {
    const file = path.join(this.scratch, "branch.tar.gz");
    await this.inRepo("archive", "--format=tar.gz", `--output=${file}`, `refs/heads/${this.branch}`);
    return fs.statSync(file).size > maxBytes ? undefined : fs.readFileSync(file).toString("base64");
  }

  /** Removes the copy, so the user can open the branch in the normal folder. The branch keeps the work. */
  async close(): Promise<void> {
    fs.rmSync(this.scratch, { recursive: true, force: true });
    await this.inRepo("worktree", "remove", "--force", this.folder);
  }
}
