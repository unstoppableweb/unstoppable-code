---
title: 'Unstoppable Code vs Agent of Empires (2026): Setting Up a New Mac for Your First Edit'
seoTitle: 'Unstoppable Code vs Agent of Empires: Mac Setup (2026)'
description: 'Unstoppable Code vs Agent of Empires on a new Mac. See how to connect Codex and give a date formatter edit its own Git branch and working directory.'
date: 2026-12-16
updated: 2026-12-16
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires mac setup',
    'install agent of empires with homebrew',
    'unstoppable code first task',
    'git worktree for codex',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-setup-install/cover.webp
draft: false
---

**Pick Agent of Empires if you want to [name the branch from Terminal](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/guides/worktrees.md). Pick Unstoppable Code if you want to [connect Codex during desktop setup](https://unstoppable.ai/support/getting-started/install-the-app) and have the app [create a branch from your task description](https://unstoppable.ai/support/getting-started/start-your-first-task).**

## The Short Answer

| What you need                   | Agent of Empires                                                                                                                                                                                                 | Unstoppable Code                                                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Install on a Mac                | Get tmux 3.4 or newer and run [`brew install aoe`](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/installation.md).                                     | Download the [desktop build for your Mac](https://unstoppable.ai/support/getting-started/install-the-app). The app checks for Git.  |
| Set up an agent                 | Install your coding agent separately. Run [`aoe agents`](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/src/cli/agents.rs) to see which tools are installed. | Select **Connect** for Codex and [sign in](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model). |
| Give the edit its own directory | [Name the branch with `-w`](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/guides/worktrees.md) when creating the session.                              | Look for [**New worktree**](https://unstoppable.ai/support/getting-started/start-your-first-task) in **New task**.                  |

## Which date needs changing?

You’ve just copied the `billing-web` Git repository to your new Mac. An invoice shows a due date of `03/04/2026`. Does the customer have until March 4 or April 3 to pay?

The server sends `2026-03-04`. That’s March 4. I’d show `Mar 4, 2026` on the invoice and keep the existing date format in the download because someone may rely on it when importing the file into a spreadsheet. The download stores values separated by commas, a format called CSV.

I want to keep the original folder on `main`, the project’s main branch, so I can compare the current invoice with the new one. A Git worktree gives the coding agent a separate folder where it can edit files on its own branch.

## Set up Agent of Empires on macOS

Agent of Empires uses tmux to keep terminal sessions running. Open Terminal and check the version with `tmux -V`. If tmux is missing and you use Homebrew, the Mac package manager, run `brew install tmux`. Aim for version 3.4 or newer. [Installation guide](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/installation.md)

Run `brew install aoe`. Then run [`aoe agents`](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/src/cli/agents.rs) to list supported agents and see which ones are missing. Install your preferred agent and sign in separately if needed.

For the invoice edit, I’d [name the worktree branch](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/guides/worktrees.md) in Terminal. With [OpenCode installed](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/src/cli/add.rs#L643-L711), run this from `billing-web`.

```sh
aoe add ./ -c opencode --terminal-view -w fix/invoice-due-date -b --launch
```

The path `./` means the current folder. `-c opencode` tells Agent of Empires which program to run and `--terminal-view` selects the terminal view. The `-w` option names the branch and `-b` creates it. Already have that branch? Omit `-b`. The [`--launch` option](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/cli/reference.md) starts the session immediately.

## Start the same edit in Unstoppable Code

Open **About This Mac** from the Apple menu if you’re unsure which [desktop build](https://unstoppable.ai/support/getting-started/install-the-app) to download. Pick Apple Silicon or Intel based on the processor listed there.

Open the app and accept the terms. The app checks for Git. You can select **Connect** for Codex and [sign in](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) during setup or skip this step and sign in later under **Providers** in **Settings**.

Select **Add project**, then **Existing folder**. Choose the `billing-web` folder that contains the Git repository to [add it as a Code project](https://unstoppable.ai/support/getting-started/start-your-first-project).

Select **New task** in the sidebar. Choose `billing-web` above the message box and check that **New worktree** is selected.

![Unstoppable Code task composer showing New worktree above the prompt](/blog/unstoppable-code-vs-agent-of-empires-setup-install/task.webp)

## What to ask the agent

I’d give either agent the same instructions.

> Change `formatDueDate` in `src/invoices/formatDueDate.ts` so the invoice page displays `2026-03-04` as `Mar 4, 2026`. Keep the CSV date format unchanged. Add a test for March 4.

In Unstoppable Code, select **Send**. The app [names the branch from the description](https://unstoppable.ai/support/getting-started/start-your-first-task) and the new worktree appears under `billing-web` in the sidebar.

## How to check the edit

Open the same invoice in both versions. Check the download too. Only the edited page should show `Mar 4, 2026`. Before you open the two CSV files in a spreadsheet, compare the due dates in a text editor so the spreadsheet’s own date formatting can’t hide a change. They should match exactly.

In Agent of Empires, press [`D`](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/guides/diff-view.md#L3-L25) to see what changed on the branch. In Unstoppable Code, open **Activity**. Choose [**Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) and select a file to review the edits.

## Which one should you pick?

If the team has already assigned a branch name for the invoice change, I’d use Agent of Empires and supply that name up front. For a teammate starting with just the repository and a Codex login, I’d use Unstoppable Code and let the task create the branch.

## Frequently Asked Questions

**Do I need Docker for an Agent of Empires worktree?** No. You can use Docker to isolate the agent’s running programs from the rest of your Mac.

**Can I start an Unstoppable Code task without cloning the repository first?** Yes. Under Add project, choose Clone repository. Enter the repository address in Repository URL. Check the download location and select Clone and add.

## Related reading

- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Best Git worktree tools for AI coding in 2026](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)

## Sources

- Agent of Empires, December 16, 2026 · [Installation](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/installation.md) · [Agent detection](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/src/cli/agents.rs)
- Agent of Empires, December 16, 2026 · [Quick start](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/quick-start.md) · [Worktrees](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/guides/worktrees.md) · [Command reference](https://github.com/agent-of-empires/agent-of-empires/blob/fd5795c600c877d8aa1ea57c86ab7c8636f722cf/docs/cli/reference.md)
