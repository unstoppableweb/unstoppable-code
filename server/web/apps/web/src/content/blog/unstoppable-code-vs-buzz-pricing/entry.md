---
title: 'Unstoppable Code vs Buzz (2026): Pricing'
seoTitle: 'Unstoppable Code vs Buzz: Pricing'
description: 'Compare Unstoppable Code and Buzz on pricing: what the app costs, how models are billed, self-hosted infra costs, and the free paths each one supports.'
date: 2026-12-12
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'buzz pricing',
    'self-hosted ai coding agent',
    'apache 2.0 ai agent',
    'open source ai agent cost',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-pricing/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a free desktop app and three billing routes for model work: your own Claude, ChatGPT or Cursor subscription, AI credits, or local Ollama. Pick Buzz if your team wants to own the stack end to end on Apache 2.0 source and pay its own infra and LLM bills.** [Unstoppable Code pricing help](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## The short answer

| Cost layer            | Unstoppable Code                                                                                               | Buzz                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| App or source license | Free to download and use, no paid Unstoppable Code subscription required                                       | Apache 2.0 source; no agent-side fee stated                                 |
| Models and providers  | Bring your Claude, ChatGPT or Cursor subscription, buy AI credits from us, or run local Ollama with no credits | LLM API costs tracked per turn through each agent's provider and key        |
| Infra                 | Vendor-hosted services available; optional Docker Compose for the web app and device relay                     | Self-hosted relay, Postgres, Redis, and S3 or MinIO; operator pays the bill |

## What the app itself costs

Unstoppable Code is free to download and use. There is no paid Unstoppable Code subscription needed to run the desktop app. Model work is the only variable cost, and you choose how it's paid: an existing provider subscription, AI credits bought from us, or nothing extra for a local Ollama model. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Buzz is distributed under the Apache 2.0 license at commit `832ff39`. The README does not state an agent-side fee. What you do pay for is the infrastructure to run it, since Buzz is designed as a self-hosted stack that an operator stands up and keeps running. [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## Model and provider costs

For model work, Unstoppable Code splits the bill three ways and lets you pick per model. You can sign in with your own Claude, ChatGPT or Cursor subscription and work inside that plan's limits, run hosted models on AI credits bought from us, or run a local model through Ollama with no AI credits. The [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) guide covers Settings and the model picker for credit-backed models, and the pricing help article confirms Ollama draws on neither a provider plan nor AI credits.

Buzz tracks LLM costs per turn inside the agent. The Buzz agent crate carries a `CacheTotalState` field alongside a `SessionUsageBaseline` and a `pricing_authority` field in its config. Each agent's provider and API key are set with `EndpointLaunchConfig` using `provider` and `api_key_env`. In practice, every model call is billed to whatever key the operator wired up for that agent. [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## Free paths each tool supports

Unstoppable Code documents two free paths. A Claude Pro or ChatGPT Pro subscriber can sign in with their existing plan and work inside its limits, so the agent work is covered by a subscription they already pay for. A local Ollama model runs on the machine and uses neither a provider plan nor AI credits. The [model setup guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) covers picking a model before the first message.

Buzz doesn't advertise a free path in its README. The source is free to read and modify under Apache 2.0, and local development is supported through Docker and Hermit, so a single engineer can run the stack on a laptop at no license cost. Any real use that calls a hosted model still runs through that provider's billing. A route that keeps model costs at zero (a locally hosted model) is not documented in the pinned source. [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## Team pricing and admin tools

Unstoppable Code lets you create a team from Personal, bring projects into it, and invite teammates by email. Organization admins can manage spend from inside the app. There is no per-seat price for the desktop app itself in the public pricing help, so a team's bill is still the model work each teammate does, through their own provider plan, shared AI credits, or Ollama. [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) and [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Buzz is self-hosted, so what a team pays is what the team's infrastructure costs. The architecture notes in the README describe a relay running on a single node with Compose or on a VPS, with a one-click Railway deploy for the quick path. Multi-tenant hosted deployments use shared Postgres plus Redis plus S3 or MinIO, with per-community scoping. Those are the line items a team's bill-payer sees: compute for the relay, a managed or self-run Postgres instance alongside Redis plus object storage, and the LLM provider keys each agent uses. There is no documented seat price, because there is no vendor in the middle. [Buzz README architecture notes](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## Which one should you pick

Pick Unstoppable Code if you want the app itself to be free, you want to keep your Claude, ChatGPT or Cursor subscription doing the work, and you'd rather pick a billing route per model than stand up infrastructure. The three routes mix cleanly, and Ollama gives a zero-cost local path to test before committing.

Pick Buzz if your team wants to run the entire agent stack end to end on Apache 2.0 code, pay its own cloud bill for Postgres, Redis, object storage and the relay, and route every LLM call through keys the team controls. That's a reasonable fit for an organization with an infrastructure team that already runs similar services and wants predictable, auditable per-turn LLM spend inside the agent.

## Frequently Asked Questions

**Does Unstoppable Code require a paid subscription?** No. The app is free to download and use with no paid Unstoppable Code subscription required. You pay only for the model work through a provider plan, AI credits, or a local Ollama model.

**What does Buzz cost to run?** The source is Apache 2.0, so the license cost is zero. Running it costs whatever your operator spends on the relay host, Postgres, Redis, and S3 or MinIO, plus every LLM call billed to each agent's provider key. The README's CacheTotalState, SessionUsageBaseline and pricing_authority fields describe how LLM spend is tracked per turn inside the agent.

**Can I use my Claude, ChatGPT or Cursor subscription with Unstoppable Code?** Yes. Sign in with your Claude or ChatGPT account in Settings and the agent work runs inside that plan's limits.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Pick which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Invite your team](https://unstoppable.ai/support/accounts-and-billing/invite-your-team) (checked 2026-12-12)
- [Unstoppable Code homepage FAQ](https://unstoppable.ai/) (checked 2026-12-12)
- [Buzz README at pinned commit 832ff39](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) (checked 2026-12-12)
