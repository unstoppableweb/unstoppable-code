---
title: 'Unstoppable Code vs Zed (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Zed (2026): Privacy Compared'
description: Compare local agent execution, model request routing, and optional data sharing in Unstoppable Code and Zed.
date: 2026-12-04
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs zed',
    'zed privacy',
    'zed data',
    'zed retention',
    'zed telemetry',
    'zed hosted models',
    'zed collaboration server',
  ]
heroImage: /blog/unstoppable-code-vs-zed-privacy/cover.webp
draft: false
---

**Both Unstoppable Code and Zed run on your own computer, and both say they don't keep your prompts or code by default. The real difference is which extra features send data to someone else's server and when.**

## Which one should you pick?

Use Unstoppable Code when you want agents running locally with code review and pull requests built around your own machine, and a phone client that can display requested files, diffs and conversations while agents run on your desktop. Use Zed when you want a local editor with a choice of hosted or local models per request, and you accept that live collaboration sends project names and relative file paths to Zed's own servers.

## The Short Answer

|                           | Unstoppable Code                                                | Zed                                                                            |
| ------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Where agents run          | On your computer                                                | On your computer                                                               |
| Default on code retention | Not collected by default                                        | Not retained by default for Zed-hosted models                                  |
| Cloud model routing       | Direct subscription, hosted AI credits gateway, or local Ollama | Zed-hosted models, your API keys, subscriptions, gateways or local models      |
| Telemetry                 | Activity sharing defaults off. Usage data has separate consent  | Collaboration sends project names and relative file paths to Zed's servers     |
| Covered Models exception  | Not applicable                                                  | Some provider-designated models retained at least 30 days for trust and safety |
| Compliance posture        | Not claimed in features map                                     | Working toward SOC2 Type 1 certification                                       |

## Local versus cloud by default

Zed is a native desktop app for macOS, Linux and Windows. The editor needs no account: "No authentication is required for the editor itself." That matters for privacy because you can edit code and run local models without an identity on Zed's side.

Unstoppable Code also runs agents on your computer. Claude Code, Codex, and Cursor can execute locally. Model inference depends on the route you select.

The two drift apart the moment you enable a hosted service. For Zed that can be hosted models, Edit Prediction, or real-time collaboration. Unstoppable Code's hosted side is narrower, mostly limited to the model provider you pick and optional activity sharing.

## Data handling in Zed

