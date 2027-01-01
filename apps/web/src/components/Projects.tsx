import { Presence } from "./Presence";
import { useState } from "react";
import { Laptop } from "lucide-react";
import { RunnerSetup } from "./RunnerSetup";
import { api } from "../api";
import { Logo } from "../logos";
import { Modal, useAction } from "../ui";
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
  const [setupKey, setSetupKey] = useState<string>();
  const setup = projects.find((p) => p.key === setupKey);

  const link = async (project: ProjectItem, name: string) => {
    const ws = project.workspace;
    if (!ws) return;
    await api.updateWorkspacePolicy(ws.id, {}, name || null);
    onWorkspacesChanged();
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
                  {p.runnerConnected ? "Connected" : p.repositoryName ? "Offline" : "GitHub only"}
                </span>
              </header>

              <div className="project-stats">
                {p.tonight} tonight · {p.working} working · {p.verifiedTasks} verified
              </div>
              {p.workspace && (
                <div className="project-connection">
                  {p.runnerConnected ? (
                    <label className="project-link">
                      Local folder
                      <select value={p.repositoryName} disabled={toggleAction.busy}
                        onChange={(e) => {
                          const name = e.target.value;
                          void toggleAction.run(() => link(p, name));
                        }}>
                        <option value="">Disconnect folder</option>
                        {repositories.map((name) => <option key={name}>{name}</option>)}
                      </select>
                    </label>
                  ) : (
                    <>
                      <p>{p.repositoryName
                        ? <>Restart the runner in <strong>{p.repositoryName}</strong> to resume code changes.</>
                        : "You can triage issues now. Connect your computer to let agents edit and test code."}</p>
                      <button className="button" onClick={() => setSetupKey(p.key)}>
                        <Laptop size={14} /> {p.repositoryName ? "Reconnect computer" : "Connect computer"}
                      </button>
                    </>
                  )}
                </div>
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
                    Add the <code>{p.workspace.policy.triagedLabel}</code> label automatically
                  </small>
                </label>
              )}

              <div className="buttons">
                <button type="button" className="button button-strong" onClick={() => onSelectProject(p.key)}>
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
      <Presence>{setup && (
        <ConnectComputer project={setup} repositories={repositories}
          onLink={(name) => link(setup, name)} onClose={() => setSetupKey(undefined)} />
      )}</Presence>
    </div>
  );
}

function ConnectComputer({ project, repositories, onLink, onClose }: {
  project: ProjectItem;
  repositories: string[];
  onLink: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<string>();
  const action = useAction();
  const selected = choice ?? (repositories.includes(project.label) ? project.label : "");
  const save = async (name: string) => {
    if (await action.run(() => onLink(name))) onClose();
  };

  return (
    <Modal title={`Connect ${project.label} to your computer`} onClose={onClose} className="modal-wide">
      {project.runnerConnected ? (
        <p role="status">Connected to <strong>{project.repositoryName}</strong>. You can close this window.</p>
      ) : (
        <>
          <RunnerSetup slug={project.slug} />
          <div className="runner-link">
            {repositories.length ? (
              <>
                <label>Choose the folder for {project.slug}
                  <select value={repositories.includes(selected) ? selected : ""} onChange={(e) => setChoice(e.target.value)}>
                    <option value="">Select a connected folder</option>
                    {repositories.map((name) => <option key={name}>{name}</option>)}
                  </select>
                </label>
                <p>Check that the folder belongs to this repository. Linking applies to new tasks only.</p>
                <button className="button button-primary" disabled={!repositories.includes(selected) || action.busy}
                  onClick={() => save(selected)}>Link folder</button>
              </>
            ) : (
              <p role="status">Waiting for the runner… Your folder will appear here automatically.</p>
            )}
            {project.repositoryName && <button className="button" disabled={action.busy} onClick={() => save("")}>Disconnect folder</button>}
            {action.error && <p role="alert" className="error">{action.error}</p>}
          </div>
        </>
      )}
    </Modal>
  );
}
