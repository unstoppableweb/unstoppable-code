---
title: 'Unstoppable Code vs Diri (2026): Which Agents and Models Can You Run?'
seoTitle: 'Unstoppable Code vs Diri (2026): Agents and Models'
description: 'Unstoppable Code vs Diri for Claude Code and Codex. Compare app setup, agent handoffs, OpenCode support, and what you pay for model usage.'
date: 2026-12-07
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - unstoppable code vs diri
  - diri supported agents
  - claude code and codex
  - diri opencode
  - switch from claude code to codex
heroImage: /blog/unstoppable-code-vs-diri-agents-models/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to pass a task from Claude Code to Codex with a chat summary.** Choose Diri if you want to run Claude Code alongside OpenCode. [Unstoppable Code switching guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) · [Diri supported agents](https://diri.sh/docs/agents/)

## The Short Answer

| What you want to do                      | Unstoppable Code                                                                                       | Diri                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Start Claude Code or Codex               | Connect your Claude or ChatGPT account in Settings and choose a model for the task.                    | Install and authenticate the agent CLI, then launch it from Diri. |
| Choose where the model comes from        | Use a connected subscription, buy AI credits for hosted models or set up a local model through Ollama. | Choose the model and provider through the CLI you launch.         |
| Give Codex work that Claude Code started | Switch to a Codex model and start a new chat with a summary of the Claude conversation.                | Start a Codex session and give it the relevant context.           |

[Unstoppable Code model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Unstoppable Code switching guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) · [Diri quickstart](https://diri.sh/docs/quickstart/) · [Diri supported agents](https://diri.sh/docs/agents/)

## Where you choose the agent and model

In Unstoppable Code, open **Settings → Accounts** to connect your Claude or ChatGPT account. Pick a model before sending your first message. The picker identifies models that run on AI credits. [Unstoppable Code model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

For Diri, first install the coding agent's command-line program (CLI). Sign in or configure its provider. Then launch the agent from Diri. The CLI handles model choice, so the commands or settings you use depend on the agent you picked. [Diri quickstart](https://diri.sh/docs/quickstart/) · [Diri supported agents](https://diri.sh/docs/agents/)

## Try the same handoff in both apps

Say you're changing a CSV importer on a Mac. Ask Claude Code to add a regression test for a quoted field that spans two lines, then ask Codex to inspect the patch and run the focused test. Use the same repo and provider accounts in both apps. Start from the same commit for each trial.

In Unstoppable Code, open the Code project that contains your repo and start a Claude task. The task gets its own [git worktree](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026). Once Claude finishes, pick a Codex model and accept **Start new chat**. Codex gets a summary and the changes stay in place. Give Codex the test path and ask it to check the diff against the original commit. You can still open the Claude chat if you need the exact wording of an earlier decision. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Unstoppable Code switching guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)

In Diri, launch Claude Code in its own worktree. When it finishes, start Codex in the same worktree and give it the patch, original commit and test path, plus any decisions from the Claude session that it needs to review the patch. [Diri quickstart](https://diri.sh/docs/quickstart/) · [Diri worktrees](https://diri.sh/docs/worktrees/)

Compare how much context you had to type again. If the summary leaves out a decision that affects the review, add that detail before judging what Codex found. There’s also a [closer look at how Unstoppable Code runs coding and review agents](/blog/categories/ai-agents/article/what-is-unstoppable-code).

## What do the apps and models cost?

Both desktop apps are free. With the same Claude and ChatGPT subscriptions in the trial above, your providers still set the usage limits. Unstoppable Code also lets you buy AI credits for hosted models or run an Ollama model locally without a subscription or credits. In Diri, any model charges follow the accounts or provider access you've configured for the CLI. [Unstoppable Code homepage](https://unstoppable.ai/) · [Unstoppable Code billing guide](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Diri pricing FAQ](https://diri.sh/)

## Which one should you pick?

Choose Unstoppable Code when the CSV task involves decisions that need to carry over into the review. Read the handoff summary before sending Codex to check the patch. Choose Diri to keep the terminal agents your team already runs. Give the reviewer the starting commit and the test path in the same checkout.

## Frequently Asked Questions

**Can I use Claude Code and Codex in both apps?** Yes. Connect the accounts in Unstoppable Code Settings or launch the installed, authenticated CLIs from Diri.

**Does Unstoppable Code copy the whole Claude conversation into Codex?** Codex starts a new chat with a summary. The original Claude chat stays available.

## Sources

Official pages checked December 7, 2026.

- [Diri homepage and pricing FAQ](https://diri.sh/)
- [Supported agents in Diri](https://diri.sh/docs/agents/)
- [Quickstart for Diri](https://diri.sh/docs/quickstart/)
- [Worktrees and review in Diri](https://diri.sh/docs/worktrees/)
- [Unstoppable Code homepage](https://unstoppable.ai/)
- [Set up models in Unstoppable Code](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Switch between Claude and Codex in Unstoppable Code](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Billing guide for Unstoppable Code](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
