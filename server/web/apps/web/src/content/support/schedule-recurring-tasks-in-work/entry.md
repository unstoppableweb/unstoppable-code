---
title: 'Schedule recurring tasks in Work'
description: 'Have an agent run a Work task on a schedule, such as a daily summary, a weekly research digest, or a reminder, with a scheduled workflow.'
date: 2026-10-22
updated: 2026-12-17
author: drew-steadman
category: work-without-code
keywords:
  - schedule a recurring task
  - daily summary
  - weekly research digest
  - recurring reminder
  - Cowork automation
heroImage: /support/work-without-code/schedule-recurring-tasks-in-work/hero.png
draft: false
---

Work in Unstoppable Code can run a task for you on a schedule. A scheduled workflow sends the same prompt to an agent at the times you choose, such as a summary every morning, a research digest every Monday, or a reminder before a weekly meeting.

## Before you start

- **Desktop app only.** Scheduled workflows run in the desktop app, so keep it open.
- [Install the desktop app](/support/getting-started/install-the-app) if you haven't yet.
- If run times pass while the app is closed or your computer sleeps, the task runs once when the app is open again, not once for each missed time. See [What happens when a run is missed](#what-happens-when-a-run-is-missed).
- Create a Work project for the task. See [Create a Work project](/support/work-without-code/create-a-work-project).

## Create the scheduled workflow

1. Select **Workflows** in the sidebar, then the **Schedule** tab.
2. Select **New workflow**, then **On a schedule**. The editor opens on its **Definition** section.
3. Give it a **Name**, such as "Morning summary".
4. Under **Target**, choose **Project**. Then choose your Work project in the **Project** list.
5. Leave **Type** on **Chat**.
6. Under **Run in**, choose where each run goes:
   - **New chat each run** starts a new task in your Work project every time.
   - **Existing chat** keeps adding to one task. Pick it under **Work Entry** (the app's name for a task here), then pick a **Chat** in it, or **New chat** to start a fresh chat in that task each run.
7. In **Prompt**, write what the agent should do each time, the way you would ask in a chat.
8. Open the **Trigger** section. Choose **Scheduled** for a task that repeats, or **One-time** to run it once on a **Date** and **Time** you pick.
9. For a repeating task, set when it runs. The **Cron expression** field is set to every day at 9:00 to start. To change it, select the button at the end of the field, describe the schedule in plain words, such as "every weekday at 8am", and select **Generate**. Check the **Next trigger** time under the field. Times use your computer's time zone.
10. Select **Create automation**.

To try it without waiting, select **Run now** at the top of the editor. Each run shows up in your Work project, where you can read the result and reply to the agent. Runs are also listed on the **Runs** tab in **Workflows**, and the **Schedule** tab shows upcoming runs on a calendar.

## What happens when a run is missed

Schedules start only while the app is open. When run times passed while it was closed or your computer was asleep:

- The task runs once, for the oldest missed time. When more than one time was missed, the **Runs** tab shows that run as started by **Catch-up**.
- The other missed times show as **Missed**, with "The app was not running", further down the **Runs** tab. Select **Load more** if you don't see them. Nothing runs for them.
- A **One-time** task whose time passed runs once when you open the app, then turns off.
- If the last run is still going when the next time comes, that time shows as **Skipped**.
- When a run sends to an **Existing chat** that is still busy, the message waits in that chat's queue and is sent when the chat finishes. The run keeps going until the chat replies, so a later time can show as **Skipped**.

For more on schedules, see [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule).

## Prompt ideas

- **Daily summary:** "Read the notes in this project and summarize what changed yesterday. List any open questions."
- **Weekly research:** "Find this week's news about electric bikes and write a one-page digest with links to the sources."
- **Reminder:** "Remind me to send the team status update. Draft it from this week's notes so I can edit it."

A summary or reminder that uses your email or calendar needs those tools connected first. See [Connect your tools to Work](/support/work-without-code/connect-tools-to-work).

## Send one message later

To send a single message to a chat at a set time, without a workflow, select **+** in the chat's message box and choose **Schedule message**.

## Next steps

To keep scheduled tasks easy to find, see [Organize a Work project](/support/work-without-code/organize-a-work-project). To look back at earlier runs, see [Find past chats and files](/support/work-without-code/find-past-chats-and-files). To turn off or delete a schedule, see [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs).
