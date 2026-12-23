---
title: 'Set default models'
description: 'Choose the model and thinking level new chats start with, and pick models for small tasks, code review, git writing, memory, and Orchestrator.'
date: 2026-11-03
updated: 2026-12-23
author: drew-steadman
category: agents-and-models
keywords:
  - default model
  - change default model
  - feature models
  - chat title model
  - small tasks model
  - model settings
heroImage: /support/agents-and-models/set-default-models/hero.png
draft: false
---

New chats start on a default model, so you don't have to pick one every time. You can also choose the models the app uses for its own jobs, such as naming chats and writing commit messages. You can still change the model in any chat. See [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).

## Set the default for new chats

1. Open **Settings** and select **Models**, in the **Agents** group.
2. Under **Default**, choose a model in **Default model**. New chats start with it, in Code projects and in Work in Unstoppable Code alike.
3. Choose how much the model thinks in **Thinking**. Models that don't reason have no thinking level.

When credits can pay for your chats, the section also shows **Model on credits**: the model new chats use when they run on AI credits, such as when no subscription you've connected can run them. Leave it on **Automatic** to let the app pick, or choose a model. If your own AI gateway stands in for credits, the row is **Model on your AI gateway** instead. To learn how credits work, see [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

If a model preset's **Default model** is **Use chat default**, it uses this default too. Each chat with that preset takes the default when it starts. See [Create and share model presets](/support/agents-and-models/create-custom-agents).

## Choose a model for small tasks

The app runs short jobs in the background: chat titles, summaries, schedules you describe in words, and similar work. They rarely need your most capable model. Under **Default**, set **Small tasks model**:

- **Automatic** uses each job's own built-in model, a light one the app picks for that job.
- Or choose a model, including a local Ollama model. Schedules and If Commands still use a hosted model when you pick a local one.

## Choose models for specific jobs

Under **Per-task models**, choose a model for each of these jobs:

- **Code review** writes review annotations and diagrams.
- **Git writing** writes branch names, commit messages, and pull request text.
- **Memory** consolidates and rebuilds your local memories.
- **Orchestrator** runs new Orchestrator chats. When Bots are available on your account, this row moves to **Default Bot model** in a **Bots** section, which sets the model new Bot chats start with. See [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot).
- **Workflow monitor** reports on workflow runs: their health, time left, and recommendations.

For each row except **Workflow monitor**, choose **Automatic** for the job's built-in model, **Same as default** to follow your **Default model**, or a specific model. **Workflow monitor** always uses the model you pick. To limit automatic monitoring to failed runs, or to stop it, open **Settings**, select **Advanced**, and set **Monitor workflow runs** to **Failed runs only** or **Off**. You can still start monitoring from a run's details.

When you're signed in, **Model routing** at the end of the page estimates what automatic model routing would have saved on your own chats.

## Next steps

- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model)
