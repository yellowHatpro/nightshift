import { api } from "../api";
import { Logo } from "../logos";
import { useAction } from "../ui";
import { ProjectBadge, type ProjectItem } from "./ProjectSwitcher";

interface ProjectsPageProps {
  projects: ProjectItem[];
  repositories: string[];
  github: boolean;
  onSelectProject: (key: string) => void;
  onTriageRepo: (slug?: string, repoName?: string) => void;
  onWorkspacesChanged: () => void;
}

/** Dedicated Projects view: attach GitHub repositories, inspect connected runners, tune triage policies, and launch MCQs. */
export function ProjectsPage(props: ProjectsPageProps) {
  const { projects, repositories, github, onSelectProject, onTriageRepo, onWorkspacesChanged } = props;
  const toggleAction = useAction();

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
                {p.tonight} tonight · {p.working} working · {p.verifiedTasks} verified
              </div>
              {p.workspace && (
                <label className="project-link">
                  Local runner
                  <select value={p.repositoryName ?? ""} disabled={toggleAction.busy}
                    onChange={(e) => {
                      const name = e.target.value;
                      void toggleAction.run(async () => {
                        await api.updateWorkspacePolicy(p.workspace!.id, {}, name || null);
                        onWorkspacesChanged();
                      });
                    }}>
                    <option value="">Unlinked</option>
                    {p.repositoryName && !p.runnerConnected && <option value={p.repositoryName}>{p.repositoryName} (offline)</option>}
                    {repositories.map((name) => <option key={name}>{name}</option>)}
                  </select>
                </label>
              )}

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
                {p.tonight > 0 && (
                  <button className="button" disabled={toggleAction.busy || !p.readyIds.length}
                    onClick={() => toggleAction.run(async () => { await api.startSelected(p.readyIds); })}>
                    Start shift
                  </button>
                )}
                {p.workspace && (
                  <button className="button" disabled={toggleAction.busy} onClick={() => {
                    if (window.confirm(`Remove ${p.slug}? Task history will stay on the board.`)) {
                      void toggleAction.run(async () => {
                        await api.removeWorkspace(p.workspace!.id);
                        onWorkspacesChanged();
                      });
                    }
                  }}>Remove project</button>
                )}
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
                    onClick={() => onTriageRepo()}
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
