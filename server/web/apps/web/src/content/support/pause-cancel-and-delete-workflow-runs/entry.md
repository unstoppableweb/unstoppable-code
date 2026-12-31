---
title: 'Turn off schedules, cancel runs, and delete workflows'
description: 'Turn a schedule off, resume or cancel a run, and delete a workflow. Deleting keeps its past runs and their files, and paused runs can still resume.'
date: 2026-12-17
updated: 2026-12-28
author: drew-steadman
category: workflows
keywords:
  - cancel a workflow run
  - resume a paused workflow
  - delete a workflow
  - Workflow not found
  - turn off a schedule
  - stop a pipeline
heroImage: /support/workflows/pause-cancel-and-delete-workflow-runs/hero.png
draft: false
---

Turn off a schedule when you want it to stop for a while, cancel a run you no longer need, and delete a workflow you won't use again. Finish or cancel its paused runs before you delete it.

## Turn a schedule off and on

How you turn a schedule off depends on the kind of workflow.

For a **Scheduled** workflow:

1. Select **Workflows** in the sidebar, then **Library**, and open the workflow.
2. Open **More actions** and choose **Turn off**. The page shows **Off** beside the name.
3. To start it again, open **More actions** and choose **Turn on**.

For a saved workflow that you gave one or more schedules:

1. Open the workflow from **Library** and select its **Trigger** tab.
2. Under **Schedules**, turn off the switch beside each schedule you want to stop.

On a saved workflow's page, **More actions** > **Turn off** only hides the workflow from the lists where you pick a workflow to run. It doesn't stop its schedules, so use the switches under **Schedules**. A schedule that is off doesn't run.

## Why a run pauses

You don't pause a run yourself. A run pauses on its own when:

- A step asks you for input. The run shows **Waiting for you**.
- An agent's provider needs you to sign in again, or you reached a usage limit.
- You quit the app while the run had agent or chat steps.
- A provider was briefly unavailable. The run tries again on its own a few times, and you can also select **Resume**.

A paused run keeps its place. Nothing is lost while it waits.

A run that **Orchestrator**, a Bot, or one of their schedules started can resume without you. If only your own Claude or ChatGPT subscription's usage limit paused it, it resumes when the limit clears. If the limit came from the **Multi-account proxy**, resume the run yourself. If only quitting the app paused it, it usually resumes when you open the app again. A run you started with **Run now** doesn't resume by itself after you quit.

## Resume a paused run

1. Select **Workflows**, then **Runs**.
2. On the paused run, select **Respond**. The run's details open.
3. Answer the questions it asks, or select **Resume** when there is nothing to answer.

## Cancel a run

On the **Runs** tab, select **Cancel** on the run. When the run shows **Respond** instead, **Cancel** is in the run's menu. In a run's details, the same button reads **Stop**. The run then shows **Canceled**.

After a run fails or is canceled, its details may offer **Try again** or **Start over** to run it again. **Dismiss** in a finished run's menu removes it from the list. A run from a schedule, including one you start with **Run now**, has no **Dismiss**. When several runs of one workflow share a row, open the row first.

## Delete a workflow

1. Select **Workflows**, then **Library**, and open the workflow.
2. Open **More actions** and choose **Delete**.
3. Read the dialog and select **Delete**.

When you delete from the **Library** list, the dialog also says what else changes:

- "Deletes the workflow and its schedule." Its schedules go with it.
- "1 workflow that calls it will fail." Other workflows that run this one as a step stop working.

Deleting can't be undone, and it never stops a run.

If one of its schedules is starting a run at that moment, the app doesn't delete the workflow. It says "A schedule is running. Delete the workflow after the run finishes." (for a **Scheduled** workflow, "Activity is running. Disable it now and delete it after the run finishes."). Wait for the run to get going or finish, then delete again.

### What deleting keeps

Deleting removes the workflow and its schedules, but not the runs it started:

- Runs that started stay on the **Runs** tab.
- Each run's files stay on your computer, in the run's own folder.
- A paused run isn't stopped. It stays paused, and you can still resume it. It continues from the copy of the workflow saved with the run.
- A schedule's own records are deleted with it. That includes its **Missed** and **Skipped** rows and runs that couldn't start.

After the workflow is gone, **Try again** and **Start over** on its old runs fail with "Workflow not found." To keep things simple, answer or cancel its paused runs on the **Runs** tab before you delete a workflow.

## Next steps

- [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule)
- [Monitor workflow runs](/support/workflows/monitor-workflow-runs)
- [What are workflows?](/support/workflows/what-are-workflows)
