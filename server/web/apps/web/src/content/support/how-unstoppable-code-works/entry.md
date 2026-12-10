---
title: 'How Unstoppable Code works'
description: 'What you do in Unstoppable Code day to day: run agents in parallel worktrees, plan and review their work, automate with Workflows, and check in remotely.'
date: 2026-10-19
updated: 2026-11-04
author: drew-steadman
category: getting-started
keywords:
  - what is Unstoppable Code
  - how to use Unstoppable Code
  - run AI coding agents in parallel
  - Cowork projects
heroImage: /support/getting-started/how-unstoppable-code-works/hero.png
draft: false
---

Unstoppable Code is a desktop app for macOS and Windows that runs AI agents on your computer. You give each agent a task, it works in its own copy of your project, and you review what it did.

This article covers what you do with the app day to day. For the bigger picture of why it exists, read [Why Choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code) on our blog.

## Run several tasks at once

Each task is a chat with an agent. In a Code project, every new task also gets its own worktree: a separate copy of your repository on its own branch, so one task's changes stay apart from another's.

Select **New task** at the top of the sidebar and describe the work. While that agent works, start another task. Each agent changes only its own worktree, so they do not overwrite each other.

## Plan before the agent writes code

In a Code project, turn on **Plan mode** from the composer's **+** menu. The agent drafts a plan and waits for your review before it changes any code.

Open the plan and comment on any passage. A button such as **Submit 3 comments** sends your comments to the agent. The composer names the revision, for example **Implement Revision 1?**, or asks **Implement this plan?** if the number isn't known. Choose **Yes, implement this plan**, or **Run it as a workflow**. To start from the desktop plan panel instead, select **Latest**. Neither action starts from a numbered selection, even if the number matches the latest revision. You can still use **Open** to return to an existing chat or run when available.

## Review the changes

When the agent finishes, open its changes in the diff view. Comment on any line and send the comments to the agent, the same way as plan comments. When the work looks right, select **Create PR**. The app commits and pushes what it needs to, then opens a pull request.

For a second opinion, run the bundled **Code Review (Multi-Provider)** workflow. It reviews the changes with both Claude and GPT models and can post its findings as pull request comments.

## Automate with Workflows

**Workflows** in the sidebar holds the work that runs on your behalf. The app names each kind of workflow by how it starts:

- A **Scheduled** workflow runs a chat or another workflow on a schedule, or once at a set time.
- An **On demand** workflow is a saved series of steps, such as agents, scripts, and checks, that runs as one job. Start one with **Workflow** in a new task's **+** menu, from a plan, from a hook, or from a scheduled workflow.
- A **Watcher** waits for one event, such as a workflow run ending, then sends a message to a chat so it can continue. Agents usually create them for you.

Its three tabs show them in different ways. **Runs** lists what ran and what is running, **Schedule** shows scheduled workflows on a calendar, and **Library** lists your workflows. To create one, open the **Schedule** or **Library** tab, select **New workflow**, then choose **On a schedule** or **When you start it**.

To react to pull request events, such as failing checks, merge conflicts, or new review comments, add a hook in the project's settings under **Hooks**.

## Check in from anywhere

With [Remote Control](/products/remote-control), you can follow your agents and answer their questions from a browser or the mobile app. Your agents still run on your computer, so keep the desktop app open while you are away.

## Use Work for tasks without code

Work in Unstoppable Code is for tasks that are not code, such as writing, research, and reports. A Work project holds files and chats, with no branches or worktrees. When you add a folder that is not a git repository, it becomes a Work project. When you create a new project, choose the **Cowork** type.

You can also switch the whole app to Work mode, which uses plain language and keeps developer controls one step away. Open **Settings**, go to **General**, and change **Mode**. The [Work page](/work) shows what Work is built for.

## What is free, and how agents run

Unstoppable Code is free to download and use, and you don't need a subscription from us. What you may pay for is the model your agents run on, and you can supply one in three ways:

- **Your own subscription.** Use your Claude, ChatGPT, or Cursor subscription to run Claude Code, Codex, or Cursor on a plan you already have.
- **Local models.** Run models on your own computer through Ollama.
- **AI credits.** Buy AI credits when you need them. They can also keep a chat going when you reach a Claude or Codex usage limit.

[Is Unstoppable Code free?](/support/accounts-and-billing/is-unstoppable-code-free) covers what you may pay for, and [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits) explains how the two kinds of usage work together.

## Next steps

- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model) so your agents have a model to run.
- [Start your first task](/support/getting-started/start-your-first-task) to try it on a real project.
- The [Glossary](/support/getting-started/glossary) defines the terms in this article.
