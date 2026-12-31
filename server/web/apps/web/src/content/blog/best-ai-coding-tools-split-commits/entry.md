---
title: 'Best AI Coding Tools for Splitting a Patch Into Two Commits (2026)'
seoTitle: 'Best AI Coding Tools to Split a Patch Into Commits (2026)'
description: 'Compare Diri, Zed, Atlas and Waku for splitting an agent’s patch. See what each tool shows before you put two changes into separate commits.'
date: 2026-12-29
updated: 2026-12-29
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'best AI coding tools',
    'split changes into two commits',
    'review agent diffs',
    'stage individual hunks',
  ]
heroImage: /blog/best-ai-coding-tools-split-commits/cover.webp
draft: false
---

**For two edits in separate hunks of one file, review the diff locally in Diri and stage one hunk with `git add -p`. If you’ve already staged the first fix in Waku’s desktop app, turn off Include unstaged changes before you commit.**

## The Short Answer

| Tool                                                                         | Best for                                        | Deciding feature                                                      | Link                                                                                                                   |
| ---------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [Diri](/blog/categories/tool-comparisons/article/unstoppable-code-vs-diri)   | Reviewing a local patch on a Mac                | Inline comments for the agent’s next prompt                           | [Sessions](https://github.com/cristicretu/diri/blob/4f6d8f2a249286afec47a310db33a5cca9c807f7/website/docs/sessions.md) |
| [Zed](/blog/categories/tool-comparisons/article/unstoppable-code-vs-zed)     | Deciding which edits to keep across files       | Review individual edits together before staging                       | [Agent Panel](https://zed.dev/docs/ai/agent-panel)                                                                     |
| [Atlas](/blog/categories/tool-comparisons/article/unstoppable-code-vs-atlas) | Separating changes that fall in different files | File diffs and a commit graph in the editor                           | [Git tools](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md)                 |
| [Waku](/blog/categories/tool-comparisons/article/unstoppable-code-vs-waku)   | Checking a split you’ve already staged          | Separate staged and unstaged views plus a switch in the commit dialog | [Commit dialog](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/commit_dialog.rs) |

Your photo gallery has a bug. When you set the page size to 20 and upload exactly 40 photos, the gallery offers a third page. Click Next and you get a blank screen.

You ask a coding agent to fix the page count. While it’s in there, it changes the Next button to an arrow. You like the arrow. You’d still like to be able to ship the fix today while a designer looks at the button.

Here’s the part of the diff you want in the first commit.

```diff
- const pages = Math.floor(total / pageSize) + 1
+ const pages = Math.ceil(total / pageSize)
```

Farther down in the same file, you find the second edit.

```diff
- <button onClick={next}>Next</button>
+ <button onClick={next} aria-label="Next">→</button>
```

There’s a test file too. The agent added a check that page two has no Next button when there are 40 photos. It also updated a snapshot, a saved copy of the button markup that the test suite compares against the rendered page.

Which commit gets the snapshot? That’s where I’d start the review.

## Review the patch in Diri and stage one hunk with Git

On a Mac, open the gallery in a local Git checkout so you can review the diff in the Changes pane. Diri 2.x remote sessions lack that pane. Look for two separate blocks of changed lines in the gallery file. Git calls each block a hunk.

You can leave an inline comment on the test in Diri to ask the agent to check how it finds the Next button on each page.

I’d look closely at how the new test finds the button. If the test looks for the visible text “Next” to prove that the button disappeared on page two, it could pass even with the original bug in place. The arrow replaced that text everywhere. Try page one. Can the test find the button there? For a check that works with either design, look for a button with the accessible name “Next.”

In a terminal at the root of the checkout, run `git add -p`. Answer `y` for the page count fix and `n` for the arrow. When Git shows the test and snapshot as separate hunks, stage only the test. Run `git diff --cached` to check what will go into the first commit.

## Zed lets you read the tests alongside the agent’s edits

Open Review Changes from Zed’s Agent Panel. You can read changes across files in one pane and accept or reject individual hunks.

Say the agent also deleted a test for 41 photos. Photo 41 needs somewhere to go. Reject the deletion. Keeping the old test alongside the new one gives you a way to catch a change that fixes the gallery for 40 photos but hides the last photo in a set of 41.

What about the arrow? Keep it if you still want it tomorrow. Rejecting that hunk would throw away an edit you meant to save for later. Once you’ve decided which edits belong in your working copy, use the [Git panel](https://zed.dev/docs/git) for staging and commits.

## Atlas works well when the files tell you where to split

A gallery with a separate button component might have four changed files. Here’s how I’d group them after reading the file diffs in Atlas.

| First commit        | Second commit     |
| ------------------- | ----------------- |
| `pageCount.ts`      | `NextButton.tsx`  |
| `pageCount.test.ts` | `NextButton.snap` |

Open the snapshot before you stage anything. If the only change is the arrow and its accessible label, the snapshot belongs with the button. If it also shows a third page disappearing, you’ve found two changes in a file that looked easy to classify.

Atlas has staging and unstaging controls and a commit graph. If the snapshot only covers the button change, stage and commit the two files in the left column first.

## Waku has a default worth checking

In Waku’s desktop diff, **Uncommitted** shows the outstanding changes since the last commit. Both edits belong here. Switch to **Staged** to check what you’ve set aside for the first commit. **Unstaged** should still show the button and its snapshot.

Now open the commit dialog. **Include unstaged changes** starts out selected. Leave it on and Waku stages the remaining changes in the workspace before committing. That puts the arrow right back in with the fix.

Clear the checkbox to commit only the staged changes. Afterward, open **Uncommitted** again. This time I’d expect to see just the button work.

## How to choose

Try this on a small patch in a spare checkout. Give a teammate only the first commit and ask them to run the gallery tests. Your own working copy still has the arrow, so a passing test there can hide a dependency on the second edit.

Check any snapshot failure. If the test expects an arrow but the button still says “Next,” you committed the updated snapshot too soon.

If the hardest part is catching a test the agent quietly removed, I’d open Zed first. In Waku, try the exercise with one unrelated edit left unstaged so you can see what the commit option does.

## Frequently Asked Questions

**Can I split two edits if they appear in the same hunk?** Selecting that whole hunk takes both edits. Ask the agent to make just the page count fix first, then request the button change after you’ve committed the fix.

**How do I check what’s left after the first commit?** Run git diff HEAD in the same checkout. In the gallery example, you should see only the arrow and its snapshot.

## Sources

- Diri 2.x. [Sessions](https://github.com/cristicretu/diri/blob/4f6d8f2a249286afec47a310db33a5cca9c807f7/website/docs/sessions.md) and [Worktrees](https://github.com/cristicretu/diri/blob/4f6d8f2a249286afec47a310db33a5cca9c807f7/website/docs/worktrees.md), December 13, 2026 snapshot.
- Git. [Interactive staging](https://git-scm.com/docs/git-add) and [reviewing changes](https://git-scm.com/docs/git-diff).
- Zed. [Agent Panel](https://zed.dev/docs/ai/agent-panel) and [Git](https://zed.dev/docs/git), workflow checked December 7, 2026. Documentation checked December 8, 2026.
- Atlas. [Project table and Git features](https://github.com/tryatlas/atlas/blob/4612e370b6b82be31b0e395ddcc5de883ac503d1/README.md), December 8, 2026 snapshot.
- Waku. [Desktop diff](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/right_panel.rs), [commit dialog](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/commit_dialog.rs) and [commit implementation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/git_commit.rs), December 21, 2026 snapshot.
