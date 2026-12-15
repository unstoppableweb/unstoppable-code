---
title: 'Unstoppable Code vs Herdr (2026): Pricing'
seoTitle: 'Unstoppable Code vs Herdr: Pricing'
description: 'Compare Unstoppable Code and Herdr on pricing: what each app costs, how models are billed, free and local paths, and what teams pay.'
date: 2026-12-12
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'herdr pricing',
    'herdr cost',
    'apache 2.0 ai coding',
    'ai coding agent pricing',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-pricing/cover.webp
draft: false
---

**Pick Unstoppable Code if you want one app that runs Claude Code, Codex or Cursor on your own provider subscription, AI credits or a local Ollama model. Pick Herdr if you already live in the terminal and want a free, Apache 2.0 wrapper that keeps your existing agent sessions alive across machines.** [Unstoppable Code pricing help](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Herdr README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)

## The short answer

| Cost layer           | Unstoppable Code                                                                                               | Herdr                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| App itself           | Free to download and use, no paid Unstoppable Code subscription required                                       | Apache 2.0 licensed; free to download and run                                                                |
| Models and providers | Bring your Claude, ChatGPT or Cursor subscription, buy AI credits from us, or run local Ollama with no credits | You bring your own agents (Claude Code, Codex, Cursor, opencode, Grok). Herdr itself does not bill model use |
| Local / free path    | Ollama on your own computer, no credits needed                                                                 | The whole app runs locally on your machine or across SSH hosts                                               |

## What the app itself costs

Unstoppable Code is free to download and use. There is no paid Unstoppable Code subscription required to run the desktop app, and the only money you spend on agent work is the model work you pick: an existing provider subscription, AI credits bought from us, or nothing extra for a local Ollama model. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Herdr is Apache 2.0 licensed and free at the pinned commit. The project ships as a single Rust binary with install paths for curl, Homebrew, mise, Windows PowerShell plus pre-built release downloads, and nothing in the pinned source documents a paid tier for the binary itself. [Herdr README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)

## Model and provider costs

Unstoppable Code splits the model bill three ways and lets you pick per model. Sign in with your own Claude, ChatGPT or Cursor subscription and work inside that plan's limits, run hosted models on AI credits bought from us, or run a local model through Ollama with no AI credits. The [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) guide covers Settings and the model picker for credit-backed models, and the pricing help article confirms Ollama uses neither a provider plan nor AI credits.

Herdr does not run the models itself. It wraps the agents you already launch in the terminal: the README names Claude Code, Codex, Cursor, opencode plus Grok, and the [agent resume code](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/src/agent_resume.rs) shows how it restores sessions for Claude Code, Codex plus a few others by invoking each tool's own CLI. The bill for model work stays with whichever agent subscription or API key you were already paying for.

## Free and local paths

Unstoppable Code has two free paths documented in the pricing help. A Claude or ChatGPT subscriber can sign in with that existing provider plan and the agent work runs inside its limits. Ollama runs models on the local machine and uses neither a provider plan nor AI credits. [Choose which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) covers picking the model, and the pricing article is explicit that Ollama does not draw on credits.

Herdr's whole model is local. The binary runs in your terminal on your machine, and the [connecting machines docs](https://herdr.dev/docs/connecting-machines/) show how to attach SSH hosts into the same window. Session state stays on the server where `herdr` is running, and terminal session persistence keeps panes and agents alive when the client closes or an SSH connection drops. There is no account, no hosted plan and no documented upsell in the pinned source. You still pay for whatever agent you launch inside a pane.

## Team pricing and admin tools

Unstoppable Code lets you create a team from Personal, bring projects into it and invite teammates by email. Organization admins can manage spend from inside the app, and there is no per-seat price for the desktop app itself in the public pricing help, so a team's bill is still the model work each teammate does, through their own provider plan, shared AI credits, or Ollama. [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) and [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Herdr is a single-user command-line tool at the pin. The README mentions a plugin marketplace, but marketplace pricing is undocumented in the provided source. There are no per-seat prices, admin roles or shared-spend features to document here, which fits the project's scope. For teams, the practical cost picture is the per-developer cost of the agent each person already runs. [Herdr README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)

## Which one should you pick

Pick Unstoppable Code if you want one desktop app that handles billing across model routes, lets a teammate share spend through an organization, and gives Claude Pro or ChatGPT Pro subscribers a way to put the plan they already pay for to work on agent tasks. The three billing routes also mix per model, which keeps a small team's spend predictable.

Pick Herdr if you already work in `tmux` or a similar terminal multiplexer, you launch Claude Code, Codex or opencode from a shell, and the most valuable thing is keeping those panes alive when SSH drops or the client restarts. Apache 2.0 and local-only mean no subscription to sign up for, and nothing stops you using Herdr alongside the same provider plans you'd use with Unstoppable Code.

## Frequently Asked Questions

**Is Herdr free?** Yes. The project is Apache 2.0 licensed at commit e8d7d97 and the binary installs through curl, Homebrew, mise, PowerShell or a pre-built release. Marketplace pricing for optional plugins is not documented in the pinned source.

**Does Unstoppable Code require a paid subscription?** No. The app is free to download and use with no paid Unstoppable Code subscription required. You pay only for the model work through a provider plan, AI credits, or a local Ollama model.

**Who pays for the model when I use Herdr?** You do, through whatever agent you launch inside a Herdr pane. Herdr's agent resume code shows it restarts Claude Code, Codex and other agents via their own CLIs, so the subscription or API key stays with those tools.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Choose which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) (checked 2026-12-12)
- [Herdr README at pinned commit e8d7d97](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md) (checked 2026-12-12)
- [Agent resume source for Herdr](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/src/agent_resume.rs) (checked 2026-12-12)
- [Connecting machines docs for Herdr](https://herdr.dev/docs/connecting-machines/) (checked 2026-12-12)
