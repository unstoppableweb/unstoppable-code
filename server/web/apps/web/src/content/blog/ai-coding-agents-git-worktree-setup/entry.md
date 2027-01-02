---
title: 'AI Coding Agents: 4 Tools for Git Worktree Setup (2026)'
seoTitle: 'AI Coding Agents: 4 Tools for Git Worktree Setup (2026)'
description: 'AI coding agents need a working checkout. Compare four terminal tools for Git worktree setup, from installing dependencies to rerunning a test on demand.'
date: 2026-12-31
updated: 2026-12-31
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'ai coding agents',
    'git worktree setup',
    'terminal coding tools',
    'worktree setup scripts',
  ]
heroImage: /blog/ai-coding-agents-git-worktree-setup/cover.webp
draft: false
---

**For AI coding agents in tmux, use Workmux to run a setup command each time you create a Git worktree.** Choose Maestro if you want each parent agent to have its own setup script for new worktrees.

## The Short Answer

| Tool     | Best for                                      | Deciding feature                                          | Link                                                                                          |
| -------- | --------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Workmux  | Installing dependencies in a tmux workflow    | The `post_create` hook runs shell commands after creation | [Workmux comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-workmux)   |
| Herdr    | Extending a terminal plugin                   | A plugin can listen for worktree creation                 | [Herdr comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-herdr)       |
| Supacode | Keeping a test command handy on a Mac         | Named scripts run in their own tabs on demand             | [Supacode comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-supacode) |
| Maestro  | Giving different agents different setup steps | Setup Script belongs to the parent agent                  | [Maestro comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-maestro)   |

Say you ask an agent to fix a rounding error in a checkout form. The first test run stops at `vitest: command not found`. Did the total come out a cent too high? You still don't know. The test never ran.

A Git worktree gives you another directory where you can check out a branch of the same repository. Suppose your main checkout has the test runner installed locally and the new directory doesn't. You can put the install command in a setup script so the next agent starts with the tools it needs. Where you put that command matters when you come back to the branch tomorrow.

## Workmux for setup in tmux

If you already use tmux to keep several terminals open in one session, try `workmux add rounding-fix`. Workmux creates a worktree for the branch and switches you to a new tmux window with the panes you've configured.

