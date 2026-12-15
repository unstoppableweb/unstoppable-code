---
title: 'Rename a worktree branch'
description: 'Rename the local Git branch for a worktree in Unstoppable Code, including one or all branches in a multi-repo project.'
date: 2026-12-13
author: michael-campagnolo
category: projects-and-repos
keywords:
  - rename a worktree branch
  - rename a local git branch
  - change a worktree branch name
  - rename a pushed branch locally
  - rename branches in a multi-repo project
  - unstoppable code branch info
heroImage: /support/projects-and-repos/rename-a-worktree-branch/hero.png
draft: false
---

Rename a worktree's local Git branch when you need a name that describes the task or follows your team's naming rules. A worktree is a separate checkout of your repository where you can work on a branch in its own folder.

## Before you start

- **Desktop app only.** Use the computer where you have the worktree checked out.
- **Code projects only.** Open a worktree you can edit with a Git branch checked out.
- Choose a valid Git branch name that's available in the repository, such as `fix/export-timeout`.
- To create a worktree, [start a Code task](/support/getting-started/start-your-first-task).

## Rename one branch

1. Select your worktree.
2. Select the branch control at the top of the worktree. It shows the current branch name, **New branch**, or **Multiple branches**.
3. Choose **Branch info**. This opens a dialog titled **Branch info** for a single repository or **Repo branches** for several repositories.
4. In **Details**, select the pencil beside the branch name. Its label is **Rename branch** for a single repository. In **Repo branches**, select the pencil on the repository's row.
5. Enter the new name.
6. Choose **Save**. If the app warns that the branch has already been pushed, select **Rename anyway** to change the local name or **Cancel** to keep the current name.

A pushed branch keeps its old name on the remote, and any pull requests for that remote branch still point to it.

## Use the same branch name across repositories

1. Open **Repo branches** through the **Branch info** menu option, then select **Rename all branches**, the pencil in the dialog header.
2. Enter a shared branch name.
3. Select **Rename all**.
4. If you see a warning about pushed branches, choose **Rename all anyway**.

## If the rename fails

- Try another name when Git rejects it or says it's already in use. For example, if `fix` is already a branch, use `fix-export-timeout` instead of `fix/export-timeout`.
- Wait for setup to finish when you see **Setting up worktree**, then try again.
- When **Rename all** reports an error for a repository, check the branch names shown in **Repo branches**. Other repositories may have already been renamed.
