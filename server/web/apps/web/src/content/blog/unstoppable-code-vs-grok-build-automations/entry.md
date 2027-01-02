---
title: 'Unstoppable Code vs Grok Build (2026): When to Check for Flaky Tests'
seoTitle: 'Unstoppable Code vs Grok Build: Checking Flaky Tests'
description: 'Unstoppable Code vs Grok Build for checking flaky tests every weekday morning or every 30 minutes while you investigate a failure.'
date: 2026-12-30
updated: 2026-12-30
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs grok build',
    'flaky test monitoring',
    'weekday test checks',
    'grok build loop',
  ]
heroImage: /blog/unstoppable-code-vs-grok-build-automations/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) for a weekday report on flaky tests. Use [Grok Build](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md) if you're investigating a failure today and want an update every 30 minutes.**

## The Short Answer

| What matters        | [Unstoppable Code schedules](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) | [Grok Build background tasks](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md) |
| ------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When to check       | Every weekday at 8 a.m. local time                                                                  | Immediately, then every 30 minutes                                                                                                                                                      |
| What to plan around | The desktop app needs to be open and the computer awake                                             | Recurring tasks expire after seven days                                                                                                                                                 |
| How to stop         | Choose **Turn off**                                                                                 | Cancel using the task ID                                                                                                                                                                |

Say your team runs automated tests whenever someone proposes a code change. Occasionally a test fails, someone runs it again on exactly the same code and it passes. That's a flaky test.

You'd like to know how often that's happening before the morning meeting. Then one of those failures holds up a change you'd like to ship today.

For the morning meeting, you want to see which tests failed and passed on the same code across the project in the past day, even if the release went ahead.

## Set up the weekday report in Unstoppable Code

Start with the project open in the desktop app. The agent, the AI assistant doing the check, needs access to your test results and enough history to compare two runs of the same code.

Here's what I'd put in the prompt.

```text
Review the last 24 hours of automated test results for this project. Find tests that failed and then passed on the same version of the code. Give me the test name and links to both runs. Flag any failures that are still waiting on a rerun.
```

If you want the Monday report to cover the whole weekend, extend the time window so the agent sees the failures from Saturday as well as Sunday.

In the desktop sidebar, open **Workflows → Schedule**. Select **New workflow → On a schedule**. Name it _Weekday flaky test report_. Choose **Project** as the target and select your project. Set the type to **Chat** and paste in the prompt.

Now open **Trigger** and choose **Scheduled**. A cron expression is a short piece of text that tells the app when to run. Select the button at the end of **Cron expression**, enter `every weekday at 8am` and select **Generate**.

Check **Next trigger** before you save. It uses your computer's time zone. Select **Create automation**, then use [Run now](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) to see whether the agent can find the results you need.

## What if your laptop sleeps through 8 a.m.?

Say you close your laptop Thursday night and open it again Monday at 9 a.m. You've missed two weekday checks.

Unstoppable Code starts one [catch-up run](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule#what-happens-when-a-run-is-missed) for Friday, the oldest missed time. Monday's entry appears as **Missed** under **Runs**. Tuesday's schedule continues as usual.

That matters for this particular prompt. If you need Friday's results, ask for Friday's dates explicitly when you get back. A request for the last 24 hours leaves a gap.

## Check every 30 minutes in Grok Build

Back to the change you're trying to ship. Say it's pull request #123, the team's proposal to merge that change into the project. You want to follow its test results until the investigation wraps up this afternoon.

[Install Grok Build](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/README.md) and check the installation with `grok --version`. Open a terminal, the window where you type commands, and run `grok`. Sign in through your browser. Make sure the agent can read the project's test results.

Enter this [recurring prompt](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md) at the Grok Build prompt. Replace the project details with yours.

```text
/loop 30m Check automated test results for PR #123 in owner/repository. Report any test that failed and then passed on the same code revision. Link to both runs. Tell me when all checks pass so I can cancel the loop.
```

The first check runs immediately. Each subsequent check runs in a [separate background agent](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md) that can't see your conversation. That's why the project name and pull request number belong in the command even if you've spent all morning discussing them.

Ready to cancel? Press `Ctrl+G` to find the task ID, the identifier assigned to that loop. Ask Grok to use [`scheduler_delete`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md) with that ID to cancel it.

## Which one should you pick?

Suppose the change ships at noon. Would you still want a report tomorrow morning?

If yes, keep the [Unstoppable Code weekday schedule](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule). You're tracking a problem across the project.

If shipping the change settles the question, I'd use [Grok Build's 30-minute loop](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md) and cancel it at lunch.

## Frequently Asked Questions

**Will the Grok Build loop carry over to my next session?** The scheduler setting for keeping tasks across sessions defaults to off. Keep the session open during your investigation. Recurring tasks expire after seven days.

**What happens if yesterday's Unstoppable Code check is still running?** Another run can start alongside it. Both count toward the active-run limit. The app skips the overlap only while the previous run is still starting. Open Runs to check the previous run.

**Does Workflow Advisor check for flaky tests?** Workflow Advisor reports on how the workflow itself is running. Put the instructions for comparing test results in your scheduled prompt.

## Related reading

- [Follow a workflow run from your browser](/blog/categories/ai-agents/article/follow-a-workflow-run-from-your-browser)
- [Automate recurring agent work with workflows](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)

## Sources

Checked December 30, 2026

- [Background tasks and monitoring](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md)
- [Slash commands](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md)
- [Installation and getting started](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/README.md)
