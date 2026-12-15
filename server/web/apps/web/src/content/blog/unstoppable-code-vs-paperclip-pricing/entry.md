---
title: 'Unstoppable Code vs Paperclip (2026): Pricing'
seoTitle: 'Unstoppable Code vs Paperclip: Pricing'
description: 'Unstoppable Code vs Paperclip pricing. Compare app cost, provider spend, free paths, and team options at today sourced pins.'
date: 2026-12-10
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paperclip',
    'paperclip pricing',
    'unstoppable code pricing',
    'mit licensed ai agent manager',
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-pricing/cover.webp
draft: false
---

**Both tools are free to run. Unstoppable Code is a free desktop app that bills model use through your Claude or ChatGPT subscription, AI credits, or local Ollama. Paperclip is MIT licensed and self hosted, and token spend passes through to your own provider keys.** [Unstoppable Code pricing FAQ](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [Paperclip README](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#license)

## The short answer

| Cost line             | Unstoppable Code                                                                | Paperclip                                                                      |
| --------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| App or license        | Free to download and use, no paid Unstoppable Code subscription required        | MIT licensed, self hosted at no cost                                           |
| Model and token spend | Your Claude or ChatGPT subscription, AI credits bought from us, or local Ollama | Pass through to your own provider keys, tracked and budget capped by Paperclip |
| Hosted option         | Hosted web agents run in the cloud and use AI credits                           | Cloud hosted on a waitlist, no published pricing                               |

## What the app or license costs

Unstoppable Code is a desktop app for macOS, Windows or Linux. The app itself is free. No paid Unstoppable Code subscription is required to use it, per the pricing FAQ. You get the agent runner, the diff view, worktrees, workflows or Remote Control without a license fee.

Paperclip takes a different route to the same place. The project is MIT licensed. Self hosted. Clone the repo, run a single Node.js process with an embedded Postgres, and you are off. No account on anyone's servers is required for a local run, per the README.

Both land at zero before a single model call.

## What the model providers cost

This is where the actual bill shows up for most teams.

Unstoppable Code connects to your model provider three ways. Sign in with your existing Claude or ChatGPT subscription and the app runs chats on that account. Buy AI credits from us for hosted models. Or point the app at a local Ollama install and skip credits entirely. The [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) support article walks through each path.

Paperclip passes token spend through to the provider keys you configure. The README's cost control feature states that Paperclip tracks usage and can budget cap it, but it does not charge for it. The quickstart's `test-drive` block accepts `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`. That is where the dollars go.

In practice, both tools point you at the same bill: whatever your chosen provider charges for inference. AI credits are the one exception: there, you buy model time from us directly.

## Free paths that avoid provider bills

If you want to run agents for zero outside spend, both tools have a documented way.

For Unstoppable Code, the feature map's Agents and models row names local Ollama. Ollama runs on your computer without credits. You trade model quality for cost, and nothing leaves your machine for the model step.

Paperclip's self hosted mode is free on the tool side, but model calls still go to a provider if you configure one. The quickstart documents provider environment variables for commercial models. For a fully local setup, Paperclip's custom processes or external adapter packages appear in the providers table as supported runners, which is the hook most teams use to point at a local model. No dollar figure for self hosting appears in the README.

## Teams, budgets and hosted options

Unstoppable Code supports teams. You create a team from Personal, bring projects into it and invite teammates by email. Organization admins can manage spend. The team feature itself is covered in the [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) article and the feature map.

Paperclip's governance and approvals system includes budget hard stops with warning thresholds, execution policies with configurable review or approval stages, plus per company and per person scoped secrets, per the README's Governance and Approvals system. If a cost control board around model spend is the point of your evaluation, that list is worth a close read.

On hosted pricing, both sides have a gap you should know about. Unstoppable Code's hosted web agents use AI credits, with no specific credit price in the feature map. Check the live app for current numbers. Paperclip's cloud hosted offering is on a waitlist with no published pricing in the README.

## Which one should you pick

Pick Unstoppable Code if you want a desktop app with no subscription, you already pay for a Claude or ChatGPT plan, and you would like one place to run it that includes worktrees, a diff view, Create PR, workflows or Remote Control at no additional app cost. The AI credits route is useful when you want hosted models without juggling a separate provider account.

Pick Paperclip if a self hosted MIT licensed server is the hard requirement, you want budget hard stops and board approval workflows built into the tool, and you are comfortable running Postgres and a Node.js process yourself. Paperclip's governance list reads like it was built for organizations that want tight control of model spend across many agents.

## Frequently Asked Questions

**Does Unstoppable Code require a paid subscription?** No. The pricing FAQ confirms the app is free to download and use with no paid Unstoppable Code subscription required. You pay your model provider separately, buy AI credits, or run Ollama locally.

**Does Paperclip charge for token usage?** No. The README states that agent API spend passes through to your own provider keys. Paperclip tracks that spend and can budget cap it, but it does not charge for it.

**Can either tool be free end to end?** Yes, if you are willing to use a local model. Unstoppable Code supports Ollama. Paperclip is MIT licensed and self hosted, and a local model is the way to avoid provider bills. Quality differs from hosted frontier models.

## Sources

- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [Unstoppable Code homepage](https://unstoppable.ai/)
- [Paperclip README at pinned commit](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md)
- [License section at pin](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#license)
- [Quickstart at pin](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#quickstart)
