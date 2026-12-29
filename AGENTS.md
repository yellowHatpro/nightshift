# AGENTS.md — Nightshift Architecture & Engineering Rules

This document is the canonical guide for AI coding agents and human contributors working in the **Nightshift** repository.

## 1. Product Premise

**Nightshift** is a general-purpose autonomous execution platform built on **Fly.io Sprites**.
- The fundamental abstraction is a **Job**, not a conversation.
- Users delegate work naturally from **Claude Code, Codex, Antigravity (AGY)** (via MCP or Skill), the **CLI**, webhooks/cron, or the Web UI, and return later to a **Morning Briefing** of verified deliverables, receipts, and 1-click approvals.
- The Web UI is a **Kanban Job Tracker & Morning Briefing dashboard**, never a chat box.

---

## 2. Two-Sprite Trust Architecture (Non-Negotiable)

Nightshift enforces a strict security boundary across two Fly.io Sprites (plus local 1:1 parity):

```text
  Claude / Codex / AGY (MCP / Skill) · CLI · Web Kanban UI · Cron / Webhooks
                                   │
                                   ▼
  ┌───────────────────── nightshift-ctrl (Trusted Sprite) ─────────────────────┐
  │ Hono API + SSE · SQLite (WAL + FTS5) · DAG Planner · Scheduler · Verifier  │
  │ Holds Sprites Connector grants · Keeps awake via /.sprite/api.sock Tasks   │
  │ NEVER executes untrusted repo code or arbitrary shell commands             │
  └──────────┬──────────────────┬──────────────────┬───────────────────────────┘
             │ Gateway          │ Gateway          │ HTTPS + X-Nightshift-Key
             ▼                  ▼                  ▼
      OpenRouter / GitHub / Slack / Search    ┌─ nightshift-worker (Untrusted) ─┐
      (Keys stay in Fly control plane;        │ ZERO Connector grants           │
       deny-by-default endpoint policies)     │ Strict egress deny-all policy   │
                                              │ Isolated /work/jobs/<id>        │
                                              │ Sub-second checkpoints/restore  │
                                              └─────────────────────────────────┘
```

### Verified Fly.io Sprites Platform Constraints
1. **Connector grants are Sprite-wide, not per-process** (and `/.sprite/api.sock` is world-writable). Untrusted code execution **must** stay on `nightshift-worker` with zero connector grants.
2. **The Connectors Gateway blocks Custom API connectors targeting `api.sprites.dev`** (`403 blocked`). Control plane communicates with `nightshift-worker` over the worker's `.sprites.app` URL authenticated via `X-Nightshift-Key` (wakes worker in ~0.3s even with egress denied), and the worker runs `/.sprite/bin/sprite-env checkpoints create/restore` locally. No Fly org API token lives on any Sprite.
3. **Sprites auto-sleep after ~30s idle.** `nightshift-ctrl` holds an explicit Sprites Task lease (`POST /v1/tasks` on `/.sprite/api.sock`, implemented in `apps/ctrl/src/sprite-task.ts`) while a Job DAG is active, and deletes it in `finally` so compute returns to `$0` when idle.

---

## 3. Repository Layout

| Path | Package / Purpose | Key Constraint |
| :--- | :--- | :--- |
| `packages/core/` | `@nightshift/core` — Zod schemas (`Job`, `TaskNode`, `Capability`, `Artifact`, `StagedAction`, `VerificationReport`, `MemoryRecord`) + DAG validation & endpoint policy engine | Single source of truth for all domain types |
| `apps/worker/` | `@nightshift/worker` — Untrusted execution & checkpoint HTTP daemon | **Zero external npm dependencies** (Node 22+ stdlib only) |
| `apps/ctrl/` | `@nightshift/ctrl` — Control plane API, SQLite WAL+FTS5 DB, Planner, Scheduler, Multi-Runtime Executor, Verifier, Policy/Briefing, Connectors | Uses built-in `node:sqlite` (zero native C++ addons) |
| `apps/mcp/` | `@nightshift/mcp` — Stdio JSON-RPC 2.0 MCP server for Claude Code, Codex, and Antigravity | **Zero external npm dependencies** |
| `apps/cli/` | `@nightshift/cli` — `nightshift` terminal CLI (`run`, `board`, `briefing`, `status`, `approve`, `reject`, `drill`, `setup-mcp`) | **Zero external npm dependencies** |
| `apps/web/` | `@nightshift/web` — React + Vite Kanban Board, Morning Briefing, Delegate Composer, Mission Control UI | Built to `apps/web/dist` and served by `apps/ctrl` |
| `capabilities/` | Declarative JSON Capability Packs (`software-engineer`, `web-researcher`, `technical-analyst`, `content-writer`) | New domains live here, not in hardcoded orchestrator branches |
| `skills/nightshift/` | Portable `SKILL.md` for natural-language delegation from Claude Code / Codex / AGY | Mirrors MCP tool semantics |
| `scripts/` | `dev-local.sh`, `build-worker-baseline.sh`, `deploy-ctrl.sh` | Reproducible local & Fly.io Sprite operations |
| `tests/` | Unit & end-to-end tests (`node --test`) covering DAG, policy, 3 workflows, checkpoint rollback, MCP stdio, and CLI | Must pass 100% before committing |