Zed's own privacy page says, "Zed does not retain your prompts or code context by default." For Zed-hosted models, Zed's provider agreements forbid training on your data and require zero retention, with one exception: "Covered Models" that the provider designates. For example, Anthropic retains these for at least 30 days for trust and safety ([Privacy and Security docs](https://zed.dev/docs/ai/privacy-and-security), checked December 4, 2026). That is not the same thing as a blanket zero-retention promise for every model you can pick.

If you bring your own keys, a subscription, a gateway like OpenRouter or an External Agent such as Codex or Gemini CLI over ACP, "billing, legal terms, retention, and data handling are between you and the agent provider," per Zed's [External Agents docs](https://zed.dev/docs/ai/external-agents) checked December 4, 2026.

## Data handling in Unstoppable Code

The Unstoppable Code privacy page says the app does not collect your code or conversations by default, and activity sharing lives in Settings and starts off. See our guide to [privacy-conscious AI developer tools](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) for the broader pattern.

With a direct subscription connection, model requests go to Anthropic for Claude Code, OpenAI for Codex, or Cursor for Cursor models. When you use AI credits, requests pass through Unstoppable Code’s hosted model gateway. With a local Ollama model, inference runs on your computer.

## Model routing and where requests go

In Zed you can mix sources per request. Models for the Zed Agent can come from Zed-hosted models, your own API keys, subscriptions, gateways or local models. The [pricing page](https://zed.dev/pricing), checked December 4, 2026, lists many providers including Anthropic, OpenAI, Google AI, Ollama and LM Studio. The privacy implications shift with the choice.

In Unstoppable Code the options are narrower. Sign in with your own Claude, ChatGPT, or Cursor subscription, run hosted models on AI credits, or pick Ollama. Fewer routes mean fewer third-party terms to read. For a tour, see [what Unstoppable Code is](/blog/categories/ai-agents/article/what-is-unstoppable-code).

## Telemetry, collaboration and Edit Prediction

Zed has paths that send data beyond the editor on their own, even if you never send a prompt to a hosted model. Collaboration sends project names and relative file paths to Zed's servers. The collaboration server source lives in the repo (`crates/collab`, GPL-3.0-or-later) and "This crate is what we run at https://collab.zed.dev" per its [README on GitHub](https://github.com/zed-industries/zed/blob/ed8dc1b6ca115f3ce70117ebb448dfb61ea030bf/crates/collab/README.md), checked December 4, 2026.

Edit Prediction can send editing context on each keystroke to the selected provider, per Zed's privacy docs. Zeta is the default provider. Predictions appear after sign-in. Disable Edit Prediction in settings or select a local provider to keep editing context away from a hosted prediction service. Zed also says it is "working toward SOC2 Type 1 certification" on its SOC2 page.

Activity sharing defaults off. Usage data has separate first-run consent. Accepting the default choices enables analytics, session replay, error reports and active-use reporting. Phone and browser control, where I [check on my agents from my phone](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone), let you view requested files, diffs and conversations remotely while the agent executes on your desktop.

## Zed AI and Zed's collaboration server

Zed AI hosts some models directly. Those have the zero-retention agreement I quoted above, with the Covered Models exception. Live Collaboration runs through `collab.zed.dev`. The source is public, under GPL-3.0-or-later. Production self-hosting of the collaboration server is "not confirmed" in the public docs today. If the file-path metadata is a problem for a specific repo, you can use Zed locally and avoid Channels.

## Pick Zed when

Pick Zed if you want model routing with many choices per request and can accept the Covered Models wording for Zed-hosted use. It also fits if you want an editor that works without any account at all for local edits.

## Frequently Asked Questions

**Does Zed train on my code?** Zed says it does not retain your prompts or code context by default. For Zed-hosted models, provider agreements forbid training and require zero retention, with a carve-out for provider-designated Covered Models.

**What are Covered Models?** Per Zed's Privacy and Security docs, Covered Models are provider-designated models with different retention terms. The docs give Anthropic as an example, with at least 30 days for trust and safety.

**What does Zed Collaboration send back?** Project names and relative file paths go to Zed's servers so the collaboration features work. The source for the server is in crates/collab in the Zed repo under GPL-3.0-or-later.

**Does Unstoppable Code collect my code?** No, not by default. Direct subscription requests go to the provider. AI credit requests pass through Unstoppable Code’s hosted model gateway. Local Ollama runs inference on your computer.

**Is Zed open source?** Yes. The Zed source is "licensed primarily under GPL-3.0-or-later, with Apache-2.0 components where marked," per its README.

## Sources

- [Zed README at commit ed8dc1b](https://github.com/zed-industries/zed/blob/ed8dc1b6ca115f3ce70117ebb448dfb61ea030bf/README.md), checked December 4, 2026.
- [Privacy and Security](https://zed.dev/docs/ai/privacy-and-security), checked December 4, 2026.
- [External Agents](https://zed.dev/docs/ai/external-agents), checked December 4, 2026.
- [LLM Providers](https://zed.dev/docs/ai/llm-providers), checked December 4, 2026.
- [Edit Prediction](https://zed.dev/docs/ai/edit-prediction), checked December 4, 2026.
- [SOC2](https://zed.dev/docs/soc2), checked December 4, 2026.
- [Pricing](https://zed.dev/pricing), checked December 4, 2026.
- [crates/collab README](https://github.com/zed-industries/zed/blob/ed8dc1b6ca115f3ce70117ebb448dfb61ea030bf/crates/collab/README.md), checked December 4, 2026.
- [Unstoppable Code homepage](https://unstoppable.ai), checked December 4, 2026.
