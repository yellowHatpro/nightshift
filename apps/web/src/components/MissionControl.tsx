import { useEffect, useState } from "react";
import { api, type Job, type JobDetail, type JobEvent, type TaskNode } from "../api";

interface Props {
  jobs: Job[];
  selectedJobId: string | null;
  onSelectJob: (id: string) => void;
  onRefresh: () => void;
}

function groupByDagDepth(tasks: TaskNode[]): TaskNode[][] {
  const depthMap = new Map<string, number>();
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const calc = (id: string, seen = new Set<string>()): number => {
    if (depthMap.has(id)) return depthMap.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const t = byId.get(id);
    if (!t || t.dependsOn.length === 0) {
      depthMap.set(id, 0);
      return 0;
    }
    const d = 1 + Math.max(...t.dependsOn.map((dep) => calc(dep, seen)));
    depthMap.set(id, d);
    return d;
  };

  for (const t of tasks) calc(t.id);
  const layers: TaskNode[][] = [];
  for (const t of tasks) {
    const d = depthMap.get(t.id) ?? 0;
    if (!layers[d]) layers[d] = [];
    layers[d].push(t);
  }
  return layers.filter(Boolean);
}

export function MissionControl({ jobs, selectedJobId, onSelectJob, onRefresh }: Props) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [liveEvents, setLiveEvents] = useState<JobEvent[]>([]);

  const activeId = selectedJobId ?? jobs[0]?.id ?? null;

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;

    const load = async () => {
      try {
        const d = await api.getJob(activeId);
        if (!cancelled) {
          setDetail(d);
          setLiveEvents(d.events);
        }
      } catch {
        // Ignore transient polling errors
      }
    };
    void load();

    const es = new EventSource(`/api/jobs/${activeId}/stream`);
    es.onmessage = (msg) => {
      try {
        const ev = JSON.parse(msg.data) as JobEvent;
        setLiveEvents((prev) => (prev.some((x) => x.id === ev.id) ? prev : [...prev, ev]));
        void load();
      } catch {
        // Ignore ping
      }
    };

    const poll = setInterval(() => void load(), 2500);
    return () => {
      cancelled = true;
      es.close();
      clearInterval(poll);
    };
  }, [activeId]);

  const layers = detail ? groupByDagDepth(detail.tasks) : [];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1 className="page-title">Mission Control</h1>
          <p className="page-subtitle">
            Optional live visibility into bounded DAG execution, parallel worker batches, Sprite checkpoints, and verification streams.
          </p>
        </div>
        <button className="btn" onClick={onRefresh}>
          Refresh
        </button>
      </header>

      {jobs.length === 0 ? (
        <div className="sheet">
          <p className="sheet-desc">No jobs have been queued yet. Delegate a job or run the 3-workflow batch from Morning Briefing.</p>
        </div>
      ) : (
        <div className="mission-layout">
          <div>
            {jobs.map((j) => (
              <button
                key={j.id}
                className={`job-list-item ${j.id === activeId ? "selected" : ""}`}
                onClick={() => onSelectJob(j.id)}
              >
                <div style={{ fontWeight: 600, fontSize: "14px", color: "var(--ink)" }}>{j.title}</div>
                <div className="meta-row" style={{ marginTop: "6px" }}>
                  <span
                    className={`pill ${
                      j.status === "COMPLETED"
                        ? "ok"
                        : j.status === "FAILED" || j.status === "NEEDS_ATTENTION"
                          ? "err"
                          : j.status === "AWAITING_PLAN_APPROVAL"
                            ? "warn"
                            : "running"
                    }`}
                  >
                    {j.status}
                  </span>
                  <span className="mono">${j.spentUsd.toFixed(4)}</span>
                </div>
              </button>
            ))}
          </div>

          {detail && (
            <div className="sheet">
              <div className="sheet-top">
                <div>
                  <h2 className="sheet-title">{detail.job.title}</h2>
                  <p className="sheet-desc">{detail.job.objective}</p>
                </div>
                <div className="header-actions">
                  {detail.job.status === "AWAITING_PLAN_APPROVAL" && (
                    <button
                      className="btn btn-approve"
                      onClick={async () => {
                        await api.approvePlan(detail.job.id);
                        onRefresh();
                      }}
                    >
                      Approve plan
                    </button>
                  )}
                  {(detail.job.status === "RUNNING" || detail.job.status === "PLANNING") && (
                    <button
                      className="btn btn-danger"
                      onClick={async () => {
                        await api.cancelJob(detail.job.id);
                        onRefresh();
                      }}
                    >
                      Cancel job
                    </button>
                  )}
                </div>
              </div>

              <h3 style={{ margin: "20px 0 6px", fontSize: "14px", color: "var(--ink-secondary)" }}>
                Execution DAG ({detail.tasks.length} tasks)
              </h3>
              <div className="dag-lanes">
                {layers.map((layer, idx) => (
                  <div key={idx} className="dag-row">
                    {layer.map((t) => (
                      <div key={t.id} className={`dag-node ${t.status}`}>
                        <div className="sheet-top">
                          <strong style={{ fontSize: "14px" }}>{t.title}</strong>
                          <span className="pill">{t.status}</span>
                        </div>
                        <div className="meta-row" style={{ marginTop: "8px", fontSize: "12px" }}>
                          <span>{t.capabilityId}</span>
                          <span className="mono">
                            attempt {t.attempts}/{t.maxAttempts}
                          </span>
                        </div>
                        {(t.preCheckpointId || t.postCheckpointId) && (
                          <div className="mono" style={{ marginTop: "6px", color: "var(--ink-muted)" }}>
                            {t.preCheckpointId ? `pre:${t.preCheckpointId}` : ""}
                            {t.postCheckpointId ? `  post:${t.postCheckpointId}` : ""}
                          </div>
                        )}
                        {t.outputSummary && (
                          <p style={{ margin: "8px 0 0", fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                            {t.outputSummary}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>

              <h3 style={{ margin: "22px 0 6px", fontSize: "14px", color: "var(--ink-secondary)" }}>
                Live execution stream ({liveEvents.length} events)
              </h3>
              <div className="event-feed">
                {liveEvents.map((ev, i) => (
                  <div key={ev.id ?? i} className={`event-line ${ev.level}`}>
                    [{ev.type}] {ev.message}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
