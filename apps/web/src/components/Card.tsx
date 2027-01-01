import { ExternalLink, SignalHigh, SignalLow, SignalMedium, Target, X } from "lucide-react";
import { useState, type ComponentProps, type FormEvent } from "react";
import { api, type BoardCard, type Choice, type Priority } from "../api";
import { LineCount } from "./Diff";
import { clock, duration, isFailed, minutes, shortReason, Sign, signOf, startsNext, SourceMark, Spinner, useAction, workedMs } from "../ui";

const PRIORITY_LABEL: Record<Priority, string> = { high: "High priority", normal: "Normal priority", low: "Low priority" };
const PRIORITY_ICON = { high: SignalHigh, normal: SignalMedium, low: SignalLow };

/** Says where an action goes, for example "GitHub, owner/name". It is empty when the card already names that repository. */
function destination(target: string, shown?: string): string {
  const [connector = "", , endpoint = ""] = target.split(" ");
  const repo = /^\/repos\/([^/]+\/[^/]+)/.exec(endpoint)?.[1];
  if (repo && (repo === shown || repo.split("/")[1] === shown)) return "";
  const name = connector === "github" ? "GitHub" : connector;
  return repo ? `${name}, ${repo}` : name;
}

interface CardProps {
  card: BoardCard;
  now: number;
  onOpen?: () => void;
  /** Lets the keyboard lift the card from its title. */
  handle?: ComponentProps<"button">;
}

