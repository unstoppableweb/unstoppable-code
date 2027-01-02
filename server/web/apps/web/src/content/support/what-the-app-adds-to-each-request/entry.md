---
title: 'What the app adds to each request'
description: 'The tools, memory, suggestions, and background jobs Unstoppable Code adds around your chats, what each one uses, and the settings that keep requests lean.'
date: 2026-12-17
updated: 2027-01-01
author: drew-steadman
category: agents-and-models
keywords:
  - token usage overhead
  - tools added to claude code
  - claude.ai connectors
  - next prompt suggestions cost
  - shorter command output rtk
  - reduce token usage
heroImage: /support/agents-and-models/what-the-app-adds-to-each-request/hero.png
draft: false
---

When you chat with Claude or Codex in Unstoppable Code, the app adds a few things to what the agent sees, and runs some short jobs of its own beside your chats. Each one is useful, and each one uses tokens, billed like the chat or job: your Claude or ChatGPT subscription, AI credits, or your AI gateway. This article lists them and the settings that control them.

## Tools the app adds

Every Claude and Codex chat gets the app's own tools beside the agent's built-in ones. A Code chat gets about 40 in version 1.36.x and about 30 in later versions, and a Work chat gets fewer. They cover:

- Memory, past chats, files, visuals, and comments on files.
- Watchers and wakeups, pull request status, and chat and worktree controls such as forking a chat.
- Finding and loading skills, plugins, and MCP servers that aren't loaded yet.
- In version 1.36.x, Code Graph tools in Code chats, which help agents find their way around code.
- Two action tools that reach many app features, such as the built-in browser and workflows.
- Asking you a question, in place of Claude's own tool.

Each tool's name and description is part of what the agent receives. Claude Code decides on its own whether to load full tool descriptions up front or look a tool up when needed. Codex receives the app's tools in full.

No setting removes the app's tools as a group. One setting changes which ones a chat gets: with **Use helper agents** in **Settings** under **Labs**, the helper agent tools appear only when it isn't **Off**. See [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents). Version 1.36.x has a second one, **Code Graph** in **Settings**. Choose **Selected projects** to give its tools only to chats in the projects you pick, or **Off** to remove them from every chat.

## Plugins, MCP servers, and connectors

Every plugin, skill, and MCP server a chat loads adds its own tools and descriptions. In **Customize**, **Always on** items load in every chat, and open chats pick up a change on their next turn. Set the ones you rarely use to **On demand**, so they load only when you or an agent need them, or to **Disabled**. See [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins).

**Deferred plugin loading**, in **Settings** under **Advanced**, lets agents find and turn on **On demand** items when a task needs them. You choose where it applies, and each chat can change it in its plugin picker.

When you sign in to Claude with your Claude subscription, Claude Code itself loads the connectors you added to your account on claude.ai. The app doesn't add them, and they don't load when a chat runs on AI credits, an API key, or an AI gateway. The app has no per-chat switch for them. To stop them loading, remove the ones you don't use from your claude.ai account.

## Memory

While **Use local memory** is on, most messages you send in a Code or Work chat carry a short memory excerpt: your saved notes for you and for the project, capped at about 16 KB. Agents read more with the memory tools when they need it. In an organization's projects, **Use organization memory** also adds relevant knowledge from your organization. Both are on by default, and both are in **Settings** under **Memory**. See [How local memory works](/support/agents-and-models/how-local-memory-works).

## Next prompt suggestions

After a Claude or Codex turn, the empty composer can show a likely next message. **Next prompt suggestions** is on by default.

- **Claude** chats use Claude Code's own suggestion feature. It reuses the prompt cache from the turn that just ended, so it adds little. Claude Code skips it on the first turn, in Plan mode, after an error, and near your usage limit. An open Claude chat picks up a change to the setting when its session next starts.
- **Codex** chats get one extra request from the app after each turn you start with a message. It runs on the chat's model at low effort, with the whole conversation as context, reusing the turn's cached context.

Both bill the same way as the chat. To turn them off, open **Settings**, select **Personalization**, and turn off **Next prompt suggestions** under **Suggestions**. See [Turn off in-app suggestions](/support/getting-started/turn-off-in-app-suggestions).

