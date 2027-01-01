import { Check, ChevronRight, Copy } from "lucide-react";
import { useState } from "react";
import type { BoardCard, NightReport } from "../api";
import { clock, SourceMark, tokens, useAction } from "../ui";
import { CardActions } from "./Card";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const SHOWN = 6;
type Task = NightReport["tasks"][number];

interface Props {
  report: NightReport;
  cards: BoardCard[];
  onOpen: (id: string) => void;
}

/** What the agents did in the last night, with a text that the user can copy. */
export function Report({ report, cards, onOpen }: Props) {
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const { error, run } = useAction();

  if (!report.to) return null;
  const copy = () =>
    run(async () => {
      try {
        await navigator.clipboard.writeText(report.markdown);
      } catch {
        throw new Error("The browser did not permit the copy");
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  const most = Math.max(1, ...report.agents.map((a) => a.tokens));
  const facts = [
    report.files > 0 && `${count(report.files, "file")} changed`,
    report.reviewed > 0 && `${count(report.reviewed, "review")} by a different agent`,
    report.handovers > 0 && `${count(report.handovers, "handover")} to a different agent`,
    report.running > 0 && `${report.running} in progress`,
    report.paused > 0 && `${report.paused} paused`,
  ].filter(Boolean);
  // The newest work comes first.
  const of = (...results: Task["result"][]) => report.tasks.filter((t) => results.includes(t.result)).reverse();
  const needsYou = of("needs_you");
  const done = of("tested", "done");
  const row = (t: Task) => (
    <TaskRow key={t.id} task={t} card={cards.find((c) => c.id === t.id)} moments={report.moments.filter((m) => m.jobId === t.id)} onOpen={onOpen} />
  );

  return (
    <section className="agent report">
      <header>
        <h2>Last night</h2>
        <small>{new Date(report.from!).toLocaleDateString([], { month: "short", day: "numeric" })}, {clock(report.from!)} to {clock(report.to)}</small>
        <button type="button" className="button push" onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy report"}
        </button>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="report-line">
        <strong>{count(report.tested, "task")} done{report.tested > 0 && " and tested"}</strong>
        {report.done > 0 && <span>, {report.done} done without tests</span>}
        {report.needsYou > 0 && <span>, {report.needsYou} for you to check</span>}
      </p>
      {facts.length > 0 && <p className="muted">{facts.join(" · ")}</p>}
      {needsYou.length > 0 && (
        <div className="report-group">
          <h3>For you to check</h3>
          {needsYou.map(row)}
        </div>
      )}
      {done.length > 0 && (
        <div className="report-group">
          <h3>Done</h3>
          {(all ? done : done.slice(0, SHOWN)).map(row)}
          {done.length > SHOWN && (
            <button type="button" className="button report-more" onClick={() => setAll(!all)}>
              {all ? "Show less" : `Show all ${done.length}`}
            </button>
          )}
        </div>
      )}
      {report.agents.length > 0 && (
        <div className="report-group">
          <h3>Agents</h3>
          <ul className="report-agents">
            {report.agents.map((a) => (
              <li key={a.name}>
                <SourceMark name={a.name} />
                <span>{a.name}</span>
                <i className="report-bar"><i style={{ width: `${(a.tokens / most) * 100}%` }} /></i>
                <small>{tokens(a.tokens)} tokens · {count(a.tasks, "task")}</small>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** One task in one row. It opens to show each step and the decision of the user. */
function TaskRow({ task, card, moments, onOpen }: { task: Task; card?: BoardCard; moments: NightReport["moments"]; onOpen: Props["onOpen"] }) {
  const text = task.note ?? task.change;
  return (
    <details className={`report-task report-${task.result}`} open={task.result === "needs_you"}>
      <summary>
        {task.agent ? <SourceMark name={task.agent} /> : <i />}
        <span>
          <b>{task.title}</b>
          {text && <span>{text}</span>}
          {task.story && task.result !== "needs_you" && <small>{task.story}</small>}
        </span>
        {task.files > 0 && <small className="report-diff">{count(task.files, "file")} +{task.added} −{task.removed}</small>}
        <ChevronRight size={14} aria-hidden />
      </summary>
      <div>
        {/* The reason is in the row already, so the steps would only repeat it. */}
        {task.result !== "needs_you" && moments.length > 0 && (
          <ol className="moments" aria-label="What happened">
            {moments.map((m, i) => (
              <li key={`${m.at}-${i}`} className={`moment-${m.tone}`}>
                <time>{clock(m.at)}</time>
                <span>{m.text}</span>
              </li>
            ))}
          </ol>
        )}
        {card && <CardActions card={card} />}
        <button type="button" className="brief-title" onClick={() => onOpen(task.id)}>Open the task</button>
      </div>
    </details>
  );
}
