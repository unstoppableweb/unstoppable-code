---
title: 'Use the composer'
description: 'Write to an agent, attach files, choose plugins, schedule a message, run a terminal command, dictate, and queue or steer messages while the agent works.'
date: 2026-11-03
updated: 2026-12-03
author: drew-steadman
category: agents-and-models
keywords:
  - message box
  - attach files to a chat
  - schedule a message
  - run a terminal command from chat
  - voice dictation
  - queue a message while the agent works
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

- **Files and folders** attaches a file or folder. You can also press ⌘U (Ctrl+U on Windows).
- **Linear** attaches a Linear issue. It appears once you've connected Linear.
- **Plugins** opens the **Plugins** dialog for this chat. Items that are on by default show **Global default** or **Project default**. Turn items on or off for this chat, then select **Save**. To add new ones, see [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins).
- **Plan mode**, in Code chats, has the agent write a plan for you to review before it changes anything. Choose it again to turn it off.
- **Schedule message** sends your message later. Pick a **Date** and **Time**, then select **Set schedule**.

On **New task**, the menu also offers **Workflow**, which runs the task through a saved series of steps instead of a chat.

When you write a long, multi-step request, the composer may suggest **Plan first?** Select **Plan first** to turn on Plan mode and keep your draft.

## Run a terminal command

In a Code chat, start your message with **!** to switch the composer to **Terminal mode**. Type a shell command and select **Run terminal command**. The command runs in a new terminal in the chat's worktree, not through the agent.

As you type, the composer suggests your project's scripts. Scripts you haven't approved yet are listed under **Not yet approved**.

## Dictate a message

Dictation works on macOS and Linux. Select the microphone button (**Dictate**) and start talking, or hold ⌃M (Ctrl+M on Linux) and let go when you're done. Tap ⌃M once to keep listening until you tap it again. A sound plays as the microphone turns on, and your words appear at the cursor in light italics as you speak. Select **Keep** (the check) to put them in your draft, or **Discard** (the X, or Esc) to throw them away. Another sound plays when dictation turns off. Dictation settings are in **Settings** under **Dictation**.

The first time you select the microphone, the app downloads a one-time speech model. The composer shows **Getting voice ready** with the download's progress, then starts listening.

## Send messages while the agent works

You don't have to wait for the agent to finish. While it works, the composer reads "Type to queue a follow-up message…", and whatever you send waits in a list above the composer. Each queued message offers:

- **Steer**, where the chat supports it, hands the message to the agent during its current turn.
- **Send now** stops the current turn and sends the message.
- **More actions** (•••) has **Edit message** and **Delete**.

When you edit a queued message, it opens in the composer's place with **Cancel** and **Save**, and whatever you were typing comes back afterwards. If the agent can't take a message mid-turn, it shows "Sends as soon as the agent can take it." To change the order, drag a message by its handle.

To stop the agent, select **Stop generation**, or press Esc twice.

## Choose the model and permissions

The composer also shows the chat's model, effort level, and approval mode. Select one to change it:

- To pick a model or effort level, see [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).
- To decide how often the agent asks before it acts, see [Choose an approval mode](/support/agents-and-models/choose-an-approval-mode).

## Next steps

- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
- [Start your first task](/support/getting-started/start-your-first-task)
