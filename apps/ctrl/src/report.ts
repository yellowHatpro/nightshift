import type { CriticReview, Job, JobEvent } from "@nightshift/core";
import { reviewOf } from "./board.js";
import type { NightshiftDB } from "./db.js";

const DAY_MS = 24 * 3_600_000;
const MAX_MOMENTS = 300;
/** The last event of a task that goes back to the queue without an end. */
const WORK_ENDS = new Set(["agent.stopped", "agent.waits", "runner.stopped", "verification.failed"]);

/** The events that tell the story of a night. All other events are details of one task. */
const MOMENTS: Record<string, "start" | "good" | "warn" | "info"> = {
  "plan.ready": "info",
  "job.revision_requested": "info",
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
  paused: number;
  files: number;
  added: number;
  removed: number;
  /** Times that an agent stopped at a limit, and a different agent continued. */
  handovers: number;
  /** Changes that a different agent read, and the changes that it sent back. */
  reviewed: number;
  sentBack: number;
  agents: Array<{ name: string; tokens: number; costUsd: number; tasks: number }>;
  tasks: Array<{ id: string; title: string; repository?: string; agent?: string; reviewer?: string; result: "tested" | "done" | "needs_you" | "running" | "paused" | "waiting"; note?: string; change?: string; story: string; files: number; added: number; removed: number; branch?: string; pullRequest?: string }>;
  moments: Array<{ at: string; jobId: string; title: string; tone: "start" | "good" | "warn" | "info"; text: string }>;
  markdown: string;
}

