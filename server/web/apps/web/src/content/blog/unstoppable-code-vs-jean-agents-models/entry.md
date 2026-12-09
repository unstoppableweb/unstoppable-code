---
title: 'Unstoppable Code vs Jean (2026): Which Agents and Models Each One Runs'
seoTitle: 'Unstoppable Code vs Jean (2026): Agents and Models'
description: 'Unstoppable Code vs Jean on which coding agents and models each one runs, from Claude Code and Codex to local Ollama and provider sign-in.'
date: 2026-12-08
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs jean',
    'jean agents',
    'coding agent models',
    'claude code codex',
  ]
heroImage: /blog/unstoppable-code-vs-jean-agents-models/cover.webp
draft: false
---

**Choose Jean if you want to use Pi or Kimi Code in a Git worktree workspace and are comfortable with [beta support for those agents](https://jean.build/docs/core-concepts/backends-models-and-mcp). Choose Unstoppable Code if you want a [desktop setup for local Ollama models](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model).**

## The Short Answer

| Question                                    | Unstoppable Code                                                                                                                  | Jean                                                                                                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which coding agents does it run?            | Confirmed in the public release: Claude Code and Codex                                                                            | README lists Claude, Codex, Cursor, OpenCode, Pi, Command Code, Grok, Kimi Code, Antigravity (beta), and Muse. Pinned source also documents Devin via ACP. |
| How do you pay for the model?               | Use an existing Claude or ChatGPT subscription, buy AI credits for hosted models, or run Ollama in the desktop app without either | Authentication and billing depend on the backend                                                                                                           |
| What happens if you switch agents mid-task? | A switch between Claude Code and Codex starts a new chat with a summary                                                           | Cross-agent summary handoff unverified                                                                                                                     |

## Which coding agents each one runs

Claude Code and Codex can run side by side in an Unstoppable Code project. Each task gets its own worktree, so you can start a second task while the first is still running. See the [Unstoppable Code worktree guide](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works).

[Jean's pinned README](https://github.com/coollabsio/jean/blob/4a3e46384b605912cb824ddf04e78af366d66c48/README.md#features) lists the agents in the table and documents multiple sessions per worktree. The same revision documents a [Devin integration](https://github.com/coollabsio/jean/blob/4a3e46384b605912cb824ddf04e78af366d66c48/docs/developer/devin.md) via ACP with local and cloud session modes.

## How you pay for the model

To use an existing Claude or ChatGPT subscription in Unstoppable Code, sign in under **Settings → Accounts**. Hosted models that use credits show **AI Credits** in the model picker. You can buy those credits from Unstoppable. Local Ollama models use neither a provider subscription nor Unstoppable credits. The [model setup guide](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) shows where to set up each option.

Jean can [manage selected CLI installs or use an existing install on your PATH](https://github.com/coollabsio/jean/blob/4a3e46384b605912cb824ddf04e78af366d66c48/docs/developer/architecture-guide.md). Cursor is PATH-only. [Authentication and billing depend on the backend](https://jean.build/docs/core-concepts/backends-models-and-mcp).

## Switching agents mid-task

Claude Code and Codex are the programs that run the model and its tools. To switch a chat from Claude Code to Codex or back, wait for the agent to finish its turn and for any queued messages to finish. Pick a model that runs on the other agent, then select **Start new chat**. Your files stay intact. The new chat gets a summary, and the previous chat stays open. The [model switching guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) documents the handoff.

## Which one should you pick?

Pick Unstoppable Code if you want to buy credits for hosted models. Pick Jean if your setup depends on a backend it lists, such as OpenCode.

## Frequently Asked Questions

**Does Unstoppable Code run Cursor or Antigravity?** Claude Code and Codex are confirmed in the public release. The Unstoppable homepage advertises Cursor and shows Antigravity under “Works with.” General availability for those integrations is unconfirmed here.

**Can Jean run a local model?** A local model setup remains unverified in Jean's backend and model guide.

**Can I use my existing Claude or ChatGPT subscription with Unstoppable Code?** Yes. Sign in with the provider in Settings → Accounts to run chats against your plan.

## Sources

- [Jean README at the checked revision](https://github.com/coollabsio/jean/blob/4a3e46384b605912cb824ddf04e78af366d66c48/README.md)
- [Unstoppable Code model setup guide](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Unstoppable Code model switching guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
