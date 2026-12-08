---
title: 'Unstoppable Code vs Diri Scheduled Workflows (2026): What Happens When the Mac Sleeps?'
seoTitle: 'Unstoppable Code vs Diri Scheduled Workflows (2026)'
description: 'Unstoppable Code vs Diri scheduled workflows for overnight jobs. See when Diri can wake a Mac and when a reusable workflow fits the job.'
date: 2026-12-07
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs diri scheduled workflows',
    'scheduled workflows',
    'diri scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-diri-scheduled-workflows/cover.webp
draft: false
---

**Choose Unstoppable Code to schedule a workflow you can also launch by hand. Choose Diri if a scheduled agent prompt needs to wake a sleeping Mac.**

## The Short Answer

| Step             | Unstoppable Code            | Diri                                      |
| ---------------- | --------------------------- | ----------------------------------------- |
| Choose the job   | A saved workflow or a chat  | An agent, folder and prompt               |
| Pick when to run | Create a Scheduled workflow | Set a time and configure wake or catch-up |
| Check the result | Open Workflows → Runs       | Read the schedule’s last-run status       |

## Start with an overnight job you can check in the morning

Suppose the team wants a daily report on new test failures. The report can wait until someone gets to the desk, but it should say which failures are new. On any laptop setup, ask what will actually happen if the machine is asleep at the scheduled time. A schedule that looks right during office hours may behave differently overnight.

## Set up a wake schedule in Diri

Open **Settings → Schedules**, create a schedule and write the prompt. Choose the agent and the folder it should use. If the Mac needs to wake for the job, enable the app’s wake helper and the switch for that schedule. The helper requires administrator approval once. Keep the lid open on a laptop, since Diri’s wake helper can wake a sleeping Mac only while the computer is still on and the lid is open. [Diri schedules](https://diri.sh/docs/scheduled-tasks/)

If the machine misses that time, Diri’s catch-up setting can start the newest missed run after the app is available again, within 12 hours with the default settings. Check the last-run line for whether the job started on time or caught up. That’s the first place to look if you arrive at your desk and the expected result is missing. [Diri missed runs](https://diri.sh/docs/scheduled-tasks/#missed-runs)

## Give a reusable job a time in Unstoppable Code

Open **Workflows** and save the steps you want to rerun. For example, a script can collect test output and an agent can explain the failures in it. Once you’re satisfied with the job on demand, choose **On a schedule** and point the schedule at that workflow. Use **Runs** to see what executed. Keep the Mac awake and leave the app open if the job needs to start overnight. [Workflows guide](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) · [Scheduled desktop workflow help](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

## Which one should you pick?

Pick Unstoppable Code if you want the same job available on demand and on the calendar, with steps that your team can inspect before giving the job a time. Pick Diri if the main requirement is running a prompt at a specific time on a sleeping Mac that meets the wake requirements.

Related reading · [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code) · [How the Workflows page is organized](/blog/categories/ai-agents/article/how-i-keep-automations-and-pipelines-in-one-place)

## Frequently Asked Questions

**Can Diri wake a Mac with the lid closed?** Diri’s documentation requires the lid to be open for a scheduled wake. Catch-up applies once the app is available again.

**Can Unstoppable Code schedule a multi-step job?** Yes. A Scheduled workflow can call an On demand workflow, which is a saved set of steps.

## Sources

Official sources checked December 7, 2026.

- [Diri schedules and the wake helper](https://diri.sh/docs/scheduled-tasks/)
- [Diri missed runs](https://diri.sh/docs/scheduled-tasks/#missed-runs)
- [Schedule a desktop workflow](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
