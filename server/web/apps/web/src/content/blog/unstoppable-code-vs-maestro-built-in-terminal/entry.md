---
title: 'Unstoppable Code vs Maestro (2026): Run a test by hand'
seoTitle: 'Unstoppable Code vs Maestro: Built-in terminal tests'
description: 'Unstoppable Code vs Maestro for running a test by hand. See where the output lands, which checkout you tested and what the coding agent sees.'
date: 2026-12-15
updated: 2026-12-15
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  ['unstoppable code vs maestro', 'maestro command mode', 'built-in terminal']
heroImage: /blog/unstoppable-code-vs-maestro-built-in-terminal/cover.webp
draft: false
---

**Choose Unstoppable Code to run a test in a new terminal tied to the task’s checkout. Choose Maestro to see the output and exit code on a card in the chat.** [Unstoppable Code composer](https://unstoppable.ai/support/agents-and-models/use-the-composer) · [Maestro command mode](https://docs.runmaestro.ai/general-usage)

Either way, if you want the agent to explain a failure, give it the failing assertion. In Maestro especially, it’s easy to assume the agent can read the same lines you can see right above the message box. [Maestro’s guide](https://docs.runmaestro.ai/general-usage) says the agent sees neither the command nor its output automatically.

## The Short Answer

| When you type `!`             | [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/use-the-composer) | [Maestro](https://docs.runmaestro.ai/general-usage)                   |
| ----------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| How do you start the test?    | Select **Run terminal command** in a Code chat.                                       | Start in an empty AI chat composer, type the command and press Enter. |
| Where does it run?            | In the chat’s Git worktree.                                                           | In the agent’s working directory.                                     |
| Where do you read the result? | In the new terminal.                                                                  | On a transcript card with elapsed time and exit code.                 |
| What goes to the agent?       | The command bypasses the agent. Paste the failure into chat for help.                 | The card stays out of the agent’s context.                            |

## Which copy of the code did you test?

Suppose you’re fixing a shopping cart. Remove the last item and the cart still shows a $5 shipping charge. You’ve asked an agent to fix the calculation. You want to run the cart tests yourself before you look at the patch.

Say the repo uses pytest and keeps the cart tests in `tests/test_cart.py`. From the repo root, you’d run `pytest -q tests/test_cart.py`. If you already have a shell open at the root of that repository, it’s worth checking which branch you’re on before you run the test.

In Unstoppable Code, if you picked **New worktree** when you started the task, the agent has a separate checkout on its own branch. Your original shell could still be looking at the old calculation. [Start your first task](https://unstoppable.ai/support/getting-started/start-your-first-task)

Open the cart task’s Code chat. Type `!pytest -q tests/test_cart.py` and select **Run terminal command**. Unstoppable Code opens a new terminal in that worktree and runs the command directly. You can leave your original shell where it is. [Use the composer](https://unstoppable.ai/support/agents-and-models/use-the-composer)

## How Maestro shows the result

Open the cart agent’s AI chat. Press `!` in the empty composer. Type `pytest -q tests/test_cart.py` and press Enter. Maestro runs it in the agent’s working directory. Each command runs independently, so a previous `cd` in command mode won’t carry over. [Maestro general usage](https://docs.runmaestro.ai/general-usage)

Look at the [command card](https://github.com/RunMaestro/Maestro/blob/2f5a730047a5f09bc4a440a1cde70ecf5477d313/src/renderer/components/ShellCommandCard.tsx). You get the output as the test runs. Afterward you can see the exit code and how long it took. If you run the same test again after the fix, you’ll have a separate card for each run. [Maestro command mode](https://docs.runmaestro.ai/general-usage)

Maestro lets you [run the command during an agent turn](https://docs.runmaestro.ai/general-usage). For this check I’d wait until the agent finishes editing the calculation. Otherwise you may spend time investigating a failure the agent fixed while the tests were running.

## What to send the agent

Suppose the test for an empty cart still fails. The useful part of the output might be one line, `assert 500 == 0`. That’s a lot easier to interpret if you include the units and the step that triggered it.

In Maestro, press Esc on the empty command line to [get back to the agent](https://docs.runmaestro.ai/general-usage). Here’s the message I’d send from either app.

> I ran `pytest -q tests/test_cart.py`. In `test_remove_last_item`, shipping is still 500 cents after I remove the only item. I expected zero. Check where we recalculate shipping when the cart becomes empty. Leave the test expectation alone.

If you change the expected charge in the test to 500, the assertion passes and the empty cart still shows a shipping fee.

Once the agent finishes, run the same file again. Check the test that covers removing one of two items, too. You still want to charge shipping on the item that’s left in the cart if it qualifies for the fee.

## Which one should you pick?

I’d pick [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/use-the-composer) if I had several branches open and wanted to check a patch from its task chat. Opening the terminal there saves me a trip through my shell tabs to find the right checkout.

I’d pick [Maestro](https://docs.runmaestro.ai/general-usage) if I wanted to scroll back through the conversation and see which change came between the failing run and the passing one. The two command cards put those results next to the discussion.

## Frequently Asked Questions

**Can I type into a running test in Maestro?** Command mode has no standard input. Open a Command Terminal with Cmd+J on macOS or Ctrl+J on Windows or Linux and run the test there.

**Does a manual terminal command use an agent turn in Unstoppable Code?** No. The terminal command goes straight to a new terminal in the worktree. Send a separate chat message if you want the agent to investigate.

## Related reading

- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)
- [Take agent work from a worktree to a merged pull request](/blog/categories/ai-agents/article/take-agent-work-from-worktree-to-merged-pull-request)

## Sources

- [Maestro general usage](https://docs.runmaestro.ai/general-usage), checked December 15, 2026.
- [Getting started with Maestro](https://docs.runmaestro.ai/getting-started), checked December 15, 2026.
- [Maestro shell command card](https://github.com/RunMaestro/Maestro/blob/2f5a730047a5f09bc4a440a1cde70ecf5477d313/src/renderer/components/ShellCommandCard.tsx), checked December 15, 2026.

## FAQ sources

- [Command Terminal](https://docs.runmaestro.ai/getting-started)
- [Maestro command mode limits](https://docs.runmaestro.ai/general-usage)
- [terminal command](https://unstoppable.ai/support/agents-and-models/use-the-composer)
