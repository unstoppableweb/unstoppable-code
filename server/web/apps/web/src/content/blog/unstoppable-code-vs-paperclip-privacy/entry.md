---
title: 'Unstoppable Code vs Paperclip (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Paperclip: Privacy'
description: 'Unstoppable Code vs Paperclip on privacy. Where the project lives, what reaches the model provider, and what telemetry each tool collects by default.'
date: 2026-12-12
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paperclip',
    'paperclip privacy',
    'paperclip telemetry',
    'self hosted ai coding agent',
    'local first ai coding',
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a desktop app that keeps the project and worktrees on your computer, with local Ollama as an option when you do not want prompts on the wire. Pick Paperclip if you want a self hosted MIT server with encrypted secrets at rest, anonymous telemetry you can switch off, and bring your own provider keys.** [Unstoppable Code support](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Paperclip README at pin](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md)

## The short answer

| Question                         | Unstoppable Code                                                                       | Paperclip                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Where does the project live?     | On the computer running the desktop app                                                | On your own server; self hosted by default, with embedded Postgres and local or S3 compatible file storage |
| What goes to the model provider? | Prompts and code context go to the selected provider, except when running local Ollama | Spend passes through your own provider keys; prompts go to whichever runner you wire up                    |
| Telemetry on by default?         | Released apps have separate diagnostic telemetry controls                              | Anonymous usage telemetry is on by default and can be switched off with an environment flag                |

## Where code lives with Unstoppable Code

Unstoppable Code is a desktop app for macOS or Windows or Linux. A Code task opens its own git worktree on the same computer. The repository sits on your local disk. Branches too. Hosted web agents are a separate option that run in the cloud and spend AI credits. If you stay in desktop sessions, the project stays local.

Remote Control is the surface that extends a local session to a browser or phone. The feature map describes it as encrypted frames for session traffic, with a separate device inventory sync while enabled. The desktop app still hosts the agent, so the code never leaves the project computer just because you opened the chat on another device. Optional activity sharing and team sync can send transcripts and plans when you turn them on, and released apps have their own diagnostic telemetry controls.

## Where code lives with Paperclip

Paperclip is self hosted by default. The pinned README describes a single Node.js process with embedded Postgres and local file storage for the quickstart, then an external Postgres with Docker for production. File storage can be local or S3 compatible, so attachments and work products land where you point them. No Paperclip account is required for the self hosted path.

Secrets are encrypted at rest with per company and per person scoped values. The verification launch script in `.agents/skills/verify-paperclip/scripts/launch.py` sets `PAPERCLIP_TELEMETRY_DISABLED=1` before it starts the server, which is a useful reference if you want to script a quiet run. There is a cloud hosted option listed as a waitlist, with no published details on data handling for that path.

## What reaches the model provider

Unstoppable Code is direct about the tradeoff. Prompts and code context go to the selected provider when you use a remote model. Local Ollama models keep that traffic off the network. Sign in with your Claude, ChatGPT or Cursor subscription, buy AI credits, or point at a local model depending on how much you want leaving the machine. A chat can switch runners by starting a new chat that gets a summary of the old one.

Paperclip calls out ten named runners in its "Works with" table. The list covers OpenClaw, Claude Code, Codex, Cursor plus Cursor Cloud, Gemini CLI, OpenCode, Pi, Hermes plus Hermes Gateway, Grok Build with Kimi Code at the end. The quickstart `test-drive` command accepts the `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` or `OPENROUTER_API_KEY` variables. Each runner talks to its own provider with your own keys. Paperclip tracks spend and can budget cap it but does not sit in the middle of the model call. The practical effect matches any multi agent runner: once you pick a hosted model, that provider sees the prompt and the code context you send with it.

## Telemetry each tool collects

Paperclip is explicit in a dedicated Telemetry section of the pinned README. Anonymous usage telemetry is enabled by default. The README says no personal information, prompts, file paths, or secrets are collected, and that private repo references are hashed with a per install salt. You can opt out by setting `PAPERCLIP_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1`, or `CI=true`, or by using a config file. The verification script ships that opt out by default.

Unstoppable Code splits the signals. Session content for Remote Control moves as encrypted frames. Device inventory syncs separately while enabled. Optional activity sharing or team sync can send content such as transcripts or plans. Released apps have their own diagnostic telemetry controls. Each one has its own switch, so the question is less about one master toggle and more about which features you leave on.

## Which one should you pick

Pick Unstoppable Code if a desktop app with local worktrees, a phone and browser surface through Remote Control, and the option to run Ollama locally for the prompts you do not want to send out, all fit the shape of your work. It is also the shorter path if you do not want to run a server to try it.

Pick Paperclip if you want to run the server yourself from the first minute. Keep storage on your own host. Bring your own provider keys for every runner. The telemetry story is written down in the README, with an environment variable you can set to disable it. If you self host on principle, this is closer to the default experience.

Both stacks let you keep code off a vendor's cloud if you choose to. The honest difference is the default. Unstoppable Code runs a desktop app and ships a vendor hosted service for the paths that need it, with Docker Compose self hosting if you want to go further. Paperclip ships the server as the normal path and treats the cloud as an opt in that is not yet documented.

## Frequently Asked Questions

**Does Unstoppable Code send my code to a provider?** Only when you use a remote model. Prompts and code context go to the selected provider in that case. Local Ollama keeps that traffic on the computer. Optional activity sharing and team sync can send content such as transcripts and plans when enabled, and released apps have their own diagnostic telemetry controls.

**Does Paperclip phone home?** Yes, by default. Anonymous usage telemetry is on per the pinned README, which says no personal info, prompts, file paths, or secrets are collected and that private repo references are hashed with a per install salt. Opt out with PAPERCLIP_TELEMETRY_DISABLED=1, DO_NOT_TRACK=1, CI=true, or a config file entry.

**Where does Paperclip store my files and secrets?** The quickstart uses embedded Postgres and local file storage. Production can use external Postgres and S3 compatible storage. Secrets are encrypted at rest with per company and per person scoped values.

## Sources

- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) (checked 2026-12-12)
- [Paperclip README at pin 629281b1](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md) (checked 2026-12-12)
- [Paperclip verification launch script](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/.agents/skills/verify-paperclip/scripts/launch.py) (checked 2026-12-12)
- [Unstoppable Code Remote Control](https://unstoppable.ai/products/remote-control) (checked 2026-12-12)
- [Best AI developer tools for privacy conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) (checked 2026-12-12)
