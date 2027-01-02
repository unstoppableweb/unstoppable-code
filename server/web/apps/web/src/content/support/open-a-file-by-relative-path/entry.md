---
title: 'Open a file by relative path'
description: 'Press ⌘P (Ctrl+P on Windows and Linux) in Unstoppable Code and paste a repository-relative path to open the file in the selected worktree.'
date: 2026-12-30
author: mike-standing
category: projects-and-repos
keywords:
  - open a file by relative path
  - find a file in a Git worktree
  - open file from test output
  - Unstoppable Code Find file shortcut
  - search files by folder name
  - files with the same name
heroImage: /support/projects-and-repos/open-a-file-by-relative-path/hero.png
draft: false
---

Use **Find file** in Unstoppable Code to open a path from a test failure or a pull request review. Including the folder name helps you pick the right file when several folders contain an `index.ts`.

## Before you start

- **Desktop app only.** Open the [desktop app](/download) on the computer that holds your files.
- A worktree is a separate copy of your repository.

## Get the path from the test output

Suppose a test in your `store` repository fails. The error points here.

`/Users/sam/store/src/cart/index.ts:42:7`

Copy just `src/cart/index.ts`. Leave out the repository root and the line and column numbers. For a file in the root folder, copy only the filename.

Here, `store` is the repository root. The file sits two folders below it.

Use forward slashes and omit any leading `./`, as in `src/cart/index.ts`.

## Open the file

1. Select the worktree for the branch you're checking in the project sidebar.
2. Press ⌘P (Ctrl+P on Windows and Linux).
3. Paste the relative path into **Search files**.
4. Use the up or down arrow key to highlight the result with the matching path. Check the repository name on the right if your project has several repositories.
5. Press Enter. The file opens in a file tab.

## If you can't find the file

If you see **No matching files**, try a shorter part of the path. For example, search for `cart/index.ts` if you're unsure which folder contains `cart`. Check the first results. **Find file** lists paths that contain the exact sequence of letters ahead of those with gaps between the letters.

Still missing? Check which branch the test ran on. Press Esc to close the search. In the sidebar, select the worktree for that branch and try the same path again.

A file on disk can be missing from search if your indexing settings exclude it or if its repository reaches its share of the 100,000 files the worktree can index.

## Next steps

- [Copy a worktree file path](/support/projects-and-repos/copy-a-worktree-file-path)
- [Find a keyboard shortcut](/support/getting-started/find-a-keyboard-shortcut)
