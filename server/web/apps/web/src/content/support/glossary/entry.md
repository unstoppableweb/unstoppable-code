---
title: 'Glossary'
seoTitle: 'Unstoppable Code glossary: terms and definitions'
description: 'Plain definitions of the words Unstoppable Code uses, from project, worktree, and chat to Workflows, Plan mode, and AI credits.'
date: 2026-10-19
updated: 2026-12-28
author: drew-steadman
category: getting-started
keywords:
  - Unstoppable Code glossary
  - Unstoppable Code terms
  - what is a worktree
  - workspace or project
  - what is Cowork
  - agents or model presets
  - core concepts and vocabulary
heroImage: /support/getting-started/glossary/hero.png
draft: false
---

This glossary defines the words Unstoppable Code uses in the app and in these help articles. Each word means the same thing everywhere, on both sides of the app: Code for software projects, and Work in Unstoppable Code for work without code.

- **Account connection**: An MCP server connection saved to your Unstoppable Code account, so each signed-in device can use it.
- **[Agent](/support/agents-and-models/connect-claude-codex-or-a-local-model)**: The AI that does the work in a chat.
- **[AI credits](/support/accounts-and-billing/ai-credits-and-usage-limits)**: Credits on your Unstoppable Code account. They run hosted models and can keep a chat going when a Claude or Codex usage limit runs out.
- **[AI gateway](/support/agents-and-models/connect-an-ai-gateway)**: A service, such as OpenRouter or LiteLLM, that offers many models through one URL and one API key. Connect one in **Settings** under **Providers**, and its models appear in the model picker. The gateway bills its owner, so those models don't use AI credits.
- **[Bot](/support/agents-and-models/create-and-run-a-bot)**: An assistant you name and give a standing job, such as reviewing pull requests. It works across your projects by starting and watching tasks in them, and it can start on a schedule or when something happens. Orchestrator is the default Bot.
- **Chat**: A conversation with an agent. In a Code project, each chat runs in a worktree.
- **Customize**: Where you browse and add plugins, MCP servers, skills, collections, and model presets.
- **[Harness](/support/agents-and-models/choose-which-harness-runs-a-model)**: The agent program that runs a model and its tools in a chat, such as Claude Code, Codex, or Cursor. Some models can run on more than one harness.
- **[Helper agents](/support/agents-and-models/helper-agents-and-subagents)**: Separate agents that the agent in a Code chat can hand part of a task to, each on a model it picks from the ones you allow. Turn them on with **Use helper agents** in **Settings** under **Labs**. They're off by default. Claude Code and Codex have their own subagents, which work differently.
- **[Hook](/support/workflows/react-to-code-events-with-hooks)**: An action that runs when a commit or pull request event happens, such as a failed check or a new review. Set hooks up in project settings under **Hooks**.
- **[Labs](/support/agents-and-models/whats-in-labs)**: A page in **Settings** with experimental features. You turn each one on or off there, and any of them may change or be removed in a later release.
- **[Model preset](/support/agents-and-models/create-custom-agents)**: A model saved with your own instructions and plugins. Pick one from the **Model presets** group in a model picker, or use it in a workflow. To create one, open **Customize**, select **Add**, then **New model preset**. **Customize** used to list them as Agents.
- **[Multi-account proxy](/support/accounts-and-billing/use-several-subscription-accounts)**: Runs your Claude and Codex chats on several subscription accounts, so work continues on another account when one reaches its limit. It runs on your computer or on a server you run. Set it up in **Settings** under **Providers**.
- **Orchestrator**: A built-in assistant that operates the app for you. Ask in plain language, and it changes settings, sets up workflows, opens projects, and more. Formerly called App Advisor.
- **Plan mode**: A chat setting that has the agent draft a plan for your review before it changes code. Turn it on from the composer's **+** menu in a Code chat.
- **Project**: The folder or repository your agents work in. A Code project holds one or more git repositories, and a Work project holds files with no git features.
- **[Remote control](/support/remote-and-teams/use-remote-control)**: Follow your agents and answer their questions from a browser or the mobile app while the desktop app runs on your computer.
- **[Subagent](/support/agents-and-models/helper-agents-and-subagents)**: An agent that Claude Code or Codex starts inside a chat to handle part of a task. It's a feature of those agents, not of Unstoppable Code, and it bills like the chat it runs in.
- **[Watcher](/support/workflows/get-notified-with-watchers)**: Waits for one event, such as a chat finishing its turn or a workflow run ending, then sends a message to a chat so it can continue. Agents usually create watchers.
- **Work**: The side of Unstoppable Code for work without code: chats, notes, and connected tools. Parts of the app label it **Cowork**.
- **[Workflow](/support/workflows/what-are-workflows)**: A job that runs on your behalf. The app names each kind by how it starts. A **Scheduled** workflow runs a chat or another workflow on a schedule, or once at a set time. An **On demand** workflow is a saved series of steps, such as agents, scripts, and checks, that you, a plan, or a hook starts. A **Watcher** waits for one event, then sends a message to a chat.
- **Workflows**: The sidebar area for work that runs on your behalf, with the **Runs**, **Schedule**, and **Library** tabs.
- **Worktree**: A separate copy of a repository on its own branch, so one task's changes stay apart from another's. Worktrees are for Code projects only.

## Next steps

To see how these pieces fit together, read [How Unstoppable Code works](/support/getting-started/how-unstoppable-code-works). Then [start your first project](/support/getting-started/start-your-first-project) and [start your first task](/support/getting-started/start-your-first-task). For a list of every feature, see the [Feature guide](/support/getting-started/feature-guide).
