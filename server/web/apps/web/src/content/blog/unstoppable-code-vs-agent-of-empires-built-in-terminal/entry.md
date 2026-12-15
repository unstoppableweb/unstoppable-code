---
title: 'Unstoppable Code vs Agent of Empires (2026): Running a Manual Test'
seoTitle: 'Unstoppable Code vs Agent of Empires: Built-in Terminal'
description: 'Compare running a parser test in an Unstoppable Code task worktree or an Agent of Empires paired shell.'
date: 2026-12-13
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires paired terminal',
    'run a test in an agent worktree',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-built-in-terminal/cover.webp
draft: false
---

**Choose Unstoppable Code if you want a terminal in a separate Git worktree for each Code task. Choose Agent of Empires if you want a paired shell that stays open while you switch views during debugging.** [How Unstoppable Code works][code] · [Agent of Empires terminal guide][terminal]

An agent changed a parser. Before you accept the change, run the empty-record test yourself in the checkout the agent edited.

## The short answer

|                        | Unstoppable Code                  | Agent of Empires                                     |
| ---------------------- | --------------------------------- | ---------------------------------------------------- |
| Where you run the test | The task’s Git worktree terminal. | The paired shell in the session’s working directory. |

[How Unstoppable Code works][code] · [Agent of Empires terminal guide][terminal]

## Which one should you pick?

### Run one test in the Unstoppable Code worktree

Open the Code task. In a Code project, each task gets its own Git worktree, a separate checkout on its own branch even when you have several tasks open for the same repository. [How Unstoppable Code works][code]

Run the empty-record test in the worktree terminal. For a pytest project, try `pytest tests/test_parser.py -k empty_record`.

### Run the same test in an Agent of Empires paired shell

Select the parser session in the terminal UI and press `T` to open its paired shell. The desktop dashboard also has a dock for the paired shell. Run the same test command at the shell prompt. [Agent of Empires terminal guide][terminal]

To investigate a test failure, inspect the fixture or rerun the test with different flags at the shell prompt. For a sandboxed session, select **Container** in the dashboard to run the test inside the agent’s container. **Host** opens the shell on the machine running Agent of Empires. [Agent of Empires terminal guide][terminal]

## FAQ

**Can I run the test from a read-only Agent of Empires dashboard?** No. Read-only mode shows output from existing terminals and disables input. [Agent of Empires terminal guide][terminal]

## Related reading

- [AI IDEs for running multiple agents](/blog/categories/developer-tools/article/best-ai-ides-for-multiple-coding-agents)
- [Git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)

## Sources

- [How Unstoppable Code works][code], checked December 13, 2026.
- [Agent of Empires terminal view guide][terminal], checked December 13, 2026.

[code]: https://unstoppable.ai/support/getting-started/how-unstoppable-code-works
[terminal]: https://github.com/agent-of-empires/agent-of-empires/blob/main/docs/guides/web/terminal.md
