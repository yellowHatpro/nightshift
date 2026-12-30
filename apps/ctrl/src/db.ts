import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentUse,
  Artifact,
  Job,
  JobEvent,
  MemoryRecord,
  ScheduledJob,
  StagedAction,
  TaskNode,
  VerificationReport,
} from "@nightshift/core";

export interface AgentUseRecord extends Omit<AgentUse, "resetsAt"> {
  runId: string;
  jobId: string;
  endedAt: string;
}

interface AgentRecord {
  /** The plan of the agent is at its limit until this time. */
  limitedUntil?: string;
  needsAccess: boolean;
  allowance: { fiveHours?: number; week?: number };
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
    };
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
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
          created_at, started_at, completed_at, priority, source, choices_json, queued_at, repository_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          status = ?, spent_usd = ?, summary = ?, error = ?,
          started_at = ?, completed_at = ?, priority = ?, choices_json = ?, queued_at = ?, place_json = ?,
          changes_json = ?,
          agent = ?, pull_request_json = ?
        WHERE id = ?`,
      )
      .run(
        merged.status,
        merged.spentUsd,
        merged.summary ?? null,
        merged.error ?? null,
        merged.startedAt ?? null,
        merged.completedAt ?? null,
        merged.priority,
        JSON.stringify(merged.choices),
        merged.queuedAt ?? null,
        merged.place ? JSON.stringify(merged.place) : null,
        merged.changes ? JSON.stringify(merged.changes) : null,
        merged.agent ?? null,
        merged.pullRequest ? JSON.stringify(merged.pullRequest) : null,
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
    };
  }

  updateAgent(name: string, patch: Partial<AgentRecord>): void {
    queueMicrotask(() => this.events.emit("change"));
    const merged = { ...this.getAgent(name), ...patch };
    this.db
      .prepare("INSERT OR REPLACE INTO agents (name, limited_until, needs_access, allowance_json) VALUES (?, ?, ?, ?)")
      .run(name, merged.limitedUntil ?? null, merged.needsAccess ? 1 : 0, JSON.stringify(merged.allowance));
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
      .prepare("SELECT * FROM verifications WHERE job_id = ? ORDER BY created_at ASC")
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

  // ---- Shared Memory (FTS5) ----

  insertMemory(mem: MemoryRecord): void {
    this.db
      .prepare(
        `INSERT INTO memories (id, namespace, title, content, source_job_id, tags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mem.id,
        mem.namespace,
        mem.title,
        mem.content,
        mem.sourceJobId,
        JSON.stringify(mem.tags),
        mem.createdAt,
      );
    this.db
      .prepare(`INSERT INTO memories_fts (memory_id, namespace, title, content, tags) VALUES (?, ?, ?, ?, ?)`)
      .run(mem.id, mem.namespace, mem.title, mem.content, mem.tags.join(" "));
  }

  searchMemories(query: string, limit = 8): MemoryRecord[] {
    const cleanTerms = query
      .replace(/[^a-zA-Z0-9\s_-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2)
      .slice(0, 8);

    if (cleanTerms.length === 0) {
      return this.listMemories(limit);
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
        .all(ftsQuery, limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) return rows.map((r) => this.mapMemory(r));
    } catch {
      // Fallback to recent memories if query syntax is unusual
    }
    return this.listMemories(limit);
  }

  listMemories(limit = 30): MemoryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM memories ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemory(r));
  }

  private mapMemory(r: Record<string, unknown>): MemoryRecord {
    return {
      id: String(r.id),
      namespace: String(r.namespace),
      title: String(r.title),
      content: String(r.content),
      sourceJobId: String(r.source_job_id),
      tags: JSON.parse(String(r.tags_json)),
      createdAt: String(r.created_at),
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

  listEventsForJob(jobId: string, limit = 200): JobEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM job_events WHERE job_id = ? ORDER BY id ASC LIMIT ?")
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
}
