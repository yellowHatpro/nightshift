import { Sunrise, BookText, Bot, ChevronDown, FileText, FolderGit2, PanelLeft, Play, Plus, Search, Settings2, SquareKanban } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { api, type Board, type BoardCard, type BoardColumn, type Health } from "../api";
import { cardsIn, COLUMNS, Count, duration, MOD, Sign, signOf, SourceMark, startsNext, tokens, useAction, workedMs } from "../ui";
import { ProjectSwitcher, type ProjectItem } from "./ProjectSwitcher";

export type Page = "tasks" | "briefing" | "projects" | "agents" | "files" | "memory";
export const PAGES = [
  { key: "tasks", label: "Board", about: "What your agents do tonight", icon: SquareKanban },
  { key: "briefing", label: "Briefing", about: "Approve and review the work of the night", icon: Sunrise },
  { key: "projects", label: "Projects", about: "Repositories and connected folders", icon: FolderGit2 },
  { key: "agents", label: "Agents", about: "Limits, reserves, and usage", icon: Bot },
  { key: "files", label: "Files", about: "Everything that your tasks made", icon: FileText },
  { key: "memory", label: "Memory", about: "What all agents remember", icon: BookText },
] as const;

// The tasks that need the user come first.
const GROUPS: BoardColumn[] = ["needs_you", "attention", "working", "tonight", "more_time", "done"];

interface SidebarProps {
  board?: Board;
  cards: BoardCard[];
  projects: ProjectItem[];
  selectedProjectKey: string;
  health?: Health;
  now: number;
  page?: Page;
  openId?: string;
  onHide: () => void;
  onSearch: () => void;
  onSelectProject: (key: string) => void;
  onPage: (page: Page) => void;
  onOpen: (id: string) => void;
  onCreateTask: () => void;
  onSystem: () => void;
}

export function Sidebar(props: SidebarProps) {
  const { board, cards, projects, selectedProjectKey, health } = props;
  const totalCards = board?.cards.length ?? 0;
  // The mark stays at the last page while a task is open.
  const [at, setAt] = useState(0);
  const index = PAGES.findIndex((p) => p.key === props.page);
  if (index >= 0 && index !== at) setAt(index);
  const doneCards = board?.cards.filter((c) => c.status === "COMPLETED").length ?? 0;

  return (
    <>
      <div className="side-head">
        <Moon />
        <span>
          <b>Nightshift</b>
          <small>Works while you sleep</small>
        </span>
        <button type="button" className="icon-button" aria-label="Hide the sidebar" title={`Hide the sidebar (${MOD}B)`} onClick={props.onHide}>
          <PanelLeft size={15} />
        </button>
      </div>

      <button type="button" className="search" onClick={props.onSearch}>
        <Search size={15} /> Search <kbd>{MOD}K</kbd>
      </button>

      <ProjectSwitcher
        projects={projects}
        selectedKey={selectedProjectKey}
        totalCards={totalCards}
        doneCards={doneCards}
        onSelect={props.onSelectProject}
        onAllProjects={() => props.onPage("projects")}
      />

      <nav aria-label="Pages">
        <i className="nav-mark" hidden={!props.page} style={{ "--at": at } as CSSProperties} />
        {PAGES.map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" className="item" aria-current={props.page === key ? "page" : undefined} onClick={() => props.onPage(key)}>
            <Icon size={16} /> {label} <Count n={toDo(key, cards)} live={key === "tasks"} />
          </button>
        ))}
      </nav>

      <div className="side-tasks">
        {cards.length > 0 && <p className="side-label">Tasks</p>}
        {GROUPS.map((key) => {
          const groupCards = cardsIn(key, cards);
          return groupCards.length > 0 && <Group key={key} column={key} groupCards={groupCards} {...props} />;
        })}
        {cards.length === 0 && <p className="side-empty">Your tasks come here.</p>}
      </div>

      <div className="side-actions">
        <button type="button" className="item side-create" onClick={props.onCreateTask}>
          <Plus size={14} /> Create task <kbd>N</kbd>
        </button>
      </div>

      <Allowance agents={board?.agents ?? []} onOpen={() => props.onPage("agents")} />

      <button type="button" className="side-foot" onClick={props.onSystem}>
        <i className={`sign ${health?.worker.ok ? "sign-done" : "sign-failed"}`} />
        <span>
          {!health ? "Connecting" : !health.worker.ok ? "Worker is offline" : health.onSprite ? "Fly.io Sprites" : "This computer"}
        </span>
        <Settings2 size={14} />
      </button>
    </>
  );
}

