---
title: 'Unstoppable Code vs T3 Code: Setup and Install'
seoTitle: 'Unstoppable Code vs T3 Code: Setup and Install'
description: 'Compare Unstoppable Code and T3 Code on setup and install: downloads, host and client pieces, provider sign-in, and the first task you run.'
date: 2026-12-11
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs t3 code',
    't3 code setup install',
    'ai coding agent setup install',
  ]
heroImage: /blog/unstoppable-code-vs-t3-code-setup-install/cover.webp
draft: false
---

**Pick Unstoppable Code for one desktop download and a choice of models, including local Ollama. The first task in a Code project opens its own git worktree. Pick T3 Code to choose where the host runs and which clients connect to it.** [Unstoppable Code install help](https://unstoppable.ai/support/getting-started/install-the-app) · [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md)

## The short answer

| Setup step            | Unstoppable Code                                                                                                                    | T3 Code                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| What you install      | Desktop app for macOS (Apple silicon or Intel), Windows x64, Linux x64 or arm64                                                     | Host on a desktop or server. Use the web client in a browser or connect from the desktop or mobile app. |
| Model and agent setup | Sign in under **Settings → Accounts** for Claude or ChatGPT. Use the model picker for credit-backed models, or set up local Ollama. | Configure an agent on the host. Authentication depends on the provider.                                 |
| First task            | Add a Code project from a local folder or remote repository. A new task opens its own git worktree.                                 | Start a thread from a connected client using an agent configured on the host.                           |

## What you download and install

Unstoppable Code ships one desktop app. The macOS download supports Apple silicon or Intel. There are also packages for Windows x64 and Linux on x64 or arm64. You install the build for your computer and open it. For a one-computer setup, install the desktop app and run your first task on that computer. [Install the app](https://unstoppable.ai/support/getting-started/install-the-app) and the [download page](https://unstoppable.ai/download) cover the current set.

Run the T3 Code host on a local desktop or on a server (an always-on machine or a user-managed VPS). Once the host is running, open the web client in a browser or connect from the desktop app or the mobile app for iOS or Android. [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md), [install docs](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/install.md)

## Signing into a model or agent

Sign in to Claude or ChatGPT under **Settings → Accounts** to use Claude Code or Codex with your subscription. Use the model picker to run a hosted model with Unstoppable AI credits. Local Ollama models run without AI credits. [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

Configure the providers you want to use on the T3 Code host. The list includes Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code and fx. Models and authentication depend on the provider. API keys and custom endpoints are available where supported. [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md), [ACP setup](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/providers-acp.md)

## Your first task

In Unstoppable Code, open the desktop app and add a Code project. The project can point at a local folder or a remote repository. Start a new task and the app opens a separate git worktree for it on its own branch. Add a second task and it gets its own worktree too, so two agents do not step on each other's files ([How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), [start your first project](https://unstoppable.ai/support/getting-started/start-your-first-project)).

Start a thread from a connected T3 Code client using an agent configured on the host. A thread can use its own git worktree. [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md)

## Remote access

Remote Control lets you access your Unstoppable Code desktop session from a browser. Sign in with the same account you use in the desktop app. On a phone, install the iOS or Android app and pair it with your desktop. Keep the desktop app open so the agent can keep running. [Remote Control](https://unstoppable.ai/products/remote-control), [mobile app](https://unstoppable.ai/products/mobile-app)

T3 Connect links the host and clients across networks through the same account. You can also pair directly over a LAN or private network, and the remote access docs cover Tailscale HTTPS. The free Connect tier allows three linked hosts per account. Phones and browsers are excluded from the cap. [Remote access](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/remote-access.md)

If you run the T3 Code host through the desktop app, closing the last T3 Code desktop window stops the local server unless the background service is running. Run the background service to keep long jobs going after you close the app. [Background service](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/background-service.md)

## Frequently asked questions

**Do I need a server to run Unstoppable Code?** No. The desktop app is the whole install for a one-computer workflow ([Install the app](https://unstoppable.ai/support/getting-started/install-the-app)).

**Can I run T3 Code without picking several agents?** Yes. Start with one configured agent and connect a client to the T3 Code host. [T3 Code README](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md)

**Does my first task need its own branch in each tool?** Unstoppable Code automatically creates a branch and a git worktree for each Code project task. In T3 Code, a separate worktree is optional.

## Sources

The public documentation for Unstoppable Code and T3 Code listed below was checked on December 8, 2026.

- [Install the app](https://unstoppable.ai/support/getting-started/install-the-app), 2026-12-11.
- [Unstoppable Code download page](https://unstoppable.ai/download), 2026-12-11.
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), 2026-12-11.
- [Start your first project](https://unstoppable.ai/support/getting-started/start-your-first-project), 2026-12-11.
- [Connect Claude, Codex, or a local model](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), 2026-12-11.
- [Remote Control](https://unstoppable.ai/products/remote-control) and [mobile app](https://unstoppable.ai/products/mobile-app), 2026-12-11.
- [T3 Code README at pinned commit 875b1ef](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/README.md), 2026-12-11.
- [Install docs for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/install.md), 2026-12-11.
- [ACP setup in T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/providers-acp.md), 2026-12-11.
- [Remote access in T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/remote-access.md), 2026-12-11.
- [Background service for T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/background-service.md), 2026-12-11.
