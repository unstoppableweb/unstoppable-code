---
title: 'Unstoppable Code vs Waku (2026): Pricing'
seoTitle: 'Unstoppable Code vs Waku: Pricing Compared'
description: 'Unstoppable Code vs Waku on pricing. Compare app cost, how each tool pays providers, free paths, and what teams pay for.'
date: 2026-12-10
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'waku pricing',
    'waku cost',
    'ai coding agent pricing',
  ]
heroImage: /blog/unstoppable-code-vs-waku-pricing/cover.webp
draft: false
---

**Both tools are free to install and both lean on whatever model subscription you already have. Unstoppable Code adds the option of AI credits from us; Waku is GPLv3 and asks nothing beyond a GitHub sponsorship if you choose to give one.** [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Waku README at the pinned commit](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)

## The short answer

| Cost line              | Unstoppable Code                                                                      | Waku                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| The app itself         | Free to download, no paid Unstoppable Code subscription required                      | Free; source is GPLv3, GitHub Sponsors is optional                          |
| How you pay for models | Your Claude or ChatGPT subscription, AI credits from us, or local Ollama (no credits) | Your own installed agent CLIs and their subscriptions; no Waku provider key |

## What the app itself costs

Unstoppable Code is free to download and use. The support article [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) and the homepage FAQ both say there is no paid Unstoppable Code subscription required to open a project and run an agent. You install the desktop app for macOS, Windows or Linux and start a task.

Waku is also free. The pinned [LICENSE](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/LICENSE) is GNU General Public License v3.0 only. The [README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md#install) walks through a signed `.dmg` for macOS, a `curl | sh` install into `~/.local` for Linux, and a per-user `.exe` or a portable `.zip` on Windows. The README's Sponsorship section mentions GitHub Sponsors; it is optional and not required to install or use the app.

So at the install step the two tools look the same on price. The difference shows up as soon as you pick a model.

## What you pay for the model

Unstoppable Code gives you three ways to run a model, documented in [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model):

- Sign in with your existing Claude or ChatGPT subscription and use that account's limits.
- Buy AI credits from us and run hosted models that are billed against those credits.
- Run a local model through Ollama. No credits are spent and no provider account is needed.

The AI credits path is the only line item that is specific to using Unstoppable Code, and it is opt-in. If you already pay Anthropic or OpenAI, you can skip it. If you have a machine that can run Ollama, you can skip that too.

Waku takes one path. The [README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md#supported-agents) says Waku drives the agent CLIs you have already installed and authenticated on your machine. The [docs/providers.md](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) file describes those provider runtimes. There is no Waku account, no Waku provider key, and no hosted inference you can buy from the project. Whatever you pay a given CLI to use its models, you pay directly to that CLI's vendor.

## Free paths, if that matters most

If you want to try either tool without spending anything new, here are the paths that match the pinned sources.

With Unstoppable Code, the free paths are a local Ollama model, or a Claude or ChatGPT subscription you already have. Both are covered by the support article above and the [Pricing](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) and Agents and models rows of our feature map. You do not need AI credits to get the app working.

With Waku, the free path is the GPL build plus whatever free tier your installed agent CLI gives you. The README notes you must install and authenticate at least one supported agent CLI first; Waku detects what you have installed and uses it.

## Teams

The Unstoppable Code support article [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) describes creating a team from Personal, bringing projects into it, and inviting teammates by email. Organization admins can manage spend from there. The app itself stays free; team cost shows up where the models do, usually through credits or provider accounts.

Waku's pinned sources describe one-person installs. There is no Waku account or Waku-hosted team layer in the README or docs at the pin. A team using Waku each installs the app, each authenticates their own agent CLIs, and each pays those vendors as individuals or through whatever shared billing the vendor offers.

## Which one should you pick

Pick Unstoppable Code if you want a single app that can mix your existing provider subscription, credits bought from us, and a local Ollama model inside the same chat, and you want a team layer with shared spend controls.

Pick Waku if you want the app's source under GPLv3, you are fine standing up your own agent CLIs, and you prefer paying the model vendors directly with nothing in the middle.

## Frequently Asked Questions

**Is either tool free?** Yes. Unstoppable Code is free to download with no paid subscription required. Waku is free and GPLv3-licensed. Model costs are separate for both.

**Does Unstoppable Code require AI credits?** No. Credits are one of three options. You can sign in with your Claude or ChatGPT subscription or run a local Ollama model instead.

**Do I pay Waku anything?** The project asks for nothing. GitHub Sponsors is optional per the README. You still pay whatever the agent CLIs you connect charge.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-10)
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-10)
- [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) (checked 2026-12-10)
- [Waku README at pinned commit 10bcd72](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) (checked 2026-12-10)
- [GPLv3 LICENSE at pinned commit](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/LICENSE) (checked 2026-12-10)
- [Provider runtime docs at pinned commit](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) (checked 2026-12-10)
