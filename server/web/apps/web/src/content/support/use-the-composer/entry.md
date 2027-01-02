---
title: 'Use the composer'
description: 'Write to an agent, attach files, choose plugins, schedule a message, run a terminal command, dictate, and queue or steer messages while the agent works.'
date: 2026-11-03
updated: 2027-01-01
author: drew-steadman
category: agents-and-models
keywords:
  - message box
  - attach files to a chat
  - schedule a message
  - run a terminal command from chat
  - voice dictation
  - queue a message while the agent works
  - stash a draft
heroImage: /support/agents-and-models/use-the-composer/hero.png
draft: false
---

The composer is the message box at the bottom of every chat and on **New task**. You use it the same way in Code projects and in Work in Unstoppable Code: write what you want, add what the agent needs, and send.

## Write and send

Type your message and press Enter to send it. Two characters do more:

- **@** lets you mention a file, so the agent reads it.
- **/** lists the skills and commands this chat can use.

The placeholder in an empty composer reminds you which of these work in that chat.

## Add files, plugins, and more

Select **+** in the composer to open its menu:

- **Files and folders** attaches a file or folder. You can also press ⌘U (Ctrl+U on Windows and Linux).
- **Linear** or **Jira** attaches an issue from that tracker. It appears once you've connected the tracker. To connect Linear, open **Settings**, select **Linear**, and enter your Linear API key. With both connected, the row reads **Issues** until the project is set to one of them. See [Connect Jira](/support/projects-and-repos/connect-jira).
- **Plugins** opens the **Plugins** dialog for this chat. Items that are on by default show **Global default** or **Project default**. Turn items on or off for this chat, then select **Save**. To add new ones, see [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins).
- **Plan mode**, in Code chats, has the agent write a plan for you to review before it changes anything. Choose it again to turn it off.
- **Schedule message** sends your message later. Pick a **Date** and **Time**, then select **Set schedule**.

On **New task**, the menu also offers **Workflow**, which runs the task through a saved series of steps instead of a chat.

When you write a long, multi-step request, the composer may suggest **Plan first?** Select **Plan first** to turn on Plan mode and keep your draft.

## Run a terminal command

In a Code chat, start your message with **!** to switch the composer to **Terminal mode**. Type a shell command and select **Run terminal command**. The command runs in a new terminal in the chat's worktree, not through the agent.

As you type, the composer suggests your project's scripts. Scripts you haven't approved yet are listed under **Not yet approved**.

## Dictate a message

Dictation works on macOS and Linux. Select the microphone button (**Dictate**) and start talking, or hold ⌃M (Ctrl+M on Linux) and let go when you're done. Tap ⌃M once to keep listening until you tap it again.

A sound plays as the microphone turns on, and your words appear at the cursor in light italics as you speak. Select **Keep** (the check) to put them in your draft, or **Discard** (the X, or Esc) to throw them away. Another sound plays when dictation turns off.

Dictation settings are in the **Dictation** section of **Settings**, on the **Voice** page.

The first time you select the microphone, the app downloads a one-time speech model. The composer shows **Getting voice ready** with the download's progress, then starts listening.

## Stash a draft for later

Version 1.36.x doesn't have this feature. In versions after 1.36.x, open **Settings** and select **Labs**. If the page lists **Prompt stash**, switch it on.

Press ⌘S (Ctrl+S on Windows and Linux), or select **+** and then **Stash draft**, to put the draft away and clear the composer. A stashed draft keeps its text and its @ file mentions. If the draft has attached files or code selections, send or remove them first. Each chat keeps its own stashed drafts, and in chats on this computer they stay after you quit and reopen the app. In a paired computer's chats, stashed drafts last only until you quit the app or the pairing ends. Stashing isn't available in cloud chats.

To bring one back, empty the composer and press ⌘S again, or select **+** and then **Restore stashed draft**. With one stashed draft, it goes straight back into the composer. With more, the **Stashed drafts** menu lists each one with its first words and when you saved it. Select a draft to restore it, or select **Delete stashed draft** (the trash can) to remove it. With the keyboard, use the arrow keys, Enter to restore, and Backspace to delete. After you delete one, **Undo** brings it back.

A chat holds up to 50 stashed drafts. To change the keys or turn the shortcut off, open **Settings**, select **Shortcuts**, and select **Stash or restore draft** under **Composer**. Without the shortcut, use the **+** menu, or press ⌘K (Ctrl+K on Windows and Linux) and choose **Stash or restore draft** in the command palette.

## Send messages while the agent works

You don't have to wait for the agent to finish. In most Claude and Codex chats on this computer, a message you send while the agent works steers the current turn by default, and the composer reads "Type to steer this reply…". In other chats it reads "Type to queue a follow-up message…", and what you send waits in a list above the composer. From there you can edit, reorder, or delete it, interrupt the turn, or, in a chat that can steer, steer it. To make Enter queue instead, change **When a turn is running** in **Settings** under **Models**. For Remote control in a browser, your account's **Appearance** page has its own **When a turn is running** row. For the details and which chats can steer, see [Steer or queue a message](/support/agents-and-models/steer-or-queue-a-message).

To stop the agent, select **Stop generation**, or press Esc twice.

## Choose the model and permissions

The composer also shows the chat's model, effort level, and approval mode. Select one to change it:

- To pick a model or effort level, see [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).
- To decide how often the agent asks before it acts, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).

## Next steps

- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
- [Start your first task](/support/getting-started/start-your-first-task)
