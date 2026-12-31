---
title: 'Steer or queue a message'
description: 'Write to an agent while it works. Most Claude and Codex chats take your message mid-turn by default; others queue it. Choose Steer or Queue in Settings.'
date: 2026-12-17
updated: 2026-12-28
author: drew-steadman
category: agents-and-models
keywords:
  - steer the agent mid-turn
  - queue a follow-up message
  - interrupt the current turn
  - when a turn is running
  - steer by default
  - the reply came back empty
heroImage: /support/agents-and-models/steer-or-queue-a-message/hero.png
draft: false
---

You don't have to wait for an agent to finish before you write to it. A message you send while it works can steer the turn in progress: the agent takes it in and keeps working. Or it can wait in a queue until the turn ends. You can also stop the turn and send a message right away.

## Before you start

- Steering works in most Claude and Codex chats. In other chats, your message waits in the queue. The table under "Which chats can steer" lists them by harness.

## Choose what Enter does while the agent works

The **When a turn is running** setting decides what happens when you press Enter while a turn runs:

- **Steer** is the default. Its description reads "Claude and Codex can get your message while they work, and other agents get it when they finish."
- **Queue** keeps your message waiting until the agent finishes.

To change it in the desktop app, open **Settings**, select **Models**, and find **When a turn is running** under **Composer**. Your choice applies to every chat on this computer that can steer.

On the web, your account's **Appearance** page has its own **When a turn is running** row, below **Chat detail**. It applies when you use Remote control from a browser, not to the desktop app.

Even with **Steer** chosen, a message waits in the queue when another message is already waiting, or while the app is still loading or saving your choice.

## Send a message while the agent works

1. While the agent works, type in the composer. Its placeholder says what Enter will do: "Type to steer this reply…" or "Type to queue a follow-up message…".
2. Press Enter.

In the desktop app, press ⌘↵ (Ctrl+Enter on Windows) instead of Enter to send the message the other way: with **Steer** chosen it queues, and with **Queue** chosen it steers. This works only in a chat that can steer, when no other message is waiting.

A steered message shows **Steering…** until the agent takes it, then appears in the chat with a **Steered** label. The first time you steer, the message may read "Messages are now steered by default." instead, with **Change** to pick **Steer** or **Queue** without opening **Settings**.

If the agent can't take a steer, the message goes back to the queue and says why, such as "Couldn't steer: the agent is running a review. Sends after this reply." When the app has no reason to show, the row reads "Sends as soon as the agent can take it."

## Manage queued messages

A queued message appears in a list above the composer and sends when the current turn ends. Before it goes out, you can:

- Drag it by its handle (**Drag to reorder**) to change the order, or open **More actions** (•••) and choose **Move up** or **Move down**.
- Open **More actions** (•••) and choose **Edit message**. The message opens in the composer's place with **Cancel** and **Save**, and your draft comes back afterwards.
- Open **More actions** (•••) and choose **Delete** to remove it.

Each queued message also has buttons that act on the turn in progress:

- **Steer** hands the message to the agent during its current turn.
- **Interrupt** stops the current turn and sends this message right away.

The second button changes its label when the chat isn't in the middle of a turn:

- **Try again** sends the message now, when nothing is running but the message is still waiting, or when sending it failed.
- **Run now** sends the message without waiting for background work to finish. The row explains: "Sends when background work finishes, so your new settings can apply. Run now sends it without them."

When a button can't act yet, it shows as unavailable, and its tooltip says why, such as "Available when the current step finishes". A message that changes the chat's plugins or tools can't steer. Its tooltip, **Steering unavailable**, asks you to interrupt the turn or wait for it to finish.

## Which chats can steer

Steering depends on the harness, the agent program that runs the chat, not on how you pay. Claude and Codex chats on AI credits or an AI gateway can steer too.

| Chat                                       | Steer | Interrupt |
| ------------------------------------------ | ----- | --------- |
| Claude chats                               | Yes   | Yes       |
| Codex chats                                | Yes   | Yes       |
| Local Ollama models on Codex (the default) | Yes   | Yes       |
| Local Ollama models on Claude Code         | No    | Yes       |
| Cursor and other harnesses                 | No    | Yes       |

In a chat that can't steer, a queued message shows **Interrupt** and **More actions** with no **Steer** button. If your account has cloud chats, they queue what you type, even on Claude or Codex.

When you follow a chat from a browser with [Remote control](/support/remote-and-teams/use-remote-control), the setting in your account's **Appearance** page applies to chats in Work in Unstoppable Code. In other chats, what you type waits in the queue, and **Steer** on a queued message appears when the chat on your computer can steer.

## Stop the agent

To stop the agent without sending anything, select **Stop generation** in the composer, or press Esc twice.

## If a reply comes back empty

When a turn ends without any reply, tool result, or file change, the chat shows **The reply came back empty.** Choose what to do:

- **Resume** has the agent pick up where it stopped.
- **Try again** sends your message again. It's off when the turn already ran tools, because it could repeat work that's done.
- **Report this** opens a form to report the empty reply to us.

In versions after 1.36.1, a turn that another chat, a Bot, or a watcher started can end without a reply, and it doesn't show this notice. Version 1.36.1 can show it for those turns too, and you can close it. A message from a workflow or an automation still shows it, and so does a hook's prompt. If you get the notice after your own message that needed no answer, close it. Nothing is lost.

## Next steps

- [Use the composer](/support/agents-and-models/use-the-composer)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
- [Use Remote control from a browser or phone](/support/remote-and-teams/use-remote-control)
