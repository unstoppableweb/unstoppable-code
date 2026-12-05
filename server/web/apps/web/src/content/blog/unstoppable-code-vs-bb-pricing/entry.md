---
title: 'Unstoppable Code vs bb Pricing (2026): Both Apps Are Free MIT'
seoTitle: 'Unstoppable Code vs bb Pricing (2026)'
description: 'Both apps are free and MIT-licensed. You pay your own agent providers in bb; Unstoppable Code also sells AI credits and runs hosted web agents.'
date: 2026-12-04
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs bb',
    'bb pricing',
    'bb cost',
    'bb mit license',
    'bb open source',
    'is bb free',
    'bb vs unstoppable code cost',
  ]
heroImage: /blog/unstoppable-code-vs-bb-pricing/cover.webp
draft: false
---

**Both Unstoppable Code and bb are free to download under the MIT License. You pay your own agent providers in bb. Unstoppable Code also sells AI credits for its hosted options.**

## Which one should you pick?

Pick bb if you want a fully self-run tool with no vendor-billed option. Pick Unstoppable Code if you want the free desktop app and the choice to buy AI credits or run hosted web agents when you don't want to manage providers yourself.

## The Short Answer

| Cost line                | Unstoppable Code                                                          | bb                                            |
| ------------------------ | ------------------------------------------------------------------------- | --------------------------------------------- |
| App itself               | Free to download, MIT-licensed desktop and mobile apps                    | Free and MIT-licensed desktop, web and CLI    |
| Model bill               | Your Claude, ChatGPT, or Cursor subscription, AI credits, or local Ollama | You pay your own agent providers directly     |
| Hosted option            | Hosted web agents on AI credits                                           | bb cloud AI features with a daily usage limit |
| Paid plan from the maker | AI credits sold by Unstoppable Code                                       | No paid plan found; pricing page returns 404  |
| License                  | MIT (desktop and mobile apps)                                             | MIT (whole project)                           |

## License: both MIT

bb is MIT-licensed. The `LICENSE` file at commit `b0ddaad` says "Copyright (c) 2026 Michael Yong", and the website footer credits "© 2026 Terragon Labs, Inc." ([bb LICENSE at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/LICENSE), checked December 4, 2026)

Unstoppable Code's desktop and mobile apps are open source under the MIT License, with the source on GitHub. Our hosted services (accounts, cloud features) are closed source. ([Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source))

## The app itself

The bb app is free. The website says "Free and open source" and "Free and self-hostable". There is no pricing page; `https://getbb.app/pricing` returns 404. You can run `npx bb-app@latest` to serve a web app at `localhost:38886`, install the desktop build, or use the `bb` CLI. ([bb download](https://getbb.app/download), checked December 4, 2026)

Unstoppable Code is a free desktop app for macOS, Windows and Linux. You don't pay us to install it or to sign in. ([Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free))

## Who pays the model bill

bb uses provider CLIs you install and sign in to yourself. Its README calls that "bring your own subscription". Your prompts and code go from the bb server you run to the AI provider you pick. When you pay Claude or OpenAI for a subscription or API usage, that bill stays between you and them. ([bb privacy page](https://getbb.app/privacy), checked December 4, 2026)

Unstoppable Code works the same way when you sign in with an existing Claude, ChatGPT, or Cursor subscription: your provider handles billing and sets your limits. If you'd rather not bring a subscription, you can buy AI credits from Unstoppable Code to pay for hosted model usage, or run a local model through Ollama and avoid the model bill entirely. The local option depends on what your computer can run. ([Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free))

## Hosted or cloud add-ons

bb has an optional "bb cloud AI" service for thread titles, commit messages and voice input. Its plugin page says these features are "included with your bb account" with a daily usage limit. I did not find a paid tier that lifts the limit. ([bb-ai at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/plugins/bb-ai/PLUGIN_OVERVIEW.md))

Unstoppable Code also runs hosted web agents, and those draw on AI credits you've bought. If you don't want to manage providers yourself, that's the paid path from us. ([Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free))

## Teams and admin controls

bb is single-owner by default. The docs describe one account owner, and the local and LAN API is unauthenticated. The project's own README warns: "The server API is unauthenticated and permits command execution and file reads, so use this only behind a trusted network boundary." I didn't find team seats, roles or SSO in the docs. ([bb README at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/README.md))

Unstoppable Code lets you invite your team, and organization admins can control how much members spend on AI credits. The desktop app stays free; the admin bill is whatever your team uses. ([Best AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams))

## Who pays the bills, side by side

Ten teammates installing bb pay nothing to bb. Each person brings a provider subscription, and that bill goes to the provider.

Ten teammates installing Unstoppable Code also pay nothing to install. The same subscription path works for their Claude, ChatGPT, or Cursor accounts. The paid path is AI credits, used for hosted model runs and hosted web agents, with admin controls on spend.

## Pick bb when

Pick bb when you want a fully open source tool that you run on your own machines, with no vendor-billed credit option in the picture. Pick bb when you want to add any ACP-compatible agent from its registry and mix providers in one task.

## Frequently Asked Questions

**Is bb free?** Yes. bb is MIT-licensed. The website says "Free and open source" and "Free and self-hostable", and its pricing page returns 404. (bb download page)

**Does bb sell a paid plan?** I did not find one. "bb cloud AI" features are included with a bb account at a daily usage limit; costs beyond that limit are not documented. (bb-ai PLUGIN_OVERVIEW at b0ddaad)

**Is Unstoppable Code free?** The desktop app is free to download and use, under the MIT License. Hosted web agents and hosted models cost AI credits. (Is Unstoppable Code free?)

**Who pays for the model in each app?** In bb, you do, through your own provider accounts. In Unstoppable Code, you can bring a Claude, ChatGPT, or Cursor subscription, buy AI credits, or use local Ollama. (Is Unstoppable Code free?)

**What license do they use?** Both use the MIT License. Unstoppable Code's hosted services (accounts, cloud features) are closed source. (Is Unstoppable Code open source?)

## Sources

bb and Unstoppable Code pages checked December 4, 2026. Repository links use pinned commit `b0ddaad731565d7e4de68d824120d802fc78f7d5`.

- [bb download page](https://getbb.app/download)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [bb privacy page](https://getbb.app/privacy)
- [Is Unstoppable Code open source?](https://unstoppable.ai/support/getting-started/is-unstoppable-code-open-source)
- [bb LICENSE at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/LICENSE)
- [Best AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)
- [bb README at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/README.md)
- [bb-ai PLUGIN_OVERVIEW at b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/plugins/bb-ai/PLUGIN_OVERVIEW.md)
