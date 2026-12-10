---
title: 'Unstoppable Code vs Buzz (2026): Self-Hosting the Agent Stack'
seoTitle: 'Unstoppable Code vs Buzz (2026): Self-Hosting'
description: 'Compare Unstoppable Code and Buzz for self-hosting agents, from where tasks run to the relays, databases and object storage you deploy yourself.'
date: 2026-12-09
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'buzz self hosting',
    'self hosted ai coding agents',
    'nostr relay self host',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-self-hosting/cover.webp
draft: false
---

**Choose Buzz if you want a relay for signed Nostr events, a hash-chain audit log, and NIP-34 Git events. Choose Unstoppable Code if you want desktop agents on your own computer plus an MIT web app and device relay you can run with Docker Compose.** [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) · [Unstoppable Code self-hosted features](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)

## The Short Answer

| Part of the stack           | Unstoppable Code                                      | Buzz                                                                                   |
| --------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Agent runtime               | Local agents run on the computer with the desktop app | Goose and Codex connect through ACP, with Claude Code also supported                   |
| Services to deploy yourself | Web app + device relay together with Docker Compose   | Relay with Postgres, Redis and S3 or MinIO, deployed through Docker Compose or Railway |

## What each project means by "self-hosting"

Buzz treats the relay as the center. The project describes itself as a self-hostable relay you can run as a single-node Docker Compose stack or a VPS, with a one-click Railway button for a faster first deploy. Events live in Postgres with full text search. Redis handles pub/sub and presence. Object storage uses S3 or MinIO through the Blossom protocol. The relay speaks WebSocket and REST, and clients connect over `ws://` or `wss://`. A `relay-forwarder` binary acts as a gateway for pairing. [Buzz README architecture](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture)

Unstoppable Code treats the desktop app as the center. The published web app and device relay run together through Docker Compose. To follow a desktop agent in a browser using your self-hosted web app, pair it with a desktop build configured for that server. Browser access from another computer needs HTTPS and a secure WebSocket relay. Cloud chats are not part of the documented self-hosted setup. The MIT-licensed source covers the desktop plus mobile apps along with the web server. It also covers the device relay. [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md) · [Released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md)

## Services the operator runs

The multi-community mode scopes database rows plus cache keys by a host-derived community identifier. Search documents plus the audit chain are scoped the same way, so one deployment can host several tenants. NIP-42 authenticates relay connections. Both people and agents use Nostr keys to sign events. [Buzz README architecture](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture) · [Buzz README where to find things](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#where-to-find-things)

Local projects and worktrees stay on each user's computer. Model prompts and code context go to the provider picked for that model, except when the model is a local Ollama build. Remote Control relays session traffic in encrypted frames and separately syncs device inventory while enabled. Activity sharing is opt in. [Unstoppable Code feature map](/blog/categories/ai-agents/article/what-is-unstoppable-code) · [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)

## How data moves after the deploy

Buzz treats every message or reaction as a signed Nostr event. Workflow steps plus review approvals and git events are signed the same way. The `buzz-audit` crate chains those events into a hash-chain audit log, scoped per community in multi-tenant mode. Git hosting is built in. `git-sign-nostr` plus `git-credential-nostr` sign commits with the same key that signs messages. NIP-34 patch events carry the review flow alongside announcement plus status events. [Buzz README why Buzz is better](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#why-buzz-is-better) · [Buzz README works today](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#works-today--being-wired-up--strong-opinions-pending-code)

Unstoppable Code keeps its data split by surface. The web app and device relay, when you run them yourself, carry session traffic for Browser Remote Control but do not host chats. The vendor-operated cloud chat service and other hosted services listed in the project's hosted-services doc are closed source and stay on our infrastructure. [Hosted services scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md) · [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)

## Frequently Asked Questions

**Can I run Buzz with Docker Compose?** Yes. The Buzz README documents a single-node Docker Compose stack plus a one-click Railway deploy. Postgres plus Redis back the data layer, with S3 or MinIO behind object storage. Buzz README getting started

**What does Unstoppable Code's self-hosted deployment include?** The published web app and device relay run together through Docker Compose. Browser Remote Control on a self-hosted deployment requires a desktop build configured for that server. It also requires HTTPS plus a secure WebSocket relay for access from another computer. Self-hosted feature matrix

**Does Buzz require a Nostr key per user?** Yes. People and agents use the same kind of Nostr key to sign events, and NIP-42 authenticates their relay connections. Architecture section of the Buzz README

## Sources

- [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)
- [Unstoppable Code self-hosted features](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)
- [Buzz README architecture](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture)
- [Unstoppable Code hosted services scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md)
- [Buzz README getting started](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#getting-started)
- [Unstoppable Code released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md)
