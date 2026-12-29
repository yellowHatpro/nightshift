import { useState } from "react";

interface Props {
  onCreate: (payload: Record<string, unknown>) => Promise<void>;
}

const PRESETS = [
  {
    id: "engineering",
    label: "Software engineering",
    subtitle: "Reproduce bug, run unit tests, checkpoint rollback, stage Draft PR",
    title: "Fix retry backoff exhaustion bug (#12)",
    objective:
      "Inspect src/retry.mjs, reproduce the off-by-one retry bug with a failing test, implement exponential backoff with proper error propagation, verify all tests pass, and stage a Draft PR.",
    budget: 1.5,
    simulateFailure: true,
  },
  {
    id: "research",
    label: "Deep research",
    subtitle: "Parallel investigation tracks, verified HTTPS links, executive brief",
    title: "Cloud agent sandbox architecture benchmark 2026",
    objective:
      "Research Fly.io Sprites, E2B, Modal, Daytona, and Devin/Codex Cloud across hardware isolation, checkpoints, credential security, and sleep-to-zero economics. Deliver a cited executive brief.",
    budget: 1.0,
    simulateFailure: false,
  },
  {
    id: "content",
    label: "Content & launch pack",
    subtitle: "Pulls Shared Memory, parallel blog + <280 char thread, staged Slack post",
    title: "Nightshift multi-channel launch pack",
    objective:
      "Use verified research and engineering findings from Shared Memory to draft a technical launch blog post, a 5-post X/Bluesky thread under 280 chars per post, and stage a Slack announcement.",
    budget: 1.0,
    simulateFailure: false,
  },
];

export function DelegateComposer({ onCreate }: Props) {
  const [selectedPreset, setSelectedPreset] = useState<string>("engineering");
  const [title, setTitle] = useState(PRESETS[0].title);
  const [objective, setObjective] = useState(PRESETS[0].objective);
  const [context, setContext] = useState("");
  const [budget, setBudget] = useState(PRESETS[0].budget);
  const [approvalMode, setApprovalMode] = useState("stage_for_briefing");
  const [simulateFailureOnce, setSimulateFailureOnce] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setSelectedPreset(p.id);
    setTitle(p.title);
    setObjective(p.objective);
    setBudget(p.budget);
    setSimulateFailureOnce(p.simulateFailure);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await onCreate({
        title,
        objective,
        context: context.trim() || undefined,
        domainHint: selectedPreset,
        simulateFailureOnce,
        constraints: {
          maxBudgetUsd: Number(budget),
          maxDurationSec: 600,
          maxTasks: 6,
          approvalMode,
        },
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <header className="page-header">
        <div>
          <h1 className="page-title">Delegate a Job</h1>
          <p className="page-subtitle">
            Define an objective and guardrails. Nightshift decomposes it into a bounded DAG, executes on an
            isolated Worker Sprite, verifies outputs, and delivers results to your Morning Briefing.
          </p>
        </div>
      </header>

      <div className="preset-grid">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`preset-btn ${selectedPreset === p.id ? "selected" : ""}`}
            onClick={() => applyPreset(p)}
          >
            <div className="preset-title">{p.label}</div>
            <div className="preset-sub">{p.subtitle}</div>
          </button>
        ))}
      </div>

      <form className="sheet" onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="job-title">Job title</label>
          <input
            id="job-title"
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="job-objective">Objective and expected deliverables</label>
          <textarea
            id="job-objective"
            className="textarea"
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="job-context">Additional context (optional)</label>
          <input
            id="job-context"
            className="input"
            placeholder="Repo URL, brand constraints, deadline notes..."
            value={context}
            onChange={(e) => setContext(e.target.value)}
          />
        </div>

        <div className="form-grid">
          <div className="field">
            <label htmlFor="job-budget">Max budget (USD)</label>
            <input
              id="job-budget"
              type="number"
              step="0.25"
              min="0.25"
              max="25"
              className="input"
              value={budget}
              onChange={(e) => setBudget(Number(e.target.value))}
            />
          </div>

          <div className="field">
            <label htmlFor="job-approval">Approval policy</label>
            <select
              id="job-approval"
              className="select"
              value={approvalMode}
              onChange={(e) => setApprovalMode(e.target.value)}
            >
              <option value="stage_for_briefing">Stage external writes for Morning Briefing</option>
              <option value="approve_plan">Pause for plan approval before running</option>
              <option value="auto_safe">Run end-to-end (safe read/workspace)</option>
            </select>
          </div>

          <div className="field">
            <label>Connector guardrails</label>
            <div style={{ fontSize: "13px", color: "var(--ink-secondary)", paddingTop: "8px" }}>
              Deny-by-default gateway. GitHub merge &amp; admin paths hard-blocked.
            </div>
          </div>
        </div>

        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontSize: "13.5px",
            color: "var(--ink-secondary)",
            marginBottom: "18px",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={simulateFailureOnce}
            onChange={(e) => setSimulateFailureOnce(e.target.checked)}
          />
          Simulate a first-attempt test failure to demonstrate automatic Sprite checkpoint rollback and recovery
        </label>

        <button className="btn btn-primary" type="submit" disabled={submitting}>
          {submitting ? "Dispatching to Nightshift..." : "Start Nightshift job"}
        </button>
      </form>
    </div>
  );
}
