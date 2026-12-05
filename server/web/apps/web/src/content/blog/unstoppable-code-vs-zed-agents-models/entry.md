---
title: 'Unstoppable Code vs Zed Agents (2026): Which Agents and Models Each Runs'
seoTitle: 'Unstoppable Code vs Zed (2026): Agents and Models'
description: 'Unstoppable Code supports Claude Code, Codex, and Cursor. Zed runs its own agent, ACP agents, and terminal threads.'
date: 2026-12-04
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs zed',
    'zed agents',
    'zed models',
    'zed agent client protocol',
    'zed ollama',
    'zed byok',
    'unstoppable code agents',
  ]
heroImage: /blog/unstoppable-code-vs-zed-agents-models/cover.webp
draft: false
---

**Unstoppable Code supports Claude Code, Codex, and Cursor. Bring your Claude, ChatGPT, or Cursor subscription, use AI credits for supported hosted models, or run a local model through Ollama. Zed runs its native Zed Agent plus any External Agent over the Agent Client Protocol, or any agent CLI inside a Terminal Thread, with a longer list of model providers behind it.**

## Which one should you pick?

Pick Unstoppable Code when you want to use Claude Code, Codex, or Cursor on a plan you already pay for. Pick Zed when you want a long list of agents, including vendor CLIs like Gemini and Copilot, routed to models through Zed's own billing or your own keys.

## The Short Answer

| Agents and models             | Unstoppable Code                     | Zed                                                                                                                    |
| ----------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Desktop agent integrations    | Claude Code, Codex, and Cursor       | Zed Agent (native)                                                                                                     |
| Other agents                  | —                                    | External Agents over ACP (Claude, Codex, OpenCode, Copilot, Cursor, Gemini CLI and more); Terminal Threads for any CLI |
| Subscription sign-in          | Your Claude, ChatGPT, or Cursor plan | ChatGPT, Claude, Copilot subscriptions                                                                                 |
| Pay by provider keys          | —                                    | Anthropic, OpenAI, Google AI, Mistral, Deepseek, Bedrock, OpenRouter, Vercel and more                                  |
| Hosted billing from the maker | AI credits for hosted models         | Zed-hosted models, Pro at $10/month with $5 included tokens                                                            |
| Local models                  | Ollama                               | Ollama and LM Studio                                                                                                   |

## Desktop agent integrations

Unstoppable Code integrates Claude Code, Codex, and Cursor. You select a model per chat. Connect Cursor from Settings > Accounts to install the managed runtime and sign in. Cursor models then appear in the model picker on supported desktops.

Zed's own agent is called the Zed Agent. Zed's AI page describes Zed overall as "built for agentic workflows". The Zed Agent comes with built-in tools, agent profiles, a skills system, MCP support, plus custom instructions you set per project. One native agent, wrapped in a lot of controls.

## External Agents in Zed

This is where Zed goes wider. Zed's docs describe **External Agents** that connect over the [Agent Client Protocol (ACP)](https://zed.dev/docs/ai/external-agents) and run as native threads alongside the Zed Agent. The registry documented at zed.dev includes Claude Agent, Codex, OpenCode, Copilot, Cursor, Pi Coding Agent, Gemini CLI, Poolside. Zed says "Zed does not charge for External Agents"; each one bills through its own provider.

Zed also has **Terminal Threads**. Start any agent CLI or TUI in a terminal and Zed tracks it as a thread. That means a tool with a CLI you like can run inside Zed even when it has no ACP integration today.

## Model providers for the Zed Agent

