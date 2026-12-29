import type { Job, MorningBriefing } from "../api";

interface Props {
  jobs: Job[];
  briefing: MorningBriefing | null;
  onOpenJob: (jobId: string) => void;
  onDecide: (actionId: string, decision: "approve" | "reject") => Promise<void>;
  onRunBatch: () => Promise<void>;
  onGoDelegate: () => void;
}

export function KanbanBoard({
  jobs,
  briefing,
  onOpenJob,
  onDecide,
  onRunBatch,
  onGoDelegate,
}: Props) {
  const pendingByJob = new Map<string, MorningBriefing["pendingActions"]>();
  for (const act of briefing?.pendingActions ?? []) {
    const arr = pendingByJob.get(act.jobId) ?? [];
    arr.push(act);
    pendingByJob.set(act.jobId, arr);
  }

  const columns: Array<{ key: string; title: string; subtitle: string; items: Job[] }> = [
    {
      key: "queued",
      title: "Queued & planning",
      subtitle: "Decomposing objective into a bounded DAG",
      items: jobs.filter((j) => j.status === "QUEUED" || j.status === "PLANNING"),
    },
    {
      key: "running",
      title: "Running & verifying",
      subtitle: "Executing inside isolated Worker Sprite",
      items: jobs.filter((j) => j.status === "RUNNING" || j.status === "VERIFYING"),
    },
    {
      key: "decision",
      title: "Waiting for decision",
      subtitle: "Staged actions, plan approval, or attention",
      items: jobs.filter(
        (j) =>
          j.status === "AWAITING_PLAN_APPROVAL" ||
          j.status === "NEEDS_ATTENTION" ||
          j.status === "FAILED" ||
          (j.status === "COMPLETED" && (pendingByJob.get(j.id)?.length ?? 0) > 0),
      ),
    },
    {
      key: "done",
      title: "Completed",
      subtitle: "Verified deliverables with receipts",
      items: jobs.filter(
        (j) => j.status === "COMPLETED" && (pendingByJob.get(j.id)?.length ?? 0) === 0,
      ),
    },
  ];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1 className="page-title">Job Board</h1>
          <p className="page-subtitle">
            Live Kanban tracker for every job delegated from Claude Code, Codex, Antigravity, CLI, webhooks, or this dashboard.
          </p>
        </div>
        <div className="header-actions">
          <button className="btn" onClick={onRunBatch}>
            Run 3-workflow batch
          </button>
          <button className="btn btn-primary" onClick={onGoDelegate}>
            Delegate a job
          </button>
        </div>
      </header>

      <div className="kanban-grid">
        {columns.map((col) => (
          <section key={col.key} className="kanban-col">
            <div className="kanban-col-head">
              <div>
                <h2 className="kanban-col-title">{col.title}</h2>
                <div className="kanban-col-sub">{col.subtitle}</div>
              </div>
              <span className="pill">{col.items.length}</span>
            </div>

            <div className="kanban-cards">
              {col.items.length === 0 ? (
                <div className="kanban-empty">No jobs in this column</div>
              ) : (
                col.items.map((job) => {
                  const staged = pendingByJob.get(job.id) ?? [];
                  return (
                    <article key={job.id} className="kanban-card">
                      <button className="kanban-card-link" onClick={() => onOpenJob(job.id)}>
                        <div className="kanban-card-title">{job.title}</div>
                        <div className="meta-row" style={{ marginTop: 8 }}>
                          <span
                            className={`pill ${
                              job.status === "COMPLETED"
                                ? "ok"
                                : job.status === "FAILED" || job.status === "NEEDS_ATTENTION"
                                  ? "err"
                                  : job.status === "AWAITING_PLAN_APPROVAL"
                                    ? "warn"
                                    : "running"
                            }`}
                          >
                            {job.status}
                          </span>
                          {job.domainHint && <span className="pill">{job.domainHint}</span>}
                          <span className="mono">${job.spentUsd.toFixed(4)}</span>
                        </div>
                      </button>

                      {staged.length > 0 && (
                        <div className="kanban-staged">
                          {staged.map((act) => (
                            <div key={act.id} className="kanban-staged-item">
                              <div className="kanban-staged-title">{act.title}</div>
                              <div className="header-actions" style={{ marginTop: 6 }}>
                                <button
                                  className="btn btn-approve"
                                  style={{ padding: "5px 10px", fontSize: "12px" }}
                                  onClick={() => void onDecide(act.id, "approve")}
                                >
                                  Approve
                                </button>
                                <button
                                  className="btn btn-danger"
                                  style={{ padding: "5px 10px", fontSize: "12px" }}
                                  onClick={() => void onDecide(act.id, "reject")}
                                >
                                  Reject
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
