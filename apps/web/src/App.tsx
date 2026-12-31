import { Columns3, FolderGit2, List, PanelLeft, Play, Plus, Settings2, SquareChartGantt, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent } from "react";
import { api, onPasswordNeeded, watchBoard, type Board, type BoardCard, type BoardColumn, type Workspace } from "./api";
import { Briefing } from "./components/Briefing";
import { Agents } from "./components/Agents";
import { AddTask, PasswordDialog, ProjectSetup, SystemStatus, useHealth } from "./components/Dialogs";
import { Kanban } from "./components/Kanban";
import { Palette, type Command } from "./components/Palette";
import { ProjectsPage } from "./components/Projects";
import { deriveProjects, matchesProject, ProjectBadge, type ProjectItem } from "./components/ProjectSwitcher";
import { PAGES, Sidebar, type Page } from "./components/Sidebar";
import { TaskDetail } from "./components/TaskDetail";
import { Files, ListView, Memory, Timeline } from "./components/Views";
import { Logo } from "./logos";
import { COLUMNS, duration, MOD, Sign, signOf, SourceMark, Spinner, tokens, useAction, workedMs } from "./ui";

type View = "board" | "list" | "timeline";
const VIEWS = [
  { key: "board", label: "Board", icon: Columns3 },
  { key: "list", label: "List", icon: List },
  { key: "timeline", label: "Timeline", icon: SquareChartGantt },
] as const;

const SIDE = { min: 200, max: 440, normal: 264 };
const isNarrow = () => matchMedia("(max-width: 760px)").matches;

/** Remembers the sidebar on this computer. */
function useSidebar() {
  const [width, setWidth] = useState(() => Number(localStorage.getItem("side-width")) || SIDE.normal);
  const [shown, setShown] = useState(() => !isNarrow() && localStorage.getItem("side-shown") !== "no");
  useEffect(() => {
    localStorage.setItem("side-width", String(width));
    if (!isNarrow()) localStorage.setItem("side-shown", shown ? "yes" : "no");
  }, [width, shown]);
  const resize = (w: number) => setWidth(Math.round(Math.min(SIDE.max, Math.max(SIDE.min, w))));
  return { width, shown, setShown, resize };
}

