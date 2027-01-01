import type { BoardCard, BoardColumn } from "../api";
import { duration, isWorking, workedMs } from "../ui";

const DAY = 24 * 3_600_000;
const SAMPLES = 32;

/** Reads a value at equal steps from the first start in the last 24 hours until now. */
function series(cards: BoardCard[], now: number, at: (time: number) => number): number[] {
  const starts = cards.flatMap((c) => (c.startedAt ? [Date.parse(c.startedAt)] : []));
  if (starts.length === 0) return [];
  const from = Math.max(now - DAY, Math.min(...starts));
  return Array.from({ length: SAMPLES }, (_, i) => at(from + ((now - from) * i) / (SAMPLES - 1)));
}

const ended = (c: BoardCard, time: number) => c.completedAt !== undefined && Date.parse(c.completedAt) <= time;

/** Four numbers about the tasks, each with its history. */
export function Overview({ cards, now }: { cards: BoardCard[]; now: number }) {
  const inColumn = (...keys: BoardColumn[]) => cards.filter((c) => keys.includes(c.column));
  const verified = cards.filter((c) => c.status === "COMPLETED");
  const accepted = verified.filter((c) => c.acceptance === "ACCEPTED").length;
  const working = cards.filter(isWorking);
  const waiting = inColumn("attention", "needs_you");
  const needsYou = inColumn("needs_you").length;
  const queued = inColumn("tonight").length;
  const late = inColumn("more_time").length;
  // Work outside the last 24 hours is part of the total, but the line starts later.
  const worked = (time: number) =>
    cards.reduce((ms, c) => (c.startedAt && Date.parse(c.startedAt) <= time ? ms + Math.min(workedMs(c, now), time - Date.parse(c.startedAt)) : ms), 0);

  return (
    <div className="stats">
      <Stat tone="white" title="Verified" about="Tasks that passed their checks" value={verified.length} of={cards.length}
        delta={`${accepted} accepted`} rest={`${verified.filter((c) => !c.goal && c.acceptance !== "ACCEPTED").length} to review`}
        points={series(cards, now, (t) => verified.filter((c) => ended(c, t)).length)} />
      <Stat tone="orange" title="In progress" about="Tasks that agents work on now" value={working.length}
        delta={`${queued} tonight`} rest="in the queue"
        points={series(cards, now, (t) => cards.filter((c) => c.startedAt && Date.parse(c.startedAt) <= t && !ended(c, t) && (c.completedAt || isWorking(c))).length)} />
      <Stat tone="blue" title="Waiting for you" about="Choices and approvals" value={waiting.length}
        delta={`${needsYou} blocked`} rest="until you decide"
        points={waiting.every((c) => c.completedAt) ? series(cards, now, (t) => waiting.filter((c) => ended(c, t)).length) : []} />
      <Stat tone="violet" title="Time worked" about="All agents together" value={duration(worked(now))}
        delta={`${late} out of time`} rest={late === 1 ? "task" : "tasks"}
        points={series(cards, now, worked)} />
    </div>
  );
}

function Stat(props: { tone: string; title: string; about: string; value: string | number; of?: number; delta: string; rest: string; points: number[] }) {
  return (
    <section className={`stat tone-${props.tone}`}>
      <h3>{props.title}</h3>
      <p>{props.about}</p>
      <strong>
        {props.value}
        {props.of !== undefined && <small> / {props.of}</small>}
      </strong>
      <p>
        <em>{props.delta}</em> {props.rest}
      </p>
      <Spark id={props.tone} points={props.points} />
    </section>
  );
}

/** A small line without axes. The number in the card gives the value. */
function Spark({ id, points }: { id: string; points: number[] }) {
  const max = Math.max(...points);
  // A flat line says nothing.
  if (points.length < 2 || max === Math.min(...points)) return null;
  const line = points.map((p, i) => `${i ? "L" : "M"}${((i / (points.length - 1)) * 120).toFixed(1)} ${(62 - (p / max) * 52).toFixed(1)}`).join("");
  return (
    <svg className="spark" viewBox="0 0 120 64" preserveAspectRatio="none" aria-hidden="true">
      <linearGradient id={`spark-${id}`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="var(--tone)" stopOpacity="0.34" />
        <stop offset="1" stopColor="var(--tone)" stopOpacity="0.02" />
      </linearGradient>
      <path d={`${line}V64H0Z`} fill={`url(#spark-${id})`} />
      <path d={line} className="spark-line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
