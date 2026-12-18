---
title: 'Monitor workflow runs'
description: 'An AI agent checks each workflow run soon after it starts, then up to every 15 minutes until it ends or pauses, and bills your models. Turn it off in Settings.'
date: 2026-12-17
author: drew-steadman
category: workflows
keywords:
  - workflow advisor
  - monitor workflow runs
  - workflow monitoring tokens
  - turn off workflow monitoring
  - pipeline advisor cost
heroImage: /support/workflows/monitor-workflow-runs/hero.png
draft: false
---

Run monitoring is an AI agent that watches each workflow run and reports on it. It is on by default, and it uses your models, so it costs tokens or AI credits like any other agent.

It reports the run's health, how much time is likely left, and recommendations, then a final summary when the run ends. You see it in the run's details, in the **Workflow Advisor** section.

## Turn it on or off

Open **Settings**, select **Advanced**, and find **Monitor workflow runs** under **Agents**. It is on unless you turned it off.

Turning it off stops monitoring of new runs. A run that is already monitored may keep its monitor until the run ends.

With it off, you can still check one run when you want to: open the run's details and select **Run workflow advisor** in the **Workflow Advisor** section. On a monitored run, **Refresh Workflow Advisor** asks for a fresh check.

## When it checks

The monitor watches every new run, not only runs that fail. It also starts again when you resume a run or select **Try again** or **Start over**. For each run:

- The first check comes about 5 seconds after the run starts.
- The next checks come 2, 5, 10, and 15 minutes apart.
- After that, it checks every 15 minutes until the run ends or pauses. There is no limit on the number of checks.
- One last check runs when the run succeeds, fails, is canceled, or pauses.

When a run pauses, for example while it shows **Waiting for you**, the monitor makes that one last check and stops. A paused run costs nothing more while it waits. When you resume the run, monitoring starts again from the first check.

## What it reads

The app doesn't paste the run's logs into the monitor's prompt. It tells the agent where the run's folder is, with the run's status and why it paused, if it did. The agent then reads the run's files itself, with read-only access.

Each check continues the same conversation as the last one, so what the agent read before stays in its context. On a long run, each check carries more context than the one before.

## Which model it uses and who pays

The monitor uses the model in **Settings** > **Models** > **Per-task models** > **Workflow monitor**, not the models your workflow's steps use. It accepts Claude and Codex models only, and starts on a Codex model. You can't change its thinking level from settings.

It is billed like the app's other background tasks: on your own Claude or Codex sign-in, or on AI credits when the app is set to use them, for example with **Use credits automatically** after a usage limit. If your organization blocks the chosen model, the monitor skips the run.

When a run's details show its cost, the monitor appears as its own **Workflow Advisor** row, apart from the workflow's steps.

## Keep the cost down

- Turn off **Monitor workflow runs** if you don't read its reports. Start it by hand on the runs you care about.
- Choose a smaller, cheaper model for **Workflow monitor**.
- Expect the most checks on long runs. A run that keeps going is checked every 15 minutes. A paused run isn't checked again until you resume it.
- Run fewer long workflows at once. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

There is no setting to turn monitoring off for one workflow only.

## Related articles

- [What are workflows?](/support/workflows/what-are-workflows)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
