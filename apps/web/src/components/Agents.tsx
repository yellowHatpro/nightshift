import { ArrowDown, ArrowUp } from "lucide-react";
import { Rules } from "./Rules";
import { RunnerSetup } from "./RunnerSetup";
import { useEffect, useState, type FormEvent } from "react";
import { Slider, StopSlider, Switch } from "./Controls";
import { api, type AgentState, type GovernanceSummary } from "../api";
import { clock, SourceMark, tokens, useAction } from "../ui";

const WINDOWS = [
  { key: "fiveHours", label: "Last 5 hours", limit: "Limit for 5 hours" },
  { key: "week", label: "Last 7 days", limit: "Limit for 7 days" },
] as const;

function stateOf(a: AgentState): { text: string; sign: string } {
  if (!a.enabled) return { text: "Off", sign: "sign-tonight" };
  if (!a.connected) return { text: "Not connected", sign: "sign-tonight" };
  if (a.paused) {
    const why =
      a.paused.why === "limit"
        ? "At the limit of its plan"
        : a.paused.why === "cutoff"
          ? "Stopped for your day"
          : "At your limit";
    return { text: `${why}. Continues at ${clock(a.paused.until)}`, sign: "sign-more_time" };
  }
  if (a.needsAccess) return { text: "Needs a login or credit. See the window of the runner", sign: "sign-failed" };
  return { text: "Ready", sign: "sign-done" };
}

/** 10K, 15K, 20K, 30K, 50K, 75K, 100K, and so on, to 1B tokens. */
const TOKEN_STOPS = [4, 5, 6, 7, 8].flatMap((p) => [1, 1.5, 2, 3, 5, 7.5].map((n) => n * 10 ** p)).concat(1_000_000_000);
const USD_STOPS = [0.5, 1, 2, 3, 5, 7.5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200];
/** Each 15 minutes from 04:00 to 12:00. */
const TIME_STOPS = Array.from({ length: 33 }, (_, i) => `${String(4 + Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`);

