---
title: '4 Zed Alternatives That Run Agents in a Browser (2026)'
seoTitle: '4 Zed Alternatives That Run in a Browser (2026)'
description: "Zed's README says 'Other platforms are not yet available: Web.' Four coding agent runners you can drive from a browser: Amp, Devin, Paseo, Omnara."
date: 2026-12-15
updated: 2026-12-15
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'Zed alternatives',
    'browser coding agent',
    'web coding agent',
    'cloud coding agent',
    'Zed web',
  ]
heroImage: /blog/zed-alternatives-browser-coding-agents/cover.webp
draft: false
---

**If you want to steer an agent from any browser, Amp runs threads in a cloud orb, Devin boots VMs behind app.devin.ai, Paseo serves its own web UI off your daemon, and Omnara gives you a dashboard over a self-hosted or cloud control plane.**

## The Short Answer

| Tool                                                                           | Best for                                              | Deciding feature                                                                                   | Link                                                                                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [Amp](/blog/categories/tool-comparisons/article/unstoppable-code-vs-amp)       | Hands-off cloud threads shared across clients         | Every thread can run in an Amp-hosted orb, with the same thread visible on web and the native apps | [Amp apps](https://ampcode.com/docs/apps)                                                                       |
| [Devin](/blog/categories/tool-comparisons/article/unstoppable-code-vs-devin)   | A cloud VM that keeps running after you close the tab | Cloud sessions run in isolated VMs at app.devin.ai                                                 | [Devin.ai](https://devin.ai)                                                                                    |
| [Paseo](/blog/categories/tool-comparisons/article/unstoppable-code-vs-paseo)   | A web UI that still runs on your own machine          | The daemon serves the web UI itself                                                                | [Web UI](https://github.com/getpaseo/paseo/blob/6d9c2f71d92937a95bd2309d6f8e924eb20ef4e6/public-docs/web-ui.md) |
| [Omnara](/blog/categories/tool-comparisons/article/unstoppable-code-vs-omnara) | Reaching many machines from one browser dashboard     | Self-hosted or Omnara Cloud control plane at a URL you choose                                      | [Quickstart](https://github.com/omnara-ai/omnara/blob/7b840ca45f8f1c9a61da11cfe8742f26fcd4bd88/README.md)       |

Zed's own README says "Other platforms are not yet available: Web." The native desktop app covers macOS and Linux. There is a Windows build too. The remote story is SSH remote development with the Zed client running locally. That is a real constraint. If your screen is a browser tab in Chrome on a borrowed laptop, or Safari on an iPad, Zed is not where you will be driving the thread from.

## Amp for a hosted orb you can follow from any client

Amp describes itself as "a coding agent and development environment built for the frontier," used from the web or the native apps on your laptop and phone. Threads can run in an Amp-hosted sandbox called an orb. The orb keeps working with your laptop closed and pauses when idle at no cost. You open ampcode.com in a browser and pick the thread back up.

The tradeoff is where the code lives. Amp is a hosted, closed-source product under its own license terms. For a brand-new feature in a repo you already push to GitHub, that is usually fine. For a repo your legal team will not let you copy to another vendor's cloud, Amp is harder.

The iPad and phone apps show the same threads with notifications and dictation. The "finish this on my phone" case is covered. If an agent on your laptop paused three hours ago asking a yes-or-no question, you can answer it from the web and the orb wakes back up.

## Devin for a cloud VM that runs with the tab closed

Devin runs its cloud agent at app.devin.ai. The home page puts it plainly: "Devin runs in the cloud or on your machine, tests in its own browser, and won't stop until the PR is ready to merge." Each Cloud session gets its own VM. Devin spins up its own virtual machines on request. It records itself clicking through the result and reports back.

Concurrency depends on the plan. Pro and Max allow up to 10 concurrent cloud sessions. Teams and Enterprise remove the cap entirely. Automations start sessions from Slack or Microsoft Teams. GitHub and GitLab are supported too, as is Linear. Jira works the same way. Scheduled jobs and webhook triggers round out the list. Pylon and PagerDuty are available as well. The Devin Review product lives at app.devin.ai/review and swaps a GitHub PR URL for one on devinreview.com so the Devin review UI opens in your browser.

Where Devin differs from the others on this list is self-hosting. There is no self-hosted Devin Cloud. The brain always resides within Cognition's cloud, even in the Customer Dedicated Deployment. For federal customers Cognition offers an air-gapped build of the desktop and CLI with model endpoints you host. The full browser experience is Cognition-hosted.

## Paseo for an open-source web UI on your own machine

Paseo is an Apache 2.0 agentic development environment. It ships native apps for the desktop and for phones. It also serves a web UI. A CLI is there too. A single daemon runs the agents, and every client connects to that daemon. The daemon can serve the web UI itself.

If you want a browser without giving up control of where the code runs, that is the main appeal. Pick a machine you already trust. A laptop. A server you own. A VM. A Docker container. Run the daemon there, open its address in your browser from anywhere on your network, or pair a phone over the opt-in end-to-end encrypted relay.

Paseo manages other agents and does not ship its own. It will run Claude Code or Codex. OpenCode and Copilot are supported too. Each runs in its own worktree. A new worktree per workspace is the documented flow at task creation, which is a point Zed covers only when you make the worktree yourself. The Paseo Hub triggers agents from GitHub. Linear works as a source too. So do Slack and Discord. Schedules and inbound webhooks complete the picture, so a PR review can start the same agent you were running from the browser an hour earlier.

## Omnara for a dashboard on a self-hosted control plane

Omnara is Apache-2.0 and self-hostable. The browser dashboard lives at `http://localhost:8000` on your box, or at whatever `OMNARA_PUBLIC_URL` you set. There is also a managed Omnara Cloud at `app.omnara.com`. Either way, the UI is a browser.

The architecture is worth understanding before you compare. The control plane is a Go API with its own workers for the background jobs. It runs on Postgres and Redis with blob storage for files. The agents' tool calls run on "machines" (`omnarad` daemons on macOS or Linux), or on pool machines provisioned on demand from twelve sandbox providers (Agent37, Arker, Blaxel, boxd, CreateOS, Daytona, E2B, Freestyle, Modal, Superserve, Tenki, Unikraft Cloud). The daemon only dials outbound. There are no inbound ports.

Omnara does not have a native iOS or Android app. "Remote access" from a phone means the browser dashboard plus the REST API. A TypeScript SDK and a CLI are available too. Slack and Discord bots cover chat-first workflows. If a thread needs a yes-or-no answer, the interaction handler can ask the question in the Slack thread where you started it, which handles the phone case without a native app. A GitHub PR integration can also launch agents on `pull_request` open or on `@<app-slug>` mention.

## How to choose

Decide what you want to give up. Amp is the least work to set up and the most polished mobile story, and the tradeoff is that you are using a closed-source product under one company's terms. Devin is the right pick when the cloud VM itself is the feature, not an afterthought. Paseo is the right pick when the browser needs to exist but the code cannot leave your machines. Omnara sits next to Paseo for self-hosters and adds a stronger GitHub-triggered story.

Unstoppable Code also offers cloud chats in the browser. You can start one with your desktop offline. Remote Control gives you a separate way to reconnect to a running desktop session. The four tools compared here offer other choices for hosting agents and accessing them from a browser.

One question that usually settles it: close your laptop and walk to the kitchen for twenty minutes. When you come back, which of these four should the thread still be running on? Amp and Devin, yes, in cloud sandboxes you do not operate. Paseo and Omnara, yes, if the machine you ran the daemon on is still powered on. A different machine from the one with your browser tab is the whole point.

## Frequently Asked Questions

**Does Zed have a web version?** No. The README is explicit: "Other platforms are not yet available: Web." Zed is native on the desktop. SSH remote development puts the UI on your local Zed and the host workload on a remote server, which is not the same thing.

**Which of these keeps the code on my machine?** Paseo and Omnara. Paseo's daemon is the only thing that holds state, and you run it. Omnara's control plane is open source and self-hostable, and the omnarad daemon runs on a machine you pick.

**Which one runs with the tab closed?** Amp and Devin. Amp orbs keep working and can be followed from any client. Devin cloud sessions run in isolated VMs that keep going. Paseo and Omnara keep running as long as the machine their daemon is on stays powered on.

**Can I start a run from Slack or GitHub?** Yes in all four. Devin automations include Slack and Microsoft Teams. GitHub and GitLab are supported too. Amp orbs wake on PR reviews and CI failures. Paseo Hub triggers from GitHub and from Linear. Slack and Discord also work. Omnara ships Slack and Discord bots. A GitHub PR app is available too.

## Sources

- Zed Industries. [README](https://github.com/zed-industries/zed/blob/7abc5cfe5bdc22a4a980a98c75e14449cb1291de/README.md). Accessed December 15, 2026.
- Amp. [Apps overview](https://ampcode.com/docs/apps). Accessed December 15, 2026.
- Cognition. [Devin product page](https://devin.ai). Accessed December 15, 2026.
- Paseo. [Web UI docs](https://github.com/getpaseo/paseo/blob/6d9c2f71d92937a95bd2309d6f8e924eb20ef4e6/public-docs/web-ui.md). Accessed December 15, 2026.
- Omnara. [README quickstart](https://github.com/omnara-ai/omnara/blob/7b840ca45f8f1c9a61da11cfe8742f26fcd4bd88/README.md). Accessed December 15, 2026.
