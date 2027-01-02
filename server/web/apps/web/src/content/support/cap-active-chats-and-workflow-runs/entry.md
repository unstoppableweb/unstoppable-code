---
title: 'Cap how many chats and workflow runs run at once'
description: 'Set a ceiling on active chat turns and workflow runs, and stop idle agent processes, in Settings > Advanced > Limits.'
date: 2026-12-09
updated: 2027-01-01
author: michael-campagnolo
category: troubleshooting
keywords:
  - limit concurrent chat turns
  - cap parallel workflow runs
  - agent idle timeout
  - app is slow or computer running hot
  - too many agents at once
  - already running workflow executions
heroImage: /support/troubleshooting/cap-active-chats-and-workflow-runs/hero.png
draft: false
---

When several chats and workflows run at the same time, your computer has to share CPU and memory across all of them. The app caps how many agent chat turns and workflow runs can run at once, and you can change those caps. You can also tell idle agents to shut down after a set number of minutes. Out of the box, up to 10 chat turns and 5 workflow runs can be active at once, and idle agents stop after 10 minutes.

## Before you start

- **Desktop app only.** These limits apply to chats and workflows that run on your computer.
- Make sure you are on the latest version of the app. See [Update the app](/support/troubleshooting/update-the-app).

## Set the caps

1. Open **Settings**, then select **Advanced** in the sidebar.
2. Scroll to the **Limits** section.
3. In **Maximum active chat turns**, type a whole number from 1 to 100, or clear the field for no cap. The default is 10.
4. In **Maximum active workflow runs**, type a whole number from 1 to 100, or clear the field for no cap. The default is 5.
5. Press Enter, or move focus off the field, to save.

## What you see at the cap

In version 1.36.x, the composer shows "Sending paused" when the chat cap is reached, and you can't send until a turn finishes. With the default cap, the message reads: "Unstoppable Code is at its limit of 10 concurrent chat turns, so wait for one to finish before sending another." The number matches your cap. When a running turn finishes, you can send again.

In versions after 1.36.x, the composer shows "Sending paused" at the chat cap and keeps your draft, unless this chat is already working. A message that is already in a chat's queue waits there with "Waiting because the maximum number of chats is running. Sends by itself when one finishes." It starts on its own, once, when a turn finishes, when you raise the cap, or when you clear the field. To take back a waiting message, remove it from the queue.

In those versions, schedules, and messages from a phone or another agent to a project chat, wait the same way. A message that a workflow sends isn't added to the chat until there is room. Some messages can't wait in the queue, such as one from a phone or an agent to a Bot. At the cap, they aren't sent, and the sender is told. A message from Slack or another connected channel to a Bot that isn't busy starts right away and counts toward the cap. An automatic retry starts right away and counts toward the cap. Agents that a chat delegates work to aren't counted.

Items already running when you lower a cap keep going. The new cap applies to the next item that tries to start.

High memory use can also hold new messages. In version 1.36.x, that happens only if you turned on **Pause new work when memory is low**. "Sending paused" then says "Memory pressure is high, so sends resume when active work finishes." You see the same message at the chat cap if memory use is high, even with the pause off. In versions after 1.36.x, the composer says messages are waiting for memory. See [Pause new work when your computer is low on memory](/support/troubleshooting/pause-new-work-when-memory-is-low).

Workflows behave differently at the cap, depending on how they start:

- A workflow you start yourself is refused. The app says, for example, "Unstoppable Code is already running 5 workflow executions. Wait for one to finish before starting another workflow." The number matches your cap.
- A workflow a hook starts waits in line by default, whenever any other workflow is running, and starts when it finishes. If the hook has **Allow workflow concurrency** turned on, it starts right away instead, so at the cap it fails to start.
- In versions after 1.36.x, a scheduled run waits for a free place and starts when another workflow finishes or you raise the cap. Until then, the schedule stays on and the app shows "Waiting for other workflows to finish". Several waiting runs start in the order they were due.
- In version 1.36.x, a scheduled run that can't start shows as **Failed** on the **Runs** tab in **Workflows**, with "Couldn't start: too many workflows were running at once". Select **Edit limit** on that run to open this setting. If the workflow ran more than once that day, open its row first.

## Stop idle agent processes

An agent process stays alive after a chat turn ends so the next message can resume without a cold start. That costs memory. **Stop idle agent processes after** tells the app how long to wait before closing an idle agent.

1. On the same **Advanced** page, under **Limits**, find **Stop idle agent processes after**.
2. Type a number of minutes from 1 to 120. The default is 10.
3. Press Enter, or move focus off the field, to save.

A chat resumes on your next message. The app starts the agent again.

## When it doesn't work

Chats or workflows still feel crowded? Lower the caps by one and watch for a few minutes. Items already running do not stop. The caps only apply to new starts.

## Next steps

For other settings on the same **Advanced** page, see [Settings worth reviewing](/support/getting-started/settings-worth-reviewing). To learn what counts as a workflow run, see [What are workflows?](/support/workflows/what-are-workflows)
