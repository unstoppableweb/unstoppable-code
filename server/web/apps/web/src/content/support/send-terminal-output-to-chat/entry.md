---
title: 'Send terminal output to chat'
description: 'Select lines in the Unstoppable Code terminal and choose Send to chat to add them to your draft. You can edit the text before you send the message.'
date: 2026-12-15
updated: 2026-12-17
author: mike-standing
category: projects-and-repos
keywords:
  - send terminal output to chat
  - add test failures to a prompt
  - share an error message with an agent
  - select multiple terminal blocks
  - terminal keyboard shortcut
heroImage: /support/projects-and-repos/send-terminal-output-to-chat/hero.png
draft: false
---

When a test fails, you can add the error and the lines around it to a chat draft. **Send to chat** leaves the draft open so you can check the output and add a question before you send it.

## Before you start

- **Desktop app only.** Open the task in the [Unstoppable Code desktop app](/download).
- Make sure the terminal with the output and a chat you can type in are both open in that task.

## Add lines to a draft

1. Select the chat tab where you want the output.
2. In the terminal, drag across the lines you want to include.
3. Choose **Send to chat** in the menu that appears near the selection. With the terminal in focus, you can also press ⌘L (Ctrl+L on Windows).
4. Check your draft. If you already typed a question, the output appears below it after a blank line.
5. Remove any private information, such as passwords or access tokens, before you send the message.

## Include separate parts of the output

If the first and last tests in a long run failed in separate blocks of output, you can include both errors in the same draft without dragging across all the results for the tests that passed in between.

1. Hold ⌥ (Alt on Windows) and select a line in the first failure. The terminal highlights the surrounding block of text.
2. Hold the same key and select a line in a different block for the second failure. To remove a block, repeat the gesture inside it.
3. Choose **Send to chat**. The blocks appear in the order they occur in the terminal, with a blank line between them.

## If the selection menu is missing

While the find bar is open, select its search field and press **Escape** before you try selecting the lines again.

## Next steps

- [Search a terminal](/support/projects-and-repos/search-the-terminal)
- [Rename a terminal tab](/support/projects-and-repos/rename-a-terminal-tab)
