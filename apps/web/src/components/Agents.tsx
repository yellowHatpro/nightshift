import { useEffect, useState, type FormEvent } from "react";
import { api, type AgentState, type Allowance, type GovernanceSummary } from "../api";
import { clock, SourceMark, tokens, useAction } from "../ui";

const WINDOWS = [
  { key: "fiveHours", label: "Last 5 hours" },
  { key: "week", label: "Last 7 days" },
] as const;

function stateOf(a: AgentState): { text: string; sign: string } {
  if (!a.connected) return { text: "Not connected", sign: "sign-tonight" };
  if (a.paused) {
    const why =
      a.paused.why === "limit"
        ? "At the limit of its plan"
        : a.paused.why === "cutoff"
          ? "Morning cutoff active"
          : "At your usable allowance (reserve protected)";
    return { text: `${why}. Continues at ${clock(a.paused.until)}`, sign: "sign-more_time" };
  }
  if (a.needsAccess) return { text: "Needs a login or credit. See the window of the runner", sign: "sign-failed" };
  return { text: "Ready", sign: "sign-done" };
}

/** The agents on the user's computer, their reserves, what they used, and how much the user lets them use. */
export function Agents({ agents }: { agents?: AgentState[] }) {
  const [gov, setGov] = useState<GovernanceSummary>();
  const [editingPolicy, setEditingPolicy] = useState(false);
  const savePolicy = useAction();
  const [copyText, setCopyText] = useState("Copy");
  const snippet = `nightshift login --url ${window.location.origin} && nightshift runner`;

  const reloadGov = () => {
    api.governance().then(setGov, () => undefined);
  };
  useEffect(reloadGov, [agents]);

  const onSavePolicy = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const daytimeReservePct = Number(form.get("daytimeReservePct"));
    const gracefulHeadroomPct = Number(form.get("gracefulHeadroomPct"));
    const morningCutoff = String(form.get("morningCutoff") ?? "").trim();
    const maxShiftCostRaw = String(form.get("maxShiftCostUsd") ?? "").trim();
    const ok = await savePolicy.run(async () => {
      await api.updateReservePolicy({
        daytimeReservePct,
        gracefulHeadroomPct,
        morningCutoff: morningCutoff || null,
        maxShiftCostUsd: maxShiftCostRaw ? Number(maxShiftCostRaw) : null,
      });
      reloadGov();
    });
    if (ok) setEditingPolicy(false);
  };

  if (!agents) return <p className="empty">Loading the agents…</p>;
  return (
    <div className="agents">
      <section className="agent">
        <header>
          <h2>Connect a local runner</h2>
          <button className="button push" onClick={async () => {
            try {
              await navigator.clipboard.writeText(snippet);
              setCopyText("Copied");
            } catch {
              setCopyText("Select and copy manually");
            }
          }}>{copyText}</button>
        </header>
        <p>Run this in a trusted repository. Add <code>--agent</code> and an agent name to limit which plan the runner uses.</p>
        <code className="runner-snippet">{snippet}</code>
        {!agents.length && <small className="muted">Waiting for a runner with Claude Code, Codex, OpenCode or Pi.</small>}
      </section>
      {gov && (
        <section className="agent">
          <header>
            <h2>Shift reserve &amp; morning cutoff</h2>
            <span className="state">
              <i className={`sign ${gov.morningCutoffStatus.blocked ? "sign-more_time" : "sign-done"}`} />
              {gov.morningCutoffStatus.blocked
                ? `${gov.morningCutoffStatus.reason}`
                : `${gov.policy.daytimeReservePct}% daytime reserve · ${gov.policy.gracefulHeadroomPct}% checkpoint headroom`}
            </span>
            {!editingPolicy && (
              <button type="button" className="button push" onClick={() => setEditingPolicy(true)}>
                Edit reserve
              </button>
            )}
          </header>
          {editingPolicy ? (
            <form onSubmit={onSavePolicy}>
              <div className="row">
                <label>
                  Daytime reserve (%)
                  <input name="daytimeReservePct" type="number" min={0} max={80} step={1} defaultValue={gov.policy.daytimeReservePct} />
                </label>
                <label>
                  Checkpoint headroom (%)
                  <input name="gracefulHeadroomPct" type="number" min={0} max={25} step={1} defaultValue={gov.policy.gracefulHeadroomPct} />
                </label>
              </div>
              <div className="row">
                <label>
                  Morning cutoff (HH:MM, 24h)
                  <input name="morningCutoff" type="text" placeholder="07:30" pattern="^([01]\d|2[0-3]):[0-5]\d$" defaultValue={gov.policy.morningCutoff ?? ""} />
                </label>
                <label>
                  Max shift API spend (USD)
                  <input name="maxShiftCostUsd" type="number" min={0.1} max={200} step={0.1} placeholder="No cap" defaultValue={gov.policy.maxShiftCostUsd ?? ""} />
                </label>
              </div>
              <div className="buttons">
                <button type="submit" className="button button-strong" disabled={savePolicy.busy}>
                  Save reserve
                </button>
                <button type="button" className="button" onClick={() => setEditingPolicy(false)}>
                  Cancel
                </button>
              </div>
              {savePolicy.error && <p className="error" role="alert">{savePolicy.error}</p>}
            </form>
          ) : (
            <dl>
              <div>
                <dt>Daytime reserve</dt>
                <dd>{gov.policy.daytimeReservePct}% protected</dd>
              </div>
              <div>
                <dt>Checkpoint headroom</dt>
                <dd>{gov.policy.gracefulHeadroomPct}% reserved</dd>
              </div>
              <div>
                <dt>Morning cutoff</dt>
                <dd>{gov.policy.morningCutoff ?? "Not set"}</dd>
              </div>
              <div>
                <dt>Active reservations</dt>
                <dd>{gov.activeReservations.length} (estimated)</dd>
              </div>
              <div>
                <dt>API spend (24h)</dt>
                <dd>
                  ${gov.totalShiftCost24hUsd.toFixed(3)}
                  {gov.policy.maxShiftCostUsd ? ` of $${gov.policy.maxShiftCostUsd.toFixed(2)}` : ""}
                </dd>
              </div>
            </dl>
          )}
        </section>
      )}

      {agents.map((a) => <Agent key={a.name} agent={a} />)}

      <p className="muted">
        {gov?.visibilityNotice ??
          "Reported numbers cover Nightshift runs only; Nightshift cannot observe daytime subscription usage outside Nightshift."}
      </p>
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
    const readTokens = (key: "fiveHours" | "week") => (form.get(key) ? Math.round(Number(form.get(key)) * 1000) : null);
    const reserveRaw = String(form.get("daytimeReservePct") ?? "").trim();
    const cutoffRaw = String(form.get("morningCutoff") ?? "").trim();
    if (
      await run(() =>
        api.setAllowance(agent.name, {
          fiveHours: readTokens("fiveHours") ?? undefined,
          week: readTokens("week") ?? undefined,
          daytimeReservePct: reserveRaw ? Number(reserveRaw) : undefined,
          morningCutoff: cutoffRaw || undefined,
        } as Allowance),
      )
    ) {
      setEditing(false);
    }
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
          <div className="row">
            <label>
              Daytime reserve override (%)
              <input name="daytimeReservePct" type="number" min={0} max={80} step={1} placeholder={`Default (${agent.daytimeReservePct}%)`} defaultValue={agent.allowance.daytimeReservePct ?? ""} />
            </label>
            <label>
              Morning cutoff override (HH:MM)
              <input name="morningCutoff" type="text" placeholder={agent.morningCutoff ?? "Default"} pattern="^([01]\d|2[0-3]):[0-5]\d$" defaultValue={agent.allowance.morningCutoff ?? ""} />
            </label>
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
            const used = agent.used[key];
            const eff = agent.effectiveAllowance?.[key];
            const max = eff?.usableMax ?? agent.allowance[key];
            return (
              <div key={key}>
                <dt>{label} (reported)</dt>
                <dd>
                  {tokens(used)} {max ? `of ${tokens(max)} usable` : "tokens"}
                  {eff && <small> ({tokens(eff.daytimeReserveTokens + eff.checkpointHeadroomTokens)} reserved)</small>}
                </dd>
                {max && <meter className="use" aria-label={`${agent.name}, ${label}`} min={0} max={max} value={Math.min(used, max)} />}
              </div>
            );
          })}
          {agent.reservedEstimatedTokens > 0 && (
            <div>
              <dt>Reserved (estimated)</dt>
              <dd>{tokens(agent.reservedEstimatedTokens)} tokens</dd>
            </div>
          )}
          <div>
            <dt>Tasks in 7 days</dt>
            <dd>{agent.tasks}</dd>
          </div>
          {agent.costUsd > 0 && (
            <div>
              <dt>Cost in 7 days (reported)</dt>
              <dd>${agent.costUsd.toFixed(2)}</dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}
