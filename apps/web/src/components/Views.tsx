import { Markdown } from "./Markdown";
import { Replay } from "./Replay";
import { FileText, Plus, Trash2 } from "lucide-react";
import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { api, type Artifact, type BoardCard, type MemoryRecord } from "../api";
import { duration, isWorking, SourceMark, Status, useAction, workedMs } from "../ui";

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
  /** The time that the replay shows. Without a replay, the timeline shows all work until now. */
  const [at, setAt] = useState<number>();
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
  const live = lanes.some(isWorking);
  const limit = at ?? Infinity;

  return (
    <div className="scroll">
      <div className="timeline">
        <div className="legend">
          <span className="key key-waiting">Waiting</span>
          <span className="key key-done">Step done</span>
          <span className="key key-running">In progress</span>
          <span className="key key-failed">Failed</span>
        </div>
        <Replay begin={begin} end={end} at={at} onSeek={setAt} />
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
                {at !== undefined ? <i className="now-line" style={{ left: `${((at - begin) / span) * 100}%` }} /> : live && <i className="now-line" />}
                {from(c) < start && from(c) <= limit && <span className="bar bar-waiting" style={place(from(c), Math.min(start, limit))} />}
                {c.steps.items
                  .filter((s) => s.startedAt)
                  .map((s, i, all) => {
                    const a = Date.parse(s.startedAt!);
                    // Two steps can run at the same time. Put the second one in the lower row.
                    if (a > limit) return null;
                    const b = a + workedMs(s, now);
                    const low = all.slice(0, i).some((p) => Date.parse(p.startedAt!) + workedMs(p, now) > a + 50);
                    return (
                      <button
                        key={i}
                        type="button"
                        className={`bar bar-step bar-${b > limit ? "running" : s.status.toLowerCase()} ${low ? "bar-low" : ""} ${(a - begin) / span > 0.6 ? "bar-late" : ""}`}
                        style={place(a, Math.min(b, limit))}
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
        {file.kind === "markdown" && file.contentPreview
          ? <Markdown text={file.contentPreview} />
          : <pre>{file.contentPreview || "This file has no preview."}</pre>}
      </section>
    </div>
  );
}

const SCOPE_LABEL: Record<MemoryRecord["scope"], string> = {
  task: "Task",
  workspace: "Project",
  user: "User-wide",
};

const NEXT_SCOPE: Partial<Record<MemoryRecord["scope"], MemoryRecord["scope"]>> = {
  task: "workspace",
  workspace: "user",
};

export function Memory({ version, query, workspace }: { version: number; query: string; workspace?: string }) {
  const [memories, setMemories] = useState<MemoryRecord[]>();
  const [scopeFilter, setScopeFilter] = useState<"" | MemoryRecord["scope"]>("");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [editContent, setEditContent] = useState("");
  const load = useAction();
  const mutate = useAction();

  const reload = () => void load.run(async () => setMemories((await api.memories(workspace, scopeFilter || undefined)).memories));
  useEffect(reload, [version, workspace, scopeFilter]);

  const shown = memories?.filter((m) =>
    `${m.title} ${m.content} ${m.category} ${m.sourceAgent ?? ""} ${m.workspace ?? ""}`.toLowerCase().includes(query.toLowerCase()),
  );

  const onCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const ok = await mutate.run(async () => {
      await api.createMemory({
        title: String(form.get("title")).trim(),
        content: String(form.get("content")).trim(),
        scope: String(form.get("scope")) as MemoryRecord["scope"],
        category: String(form.get("category")) as MemoryRecord["category"],
        workspace: workspace || undefined,
      });
      reload();
    });
    if (ok) {
      e.currentTarget.reset();
      setAdding(false);
    }
  };

  const onPromote = (m: MemoryRecord) => {
    const next = NEXT_SCOPE[m.scope];
    if (!next) return;
    void mutate.run(async () => {
      await api.updateMemory(m.id, { scope: next });
      reload();
    });
  };

  const onSaveEdit = (m: MemoryRecord) => {
    void mutate.run(async () => {
      await api.updateMemory(m.id, { content: editContent.trim() });
      setEditingId(undefined);
      reload();
    });
  };

  const onDelete = (id: string) => {
    void mutate.run(async () => {
      await api.deleteMemory(id);
      reload();
    });
  };

  return (
    <div className="mem-hub">
      <div className="mem-toolbar">
        <div className="views" role="group" aria-label="Memory scope">
          {([
            ["", "All scopes"],
            ["workspace", "Project"],
            ["task", "Task handoffs"],
            ["user", "User-wide"],
          ] as const).map(([key, label]) => (
            <button key={key || "all"} type="button" aria-pressed={scopeFilter === key} onClick={() => setScopeFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="button push" onClick={() => setAdding((a) => !a)}>
          <Plus size={14} /> Add memory / handoff
        </button>
      </div>

      <p className="muted mem-note">
        Centralized cross-agent memory{workspace ? ` for ${workspace}` : ""} — shared by OpenCode, Claude Code, Codex, and Antigravity so another agent can continue if one hits a limit. Retrieved memory is advisory only.
      </p>

      {adding && (
        <form className="mem-form" onSubmit={onCreate}>
          <div className="row">
            <label>
              Title
              <input name="title" required minLength={2} maxLength={160} placeholder="e.g. Godot smoke test convention or handoff state" />
            </label>
            <label>
              Scope
              <select name="scope" defaultValue={workspace ? "workspace" : "user"}>
                <option value="workspace">Project ({workspace ?? "general"})</option>
                <option value="task">Task handoff</option>
                <option value="user">User-wide</option>
              </select>
            </label>
            <label>
              Category
              <select name="category" defaultValue="handoff">
                <option value="handoff">Handoff</option>
                <option value="convention">Convention</option>
                <option value="architecture">Architecture</option>
                <option value="preference">Preference</option>
                <option value="rejected_approach">Rejected approach</option>
                <option value="verification">Verification</option>
              </select>
            </label>
          </div>
          <label>
            Details for the next agent
            <textarea name="content" required minLength={3} maxLength={4000} rows={3} placeholder="What was done, decisions made, what remains, or rules to follow." />
          </label>
          <div className="buttons">
            <button type="submit" className="button button-primary" disabled={mutate.busy}>
              Save memory
            </button>
            <button type="button" className="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {(load.error || mutate.error) && (
        <p className="error" role="alert">
          {load.error || mutate.error}
        </p>
      )}

      {!shown ? (
        <p className="empty">Loading shared memory…</p>
      ) : shown.length === 0 ? (
        <p className="empty">No memories saved yet. Completed runs, limit handoffs, and review notes appear here for all agents.</p>
      ) : (
        <ul className="memories">
          {shown.map((m) => (
            <li key={m.id} className="mem-card">
              <div className="mem-head">
                <SourceMark name={m.sourceAgent ?? m.namespace} />
                <b>{m.title}</b>
                <span className="pill">{SCOPE_LABEL[m.scope]}</span>
                <span className="pill pill-muted">{m.category.replaceAll("_", " ")}</span>
                {m.workspace && <small>{m.workspace}</small>}
                <div className="buttons push">
                  {NEXT_SCOPE[m.scope] && (
                    <button type="button" className="button" disabled={mutate.busy} onClick={() => onPromote(m)}>
                      Promote to {SCOPE_LABEL[NEXT_SCOPE[m.scope]!]}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setEditingId(editingId === m.id ? undefined : m.id);
                      setEditContent(m.content);
                    }}
                  >
                    {editingId === m.id ? "Cancel" : "Edit"}
                  </button>
                  <button type="button" className="icon-button" aria-label={`Delete ${m.title}`} disabled={mutate.busy} onClick={() => onDelete(m.id)}>
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
              {editingId === m.id ? (
                <div className="mem-edit">
                  <textarea rows={3} value={editContent} onChange={(e) => setEditContent(e.target.value)} />
                  <div className="buttons">
                    <button type="button" className="button button-primary" disabled={mutate.busy || editContent.trim().length < 3} onClick={() => onSaveEdit(m)}>
                      Save changes
                    </button>
                  </div>
                </div>
              ) : (
                <p>{m.content}</p>
              )}
              <small>
                {m.sourceAgent ? `By ${m.sourceAgent}` : m.namespace} · {new Date(m.updatedAt ?? m.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
              </small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
