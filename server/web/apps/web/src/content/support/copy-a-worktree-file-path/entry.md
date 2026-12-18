---
title: 'Copy a worktree file path'
description: 'Copy a relative file path from File explorer in Unstoppable Code and paste it into a chat, issue, or review.'
date: 2026-12-13
author: mike-standing
category: projects-and-repos
keywords:
  - copy relative path from file explorer
  - copy a git file path to clipboard
  - get a path from the repository root
  - share a source file path in a review
  - find the path to a worktree file
heroImage: /support/projects-and-repos/copy-a-worktree-file-path/hero.png
draft: false
---

Copy a file's relative path to tell someone where to find it in the repository. A worktree is a separate copy of your repository on its own branch.

## Before you start

- **Desktop app only.** Use the [Unstoppable Code desktop app](/download).
- **Code projects only.** Open a local worktree for the steps below.
- To add a repository, see [Start your first project](/support/getting-started/start-your-first-project).

## Copy the relative path

1. Select the worktree for your task in the project sidebar.
2. Open **File explorer**. If the tab is missing, select **File explorer** from the **+** menu on the tab strip.
3. Find the file under its repository. Expand folders as needed. You can also select **Search files** and enter part of the filename.
4. Right-click the file row to open its menu.
5. Select **Copy relative path**. The app puts the path on the clipboard as text.
6. Paste the path where you need it, such as in a chat message or a pull request review.

## Use the path you copied

The copied path is relative to the repository root in the selected worktree. For example, if you select `format.ts` under the `src` folder, you can paste `src/format.ts` into a review so a teammate can find the file in their own copy. A file at the top of the repository has a path like `README.md`.

The same menu offers **Copy path** for a local file. That gives you the full path on your computer.

In a project with several repositories, include the repository name alongside the pasted path.

## If you can't find the file or paste the path

- Clear any search. Confirm you selected the right worktree. For a file you recently moved or renamed, select **Refresh files**. Look in its new folder or search for its new name.
- If pasting inserts something other than the file path, select **Copy relative path** again. Paste into a text field to check the result.
