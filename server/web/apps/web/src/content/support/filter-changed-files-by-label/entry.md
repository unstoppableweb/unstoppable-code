---
title: 'Filter changed files by label'
description: 'Hide categories such as tests and documentation in Changed files so you can review a smaller set of edits.'
date: 2026-12-02
updated: 2026-12-17
author: tommy-irish
category: planning-and-review
keywords:
  - filter changed files by label
  - hide test files during code review
  - hide documentation changes
  - show hidden changed files
  - filter agent changes by file type
  - review a subset of changed files
heroImage: /support/planning-and-review/filter-changed-files-by-label/hero.png
draft: false
---

Review your code changes in passes. If a change includes both code and documentation, use the filter in **Changed files** to hide the documentation while you read the code diffs and bring it back for a separate pass.

## Before you start

- **Desktop app only.** Open the [Unstoppable Code desktop app](/download).
- **Code projects only.** Changed files belong to a worktree.
- Open a worktree with changed files. A worktree is a separate copy of your repository on its own branch.

## Hide files by label

1. Open the worktree's **Activity** panel and find **Changed files**. In the card layout, look for **Changes**.
2. Select the filter icon labeled **Filter files by label** in the card header. The number beside each label is the number of changed files it matches, including files you've already hidden.
3. Clear the check beside a label such as **Documentation**. The list updates immediately. The menu stays open.
4. Close the menu.
5. Select a visible file to read its diff.

The filter applies to both **Uncommitted** and **Committed** files. If a label applies to files in both groups, clearing it updates both groups at once.

To bring files back, reopen **Filter files by label** and select the labels you cleared. If the list includes a row such as **2 more files…**, select it to reopen the same filter menu.

## If a file still appears or a label is missing

If the filter icon is missing, check that you opened the worktree with the edits you want to review. The icon appears when the card has changed files to filter.

A file can match more than one label. For example, a Markdown file in a tests folder can match both **Documentation** and **Tests**. It stays visible while either label is checked. Clear both to hide that file.

If a label is missing, check which files changed in this worktree. The menu only shows enabled labels that match at least one changed file, so **Tests** appears only when there's a matching file in the current worktree. Open **Settings** in the filter menu to check whether the label is enabled. Files with no matching enabled label appear under **Other**.

## Next steps

[Review changes with Changed files](/support/planning-and-review/review-changes-with-changed-files)
