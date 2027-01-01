import { useState, type FormEvent } from "react";
import { api, type BoardCard, type JobDetail } from "../api";
import { Sign, signOf, useAction } from "../ui";
import { Markdown } from "./Markdown";

/** The parts of a large goal. Before the approval, the user selects the parts. After it, the list shows their progress. */
export function Plan({ job, card, onOpen }: { job: JobDetail["job"]; card: BoardCard; onOpen: (id: string) => void }) {
  const { parts = [] } = job.goal ?? {};
  const waits = card.status === "AWAITING_PLAN_APPROVAL";
  const [off, setOff] = useState<string[]>([]);
  const [changes, setChanges] = useState(false);
  const { busy, error, run } = useAction();
  const titleOf = (key: string) => parts.find((p) => p.key === key)?.title ?? key;
  const wanted = parts.filter((p) => !off.includes(p.key)).map((p) => p.key);

  const askForChanges = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const comment = String(new FormData(e.currentTarget).get("comment"));
    if (await run(() => api.changePlan(job.id, comment))) setChanges(false);
  };

  if (!waits) {
    if (!card.parts?.length) return null;
    return (
      <section>
        <h2>Parts</h2>
        <ol className="plan">
          {card.parts.map((p) => (
            <li key={p.id} className="plan-part">
              <Sign state={signOf(p)} />
              <button type="button" className="plan-open" onClick={() => onOpen(p.id)}>
                {p.title}
              </button>
            </li>
          ))}
        </ol>
      </section>
    );
  }

  return (
    <section>
      <h2>Plan</h2>
      <ol className="plan">
        {parts.map((p) => (
          <li key={p.key} className={`plan-part ${off.includes(p.key) ? "is-off" : ""}`}>
            <input
              type="checkbox"
              aria-label={`Include ${p.title}`}
              checked={!off.includes(p.key)}
              disabled={busy}
              onChange={(e) => setOff(e.target.checked ? off.filter((k) => k !== p.key) : [...off, p.key])}
            />
            <b>{p.title}</b>
            <small>{p.after.length > 0 ? `After: ${p.after.map(titleOf).join(", ")}` : "Can start first"}</small>
            <details>
              <summary>What the agent must do</summary>
              <Markdown text={p.objective} />
            </details>
          </li>
        ))}
      </ol>
      <div className="plan-actions">
        <button type="button" className="button button-strong" disabled={busy || wanted.length === 0} onClick={() => run(() => api.approvePlan(job.id, wanted))}>
          Approve {wanted.length === parts.length ? "plan" : `${wanted.length} of ${parts.length} parts`}
        </button>
        <button type="button" className="button" aria-expanded={changes} disabled={busy} onClick={() => setChanges(!changes)}>
          Change the plan
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => run(() => api.cancelJob(job.id))}>
          Remove
        </button>
      </div>
      {changes && (
        <form className="plan-change" onSubmit={askForChanges}>
          <textarea name="comment" aria-label="What must change?" placeholder="What must change? The agent makes a new plan." required minLength={3} maxLength={4000} rows={3} autoFocus />
          <div>
            <button type="submit" className="button button-strong" disabled={busy}>
              Make a new plan
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
