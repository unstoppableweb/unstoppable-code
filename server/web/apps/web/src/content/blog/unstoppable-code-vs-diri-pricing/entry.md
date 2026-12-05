---
title: 'Unstoppable Code vs Diri Pricing (2026): Two Free Apps, Different Licenses'
seoTitle: 'Unstoppable Code vs Diri Pricing (2026)'
description: 'Both apps are free to download. Unstoppable Code ships under MIT, Diri under AGPL-3.0. Use your own provider account, or buy AI credits from Unstoppable Code.'
date: 2026-12-04
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri',
    'diri pricing',
    'diri license',
    'diri agpl',
    'diri cost',
    'unstoppable code pricing',
    'free coding agent apps',
  ]
heroImage: /blog/unstoppable-code-vs-diri-pricing/cover.webp
draft: false
---

**Both apps cost $0 to download and neither sells a hosted subscription. The real differences are the license (MIT vs AGPL-3.0) and that Unstoppable Code also sells optional AI credits you can top up with.**

## Which one should you pick?

Pick Diri if you want a Mac-only native app under a strong copyleft open source license and you already have your own Claude or ChatGPT subscription to bring. Pick Unstoppable Code if you want a cross-platform app (macOS, Windows, Linux) under the permissive MIT license, with the option to pay us directly for hosted model usage through AI credits.

## The Short Answer

| Cost line                        | Unstoppable Code                                                              | Diri                                           |
| -------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| Download app                     | Free                                                                          | Free                                           |
| License                          | MIT (permissive)                                                              | AGPL-3.0 (copyleft)                            |
| Account with vendor required     | No                                                                            | No                                             |
| Hosted models sold by the vendor | Yes, as AI credits                                                            | No                                             |
| How you pay for model usage      | Your Claude, ChatGPT, or Cursor subscription, our AI credits, or local Ollama | Your Claude, ChatGPT or other provider account |
| Team seat fee                    | None                                                                          | None                                           |

## License: MIT vs AGPL-3.0

Diri is released under the GNU Affero General Public License v3. The LICENSE file in the repository names AGPL-3.0, and the NOTICE file records that earlier code is still available under Apache-2.0 at the commits where it was published. AGPL-3.0 is an OSI-approved open source license with strong copyleft: if you modify Diri and let other people use it over a network, you have to share your source. [Diri LICENSE (checked December 4, 2026)](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/LICENSE)

Unstoppable Code's desktop and mobile apps are published under the MIT License, which lets you modify and ship derivatives without the AGPL's network-use clause. Our hosted services (accounts and cloud features) are closed source. [Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source)

The practical cost of the license shows up for teams building a product on top of the app. AGPL-3.0 means a fork offered to users as a service has to publish its modifications. MIT does not.

## The app itself

Diri is free to download, with a schema.org price listed as 0 USD on the home page, and there is no paid tier. Its FAQ says: "diri is free and open source under AGPL-3.0. You only pay for the agents you use, through your own Claude, ChatGPT or other accounts." [Diri home (checked December 4, 2026)](https://diri.sh/)

Unstoppable Code is also free to download and use, with no subscription from us required. You can sign in with an existing Claude, ChatGPT, or Cursor subscription and let the provider bill you, or buy AI credits from us for hosted model runs, or run a local model through Ollama for no model bill at all. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

## Model bills

Diri runs the agent CLIs you already have installed. It does not sell its own models, and its docs list 21 terminal agents it knows how to launch, including Claude Code and Codex. Each agent's own setup decides which model it calls, so your bill goes to whichever provider that agent uses. [Diri agents docs (checked December 4, 2026)](https://diri.sh/docs/agents.md)

Unstoppable Code runs Claude Code, Codex, and Cursor. You can sign in with a Claude, ChatGPT, or Cursor subscription, buy AI credits for supported hosted runs, or point the app at a local Ollama model. Local models use no credits. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

The upshot: if you already pay Anthropic or OpenAI, both apps let you reuse that subscription. If you want a single invoice from the agent app vendor, Unstoppable Code can provide one through AI credits. Diri doesn't offer that path.

## Teams and hosted tiers

Diri has no paid tier, no enterprise tier and no support contract that we could confirm in its public materials. There is also no hosted cloud workspace or team seat product. Everything runs on your Mac or your own SSH hosts. [Diri home FAQ (checked December 4, 2026)](https://diri.sh/)

Unstoppable Code has no per-seat fee from us either. Organization admins can control team spend. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

For a ten-person team running Claude Code on both apps, the client bill from the app vendor is $0 in both cases. Whatever your team spends on Claude or ChatGPT subscriptions, or on tokens through API keys, is the same on either side.

## Who pays what, step by step

- Download the app: $0 with Diri, $0 with Unstoppable Code.
- Use a Claude, ChatGPT, or Cursor subscription with Unstoppable Code, or sign in to your installed agent CLI with Diri.
- Run a hosted model without a personal subscription: buy AI credits from Unstoppable Code, or sign up for an agent account elsewhere and bring it to Diri.
- Run a local model: Ollama on Unstoppable Code.
- Pay a seat fee: neither app charges one.

## Pick Diri when

- You want a Mac-native app and the AGPL-3.0 copyleft terms suit your project.
- A Claude Code or Codex subscription (or one of the other CLIs Diri knows how to launch) already covers your agents.
- One invoice from your model provider is enough and you don't want another vendor bill for AI usage.

## Pick Unstoppable Code when

- Windows or Linux is in the mix as well as Mac, or MIT license terms fit your own derivative work.
- Buying AI credits from us keeps hosted runs on one invoice from your agent app vendor.
- Running a local model through Ollama lets you skip the model bill on routine tasks.

For a wider look at how the two kinds of license affect team adoption, see our writeup of [the best AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams). For background on what Unstoppable Code is, see [what is Unstoppable Code](/blog/categories/ai-agents/article/what-is-unstoppable-code).

## Frequently Asked Questions

**Is Diri free?** Yes. The home page lists price 0 USD and the FAQ says it is free and open source under AGPL-3.0. You pay only for the agents you use, through your own Claude, ChatGPT or other accounts. Diri home (checked December 4, 2026)

**What license does Diri use?** AGPL-3.0, per the LICENSE file at the pinned commit. The NOTICE file adds that earlier code remains Apache-2.0 at the commits where it was published. Diri LICENSE (checked December 4, 2026) · Diri NOTICE (checked December 4, 2026)

**Does Diri sell a hosted plan?** No paid tier was found in Diri's public pages or repository on December 4, 2026. There is no account with Diri and no hosted relay. Diri home FAQ (checked December 4, 2026)

**How does Unstoppable Code bill you?** The app is free. You can sign in with a Claude, ChatGPT, or Cursor subscription and let that provider bill you, buy AI credits from us for hosted runs, or use Ollama locally for no model bill. Is Unstoppable Code free?

**Which license is Unstoppable Code under?** MIT for the desktop and mobile apps. Hosted services are closed source. Is Unstoppable Code open source?

## Sources

Diri repository pinned at commit `b5446bd25b22070887ec7e77a79dca627f4e5249`. All Diri links below checked December 4, 2026.

- [Diri home page](https://diri.sh/)
- [Documentation hub](https://diri.sh/docs/)
- [LICENSE file at pinned commit](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/LICENSE)
- [NOTICE file at pinned commit](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/NOTICE)
- [README at pinned commit](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/README.md)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source)
