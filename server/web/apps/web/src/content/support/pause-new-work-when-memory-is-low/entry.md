---
title: 'Pause new work when your computer is low on memory'
description: 'Turn on the memory-pressure guard in Unstoppable Code so new chat turns and workflow runs wait when tracked memory use reaches your threshold.'
date: 2026-12-09
updated: 2026-12-17
author: mike-standing
category: troubleshooting
keywords:
  - pause new chat turns when memory is low
  - memory pressure guard
  - low memory warning
  - set memory thresholds
  - stop new workflow runs
  - resource monitor warning
  - sending paused memory pressure is high
heroImage: /support/troubleshooting/pause-new-work-when-memory-is-low/hero.png
draft: false
---

Unstoppable Code can watch how much memory its tracked processes use and hold new chat turns and workflow runs until memory frees up. Already-running turns keep going. The guard is off until you turn it on.

## Before you start

- **Desktop app only.** The guard measures memory on the computer where the desktop app runs.
- Open **Settings** and select **Advanced** in the sidebar. The guard is in the **Limits** section of that page.

## Turn on the pause and set the thresholds

The guard uses two memory levels. **Warn at** is where a warning appears. **Pause at** is where new work holds. Both measure the memory used by the app, its background service, and the agent processes it runs. The defaults are 2 GiB for **Warn at** and 4 GiB for **Pause at**.

1. Scroll to the **Limits** section.
2. Turn on **Pause new work when memory is low**. Its description reads "Stop new chat turns and workflow runs from starting until memory frees up."
3. Set **Warn at** to the GiB of memory in use where you want the warning to show. The minimum is 1 GiB.
4. Set **Pause at** to the GiB of memory in use where you want new work to hold. The maximum is 1024 GiB.

**Warn at** must stay at least 1 GiB below **Pause at**. If a field won't take the number you want, change the other one first.

The defaults suit a light load. If you run many chats at once, raise **Pause at** so it leaves room for the operating system and your other apps.

## What you see when new work pauses

When memory use reaches **Pause at**, the composer shows "Sending paused" with "Memory pressure is high, so sends resume when active work finishes." Sending resumes when memory use falls below **Pause at**, usually as active work finishes.

If "Sending paused" says the app "is at its limit of" a number of concurrent chat turns, the chat cap paused sending, not memory. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

## Free memory faster at the pause point

Under the two thresholds, **Close idle Codex servers early at the pause point** is on by default. Its description reads "Frees memory sooner instead of waiting for the idle timeout." It affects Codex chats only.

After a Codex chat turn ends, the app keeps a helper running so your next message starts faster. That helper normally closes after **Stop idle agent processes after**, which is 10 minutes by default. With this switch on, idle Codex helpers close as soon as memory reaches **Pause at**.

## Where the warning appears

When memory use crosses **Warn at**, the memory reading in the resource monitor turns to a warning. The resource monitor sits just above **Settings** in the sidebar and shows live CPU and memory usage. To keep it visible, leave **Resource monitor in the sidebar** on, in the **System** section of the same page. It is on by default.

The thresholds drive this warning even when **Pause new work when memory is low** is off.

## When new work still doesn't pause

- Check that **Pause new work when memory is low** is on. Setting the thresholds alone does not pause anything.
- If you cannot save a threshold, check the other one. **Warn at** cannot be within 1 GiB of **Pause at** or above it.
- Already-running chat turns and workflow runs do not stop at the pause point. Wait for them to finish, or stop them yourself.

## Next steps

- [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs)
- [Show the resource monitor in the sidebar](/support/troubleshooting/show-the-resource-monitor-in-the-sidebar)
