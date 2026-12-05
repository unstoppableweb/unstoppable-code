---
title: 'Unstoppable Code vs Diri (2026): Where Your Code Runs'
seoTitle: 'Unstoppable Code vs Diri (2026): Where Code Runs'
description: 'Compare Diri diagnostics on Mac and SSH hosts with Unstoppable Code controls for usage data, activity sharing and local agents.'
date: 2026-12-04
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri',
    'diri privacy',
    'diri alternative',
    'diri telemetry',
    'diri ssh remote hosts',
    'agpl coding agent',
    'private coding agent',
  ]
heroImage: /blog/unstoppable-code-vs-diri-privacy/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a Windows and Linux desktop app with local agents and separate privacy controls. Pick Diri if you want a Mac-native app that runs agents on your own SSH hosts with no account at all.**

## Which one should you pick?

Both tools can run agents on your own hardware. The real split is where "local" can mean. With Unstoppable Code, agents run on your own computer; macOS, Windows or Linux. With Diri, they run on your Mac or on Linux and macOS boxes you reach over plain SSH, with no cloud relay in the middle.

## The Short Answer

|                   | Unstoppable Code                                                     | Diri                                                                   |
| ----------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Account required  | Optional sign-in for hosted features                                 | None                                                                   |
| Where agents run  | Your computer (macOS, Windows, Linux)                                | Your Mac, or your own SSH hosts (Linux and macOS)                      |
| Hosted relay      | None for local agent runs                                            | None; SSH is direct                                                    |
| Default telemetry | Usage data requires first-run consent. Activity sharing defaults off | Diagnostics on by default, kept 30 days; `DIRI_TELEMETRY=off` stops it |
| Model routing     | Direct subscription, hosted AI credits gateway, or local Ollama      | Each agent CLI's own setup picks the model                             |
| License           | Desktop and mobile apps MIT; hosted services closed                  | AGPL-3.0                                                               |

## Where the code actually runs

In Unstoppable Code, agents run on your computer. The desktop app ships for macOS, Windows or Linux. Each new task in a Code project gets its own git worktree, a separate checkout on its own branch.

Diri is a Mac-native app built in Rust and GPUI. Its docs describe Linux as a beta and Windows as not yet ready. The README is explicit: "Agents run on your Mac or your own servers, with no diri account and no hosted relay." ([Diri FAQ, checked December 4, 2026](https://diri.sh/)) Remote sessions use plain SSH, with no tmux, sudo or service to install on the other side. ([Remote hosts, checked December 4, 2026](https://diri.sh/docs/remote-hosts.md))

If you have a GPU box or air-gapped-leaning workstation reachable by SSH, Diri launches CLIs there and streams the terminal back to your Mac.

## Accounts and relays

Unstoppable Code is free to download. Sign in with your own Claude, ChatGPT, or Cursor subscription, buy AI credits from us for hosted models, or run a local Ollama model.

Diri has no account at all. "No diri account, no cloud in the middle. You pay only for the agents you already use." ([Diri README at commit b5446bd, checked December 4, 2026](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/README.md)) Billing lives entirely with whichever CLI you point Diri at.

## Model routing and what each provider sees

With a direct subscription connection, model requests go to Anthropic for Claude Code, OpenAI for Codex, or Cursor for Cursor models. When you use AI credits, requests pass through Unstoppable Code’s hosted model gateway. With a local Ollama model, inference runs on your computer.

Diri is a level less opinionated: it does not pick a model at all. Each agent CLI runs with its own installed credentials. The docs list 21 supported terminal agents plus a plain shell ([Agents, checked December 4, 2026](https://diri.sh/docs/agents.md)). Adding another is a JSON manifest.

Hosted model requests can include your prompt and relevant code context.

## Telemetry and what's collected

Unstoppable Code keeps activity sharing off by default. A separate first-run consent controls usage data. Accepting the default choices enables analytics, session replay, error reports and active-use reporting. Model routing depends on the option you select.

Diri uploads diagnostics about once an hour by default to a project-run Cloudflare Worker, kept for 30 days. The fields are limited. They cover crash reports, hangs, timings, command names, session IDs or agent names. Per the privacy doc, terminal contents, prompts or file contents are never recorded. To stop recording, flip the Settings switch or set `DIRI_TELEMETRY=off`. ([PRIVACY.md at commit b5446bd, checked December 4, 2026](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/PRIVACY.md))

Review the usage-data choices during Unstoppable Code onboarding. In Diri, use the diagnostics switch if your team wants collection disabled.

## Self-host versus hosted

Neither tool asks you to stand up a server. The desktop and mobile apps for Unstoppable Code are open source under MIT, with hosted services kept closed. Diri's roadmap also says it has no server to host. The only project-run pieces for Diri are the diagnostics Worker (which you can turn off) and GitHub Releases for updates. ([ROADMAP.md at commit b5446bd, checked December 4, 2026](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/ROADMAP.md))

For teams, Unstoppable Code has admin controls for AI credit spend. See our guide to [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams).

## Pick Diri when

- Your workflow is Mac only and you want to drive agents on remote Linux or Mac boxes over plain SSH, with no third server between you and them.
- A no-account tool under a true OSI open source license (AGPL-3.0) matters to your team.
- Several terminal agent CLIs already live on your machine (Claude Code, Codex plus Aider, Amp or Cline) and you want them side by side in one native app.

## Pick Unstoppable Code when

- Your team needs a desktop app on Windows or Linux, not just macOS.
- You want each task to get its own git worktree automatically, so agents don't overwrite each other's files. See our comparison of [git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026).
- You want to choose usage-data settings during onboarding and manage activity sharing separately.

## Frequently Asked Questions

**Does Diri send my code anywhere?** No. Agents run on your Mac or on your own SSH hosts, with no hosted relay. Diagnostics stay narrow. They're kept 30 days and can be turned off. Each agent CLI you run may still send code to its own model provider. Diri FAQ, checked December 4, 2026

**Does Unstoppable Code send my code anywhere?** Agents run on your computer. Prompts and relevant code context go to the provider on a direct subscription connection. AI credits send them through Unstoppable Code’s hosted model gateway. A local Ollama model runs inference on your computer.

**Is Diri open source?** Yes, under AGPL-3.0. Unstoppable Code's desktop and mobile apps are open source under MIT; our hosted services are closed. Diri LICENSE at commit b5446bd

**Does Diri work on Windows?** Not yet. Its FAQ names macOS 15 or newer on Apple silicon and Intel. Linux ships as a beta. Windows is called "in progress." Diri FAQ

## Sources

All Diri repository links below use pinned commit `b5446bd25b22070887ec7e77a79dca627f4e5249`. Pages and repo files were all checked December 4, 2026.

- [diri.sh](https://diri.sh/).
- [README on GitHub](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/README.md).
- [PRIVACY.md on GitHub](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/PRIVACY.md).
- [LICENSE (AGPL-3.0) on GitHub](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/LICENSE).
- [ROADMAP.md on GitHub](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/ROADMAP.md).
- [Remote hosts docs](https://diri.sh/docs/remote-hosts.md).
- [Agents docs](https://diri.sh/docs/agents.md).
- [Is Unstoppable Code free?](https://unstoppable.ai/support/accounts-and-billing/is-unstoppable-code-free)
- [Best AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)
- [Best git worktree tools for AI coding in 2026](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)
