import { ArrowRight, Check, ChevronDown, Home } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BoardCard, Workspace } from "../api";
import { isWorking } from "../ui";

interface ProjectIdentity {
  /** Stable identifier: workspace slug ("owner/repo") or local repository name ("my-app"). */
  key: string;
  /** Short display title (e.g. "my-app"). */
  label: string;
  /** Full GitHub slug when attached (e.g. "owner/my-app"). */
  slug?: string;
  /** Connected or configured Local Runner repository folder name. */
  repositoryName?: string;
  workspace?: Workspace;
  runnerConnected: boolean;
}

export interface ProjectItem extends ProjectIdentity {
  tonight: number;
  working: number;
  readyIds: string[];
  totalTasks: number;
  verifiedTasks: number;
  acceptedTasks: number;
  progressPct: number;
}

export function matchesProject(card: BoardCard, project?: ProjectIdentity): boolean {
  if (!project) return true;
  if (card.workspace && project.slug) return card.workspace === project.slug;
  // A project that is not connected has no folder name. Its tasks use the name of the GitHub repository.
  return card.repository !== undefined && card.repository === (project.repositoryName ?? project.slug?.split("/")[1]);
}

export function deriveProjects(
  workspaces: Workspace[],
  connectedRepos: string[],
  cards: BoardCard[],
): ProjectItem[] {
  const map = new Map<string, ProjectIdentity>();
  const byRepoName = new Map<string, string>();

  for (const ws of workspaces) {
    const shortName = ws.slug.split("/")[1] ?? ws.slug;
    const key = ws.slug;
    map.set(key, {
      key,
      label: shortName,
      slug: ws.slug,
      repositoryName: ws.repositoryName,
      workspace: ws,
      runnerConnected: !!ws.repositoryName && connectedRepos.includes(ws.repositoryName),
    });
    if (ws.repositoryName) byRepoName.set(ws.repositoryName, key);
  }

  for (const repo of connectedRepos) {
    const existingKey = byRepoName.get(repo);
    if (existingKey) {
      const cur = map.get(existingKey)!;
      cur.runnerConnected = true;
      cur.repositoryName ??= repo;
      continue;
    }
    map.set(repo, {
      key: repo,
      label: repo,
      repositoryName: repo,
      runnerConnected: true,
    });
    byRepoName.set(repo, repo);
  }

  return [...map.values()].map((item) => {
    const scoped = cards.filter((c) => matchesProject(c, item));
    const tonight = scoped.filter((c) => c.column === "tonight").length;
    const working = scoped.filter(isWorking).length;
    const readyIds = scoped.filter((c) => c.status === "READY").map((c) => c.id);
    const totalTasks = scoped.length;
    const verifiedTasks = scoped.filter((c) => c.status === "COMPLETED").length;
    const acceptedTasks = scoped.filter((c) => c.acceptance === "ACCEPTED").length;
    const progressPct = totalTasks > 0 ? Math.round((verifiedTasks / totalTasks) * 100) : 0;
    return { ...item, tonight, working, readyIds, totalTasks, verifiedTasks, acceptedTasks, progressPct };
  });
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

const PALETTES = [
  { bg: "#261b1b", fg: "#e8685c", mid: "#8f3a36" },
  { bg: "#262116", fg: "#e5b84b", mid: "#8a6d28" },
  { bg: "#172421", fg: "#4fc4a4", mid: "#286e5c" },
  { bg: "#192030", fg: "#6c9ef8", mid: "#365694" },
  { bg: "#221b2c", fg: "#b48cf2", mid: "#634694" },
  { bg: "#1c2329", fg: "#69c7e8", mid: "#326c82" },
] as const;

/** Crisp Swiss-editorial geometric square cover badge, deterministically derived from project key. */
export function ProjectBadge({ seed, size = 32 }: { seed: string; size?: number }) {
  const h = hashSeed(seed);
  const p = PALETTES[h % PALETTES.length]!;
  const motif = (h >> 3) % 5;

  return (
    <svg
      className="proj-badge"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
    >
      <rect width="32" height="32" rx="7" fill={p.bg} />
      {motif === 0 && (
        <>
          {[6, 11, 16, 21, 26].map((x, i) => (
            <rect
              key={x}
              x={x - 1.5}
              y={7 + ((i * 3) % 7)}
              width="3"
              height={18 - ((i * 3) % 7)}
              rx="1.5"
              fill={i >= 2 ? p.fg : p.mid}
              opacity={0.45 + i * 0.13}
            />
          ))}
        </>
      )}
      {motif === 1 && (
        <>
          <path d="M4 22 Q11 13 18 19 T28 13" fill="none" stroke={p.mid} strokeWidth="2.2" strokeLinecap="round" />
          <path d="M4 16 Q12 8 19 14 T28 9" fill="none" stroke={p.fg} strokeWidth="2.2" strokeLinecap="round" />
          <path d="M4 26 Q13 19 20 24 T28 20" fill="none" stroke={p.mid} strokeWidth="1.6" opacity="0.7" strokeLinecap="round" />
        </>
      )}
      {motif === 2 && (
        <>
          <polygon points="7,25 16,7 25,25" fill={p.mid} opacity="0.55" />
          <polygon points="16,7 25,25 16,25" fill={p.fg} />
        </>
      )}
      {motif === 3 && (
        <>
          {[8, 16, 24].flatMap((x, xi) =>
            [8, 16, 24].map((y, yi) => (
              <circle
                key={`${x}-${y}`}
                cx={x}
                cy={y}
                r={xi === yi ? 2.6 : 1.7}
                fill={xi + yi >= 2 ? p.fg : p.mid}
                opacity={0.4 + ((xi + yi) % 3) * 0.28}
              />
            )),
          )}
        </>
      )}
      {motif === 4 && (
        <>
          <circle cx="10" cy="22" r="2.2" fill={p.fg} />
          <circle cx="17" cy="14" r="2.2" fill={p.fg} />
          <circle cx="24" cy="10" r="2.2" fill={p.mid} />
          <path d="M10 22 L17 14 L24 10" fill="none" stroke={p.fg} strokeWidth="1.8" strokeLinecap="round" />
          <path d="M6 12 A14 14 0 0 1 22 26" fill="none" stroke={p.mid} strokeWidth="1.4" strokeDasharray="2 3" />
        </>
      )}
      <rect x="0.5" y="0.5" width="31" height="31" rx="6.5" fill="none" stroke="rgba(255,255,255,0.1)" />
    </svg>
  );
}

export function ProgressRing({ pct, size = 13 }: { pct: number; size?: number }) {
  const r = 4.6;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const offset = c - (clamped / 100) * c;
  return (
    <svg className="ring" width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r={r} className="ring-track" />
      {clamped > 0 && (
        <circle
          cx="6"
          cy="6"
          r={r}
          className="ring-fill"
          strokeDasharray={c}
          strokeDashoffset={offset}
          transform="rotate(-90 6 6)"
        />
      )}
    </svg>
  );
}

interface SwitcherProps {
  projects: ProjectItem[];
  selectedKey: string;
  totalCards: number;
  doneCards: number;
  onSelect: (key: string) => void;
  onAllProjects: () => void;
}

/** Tactile project switcher card & elevated floating dropdown at the top of the sidebar. */
export function ProjectSwitcher(props: SwitcherProps) {
  const { projects, selectedKey, totalCards, doneCards, onSelect, onAllProjects } = props;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const active = projects.find((p) => p.key === selectedKey);
  const allPct = totalCards > 0 ? Math.round((doneCards / totalCards) * 100) : 0;
  const shownPct = active ? active.progressPct : allPct;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="switcher" ref={rootRef}>
      <button
        type="button"
        className={`switcher-card ${open ? "switcher-open" : ""}`}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((o) => !o)}
      >
        {active ? (
          <ProjectBadge seed={active.key} size={34} />
        ) : (
          <span className="proj-home-badge" aria-hidden="true">
            <Home size={16} />
          </span>
        )}
        <span className="switcher-meta">
          <b>{active ? active.label : "All projects"}</b>
          <small>
            <ProgressRing pct={shownPct} />
            {active
              ? active.totalTasks > 0
                ? `${shownPct}% · ${active.verifiedTasks}/${active.totalTasks}`
                : active.runnerConnected
                  ? "Runner connected"
                  : "0%"
              : totalCards > 0
                ? `${shownPct}% · ${doneCards}/${totalCards}`
                : `${projects.length} ${projects.length === 1 ? "project" : "projects"}`}
          </small>
        </span>
        <ChevronDown size={15} className={`switcher-chev ${open ? "is-open" : ""}`} />
      </button>

      <div className="switcher-menu" role="listbox" aria-label="Projects" hidden={!open}>
        <button
          type="button"
          role="option"
          aria-selected={!active}
          className={`switcher-row switcher-home ${!active ? "is-selected" : ""}`}
          onClick={() => {
            onSelect("");
            setOpen(false);
          }}
        >
          <Home size={15} />
          <span>All projects</span>
          {!active && <Check size={14} className="push" />}
        </button>

        {projects.length > 0 && <div className="switcher-sep" />}

        <div className="switcher-list">
          {projects.map((p) => {
            const selected = p.key === selectedKey;
            return (
              <button
                key={p.key}
                type="button"
                role="option"
                aria-selected={selected}
                className={`switcher-row ${selected ? "is-selected" : ""}`}
                onClick={() => {
                  onSelect(p.key);
                  setOpen(false);
                }}
              >
                <ProjectBadge seed={p.key} size={26} />
                <span className="switcher-row-text">
                  <b>{p.label}</b>
                  {p.slug && p.slug !== p.label && <small>{p.slug}</small>}
                </span>
                {p.runnerConnected && <i className="sign sign-done" title="Local runner connected" />}
                {selected && <Check size={14} />}
              </button>
            );
          })}
          {projects.length === 0 && (
            <p className="switcher-empty">No projects attached yet.</p>
          )}
        </div>

        <div className="switcher-sep" />

        <button
          type="button"
          className="switcher-foot"
          onClick={() => {
            setOpen(false);
            onAllProjects();
          }}
        >
          <span>All projects &amp; setup</span>
          <ArrowRight size={14} />
        </button>
      </div>
    </div>
  );
}
