import type { Job, JobEvent } from "@nightshift/core";
import { reviewOf } from "./board.js";
import type { NightshiftDB } from "./db.js";

const DAY_MS = 24 * 3_600_000;
const MAX_MOMENTS = 60;

/** The events that tell the story of a night. All other events are details of one task. */
const MOMENTS: Record<string, "start" | "good" | "warn" | "info"> = {
  "plan.ready": "info",
  "agent.stopped": "warn",
  "agent.waits": "warn",
  "runner.stopped": "warn",
  "verification.failed": "warn",
  "review.passed": "good",
  "review.failed": "warn",
  "job.completed": "good",
  "job.stopped": "warn",
  "job.failed": "warn",
  "job.paused": "info",
};

export interface NightReport {
  /** The time of the first and the last work. Missing when no task started yet. */
  from?: string;
  to?: string;
  tested: number;
  /** Completed tasks without a repository. They have no tests. */
  done: number;
  needsYou: number;
  running: number;
  files: number;
  added: number;
  removed: number;
  /** Times that an agent stopped at a limit, and a different agent continued. */
  handovers: number;
  /** Changes that a different agent read, and the changes that it sent back. */
  reviewed: number;
  sentBack: number;
  agents: Array<{ name: string; tokens: number; costUsd: number; tasks: number }>;
  tasks: Array<{ id: string; title: string; repository?: string; agent?: string; reviewer?: string; result: "tested" | "done" | "needs_you" | "running" | "waiting"; note?: string; branch?: string; pullRequest?: string }>;
  moments: Array<{ at: string; jobId: string; title: string; tone: "start" | "good" | "warn" | "info"; text: string }>;
  markdown: string;
}

