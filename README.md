# Nightshift

**Hand over tasks before you sleep. Wake up to tested results and a short list of decisions.**

Nightshift is a general-purpose autonomous execution platform built for **[Fly.io Hack-mas 2026](https://fly.io/hackmas/)**. Its core abstraction is a **Job**, not a conversation: a user declares an objective, budget, connector permissions, and approval policy; Nightshift decomposes it into a bounded task DAG, executes work across an isolated **Two-Sprite** architecture on Fly.io Sprites, checkpoints state before write tasks, verifies outputs with deterministic checks + an independent critic, and shows everything on one live **board**.

## Install

In Terminal, on the computer that has your projects. Replace the address with your Nightshift:

```bash
curl -fsSL https://example.com/install | sh
```

Then, in a project folder:

```bash
nightshift runner
```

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
    OpenRouter             GitHub           Custom Search    ┌── nightshift-worker (Sprite) ──┐
   (Managed LLM)     (Draft PRs allowed;      (Optional)     │ Zero Connector grants          │
                      merge hard-blocked)                    │ Strict egress deny-all         │
                                                             │ Isolated job workspaces        │
                                                             │ Sub-second checkpoints/restore │
                                                             └────────────────────────────────┘
```

### The Board

| Column | Meaning |
| :--- | :--- |
| **Tonight** | The task waits for you to start the night |
| **Working** | An agent works on the task, or its checks run |
| **Needs more time** | The task reached its time limit. The finished steps are saved |
| **Needs attention** | Nightshift made a choice that you can still change, or a step failed |
| **Needs you** | Nightshift stopped before an action that is not easy to undo |
| **Done** | The checks passed, and no choice is open |

Drag any card to any column, and to any place in a column:

- **In Tonight:** The order of the cards is the order in which the tasks run.
- **To Working:** The task starts, continues, or runs again. If all places are in use, it starts when a place is free.
- **To Tonight:** The task stops after its current step and waits for the night. The finished steps are kept.
- **To Done:** You accept the choices of the agent. An unfinished task stops and shows "Marked done by you".
- **To a "Needs" column:** The task stops and stays there until you move it or continue it.

A move never approves an action outside Nightshift. Use the buttons on the card for that.

Tasks run in parallel by priority. One place is kept for short tasks, and a task that waits moves up, so a slow task does not block the others.

### Real Work in Your Repositories

The **runner** lets Nightshift change real code with a coding agent on your computer:

```bash
cd ~/code/my-app
nightshift runner   # Leave this window open at night
```

- First, [install it](#install). The board shows the command with your address.
- Your Nightshift builds this file itself, so the command always fits its version. To update, run the same command again.
- It needs Node.js 22 or newer.
- Everyone who can open your Nightshift can download the file. It has only the code of this repository.

| `--agent` | Agent | Sandbox | Cost limit |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | Its own | Yes |
| `codex` | Codex | Its own | No. Codex does not report a price |
| `opencode` | OpenCode | From Nightshift (macOS `sandbox-exec` / Linux `bwrap`) | Yes |
| `pi` | Pi | From Nightshift (macOS `sandbox-exec` / Linux `bwrap`) | Yes |

To select a model, add it after `=`, for example `--agent pi=openrouter/<model>`. The card shows which agent did the work.

**More than one agent:** Use `--agent` again, for example `--agent claude --agent pi`. Each free agent takes a task, so tasks at the same time go to different agents. When an agent reaches a limit, or has no login, the next one continues in the same copy. It also gets the last steps of the first agent. When all agents are at a limit, the task waits and continues by itself.

**Select the agents:** On the **Agents** page, you can turn an agent on or off, and set which one is first. You can also select an agent for one task. An agent that you turn off finishes its current task, but gets no new one.

**Large goals:** In **Create task**, select a project, then select **Large goal**. An agent reads the code and makes a plan with up to 8 parts. Open the goal on the board to leave out parts, to ask for a different plan, or to approve it. You can also do this in your agent: "Let Claude make the plan", then "Show me the plan" and "Approve it". Each part is then a task, and different agents can do the parts at the same time. A part that needs another part waits for it, and starts from its branch. At the end, the runner combines all parts on the branch of the goal and runs the tests again. If parts do not fit together, an agent repairs them. All parts must run on the same computer, because the branches are there. Use a goal only for large work, because a plan and more agents use more tokens.

**Review by a different agent:** With two or more agents, a second agent reads each tested change.

- It works in its own copy, so it cannot change the result.
- If it finds a real problem, the first agent repairs it one time. Then the tests and the review run again.
- A problem that stays puts the task in **Needs attention**. Continue the work, or accept the change as it is.
- Without a free second agent, the task ends as before, and the step says "Not reviewed".
- A review uses more tokens. You can turn it off on the **Agents** page.

**Live view:** Open a task in **Working** to see what the agent does and says.

- **Pause** stops the agent and saves its work. **Resume** continues.
- Write a message to correct the agent. It saves its work, then continues with your message.
- **Stop all** at the top of the board stops every agent on every computer and saves the work. Nothing starts until you select **Resume all**. In a terminal, use `nightshift stop` and `nightshift resume`.
- In a terminal, use `nightshift pause`, `nightshift resume`, or `nightshift tell <job-id> "<text>"`.

**Rules:** Write your rules on the **Agents** page, one in each line. Each agent gets them with each task.

- Rules can be for all projects or for one project.
- You can also tell a connected agent: "Add a Nightshift rule: use pnpm."

**Night report:** The **Briefing** page shows the tasks that need you first. Then it shows one row for each completed task: what changed, and what happened. Select a row to see its steps and to accept the change.

- **Copy report** gives a short Markdown text for a chat or an issue.
- In a terminal, use `nightshift report`.
- On the board, **Timeline** > **Replay the night** plays the night again in 15 seconds.

**Allowance:** The **Agents** page shows the tokens that each agent used in the last 5 hours and 7 days. Set an allowance there to keep a part of your plan for the day. The numbers come from the agents, and they include only work for Nightshift.

1. The runner makes a separate copy of the repository, on the branch `nightshift/<task>`. Your folder does not change, and nothing is pushed.
2. The agent works in a sandbox, with your own login. The login stays on your computer.
3. The runner runs your tests. If they fail, the agent gets one more attempt with the test output.
4. The card shows the changed lines and the test result. A task without a change or without a passed test never goes to **Done** by itself.

In the morning, look at the branch with `git switch nightshift/<task>`, then merge it or delete it. If the repository comes from GitHub, **Open draft PR** on the card pushes the branch and opens a draft pull request with your own `gh` login. Nightshift never pushes before you select this button.

**A second test run on the worker:** Add `--check-on-worker` to run the tests again on the worker, which has no login and no network. This sends the files of the branch to your worker. The tests must not need an installation.

Without `--agent`, the runner tries all installed adapters in order and skips any that require an unavailable OS sandbox. Specify `--agent` to restrict which plans can be used. The runner detects Node, pytest, Go, Rust and Godot smoke tests. A repository's `.nightshift.json` can override defaults with strings such as `{"setup":"npm ci","test":"npm test"}`. Command-line flags take priority. Supply `--setup` or `--test` once for all repositories or repeat each flag in `--repo` order, using an empty string to skip that step. See `nightshift runner --help` for all options. The tests run on your computer with your permissions, so offer only repositories that you trust.

**OpenCode and Pi:** These agents have no sandbox, so Nightshift starts them in the macOS sandbox. They can write only in the copy, in a temporary folder, and in their own login files. They cannot read common key folders, such as `~/.ssh`. They can read your other files, and they have network access, because they must reach their model. Nightshift does not load your personal skills, instructions, extensions, or MCP servers for them, so these do not go to the model. On other systems, the runner stops, unless you accept the risk with `--no-sandbox`.

If Nightshift runs on a Sprite, set `NIGHTSHIFT_URL` and `NIGHTSHIFT_PASSWORD` before you start the runner. Changed lines and test output go to that Sprite.

### One Engine, Three Proof Workflows
All workflows run on the **same DAG engine** using declarative JSON packs in `capabilities/`:
1. **Software Engineering (`software-engineer`):** Reproduces a defect, implements a fix, runs real `node --test` verification with automatic checkpoint rollback on failure, and stages a Draft PR.
2. **Deep Research (`web-researcher` + `technical-analyst`):** Fans out parallel investigation tracks, validates cited HTTPS URLs, produces an executive comparison brief, and indexes takeaways into SQLite FTS5 Shared Memory.
3. **Content Creation (`content-writer`):** Reads verified Engineering & Research facts from Shared Memory, drafts a launch blog + 5-post `<280`-char social thread in parallel, and validates JSON and length constraints.

---

## Use Naturally Inside Claude Code, Codex & Antigravity (AGY)

Nightshift is **headless-first**: the Web UI is one Kanban board, while day-to-day delegation happens in plain English inside whichever coding agent you already use.

### 1. Connect the MCP Server (`apps/mcp`)
After you [install Nightshift](#install), connect your agents:

```bash
nightshift setup-mcp --install
nightshift doctor
```

Login checks the password and saves it in plaintext in `~/.config/nightshift/config.json` with owner-only access (0600). CLI and MCP share this file. Environment settings take precedence. Changing the URL disables reuse of the saved password for a different server. Installation uses Claude Code and Codex's MCP commands and updates OpenCode and Antigravity JSON settings. Restart your client after installation.

For manual configuration, print the settings with
```bash
node apps/cli/dist/index.js setup-mcp
```
Add the printed `nightshift` server to Claude Code, Codex, or Antigravity MCP settings (and optionally install [`skills/nightshift/SKILL.md`](skills/nightshift/SKILL.md)). Then just speak naturally:
- *"Before I sleep, have Nightshift fix the retry bug in this repository, research cloud sandbox competitors, and draft a launch thread."*
- *"Start the night."*
- *"Show me my Nightshift board."*
- *"Let Claude Code use at most 200,000 tokens in 5 hours tonight."*
- *"Open a draft PR for the retry fix."*

### 2. Or Use the CLI (`apps/cli`)
```bash
node apps/cli/dist/index.js run "Fix the retry bug" --repo my-app --hold
node apps/cli/dist/index.js start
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

Open **http://127.0.0.1:8080** and select **Run sample tasks**. The security drill is in the system dialog (the button at the bottom of the sidebar).

### Enabling Live LLMs & Connectors Locally (Optional)
Copy `.env.example` to `.env` and add `OPENROUTER_API_KEY` (or live Fly.io Sprites Connector gateway URLs). Without keys set, Nightshift runs in transparent deterministic local-workspace mode so you can exercise real shell tests, real file artifacts, checkpoint rollbacks, and approvals offline.

---

## Deploy to Fly.io Sprites

1. In the Fly.io Dashboard (**Sprites → Connectors**), configure **GitHub**, an AI service, and optional **Custom Search** connectors restricted to Sprite name prefix `nightshift-ctrl`.
   - The AI service does the tasks without a repository. Use **OpenRouter**, or **Custom API** for a different service with an OpenAI-compatible API.
   - For OpenCode Go, the base URL is `https://opencode.ai/inference/go/v1`, and the header prefix is `Bearer`. Set `AI_GATEWAY_URL` and `AI_MODEL` (for example `kimi-k3`) in `.env.ctrl`.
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
   The script writes a random `NIGHTSHIFT_PASSWORD` to `.env.ctrl`. The board asks for it. For a public read-only board, set `NIGHTSHIFT_PUBLIC_VIEW=true`. Changes always need the password.
5. Your runner and the GitHub webhook need a public URL. The script prints the command that makes the URL public. After that, only the password protects the board, so keep the random password.

### Add Tasks From GitHub Issues (Optional)

1. Set `NIGHTSHIFT_WEBHOOK_SECRET` to a long random value.
2. In the settings of the repository, add a webhook to `<your Nightshift URL>/api/webhooks/github`.
3. Select the content type `application/json`, enter the same secret, and select the event **Issues**.
4. Give an issue the label `nightshift`. The task goes to **Tonight** and waits for you, because other people can write the text of an issue.

The browser closes its live connection when the page is hidden, so an open tab does not keep the Sprite awake.

---

## License

[MIT](LICENSE)
