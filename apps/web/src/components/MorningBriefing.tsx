import { useState } from "react";
import type { MorningBriefing } from "../api";

interface Props {
  briefing: MorningBriefing | null;
  loading: boolean;
  onDecide: (actionId: string, decision: "approve" | "reject") => Promise<void>;
  onRunBatch: () => Promise<void>;
  onOpenJob: (jobId: string) => void;
  onGoDelegate: () => void;
}

export function MorningBriefingView({
  briefing,
  loading,
  onDecide,
  onRunBatch,
  onOpenJob,
  onGoDelegate,
}: Props) {
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [expandedArtifact, setExpandedArtifact] = useState<string | null>(null);
  const [runningBatch, setRunningBatch] = useState(false);

  const handleDecision = async (id: string, decision: "approve" | "reject") => {
    setBusyActionId(id);
    try {
      await onDecide(id, decision);
    } finally {
      setBusyActionId(null);
    }
  };

  const handleBatch = async () => {
    setRunningBatch(true);
    try {
      await onRunBatch();
    } finally {
      setRunningBatch(false);
    }
  };

  if (loading && !briefing) {
    return <p className="page-subtitle">Loading your morning briefing...</p>;
  }

  const h = briefing?.headline ?? {
    completedJobs: 0,
    runningJobs: 0,
    needsAttentionJobs: 0,
    pendingDecisions: 0,
    totalSpentUsd: 0,
    verifiedChecksPassed: 0,
    totalMemories: 0,
  };

  const isEmpty =
    h.completedJobs === 0 &&
    h.runningJobs === 0 &&
    h.needsAttentionJobs === 0 &&
    (briefing?.pendingActions.length ?? 0) === 0;

  return (
    <div>
      <header className="page-header">
        <div>
          <h1 className="page-title">Morning Briefing</h1>
          <p className="page-subtitle">
            Completed overnight work, verifiable receipts, and staged external actions waiting for your sign-off.
          </p>
        </div>
        <div className="header-actions">
          <button className="btn" onClick={handleBatch} disabled={runningBatch}>
            {runningBatch ? "Queuing 3 workflows..." : "Run 3-workflow batch"}
          </button>
          <button className="btn btn-primary" onClick={onGoDelegate}>
            Delegate a job
          </button>
        </div>
      </header>

      <div className="summary-ledger">
        <div className="ledger-cell">
          <div className="ledger-value">{h.completedJobs}</div>
          <div className="ledger-label">Jobs completed</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-value">{h.pendingDecisions}</div>
          <div className="ledger-label">Decisions waiting</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-value">{h.verifiedChecksPassed}</div>
          <div className="ledger-label">Deterministic checks passed</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-value">${h.totalSpentUsd.toFixed(3)}</div>
          <div className="ledger-label">Total execution spend</div>
        </div>
      </div>

      {isEmpty && (
        <div className="sheet">
          <h2 className="sheet-title">Your morning desk is clear</h2>
          <p className="sheet-desc">
            Queue a custom job or launch the 3-workflow batch (Software Engineering with checkpoint rollback,
            parallel Competitive Research, and Shared-Memory Content Launch Pack) to watch Nightshift run end to end.
          </p>
          <div className="meta-row">
            <button className="btn btn-primary" onClick={handleBatch} disabled={runningBatch}>
              {runningBatch ? "Starting batch..." : "Run 3-workflow batch now"}
            </button>
            <button className="btn" onClick={onGoDelegate}>
              Write a custom job
            </button>
          </div>
        </div>
      )}

      {briefing && briefing.pendingActions.length > 0 && (
        <section className="section">
          <h2 className="section-heading">Decisions waiting for you</h2>
          <div className="stack">
            {briefing.pendingActions.map((act) => (
              <div key={act.id} className="sheet decision">
                <div className="sheet-top">
                  <div>
                    <h3 className="sheet-title">{act.title}</h3>
                    <p className="sheet-desc">{act.description}</p>
                    <div className="meta-row">
                      <span className="pill warn">Staged via {act.connector} connector</span>
                      <span className="mono">
                        {act.method} {act.endpoint}
                      </span>
                      <span>From: {act.jobTitle}</span>
                    </div>
                  </div>
                  <div className="header-actions">
                    <button
                      className="btn btn-approve"
                      disabled={busyActionId === act.id}
                      onClick={() => handleDecision(act.id, "approve")}
                    >
                      {busyActionId === act.id ? "Executing..." : "Approve and execute"}
                    </button>
                    <button
                      className="btn btn-danger"
                      disabled={busyActionId === act.id}
                      onClick={() => handleDecision(act.id, "reject")}
                    >
                      Reject
                    </button>
                  </div>
                </div>
                <pre className="code-block">{JSON.stringify(act.payloadPreview, null, 2)}</pre>
              </div>
            ))}
          </div>
        </section>
      )}

      {briefing && briefing.attentionItems.length > 0 && (
        <section className="section">
          <h2 className="section-heading">Needs attention</h2>
          <div className="stack">
            {briefing.attentionItems.map(({ job }) => (
              <div key={job.id} className="sheet">
                <div className="sheet-top">
                  <div>
                    <h3 className="sheet-title">{job.title}</h3>
                    <p className="sheet-desc">{job.error ?? job.summary ?? "Requires human review."}</p>
                  </div>
                  <button className="btn" onClick={() => onOpenJob(job.id)}>
                    Inspect run
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {briefing && briefing.completedBriefs.length > 0 && (
        <section className="section">
          <h2 className="section-heading">Completed deliverables with receipts</h2>
          <div className="stack">
            {briefing.completedBriefs.map(({ job, tasks, artifacts, verifications }) => {
              const passedChecks = verifications.flatMap((v) => v.deterministicChecks).filter((c) => c.passed);
              const criticScores = verifications.filter((v) => v.criticReview).map((v) => v.criticReview!.score);
              const avgCritic =
                criticScores.length > 0
                  ? Math.round(criticScores.reduce((a, b) => a + b, 0) / criticScores.length)
                  : null;
              const checkpoints = tasks.map((t) => t.postCheckpointId).filter(Boolean);

              return (
                <article key={job.id} className="sheet">
                  <div className="sheet-top">
                    <div>
                      <h3 className="sheet-title">{job.title}</h3>
                      <p className="sheet-desc">{job.summary}</p>
                      <div className="meta-row">
                        <span className="pill ok">{passedChecks.length} deterministic checks passed</span>
                        {avgCritic !== null && <span className="pill">Critic score {avgCritic}/100</span>}
                        {checkpoints.length > 0 && (
                          <span className="mono">Checkpoint {checkpoints[checkpoints.length - 1]}</span>
                        )}
                        <span>${job.spentUsd.toFixed(4)}</span>
                      </div>
                    </div>
                    <button className="btn" onClick={() => onOpenJob(job.id)}>
                      Inspect DAG
                    </button>
                  </div>

                  {passedChecks.length > 0 && (
                    <div className="receipt-list">
                      {passedChecks.slice(0, 4).map((chk, idx) => (
                        <div key={`${chk.name}-${idx}`} className="receipt-item">
                          <span>
                            <strong>{chk.name}</strong> ({chk.type})
                          </span>
                          <span className="mono" style={{ color: "var(--ink-muted)" }}>
                            {chk.evidence.split("\n")[0].slice(0, 92)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {artifacts.length > 0 && (
                    <div className="artifact-grid">
                      {artifacts.map((art) => {
                        const open = expandedArtifact === art.id;
                        return (
                          <div key={art.id} className="artifact-box">
                            <div className="sheet-top">
                              <div>
                                <div className="artifact-name">{art.name}</div>
                                <div className="mono" style={{ color: "var(--ink-muted)" }}>
                                  {art.pathOrUri}
                                </div>
                              </div>
                              <button
                                className="btn"
                                style={{ padding: "4px 10px", fontSize: "12px" }}
                                onClick={() => setExpandedArtifact(open ? null : art.id)}
                              >
                                {open ? "Hide" : "Preview"}
                              </button>
                            </div>
                            {open && art.contentPreview && (
                              <pre className="code-block">{art.contentPreview}</pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}

      {briefing && briefing.recentMemories.length > 0 && (
        <section className="section">
          <h2 className="section-heading">Shared memory built across jobs</h2>
          <div className="stack">
            {briefing.recentMemories.slice(0, 5).map((mem) => (
              <div key={mem.id} className="sheet" style={{ padding: "14px 18px" }}>
                <div className="sheet-top">
                  <div>
                    <div className="artifact-name">{mem.title}</div>
                    <p className="sheet-desc" style={{ marginTop: 4 }}>
                      {mem.content}
                    </p>
                  </div>
                  <span className="pill">{mem.namespace}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
