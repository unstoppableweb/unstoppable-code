---
title: 'Run a workflow on a schedule'
description: 'Schedules run only while the desktop app is open. After missed times, the app runs the oldest one once and lists the rest as Missed.'
date: 2026-12-17
author: drew-steadman
category: workflows
keywords:
  - schedule a workflow
  - missed scheduled run
  - catch-up run
  - schedule did not run while computer was asleep
  - approve for schedules
  - cron automation
heroImage: /support/workflows/run-a-workflow-on-a-schedule/hero.png
draft: false
---

A scheduled workflow runs at the times you choose, or once at a date and time you pick. Use one for a morning summary, a nightly check of a repository, or any saved workflow you want to run without starting it yourself.

## Before you start

- Schedules start only while the Unstoppable Code desktop app is open. See [What happens when a run is missed](#what-happens-when-a-run-is-missed).
- To run a saved series of steps, save it in the **Library** first. See [What are workflows?](/support/workflows/what-are-workflows)

## Create a schedule

1. Select **Workflows** in the sidebar, then **Schedule**.
2. Select **New workflow**, then **On a schedule**.
3. Give it a **Name**.
4. Under **Target**, choose **Project** and pick one in the **Project** list. To run a saved workflow with no project, choose **No project** instead. The first choice under **Target** sends a prompt to Orchestrator.
5. For a project, choose a **Type**: **Chat** sends a prompt to an agent, and **Workflow** runs a saved workflow. For **Chat**, write the **Prompt**. For **Workflow**, or with **No project**, pick the workflow under **Workflow** and fill in its **Inputs**.
6. Open the **Trigger** section. Choose **Scheduled** for a repeating run, or **One-time** to run once on a **Date** and **Time**.
7. For a repeating run, set the **Cron expression**. To write it in plain words, select the button at the end of the field, describe the schedule, such as "every weekday at 8am", and select **Generate**. Check the **Next trigger** time under the field. Times use your computer's time zone.
8. Select **Create automation**.

To try it now, select **Run now**. To stop a schedule for a while, open **More actions** and choose **Turn off**. **Turn on** starts it again.

You can also add a schedule to a saved workflow. Select **Workflows**, then **Library**, open the workflow, go to its **Trigger** tab, and select **Add schedule**.

## Approve a workflow for its schedules

When an agent writes or changes a saved workflow, its schedules may stop running that version. The workflow's **Trigger** tab then shows **Its schedules won't run this version yet.** Review the workflow, then select **Approve for schedules**. Saving the workflow yourself in the editor also approves it.

This applies to a workflow whose only start is **Workflow** (on its schedules), with no **Manual** start. A workflow that also has **Manual** keeps running on its schedules.

## What happens when a run is missed

The app checks its schedules every 30 seconds while it is open. Nothing starts while the app is closed. While your Mac or PC sleeps, nothing starts either. The app checks again soon after it wakes or opens.

When one or more run times passed in the meantime:

- The app starts **one** run, for the oldest missed time. When later times were missed too, the **Runs** tab shows this run as started by **Catch-up**.
- Every other missed time is listed as **Missed**, with "The app was not running", further down the **Runs** tab. Select **Load more** if you don't see them. Nothing runs for them. The app lists up to 50 of them, and the last one says how many more were missed.
- The schedule then continues from the next time after now.

For example, a schedule that runs every hour and was missed for five hours runs once when you open the app, and shows four **Missed** rows.

A **One-time** schedule whose time passed while the app was closed runs once when you next open the app, then turns off.

If the schedule's previous run is still going when its next time comes, that time shows as **Skipped**, with "The previous run was still going, so this one was skipped".

When a schedule sends a message to an existing chat that is still busy, the message waits in that chat's queue and is sent when the chat finishes. The run stays **Running** until the chat replies, so a later time can show as **Skipped**.

A run that can't start because too many workflows are running shows as **Failed**, with "Couldn't start: too many workflows were running at once". Select **Edit limit** to change the cap.

## Next steps

- [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs)
- [Monitor workflow runs](/support/workflows/monitor-workflow-runs)
- [Schedule recurring tasks in Work](/support/work-without-code/schedule-recurring-tasks-in-work)
