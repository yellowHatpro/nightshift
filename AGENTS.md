# AGENTS.md — Nightshift Architecture & Engineering Rules

This document is the canonical guide for AI coding agents and human contributors working in the **Nightshift** repository.

**How to read it:** Sections 1-5 are the premise, the trust boundary, and the rules. Section 6 is the **target** architecture, which is mostly not built yet. Section 7 records decisions and their status, section 8 lists known gaps in the current code, and section 9 is the plan. Update sections 7-9 in the same change that makes them out of date.

## 1. Product Premise

**Nightshift turns the agent quota a user already pays for into finished, verified work while they sleep.** It is a shift manager for the user's own coding agents, built on **Fly.io Sprites**.
- Agent plans have limits (for example a 5-hour window plus a weekly limit), and unused quota is lost at each reset. Nightshift schedules work to fit those limits.
- Users bring any mix of agents. One agent must be enough; several agents allow handoff when one reaches its limit.
- Proof is the product: the user must be able to accept a result without redoing the work. An honest failure is better than a false success.
- Nothing irreversible happens while the user sleeps. Nightshift prepares the action and the user approves it.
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

The diagram shows the code as it is today. Section 6 adds a third zone, the **Local Runner** on the user's computer. It does not weaken this boundary: agent logins stay on the user's computer and never reach either Sprite.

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
8. **Keep Agent Support in Adapters (target):**
   - The scheduler, planner, and API must not branch on a specific agent name. Agent-specific behavior belongs in that agent's adapter (section 6.2).
9. **Respect the User's Allowance (target):**
   - Never start agent work that is expected to exceed the user's allowance for a window or a week.
   - Always label usage as `reported` (from the provider) or `estimated`. Never present an estimate as a fact.
   - Never read, copy, log, or upload an agent's login credentials. Start the agent's own CLI and let it use its own login.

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
- **Treat everything in this repository as public,** including Git history, comments, tests, and sample data:
  - Do not add personal names, private email addresses, employer or client names, internal URLs, or absolute home-directory paths.
  - Do not add chat transcripts, or comments about people. Comments explain the code only.
  - Use neutral sample data, such as `example.com` and `acme/app`.
  - Before each commit, read `git diff --cached` and check it for secrets and personal data.
- Use clear, conventional commit messages (`feat(...)`, `chore(...)`, `docs(...)`, `test(...)`).

---

## 6. Target Architecture

> **Status: target, not built.** Today the code runs CLI agents only through the worker's `/run-cli` route, has no Local Runner, and tracks dollars instead of quota.

### 6.1 Three zones

```text
  USER'S COMPUTER                       FLY.IO SPRITES
  ┌─ Local Runner ───────────────┐      ┌─ nightshift-ctrl (trusted) ────────────┐
  │ Agent adapters               │ ───► │ Job queue · scheduler · quota ledger   │
  │ User's own agent logins      │ HTTPS│ Staged actions · Morning Briefing      │
  │ Isolated copy of the repo    │ ◄─── │                                        │
  └──────────────────────────────┘      └───────────────┬────────────────────────┘
                                                        │ code to verify
                                                        ▼
                                        ┌─ nightshift-worker (untrusted) ────────┐
                                        │ Runs tests on the changed code         │
                                        │ Checkpoints · no credentials · no egress│
                                        └────────────────────────────────────────┘
```

| Zone | Does | Must not |
| :--- | :--- | :--- |
| **Local Runner** | Starts agents, collects usage, sends changes and handoff notes. Opens all connections outward. | Send agent logins off the computer, or edit the user's working copy directly |
| **Control Sprite** | Owns the queue, allowances, scheduling, approvals, and briefing | Run repository code |
| **Worker Sprite** | Verifies the result independently of the agent that wrote it | Hold credentials or reach the internet |

Keeping the computer awake is the user's responsibility. Nightshift must still recover cleanly if the runner disconnects.

### 6.2 Agent adapters

Each adapter answers five questions:
1. **Detect:** Is the agent installed and logged in?
2. **Run:** How does a task start with no person present?
3. **Usage:** How much quota was used, and is the number reported or estimated?
4. **Limit:** How is a limit recognized, and when does it reset?
5. **Skills:** What work is the agent good at?

First adapters: **Claude Code, Codex, Antigravity (AGY)**. A new agent must need only a new adapter.

### 6.3 Quota and allowance

At setup, Nightshift detects the installed agents, then asks the user for each agent's:
- plan limits and reset times, where the agent does not report them
- maximum share of a short window (for example 80% of 5 hours)
- maximum share of the weekly limit for each night
- morning reserve (for example "keep free after 08:00")

