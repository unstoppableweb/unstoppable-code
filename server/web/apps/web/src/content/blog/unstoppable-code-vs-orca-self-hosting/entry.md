---
title: 'Unstoppable Code vs Orca Self-Hosting (2026): Who Owns the Server?'
seoTitle: 'Unstoppable Code vs Orca Self-Hosting (2026)'
description: 'Use Orca to run coding agents on a server you manage, or Unstoppable Code to run them on your laptop and check in remotely.'
date: 2026-12-03
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs orca',
    'orca self-hosting',
    'orca serve',
    'self-hosted ai coding agents',
    'orca ade',
    'orca alternative',
    'mit licensed coding agent',
  ]
heroImage: /blog/unstoppable-code-vs-orca-self-hosting/cover.webp
draft: false
---

**Use Orca to investigate a failing test that reproduces on an always-on Linux server your team manages.**

## Which one should you pick?

Run `orca serve` there and pair your laptop to start the task. If the test also reproduces on your laptop, start the investigation in Unstoppable Code and use Remote Control to answer the agent’s questions from your phone.

## The Short Answer

|                     | Unstoppable Code                                              | Orca                                               |
| ------------------- | ------------------------------------------------------------- | -------------------------------------------------- |
| Default agent host  | Computer running the desktop app                              | Computer running the desktop app                   |
| Setup for this task | Start a task in the desktop app                               | Run `orca serve` on a Linux host and pair a client |
| Phone access        | Remote Control in a browser or the mobile app                 | Direct, LAN, or Relay pairing in the mobile app    |
| Self-hosting scope  | Web app and device relay with a custom desktop build          | Desktop or headless agent runtime                  |
| MIT license scope   | First-party desktop, mobile, web app, and device relay source | Public repository                                  |

## Where the agent runs by default

Both desktop apps run on Linux as well as macOS and Windows. In the default desktop setup, the agent runs on the same computer as the app.

Orca also supports SSH worktrees. If you have a development box set up with the repository and its tools, select that box when creating a worktree to run the agent there while using Orca’s interface on your laptop. The [ways to run guide](https://orca.dev/docs/ways-to-run) also describes experimental Cloud VMs, which use a provider or environment you supply for each worktree.

## Running an Orca server on your network

Use `orca serve` when you want the server to keep the agent processes and their worktrees on the host. Orca documents this option for a headless Linux host or a VM managed as a service. You can pair a laptop, browser client, or phone to the runtime.

For a trial, pick a repository the server can access and ask the agent to reproduce one failing test. Decide where the agent will get its repository credentials and which model provider it should use. Orca says the agent sends prompts and code to the provider you configure.

## How Orca connects to a phone

Orca's mobile app supports direct or LAN pairing as well as Orca Relay, which requires sign-in. A LAN connection needs a reachable address. If you plan to check in away from the office, test the connection from the network your phone will use.

Orca publishes the relay and push gateway source in the [public `cloud/` directory](https://github.com/stablyai/orca/tree/main/cloud).

## How Orca Bots receive work

Slack, Linear, and GitHub can send work to a bot on your machine through Orca Cloud. See [Orca Bots](https://orca.dev/bots).

## Running a task from your laptop with Unstoppable Code

Add the folder containing your Git repository in the desktop app. The app treats it as a Code project, where you can start tasks against that repository. Each new task gets its own git worktree, a separate checkout on its own branch. You can ask one agent to investigate a failing test and start another task against the same repository without putting both sets of edits in the same checkout. See the [git worktree tools roundup](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026).

[Remote Control](https://unstoppable.ai/products/remote-control) lets you follow a task and reply to the agent from a browser or the iOS or Android app. The task runs on the desktop computer, so keep the desktop app open.

## What the MIT licenses cover

Orca's public repository carries an MIT license and includes the desktop and mobile apps. It also includes the CLI and the source for relay and push.

Unstoppable Code publishes its first-party desktop and mobile app source under MIT on [GitHub](https://github.com/unstoppableweb/unstoppable-code). Its public repository also includes the MIT-licensed web app and device relay.

You can run those server components with Docker Compose and build the desktop app to point to your server. The web app handles sign-in, and the device relay connects the browser to the desktop app for Remote Control. The coding task still runs on the desktop computer. See the [hosted services and self-hosting guide](https://github.com/unstoppableweb/unstoppable-code/blob/main/HOSTED-SERVICES.md).

## Frequently Asked Questions

**Can I self-host Unstoppable Code?** Yes. You can run the published web app and device relay and connect a desktop app built for your server. The hosted product runs cloud chats and bills them to AI credits.

**Can I self-host Orca?** You can run the desktop app or an Orca server inside your own network.

**What is orca serve?** It's Orca's headless runtime for a machine such as a Linux server. Pair a client to the server to work with the projects and agents running there.

**Who provides compute for Orca's experimental Cloud VMs?** You supply the environment. Orca's guide lists options such as Vercel Sandbox or local Docker.

## Sources

Checked December 3, 2026.

- [Homepage for Orca](https://orca.dev).
- [Download Orca for macOS, Windows, or Linux](https://orca.dev/download).
- [Ways to run Orca, including `orca serve`, SSH hosts, and experimental per-worktree Cloud VMs](https://orca.dev/docs/ways-to-run).
- [Enterprise deployment options](https://orca.dev/enterprise).
- [Mobile pairing docs](https://orca.dev/docs/mobile).
- [Bot connector overview](https://orca.dev/bots).
- [Relay and push source README at commit a02f258](https://github.com/stablyai/orca/blob/a02f2584818412483b7642a856d99475dbd33629/cloud/README.md).
- [Orca project README at commit a02f258](https://github.com/stablyai/orca/blob/a02f2584818412483b7642a856d99475dbd33629/README.md).
- [Homepage for Unstoppable Code](https://unstoppable.ai).
- [Downloads and platform support](https://unstoppable.ai/download).
- [Public source for Unstoppable Code](https://github.com/unstoppableweb/unstoppable-code).
