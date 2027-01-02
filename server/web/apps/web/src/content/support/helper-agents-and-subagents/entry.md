---
title: 'Helper agents and subagents'
description: 'How Claude and Codex subagents differ from helper agents: when each starts, which model it uses, how it is billed, and where to read what it did.'
date: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - claude subagents
  - codex subagents
  - use helper agents
  - allowed models for subagents
  - delegate a task to another model
  - subagent transcript
heroImage: /support/agents-and-models/helper-agents-and-subagents/hero.png
draft: false
---

An agent can hand part of a task to another agent. Subagents are a feature of Claude Code and Codex: they run inside the chat's own agent. Helper agents are a feature of Unstoppable Code: each one is a separate agent that the app starts, on a model the chat's agent picks.

**Code projects only.** Helper agents work in Code chats that run in a worktree, a separate copy of your repository for one task. They don't run in Work, Orchestrator, or the workflow editor.

## Compare them

|                        | Subagents                                                                     | Helper agents                                                                              |
| ---------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Whose feature          | Claude Code or Codex                                                          | Unstoppable Code                                                                           |
| How to turn on         | Claude: available by default. Codex: the **Subagents** switch, off by default | **Use helper agents** in **Settings** under **Labs**, off by default                       |
| When one starts        | When Claude Code or Codex decides to start one                                | When the chat's agent hands work to a helper, as the mode you chose allows                 |
| Model                  | Chosen by Claude Code or Codex, often the chat's own model                    | Chosen by the chat's agent for each helper, from the models **Allowed models** permits     |
| Where it runs          | Inside the chat's agent program                                               | Its own agent program, on the harness its model needs                                      |
| Billing                | The chat's own sign-in, AI credits, or AI gateway                             | The billing source for the helper's model, for the same person or organization as the chat |
| Usage limits           | Count toward the chat's account                                               | A helper on your subscription counts toward that subscription, like any chat               |
| Where to read its work | Steps in the chat, and the **Subagents** panel                                | The **Subagents** panel                                                                    |

You use one kind or the other in a chat, not both. While helper agents are on, the app turns off Claude Code and Codex subagents in that chat, so every hand-off goes through a helper. Helpers can't start Claude Code or Codex subagents either.

## Subagents in Claude and Codex chats

In a Claude chat, Claude Code starts subagents with its own tool when it decides a task needs one. It picks the model: the one a subagent definition names, or the chat's model. On your Claude subscription, the app doesn't change that choice. On an [AI gateway](/support/agents-and-models/connect-an-ai-gateway), the app points Claude Code's model names at your gateway's models of the same kind, so subagents usually stay on the gateway. A subagent definition that names a full built-in model ID isn't mapped.

Codex starts subagents only when you allow it. Open **Settings**, select **Providers**, open Codex, and turn on **Subagents**. Its description reads "Let Codex delegate work, which may use more tokens." It applies to Codex chats, Orchestrator chats, and workflows from the next turn. **Maximum concurrent subagents** caps how many run at once. Leave it empty to use Codex's own default.

Orchestrator chats on Codex can use subagents by default, even while the switch shows off. Turning the switch on and then off turns them off for Orchestrator too.

The app doesn't read Codex agent role files, such as the ones in a `.codex/agents` folder. Codex loads them itself, under its own rules for user and project settings, so whether a role in your project applies is up to Codex. Codex uses a project's own roles only when you trust that project in Codex. Roles matter only in chats where Codex subagents are on and helper agents are off.

## Helper agents

Helper agents are in **Settings** under **Labs**, and they're off unless you turn them on. Set **Use helper agents** to one of these:

- **Off** starts no helpers. This is the default.
- **Only when requested** tells the agent to start a helper only when you ask for one, for example when you ask for another model or a second opinion. It's guidance to the agent, not a hard limit.
- **When useful** lets the agent start helpers on its own for separate pieces of work.

The setting applies to new turns. While it's on, more rows appear:

- **Allowed models** chooses which models and billing options helpers can use: **All models** or **Selected models**. The row calls helpers subagents, but it doesn't affect Claude Code or Codex subagents. It applies when a helper starts or starts another turn, and it allows nothing your organization's model policy or billing doesn't already allow.
- **Helpers at once** sets how many helpers can work at the same time in one chat, from 1 to 64. The default is 5. Any extra wait their turn.
- **Helpers can hire helpers** sets whether helpers can start helpers of their own, and how many layers deep. The default is **1 (no, only the main agent)**.

The chat's agent names a model for each helper. The list it chooses from recommends the chat's own model, and it can also use a [model preset](/support/agents-and-models/create-custom-agents) you saved. Each helper runs as its own Claude Code, Codex, or other agent program, in an **Isolated worktree** or **Shared with parent**. On Windows, Codex helpers run without the Codex sandbox and follow the chat's approval settings.

When two or more helpers are working, the list of background work above the chat's composer offers **Stop all helper agents**. Select it, then **Stop all**. Stopping the chat's turn doesn't stop helpers that are already working.

## Billing and usage limits

Subagents bill exactly like the chat they run in, and they count toward the same usage limits.

Helpers use the same billing sources as chats, chosen for each helper's model:

- **Your subscription** pays for a model from a provider you've signed in to, such as your Claude or ChatGPT subscription, and counts toward its usage limits.
- **AI credits** pay for hosted models, including models from other providers, from your own credits or your organization's.
- **An AI gateway** sends the request to your gateway, and the gateway's provider bills it, not AI credits.
- **Cursor** helpers use your Cursor account only.

To keep helpers off a billing source, keep **All models** under **Allowed models** and turn that option off under **Providers and billing**. Or choose **Selected models** and turn the option off under each model you select. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

## Use them efficiently

Each subagent or helper starts with its own context, so it reads what it needs again. Hand off work that is separate and well defined, such as a review of one module, and avoid starting several for the same question.

## Read what they did

Open the **Subagents** panel: select **Add panel** in the main panel bar, then **Subagents**. It lists the chat's helpers and subagents. Subagents show **Claude subagent** or **Codex subagent**, and helpers show **Isolated** or **Shared**. Select one, then **Open chat** to read its conversation. Subagent steps also appear in the chat itself. A chat without any shows "This chat hasn't started subagents".

## Related articles

- [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort), including Claude Code aliases such as opusplan
- [What the app adds to each request](/support/agents-and-models/what-the-app-adds-to-each-request)
- [Create and share model presets](/support/agents-and-models/create-custom-agents)
- [What's in Labs](/support/agents-and-models/whats-in-labs)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
