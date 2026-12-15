---
title: 'Unstoppable Code vs Diri (2026): Setup and Install'
seoTitle: 'Unstoppable Code vs Diri: Setup and install'
description: 'Compare desktop requirements and the steps to give Claude Code or Codex its first task in an existing Git repository.'
date: 2026-12-13
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri',
    'install diri',
    'diri setup',
    'install unstoppable code',
    'ai coding setup',
  ]
heroImage: /blog/unstoppable-code-vs-diri-setup-install/cover.webp
draft: false
---

**If a teammate needs to make their first agent-assisted fix in an existing Git repo, choose Unstoppable Code for provider sign-in in the app and a separate worktree for each Code task. Choose Diri if they already have Claude Code or Codex signed in locally and want to reuse that setup.** [Unstoppable Code model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Code tasks](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Diri quickstart](https://diri.sh/docs/quickstart/)

## The short answer

| Setup step                   | Unstoppable Code                                                                                                                                                                                                                                                              | Diri                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Get the desktop app          | [Unstoppable download page](https://unstoppable.ai/download)                                                                                                                                                                                                                  | [GitHub Releases](https://github.com/cristicretu/diri/releases)                                                                                 |
| Check desktop compatibility  | Apple silicon or Intel Mac, Windows x64, Linux release packages for x64 and arm64. [Install guide](https://unstoppable.ai/support/getting-started/install-the-app)                                                                                                            | Diri 2.x supports macOS 14 or later. It also ships for Windows x86_64 and Linux x86_64 or arm64. [Install guide](https://diri.sh/docs/install/) |
| Connect Claude Code or Codex | Sign in through **Settings → Providers**. [Model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)                                                                                                                               | Install the CLI and sign in with the agent’s own account flow. [Quickstart](https://diri.sh/docs/quickstart/)                                   |
| Give the agent a Git repo    | Add a local checkout or clone a repository from the app. A new Code task gets its own worktree. [Projects](https://unstoppable.ai/support/getting-started/start-your-first-project) · [Code tasks](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) | Choose the local checkout. Start in the existing folder or use a separate worktree. [Quickstart](https://diri.sh/docs/quickstart/)              |

## Which one should you pick?

### Install Unstoppable Code and start a Code task

1. Download the build for your operating system and processor and open the installer. [Install guide](https://unstoppable.ai/support/getting-started/install-the-app)
2. In **Settings → Providers**, sign in to Claude or Codex. Use the model picker when you start the task. [Model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
3. Add an existing checkout or clone from a repository URL. Select **New task** and send the prompt to start the agent in its own worktree and branch. [Projects](https://unstoppable.ai/support/getting-started/start-your-first-project) · [Code tasks](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

For a first task, ask the agent to fix one outdated command in the README. Give it the path and tell it which command you expect to see. That leaves a small change you can verify before handing it a broader task.

### Install Diri and start a session on a Mac on a Mac

1. Get the build from GitHub Releases. [Install guide](https://diri.sh/docs/install/) · [GitHub Releases](https://github.com/cristicretu/diri/releases)
2. Install Claude Code or Codex and sign in if you haven’t already. [Quickstart](https://diri.sh/docs/quickstart/)
3. Choose the checkout and start the session there or in a separate worktree. Pick the agent and give it the same README task. [Quickstart](https://diri.sh/docs/quickstart/)

## FAQ

**Can I use a checkout I already have?** Both apps accept an existing Git folder. Diri’s Mac quickstart also lets you start the session in a separate worktree. [Diri quickstart](https://diri.sh/docs/quickstart/) · [Unstoppable Code project setup](https://unstoppable.ai/support/getting-started/start-your-first-project)

## Related reading

- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [AI IDEs for running multiple agents](/blog/categories/developer-tools/article/best-ai-ides-for-multiple-coding-agents)

## Sources

- [Unstoppable Code download](https://unstoppable.ai/download) and [install guide](https://unstoppable.ai/support/getting-started/install-the-app)
- [Unstoppable Code projects](https://unstoppable.ai/support/getting-started/start-your-first-project) · [model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Code tasks](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Diri install guide](https://diri.sh/docs/install/) and [quickstart](https://diri.sh/docs/quickstart/)
