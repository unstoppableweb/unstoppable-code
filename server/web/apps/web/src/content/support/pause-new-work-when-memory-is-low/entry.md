---
title: 'Pause new work when your computer is low on memory'
description: 'Turn on the memory-pressure guard in Unstoppable Code so new chat turns and workflow runs wait when tracked memory use reaches your threshold.'
date: 2026-12-09
author: mike-standing
category: troubleshooting
keywords:
  - pause new chat turns when memory is low
  - memory pressure guard
  - low memory warning
  - set memory thresholds
  - stop new workflow runs
  - resource monitor warning
heroImage: /support/troubleshooting/pause-new-work-when-memory-is-low/hero.png
draft: false
---

Unstoppable Code can watch how much memory its tracked processes use and hold new chat turns and workflow runs until memory frees up. Already-running turns keep going.

## Before you start

Open **Settings**. Open the **Advanced** page in the sidebar. The memory-pressure guard lives in the **Limits** section near the bottom of that page.

## Turn on the pause and set the thresholds

The guard uses two memory levels. **Warn at** is where you want a warning to appear. **Pause at** is where new work should hold. Both thresholds measure resident memory used by tracked app and agent processes, including the associated daemon.

1. Scroll to the **Limits** section.
2. Turn on **Pause new work when memory is low**. The description reads: Stop new chat turns and workflow runs from starting until memory frees up.
3. Set **Warn at** to the GiB of memory in use where you want the warning to show. Minimum is 1 GiB.
4. Set **Pause at** to the GiB of memory in use where you want new work to hold. Maximum is 1024 GiB.

**Warn at** must stay at least 1 GiB below **Pause at**. The number fields enforce that: the warn field's maximum is one less than the pause value, and the pause field's minimum is one more than the warn value. If the fields won't take the number you want, change the other one first.

Choose thresholds that leave room for the operating system and other applications. Check their memory use separately when choosing a limit.

## Free memory faster at the pause point

Under the two thresholds, turn on **Close idle Codex servers early at the pause point**. Its description reads: Frees memory sooner instead of waiting for the idle timeout. This affects Codex chats only. A Codex server is a background helper the app keeps running after a chat turn ends so your next message can start without a cold start, and it normally stays open for the idle timeout you set in the row above the thresholds, which can be several minutes of held memory before the server closes on its own. With the switch on, each idle Codex server closes as soon as the **Pause at** threshold is reached, so memory frees faster.

## Where the warning appears

When **Warn at** is crossed, the warning shows in the resource monitor pill at the top of the sidebar, above **Settings**. To keep that pill visible, open the **System** section of **Advanced** and leave **Resource monitor in the sidebar** switched on. The pill shows live CPU and memory usage. Its memory number turns to a warning as soon as the **Warn at** threshold is crossed. For other settings on the same page worth a look, see [Settings worth reviewing](/support/getting-started/settings-worth-reviewing).

## When new work still doesn't pause

- If the pause doesn't seem to trigger, check that **Pause new work when memory is low** is on. Setting the thresholds alone is not enough.
- If you cannot save a threshold, check the other one. **Warn at** cannot be within 1 GiB of **Pause at** or above it.
- Already-running chat turns and workflow runs do not stop at the pause point. Wait for them to finish, or stop them yourself, before new work can start again.
- If the thresholds are missing from your Advanced page, [update the app](/support/troubleshooting/update-the-app) and come back to this page.
