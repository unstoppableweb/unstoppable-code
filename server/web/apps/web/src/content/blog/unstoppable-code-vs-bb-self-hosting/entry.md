---
title: 'Unstoppable Code vs bb (2026): Self-Hosting Compared'
seoTitle: 'Unstoppable Code vs bb (2026): Self-Hosting'
description: 'Unstoppable Code vs bb for self-hosting. See what runs on your desktop, what bb asks you to run on a server, and how each handles remote access.'
date: 2026-12-07
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs bb',
    'bb self-hosting',
    'self-hosted coding agent',
    'bb server',
    'bb execution machines',
  ]
heroImage: /blog/unstoppable-code-vs-bb-self-hosting/cover.webp
draft: false
---

**Pick Unstoppable Code to run coding agents from a desktop app that gives each coding task its own Git checkout. bb fits when you want to operate a workspace server that can send work to machines you enroll.**

## The Short Answer

|                           | Unstoppable Code                                                                    | bb                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| What you set up           | Desktop app on your work computer                                                   | bb server on a machine you manage, with a browser or desktop client               |
| Where desktop work runs   | On the computer running the desktop app                                             | On the server machine or an enrolled execution machine                            |
| How you check in remotely | Remote Control lets you follow and reply to a desktop agent while the host stays on | A browser connects to your server through bb connect or a private Tailscale route |
| What can run elsewhere    | Hosted web agents run in the cloud and use AI credits                               | Your own server can dispatch threads to other enrolled machines                   |

## What you run with bb

Start with the server. You can run it on your work computer, a home server or a VM. The npm launcher starts the server and serves the web app at `localhost:38886`. Install and sign in to the agent you plan to use on the machine doing the work. bb documents Codex as one option. [bb package setup guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/packages/bb-app/README.md)

The thread history stays on the server. To use a second machine for execution, enroll it with bb’s one-line installer. You can reply from a browser on another computer while the enrolled machine runs the agent. Keep the server awake so those clients and machines can reach it. [bb multiple-device guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md)

The network route matters. The direct bb API can run commands and read files, and it has no authentication of its own. bb documents a private Tailscale route and an optional account-gated relay called bb connect. bb’s privacy policy says the bb connect relay terminates TLS, so it can read the traffic it forwards. Running the workspace server yourself still leaves model requests subject to your chosen provider. [bb multiple-device guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md) · [bb privacy policy](https://getbb.app/privacy)

## How Unstoppable Code runs desktop and hosted tasks

Install the desktop app on macOS, Windows or Linux and open a repository as a Code project. Start a task and the app gives it a separate Git checkout on its own branch. For more on that setup, see the [guide to Git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026). [Desktop install guide](https://unstoppable.ai/support/getting-started/install-the-app) · [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

If you step away, leave the computer on and the desktop app open. Remote Control lets you follow the chat and answer from a browser or phone while the agent keeps working on that computer. If you need a task to run independently of the desktop, the hosted web path runs the agent in the cloud and uses AI credits. [Phone setup guide](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone) · [Unstoppable Code billing guide](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)

## Which one should you pick?

Suppose Codex is tracking down a flaky checkout test. The test needs your repository and its dev dependencies. With Unstoppable Code, open the repository on your workstation, start a Code task and let Codex work in the task’s checkout. If Codex asks whether the test should cover guest checkout too, you can answer from your phone through Remote Control. That’s the route I’d pick if your laptop already has everything the test needs and you want to start from the desktop.

Now say that same test needs a dependency stack you already keep on a build machine. Run the bb server on an always-on host and enroll the build machine. The server can dispatch the Codex thread to that machine. You can check back from a browser while the build machine runs the test. I’d pick bb here if keeping the workspace on infrastructure you operate and choosing the execution machine are part of the job. [bb multiple-device guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md)

## Frequently Asked Questions

**Can bb run a thread on a different machine from its server?** Yes. Your bb server can dispatch a thread to an enrolled machine and still store the thread and settings.

**What do I need to run for an Unstoppable Code desktop task?** Install the desktop app on the computer with your repository and connect a model. The desktop app hosts the session on that computer.

**What do I pay for?** Both desktop apps are free to use. If you connect Codex on either desktop workflow, your provider plan determines what model access costs and what usage it covers. Hosted web tasks in Unstoppable Code use AI credits. Budget for your bb host, too.

## Sources

- bb, checked December 7, 2026. [Homepage](https://getbb.app/) · [Privacy policy](https://getbb.app/privacy)
- bb repository, commit `b0ddaad`, checked December 7, 2026. [Package setup](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/packages/bb-app/README.md) · [Multiple-device guide](https://github.com/get-bb/bb/blob/b0ddaad731565d7e4de68d824120d802fc78f7d5/docs/multiple-devices.md)
- Unstoppable Code, checked December 7, 2026. [Public desktop v1.27.0 release](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.27.0)
