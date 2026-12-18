---
title: 'Unstoppable Code vs Herdr (2026): How to Review a Rounding Fix Before Committing'
seoTitle: 'Unstoppable Code vs Herdr: Review a Rounding Fix (2026)'
description: 'Unstoppable Code vs Herdr for reviewing a rounding fix. Compare inline comments with a Codex reviewer and check which changes will go into your commit.'
date: 2026-12-16
updated: 2026-12-16
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'review changes before committing',
    'herdr codex reviewer',
    'review staged and unstaged changes',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-review-pr-flow/cover.webp
draft: false
---

**Pick Unstoppable Code if you want to [comment on the rounding calculation and its test](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) and send both notes together. Pick Herdr if you want to [start a named Codex reviewer in a separate pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx) and read its findings in your terminal.**

## The Short Answer

| What you want to do        | Unstoppable Code                                                                                                                    | Herdr                                                                                                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find the fix               | Open **Changed files** in the task’s [Activity panel](https://unstoppable.ai/support/getting-started/start-your-first-task).        | Check staged and unstaged edits in a [project pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx).                  |
| Flag a missing refund case | Select the relevant lines and [add comments](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). | Ask [Codex](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx) to check how the calculation handles negative amounts. |
| Check the result           | Reopen both files to check the edits.                                                                                               | [Read the reviewer’s output](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx) and check its findings against the code. |

## How much do you refund?

Say you charge a fee of 10% on a $1.05 order. That comes to 10.5 cents. Your billing rule rounds half cents away from zero, so you charge 11 cents. A full refund should reverse all 11.

An agent changed `Math.trunc(feeInCents)` to `Math.round(feeInCents)` in `fees.ts`. The new test in `fees.test.ts` checks that `10.5` rounds to `11`.

That passes. What does `Math.round(-10.5)` give you?

`-10`. You’re keeping a penny on every full refund of that order.

## Check what’s staged first

Suppose you’ve staged `fees.ts`, which means Git has saved that version for your next commit. The agent then added the test to an existing file. Run these commands in the task’s working folder (its Git worktree).

```bash
git status --short && git diff --cached && git diff
```

A diff shows what changed. Here, `git diff --cached` compares the staged calculation with the last commit. Only the test appears in `git diff` because that command shows the changes you still need to stage in files that Git already tracks.

A plain `git commit` would leave the test behind. If the agent created a new test file, look for `??` next to its name in the status output because neither diff shows files Git hasn’t started tracking.

## Leave both comments in Unstoppable Code

In the project’s worktree, open **Activity** and find [**Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). The card groups files under **Uncommitted** and **Committed**. Both files are still uncommitted.

Open `fees.ts`. Select the `Math.round` call and choose **Comment**. Write “Please round `-10.5` to `-11` so a full refund reverses all 11 cents.” Select **Add comment**.

The note stays in the drawer marked **Not sent**. Open `fees.test.ts` and select the line that checks the positive fee. Add “Please test the refund here too. A fee of `-10.5` cents should round to `-11`.”

Now select [Submit 2 comments](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). Both go to the worktree’s chat. Once the agent revises the files, reopen the calculation and check where it applies the sign.

## Ask Codex to review both diffs in Herdr

With Codex installed and signed in, open a Herdr terminal in the same working folder. [Split the pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx) to open a second terminal on the right.

```bash
herdr pane split --current --direction right --no-focus
```

Before you start Codex, check that the new pane shows a shell prompt and that you’re in the same folder where you ran the Git commands. Choose a [unique name for the running agent](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx). Here we’ll use `reviewer`. Replace `w1:p2` with the value of `result.pane.pane_id` from the split command.

```bash
herdr agent start reviewer --kind codex --pane w1:p2
```

In the reviewer pane, ask Codex to check `git diff --cached` and `git diff` separately and report whether a full refund reverses the entire fee when half cents round away from zero. Request file and line references and ask it to leave the files alone. That last instruction doesn’t enforce read-only access.

Back in your original pane, [inspect the terminal output](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx).

```bash
herdr agent read reviewer --source recent-unwrapped --lines 120
```

Look for the actual refund amount. If Codex only discusses the positive test, ask what the staged function returns for `-10.5`.

## Would you commit the fix?

I’d send the first version back. For this rule, rounding the absolute value and then restoring the sign gives `11` and `-11`.

If you used Herdr for the review, correct the calculation yourself and add the refund test before you stage anything else. Run the fee tests for both amounts. Git still has the original calculation staged. Stage both revised files and read `git diff --cached` again before committing.

## Which one should you pick?

If the agent is still working on the original change, I’d use Unstoppable Code so it gets the refund rule and the test request in one follow-up.

I’d pick Herdr if I wanted [a separate Codex reviewer](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx) to trace how the refund reaches `fees.ts` before I suggested a change.

## Frequently Asked Questions

**Can a file have staged and unstaged changes at the same time?** Yes. Edit a file after staging it and the newer edits will appear in git diff. The earlier version stays staged.

**Can two running agents share the name reviewer?** No. Pick a unique name such as fee-reviewer and use it in both the start and read commands.

## Related reading

- [Tools for reviewing AI agent diffs](/blog/categories/tool-comparisons/article/tools-review-agent-diffs)
- [Review a branch with Claude and Codex before you merge](/blog/categories/ai-agents/article/review-a-branch-with-claude-and-codex-before-you-merge)

## Sources

- [Agent automation](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx), Herdr, December 16, 2026
- [CLI reference](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx), Herdr, December 16, 2026
- [Agent command definitions and wait behavior](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/src/cli/agent/bindings.rs), Herdr, December 16, 2026
