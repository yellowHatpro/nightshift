import { FileText } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";
import { api, type Artifact, type BoardCard, type MemoryRecord } from "../api";
import { duration, SourceMark, Status, useAction, workedMs } from "../ui";

export function ListView({ cards, now, onOpen }: { cards: BoardCard[]; now: number; onOpen: (id: string) => void }) {
  return (
    <div className="scroll">
      <table className="list">
        <thead>
          <tr>
            <th>Task</th>
            <th>Status</th>
            <th>Added by</th>
            <th>Type</th>
            <th>Steps</th>
            <th>Checks</th>
            <th>Time</th>
          </tr>
        </thead>
        <tbody>
          {cards.map((c) => (
            <tr key={c.id} onClick={() => onOpen(c.id)}>
              <td>
                <button type="button" className="list-title">
                  {c.title}
                </button>
              </td>
              <td>
                <Status card={c} />
              </td>
              <td>
                <span className="with-mark">
                  <SourceMark name={c.source} /> {c.source}
                </span>
              </td>
              <td className="cap">{(c.domain ?? "General").replaceAll("-", " ")}</td>
              <td className="mono">{c.steps.total ? `${c.steps.done}/${c.steps.total}` : "-"}</td>
              <td className="mono">{c.checks.total ? `${c.checks.passed}/${c.checks.total}` : "-"}</td>
              <td className="mono">{c.startedAt ? duration(workedMs(c, now)) : "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TICK_SEC = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const SESSION_GAP_MS = 30 * 60_000;

/** Shows the latest night: one lane for each task, one bar for each step. */
export function Timeline({ cards, now, onOpen }: { cards: BoardCard[]; now: number; onOpen: (id: string) => void }) {
  const from = (c: BoardCard) => Math.min(Date.parse(c.startedAt!), Date.parse(c.queuedAt ?? c.startedAt!));
  const to = (c: BoardCard) => Date.parse(c.startedAt!) + workedMs(c, now);

  // A gap of 30 minutes with no work separates two nights.
  const started = cards.filter((c) => c.startedAt).sort((a, b) => to(b) - to(a));
  const lanes: BoardCard[] = [];
  let begin = Infinity;
  for (const card of started) {
    if (lanes.length > 0 && begin - to(card) > SESSION_GAP_MS) break;
    lanes.push(card);
    begin = Math.min(begin, from(card));
  }
  lanes.reverse();
  if (lanes.length === 0) return <p className="empty">The timeline starts when the first task starts.</p>;

  const end = Math.max(...lanes.map(to));
  const span = Math.max(1000, end - begin);
  const tick = (TICK_SEC.find((t) => span / 1000 / t <= 8) ?? 14_400) * 1000;
  const ticks = Array.from({ length: Math.floor(span / tick) + 1 }, (_, i) => i * tick);
  const place = (a: number, b: number): CSSProperties => ({
    left: `${((a - begin) / span) * 100}%`,
    width: `max(4px, ${((b - a) / span) * 100}%)`,
  });
  const live = lanes.some((c) => c.column === "working");

  return (
    <div className="scroll">
      <div className="timeline">
        <div className="legend">
          <span className="key key-waiting">Waiting</span>
          <span className="key key-done">Step done</span>
          <span className="key key-running">In progress</span>
          <span className="key key-failed">Failed</span>
        </div>
        <div className="lane lane-axis">
          <span>{new Date(begin).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
          <div className="track">
            {ticks.map((t) => (
              <span key={t} className="tick-label" style={{ left: `${(t / span) * 100}%` }}>
                {t === 0 ? "Start" : duration(t)}
              </span>
            ))}
          </div>
        </div>
        {lanes.map((c) => {
          const start = Date.parse(c.startedAt!);
          return (
            <div key={c.id} className="lane">
              <button type="button" className="lane-title" onClick={() => onOpen(c.id)}>
                <b>{c.title}</b>
                <small>
                  {c.source} · {duration(workedMs(c, now))}
                </small>
              </button>
              <div className="track">
                {ticks.map((t) => (
                  <i key={t} className="grid-line" style={{ left: `${(t / span) * 100}%` }} />
                ))}
                {live && <i className="now-line" />}
                {from(c) < start && <span className="bar bar-waiting" style={place(from(c), start)} />}
                {c.steps.items
                  .filter((s) => s.startedAt)
                  .map((s, i, all) => {
                    const a = Date.parse(s.startedAt!);
                    // Two steps can run at the same time. Put the second one in the lower row.
                    const low = all.slice(0, i).some((p) => Date.parse(p.startedAt!) + workedMs(p, now) > a + 50);
                    return (
                      <button
                        key={i}
                        type="button"
                        className={`bar bar-step bar-${s.status.toLowerCase()} ${low ? "bar-low" : ""} ${(a - begin) / span > 0.6 ? "bar-late" : ""}`}
                        style={place(a, a + workedMs(s, now))}
                        aria-label={`${s.title}, ${duration(workedMs(s, now))}`}
                        onClick={() => onOpen(c.id)}
                      >
                        <span>{s.title}</span>
                        <em>
                          <b>{s.title}</b>
                          {duration(workedMs(s, now))}
                          {s.attempts > 1 && `, ${s.attempts} attempts`}
                        </em>
                      </button>
                    );
                  })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A list at the left and the selected file at the right. */
export function Files({ version, query, onOpen }: { version: number; query: string; onOpen: (id: string) => void }) {
  const [files, setFiles] = useState<Array<Artifact & { jobTitle: string }>>();
  const [selected, setSelected] = useState<string>();
  const { error, run } = useAction();
  useEffect(() => void run(async () => setFiles((await api.files()).artifacts)), [version]);
  const shown = files?.filter((f) => `${f.name} ${f.jobTitle}`.toLowerCase().includes(query.toLowerCase()));

  if (error) return <p className="empty error">{error}</p>;
  if (!shown) return <p className="empty">Loading the files…</p>;
  if (shown.length === 0) return <p className="empty">{query ? "No file matches." : "Files that your tasks make come here."}</p>;
  const file = shown.find((f) => f.id === selected) ?? shown[0]!;
  return (
    <div className="split">
      <ul className="split-list">
        {shown.map((f) => (
          <li key={f.id}>
            <button type="button" className="item" aria-current={f === file ? "true" : undefined} onClick={() => setSelected(f.id)}>
              <FileText size={14} />
              <span className="item-text">
                {f.name} <small>{f.jobTitle}</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <section className="split-main" aria-label={file.name}>
        <header>
          <b>{file.name}</b>
          <button type="button" className="button" onClick={() => onOpen(file.jobId)}>
            Open task
          </button>
        </header>
        <pre>{file.contentPreview || "This file has no preview."}</pre>
      </section>
    </div>
  );
}

export function Memory({ version, query }: { version: number; query: string }) {
  const [memories, setMemories] = useState<MemoryRecord[]>();
  const { error, run } = useAction();
  useEffect(() => void run(async () => setMemories((await api.memories()).memories)), [version]);
  const shown = memories?.filter((m) => `${m.title} ${m.content}`.toLowerCase().includes(query.toLowerCase()));

  if (error) return <p className="empty error">{error}</p>;
  if (!shown) return <p className="empty">Loading the memory…</p>;
  if (shown.length === 0) return <p className="empty">Facts that one task saves for the next task come here.</p>;
  return (
    <ul className="memories">
      {shown.map((m) => (
        <li key={m.id}>
          <b>{m.title}</b>
          <p>{m.content}</p>
          <small>
            {m.namespace} · {new Date(m.createdAt).toLocaleDateString()}
          </small>
        </li>
      ))}
    </ul>
  );
}
