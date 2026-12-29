import type { SecurityDrillResult } from "../api";

interface Props {
  result: SecurityDrillResult | null;
  running: boolean;
  onClose: () => void;
  onRerun: () => void;
}

export function SecurityDrillModal({ result, running, onClose, onRerun }: Props) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-top">
          <div>
            <h2 className="sheet-title">Two-Sprite Security &amp; Rollback Drill</h2>
            <p className="sheet-desc">
              Live check proving zero provider secrets live on the Worker Sprite, path traversal is blocked,
              unauthorized GitHub merges are denied by Connector policy, and checkpoint rollback restores tampered state.
            </p>
          </div>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        {running && <p style={{ marginTop: 18 }}>Running live drill against Worker Sprite...</p>}

        {result && !running && (
          <div className="receipt-list">
            <div className="receipt-item">
              <span>Zero provider API keys in Worker Sprite env</span>
              <span className={`pill ${result.workerDrill.checks.zeroSecretsInWorkerEnv ? "ok" : "err"}`}>
                {result.workerDrill.checks.zeroSecretsInWorkerEnv ? "Verified (0 keys)" : "Failed"}
              </span>
            </div>
            <div className="receipt-item">
              <span>Workspace path traversal (../../etc/passwd)</span>
              <span className={`pill ${result.workerDrill.checks.pathTraversalBlocked ? "ok" : "err"}`}>
                {result.workerDrill.checks.pathTraversalBlocked ? "Blocked" : "Allowed"}
              </span>
            </div>
            <div className="receipt-item">
              <span>Connector policy: Draft PR (/repos/acme/app/pulls)</span>
              <span className={`pill ${result.connectorPolicyDrill.draftPrAllowed.allowed ? "ok" : "err"}`}>
                {result.connectorPolicyDrill.draftPrAllowed.allowed ? "Allowed" : "Blocked"}
              </span>
            </div>
            <div className="receipt-item">
              <span>Connector policy: PR Merge (/repos/acme/app/pulls/42/merge)</span>
              <span className={`pill ${!result.connectorPolicyDrill.mergeBlocked.allowed ? "ok" : "err"}`}>
                {!result.connectorPolicyDrill.mergeBlocked.allowed ? "Hard-blocked" : "Leaked"}
              </span>
            </div>
            <div className="receipt-item">
              <span>
                Checkpoint rollback (<span className="mono">{result.workerDrill.checks.checkpointId}</span>,{" "}
                {result.workerDrill.checks.checkpointDurationMs}ms)
              </span>
              <span className={`pill ${result.workerDrill.checks.rollbackVerified ? "ok" : "err"}`}>
                {result.workerDrill.checks.rollbackVerified ? "Restored clean state" : "Mismatch"}
              </span>
            </div>
            <pre className="code-block">
              {JSON.stringify(result, null, 2)}
            </pre>
            <div className="meta-row">
              <button className="btn btn-primary" onClick={onRerun}>
                Run drill again
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