export function Card({ card, now, onOpen, handle }: CardProps) {
  const working = card.column === "working" && !card.paused && !startsNext(card);
  const failed = isFailed(card);
  const started = card.startedAt && card.column !== "tonight" && !startsNext(card);
  const waiting = card.status === "READY" || card.status === "QUEUED";
  // The number of an issue goes to the small line, so the title starts with its meaning.
  const [, issue, title = card.title] = /^(#\d+)\s+(.+)$/s.exec(card.title) ?? [];
  // A narrow card cuts the end of this line, so the most important part comes first.
  const about = [
    !waiting && card.priority !== "normal" && ["tonight", "working"].includes(card.column) && PRIORITY_LABEL[card.priority],
    card.revision > 1 && `Rev ${card.revision}`,
    card.status === "COMPLETED" && !card.goal && (card.acceptance === "ACCEPTED" ? "Accepted" : "To review"),
    card.parts?.length ? `${card.parts.filter((p) => p.column === "done").length}/${card.parts.length} parts` : card.steps.total > 0 && card.status !== "COMPLETED" && `${card.steps.done}/${card.steps.total} steps`,
    card.sample && card.steps.done > 0 && "Sample result",
    waiting ? card.preferredAgent : card.agent,
  ].filter(Boolean);
  return (
    <article className="card">
      <p className="card-from">
        <SourceMark name={card.source} />
        <span>{card.repository ?? card.source}</span>
        {issue && <span className="card-issue">{issue}</span>}
      </p>
      <h3>
        <button type="button" className="card-open" title={card.title} onClick={onOpen} {...handle}>
          {title}
        </button>
      </h3>
      {card.goal && (
        <p className="card-goal" title={`Part of the goal: ${card.goal.title}`}>
          <Target size={12} /> <span>{card.goal.title}</span> <b>{card.goal.done}/{card.goal.total}</b>
        </p>
      )}
      {card.parts && card.parts.length > 0 && (
        <ol className="card-parts">
          {card.parts.map((p) => (
            <li key={p.id}>
              <Sign state={signOf(p)} /> <span>{p.title}</span>
            </li>
          ))}
        </ol>
      )}
      {working && (
        <p className="card-note card-now">
          <Spinner /> {card.steps.current ?? (card.steps.total ? "Prepares the next step" : "Reads the task and makes a plan")}
        </p>
      )}
      {failed && card.note && <p className="card-note bad">{shortReason(card.note)}</p>}
      {!failed && card.note && card.status !== "COMPLETED" && <p className="card-note">{shortReason(card.note)}{card.waitsUntil && ` Continues at ${clock(card.waitsUntil)}.`}</p>}
      {card.simulatedAction && <p className="card-note">Simulated. Nothing was sent.</p>}
      {card.changes && card.changes.files.length > 0 && !working && (
        <p className="card-change">
          <span>
            {card.changes.files.length === 1 ? card.changes.files[0]!.path : `${card.changes.files.length} files`} <LineCount files={card.changes.files} />
          </span>
          {card.checks.total > 0 &&
            (card.checks.passed === card.checks.total ? <span className="good">Tests passed</span> : <span className="bad">Tests failed</span>)}
        </p>
      )}
      {card.review && !working && !waiting && (
        <p className={`card-note ${card.review.passed ? "" : "bad"}`}>{card.review.passed ? `Reviewed by ${card.review.by}` : `${card.review.by} found a problem`}</p>
      )}
      <CardActions card={card} onCard />
      <p className="card-about">
        {waiting && <PriorityPicker card={card} />}
        <span>{about.join(" · ")}</span>
        <time title={started ? "Time used" : "Time limit"}>{started ? duration(workedMs(card, now)) : minutes(card.timeLimitSec)}</time>
      </p>
    </article>
  );
}

/** Shows the priority of a waiting task. The user can change it here. */
function PriorityPicker({ card }: { card: BoardCard }) {
  const { busy, error, run } = useAction();
  const Icon = PRIORITY_ICON[card.priority];
  return (
    <label className={`priority priority-${card.priority}`} title={error || "Change the priority"}>
      <Icon size={14} />
      <select
        aria-label={`Priority of ${card.title}`}
        aria-invalid={error ? true : undefined}
        value={card.priority}
        disabled={busy}
        onChange={(e) => run(() => api.setPriority(card.id, e.target.value as Priority))}
      >
        {(["high", "normal", "low"] as const).map((p) => (
          <option key={p} value={p}>
            {PRIORITY_LABEL[p].replace(" priority", "")}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * The decisions that the user can make for a task. The card and the detail view both show them.
 * On a card, the priority is in the last line, and the remove button is in the corner.
 */
export function CardActions({ card, onCard = false }: { card: BoardCard; onCard?: boolean }) {
  const { busy, error, run } = useAction();
  const canContinue = card.column !== "done" && ["FAILED", "NEEDS_ATTENTION", "NEEDS_MORE_TIME"].includes(card.status);
  // Review the choices when the work is complete.
  const choice = card.status === "COMPLETED" ? card.choices.find((c) => c.review === "open") : undefined;
  // The page of a goal shows its plan with its own buttons.
  const waitsForPlan = card.status === "AWAITING_PLAN_APPROVAL" && (onCard || !card.parts);
  const waitsForNight = card.status === "READY" || card.status === "QUEUED";
  // A choice comes first. The other decisions can depend on it.
  const action = choice ? undefined : card.actions[0];
  const goesTo = action && destination(action.target, onCard ? card.repository : undefined);
  const needsHumanReview = card.canAccept || (card.status === "COMPLETED" && !card.goal && !choice && !action && card.acceptance !== "ACCEPTED");

  const { pullRequest } = card;
  // These files run on GitHub when the branch arrives there.
  const changesWorkflows = card.canOpenPr && card.changes?.files.some((f) => f.path.startsWith(".github/"));

  if (!choice && !action && !needsHumanReview && !canContinue && !waitsForPlan && !waitsForNight && !card.canOpenPr && !pullRequest) return null;
  return (
    <div className="actions">
      {choice && <ChoiceReview jobId={card.id} choice={choice} busy={busy} run={run} />}
      {needsHumanReview && <JobReview jobId={card.id} busy={busy} run={run} />}
      {action && (
        <>
          <p className="decision">
            <b>{action.title}</b>
            {(goesTo || !action.easyToUndo) && (
              <span>
                {goesTo && `${goesTo}. `}
                {!action.easyToUndo && "Not easy to undo."}
              </span>
            )}
          </p>
          <div className="buttons">
            <button type="button" className="button button-strong" disabled={busy} onClick={() => run(() => api.decideAction(action.id, "approve"))}>
              {action.easyToUndo && action.target.endsWith("/pulls") ? "Open draft PR" : "Approve"}
            </button>
            <button type="button" className="button" disabled={busy} onClick={() => run(() => api.decideAction(action.id, "reject"))}>
              {action.easyToUndo ? "Skip" : "Reject"}
            </button>
          </div>
        </>
      )}
      {changesWorkflows && <p className="decision">This change edits files in .github. They can run on GitHub when you open the pull request.</p>}
      {card.canOpenPr && (
        <div className="buttons">
          <button type="button" className="button" disabled={busy} onClick={() => run(() => api.openPullRequest(card.id))}>
            {busy ? "Pushing the branch…" : "Open draft PR"}
          </button>
        </div>
      )}
      {pullRequest && (
        <div className="buttons">
          <a className="button" href={pullRequest.url} target="_blank" rel="noreferrer">
            {pullRequest.opened ? "See draft PR" : "Create PR on GitHub"} <ExternalLink size={12} />
          </a>
        </div>
      )}
      {(canContinue || waitsForPlan) && (
        <div className="buttons">
          <button
            type="button"
            className="button button-strong"
            disabled={busy}
            onClick={() => run(() => (waitsForPlan ? api.approvePlan(card.id) : api.continueJob(card.id)))}
          >
            {waitsForPlan ? "Approve plan" : card.paused ? "Resume" : "Continue"}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => run(() => api.cancelJob(card.id))}>
            Remove
          </button>
        </div>
      )}
      {waitsForNight && onCard && (
        <button
          type="button"
          className="icon-button card-remove"
          aria-label={`Remove ${card.title}`}
          title="Remove"
          disabled={busy}
          onClick={() => run(() => api.cancelJob(card.id))}
        >
          <X size={14} />
        </button>
      )}
      {waitsForNight && !onCard && (
        <div className="buttons buttons-row">
          <select
            className="button"
            aria-label={`Priority of ${card.title}`}
            value={card.priority}
            disabled={busy}
            onChange={(e) => run(() => api.setPriority(card.id, e.target.value as Priority))}
          >
            {(["high", "normal", "low"] as const).map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="icon-button"
            aria-label={`Remove ${card.title}`}
            title="Remove"
            disabled={busy}
            onClick={() => run(() => api.cancelJob(card.id))}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ChoiceReview(props: {
  jobId: string;
  choice: Choice;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { jobId, choice, busy, run } = props;
  const [changing, setChanging] = useState(false);
  const [instead, setInstead] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api.reviewChoice(jobId, choice.id, "change", instead));
  };

  return (
    <>
      <p className="decision">
        <span>{choice.question}</span>
        <b>{choice.chosen}</b>
      </p>
      {changing ? (
        <form onSubmit={submit}>
          <label>
            What do you want instead?
            <input autoFocus required maxLength={1000} value={instead} onChange={(e) => setInstead(e.target.value)} />
          </label>
          {choice.alternatives.length > 0 && (
            <div className="options">
              {choice.alternatives.map((a) => (
                <button key={a} type="button" className="option" onClick={() => setInstead(a)}>
                  {a}
                </button>
              ))}
            </div>
          )}
          <div className="buttons">
            <button type="submit" className="button button-strong" disabled={busy}>
              Add new task
            </button>
            <button type="button" className="button" onClick={() => setChanging(false)}>
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="buttons">
          <button type="button" className="button button-strong" disabled={busy} onClick={() => run(() => api.reviewChoice(jobId, choice.id, "keep"))}>
            Keep it
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => setChanging(true)}>
            Change it
          </button>
        </div>
      )}
    </>
  );
}

function JobReview(props: {
  jobId: string;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { jobId, busy, run } = props;
  const [revising, setRevising] = useState(false);
  const [comment, setComment] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api.reviewJob(jobId, "request_changes", comment)).then((ok) => {
      if (ok) {
        setComment("");
        setRevising(false);
      }
    });
  };

  return revising ? (
    <form onSubmit={submit}>
      <label>
        What should Nightshift change on the next shift?
        <input autoFocus required maxLength={4000} value={comment} onChange={(e) => setComment(e.target.value)} />
      </label>
      <div className="buttons">
        <button type="submit" className="button button-strong" disabled={busy}>
          Queue revision
        </button>
        <button type="button" className="button" onClick={() => setRevising(false)}>
          Back
        </button>
      </div>
    </form>
  ) : (
    <div className="buttons">
      <button type="button" className="button button-strong" disabled={busy} onClick={() => run(() => api.reviewJob(jobId, "accept"))}>
        Accept
      </button>
      <button type="button" className="button" disabled={busy} onClick={() => setRevising(true)}>
        Request changes
      </button>
    </div>
  );
}
