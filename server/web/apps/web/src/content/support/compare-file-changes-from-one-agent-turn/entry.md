---
title: 'Compare file changes from one agent turn'
description: 'Open a file diff from an agent reply and switch between what changed during that turn and what has changed across the branch.'
date: 2026-12-01
author: tommy-irish
category: planning-and-review
keywords:
  - compare file changes from an agent reply
  - view diff for one chat turn
  - turn changes vs all changes
  - see what an AI agent changed in a file
  - compare a turn diff with a branch diff
  - split and unified file diff
heroImage: /support/planning-and-review/compare-file-changes-from-one-agent-turn/hero.png
draft: false
---

Open a file's diff from an agent reply to see how the file changed during that turn, from before the agent started working on your request to the end of that turn. Use this when you ask for a follow-up edit and want to see what changed in the same file.

## Before you start

- **Desktop app only.** Use the [Unstoppable Code desktop app](/download) on the computer running the chat.
- **Code projects only.** Open a chat where the agent has finished a turn that changed a file in your repository.

## Compare the two diffs

1. Find the file summary below the reply you want to check. If the summary has a heading such as **Edited 2 files**, select the heading to expand the list.
2. Select the file by name. You can also select **View changes** to open the first changed file in the summary.
3. Check that **Turn changes** is selected. The diff opens in this view when the app has saved the before and after versions for that turn.
4. Select **All changes** in the diff toolbar to see the file's current branch diff, including any uncommitted edits to the file. If the agent edited the file again in a later turn, that edit can appear here.
5. Select **Turn changes** to return to the saved comparison.
6. For a text file, choose **Split** to read the before and after versions side by side or **Unified** to read the edits together in one view.

## If Turn changes is missing

Go back to the reply and open the file from its summary. If the app has no saved comparison for that turn, you can still review the file’s current branch diff.

## Next steps

[Review changes with Changed files](/support/planning-and-review/review-changes-with-changed-files)
