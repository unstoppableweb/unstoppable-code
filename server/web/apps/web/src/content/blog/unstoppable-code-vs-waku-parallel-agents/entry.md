---
title: 'Unstoppable Code vs Waku (2026): Switch Between Two Tasks in One Repo'
seoTitle: 'Unstoppable Code vs Waku: Two Tasks in One Repo (2026)'
description: 'Unstoppable Code vs Waku for two active tasks in one repo. Switch from a date display fix to an empty-state update and find the right branch and chat.'
date: 2026-12-21
updated: 2026-12-21
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'two coding agents one repo',
    'parallel agent tasks',
    'waku worktrees',
    'switch between coding agents',
  ]
heroImage: /blog/unstoppable-code-vs-waku-parallel-agents/cover.webp
draft: false
---

**Choose Unstoppable Code if you want each edit to start in a fresh worktree and come back to [a named branch and a diff you can review](https://unstoppable.ai/support/getting-started/start-your-first-task). Choose Waku if you already use a supported coding CLI and want [its native conversation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) to keep filling in while you [switch to another session](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md).**

## The Short Answer

| What you need                    | Unstoppable Code                                                                                                                                                                             | Waku                                                                                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Give two edits separate folders  | Start two Code tasks with [**New worktree**](https://unstoppable.ai/support/getting-started/start-your-first-task).                                                                          | Select [**New worktree**](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs) for each draft in the Git project.                                                         |
| Check on the other agent mid-run | Find the other worktree under the project and [open its chat](https://unstoppable.ai/support/getting-started/start-your-first-task).                                                         | Select the other session in the sidebar. [The first keeps streaming](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md).                                                  |
| Find the right branch for review | The branch name comes from the task description. Open [**Activity → Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) in that worktree. | First submission creates a separate checkout with a [`waku/` branch](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs) when **New worktree** is selected. |

## Before you start, pick two jobs that can finish apart

Say a reporting app displays the wrong date on a saved report, and its empty search screen needs clearer copy. Give the date task a specific example, such as a saved report that should read May 8 even when the viewer is in a different time zone. Give the search task the existing screen and ask for copy that tells people how to clear the filters. Each task has its own way to tell when it’s done.

A worktree is a separate checkout of the same Git repository, on its own branch in this setup. Two worktrees give the agents separate files to edit on disk. If each agent changes the same line independently, you can still have a conflict when you bring the branches together. For the first run, pick two changes you’d be comfortable reviewing and merging on different days.

## Start the second task before the first one finishes

In Unstoppable Code, [add the existing Git folder as a Code project](https://unstoppable.ai/support/getting-started/start-your-first-project). Select **New task**, choose the project and check for **New worktree** before sending the date request. The new worktree shows up under the project in the sidebar, with a branch named from the request. Start a second task in the same project, check **New worktree** again and send the search request while the date agent is still working. [Start your first task](https://unstoppable.ai/support/getting-started/start-your-first-task)

In Waku, start with a [supported CLI installed and authenticated](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md). Use the same Git project for both sessions. In each draft, [choose **New worktree** in the workspace picker](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs) before you send. Waku creates the checkout on [first submission](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs). When you click into the search session, the date session keeps streaming into its own transcript. Go back to the date session when you want to see what happened while you were away. [Waku’s session docs](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)

## Come back with a question for one agent

Suppose the search copy is ready and the date agent has only explained where the formatting happens. Ask the date agent to add a regression test for the saved report. Open the date chat from its worktree in Unstoppable Code, or return to the date session in Waku. You have the earlier explanation right there when you write the follow-up. [Unstoppable Code task guide](https://unstoppable.ai/support/getting-started/start-your-first-task) · [Waku session docs](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md)

Then review the search change on its own. In Unstoppable Code, open the search worktree and select a file under [**Activity → Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). In Waku, check the [diff in the search session’s checkout](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/workspace.rs).

Before sending the search patch for review, scan its file list for anything from the date task. Check the fixtures too. If both patches touch the same snapshot or fixture, read those changes together before merging either one, since a test update from the search patch could change what the date patch expects.

## Which one should you pick?

Try the two tasks in the app you’d use for a normal workday. When the first patch is ready, see if you can tell which task still needs you and explain what’s ready to hand off. If you have to reread both conversations to answer, try the same pair in the other app.

## Frequently Asked Questions

**Does Waku support separate Git worktrees?** Yes. Choose New worktree before sending a task in a Git project. Waku creates the checkout on first submission.

**Do I need two projects in Unstoppable Code?** One Code project is enough. Start two tasks in the same project, each with New worktree selected.

## Related reading

- [Best Git worktree tools for AI coding in 2026](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)
- [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)

## Sources

- Waku, December 21, 2026 · [CLI setup](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) · [Session lifetime](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) · [Workspace picker](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs) · [Submission](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs) · [Git worktree creation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs)