const firstLine = (text: string | undefined, max = 220) => {
  const line = (text ?? "").trim().split("\n")[0]!;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function momentText(event: JobEvent, job: Job): string {
  // Only a task in a repository has real tests.
  if (event.type === "job.completed") return job.repository ? "Done. The tests passed." : "Done.";
  return firstLine(event.message);
}

const isRunning = (j: Job) => ["RUNNING", "PLANNING", "VERIFYING"].includes(j.status);

function resultOf(job: Job): NightReport["tasks"][number]["result"] {
  if (job.status === "COMPLETED") return job.repository ? "tested" : "done";
  if (job.status === "READY") return "waiting";
  return isRunning(job) || job.status === "QUEUED" ? "running" : "needs_you";
}

/** What the agents did in the 24 hours before the last work ended. It uses saved facts only, and no model. */
export function buildReport(db: NightshiftDB, now = Date.now()): NightReport {
  const lastWork = (j: Job) => (isRunning(j) ? now : Date.parse(j.completedAt ?? j.startedAt!));
  const started = db.listJobs(200).filter((j) => j.startedAt && j.status !== "CANCELLED");
  const end = Math.max(...started.map(lastWork));
  const since = end - DAY_MS;
  // The combined work of a goal is the result. Its parts would count the same files again.
  const all = started.filter((j) => lastWork(j) >= since).sort((a, b) => lastWork(a) - lastWork(b));
  // Until the parts are combined, the parts are the result.
  const jobs = all.filter((j) => !j.goalId || !all.some((goal) => goal.id === j.goalId));

  const agents = new Map<string, { name: string; tokens: number; costUsd: number; jobs: Set<string> }>();
  const moments: NightReport["moments"] = [];
  let handovers = 0;
  let reviewed = 0;
  let sentBack = 0;
  for (const job of all) {
    const uses = db.listAgentUseForJob(job.id).filter((u) => Date.parse(u.endedAt) >= since);
    for (const use of uses) {
      const agent = agents.get(use.agent) ?? { name: use.agent, tokens: 0, costUsd: 0, jobs: new Set() };
      agent.tokens += use.tokens;
      agent.costUsd += use.costUsd;
      agent.jobs.add(job.id);
      agents.set(use.agent, agent);
    }
    const events = db.listEventsForJob(job.id, 5000);
    // A task that continued from an earlier night starts at its first step in this period.
    const isNew = Date.parse(job.startedAt!) >= since;
    const startedAt = isNew ? job.startedAt : events.find((e) => e.type === "task.started" && Date.parse(e.createdAt) >= since)?.createdAt;
    if (startedAt) moments.push({ at: startedAt, jobId: job.id, title: job.title, tone: "start", text: isNew ? "Work started." : "Work continued." });
    for (const event of events) {
      if (Date.parse(event.createdAt) < since) continue;
      if (event.type === "agent.stopped" && / continued its work\.$/.test(event.message)) handovers += 1;
      if (event.type === "review.passed" || event.type === "review.failed") reviewed += 1;
      if (event.type === "review.failed") sentBack += 1;
      // Only the plan of a goal waits for the user. Each other task has a fixed plan.
      const tone = event.type === "plan.ready" && !job.goal ? undefined : MOMENTS[event.type];
      if (tone) moments.push({ at: event.createdAt, jobId: job.id, title: job.title, tone, text: momentText(event, job) });
    }
  }
  moments.sort((a, b) => a.at.localeCompare(b.at));

  const tasks = jobs.map((job): NightReport["tasks"][number] => {
    const result = resultOf(job);
    const review = reviewOf(db, job.id);
    return {
      id: job.id,
      title: job.title,
      repository: job.repository?.name,
      agent: job.agent,
      reviewer: review?.verdict === "PASS" ? review.model : undefined,
      result,
      note: firstLine(result === "needs_you" ? (job.error ?? job.summary) : job.summary) || undefined,
      branch: job.changes?.branch,
      pullRequest: job.pullRequest?.url,
    };
  });
  const files = jobs.flatMap((j) => j.changes?.files ?? []);
  const count = (result: NightReport["tasks"][number]["result"]) => tasks.filter((t) => t.result === result).length;

  const report: Omit<NightReport, "markdown"> = {
    from: all.length > 0 ? new Date(Math.max(since, Math.min(...all.map((j) => Date.parse(j.startedAt!))))).toISOString() : undefined,
    to: all.length > 0 ? new Date(end).toISOString() : undefined,
    tested: count("tested"),
    done: count("done"),
    needsYou: count("needs_you"),
    running: count("running"),
    files: files.length,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    handovers,
    reviewed,
    sentBack,
    agents: [...agents.values()].map(({ jobs: done, ...a }) => ({ ...a, tasks: done.size })).sort((a, b) => b.tokens - a.tokens),
    tasks,
    moments: moments.slice(-MAX_MOMENTS),
  };
  return { ...report, markdown: toMarkdown(report) };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A short text that the user can paste into a chat or an issue. */
function toMarkdown(r: Omit<NightReport, "markdown">): string {
  if (!r.to) return "# Nightshift report\n\nNo task started yet.";
  const section = (title: string, lines: string[]) => (lines.length > 0 ? `\n## ${title}\n${lines.map((l) => `- ${l}`).join("\n")}\n` : "");
  const line = (t: NightReport["tasks"][number]) =>
    [
      `**${t.title}**`,
      t.agent && ` by ${t.agent}`,
      t.reviewer && `, reviewed by ${t.reviewer}`,
      t.pullRequest ? ` (${t.pullRequest})` : t.branch && ` (\`${t.branch}\`)`,
      t.result === "needs_you" && t.note && `: ${t.note}`,
    ]
      .filter(Boolean)
      .join("");
  const of = (result: NightReport["tasks"][number]["result"]) => r.tasks.filter((t) => t.result === result).map(line);
  return [
    `# Nightshift report, ${r.to.slice(0, 10)}\n`,
    `- ${plural(r.tested, "task")} done and tested, ${r.done > 0 ? `${r.done} done without tests, ` : ""}${r.needsYou} for you to check`,
    `- ${plural(r.files, "file")} changed (+${r.added} -${r.removed})`,
    r.reviewed > 0 && `- ${plural(r.reviewed, "review")} by a different agent, ${r.sentBack} sent back`,
    r.handovers > 0 && `- ${plural(r.handovers, "handover")} at a limit`,
    section("Done and tested", of("tested")),
    section("Done without tests", of("done")),
    section("For you to check", of("needs_you")),
    section("Still in progress", of("running")),
    section("Waits for the next night", of("waiting")),
    section("Agents", r.agents.map((a) => `${a.name}: ${a.tokens.toLocaleString("en-US")} tokens, ${plural(a.tasks, "task")}`)),
  ]
    .filter(Boolean)
    .join("\n")
    .trim();
}
