---
title: 'Unstoppable Code vs Warp (2027): Send the right test output to an agent'
seoTitle: 'Unstoppable Code vs Warp (2027): Share test output'
description: 'Unstoppable Code vs Warp for sending test failures to an agent. Select errors from separate commands or copy one command’s output without the extra logs.'
date: 2027-01-01
updated: 2027-01-01
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs Warp
  - send terminal output to an AI agent
  - share test failures with an agent
  - copy command output in Warp
  - select multiple terminal blocks
heroImage: /blog/unstoppable-code-vs-warp-terminal/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat) to put failures from separate commands into one editable draft. Pick [Warp](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L17794-L17809) to copy the output of one command without the command itself.**

## The Short Answer

| What you want to do                                     | Unstoppable Code                                                         | Warp                                                                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Include two failures with unrelated output between them | Hold ⌥ and select a line in each failure block. Choose **Send to chat**. | On Mac, [hold ⌘ and click each command block](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L19211-L19240) to select both.                          |
| Include just the output of one command                  | Drag across the lines you want and press ⌘L.                             | Right-click the block and choose [**Copy output**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L17794-L17809).                                    |
| Check what the agent will receive                       | Edit the selected text in the chat draft before sending.                 | Review the pasted text and check which [blocks are selected as context in Agent Mode](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L19079-L19083). |

## Decide which lines explain the failure

Say you ran `pytest tests/test_checkout.py`. One test expected a total of `1099` cents and got `1100`. After running a database diagnostic that printed a few hundred rows of customer data, you ran `pytest tests/test_refunds.py` and saw the same one-cent discrepancy.

Do checkout and refunds use the same rounding function? That's the question for the agent.

Leave out the database rows. They contain customer email addresses.

For each failure, keep the test name and the assertion showing both amounts. Include the first traceback line that points into your application, along with the command the agent can run to reproduce the failure.

## Put both failures in one Unstoppable Code draft

In the Unstoppable Code desktop app, open the chat tab where you want to ask your question. Type your question first.

1. Focus the terminal where you ran the tests and press ⌘F to [search for `1099`](https://unstoppable.ai/support/projects-and-repos/search-the-terminal). Move between matches with **Enter** and **Shift+Enter**.
2. Press **Escape**. With the search field out of the way, hold ⌥ and select a line in the checkout failure to see how much surrounding text gets highlighted.
3. Scroll to the refund failure and hold ⌥ as you select a line there. If you accidentally selected the database output, repeat the gesture inside that block to remove it.
4. Choose **Send to chat** near the selection or press ⌘L while the terminal has focus.

If you already typed a question, the two blocks appear below it in the order they appeared in the terminal, with a blank line between them.

Read both traces. Before you send the draft, remove any customer details and add the command that produced each failure if the selection left it out.

## Copy one test run in Warp

Suppose you've narrowed the problem down to `pytest tests/test_checkout.py::test_discount_total`. You want to share everything it printed.

Right-click the command block and choose [**Copy output**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L17794-L17809). To include the command too, choose [**Copy**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L17765-L17775). Paste the result into the agent prompt.

**Copy output** reads the [full output grid](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L22366-L22374). If you've filtered database rows out of a command block and want to copy only the remaining lines, choose [**Copy filtered output**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L17801-L17809) from the right-click menu.

In Agent Mode, [selected blocks also serve as agent context](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/terminal/view.rs#L19079-L19083). Clear any selections you don't want included before sending your prompt.

## Which one should you pick?

What else does each test command print?

I'd pick **Unstoppable Code** when test runs dump request bodies alongside failed assertions. Even for a single failure, you can select a few lines and trim individual values in the chat draft.

I'd pick **Warp** when I rerun one test by name and want to share its full output. If the agent already has the command, choose **Copy output**.

## Frequently Asked Questions

**Can Warp select two command blocks that aren't next to each other?** Yes. Hold ⌘ on Mac or Ctrl on other platforms and click each block to toggle its selection. The selection tests cover keeping a gap between selected blocks.

**Does Send to chat immediately send the test output?** No. Unstoppable Code leaves the draft open for editing. On Windows, use Alt to select separate blocks and Ctrl+L to add them to the draft.

**Why can't I find an earlier failure in Unstoppable Code?** Terminal search needs at least two characters and only searches output still in the terminal's scrollback. Try the test name. If the failure has scrolled out of that history, rerun the test for a fresh traceback.

## Sources

- Warp terminal block selection and copy menu (checked January 1, 2027).
- Terminal copy actions in Warp (checked January 1, 2027).
- Tests for separate block selections in Warp (checked January 1, 2027).
