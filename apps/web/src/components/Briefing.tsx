import { useEffect, useState } from "react";
import { api, type BoardCard, type NightReport } from "../api";
import { useAction } from "../ui";
import { CardActions } from "./Card";
import { Report } from "./Report";

interface Props {
  version: number;
  cards: BoardCard[];
  onOpen: (id: string) => void;
}

export function Briefing({ version, cards, onOpen }: Props) {
  const [brief, setBrief] = useState<Awaited<ReturnType<typeof api.briefing>>>();
  const [report, setReport] = useState<NightReport>();
  const [problem, setProblem] = useState("");
  const [receipt, setReceipt] = useState("");
  const [revision, reload] = useState(0);
  const { busy, error, run } = useAction();

  useEffect(() => {
    let active = true;
    Promise.all([api.briefing(), api.report()]).then(([data, night]) => {
      if (active) {
        setBrief(data);
        setReport(night);
        setProblem("");
      }
    }, (e: Error) => { if (active) setProblem(e.message); });
    return () => { active = false; };
  }, [version, revision]);

  if (problem) return <p className="notice" role="alert">{problem} <button className="button" onClick={() => reload((n) => n + 1)}>Retry</button></p>;
  if (!brief || !report) return <p className="empty">Loading briefing…</p>;

  const labels = brief.pendingActions.filter((a) => a.reversibleLabel).map((a) => a.id);
  // The user accepts a part together with its goal.
  const reviews = brief.completedBriefs.filter(({ job }) => !job.goalId && job.acceptance === "PENDING_REVIEW" && !report.tasks.some((t) => t.id === job.id));
  const approvals = brief.pendingActions.length;
  const decide = (send: () => Promise<string[]>) => run(async () => {
    setReceipt("");
    try {
      const statuses = await send();
      const count = (status: string) => statuses.filter((s) => s === status).length;
      setReceipt([
        count("APPROVED_EXECUTED") && `${count("APPROVED_EXECUTED")} sent`,
        count("REJECTED") && "Rejected",
        count("SIMULATED") && `${count("SIMULATED")} simulated (nothing sent)`,
        count("FAILED") && `${count("FAILED")} failed. Check the task before retrying.`,
        count("SKIPPED") && `${count("SKIPPED")} skipped`,
      ].filter(Boolean).join(" · "));
    } finally {
      reload((n) => n + 1);
    }
  });

  return (
    <div className="agents briefing">
      <Report report={report} cards={cards} onOpen={onOpen} />
      {!report.to && !approvals && !reviews.length && <p className="empty">The report of the night shows here after the first task.</p>}
      {(approvals > 0 || receipt || error) && <section className="agent">
        <header>
          <h2>Pending approvals · {approvals}</h2>
          {labels.length > 0 && (
            <button className="button button-primary push" disabled={busy}
              onClick={() => decide(async () => (await api.approveLabels(labels)).results.map((r) => r.status))}>
              Approve all reversible labels ({labels.length})
            </button>
          )}
        </header>
        {error && <p className="error" role="alert">{error}</p>}
        {receipt && <p role="status">{receipt}</p>}
        {brief.pendingActions.map((a) => (
          <article key={a.id}>
            <button className="brief-title" onClick={() => onOpen(a.jobId)}>{a.jobTitle}</button>
            <p>{a.title}</p>
            <small className="muted">{a.connector} · {a.method} {a.endpoint}</small>
            <details>
              <summary>Review proposed changes</summary>
              <pre>{JSON.stringify(a.payloadPreview, null, 2)}</pre>
            </details>
            <div className="buttons">
              {(["approve", "reject"] as const).map((decision) => (
                <button key={decision} className="button" disabled={busy}
                  onClick={() => decide(async () => [(await api.decideAction(a.id, decision)).action.status])}>
                  {decision === "approve" ? "Approve" : "Reject"}
                </button>
              ))}
            </div>
          </article>
        ))}
      </section>}
      {reviews.length > 0 && <section className="agent">
        <h2>Earlier tasks to review · {reviews.length}</h2>
        {reviews.map(({ job }) => {
          const card = cards.find((c) => c.id === job.id);
          return (
            <article key={job.id}>
              <button className="brief-title" onClick={() => onOpen(job.id)}>{job.title}</button>
              {card && <>
                <small className="muted">{card.checks.passed} of {card.checks.total} checks passed</small>
                <CardActions card={card} />
              </>}
            </article>
          );
        })}
      </section>}
    </div>
  );
}
