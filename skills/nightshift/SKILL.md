---
name: nightshift
description: Delegate autonomous overnight or background Jobs to Nightshift (Fly.io Sprites) and review your Morning Briefing, Kanban board, verification receipts, and staged approvals in plain English. Trigger whenever the user says "work on this overnight", "run this on Nightshift", "handle this while I sleep", "delegate these tasks in the background", "show my morning briefing", or "approve the staged Nightshift PR/post".
---

# Nightshift — Natural-Language Overnight Delegation Skill

Use this skill whenever the user wants to hand off work asynchronously instead of supervising a live chat loop.

## How to Delegate Automatically (Natural Language -> Jobs)

1. **Extract discrete Jobs** from the user's plain-English request.
   - If the user asks for multiple unrelated things (e.g., *"fix the retry bug, research sandbox competitors, and draft a launch thread"*), split them into separate Jobs so each gets its own bounded DAG, budget, and verification receipts.
   - Include relevant local context (current repo, branch, notes, or constraints) in each Job's `context`.
2. **Prepare before the user sleeps.** Ask all questions together: missing details, permissions, and actions that are not easy to undo. No one can answer at night.
3. **For a code change, use the repository.** Set `repository` to the folder name of the Git repository (not the path). The user must run `nightshift runner --agent <claude|codex|opencode|pi>` in that folder. The user can repeat `--agent`, so that the next agent continues when the first one is at its limit. If the reply says that no runner offers it, tell the user before they sleep. Uncommitted work is not in the copy, so ask the user to commit first.
4. **Add the tasks to the board.** Call `nightshift_delegate_jobs` with `{ jobs: [...] }`. Set a `priority` and a `timeLimitMinutes` for each task.
   - **CLI fallback:** `node apps/cli/dist/index.js run "<objective>" --title "<title>" --repo <folder-name> --hold`
   - **Large goal:** Set `goal: true`. If the user names an agent for the plan, set `agent`, for example `Claude Code`.
   - When the plan is ready, call `nightshift_review_plan` with `show`. Give the user a short numbered list. Use `approve` or `change` only after the user decides.
5. **Ask how much of the plan Nightshift can use.** `nightshift_board` shows the agents, what they used, and their allowance. If the user wants to keep a part of the plan for the day, call `nightshift_set_allowance`.
6. **Show the list and the board URL** (`$NIGHTSHIFT_URL`, default `http://127.0.0.1:8080`). Ask the user to agree.
7. **Start the night.** After the user agrees, call `nightshift_start_night`. Then tell the user that they can go to sleep.

**During the work:** `nightshift_job_status` shows what the agent does now. When the user wants to stop, continue, or correct it, call `nightshift_control_job` with `pause`, `resume`, or `message`. To stop everything, call `nightshift_stop_all`.

Tell the user what to expect. Do not promise that every task will be completed:
- If a choice is easy to undo, Nightshift takes the safest option and puts the task in **Needs attention**.
- If an action is not easy to undo, Nightshift stops before it and puts the task in **Needs you**.
- When all agents are at a limit, the task waits in **Tonight** and continues by itself.
- With two or more agents, a different agent reviews each tested change. A problem that stays puts the task in **Needs attention**.
- A task at its time limit moves to **Needs more time**, so it does not block the others.

## How to Deliver the Morning Briefing

When the user returns and asks *"What did Nightshift finish?"*, *"Show my morning briefing"*, or *"Check Nightshift status"*:
1. Call `nightshift_morning_briefing` (or `nightshift briefing --json`).
2. Present a crisp executive summary grouped into:
   - **Waiting for your decision** (exact `actionId`, connector, endpoint, and preview — offer to approve/reject immediately on their reply)
   - **Completed with receipts** (for a code change: the branch in `job.changes.branch`, changed files, and test result; deterministic checks passed, critic score, artifacts)
   - **Needs attention / failures** (exact failure & checkpoint rollback status)
3. When the user asks for a pull request from a completed code change, call `nightshift_open_pull_request` with its `jobId`. Never call it without this request, because it pushes the branch.
4. When the user replies *"Approve the Draft PR"* or *"Reject the Draft PR"*, call `nightshift_decide_action` (`approve` or `reject`) and report the execution result.
