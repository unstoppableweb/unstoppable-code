---
title: 'Unstoppable Code vs CloudCLI (2027): Separate a Fix From Unrelated Edits'
seoTitle: 'Unstoppable Code vs CloudCLI (2027): Commit a Fix'
description: 'Unstoppable Code vs CloudCLI for Git review. Inspect a retry fix, check its test and commit both files while keeping your notes out of the commit.'
date: 2027-01-01
updated: 2027-01-01
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs CloudCLI
  - review AI agent changes
  - stage selected files in Git
  - commit only specific files
  - review a Git diff before committing
heroImage: /blog/unstoppable-code-vs-cloudcli-git-review/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) to send an agent feedback on specific lines. Pick [CloudCLI](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L125-L174) to stage and commit selected files from the Git panel.**

## The Short Answer

| Task                              | Unstoppable Code                                            | CloudCLI                                                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inspect a changed file            | Select it under **Activity → Changed files → Uncommitted**. | [Expand the diff](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/FileChangeItem.tsx#L46-L78) with the arrow beside the filename. |
| Check a follow-up edit            | Open **Turn changes** from the agent's reply.               | [Collapse and reopen the diff](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L103-L123) to fetch it again.      |
| Keep your notes out of the commit | Leave the notes unstaged when you stage the fix with Git.   | [Clear the checkbox](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L125-L143) if the notes are staged.          |

## Check the retry count before you commit

Suppose an agent changed the retry loop in `src/retry.ts` and its test in `test/retry.test.ts` while you were using `notes.md` to track a separate issue in the same checkout. You want to commit only the loop and its test.

The limit is three attempts total. Three retries after the initial request would make four.

Start with the test. When every attempt fails, the assertion should count three calls to the request function. Now check the loop. With a counter that starts at zero and `maxAttempts` set to three, the condition `attempt <= maxAttempts` lets the loop run for every value from zero through three.

## Ask the agent to correct the loop in Unstoppable Code

In the desktop app, open the agent's worktree, the working copy of the repository where the agent edited the files. Under **Activity → Changed files → Uncommitted**, select `src/retry.ts`. Find the counter with ⌘F on Mac or Ctrl+F on Windows.

1. Select the condition in the diff and choose **Comment**.
2. Ask the agent to use `attempt < maxAttempts` so the initial request counts toward the limit. Select **Add comment**.
3. In `test/retry.test.ts`, add a comment on the assertion if it counts only retries, asking the agent to include the initial request in the count.
4. Open the comments drawer and submit the drafts marked **Not sent**. With both drafts, choose **Submit 2 comments**.

The comments go to the worktree chat. Once the agent finishes, expand the file summary (for example, **Edited 2 files**) if shown. Select `src/retry.ts`.

Use [Turn changes](https://unstoppable.ai/support/planning-and-review/compare-file-changes-from-one-agent-turn) to compare the correction with the version you just reviewed. If you edited the same function earlier, switch to **All changes** to see how the correction fits into the current branch diff.

Run the retry test. Before staging the two files, open a terminal in the same checkout and run `git diff --cached --name-only` to see whether your debugging notes are already staged. If so, unstage them with `git restore --staged -- notes.md`.

Stage both files and review the staged diff.

```sh
git add -- src/retry.ts test/retry.test.ts && git diff --cached
```

When the diff contains only the fix and its test, run `git commit -m "Limit requests to three attempts"`.

## Stage the two files in CloudCLI

Open **Git → Changes**. Use the [arrow beside each filename](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/FileChangeItem.tsx#L49-L78) to inspect the test and the loop. Clicking the filename opens the file.

In your editor, change the loop condition to `attempt < maxAttempts` and update the assertion if it leaves the initial request out of the total count of three. Run the test, then collapse and reopen both diffs to verify the correction.

Check [**Staged**](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/i18n/locales/en/git.json#L110). CloudCLI [reads the Git index](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L77-L91), so a command you ran earlier may have put `notes.md` there. Clear its checkbox to [unstage it and keep your edits](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/server/modules/git/git.routes.ts#L684-L711).

Select `src/retry.ts` and `test/retry.test.ts`. Each [checkbox updates Git](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L125-L143), so wait for the list to refresh before checking that only those two paths appear under **Staged**.

Collapse the open diffs. On desktop, this [brings back the commit box](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L181-L190). On mobile, tap [**Commit 2 files**](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/CommitComposer.tsx#L40-L94) to expand it.

Enter `Limit requests to three attempts` and check that the [selected file count](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/CommitComposer.tsx#L107-L132) is two. Choose **Commit** and confirm.

Afterward, verify the two paths with `git show --name-only --format= HEAD`. Your modified `notes.md` should still appear in `git status --short`.

## Which one should you pick?

**Choose Unstoppable Code** if you often ask an agent for another pass. You can return to the reply that changed the loop and review that turn even after later edits.

**Choose CloudCLI** when you've finished reviewing and want to [stage and commit whole files](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/git-panel/changes/ChangesView.tsx#L169-L190) in one panel. Review any late edits before committing because CloudCLI [runs `git add` again on each selected path](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/server/modules/git/git.routes.ts#L642-L649).

## Frequently Asked Questions

**Can I keep some edits in retry.ts out of the commit?** Yes. Use git add -p -- src/retry.ts to stage individual portions. Commit from the terminal. CloudCLI's commit handler stages the whole selected file again.

**Why can't I see Turn changes in Unstoppable Code?** Open the file from the completed reply's summary. If the app didn't save a comparison for that turn, you can still read the current branch diff.

**Should I discard notes.md to leave it out?** No. Discarding uncommitted changes in Unstoppable Code removes your edits. Leave unstaged notes alone.

## Sources

- CloudCLI labels for staged files and the mobile commit button, January 1, 2027.
- CloudCLI filename and diff arrow controls, January 1, 2027.
- How CloudCLI refreshes diffs and tracks staged files, January 1, 2027.
- CloudCLI commit form and confirmation, January 1, 2027.
- CloudCLI Git handlers for unstaging and restaging selected paths before commit, January 1, 2027.
