---
title: 'Choose which harness runs a model'
description: 'Pick whether Claude, Codex, or another harness runs a model from the model picker or your AI gateway settings, and switch a chat that has started.'
date: 2026-11-03
updated: 2026-12-28
author: drew-steadman
category: agents-and-models
keywords:
  - switch between claude and codex
  - change harness
  - default harness
  - run a model in cursor
  - continue chat with another model
heroImage: /support/agents-and-models/choose-which-harness-runs-a-model/hero.png
draft: false
---

A harness is the agent program that runs a model and its tools, such as Claude, Codex, Cursor, GitHub Copilot, OpenCode, or Antigravity. Some models can run on more than one harness. For example, many hosted models that run on AI credits can run on Claude or on Codex. You choose the harness for each model, and you can move a chat that has started to another harness.

## Before you start

- To use a harness other than Claude or Codex, connect it first in **Settings** under **Providers**. See [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model).

## Change the harness from the model picker

1. In the composer, open the model picker. See [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).
2. Hover over the model. The harness icon at the right of its row turns into **•••**. Select it.
3. Under **Harness**, choose the harness that should run the model.

The choice is saved for that model, so new chats that use it start on the harness you picked. The same menu can also show **Usage billing**, where you choose whether this chat runs on your subscription or on **AI Credits**. For a model that can run on one harness only, the menu has no **Harness** choice, and it opens only when it can offer **Usage billing**.

Settings has no separate page for default harnesses. The model picker is where you set them.

## Set the harness for an AI gateway model

Models from your AI gateway run on Claude or Codex. To change one:

1. Open **Settings** and select **AI gateway** under **Personal**, or under your organization's name for its gateways.
2. Expand the gateway's row, or select **Edit** in its menu.
3. Under **Models**, select **Edit** beside the model.
4. Under **Harness**, choose **Claude** or **Codex**, then select **Save**.

See [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway).

## Switch a chat that has already started

Before a chat's first message, you can pick any model. After that, picking a model that needs another harness depends on the harness:

**Claude, Codex, Cursor, GitHub Copilot, and Antigravity.** The app asks **Switch this chat to** followed by the model's name. Select **Switch chat** to keep the chat: the new model picks up the conversation so far. Your files aren't changed.

**Between Claude and Codex**, the same dialog also offers **Start new chat**. The new chat gets a summary of what you've done so far, and the old chat stays open.

**Orchestrator** and Bot chats never offer **Switch chat**. Between Claude and Codex, only two kinds offer **Start new chat**: a Bot's **Primary chat**, and **Orchestrator** chats other than its **Primary chat**. In the rest, you can't change the harness after the first message.

**OpenCode and local models.** These can't take over a started chat. The app asks, for example, **Start a new chat with the Claude harness?** Select **Start a new chat** to begin fresh. The old chat stays as it is. Some OpenCode models are unavailable in a started chat, and the picker says "Start a new chat to change its execution harness."

Wait for the agent to finish its turn and for any queued messages to send before you switch. If the agent is still working, the picker explains what to finish first.

A model on the same harness, such as a Codex model on your AI gateway in a Codex chat, switches without asking. To see what a long Codex chat keeps when it moves to another provider, see [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider).

## Next steps

- [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider)
- [Set default models](/support/agents-and-models/set-default-models)
- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model)
