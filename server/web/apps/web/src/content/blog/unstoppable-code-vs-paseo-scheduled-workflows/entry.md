---
title: 'Unstoppable Code vs Paseo Scheduled Workflows (2026): When the Next Run Needs the Same Chat'
seoTitle: 'Unstoppable Code vs Paseo Scheduled Workflows (2026)'
description: 'Unstoppable Code vs Paseo scheduled workflows for follow-up prompts. Compare a Paseo heartbeat with an existing chat or a reusable scheduled workflow.'
date: 2026-12-07
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paseo scheduled workflows',
    'scheduled workflows',
    'paseo scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-paseo-scheduled-workflows/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to schedule a chat or a saved workflow in Workflows. Choose Paseo when an existing agent needs a recurring nudge while it follows a long-running job.**

## The Short Answer

| Step                  | Unstoppable Code                          | Paseo                                   |
| --------------------- | ----------------------------------------- | --------------------------------------- |
| Start a recurring job | Set a Scheduled workflow                  | Set a schedule for a fresh agent        |
| Keep previous context | Choose an existing chat in a Work project | Attach a heartbeat to an existing agent |
| Stop following up     | Manage the schedule in Workflows          | Manage or remove the heartbeat          |

## Decide whether the next run needs yesterday’s conversation

A daily digest can start from scratch. When you’re following one build through several attempts, the next check may need to know which failure the agent investigated before it can tell you what changed.

## Send a heartbeat to an existing Paseo agent

Paseo calls a recurring prompt to one existing agent a **heartbeat**. Start the agent in the workspace that owns the build, then set up a heartbeat to send the check-in prompt back to that agent. Paseo’s CLI lets you create a heartbeat for the agent ID you want to check in on. The same docs show how to remove a heartbeat when the build stops needing attention. [Paseo Schedules](https://paseo.sh/docs/schedules) · [Paseo CLI](https://paseo.sh/docs/cli)

For a separate job, such as a clean issue digest each morning, create a Paseo schedule. It starts a fresh agent on the time pattern you chose, with the prompt and repository configured on the schedule. Use the fresh run when old conversation history would bring along instructions from an earlier job. [Paseo Schedules](https://paseo.sh/docs/schedules)

## Choose the target in Unstoppable Code

In **Workflows**, create a Scheduled workflow and decide what will run. In a Work project, a chat schedule can start a new chat each time or send the prompt to an existing conversation. That choice is useful when the report needs its previous discussion. When the recurring job needs several steps, point the schedule at the saved workflow instead. [Recurring tasks in Work](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) · [How Workflows work](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

Try the first prompt while the build is running. If the agent reports only that it’s still running, make the check more specific by asking for a link and whatever changed since its last report. Remove the follow-up when the build finishes.

## Which one should you pick?

Use Paseo if the recurring job belongs to a single build conversation in an existing agent workspace. Use Unstoppable Code if you want to choose a chat or an entire saved workflow in Workflows. A team can use the latter to schedule a report after it has agreed on how the report is produced.

Related reading · [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code) · [How the Workflows page is organized](/blog/categories/ai-agents/article/how-i-keep-automations-and-pipelines-in-one-place)

## Frequently Asked Questions

**What’s the difference between a Paseo schedule and a heartbeat?** A schedule starts a new agent each time. A heartbeat sends prompts to the same existing agent.

**Can an Unstoppable Code schedule use an existing chat?** Yes. In a Work project, choose Existing chat when configuring a scheduled chat.

## Sources

Official sources checked December 7, 2026.

- [Paseo Schedules](https://paseo.sh/docs/schedules)
- [Paseo CLI](https://paseo.sh/docs/cli)
- [Recurring tasks in Work](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
