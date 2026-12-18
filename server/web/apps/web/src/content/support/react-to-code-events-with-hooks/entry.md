---
title: 'React to code events with hooks'
description: 'Run a command, start a chat, or run a workflow when a pull request gets a review, a check fails, or a commit fails its pre-commit check.'
date: 2026-12-17
author: drew-steadman
category: workflows
keywords:
  - hooks
  - run an agent when a check fails
  - pull request review hook
  - pre-commit failure
  - pause hooks
heroImage: /support/workflows/react-to-code-events-with-hooks/hero.png
draft: false
---

A hook runs an action when something happens to a pull request or worktree, such as a failed check or a new review. Use one to have an agent fix a failing check, answer review comments, or run a workflow after a pull request merges.

## Before you start

- **Desktop app only.** Hooks run in the desktop app on your computer, so keep it open.
- **Code projects only.** Hooks react to events in worktrees and their pull requests. A worktree is a separate copy of your repository on its own branch.
- Pull request events need a pull request that the app shows for the worktree.

## Events you can react to

- **Pre-commit Failure**, when a commit fails its pre-commit check.
- **PR Created**, **PR Merged**, and **PR Closed**.
- **PR Comments Updated**, **New PR Review Submitted**, **New PR Review With Inline Comments**, and **PR Labels Updated**.
- **PR Check Failed**, **PR Check Passed**, **All PR Checks Passed**, **PR Checks Finished**, and **PR Checks Finished With Failures**.
- **PR Merge Conflicts Detected**, **PR Entered Merge Queue**, and **PR Removed From Merge Queue**.

## Add a hook

1. Open the project's menu in the sidebar and choose **Project settings**.
2. Select **Scripts and hooks** (**Hooks** in a project with more than one repository).
3. Choose where to keep the hook. **Local override** keeps it on this computer. **Source controlled** keeps it in the repository, so everyone who works on it gets the hook.
4. Under **Hooks**, select **Add hook**. To change an event that already has a hook, select **Edit** beside it.
5. Choose the **Trigger**, which is the event, and the **Action type**:
   - **command** runs a shell command in the worktree.
   - **chat** starts a chat in the worktree with the prompt you write. Pick its model here too. An optional **If command** runs first and can stop the chat from starting.
   - **workflow** runs a saved workflow. Pick it under **Workflow** and fill in its **Inputs**.
6. Select **Add action**. You can add more than one action to an event.
7. For a **Local override**, select **Save local**. For **Source controlled**, select **Add to worktree** (or **Add to new worktree**), then commit the change like any other.

By default, a hook's chat waits while another chat runs in the worktree, and its workflow waits while any other workflow runs in the app. To start right away instead, turn on **Allow chat concurrency** or **Allow workflow concurrency**. **Auto-archive when finished** archives a hook's chat when it ends.

## Pause or run hooks in a worktree

Each task's **Activity** panel has a **Hooks** section that lists the hooks for that worktree:

- **Pause all hooks** stops them in this worktree. **Resume all hooks** turns them back on. You can also pause one hook at a time.
- **Run** starts a hook now. A pull request hook needs an open pull request; without one, the app shows "Manual run requires an active PR".

By default, a hook's workflow doesn't fail when other workflows are running. It waits in line and starts when they finish. With **Allow workflow concurrency** on, it starts right away, so if the app is already at its workflow limit, it fails to start. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

## Next steps

- [Continue a chat when something finishes](/support/workflows/get-notified-with-watchers)
- [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks), for events that come from outside the app
- [What are workflows?](/support/workflows/what-are-workflows)
