---
title: 'Unstoppable Code vs Herdr (2026): Privacy and Where Code Goes'
seoTitle: 'Unstoppable Code vs Herdr: Privacy (2026)'
description: 'Compare Unstoppable Code and Herdr on where your code sits, where prompts travel, which remote surfaces exist, and what self-hosting each tool supports.'
date: 2026-12-10
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'herdr privacy',
    'ai coding agent privacy',
    'where ai agents send code',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-privacy/cover.webp
draft: false
---

**Pick Herdr if you want a single Rust binary that runs in your terminal and keeps panes alive locally and over SSH, with no browser or mobile surface by default. Pick Unstoppable Code if you want a desktop app that keeps the project on your computer, plus a paired browser or phone you can turn on when you want it.** [Unstoppable Code README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md) · [Herdr README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)

## The short answer

| What travels where                   | Unstoppable Code                                              | Herdr                                                             |
| ------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| Where the project and worktrees live | On the computer running the desktop app                       | On the machine where `herdr` is started, local or over SSH        |
| Where prompts and code context go    | To the selected model provider, unless you run Ollama locally | Not documented to go anywhere external; agents run in local panes |

## Where the project and worktree live

In Unstoppable Code, local projects and worktrees sit on the desktop computer. Each task in a Code project opens its own git worktree on its own branch, so parallel agents stay in separate directories on disk. The desktop ships for macOS plus Windows and Linux ([How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)).

Herdr runs panes inside a background server process that starts on the machine where you run the `herdr` binary. The README describes keeping panes running after a client closes or an SSH connection drops, and restoring the layout after a restart. Session state is stored locally. Add remote SSH machines and their agents appear alongside local ones, with independent reconnects ([Connecting machines](https://herdr.dev/docs/connecting-machines/)).

## Where prompts and code context go

In Unstoppable Code, the app sends model prompts and whatever code context the agent reads to the provider you chose when you connected a model. That is Claude for a Claude subscription, OpenAI for a ChatGPT subscription or Codex, or a hosted model paid for with AI credits. A local Ollama model keeps the prompt on the machine ([Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)). A roundup covers the same trade-off across other tools in the [best AI developer tools for privacy conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) post.

Herdr is a terminal manager. The README names Claude Code and Codex as agents it can detect, along with Cursor and opencode plus Grok. The detection step reads the pane's screen content locally through a capture script. Herdr itself does not document sending prompts or code context to an external service. The agent you run inside a pane still talks to whatever provider that agent is set up to call ([agent detection script](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/scripts/capture_agent_screen.py)).

## Remote control surfaces

Unstoppable Code has a paired browser and a mobile app. Remote Control lets you follow a desktop chat from a browser or from iOS or Android. The agent still runs on the paired desktop, so that machine stays online. Turning Remote Control on relays session traffic in encrypted frames and syncs device inventory while it is enabled. Activity sharing and team sync can send transcripts and plans; those are opt in ([Remote Control](https://unstoppable.ai/products/remote-control), [mobile app](https://unstoppable.ai/products/mobile-app)).

Herdr does not document a mobile app or a browser surface. The remote story is SSH: attach a machine and its agents show in the same list. Herdr has a local socket API plus a CLI that lets programs or agents spawn panes, send prompts or poll state ([Socket API](https://herdr.dev/docs/socket-api/)). A web console or phone client is something you add yourself.

## Self-host options

Herdr runs as a single Rust binary in your terminal, so there is nothing hosted to self-host. Install through curl, Homebrew, mise, PowerShell or a prebuilt binary, and that is your deployment. The project is Apache 2.0.

Unstoppable Code offers a documented self-hosted path for the web app and the device relay, run together through Docker Compose. Browser Remote Control on a self-hosted deployment needs a desktop build configured for that server and HTTPS with a secure WebSocket relay for access from another computer. The prebuilt apps use the vendor's service, and cloud chats are not available in the self-hosted setup. The public source for the desktop and mobile apps is MIT, with the web server and device relay released under the same license ([self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md)).

## Which one should you pick

Pick Herdr if your work already lives in a terminal, you want a small open source binary with a clear local scope, and you are happy to wire up any remote view yourself.

Pick Unstoppable Code if you want the project and worktrees on your computer, along with a diff view and a Create PR step after the agent finishes. You can turn on a paired phone or browser when you want to check in from elsewhere. If you need to keep prompts on the machine, run an Ollama model.

## Frequently asked questions

**Does Unstoppable Code send my code to its own servers by default?**

Local projects and worktrees stay on the computer. The app sends prompts and the code context the agent reads to the model provider you chose. A local Ollama model keeps that traffic on the machine.

**Does Herdr have a cloud or a mobile app?**

The README and docs do not describe one. Herdr is a single binary that runs in your terminal and manages panes on local or SSH-connected machines.

**Is either project open source?**

Herdr is Apache 2.0. Unstoppable Code's public source for the desktop and mobile apps, web server and device relay is MIT, with the vendor-operated cloud chat service closed source.

## Sources

- [Unstoppable Code released README](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/README.md), 2026-12-10.
- [Self-hosted feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md), 2026-12-10.
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), 2026-12-10.
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), 2026-12-10.
- [Remote Control](https://unstoppable.ai/products/remote-control) and [mobile app](https://unstoppable.ai/products/mobile-app), 2026-12-10.
- [Herdr README at `e8d7d97`](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md), 2026-12-10.
- [Connecting machines](https://herdr.dev/docs/connecting-machines/) on herdr.dev, 2026-12-10.
- [Socket API](https://herdr.dev/docs/socket-api/) on herdr.dev, 2026-12-10.
- [Agent detection script](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/scripts/capture_agent_screen.py) at the pin, 2026-12-10.
