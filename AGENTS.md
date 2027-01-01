# AGENTS.md — Nightshift Architecture & Engineering Rules

This document is the canonical guide for AI coding agents and human contributors working in the **Nightshift** repository.

**How to read it:** Sections 1-5 are the premise, the trust boundary, and the rules. Section 6 is the **target** architecture. Its status note says which parts are built. Section 7 records decisions and their status, section 8 lists known gaps in the current code, and section 9 is the plan. Update sections 7-9 in the same change that makes them out of date.

## 1. Product Premise

**Nightshift turns the agent quota a user already pays for into finished, verified work while they sleep.** It is a shift manager for the user's own coding agents, built on **Fly.io Sprites**.
- Agent plans have limits (for example a 5-hour window plus a weekly limit), and unused quota is lost at each reset. Nightshift schedules work to fit those limits.
- Users bring any mix of agents. One agent must be enough; several agents allow handoff when one reaches its limit.
- Proof is the product: the user must be able to accept a result without redoing the work. An honest failure is better than a false success.
- Nothing irreversible happens while the user sleeps. Nightshift prepares the action and the user approves it.
- The fundamental abstraction is a **Job**, not a conversation.
- Users delegate work naturally from **Claude Code, Codex, Antigravity (AGY)** (via MCP or Skill), the **CLI**, webhooks/cron, or the Web UI, and return later to a **Morning Briefing** of verified deliverables, receipts, and 1-click approvals.
- The Web UI is one **Kanban board**, never a chat box. It closes its live connection when the page is hidden, because an open connection keeps a Sprite awake.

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
      OpenRouter / GitHub / Search            ┌─ nightshift-worker (Untrusted) ─┐
      (Keys stay in Fly control plane;        │ ZERO Connector grants           │
       deny-by-default endpoint policies)     │ Strict egress deny-all policy   │
                                              │ Isolated /work/jobs/<id>        │
                                              │ Sub-second checkpoints/restore  │
                                              └─────────────────────────────────┘
```

The diagram shows the two Sprites. A third zone, the **Local Runner** on the user's computer (`nightshift runner`, section 6), changes code in real repositories. It does not weaken this boundary: agent logins stay on the user's computer and never reach either Sprite.

**Rules of the Local Runner:**
- It opens only outward connections (`POST /api/runner/poll` and `/api/runner/runs/:id/result`), with the Nightshift password.
- The control service sends the **name** of a repository and the task text. It never sends a folder or a command. The user gives those when they start the runner.
- Work happens in a separate Git worktree, on the branch `nightshift/<job>`. The runner never changes the user's folder and never pushes.
- The agent runs with its own sandbox, no hooks, no MCP servers, and no unrelated secrets. The runner, not the agent, runs the tests and makes the commit.
- Do not send login errors or home-folder names to the board, because other people can see it.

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
| `apps/cli/` | `@nightshift/cli` — `nightshift` terminal CLI (`runner`, `run`, `start`, `board`, `briefing`, `status`, `approve`, `reject`, `drill`, `setup-mcp`) | **Zero external npm dependencies**. `runner.ts` is the Local Runner, `workspace.ts` makes the copy, and `agents/` has one adapter for each agent. People install it with `curl -fsSL <address>/install \| sh` (`apps/ctrl/src/install-script.ts`), which gets `/nightshift.tgz` (`scripts/pack-cli.mjs`) |
| `apps/web/` | `@nightshift/web` — React + Vite board: sidebar, six-column board with drag and drop (every card can go to every column, see `moveJob` in `apps/ctrl/src/scheduler.ts`), list and timeline views, files, memory, a task detail view, and an add-task dialog | Built to `apps/web/dist` and served by `apps/ctrl` |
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
   - Irreversible external mutations (merging PRs, publishing posts, modifying production systems) must default to `StagedAction` proposals surfaced in the Morning Briefing for explicit human approval.
   - Re-evaluate `ConnectorGateway.checkPolicy()` both during execution and at approval/commit time. Block rules always take precedence over allow rules (`isEndpointAllowed` in `packages/core/src/dag.ts`).
3. **Never Leak Secrets Into the Worker:**
   - Never pass provider keys (`OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `FLY_API_TOKEN`, etc.) into `apps/worker` or loosen `sanitizedEnv()` in `apps/worker/src/cli-runner.ts`.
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
npm run build               # Build all 6 workspaces (core, worker, ctrl, cli, mcp, web), then pack the CLI and MCP server as apps/web/dist/nightshift.tgz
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

