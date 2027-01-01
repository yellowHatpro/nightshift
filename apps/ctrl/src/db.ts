import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AccountingPhase,
  AgentUse,
  Artifact,
  Job,
  JobEvent,
  JobFeedback,
  MemoryRecord,
  ReservePolicy,
  ResourceReservation,
  ScheduledJob,
  StagedAction,
  TaskNode,
  TriageCandidate,
  TriageSession,
  UsageSource,
  VerificationReport,
  Workspace,
} from "@nightshift/core";
import { DEFAULT_CHECKPOINT_HEADROOM_PCT, DEFAULT_DAYTIME_RESERVE_PCT } from "@nightshift/core";

export interface AgentUseRecord extends Omit<AgentUse, "resetsAt"> {
  runId: string;
  jobId: string;
  endedAt: string;
}

export interface AgentAllowance {
  fiveHours?: number;
  week?: number;
  /** Optional per-agent daytime reserve override (%). Defaults to global reserve policy (20%). */
  daytimeReservePct?: number;
  /** Optional per-agent graceful checkpoint/reporting headroom override (%). Defaults to 5%. */
  gracefulHeadroomPct?: number;
  /** Optional per-agent morning cutoff in HH:MM local time (overrides global cutoff). */
  morningCutoff?: string;
}

interface AgentRecord {
  /** The plan of the agent is at its limit until this time. */
  limitedUntil?: string;
  needsAccess: boolean;
  allowance: AgentAllowance;
  /** False when the user turned the agent off. */
  enabled: boolean;
  /** The place in the order of the user. A lower number works first. */
  place?: number;
}

export interface PhaseUsageRecord {
  id: string;
  jobId?: string;
  agent?: string;
  provider: string;
  phase: AccountingPhase;
  tokens: number;
  costUsd: number;
  source: UsageSource;
  recordedAt: string;
}

export interface CachedDiscoveryRecord {
  workspaceId: string;
  externalId: string;
  fingerprint: string;
  candidate: TriageCandidate;
  disposition: TriageCandidate["disposition"];
  updatedAt: string;
}

