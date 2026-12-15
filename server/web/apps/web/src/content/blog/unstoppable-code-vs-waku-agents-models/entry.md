---
title: 'Unstoppable Code vs Waku (2026): Agents and Models'
seoTitle: 'Unstoppable Code vs Waku: Agents and Models'
description: 'Compare Unstoppable Code and Waku on which agent CLIs each runs, how credentials flow, and whether sessions can switch between providers.'
date: 2026-12-12
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'waku agents',
    'waku providers',
    'agent cli coordinator',
    'claude code codex desktop',
  ]
heroImage: /blog/unstoppable-code-vs-waku-agents-models/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a short, first-party agent list (Claude Code, Codex and Cursor, with provider subscriptions and local Ollama) on a desktop app that manages the credentials for you. Pick Waku if you want a native coordinator that drives every agent CLI you already have installed (Amp, Claude Code, Codex CLI, Cursor CLI, Fx, Grok Build, Kimi Code, OpenCode and Pi), under your own provider subscriptions.** [Unstoppable Code model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Waku README at pin](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)

## The short answer

| Capability                  | Unstoppable Code                                                                                            | Waku                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent CLIs                  | Claude Code, Codex and Cursor, with local Ollama for a local coding model                                   | Amp, Claude Code, Codex CLI, Cursor CLI, Fx, Grok Build, Kimi Code, OpenCode and Pi; eleven provider variants across seven transports per driver docs |
| Credentials source          | Sign in with your own Claude, ChatGPT or Cursor subscription, buy AI credits from us, or run Ollama locally | Uses the agent CLIs you already installed and their own subscriptions; there is no Waku provider key                                                  |
| Hot-switch between sessions | Start a new chat on the other side and inherit a summary of the old one                                     | Each provider holds an independent long-lived session; switching sidebar entries does not touch other runtimes                                        |

## What each tool actually runs

Unstoppable Code runs Claude Code, Codex and Cursor on the desktop. You sign in with a Claude, ChatGPT or Cursor subscription from Settings, run hosted models on AI credits bought from us, or drop to a local Ollama model. The setup guide walks through the picker row by row. [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

Waku is a native app that drives agent CLIs you already have installed. Its README lists Amp, Claude Code, Codex CLI, Cursor CLI, Fx, Grok Build, Kimi Code, OpenCode and Pi as supported. The driver documentation goes further and enumerates eleven provider variants across seven transports (including Oh My Pi and a DeepSeek agent CLI), which is the useful number if you care about which concrete adapter talks to which CLI. [Waku README §Supported agents](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md#supported-agents) · [docs/providers.md](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)

If the only runtimes you use are Claude Code and Codex, the Waku list is longer than you need. If your week already mixes Amp, Cursor CLI, Grok Build and OpenCode, Cursor is documented in Unstoppable Code; Waku also documents the other three.

## Who owns the credentials

Unstoppable Code centralizes the auth step inside the app. Sign in to Claude or ChatGPT from Settings, or buy AI credits from us and let the app route to a hosted model. A third picker row points at a local Ollama instance that uses neither credits nor a provider plan. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Waku takes the other side of that trade. The user installs and authenticates at least one supported agent CLI first, and Waku detects what is available automatically. There is no Waku provider key and no Waku account. Everything that leaves the machine leaves through the CLI you already set up on the command line. Waku's own site says "No account, no telemetry, no Waku cloud between you and your agents." [waku.sh](https://waku.sh)

## Switching between models mid-flight

In Unstoppable Code, a Claude Code or Codex chat can hop to the other runtime by starting a new chat that receives a summary of the old one. The documented sequence is to wait for the current turn and queued messages to finish, pick a model that runs on the other agent CLI, then select **Start new chat**. The files on disk are unchanged by the handoff and the first chat stays open for reference. [Choose which runner handles a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)

Waku models the same thing as independent sessions per provider. Each provider holds a long-lived session across turns. Clicking a different session in the sidebar does not touch other runtimes, so background sessions keep streaming while you work in another one. The idle sweep reaps sessions untouched for 30 minutes so provider CLI subprocesses do not pile up. [docs/providers.md §Runtime lifetime](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md#runtime-lifetime-in-the-app)

Both tools let you move work across providers. Unstoppable Code hands off with a summary; Waku parks the old session live and opens a new one next to it.

## Local models

Unstoppable Code documents Ollama as the local-coding-agent path. The pricing article confirms Ollama draws on neither provider credits nor our AI credits, so it is the free local route. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Waku's pinned docs name a DeepSeek agent CLI variant among its provider adapters, with support gated on whether that CLI is installed and authenticated on your machine. The embedded browser and experimental computer-use integration are called out as macOS-only, while the rest of the app runs across all three desktop OSes. [docs/providers.md](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)

## Billing shape

Unstoppable Code splits the bill per model row across a provider subscription, AI credits bought from us, or free local Ollama. The desktop app itself is free to download with no paid Unstoppable Code subscription required. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Waku is GPL-3.0-only and funds through optional GitHub Sponsors. There is no app-side billing because the agent CLIs it drives carry their own subscriptions. [Waku LICENSE](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/LICENSE)

## Which one should you pick

Pick Unstoppable Code if your day is Claude Code and Codex, you want the app to own the sign-in flow, and you want to change billing route per model without touching a shell. The mid-session handoff between Claude and Codex is documented. The Ollama option gives you a zero-cost local path for exploration.

Pick Waku if you already live on the command line, run several agent CLIs under your own provider plans, and want a native coordinator that keeps each one in an independent session you can leave running. The longer provider list and the "no Waku cloud between you and your agents" posture are the reasons to pick it.

## Frequently Asked Questions

**Does Unstoppable Code drive Amp, OpenCode or Grok Build?** The setup guide documents Claude Code, Codex and Cursor. It does not document those three other CLIs. For those CLIs today, Waku is the pinned source.

**Where do my provider credentials live in each tool?** Unstoppable Code signs you into Claude or ChatGPT inside the app, or you pay with AI credits bought from us, with local Ollama as a third option. Waku reuses whatever credentials you set up for each agent CLI on your machine and never introduces a Waku account or key.

**Can I keep two agent sessions alive at once?** Yes, in both. Unstoppable Code opens a new chat on the other runner and leaves the first one running. Waku keeps each provider session alive independently so background sessions keep streaming.

## Sources

- [Unstoppable Code: Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Pick which runner handles a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Waku README at pin 10bcd728](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) (checked 2026-12-12)
- [Providers documentation for Waku](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) (checked 2026-12-12)
- [GPL-3.0-only LICENSE for Waku](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/LICENSE) (checked 2026-12-12)
- [waku.sh](https://waku.sh) (checked 2026-12-12)