> **Status: partly built.** Built: the board, holding tasks until the night starts, choices, priority, time limits, parallel tasks, the Local Runner, separate repository copies, the adapters for Claude Code, Codex, OpenCode, and Pi, reported usage, allowances, handoff between agents, large goals with an approved plan and ordered parts, a review by a different agent, a live view with pause and messages, rules for all agents, a night report, draft PRs from a tested branch, an optional second test run on the worker Sprite, **Milestone 1** (separate verification vs. human `acceptance`, persistent `revision` counter, `job_feedback` history, `POST /api/jobs/:id/review`, `nightshift_review_job` MCP tool), **Milestone 2** (interactive GitHub issue triage MCQs, deterministic local analyzer + fingerprint cache + optional budget-gated LLM enrichment, per-workspace `autoApplyTriageLabels` opt-in for `nightshift-triaged`, `POST /api/triage/github` & `/apply`, `nightshift_triage_github` / `nightshift_apply_triage` MCP tools), and **Milestone 3** (deterministic `ResourceGovernor`, default 20% daytime reserve + 5% checkpoint headroom, configurable morning cutoff, per-agent/per-provider reserves, atomic concurrent reservations, and phase-level reported vs. estimated accounting), and **Milestone 4** (centralized cross-agent scoped memory with `task`/`workspace`/`user` scopes, automatic Local Runner memory injection & handoff persistence, Memory Hub inspect/add/promote/edit/delete UI & `nightshift_save_memory` MCP tool, and live shift progress bar). Not built: local repo health discovery & ETag issue sync (M5), the Antigravity adapter, and time extensions.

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

Built adapters: **Claude Code, Codex, OpenCode, Pi** (`apps/cli/src/agents/`). A new agent must need only a new adapter and one line in `agents/index.ts`. The adapters answer questions 1 to 4. They report tokens without cached input, and the cost if the agent gives one.

Rules for an adapter:
- An agent without its own sandbox sets `needsSandbox`. Nightshift then starts it through `agents/sandbox.ts`.
- Do not load the personal skills, instructions, extensions, or MCP servers of the user, if the agent permits this. They can be private, and they fill the context of the model.
- Keep login, limit, and payment errors on the computer (`readFailure`). They can contain account names.
- If the agent gives no report in the agreed form, the task goes to **Needs attention**.
- Check the flags against the real program with a local stand-in model. The stand-in agents in the tests cannot find a wrong flag.

### 6.3 Quota and allowance

**Built:** The user can set the most tokens that each agent uses in 5 hours and in 7 days (`apps/ctrl/src/agent-limits.ts`). These windows move with the time, so they are not the exact windows of a plan. The broker (`apps/ctrl/src/runner-broker.ts`) selects the agent for each run: first the agent that the user selected for the task, then the agent with the fewest active tasks, then the order of the user. An agent that is off gets no new work. At a limit or an allowance, the runner saves the work and the next agent continues, with the last steps of the first agent in its prompt. When all agents are at a limit, the task goes back to **Tonight** and starts again without the user. The rest of this section is the target.

At setup, Nightshift detects the installed agents, then asks the user for each agent's:
- plan limits and reset times, where the agent does not report them
- maximum share of a short window (for example 80% of 5 hours)
- maximum share of the weekly limit for each night
- morning reserve (for example "keep free after 08:00")

Window lengths are configuration, not constants, because providers differ and change them. The user's daytime use consumes the same quota, so keep a safety margin and treat a limit error as the final authority.

### 6.4 How the user works with Nightshift

1. **Hand over:** The user tells a connected agent, for example Claude Code or Codex, to use Nightshift for a set of tasks. All connected agents share one Nightshift and one board.
2. **Prepare:** Nightshift reads the tasks and the code, then asks all its questions together. It checks permissions, logins, and test commands. A task that is not ready is reported now.
3. **Agree:** The board shows each task with its priority, agent, time limit, and expected quota use. After the user approves it, Nightshift says that they can go to sleep.
4. **Run:** Nightshift starts background agent runs and selects the tasks without the user.
5. **Review:** In the morning, the board shows results, proof, and the decisions that the user must make.

**The promise:** No task waits all night for a yes or no. Each task ends as done and tested, or in a review column with a clear reason and saved work. Do not promise that every task will be completed.

### 6.5 The board

