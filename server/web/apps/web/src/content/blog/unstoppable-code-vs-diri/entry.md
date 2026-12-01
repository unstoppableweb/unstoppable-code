---
title: 'Unstoppable Code vs Diri (2026): 21 Agent CLIs on a Mac, or Claude Code and Codex on Mac, Windows or Linux'
seoTitle: 'Unstoppable Code vs Diri (2026): Agents, Platforms, Price'
description: 'Diri runs 21 terminal coding agents side by side on a Mac. Unstoppable Code runs Claude Code and Codex on macOS, Windows and Linux. Both are free.'
date: 2026-11-27
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri',
    'diri alternative',
    'diri vs unstoppable code',
    'diri coding agents',
    'run claude code and codex side by side',
    'open source ai agent manager',
  ]
heroImage: /blog/unstoppable-code-vs-diri/cover.webp
draft: false
---

**Diri is a free, open source Mac app that runs the terminal coding agents you already have installed, 21 of them by its own docs, side by side on your Mac or over SSH. Unstoppable Code is a free desktop app for macOS, Windows and Linux that runs Claude Code and Codex in parallel, and each coding task gets its own git worktree.**

## The Short Answer

|                   | Unstoppable Code                                                 | Diri                                                            |
| ----------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| What it is        | Desktop app that runs AI coding agents, one task per chat        | Native Mac app that launches and watches agent CLIs             |
| Agents            | Claude Code, Codex and Cursor, plus local models through Ollama  | 21 terminal agents plus a plain shell, more via a JSON manifest |
| Models            | Your Claude or ChatGPT subscription, AI credits, or local models | Whatever each agent CLI is set up to use                        |
| Parallel work     | One git worktree per coding task                                 | Optional git worktree and branch per agent                      |
| Platforms         | macOS, Windows, Linux                                            | macOS 15+, Linux beta, Windows not released yet                 |
| Remote machines   | Agents run on your computer                                      | Agents can also run on your own SSH hosts                       |
| Phone             | Remote Control in a browser or the iOS and Android app           | iPhone companion (beta), no App Store release                   |
| Price and license | Free, desktop and mobile apps under MIT                          | Free, AGPL-3.0                                                  |
| Best for          | Claude Code and Codex with automations and PR review             | Many different agent CLIs, scheduled runs on a Mac, SSH boxes   |

## Which agents each one runs

Diri doesn't ship an agent or a model. It launches the CLIs you already have. Its [agents page](https://diri.sh/docs/agents/) covers Claude Code and Codex, plus Aider, Amp, Gemini, OpenCode, Copilot CLI, Cursor and more. Claude Code and Codex get the deepest status and resume support. If your agent isn't on the list you can describe it in a JSON manifest. Model choice stays inside each agent's own setup.

Unstoppable Code runs Claude Code and Codex. You sign in with the Claude or ChatGPT subscription you already pay for, run hosted models on AI credits, or point it at a local model through Ollama. To move a task from Claude to Codex you start a new chat, and it gets a summary of the old one.

So if Aider or Amp is part of your day, Diri covers it. We don't.

## Parallel agents and worktrees

Two agents working in one checkout can step on each other's files. The two tools handle that differently.

In a code project, every new task in Unstoppable Code gets its own worktree, a separate copy of the repo on its own branch. Start one task, start another while the first runs, and each agent only touches its own copy. There's a longer look at [git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026) if you want it.

