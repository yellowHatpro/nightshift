import { Fragment, useEffect, useState, type FormEvent } from "react";
import {
  api,
  clearSavedPassword,
  hasSavedPassword,
  type ApplyTriageResult,
  type DrillResult,
  type Health,
  type Priority,
  type TriageSession,
} from "../api";
import { RunnerSetup } from "./RunnerSetup";
import { Logo } from "../logos";
import { Modal, minutes, useAction } from "../ui";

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
  const [useLlm, setUseLlm] = useState(false);
  const [triageSession, setTriageSession] = useState<TriageSession>();
  const [triageAnswers, setTriageAnswers] = useState<Record<string, string[]>>({});
  const [autoApplyLabel, setAutoApplyLabel] = useState(false);
  const [triageSummary, setTriageSummary] = useState<ApplyTriageResult>();

  useEffect(() => {
    if (!hasGitHub || triageSession) return;
    let active = true;
    api.githubRepos().then(({ repos }) => {
      if (!active) return;
      setRepos(repos);
      setPickerStatus(repos.length ? "" : "No repositories found. Enter owner/name below.");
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
      const { session } = await api.startGitHubTriage(clean, linked || null, useLlm);
      const defaults: Record<string, string[]> = {};
      for (const q of session.questions) defaults[q.id] = q.defaultOptionIds;
      setTriageAnswers(defaults);
      setAutoApplyLabel(session.autoApplyTriageLabels);
      setRepoLink(session.repositoryName ?? "");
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
      else cur.add(optId);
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
        autoApplyLabel,
      );
      setTriageSummary(res);
      onWorkspacesChanged?.(res.workspace.slug);
    });
  };

  return (
    <Modal
      title={triageSession ? `Triage ${triageSession.slug}` : "Attach repository"}
      className="modal-wide"
      onClose={onClose}
    >
      {triageSession ? (
        <form onSubmit={submitTriage}>
          <p className="muted">
            {triageSession.candidates.length} untriaged open issue{triageSession.candidates.length === 1 ? "" : "s"}
            {triageSession.alreadyTriagedCount > 0 ? ` · ${triageSession.alreadyTriagedCount} already triaged/queued` : ""}
            {triageSession.cachedCount > 0 ? ` · ${triageSession.cachedCount} cached` : ""}
            {triageSession.llmUsed ? ` · LLM enriched ($${triageSession.llmCostUsd.toFixed(4)})` : " · Deterministic local analysis"}
          </p>

          {triageSession.candidates.length === 0 ? (
            <p>Every open issue in {triageSession.slug} is already triaged or on the board.</p>
          ) : (
            <>
              {repositories.length > 0 && (
                <label>
                  Local folder for code changes
                  <select value={repoLink} onChange={(e) => setRepoLink(e.target.value)}>
                    <option value="">No local code changes</option>
                    {repositories.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {!repoLink && !triageSummary && (
                <details className="runner-help">
                  <summary>Want agents to change code? Connect your computer</summary>
                  <RunnerSetup slug={triageSession.slug} />
                  <p role="status">{repositories.length ? "Select the connected folder above before adding tasks." : "Waiting for a connected folder…"}</p>
                </details>
              )}

              {triageSession.questions.map((q) => {
                const chosen = new Set(triageAnswers[q.id] ?? []);
                return (
                  <fieldset key={q.id} className="triage-q">
                    <legend>{q.prompt}</legend>
                    {q.rationale && <small className="muted">{q.rationale}</small>}
                    {q.options.map((opt) => (
                      <label key={opt.id} className="check-row">
                        <input
                          type={q.kind === "multi" ? "checkbox" : "radio"}
                          name={`triage-${q.id}`}
                          checked={chosen.has(opt.id)}
                          onChange={() => toggleOption(q.id, opt.id, q.kind)}
                        />
                        <span>
                          <b>{opt.label}</b>
                          {opt.description && <small> — {opt.description}</small>}
                        </span>
                      </label>
                    ))}
                  </fieldset>
                );
              })}

              <label className="check-row">
                <input
                  type="checkbox"
                  checked={autoApplyLabel}
                  onChange={(e) => setAutoApplyLabel(e.target.checked)}
                />
                <span>
                  Allow auto-applying ONLY the reversible <code>{triageSession.triagedLabel}</code> label on this workspace{" "}
                  <small>(disabled by default; never authorizes comments, closures, edits, or issue creation)</small>
                </span>
              </label>
            </>
          )}

          {apply.error && (
            <p className="error" role="alert">
              {apply.error}
            </p>
          )}
          {triageSummary && (
            <p className="good" role="status">
              Queued {triageSummary.queuedJobs.length} task{triageSummary.queuedJobs.length === 1 ? "" : "s"}, staged{" "}
              {triageSummary.stagedActions.length} approval{triageSummary.stagedActions.length === 1 ? "" : "s"}
              {triageSummary.autoAppliedLabels.length > 0 ? `, applied ${triageSummary.autoAppliedLabels.length} triage label(s)` : ""}
              {triageSummary.deferredCount > 0 ? `, deferred ${triageSummary.deferredCount}` : ""}.
            </p>
          )}
          <div className="buttons">
            {triageSession.candidates.length > 0 && !triageSummary && (
              <button type="submit" className="button button-primary" disabled={apply.busy}>
                {apply.busy ? "Applying triage…" : "Add selected work to Tonight"}
              </button>
            )}
            <button type="button" className="button" onClick={() => (triageSummary ? onClose() : setTriageSession(undefined))}>
              {triageSummary ? "Go to board" : "Back"}
            </button>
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
                  <small>Your local runner runs OpenCode/Codex/Claude in an isolated branch copy of this folder.</small>
                </label>
              )}
              <label className="check-row">
                <input type="checkbox" checked={useLlm} onChange={(e) => setUseLlm(e.target.checked)} />
                <small>Optional LLM enrichment during triage (consumes shift budget when OpenRouter is connected; deterministic local analysis runs either way)</small>
              </label>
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
export function AddTask(props: { repositories: string[]; defaultRepository?: string; onClose: () => void }) {
  const { repositories, defaultRepository, onClose } = props;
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
        repository: String(form.get("repository") ?? "") || undefined,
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
          What must be done?
          <textarea name="objective" required minLength={5} maxLength={8000} rows={5} />
          <small>Write how you know that the task is complete. No one can answer questions at night.</small>
        </label>
        {repositories.length > 0 && (
          <label>
            Repository
            <select name="repository" defaultValue={defaultRepository ?? (repositories.length === 1 ? repositories[0] : "")}>
              <option value="">None</option>
              {repositories.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
            <small>The agent on your computer changes a copy of it. The result is a tested branch.</small>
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
            Time limit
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
          Add to tonight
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
