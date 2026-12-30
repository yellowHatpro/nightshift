import process from "node:process";
import { runCommand } from "./process.js";
import type { Repository } from "./workspace.js";

export type PullRequestResult = { url: string; opened: boolean } | { error: string };

/** The push uses the user's own login, so it needs the normal environment. Agents and tests never get it. */
const userEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NIGHTSHIFT|GIT)_/.test(name))),
  GIT_TERMINAL_PROMPT: "0",
  GH_PROMPT_DISABLED: "1",
});

/** Returns "owner/name" when the repository comes from GitHub. */
export async function githubName(repo: Repository): Promise<string | undefined> {
  const { code, stdout } = await runCommand("git", ["config", "--get", "remote.origin.url"], { cwd: repo.root });
  if (code !== 0) return undefined;
  return /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(stdout.trim())?.[1];
}

/** Pushes the branch of one task and opens a draft pull request. This runs only after the user asks for it on the board. */
export async function openPullRequest(repo: Repository, github: string, order: { jobId: string; title: string; body: string }): Promise<PullRequestResult> {
  const branch = `nightshift/${order.jobId}`;
  const options = { cwd: repo.root, env: userEnv(), timeoutMs: 40_000 };
  const push = await runCommand(
    "git",
    ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`],
    options,
  );
  if (push.code !== 0) {
    console.error(push.output.trim());
    return { error: "Git could not push the branch. The window of the runner shows the reason." };
  }

  const isUrl = (text: string) => /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(text)?.[0];
  try {
    // The user can ask again after a lost answer.
    const known = await runCommand("gh", ["pr", "view", branch, "--repo", github, "--json", "url,state", "--jq", 'select(.state == "OPEN") | .url'], options);
    const made =
      known.code === 0 && isUrl(known.stdout)
        ? known
        : await runCommand("gh", ["pr", "create", "--draft", "--repo", github, "--head", branch, "--title", order.title, "--body-file", "-"], { ...options, input: order.body });
    const url = isUrl(made.stdout);
    if (made.code === 0 && url) return { url, opened: true };
    console.error(made.output.trim());
  } catch {
    console.error("The GitHub CLI (gh) is not installed, so the runner only pushed the branch.");
  }
  return { url: `https://github.com/${github}/pull/new/${branch}`, opened: false };
}
