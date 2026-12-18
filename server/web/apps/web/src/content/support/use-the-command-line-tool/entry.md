---
title: 'Use the command-line tool'
description: 'Add the unstoppable-code command to your PATH from Settings, then list projects and worktrees and run workflows from a terminal or script.'
date: 2026-12-17
author: drew-steadman
category: remote-and-teams
keywords:
  - unstoppable-code command
  - command line interface
  - add to PATH
  - headless cli
  - couldn't find a running unstoppable code
heroImage: /support/remote-and-teams/use-the-command-line-tool/hero.png
draft: false
---

The desktop app comes with `unstoppable-code`, a command-line tool for terminals and scripts. It works with the projects, worktrees, and workflows that the app keeps on the same computer.

## Before you start

- **Desktop app only.** The command-line tool is installed with the desktop app and works on the computer where the app is installed. See [Install the desktop app](/support/getting-started/install-the-app).

## Add the command to your PATH

1. Open **Settings** and go to **Advanced**.
2. Under **System**, find **Shell integration**. On Windows, the row is **Command-line integration**.
3. Select the button for your system:
   - On macOS, select **Add to PATH**. It installs the command in `/usr/local/bin`, and macOS may ask for your administrator password.
   - On Windows, select **Add to user PATH**. Restart any open terminals to use it.
   - On Linux, select **Install CLI**. If your shell can't find the command afterward, add its launcher folder to your PATH.
4. Open a new terminal and run `unstoppable-code --version` to check that it works.

After the app updates, the row may say the installed command is outdated. Select **Update CLI** to match it to the app. To take the command off your PATH, select **Remove from PATH** (**Remove from user PATH** on Windows, **Remove CLI** on Linux).

## Run commands

Run `unstoppable-code --help` to list the commands. Add `--help` after any command to see its options, for example `unstoppable-code workspace --help`.

| Command                                                  | What it does                             |
| -------------------------------------------------------- | ---------------------------------------- |
| `unstoppable-code workspace list`                        | Lists your projects with their IDs       |
| `unstoppable-code workspace get <project-id>`            | Shows one project                        |
| `unstoppable-code workspace worktrees <project-id> list` | Lists a project's worktrees              |
| `unstoppable-code pipelines list`                        | Lists your saved workflows               |
| `unstoppable-code pipelines validate <file>`             | Checks a workflow file for errors        |
| `unstoppable-code pipelines executions run <file>`       | Starts a workflow run                    |
| `unstoppable-code pipelines executions list`             | Lists workflow runs                      |
| `unstoppable-code pipelines executions cancel <run-id>`  | Cancels a paused or running workflow run |

Some commands, such as the worktree list, accept `--json` for output that scripts can read. A worktree is a separate copy of a repository on its own branch, so one task's changes stay apart from another's.

To start runs from scripts, other tools, or a schedule outside the app, see [Run workflows from outside the app](/support/workflows/run-workflows-from-outside-the-app). Some workflow steps need the desktop app itself.

## If a command can't find the app

Most commands work whether or not the app is open. If a command stops with "Couldn't find a running Unstoppable Code. Open Unstoppable Code, then try again.", open the desktop app and run the command again.

## Next steps

- [Run workflows from outside the app](/support/workflows/run-workflows-from-outside-the-app)
- [What are workflows?](/support/workflows/what-are-workflows)