Window lengths are configuration, not constants, because providers differ and change them. The user's daytime use consumes the same quota, so keep a safety margin and treat a limit error as the final authority.

### 6.4 Life of a job

1. **Handoff:** The user delegates a job. Ask any questions now, not during the night.
2. **Contract:** Fix the goal, limits, allowance, and definition of done.
3. **Assign:** Select an agent by skill, remaining allowance, and reset time.
4. **Work:** The agent works in an isolated copy of the repository.
5. **Limit reached:** Save the changes and a handoff note (goal, done, remaining, failed attempts). Move the task to another agent, or wait for the reset.
6. **Verify:** The worker Sprite runs the tests. On failure, roll back and retry with the evidence.
7. **Stage:** Propose the draft PR for approval.
8. **Brief:** Report results, failures, proof, decisions needed, and quota used by each agent.

---

## 7. Architecture Decisions

**Decided** = confirmed by the project owner. **Proposed** = recommended, and still open to change.

| # | Decision | Status |
| :--- | :--- | :--- |
| D1 | Ask the user for an allowance for each agent, and track the short window and the weekly limit | Decided |
| D2 | Support any mix of agents; do not assume a fixed set | Decided |
| D3 | Keeping the computer awake is the user's responsibility and out of scope for the hackathon | Decided |
| D4 | Agents run on the user's computer; Sprites do control and verification | Proposed |
| D5 | One adapter for each agent, starting with Claude Code, Codex, and Antigravity | Proposed |
| D6 | Focus the first version on one job: fix a repository issue and stage a tested draft PR | Proposed |
| D7 | Remove the Slack connector; the briefing does not depend on it | Proposed |
| D8 | Public view is read-only; every write needs the password | Proposed |
| D9 | One write task at a time on the worker, because a checkpoint covers the whole Sprite | Proposed |

**Open questions**
- Can each agent run unattended, what usage data does it give, and how does it report a limit?
- Do the terms of each plan permit unattended use?
- How does the Local Runner authenticate to the control Sprite?
- How do dependencies reach the worker, which has no internet access?

---

## 8. Known Gaps in the Current Code

Remove an item when its fix and regression test land.

**Safety**
- The current code is a local prototype and is not hardened. Do not expose it to the internet or connect live GitHub credentials until Phase 1 is complete.
- Keep the details of unfixed security problems out of this file, commit messages, and public issues. Record them in `SECURITY-GAPS.private.md`, which Git ignores.

**Reliability**
- Rollback restores the whole worker, so it can erase work from parallel tasks.
- Verification passes unreachable URLs, and passes when the live critic call fails (`apps/ctrl/src/verifier.ts`).
- A job cancelled during planning can return to `RUNNING`.
- Allow or block patterns with an inner wildcard and a final `/*` never match (for example `/repos/*/contents/*`).
- `tests/mcp-cli.test.mjs` is unstable: it waits a fixed 900 ms and depends on the network.

**Function**
- Without an LLM key, jobs write prepared sample content. Engineering jobs always "fix" the same sample `src/retry.mjs`.
- Simulated connector calls are recorded as `APPROVED_EXECUTED`.
- Fixed workflows live in `planner.ts` and `agent-loop.ts`, which conflicts with rule 4.1.
- CLI runs record a fixed cost of $0.04 instead of real usage.

---

## 9. Plan

| Phase | Work | Done when |
| :--- | :--- | :--- |
| **0. Test the agents** | Check unattended use, usage data, limit messages, and plan terms for each first adapter | The open questions about agents in section 7 have answers |
| **1. Make it safe** | Fix the safety gaps; remove Slack if D7 is accepted | Each safety gap has a regression test |
| **2. Real work** | Local Runner, first adapter, isolated repository copy, verification on the worker, draft PR | One real issue becomes a tested draft PR |
| **3. Quota and handoff** | Allowance setup, quota ledger, second adapter, handoff note | A task moves from one agent to another at the allowance and still passes |
| **4. Reliability** | Fix the reliability and function gaps; update dependencies with known vulnerabilities | `npm test` passes repeatedly with no network |
| **5. Deploy and demo** | Deploy both Sprites, connect the runner, rehearse | The demo below works from start to finish |

**Hackathon demo:** The user has two agents with an allowance for each and queues three issues. Agent A reaches its allowance during a task and Agent B continues from the handoff note. The worker Sprite runs the tests. The Morning Briefing shows the draft PRs, the proof, and the quota used by each agent.
