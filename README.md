# Nightshift

**Delegate Jobs before bed. Wake up to verified deliverables and one-click approvals.**

Nightshift is a general-purpose autonomous execution platform built for **Fly.io Hack-mas 2026**. Its core abstraction is a **Job**, not a conversation: a user declares an objective, budget, connector permissions, and approval policy; Nightshift decomposes it into a bounded task DAG, executes work across an isolated **Two-Sprite** architecture on Fly.io Sprites, checkpoints state before write tasks, verifies outputs with deterministic checks + an independent critic, and surfaces everything in a **Morning Briefing**.

---

## Architecture (Two-Sprite Trust Boundary)

```text
  Browser / Cron / Webhooks
              │
              ▼
┌────────────────────────────── nightshift-ctrl (Sprite) ──────────────────────────────┐
│  Hono API + SSE + React UI · SQLite (WAL + FTS5 Shared Memory)                       │
│  Bounded DAG Planner · Topological Scheduler · Verifier · Policy & Briefing Engine   │
│  Holds Sprites Task keep-awake lease (/.sprite/api.sock) while jobs run              │
└────────┬────────────────────┬───────────────────┬──────────────────┬─────────────────┘
         │ Gateway            │ Gateway           │ Gateway          │ HTTPS + X-Nightshift-Key
         ▼                    ▼                   ▼                  ▼
    OpenRouter             GitHub               Slack        ┌── nightshift-worker (Sprite) ──┐
   (Managed LLM)     (Draft PRs allowed;      (Staged        │ Zero Connector grants          │
                      merge hard-blocked)     digests)       │ Strict egress deny-all         │
                                                             │ Isolated job workspaces        │
                                                             │ Sub-second checkpoints/restore │
                                                             └────────────────────────────────┘
```

### One Engine, Three Proof Workflows
All workflows run on the **same DAG engine** using declarative JSON packs in `capabilities/`:
1. **Software Engineering (`software-engineer`):** Reproduces a defect, implements a fix, runs real `node --test` verification with automatic checkpoint rollback on failure, and stages a Draft PR.
2. **Deep Research (`web-researcher` + `technical-analyst`):** Fans out parallel investigation tracks, validates cited HTTPS URLs, produces an executive comparison brief, and indexes takeaways into SQLite FTS5 Shared Memory.
3. **Content Creation (`content-writer`):** Reads verified Engineering & Research facts from Shared Memory, drafts a launch blog + 5-post `<280`-char social thread in parallel, validates JSON/length constraints, and stages a Slack announcement for 1-click approval.

---

## Use Naturally Inside Claude Code, Codex & Antigravity (AGY)

Nightshift is **headless-first**: the Web UI is your Kanban tracker & Morning Briefing board, while day-to-day delegation happens in plain English inside whichever coding agent you already use.

### 1. Connect the MCP Server (`apps/mcp`)
Print the exact config for your machine:
```bash
node apps/cli/dist/index.js setup-mcp
```
Add the printed `nightshift` server to Claude Code, Codex, or Antigravity MCP settings (and optionally install [`skills/nightshift/SKILL.md`](skills/nightshift/SKILL.md)). Then just speak naturally:
- *"Before I sleep, have Nightshift fix the retry bug and open a draft PR, research cloud sandbox competitors, and draft a launch thread."*
- *"Show me my Nightshift morning briefing."*
- *"Approve the staged Draft PR from Nightshift."*

### 2. Or Use the CLI (`apps/cli`)
```bash
node apps/cli/dist/index.js run "Fix retry bug and stage a Draft PR" --domain engineering
node apps/cli/dist/index.js board
node apps/cli/dist/index.js briefing
node apps/cli/dist/index.js approve <action-id>
```

---

## Quickstart (Local)

Requires **Node.js 22+** (uses built-in `node:sqlite` + FTS5; zero native compilation).

```bash
npm install
npm test                    # Runs unit + full 3-workflow E2E test suite
bash scripts/dev-local.sh   # Starts Worker (:8081) + Control Plane & Web UI (:8080)
```

Open **http://127.0.0.1:8080** and click **Run 3-workflow batch** or **Run security drill**.

### Enabling Live LLMs & Connectors Locally (Optional)
Copy `.env.example` to `.env` and add `OPENROUTER_API_KEY` (or live Fly.io Sprites Connector gateway URLs). Without keys set, Nightshift runs in transparent deterministic local-workspace mode so you can exercise real shell tests, real file artifacts, checkpoint rollbacks, and approvals offline.

---

## Deploy to Fly.io Sprites

1. In the Fly.io Dashboard (**Sprites → Connectors**), configure **OpenRouter**, **GitHub**, **Slack**, and optional **Custom Search** connectors restricted to Sprite name prefix `nightshift-ctrl`.
2. Create the two Sprites:
   ```bash
   sprite create nightshift-ctrl
   sprite create nightshift-worker
   ```
3. Build, egress-lock, and checkpoint the worker Sprite:
   ```bash
   bash scripts/build-worker-baseline.sh
   ```
4. Add your Sprites Connector gateway URLs (`http://sprite.internal/v1/gateway/...`) to `.env.ctrl` and deploy the control plane:
   ```bash
   bash scripts/deploy-ctrl.sh
   ```

---

## License

[MIT](LICENSE)
