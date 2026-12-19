---
title: 'Monitor workflow runs'
description: 'An AI agent checks your workflow runs on your models. Choose All runs, Failed runs only, or Off in Settings, and see what each check sends.'
date: 2026-12-17
updated: 2026-12-18
author: drew-steadman
category: workflows
keywords:
  - workflow advisor
  - monitor workflow runs
  - workflow monitoring tokens
  - turn off workflow monitoring
  - monitor failed workflow runs only
  - pipeline advisor cost
heroImage: /support/workflows/monitor-workflow-runs/hero.png
draft: false
---

Run monitoring is an AI agent that checks your workflow runs and reports on them. By default it checks every run, and it uses your models, so it costs tokens or AI credits like any other agent.

It reports the run's health, how much time is likely left, and recommendations, then a final summary when the run ends. You see it in the run's details, in the **Workflow Advisor** section.

## Choose which runs it checks

Open **Settings**, select **Advanced**, and find **Monitor workflow runs** under **Agents**. Choose one:

- **All runs** checks each run as it starts, while it runs, and when it ends. This is the default.
- **Failed runs only** checks a run once, after it fails. Runs that succeed or are canceled cost nothing.
- **Off** checks a run only when you start a check yourself.

A change applies to runs that start after it, so a run that is already monitored may keep its monitor until it ends. A run that started under **Failed runs only** isn't checked if you switch to **Off** before it fails.

In every mode, you can check a run yourself. Open the run's details and select **Run workflow advisor** in the **Workflow Advisor** section. On a monitored run, the refresh button asks for a fresh check. Its tooltip reads **Refresh Workflow Advisor** while the run is going and **Re-run Workflow Advisor** after it ends.

When you check a running run that wasn't monitored, what follows depends on the mode:

- **All runs**: the monitor keeps checking the run until it ends.
- **Failed runs only** or **Off**: the check happens once.

A run that started under **Failed runs only** keeps waiting for a failure after a check you start.

## When it checks

With **All runs**, the monitor checks every new run, not only runs that fail. It also starts again when you resume a run or select **Try again** or **Start over**. For each run:

- The first check comes about 5 seconds after the run starts.
- The next checks come 2, 5, 10, and 15 minutes apart.
- After that, it checks every 15 minutes until the run ends or pauses. There is no limit on the number of checks.
- One last check runs when the run succeeds, fails, is canceled, or pauses.

When a run pauses, for example while it shows **Waiting for you**, the monitor makes that one last check and stops. A paused run costs nothing more while it waits. When you resume the run, monitoring starts again from the first check.

With **Failed runs only**, the monitor makes one check when a run ends, and only if it failed.

## What it reads

Each check sends the agent one summary of the run, built by the app, instead of the run's files. It holds:

- The run's status, and why it paused if it did.
- Each job's and step's status, timings, retries, exit code, and error, with each error cut to 600 characters.
- The health summary from the monitor's last report.
- The end of the logs of failed steps, then of running or paused steps: up to eight logs, 6,000 characters each.

It leaves out step outputs, environment variables, workflow inputs, and the prompts in the workflow's steps. A log tail can still show text a step printed. The app removes the secrets it recognizes before it sends the summary. The agent has no tools, so it can't open your files or run commands.

Each check starts a new conversation with a fresh summary, so checks don't grow as a run goes on. The summary is sized to the model's context window, up to about 24,000 tokens. Failed and running jobs come first, and the summary notes what it left out. If the window is too small to fit the summary and a reply, the check is skipped with "Workflow Advisor was skipped". The message asks you to choose a model with a larger context window, and automatic checks of that run stop. A run keeps the model it was first checked with, so a new model helps only runs that haven't been checked yet.

## Which model it uses and who pays

The monitor uses the model in **Settings** > **Models** > **Per-task models** > **Workflow monitor**, not the models your workflow's steps use. It accepts Claude and Codex models only, and starts on a Codex model. You can't change its thinking level from settings.

It is billed like the app's other background tasks: on your own Claude or Codex sign-in, or on AI credits when the app is set to use them, for example with **Use credits automatically** after a usage limit. If your organization blocks the chosen model, the monitor skips the run.

When a run's details show its cost, the monitor appears as its own **Workflow Advisor** row, apart from the workflow's steps.

## Keep the cost down

- Set **Monitor workflow runs** to **Failed runs only** to get one report when a run fails and nothing for runs that succeed. Choose **Off** if you don't read its reports, and start a check by hand on the runs you care about.
- Choose a smaller, cheaper model for **Workflow monitor**. It applies only to runs that haven't been checked yet. A model with a very small context window can't fit the run summary, and its checks are skipped.
- With **All runs**, expect the most checks on long runs. A run that keeps going is checked every 15 minutes, though each check stays about the same size. A paused run isn't checked again until you resume it.
- Run fewer long workflows at once. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

There is no setting to monitor one workflow differently from the rest.

## Related articles

- [What are workflows?](/support/workflows/what-are-workflows)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