/** Nightshift starts no work for four hours after the stop time. */
const restart = (time: string) => `${String((Number(time.slice(0, 2)) + 4) % 24).padStart(2, "0")}${time.slice(2)}`;
/** The server can be in a different time zone, so it needs the time zone of the user. */
const timezoneOffsetMin = () => -new Date().getTimezoneOffset();
const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** Shows how one limit is divided between the agents, the user, and a safe finish. */
function Split({ day, finish }: { day: number; finish: number }) {
  const parts = [
    { key: "agents", label: "Agents", pct: Math.max(5, 100 - day - finish) },
    { key: "day", label: "Your day", pct: day },
    { key: "finish", label: "Safe finish", pct: finish },
  ];
  return (
    <div className="limit-split">
      <div aria-hidden="true">
        {parts.map((p) => <i key={p.key} className={`split-${p.key}`} style={{ flexGrow: p.pct }} />)}
      </div>
      <ul>
        {parts.map((p) => (
          <li key={p.key}>
            <i className={`split-${p.key}`} /> {p.label} <b>{p.pct}%</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

function NightLimits({ gov, onSaved }: { gov: GovernanceSummary; onSaved: () => void }) {
  const { policy, morningCutoffStatus: status } = gov;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ day: 0, finish: 0, stop: null as string | null, cost: null as number | null });
  const { busy, error, run } = useAction();
  const edit = () => {
    setDraft({ day: policy.daytimeReservePct, finish: policy.gracefulHeadroomPct, stop: policy.morningCutoff ?? null, cost: policy.maxShiftCostUsd ?? null });
    setEditing(true);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() =>
      api.updateReservePolicy({
        daytimeReservePct: draft.day,
        gracefulHeadroomPct: draft.finish,
        morningCutoff: draft.stop,
        maxShiftCostUsd: draft.cost,
        timezoneOffsetMin: timezoneOffsetMin(),
      }),
    );
    if (!ok) return;
    onSaved();
    setEditing(false);
  };
  return (
    <section className="agent">
      <header>
        <h2>Night limits</h2>
        {status.blocked && (
          <span className="state">
            <i className="sign sign-more_time" /> No new work{status.resumesAt ? ` until ${clock(status.resumesAt)}` : ""}
          </span>
        )}
        {!editing && (
          <button type="button" className="button push" onClick={edit}>
            Edit
          </button>
        )}
      </header>
      <Split day={editing ? draft.day : policy.daytimeReservePct} finish={editing ? draft.finish : policy.gracefulHeadroomPct} />
      {editing ? (
        <form onSubmit={save}>
          <div className="sliders">
            <Slider label="Keep for your day" max={80} step={5} value={draft.day} text={`${draft.day}%`} help="Agents do not use this part of a limit." onChange={(day) => setDraft({ ...draft, day })} />
            <Slider label="Keep for a safe finish" max={25} value={draft.finish} text={`${draft.finish}%`} help="Agents use this part to save their work." onChange={(finish) => setDraft({ ...draft, finish })} />
            <StopSlider
              label="Stop new work at"
              stops={TIME_STOPS}
              value={draft.stop}
              none="Never"
              format={(t) => t}
              help={draft.stop ? `New work can start again at ${restart(draft.stop)}.` : "Agents can start work at any time."}
              onChange={(stop) => setDraft({ ...draft, stop })}
            />
            <StopSlider
              label="API cost limit for 24 hours"
              stops={USD_STOPS}
              value={draft.cost}
              none="No limit"
              format={usd}
              help={`Used now: $${gov.totalShiftCost24hUsd.toFixed(2)}.`}
              onChange={(cost) => setDraft({ ...draft, cost })}
            />
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="buttons">
            <button type="submit" className="button button-primary" disabled={busy}>
              Save
            </button>
            <button type="button" className="button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <dl>
          <div>
            <dt>Stop new work at</dt>
            <dd>{policy.morningCutoff ?? "Never"}</dd>
          </div>
          <div>
            <dt>API cost in 24 hours</dt>
            <dd>
              ${gov.totalShiftCost24hUsd.toFixed(2)}
              {policy.maxShiftCostUsd ? ` of ${usd(policy.maxShiftCostUsd)}` : ""}
            </dd>
          </div>
          {gov.activeReservations.length > 0 && (
            <div>
              <dt>Tasks that hold tokens</dt>
              <dd>{gov.activeReservations.length}</dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}

/** The agents on the user's computer, their reserves, what they used, and how much the user lets them use. */
export function Agents({ agents, project }: { agents?: AgentState[]; project?: { key: string; label: string } }) {
  const [gov, setGov] = useState<GovernanceSummary>();
  const reloadGov = () => {
    api.governance().then(setGov, () => undefined);
  };
  useEffect(reloadGov, [agents]);
  /** Changes places with the agent above (-1) or below (1). Undefined at the end of the list. */
  const moveOf = (i: number) => {
    const names = (agents ?? []).map((a) => a.name);
    const swap = (by: -1 | 1) => {
      const [a, b] = [names[i], names[i + by]];
      if (!a || !b) return undefined;
      return () => api.orderAgents(names.map((n) => (n === a ? b : n === b ? a : n)));
    };
    return { up: swap(-1), down: swap(1) };
  };

  if (!agents) return <p className="empty">Loading the agents…</p>;
  return (
    <div className="agents">
      <section className="agent">
        <h2>Connect a local runner</h2>
        <RunnerSetup />
        {!agents.length && <small className="muted">No runner is connected.</small>}
      </section>
      <Rules project={project} />
      {gov && <NightLimits gov={gov} onSaved={reloadGov} />}

      {agents.length > 1 && (
        <p className="agents-about">
          Each free agent takes a task. The agent at the top is first. When an agent is at its limit, another one continues its task.
        </p>
      )}
      {gov && agents.length > 1 && <AgentReview on={gov.policy.agentReview !== false} onSaved={reloadGov} />}
      {agents.map((a, i) => <Agent key={a.name} agent={a} move={agents.length > 1 ? moveOf(i) : undefined} nightDay={gov?.policy.daytimeReservePct ?? 20} nightStop={gov?.policy.morningCutoff} />)}

      <p className="muted">
        {gov?.visibilityNotice ??
          "These numbers show only Nightshift runs. Nightshift cannot see your other agent use."}
      </p>
    </div>
  );
}

/** Turns the review by a second agent on or off for all tasks. */
function AgentReview({ on, onSaved }: { on: boolean; onSaved: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <section className="agent">
      <header>
        <h2>Review by a different agent</h2>
        <div className="agent-tools push">
          <Switch label="Review by a different agent" on={on} disabled={busy} onChange={(agentReview) => void run(() => api.updateReservePolicy({ agentReview })).then(onSaved)} />
        </div>
      </header>
      <p className="muted">A second agent reads each tested change. If it finds a real problem, the first agent repairs it. This uses more tokens.</p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

type Move = (() => Promise<unknown>) | undefined;

function Agent({ agent, move, nightDay, nightStop }: { agent: AgentState; move?: { up: Move; down: Move }; nightDay: number; nightStop?: string }) {
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  const { text, sign } = stateOf(agent);
  const { allowance } = agent;
  // An empty value means that the agent uses the night limits.
  const [draft, setDraft] = useState({ fiveHours: null as number | null, week: null as number | null, day: null as number | null, stop: null as string | null });
  const edit = () => {
    setDraft({ fiveHours: allowance.fiveHours ?? null, week: allowance.week ?? null, day: allowance.daytimeReservePct ?? null, stop: allowance.morningCutoff ?? null });
    setEditing(true);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(async () => {
      await api.setAllowance(agent.name, { fiveHours: draft.fiveHours, week: draft.week, daytimeReservePct: draft.day, morningCutoff: draft.stop });
      if (draft.stop) await api.updateReservePolicy({ timezoneOffsetMin: timezoneOffsetMin() });
    });
    if (ok) setEditing(false);
  };
  return (
    <section className={agent.enabled ? "agent" : "agent agent-off"}>
      <header>
        <SourceMark name={agent.name} />
        <h2>{agent.name}</h2>
        <span className="state">
          <i className={`sign ${sign}`} /> {text}
        </span>
        <div className="agent-tools push">
          {move && (
            <>
              <button type="button" className="icon-button" aria-label={`Move ${agent.name} up`} title="Move up" disabled={busy || !move.up} onClick={() => run(move.up!)}>
                <ArrowUp size={15} />
              </button>
              <button type="button" className="icon-button" aria-label={`Move ${agent.name} down`} title="Move down" disabled={busy || !move.down} onClick={() => run(move.down!)}>
                <ArrowDown size={15} />
              </button>
            </>
          )}
          {!editing && (
            <button type="button" className="button" onClick={edit}>
              Set limits
            </button>
          )}
          <Switch label={`Use ${agent.name}`} on={agent.enabled} disabled={busy} onChange={(on) => run(() => api.turnAgent(agent.name, on))} />
        </div>
      </header>
      {error && !editing && <p className="error" role="alert">{error}</p>}
      {editing ? (
        <form onSubmit={save}>
          <div className="sliders">
            {WINDOWS.map(({ key, limit }) => (
              <StopSlider
                key={key}
                label={limit}
                stops={TOKEN_STOPS}
                value={draft[key]}
                none="No limit"
                format={(n) => `${tokens(n)} tokens`}
                help={`Used now: ${tokens(agent.used[key])}.`}
                onChange={(n) => setDraft({ ...draft, [key]: n })}
              />
            ))}
            <Slider
              label="Keep for your day"
              max={80}
              step={5}
              value={draft.day ?? nightDay}
              text={`${draft.day ?? nightDay}%`}
              help={draft.day === null ? "Same as the night limits." : <button type="button" className="link" onClick={() => setDraft({ ...draft, day: null })}>Use the night limits</button>}
              onChange={(day) => setDraft({ ...draft, day })}
            />
            <StopSlider
              label="Stop new work at"
              stops={TIME_STOPS}
              value={draft.stop}
              none={nightStop ?? "Never"}
              format={(t) => t}
              help={draft.stop ? `New work can start again at ${restart(draft.stop)}.` : "Same as the night limits."}
              onChange={(stop) => setDraft({ ...draft, stop })}
            />
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="buttons">
            <button type="submit" className="button button-primary" disabled={busy}>
              Save
            </button>
            <button type="button" className="button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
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
