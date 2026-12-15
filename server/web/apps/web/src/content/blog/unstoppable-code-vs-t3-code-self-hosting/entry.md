---
title: 'Unstoppable Code vs T3 Code: Self-hosting'
seoTitle: 'Unstoppable Code vs T3 Code: Self-hosting (2026)'
description: 'Compare Unstoppable Code and T3 Code on self-hosting: Docker Compose for the web app and relay versus a user-managed host where the agents run.'
date: 2026-12-11
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs t3 code',
    't3 code self-hosting',
    'ai coding agent self-hosting',
  ]
heroImage: /blog/unstoppable-code-vs-t3-code-self-hosting/cover.webp
draft: false
---

**Pick T3 Code if you want the default install to be the self-hosted one, with agents on whichever machine you put the T3 Code server on. Pick Unstoppable Code if you want a desktop agent host plus an optional Docker Compose path for the web app and device relay.** [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md) · [Unstoppable Code self-hosted matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)

## The short answer

| Self-host path                | Unstoppable Code                                                                                                                 | T3 Code                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| What you run yourself         | Public web app plus device relay via Docker Compose. Prebuilt desktop apps still talk to the vendor's service.                   | The T3 Code server, which also runs the agents. Clients (desktop, web, iOS, Android) connect to it.                    |
| Where the agent actually runs | On the desktop computer that opens the chat. A self-hosted web surface pairs to that desktop.                                    | On the machine running the T3 Code server. Can be a laptop, a home server, or a user-managed VPS.                      |
| What a browser needs          | A desktop build configured for your server, plus HTTPS and a secure WebSocket for the Remote Control relay from another machine. | HTTPS for the hosted browser client. Plain HTTP works on LAN through the direct URL or the desktop and mobile clients. |

## Where the agent actually runs

T3 Code puts the agent on the machine running the T3 Code server, and that is the normal install path. The server can live on a local desktop, an always-on home server, or a VPS you manage yourself. Desktop and web clients connect to that host, as do iOS and Android apps. If you install the desktop app on your laptop and nothing else, your laptop is the host ([T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md), [install guide](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/install.md)).

Unstoppable Code works differently. Here, the desktop app is the agent host, and each task in a Code project opens its own git worktree. The optional self-hosted path covers the web app and device relay through Docker Compose, which gives you a server you own for the browser and paired-device channel. The agent still runs on the desktop that opens the chat ([self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)).

## What a browser needs to reach the host

For T3 Code, the hosted browser client needs HTTPS. The docs describe Tailscale with HTTPS, and a desktop configuration can manage an SSH environment with port forwarding. On the same LAN or private network, plain HTTP works through the direct URL or the desktop and mobile client ([remote access](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/remote-access.md)).

For Unstoppable Code, browser Remote Control on a self-hosted deployment needs two pieces. First, a desktop build configured to point at your server, not the vendor's. Second, HTTPS plus a secure WebSocket on the relay so a browser on another machine can connect through it. Prebuilt installers from unstoppable.ai talk to the vendor's service, and cloud chats are not part of the self-hosted setup ([self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)).

## Keeping the host awake

T3 Code's docs call out one detail worth planning for. A desktop-only local server stops when its last window closes unless a background service is running. The background service doc covers setup on each major desktop OS so the host keeps accepting threads after you close the desktop window ([background service](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/background-service.md)).

For Unstoppable Code, the Docker Compose stack runs as its own process set. The desktop that pairs to it still needs to be open for a Remote Control session to reach a running chat, and hosted cloud chats are not part of the self-hosted setup ([README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md)).

## License and what shipping your own build costs

T3 Code's source is MIT, and T3 Tools reserves the product's branding and trademarks, so a fork you redistribute should rename. The app itself is free, and you pay the model and agent providers you connect. T3 Connect is free for three linked hosts per account. Phones and browsers are excluded from that count. A paid T3 Chat subscription raises the host cap to 10 on Pro or 100 on Premier ([MIT LICENSE](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/LICENSE), [FAQ](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/faq.md)).

Unstoppable Code's public source is MIT across the desktop and mobile apps as well as the web server and device relay. The vendor-operated cloud chat service and other services in the hosted-services doc are closed source. To self-host, you build a desktop that points at your server, then run Docker Compose for the web and relay pair ([pinned MIT license](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/LICENSE), [hosted-services scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md)).

## Which one should you pick

Pick T3 Code if you want self-hosting to be the normal install path. The server you run is the machine the agent runs on. Pointing it at an always-on box or a VPS gets you phone and browser access without a parallel vendor service, and the background service doc covers the last-window case.

Pick Unstoppable Code if you want the desktop as your agent host, each task in its own git worktree, and the option to self-host the web surface and relay later. The Docker Compose path is a parallel option, not the default, so you can start on the vendor's service and move the web and relay in-house without changing how your team files tasks. For browser Remote Control on that setup, plan for a desktop build pointed at the server and HTTPS with a secure WebSocket on the relay.

## Frequently asked questions

**Do I have to self-host T3 Code to use it?**

No. The server runs on whichever machine you install it on, including your laptop. Self-hosting is the same install scaled to a box your phone or browser is meant to reach.

**Does Unstoppable Code's self-host cover the cloud chat service?**

No. The documented self-hosted setup covers the web app and device relay through Docker Compose. Cloud chats are vendor-operated and not part of that setup.

**Can I use the prebuilt Unstoppable Code desktop against my self-hosted server?**

The prebuilt apps use the vendor's service. A self-hosted server needs a desktop build configured to point at it, and browser Remote Control on top of that needs HTTPS and a secure WebSocket relay.

## Sources

- [Unstoppable Code homepage, public source and license](https://unstoppable.ai/), 2026-12-11.

- [Unstoppable Code released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md), 2026-12-11.
- [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md), 2026-12-11.
- [Pinned MIT license](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/LICENSE), 2026-12-11.
- [Hosted-services scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md), 2026-12-11.
- [T3 Code README at `875b1ef`](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md), 2026-12-11.
- [Install guide for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/install.md), 2026-12-11.
- [Remote access doc for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/remote-access.md), 2026-12-11.
- [Background service setup for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/background-service.md), 2026-12-11.
- [MIT LICENSE for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/LICENSE), 2026-12-11.
- [Trademark policy for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/TRADEMARK.md), 2026-12-11.
- [FAQ for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/faq.md), 2026-12-11.
