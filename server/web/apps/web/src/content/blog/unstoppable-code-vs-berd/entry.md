---
title: 'Unstoppable Code vs Berd (2026): One phone-ready review flow versus a desktop Goose workspace'
seoTitle: Unstoppable Code vs Berd (2026)
description: Compare Berd and Unstoppable Code for parallel git worktrees, pull request review, and phone access. See where each one fits in a real agent workflow.
date: 2026-12-01
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords: [unstoppable code vs berd, ai coding agents, git worktree ai agents]
heroImage: /blog/unstoppable-code-vs-berd/cover.webp
draft: false
---

**Both apps give each agent a git worktree. Berd stops there. Unstoppable Code also carries you through a plan to review, a line-comment diff, a Create PR button that commits and pushes the branch, and a phone view of any in-flight task from the Remote Control app.**

## The Short Answer

| Tool                                                                                          | Where to start                                                                                            |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [Berd](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/README.md) | Desktop app from Block that fronts the Goose backend and six other agents over ACP                        |
| [Unstoppable Code](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) | Desktop app that runs Claude Code and Codex, with Plan mode, a diff review, Create PR, and Remote Control |

## How each one runs agents in parallel

Berd is a Tauri 2 desktop app from Block. It boots a local `goose serve` sidecar and speaks to it over the Agent Client Protocol. The curated catalog can also point a chat at Claude Code, Codex, GitHub Copilot, Sourcegraph Amp, Cursor Agent, or Pi. For a second agent on the same repo at the same time, the Workspace Create dialog offers a worktree mode. Pick a branch, give the worktree a name, and Berd lands it at `<repo>-worktrees/<name>` next to the main checkout. One chat can include several workspaces at once.

Unstoppable Code works on the same idea with a different shape. It runs Claude Code and Codex on your computer, and signs in with your Claude or ChatGPT subscription, AI credits, or a local Ollama model. In a Code project every new task gets its own worktree automatically. You can start a second task while the first one is still running, and each agent only edits inside its own copy of the repo. The default is "one task, one worktree," not an opt-in dialog.

If you want to drive Goose or Amp or Copilot from one shell, Berd is the broader catalog. If you mostly run Claude Code or Codex and want worktree isolation without extra setup, Unstoppable Code is the shorter path.

## Reviewing the diff and opening a pull request

Berd shows you the changed files in a Changes widget inside the chat, with branch name, dirty file count, and incoming commit count pulled from the local repo. A separate PR Inbox popover reads up to twelve open pull requests from GitHub through the `gh` CLI and groups them by Berd project. There is no Create PR button inside the app at the pinned commit; the Rust backend never shells out to `gh pr create` or `git push`. You push and open the pull request yourself.

Unstoppable Code puts review at the center. Plan mode lets the agent draft a plan and wait for your review before any file changes. Once code lands, you get a diff view and can comment on any line, then send those comments back as a revision. Press Create PR. It commits the branch for that worktree, pushes to the remote, and opens a pull request on GitHub. A bundled Code Review (Multi-Provider) workflow reviews the diff with both Claude and GPT models, and can post the findings as comments on the pull request.

If the review step is the one you most want to compress, Unstoppable Code closes more of it inside the app. Berd keeps a cleaner wall between "the agent wrote code" and "I'm opening a PR."

## Watching agents from your phone

Berd is desktop only at this commit. There is no iOS app, no Android app, no web client in the public repo. Remote SSH sessions is an experimental setting that lets a chat run against a remote shell on a saved SSH host, which is useful when the code lives somewhere else, but it is not a phone-facing view of a running chat.

Unstoppable Code keeps the agents on your computer and gives you Remote Control: open a browser or the iOS or Android app and follow any task in a Code project. You can read the agent's output and answer its questions, while the desktop app stays open on the machine that has your repository.

If you want a true phone screen for your agents, Unstoppable Code has it today. Berd users wait at their desk.

## Licensing, pricing, and automations

Berd is Apache 2.0 on the public source and free to build from the repo. The website does not list a subscription from Block. You bring your own agent CLI auth (Claude, Codex, Copilot, Amp, Cursor, Pi) or a Databricks AI Gateway host. Automations let you schedule a chat on a cron with a time zone and a short list of instructions, and chat-level Monitors run as background watchers inside a chat. Telemetry is off by default in official distributions.

Unstoppable Code is also free to download. The desktop and mobile apps are open source under the MIT license. Sign in with your Claude or ChatGPT subscription, buy AI credits for hosted models, or run local models through Ollama with nothing extra. Scheduled workflows run a chat on a schedule or at a set time. On-demand workflows chain agents, scripts, and checks into one job. Watchers wait for an event and message a chat. Hooks react to pull request events like failing checks, merge conflicts, or new review comments.

The licenses are both permissive and the agent pricing is pay-what-you-already-pay on both sides. The automation surface area is wider on Unstoppable Code, especially for pull request event hooks.

## Which one should you pick?

Pick Berd if you want a Block-built desktop workspace that can front Goose and six other agents over ACP, and you review changes and open pull requests outside the app. The curated provider catalog and the local Goose backend make it a good daily shell when you are moving between Goose and other coding agents.

Pick Unstoppable Code if you want Plan mode, diff review with line comments, a Create PR button, Remote Control from an iOS or Android phone, and pull request event hooks in the same app. Each task still runs in its own worktree, so parallel agents stay honest.

## Frequently Asked Questions

**Does Berd run on iOS or Android?**

No. The public repo at the pinned commit builds a Tauri desktop app for macOS, Windows, and Linux. There is no mobile client or browser client shipped from this repo.

**Can Unstoppable Code open a pull request for me?**

Yes. When you are happy with the diff for a task, Create PR commits the branch for that worktree, pushes to the remote, and opens a pull request on GitHub.

## Related reading

- [Best AI IDEs for multiple coding agents](/blog/categories/developer-tools/article/best-ai-ides-for-multiple-coding-agents)
- [Best git worktree tools for AI coding in 2026](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)
- [Follow your agents from the Unstoppable mobile app](/blog/categories/announcements/article/follow-your-agents-from-the-unstoppable-mobile-app)

## Sources

Checked December 1, 2026.

- [README for Berd at pinned commit 77422a95b9b990b9ef9e6978edec3b92842485d4](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/README.md)
- [Berd curated provider catalog](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/src/features/providers/curatedProviders.ts)
- [Berd Workspace Create dialog, with branch and worktree modes](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/src/features/chat/ui/widgets/WorkspaceCreateDialog.tsx)
- [Rust PR tracker backend in Berd](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/src-tauri/src/commands/pull_requests.rs)
- [Telemetry defaults, per Berd TELEMETRY.md](https://github.com/block/berd/blob/77422a95b9b990b9ef9e6978edec3b92842485d4/TELEMETRY.md)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Unstoppable Code Remote Control product page](https://unstoppable.ai/products/remote-control)
- [Unstoppable mobile app product page](https://unstoppable.ai/products/mobile-app)
