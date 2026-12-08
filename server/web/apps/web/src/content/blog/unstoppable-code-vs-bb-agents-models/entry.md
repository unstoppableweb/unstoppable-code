---
title: 'Unstoppable Code vs bb (2026): Which Agents and Models You Can Run'
seoTitle: 'Unstoppable Code vs bb (2026): Agents and Models'
description: 'Unstoppable Code vs bb for Claude Code and Codex. Compare agent setup, model billing, and what happens when you hand a task to a second agent.'
date: 2026-12-07
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs bb',
    'bb coding agents',
    'claude code and codex',
    'bb custom ACP agents',
    'bring your own subscription',
  ]
heroImage: /blog/unstoppable-code-vs-bb-agents-models/cover.webp
draft: false
---

**Unstoppable Code runs Claude Code and Codex on provider subscriptions. It also supports hosted models on AI credits and local models through Ollama. bb runs agent CLIs such as Claude Code and Codex with your existing credentials and lets you add agents through ACP.**

## The Short Answer

|                                  | Unstoppable Code                                                    | bb                                                                        |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Start with Claude Code and Codex | Connect your Claude and ChatGPT accounts in the desktop app         | Install and sign in to the provider CLIs on the machine that runs bb      |
| Run a model                      | Hosted models on AI credits or local models through Ollama          | Pick a model available through the agent you run                          |
| Bring in a second agent          | Start a new Claude Code or Codex chat with a summary from the first | Start a separate thread with another provider and pass it a review prompt |
| Where the app runs               | Desktop on your computer, or hosted web chats that use credits      | bb server on a machine you run                                            |

## Which agents and models can you run?

In Unstoppable Code, go to **Settings → Accounts** and connect your Claude or ChatGPT account. If you want to run a model on your own computer, use Ollama. Use the model picker to choose a hosted model you can run on AI credits. [Connect your AI models](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model).

bb starts from the tools you already use on the command line. bb supports Claude Code and Codex as well as Pi. Its Agent Client Protocol (ACP) plugin supports Cursor, OpenCode, Grok Build, Hermes Agent, and oh-my-pi (listed as omp). Install and sign in to the provider CLIs on the host. You choose the agent per thread. For agents that use ACP, bb lets you add custom agents through `customAgents`. For an agent listed in the ACP registry, you can use `bb acp add <agent-id>`. [bb setup guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/packages/bb-app/README.md) and [bb configuration guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/configuration.md).

## Hand the same bug fix from Claude Code to Codex

Say your checkout form submits twice when someone double-clicks. Ask Claude Code to prevent the second submission and write a regression test. Then ask Codex in either tool to read the patch and check whether the test would fail against the old code.

To hand off the work in Unstoppable Code, start a new Codex chat from the Claude Code chat. The Codex chat gets a summary of the work so far. [Switch between Claude Code and Codex](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model).

In bb, start with Claude Code in a [worktree](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026). Ask Claude Code to start a separate review thread with Codex. Tell Claude Code to send Codex the diff. The reviewer can report back to the first thread. [bb agent orchestration guide](https://getbb.app/guides/orchestrate-coding-agents).

## What do you pay for?

The Unstoppable Code desktop app and self-hosted bb are free to use. If you run the example with your existing Claude and ChatGPT plans in Unstoppable Code, your provider limits still apply. With bb, you pay your own agent providers. Unstoppable Code also sells AI credits for hosted models, and its hosted web chats use those credits. A local Ollama model uses your own hardware and requires neither a model subscription nor AI credits. [Unstoppable Code billing guide](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) and [bb homepage](https://getbb.app/).

## Which one should you pick?

Pick Unstoppable Code if you're setting up Claude Code and Codex in a [desktop app](/blog/categories/ai-agents/article/what-is-unstoppable-code) and want to carry a summary from one chat to the next. It's also a fit if you want to keep your provider plans and have a credit-funded or local model option available.

Pick bb if you already keep your agent CLIs set up and want those same tools in one workspace. Its ACP configuration is useful if a particular agent is part of your workflow, and separate threads make sense if you want the builder to send work to a reviewer and get a reply.

## Frequently Asked Questions

**Can I use Claude Code and Codex in both apps?** Yes. In Unstoppable Code, connect the accounts in the desktop app. In bb, sign in to the installed CLIs on the host.

**Can I add a custom agent to bb?** Yes. Register an ACP-compatible agent through customAgents or add a listed agent with bb acp add <agent-id>.

**Does running a model on my own computer use Unstoppable Code credits?** A local Ollama model uses your own hardware. AI credits pay for hosted model usage.

## Sources

- Unstoppable Code [model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), [agent switching](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model), [billing guide](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) and [homepage](https://unstoppable.ai/).
- bb [setup guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/packages/bb-app/README.md) and [configuration guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/configuration.md), pinned at `b0ddaad`.
- bb [agent orchestration guide](https://getbb.app/guides/orchestrate-coding-agents) and [homepage](https://getbb.app/).