Workmux calls a command that runs at a particular step a [lifecycle hook](https://raw.githubusercontent.com/raine/workmux/f406f6f0cc27e0fee4ab8ed756cb6f8a1e50d030/README.md). For the missing test runner, put your project's dependency install command in `post_create`. On a project that uses `npm ci` for clean installs, that's the command I'd start with.

Keep the rounding test separate. You'll want to run it once to reproduce the bug and again after the edit, all in the same window. If you also need to clean up a temporary directory when you're done with the branch, Workmux has a `pre_remove` hook for commands that should run before removal.

## Herdr for a terminal plugin that reacts to new worktrees

There's a useful distinction in Herdr between opening another pane and opening another checkout. Split a pane and by default you're still in the same directory. Use [New worktree](https://raw.githubusercontent.com/herdrdev/herdr/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/configuration.mdx) in the sidebar and you get a separate checkout with its own workspace.

If you maintain a terminal plugin, you can tell Herdr what command to run when it creates a worktree. The [plugin manifest example](https://raw.githubusercontent.com/herdrdev/herdr/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/plugins.mdx) pairs the creation event with a command that lists workspaces.

I'd start with that example. Check whether the new workspace appears in the output when you create a worktree. Then have your plugin print the directory it would install into. If the path points back to your main checkout, sort that out before you let the plugin install anything.

## Supacode for setup and repeatable tests on macOS

On a Mac, Supacode gives you two places to put commands you use on every branch. Its [repository configuration](https://raw.githubusercontent.com/supabitapp/supacode/7d9f2da7c81ec3eff02e690ba496736d4a1cfcba/supacode.json) has a `setupScript` for worktree creation. Supacode's own repository uses that field to update Git submodules, the other repositories checked out inside the project.

For the checkout form I'd put the install step in that field and save the test command as a [named script](https://raw.githubusercontent.com/supabitapp/supacode/7d9f2da7c81ec3eff02e690ba496736d4a1cfcba/README.md) called “Test checkout totals.” Pick it from the Script Menu and it runs in its own tab.

Why give one test a menu item? If the rounding error only shows up when you load a particular set of prices from a test file, you might spend longer looking up the flag that loads the file than running the test. Save the full command once and you can repeat the same run after each edit.

## Maestro for different setup scripts per parent agent

Suppose you keep the checkout page and the tax service in the same repository but each has a different set of dependencies and a different agent looking after it. In Maestro you can give each of those agents its own [Setup Script](https://raw.githubusercontent.com/RunMaestro/Maestro/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/git-worktrees.md).

Select the agent that handles the page and open **Configure Worktrees** from the branch control. Set the worktree directory and enter a branch name under **Create New Worktree**. When you create the worktree, the selected agent becomes the parent of a new session that works in that directory.

The [creation code](https://raw.githubusercontent.com/RunMaestro/Maestro/3d96857d0b10742ebcdef05a50b5c1b5788f7352/src/renderer/hooks/worktree/useWorktreeHandlers.ts) checks whether Git actually created a worktree before running the script. Reopen yesterday's checkout and Maestro skips that step. If someone added a dependency overnight, you'll need to account for it when you resume.

## How to choose

Try it twice. On the first pass, start with a fresh worktree and run the smallest test that shows the rounding error. Write down the first failure. A message saying the total was $10.01 when you expected $10.00 is good news for your setup script. You've reached the bug.

Now leave the worktree in place and close the terminal. Come back to the directory and run the same test again. What did you have to type?

If you had to hunt through shell history for the fixture flag, try Supacode's named scripts. If the hard part was deciding which dependencies to install for each job, try the parent agent split in Maestro. For a terminal-only workflow, I'd use Workmux for a shell command and Herdr if I already had a plugin to extend.

## Frequently Asked Questions

**Does opening another terminal pane create a Git worktree?** A regular Herdr split keeps the same directory by default. To get a second checkout in its own workspace, select New worktree from the sidebar.

**Can I run a shell command when Workmux creates a worktree?** Yes. Configure post_create with the command you want to run in the new checkout.

**Will Maestro reinstall dependencies when I reopen a worktree?** No. Maestro runs the install command in Setup Script when you create a worktree and skips it when you reopen an existing checkout.

**Where should I put a test I run after every edit?** Save a named script in Supacode and use the command palette to run it again after each change.

## Sources

- Workmux, [Worktree creation and lifecycle hooks](https://raw.githubusercontent.com/raine/workmux/f406f6f0cc27e0fee4ab8ed756cb6f8a1e50d030/README.md), accessed December 31, 2026.
- Herdr [Worktree creation and workspace grouping in the sidebar](https://raw.githubusercontent.com/herdrdev/herdr/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/configuration.mdx) and [plugin events](https://raw.githubusercontent.com/herdrdev/herdr/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/plugins.mdx), accessed December 31, 2026.
- Supacode, [Custom scripts](https://raw.githubusercontent.com/supabitapp/supacode/7d9f2da7c81ec3eff02e690ba496736d4a1cfcba/README.md) and [repository settings](https://raw.githubusercontent.com/supabitapp/supacode/7d9f2da7c81ec3eff02e690ba496736d4a1cfcba/supacode.json), accessed December 31, 2026.
- Maestro [Git worktrees](https://raw.githubusercontent.com/RunMaestro/Maestro/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/git-worktrees.md) and [setup conditions](https://raw.githubusercontent.com/RunMaestro/Maestro/3d96857d0b10742ebcdef05a50b5c1b5788f7352/src/renderer/hooks/worktree/useWorktreeHandlers.ts), accessed December 31, 2026.
