---
title: 'Continue a chat when something finishes'
description: "A watcher waits for one event, such as a chat's turn or a workflow run ending, then messages a chat so its agent continues. It doesn't alert you."
date: 2026-12-17
updated: 2026-12-24
author: drew-steadman
category: workflows
keywords:
  - watch this chat
  - tell me when the build finishes
  - watcher did not fire
  - Agent send acceptance could not be confirmed
  - wake up a chat later
heroImage: /support/workflows/get-notified-with-watchers/hero.png
draft: false
---

A watcher waits for one event, then sends a message to a chat so the agent there can pick up where it left off. Use one when a chat should continue after something else finishes, such as another chat's turn, a workflow run, or a pull request's checks.

A watcher messages a chat, not you. To get an alert yourself, see [Turn on phone notifications](/support/remote-and-teams/turn-on-phone-notifications) and [Fix a missing desktop notification](/support/troubleshooting/test-desktop-notifications).

## Before you start

- Watchers deliver their messages from the Unstoppable Code desktop app, so keep it open. A timed watcher that comes due while the app is closed fires when you open the app again.

## What a watcher can wait for

- A workflow run that pauses or finishes.
- A hook that runs on its own. A hook you run by hand with **Run** doesn't count.
- Another chat that finishes its turn, or a new chat that starts in a project.
- A run of a scheduled workflow that completes.
- GitHub workflow runs or pull requests that change.
- A set time, from 1 to 60 minutes away.
- A command that the app runs every so often, until it passes or fails. It checks every 5 seconds to 60 minutes, up to 100 times.

## Let an agent set one up

Agents create most watchers. Ask in a chat or in **Orchestrator** in plain words, for example:

- "Tell me when the checks on my pull request finish."
- "When the release workflow ends, summarize what failed."
- "Check the build again in 10 minutes."

The agent sets up the watcher and ends its turn. When the event happens, the watcher sends the chat a message, and the agent continues.

## Watch a chat yourself

1. While a task's chat is working, select **Watch this chat**, the eye button beside the turn's timer.
2. In **Chat watchers**, choose which Orchestrator chat to **Notify** when this chat finishes its current turn.
3. Optionally, add a follow-up instruction for the notified chat.
4. Select **Add watcher**.

The same dialog lists the watchers on this chat. Use **Edit** to change a follow-up instruction, **Delete** to remove a watcher, or **Jump to chat** to open the chat it notifies.

## Find your watchers

Select **Workflows**, then **Runs**. A watcher that is waiting shows **Watching** in the **Active** table. Later ones show **Fired** or **Delivery failed**. To list only watchers, select **Filter**, then **Kind**, then **Watcher**. A chat that a watcher will notify shows an **Active watchers** button.

A watcher stops when you delete it, or when you remove its task or project. Archiving the chat it notifies doesn't remove the watcher, but the watcher can't deliver its message to an archived or deleted chat.

If a message can't be delivered, the app tries again a few times. After that, the watcher shows **Delivery failed**. Ask the agent to check again or set up a new watcher.

## When a chat is busy

If the chat that a watcher notifies is in the middle of a turn, the message waits in that chat's queue and is sent when the turn ends. The same message isn't queued twice.

## When a message can't be confirmed

An agent or a workflow step that sends a message to another chat may stop with this error:

"Agent send acceptance could not be confirmed; do not resend this input."

The app couldn't confirm that the other chat took the message, but it may have arrived. Don't resend it right away:

1. Open the chat the message was for, and check its transcript and its queue.
2. If the message is there, it arrived. Don't send it again.
3. If the chat is busy, wait for its turn to end, then check again.
4. Send the message again only if it still hasn't arrived.

## Next steps

- [React to code events with hooks](/support/workflows/react-to-code-events-with-hooks)
- [What are workflows?](/support/workflows/what-are-workflows)
- [Steer or queue a message](/support/agents-and-models/steer-or-queue-a-message)
