---
title: 'Unstoppable Code vs Codeg (2026): Pricing'
seoTitle: 'Unstoppable Code vs Codeg: Pricing'
description: 'Compare Unstoppable Code and Codeg on pricing: what the app costs, how models are billed, and the free paths each one supports.'
date: 2026-12-12
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs codeg',
    'codeg pricing',
    'ai coding agent pricing',
    'apache-2.0 ai coding',
    'ollama ai coding',
  ]
heroImage: /blog/unstoppable-code-vs-codeg-pricing/cover.webp
draft: false
---

**Pick Unstoppable Code if you want to bring an existing Claude, ChatGPT or Cursor subscription or run a local Ollama model with no agent-side fee. Pick Codeg if you want an Apache-2.0, local-first app you can self-host, and are comfortable that the README does not document pricing at the pinned commit.** [Unstoppable Code pricing help](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Codeg README](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md)

## The short answer

| Cost layer           | Unstoppable Code                                                                                               | Codeg                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| App itself           | Free to download and use, no paid Unstoppable Code subscription required                                       | Apache-2.0 at the pinned commit; pricing undocumented in the README                           |
| Models and providers | Bring your Claude, ChatGPT or Cursor subscription, buy AI credits from us, or run local Ollama with no credits | 20 built-in agents plus any ACP-protocol agent; provider billing not documented in the README |
| Local / free path    | Ollama on your own computer, no credits needed                                                                 | Local-first app; self-hosted server and Docker image available                                |

## What the app itself costs

Unstoppable Code is free to download and use. There is no paid Unstoppable Code subscription required to run the desktop app. You pay only for the model work you choose: an existing provider subscription, AI credits bought from us, or nothing extra for a local Ollama model. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Codeg is Apache-2.0 at the pinned commit. The README does not mention pricing, so the app's own cost structure is undocumented in source. The [Codeg README](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md) covers the desktop, server, mobile and chat surfaces and the full agent list without stating a price for any of them.

## Model and provider costs

For model work, Unstoppable Code splits the bill three ways and lets you pick per model. You can sign in with your own Claude, ChatGPT or Cursor subscription and work inside that plan's limits, or run hosted models on AI credits bought from us, or run a local model through Ollama with no AI credits. The [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) guide documents Settings and the model picker for credit-backed models, and the pricing help article confirms Ollama uses neither a provider plan nor AI credits.

Codeg's README lists 20 built-in agents (Claude Code, Codex, Gemini CLI, Cursor, Grok, Google Antigravity among them), plus any ACP-protocol agent via a registry or distribution JSON. How you pay the provider behind each agent is not spelled out in the README at the pin, so plan on paying whatever each selected agent normally costs through its own provider. [Codeg README: Supported Agents](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md#-supported-agents)

## Free paths each tool supports

Unstoppable Code has two documented free paths. First, Claude Pro or ChatGPT Pro subscribers can sign in with their existing provider plan and work inside its limits, so the agent work is covered by a subscription they already pay for. Second, Ollama runs models on the local machine and uses neither a provider plan nor AI credits. The [model setup guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) covers picking a model before the first message, and the pricing help article is explicit that Ollama does not draw on credits.

Codeg is local-first: parsing and storage stay on the user's machine along with project operations. Web and server modes are protected by token authentication. The app and its `codeg-server` headless build are available as a self-hosted install or Docker image, so you can run the shell without a hosted account. The underlying provider or agent cost still applies to whatever model you pick, and the README does not document a free model path. [Codeg README](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md)

## Team pricing and admin tools

Unstoppable Code lets you create a team from Personal, bring projects into it and invite teammates by email. Organization admins can manage spend from inside the app. There is no per-seat price for the desktop app itself in the public pricing help, so a team's bill is still the model work each teammate does, through their own provider plan, shared AI credits, or Ollama. [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) and [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Codeg's README documents self-hosted server access through `http://<host>:3080` with `CODEG_TOKEN` or a printed token for auth, plus mobile apps that connect to the self-hosted server and chat integrations with Telegram, Lark and WeChat. Team seats, admin spend controls or any hosted plan are not documented in the pinned source, so a team cost model would be whatever the self-host and provider bills add up to. [Codeg README: Install](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md#-install)

## Which one should you pick

Pick Unstoppable Code if you already pay for Claude Pro or ChatGPT Pro and want that plan to cover your agent work, or if you want a zero-cost local path through Ollama while you try things out. The three billing routes behave differently and you can mix them per model, which keeps a small team's spend predictable.

Pick Codeg if you want an Apache-2.0, local-first app you can self-host or run via Docker, you value token-protected remote access over a vendor hosted plan, and you are comfortable that the README does not document pricing at the pinned commit.

## Frequently Asked Questions

**Does Unstoppable Code require a paid subscription?** No. The app is free to download and use with no paid Unstoppable Code subscription required. You pay only for the model work through a provider plan, AI credits, or a local Ollama model.

**Can I use my Claude, ChatGPT or Cursor subscription with Unstoppable Code?** Yes. Sign in with your Claude or ChatGPT account in Settings and the agent work runs inside that plan's limits.

**What does Codeg say about its own pricing?** The README at the pinned commit is Apache-2.0 and does not mention pricing. The app is local-first. Parsing and storage happen on the user's machine along with project operations. Web and server modes are protected by token authentication. Plan tiers and seat prices are undocumented in the pinned source.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Pick which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Codeg README at pinned commit e154b29](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md) (checked 2026-12-12)
- [Unstoppable Code homepage FAQ](https://unstoppable.ai/) (checked 2026-12-12)
