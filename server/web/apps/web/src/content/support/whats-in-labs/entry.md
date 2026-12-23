---
title: "What's in Labs?"
description: 'Labs in Settings holds experimental desktop features, all off by default, such as Statistics, Audit trail, One window for all computers, and helper agents.'
date: 2026-12-17
updated: 2026-12-23
author: drew-steadman
category: agents-and-models
keywords:
  - labs settings
  - experimental features
  - experiments
  - early access
  - helper agents setting
  - steer by default
  - bots in labs
heroImage: /support/agents-and-models/whats-in-labs/hero.png
draft: false
---

Labs is a page in **Settings** that holds experimental features. They're off until you turn them on, and any of them may change or be removed in a later release. This article lists what Labs contains in version 1.35.0 of the desktop app.

**Desktop app only.** The web app has no Labs page.

## Turn a Labs feature on or off

Open **Settings** and select **Labs** in the **System** group. Each feature has its own switch or menu. Turn it off again to go back to how the app worked before.

When you're signed in, most Labs choices are saved to your account, so they also apply on other computers where you sign in. **One window for all computers**, **Keep app code ready**, and the **Helper agents** settings apply only to the computer you set them on. If you're not signed in, your choices stay on this computer, and signing in doesn't carry them over.

Some features appear only for some accounts, so your Labs page may list fewer than this article.

## Experiments

| Setting                          | What it does                                                                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Statistics**                   | Adds a **Statistics** page to the sidebar with token, cost, and tool charts built from activity on this computer.                                                                                   |
| **Audit trail**                  | Adds an **Audit trail** page to the sidebar: a log of what agents did on this computer.                                                                                                             |
| **One window for all computers** | Lists tasks from your online paired computers in this window's sidebar, under their projects. Opening one still opens that computer's own window. The row shows only in a window for this computer. |
| **Keep app code ready**          | Windows open sooner after the first launch. The change applies the next time the app starts, and the row offers **Restart**. If windows can't open this way, the app turns it back off and says so. |

A sidebar page you turn on in Labs ends with a small flask icon.

The **Statistics** page in Labs shows only this computer's activity. It's not the **Statistics** page in the sidebar's context switcher, which shows usage for your account or organization. For both, see [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs).

## No longer in Labs

These features left Labs, so they have no switch there:

- "Steer by default" is now how the app works. In most Claude and Codex chats, a message you send while the agent works steers the current turn. To make it wait in the queue instead, change **When a turn is running** in **Settings** under **Models**. See [Steer or queue a message](/support/agents-and-models/steer-or-queue-a-message).
- "New Customize" is now how **Customize** looks.
- **Bots** don't have a Labs switch. When Bots are available on your account, the sidebar has a **Bots** section with Orchestrator and any Bots you add. If you hid that section, select **More** in the sidebar, then **Customize sidebar**, and turn on the switch beside **Bots** under **Sections**, then select **Save**. Bot modes, schedules, and triggers have no Labs switch either. See [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot) and [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode).

## Helper agents

**Use helper agents** lets the agent in a Code chat hand separate parts of a task to other agents, on the models you allow. It's **Off** by default. While it's on, Claude Code's and Codex's own subagents are off in that chat. For its choices, limits, and billing, see [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents).

## Related articles

- [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot)
- [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents)
- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
- [Steer or queue a message](/support/agents-and-models/steer-or-queue-a-message)
- [Settings worth reviewing once](/support/getting-started/settings-worth-reviewing)