const firstLine = (text: string | undefined, max = 220) => {
  const line = (text ?? "").trim().split("\n")[0]!;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The first line of a summary, without its Markdown signs. */
const plain = (text: string | undefined) => firstLine((text ?? "").trim().replace(/^(?:[-*+]|#+|\d+\.)\s+/, "").replaceAll(/\*\*|`/g, "")) || undefined;

const times = (n: number) => (n === 1 ? "one time" : `${n} times`);

/** What happened to the current revision of one task, in a few short sentences. `events` are in the order of time. */
function storyOf(job: Job, events: JobEvent[], review: CriticReview | undefined): string {
  const text: string[] = [];
  for (const e of events) {
    const [, first, reason, next] = (e.type === "agent.stopped" && /^(.+?) (reached|used|had) .*\. (.+) continued its work\.$/.exec(e.message)) || [];
    if (next) text.push(`${first} ${reason === "had" ? "had no login or no credit" : "stopped at its limit"}, and ${next} continued.`);
  }
  const isReview = (e: JobEvent) => e.type === "review.passed" || e.type === "review.failed";
  const reviewer = (e: JobEvent) => /^(.+?) reviewed the change/.exec(e.message)?.[1] ?? "A different agent";
  const failures = (list: JobEvent[]) => list.filter((e) => e.type === "verification.failed").length;
  const firstReview = events.findIndex(isReview);
  const before = failures(firstReview < 0 ? events : events.slice(0, firstReview));
  const after = firstReview < 0 ? 0 : failures(events.slice(firstReview));
  const isComplete = job.status === "COMPLETED";
  // A review starts only after the tests passed.
  if (before > 0) text.push(`The tests failed ${times(before)}${isComplete || firstReview >= 0 ? " first" : ""}.`);
  const reviews = events.filter(isReview);
  const sentBack = reviews.filter((e) => e.type === "review.failed");
  const last = reviews.at(-1);
  if (sentBack.length > 0) {
    text.push(`${reviewer(sentBack[0]!)} found a problem${sentBack.length > 1 ? ` ${sentBack.length} times` : ""}.`);
    if (after > 0) text.push(`Then the tests failed ${times(after)}.`);
    if (last?.type === "review.passed") text.push(`${job.agent ?? "The agent"} repaired it.`);
    else if (isComplete && review?.verdict !== "REVISE") text.push("The last change has no review.");
    else if (job.acceptance === "ACCEPTED") text.push("You accepted the change.");
  } else if (last) text.push(`${reviewer(last)} found no problem.`);
  if (isComplete && job.repository) text.push("The tests passed.");
  if (isMarkedDone(job)) text.push("You marked this task as done.");
  return text.join(" ");
}

function momentText(event: JobEvent, job: Job): string {
  // Only a task in a repository has real tests.
  if (event.type === "job.revision_requested") return "You asked for changes.";
  if (event.type === "job.completed") return job.repository ? "Done. The tests passed." : "Done.";
  return firstLine(event.message);
}

/** The user moved it to Done, but Nightshift did not complete it. */
const isMarkedDone = (j: Job) => j.status !== "COMPLETED" && Boolean(j.place?.held) && j.place?.column === "done";

const isRunning = (j: Job) => ["RUNNING", "PLANNING", "VERIFYING"].includes(j.status);

function resultOf(job: Job): NightReport["tasks"][number]["result"] {
  if (job.status === "COMPLETED") return job.repository ? "tested" : "done";
  if (job.status === "READY") return "waiting";
  if (isRunning(job) || job.status === "QUEUED") return "running";
  if (job.place?.paused) return "paused";
  return isMarkedDone(job) ? "done" : "needs_you";
}

/** What the agents did in the 24 hours before the last work ended. It uses saved facts only, and no model. */
export function buildReport(db: NightshiftDB, now = Date.now()): NightReport {
  const started = db.listJobs(200).filter((j) => j.startedAt && j.status !== "CANCELLED");
  // A task that waits in the queue again has no end time, so its last work gives the time.
  const workedUntil = (j: Job) =>
    Math.max(
      Date.parse(j.startedAt!),
      ...db.listAgentUseForJob(j.id).map((u) => Date.parse(u.endedAt)),
      ...db.listEventsForJob(j.id, 5000).filter((e) => WORK_ENDS.has(e.type)).map((e) => Date.parse(e.createdAt)),
    );
  const ends = new Map(started.map((j) => [j.id, isRunning(j) ? now : j.completedAt ? Date.parse(j.completedAt) : workedUntil(j)]));
  const lastWork = (j: Job) => ends.get(j.id)!;
  const end = Math.max(...ends.values());
  const since = end - DAY_MS;
  // The combined work of a goal is the result. Its parts would count the same files again.
  const all = started.filter((j) => lastWork(j) >= since).sort((a, b) => lastWork(a) - lastWork(b));
  // Until the parts are combined, the parts are the result.
  const jobs = all.filter((j) => !j.goalId || !all.some((goal) => goal.id === j.goalId));

  const agents = new Map<string, { name: string; tokens: number; costUsd: number; jobs: Set<string> }>();
  const moments: NightReport["moments"] = [];
  const stories = new Map<string, string>();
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
    // An earlier revision, or an earlier run from the first step, is not the story of this change.
    const revised = events.map((e) => e.type).lastIndexOf("job.revision_requested");
    const from = Math.max(since, Date.parse(job.startedAt!));
    stories.set(job.id, storyOf(job, events.slice(revised + 1).filter((e) => Date.parse(e.createdAt) >= from), reviewOf(db, job.id)));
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
    const changed = job.changes?.files ?? [];
    return {
      id: job.id,
      title: job.title,
      repository: job.repository?.name,
      agent: job.agent,
      reviewer: review?.verdict === "PASS" ? review.model : undefined,
      result,
      note: result === "needs_you" ? plain(job.error ?? job.summary) : undefined,
      change: job.status === "COMPLETED" ? plain(job.summary) : undefined,
      story: stories.get(job.id) ?? "",
      files: changed.length,
      added: changed.reduce((sum, f) => sum + f.added, 0),
      removed: changed.reduce((sum, f) => sum + f.removed, 0),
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
    paused: count("paused"),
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

/** The result in one sentence, without the numbers that are zero. */
const resultLine = (r: Pick<NightReport, "tested" | "done" | "needsYou">) =>
  [
    (r.tested > 0 || r.done + r.needsYou === 0) && `${plural(r.tested, "task")} done${r.tested > 0 ? " and tested" : ""}`,
    r.done > 0 && `${r.done} done without tests`,
    r.needsYou > 0 && `${r.needsYou} for you to check`,
  ]
    .filter(Boolean)
    .join(", ");

/** A short text that the user can paste into a chat or an issue. */
function toMarkdown(r: Omit<NightReport, "markdown">): string {
  if (!r.to) return "# Nightshift report\n\nNo task started yet.";
  const section = (title: string, lines: string[]) => lines.length > 0 && `## ${title}\n${lines.join("\n")}`;
  const line = (t: NightReport["tasks"][number]) => {
    const text = t.note ?? t.change;
    const details = [t.agent && `By ${t.agent}.`, t.story, t.pullRequest ?? (t.branch && `Branch \`${t.branch}\``)].filter(Boolean).join(" ");
    return `- **${t.title}**${text ? `: ${text}` : ""}${details ? `\n  - ${details}` : ""}`;
  };
  const of = (result: NightReport["tasks"][number]["result"]) => r.tasks.filter((t) => t.result === result).map(line);
  const facts = [
    r.files > 0 && `- ${plural(r.files, "file")} changed (+${r.added} -${r.removed})`,
    r.reviewed > 0 && `- ${plural(r.reviewed, "review")} by a different agent${r.sentBack > 0 ? `, ${r.sentBack} found a problem` : ""}`,
    r.handovers > 0 && `- ${plural(r.handovers, "handover")} to a different agent`,
  ].filter(Boolean);
  return [
    `# Nightshift report, ${r.to.slice(0, 10)}`,
    `**${resultLine(r)}**`,
    facts.join("\n"),
    section("For you to check", of("needs_you")),
    section("Done and tested", of("tested")),
    section("Done without tests", of("done")),
    section("Still in progress", of("running")),
    section("Paused", of("paused")),
    section("Waits for the next night", of("waiting")),
    section("Agents", r.agents.map((a) => `- ${a.name}: ${a.tokens.toLocaleString("en-US")} tokens, ${plural(a.tasks, "task")}`)),
  ]
    .filter(Boolean)
    .join("\n\n");
}
