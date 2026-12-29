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
2. **Dispatch via MCP (preferred) or CLI:**
   - **MCP:** Call `nightshift_delegate_jobs` with `{ jobs: [...] }`.
   - **CLI fallback:** Run `node apps/cli/dist/index.js run "<objective>" --title "<title>" --domain <engineering|research|content>`.
3. **Confirm concisely** to the user:
   - List each dispatched Job ID and title.
   - Remind them that irreversible external actions (merging PRs, posting to Slack) are staged for their Morning Briefing.
   - Share the Kanban / Morning Briefing dashboard URL (`$NIGHTSHIFT_URL`, default `http://127.0.0.1:8080`).

## How to Deliver the Morning Briefing

When the user returns and asks *"What did Nightshift finish?"*, *"Show my morning briefing"*, or *"Check Nightshift status"*:
1. Call `nightshift_morning_briefing` (or `nightshift briefing --json`).
2. Present a crisp executive summary grouped into:
   - **Waiting for your decision** (exact `actionId`, connector, endpoint, and preview — offer to approve/reject immediately on their reply)
   - **Completed with receipts** (deterministic checks passed, critic score, artifacts)
   - **Needs attention / failures** (exact failure & checkpoint rollback status)
3. When the user replies *"Approve the Draft PR"* or *"Reject the Slack post"*, call `nightshift_decide_action` (`approve` or `reject`) and report the execution result.