| Column | Meaning |
| :--- | :--- |
| **Tonight** | Agreed and waiting, in priority order |
| **Working** | An agent works on it, or its tests run |
| **Needs more time** | It passed its time limit; the work is saved |
| **Needs attention** | Finished and tested, but Nightshift made a choice that the user must review |
| **Needs you** | Stopped **before** an action that is not easy to undo |
| **Done** | Finished and tested, with no open choice |

When a question appears at night:
- **Easy to undo:** Take the safest recommended option, finish the task, record the choice and the alternatives, and put the task in **Needs attention**. Never put it in **Done**.
- **Not easy to undo, or not clear:** Do not take the action. Save the work, put the task in **Needs you**, and start the next task. Examples: delete data, spend money, publish.

### 6.6 Selection and time limits

No task may block the others (no starvation):
- Select the next task by priority, then by dependencies, remaining quota, and time to the morning. Raise the priority of a task that waits for a long time.
- Give each task a time limit and a quota limit during preparation.
- Run tasks in parallel when quota permits. Each task has its own copy of the repository. Keep one place free for short tasks, so that long tasks cannot use all of them.
- At its limit, a task gets one extension only if it shows progress and no other task needs the place. If not, save it and move it to **Needs more time**.
- Continue tasks from **Needs more time** only with quota that no waiting task can use.

### 6.7 Life of a goal

A goal is one large task that Nightshift divides into parts. It is a job with `goal`. Each part is a normal job with `goalId` and `after`.

1. **Plan:** A local agent reads the code in a separate copy and writes `.nightshift-plan.json` (1 to 8 parts). The runner removes the copy and its branch, so a plan never changes code. The plan is untrusted text: `readGoalPlan` checks its form, its size, and its order. A bad plan gets one more attempt.
2. **Approve:** The goal waits in **Needs you**. The user approves all parts or some of them, or asks for a different plan, on the board or in an agent (`nightshift_review_plan`). No part runs before this.
3. **Parts:** A part starts only when the parts in `after` are complete. It starts from their branches. When the user removes a part, the parts before it take its place. When a part stops, the parts after it wait, and their cards say why.
4. **Combine:** The goal runs last. The runner merges the branches of all parts and runs the tests. An agent works only when there is a conflict or a failed test. A conflict that stays is never **Done**.

The user reviews the goal and opens one pull request for it. Parts have no pull request of their own. The runner says in each poll which features it knows (`can`), so an old runner never gets a goal.

### 6.8 Review by a different agent

After the tests pass, an agent that did not make the change reads it (`reviewByAgent` in `apps/ctrl/src/repository-job.ts`, `doReview` in `apps/cli/src/runner.ts`).
- The reviewer must not be an author. `listAuthors` has every agent that worked on the code, also one that stopped at a limit or at a pause, and the agents of all parts of a goal.
- The reviewer works in its own copy, and the runner removes that copy. A review cannot change the result.
- `REVISE` sends the findings to the first agent one time. Then the tests and the review run again. A finding that stays puts the task in **Needs attention**. The user can continue (the agent gets the saved findings) or accept the change as it is.
- The review is an extra check. Without a free second agent, or without a usable answer, a tested task is still **Done**, and its step says "Not reviewed". Never show a review that did not happen.
- A part of a goal gets no review. The combined work gets one. The user can turn all reviews off in **Agents** (`agentReview`).

### 6.9 Live view, pause, and messages

- Each poll of the runner carries the new lines of the agent (`log`: what it does and says). They are job events (`agent.activity`, `agent.says`). A viewer without the password does not get the words of the agent or of the user.
- **Pause** stops the agent and saves the work on the branch. The task keeps its place in **Working** (`place.paused`), but other tasks can use the free slot.
- **Stop all** (`/api/stop-all`, `settings` key `stop_all`) pauses each task that has an agent. `pump()` starts nothing until `/api/resume-all`, also after a restart. Resume continues only the tasks that the stop paused.
- When the user stops a runner with Ctrl+C, its tasks go back to the queue (`runnerStopped`). They continue when a runner connects again. A run that no runner took yet does the same. A complete result is still sent.
- A stopped run reports its usage late. The next run of the same job waits for it, so that two runs never use one copy, and the cost counts in the budget.
- After a restart of the control service, a run that a runner still works on continues. The job does not start a second run (`finishesEarlierRun`). The runner has one minute to connect again. After that, a different runner can take the job.
- A coding agent cannot read a message during its work. So a **message** stops it, saves the work, and starts it again with the message in its prompt.

