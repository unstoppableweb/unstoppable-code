---
title: 'Unstoppable Code vs TUIOS (2026): Find the First Failed Test'
seoTitle: 'Unstoppable Code vs TUIOS: Find a Failed Test (2026)'
description: 'Unstoppable Code vs TUIOS for finding a failed test. Search for a pytest failure in long output, then send the selected lines to chat or copy them from a pane.'
date: 2026-12-21
updated: 2026-12-21
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs tuios',
    'find a failed test in terminal output',
    'search terminal scrollback',
    'tuios copy mode',
    'send terminal output to chat',
  ]
heroImage: /blog/unstoppable-code-vs-tuios-terminal/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to put the [selected failure straight into a chat draft](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat). Choose TUIOS if the run is already in a terminal pane and you want [keyboard controls to search and copy its output](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md).**

## The Short Answer

| Step                       | Unstoppable Code                                                                                                                         | TUIOS                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search the output          | Focus the terminal and [press Cmd+F on Mac or Ctrl+F on Windows](https://unstoppable.ai/support/projects-and-repos/search-the-terminal). | Focus the pane and [press Ctrl+b, then `[`](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md). Use `?` to search upward. |
| Walk back through the hits | Press Shift+Enter for the previous match.                                                                                                | [Press `n` to repeat the backward search](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md).                             |
| Keep the useful lines      | Drag across the assertion and choose **Send to chat**.                                                                                   | [Use `V` to select whole lines and `y` to copy](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/keybindings-defaults.md).              |

## Find the first failure in this run

Say you ran `pytest -v` for a change to a cart total. The terminal ends with a short summary showing two failed tests and a lot of passes. Start with `FAILED`. It appears beside the test name as the suite runs and again in the summary at the bottom, so the first hit you see could be from the summary.

Work upward until you find the earliest failure marker after the command you actually ran. If you ran the same suite twice in one terminal, check the command line above the output so you don’t pick up a test with the same name from the previous run.

Suppose the first failure is `test_total_keeps_discount_after_quantity_change`. Search for that name to find its full failure block. The useful part might be just a few lines showing that the expected total was `1800` cents and the actual total was `2000`. Keep the test name with the assertion so the numbers make sense on their own.

## Search and send a failure in Unstoppable Code

Open the desktop task that contains your pytest terminal. Keep a chat where you can type a message open in the same task. Click the terminal, press **Cmd+F** (**Ctrl+F** on Windows) and type `FAILED`.

In the [find bar](https://unstoppable.ai/support/projects-and-repos/search-the-terminal), press **Shift+Enter** to step back through the matches.

Search for the test name to find the assertion block. Click the search field and press **Escape**. Drag across the test name and the lines showing the expected and actual totals. Choose [**Send to chat**](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat) from the selection menu. With the terminal focused you can also press **Cmd+L** (**Ctrl+L** on Windows). Check the draft. Add your question and send.

## Search and copy from a TUIOS pane

Use the pane that ran pytest. The [default copy-mode keys](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md) are **Ctrl+b** followed by `[`. To search upward, press **?** and enter `FAILED`. Use **n** to keep going up or **N** to go back down.

Search again for the test name to reach the failure block. Put the cursor on its first line and press uppercase **V**. Press **j** to extend the selection down through the assertion and **y** to [copy it to the clipboard](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md). Paste the excerpt wherever you're working through the failure.

## Which one should you pick?

Where will you use the excerpt next? If the numbers need context, use the Unstoppable Code draft to put your question right next to them. Use TUIOS when you’ll paste the same lines into both a bug report and a team message. [Unstoppable Code handoff](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat) · [TUIOS copy mode](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md)

## Frequently Asked Questions

**Does Send to chat submit the message?** It adds the selection to an editable draft for you to send.

**Can I search toward newer output in TUIOS?** Yes. In copy mode, press / and enter your search term.

## Related reading

- [Six coding tools for running a repository’s test command](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)
- [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)

## Sources

- TUIOS, December 21, 2026 · [Copy mode and paste buffers](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/KEYBINDINGS.md) · [Default keys](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/keybindings-defaults.md) · [Search implementation](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/internal/input/copymode_search.go)
