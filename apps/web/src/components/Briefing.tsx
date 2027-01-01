import { useEffect, useState } from "react";
import { api, type BoardCard } from "../api";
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
  const [problem, setProblem] = useState("");
  const [receipt, setReceipt] = useState("");
  const [revision, reload] = useState(0);
  const { busy, error, run } = useAction();

  useEffect(() => {
    let active = true;
    api.briefing().then((data) => {
      if (active) {
        setBrief(data);
        setProblem("");
      }
    }, (e: Error) => { if (active) setProblem(e.message); });
    return () => { active = false; };
  }, [version, revision]);

  if (problem) return <p className="notice" role="alert">{problem} <button className="button" onClick={() => reload((n) => n + 1)}>Retry</button></p>;
  if (!brief) return <p className="empty">Loading briefing…</p>;

  const labels = brief.pendingActions.filter((a) => a.reversibleLabel).map((a) => a.id);
  const reviews = brief.completedBriefs.filter(({ job }) => job.acceptance === "PENDING_REVIEW");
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
      <Report version={version} onOpen={onOpen} />
      <section className="agent">
        <header>
          <h2>Pending approvals · {brief.pendingActions.length}</h2>
          {labels.length > 0 && (
            <button className="button button-primary push" disabled={busy}
              onClick={() => decide(async () => (await api.approveLabels(labels)).results.map((r) => r.status))}>
              Approve all reversible labels ({labels.length})
            </button>
          )}
        </header>
        {error && <p className="error" role="alert">{error}</p>}
        {receipt && <p role="status">{receipt}</p>}
        {!brief.pendingActions.length && <p className="muted">No actions waiting for approval.</p>}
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
      </section>
      <section className="agent">
        <h2>Verified · Pending review ({reviews.length})</h2>
        {!reviews.length && <p className="muted">No verified tasks waiting for review.</p>}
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
      </section>
    </div>
  );
}