---

## 4. Core Engineering & Architectural Rules

1. **Preserve Engine Generality:**
   - Do **not** hardcode vertical workflow state machines in `apps/ctrl/src/scheduler.ts` or `apps/ctrl/src/api.ts`.
   - New domains and integrations must be expressed as declarative `capabilities/*.json` packs, `ConnectorGrant` policies, and `VerifierSpec` checks.
2. **Stage-Don't-Commit External Side Effects:**
   - Irreversible external mutations (merging PRs, publishing posts, posting to Slack, modifying production systems) must default to `StagedAction` proposals surfaced in the Morning Briefing for explicit human approval.
   - Re-evaluate `ConnectorGateway.checkPolicy()` both during execution and at approval/commit time. Block rules always take precedence over allow rules (`isEndpointAllowed` in `packages/core/src/dag.ts`).
3. **Never Leak Secrets Into the Worker:**
   - Never pass provider keys (`OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `SLACK_BOT_TOKEN`, `FLY_API_TOKEN`, etc.) into `apps/worker` or loosen `sanitizedEnv()` in `apps/worker/src/cli-runner.ts`.
   - Never bypass `WorkspaceManager.resolveSafePath()` when reading/writing job workspace files.
4. **Bounded DAGs & Transactional Checkpoints:**
   - Every generated `ExecutionPlan` must pass `ExecutionPlanSchema` and `validatePlanDag()` (acyclic, bounded by `constraints.maxTasks`).
   - Every non-read-only task must capture a pre-task checkpoint before execution and roll back cleanly on verification failure when `rollbackOnRetry` is enabled.
5. **Evidence-Backed Verification First:**
   - Deterministic verifiers (`shell_exit_zero`, `file_exists`, `http_urls_ok`, `text_constraints`, `json_valid`) always gate before any LLM Critic review. Never rely solely on worker self-evaluation.
6. **Keep Deployments Portable & Zero-Native-Compile:**
   - Target **Node.js 22+** (matching Fly.io Sprites' preinstalled Node 22 runtime) using built-in `node:sqlite`.
   - Keep `apps/worker`, `apps/cli`, and `apps/mcp` dependency-free so `tar`-based Sprite deploys need no native builds.
7. **Local-Safe Testing:**
   - Automated tests must never invoke a developer's personal `claude`/`codex`/`gemini` CLI subscriptions unless `NIGHTSHIFT_ENABLE_CLI_RUNTIMES=true` or running inside a Sprite.
   - Keep offline deterministic execution working so `npm test` passes reliably without external API keys.

---

## 5. Standard Commands & Git Hygiene

```bash
npm install                 # Install workspace dependencies
npm run build               # Build all 6 workspaces (core, worker, ctrl, cli, mcp, web)
npm test                    # Run all unit + E2E + MCP/CLI tests
bash scripts/dev-local.sh   # Run Worker (:8081) + Control Plane & Web UI (:8080) locally
```

### Commit & Repository Hygiene
- **Never commit:** `node_modules/`, `dist/`, `.env`, `.env.local`, `.env.ctrl`, `.env.worker`, `data/`, `.nightshift-work/`, `.nightshift-checkpoints/`, `*.db*`.
- Always verify `git status` and run `npm run build && npm test` before pushing.
- Use clear, conventional commit messages (`feat(...)`, `chore(...)`, `docs(...)`, `test(...)`).
