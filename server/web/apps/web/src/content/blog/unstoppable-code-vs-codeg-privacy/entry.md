---
title: 'Unstoppable Code vs Codeg (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Codeg: Privacy'
description: 'Unstoppable Code vs Codeg on privacy. Where prompts and code travel, where the project lives, remote surfaces and what self hosting covers.'
date: 2026-12-10
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs codeg',
    'codeg privacy',
    'local first ai coding',
    'self hosted ai coding agent',
  ]
heroImage: /blog/unstoppable-code-vs-codeg-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a desktop app that keeps the project and worktrees on your computer, with local Ollama as an option when you do not want to send prompts to a hosted model. Pick Codeg if you want an Apache 2.0 local first stack with a self hosted server, Docker image plus mobile apps that connect to it.** [Unstoppable Code support](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Codeg README at pin](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md)

## The short answer

| Where things go                             | Unstoppable Code                                           | Codeg                                                                        |
| ------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Project and worktree files                  | On the computer running the desktop app                    | On the user's machine, per the local first note in the README                |
| Prompts and code context for a remote model | To the selected provider, except when running local Ollama | Not described in the pinned README; providers depend on the configured agent |

## Where the project and worktrees live

In Unstoppable Code, local projects and worktrees are stored on the computer. A Code task opens its own git worktree on the same machine. Hosted web agents also exist and run in the cloud, and they use AI credits. If you stick to desktop sessions, the repository stays local.

Codeg describes itself as local first in its README. The privacy section says parsing, storage or project operations stay on the user's machine. Web and server modes are protected by token authentication. The README does not spell out which prompts leave the machine when a hosted agent such as Claude Code or Gemini CLI is the one doing the work, so that part depends on which agent you wire up.

## Provider traffic for prompts and code context

Unstoppable Code makes the trade off explicit. Model prompts and code context go to the selected provider when you use a remote model. Ollama can run locally, which keeps those prompts off the network. There is also optional activity sharing and team sync that can send content such as transcripts and plans, and released apps have separate diagnostic telemetry controls, each with its own switch.

Codeg lists 20 built in agents at the pinned commit, starting with Claude Code or Codex and going on to Gemini CLI, OpenCode, Cline, Cursor or DeepSeek, plus any ACP protocol agent. Each of those has its own provider, and the pinned README does not make a blanket claim about where their prompts travel. The practical read is the same as any multi agent runner: once you pick a hosted model, that model's provider sees the prompt and the code context sent with it.

## Remote surfaces and how they reach the host

Unstoppable Code's **Remote Control** lets you follow your agents and answer their questions from a browser or the mobile app while the agents still run on your computer. The feature map describes relayed session traffic in encrypted frames and a separate device inventory sync while Remote Control is enabled. The desktop app stays open to host the session.

Codeg ships a `codeg-server` that runs headless. Browser access is at `http://<host>:3080`, a Docker image is available, and the iOS app and Android APK connect to a self hosted server. Auth uses `CODEG_TOKEN` or a printed token. If you want a phone to drive agents on your own server rather than on a vendor's cloud, that is what Codeg points at in the README.

## Self hosting and what it covers

For Unstoppable Code, the public web app and device relay can run together via Docker Compose. Browser Remote Control on a self hosted deployment needs a desktop build configured for that server, with HTTPS plus a secure WebSocket relay for access from another computer. Prebuilt apps use the vendor's service. Cloud chats are not available in the documented self hosted setup.

Codeg's self hosted story is simpler to describe. The server runs on Linux, macOS or Windows, the Docker image is listed, and mobile apps connect to it. There is no vendor cloud in the README to compare against.

## Which one should you pick

Pick Unstoppable Code if you want a desktop app that keeps projects on your computer, want to switch between a paid Claude or ChatGPT plan, AI credits plus local Ollama for the prompts you do not want to send out, and want Remote Control for a phone or browser without running your own server.

Pick Codeg if an Apache 2.0 local first runner with a self hosted server, Docker image plus mobile apps that connect to it fits better, or if you want to script a long list of agents behind one UI and handle provider routing yourself. The README keeps the surface area small and consistent.

Both tools can run local agents. Both expose a remote surface. The honest difference is where the control plane lives. Unstoppable Code runs a vendor hosted service by default and lets you self host if you want. Codeg ships the server as the normal path.

## Frequently Asked Questions

**Does Unstoppable Code send my code to a provider?** Only when you use a remote model. Prompts and code context go to the selected provider in that case. Local Ollama models keep that traffic on the computer. Optional activity sharing and team sync can send content such as transcripts and plans when enabled.

**Does Codeg keep everything on my machine?** The pinned README calls the design local first and says parsing, storage or project operations stay on the user's machine. Hosted agents you configure still talk to their own providers, which the README does not describe.

**Can I self host either one?** Yes to both. Unstoppable Code's public web app and device relay run via Docker Compose, with a desktop build configured for the server for Remote Control. Codeg's README documents codeg-server, a Docker image and mobile apps that connect to the server.

## Sources

- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) (checked 2026-12-10)
- [Codeg README at pin e154b291](https://github.com/spacering-net/codeg/blob/e154b29144a50955b8b1ca40c753000c8298b866/README.md) (checked 2026-12-10)
- [Unstoppable Code Remote Control](https://unstoppable.ai/products/remote-control) (checked 2026-12-10)
- [Best AI developer tools for privacy conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) (checked 2026-12-10)