## Skill suggestions

While **Show suggestions** is on, the app looks for tasks you repeat across chats so it can suggest turning one into a skill. Once all your chats have been idle for a few minutes, it may send a model short excerpts of your earlier requests in groups, with the names and descriptions of your installed skills. It uses the **Memory** model while **Use local memory** is on, and otherwise your default chat model. To stop these scans, turn off **Show suggestions** in **Settings** under **Personalization**. See [Turn off in-app suggestions](/support/getting-started/turn-off-in-app-suggestions).

## Workflow run monitor

**Monitor workflow runs**, in **Settings** under **Advanced**, is set to **All runs** by default. An agent checks each new workflow run until it ends, on the **Workflow monitor** model. Each check sends a size-capped summary of the run that the app builds, not the run's files, so checks don't grow as a run goes on. See [Monitor workflow runs](/support/workflows/monitor-workflow-runs) for how often it checks and how to limit it.

## Shorter command output

**Shorter command output**, in **Settings** under **Advanced**, is on by default. Before the agent runs a shell command, the app passes it to RTK, a third-party tool bundled with the app. RTK rewrites the command so its output prints shorter, which saves tokens. If the rewrite fails or takes too long, the original command runs unchanged.

It applies in Claude and Cursor chats, in some other harnesses, and in workflow steps. It doesn't apply to Codex chats or to helper agents.

Condensed output can leave out lines the agent would otherwise see, such as parts of a long test log, and this can include error lines. The app doesn't check what RTK leaves out. If an agent seems to miss details, or a task needs the full output, turn **Shorter command output** off.

## Background jobs and their models

The app runs short jobs of its own: chat titles, summaries, schedules, branch names, commit messages, pull request text, code review notes, and memory upkeep. You choose their models in **Settings** under **Models**:

- **Small tasks model** covers chat titles, summaries, schedules, and other short jobs. That includes the summary a new chat starts from when you switch a chat between Claude and Codex with **Start new chat**. On **Automatic**, that summary runs on Claude Haiku.
- **Per-task models** has **Code review**, **Git writing**, **Memory**, **Orchestrator**, and **Workflow monitor**.

**Automatic** uses the job's built-in model and thinking level. Older per-job choices from earlier releases don't apply under it. When you updated, a model you had picked for code review, Orchestrator, or memory carried over. The **Small tasks model** and **Git writing** rows started on **Automatic**, unless you'd picked a local Ollama model for one of their jobs. **Workflow monitor** has no **Automatic**: it always uses the model shown.

Each job runs on your sign-in for its model's provider when you have one, not on the route its chat uses. Without that sign-in, it runs on AI credits when **When a usage limit is reached** is set to **Use credits automatically**, which sends the job's content through Unstoppable servers, or on your AI gateway when the job's model is a gateway model or your organization requires its gateway. If nothing can pay for it, the job doesn't run. See [Set default models](/support/agents-and-models/set-default-models).

**Worktree summary**, in **Settings** under **Advanced**, writes a summary of the whole worktree for its **Activity** panel. It's on by default.

## How to keep requests lean

- Set plugins and MCP servers you rarely use to **On demand** or **Disabled**.
- Remove claude.ai connectors you don't use.
- In version 1.36.x, set **Code Graph** to **Selected projects** or **Off** if your agents don't need it.
- Leave **Use helper agents** and Codex **Subagents** off unless you want them.
- Set **Monitor workflow runs** to **Failed runs only** or **Off**, or choose a lighter **Workflow monitor** model, and cancel runs that wait a long time.
- Turn off **Next prompt suggestions**, which saves the most in Codex chats.
- Turn off **Show suggestions** if you don't want skill suggestions.
- Keep **Shorter command output** on unless a task needs full output.
- Choose lighter models for **Small tasks model** and **Per-task models**.
- Keep memory notes short, and turn off **Worktree summary** if you don't read it.

## Related articles

- [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents)
- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
- [What's in Labs](/support/agents-and-models/whats-in-labs)
