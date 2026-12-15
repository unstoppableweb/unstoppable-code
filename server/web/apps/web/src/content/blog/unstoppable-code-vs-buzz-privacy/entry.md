---
title: 'Unstoppable Code vs Buzz (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Buzz: Privacy'
description: 'Unstoppable Code vs Buzz on privacy. Compare where your project, prompts and code context go, what self-hosting changes, and the telemetry picture.'
date: 2026-12-10
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'buzz privacy',
    'where does ai coding code go',
    'self hosted ai coding',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a desktop app that keeps the project and its worktrees on your own computer and lets you choose where the model runs. Pick Buzz if you want to self host the whole platform on your own relay with Postgres, Redis plus object storage.** [Unstoppable Code](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Buzz README at pinned commit](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## The short answer

| Where things go               | Unstoppable Code                                                             | Buzz                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| The project and its worktrees | Stored on your computer in the desktop app                                   | Events stored in the operator's Postgres, with object storage in S3 or MinIO                                        |
| Prompts and code context      | Go to the model provider you choose. Local Ollama models stay on the machine | Go to the provider named in each agent's `EndpointLaunchConfig`, keyed by the environment variable in `api_key_env` |

## Where the project and worktree live

In Unstoppable Code, a task is a chat with an agent. In a Code project, every new task opens its own git worktree on its own branch. Local projects and worktrees are stored on the computer running the desktop app, which ships for macOS, Windows or Linux. Hosted web agents also exist and run in the cloud when you pick that path.

Buzz is a different shape. It is a relay plus storage. The data lives there. Every message, reaction, workflow step, review approval or git event is a signed Nostr event. Events are stored in Postgres with full text search, Redis handles pub sub and presence, and object storage uses S3 or MinIO through the Blossom protocol. A multi community mode scopes tenant observable rows, cache keys, search documents or audit chains by host derived community. Buzz also ships a git hosting backend, so both code and conversation sit in the operator's databases rather than on an end user's laptop.

## What traffic goes to third parties

With Unstoppable Code, the prompt plus the code context go to the selected provider when you use a remote model. Options include Claude and Codex (sign in with your own subscription), hosted models paid with AI credits, or local Ollama models that do not leave the machine. Remote Control relays session traffic in encrypted frames and syncs device inventory while enabled. Optional activity sharing and team sync can send transcripts and plans. Hosted chats run in the cloud by design.

With Buzz, provider traffic is set per agent. `BuzzOrchestraAgent` accepts a per agent `provider` and `api_key_env` through an `EndpointLaunchConfig`, so where a given agent's prompts go depends on the configured endpoint and the key in that environment variable. The ACP integration supports Goose, Codex or Claude Code. The `buzz-acp` token sources are a static API key or OAuth 2.0 PKCE with an on disk token cache.

## What self hosting changes

Unstoppable Code can be self hosted. The public web app and device relay run together via Docker Compose. Browser Remote Control on a self hosted deployment requires a desktop build configured for that server and HTTPS with a secure WebSocket relay. Prebuilt apps use the vendor's service, and cloud chats are unavailable in the self hosted setup. The public source for the desktop and mobile apps, web server plus device relay is MIT licensed; the vendor operated cloud chat service is closed source.

Buzz is designed to be self hosted. The README describes a single node Compose deployment or a VPS, a one click Railway deploy, and local development via Docker and Hermit. A multi tenant mode is possible on shared Postgres, Redis or MinIO, scoped by community. The repository is Apache 2.0, with no vendor cost stated. The operator pays for infrastructure.

## Telemetry and audit

Released Unstoppable Code apps have separate diagnostic telemetry controls. That is a per app setting and covers diagnostics specifically, not the content of prompts and code. For a wider look at the trade offs, see our write up on [best AI developer tools for privacy conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams).

Buzz treats the audit chain as a first class product. A hash chain audit log in the `buzz-audit` crate records every message, reaction, workflow step, review approval and git event as a signed Nostr event, scoped per community in multi tenant mode. Humans and agents use the same NIP-42 Schnorr key type. If you need a durable, cryptographically ordered record of what happened inside the platform, that is Buzz's answer.

## Which one should you pick

Unstoppable Code is the one for a developer who wants the project on their own machine and the choice to run Claude, Codex or a local Ollama model without rebuilding infrastructure. Keep worktrees local, pick a provider per chat, and reach for the hosted surface only when you want to follow a run from a phone.

Buzz is the one for a team that wants to operate the platform itself. If running Postgres, Redis or object storage and holding a signed audit log is a requirement, Buzz is a strong fit, and the multi community model gives you hard scoping between tenants in one deployment.

## Frequently Asked Questions

**Where does my code live in Unstoppable Code?** In a Code project, every new task opens its own git worktree on your computer. Local projects and worktrees stay on the machine running the desktop app.

**Do my prompts go to a third party?** With Unstoppable Code, the prompt plus the code context go to the selected provider, except for local Ollama models that stay on the machine. With Buzz, prompts go to the provider named in that agent's EndpointLaunchConfig.

**Can I self host either one?** Unstoppable Code runs the public web app and device relay together via Docker Compose, with cloud chats unavailable there. Buzz is designed around self hosting on Compose, a VPS or a Railway deploy.

## Sources

- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) (2026-12-10)
- [Buzz README at commit 832ff39](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) (2026-12-10)
- [Best AI developer tools for privacy conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) (2026-12-10)
