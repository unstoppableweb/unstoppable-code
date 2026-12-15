---
title: 'Self-Hosted Coding Agent Dashboards: 4 Browser Tools (2026)'
seoTitle: 'Self-Hosted Coding Agent Dashboards: 4 Tools (2026)'
description: 'Self-hosted coding agent dashboards for 2026. Compare where HAPI, Paseo, Happier and OpenChamber run agents and how a browser connects.'
date: 2026-12-13
updated: 2026-12-13
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'self-hosted coding agent dashboards',
    'coding agent web UI',
    'remote control ai',
    'self-hosted coding agents',
  ]
heroImage: /blog/self-hosted-coding-agent-dashboards-2026/cover.webp
draft: false
---

**HAPI, Paseo, Happier and OpenChamber give you a browser interface for coding agents running on machines you control.** HAPI can gather several runners behind one hub, while Paseo can serve its web interface directly from the process that runs your agents. Happier offers a self-hosted relay for session continuity, and OpenChamber serves a workspace built around OpenCode.

Say you start investigating a failing test on a devbox and want to pick it up from another computer. The first question is which machine still has the checkout and agent credentials. The next is what the browser needs to reach. Those can be different machines, which matters when you update the software or try to work out why a session has stopped responding.

## The Short Answer

| Tool                                                                                     | Best for                                  | Deciding feature                                           | Link                                                                            |
| ---------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [HAPI](/blog/categories/tool-comparisons/article/unstoppable-code-vs-hapi)               | One dashboard for several coding hosts    | A self-hosted hub can accept separate runners              | [Installation guide](https://hapi.run/docs/guide/installation)                  |
| [Paseo](/blog/categories/tool-comparisons/article/unstoppable-code-vs-paseo)             | Serving the dashboard from the agent host | The daemon can serve its own web UI                        | [Web UI guide](https://paseo.sh/docs/web-ui)                                    |
| Happier                                                                                  | Reopening managed sessions across devices | A relay you can host yourself syncs session data           | [Self-hosting architecture](https://docs.happier.dev/self-hosting/how-it-works) |
| [OpenChamber](/blog/categories/tool-comparisons/article/unstoppable-code-vs-openchamber) | A browser workspace for OpenCode projects | The OpenChamber server provides the interface for OpenCode | [OpenChamber overview](https://docs.openchamber.dev/)                           |

## HAPI for one hub and several runners

Start with a hub and a runner on the same machine if you've only got one checkout to manage. When you add a devbox, you can register a runner there and keep using the same hub. HAPI supports Claude Code and Codex, among other agents. A task on the second runner uses the environment on that runner, so make sure the right CLI and credentials are available there before you start.

HAPI stores session history on the hub in SQLite. Think about the hub when deciding where that history should live and which machine needs a backup. If a session vanishes from the browser, check whether the hub is reachable first. A reachable hub with an unavailable runner points you toward a different machine. See HAPI's [architecture guide](https://hapi.run/docs/guide/how-it-works) for the connection between the two.

## Paseo for a browser served by the agent host

Paseo's daemon is the background process that runs agents. The daemon can serve Paseo’s web interface. On a devbox you already reach over a private network, this gives you one place to deploy both the dashboard and the agent process.

First, load the page on the devbox. Refreshing it from a laptop on your private network tests the route you’ll use to reach it. If only the local request works, check which address the laptop is trying to reach.

## Happier for picking up a managed session on another device

Happier sends session data through a relay that can be hosted by Happier or by you. The daemon on the coding machine runs the agent with that host's credentials. For a self-hosted deployment, check the relay address from both ends. The coding machine needs to reach that address even if the browser is already connected to it from somewhere else.

The useful distinction is between a Happier-managed session and a Direct session that uses the provider's own history. If the coding host goes offline, you can still read stored history from a browser that already has access to your Happier account and its encryption keys. Reading Direct session history depends on reaching the machine that owns it. If you often reopen old work to see what an agent tried, check which kind of session you started before counting on that history from another device.

## OpenChamber for an OpenCode workspace

OpenChamber uses OpenCode as its agent runtime. You can run the OpenChamber server on the machine that holds your project. Its Private Relay carries encrypted traffic between a paired device and that server.

Make your first test a small change in an existing OpenCode project. That lets you check two things separately. OpenChamber should show the project you expect, and OpenCode should be able to run the task with the providers configured on that host.

## How to choose

Draw a line from the browser to the service it connects to, then another from that service to the machine with the checkout if they're separate. Label who can restart each service. That gives a teammate somewhere to start when you're away and the dashboard opens but a session won't take a reply.

A transcript in the browser can be helpful when a machine is down, but the transcript alone tells you very little about whether the agent can still work.

Start a small task and leave it waiting for input. From a browser on a second device, reply and verify that the agent continued in the same session and changed the expected checkout. Use a distinct filename for the change so you can tell which checkout received it. Once the test task finishes, close the tab and take the coding host offline. Reopen the page on your second device and check how much of the conversation you can read.

## Frequently Asked Questions

**Can I run the dashboard and the coding agent on different machines?** Yes. Put the HAPI hub on one machine and connect runners on others, or deploy the Happier relay separately from the daemon on the coding host.

**Do I need a separate web service for Paseo's browser interface?** No. The daemon can serve the web UI.

**Can I still read a Happier session if the host is offline?** Yes, from a browser with access to the account and the keys for that session. Direct session history needs the owning host to be reachable.

**Does self-hosting the dashboard make model inference local?** The dashboard controls access to your session. Where inference happens depends on the model provider configured for the agent.

## Sources

- HAPI. [Installation](https://hapi.run/docs/guide/installation). [Architecture](https://hapi.run/docs/guide/how-it-works). [Supported agents](https://hapi.run/docs/guide/agents). Accessed December 13, 2026.
- Paseo. [Self-hosting the web UI](https://paseo.sh/docs/web-ui) and [connectivity](https://paseo.sh/docs/connectivity). Accessed December 13, 2026.
- Happier. [Self-hosting architecture](https://docs.happier.dev/self-hosting/how-it-works) and [continuing a session](https://docs.happier.dev/sessions/continuing-a-session). Accessed December 13, 2026.
- OpenChamber. [Overview](https://docs.openchamber.dev/) and [Private Relay](https://docs.openchamber.dev/private-relay/). Accessed December 13, 2026.
