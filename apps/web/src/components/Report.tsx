import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type NightReport } from "../api";
import { clock, SourceMark, tokens, useAction } from "../ui";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What the agents did in the last night, with a text that the user can copy. */
export function Report({ version, onOpen }: { version: number; onOpen: (id: string) => void }) {
  const [report, setReport] = useState<NightReport>();
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const { error, run } = useAction();
  useEffect(() => void run(async () => setReport(await api.report())), [version]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!report?.to) return null;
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
  const moments = all ? report.moments : report.moments.slice(-8);
  const facts = [
    report.files > 0 && `${count(report.files, "file")} changed`,
    report.reviewed > 0 && `${count(report.reviewed, "review")} by a different agent`,
    report.handovers > 0 && `${count(report.handovers, "handover")} at a limit`,
    report.running > 0 && `${report.running} in progress`,
  ].filter(Boolean);

  return (
    <section className="agent report">
      <header>
        <h2>Last night</h2>
        <small>{new Date(report.from!).toLocaleDateString([], { month: "short", day: "numeric" })}, {clock(report.from!)} to {clock(report.to)}</small>
        <button type="button" className="button push" onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy report"}
        </button>
      </header>
      <p className="report-line">
        <strong>{count(report.tested, "task")} done{report.tested > 0 && " and tested"}</strong>
        {report.done > 0 && <span>, {report.done} done without tests</span>}
        {report.needsYou > 0 && <span>, {report.needsYou} for you to check</span>}
      </p>
      {facts.length > 0 && <p className="muted">{facts.join(" · ")}</p>}
      {report.agents.length > 0 && (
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
      )}
      {moments.length > 0 && (
        <ol className="moments" aria-label="What happened">
          {moments.map((m, i) => (
            <li key={`${m.at}-${i}`} className={`moment-${m.tone}`}>
              <time>{clock(m.at)}</time>
              <span>
                <button type="button" className="brief-title" onClick={() => onOpen(m.jobId)}>{m.title}</button> {m.text}
              </span>
            </li>
          ))}
        </ol>
      )}
      {report.moments.length > 8 && (
        <button type="button" className="button report-more" onClick={() => setAll(!all)}>
          {all ? "Show less" : `Show all ${report.moments.length}`}
        </button>
      )}
    </section>
  );
}
