---
title: 'Unstoppable Code vs Paperclip (2026): Parallel Agents and Worktrees'
seoTitle: 'Unstoppable Code vs Paperclip: Parallel Agents and Worktrees'
description: 'Unstoppable Code vs Paperclip for parallel agents in one Git repo. See how to give two assignments separate branches and when to reuse a workspace.'
date: 2026-12-15
updated: 2026-12-15
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords: [unstoppable code vs paperclip, parallel coding agents, git worktrees]
heroImage: /blog/unstoppable-code-vs-paperclip-parallel-agents-worktrees/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a [fresh Git worktree for each Code task](https://unstoppable.ai/support/getting-started/start-your-first-task). Pick Paperclip if you want to decide which issues share a branch and you're comfortable enabling its [experimental isolated workspaces](https://docs.paperclip.ing/experimental/isolated-workspaces/).**

## The Short Answer

| Question                           | Unstoppable Code                                                                                                         | [Paperclip](https://docs.paperclip.ing/experimental/isolated-workspaces/)                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Where do edits go by default?      | Each [Code task](https://unstoppable.ai/support/getting-started/start-your-first-task) gets its own branch and folder.   | Tasks use the project's primary checkout.                                                                                                 |
| How do I separate two assignments? | Start each with **New worktree**.                                                                                        | Enable the experimental feature, opt the project in and choose a new isolated workspace twice.                                            |
| Where can I check the work?        | Open [Changed files](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) in each task. | Open the project's [Workspaces tab](https://docs.paperclip.ing/guides/projects-workflow/workspaces/) to see which issues belong together. |

## Two agents editing the same test file

Say you maintain a Markdown renderer. A heading inside a code block shows up in the table of contents. Separately, links with parentheses in the URL lose the closing parenthesis. The fixes are independent. The tests go in the same file, `render.test.ts`.

You want to ship whichever fix is ready first. Give one agent the heading bug and ask it to add a test that renders a fenced code block containing `# Example`. Give the other agent the link bug and ask it to check the full destination of a link to `/wiki/Paris_(Texas)`.

I'd have both agents run the entire file. If they share a folder, the heading agent can pick up the link agent's failing test halfway through the job. Now you're asking it to explain a failure in code you never asked it to touch.

A [Git worktree](https://git-scm.com/docs/git-worktree) gives each agent a separate working directory for the same repository. Each can edit its own copy of `render.test.ts` and run the tests against its own changes.

## Start two Code tasks in Unstoppable Code

Add the renderer's Git repository through [**Add project** → **Existing folder**](https://unstoppable.ai/support/getting-started/start-your-first-project). Select **New task**, pick the project above the message box and check for **New worktree**. Send the heading assignment.

While that runs, open another **New task** for the same project and send the link assignment with **New worktree** selected. Unstoppable Code [names each branch from the task description](https://unstoppable.ai/support/getting-started/start-your-first-task). Both worktrees appear under the renderer project in the sidebar.

Open **Activity** → [**Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) in the link task and select `render.test.ts`. Check what the assertion actually compares. A test that checks the visible link text can pass with a broken URL. Select the assertion in the diff and send a comment asking the agent to check the rendered `href`.

## Set up isolated workspaces in Paperclip

Paperclip's [experimental setup](https://docs.paperclip.ing/experimental/isolated-workspaces/) has two switches. The first gives you access to the controls. The second lets the renderer project use them.

1. Open **Settings** → **Experimental** and turn on **Enable Isolated Workspaces**.
2. Open the renderer project's configuration. Under **Execution Workspaces**, turn on **Enable isolated task checkouts**.
3. Create the heading issue and choose a new isolated workspace. Repeat for the link issue. If you choose to reuse the heading workspace for the link issue, both agents will end up editing the same copy of the test file.

If you usually ship fixes independently, turn on [**New tasks default to isolated checkout**](https://docs.paperclip.ing/experimental/isolated-workspaces/) for this project. You can also set the starting Git ref and branch naming template there.

I'd [reuse a workspace](https://docs.paperclip.ing/guides/projects-workflow/workspaces/) for a follow-up issue. Say the heading fix is ready and you want a second agent to check that headings outside the fence still appear in the table of contents. Have that agent reuse the heading workspace after the first agent finishes. It gets the proposed fix on the same branch. Open the project's **Workspaces** tab and check the issues attached to that workspace.

## Check the branches before review

From either working directory, run [`git worktree list`](https://git-scm.com/docs/git-worktree) to see the paths and branches for that local repository. Look for two different paths, one for each fix. If you're using a single local checkout with two linked worktrees, expect to see the primary checkout there too.

Run the tests on each branch independently. If the heading branch only passes when the link branch's changes are present, you've found a dependency worth sorting out before either change ships.

## Which one should you pick?

I'd use Unstoppable Code for the renderer fixes if I'm reviewing both changes myself. I can send a correction straight from the assertion I'm reading. I'd choose Paperclip if I regularly assign verification to another agent under a separate issue and want [both issues on the same branch](https://docs.paperclip.ing/experimental/isolated-workspaces/).

## Frequently Asked Questions

**Can the two fixes still conflict at merge time?** Yes. If both agents insert a test at the same spot, Git may need help combining them. Run the file again after merging both changes.

**Does turning on Paperclip's experimental switch separate every task?** No. Enable isolated checkouts on the project and select isolation for each task or set it as the project default.

## Related reading

- [How to manage parallel agents without losing track](/blog/categories/education/article/how-to-manage-parallel-agents)
- [Best Git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)

## Sources

- [Paperclip experimental isolated workspaces](https://docs.paperclip.ing/experimental/isolated-workspaces/) (checked 2026-12-15)
- [Paperclip workspaces guide](https://docs.paperclip.ing/guides/projects-workflow/workspaces/) (checked 2026-12-15)
- [Git worktree manual](https://git-scm.com/docs/git-worktree) (checked 2026-12-15)

## FAQ sources

- [Enable isolated checkouts on the project](https://docs.paperclip.ing/experimental/isolated-workspaces/)
