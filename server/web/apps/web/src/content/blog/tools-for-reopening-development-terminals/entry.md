---
title: 'Seven tools for reopening a development terminal setup'
seoTitle: '7 Tools for Reopening Development Terminals'
description: 'Compare terminal presets, startup layouts, and repository tasks for reopening your dev server and test watcher.'
date: '2026-11-30'
author: 'aaron-quirk'
tags: ['tool-comparisons', 'developer-tools', 'ai-agents']
keywords:
  ['development terminal setup', 'terminal presets', 'reopen terminal layouts']
heroImage: '/blog/tools-for-reopening-development-terminals/cover.webp'
draft: false
---

**Choose Unstoppable Code when you want reusable terminal commands inside the task you’re working on.** Save the API server and test watcher as separate presets and start whichever one you need. A saved layout in Warp or Zellij is the better fit when your ordinary morning routine always starts both processes in the same arrangement.

Start with a working checkout where `npm run dev` starts the API and `npm run test:watch` runs its tests, since a saved terminal setup still depends on those commands working in that directory. Give each process its own terminal so you can restart the watcher without interrupting the server, and confirm that both prompts open in the worktree you plan to use.

- **Unstoppable Code.** In a desktop build with presets, open **Settings → Terminal → Add preset**. Save each command with its shell. Start either preset from the task’s terminal menu, or launch both in two steps. [Create a terminal preset](/support/projects-and-repos/create-a-terminal-preset)
- **Warp.** Create a Tab Config with two panes, each with its working directory and startup command. Select the saved layout from the new-tab menu to open both together. Use a directory parameter if the worktree changes. [Warp Tab Config](https://docs.warp.dev/terminal/windows/tab-configs/)
- **cmux.** On macOS, define a workspace command in the project’s `.cmux/cmux.json`. Set the working directory and add the two commands as terminal surfaces. Launch it from the Command Palette. This also fits a workspace that needs room for a browser pane. [cmux custom commands](https://cmux.com/docs/custom-commands)
- **Zed.** Put both commands in `.zed/tasks.json` with `$ZED_WORKTREE_ROOT` as the working directory. Run the tasks separately from the editor. This fits teams that want the commands committed alongside the code. [Zed tasks](https://zed.dev/docs/tasks)
- **Workmux.** Define the two commands under `panes` in `.workmux.yaml`. `workmux add` starts them as part of creating a new worktree. Choose it when you want branch creation and terminal setup together. [Workmux configuration](https://workmux.dev/guide/configuration/) · [Workmux quick start](https://workmux.dev/guide/quick-start/)
- **Zellij.** Put both command panes in a checked-in KDL layout and start it with `zellij --layout ./dev.kdl` from the checkout root. A teammate can launch the same two-pane setup with one command. [Zellij layouts](https://zellij.dev/documentation/layouts.html) · [KDL layout fields](https://zellij.dev/documentation/creating-a-layout.html)
- **WezTerm.** A dedicated Lua config can use `gui-startup` to open and split the two commands. Choose this if you need to program the startup behavior. Make sure the GUI launch environment can find Node and npm. [WezTerm GUI startup](https://wezterm.org/config/lua/gui-events/gui-startup.html) · [Pane split reference](https://wezterm.org/config/lua/pane/split.html) · [Launch commands](https://wezterm.org/config/launch.html)
