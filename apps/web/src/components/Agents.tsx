import { useState, type FormEvent } from "react";
import { api, type AgentState, type Allowance } from "../api";
import { clock, SourceMark, tokens, useAction } from "../ui";

const WINDOWS = [
  { key: "fiveHours", label: "Last 5 hours" },
  { key: "week", label: "Last 7 days" },
] as const;

function stateOf(a: AgentState): { text: string; sign: string } {
  if (!a.connected) return { text: "Not connected", sign: "sign-tonight" };
  if (a.paused) {
    const why = a.paused.why === "limit" ? "At the limit of its plan" : "At your allowance";
    return { text: `${why}. Continues at ${clock(a.paused.until)}`, sign: "sign-more_time" };
  }
  if (a.needsAccess) return { text: "Needs a login or credit. See the window of the runner", sign: "sign-failed" };
  return { text: "Ready", sign: "sign-done" };
}

/** The agents on the user's computer, what they used, and how much the user lets them use. */
export function Agents({ agents }: { agents?: AgentState[] }) {
  if (!agents) return <p className="empty">Loading the agents…</p>;
  if (agents.length === 0) {
    return (
      <div className="first">
        <h1>Connect your agents</h1>
        <p>Run this in the folder of a repository. The first agent works first. At its limit, the next one continues.</p>
        <code>nightshift runner --agent claude --agent pi</code>
        <p>Nightshift can use Claude Code, Codex, OpenCode, and Pi.</p>
      </div>
    );
  }
  return (
    <div className="agents">
      {agents.map((a) => (
        <Agent key={a.name} agent={a} />
      ))}
      <p className="muted">The agents report these numbers. They include only work for Nightshift, and they do not include cached input.</p>
    </div>
  );
}

function Agent({ agent }: { agent: AgentState }) {
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  const { text, sign } = stateOf(agent);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const read = (key: keyof Allowance) => (form.get(key) ? Math.round(Number(form.get(key)) * 1000) : undefined);
    if (await run(() => api.setAllowance(agent.name, { fiveHours: read("fiveHours"), week: read("week") }))) setEditing(false);
  };
  return (
    <section className="agent">
      <header>
        <SourceMark name={agent.name} />
        <h2>{agent.name}</h2>
        <span className="state">
          <i className={`sign ${sign}`} /> {text}
        </span>
        {!editing && (
          <button type="button" className="button push" onClick={() => setEditing(true)}>
            Set allowance
          </button>
        )}
      </header>
      {editing ? (
        <form onSubmit={save}>
          <div className="row">
            {WINDOWS.map(({ key, label }) => (
              <label key={key}>
                {label}, in thousands of tokens
                <input name={key} type="number" min={1} max={1_000_000} step={1} placeholder="No allowance" defaultValue={agent.allowance[key] && agent.allowance[key]! / 1000} />
              </label>
            ))}
          </div>
          <div className="buttons">
            <button type="submit" className="button button-strong" disabled={busy}>
              Save
            </button>
            <button type="button" className="button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </form>
      ) : (
        <dl>
          {WINDOWS.map(({ key, label }) => {
            const [used, max] = [agent.used[key], agent.allowance[key]];
            return (
              <div key={key}>
                <dt>{label}</dt>
                <dd>
                  {tokens(used)} {max ? `of ${tokens(max)} tokens` : "tokens"}
                </dd>
                {max && <meter className="use" aria-label={`${agent.name}, ${label}`} min={0} max={max} value={Math.min(used, max)} />}
              </div>
            );
          })}
          <div>
            <dt>Tasks in 7 days</dt>
            <dd>{agent.tasks}</dd>
          </div>
          {agent.costUsd > 0 && (
            <div>
              <dt>Cost in 7 days</dt>
              <dd>${agent.costUsd.toFixed(2)}</dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}
