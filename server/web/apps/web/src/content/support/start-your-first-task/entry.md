---
title: 'Start your first task'
description: 'Describe the work, let an agent do it in its own worktree, review the changes, open a pull request, then archive or delete the worktree.'
date: 2026-10-19
updated: 2026-12-28
author: drew-steadman
category: getting-started
keywords:
  - create a worktree
  - start a new task
  - plan mode
  - open a pull request
  - delete a worktree
  - restore a deleted worktree
heroImage: /support/getting-started/start-your-first-task/hero.png
draft: false
---

A task is a piece of work you hand to an agent, such as a bug fix or a new feature. In a Code project, each task runs in its own worktree: a separate copy of your repository on its own branch, so its changes stay apart from your other work. You can start another task while the first one runs.

## Before you start

- **Code projects only.** In Work in Unstoppable Code, a task runs as a chat without a worktree.
- Install the desktop app. See [Install the desktop app](/support/getting-started/install-the-app).
- Connect a model for the agent to run on. See [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model).
- Add a Code project. See [Start your first project](/support/getting-started/start-your-first-project).

## Describe the task

1. Select **New task** at the top of the sidebar, or press ⌘N (Ctrl+N on Windows and Linux).
2. Choose your project in the project picker above the message box. **New worktree** beside it means the task gets a fresh worktree.
3. Describe what you want done in plain words, such as "Add a CSV export button to the reports page."
4. Optional: the task starts as a chat with the agent. To change how it runs, select **+** and choose an option:
   - **Plan mode** has the agent write a plan first. Read it, then select **Yes, implement this plan** before the agent changes any code.
   - **Workflow** runs the task through a workflow, a saved series of steps, instead of a chat. When you send, choose the workflow to run.

   ![The New task composer for the acme-web project, with New worktree and the main branch selected and a task typed in the message box. The + menu is open, listing Files and folders, Plugins, and Schedule message, then Plan mode and Workflow](/support/getting-started/start-your-first-task/new-task-composer-menu.png)

5. Select **Send**.

## Follow the work

The app creates the worktree and names its branch from your description, so you don't have to. The worktree appears under your project in the sidebar. The agent works in the chat, and you can follow each step there.

To change how branch names are made, open **Settings**, select **Git**, and edit **Branch names** under **Writing instructions**.

## Review and follow up

1. In the **Activity** panel on the right, **Changed files** lists each file the agent changed. Select a file to see its diff.
2. To ask for more changes, send a follow-up message in the same chat.

## Open a pull request

When you're happy with the changes, select **Create PR** at the top of the worktree. If the changes are not committed or pushed yet, the app does that first.

## Archive or delete the worktree

When you're done, open the worktree's menu in the sidebar and choose one:

- **Archive** removes the worktree from disk and keeps its chats until you delete the archive.
- **Delete** removes the worktree and its chat from the sidebar. When the app can save a copy, you can restore it for the number of days the confirmation shows.

Archive asks you to confirm first. Delete asks too when the worktree still has changes.

When a pull request merges, the app can delete the worktree for you. **Delete on merge** is on by default for worktrees with one repository. It waits until the worktree is idle, and you can restore the worktree for a limited time. It keeps the worktree if you changed files or added commits after the merged version, or if a repeating schedule runs in that worktree. Files that git ignores, such as `.env.local`, don't count as changes, and a restored worktree may not have them. Copy any you need somewhere else first. To turn it off, open **Settings**, select **Git**, and turn off **Delete on merge**.

To bring a worktree back, select **Archived and deleted** under your project in the sidebar, open the worktree, and select **Restore**.

## Next steps

- [Feature guide](/support/getting-started/feature-guide), to see what else the app can do.
- [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode), to control what the agent may do without asking.
- [Glossary](/support/getting-started/glossary), for the terms used here.
