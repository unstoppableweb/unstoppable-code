---
title: 'Unstoppable Code vs Paseo (2026): Self-Hosting the Whole Stack'
seoTitle: 'Unstoppable Code vs Paseo (2026): Self-Hosting'
description: 'Compare Unstoppable Code and Paseo for self-hosting, from where agents run to which relays and workflow services you can deploy yourself.'
date: 2026-12-08
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paseo',
    'paseo self hosting',
    'self hosted ai coding agents',
    'apache 2.0 agent orchestrator',
  ]
heroImage: /blog/unstoppable-code-vs-paseo-self-hosting/cover.webp
draft: false
---

**Choose Paseo if you want a headless daemon and the option to host a Hub that starts agent runs from GitHub or Linear events. Choose Unstoppable Code if you want agents to run locally in the downloaded desktop app and want us to host Remote Control.** Both publish a relay you can run yourself. For self-hosted Remote Control, Unstoppable Code requires a desktop build for your server. [Paseo overview](https://paseo.sh/) · [Paseo Hub](https://paseo.sh/hub) · [Unstoppable Code server guide](https://github.com/unstoppableweb/unstoppable-code/tree/source-web/v1.0.0#run-your-own-server)

## The Short Answer

| Part of the stack            | Unstoppable Code                                                                                         | Paseo                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Desktop and mobile apps      | First-party source under MIT                                                                             | First-party source under Apache 2.0                                                                                  |
| Agent runtime                | Local agents run on the computer with the desktop app                                                    | Daemon runs on a machine you choose                                                                                  |
| Phone and remote relay       | Prebuilt apps use our hosted relay. Self-hosted Remote Control requires a desktop build for your server. | Optional relay with a separate Apache 2.0 repository                                                                 |
| Team and workflow backend    | Hosted activity sharing. The self-hosted server supports organization accounts and settings.             | Optional Apache 2.0 Hub, self-hostable with Docker Compose                                                           |
| Product accounts and billing | Optional hosted AI credits. Self-hosted accounts are available.                                          | No Paseo account for the core app. Self-hosted Hub requires an operator account. Hosted Hub has free and paid plans. |

## What each project actually lets you self-host

Paseo's app and daemon are Apache 2.0, with separate licenses for third-party components. You can run the daemon on a laptop or a server and connect to it from another device. The optional relay has its own Apache 2.0 repository. It's off on new installs. When you enable it, traffic between your phone and daemon is end-to-end encrypted. [Paseo license](https://github.com/getpaseo/paseo/blob/6d9c2f71d92937a95bd2309d6f8e924eb20ef4e6/LICENSE) · [Security docs](https://paseo.sh/docs/security) · [Relay license](https://github.com/getpaseo/paseo-relay/blob/74de39d0498525436fababc49868ddebac6f8d2e/LICENSE)

Unstoppable Code publishes the first-party desktop, mobile and server source under MIT. The published server includes the web app and device relay, which run together with Docker Compose. Downloaded apps connect to our hosted service, so to use Remote Control with a server you run yourself, you need a desktop app built for that server. Cloud chats still run on our hosted service. Billing and AI credits also stay hosted. [Unstoppable homepage](https://unstoppable.ai/) · [Server self-hosting guide](https://github.com/unstoppableweb/unstoppable-code/tree/source-web/v1.0.0#run-your-own-server) · [Self-hosted features](https://github.com/unstoppableweb/unstoppable-code/blob/source-web/v1.0.0/server/web/guide/features.md)

## Paseo for the infrastructure team

Start with the daemon. Paseo publishes a Docker image for running it, and the agents it manages still need their own software and credentials. Those agents can make calls to their providers even when you run the daemon yourself. [Paseo overview](https://paseo.sh/) · [Docker docs](https://paseo.sh/docs/docker)

Add Hub if you want events from tools such as GitHub or Linear to start runs on your daemon. You can deploy Hub with Docker Compose or run it with `npx @getpaseo/hub`. A self-hosted Hub needs its own operator account, and you must grant Hub permission on each daemon where it can start runs. If you use the hosted service, the Free plan includes one seat and 50 runs a month. The separate Pro plan costs $15 per seat per month and includes unlimited runs. [Paseo Hub](https://paseo.sh/hub) · [Hub self-hosting](https://paseo.sh/docs/hub/self-hosting) · [Hub security](https://paseo.sh/docs/hub/security)

## Unstoppable Code for teams fine with hosted services

With the downloaded desktop app, local agents run on your computer. When you use your own subscription with a hosted model provider, prompts and code context go to that provider. With local Ollama, inference runs on your machine. [Connect your AI models](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Hosted services and data flows](https://github.com/unstoppableweb/unstoppable-code/blob/source-web/v1.0.0/HOSTED-SERVICES.md)

Activity sharing is off by default. You can opt in to syncing plans or transcripts, while Remote Control uses the device relay to carry encrypted session traffic independently of activity sharing. Web agents run in hosted environments. [Hosted services and data flows](https://github.com/unstoppableweb/unstoppable-code/blob/source-web/v1.0.0/HOSTED-SERVICES.md) · [Remote Control](https://unstoppable.ai/products/remote-control)

## Which one should you pick?

For phone access through a relay you run yourself, pick Paseo. For phone access through a hosted relay with the downloaded desktop and mobile apps, pick Unstoppable Code. [Paseo security docs](https://paseo.sh/docs/security) · [Paseo relay setup](https://github.com/getpaseo/paseo-relay/blob/74de39d0498525436fababc49868ddebac6f8d2e/README.md) · [Self-hosted features](https://github.com/unstoppableweb/unstoppable-code/blob/source-web/v1.0.0/server/web/guide/features.md)

## Frequently Asked Questions

**Can I self-host Unstoppable Code's Remote Control relay?** Yes, for a desktop app built for your server. Remote access from other computers also needs HTTPS and a secure WebSocket relay URL. The downloaded mobile app connects to our hosted service. Self-hosted features

**Is Paseo's daemon the same as its Hub?** Hub is optional. The daemon manages the agents, and Hub triggers runs on connected daemons. Paseo Hub

**Does Paseo need an account?** The core app requires no Paseo account. You still supply credentials for the agents you use. Security docs · Paseo overview

## Sources

- [Paseo overview and FAQ](https://paseo.sh/)
- [Security and relay documentation](https://paseo.sh/docs/security)
- [Hub pricing and self-hosting](https://paseo.sh/hub)
- [Unstoppable Code homepage](https://unstoppable.ai/)
- [Server self-hosting guide](https://github.com/unstoppableweb/unstoppable-code/tree/source-web/v1.0.0#run-your-own-server)
- [Accounts and AI credits](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
