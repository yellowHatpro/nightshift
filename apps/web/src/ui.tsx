import { X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BoardCard, BoardColumn } from "./api";
import { useModal } from "./components/Presence";
import { agentLogo, Logo } from "./logos";

export const COLUMNS: Array<{ key: BoardColumn; title: string; empty: string }> = [
  { key: "tonight", title: "Tonight", empty: "Tasks wait here until you start the night." },
  { key: "working", title: "Working", empty: "No task is in progress." },
  { key: "more_time", title: "Needs more time", empty: "A task at its time limit moves here." },
  { key: "attention", title: "Needs attention", empty: "Choices for you to review come here." },
  { key: "needs_you", title: "Needs you", empty: "Actions that are not easy to undo wait here." },
  { key: "done", title: "Done", empty: "Completed tasks come here." },
];

/** The tasks of one column. The server sends the waiting tasks in the order in which they run. */
export const cardsIn = (column: BoardColumn, cards: BoardCard[]) => cards.filter((c) => c.column === column);

/** The command key of this computer. */
export const MOD = /mac|iphone|ipad/i.test(navigator.platform) ? "⌘" : "Ctrl ";

/** A native modal dialog. The browser handles focus and the Escape key. */
export function Modal(props: { title: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useModal(ref);
  useEffect(() => {
    // Start in the first field, not on the Close button.
    ref.current!.querySelector<HTMLElement>("form :is(input, textarea)")?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${props.className ?? ""}`}
      aria-label={props.title}
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && props.onClose()}
    >
      <div className="modal-body">
        <header className="modal-head">
          <h2>{props.title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={props.onClose}>
            <X size={16} />
          </button>
        </header>
        {props.children}
      </div>
    </dialog>
  );
}

/** Runs one request at a time and keeps its error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await action();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function minutes(sec: number): string {
  const min = Math.round(sec / 60);
  return min >= 60 && min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}

export function duration(ms: number): string {
  if (ms > 0 && ms < 9950) return `${Math.max(0.1, Math.round(ms / 100) / 10)}s`;
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${sec % 60 ? ` ${sec % 60}s` : ""}`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** The local time, with the day when it is not today. */
export function clock(iso: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? time : `${time} on ${at.toLocaleDateString([], { weekday: "long" })}`;
}

export const tokens = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);

/** The first part of an error. The check details keep the full output. */
export function shortReason(text: string): string {
  return /^Attempt \d+ failed verification: [^:\n]+/.exec(text)?.[0] ?? text.split("\n")[0]!;
}

/** Time from the start to the end, or to now when the work is still in progress. */
export function workedMs(item: { startedAt?: string; completedAt?: string }, now: number): number {
  if (!item.startedAt) return 0;
  return Math.max(0, (item.completedAt ? Date.parse(item.completedAt) : now) - Date.parse(item.startedAt));
}

export function Spinner() {
  return (
    <svg className="spinner" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="4.75" />
      <path d="M6 1.25A4.75 4.75 0 0 1 10.75 6" />
    </svg>
  );
}

/** A small number with a dot. The dot has a glow when work is in progress. */
export function Count({ n, live }: { n: number; live?: boolean }) {
  return n > 0 ? <span className={`count ${live ? "count-live" : ""}`}>{n}</span> : null;
}

/** A small sign for the state of a column, a task, or a step. */
export function Sign({ state }: { state: BoardColumn | "failed" }) {
  return state === "working" ? <Spinner /> : <i className={`sign sign-${state}`} />;
}

export const isFailed = (card: Pick<BoardCard, "column" | "status">) => card.column !== "done" && (card.status === "FAILED" || card.status === "NEEDS_ATTENTION");
/** True when the user moved the task to Working and it waits for a free place. */
export const startsNext = (card: Pick<BoardCard, "column" | "status">) => card.column === "working" && card.status === "QUEUED";

/** True when an agent works on the task or it waits for a free place. A paused task stays in Working, but nothing works on it. */
export const isWorking = (card: Pick<BoardCard, "column" | "paused">) => card.column === "working" && !card.paused;

export const signOf = (card: Pick<BoardCard, "column" | "status"> & { paused?: boolean }) => (card.paused ? "more_time" : isFailed(card) ? "failed" : startsNext(card) ? "tonight" : card.column);

function label(card: BoardCard): string {
  if (card.paused) return "Paused";
  if (isFailed(card)) return "Failed";
  if (startsNext(card)) return "Starts next";
  switch (card.column) {
    case "tonight":
      return card.status === "QUEUED" ? "Queued" : "Ready";
    case "working":
      if (card.status === "PLANNING") return "Planning";
      return card.steps.items.some((s) => s.status === "VERIFYING") ? "Checking" : "Working";
    case "more_time":
      return "Needs more time";
    case "attention":
      return card.status === "COMPLETED" ? "Review" : "Stopped";
    case "needs_you":
      return "Waits for you";
    default:
      if (card.status === "COMPLETED") {
        return card.acceptance === "ACCEPTED" ? "Accepted" : "Verified · Pending review";
      }
      return "Done";
  }
}

export function Status({ card }: { card: BoardCard }) {
  return (
    <span className="state">
      <Sign state={signOf(card)} />
      {label(card)}
    </span>
  );
}

/** The logo of the agent that added the task, or its first letter. */
export function SourceMark({ name }: { name: string }) {
  const logo = agentLogo(name);
  if (logo) return <Logo name={logo} />;
  return (
    <span className="mark" aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
