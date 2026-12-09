---
title: 'Watch AI Coding Agent Runs From a Browser (2026)'
seoTitle: 'Watch AI Coding Agent Runs From a Browser (2026)'
description: 'Watch an AI coding agent run from another browser while it keeps working on your computer. Compare six tools and see what each browser view shows.'
date: 2026-12-08
updated: 2026-12-08
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'watch AI coding agent runs from a browser',
    'monitor local coding agent remotely',
    'coding agent browser progress',
    'Unstoppable Code Remote Control',
  ]
heroImage: /blog/watch-ai-coding-agent-runs-from-browser/cover.webp
draft: false
---

**Choose Unstoppable Code if you want a phase-by-phase view of a local workflow, with a count of agents that have finished and result previews when available. [1] Already working in Claude Code? Open that same conversation with Remote Control to follow its background subagents and workflows. [2]**

## The Short Answer

| Tool             | How you open the run on another device                                                        | What you can follow                                                                |
| ---------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Unstoppable Code | Sign in with the same account, open the paired computer’s chat, then expand the workflow card | Phases, agents done out of total, and available prompt and result previews [1]     |
| Claude Code      | Enable Remote Control in the local session and open its Claude Code URL                       | The synced conversation, including existing background subagents and workflows [2] |
| HAPI             | Run the agent through HAPI, then open the hub’s web app                                       | The same agent conversation as messages and tool activity arrive [3]               |
| Happier          | Start the session through Happier on your connected machine, then open it in the web app      | The session and delegated runs in its Agents tab [4]                               |
| OpenCode         | Pair the browser with the shared background server used by the terminal session               | The same OpenCode session on that server [5]                                       |
| Paseo            | Open the web UI on a reachable Paseo daemon that serves it                                    | Browser UI documented. Reopening a live run is unverified. [6]                     |

## See which phase is still running

An API migration review is running in Unstoppable Code on your workstation. One agent reviews the implementation and another checks test coverage. You open a laptop browser to see if the review phase has produced anything you can read.

Leave Unstoppable Code running. In the browser, sign in with the same account and use Remote Control to open the chat that launched the workflow on your paired computer. Find the message that started the run and expand its **Workflow** card. While the run is active, the card checks for updates about every two seconds. [1]

Happier gives delegated runs their own tab. Set up Happier’s background service on the coding machine and start a session through Happier. Sign in to Happier’s web app to open that session. The **Agents** tab lists active and recent runs, so you can open a run’s details without scrolling back to the message that started it. [4]

## Follow work from the terminal

If the migration is already in a Claude Code conversation, use Claude Code’s own Remote Control. Run `/remote-control` from the existing interactive session and open the displayed URL from the other computer. Keep the local process running. The web view includes your existing background subagents and workflows. A Claude subscription login is required. If you have a Team or Enterprise account, ask the organization owner to enable Remote Control before you count on opening the session from your laptop. [2]

Start the HAPI hub and launch your agent through HAPI’s CLI. On the second device, open a reachable hub address and select that session. The default listener is local only. If you use `hapi hub --relay`, open the public URL it prints. HAPI gives you the same browser interface for Claude Code and Codex sessions you launch through its CLI. [3]

## Connect to a server you run

If your OpenCode terminal session uses the shared background server, open that same server’s web UI. It listens on localhost by default. Run `opencode pair` on the host. From the second computer, use SSH to forward the port in the printed link to the same port on your computer. Open that link in the second computer’s browser. Its localhost address now reaches the host through SSH, so you can select the existing session. [5]

Paseo’s daemon can serve its own web UI. Its guide covers opening the UI from a second device that can reach the daemon. [6]

## Which one should you pick?

Run already underway? Use the middle column of the table to find the browser connection for the tool you started it with.

## Frequently Asked Questions

**Does the browser run the agent?** For the local runs compared here, the agent runs on its host. Keep that computer or server running and reachable to follow live updates in the browser. [1, 2, 3, 4, 5]

**Does Unstoppable Code show full agent transcripts in the workflow card?** The browser card shows prompt and result previews when available. [1]

**Can I follow an existing Codex desktop run from a browser?** OpenAI’s guide puts supported Codex desktop chats in the ChatGPT mobile app’s Remote tab. Its browser instructions cover Codex Cloud tasks. HAPI and Happier document browser access for Codex sessions you start through their tools. [3, 4, 7]

## Sources

1. [Unstoppable Code Remote Control](https://unstoppable.ai/products/remote-control), [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works). [public desktop release 1.29.0](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.29.0), [the released workflow card](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/clients/desktop/packages/ui-app/src/code/workflow-run/WorkflowRunCard.tsx), [the released workflow view](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/clients/desktop/packages/ui-app/src/code/workflow-run/WorkflowRunView.tsx), [polling code](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/clients/desktop/packages/ui-app/src/code/workflow-run/use-workflow-run-poll.ts), checked December 8, 2026.
2. [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control), checked December 8, 2026.
3. [HAPI Quick Start](https://hapi.run/docs/guide/quick-start), [Supported Agents](https://hapi.run/docs/guide/agents). [Hub setup](https://hapi.run/docs/guide/installation#hub-setup) and [How HAPI works](https://hapi.run/docs/guide/how-it-works), checked December 8, 2026.
4. [Happier setup and web support](https://github.com/happier-dev/happier). [Delegated work](https://docs.happier.dev/extending/subagents) and [Continuing a session](https://docs.happier.dev/sessions/continuing-a-session), checked December 8, 2026.
5. [OpenCode Web](https://opencode.ai/docs/cli/web), checked December 8, 2026.
6. [Paseo Web UI](https://paseo.sh/docs/web-ui), checked December 8, 2026.
7. [OpenAI documentation for ChatGPT Work and Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex), checked December 8, 2026.
