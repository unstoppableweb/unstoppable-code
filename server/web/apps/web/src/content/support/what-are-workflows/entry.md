---
title: 'What are workflows?'
description: 'Workflows run work for you on a schedule, when you start them, or when something happens, in the desktop app on your computer.'
date: 2026-12-17
updated: 2026-12-28
author: drew-steadman
category: workflows
keywords:
  - what is a workflow
  - scheduled workflow
  - on demand workflow
  - pipeline
  - automation
  - how many workflows can run at once
heroImage: /support/workflows/what-are-workflows/hero.png
draft: false
---

A workflow is work that runs on your behalf. It can send a prompt to an agent at set times, chain prompts and scripts into a series of steps, or wait for something to happen and then let a chat continue.

Workflows run in the Unstoppable Code desktop app on your computer, so the app has to be open for them to start and to deliver their results.

## The three kinds

The app names each workflow by how it starts:

- **Scheduled** workflows run at set times, such as every weekday at 8:00, or once at a date and time you pick.
- **On demand** workflows are a saved series of steps that run when you start them. A schedule, an approved plan, a new task, a hook, or another tool can also start one.
- **Watcher** workflows wait for one event, such as a chat finishing its turn or a workflow run ending, then send a message to a chat so it can continue. Agents usually create them.

## Where to find them

Select **Workflows** in the sidebar. The page has three tabs:

- **Runs** shows what's running now in an **Active** table. Below it, a table for each day shows what started each run and how it ended, such as **Succeeded** or **Failed**. Runs of one workflow on the same day share a row, so open the row to see each run.
- **Schedule** shows upcoming runs on a calendar.
- **Library** lists your workflows. Open one to edit it, run it, or see its past runs.

To make a new one, open the **Schedule** tab and select **New workflow**, then **On a schedule** or **When you start it**. On **Runs** and **Library**, **New workflow** opens the editor for a workflow you start yourself. You can also ask **Orchestrator** to set one up in plain words.

## What a workflow can do

An on-demand workflow is a chain of steps. Each step can, for example, ask an agent, start a chat, send a message to a chat, run a script, ask you for input, or run another workflow. A step that asks you for input pauses the run and shows **Waiting for you** until you answer.

A workflow runs in one of these places:

- **No project**, the default for a new workflow. The run gets a scratch folder of its own, which is removed only when the run itself is removed.
- A project folder.
- A task. In a Code project, a task can be a worktree, a separate copy of your repository on its own branch.

## Limits

These defaults keep your computer from running too much at once:

| Limit                | Default     | Where to change it                                                          |
| -------------------- | ----------- | --------------------------------------------------------------------------- |
| Active workflow runs | 5           | **Settings** > **Advanced** > **Limits** > **Maximum active workflow runs** |
| Active chat turns    | 10          | **Settings** > **Advanced** > **Limits** > **Maximum active chat turns**    |
| Time for one step    | 360 minutes | The workflow's own definition                                               |

When the cap is reached, a workflow you start is refused and the app asks you to wait for one to finish. A scheduled run that is refused shows as **Failed** on the **Runs** tab, with an **Edit limit** button. A run that a hook starts usually waits in line instead. To change the caps, see [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

## What the app must be doing

- **Open.** Schedules start only while the app runs. A run missed while the app was closed or your computer slept is usually caught up once, not repeated for every missed time. See [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule).
- **Open until steps that use agents finish.** When you quit the app, a run with agent or chat steps pauses within about 10 seconds. Open the app again and check the run on the **Runs** tab.

By default, the app also checks each new run with an AI agent that reports on its health and time left. That check uses your models, so it has a cost. You can limit it to failed runs or turn it off. See [Monitor workflow runs](/support/workflows/monitor-workflow-runs).

## Related articles

- [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule)
- [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs)
- [Continue a chat when something finishes](/support/workflows/get-notified-with-watchers)
- [React to code events with hooks](/support/workflows/react-to-code-events-with-hooks)
- [Run workflows from outside the app](/support/workflows/run-workflows-from-outside-the-app)
