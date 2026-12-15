---
title: 'Unstoppable Code vs Atlas: Self-Hosting Options'
seoTitle: 'Unstoppable Code vs Atlas: Self-Hosting (2026)'
description: 'Compare what you can run yourself with Unstoppable Code and Atlas, including the web app and relay, the desktop build, and which features need a cloud account.'
date: 2026-12-11
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs atlas',
    'atlas self-hosting',
    'ai coding agent self-hosting',
    'docker compose ai agent',
  ]
heroImage: /blog/unstoppable-code-vs-atlas-self-hosting/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a documented Docker Compose path to run the web app and the device relay on your own server. Browser Remote Control lets you control the desktop app from a browser and requires a desktop build configured for your server. Pick Atlas if you want an Apache 2.0 desktop with local checkpoint capture and memory search alongside native Git tools. Atlas hosts the shared Team timeline and team chat.** ([Unstoppable Code self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md), [Atlas README](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md))

## The short answer

| What you can run yourself                                      | Unstoppable Code                                                                       | Atlas                                                                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server component                                               | Web app plus device relay via Docker Compose                                           | See hosted Atlas features below                                                                                                                                   |
| Desktop app                                                    | Public source MIT; a build pointed at your server is needed for Browser Remote Control | Apache 2.0 desktop source is available in the repository.                                                                                                         |
| Hosted dependencies and features unavailable when self-hosting | Cloud chats are unavailable in the self-hosted setup                                   | The shared Team timeline and team chat use hosted Atlas services. Healing runs in an Atlas-hosted container, and Ask Atlas answers questions using team sessions. |

## What you can run on your own server with Unstoppable Code

The public web app and the device relay run together through Docker Compose on hardware you control. The official public source is MIT-licensed for the desktop and mobile apps as well as the web server and device relay ([released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md)).

Prebuilt downloads from unstoppable.ai use the vendor service. For Browser Remote Control, point your desktop build at your self-hosted server and use HTTPS with a secure WebSocket relay if you’ll connect from another computer. Cloud chats let an agent keep working independently of the desktop app and are unavailable when you self-host ([self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)).

Coding projects and worktrees stay on the machine running the desktop app, even if you choose a remote model whose provider receives prompts and code context. A local Ollama model keeps that model traffic on the machine ([connect a model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)).

## What you can run on your own hardware with Atlas

The tryatlas/atlas repository publishes the Atlas desktop source under the Apache License 2.0 ([Atlas README](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md#how-it-works)).

Local checkpoint capture needs neither a network nor an Atlas account. Memory lets you search project context, such as decisions from earlier agent sessions, on your device. The knowledge base writes markdown notes to a gitignored `.atlas/` directory. Canvas gives you a local board for arranging and connecting notes. The native Git and diff views run on-device ([session capture docs](https://docs.tryatlas.cc/docs/source-control/capture#local-or-cloud), [memory docs](https://docs.tryatlas.cc/docs/context/memory#what-memory-holds)).

Background extraction can send session text to the Atlas gateway when you’re signed in or to a configured provider using your key. Handoff summarization can send the tail of the prior session to a model provider ([extraction routing](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/src-tauri/src/commands/memory_extract.rs), [handoff implementation](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/src-tauri/src/commands/memory_summarize.rs)).

The Atlas README and product docs cited here describe the desktop source and the hosted features below. They give no instructions for self-hosting those services.

The shared Team timeline requires Git and Cloud capture, which syncs a redacted record of agent activity and checkpoints. You also need to sign in and have a synced organization.

The Ask Atlas organization agent answers questions using team sessions. Healing runs as an Atlas-hosted coding agent in a container. Team chat requires an Atlas account ([Atlas timeline docs](https://docs.tryatlas.cc/docs/team/timeline#what-syncs-and-what-doesnt), [Healing docs](https://docs.tryatlas.cc/docs/source-control/self-healing), [team chat docs](https://docs.tryatlas.cc/docs/team/chat)).

## Frequently asked questions

**Can I run Atlas without an Atlas account?**

Atlas explicitly documents account-free use for Local checkpoint capture. Team chat requires an Atlas account.

**What do I get when I self-host Unstoppable Code with Docker Compose?**

Docker Compose runs the web app and the device relay together. Browser Remote Control requires a desktop build configured for your server, with HTTPS and a secure WebSocket relay for access from another computer. Cloud chats are not available in the self-hosted setup.

**Is either desktop open source?**

Yes. The Atlas desktop source is Apache 2.0. The Unstoppable Code public source for all four components (desktop app, mobile app, web server, device relay) is MIT. The Unstoppable Code cloud chat service is closed source.

## Sources

- [Unstoppable Code licensing](https://unstoppable.ai/), 2026-12-11.

- [Unstoppable Code released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md), 2026-12-11.
- [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md), 2026-12-11.
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), 2026-12-11.
- [Connect a model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), 2026-12-11.
- [tryatlas/atlas README at `4612e37`](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md), 2026-12-11.
- [Session capture docs (Atlas)](https://docs.tryatlas.cc/docs/source-control/capture#local-or-cloud), 2026-12-11.
- [Memory docs (Atlas)](https://docs.tryatlas.cc/docs/context/memory#what-memory-holds), 2026-12-11.
- [Team timeline docs (Atlas)](https://docs.tryatlas.cc/docs/team/timeline#what-syncs-and-what-doesnt), 2026-12-11.
- [Healing docs (Atlas)](https://docs.tryatlas.cc/docs/source-control/self-healing), 2026-12-11.
- [Team chat docs (Atlas)](https://docs.tryatlas.cc/docs/team/chat), 2026-12-11.
- [Apache 2.0 license (tryatlas/atlas)](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/LICENSE), 2026-12-11.