For the Zed Agent, the [LLM providers docs](https://zed.dev/docs/ai/llm-providers) and [pricing page](https://zed.dev/pricing) at zed.dev list several ways to connect a model:

- **Zed-hosted models.** Pick a model from Zed and Zed bills you, with Pro at $10 a month plus $5 of included tokens and usage beyond that billed "at API list price +10%".
- **Your own API keys.** Anthropic, OpenAI, Google AI, Mistral, Deepseek. The LLM providers docs list more.
- **Existing subscriptions you already pay for.** ChatGPT and Claude Pro or Max work. GitHub Copilot too.
- **Gateways.** OpenRouter. Amazon Bedrock. Vercel.
- **Local models.** Ollama and LM Studio.

External Agents and Terminal Threads each use their own provider setup, so the model picker above only applies to the Zed Agent itself.

## Model providers in Unstoppable Code

Unstoppable Code routes models through whichever agent you picked for the chat. Claude Code can use your Claude plan, Codex can use your ChatGPT plan, and Cursor uses your Cursor plan and its usage limits. **AI credits** pay for supported hosted models and web chats. Credit-backed Claude Code and Codex requests go through Unstoppable Code’s hosted model gateway. **Ollama** runs local models on your computer.

## Subscription or credits: who routes the bill

The two apps offer different ways to connect and pay for models.

- Bring a plan you already have. Both products let you sign in with your Claude or ChatGPT subscription. Unstoppable Code also lets you connect a Cursor plan for its Cursor integration. Zed lists Cursor as an External Agent.
- Pay the maker for hosted usage. Unstoppable Code sells AI credits. Zed sells Zed-hosted model usage through Pro or Business plans.
- Bring your own provider key. Only Zed reads one for the Zed Agent. Unstoppable Code doesn't expose a provider key slot in the app.
- Stay local. Both support Ollama. Zed also supports LM Studio.

If the honest answer is "I already pay for ChatGPT Plus and that's the budget", either product gets you going. If "I have a direct Anthropic or OpenAI key and want it in the editor", Zed is the one that reads the key today.

## Pick Zed when

Pick Zed when you want many vendors' agents in one place, when a direct provider key or Bedrock is how your team pays for models, or when Gemini CLI or Copilot has to sit next to Claude. Our [best AI IDEs for multiple coding agents post](/blog/categories/developer-tools/article/best-ai-ides-for-multiple-coding-agents) covers that wider field.

Pick Unstoppable Code when you want a desktop workspace for Claude Code, Codex, or Cursor, with subscription sign-in and AI credits for supported hosted models. See [what Unstoppable Code is](/blog/categories/ai-agents/article/what-is-unstoppable-code) for the product tour.

## Frequently Asked Questions

**Which agents does Zed run?** The native Zed Agent, External Agents over ACP (Claude, Codex, OpenCode, Copilot, Cursor, Pi, Gemini CLI, Poolside), and any CLI as a Terminal Thread.

**Which agents does Unstoppable Code run?** Claude Code, Codex, and Cursor. Select the model for each chat. Cursor models use your connected Cursor plan.

**Can Zed use my API key?** Yes, for the Zed Agent. The docs list Anthropic, OpenAI, Google AI, Mistral, Deepseek, Bedrock, OpenRouter plus other providers.

**Can Unstoppable Code use my API key?** Not directly. Unstoppable Code signs in with your Claude, ChatGPT, or Cursor plan, bills supported hosted usage to AI credits, or runs local models through Ollama.

**Does Zed charge for External Agents?** No. Zed says "Zed does not charge for External Agents"; each agent's provider bills you.

**Do both support local models?** Yes. Zed supports Ollama and LM Studio. Unstoppable Code supports Ollama.

## Sources

Zed documentation and pricing were read at zed.dev on December 4, 2026. The repository pages use pinned commit `ed8dc1b6ca115f3ce70117ebb448dfb61ea030bf`.

- [Agents, Zed docs](https://zed.dev/docs/ai/agents)
- [External Agents, Zed docs](https://zed.dev/docs/ai/external-agents)
- [LLM Providers, Zed docs](https://zed.dev/docs/ai/llm-providers)
- [Agent Panel, Zed docs](https://zed.dev/docs/ai/agent-panel)
- [Use a local model, Zed docs](https://zed.dev/docs/ai/use-a-local-model)
- [Pricing, Zed](https://zed.dev/pricing)
- [README, zed-industries/zed @ ed8dc1b](https://github.com/zed-industries/zed/blob/ed8dc1b6ca115f3ce70117ebb448dfb61ea030bf/README.md)
- [Unstoppable Code: connect Claude, Codex or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), checked December 4, 2026.
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free), checked December 4, 2026.
- [Unstoppable Code homepage](https://unstoppable.ai), checked December 4, 2026.
