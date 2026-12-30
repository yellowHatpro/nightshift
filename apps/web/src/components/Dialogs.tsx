import { Fragment, useEffect, useState, type FormEvent } from "react";
import { api, type DrillResult, type Health, type Priority } from "../api";
import { Logo } from "../logos";
import { Modal, minutes, useAction } from "../ui";

export function AddTask(props: { github: boolean; repositories: string[]; onClose: () => void }) {
  const { github: hasGitHub, repositories, onClose } = props;
  const task = useAction();
  const github = useAction();
  const [added, setAdded] = useState("");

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
  const addIssues = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const repo = String(new FormData(e.currentTarget).get("repo")).trim();
    void github.run(async () => {
      const res = await api.addGitHubIssues(repo);
      setAdded(res.added === 0 ? "No new open issues." : `Added ${res.added} ${res.added === 1 ? "issue" : "issues"}.`);
    });
  };

  return (
    <Modal title="Add a task" onClose={onClose}>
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
            <select name="repository" defaultValue={repositories.length === 1 ? repositories[0] : ""}>
              <option value="">None</option>
              {repositories.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
            <small>Claude Code on your computer changes a copy of it. The result is a tested branch.</small>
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
      {hasGitHub && (
        <form onSubmit={addIssues} className="divided">
          <label>
            Or add the open issues of a GitHub repository
            <span className="row">
              <input name="repo" required placeholder="owner/name" pattern="[\w.\-]+\/[\w.\-]+" title="Use the form owner/name" />
              <button type="submit" className="button" disabled={github.busy}>
                <Logo name="github" size={14} /> Add issues
              </button>
            </span>
          </label>
          {(github.error || added) && (
            <p className={github.error ? "error" : "muted"} role="status">
              {github.error || added}
            </p>
          )}
        </form>
      )}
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
