---
title: 'Steer or queue a message'
description: 'Send a message while the agent works. It waits in a queue, and you can steer it into the current turn, interrupt the turn, edit it, or delete it.'
date: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - steer the agent mid-turn
  - queue a follow-up message
  - interrupt the current turn
  - send now button
  - steer by default
  - the reply came back empty
heroImage: /support/agents-and-models/steer-or-queue-a-message/hero.png
draft: false
---

You don't have to wait for an agent to finish before you write to it. A message you send while it works waits in a queue, and you decide whether it waits for the turn to end, joins the turn in progress, or stops the turn.

## Before you start

- Steering works in chats that run on Claude Code or Codex. Other chats queue your message and can interrupt the turn, but can't steer. The table under "Which chats can steer" lists them.

## Queue a message

1. While the agent works, type in the composer. Its placeholder reads "Type to queue a follow-up message…".
2. Press Enter. Your message appears in a list above the composer and waits there.
3. Leave it in the list to send it when the current turn ends.

To change a queued message before it goes out:

- Drag it by its handle (**Drag to reorder**) to change the order.
- Open **More actions** (•••) and choose **Edit message**. The message opens in the composer's place with **Cancel** and **Save**, and your draft comes back afterwards.
- Open **More actions** (•••) and choose **Delete** to remove it.

## Steer or interrupt the current turn

Each queued message has buttons that act on the turn in progress:

- **Steer** hands the message to the agent during its current turn. The agent takes it in and keeps working, so you can correct its course without stopping it.
- **Interrupt** stops the current turn and sends this message right away.

The second button changes its label when the chat isn't in the middle of a turn:

- **Try again** sends the message now, when nothing is running but the message is still waiting, or when sending it failed.
- **Run now** sends the message without waiting for background work to finish. The row explains: "Sends when background work finishes, so your new settings can apply. Run now sends it without them."

When a button can't act yet, it shows as unavailable, and its tooltip says why, such as "Available when the current step finishes". A message that changes the chat's plugins or tools can't steer. Its tooltip, **Steering unavailable**, asks you to interrupt the turn or wait for it to finish.

If the agent can't take a message mid-turn, the row reads "Sends as soon as the agent can take it."

## Which chats can steer

Steering depends on the harness, the agent program that runs the chat, not on how you pay. Claude and Codex chats on AI credits or an AI gateway can steer too.

| Chat                                       | Steer | Interrupt |
| ------------------------------------------ | ----- | --------- |
| Claude chats                               | Yes   | Yes       |
| Codex chats                                | Yes   | Yes       |
| Local Ollama models on Codex (the default) | Yes   | Yes       |
| Local Ollama models on Claude Code         | No    | Yes       |
| Cursor and other harnesses                 | No    | Yes       |

In a chat that can't steer, a queued message shows **Interrupt** and **More actions** with no **Steer** button. Nothing else on the screen explains the difference. When you follow a chat from a browser with [Remote control](/support/remote-and-teams/use-remote-control), **Steer** appears when the chat on your computer can steer.

**Settings** under **Labs** also lists **Steer by default**, which is off unless you turn it on. Turning it on doesn't change how the composer sends messages: they still wait in the queue, and **Steer** on a queued message is how you steer.

## Stop the agent

To stop the agent without sending anything, select **Stop generation** in the composer, or press Esc twice.

## If a reply comes back empty

When a turn ends without any reply, tool result, or file change, the chat shows **The reply came back empty.** Choose what to do:

- **Resume** has the agent pick up where it stopped.
- **Try again** sends your message again. It's off when the turn already ran tools, because it could repeat work that's done.
- **Report this** opens a form to report the empty reply to us.

Sometimes the agent had nothing to say, for example after a message that needed no answer. Then close the notice. Nothing is lost.

## Next steps

- [Use the composer](/support/agents-and-models/use-the-composer)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
- [Use Remote control from a browser or phone](/support/remote-and-teams/use-remote-control)
