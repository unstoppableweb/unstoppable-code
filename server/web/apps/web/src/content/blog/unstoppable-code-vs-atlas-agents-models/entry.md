---
title: 'Unstoppable Code vs Atlas (2026): Agents and Models'
seoTitle: 'Unstoppable Code vs Atlas: Agents and Models'
description: 'Unstoppable Code vs Atlas for AI coding agents and models. Compare which agents each runs, how a session picks a model, and who routes the inference call.'
date: 2026-12-10
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs atlas',
    'atlas acp agents',
    'claude code vs codex',
    'ai coding agents comparison',
  ]
heroImage: /blog/unstoppable-code-vs-atlas-agents-models/cover.webp
draft: false
---

**Pick Unstoppable Code if you want Claude Code and Codex on your own provider subscription, our AI credits or local Ollama, with model choices made in the app. Pick Atlas if you want those same two agents plus ACP registry agents such as Cursor, OpenCode or Kilo Code, or inference routed through Atlas's own native Agent and gateway.** [Unstoppable Code model guide](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) · [Atlas README at pinned commit](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md#how-it-works)

## The short answer

| Capability                      | Unstoppable Code                                                           | Atlas                                                                                                                |
| ------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Which agents run natively       | Claude Code and Codex                                                      | Claude Code and Codex as ACP subprocesses, plus Atlas's own native Agent and a direct model chat tab                 |
| Extra agents through a registry | Not documented in current sources                                          | ACP registry agents such as Cursor, OpenCode and Kilo Code, with long-tail QA ongoing                                |
| Who routes the inference call   | Your Claude or ChatGPT sign in, AI credits bought from us, or local Ollama | External ACP agents handle their own model traffic; the native Atlas Agent sends inference through the Atlas gateway |

## What each tool runs natively

Unstoppable Code runs Claude Code and Codex. Sign in with your own Claude or ChatGPT subscription, run hosted models on AI credits bought from us, or run local models through Ollama. The model setup guide covers picking a model before the first message, and the connect article covers **Settings → Accounts** for provider sign in.

Atlas also runs Claude Code and Codex, but as ACP subprocesses. Its README adds a direct model chat tab for talking to a model without an agent in the middle, plus a native Atlas Agent. The native engine runs in process, and the repository's gateway config shows it sends inference through what Atlas calls the Atlas gateway.

## ACP registry agents and the Atlas CLI

Atlas supports ACP registry agents. The README names Cursor, OpenCode or Kilo Code as examples, with long-tail QA ongoing. The separate Atlas CLI repository lists a longer set that can be launched from terminal sessions with its hooks: Claude Code, Codex, Cursor, Copilot, OpenCode, Droid, Antigravity and Pi.

Unstoppable Code's current public support articles document Claude Code and Codex. Cursor appears in the model setup article and wider agent availability is mentioned in marketing, but the features map holds that as a claim to verify against a stable release, so I would not promise it today. If you need an ACP registry open to many agents right now, Atlas is the closer fit.

## How a session picks a model

In Unstoppable Code, you select a model before the first message. The model setup guide labels credit backed rows **AI Credits** and documents managed and manual local Ollama modes with a **Pull** control. A chat already underway can switch from Claude Code to Codex, or back, by picking a model on the other side and starting a new chat. The new chat gets a summary of the old one, files stay as they were, and the first chat stays open.

In Atlas, each independent session runs in its own tab, and parallel tabs are supported by design. Pin Claude Code to one tab, Codex to another, an ACP registry agent to a third. Context routing happens once per session via the `@` mention resolver, which pulls files, folders, notes, skills or past sessions into the prompt before it is sent.

## Who routes the inference call

This is the part that trips teams up when a bill arrives. In Unstoppable Code, you decide. Sign in with Claude or ChatGPT and the call goes to your provider. Pick an AI Credits model and it runs on credits bought from us. Pick a local Ollama model and the call never leaves your computer.

In Atlas, the externally launched ACP agents handle their own model traffic through whatever account you have them signed into. The native Atlas Agent is the exception: its config routes inference to the Atlas gateway, and the docs require a synced organization and Atlas AI credits for it. Atlas also publishes Community (free, up to 3 members, bring your own AI) and Team ($9.99 per seat per month with $10 of AI per seat).

## Which one should you pick

Pick Unstoppable Code when the two agents you want are Claude Code and Codex, you want to mix provider subscriptions, our credits or Ollama on one machine, and you want the agent switch to carry the session's summary without juggling tabs. The multi provider **Code Review** workflow and Create PR action sit on the same surface.

Pick Atlas when you want a longer list of agents on day one, or when the native Atlas Agent and gateway billing matter more than bring your own keys. The ACP registry plus the separate Atlas CLI covers more of the agent space than our current public sources document for ourselves.

## Frequently asked questions

**Can Unstoppable Code run anything other than Claude Code and Codex?** The current support articles document Claude Code and Codex, plus local Ollama models on either side. Cursor appears in the model setup article, but the features map holds wider agent availability as a claim to verify.

**What does the native Atlas Agent need to run?** A synced organization and Atlas AI credits, per the README and the AI access and spend docs at the pinned commit. The gateway config shows the native engine routes inference through the Atlas gateway.

**Can a chat switch between Claude and Codex mid thread?** In Unstoppable Code, yes: pick a model on the other side and start a new chat that gets a summary of the old one. Files are unchanged, and the first chat stays open.

## Sources

- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Pick which agent runs a model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Atlas README (pinned)](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md#how-it-works)
- [Gateway configuration (pinned)](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/crates/atlas-native-agent/src/engine/config.rs)
- [AI access and spend docs](https://docs.tryatlas.cc/docs/team/ai-access#plans-and-credits)
- [Atlas CLI README (pinned)](https://github.com/tryatlas/cli/blob/14340a0897c0f71ee47da9ca591314e87d5dea91/README.md)
- [Pricing page](https://www.tryatlas.cc/#pricing)
