---
title: 'Unstoppable Code vs Codeg (2026): How to Send Diff Feedback Before a Pull Request'
seoTitle: 'Unstoppable Code vs Codeg: Pre-PR Diff Review (2026)'
description: 'Unstoppable Code vs Codeg for reviewing an agent’s diff. Ask why a line changed, request a fix and check the new test before opening a pull request.'
date: 2026-12-21
updated: 2026-12-21
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs codeg',
    'codeg follow up',
    'review agent diffs',
    'unstoppable code diff comments',
    'code review before pull request',
  ]
heroImage: /blog/unstoppable-code-vs-codeg-review-pr-flow/cover.webp
draft: false
---

**Pick Codeg if you want to [ask the agent why it changed a line](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/engine.rs#L9208-L9212) before requesting another edit. Pick Unstoppable Code if you want to [attach comments to the code and its test](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) and send both together.**

## The Short Answer

| Review step          | Codeg                                                                                                                                                                                                                                                                                                | Unstoppable Code                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| See what changed     | Open a to-do in [To review](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6476) and select [View full diff](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6725). | Open [Activity and select a file under Changed files](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files).                         |
| Request a correction | Choose [Follow up and Rework](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6567-L6578), type the change and select Send.                                                                                                          | Select text in the diff, choose Comment and save each note with [Add comment](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). |

## Why did the volume jump to 50?

Say you asked a coding agent to remember the volume setting in a podcast player. Set it to 20. After a refresh it comes back at 20. Looks good.

Try zero.

The player comes back at 50. Open the diff, the view that shows which lines the agent removed or added, and look for the default volume. Suppose you find this in `player.ts`.

```diff
- const volume = 50
+ const volume = settings.volume || 50
```

JavaScript treats zero as false in this expression, so the `||` operator gives you the default volume of 50 even when the listener deliberately picked zero. Did the player actually save it?

Settle that before asking the agent to edit anything. If the save button ignores zero, fixing the line above will still leave you with a very loud podcast.

## How to ask a question in Codeg

You’ll need the task’s worktree, the folder where the agent edited its copy of the project, to see the diff. Open the completed to-do under [**To review**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6476). Start with [**View full diff**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6725) so you can see whether the agent changed the code that saves the volume too. The [task diff includes new files](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/git.rs#L600-L624), so look for a new test even if the agent hasn’t committed it yet.

Choose [**Follow up**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/tasks/task-detail-sheet.tsx#L691-L698). The default is [**Rework**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/lib/task-follow-up.ts#L31-L80). Switch to [**Ask**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6567-L6578), enter the question and select **Send**.

> When I set the volume to zero and reload, what value reaches `settings.volume` in `player.ts`? Show me where we save it and where we read it back.

[**Ask** tells the agent to explain](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/engine.rs#L9208-L9212) and leave files alone unless you explicitly request a change. If the answer checks out and zero makes it all the way to that line, go back to [**Follow up** and choose **Rework**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L6567-L6578).

> In `player.ts`, use `settings.volume ?? 50`. In `player.test.ts`, save zero and assert that the volume is still zero after reload. Check the default too. New listeners should still start at 50.

## How to send two diff comments in Unstoppable Code

Suppose you’ve already traced the value and you know the player saves zero correctly. The agent also added a test in `player.test.ts` that saves 20 and reloads the player. Put one comment on each file so the agent gets the proposed fix alongside the behavior you want the test to cover.

In your Code project, open the task’s worktree. Find [**Changed files** in the **Activity** panel](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) on the right. Check both **Uncommitted** and **Committed** if you only see one of the files.

Open `player.ts`. Select `settings.volume || 50` and choose **Comment**. Enter “Use `??` here so a saved zero stays zero.” Select **Add comment**.

The note should say **Not sent**. That’s useful here because you still have the test to review.

Open `player.test.ts` and select the test that reloads the player at 20. Choose **Comment** and enter “Run this same save and reload test with zero too.” Select **Add comment**, then [**Submit 2 comments**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) to send both to the worktree chat.

## What to check before opening the pull request

Read the revised test first. Does it actually reload the player? A test that sets the slider to zero and immediately reads the slider back could pass with the original bug.

If you can, run the new test against the version with `settings.volume || 50` first so you know it catches the bug even if the agent has already applied the correction. Then run it with the change in place and try it in the player with playback paused. Refresh with the volume at zero. It should stay there. Then open a fresh profile with no saved setting and check that the volume starts at 50.

## Which one should you pick?

We’d use [Codeg’s Ask option](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/engine.rs#L9208-L9212) when you’re still figuring out which part of the player broke. Once you can point to a faulty expression and a missing test case, we’d use [Unstoppable Code’s line comments](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files).

## Frequently Asked Questions

**Can Codeg check the fix again on its own?** Yes. Double-check asks the agent to review the diff and run project checks. It also asks the agent to correct any problems it finds.

**Does submitting comments in Unstoppable Code open a GitHub PR?** No. They go to the agent in the worktree chat so you can check the revised diff before you decide to open a pull request. Create PR commits and pushes as needed, then opens the pull request.

## Related reading

- [4 Tools for Reviewing Coding Agent Diffs Before a Commit (2026)](/blog/categories/tool-comparisons/article/tools-review-agent-diffs)
- [Review a branch with Claude and Codex before you merge](/blog/categories/ai-agents/article/review-a-branch-with-claude-and-codex-before-you-merge)

## Sources

- Codeg v0.55.0, checked December 17, 2026 · [Task drawer](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/tasks/task-detail-sheet.tsx) · [Diff handling](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/git.rs) · [English labels](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json)
- Codeg v0.55.0, checked December 17, 2026 · [Follow-up options](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/lib/task-follow-up.ts) · [Instructions sent to the agent](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-work/src/work_task/engine.rs#L9191-L9227)
