---
title: 'Duplicate a scheduled workflow'
description: 'Choose Duplicate in the workflow library to copy a prompt and its schedule. The copy stays off until you turn it on.'
date: 2026-12-31
author: michael-campagnolo
category: workflows
keywords:
  - duplicate a scheduled workflow
  - copy a recurring task
  - run the same prompt twice a day
  - copy a workflow schedule
  - duplicate automation
  - copied workflow not running
heroImage: /support/workflows/duplicate-a-scheduled-workflow/hero.png
draft: false
---

Use **Duplicate** to run the same prompt at a second time without changing the original schedule. For example, if you get a project summary at 4:00 PM every weekday, you can add another at 9:00 AM for your morning meeting.

## Before you start

- **Desktop app only.** Open the [Unstoppable Code desktop app](/download).
- Start with a repeating schedule you created for a chat prompt. To set up your first repeating prompt, see [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule).

The copy keeps the original prompt and schedule but starts with its switch off. Past runs stay with the original.

## Make a copy

1. In the sidebar, select **Workflows**.
2. Select **Library**.
3. Enter the schedule's name in **Search workflows**.
4. On the schedule's row, open the three-dot menu.
5. Select **Duplicate**.

Look for a second row with `(Copy)` at the end of the name. If you duplicated `Project summary`, the new row reads `Project summary (Copy)`.

## Change when the copy runs

1. Open the three-dot menu on the row that ends in `(Copy)`.
2. Choose **Edit**.
3. Go to the **Trigger** tab.
4. If **Repeats** is set to **Every hour**, choose another preset or **Custom**. Choose the new time under **Time** when that field appears. When **Cron expression** appears, enter the full schedule. For example, `0 9 * * 1-5` means 9 AM every weekday.
5. Check **Next trigger** to see when the copy would run.
6. Select **Save**.
7. Return to **Library**.
8. Use the switch on the copy's row to turn it on.

To get both summaries, leave the original on and keep the desktop app open at 9:00 AM and 4:00 PM each weekday.

## If you can't find the copy

A filter that shows only workflows that are on hides the new copy. Clear the filters and search for the original name again.

If you see **Couldn't duplicate** followed by the schedule's name, check the error message before trying again. When the menu has no **Duplicate** option, [create a new schedule](/support/workflows/run-a-workflow-on-a-schedule) for the prompt instead.

## Next steps

- [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs)
- [What are workflows?](/support/workflows/what-are-workflows)
