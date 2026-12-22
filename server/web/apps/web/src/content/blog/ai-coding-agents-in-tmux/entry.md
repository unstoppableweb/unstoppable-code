---
title: 'AI Coding Agents in tmux: 4 Ways to Launch Tasks (2026)'
seoTitle: 'AI Coding Agents in tmux: 4 Ways to Launch Tasks (2026)'
description: 'AI coding agents in tmux can start from a keyboard shortcut or a list of jobs. Compare four tools and see which ones create a Git worktree for you.'
date: 2026-12-21
updated: 2026-12-21
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords: ['AI coding agents', 'tmux', 'terminal workflows', 'Git worktrees']
heroImage: /blog/ai-coding-agents-in-tmux/cover.webp
draft: false
---

**To launch AI coding agents in tmux, use Claude Squad for one prompt at a time or Workmux for a batch of tasks from a script.** Agent of Empires lets you set up a session before you start it, while CLI Agent Orchestrator lets a supervisor agent assign work to other terminals.

## The Short Answer

| Tool                   | Best for                                    | Deciding feature                                    | Link                                                                                                                               |
| ---------------------- | ------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Claude Squad           | Starting a task as you think of it          | Press `N` to create a session with a prompt         | [Unstoppable Code vs Claude Squad](/blog/categories/tool-comparisons/article/unstoppable-code-vs-claude-squad)                     |
| Agent of Empires       | Preparing a session for later               | Add `--launch` when you want it to start right away | [Unstoppable Code vs Agent of Empires](/blog/categories/tool-comparisons/article/unstoppable-code-vs-agent-of-empires)             |
| Workmux                | Feeding in a list of jobs                   | Pipe lines into `workmux add` and limit concurrency | [Unstoppable Code vs Workmux](/blog/categories/tool-comparisons/article/unstoppable-code-vs-workmux)                               |
| CLI Agent Orchestrator | Letting an agent divide up an investigation | A supervisor can assign work to specialist agents   | [Unstoppable Code vs CLI Agent Orchestrator](/blog/categories/tool-comparisons/article/unstoppable-code-vs-cli-agent-orchestrator) |

Suppose a test fails when someone searches for a filename with a space in it. You can reproduce the failure in the command line client. Does the web app lose the space too?

You could type that question into a second terminal right now. But if you already have a script that lists every failing test across a dozen clients, you probably don't want to spend the afternoon copying test names into prompts.

There's another decision to make before you start. A tmux session gives the agent a terminal. A Git worktree gives it a separate directory where it can change files. If you plan to let both agents edit the search code, check who creates that directory.

## Claude Squad for a second prompt

With Claude Squad open, press uppercase `N` and enter a prompt like this one.

> Try the filename “April report.pdf” in the web app's search tests. Can you reproduce the command line failure? Leave the application code alone and show me the failing assertion.

Claude Squad creates a separate tmux session for the agent with its own Git worktree and branch. The default command is `claude`, so you'll need Claude Code set up if you keep that default.

Lowercase `n` creates a session without the initial prompt. That's handy if you want to ask a few questions first. Pick a session with the arrow keys and press Enter to talk to the agent. When you're ready to check on the other task, press `Ctrl+Q` to detach.

One consequence of those separate worktrees is easy to miss. If you just wrote a failing test in the first directory and haven't committed it, the second agent will need the steps to reproduce it. Give it the actual filename.

## Agent of Empires for a session you can start later

Maybe you want to set up the web investigation now but wait for the command line test to finish before spending another agent's time on it.

In Agent of Empires, run `aoe add --cmd claude` from the project and use terminal view. You can leave the terminal session stopped. When you're ready, select it in the terminal interface and press Enter. To start immediately, use `aoe add --cmd claude --launch`.

The choice of view matters here. Agent of Empires runs terminal sessions in tmux and uses a separate worker for structured view. If you want to attach directly to tmux, select the terminal session and press Tab with the default key bindings.

Planning to edit files? Replace `/path/to/repo` with the project directory to create a branch called `search-spaces` with its own working directory.

```sh
aoe add /path/to/repo -w search-spaces -b
```

Already have that branch? Omit `-b`.

## Workmux for a list of failing tests

Say the next test run turns up eight failures. Six come from the same search function. Would you really want six agents editing it?

I'd group the failures by the piece of code that needs attention first. That might leave you with just two lines of input for Workmux, one for the shared search function and one for a client that strips spaces before sending the query.

Run `workmux init` to create the project's `.workmux.yaml`. Configure the panes you want in each tmux window and choose the agent that should run there. Try a single branch with `workmux add search-spaces` to see what opens.

Once you like the layout, pipe your list into `workmux add`. Workmux can create a worktree per input line and use a branch template to name each one. If the list grows again, `--max-concurrent 2` limits the batch to two worktrees running at once. Workmux starts the next job when a window closes. After saving your work in a commit, run `workmux remove --keep-branch` in the finished worktree to close its window and free a slot while keeping the branch.

## CLI Agent Orchestrator for an investigation that branches out

Sometimes you don't even know which clients share the search function. Give the supervisor that question first.

AWS Labs' CLI Agent Orchestrator (CAO) uses tmux by default. With CAO and an authenticated agent CLI installed, install the supervisor profile with `cao install code_supervisor`. Start `cao-server` in one terminal. In another, run `cao launch --agents code_supervisor` from the project directory if you've already authenticated the default provider.

Ask the supervisor to trace where the filename changes and assign each client to a worker for inspection. The supervisor can send a follow-up message to a worker, so if one finds a call that removes spaces you can have the others look for that same call.

I'd keep that first assignment read-only. CAO leaves worktree setup to you. Once you know which clients need changes, prepare separate directories for any edits you want to run in parallel.

## How to choose

Look at the last task you started in a second terminal. Where did the prompt come from?

If you typed it while reading a test failure, try Claude Squad's uppercase `N`. If you knew the branch name long before you knew what to ask, try setting up a stopped session in Agent of Empires.

For a larger job, write down what you'd put on each line of a batch. If you can generate those lines from your test report, Workmux is a good fit. If the first line would be “figure out which parts of this repo are affected,” give that question to a CAO supervisor and ask for the file paths behind each assignment.

## Frequently Asked Questions

**Do I need Claude Code to use Claude Squad?** No. Claude Code is the default. You can set another local agent command in a profile or use the -p flag for a single launch.

**Can I close Agent of Empires while the agent works?** Yes. A running tmux session stays on its host when you close the terminal interface. Reopen aoe to return to it.

**Can I use Workmux for just one branch?** Yes. Run workmux add with a branch name to create the worktree and open its tmux window.

**Does each CAO worker get a new Git worktree?** CAO starts worker terminals. If you want each worker editing a separate checkout, prepare the worktrees yourself and direct each worker to its directory.

## Sources

- [Claude Squad session controls and Git worktrees](https://github.com/smtg-ai/claude-squad), December 21, 2026.
- [Agent of Empires terminal sessions and CLI](https://github.com/agent-of-empires/agent-of-empires), December 21, 2026.
- [Workmux documentation for creating multiple worktrees from standard input and limiting concurrent jobs](https://github.com/raine/workmux), December 21, 2026.
- [AWS Labs CLI Agent Orchestrator setup and delegation](https://github.com/awslabs/cli-agent-orchestrator), December 21, 2026.