### 6.10 Rules and the night report

- **Rules** are the standing instructions of the user (`/api/rules`, `settings` keys `rules:<project>`). `requestFor` puts them last in the context of each run, so a long context cannot remove them. Plans and reviews get them too. They come from the user, so they are stronger than memory, which is advisory. Tasks without a repository do not use them.
- A viewer without the password does not get the rules, the `context` of a job, the feedback, or the notes of the user in Memory.
- The **night report** (`apps/ctrl/src/report.ts`) covers the 24 hours before the last work ended. It uses saved facts only, and no model. Do not add a number that Nightshift did not measure. Only a completed task in a repository counts as tested. The story of a task uses only the events of its current revision, so an old review never counts for a new change.

### 6.11 Life of a task

1. **Assign:** Select an agent by skill, remaining allowance, and reset time.
2. **Work:** The agent gets only the context for its task and works in an isolated copy of the repository.
3. **Allowance reached:** Save the changes and a handoff note (goal, done, remaining, failed attempts). Move the task to another agent, or wait for the reset.
4. **Review:** A different agent reads the tested change (section 6.8).
5. **Verify:** The worker Sprite runs the tests, one task at a time. On failure, roll back and retry with the evidence, inside the task limits.
6. **Stage:** Prepare the draft PR for approval.
7. **Report:** Put the task in the correct column with its proof, choices, and quota used.

---

## 7. Architecture Decisions

**Decided** = confirmed by the project owner. **Proposed** = recommended, and still open to change.

| # | Decision | Status |
| :--- | :--- | :--- |
| D1 | Ask the user for an allowance for each agent, and track the short window and the weekly limit | Built (tokens that the agents report) |
| D2 | Support any mix of agents; do not assume a fixed set | Decided |
| D3 | Keeping the computer awake is the user's responsibility and out of scope for now | Decided |
| D4 | Agents run on the user's computer; Sprites do control and verification | Built. The second test run on the worker is off by default (`--check-on-worker`), because it sends the code to the worker |
| D5 | One adapter for each agent | Built (Claude Code, Codex, OpenCode, Pi); Proposed (Antigravity) |
| D6 | Focus the first version on one job: fix a repository issue and stage a tested draft PR | Proposed |
| D7 | Remove the Slack connector; the UI shows only connections that work | Done |
| D8 | Public view is read-only; every write needs the password | Built |
| D9 | Tasks run in parallel, each in its own copy of the repository; a rollback uses the full Sprite checkpoint when the task is alone, and only the task folder when other tasks are active | Decided (parallel work); Built (rollback method) |
| D10 | The user starts Nightshift from a connected agent; the Kanban board is the main screen | Decided |
| D11 | Easy to undo: take the safest option and use **Needs attention**. Not easy to undo: stop first and use **Needs you** | Decided |
| D12 | Nightshift selects tasks by priority, and a slow task must not block the others | Decided |
| D13 | The Local Runner uses the Nightshift password. The user selects the repositories and the commands on their own computer | Built |
| D14 | A push and a draft PR use the user's own GitHub login, on the user's computer, and only after the user asks for them | Built |
| D15 | A task that waits for an agent limit stays in **Tonight** and continues without the user | Built |
| D16 | Verification (`status = COMPLETED`) is distinct from human acceptance (`acceptance = PENDING_REVIEW` → `ACCEPTED` or `CHANGES_REQUESTED` with `revision += 1` preserving job identity across shifts); verified tasks remain in **Done** with a **Verified · Pending review** badge and never auto-close GitHub issues | Built (Milestone 1) |
| D17 | Interactive GitHub issue triage stages `nightshift-triaged` label writes for 1-click approval by default; an optional per-workspace toggle (`autoApplyTriageLabels`, off by default) permits auto-applying ONLY that reversible label and never authorizes comments, closures, edits, or issue creation | Built (Milestone 2) |
| D18 | Triage analysis runs deterministically locally first (with content-fingerprint caching and $0 cost), with optional LLM enrichment gated by the shift resource budget | Built (Milestone 2) |
| D19 | Deterministic `ResourceGovernor` enforces a configurable 20% daytime reserve + 5% checkpoint/reporting headroom by default, configurable morning cutoff, per-agent/per-provider reserves, atomic concurrent reservations, and explicit `reported` vs `estimated` accounting without assuming outside-Nightshift visibility | Built (Milestone 3) |
| D20 | For a large goal, one agent plans, the user approves the plan before the night, and other agents do the parts. Agents do not talk to each other; Git branches and the board carry the work. One goal gives one tested branch | Built |
| D21 | A different agent reviews each tested change, on by default when two agents are free. A missing review never stops a tested task | Built |
| D22 | A message to an agent restarts it from its saved work, because the agents take no input during a run | Built |