Diri makes the worktree an option per agent. You can create one when you launch an agent, per its [worktree docs](https://diri.sh/docs/worktrees/), and each session shows whether it's working, needs you or is done. There's also a built-in MCP server. One agent can start others, wait on them, then merge their branches back.

## Where each one runs

Unstoppable Code is a desktop app for Mac, Windows or Linux (Ubuntu 24.04+ or Arch). The agents run on your computer.

Diri's [install page](https://diri.sh/docs/install/) lists macOS 15 or newer on Apple silicon or Intel. Linux has a beta build and a Windows version hasn't shipped. The part we don't have is remote hosts. Diri can run agents on your own servers over plain SSH, with nothing preinstalled on the other end, per its [remote hosts docs](https://diri.sh/docs/remote-hosts/). If your heavy work happens on a GPU box, that's a real point for Diri.

Diri sessions also outlive the app. Quit or update it and the agents keep going.

## Privacy and what leaves your computer

Neither tool collects your code by default. Diri has no account and no hosted relay. Its [privacy file](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/PRIVACY.md) says it uploads diagnostics like crashes and timings about once an hour by default. It never records terminal contents or prompts, and you can turn the upload off.

Unstoppable Code doesn't collect your code or conversations by default, and activity sharing is off unless you turn it on. In both tools your prompts and code still go to whichever model provider the agent uses. On our side the exception is a local Ollama model, which runs on your own computer.

## Phone access

Unstoppable Code has Remote Control. You follow your agents and answer their questions from a browser or the iOS or Android app. The agents still run on your computer, so the desktop app stays open. Here's what [checking on agents from a phone](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone) looks like day to day.

Diri's iPhone companion is a beta. It pairs with a QR code and reaches the Mac over Tailscale. The [iOS readme](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/ios/README.md) says the Mac has to stay awake with the lid open, and there's no App Store release yet.

## Review, PRs and automations

Diri's review panel shows the diff, the PR and its checks, and lets you stage, discard or commit per hunk. Its [schedules](https://diri.sh/docs/scheduled-tasks/) start an agent once, daily, on weekdays or hourly. A helper can wake a sleeping Mac. Folder triggers hand new files in a watched folder to an agent.

Unstoppable Code has Plan mode, where the agent writes a plan and waits for your review before it changes anything. Then you check the diff, comment on any line and hit Create PR to open a pull request on GitHub. A built-in code review can check the changes with both Claude and GPT models and post what it finds as PR comments.

Repeat work gets its own tools. You can save a series of steps, such as agent runs, scripts and checks, and run them as one job when you like or on a schedule. You can also run a chat on a schedule, or once at a set time.

## Which one should you pick

Pick Diri if you use agents beyond Claude Code and Codex, or want them on your own SSH machines. Diri also wins if you want scheduled runs to wake a sleeping Mac. And if you want a copyleft license with no account at all, Diri gives you that.

Pick Unstoppable Code if Claude Code and Codex are your agents and you work on Windows or Linux too. It fits if you want a worktree per task without thinking about it, a plan to review before code changes and PRs opened from the app. For a full tour, see [what Unstoppable Code is](/blog/categories/ai-agents/article/what-is-unstoppable-code).

## Frequently Asked Questions

**What is Diri?** Diri is a free, open source Mac app that runs terminal coding agents like Claude Code or Codex side by side, on your Mac or over SSH.

**Is Diri free?** Yes. Diri's site says it's free and open source under AGPL-3.0. You pay only for the agents you use.

**Is Unstoppable Code free?** Yes. It's free to download and use. The desktop and mobile apps are open source under the MIT License. You may pay for models through your own subscription or AI credits.

**Does Diri run on Windows?** Not yet. Diri's site lists macOS 15 or newer, with a Linux beta and a Windows version in progress. Unstoppable Code already runs on Windows.

## Sources

- [diri.sh home page and FAQ](https://diri.sh/), checked November 27, 2026.
- [Supported agents, Diri docs](https://diri.sh/docs/agents/), checked November 27, 2026.
- [Worktrees and review, Diri docs](https://diri.sh/docs/worktrees/), checked November 27, 2026.
- [Install](https://diri.sh/docs/install/), checked November 27, 2026.
- [Running agents on remote hosts over SSH, Diri docs](https://diri.sh/docs/remote-hosts/), checked November 27, 2026.
- [Scheduled tasks](https://diri.sh/docs/scheduled-tasks/), checked November 27, 2026.
- [README.md in cristicretu/diri at commit b5446bd](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/README.md), checked November 27, 2026.
- [PRIVACY.md](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/PRIVACY.md), commit b5446bd, checked November 27, 2026.
- [LICENSE (AGPL-3.0) at commit b5446bd](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/LICENSE), checked November 27, 2026.
- [iOS companion README](https://raw.githubusercontent.com/cristicretu/diri/b5446bd25b22070887ec7e77a79dca627f4e5249/ios/README.md), checked November 27, 2026.
- [Unstoppable Code home page](https://unstoppable.ai), checked November 27, 2026.
- [Is Unstoppable Code free? Unstoppable Code help center](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free), checked November 27, 2026.
- [Unstoppable Code client source and license](https://raw.githubusercontent.com/unstoppableweb/unstoppable-code/e0b8796fde2339e7badb929f0499058ccd4648a5/README.md), checked November 27, 2026.
