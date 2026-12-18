---
title: 'Move a chat to another provider'
description: 'Switch a started chat to another model, subscription, AI credits, or an AI gateway, and know when a new chat is safer for Codex chats.'
date: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - switch provider
  - continue with codex
  - move chat to ai gateway
  - codex chat fails after switching
  - invalid_encrypted_content
  - change model mid chat
heroImage: /support/agents-and-models/move-a-chat-to-another-provider/hero.png
draft: false
---

You can move a chat that has already started to another model, or to another way of paying for it: your Claude or ChatGPT subscription, AI credits, or an AI gateway. Most moves keep the chat and its conversation. Codex chats that have run for a long time are the exception, and a new chat is the safer choice for them.

## Before you start

- Let the agent finish its turn and any queued messages send. Answer any question it asked, and approve or reject a pending plan. Until then, the model picker explains what to finish first.
- To move to an AI gateway, set one up first. See [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway).

## Switch from the model picker

1. In the composer, open the model picker and choose a model.
2. What happens next depends on the harness, the agent program that runs the model:
   - **Same harness.** For example, a Codex model on your gateway for a Codex chat. The chat switches, and your next message uses the new model.
   - **Claude, Codex, Cursor, GitHub Copilot, or Antigravity.** The app asks **Switch this chat to** followed by the model's name. Select **Switch chat** to keep this chat: the new model picks up the conversation so far, and your files aren't changed.
   - **A local Ollama model.** It can't take over a started chat. The app asks, for example, **Start a new chat with the Claude harness?** Select **Start a new chat**. The old chat stays as it is.
   - **OpenCode.** OpenCode models usually can't be picked in a started chat that runs on another harness: the row is unavailable, with "Start a new chat to change its execution harness." Start a new chat with the OpenCode model instead.
3. Between Claude and Codex, the dialog also offers **Start new chat**. It opens a new chat that starts from a written summary of this one, and leaves the old chat open.

To change which harness runs a model, see [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model).

## Switch when you reach a usage limit

When a Claude or Codex usage limit stops a chat, the notice offers a way to keep going:

- When exactly one other provider can run the chat now, select **Continue**, then **Continue with** that provider, such as **Continue with Codex**. **Choose provider** in the same menu shows the full list.
- Otherwise, select **Switch provider** to see every option in a list, including your AI gateway. Select **Continue** on a row to move the chat, or **Connect** to set that provider up first.

A chat that moves to a gateway is billed by the gateway, not by AI credits. For credits and limits, see [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

## Codex chats that have compacted

When a long Codex chat runs low on room, Codex compacts it: it replaces earlier turns with a condensed version that only the provider that wrote it can read. The app keeps that condensed version when the chat moves.

If a compacted Codex chat moves between your ChatGPT sign-in, AI credits, and an AI gateway, or between gateways that reach different providers, the new provider can't read it. The chat can then fail on every message. This can happen in either direction, such as from a gateway back to your ChatGPT sign-in. The app doesn't warn you before this kind of switch.

If this happens, start a new chat. Tell the agent what it needs to know, or describe where the old chat left off.

To avoid it:

- Start a new chat when you move a long Codex chat to a different way of paying for it.
- Between Claude and Codex, choose **Start new chat**. It hands over a written summary only, so nothing provider-specific comes along.
- Short Codex chats that haven't compacted usually switch in place, but a new chat is the safe choice whenever you change how a Codex chat is paid for.

## Next steps

- [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
