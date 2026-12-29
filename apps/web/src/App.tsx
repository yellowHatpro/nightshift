import { useCallback, useEffect, useState } from "react";
import {
  api,
  type HealthResponse,
  type Job,
  type MorningBriefing,
  type SecurityDrillResult,
} from "./api";
import { DelegateComposer } from "./components/DelegateComposer";
import { KanbanBoard } from "./components/KanbanBoard";
import { MissionControl } from "./components/MissionControl";
import { MorningBriefingView } from "./components/MorningBriefing";
import { SecurityDrillModal } from "./components/SecurityDrillModal";

type Tab = "briefing" | "board" | "delegate" | "mission";

export function App() {
  const [tab, setTab] = useState<Tab>("briefing");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [briefing, setBriefing] = useState<MorningBriefing | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<string | null>(null);

  const [drillOpen, setDrillOpen] = useState(false);
  const [drillRunning, setDrillRunning] = useState(false);
  const [drillResult, setDrillResult] = useState<SecurityDrillResult | null>(null);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3800);
  };

  const refreshAll = useCallback(async () => {
    try {
      const [h, b, j] = await Promise.all([api.health(), api.briefing(), api.listJobs()]);
      setHealth(h);
      setBriefing(b);
      setJobs(j.jobs);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to load Nightshift status");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const timer = setInterval(() => void refreshAll(), 4000);
    return () => clearInterval(timer);
  }, [refreshAll]);

  const runDrill = async () => {
    setDrillOpen(true);
    setDrillRunning(true);
    try {
      const res = await api.runSecurityDrill();
      setDrillResult(res);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Security drill failed");
    } finally {
      setDrillRunning(false);
    }
  };

  const pendingDecisions = briefing?.headline.pendingDecisions ?? 0;
  const runningJobs = briefing?.headline.runningJobs ?? 0;

  return (
    <div className="app-shell">
      <aside className="rail">
        <div>
          <div className="brand">
            <div className="brand-mark">
              <span className="moon-icon" aria-hidden="true" />
              <span className="brand-name">Nightshift</span>
            </div>
            <p className="brand-sub">Autonomous job execution on Fly.io Sprites</p>
          </div>

          <nav className="nav-list" aria-label="Primary">
            <button
              className={`nav-btn ${tab === "briefing" ? "active" : ""}`}
              onClick={() => setTab("briefing")}
            >
              <span>Morning Briefing</span>
              {pendingDecisions > 0 && <span className="nav-badge">{pendingDecisions}</span>}
            </button>
            <button
              className={`nav-btn ${tab === "board" ? "active" : ""}`}
              onClick={() => setTab("board")}
            >
              <span>Kanban Board</span>
              {jobs.length > 0 && <span className="nav-badge">{jobs.length}</span>}
            </button>
            <button
              className={`nav-btn ${tab === "delegate" ? "active" : ""}`}
              onClick={() => setTab("delegate")}
            >
              <span>Delegate a Job</span>
            </button>
            <button
              className={`nav-btn ${tab === "mission" ? "active" : ""}`}
              onClick={() => setTab("mission")}
            >
              <span>Mission Control</span>
              {runningJobs > 0 && <span className="nav-badge">{runningJobs}</span>}
            </button>
          </nav>
        </div>

        <div className="rail-footer">
          <div className="infra-row">
            <span>
              <span className={`status-dot ${health?.ok ? "ok" : "warn"}`} />
              Control plane
            </span>
            <span className="mono">{health?.onSprite ? "sprite" : "local"}</span>
          </div>
          <div className="infra-row">
            <span>
              <span className={`status-dot ${health?.worker?.ok ? "ok" : "warn"}`} />
              Worker Sprite
            </span>
            <span className="mono">{health?.worker?.mode ?? "offline"}</span>
          </div>
          <div className="infra-row">
            <span>Capabilities</span>
            <span className="mono">{health?.capabilitiesCount ?? 0} packs</span>
          </div>
          <button className="drill-btn" onClick={runDrill}>
            Run security drill
          </button>
        </div>
      </aside>

      <main className="workspace">
        {tab === "briefing" && (
          <MorningBriefingView
            briefing={briefing}
            loading={loading}
            onDecide={async (id, decision) => {
              await api.decideAction(id, decision);
              notify(decision === "approve" ? "Approved and executed via Connector" : "Staged action rejected");
              await refreshAll();
            }}
            onRunBatch={async () => {
              await api.runDemoBatch();
              notify("Queued Engineering, Research, and Content jobs");
              await refreshAll();
              setTab("mission");
            }}
            onOpenJob={(jobId) => {
              setSelectedJobId(jobId);
              setTab("mission");
            }}
            onGoDelegate={() => setTab("delegate")}
          />
        )}

        {tab === "board" && (
          <KanbanBoard
            jobs={jobs}
            briefing={briefing}
            onOpenJob={(jobId) => {
              setSelectedJobId(jobId);
              setTab("mission");
            }}
            onDecide={async (id, decision) => {
              await api.decideAction(id, decision);
              notify(decision === "approve" ? "Approved and executed via Connector" : "Staged action rejected");
              await refreshAll();
            }}
            onRunBatch={async () => {
              await api.runDemoBatch();
              notify("Queued Engineering, Research, and Content jobs");
              await refreshAll();
            }}
            onGoDelegate={() => setTab("delegate")}
          />
        )}

        {tab === "delegate" && (
          <DelegateComposer
            onCreate={async (payload) => {
              const { job } = await api.createJob(payload);
              setSelectedJobId(job.id);
              notify(`Job "${job.title}" dispatched`);
              await refreshAll();
              setTab("mission");
            }}
          />
        )}

        {tab === "mission" && (
          <MissionControl
            jobs={jobs}
            selectedJobId={selectedJobId}
            onSelectJob={setSelectedJobId}
            onRefresh={() => void refreshAll()}
          />
        )}
      </main>

      {drillOpen && (
        <SecurityDrillModal
          result={drillResult}
          running={drillRunning}
          onClose={() => setDrillOpen(false)}
          onRerun={runDrill}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
