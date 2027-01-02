---
title: 'Pause new work when your computer is low on memory'
description: 'Unstoppable Code can hold new chat turns and workflow runs while memory is high. Turn the pause on or off, and see how it works in your version.'
date: 2026-12-09
updated: 2027-01-01
author: mike-standing
category: troubleshooting
keywords:
  - pause new chat turns when memory is low
  - memory pressure is high
  - messages waiting for memory
  - delayed waiting for memory
  - low memory warning
  - set memory thresholds
heroImage: /support/troubleshooting/pause-new-work-when-memory-is-low/hero.png
draft: false
---

When its memory use runs high, Unstoppable Code can hold new chat turns and workflow runs until memory frees up. Chats that are already running keep going.

The pause changes after version 1.36.x, which means 1.36.2 and any other version that starts with 1.36. To see which version you have, open **Settings** and select **About**.

- [Version 1.36.x](#version-136x): the pause is off until you turn it on, and you choose the level where it starts.
- [Versions after 1.36.x](#versions-after-136x): the pause is on by default, and held work starts on its own.

## Before you start

- **Desktop app only.** The pause watches memory on the computer where the desktop app runs, and holds only work that starts there. Workflows scheduled in the cloud aren't affected.
- Open **Settings** and select **Advanced** in the sidebar. The switch is in the **Limits** section of that page.

## Version 1.36.x

1. Scroll to the **Limits** section.
2. Turn on **Pause new work when memory is low**. Its description reads "Stop new chat turns and workflow runs from starting until memory frees up."
3. Set **Warn at** to the memory use, in GiB, where the resource monitor in the sidebar shows a warning. The default is 2 GiB.
4. Set **Pause at** to the memory use where new work holds. The default is 4 GiB.

Both levels measure the memory used by the app, its background service, and the agent processes it runs. The resource monitor uses **Warn at** even when the pause is off.

**Warn at** must stay at least 1 GiB below **Pause at**. If a field won't take the number you want, change the other one first.

When memory use reaches **Pause at**, the composer shows "Sending paused" with "Memory pressure is high, so sends resume when active work finishes." You can send again when memory use falls below **Pause at**. If you see this message with the pause off, you've reached the [chat cap](/support/troubleshooting/cap-active-chats-and-workflow-runs) while memory use is high. A run scheduled on this computer that comes due during the pause fails with "Couldn't start: memory was low".

**Close idle Codex servers early at the pause point** is on by default. After a Codex chat turn ends, the app keeps a helper running so your next message starts faster. With this switch on, idle Codex helpers close as soon as memory use reaches **Pause at**.

## Versions after 1.36.x

When the memory of the app or its background service runs high, the app holds new chat turns, queued messages, and scheduled runs. Nothing you send is lost. Held work starts on its own, in order, once memory drops. When the app is closed, the background service still watches its own memory.

### Turn the pause on or off

1. Scroll to the **Limits** section.
2. Turn **Pause new work when memory is low** on or off. Its description reads "New chats, queued messages and scheduled runs wait while memory is high, then start on their own. Running chats keep going."

The app decides when memory is high. You don't set a level for the pause. If you turn it off, new work starts even when memory is high, and the app is more likely to run out of memory with many chats running at once.

### What you see when work waits

In a chat with a held message, the composer shows "1 message waiting for memory", or the number of messages waiting, with "Memory is high, so new turns wait while running ones finish." Each held message in the queue reads "Starts when memory frees up. Nothing is lost." You can keep typing and sending. New messages join the queue.

Other chats show nothing unless they have held messages too.

A message you send from a paired device to a chat that isn't running anything still starts right away, even while memory is high.

A run scheduled on this computer that comes due while memory is high shows **Delayed · waiting for memory** in the Library. It runs once when memory frees up and never counts as a failed run. Scheduled runs wait only for the app's own memory, unless they are already queued behind a running chat.

### Start a held message now

Select **Start now** on the notice, or on the first held message in the queue. It starts the oldest held message in that chat right away. The others keep waiting. Starting work while memory is high can slow the app down or make it run out of memory, so use it for a message you need now.

### The resource monitor's memory levels

The resource monitor sits just above **Settings** in the sidebar and shows live CPU and memory use for the app and the agents it runs. Its memory levels are under **Resource monitor in the sidebar**, in the **System** section of the same page:

- **Warn at** is where the memory reading turns to a warning. The default is 2 GiB.
- **High at** is where it shows memory as high. The default is 4 GiB.

**Warn at** must stay at least 1 GiB below **High at**. If a field won't take the number you want, change the other one first. These levels only change the resource monitor. They don't hold any work.

**Close idle Codex servers early when memory is high** is in the **Limits** section, below **Pause new work when memory is low**, and on by default. After a Codex chat turn ends, the app keeps a helper running so your next message starts faster. That helper normally closes after **Stop idle agent processes after**, which is 10 minutes by default. With this switch on, idle Codex helpers close as soon as memory reaches **High at**.

## When work stays held

- New work starts once running chats finish and memory drops. Stop a chat you don't need to free memory sooner.
- If "Sending paused" says the app "is at its limit of" a number of concurrent chat turns, the chat cap paused sending, not memory. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

## Next steps

- [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs)
- [Show the resource monitor in the sidebar](/support/troubleshooting/show-the-resource-monitor-in-the-sidebar)
