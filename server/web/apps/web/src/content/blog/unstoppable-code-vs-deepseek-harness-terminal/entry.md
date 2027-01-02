---
title: 'Unstoppable Code vs DeepSeek Harness (2026): Send a Failing Test Log From the Terminal to an Agent'
seoTitle: 'Unstoppable Code vs DeepSeek Harness: Test Logs in Chat'
description: 'Unstoppable Code vs DeepSeek Harness for sharing a failing test log. Send two failures to one draft or paste them from a running sidebar terminal.'
date: 2026-12-31
updated: 2026-12-31
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs deepseek harness',
    'send terminal output to chat',
    'share a failing test log with an agent',
  ]
heroImage: /blog/unstoppable-code-vs-deepseek-harness-terminal/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat) to send two failures from opposite ends of a test run to one chat draft. Pick [DeepSeek’s `dsh` developer preview](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md) if you want to [keep a test watcher running across sessions](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md) and you’re happy to paste the errors yourself.**

## The Short Answer

| What you need                            | Unstoppable Code                                                            | DeepSeek Harness                                                                                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A few lines from one failure             | Drag across the lines and choose **Send to chat**.                          | Copy the lines from the [sidebar terminal](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md) and paste into the message. |
| Two errors with passing tests in between | Option-click each block on Mac or Alt-click on Windows. Send both together. | Click inside the [conversation draft](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-conversation/README.md) for each paste.                      |

Say you’re changing how an invoice prints its due date. You save once. The test watcher reports a failure in `invoice.test.ts` and several screens later you see another one in `reminder.test.ts` for the email that goes out the day before payment is due.

Both tests go by the name `prints the due date`. Here’s what you’d see if you lined up the two errors.

| Failed test file   | dueAt                  | Expected | Received |
| ------------------ | ---------------------- | -------- | -------- |
| `invoice.test.ts`  | `2026-07-01T00:15:00Z` | July 1   | June 30  |
| `reminder.test.ts` | `2026-07-01T16:00:00Z` | July 1   | June 30  |

The tests run in New York time. A quarter past midnight UTC falls on the previous evening in New York. But 16:00 UTC? That’s noon on July 1.

I’d send both failures. Leave out the second timestamp and the agent could give you a perfectly good explanation for the first error that does nothing for the email.

## How to send separate terminal blocks in Unstoppable Code

In the desktop app, start in the terminal where you ran the tests. The terminal and chat need to be in the same task. That’s the workspace you already have open for this test run. Select a chat tab there and type your question first.

> These tests ran with TZ=America/New_York. Can converting UTC to local time explain both failures? Trace the date back from the reminder email and show me where the day first changes. Hold off on edits.

Click the terminal and press **⌘F** on Mac or **Ctrl+F** on Windows. [Search the terminal](https://unstoppable.ai/support/projects-and-repos/search-the-terminal) for `prints the due date`. The first match is the one closest to what you’re looking at. Press **Shift+Enter** to go back or **Enter** to go forward.

Check which run you’re reading. If you saved twice, the same test name could turn up in both runs. Look for the line where the watcher announced the rerun before you pair up the errors.

Close the find bar with **Escape**. Hold **Option** on Mac or **Alt** on Windows and click a line in the invoice failure. Scroll to the reminder failure and do the same there. Click again with the key held down to remove a block you picked by mistake.

Choose **Send to chat**. You can also press **⌘L** on Mac or **Ctrl+L** on Windows with the terminal focused. The draft follows terminal order. Even if you selected the reminder first, you’ll see the invoice failure right below your question and a blank line between the two errors.

Check both timestamps. Remove any private data from the surrounding lines before you send.

## How to share a test log in DeepSeek Harness

Use a disposable development environment with minimal access. [DeepSeek warns](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md) that the preview hasn’t had a security audit and its sandbox can’t guarantee isolation.

In the Web app, open the right sidebar and click [**New terminal**](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md). Start your project’s usual test command in watch mode. A shell you open this way uses the permissions of the account running it. The agent’s permission settings don’t limit your commands.

The [sidebar doesn’t automatically send the log to the agent](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md). In the conversation where you want to investigate the date change, type the same question about UTC and leave the draft open while you go back to the terminal. Copy the invoice failure from `FAIL` through `Received`. Click in the [message field](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-conversation/README.md) below your question and paste. Repeat for the reminder email. Review both errors, then press **Enter** to send. Use **Shift+Enter** for a line break.

Need to check another conversation while the tests run? [Switch sessions or collapse the sidebar](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md). Closing the terminal tab ends the process.

## Which one should you pick?

Would the next save make it hard to reconstruct what just happened? I’d use Unstoppable Code and get both blocks into the draft before touching the file again. As the watcher prints more lines, older ones drop out of the history you can search.

If you’re waiting for an intermittent failure and expect to leave the page open while you work elsewhere, I’d use `dsh`. After a temporary disconnect you can [choose **Reconnect**](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md) to get back to the running shell.

## Frequently Asked Questions

**Why can’t I see Send to chat?** Click the terminal search field in Unstoppable Code and press Escape. Select the lines again.

**Can I search another terminal without retyping the test name?** Use the numbered icons in the Unstoppable Code find bar to switch terminals. Your search stays in the field.

**Should I send the whole test suite summary?** Here I’d skip it. Ask the agent to point to the first place the noon example becomes June 30. A count of failed tests won’t help answer that.

## Related reading

- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)

## Sources

Checked December 31, 2026

- [DeepSeek sidebar terminal and process controls](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-sidebar-terminal/README.md)
- [Conversation drafts and pasted text](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-conversation/README.md)
- [Developer preview safety guidance](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md)
