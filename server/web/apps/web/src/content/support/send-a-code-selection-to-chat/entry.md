---
title: 'Send a code selection to chat'
description: 'Highlight code in the Unstoppable Code editor and choose Send selection to chat. Check the file and line numbers in your draft before you send it.'
date: 2026-12-31
author: mike-standing
category: projects-and-repos
keywords:
  - send selected code to chat
  - ask an agent about specific lines
  - add a code snippet to a message
  - Unstoppable Code editor shortcut
  - stale code selection
heroImage: /support/projects-and-repos/send-a-code-selection-to-chat/hero.png
draft: false
---

Highlight the lines of a failing test to ask an agent what went wrong. Unstoppable Code adds the selected text to your draft along with the file path and line numbers.

## Before you start

- Use the [desktop app](/download) with a source file open in the built-in editor.
- Keep an editable chat open in the same worktree as the file. A worktree is a separate copy of your repository on its own branch.

## Add the lines to your draft

1. Select the chat you want to use. When you switch to a file tab, the editor remembers your last editable chat in that worktree.
2. Select the file tab.
3. Highlight the code you want to ask about. For a failing test, include the line that sets up the input and the line that checks the result.
4. Open the selection's context menu.
5. Choose **Send selection to chat**.
6. Select **View** when **Added to chat** appears beside the code. If the notice disappears, return to the chat tab.

To add the highlighted code directly from the editor without opening the context menu, press ⌘L on macOS or Ctrl+L on Windows and Linux.

## Check the selection and send your question

1. Check the preview in the message box. For example, `total.test.ts:12-18` means the selection starts on line 12 and runs through line 18.
2. Type your question. For example, "Why does this test expect 20 when the function returns 19?"
3. Press Enter to send both.

## If the code changed

The draft keeps the original text even if you edit those lines after adding them to your message. Look for these labels.

- **unsaved** means the file had unsaved edits when you added the selection.
- **stale** means the code at those lines no longer matches the selection.
- **missing** means the app couldn't read the file.

Need the latest version? Select the X on the preview to remove the old selection from your draft. Return to the file and add the current lines again.

## Next steps

- [Use the composer](/support/agents-and-models/use-the-composer)
- [Attach a file to a chat](/support/agents-and-models/attach-a-file-to-a-chat)
