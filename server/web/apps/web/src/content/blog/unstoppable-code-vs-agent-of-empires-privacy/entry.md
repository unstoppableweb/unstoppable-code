---
title: 'Unstoppable Code vs Agent of Empires (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Agent of Empires: Privacy'
description: 'Where your code and prompts travel in Unstoppable Code vs Agent of Empires. Local worktrees, provider traffic, container sandboxes, and local models.'
date: 2026-12-10
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires privacy',
    'where ai coding agents send code',
    'local ai coding privacy',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a desktop app that keeps the worktree on your computer and lets you pick between a provider subscription, AI credits or a local Ollama model. Pick Agent of Empires if you want a terminal first MIT runner that can wrap each agent in a Docker, Podman or Apple Containers sandbox.** [Unstoppable Code privacy map](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Agent of Empires README at pin](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## The short answer

| Question                              | Unstoppable Code                                                             | Agent of Empires                                                                                                                           |
| ------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Where does the worktree live?         | On your computer. Local projects and worktrees stay on the machine.          | aoe-agent does not touch the filesystem directly. File and terminal operations are delegated back to the aoe Rust process on your machine. |
| Where do prompts and code context go? | To the model provider you choose. Local Ollama models stay on your computer. | To the AI provider you configure (Anthropic, OpenAI or Google through the Vercel AI SDK).                                                  |

## Where the worktree lives on disk

Unstoppable Code is a desktop app for macOS, Windows or Linux. Local projects and worktrees are stored on the computer. In a Code project, every new task opens its own git worktree on its own branch, and only the agent for that task writes to it. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

Agent of Empires is Linux and macOS native, with Windows available only through WSL2. The aoe-agent process does not touch the filesystem directly. All `fs/*` and `terminal/*` operations are delegated back to the aoe Rust process on the same machine through ACP requests. Per-session conversation history is persisted as JSONL in the instance artifact directory, with file mode `0o600`. [README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md) · [transcript.ts](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/transcript.ts)

## Who sees prompts and code context

Both tools send prompts and code context to whichever model provider you point them at. That is the trade for using a hosted frontier model in either app.

In Unstoppable Code, you sign in with your own Claude or ChatGPT subscription, run hosted models on AI credits, or run local models through Ollama. When you pick a remote model, the prompt plus the code you share with the agent go to that provider. The app's privacy page states this directly rather than claim code never leaves the machine. [Connect Claude, Codex or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

Agent of Empires talks to Anthropic, OpenAI or Google through the Vercel AI SDK. The pinned `index.ts` names the three providers, and the runtime list is available with `aoe agents`. [`index.ts`](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts)

## Container sandboxing

Agent of Empires lists Docker, Podman or Apple Containers as supported runtimes in its README. Configuration details are not covered in the sources checked at the pinned commit, so treat this as a capability note rather than a setup walkthrough. If you want each agent to run inside its own container, that is the model Agent of Empires advertises. [README features at pin](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

Unstoppable Code does not advertise a per agent Docker or Podman sandbox. It isolates work through git worktrees on your local disk, so two agents on the same repository will not overwrite each other, and each agent has its own terminal and built in browser.

## Optional Remote Control traffic

Unstoppable Code has an optional Remote Control surface for following agents from a browser or the mobile app. Agents still run on your computer. Remote Control relays session traffic in encrypted frames and syncs device inventory while enabled. Optional activity sharing and team sync can send transcripts and plans. Hosted chats run in the cloud. [Remote Control](https://unstoppable.ai/products/remote-control)

Agent of Empires exposes a web dashboard accessible from any browser and is SSH resilient, with mobile browsers supported. The provided sources do not document an encrypted frame relay or an activity sharing setting, so details beyond the README are outside the pinned sources.

## Local models and provider choice

Unstoppable Code can run local models through Ollama with no AI credits. That is the way to keep prompts and code off a remote provider while still using an agent in the app. [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

Agent of Empires at the pinned commit is wired to three cloud providers through the Vercel AI SDK. A local Ollama path is not among them in the sources checked, so if "no remote provider" is a hard constraint, the Ollama option in Unstoppable Code is the more direct answer today.

## Which one should you pick

Pick Unstoppable Code if you want a desktop app that stores worktrees locally, lets you choose between a provider subscription, AI credits or a local Ollama model, and offers an opt in Remote Control surface when you want to check on a run from your phone. Remote providers still see your prompts when you pick them, which is the same in either tool.

Pick Agent of Empires if you live in the terminal, want a MIT licensed runner you can pin to a commit and read yourself, and want your agents inside a Docker, Podman or Apple Container sandbox rather than a worktree alone. Linux and macOS are native, and Windows needs WSL2.

## Frequently Asked Questions

**Does Unstoppable Code send my code to a remote provider?** Only if you pick a remote model. Local projects and worktrees stay on the computer. Local Ollama models also stay on the computer.

**Does Agent of Empires sandbox each agent in a container?** The README lists Docker, Podman or Apple Containers as supported runtimes, with configuration details not covered in the sources checked at the pinned commit.

**Can I use Agent of Empires with a local only model today?** The pinned index.ts lists Anthropic, OpenAI or Google through the Vercel AI SDK. A local Ollama path is not among those providers in the sources checked.

## Sources

- [Unstoppable Code privacy and data handling](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Connect Claude, Codex or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [Remote Control](https://unstoppable.ai/products/remote-control)
- [Agent of Empires README at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)
- [The `index.ts` module at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/index.ts)
- [The `transcript.ts` module at pinned commit](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/acp-worker/aoe-agent/src/transcript.ts)
