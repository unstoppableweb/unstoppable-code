---
title: 'What is Plan mode?'
description: 'Plan mode has the agent write a plan for your review before it changes code. The app tracks each plan, its revisions, and what you do with it.'
date: 2026-11-04
updated: 2026-12-17
author: drew-steadman
category: planning-and-review
keywords:
  - plan mode
  - planning mode
  - tracked plans
  - plan before coding
  - review an agent's plan
  - plan revisions
heroImage: /support/planning-and-review/what-is-plan-mode/hero.png
draft: false
---

Plan mode is a chat setting that has the agent write a plan before it changes any code. The agent stops when the plan is ready, and nothing in your worktree changes until you decide what to do with it.

**Code projects only.** Plans belong to a worktree, so Work projects don't have Plan mode.

## When to use it

Plan first when a wrong start would cost you time: a new feature, a change across many files, or a change to your data model. Reading a plan is faster than reading a finished diff, and it's the cheapest moment to change direction.

For a small fix, skip it and ask the agent directly. When you type a long, multi-step request, the composer may suggest **Plan first?** so you can turn Plan mode on before you send.

## What a tracked plan is

Every plan the agent writes in Plan mode is saved as a tracked plan in its worktree. The worktree's **Plans** card lists them, and each one opens in a plan panel beside your chat.

A tracked plan is more than the text in the chat:

- **Revisions.** Each time the plan changes, the app saves a new numbered revision. You can open an older one to see how the plan changed.
- **Diagrams.** The **Diagram** tab can draw the plan's steps, the code before and after the change, and any data model changes.
- **Comments.** Select a passage or a diagram node to comment on it, then send your comments to the agent so it revises the plan.
- **Sharing.** Share a plan with your team, and teammates can comment on it from the web.

You can also track a plan you wrote elsewhere by importing a Markdown or text file.

## Three ways to act on a plan

When you're happy with a plan, you choose how it becomes code:

- **Implement Revision 1**, or the corresponding number, has the agent build that revision in the worktree's chat. It suits smaller, contained changes.
- **Workflow** runs the plan through a workflow, a saved series of steps that runs as one job. The built-in **Implementation (Autopilot)** workflow refines the plan, implements it, and tests the result. It suits bigger changes.
- **Copy** copies the plan's Markdown so you can use it anywhere.

When the plan is ready, the chat names the revision, for example **Implement Revision 1?**, or asks **Implement this plan?** if the number isn't known. It offers **Yes, implement this plan** or **Run it as a workflow**. The plan's **Execute** menu offers the same two ways to start, from the **Latest** revision.

There's no separate approve step. Implementing a plan or running it as a workflow marks it approved, and the plan's status then follows the work. [Implement a plan](/support/planning-and-review/implement-a-plan) lists each status.

## Which agents can plan

Plan mode works in Claude, Codex, and Ollama chats. In Cursor, Copilot, and OpenCode chats, the same item in the **+** menu is named **Read-only mode**. It also has the agent plan without changing files.

You can read, comment on, and share a plan from a Cursor chat, but you can't implement it or run it as a workflow from the app. Use **Copy** instead.

## Put Plan mode to work

- [Plan a change with Plan mode](/support/planning-and-review/plan-a-change-with-plan-mode)
- [Comment on a plan](/support/planning-and-review/comment-on-a-plan)
- [Implement a plan](/support/planning-and-review/implement-a-plan)
- [Share a plan with your team](/support/planning-and-review/share-a-plan-with-your-team)
