---
title: 'Unstoppable Code vs Paseo Pricing (2026): Two Free Apps, Different Licenses'
seoTitle: 'Unstoppable Code vs Paseo Pricing (2026)'
description: 'Both apps are free to run. Unstoppable Code is MIT with paid AI credits. Paseo is Apache 2.0 with an optional $15 per seat Hub tier.'
date: 2026-12-04
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paseo',
    'paseo pricing',
    'paseo cost',
    'paseo apache license',
    'paseo hub pricing',
    'unstoppable code cost',
    'paseo vs unstoppable code',
  ]
heroImage: /blog/unstoppable-code-vs-paseo-pricing/cover.webp
draft: false
---

**Both apps are free to download. The license is the plain difference: the Unstoppable Code desktop app is MIT, and the Paseo app is Apache 2.0.**

## Which one should you pick?

Pick Paseo if Apache 2.0 matters to your team or you want the whole stack, including the Hub service, under one open source license. Pick Unstoppable Code if you want the free MIT desktop app and plan to pay for models through a Claude, ChatGPT, or Cursor subscription or AI credits from us.

## The Short Answer

| Plan tier      | Paseo                                                              | Unstoppable Code                                                                        |
| -------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| App cost       | $0, Apache 2.0 open source                                         | $0 desktop app, MIT open source                                                         |
| Models         | You bring your own agent CLIs and credentials                      | Your own Claude, ChatGPT, or Cursor subscription, purchased AI credits, or local Ollama |
| Hosted service | Paseo Hub Free at $0 per month, 1 seat and 50 agent runs per month | AI credits bought from Unstoppable Code                                                 |
| Paid team tier | Paseo Hub Pro at $15 per seat per month, unlimited runs            | Free desktop app with admin controls for organization spend                             |

## License for the app and the Hub

Paseo's source is Apache 2.0, and its license file says "Except for those third-party components, Paseo is licensed under the Apache License, Version 2.0." Paseo Hub is Apache 2.0 too, and the Hub page reads, "Run it yourself under Apache 2.0 or use the hosted service." [Paseo LICENSE on GitHub](https://github.com/getpaseo/paseo/blob/4810eb2d74586cf6df054cf7b2109188a4565a9c/LICENSE) · [paseo.sh/hub](https://paseo.sh/hub)

The Unstoppable Code desktop and mobile apps are MIT-licensed, with source on GitHub. Hosted services such as accounts and cloud features stay closed source. [Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source)

## Free vs paid, side by side

The Paseo app has no paid tier. Its site says, "Yes. Paseo is free and open source. You need agent providers installed with your own credentials." Paseo Hub is a separate, optional service. Hub Free is $0 per month with 1 seat and 50 agent runs, and Hub Pro is $15 per seat per month with unlimited runs. You can also self-host the Hub for free under Apache 2.0. [paseo.sh FAQ](https://paseo.sh) · [paseo.sh/hub](https://paseo.sh/hub)

The Unstoppable Code desktop app is free to download and use. If you sign in with an existing Claude, ChatGPT, or Cursor subscription, that provider handles your billing and sets your usage limits. If you want Unstoppable Code's hosted models, buy AI credits. Local Ollama models use no credits. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

## Who pays the model bill

Both tools follow the same rule here: you bring your own agent accounts, and the provider bills you. Paseo wraps the CLIs you install and sign in to yourself, so Claude Code bills you through Anthropic, Codex through OpenAI, and so on. [Paseo supported providers](https://github.com/getpaseo/paseo/blob/4810eb2d74586cf6df054cf7b2109188a4565a9c/public-docs/supported-providers/index.md)

Unstoppable Code works the same way for subscriptions, and adds its own AI credits as a hosted-model option. Choose a model for each chat from Claude Code, Codex, Cursor, or your local Ollama models. [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)

## Team and hosted tiers

Ten dashboard members on Paseo Hub Pro cost $150 a month before model charges. Hub counts dashboard members and pending invitations as seats. Teammates who only trigger agents through GitHub, Slack or Discord do not count. Hub Free includes one dashboard seat and 50 agent runs per month. The self-hosted option is free under Apache 2.0, and you supply the server. [paseo.sh/hub](https://paseo.sh/hub)

Ten teammates on the Unstoppable Code desktop app also have a $0 client bill. Organization admins can control how much members spend on AI credits. Model charges depend on each person's setup. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) · [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)

## Who pays, and what for

With Paseo, you pay the agent providers directly for model use. The app itself never charges you, and the Hub is only on the bill if you choose the hosted Pro plan. [paseo.sh FAQ](https://paseo.sh)

With Unstoppable Code, your choices are the same subscription or API path for your own models, plus the option to buy AI credits from us for hosted models. A team can mix those paths across members without changing the $0 price of the app. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

## Pick Paseo when

Pick Paseo if you want everything the vendor ships under an OSI-approved open source license, including the hosted-service code. Paseo's license covers the app and the Hub, and the daemon can run on any machine you choose. If a copyleft clause in a dependency license would block adoption at your company, Apache 2.0 can be the simpler pick on paper. [paseo.sh/hub](https://paseo.sh/hub)

## Frequently Asked Questions

**Is Paseo free?** Yes. The Paseo app is free under Apache 2.0, per the LICENSE file and the paseo.sh FAQ.

**How much is Paseo Hub?** Hub Free is $0 per month with 1 seat and 50 agent runs. Hub Pro is $15 per seat per month with unlimited runs. Self-hosting the Hub is free under Apache 2.0. paseo.sh/hub

**What license is Paseo under?** Apache License 2.0. The license file names Apache 2.0 for the project, and the Hub page describes the Hub as Apache 2.0 as well. Paseo LICENSE

**How does Unstoppable Code bill you?** The desktop app is free. Unstoppable Code sells AI credits for hosted models. With your own Claude, ChatGPT, or Cursor subscription, your provider handles billing. Local Ollama uses no AI credits. Is Unstoppable Code free?

## Sources

Paseo pricing, license and Hub pages checked December 4, 2026. The Paseo repository links below use commit `4810eb2d74586cf6df054cf7b2109188a4565a9c`.

- [Paseo home and FAQ](https://paseo.sh)
- [Hub plans at paseo.sh/hub](https://paseo.sh/hub)
- [LICENSE at commit 4810eb2](https://github.com/getpaseo/paseo/blob/4810eb2d74586cf6df054cf7b2109188a4565a9c/LICENSE)
- [Supported providers at commit 4810eb2](https://github.com/getpaseo/paseo/blob/4810eb2d74586cf6df054cf7b2109188a4565a9c/public-docs/supported-providers/index.md)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source)
- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Best AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)