/** The number of tasks that a page shows as active: work in progress, or work for the user. */
export function toDo(page: Page, cards: BoardCard[]): number {
  if (page === "tasks") return cards.filter((c) => c.column === "working").length;
  if (page !== "briefing") return 0;
  return cards.filter((c) => c.actions.length > 0 || (c.status === "COMPLETED" && !c.goal && c.acceptance === "PENDING_REVIEW")).length;
}

function Moon() {
  return (
    <svg className="brand" width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
      <path d="M23.6 19.4A8 8 0 0 1 14.6 10a8 8 0 1 0 9 9.4z" />
    </svg>
  );
}

/** The tokens that the agents used in the last five hours, and the part of the allowance that is left. */
function Allowance({ agents, onOpen }: { agents: Board["agents"]; onOpen: () => void }) {
  const live = agents.filter((a) => a.connected || a.used.fiveHours > 0);
  const limited = live.filter((a) => a.effectiveAllowance?.fiveHours);
  const shown = limited.length > 0 ? limited : live;
  if (shown.length === 0) return null;
  const used = shown.reduce((n, a) => n + a.used.fiveHours, 0);
  const max = limited.reduce((n, a) => n + a.effectiveAllowance.fiveHours!.usableMax, 0);
  return (
    <button
      type="button"
      className="allowance"
      title={live.map((a) => `${a.name}: ${tokens(a.used.fiveHours)} tokens in 5 hours`).join("\n")}
      onClick={onOpen}
    >
      {max > 0 && (
        <svg viewBox="0 0 200 64" aria-hidden="true">
          <path className="arc" pathLength={100} d="M12 62A110 110 0 0 1 188 62" />
          {used > 0 && <path className="arc arc-used" pathLength={100} strokeDasharray={`${Math.min(100, (used / max) * 100)} 200`} d="M12 62A110 110 0 0 1 188 62" />}
        </svg>
      )}
      <b>
        {tokens(used)} {max > 0 && <small>/ {tokens(max)}</small>}
      </b>
      <span>{max > 0 ? `${limited.map((a) => a.name).join(", ")} tokens, 5 hours` : "Tokens in the last 5 hours"}</span>
    </button>
  );
}

function Group({ column, groupCards, now, openId, onOpen }: SidebarProps & { column: BoardColumn; groupCards: BoardCard[] }) {
  const [open, setOpen] = useState(true);
  const start = useAction();
  return (
    <section className="group">
      <h2 className={`group-${column}`}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {COLUMNS.find((c) => c.key === column)!.title} <span>{groupCards.length}</span>
          <ChevronDown size={12} />
        </button>
        {column === "tonight" && (
          <button type="button" className="icon-button" aria-label="Start the night" title="Start the night" disabled={start.busy} onClick={() => start.run(api.startNight)}>
            <Play size={12} />
          </button>
        )}
      </h2>
      <div className={`group-items ${open ? "" : "is-closed"}`} inert={!open}>
        <div>
          {groupCards.map((c) => (
            <button key={c.id} type="button" className="item" title={c.title} aria-current={openId === c.id ? "page" : undefined} onClick={() => onOpen(c.id)}>
              <SourceMark name={c.source} />
              <span className="item-text">
                {c.title} {c.column === "working" && c.steps.current && <small>{c.steps.current}</small>}
              </span>
              {c.startedAt && c.column !== "tonight" && !startsNext(c) && <time>{duration(workedMs(c, now))}</time>}
              <Sign state={signOf(c)} />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
