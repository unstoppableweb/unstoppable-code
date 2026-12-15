---
title: 'Unstoppable Code vs Buzz (2026): Agents and Models'
seoTitle: 'Unstoppable Code vs Buzz: Agents and Models'
description: 'Compare Unstoppable Code and Buzz on which agents they run, how models are configured per agent, mid-session handoff, and the local model path.'
date: 2026-12-12
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'buzz acp agents',
    'buzz-acp crate',
    'buzz orchestra agent',
    'claude code codex agent client protocol',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-agents-models/cover.webp
draft: false
---

**Pick Unstoppable Code if you want Claude Code and Codex on your desktop with provider sign-in, AI credits or local Ollama, and a documented mid-session handoff between the two. Pick Buzz if you want an ACP agent client that drives Goose, Codex and Claude Code from a Rust orchestrator with per-agent provider and API key environment variables.** [Unstoppable Code model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Buzz README at pin](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## The short answer

| Capability                      | Unstoppable Code                                                                                         | Buzz                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Agent harnesses                 | Claude Code, Codex and Cursor on the desktop, with Ollama for local models                               | ACP harness drives Goose, Codex and Claude Code through the `buzz-acp` crate                                                    |
| Model credential types          | Sign in with a Claude, ChatGPT or Cursor subscription, buy AI credits, or run local Ollama               | `buzz-acp` token sources: static API key or OAuth 2.0 PKCE with on-disk token cache; Databricks strict-workspace auth supported |
| Hot-switch and per-agent config | A chat can switch between Claude and Codex by starting a new chat that receives a summary of the old one | `BuzzOrchestraAgent` accepts per-agent `provider` + `api_key_env` via `EndpointLaunchConfig`                                    |

## What each tool runs natively

Unstoppable Code runs Claude Code, Codex and Cursor. Sign in with a Claude, ChatGPT or Cursor subscription, run hosted models on AI credits bought from us, or run local models through Ollama. The agent guide explains which CLI handles each model. [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Choose which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)

Buzz takes a different route. The README lists an ACP agent client that runs Goose and Codex alongside Claude Code through the `buzz-acp` crate. A manifest-defined team is run by `BuzzOrchestraAgent`, and each agent in that team is launched through an `EndpointLaunchConfig` that carries its own `provider` and `api_key_env` values. The result is a Rust orchestrator that fans out tasks to multiple coding agents, each pointed at its own model and credential. [Buzz README, Works today](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#works-today--being-wired-up--strong-opinions-pending-code)

If your mental model is one desktop user with a Claude or Codex session in front of them, Unstoppable Code is the shorter line. For a Rust service that has to orchestrate several agents at once over ACP, Buzz was built for that.

## Per-agent provider and credentials

Unstoppable Code handles credentials at the user level. Sign in with your provider in Settings, add AI credits, or point the app at a local Ollama. The same account covers whichever model you pick for a given chat. Switching providers is a per-chat choice rather than a per-session rewrite. [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

Buzz scopes credentials to the agent. The `buzz-acp` crate accepts two token sources: a `StaticTokenSource` holding an API key, or an OAuth 2.0 PKCE flow that writes an on-disk token cache keyed by `sha256(discovery_url | client_id | scopes)`. Databricks strict-workspace auth is called out as a supported case, with a 60 second browser auth timeout and a 165 second cross-process lock during refresh. Each agent in a Buzz team declares its provider and the environment variable to read for its API key, so two Claude Code processes in the same manifest can bill two different accounts. [Buzz README, Architecture](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture)

## Switching models inside a session

In Unstoppable Code, a Claude Code or Codex chat can switch sides. Wait for the current agent turn and queued messages to finish, pick a model that runs on the other agent, then select **Start new chat**. The new chat receives a summary of the old one and the files on disk are unchanged. [Choose which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)

Buzz does not describe a mid-session handoff between harnesses at this pin. It describes multi-agent orchestration instead: the `BuzzOrchestraAgent` runs a manifest, and the `buzz-agent` turn loop uses a `JoinSet` plus a `Semaphore` to issue concurrent tool calls inside a single turn. If your reason for switching is to let Codex finish a task that Claude started, Unstoppable Code has the documented handoff. If it is to run them side by side in one job, Buzz has the orchestrator. [Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md)

## Local models

Unstoppable Code supports local models through Ollama. The pricing help article is explicit that Ollama uses neither a provider plan nor our AI credits. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Buzz does not list Ollama among its token sources in the pinned README. The ACP agent client is pointed at providers that satisfy the static API key or OAuth PKCE flow it implements. For a coding agent running against a local model today, Unstoppable Code is the shorter path.

## Guards around agent turns

Unstoppable Code keeps the guardrails at the workflow layer. Scheduled workflows run a chat on a schedule, On demand workflows string saved steps into one job, and Watchers wait for an event then message a chat so it continues. Each wraps a Claude Code or Codex turn without touching the agent's loop.

Buzz puts the guards inside the turn loop. `MAX_TOOL_CALLS_PER_TURN`, `MAX_TOOL_RESULT_BYTES` and `MAX_PROMPT_BYTES` cap tool and prompt budgets. A `require_reply` guard with a configurable `stop_max_rejections` controls when an agent is allowed to stop, and `MAX_REPLY_NAGS = 2` reminders back it up. Both tools cap an agent; they do it at different layers. [Buzz README, Architecture](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture)

## Which one should you pick

Pick Unstoppable Code if your day is Claude Code and Codex on a desktop with a documented handoff between them and you want local Ollama as an option. The app is free to download and you can run on a provider subscription, on AI credits bought from us, or on a local model.

Pick Buzz if you are building a Rust service that fans work out to multiple coding agents over ACP, you want per-agent provider and API key environment variables, and you are comfortable with OAuth PKCE or static API keys. Its Apache 2.0 license at the pinned commit is friendly for embedding.

## Frequently Asked Questions

**Which agent harnesses does Buzz drive today?** The pinned README lists Goose, Codex and Claude Code, driven through the buzz-acp crate on top of the Agent Client Protocol.

**Can I run two agents under different provider accounts in Buzz?** Yes. BuzzOrchestraAgent reads each agent's EndpointLaunchConfig, which carries a provider and an api_key_env. Two Claude Code processes in one manifest can read two different environment variables for their keys.

**Does Unstoppable Code support local models for the coding agent itself?** Yes. Ollama runs models on your computer and uses neither a provider plan nor our AI credits.

## Sources

- [Unstoppable Code: Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Unstoppable Code: Choose which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free) (checked 2026-12-12)
- [Block Buzz README at pin 832ff39](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) (checked 2026-12-12)
- [Works today section of the Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#works-today--being-wired-up--strong-opinions-pending-code) (checked 2026-12-12)
- [Architecture section of the Buzz README](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md#architecture) (checked 2026-12-12)
- [Buzz website](https://buzz.xyz) (checked 2026-12-12)
