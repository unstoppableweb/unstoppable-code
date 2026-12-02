---
title: 'Unstoppable Code vs Waku (2026): Native shell vs worktree app'
seoTitle: Unstoppable Code vs Waku (2026)
description: Compare Waku and Unstoppable Code. See where each agent runs, who holds the session when the laptop sleeps, and how each handles diffs.
date: 2026-11-30
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords: [unstoppable code vs waku, ai coding agents, waku desktop app]
heroImage: /blog/unstoppable-code-vs-waku/cover.webp
draft: false
---

**Waku is a Rust desktop app that drives the agent CLIs you already installed. Unstoppable Code is a desktop app that gives every task its own worktree plus a Plan mode review and a Create PR step.**

(Waku here means egoist/waku, the native app for coding agents, not the React server-components framework with the same name.)

## The Short Answer

| Tool                                                                                           | Where to start                                                                               |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Waku](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) | A Rust desktop app over your installed agent CLIs, with an optional phone and browser client |
| [Unstoppable Code](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)  | A desktop app that gives each task its own worktree, plan, and Create PR step                |

## Where the agent runs

Waku is a native app built in Rust and GPUI. The window you click is an RPC client of a separate `waku-daemon` process. The daemon owns task SQLite plus attachments plus workspaces, and makes every Git and filesystem call. Agent work does not happen inside Waku itself. It happens inside the CLIs you already installed: Amp, Claude Code, Codex CLI, Cursor CLI, Fx, Grok Build, Kimi Code, OpenCode, Pi. Waku detects whichever ones are on your PATH and talks to them through documented transports. Install is a signed `.dmg` on macOS, `curl | sh` into `~/.local` on Linux, and a per-user installer on Windows. [Waku README, Install](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md#install)

Unstoppable Code is a desktop app for macOS plus Windows plus Linux that runs Claude Code and Codex. You sign in with your own Claude or ChatGPT subscription, buy AI credits for hosted models, or point it at a local model through Ollama. Each task is a chat with the agent. In a Code project the chat runs inside a git worktree, so another task can start while the first one is still writing. Switching an open chat between Claude and Codex starts a new chat with a summary of the old one. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

Picking between the two is mostly a question about who holds the agent configuration. If you already keep your Claude Code or Codex CLI or Grok Build logins in your terminal, Waku puts a native shell over them and skips the "install a new agent" step. If you want a desktop app that runs the agent and manages its branch plus worktree plus plan plus PR inside one window, Unstoppable Code does that.

## Keeping sessions after the laptop closes

Waku treats the daemon as a first-class binary. The desktop app embeds a managed `waku-daemon`, but you can also run that daemon on a workstation you leave on, protect it with `WAKU_DAEMON_TOKEN`, and point other clients at it over `wss://`. Loopback is the default; non-loopback bind takes an explicit `--allow-non-loopback` flag, and browser clients must match an exact Origin in `--allow-origin`. Waku Web is a Cloudflare Worker and TanStack Start app that connects to that daemon. Waku Mobile is an Expo client for iOS and Android. Both are thin: they do not store credentials server-side, they just reach your daemon. TLS termination is on you, through a reverse proxy or tunnel. [waku-daemon README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md)

Unstoppable Code keeps the session on the computer that started it. The desktop app has to stay open because that is where the agent is running. Remote Control is a browser view and a mobile app for iOS and Android that follows the running task, answers questions the agent asks, and shows the diffs as they land. For a team that likes the laptop as the runtime but wants to answer prompts from a phone on the train, that pair is the point. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) and [Remote Control](https://unstoppable.ai/products/remote-control)

The practical difference shows up at night. A Waku user who shuts the laptop can still keep sessions alive by moving the daemon to a workstation that stays on. An Unstoppable Code user leaves the laptop awake and answers prompts from the phone.

## Reviewing the change

Waku ships an inline diff view and a file editor in its right panel, and its Supervised access mode surfaces per-tool permission prompts from the underlying agent for you to accept or reject. A built-in commit dialog can ask the current provider CLI to draft a message, pinned to the provider's cheap tier. The pinned docs do not list a Create PR step or a GitHub PR integration. [Waku providers doc](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)

Unstoppable Code has a diff view where you comment on a line and send that comment back to the agent, a Plan mode where the agent drafts a plan and waits for your notes before writing files, and a Create PR button that commits the change then pushes it to the remote and opens the pull request on GitHub. A bundled Code Review (Multi-Provider) workflow reviews a branch with both Claude and GPT models and can post findings as PR comments. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

## Which one should you pick?

Where does the agent configuration live? Pick Waku when you already keep installed agent CLIs and want a native Rust shell over them with an optional remote daemon. Pick Unstoppable Code when you want a desktop app that gives every task a worktree, a Plan mode review, and a Create PR step on GitHub.

## Frequently Asked Questions

**Does Waku come with its own models or API keys?**

No. Waku drives the agent CLIs you installed and uses their own subscriptions and keys. The pinned sources list no Waku provider key or Waku account or hosted service.

**Can I answer an Unstoppable Code task from my phone?**

Yes. Keep the desktop app open on the computer that started the task. Open Remote Control in a browser or the iOS or Android app to watch the task and reply to the agent.

## Related reading

- [Best AI IDEs for multiple coding agents](/blog/categories/developer-tools/article/best-ai-ides-for-multiple-coding-agents)
- [How I check on my agents from my phone](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone)

## Sources

Checked November 29, 2026.

- [Waku README at commit 10bcd72](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)
- [waku-daemon README](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md)
- [Waku providers documentation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Unstoppable Code Remote Control](https://unstoppable.ai/products/remote-control)
