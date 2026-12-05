---
title: 'Unstoppable Code vs bb (2026): Desktop App or Server You Run'
seoTitle: 'Unstoppable Code vs bb (2026): Code Privacy'
description: 'See where model requests go in Unstoppable Code and bb and what each app shares by default.'
date: 2026-12-04
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs bb',
    'bb privacy',
    'bb coding agent',
    'where code goes ai agent',
    'bb self hosted',
    'bb telemetry',
    'ai coding tool privacy',
  ]
heroImage: /blog/unstoppable-code-vs-bb-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want to open a local repository in a desktop app with activity sharing off by default. Pick bb if you want to host bb on a machine you manage and connect to it from your laptop or phone.**

## The Short Answer

|                  | Unstoppable Code                                                         | bb                                                            |
| ---------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Where agents run | On the computer running the desktop app                                  | On the bb server or an enrolled execution machine             |
| Model setup      | Local Ollama or cloud models via subscriptions or AI credits             | Provider CLIs you install and sign in to                      |
| Sharing defaults | Activity sharing defaults off. Usage data has separate first-run consent | Usage telemetry is on by default in production builds         |
| Remote access    | Remote Control from mobile or browser, with the desktop app open         | Local network or Tailscale plugin. Optional bb connect relay. |

## Where code and prompts go

When you open a repository in Unstoppable Code, the desktop agent reads and edits files on that computer. With a direct subscription connection, model requests go to Anthropic for Claude Code, OpenAI for Codex, or Cursor for Cursor models. When you use AI credits, requests pass through Unstoppable Code’s hosted model gateway. With a local Ollama model, inference runs on your computer. [Unstoppable privacy policy](https://unstoppable.ai/privacy)

bb’s clients connect to your bb server, which can run on the same laptop or on another machine you manage. For model requests, bb uses the provider CLI you’ve signed in to. The bb privacy policy describes the route from your client through your bb server to your chosen AI provider. [bb privacy policy](https://getbb.app/privacy) · [bb README](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/README.md)

## Telemetry and activity sharing

Unstoppable Code’s activity sharing setting controls sync to Unstoppable’s cloud, including transcripts and plans. It starts off. The privacy policy separately describes usage counts based on requests such as update checks. [Unstoppable privacy policy](https://unstoppable.ai/privacy)

bb sends usage telemetry by default in production builds. Its privacy policy says the data includes events such as app starts and plugin use, with thread and message activity reduced to daily counts for PostHog. Those events exclude prompt text and source code. File names are excluded too. Set `BB_TELEMETRY=false` when launching bb, or turn off **Share anonymous usage data** in **Settings > General**. [bb privacy policy](https://getbb.app/privacy) · [bb README](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/README.md)

## Which one should you pick for remote access?

With Unstoppable Code’s Remote Control, you can follow a task and answer the agent from a browser or the mobile app while the desktop app stays open. [Remote Control for Unstoppable Code](https://unstoppable.ai/products/remote-control)

On bb, the phone app connects to your server. The optional bb connect relay gives the server a `getbb.app` address. The relay terminates TLS, so it can see the traffic it forwards. bb documents direct local network access and a Tailscale plugin as other connection options. [bb privacy policy](https://getbb.app/privacy) · [bb multiple-devices docs](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md)

## Frequently Asked Questions

**Where does my code go in Unstoppable Code?** The desktop agent works on files on your computer. Direct subscription requests go to the provider. AI credit requests pass through Unstoppable Code’s hosted model gateway. Local Ollama runs inference on your computer. Activity sharing is off by default.

**Where does my code go in bb?** The bb privacy page says your prompts and project files go through your bb server to your chosen AI provider.

**Is bb open source?** Yes, under the MIT License in the get-bb/bb repo. Unstoppable Code's desktop and mobile apps are MIT too, per the live homepage. Its hosted services are closed source.

**Does bb collect telemetry?** Yes. Usage telemetry is on by default in production builds. Turn it off with BB_TELEMETRY=false or under Settings > General.

**Can I run bb without exposing it to the internet?** Yes. bb documents direct access over your local network without the bb connect relay. bb privacy policy

## Sources

- [README for bb @ b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/README.md), checked December 4, 2026.
- [LICENSE for bb @ b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/LICENSE), checked December 4, 2026.
- [Privacy page at getbb.app](https://getbb.app/privacy), checked December 4, 2026.
- [Multiple devices docs @ b0ddaad](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md), checked December 4, 2026.
- [Homepage for Unstoppable Code](https://unstoppable.ai), checked December 4, 2026.
- [Unstoppable privacy policy](https://unstoppable.ai/privacy), checked December 4, 2026.
- [Remote Control for Unstoppable Code](https://unstoppable.ai/products/remote-control), checked December 4, 2026.
