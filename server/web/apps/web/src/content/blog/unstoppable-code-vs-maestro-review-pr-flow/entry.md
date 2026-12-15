---
title: 'Unstoppable Code vs Maestro (2026): Reviewing an Agent’s Diff'
seoTitle: 'Unstoppable Code vs Maestro: Reviewing an Agent’s Diff'
description: 'Unstoppable Code vs Maestro for code review. Send line comments on a pagination fix and see what happens if the agent moves the code before you finish.'
date: 2026-12-15
updated: 2026-12-15
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords: [unstoppable code vs maestro, agent code review, git diff comments]
heroImage: /blog/unstoppable-code-vs-maestro-review-pr-flow/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) to review committed and uncommitted files from the same task. Pick [Maestro](https://docs.runmaestro.ai/diff-review) if you often reopen a diff mid-review and want it to hold back comments on lines that moved.**

## The Short Answer

| Review step         | [Unstoppable Code](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) | [Maestro](https://docs.runmaestro.ai/diff-review)                   |
| ------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Find the change     | Open Activity → Changed files in the task's worktree                                                     | Right-click the AI agent and choose View Git Diff                   |
| Mark the bug        | Select text and choose Comment                                                                           | Click a line number or drag across a range in one block of the diff |
| Check pending notes | Look for Not sent in the comments drawer                                                                 | Open the Review tray and check for Outdated comments                |
| Send feedback       | Submit the comments to the worktree chat                                                                 | Send Review to the agent or edit the message in the composer first  |

## The first page looks fine

Say you asked an agent to add a page size selector to a bookings table. The first page shows 25 bookings. You switch to 50 and get 50. Looks good.

Try page two. The agent updated the limit in `bookings.ts` and left the old offset calculation in place. Page numbers start at one.

```ts
return listBookings({ offset: (page - 1) * 25, limit: pageSize });
```

With 50 bookings per page, the second request skips 25 bookings. You've already seen half the results. Over in `bookings.test.ts`, the agent added a test that checks the length of the first page. That test passes with either formula because the offset is zero.

I'd leave two comments and send them together. One points at the constant. The other explains how to catch the bug if somebody puts it back.

## Reviewing the fix in Unstoppable Code

Open the [Code task's worktree](https://unstoppable.ai/support/getting-started/start-your-first-task), the copy of the repository where the agent worked. Go to **Activity → Changed files**. Suppose the agent already committed the implementation and just added the test. Look under **Committed** for `bookings.ts` and **Uncommitted** for `bookings.test.ts`. [Changed files guide](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files)

In the implementation diff, select `* 25`, choose **Comment** and enter this request.

> Multiply by pageSize here. Page 2 at size 50 should skip 50 bookings.

Choose **Add comment**. Open the test diff and select the length assertion.

> On page 2 at size 50, assert that listBookings gets offset 50 and limit 50 because checking the result count alone misses duplicate bookings.

Once you save the second comment, look for both notes in the drawer under **Not sent**. [Submit 2 comments](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) sends them to the worktree chat. Read the pending test alone and it looks perfectly reasonable. The constant in the earlier commit tells you which case is missing.

## What if the agent moves the calculation in Maestro?

For the same example in Maestro, start with both edits still in the working tree. Right-click the AI agent and choose **View Git Diff**. Click the line number beside the offset calculation to open a box where you can type the first note and save it with **Add Comment**. Do the same for the test assertion in `bookings.test.ts` before sending anything to the agent. [Maestro collects both notes in the Review tray](https://docs.runmaestro.ai/general-usage).

Now suppose you close the viewer to check the API and the agent extracts the calculation into a helper. When you reopen the diff for that repository, [Maestro checks the lines you marked](https://github.com/RunMaestro/Maestro/blob/2f5a730047a5f09bc4a440a1cde70ecf5477d313/src/renderer/utils/diffReviewComments.ts). The note on the moved calculation stays in the tray as **Outdated**. If the assertion is still in place, sending now would deliver just the test comment. [Maestro's review guide](https://docs.runmaestro.ai/diff-review)

Read the helper first. If it still multiplies by 25, put the comment on the new line. If the agent fixed the math, drop that comment and send the test request. [Send Review to the agent](https://docs.runmaestro.ai/diff-review) quotes the surrounding diff with a file and line reference for each current comment. A busy agent gets the review after its turn ends.

## Check the second diff

When the agent replies, look at the expected offset in the new test. I'd send it back if the expectation reads `(page - 1) * pageSize` and the implementation uses the same expression. For the second page of this particular test, use the literal 50 so a mistake in the calculation can’t quietly change the expected result too.

For an end-to-end check, load 100 bookings with IDs 1 to 100 sorted in ascending order. Page two should start at 51. Use the same 100 records for both requests so an insertion between page loads cannot change the result.

## Which one should you pick?

I'd use [Unstoppable Code](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) if I usually come back after the agent has made a commit and I need to check the remaining edits against it. If I'm reading along while the agent refactors, I'd use [Maestro](https://docs.runmaestro.ai/diff-review). I'd rather rewrite a comment on the helper than send the agent back to a line that's now an import.

## Frequently Asked Questions

**Does this publish a GitHub pull request review?** Both workflows send feedback to the agent. Use Unstoppable Code's task chat or Maestro's Review tray to request changes before you open a pull request.

**Can I quit Maestro and finish the review tomorrow?** Quitting clears pending comments. You can close the viewer and reopen it for the same repository while Maestro stays open.

## Related reading

- [Tools for reviewing coding agent diffs before a commit](/blog/categories/tool-comparisons/article/tools-review-agent-diffs)
- [How to review an AI agent’s plan](/blog/categories/education/article/how-to-review-ai-agent-plan)

## Sources

- [Maestro, Reviewing Diffs](https://docs.runmaestro.ai/diff-review) (checked 2026-12-15)
- [General Usage in Maestro](https://docs.runmaestro.ai/general-usage) (checked 2026-12-15)
- [Diff comment matching at commit 2f5a730](https://github.com/RunMaestro/Maestro/blob/2f5a730047a5f09bc4a440a1cde70ecf5477d313/src/renderer/utils/diffReviewComments.ts) (checked 2026-12-15)

## FAQ sources

- [Unstoppable Code's task chat](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files)
- [Maestro's Review tray](https://docs.runmaestro.ai/diff-review)
- [Maestro stays open](https://docs.runmaestro.ai/diff-review)
