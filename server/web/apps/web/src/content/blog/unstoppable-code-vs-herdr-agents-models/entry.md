---
title: 'Unstoppable Code vs Herdr (2026): Moving a Failing Parser Test From Claude to Codex'
seoTitle: 'Unstoppable Code vs Herdr: Switching From Claude to Codex'
description: 'Unstoppable Code vs Herdr for switching from Claude to Codex. See how to carry over a failing parser test with a chat summary or a handoff you write.'
date: 2026-12-16
updated: 2026-12-16
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'switch from Claude to Codex',
    'preserve AI coding agent context',
    'Herdr Codex model arguments',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-agents-models/cover.webp
draft: false
---

**Unstoppable Code starts a new Codex chat with a [summary of your Claude chat](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model). In Herdr, you can [start Codex in a separate terminal pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx), choose a model and write your own handoff.**

## The Short Answer

| What you want to do          | Unstoppable Code                                                                                                                              | Herdr                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Switch to Codex              | Pick a model that uses Codex and select [Start new chat](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model). | Start the [Codex command-line tool in an idle terminal pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx). |
| Carry over the investigation | The new chat gets a summary.                                                                                                                  | Send your findings with [`herdr agent prompt`](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx).               |
| Look back at Claude’s work   | The original chat stays open.                                                                                                                 | Keep [Claude Code in its own pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agents.mdx).                                     |

## What did Claude already rule out?

Suppose you’re fixing a parser that splits each row of an orders file into fields at the commas. This file uses the CSV (comma-separated values) format. The last field holds a discount code. Most customers leave it blank.

In `tests/test_parser.py`, the test for `1042,paid,` expects three fields. It gets two. Without that final comma, `1042,paid` correctly returns two fields.

Claude suspects the importer strips the last comma before it passes the row to the parser, so you ask Claude to add a test that calls `parse_row` directly. Still two fields.

That’s the detail I’d give Codex. It can reproduce the bug without the importer.

## How to switch from Claude to Codex in Unstoppable Code

First, let Claude finish its turn and wait for any queued messages to send. In a Code project, open **Changed files** in the Activity panel and select `tests/test_parser.py` to [review Claude’s changes](https://unstoppable.ai/support/getting-started/start-your-first-task). Make sure the test input still ends in a comma.

Open the chat’s model picker and choose a model that runs on Codex. If both agents support the model, hover over its row and select **•••**. Under `Harness`, [choose which agent runs the model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model).

When prompted, select [**Start new chat**](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model). Your files stay unchanged. You can still open the Claude chat to check the exact test output.

Before Codex edits anything, ask it what the direct test rules out. If it starts tracing the importer, point it to `parse_row`.

## How to launch Codex in Herdr

Leave Claude’s pane open. In a Herdr terminal, open the project folder containing the new test and [split the pane](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx). The `--cwd "$PWD"` option opens the new pane in that same folder.

```bash
herdr pane split --current --direction right --cwd "$PWD"
```

Find `result.pane.pane_id` in the response. Wait for the new pane to show a command prompt, then replace `w1:p2` below with that ID.

```bash
herdr agent start parser --kind codex --pane w1:p2 -- -m gpt-5.4
```

`parser` is the name you’ll use to address this agent. Pick another name if it’s taken. `--kind codex` tells Herdr to run Codex, and Herdr passes everything after `--` straight to it. `gpt-5.4` is [Herdr’s example model](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx). Use one available to your account.

Send Codex both cases.

```bash
herdr agent prompt parser 'Run pytest tests/test_parser.py. The new test calls parse_row directly, bypassing the importer. Input 1042,paid, returns two fields. We need an empty third field. Input 1042,paid already returns the correct two fields. Find where the parser drops the empty field and explain the fix before editing.'
```

You can [read the response by agent name](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx) from your original terminal with `herdr agent read parser`.

## Which one should you pick?

I’d pick Herdr for this bug. The two inputs fit side by side in one short prompt. Adding an empty field to every two-column row would pass the new test and break the other one.

If Claude had tried several fixes and undone them, I’d use Unstoppable Code. I’d ask Codex which approaches Claude already tried, check its answer against the original chat and test the next fix against both inputs.

## Frequently Asked Questions

**Will changing the default agent move my Claude chat to Codex?** No. The default applies to new chats. For a conversation already underway, choose a model that requires Codex and accept the prompt to start a new chat.

**Can I use a different Codex model in Herdr?** Yes. Replace the value after -m with a model available to your Codex account.

**What should I do if the Herdr prompt times out?** Read the agent’s output before sending it again. Codex may have received the first prompt.

## Related reading

- [Review a branch with Claude and Codex before you merge](/blog/categories/ai-agents/article/review-a-branch-with-claude-and-codex-before-you-merge)
- [Coding tools for running repository tests](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)

## Sources

Herdr documentation, December 16, 2026

- [Supported coding agents](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agents.mdx)
- [Agent launch, model arguments and prompts](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/agent-automation.mdx)
- [Command-line reference and pane commands](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/next/website/src/content/docs/cli-reference.mdx)