export function App() {
  const [board, setBoard] = useState<Board>();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selectedProjectKey, setSelectedProjectKey] = useState(() => localStorage.getItem("nightshift-project") ?? "");
  const [triageTarget, setTriageTarget] = useState<{ repo?: string; link?: string }>();
  const [problem, setProblem] = useState("");
  // A short message about the last drop.
  const [message, setMessage] = useState("");
  const [version, setVersion] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [dialog, setDialog] = useState<"projects" | "add" | "status" | "palette" | null>(null);
  const [password, setPassword] = useState<{ wasWrong: boolean; done: (p: string) => void; stop: () => void }>();

  const [page, setPage] = useState<Page>("tasks");
  const [view, setView] = useState<View>("board");
  const [tabs, setTabs] = useState<string[]>([]);
  // The ID of the open task. Without an ID, the page is open.
  const [openId, setOpenId] = useState<string>();
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const side = useSidebar();
  const health = useHealth(dialog === "status");

  const reloadWorkspaces = useCallback(() => {
    api.workspaces().then((r) => setWorkspaces(r.workspaces), () => undefined);
  }, []);

  const refresh = useCallback(async () => {
    try {
      setBoard(await api.board());
      reloadWorkspaces();
      setProblem("");
      setNow(Date.now());
      setVersion((v) => v + 1);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    }
  }, [reloadWorkspaces]);

  useEffect(() => {
    localStorage.setItem("nightshift-project", selectedProjectKey);
  }, [selectedProjectKey]);

  useEffect(() => {
    onPasswordNeeded(
      (wasWrong) =>
        new Promise((resolve, reject) => {
          const close = () => setPassword(undefined);
          setPassword({
            wasWrong,
            done: (p) => (close(), resolve(p)),
            stop: () => (close(), reject(new Error("Enter the Nightshift password to continue"))),
          });
        }),
    );

    // An open connection keeps the Sprite awake. Close it when the user cannot see the page.
    let connection: AbortController | undefined;
    const update = () => {
      connection?.abort();
      connection = undefined;
      if (document.hidden) return;
      connection = new AbortController();
      void watchBoard(refresh, () => setProblem("The live connection stopped. Nightshift tries again."), connection.signal);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      connection?.abort();
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);

  const working = (board?.counts.working ?? 0) > 0;
  useEffect(() => {
    if (!working) return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [working]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      const command = e.metaKey || e.ctrlKey;
      if (command && !e.shiftKey && !e.altKey && (key === "k" || key === "b")) {
        e.preventDefault();
        if (key === "b") side.setShown((s) => !s);
        else if (!document.querySelector("dialog[open]")) setDialog("palette");
        return;
      }
      if (command || e.altKey || (e.target as HTMLElement).closest("input, textarea, select, dialog")) return;
      if (key === "n") {
        e.preventDefault();
        setDialog("add");
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [side.setShown]);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 5000);
    return () => clearTimeout(timer);
  }, [message]);

  const all = board?.cards ?? [];
  const projects = useMemo(
    () => deriveProjects(workspaces, board?.repositories ?? [], all),
    [workspaces, board?.repositories, all],
  );
  const activeProject = projects.find((p) => p.key === selectedProjectKey);
  const projectCards = useMemo(
    () => (activeProject ? all.filter((c) => matchesProject(c, activeProject)) : all),
    [all, activeProject],
  );
  const cards = source ? projectCards.filter((c) => c.source === source) : projectCards;
  const sources = [...new Set(projectCards.map((c) => c.source))];
  const openCard = all.find((c) => c.id === openId);
  const openTabs = tabs.flatMap((id) => all.find((c) => c.id === id) ?? []);
  const hideOnPhone = () => isNarrow() && side.setShown(false);
  const hasGitHub = Boolean(health?.connectors.some((c) => c.connector === "github" && c.mode !== "simulated"));

  const openTriage = (repo?: string, link?: string) => {
    setTriageTarget({ repo, link });
    setDialog("projects");
  };

  const selectProject = (key: string) => {
    setSelectedProjectKey(key);
    setSource("");
    setPage("tasks");
    setOpenId(undefined);
    hideOnPhone();
  };

  const openTask = (id: string) => {
    setTabs((t) => (t.includes(id) ? t : [...t, id]));
    setOpenId(id);
    hideOnPhone();
  };
  const closeTask = (id: string) => {
    const at = tabs.indexOf(id);
    const rest = tabs.filter((t) => t !== id);
    setTabs(rest);
    if (openId === id) setOpenId(rest[at] ?? rest[at - 1]);
  };
  const moveTask = async (card: BoardCard, to: BoardColumn, before?: string) => {
    // Show the new place now. The server then sends the real board.
    setBoard((b) => {
      if (!b) return b;
      const rest = b.cards.filter((c) => c.id !== card.id);
      const at = before ? rest.findIndex((c) => c.id === before) : rest.length;
      rest.splice(at, 0, { ...card, column: to });
      return { ...b, cards: rest };
    });
    try {
      setMessage((await api.moveJob(card.id, to, before)).message ?? "");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
    void refresh();
  };
  const openPage = (p: Page) => {
    setPage(p);
    setOpenId(undefined);
    setQuery("");
    hideOnPhone();
  };
  const openView = (v: View) => {
    openPage("tasks");
    setView(v);
  };

  const current = PAGES.find((p) => p.key === page)!;
  const commands = (): Command[] => [
    { id: "projects", label: "Set up / triage a project", icon: <FolderGit2 size={14} />, run: () => openTriage(activeProject?.slug, activeProject?.repositoryName) },
    { id: "add", label: "Create task", hint: "N", icon: <Plus size={14} />, run: () => setDialog("add") },
    ...(board?.ready ? [{ id: "start", label: "Start the night", icon: <Play size={14} />, run: () => void api.startNight().catch((e: Error) => setProblem(e.message)) }] : []),
    ...all.map((c) => ({ id: c.id, label: c.title, hint: COLUMNS.find((k) => k.key === c.column)!.title, icon: <SourceMark name={c.source} />, run: () => openTask(c.id) })),
    ...VIEWS.map(({ key, label, icon: Icon }) => ({ id: key, label: `Go to ${label}`, icon: <Icon size={14} />, run: () => openView(key) })),
    ...PAGES.slice(1).map(({ key, label, icon: Icon }) => ({ id: key, label: `Go to ${label}`, icon: <Icon size={14} />, run: () => openPage(key) })),
    { id: "side", label: side.shown ? "Hide the sidebar" : "Show the sidebar", hint: `${MOD}B`, icon: <PanelLeft size={14} />, run: () => side.setShown(!side.shown) },
    { id: "system", label: "System", icon: <Settings2 size={14} />, run: () => setDialog("status") },
  ];

  return (
    <div className="shell">
      {side.shown && (
        <>
          <aside className="sidebar" style={{ width: side.width }} aria-label="Sidebar">
            <Sidebar
              board={board}
              cards={projectCards}
              projects={projects}
              selectedProjectKey={activeProject?.key ?? ""}
              health={health}
              now={now}
              page={openCard ? undefined : page}
              openId={openCard?.id}
              onHide={() => side.setShown(false)}
              onSearch={() => setDialog("palette")}
              onSelectProject={selectProject}
              onPage={openPage}
              onOpen={openTask}
              onCreateTask={() => setDialog("add")}
              onSystem={() => setDialog("status")}
            />
          </aside>
          <Resizer width={side.width} onResize={side.resize} onHide={() => side.setShown(false)} />
          <button type="button" className="scrim" aria-label="Hide the sidebar" onClick={() => side.setShown(false)} />
        </>
      )}

      <div className="window">
        <div className="tabbar">
          {!side.shown && (
            <button type="button" className="icon-button" aria-label="Show the sidebar" title={`Show the sidebar (${MOD}B)`} onClick={() => side.setShown(true)}>
              <PanelLeft size={15} />
            </button>
          )}
          <div className="tabs">
            <div className={`tab ${openCard ? "" : "tab-open"}`}>
              <button type="button" aria-current={openCard ? undefined : "page"} onClick={() => setOpenId(undefined)}>
                <current.icon size={14} /> {current.label}
              </button>
            </div>
            {openTabs.map((c) => (
              <div key={c.id} className={`tab ${c === openCard ? "tab-open" : ""}`} onAuxClick={(e) => e.button === 1 && closeTask(c.id)}>
                <button type="button" aria-current={c === openCard ? "page" : undefined} title={c.title} onClick={() => setOpenId(c.id)}>
                  <SourceMark name={c.source} /> <span>{c.title}</span> <Sign state={signOf(c)} />
                </button>
                <button type="button" className="tab-close" aria-label={`Close ${c.title}`} onClick={() => closeTask(c.id)}>
                  <X size={12} />
                </button>
              </div>
            ))}
            <button type="button" className="icon-button" aria-label="Add a task" title="Add a task (N)" onClick={() => setDialog("add")}>
              <Plus size={15} />
            </button>
          </div>
          {board && <Night board={board} />}
        </div>

        <main className="pane">
          {problem && (
            <p className="notice" role="alert">
              {problem}
              <button type="button" className="button" onClick={refresh}>
                Try again
              </button>
            </p>
          )}
          {openCard ? (
            <TaskDetail key={openCard.id} card={openCard} now={now} version={version} />
          ) : page !== "tasks" ? (
            <>
              <header className="pane-head">
                <h1>{current.label}</h1>
                {page === "projects" && (
                  <button className="button button-primary push" onClick={() => openTriage()}>
                    <Plus size={14} /> Attach repository
                  </button>
                )}
                {page !== "briefing" && page !== "agents" && page !== "projects" && (
                  <input type="search" className="find push" placeholder="Filter" aria-label={`Filter ${current.label}`} value={query} onChange={(e) => setQuery(e.target.value)} />
                )}
              </header>
              {page === "briefing" ? (
                <Briefing version={version} cards={all} onOpen={openTask} />
              ) : page === "projects" ? (
                <ProjectsPage
                  projects={projects}
                  repositories={board?.repositories ?? []}
                  github={hasGitHub}
                  onSelectProject={selectProject}
                  onTriageRepo={openTriage}
                  onWorkspacesChanged={reloadWorkspaces}
                />
              ) : page === "agents" ? (
                <Agents agents={board?.agents} />
              ) : page === "files" ? (
                <Files version={version} query={query} onOpen={openTask} />
              ) : (
                <Memory version={version} query={query} workspace={activeProject?.slug ?? activeProject?.repositoryName} />
              )}
            </>
          ) : projectCards.length === 0 ? (
            !board ? !problem && <p className="empty">Loading the board…</p> : (
              <FirstTask
                project={activeProject}
                repositories={board.repositories}
                github={hasGitHub}
                onProjects={() => openTriage(activeProject?.slug, activeProject?.repositoryName)}
                onCreateTask={() => setDialog("add")}
              />
            )
          ) : (
            <>
              <header className="pane-head">
                <div className="views" role="group" aria-label="View">
                  {VIEWS.map(({ key, label, icon: Icon }) => (
                    <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}>
                      <Icon size={14} /> <span>{label}</span>
                    </button>
                  ))}
                </div>
                {activeProject?.slug && hasGitHub && (
                  <button
                    type="button"
                    className="button push"
                    onClick={() => openTriage(activeProject.slug, activeProject.repositoryName)}
                  >
                    <Logo name="github" size={14} /> Triage issues
                  </button>
                )}
                {sources.length > 1 && (
                  <select className={`quiet ${activeProject?.slug && hasGitHub ? "" : "push"}`} aria-label="Added by" value={source} onChange={(e) => setSource(e.target.value)}>
                    <option value="">Added by anyone</option>
                    {sources.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                )}
              </header>
              <ShiftProgress cards={cards} agents={board?.agents ?? []} />
              <Morning cards={cards} now={now} />
              {view === "list" ? (
                <ListView cards={cards} now={now} onOpen={openTask} />
              ) : view === "timeline" ? (
                <Timeline cards={cards} now={now} onOpen={openTask} />
              ) : (
                <Kanban cards={cards} now={now} onOpen={openTask} onAdd={() => setDialog("add")} onMove={moveTask} />
              )}
            </>
          )}
        </main>
      </div>

      {message && (
        <p className="toast" role="status">
          {message}
        </p>
      )}
      {dialog === "palette" && <Palette commands={commands()} onClose={() => setDialog(null)} />}
      {dialog === "projects" && (
        <ProjectSetup
          repositories={board?.repositories ?? []}
          github={hasGitHub}
          initialRepo={triageTarget?.repo}
          initialLink={triageTarget?.link}
          onWorkspacesChanged={(slug) => {
            reloadWorkspaces();
            if (slug) setSelectedProjectKey(slug);
          }}
          onClose={() => {
            setDialog(null);
            setTriageTarget(undefined);
          }}
        />
      )}
      {dialog === "add" && (
        <AddTask
          repositories={board?.repositories ?? []}
          defaultRepository={activeProject?.repositoryName}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "status" && <SystemStatus health={health} repositories={board?.repositories ?? []} onClose={() => setDialog(null)} />}
      {password && <PasswordDialog wasWrong={password.wasWrong} onSubmit={password.done} onClose={password.stop} />}
    </div>
  );
}

/** Drag to change the width. Drag far to the left to hide the sidebar. Double-click to reset. */
function Resizer({ width, onResize, onHide }: { width: number; onResize: (w: number) => void; onHide: () => void }) {
  // The width at the start of the drag.
  const from = useRef(0);
  const move = (e: PointerEvent) => {
    if (!from.current) return;
    if (e.clientX < SIDE.min / 2) {
      onResize(from.current);
      onHide();
    } else onResize(e.clientX);
  };
  const onKey = (e: ReactKeyboardEvent) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (step) onResize(width + step);
  };
  return (
    <div
      className="resizer"
      role="separator"
      tabIndex={0}
      aria-label="Width of the sidebar"
      aria-orientation="vertical"
      aria-valuemin={SIDE.min}
      aria-valuemax={SIDE.max}
      aria-valuenow={width}
      onPointerDown={(e) => {
        from.current = width;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={move}
      onPointerUp={() => (from.current = 0)}
      onPointerCancel={() => (from.current = 0)}
      onDoubleClick={() => onResize(SIDE.normal)}
      onKeyDown={onKey}
    />
  );
}

/** Starts the night, or says that the user can sleep. */
function Night({ board }: { board: Board }) {
  const start = useAction();
  const active = board.counts.working + board.counts.tonight - board.ready > 0;
  return (
    <div className="night">
      {start.error ? (
        <span className="error" role="alert">
          {start.error}
        </span>
      ) : (
        active && (
          <span role="status">
            <Spinner /> You can go to sleep now
          </span>
        )
      )}
      {board.ready > 0 && (
        <button type="button" className="button button-primary" disabled={start.busy} onClick={() => start.run(api.startNight)}>
          {active ? `Add ${board.ready} to this night` : "Start the night"}
        </button>
      )}
    </div>
  );
}

/** Compact live shift progress bar & active agent usage summary above the Kanban board. */
function ShiftProgress({ cards, agents }: { cards: BoardCard[]; agents: Board["agents"] }) {
  if (cards.length === 0) return null;
  const total = cards.length;
  const accepted = cards.filter((c) => c.acceptance === "ACCEPTED").length;
  const verifiedPending = cards.filter((c) => c.status === "COMPLETED" && c.acceptance !== "ACCEPTED").length;
  const workingCount = cards.filter((c) => c.column === "working").length;
  const queuedCount = cards.filter((c) => c.column === "tonight").length;
  const reviewCount = cards.filter((c) => c.column === "attention" || c.column === "needs_you").length;
  const pct = (n: number) => `${(n / total) * 100}%`;
  const liveAgents = agents.filter((a) => a.connected);

  return (
    <div className="shift-bar" aria-label="Shift progress">
      <div className="shift-track" role="img" aria-label={`${accepted} accepted, ${verifiedPending} verified pending review, ${workingCount} working of ${total} tasks`}>
        {accepted > 0 && <span className="seg seg-accepted" style={{ width: pct(accepted) }} />}
        {verifiedPending > 0 && <span className="seg seg-verified" style={{ width: pct(verifiedPending) }} />}
        {workingCount > 0 && <span className="seg seg-working" style={{ width: pct(workingCount) }} />}
      </div>
      <div className="shift-meta">
        <span>
          <b>{accepted + verifiedPending}/{total}</b> verified
          {accepted > 0 && ` (${accepted} accepted)`}
          {workingCount > 0 && ` · ${workingCount} working`}
          {queuedCount > 0 && ` · ${queuedCount} tonight`}
          {reviewCount > 0 && ` · ${reviewCount} need review`}
        </span>
        {liveAgents.length > 0 && (
          <span className="muted">
            {liveAgents
              .map((a) => {
                const max = a.effectiveAllowance?.fiveHours?.usableMax;
                return `${a.name}: ${tokens(a.used.fiveHours)}${max ? `/${tokens(max)}` : ""} tok`;
              })
              .join(" · ")}
          </span>
        )}
      </div>
    </div>
  );
}

/** What the night did. It shows when all work ended, for the tasks that ended in the last 16 hours. */
function Morning({ cards, now }: { cards: BoardCard[]; now: number }) {
  if (cards.some((c) => c.column === "working" || c.status === "QUEUED")) return null;
  const ended = cards.filter((c) => c.startedAt && c.completedAt && c.column !== "tonight" && now - Date.parse(c.completedAt) < 16 * 3_600_000);
  if (ended.length === 0) return null;
  const count = (column: BoardColumn) => ended.filter((c) => c.column === column).length;
  const parts = (
    [
      ["done", "done"],
      ["needs_you", "waiting for you"],
      ["attention", "to review"],
      ["more_time", "out of time"],
    ] as const
  ).filter(([column]) => count(column) > 0);
  return (
    <p className="morning">
      <b>The night is complete.</b>
      {parts.map(([column, label]) => (
        <span key={column} className="state">
          <Sign state={column} /> {count(column)} {label}
        </span>
      ))}
      <span>{duration(ended.reduce((ms, c) => ms + workedMs(c, now), 0))} of work</span>
    </p>
  );
}

function FirstTask(props: {
  project?: ProjectItem;
  repositories: string[];
  github: boolean;
  onProjects: () => void;
  onCreateTask: () => void;
}) {
  const { project, repositories, github, onProjects, onCreateTask } = props;
  const { busy, error, run } = useAction();

  if (project) {
    return (
      <div className="first">
        <ProjectBadge seed={project.key} size={44} />
        <h1>{project.label}</h1>
        <p>
          {project.slug
            ? `No tasks queued for ${project.slug} yet. Let Nightshift analyze its open issues and ask a few quick questions.`
            : `Local runner connected for ${project.label}. Link its GitHub repository to triage open issues, or create a task directly.`}
        </p>
        <div className="buttons">
          {github && (
            <button type="button" className="button button-primary" onClick={onProjects}>
              <Logo name="github" size={14} /> {project.slug ? "Triage open issues" : "Link GitHub & triage"}
            </button>
          )}
          <button type="button" className={github ? "button" : "button button-primary"} onClick={onCreateTask}>
            Create task
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="first">
      <h1>Set up your projects for tonight</h1>
      <p>
        Attach a GitHub repository and Nightshift will analyze open issues, ask a few quick questions, and propose tonight&apos;s work for you.
      </p>
      {repositories.length > 0 && (
        <p className="muted">
          Connected local runner: <b>{repositories.join(", ")}</b>
        </p>
      )}
      <div className="buttons">
        <button type="button" className="button button-primary" onClick={onProjects}>
          Set up a project
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => run(api.runSamples)}>
          Run sample tasks
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
