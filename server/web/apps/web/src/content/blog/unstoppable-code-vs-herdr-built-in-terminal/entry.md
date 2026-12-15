---
title: 'Unstoppable Code vs Herdr (2026): Built-in Terminal'
seoTitle: 'Unstoppable Code vs Herdr: Built-in Terminal'
description: 'Unstoppable Code vs Herdr for running tests in a Git worktree and managing terminal sessions.'
date: 2026-12-14
updated: 2026-12-14
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'herdr terminal',
    'herdr detach and reattach',
    'worktree terminal',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-built-in-terminal/cover.webp
draft: false
---

**Choose Herdr if you want to close the terminal client during a test. If the original server stays up and the test is still running, you can return to it by reattaching to the same session on the same host. Choose Unstoppable Code to start the test from a Code chat and run it in a new terminal in that chat’s Git worktree.** [Herdr session state](https://herdr.dev/tui/docs/session-state/) · [Unstoppable Code composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer)

## The Short Answer

| What you need                               | Herdr                                                                                                                                           | Unstoppable Code                                                                                                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a test in the fix checkout            | Open a pane in that checkout and run the command there. [Quick start](https://herdr.dev/tui/docs/quick-start/)                                  | Open the worktree’s Code chat and use **Run terminal command** to start the test in a new terminal in that checkout. [Composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer)          |
| Come back after closing the terminal client | Reattach to the same session on the same host while the original server is still up. [Session state](https://herdr.dev/tui/docs/session-state/) | The guide covers starting commands in the worktree. It gives no guarantee that a running command survives closing the client. [Composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer) |

## Keep a test running after closing Herdr’s client

Say an agent is fixing a parser regression and you’ve started the integration suite in the fix checkout. The test takes long enough that you want to close the terminal window before it finishes. In Herdr, the client shows the pane and sends your input. The background server owns the running shell, so the test can keep running after you close the client if that server stays up. [Herdr session state](https://herdr.dev/tui/docs/session-state/) · [Herdr README](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/README.md)

With the Herdr terminal multiplexer installed, run `herdr` from the fix checkout to start or attach to the default session. If you attach to an existing session, check that the pane’s shell is in the fix checkout before starting the suite. With the default bindings, press `Ctrl+B` then `Q` to detach. Later, run `herdr` again on the same machine. If the original server is still up, reattaching to the same session brings you back to the same pane. [Herdr quick start](https://herdr.dev/tui/docs/quick-start/) · [Herdr session state](https://herdr.dev/tui/docs/session-state/)

If you run the suite over SSH, you can start Herdr in the remote shell, detach, then reconnect to that same host and run `herdr` again. The test runs on the machine hosting the Herdr session, which is where the fix checkout and the test dependencies need to be. [Herdr local and SSH workflows](https://herdr.dev/tui/docs/how-to-work/)

The condition is that the server stays up. A full stop and restart ends the original test process. Herdr can rebuild the pane layout and reopen shells in their saved directories. Optional screen history can replay recent output, which is handy for reading what was on the screen before the restart. Plan to run the suite again if the old server stopped before it finished. [Herdr snapshot restore](https://herdr.dev/tui/docs/session-state/#snapshot-restore)

## Run the same test in the fix worktree in Unstoppable Code

Start with a Code project backed by a Git repository. If you’re creating a fresh task for the parser fix, the **New worktree** selection gives it a separate checkout and branch. That matters if the original checkout already has local edits. A command run there could pass for reasons that have nothing to do with the patch. [Unstoppable Code task setup](https://unstoppable.ai/support/getting-started/start-your-first-task)

Open the fix worktree’s Code chat. In the composer, type `!` followed by the suite’s shell command, such as `!npm run test:integration` if that script exists in your repo. Select **Run terminal command**. The app starts a new terminal in the chat’s worktree and runs the command directly. If the suite fails, check the output in that worktree’s terminal panel. If the repo needs dependencies installed or a test database configured, set those up for the checkout before judging the failure. [Unstoppable Code composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer)

## Which one should you pick?

You can use a Git worktree in Herdr too. Herdr’s Git workspace menu can open an existing checkout with **Open worktree...** or create one with **New worktree**. [Herdr session state](https://herdr.dev/tui/docs/session-state/) · [Herdr worktree configuration](https://herdr.dev/tui/docs/configuration/#worktrees)

Pick Unstoppable Code if you switch between fixes inside the app and want to start each test from the chat where you’re working on that fix. [Unstoppable Code composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer)

## Frequently Asked Questions

**Does a Herdr test pause while I’m detached?** It can keep running while you’re detached as long as the original server stays up.

**Do I need to ask an agent to run a command in Unstoppable Code?** You can run it yourself. Type ! in a Code chat and select Run terminal command with your shell command entered.

## Related reading

- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)
- [Coding tools for running a repository’s test command](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)

## Sources

- Herdr TUI v0.9.5 (December 14, 2026) · [Official repository](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/README.md) · [Session state](https://herdr.dev/tui/docs/session-state/) · [Quick start](https://herdr.dev/tui/docs/quick-start/) · [Configuration](https://herdr.dev/tui/docs/configuration/#worktrees)
- Unstoppable Code (December 14, 2026) · [Desktop v1.31.0](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.31.0) · [Start a task](https://unstoppable.ai/support/getting-started/start-your-first-task) · [Use the composer](https://unstoppable.ai/support/agents-and-models/use-the-composer)
