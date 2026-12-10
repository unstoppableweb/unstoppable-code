---
title: 'Cap how many chats and workflow runs run at once'
description: 'Set a ceiling on active chat turns and workflow runs, and stop idle agent processes, in Settings > Advanced > Limits.'
date: 2026-12-09
author: michael-campagnolo
category: troubleshooting
keywords:
  - limit concurrent chat turns
  - cap parallel workflow runs
  - stop idle agent processes
  - agent idle timeout
  - Unstoppable Code advanced settings
  - computer running hot
  - too many agents at once
heroImage: /support/troubleshooting/cap-active-chats-and-workflow-runs/hero.png
draft: false
---

When several chats and workflows run at the same time, your computer has to share CPU and memory across all of them. You can set a ceiling on how many agent chat turns and workflow runs are allowed to run at once, and tell idle agents to shut down after a set number of minutes. Once a cap is hit, a new start is refused with a message that asks you to wait for one of the running items to finish.

## Before you start

Make sure you are on the latest version of the app. See [Update the app](/support/troubleshooting/update-the-app).

## Set the caps

1. Open **Settings**, then select **Advanced** in the sidebar.
2. Scroll to the **Limits** section.
3. In **Maximum active chat turns**, type a whole number from 1 to 100, or clear the field for no cap.
4. In **Maximum active workflow runs**, type a whole number from 1 to 100, or clear the field for no cap.
5. Press Enter, or move focus off the field, to save.

With a cap of 3, a fourth start is refused while three are running. The app shows a message asking you to wait for one to finish. Items already running when you lower the cap keep going; the new cap only applies to the next item that tries to start.

## Stop idle agent processes

An agent process stays alive after a chat turn ends so the next message can resume without a cold start. That costs memory. **Stop idle agent processes after** tells the app how long to wait before closing an idle agent.

1. On the same **Advanced** page, under **Limits**, find **Stop idle agent processes after**.
2. Type a number of minutes from 1 to 120.
3. Press Enter, or move focus off the field, to save.

A chat resumes on your next message; the app spins the agent back up.

## When it doesn't work

Chats or workflows still feel crowded? Lower the caps by one and watch for a few minutes. Items already running do not stop; the caps only apply to new starts.

## Next steps

For other settings on the same **Advanced** page, see [Settings worth reviewing](/support/getting-started/settings-worth-reviewing).
