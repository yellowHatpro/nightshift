import { Fragment, useEffect, useState, type FormEvent } from "react";
import {
  api,
  type AgentState,
  clearSavedPassword,
  hasSavedPassword,
  type ApplyTriageResult,
  type DrillResult,
  type Health,
  type Priority,
  type TriageSession,
} from "../api";
import type { ProjectItem } from "./ProjectSwitcher";
import { RunnerSetup } from "./RunnerSetup";
import { Logo } from "../logos";
import { AgentOptions, Segmented } from "./Controls";
import { Modal, minutes, useAction } from "../ui";

const EVERYTHING = "all_clear";

/** The number of tasks that the answers add. This uses the same rules as the server. */
function tasksFor(session: TriageSession, answers: Record<string, string[]>): number {
  const focus = new Set(answers.focus ?? []);
  const includeUnclear = answers.ambiguous?.[0] === "queue_careful";
  return session.candidates.filter((c) => {
    if (c.isStale) return false;
    if (c.eligibility.clarity === "ambiguous" && !includeUnclear) return false;
    if (focus.has(EVERYTHING)) return c.eligibility.eligible || includeUnclear;
    return focus.has(`cat:${c.category}`) || c.labels.some((l) => focus.has(`label:${l.toLowerCase()}`));
  }).length;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** First-class project onboarding & interactive GitHub issue triage (MCQs). */
export function ProjectSetup(props: {
  github: boolean;
  repositories: string[];
  initialRepo?: string;
  initialLink?: string;
  onWorkspacesChanged?: (selectedSlug?: string) => void;
  onClose: () => void;
}) {
  const { github: hasGitHub, repositories, initialRepo, initialLink, onWorkspacesChanged, onClose } = props;
  const discover = useAction();
  const apply = useAction();
  const [repos, setRepos] = useState<Awaited<ReturnType<typeof api.githubRepos>>["repos"]>([]);
  const [pickerStatus, setPickerStatus] = useState("Loading repositories…");
  const match = (slug: string) => repositories.find((name) => name === slug.trim().split("/")[1]) ?? "";
  const [repoInput, setRepoInput] = useState(initialRepo ?? "");
  const [repoLink, setRepoLink] = useState(initialRepo ? initialLink ?? "" : "");
  const [triageSession, setTriageSession] = useState<TriageSession>();
  const [triageAnswers, setTriageAnswers] = useState<Record<string, string[]>>({});
  const [triageSummary, setTriageSummary] = useState<ApplyTriageResult>();

  useEffect(() => {
    if (!hasGitHub || triageSession) return;
    let active = true;
    api.githubRepos().then(({ repos }) => {
      if (!active) return;
      setRepos(repos);
      setPickerStatus(repos.length ? `${repos.length} repositories. The most recently updated come first.` : "No repositories found. Enter owner/name below.");
    }, () => {
      if (active) setPickerStatus("Could not list repositories. Enter owner/name below.");
    });
    return () => { active = false; };
  }, [hasGitHub, triageSession]);

  const runTriage = (slug: string, linked?: string) => {
    const clean = slug.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) return;
    void discover.run(async () => {
      setTriageSummary(undefined);
      const { session } = await api.startGitHubTriage(clean, linked || null);
      const defaults: Record<string, string[]> = {};
      for (const q of session.questions) defaults[q.id] = q.defaultOptionIds;
      setTriageAnswers(defaults);
      setRepoLink(session.repositoryName ?? match(session.slug));
      setTriageSession(session);
      onWorkspacesChanged?.(session.slug);
    });
  };

  useEffect(() => {
    if (initialRepo && hasGitHub && /^[\w.-]+\/[\w.-]+$/.test(initialRepo.trim())) {
      runTriage(initialRepo, initialLink);
    }
  }, [initialRepo]);

  const onStartSubmit = (e: FormEvent) => {
    e.preventDefault();
    runTriage(repoInput, repoLink);
  };

  const toggleOption = (qId: string, optId: string, kind: "single" | "multi") => {
    setTriageAnswers((prev) => {
      if (kind === "single") return { ...prev, [qId]: [optId] };
      const cur = new Set(prev[qId] ?? []);
      if (cur.has(optId)) cur.delete(optId);
      else {
        // "All" and the single types exclude each other.
        if (optId === EVERYTHING) cur.clear();
        else cur.delete(EVERYTHING);
        cur.add(optId);
      }
      return { ...prev, [qId]: [...cur] };
    });
  };

  const submitTriage = (e: FormEvent) => {
    e.preventDefault();
    if (!triageSession) return;
    void apply.run(async () => {
      const res = await api.applyTriage(
        triageSession.id,
        triageAnswers,
        repoLink || null,
        triageAnswers.triaged_label?.[0] === "auto_label",
      );
      setTriageSummary(res);
      onWorkspacesChanged?.(res.workspace.slug);
    });
  };

  const queued = triageSession ? tasksFor(triageSession, triageAnswers) : 0;
  const staleAnswer = triageAnswers.stale?.[0] ?? "skip";
  const proposals = triageSession && staleAnswer !== "skip" ? triageSession.candidates.filter((c) => c.isStale).length : 0;
  const labelsDone = triageSummary?.autoAppliedLabels.filter((l) => l.ok).length ?? 0;
  const labelsFailed = (triageSummary?.autoAppliedLabels.length ?? 0) - labelsDone;

  return (
    <Modal
      title={triageSession ? "Choose work for tonight" : "Attach repository"}
      className="modal-wide"
      onClose={onClose}
    >
      {triageSession ? (
        <form onSubmit={submitTriage} className="triage">
          <p className="triage-from">
            <Logo name="github" size={14} /> {triageSession.slug}
            <span>{count(triageSession.candidates.length, "open issue")}</span>
          </p>

          {triageSummary ? (
            <div role="status" className="triage-result">
              <p>
                <b>{count(triageSummary.queuedJobs.length, "task")}</b> added to Tonight.
              </p>
              {triageSummary.stagedActions.length > 0 && (
                <p>{count(triageSummary.stagedActions.length, "change")} on GitHub wait{triageSummary.stagedActions.length === 1 ? "s" : ""} for your approval.</p>
              )}
              {labelsDone > 0 && <p>{count(labelsDone, "label")} added on GitHub.</p>}
              {labelsFailed > 0 && <p className="error">GitHub did not accept {count(labelsFailed, "label")}.</p>}
            </div>
          ) : triageSession.candidates.length === 0 ? (
            <p>All open issues are already on the board.</p>
          ) : (
            <>
              {triageSession.questions.map((q) =>
                q.kind === "multi" ? (
                  <div key={q.id} className="choice" role="group" aria-label={q.prompt}>
                    <span className="choice-title">{q.prompt}</span>
                    <div className="pick-list">
                      {q.options.map((opt) => (
                        <label key={opt.id}>
                          <input
                            type="checkbox"
                            checked={triageAnswers[q.id]?.includes(opt.id) ?? false}
                            onChange={() => toggleOption(q.id, opt.id, q.kind)}
                          />
                          <span>{opt.label}</span>
                          <output>{tasksFor(triageSession, { ...triageAnswers, [q.id]: [opt.id] })}</output>
                        </label>
                      ))}
                    </div>
                  </div>
                ) : (
                  <Segmented
                    key={q.id}
                    label={q.prompt}
                    options={q.options}
                    value={triageAnswers[q.id]?.[0]}
                    onChange={(id) => toggleOption(q.id, id, q.kind)}
                  />
                ),
              )}

              <div className="choice">
                {repositories.length > 0 && (
                  <label className="choice-line">
                    <span className="choice-title">Folder on your computer</span>
                    <select value={repoLink} onChange={(e) => setRepoLink(e.target.value)}>
                      <option value="">No folder</option>
                      {repositories.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!repoLink && (
                  <>
                    <small>Agents cannot change code without a folder.</small>
                    <details className="runner-help">
                      <summary>Connect a folder</summary>
                      <RunnerSetup slug={triageSession.slug} />
                    </details>
                  </>
                )}
              </div>
            </>
          )}

          {apply.error && (
            <p className="error" role="alert">
              {apply.error}
            </p>
          )}
          <div className="buttons triage-foot">
            {triageSummary ? (
              <button type="button" className="button button-primary" onClick={onClose}>
                Go to board
              </button>
            ) : (
              <>
                <button type="button" className="button" onClick={() => setTriageSession(undefined)}>
                  Back
                </button>
                {triageSession.candidates.length > 0 && (
                  <button type="submit" className="button button-primary" disabled={apply.busy || queued + proposals === 0}>
                    {apply.busy
                      ? "Adding…"
                      : queued > 0
                        ? `Add ${count(queued, "task")} to Tonight`
                        : proposals > 0
                          ? `Prepare ${count(proposals, "change")}`
                          : "Select some work"}
                  </button>
                )}
              </>
            )}
          </div>
        </form>
      ) : (
        <>
          <p className="muted">
            Attach a GitHub repository to analyze its open issues, answer a few quick questions, and let Nightshift propose tonight&apos;s shift.
          </p>

          {hasGitHub ? (
            <form onSubmit={onStartSubmit}>
              <label>
                Search recent repositories or enter owner/name
                <input
                  name="repo"
                  required
                  autoFocus
                  value={repoInput}
                  onChange={(e) => {
                    setRepoInput(e.target.value);
                    setRepoLink(match(e.target.value));
                  }}
                  placeholder="owner/name (e.g. acme/app)"
                  pattern="[\w.\-]+\/[\w.\-]+"
                  title="Use the form owner/name"
                />
              </label>
              {pickerStatus && <small className="muted">{pickerStatus}</small>}
              <div className="repo-picker">
                {repos.filter((r) => r.fullName.toLowerCase().includes(repoInput.trim().toLowerCase())).map((r) => (
                  <button type="button" key={r.fullName} disabled={discover.busy}
                    onClick={() => runTriage(r.fullName, match(r.fullName))}>
                    <Logo name="github" size={14} />
                    <strong>{r.fullName}</strong>
                    <small className="push">{r.private && "Private · "}{r.openIssuesCount} open</small>
                  </button>
                ))}
              </div>
              {repositories.length > 0 && (
                <label>
                  Connected folder for code changes
                  <select value={repoLink} onChange={(e) => setRepoLink(e.target.value)}>
                    <option value="">No local code changes</option>
                    {repositories.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <small>Your agents work in a separate copy of this folder. Your own files do not change.</small>
                </label>
              )}
              {discover.error && (
                <p className="error" role="alert">
                  {discover.error}
                </p>
              )}
              <button type="submit" className="button button-primary" disabled={discover.busy || !/^[\w.-]+\/[\w.-]+$/.test(repoInput.trim())}>
                <Logo name="github" size={14} /> {discover.busy ? "Analyzing issues…" : "Analyze & triage issues"}
              </button>
            </form>
          ) : (
            <p className="muted">
              Connect the GitHub Sprites Connector on your control Sprite to discover and triage GitHub repository issues automatically.
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

/** Manual single-task creation modal (opened from the sidebar's Create task button or shortcut N). */
export function AddTask(props: { projects: ProjectItem[]; agents: AgentState[]; defaultRepository?: string; onClose: () => void }) {
  const { projects, agents, defaultRepository, onClose } = props;
  // The name of the folder. A project that is not connected uses the name of its GitHub repository.
  const folder = (p: ProjectItem) => p.repositoryName ?? p.label;
  const connected = projects.filter((p) => p.runnerConnected);
  const others = projects.filter((p) => !p.runnerConnected && !connected.some((c) => folder(c) === folder(p)));
  const [repository, setRepository] = useState(defaultRepository ?? (connected.length === 1 ? folder(connected[0]!) : ""));
  const waits = others.find((p) => folder(p) === repository);
  const [large, setLarge] = useState(false);
  const goal = large && Boolean(repository);
  const task = useAction();

  const addTask = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const ok = await task.run(() =>
      api.addTask({
        title: String(form.get("title")),
        objective: String(form.get("objective")),
        priority: form.get("priority") as Priority,
        timeLimitSec: Number(form.get("limit")),
        repository: repository || undefined,
        goal: goal || undefined,
        preferredAgent: (repository && String(form.get("agent") ?? "")) || undefined,
      }),
    );
    if (ok) onClose();
  };

  return (
    <Modal title="Create task" onClose={onClose}>
      <form onSubmit={addTask}>
        <label>
          Title
          <input name="title" required minLength={2} maxLength={140} autoFocus />
        </label>
        <label>
          {goal ? "What is the goal?" : "What must be done?"}
          <textarea name="objective" required minLength={5} maxLength={8000} rows={5} />
          <small>Write how you know that the task is complete. No one can answer questions at night.</small>
        </label>
        {projects.length > 0 && (
          <label>
            Project
            <select name="repository" value={repository} onChange={(e) => setRepository(e.target.value)}>
              <option value="">None</option>
              {connected.length > 0 && (
                <optgroup label="Connected to your computer">
                  {connected.map((p) => (
                    <option key={p.key} value={folder(p)}>{p.label}</option>
                  ))}
                </optgroup>
              )}
              {others.length > 0 && (
                <optgroup label="Not connected yet">
                  {others.map((p) => (
                    <option key={p.key} value={folder(p)}>{p.label}</option>
                  ))}
                </optgroup>
              )}
            </select>
            <small>
              {waits
                ? `${waits.label} is not connected to your computer. You can add the task now. It waits until you connect the folder.`
                : "The agent on your computer changes a copy of it. The result is a tested branch."}
            </small>
          </label>
        )}
        {waits && (
          <details className="runner-help">
            <summary>How to connect {waits.label}</summary>
            <RunnerSetup slug={waits.slug} />
          </details>
        )}
        {repository && (
          <Segmented
            label="Size"
            options={[
              { id: "small", label: "One task", description: "One agent does it." },
              { id: "large", label: "Large goal", description: "An agent makes a plan. You approve it." },
            ]}
            value={large ? "large" : "small"}
            onChange={(id) => setLarge(id === "large")}
          />
        )}
        {repository && agents.length > 1 && (
          <label>
            {goal ? "Agent for the plan" : "Agent"}
            <select name="agent" defaultValue="">
              <AgentOptions agents={agents} />
            </select>
            <small>At its limit, another agent continues the task.</small>
          </label>
        )}
        <div className="row">
          <label>
            Priority
            <select name="priority" defaultValue="normal">
              <option value="high">High</option>
              <option value="normal">Normal</option>
              <option value="low">Low</option>
            </select>
          </label>
          <label>
            {goal ? "Time limit for each part" : "Time limit"}
            <select name="limit" defaultValue="1800">
              {[15, 30, 60, 120, 240].map((m) => (
                <option key={m} value={m * 60}>
                  {minutes(m * 60)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {task.error && (
          <p className="error" role="alert">
            {task.error}
          </p>
        )}
        <button type="submit" className="button button-primary" disabled={task.busy}>
          {goal ? "Make the plan" : "Add to tonight"}
        </button>
      </form>
    </Modal>
  );
}

export function PasswordDialog(props: { wasWrong: boolean; onSubmit: (password: string) => void; onClose: () => void }) {
  return (
    <Modal title="Enter the password" onClose={props.onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.onSubmit(String(new FormData(e.currentTarget).get("password")));
        }}
      >
        <label>
          Nightshift password
          <input name="password" type="password" autoComplete="current-password" required autoFocus />
          <small>The deploy script saves it as NIGHTSHIFT_PASSWORD in .env.ctrl.</small>
        </label>
        {props.wasWrong && (
          <p className="error" role="alert">
            This password is not correct.
          </p>
        )}
        <button type="submit" className="button button-primary">
          Continue
        </button>
      </form>
    </Modal>
  );
}

const CONNECTOR_NAME: Record<string, string> = { openrouter: "Model", github: "GitHub", search: "Web search" };

const CONNECTOR_MODE = {
  sprite_gateway: "Sprites Connector",
  direct_token: "Local key",
};

export function SystemStatus({ health, repositories, onClose }: { health?: Health; repositories: string[]; onClose: () => void }) {
  const drill = useAction();
  const [result, setResult] = useState<DrillResult>();
  const [signedIn, setSignedIn] = useState(() => hasSavedPassword());
  const checks = result && [
    ["The worker has no secret keys", result.workerDrill.checks.zeroSecretsInWorkerEnv],
    ["The worker cannot leave its folder", result.workerDrill.checks.pathTraversalBlocked],
    ["A checkpoint restores a changed file", result.workerDrill.checks.rollbackVerified],
    ["The connector rules allow a draft PR", result.connectorPolicyDrill.draftPrAllowed.allowed],
    ["The connector rules block a merge", !result.connectorPolicyDrill.mergeBlocked.allowed],
  ] as const;

  return (
    <Modal title="System" onClose={onClose}>
      {!health && <p className="muted">Reading the system state…</p>}
      {health && (
        <dl className="rows">
          <dt>Control</dt>
          <dd>{health.onSprite ? "Fly.io Sprite" : "This computer"}</dd>
          <dt>Worker</dt>
          <dd className={health.worker.ok ? undefined : "bad"}>
            {!health.worker.ok ? "Offline" : health.worker.mode === "sprite" ? "Fly.io Sprite" : "This computer"}
          </dd>
          <dt>Runner</dt>
          <dd>{repositories.length > 0 ? repositories.join(", ") : "Not connected"}</dd>
          {health.connectors.map((c) => c.mode !== "simulated" && (
            <Fragment key={c.connector}>
              <dt>{CONNECTOR_NAME[c.connector] ?? c.connector}</dt>
              <dd>{CONNECTOR_MODE[c.mode]}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      <div className="divided">
        <p className="muted">The security drill tries to break the worker, then restores it.</p>
        <button
          type="button"
          className="button"
          disabled={drill.busy}
          onClick={() => drill.run(async () => setResult(await api.drill()))}
        >
          {drill.busy ? "The drill runs…" : "Run the security drill"}
        </button>
        {checks && (
          <ul className="drill" role="status">
            {checks.map(([label, ok]) => (
              <li key={label} className={ok ? undefined : "bad"}>
                {ok ? "Passed" : "Failed"}: {label}
              </li>
            ))}
          </ul>
        )}
        {drill.error && (
          <p className="error" role="alert">
            {drill.error}
          </p>
        )}
      </div>
      {signedIn && (
        <div className="divided">
          <p className="muted">Your Nightshift password is saved in this browser so you are not asked on every tab.</p>
          <button
            type="button"
            className="button"
            onClick={() => {
              clearSavedPassword();
              setSignedIn(false);
            }}
          >
            Sign out of this browser
          </button>
        </div>
      )}
    </Modal>
  );
}

/** Reads the system state when the page opens and each time the dialog opens. */
export function useHealth(open: boolean): Health | undefined {
  const [health, setHealth] = useState<Health>();
  useEffect(() => {
    api.health().then(setHealth, () => setHealth(undefined));
  }, [open]);
  return health;
}
