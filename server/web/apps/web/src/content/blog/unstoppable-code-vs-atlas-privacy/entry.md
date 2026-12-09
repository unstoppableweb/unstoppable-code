---
title: 'Unstoppable Code vs Atlas (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Atlas (2026): Privacy'
description: 'Unstoppable Code vs Atlas on privacy. Where code and prompts go, which features send data off-device, and how to turn off Atlas usage analytics.'
date: 2026-12-08
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs atlas',
    'atlas privacy',
    'ai coding privacy',
    'where does ai code go',
  ]
heroImage: /blog/unstoppable-code-vs-atlas-privacy/cover.webp
draft: false
---

**Choose Unstoppable Code with local Ollama to keep prompts and code context on your computer during model inference. Choose Atlas for on-device semantic search. To save a project’s prompts and replies alongside its tool activity, turn on Session capture and choose Local. Recording is off by default.**

## The Short Answer

| Question                                   | Unstoppable Code                                                                                                                               | Atlas                                                                                                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where does the agent run?                  | Desktop agents run on your computer. Hosted web tasks run in the cloud.                                                                        | External agents run in separate local processes. The built-in Atlas Agent runs inside the desktop app.                                                                            |
| What reaches the vendor or model provider? | Activity sharing starts off for new or unset desktop settings. Hosted inference sends prompts and code context to the selected model provider. | Atlas Agent sends model requests through the Atlas gateway. External agents handle their own model traffic. Atlas can also send session text to a model to extract project notes. |
| What can run locally?                      | Model inference with a local Ollama server.                                                                                                    | Semantic search and embeddings run on-device. Local capture stores session records there.                                                                                         |
| What leaves the machine when you share?    | Remote Control relays session content. Activity sharing can upload transcripts and plans.                                                      | Cloud capture syncs the session record to the team Timeline, where tool results can include code excerpts.                                                                        |

## Where the agent runs, and what that means for your code

Unstoppable Code runs desktop agents on your computer. The selected provider receives prompts and code context when you use a hosted model. With local Ollama, the model request and response stay on your computer.

External Atlas agents run in separate processes on your computer and handle their own model traffic. The built-in Atlas Agent runs inside the app and uses the Atlas gateway, the online service that routes its model requests. When you enable Session capture, Atlas redacts detected secrets from prompts and replies as well as text tool data before saving the record.

## What leaves the machine, by feature

In current desktop versions, activity sharing starts off for new or unset settings. Saved settings carry over, and an organization can require sharing for work it owns. When activity sharing is enabled, it can upload transcripts and plans. Remote Control relays session content to a phone or browser while the agent still runs on the desktop. Hosted web tasks run in the cloud.

In Atlas, choosing Cloud capture syncs the redacted session record to the team Timeline. That record can include prompts and replies as well as tool results containing source excerpts or command output. Atlas documents the whole source tree as excluded from Timeline sync.

## Memory, embeddings, and where your context lives

Atlas builds its semantic search index on your computer and resolves `@` mentions there before passing context to the agent, which can then decide what to read. Files and folders resolve to paths. Atlas can include notes or skills in the message, along with past sessions. An agent can read a referenced file and send its contents during inference. When shared memory is enabled for the project, text from completed turns can go to the model provider you configured or through the Atlas gateway if you’re signed in. It uses that text to extract notes for later sessions, such as project decisions and facts.

## Which one should you pick?

In Unstoppable Code, choose a local Ollama model in the desktop app.

In Atlas, choose Local when you enable capture for a project. This keeps the session record on that device. Open the Memory panel to switch off **Shared** and stop extraction for that project. Model requests still follow the agent’s own route.

## Frequently Asked Questions

**Does Atlas send my code to a cloud by default?** Session capture starts off. Model requests can still include code context while recording is off.

**Does Ollama keep all Unstoppable Code traffic local?** Ollama keeps model requests and responses on your computer. Remote Control still relays session content when you use it, and activity sharing can upload transcripts and plans when enabled.

**How do I turn off Atlas usage analytics?** Turn off Share usage data in Settings → General.

## Sources

Checked December 8, 2026.

- [Unstoppable Code homepage](https://unstoppable.ai/)
- [Unstoppable Code privacy controls](https://unstoppable.ai/products/privacy)
- [Privacy Policy for Unstoppable](https://unstoppable.ai/privacy)
- [Connect your AI models](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Unstoppable Code Remote Control](https://unstoppable.ai/products/remote-control)
- [Atlas agent architecture and context resolution](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md#how-it-works)
- [Native agent gateway configuration](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/crates/atlas-native-agent/src/engine/config.rs)
- [Atlas session capture](https://docs.tryatlas.cc/docs/source-control/capture#local-or-cloud)
- [Capture writer](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/crates/atlas-checkpoint/src/capture.rs)
- [Atlas Timeline sync](https://docs.tryatlas.cc/docs/team/timeline#what-syncs-and-what-doesnt)
- [Atlas memory](https://docs.tryatlas.cc/docs/context/memory)
- [Semantic index implementation](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/crates/atlas-memory/README.md)
- [Memory extraction routing](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/src-tauri/src/commands/memory_extract.rs)
- [Atlas telemetry event catalog and consent](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/TELEMETRY.md#consent)
