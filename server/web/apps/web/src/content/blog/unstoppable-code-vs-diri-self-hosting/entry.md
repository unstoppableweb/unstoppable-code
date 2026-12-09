---
title: 'Unstoppable Code vs Diri (2026): Running the Whole Stack Yourself'
seoTitle: 'Unstoppable Code vs Diri (2026): Self-Hosting'
description: 'Unstoppable Code vs Diri for self-hosting. Diri runs agents locally or over SSH. Unstoppable Code offers MIT apps and hosted web agents.'
date: 2026-12-08
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri',
    'diri self hosting',
    'self hosted ai coding agent',
    'agpl coding agent',
  ]
heroImage: /blog/unstoppable-code-vs-diri-self-hosting/cover.webp
draft: false
---

**Choose Diri if you want to run an agent you’ve already installed on your computer or a supported SSH server without a Diri account or relay. Choose Unstoppable Code if you want to reply to a desktop agent from your phone, or run a web agent while your computer is off.** [Diri FAQ](https://diri.sh/) · [Unstoppable Code mobile app](https://unstoppable.ai/products/mobile-app)

## The Short Answer

| What runs where      | Unstoppable Code                                                            | Diri                                              |
| -------------------- | --------------------------------------------------------------------------- | ------------------------------------------------- |
| License for the apps | MIT (desktop and mobile)                                                    | AGPL-3.0-only                                     |
| Where agents run     | Desktop sessions on your computer, web agents in the cloud                  | Locally or on your own SSH host                   |
| Phone access         | Hosted Remote Control in the downloaded app                                 | iPhone companion over Tailscale to your Mac       |
| Self-hosting         | Web app and device relay can be self-hosted with a compatible desktop build | SSH sessions require no preinstalled Diri service |

## What Diri lets you run yourself

Diri is free and open source under AGPL-3.0-only. It launches and monitors installed CLIs such as Claude Code and Codex. Those agents can still send code to their providers. [Agent guide](https://diri.sh/docs/agents/) · [Security guide](https://diri.sh/docs/security/)

For remote sessions, Diri uploads a helper over SSH. The remote host needs the agent installed and authenticated. Diri requires no preinstalled service or sudo, and on compatible hosts the helper can keep sessions running after you disconnect. [Remote hosts guide](https://diri.sh/docs/remote-hosts/)

Phone access requires a signed iPhone build. Pair by QR code and connect over Tailscale to the gateway in the Mac app. Keep Diri open and the Mac awake. [Diri iPhone companion README](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/ios/README.md)

Diri uploads diagnostics to a project-run Cloudflare Worker about once an hour by default. Uploads can include your macOS login name alongside crash and timing data. Diagnostics exclude file contents. They also exclude prompts and terminal input and output, although local replay logs can contain prompts and output. Turn off automatic uploads in Settings. Set `DIRI_TELEMETRY=off` to stop diagnostic recording entirely. [Diri privacy documentation](https://github.com/cristicretu/diri/blob/b5446bd25b22070887ec7e77a79dca627f4e5249/PRIVACY.md)

## What Unstoppable Code lets you run yourself

The desktop and mobile apps are MIT-licensed, with build instructions in the [public source repository](https://github.com/unstoppableweb/unstoppable-code). You can run the web app and device relay on your own server with a desktop build configured for it. [What runs on Unstoppable's servers](https://github.com/unstoppableweb/unstoppable-code/blob/source-desktop/v1.29.0/HOSTED-SERVICES.md)

Desktop agent processes run on your computer. You can use an existing Claude or ChatGPT subscription, or run models on your computer with Ollama. [Desktop guide](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Model setup](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model)

From the downloaded mobile app, you can follow and reply to a desktop agent. The desktop app stays open and runs the agent while the hosted relay carries session traffic. [Mobile app guide](https://unstoppable.ai/products/mobile-app)

## How the self-host tradeoff actually plays out

If your repository and agent CLI are on a server you already manage, add it in Diri’s Remote settings and select it in New Agent. [Remote hosts guide](https://diri.sh/docs/remote-hosts/)

## Which one should you pick?

For a self-hosted setup, decide where the agent needs to run. Unstoppable Code’s self-hosted web app and relay connect you to a desktop agent. Web agents run on a separate, closed-source service. [Hosted services guide](https://github.com/unstoppableweb/unstoppable-code/blob/source-desktop/v1.29.0/HOSTED-SERVICES.md)

## Frequently Asked Questions

**Can I self-host Unstoppable Code's Remote Control relay?** Yes. Build the desktop app from source with your server’s address. Hosted services guide

**Does Diri need an account or a hosted service?** No account or hosted Diri relay is required for agent sessions. The app still checks GitHub Releases for updates. Diagnostic sharing is on by default.

**Which license does Diri use?** The project NOTICE specifies AGPL-3.0-only for Diri itself.

## Sources

- [Diri homepage FAQ](https://diri.sh/), checked December 8, 2026.
- [Remote hosts guide](https://diri.sh/docs/remote-hosts/), checked December 8, 2026.
- [Pinned Diri repository at commit b5446bd](https://github.com/cristicretu/diri/tree/b5446bd25b22070887ec7e77a79dca627f4e5249), checked December 8, 2026.
- [Unstoppable homepage](https://unstoppable.ai/), checked December 8, 2026.
- [Unstoppable Code desktop v1.29.0 release](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.29.0), checked December 8, 2026.