The CLI and MCP share a local Nightshift login. The runner detects installed adapters when no agent is specified and resolves setup and test commands separately for each trusted repository.

The Briefing tab groups pending decisions and verified tasks. Batch approval applies only to the displayed GitHub issue label additions and rechecks each job's grant. Draft PRs, comments, and closures require separate approvals.

**Open questions**
- Can each agent run unattended, what usage data does it give, and how does it report a limit?
- Which time limits, extension length, and number of parallel tasks work well in practice?
- Do the terms of each plan permit unattended use?
- How do dependencies reach the worker, which has no internet access?

---

## 8. Known Gaps in the Current Code

Remove an item when its fix and regression test land.

**Safety**
- Two-Sprite deployment on Fly.io (`nightshift-ctrl` + egress-denied `nightshift-worker` with baseline checkpoint `v1` and GitHub Sprites Connector) is verified live. Keep live write permissions minimal and stage external mutations by default.
- Keep the details of unfixed security problems out of this file, commit messages, and public issues. Record them in `SECURITY-GAPS.private.md`, which Git ignores.

**Reliability**
- When two steps of one task run at the same time, a retry starts without a rollback, because the steps share one folder.
- When other tasks are active, a rollback restores only the folder of the failed task. Changes outside that folder stay.

**Function**
- The tests of a repository task run on the user's computer, outside the sandbox of the agent. The second run on the worker is for tests that need no installation, because the worker has no internet access.
- Goals, reviews, and messages are tested with stand-in agents only. All parts of a goal must run on one computer, because their branches are local.
- The limit messages of the agents are read from their text. They are tested with stand-ins, not with a real limit. Without a known time, an agent waits one hour.
- Codex reports tokens only at the end of a run, so it can pass its allowance during one run.
- A full run with a real model is confirmed for OpenCode only, without the sandbox. Claude Code, Codex, and Pi are not confirmed yet.
- The OS sandbox for OpenCode and Pi works on macOS (`sandbox-exec`) and Linux (`bwrap`, bubblewrap). In that sandbox, an agent can read non-private files of the user and has network access. Codex reports no price, so its cost limit has no effect.
- On a Sprite, an idle runner backs off polling to 45 s (`nextPollMs`) so the Sprite can sleep between heartbeats, and `--until-idle` exits cleanly once the shift completes.
- Without an LLM key, jobs without a repository write prepared sample content. Those engineering jobs always "fix" the same sample `src/retry.mjs`.
- Fixed workflows live in `planner.ts` and `agent-loop.ts`, which conflicts with rule 4.1.

---

## 9. Plan

| Phase | Work | Done when |
| :--- | :--- | :--- |
| **0. Test the agents** | Check unattended use, usage data, limit messages, and plan terms for each first adapter | The open questions about agents in section 7 have answers |
| **1. Make it safe** (code complete) | Fix the safety gaps | Each safety gap has a regression test |
| **2. Real work** (code complete) | Local Runner, first adapter, isolated repository copy, verification on the worker, draft PR | One real issue becomes a tested draft PR |
| **3. The night** (code complete) | Preparation questions, the six board columns, task selection, time limits, parallel tasks | A slow task and a blocked task do not stop the other tasks |
| **4. Quota and handoff** (code complete) | Allowance setup, quota ledger, second adapter, handoff note | A task moves from one agent to another at the allowance and still passes |
| **5. Reliability** | Fix the reliability and function gaps; update dependencies with known vulnerabilities | `npm test` passes repeatedly with no network |
| **6. Deploy and prove** | Deploy both Sprites, connect the runner, do a full night | The example below works from start to finish |

**Example night:** The user hands a set of tasks to Nightshift from Claude Code, answers its questions, and approves the board. During the night, one agent reaches its allowance and the other continues from the handoff note. One slow task moves to **Needs more time**, and the others continue. The worker Sprite runs the tests. In the morning, the board shows tested draft PRs, one choice to review, and one action that waits for approval.
