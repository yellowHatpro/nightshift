import { useState, type FormEvent } from "react";
import { api } from "../api";
import { Logo } from "../logos";
import { useAction } from "../ui";
import { ProgressRing, ProjectBadge, type ProjectItem } from "./ProjectSwitcher";

interface ProjectsPageProps {
  projects: ProjectItem[];
  repositories: string[];
  github: boolean;
  onSelectProject: (key: string) => void;
  onTriageRepo: (slug: string, repoName?: string) => void;
  onWorkspacesChanged: () => void;
}

/** Dedicated Projects view: attach GitHub repositories, inspect connected runners, tune triage policies, and launch MCQs. */
export function ProjectsPage(props: ProjectsPageProps) {
  const { projects, repositories, github, onSelectProject, onTriageRepo, onWorkspacesChanged } = props;
  const [slugInput, setSlugInput] = useState("");
  const [linkRepo, setLinkRepo] = useState(repositories.length === 1 ? repositories[0]! : "");
  const toggleAction = useAction();

  const handleAttach = (e: FormEvent) => {
    e.preventDefault();
    const slug = slugInput.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) return;
    setSlugInput("");
    onTriageRepo(slug, linkRepo || undefined);
  };

  const toggleAutoLabel = (project: ProjectItem) => {
    if (!project.workspace) return;
    const ws = project.workspace;
    void toggleAction.run(async () => {
      await api.updateWorkspacePolicy(ws.id, {
        autoApplyTriageLabels: !ws.policy.autoApplyTriageLabels,
      });
      onWorkspacesChanged();
    });
  };

  return (
    <div className="projects-page">
      <section className="projects-attach">
        <div>
          <h2>Attach a repository</h2>
          <p className="muted">
            Nightshift reads open issues through the GitHub Sprites Connector, analyzes them locally first, and asks a few quick MCQs before queuing tonight&apos;s shift.
          </p>
        </div>
        {github ? (
          <form className="projects-form" onSubmit={handleAttach}>
            <input
              name="repo"
              required
              value={slugInput}
              onChange={(e) => setSlugInput(e.target.value)}
              placeholder="owner/repository (e.g. acme/app)"
              pattern="[\w.\-]+\/[\w.\-]+"
              title="Use the form owner/name"
            />
            {repositories.length > 0 && (
              <select value={linkRepo} onChange={(e) => setLinkRepo(e.target.value)} aria-label="Local runner repository">
                <option value="">No local runner link</option>
                {repositories.map((name) => (
                  <option key={name} value={name}>
                    Runner: {name}
                  </option>
                ))}
              </select>
            )}
            <button type="submit" className="button button-primary" disabled={!/^[\w.-]+\/[\w.-]+$/.test(slugInput.trim())}>
              <Logo name="github" size={14} /> Analyze &amp; triage
            </button>
          </form>
        ) : (
          <p className="muted">Connect the GitHub Sprites Connector on your control Sprite to triage GitHub repositories.</p>
        )}
      </section>

      {toggleAction.error && (
        <p className="error" role="alert">
          {toggleAction.error}
        </p>
      )}

      {projects.length === 0 ? (
        <div className="projects-empty">
          <p className="muted">No projects connected yet. Attach a GitHub repository above, or start a Local Runner in any Git repo folder.</p>
        </div>
      ) : (
        <div className="projects-grid">
          {projects.map((p) => (
            <article key={p.key} className="project-card">
              <header>
                <ProjectBadge seed={p.key} size={38} />
                <div className="project-card-head">
                  <h3>{p.label}</h3>
                  <small>{p.slug ?? "Local runner repository"}</small>
                </div>
                <span className="state push">
                  <i className={`sign ${p.runnerConnected ? "sign-done" : "sign-tonight"}`} />
                  {p.runnerConnected ? "Runner live" : "No runner"}
                </span>
              </header>

              <div className="project-stats">
                <span className="state">
                  <ProgressRing pct={p.progressPct} size={14} />
                  {p.totalTasks > 0
                    ? `${p.progressPct}% verified (${p.verifiedTasks}/${p.totalTasks})`
                    : "No tasks queued yet"}
                </span>
                {p.acceptedTasks > 0 && <small>{p.acceptedTasks} accepted</small>}
              </div>

              {p.workspace && (
                <label className="check-row project-policy">
                  <input
                    type="checkbox"
                    disabled={toggleAction.busy}
                    checked={p.workspace.policy.autoApplyTriageLabels}
                    onChange={() => toggleAutoLabel(p)}
                  />
                  <small>
                    Auto-apply reversible <code>{p.workspace.policy.triagedLabel}</code> label only
                  </small>
                </label>
              )}

              <div className="buttons">
                <button type="button" className="button button-primary" onClick={() => onSelectProject(p.key)}>
                  Open board
                </button>
                {p.slug && github && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => onTriageRepo(p.slug!, p.repositoryName)}
                  >
                    <Logo name="github" size={14} /> Triage issues
                  </button>
                )}
                {!p.slug && github && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setSlugInput((cur) => cur || `owner/${p.label}`);
                    }}
                  >
                    Link GitHub repo
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
