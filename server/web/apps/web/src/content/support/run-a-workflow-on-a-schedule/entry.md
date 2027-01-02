---
title: 'Run a workflow on a schedule'
description: 'Schedules run only while the desktop app is open. After missed times, the app usually runs the oldest one once and lists the rest as Missed.'
date: 2026-12-17
updated: 2027-01-01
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
4. Under **Target**, choose **Project** and pick one in the **Project** list. To run a saved workflow with no project, choose **No project** instead. The first choice under **Target**, **Bot**, sends a prompt to a Bot. It reads **Orchestrator** when Bots aren't available on your account.
5. For a project, choose a **Type**: **Chat** sends a prompt to an agent, and **Workflow** runs a saved workflow. For **Chat**, write the **Prompt**. For **Workflow**, or with **No project**, pick the workflow under **Workflow** and fill in its **Inputs**.
6. Open the **Trigger** section. Choose **Scheduled** for a repeating run, or **One-time** to run once on a **Date** and **Time**.
7. For a repeating run, choose when it runs under **Repeats**, such as **Every day** or **Every weekday**, and set the **Time**. Times use your computer's time zone. When Bots aren't available on your account, the editor has no **Repeats** and shows only the **Cron expression** field, so go on to the next step.
8. For any other pattern, choose **Custom** and set the **Cron expression**. Without Bots, set the **Cron expression** directly. To write it in plain words, select the button at the end of the field, describe the schedule, such as "every weekday at 8am", and select **Generate**. Check the **Next trigger** time under the field.
9. Select **Create workflow**.

To try it now, select **Run now**. To stop a schedule for a while, open **More actions** and choose **Turn off**. **Turn on** starts it again.

To see a schedule's past runs, open it from the **Library**. A schedule's own history goes back about 90 days and holds up to 1,000 runs.

You can also add a schedule to a saved workflow. Select **Workflows**, then **Library**, open the workflow, go to its **Trigger** tab, and select **Add schedule**.

## Approve a workflow for its schedules

When an agent writes or changes a saved workflow, its schedules may stop running that version. The workflow's **Trigger** tab then shows **Its schedules won't run this version yet.** Review the workflow, then select **Approve for schedules**. Saving the workflow yourself in the editor also approves it.

This applies to a workflow whose only start is **Workflow** (on its schedules), with no **Manual** start. A workflow that also has **Manual** keeps running on its schedules.

## What happens when a run is missed

The app checks its schedules every 30 seconds while it is open. Nothing starts while the app is closed. While your Mac or PC sleeps, nothing starts either. The app checks again soon after it wakes or opens.

When one or more run times passed in the meantime:

- The app starts **one** run, for the oldest missed time. When later times were missed too, the **Runs** tab shows this run as started by **Catch-up**.
- Every other missed time is listed as **Missed**, with "The app was not running". On the **Runs** tab, a day's runs of one schedule share a row, so open that row to see them. Select **Load more** if you don't see the day. Nothing runs for the missed times. The app lists up to 50 of them, and the last one says how many more were missed.
- The schedule then continues from the next time after now.

For example, a schedule that runs every hour and was missed for five hours runs once when you open the app. Its row on the **Runs** tab holds that run and four **Missed** ones.

A **One-time** schedule whose time passed while the app was closed usually runs once when you next open the app, then turns off.

### Times skipped after you quit the app

When you quit the app, its background service can keep working for a while, for example on a workflow run. If it's still working about 2 minutes later, it starts marking due times as **Skipped**. The run says "The app was not running when this was due, so it was skipped". Those times aren't caught up when you open the app again.

In version 1.36.x, a **One-time** schedule skipped this way turns off without running. Set a new time and make sure the schedule is on, or select **Run now**.

## When runs overlap or can't start

A schedule doesn't wait for its last run to finish. If that run's workflow is still going when the next time comes, another run starts beside it. Both count toward the cap on active workflow runs. An overlapping run is **Skipped** only when the previous run hasn't finished starting. It then shows "The previous run was still going, so this one was skipped".

When a schedule sends a message to an existing chat that is still busy, the message waits in that chat's queue. It's sent when the chat finishes. The run stays **Running** until the chat replies.

In versions after 1.36.x, a run that comes due while too many workflows are running waits for a free place. The schedule stays on, a **One-time** schedule too, and the app shows "Waiting for other workflows to finish". The run starts when another workflow finishes or you raise the cap. **Run now** is refused while every place is taken, and the schedule keeps waiting. If you turn off, edit or delete the schedule first, the old version doesn't run.

In version 1.36.x, a run that can't start because too many workflows are running shows as **Failed**, with "Couldn't start: too many workflows were running at once". Select **Edit limit** to change the cap. If the workflow ran more than once that day, open its row first. A **One-time** schedule that couldn't start for this reason stays off. Set a new time and make sure it's on, or select **Run now**.

## Next steps

- [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs)
- [Monitor workflow runs](/support/workflows/monitor-workflow-runs)
- [Schedule recurring tasks in Work](/support/work-without-code/schedule-recurring-tasks-in-work)
