---
title: 'Stack child branches under their parent'
description: 'Nest a worktree under the one its branch came from with Stack child branches in Settings > Git. Turn it off to see every worktree in a flat sidebar list.'
date: 2026-12-12
updated: 2026-12-17
author: mike-standing
category: projects-and-repos
keywords:
  - stack child branches
  - nested worktrees
  - stacked branches sidebar
  - flatten worktree list
  - group worktrees by parent
  - unstack worktree
heroImage: /support/projects-and-repos/stack-child-branches/hero.png
draft: false
---

Stacking groups related worktrees in the sidebar. A worktree is a separate copy of your repository on its own branch. When you build one change on top of another, such as a follow-up branch made from a feature branch, stacking nests the follow-up under the feature so you can see which work depends on which.

## Before you start

- **Desktop app only.** The setting is saved per computer.
- **Code projects only.** Work projects don't use worktrees.
- Open a project with more than one worktree.
- The setting applies to every project you open.

## Turn stacking on or off

1. Open **Settings** and select **Git**.
2. Scroll to the **Repositories and branches** section.
3. **Stack child branches** is on by default, which nests children under their parent. Prefer a flat list? Turn it off.

## When a worktree counts as a child

A worktree is a child when its base branch is another worktree's branch, and that parent branch is not the repository's default branch. For example, if you create `feature-b` from `feature-a` while `feature-a` is open in its own worktree, `feature-b` nests under `feature-a`. Worktrees on your default branch, such as `main`, are never treated as parents, so anything based on `main` stays at the top level.

Stacks are one level deep. If you create another branch from the child, its worktree appears alongside that child in the sidebar because both branches belong to the same top parent.

## Change stacking for one worktree

The global toggle sets the default for every worktree. To override it for one worktree, right-click that worktree in the sidebar.

- To pull a child out of a stack, select **Unstack from base**.
- On a parent worktree, select **Unstack children**. Select **Stack children** on the same worktree to put them back.
- For a top-level worktree with an eligible parent, select **Stack on base** to tuck it under that parent.

Per-worktree choices stick even when you flip the global toggle. A worktree you unstacked stays unstacked until you change it again from the same menu.

## Next steps

- [Clone organization projects over SSH](/support/projects-and-repos/clone-organization-projects-over-ssh)
- [Start your first project](/support/getting-started/start-your-first-project)
