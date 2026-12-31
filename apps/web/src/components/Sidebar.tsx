import { BookText, Bot, ChevronDown, FileText, FolderGit2, PanelLeft, Play, Plus, Search, Settings2, SquareKanban } from "lucide-react";
import { useState } from "react";
import { api, type Board, type BoardCard, type BoardColumn, type Health } from "../api";
import { cardsIn, COLUMNS, duration, MOD, Sign, signOf, SourceMark, startsNext, useAction, workedMs } from "../ui";

export type Page = "tasks" | "agents" | "files" | "memory";
export const PAGES = [
  { key: "tasks", label: "Board", icon: SquareKanban },
  { key: "agents", label: "Agents", icon: Bot },
  { key: "files", label: "Files", icon: FileText },
  { key: "memory", label: "Memory", icon: BookText },
] as const;

// The tasks that need the user come first.
const GROUPS: BoardColumn[] = ["needs_you", "attention", "working", "tonight", "more_time", "done"];

interface SidebarProps {
  board?: Board;
  health?: Health;
  now: number;
  page?: Page;
  openId?: string;
  onHide: () => void;
  onSearch: () => void;
  onPage: (page: Page) => void;
  onOpen: (id: string) => void;
  onProjects: () => void;
  onCreateTask: () => void;
  onSystem: () => void;
}

export function Sidebar(props: SidebarProps) {
  const { board, health } = props;
  return (
    <>
      <div className="side-head">
        <b>Nightshift</b>
        <button type="button" className="icon-button" aria-label="Hide the sidebar" title={`Hide the sidebar (${MOD}B)`} onClick={props.onHide}>
          <PanelLeft size={15} />
        </button>
      </div>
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
          const cards = cardsIn(key, board?.cards ?? []);
          return cards.length > 0 && <Group key={key} column={key} cards={cards} {...props} />;
        })}
        {board?.cards.length === 0 && <p className="side-empty">Your tasks come here.</p>}
      </div>

      <div className="side-actions">
        <button type="button" className="item" onClick={props.onProjects}>
          <FolderGit2 size={14} /> Projects &amp; triage
        </button>
        <button type="button" className="item" onClick={props.onCreateTask}>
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

function Group({ column, cards, now, openId, onOpen }: SidebarProps & { column: BoardColumn; cards: BoardCard[] }) {
  const [open, setOpen] = useState(true);
  const start = useAction();
  return (
    <section className="group">
      <h2 className={`group-${column}`}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {COLUMNS.find((c) => c.key === column)!.title} <span>{cards.length}</span>
          <ChevronDown size={12} />
        </button>
        {column === "tonight" && (
          <button type="button" className="icon-button" aria-label="Start the night" title="Start the night" disabled={start.busy} onClick={() => start.run(api.startNight)}>
            <Play size={12} />
          </button>
        )}
      </h2>
      {open &&
        cards.map((c) => (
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
