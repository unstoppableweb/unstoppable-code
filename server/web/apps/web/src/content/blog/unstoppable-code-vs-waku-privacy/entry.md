---
title: 'Unstoppable Code vs Waku (2026): Where Your Code and Prompts Go'
seoTitle: 'Unstoppable Code vs Waku (2026): Privacy'
description: 'Unstoppable Code vs Waku for privacy. Where code, prompts and transcripts go when you run a task, follow from a phone, or share with a team.'
date: 2026-12-09
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'waku privacy',
    'ai coding privacy',
    'where does my code go',
  ]
heroImage: /blog/unstoppable-code-vs-waku-privacy/cover.webp
draft: false
---

**Pick Waku when you want local app state without a Waku account. Its daemon stays on your device by default. Pick Unstoppable Code when you want local project worktrees plus optional Remote Control and hosted chats, with team sync off until someone turns it on.**

## The Short Answer

| Question          | Unstoppable Code                                                                      | Waku                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where state lives | Local projects and worktrees stay on your computer. Hosted chats run in the cloud.    | App state stored locally. No Waku account or remote service required. Task workspaces at `~/.waku/projects/<date>/<slug>`.                                                        |
| Remote access     | Remote Control relays session traffic in encrypted frames to a browser or mobile app. | The `waku-daemon` is loopback-only by default and refuses non-loopback bind without an explicit flag. Waku Web and Waku Mobile connect over `wss://` to the daemon the user runs. |

## What leaves your machine on a normal task

Waku's desktop app uses a background process called `waku-daemon` to manage task data and workspaces. Waku uses your installed agent command-line tools and subscriptions. Those tools can send prompts and code context to their model providers when you use a remote model. There is no Waku provider key. Projects live on disk under `~/.waku`, along with sessions and transcripts. The site puts it plainly: "Store app state locally, with no Waku account or remote service required."

Unstoppable Code also keeps local projects and worktrees on the computer. In a Code project, each new task gets its own worktree, so several agents can work in parallel without overwriting each other. Model prompts and code context go to the selected provider when you use a remote model. Ollama can run locally for inference on your computer. Hosted chats run in Unstoppable's cloud.

## Following a session from somewhere else

Waku's remote picture is simple and strict. The daemon is loopback-only by default and refuses a non-loopback bind unless you pass `--allow-non-loopback`. Auth goes through `WAKU_DAEMON_TOKEN`. Browser clients have to match an exact Origin from `--allow-origin`. TLS termination is expected through an external reverse proxy or tunnel. Waku's web and mobile clients connect over `wss://` to the daemon the user runs. From the desktop app, Settings then Daemon can expose the managed daemon when a person wants that.

Unstoppable Code's Remote Control lets you follow a desktop task and answer the agent from a browser or the mobile app while the desktop app stays open on the machine running the task. The released documentation says the device relay carries encrypted session traffic in frames and syncs device inventory separately while Remote Control is enabled. See the [Remote Control page](https://unstoppable.ai/products/remote-control) for the current setup flow. In these remote-access setups, the repository and agent stay on the computer that hosts the session.

## Teams, sharing and what gets sent

Waku does not have a team cloud to opt into.

Unstoppable Code has optional Teams cloud sync, and it is off by default. Activity sharing can send content such as transcripts and plans when a workspace owner wants that, though an organization can also require sharing for work it owns. The public hosted-services notes document these settings.

## Licensing and where the code comes from

Waku is GPL-3.0 only. The daemon, the Rust/GPUI desktop and the browser and mobile clients are all open to read and build.

The official public source for the Unstoppable Code desktop app is MIT. So is the mobile app. The web server plus the device relay carry the same license, so teams can inspect the source for the web server and relay. The vendor-operated cloud chat service and other services identified in the hosted-services documentation are closed source. The public web app and device relay can run together via Docker Compose. Browser Remote Control on a self-hosted deployment requires a desktop build configured for that server and HTTPS with a secure WebSocket relay for access from another computer. Cloud chats are unavailable in the documented self-hosted setup.

If you are comparing a few of these tools at once, our longer piece on [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams) walks through the same trade-offs with more tools in frame.

## Frequently Asked Questions

**Does Waku send my code or prompts to a Waku cloud?** No. Waku uses the installed agent command-line tools and your subscriptions. Those tools can send data to the remote model provider you select. There is no Waku account or Waku cloud. App state is stored locally.

**Is the Waku daemon reachable from the public internet by default?** No. The daemon is loopback-only by default and refuses a non-loopback bind unless you pass --allow-non-loopback. Browser clients must match an exact Origin.

**Does Unstoppable Code keep my repository on my computer?** Local projects and worktrees are stored on the computer. Model prompts and code context go to the selected provider when you use a remote model. Hosted chats run in the cloud. Teams cloud sync is optional.

## Sources

- [Hosted services documentation for Unstoppable Code desktop v1.29.0](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md)
- [Remote Control](https://unstoppable.ai/products/remote-control)
- [Waku README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)
- [Daemon README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md)
- [Providers documentation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)
- [Project site](https://waku.sh)
