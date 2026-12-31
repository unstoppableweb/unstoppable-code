---
title: 'Move a chat to another provider'
description: 'Switch a started chat to another model, subscription, AI credits, or an AI gateway, and see what a long Codex chat keeps when it moves.'
date: 2026-12-17
updated: 2026-12-28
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

You can move a chat that has already started to another model, or to another way of paying for it: your Claude or ChatGPT subscription, AI credits, or an AI gateway. Most moves keep the chat and its conversation. A long Codex chat that moves to another provider brings its older turns along as a plain-text record. The record leaves some details out.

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

**Orchestrator** and Bot chats never offer **Switch chat**. Between Claude and Codex, only two kinds offer **Start new chat**: a Bot's **Primary chat**, and **Orchestrator** chats other than its **Primary chat**. In the rest, you can't change the harness after the first message.

To change which harness runs a model, see [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model).

## Switch when you reach a usage limit

When a Claude or Codex usage limit stops a chat, the notice offers a way to keep going:

- When exactly one other provider can run the chat now, select **Continue**, then **Continue with** that provider, such as **Continue with Codex**. **Choose provider** in the same menu shows the full list.
- Otherwise, select **Switch provider** to see every option in a list, including your AI gateway. Select **Continue** on a row to move the chat, or **Connect** to set that provider up first.

A chat that moves to a gateway is billed by the gateway, not by AI credits. For credits and limits, see [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

## Codex chats that have compacted

When a long Codex chat runs low on room, Codex compacts it: it replaces earlier turns with a condensed version that only the provider that wrote it can read.

Some moves replace the condensed version with a plain-text record of the turns it stood for. That happens when a compacted Codex chat moves between your ChatGPT sign-in and AI credits or an AI gateway. It also happens on a move to a gateway model that reaches a different provider. The chat keeps working on the new provider. This works in either direction, such as from a gateway back to your ChatGPT sign-in.

The record keeps:

- What you and the agent wrote, with very long messages cut short.
- The names of the tools the agent used.

The record holds up to about 48,000 characters. When there is more, the oldest parts are left out. It leaves out the agent's reasoning, tool output such as command results and file contents, and attachments. After a move, the agent may read a file again or ask you about details from early in the chat. If the app can't find any record of the earlier turns, it tells the agent so and asks it to check with you for earlier details.

Other moves usually keep the condensed version as it is. Examples are a move between two ChatGPT models, or between AI credits and a gateway model that reach the same provider. If the new route can't read it, the app rebuilds the history once with the record and sends your message again. You see `invalid_encrypted_content` only if that doesn't work. Then start a new chat.

### When a new chat is better

When details from tool output or attachments matter, start a new chat and attach or describe them again, because the record doesn't carry them. For a fresh start between Claude and Codex, use **Start new chat** from step 3 of [Switch from the model picker](#switch-from-the-model-picker).

## Next steps

- [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