export class NightshiftDB {
  readonly db: DatabaseSync;
  readonly events = new EventEmitter();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
    this.addMissingJobColumns();
    this.addMissingAgentColumns();
    this.addMissingMemoryColumns();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        context TEXT,
        domain_hint TEXT,
        constraints_json TEXT NOT NULL,
        allowed_connectors_json TEXT NOT NULL,
        expected_deliverables_json TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        trigger_json TEXT NOT NULL,
        status TEXT NOT NULL,
        spent_usd REAL NOT NULL DEFAULT 0,
        summary TEXT,
        error TEXT,
        simulate_failure_once INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        model TEXT,
        connector_scopes_json TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        verifiers_json TEXT NOT NULL,
        pre_checkpoint_id TEXT,
        post_checkpoint_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        rollback_on_retry INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        output_summary TEXT,
        error TEXT,
        spent_usd REAL NOT NULL DEFAULT 0,
        started_at TEXT,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_job ON tasks(job_id);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        path_or_uri TEXT NOT NULL,
        content_preview TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id);

      CREATE TABLE IF NOT EXISTS staged_actions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        connector TEXT NOT NULL,
        method TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_result TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_staged_job ON staged_actions(job_id);

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        deterministic_json TEXT NOT NULL,
        critic_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_verifications_job ON verifications(job_id);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_job_id TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        namespace,
        title,
        content,
        tags
      );

      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        task_id TEXT,
        level TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id);

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cron_expr TEXT NOT NULL,
        job_template_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        created_at TEXT NOT NULL
      );

      -- What each agent used in each run, as the agent reported it.
      CREATE TABLE IF NOT EXISTS agent_use (
        run_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        stopped TEXT,
        ended_at TEXT NOT NULL,
        PRIMARY KEY (run_id, agent)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_use ON agent_use(agent, ended_at);

      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        limited_until TEXT,
        needs_access INTEGER NOT NULL DEFAULT 0,
        allowance_json TEXT NOT NULL DEFAULT '{}'
      );

      -- Active Local Runner runs, persisted so a result still lands if ctrl restarts mid-run.
      CREATE TABLE IF NOT EXISTS active_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        runner_id TEXT,
        created_at TEXT NOT NULL
      );

      -- Human review decisions and requirement updates preserved across multi-night revisions.
      CREATE TABLE IF NOT EXISTS job_feedback (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        decision TEXT NOT NULL,
        comment TEXT NOT NULL DEFAULT '',
        added_criteria_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_job ON job_feedback(job_id, created_at);

      -- Authorized workspaces (GitHub repos, local repos, future Jira/Notion workspaces).
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        slug TEXT NOT NULL,
        repository_name TEXT,
        policy_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(provider, slug)
      );

      -- Interactive pre-shift triage sessions (batched MCQs + candidate dispositions).
      CREATE TABLE IF NOT EXISTS triage_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        session_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_triage_workspace ON triage_sessions(workspace_id, created_at);

      -- Content-fingerprinted discovery cache so unchanged issues are not repeatedly re-analyzed.
      CREATE TABLE IF NOT EXISTS discovery_cache (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        candidate_json TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'pending',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, external_id)
      );

      -- Key-value JSON settings (shift reserve policy, provider reserves).
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      -- Atomic resource reservations preventing concurrent workers from overspending shared limits.
      CREATE TABLE IF NOT EXISTS resource_reservations (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        phase TEXT NOT NULL,
        estimated_tokens INTEGER NOT NULL,
        estimated_cost_usd REAL NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        released_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_status ON resource_reservations(status, agent);

      -- Phase-level usage ledger covering planning, discovery, execution, retries, verification, checkpointing.
      CREATE TABLE IF NOT EXISTS resource_usage (
        id TEXT PRIMARY KEY,
        job_id TEXT,
        agent TEXT,
        provider TEXT NOT NULL,
        phase TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        source TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resource_usage_time ON resource_usage(recorded_at, provider);
    `);
  }

  /** Adds columns that older databases do not have. */
  private addMissingJobColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const columns: Record<string, string> = {
      priority: "TEXT NOT NULL DEFAULT 'normal'",
      source: "TEXT",
      choices_json: "TEXT NOT NULL DEFAULT '[]'",
      queued_at: "TEXT",
      place_json: "TEXT",
      repository_json: "TEXT",
      changes_json: "TEXT",
      agent: "TEXT",
      pull_request_json: "TEXT",
      acceptance: "TEXT NOT NULL DEFAULT 'UNREVIEWED'",
      revision: "INTEGER NOT NULL DEFAULT 1",
      external_ref_json: "TEXT",
      preferred_agent: "TEXT",
      goal_json: "TEXT",
      goal_id: "TEXT",
      after_json: "TEXT",
    };
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
    }
  }

  private addMissingAgentColumns(): void {
    const existing = new Set((this.db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!existing.has("enabled")) this.db.exec("ALTER TABLE agents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
    if (!existing.has("place")) this.db.exec("ALTER TABLE agents ADD COLUMN place INTEGER");
  }

  /** Adds scoped memory columns that older databases do not have. */
  private addMissingMemoryColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const columns: Record<string, string> = {
      scope: "TEXT NOT NULL DEFAULT 'workspace'",
      workspace: "TEXT",
      category: "TEXT NOT NULL DEFAULT 'general'",
      source_agent: "TEXT",
      confidence: "REAL NOT NULL DEFAULT 0.8",
      updated_at: "TEXT",
    };
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${type}`);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- Jobs ----

  insertJob(job: Job): void {
    this.db
      .prepare(
        `INSERT INTO jobs (
          id, title, objective, context, domain_hint, constraints_json,
          allowed_connectors_json, expected_deliverables_json, acceptance_criteria_json,
          trigger_json, status, spent_usd, summary, error, simulate_failure_once,
          created_at, started_at, completed_at, priority, source, choices_json, queued_at, repository_json,
          acceptance, revision, external_ref_json, preferred_agent, goal_json, goal_id, after_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.title,
        job.objective,
        job.context ?? null,
        job.domainHint ?? null,
        JSON.stringify(job.constraints),
        JSON.stringify(job.allowedConnectors),
        JSON.stringify(job.expectedDeliverables),
        JSON.stringify(job.acceptanceCriteria),
        JSON.stringify(job.trigger),
        job.status,
        job.spentUsd,
        job.summary ?? null,
        job.error ?? null,
        job.simulateFailureOnce ? 1 : 0,
        job.createdAt,
        job.startedAt ?? null,
        job.completedAt ?? null,
        job.priority,
        job.source ?? null,
        JSON.stringify(job.choices),
        job.queuedAt ?? null,
        job.repository ? JSON.stringify(job.repository) : null,
        job.acceptance ?? "UNREVIEWED",
        job.revision ?? 1,
        job.externalRef ? JSON.stringify(job.externalRef) : null,
        job.preferredAgent ?? null,
        job.goal ? JSON.stringify(job.goal) : null,
        job.goalId ?? null,
        job.after ? JSON.stringify(job.after) : null,
      );
  }

  updateJob(id: string, patch: Partial<Job>): void {
    queueMicrotask(() => this.events.emit("change"));
    const existing = this.getJob(id);
    if (!existing) return;
    const merged: Job = { ...existing, ...patch };
    this.db
      .prepare(
        `UPDATE jobs SET
          objective = ?, context = ?, acceptance_criteria_json = ?,
          status = ?, acceptance = ?, revision = ?, external_ref_json = ?,
          spent_usd = ?, summary = ?, error = ?,
          started_at = ?, completed_at = ?, priority = ?, choices_json = ?, queued_at = ?, place_json = ?,
          repository_json = ?, changes_json = ?,
          agent = ?, preferred_agent = ?, pull_request_json = ?, goal_json = ?
        WHERE id = ?`,
      )
      .run(
        merged.objective,
        merged.context ?? null,
        JSON.stringify(merged.acceptanceCriteria),
        merged.status,
        merged.acceptance,
        merged.revision,
        merged.externalRef ? JSON.stringify(merged.externalRef) : null,
        merged.spentUsd,
        merged.summary ?? null,
        merged.error ?? null,
        merged.startedAt ?? null,
        merged.completedAt ?? null,
        merged.priority,
        JSON.stringify(merged.choices),
        merged.queuedAt ?? null,
        merged.place ? JSON.stringify(merged.place) : null,
        merged.repository ? JSON.stringify(merged.repository) : null,
        merged.changes ? JSON.stringify(merged.changes) : null,
        merged.agent ?? null,
        merged.preferredAgent ?? null,
        merged.pullRequest ? JSON.stringify(merged.pullRequest) : null,
        merged.goal ? JSON.stringify(merged.goal) : null,
        id,
      );
  }

  getJob(id: string): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  listJobs(limit = 50): Job[] {
    const rows = this.db
      .prepare("SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  /** The parts of a goal that the user did not remove, in the order of the plan. */
  listParts(goalId: string): Job[] {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE goal_id = ? AND status != 'CANCELLED' ORDER BY rowid").all(goalId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  listJobsByStatus(statuses: Job["status"][]): Job[] {
    const marks = statuses.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE status IN (${marks}) ORDER BY created_at ASC, rowid ASC`)
      .all(...statuses) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  private mapJob(row: Record<string, unknown>): Job {
    return {
      id: String(row.id),
      title: String(row.title),
      objective: String(row.objective),
      context: row.context ? String(row.context) : undefined,
      domainHint: row.domain_hint ? String(row.domain_hint) : undefined,
      constraints: JSON.parse(String(row.constraints_json)),
      allowedConnectors: JSON.parse(String(row.allowed_connectors_json)),
      expectedDeliverables: JSON.parse(String(row.expected_deliverables_json)),
      acceptanceCriteria: JSON.parse(String(row.acceptance_criteria_json)),
      trigger: JSON.parse(String(row.trigger_json)),
      status: String(row.status) as Job["status"],
      acceptance: (row.acceptance ? String(row.acceptance) : "UNREVIEWED") as Job["acceptance"],
      revision: Number(row.revision ?? 1),
      externalRef: row.external_ref_json ? JSON.parse(String(row.external_ref_json)) : undefined,
      spentUsd: Number(row.spent_usd ?? 0),
      summary: row.summary ? String(row.summary) : undefined,
      error: row.error ? String(row.error) : undefined,
      simulateFailureOnce: Boolean(row.simulate_failure_once),
      priority: String(row.priority ?? "normal") as Job["priority"],
      source: row.source ? String(row.source) : undefined,
      choices: JSON.parse(String(row.choices_json ?? "[]")),
      queuedAt: row.queued_at ? String(row.queued_at) : undefined,
      place: row.place_json ? JSON.parse(String(row.place_json)) : undefined,
      repository: row.repository_json ? JSON.parse(String(row.repository_json)) : undefined,
      agent: row.agent ? String(row.agent) : undefined,
      preferredAgent: row.preferred_agent ? String(row.preferred_agent) : undefined,
      goal: row.goal_json ? JSON.parse(String(row.goal_json)) : undefined,
      goalId: row.goal_id ? String(row.goal_id) : undefined,
      after: row.after_json ? JSON.parse(String(row.after_json)) : undefined,
      pullRequest: row.pull_request_json ? JSON.parse(String(row.pull_request_json)) : undefined,
      changes: row.changes_json ? JSON.parse(String(row.changes_json)) : undefined,
      createdAt: String(row.created_at),
      startedAt: row.started_at ? String(row.started_at) : undefined,
      completedAt: row.completed_at ? String(row.completed_at) : undefined,
    };
  }

  // ---- Agents ----

  saveAgentUse(u: AgentUseRecord): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_use (run_id, job_id, agent, tokens, cost_usd, stopped, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.runId, u.jobId, u.agent, u.tokens, u.costUsd, u.stopped ?? null, u.endedAt);
  }

  /** The usage of one agent since a time, with the oldest first. */
  listAgentUse(agent: string, since: string): AgentUseRecord[] {
    return this.mapUse(this.db.prepare("SELECT * FROM agent_use WHERE agent = ? AND ended_at >= ? ORDER BY ended_at").all(agent, since));
  }

  listAgentUseForJob(jobId: string): AgentUseRecord[] {
    return this.mapUse(this.db.prepare("SELECT * FROM agent_use WHERE job_id = ? ORDER BY ended_at, rowid").all(jobId));
  }

  private mapUse(rows: unknown[]): AgentUseRecord[] {
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      runId: String(r.run_id),
      jobId: String(r.job_id),
      agent: String(r.agent),
      tokens: Number(r.tokens),
      costUsd: Number(r.cost_usd),
      stopped: r.stopped ? (String(r.stopped) as AgentUseRecord["stopped"]) : undefined,
      endedAt: String(r.ended_at),
    }));
  }

  listAgentNames(): string[] {
    return (this.db.prepare("SELECT name FROM agents ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  }

  getAgent(name: string): AgentRecord {
    const row = this.db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as Record<string, unknown> | undefined;
    return {
      limitedUntil: row?.limited_until ? String(row.limited_until) : undefined,
      needsAccess: Boolean(row?.needs_access),
      allowance: JSON.parse(String(row?.allowance_json ?? "{}")),
      enabled: row?.enabled !== 0,
      place: row?.place == null ? undefined : Number(row.place),
    };
  }

  updateAgent(name: string, patch: Partial<AgentRecord>): void {
    queueMicrotask(() => this.events.emit("change"));
    const merged = { ...this.getAgent(name), ...patch };
    this.db
      .prepare("INSERT OR REPLACE INTO agents (name, limited_until, needs_access, allowance_json, enabled, place) VALUES (?, ?, ?, ?, ?, ?)")
      .run(name, merged.limitedUntil ?? null, merged.needsAccess ? 1 : 0, JSON.stringify(merged.allowance), merged.enabled ? 1 : 0, merged.place ?? null);
  }

  // ---- Tasks ----

  insertTasks(tasks: TaskNode[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO tasks (
        id, job_id, title, instructions, depends_on_json, capability_id,
        runtime, model, connector_scopes_json, risk_level, verifiers_json,
        pre_checkpoint_id, post_checkpoint_id, attempts, max_attempts,
        rollback_on_retry, status, output_summary, error, spent_usd,
        started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of tasks) {
      stmt.run(
        t.id,
        t.jobId,
        t.title,
        t.instructions,
        JSON.stringify(t.dependsOn),
        t.capabilityId,
        t.runtime,
        t.model ?? null,
        JSON.stringify(t.connectorScopes),
        t.riskLevel,
        JSON.stringify(t.verifiers),
        t.preCheckpointId ?? null,
        t.postCheckpointId ?? null,
        t.attempts,
        t.maxAttempts,
        t.rollbackOnRetry ? 1 : 0,
        t.status,
        t.outputSummary ?? null,
        t.error ?? null,
        t.spentUsd,
        t.startedAt ?? null,
        t.completedAt ?? null,
      );
    }
  }

  updateTask(id: string, patch: Partial<TaskNode>): void {
    queueMicrotask(() => this.events.emit("change"));
    const existing = this.getTask(id);
    if (!existing) return;
    const m: TaskNode = { ...existing, ...patch };
    this.db
      .prepare(
        `UPDATE tasks SET
          pre_checkpoint_id = ?, post_checkpoint_id = ?, attempts = ?,
          status = ?, output_summary = ?, error = ?, spent_usd = ?,
          started_at = ?, completed_at = ?
        WHERE id = ?`,
      )
      .run(
        m.preCheckpointId ?? null,
        m.postCheckpointId ?? null,
        m.attempts,
        m.status,
        m.outputSummary ?? null,
        m.error ?? null,
        m.spentUsd,
        m.startedAt ?? null,
        m.completedAt ?? null,
        id,
      );
  }

  getTask(id: string): TaskNode | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  deleteTasksForJob(jobId: string): void {
    this.db.prepare("DELETE FROM tasks WHERE job_id = ?").run(jobId);
  }

  listTasksForJob(jobId: string): TaskNode[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE job_id = ? ORDER BY rowid ASC")
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  private mapTask(row: Record<string, unknown>): TaskNode {
    return {
      id: String(row.id),
      jobId: String(row.job_id),
      title: String(row.title),
      instructions: String(row.instructions),
      dependsOn: JSON.parse(String(row.depends_on_json)),
      capabilityId: String(row.capability_id),
      runtime: String(row.runtime) as TaskNode["runtime"],
      model: row.model ? String(row.model) : undefined,
      connectorScopes: JSON.parse(String(row.connector_scopes_json)),
      riskLevel: String(row.risk_level) as TaskNode["riskLevel"],
      verifiers: JSON.parse(String(row.verifiers_json)),
      preCheckpointId: row.pre_checkpoint_id ? String(row.pre_checkpoint_id) : undefined,
      postCheckpointId: row.post_checkpoint_id ? String(row.post_checkpoint_id) : undefined,
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? 2),
      rollbackOnRetry: Boolean(row.rollback_on_retry),
      status: String(row.status) as TaskNode["status"],
      outputSummary: row.output_summary ? String(row.output_summary) : undefined,
      error: row.error ? String(row.error) : undefined,
      spentUsd: Number(row.spent_usd ?? 0),
      startedAt: row.started_at ? String(row.started_at) : undefined,
      completedAt: row.completed_at ? String(row.completed_at) : undefined,
    };
  }

  // ---- Artifacts ----

  insertArtifact(a: Artifact): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifacts (id, job_id, task_id, kind, name, path_or_uri, content_preview, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.jobId,
        a.taskId,
        a.kind,
        a.name,
        a.pathOrUri,
        a.contentPreview ?? null,
        a.summary,
        a.createdAt,
      );
  }

  listArtifactsForJob(jobId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE job_id = ? ORDER BY created_at ASC")
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      taskId: String(r.task_id),
      kind: String(r.kind) as Artifact["kind"],
      name: String(r.name),
      pathOrUri: String(r.path_or_uri),
      contentPreview: r.content_preview ? String(r.content_preview) : undefined,
      summary: String(r.summary),
      createdAt: String(r.created_at),
    }));
  }

  // ---- Staged Actions ----

  insertStagedAction(action: StagedAction): void {
    this.db
      .prepare(
        `INSERT INTO staged_actions (
          id, job_id, task_id, title, description, connector, method, endpoint,
          payload_json, status, execution_result, created_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        action.id,
        action.jobId,
        action.taskId,
        action.title,
        action.description,
        action.connector,
        action.method,
        action.endpoint,
        JSON.stringify(action.payloadPreview),
        action.status,
        action.executionResult ?? null,
        action.createdAt,
        action.decidedAt ?? null,
      );
  }

  /** Takes an action that waits for approval. Returns false when another request took it first. */
  claimStagedAction(id: string): boolean {
    const res = this.db.prepare("UPDATE staged_actions SET status = 'EXECUTING' WHERE id = ? AND status = 'PENDING_APPROVAL'").run(id);
    return Number(res.changes) === 1;
  }

  /** After a restart, no one knows if these actions reached their target. */
  failInterruptedActions(): void {
    this.db
      .prepare("UPDATE staged_actions SET status = 'FAILED', execution_result = ? WHERE status = 'EXECUTING'")
      .run("Nightshift stopped during this action. Look at the target before you try again.");
  }

  updateStagedAction(
    id: string,
    status: StagedAction["status"],
    executionResult?: string,
  ): StagedAction | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE staged_actions SET status = ?, execution_result = ?, decided_at = ? WHERE id = ?")
      .run(status, executionResult ?? null, now, id);
    return this.getStagedAction(id);
  }

  getStagedAction(id: string): StagedAction | null {
    const row = this.db.prepare("SELECT * FROM staged_actions WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapStagedAction(row) : null;
  }

  listStagedActions(jobId?: string): StagedAction[] {
    const rows = (
      jobId
        ? this.db.prepare("SELECT * FROM staged_actions WHERE job_id = ? ORDER BY created_at DESC").all(jobId)
        : this.db.prepare("SELECT * FROM staged_actions ORDER BY created_at DESC LIMIT 100").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStagedAction(r));
  }

  private mapStagedAction(r: Record<string, unknown>): StagedAction {
    return {
      id: String(r.id),
      jobId: String(r.job_id),
      taskId: String(r.task_id),
      title: String(r.title),
      description: String(r.description),
      connector: String(r.connector),
      method: String(r.method) as StagedAction["method"],
      endpoint: String(r.endpoint),
      payloadPreview: JSON.parse(String(r.payload_json)),
      status: String(r.status) as StagedAction["status"],
      executionResult: r.execution_result ? String(r.execution_result) : undefined,
      createdAt: String(r.created_at),
      decidedAt: r.decided_at ? String(r.decided_at) : undefined,
    };
  }

  // ---- Verifications ----

  insertVerification(report: VerificationReport): void {
    this.db
      .prepare(
        `INSERT INTO verifications (id, job_id, task_id, attempt, passed, deterministic_json, critic_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.jobId,
        report.taskId,
        report.attempt,
        report.passed ? 1 : 0,
        JSON.stringify(report.deterministicChecks),
        report.criticReview ? JSON.stringify(report.criticReview) : null,
        report.createdAt,
      );
  }

  listVerificationsForJob(jobId: string): VerificationReport[] {
    const rows = this.db
      .prepare("SELECT * FROM verifications WHERE job_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      taskId: String(r.task_id),
      attempt: Number(r.attempt),
      passed: Boolean(r.passed),
      deterministicChecks: JSON.parse(String(r.deterministic_json)),
      criticReview: r.critic_json ? JSON.parse(String(r.critic_json)) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  // ---- Shared Memory (FTS5, Scoped Across Agents & Shifts) ----

  insertMemory(mem: MemoryRecord): void {
    queueMicrotask(() => this.events.emit("change"));
    const scope = mem.scope ?? "workspace";
    const category = mem.category ?? "general";
    const confidence = mem.confidence ?? 0.8;
    const updatedAt = mem.updatedAt ?? mem.createdAt;
    this.db
      .prepare(
        `INSERT INTO memories (
          id, namespace, title, content, source_job_id, tags_json, created_at,
          scope, workspace, category, source_agent, confidence, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mem.id,
        mem.namespace,
        mem.title,
        mem.content,
        mem.sourceJobId,
        JSON.stringify(mem.tags),
        mem.createdAt,
        scope,
        mem.workspace ?? null,
        category,
        mem.sourceAgent ?? null,
        confidence,
        updatedAt,
      );
    this.db
      .prepare(`INSERT INTO memories_fts (memory_id, namespace, title, content, tags) VALUES (?, ?, ?, ?, ?)`)
      .run(mem.id, mem.namespace, mem.title, mem.content, [...mem.tags, scope, category, mem.workspace ?? ""].filter(Boolean).join(" "));
  }

  getMemory(id: string): MemoryRecord | null {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMemory(row) : null;
  }

  updateMemory(id: string, patch: Partial<MemoryRecord>): MemoryRecord | null {
    const existing = this.getMemory(id);
    if (!existing) return null;
    queueMicrotask(() => this.events.emit("change"));
    const merged: MemoryRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE memories SET
          title = ?, content = ?, scope = ?, workspace = ?, category = ?,
          tags_json = ?, confidence = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        merged.title,
        merged.content,
        merged.scope,
        merged.workspace ?? null,
        merged.category,
        JSON.stringify(merged.tags),
        merged.confidence,
        merged.updatedAt ?? merged.createdAt,
        id,
      );
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    this.db
      .prepare(`INSERT INTO memories_fts (memory_id, namespace, title, content, tags) VALUES (?, ?, ?, ?, ?)`)
      .run(
        id,
        merged.namespace,
        merged.title,
        merged.content,
        [...merged.tags, merged.scope, merged.category, merged.workspace ?? ""].filter(Boolean).join(" "),
      );
    return this.getMemory(id);
  }

  deleteMemory(id: string): boolean {
    const res = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    if (Number(res.changes) > 0) queueMicrotask(() => this.events.emit("change"));
    return Number(res.changes) > 0;
  }

  searchMemories(query: string, limit = 8, options?: { workspace?: string; scope?: MemoryRecord["scope"] }): MemoryRecord[] {
    const cleanTerms = query
      .replace(/[^a-zA-Z0-9\s_-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2)
      .slice(0, 8);

    const filterRows = (items: MemoryRecord[]) =>
      items
        .filter((m) => {
          if (options?.scope && m.scope !== options.scope) return false;
          if (options?.workspace) {
            if (m.scope === "user") return true;
            if (!m.workspace) return true;
            return m.workspace === options.workspace || m.workspace.endsWith(`/${options.workspace}`) || options.workspace.endsWith(`/${m.workspace}`);
          }
          return true;
        })
        .slice(0, limit);

    if (cleanTerms.length === 0) {
      return filterRows(this.listMemories(Math.max(limit * 3, 30)));
    }

    const ftsQuery = cleanTerms.map((t) => `"${t}"*`).join(" OR ");
    try {
      const rows = this.db
        .prepare(
          `SELECT m.* FROM memories m
           JOIN memories_fts f ON m.id = f.memory_id
           WHERE memories_fts MATCH ?
           ORDER BY bm25(memories_fts)
           LIMIT ?`,
        )
        .all(ftsQuery, Math.max(limit * 3, 24)) as Array<Record<string, unknown>>;
      const matched = filterRows(rows.map((r) => this.mapMemory(r)));
      if (matched.length > 0) return matched;
    } catch {
      // Fallback to recent memories if query syntax is unusual
    }
    return filterRows(this.listMemories(Math.max(limit * 3, 30)));
  }

  listMemories(limit = 50, options?: { workspace?: string; scope?: MemoryRecord["scope"] }): MemoryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM memories ORDER BY COALESCE(updated_at, created_at) DESC, rowid DESC LIMIT ?")
      .all(Math.max(limit * 2, 100)) as Array<Record<string, unknown>>;
    return rows
      .map((r) => this.mapMemory(r))
      .filter((m) => {
        if (options?.scope && m.scope !== options.scope) return false;
        if (options?.workspace) {
          if (m.scope === "user") return true;
          if (!m.workspace) return true;
          return m.workspace === options.workspace || m.workspace.endsWith(`/${options.workspace}`) || options.workspace.endsWith(`/${m.workspace}`);
        }
        return true;
      })
      .slice(0, limit);
  }

  private mapMemory(r: Record<string, unknown>): MemoryRecord {
    return {
      id: String(r.id),
      namespace: String(r.namespace),
      title: String(r.title),
      content: String(r.content),
      sourceJobId: String(r.source_job_id),
      tags: JSON.parse(String(r.tags_json)),
      scope: (r.scope ? String(r.scope) : "workspace") as MemoryRecord["scope"],
      workspace: r.workspace ? String(r.workspace) : undefined,
      category: (r.category ? String(r.category) : "general") as MemoryRecord["category"],
      sourceAgent: r.source_agent ? String(r.source_agent) : undefined,
      confidence: Number(r.confidence ?? 0.8),
      createdAt: String(r.created_at),
      updatedAt: r.updated_at ? String(r.updated_at) : undefined,
    };
  }

  // ---- Events & Live Stream ----

  appendEvent(event: Omit<JobEvent, "id" | "createdAt">): JobEvent {
    const createdAt = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO job_events (job_id, task_id, level, type, message, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.jobId,
        event.taskId ?? null,
        event.level,
        event.type,
        event.message,
        event.meta ? JSON.stringify(event.meta) : null,
        createdAt,
      );
    const full: JobEvent = {
      ...event,
      id: Number(res.lastInsertRowid),
      createdAt,
    };
    this.events.emit("change");
    this.events.emit(`job:${event.jobId}`, full);
    return full;
  }

  countEvents(jobId: string, type: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM job_events WHERE job_id = ? AND type = ?").get(jobId, type) as { n: number }).n);
  }

  /** All agents that worked on the code of a job. An agent that made a plan or a review did not change the code. */
  listAuthors(jobId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(meta_json, '$.agent') AS agent FROM job_events
         WHERE job_id = ? AND type IN ('agent.activity', 'agent.says', 'agent.worked')
           AND json_extract(meta_json, '$.agent') IS NOT NULL AND json_extract(meta_json, '$.reviews') IS NULL
           AND id > COALESCE((SELECT MAX(id) FROM job_events WHERE job_id = ? AND type LIKE 'plan.%'), 0)`,
      )
      .all(jobId, jobId) as Array<{ agent: string }>;
    return rows.map((r) => r.agent);
  }

  /** The newest events of a job, oldest first. */
  listEventsForJob(jobId: string, limit = 200): JobEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM (SELECT * FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC")
      .all(jobId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      taskId: r.task_id ? String(r.task_id) : undefined,
      level: String(r.level) as JobEvent["level"],
      type: String(r.type),
      message: String(r.message),
      meta: r.meta_json ? JSON.parse(String(r.meta_json)) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  // ---- Schedules ----

  insertSchedule(s: ScheduledJob): void {
    this.db
      .prepare(
        `INSERT INTO schedules (id, name, cron_expr, job_template_json, enabled, last_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.name,
        s.cronExpr,
        JSON.stringify(s.jobTemplate),
        s.enabled ? 1 : 0,
        s.lastRunAt ?? null,
        s.createdAt,
      );
  }

  listSchedules(): ScheduledJob[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      cronExpr: String(r.cron_expr),
      jobTemplate: JSON.parse(String(r.job_template_json)),
      enabled: Boolean(r.enabled),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  markScheduleRan(id: string, iso: string): void {
    this.db.prepare("UPDATE schedules SET last_run_at = ? WHERE id = ?").run(iso, id);
  }

  // ---- Active Local Runner Runs ----

  saveActiveRun(id: string, jobId: string, runnerId?: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO active_runs (id, job_id, runner_id, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(id, jobId, runnerId ?? null, new Date().toISOString());
  }

  /** The job of a run that started before the last restart. */
  activeRunJob(id: string): string | undefined {
    return (this.db.prepare("SELECT job_id FROM active_runs WHERE id = ?").get(id) as { job_id: string } | undefined)?.job_id;
  }

  /** The runs that did not end before the last restart. */
  listActiveRuns(): Array<{ id: string; jobId: string; runnerId: string }> {
    return this.db
      .prepare(
        `SELECT r.id, r.job_id AS jobId, r.runner_id AS runnerId FROM active_runs r JOIN jobs j ON j.id = r.job_id
         WHERE r.runner_id IS NOT NULL AND j.status IN ('QUEUED', 'PLANNING', 'RUNNING', 'VERIFYING')`,
      )
      .all()
      .map((r) => ({ ...r })) as Array<{ id: string; jobId: string; runnerId: string }>;
  }

  takeActiveRun(id: string): string | null {
    const row = this.db.prepare("SELECT job_id FROM active_runs WHERE id = ?").get(id) as
      | { job_id: string }
      | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM active_runs WHERE id = ?").run(id);
    return row.job_id;
  }

  deleteActiveRun(id: string): void {
    this.db.prepare("DELETE FROM active_runs WHERE id = ?").run(id);
  }

  deleteActiveRunsForJob(jobId: string): void {
    this.db.prepare("DELETE FROM active_runs WHERE job_id = ?").run(jobId);
  }

  // ---- Job Feedback (Multi-Night Revision History) ----

  insertJobFeedback(feedback: JobFeedback): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare(
        `INSERT INTO job_feedback (id, job_id, revision, decision, comment, added_criteria_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        feedback.id,
        feedback.jobId,
        feedback.revision,
        feedback.decision,
        feedback.comment,
        JSON.stringify(feedback.addedCriteria),
        feedback.createdAt,
      );
  }

  listJobFeedback(jobId: string): JobFeedback[] {
    const rows = this.db
      .prepare("SELECT * FROM job_feedback WHERE job_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      revision: Number(r.revision),
      decision: String(r.decision) as JobFeedback["decision"],
      comment: String(r.comment ?? ""),
      addedCriteria: JSON.parse(String(r.added_criteria_json ?? "[]")),
      createdAt: String(r.created_at),
    }));
  }

  // ---- Workspaces & Triage ----

  upsertWorkspace(ws: Workspace): Workspace {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare(
        `INSERT INTO workspaces (id, provider, slug, repository_name, policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, slug) DO UPDATE SET
           repository_name = excluded.repository_name,
           policy_json = excluded.policy_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        ws.id,
        ws.provider,
        ws.slug,
        ws.repositoryName ?? null,
        JSON.stringify(ws.policy),
        ws.createdAt,
        ws.updatedAt,
      );
    return this.getWorkspaceBySlug(ws.provider, ws.slug)!;
  }

  getWorkspaceBySlug(provider: Workspace["provider"], slug: string): Workspace | null {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE provider = ? AND slug = ?")
      .get(provider, slug) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  deleteWorkspace(id: string): boolean {
    const deleted = this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id).changes > 0;
    if (deleted) queueMicrotask(() => this.events.emit("change"));
    return deleted;
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .prepare("SELECT * FROM workspaces ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkspace(r));
  }

  private mapWorkspace(row: Record<string, unknown>): Workspace {
    return {
      id: String(row.id),
      provider: String(row.provider) as Workspace["provider"],
      slug: String(row.slug),
      repositoryName: row.repository_name ? String(row.repository_name) : undefined,
      policy: JSON.parse(String(row.policy_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  saveTriageSession(session: TriageSession): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare(
        `INSERT OR REPLACE INTO triage_sessions (id, workspace_id, status, session_json, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.workspaceId,
        session.status,
        JSON.stringify(session),
        session.createdAt,
        session.resolvedAt ?? null,
      );
  }

  getTriageSession(id: string): TriageSession | null {
    const row = this.db.prepare("SELECT session_json FROM triage_sessions WHERE id = ?").get(id) as
      | { session_json: string }
      | undefined;
    return row ? (JSON.parse(row.session_json) as TriageSession) : null;
  }

  listTriageSessions(limit = 20): TriageSession[] {
    const rows = this.db
      .prepare("SELECT session_json FROM triage_sessions ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ session_json: string }>;
    return rows.map((r) => JSON.parse(r.session_json) as TriageSession);
  }

  getDiscoveryCache(workspaceId: string, externalId: string): CachedDiscoveryRecord | null {
    const row = this.db
      .prepare("SELECT * FROM discovery_cache WHERE workspace_id = ? AND external_id = ?")
      .get(workspaceId, externalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workspaceId: String(row.workspace_id),
      externalId: String(row.external_id),
      fingerprint: String(row.fingerprint),
      candidate: JSON.parse(String(row.candidate_json)),
      disposition: String(row.disposition) as TriageCandidate["disposition"],
      updatedAt: String(row.updated_at),
    };
  }

  upsertDiscoveryCache(rec: CachedDiscoveryRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO discovery_cache (workspace_id, external_id, fingerprint, candidate_json, disposition, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.workspaceId,
        rec.externalId,
        rec.fingerprint,
        JSON.stringify(rec.candidate),
        rec.disposition,
        rec.updatedAt,
      );
  }

  // ---- Settings & Deterministic Resource Governance ----

  getReservePolicy(): ReservePolicy {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = 'reserve_policy'").get() as
      | { value_json: string }
      | undefined;
    if (!row) {
      return {
        daytimeReservePct: DEFAULT_DAYTIME_RESERVE_PCT,
        gracefulHeadroomPct: DEFAULT_CHECKPOINT_HEADROOM_PCT,
      };
    }
    const parsed = JSON.parse(row.value_json) as Partial<ReservePolicy>;
    return {
      daytimeReservePct: parsed.daytimeReservePct ?? DEFAULT_DAYTIME_RESERVE_PCT,
      gracefulHeadroomPct: parsed.gracefulHeadroomPct ?? DEFAULT_CHECKPOINT_HEADROOM_PCT,
      morningCutoff: parsed.morningCutoff,
      timezoneOffsetMin: parsed.timezoneOffsetMin,
      maxShiftCostUsd: parsed.maxShiftCostUsd,
      agentReview: parsed.agentReview,
    };
  }

  /** The rules of the user for the agents. The project "" is for all projects. */
  getRules(project = ""): string {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(`rules:${project}`) as { value_json: string } | undefined;
    return row ? String(JSON.parse(row.value_json)) : "";
  }

  saveRules(project: string, text: string): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(`rules:${project}`, JSON.stringify(text));
  }

  /** Set while the user stopped all work. `jobs` are the tasks that the stop paused. */
  getStop(): { at: string; jobs: string[] } | undefined {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = 'stop_all'").get() as { value_json: string } | undefined;
    return row && (JSON.parse(row.value_json) as { at: string; jobs: string[] });
  }

  saveStop(stop: { at: string; jobs: string[] } | undefined): void {
    queueMicrotask(() => this.events.emit("change"));
    if (stop) this.db.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES ('stop_all', ?)").run(JSON.stringify(stop));
    else this.db.prepare("DELETE FROM settings WHERE key = 'stop_all'").run();
  }

  saveReservePolicy(policy: ReservePolicy): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES ('reserve_policy', ?)")
      .run(JSON.stringify(policy));
  }

  getProviderReserve(provider: string): Partial<ReservePolicy> {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(`provider_reserve:${provider}`) as
      | { value_json: string }
      | undefined;
    return row ? (JSON.parse(row.value_json) as Partial<ReservePolicy>) : {};
  }

  saveProviderReserve(provider: string, policy: Partial<ReservePolicy>): void {
    queueMicrotask(() => this.events.emit("change"));
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)")
      .run(`provider_reserve:${provider}`, JSON.stringify(policy));
  }

  insertReservation(r: ResourceReservation): void {
    this.db
      .prepare(
        `INSERT INTO resource_reservations (id, job_id, agent, phase, estimated_tokens, estimated_cost_usd, status, created_at, released_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.jobId,
        r.agent,
        r.phase,
        r.estimatedTokens,
        r.estimatedCostUsd,
        r.status,
        r.createdAt,
        r.releasedAt ?? null,
      );
  }

  listActiveReservations(agent?: string): ResourceReservation[] {
    const rows = (agent
      ? this.db
          .prepare("SELECT * FROM resource_reservations WHERE status = 'ACTIVE' AND agent = ? ORDER BY created_at ASC")
          .all(agent)
      : this.db
          .prepare("SELECT * FROM resource_reservations WHERE status = 'ACTIVE' ORDER BY created_at ASC")
          .all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      agent: String(r.agent),
      phase: String(r.phase) as ResourceReservation["phase"],
      estimatedTokens: Number(r.estimated_tokens),
      estimatedCostUsd: Number(r.estimated_cost_usd),
      source: "estimated",
      status: String(r.status) as ResourceReservation["status"],
      createdAt: String(r.created_at),
      releasedAt: r.released_at ? String(r.released_at) : undefined,
    }));
  }

  releaseReservation(id: string, status: "RECONCILED" | "RELEASED" = "RELEASED"): void {
    this.db
      .prepare("UPDATE resource_reservations SET status = ?, released_at = ? WHERE id = ? AND status = 'ACTIVE'")
      .run(status, new Date().toISOString(), id);
  }

  releaseReservationsForJob(jobId: string, status: "RECONCILED" | "RELEASED" = "RELEASED"): void {
    this.db
      .prepare("UPDATE resource_reservations SET status = ?, released_at = ? WHERE job_id = ? AND status = 'ACTIVE'")
      .run(status, new Date().toISOString(), jobId);
  }

  recordPhaseUsage(u: PhaseUsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO resource_usage (id, job_id, agent, provider, phase, tokens, cost_usd, source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.id,
        u.jobId ?? null,
        u.agent ?? null,
        u.provider,
        u.phase,
        u.tokens,
        u.costUsd,
        u.source,
        u.recordedAt,
      );
  }

  listPhaseUsage(sinceIso: string, provider?: string): PhaseUsageRecord[] {
    const rows = (provider
      ? this.db
          .prepare("SELECT * FROM resource_usage WHERE recorded_at >= ? AND provider = ? ORDER BY recorded_at ASC")
          .all(sinceIso, provider)
      : this.db
          .prepare("SELECT * FROM resource_usage WHERE recorded_at >= ? ORDER BY recorded_at ASC")
          .all(sinceIso)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: r.job_id ? String(r.job_id) : undefined,
      agent: r.agent ? String(r.agent) : undefined,
      provider: String(r.provider),
      phase: String(r.phase) as AccountingPhase,
      tokens: Number(r.tokens),
      costUsd: Number(r.cost_usd),
      source: String(r.source) as UsageSource,
      recordedAt: String(r.recorded_at),
    }));
  }
}
