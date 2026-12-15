---
title: 'Unstoppable Code vs Agent of Empires (2026): Agents and Models'
seoTitle: 'Unstoppable Code vs Agent of Empires: Agents'
description: 'Compare Unstoppable Code and Agent of Empires on which agents and models each runs, how you connect credentials, and what model switching looks like.'
date: 2026-12-12
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires models',
    'claude code vs codex',
    'ollama ai coding',
    'vercel ai sdk providers',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-agents-models/cover.webp
draft: false
---

**Pick Unstoppable Code if you want Claude Code, Codex and Cursor as agent harnesses, signed in with your Claude, ChatGPT or Cursor subscription or against a local Ollama model. Pick Agent of Empires if you want one built-in agent that calls Anthropic, OpenAI or Google through the Vercel AI SDK, with the default pinned to `claude-opus-4-7`.** [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) · [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## The short answer

| Area               | Unstoppable Code                                               | Agent of Empires                                            |
| ------------------ | -------------------------------------------------------------- | ----------------------------------------------------------- |
| Agent harnesses    | Claude Code, Codex and Cursor                                  | One built-in agent (`aoe-agent`) that calls model providers |
| Model providers    | Anthropic (Claude), OpenAI (Codex), local Ollama               | Anthropic, OpenAI and Google through the Vercel AI SDK      |
| Default model      | Picked per chat before the first message                       | `claude-opus-4-7` (hard-coded default in `index.ts`)        |
| Switching mid-task | Start a new chat on the other harness; new chat gets a summary | Not documented at the pinned commit                         |

## How each tool thinks about agents

Unstoppable Code treats the agent as the unit of work. A Code task opens a chat with a specific agent, such as Claude Code, Codex or Cursor. These run as their own agents with their own tool loops inside the worktree model, per the [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) guide.

Agent of Empires takes a different shape. There is one agent, `aoe-agent`, in the `acp-worker` package. It talks to providers through the Vercel AI SDK v7 using `@ai-sdk/anthropic`, `@ai-sdk/openai` and `@ai-sdk/google`, per the top of [`acp-worker/aoe-agent/src/index.ts`](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts). Multiple sessions can run at once in their own tmux sessions or structured-view workers, per the README, but each is the same `aoe-agent` reaching for a model. The agent exposes `read`, `edit`, `execute` and a `think` stub in [`toolKind.ts`](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/toolKind.ts), and caps a user turn at 16 tool-call rounds with `stopWhen: stepCountIs(16)`.

## Which model providers each one supports

Unstoppable Code supports three paths for model work: an existing Claude, ChatGPT or Cursor subscription, hosted models paid for with AI credits from us, or local models through Ollama. The [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) help article walks through Settings and the model picker. Ollama runs as a managed or manual local instance.

Agent of Empires supports three cloud providers at the pinned commit: Anthropic plus OpenAI plus Google. The three `@ai-sdk/*` imports in `index.ts` are the provider surface in that file. The README documents a runtime list via `aoe agents`. I don't see Ollama or any local-inference provider in `index.ts` in the sources I checked, so a local-model path isn't something I can confirm from the pin. The default model is `claude-opus-4-7`, set in `index.ts` at line 27.

## Connecting credentials and picking a model

Unstoppable Code keeps credentials in Settings. The [model setup help](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) covers signing into Claude or ChatGPT directly, picking a credit-backed hosted model, or pointing at Ollama. Each chat remembers which model it started with.

Agent of Empires picks the model per session. The provider SDKs read their usual environment variables, and the default is the `claude-opus-4-7` constant in `acp-worker/aoe-agent/src/index.ts`. Session state is persisted as JSONL in the instance artifact directory, one file per session, with mode `0o600`, per [`transcript.ts`](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/transcript.ts).

## Switching harnesses mid-task

The two tools diverge most here. Unstoppable Code documents a handoff. The [agent guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) says that when a Claude Code or Codex chat is already underway, you wait for the agent turn to finish, pick a model that runs on the other agent, and select **Start new chat**. The new chat receives a summary of the old one. Files stay as they were, and the first chat stays open.

Agent of Empires doesn't document a cross-provider handoff with transcript carryover at the pinned commit. It does document session persistence: tmux sessions and structured-view workers continue after the TUI closes or after an SSH disconnect, and `aoe` reconnects to that state (README FAQ). Each tool call carries an idempotency key in `_meta.aoe` so re-sent calls are no-ops, per [`aoeMeta.ts`](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/aoeMeta.ts). Useful for crash recovery, though not the same as handing a chat from Claude to Codex with a summary.

## Which one should you pick

Pick Unstoppable Code if you want multiple agent harnesses to choose from, with the option to bring a Claude, ChatGPT or Cursor subscription or run a local Ollama model with no AI credits. The handoff between Claude Code and Codex matters when a task gets stuck and you want a second model on the same files with context.

Pick Agent of Empires if you want one open-source agent that speaks Anthropic, OpenAI and Google through the Vercel AI SDK, you're on Linux or macOS with tmux, and the MIT license fits how you work. Google as a first-class provider is present in `aoe` and not confirmed in the Unstoppable Code feature map I used.

## Frequently Asked Questions

**Which agent harnesses does Unstoppable Code run?** Claude Code, Codex and Cursor, each as its own agent inside Unstoppable Code's chat and worktree model.

**Which providers does Agent of Empires support?** Anthropic plus OpenAI plus Google through the Vercel AI SDK, with claude-opus-4-7 as the default in index.ts at the pinned commit.

**Can I run a local model in either tool?** Unstoppable Code supports Ollama as a managed or manual local instance. A local-inference path isn't wired into Agent of Empires index.ts in the sources I checked.

## Sources

- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) (checked 2026-12-12)
- [Pick which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) (checked 2026-12-12)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) (checked 2026-12-12)
- [Agent of Empires README at pinned commit 17610e6](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md) (checked 2026-12-12)
- [aoe-agent index.ts at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts) (checked 2026-12-12)
- [transcript.ts at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/transcript.ts) (checked 2026-12-12)
- [toolKind.ts at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/toolKind.ts) (checked 2026-12-12)
- [aoeMeta.ts at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/aoeMeta.ts) (checked 2026-12-12)
