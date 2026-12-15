---
title: 'Unstoppable Code vs Agent of Empires (2026): Pricing'
seoTitle: 'Unstoppable Code vs Agent of Empires: Pricing'
description: 'Compare Unstoppable Code and Agent of Empires on pricing: what the app costs, how models are billed, and the free paths each one supports.'
date: 2026-12-12
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires pricing',
    'open source ai coding agent',
    'mit licensed coding agent',
    'ollama ai coding',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-pricing/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a desktop app that pairs an existing Claude, ChatGPT or Cursor subscription with a local Ollama fallback at no agent-side fee. Pick Agent of Empires if you want an MIT-licensed, terminal-first agent runner that you install yourself on Linux or macOS.** [Unstoppable Code pricing help](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## The short answer

| Cost layer           | Unstoppable Code                                                                                               | Agent of Empires                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| App itself           | Free to download and use, no paid Unstoppable Code subscription required                                       | MIT licensed at the pinned commit; aoe itself is free                            |
| Models and providers | Bring your Claude, ChatGPT or Cursor subscription, buy AI credits from us, or run local Ollama with no credits | Anthropic, OpenAI and Google via the Vercel AI SDK; you supply the provider keys |
| Free / local path    | Ollama on your own computer, no credits needed                                                                 | Not documented as a bundled path in the pinned README                            |

## What the app itself costs

Unstoppable Code is free to download and use. There is no paid Unstoppable Code subscription required to run the desktop app. You pay only for the model work you choose: an existing provider subscription, AI credits bought from us, or nothing extra for a local Ollama model. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Agent of Empires is MIT licensed at the pinned commit, and the README states that aoe itself is free. One file, `src/tui/hyperlink.rs`, is Apache-2.0 and is derived from herdr. CI runners are provided free by RunsOn, which is a project-side cost rather than something you pay for as a user. [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## Model and provider costs

For model work, Unstoppable Code splits the bill three ways and lets you pick per model. You can sign in with your own Claude, ChatGPT or Cursor subscription and work inside that plan's limits, or run hosted models on AI credits bought from us, or run a local model through Ollama with no AI credits. The [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) guide documents Settings and the model picker for credit-backed models, and the pricing help article confirms Ollama uses neither a provider plan nor AI credits.

Agent of Empires routes to Anthropic, OpenAI and Google through the Vercel AI SDK 7, with `claude-opus-4-7` as the default model and a runtime list available via `aoe agents`. The README does not document bundled credits or a subscription on the aoe side, so model work runs on provider keys you supply. Exact spend for any given provider is set by that provider's own billing. [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md) · [aoe-agent index.ts](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts)

## Free paths each tool supports

Unstoppable Code has two documented free paths. First, a Claude or ChatGPT subscriber can sign in with an existing provider plan and work inside its limits, so the agent work is covered by a subscription already in place. Second, Ollama runs models on the local machine and uses neither a provider plan nor AI credits. The [model setup guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) covers picking a model before the first message, and the pricing help article is explicit that Ollama does not draw on credits.

Agent of Empires does not document a bundled local-model path in the pinned README. The provider list at the pin is Anthropic, OpenAI and Google through the Vercel AI SDK, and those three charge for their own APIs. A user can still install aoe at no cost and point it at whatever keys they already have, but a specific zero-cost model route is not described in the sources mapped here. [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## Team pricing and admin tools

Unstoppable Code lets you create a team from Personal, bring projects into it and invite teammates by email. Organization admins can manage spend from inside the app. There is no per-seat price for the desktop app itself in the public pricing help, so a team's bill is still the model work each teammate does, through their own provider plan, shared AI credits, or Ollama. [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) and [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Agent of Empires is community-run. The README names Mozilla.ai as a sponsor, lists Tuesday office hours on Discord at 09:00 ET, and points to `MAINTAINERS.md` for area owners and merge rules. Team seats, admin spend controls or any hosted dashboard pricing are not described in the pinned README. [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## Which one should you pick

Pick Unstoppable Code if you already pay for a Claude, ChatGPT or Cursor subscription and want that plan to cover your agent work, or if you want a zero-cost local path through Ollama while you try things out. The billing routes can be mixed per model, which keeps a small team's spend predictable without buying another seat.

Pick Agent of Empires if you prefer a terminal-first tool you install on Linux or macOS, want MIT-licensed code you can read and patch, and are comfortable supplying your own Anthropic, OpenAI or Google API keys. The aoe project itself costs nothing and the governance sits in a public repo with office hours.

## Frequently Asked Questions

**Does Unstoppable Code require a paid subscription?** No. The app is free to download and use with no paid Unstoppable Code subscription required. You pay only for the model work through a provider plan, AI credits, or a local Ollama model.

**Can I use my Claude, ChatGPT or Cursor subscription with Unstoppable Code?** Yes. Sign in with your Claude or ChatGPT account in Settings and the agent work runs inside that plan's limits.

**What does Agent of Empires cost to run?** aoe itself is free and MIT licensed at the pinned commit. One file is Apache-2.0 from herdr. Model work runs on your own Anthropic, OpenAI or Google keys through the Vercel AI SDK, and the README does not document a bundled free local-model path.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Pick which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) (checked 2026-12-12)
- [Agent of Empires README at pinned commit 17610e6](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md) (checked 2026-12-12)
- [aoe-agent index.ts at pinned commit 17610e6](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts) (checked 2026-12-12)
- [Official Agent of Empires site](https://www.agent-of-empires.com/) (checked 2026-12-12)
