import { Sunrise, BookText, Bot, ChevronDown, FileText, FolderGit2, PanelLeft, Play, Plus, Search, Settings2, SquareKanban } from "lucide-react";
import { useState } from "react";
import { api, type Board, type BoardCard, type BoardColumn, type Health } from "../api";
import { cardsIn, COLUMNS, duration, MOD, Sign, signOf, SourceMark, startsNext, useAction, workedMs } from "../ui";
import { ProjectSwitcher, type ProjectItem } from "./ProjectSwitcher";

export type Page = "tasks" | "briefing" | "projects" | "agents" | "files" | "memory";
export const PAGES = [
  { key: "tasks", label: "Board", icon: SquareKanban },
  { key: "briefing", label: "Briefing", icon: Sunrise },
  { key: "projects", label: "Projects", icon: FolderGit2 },
  { key: "agents", label: "Agents", icon: Bot },
  { key: "files", label: "Files", icon: FileText },
  { key: "memory", label: "Memory", icon: BookText },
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
  const doneCards = board?.cards.filter((c) => c.status === "COMPLETED").length ?? 0;

  return (
    <>
      <div className="side-head">
        <b>Nightshift</b>
        <button type="button" className="icon-button" aria-label="Hide the sidebar" title={`Hide the sidebar (${MOD}B)`} onClick={props.onHide}>
          <PanelLeft size={15} />
        </button>
      </div>

      <ProjectSwitcher
        projects={projects}
        selectedKey={selectedProjectKey}
        totalCards={totalCards}
        doneCards={doneCards}
        onSelect={props.onSelectProject}
        onAllProjects={() => props.onPage("projects")}
      />

      <button type="button" className="search" onClick={props.onSearch}>
        <Search size={14} /> Search or run <kbd>{MOD}K</kbd>
      </button>

      <nav aria-label="Pages">
        {PAGES.map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" className="item" aria-current={props.page === key ? "page" : undefined} onClick={() => props.onPage(key)}>
            <Icon size={14} /> {label}
          </button>
        ))}
      </nav>

      <div className="side-tasks">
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
      {open &&
        groupCards.map((c) => (
          <button key={c.id} type="button" className="item" title={c.title} aria-current={openId === c.id ? "page" : undefined} onClick={() => onOpen(c.id)}>
            <SourceMark name={c.source} />
            <span className="item-text">
              {c.title} {c.column === "working" && c.steps.current && <small>{c.steps.current}</small>}
            </span>
            {c.startedAt && c.column !== "tonight" && !startsNext(c) && <time>{duration(workedMs(c, now))}</time>}
            <Sign state={signOf(c)} />
          </button>
        ))}
    </section>
  );
}
