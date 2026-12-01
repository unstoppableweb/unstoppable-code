---
title: 'Unstoppable Code vs Orca: Where does your code go?'
seoTitle: 'Unstoppable Code vs Orca: Privacy and local models'
description: 'Follow one prompt from a private repository to its model. Compare Orca telemetry with activity sharing and local Ollama inference in Unstoppable Code.'
date: 2026-11-27
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  ['unstoppable code vs orca', 'orca privacy and local models', 'privacy']
heroImage: /blog/unstoppable-code-vs-orca-privacy/cover.webp
draft: false
---

**Both apps can keep the working copy on your computer. To decide who sees a request, follow it from the desktop agent to the model you selected.**

Suppose a developer asks an agent to explain a failing test. The repository is private. To answer the question, the agent may include part of the test in a model request. The physical location of the checkout tells you where the file lives. It takes a second question to find out where that excerpt goes.

## The Short Answer

| Question                       | Unstoppable Code                                | Orca                                    |
| ------------------------------ | ----------------------------------------------- | --------------------------------------- |
| Where does a desktop task run? | On your computer                                | On a machine you control                |
| Who processes the prompt?      | Your selected provider, or a local Ollama model | The provider configured for your agent  |
| Which setting deserves a look? | Activity sharing in Settings → Privacy          | Product telemetry in Settings → Privacy |

## Follow one prompt in Orca

Start with the machine running your Orca workspace. That's where the repository and terminal sessions live. Next, look at the CLI agent you launch there. According to [Orca's enterprise documentation](https://orca.dev/enterprise), code and prompts go directly to the provider you configure. If your review asks who handles the contents of the failing test, write down that provider alongside Orca.

Now check the provider's terms for the account the agent actually uses. Orca says it doesn't train its own models on customer prompts or code. That's a statement about Orca. A developer signing in to a different provider account can change the answer to a data-handling question without moving a single file out of the worktree. [Orca privacy policy](https://orca.dev/privacy)

Telemetry answers a different question. Orca documents optional product analytics designed to exclude prompts, source code or terminal output. You can turn telemetry off in Privacy settings or set the documented environment variable. That leaves the separate decision about which model should read the test exactly where it was, in the configuration for the agent. [Orca telemetry controls](https://orca.dev/docs/telemetry)

## Choose the model in Unstoppable Code

For a desktop task, look at the model picker before entering the prompt. A Claude or ChatGPT subscription gives the agent access to a hosted provider. Buying AI credits also gives you hosted model options. A local Ollama model gives you a different path for the same question, because the computer running Ollama also performs the inference.

To try that path, open Settings and select Ollama. Choose whether the app should manage the local server or connect to one you start yourself. Test the connection. Pick an installed model, or pull the one you need, then select that local model for the conversation where you plan to paste the test. [Local model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

Check Privacy settings separately. Unstoppable Code leaves activity sharing off by default and doesn't collect your code or conversations by default. If you're reviewing an existing installation, inspect the saved choice. Someone may already have enabled sharing. Changing that choice governs activity sharing. The model selected for the conversation still determines where the inference happens. [Unstoppable privacy controls](https://unstoppable.ai/privacy)

## Which one should you pick?

Choose Orca if the team already has an approved CLI agent and provider account and wants to run that combination on its own machines. Write the account and telemetry choice into the setup instructions. If someone later connects a bot to receive work from Slack or GitHub, review that route too. Orca documents a hosted connector service that receives events for those integrations. [Orca's connector architecture](https://github.com/stablyai/orca/blob/a02f2584818412483b7642a856d99475dbd33629/cloud/README.md)

Choose Unstoppable Code if you want to be able to show a colleague how to select local inference for one particular repository. Use a harmless sample test first. Ask the colleague to identify the selected model and find the activity-sharing setting on their own machine. Those two answers are more informative than a screenshot of a private repository open on a laptop.

## FAQ

**Does disabling telemetry make a hosted model local?** No. Telemetry covers product analytics. A hosted model still needs the input for its response. Record the model provider separately from any choice about usage reporting.

**What should a reviewer record for the failing test example?** Start with the computer that holds the checkout and the model that receives the question. Add the account used for that request. If the team wants local inference, point to the local model selected for this chat. That gives the next developer a setup they can reproduce when another private test fails.

## Sources

- [Orca's enterprise documentation](https://orca.dev/enterprise), checked November 27, 2026.
- [Orca privacy policy](https://orca.dev/privacy), checked November 27, 2026.
- [What Orca records and how to turn off optional telemetry for a desktop installation](https://orca.dev/docs/telemetry), checked November 27, 2026.
- [Local model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), checked November 27, 2026.
- [Unstoppable privacy controls](https://unstoppable.ai/privacy), checked November 27, 2026.
- [Orca's connector architecture](https://github.com/stablyai/orca/blob/a02f2584818412483b7642a856d99475dbd33629/cloud/README.md), checked November 27, 2026.
