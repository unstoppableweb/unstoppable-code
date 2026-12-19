---
title: 'AI gateway limits, context windows, and caching'
description: 'Gateway chats have a fixed 8 MiB request size limit, take their Codex context window from the gateway model, and pass caching markers to your gateway.'
date: 2026-12-17
updated: 2026-12-18
author: drew-steadman
category: agents-and-models
keywords:
  - request exceeded the size limit
  - request too large
  - context length exceeded
  - compaction
  - model_context_window config.toml
  - prompt caching ai gateway
heroImage: /support/agents-and-models/ai-gateway-limits-context-windows-and-caching/hero.png
draft: false
---

Chats on an AI gateway model send their requests through a small relay that the app runs on your computer, then on to your gateway. That route has its own request size limit, context window rules for Codex, and caching behavior.

**Desktop app only.** Gateway chats run from the desktop app on your computer.

## Native sign-in and gateway chats compared

|                      | Claude or ChatGPT sign-in                            | AI gateway                                                          |
| -------------------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| Where requests go    | From Claude Code or Codex to the provider            | Through the app's relay on your computer, then to your gateway URL  |
| Who pays             | Your subscription and its usage limits               | The account behind your gateway API key                             |
| Request size limit   | None from the app                                    | 8 MiB per request                                                   |
| Codex context window | **Default context window**, or the chat's own choice | The model's **Context window** in your gateway settings             |
| Prompt caching       | Handled by Claude Code and the provider              | Caching markers are forwarded to your gateway, which sets the price |

To set up a gateway, see [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway).

## The 8 MiB request size limit

The relay refuses any single request larger than 8 MiB. Each request carries the whole conversation the agent sends: earlier messages, tool output, and the contents of any images and files in the chat. The limit counts bytes, not tokens, so a chat with many screenshots or PDFs can reach it at far fewer tokens than a chat of plain text.

The limit is fixed. No setting, configuration file, or gateway option changes it. It is the same for Claude, Codex, and OpenCode chats on a gateway, and chats on AI credits go through the same relay. Chats on your Claude or ChatGPT sign-in, and chats on Cursor or other providers, don't pass through the relay. Chats on the [Multi-account proxy](/support/accounts-and-billing/use-several-subscription-accounts) have no size limit from the app.

When a request is too large, the relay refuses it. The chat shows "This chat is too large to send." and "Its history, including images and files, is over the size limit for one request. Continue in a new chat." The message is the same for chats on AI credits and on your gateway. The request isn't sent again, because a retry would send the same history and fail the same way.

### Why Codex chats reach it more often

Both harnesses shrink a long chat by compacting it: replacing earlier turns with a shorter summary. When that happens is up to the harness.

- **Codex** compacts as a chat nears the model's context window. On a gateway, that is the model's **Context window** in your gateway settings, which the app fills in from the size your gateway lists for the model. When that number is large, a Codex chat can grow past 8 MiB before Codex compacts it.
- **Claude Code** decides on its own when to compact, based on the window it assumes for the model. The app sends it no context window. That is why Claude chats on a gateway tend to reach the limit less often. It's Claude Code's behavior, not a limit the app sets, so a Claude chat with many large images or files can still reach it.

### What to do

- Sending again rebuilds the same oversized request, so a chat that hit the limit keeps failing. Instead, select **Start new chat** on the notice. The app opens a new chat tab. Its message box holds a summary of the old chat for you to review and send. The old chat stays as it is.
- When the notice doesn't offer **Start new chat**, or it's unavailable, start a new chat yourself. The notice offers only **Copy details** for a chat that runs on another computer you control from this one, and for a cloud chat. There, tell the new chat what it needs to know from the old one. **Start new chat** is also unavailable while the chat is still running, and once it has moved on, for example after you sent another message. In that second case, its tooltip says "This chat has moved on since this failed."
- For a Codex model on your gateway, lower the context window: set a smaller **Context window** in **Edit model**, so Codex compacts earlier.
- Keep long chats light. Attach large images and files in a fresh chat rather than late in a long one.

The summary is written from the chat's text alone, up to its most recent 24,000 characters, without images, file contents, or tool output. That keeps the summary's own request well under the limit. Writing it is one short extra request to a model, billed like the app's other [background jobs](/support/agents-and-models/what-the-app-adds-to-each-request#background-jobs-and-their-models). If the summary can't be written, the notice shows why under the button. Then start a new chat yourself.

## Context windows

A context window is how many tokens a model reads at once. For a model on the Claude harness, the app doesn't send a context window to Claude Code. For Codex chats, what sets it depends on how the chat runs:

| The Codex chat runs on                               | What sets its context window                                                                                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your ChatGPT sign-in, or the **Multi-account proxy** | The chat's own **Context window** choice in its usage control. Otherwise **Default context window** in Codex's settings.                                                            |
| AI credits                                           | The model's default. The usage control says "AI Credits chats use the model's default context window."                                                                              |
| An AI gateway                                        | The model's **Context window** in **Edit model**. **Default context window** doesn't apply, and the usage control says "This chat's route uses the model's default context window." |

To change **Default context window**, open **Settings** and select **Providers**. On the **Codex** row, select **More actions**, then **Settings**. It offers **Model default**, **Up to 272k**, and **Maximum**. To change one chat, use the **Context window** choice in that chat's usage control. Helper agents and workflow steps always use each model's own window.

### Which setting wins

Codex also reads its own configuration files, named `config.toml`: yours in your Codex folder (usually `~/.codex`), and a project's own `.codex/config.toml` if it has one. The settings that matter here are `model_context_window` and `model_auto_compact_token_limit`. The app doesn't change these files or show their settings, so check them if a Codex chat compacts earlier or later than you expect.

From highest to lowest:

1. **The app's setting.** A chat's own **Context window** choice, or **Default context window** when it isn't **Model default**. The app sends it with the chat only for your ChatGPT sign-in and the Multi-account proxy, and only for models whose window can change. Codex ranks a setting sent with the chat above its `config.toml` files.
2. **`config.toml`.** When the app sends nothing (**Model default**, AI credits, or a gateway), the values in these files apply to every Codex chat. Codex ranks a project's file above yours. On a gateway, `model_context_window` in a file may replace the model's **Context window** from **Edit model**; how Codex combines the two is up to Codex.
3. **The model's own window.** On a gateway, the model's **Context window** in **Edit model**. Otherwise, the model's default.

## Prompt caching

Prompt caching is on for every AI gateway by default. Claude Code marks the parts of each request that repeat, such as instructions and the earlier conversation, so a provider can cache them. The app forwards those markers to your gateway unchanged. Whether your gateway caches them, and what it charges for cached input, is up to your gateway and its provider.

The app adds no caching markers to Codex requests. Any caching of Codex requests happens at your gateway or its provider.

**Settings** has no switch for prompt caching in this release. When caching is off for a gateway, the app removes the markers before it forwards a request and tells Claude Code not to use prompt caching. If your gateway rejects requests because of the markers, [contact support](/support/troubleshooting/contact-support).

## Frequently Asked Questions

## Can I raise the 8 MiB limit?

No. The limit is fixed in the app and applies to every gateway and AI credits chat. Use Start new chat on the notice when a chat reaches it, or start a new chat yourself when the notice doesn't offer it.

## Does starting a new chat from the summary cost anything?

A little. Writing the summary is one short request to a model, billed like the app's other background jobs. After that, the new chat is billed like any other chat on its model.

## Related articles

- [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway)
- [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider)
- [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort)
