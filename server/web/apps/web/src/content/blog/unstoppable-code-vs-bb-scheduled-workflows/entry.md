---
title: 'Unstoppable Code vs bb Scheduled Workflows (2026): When a Script Should Check First'
seoTitle: 'Unstoppable Code vs bb Scheduled Workflows (2026)'
description: 'Unstoppable Code vs bb scheduled workflows for recurring CI triage. Compare a reusable workflow with a script that starts an agent only when it finds work.'
date: 2026-12-07
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs bb scheduled workflows',
    'scheduled workflows',
    'bb scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-bb-scheduled-workflows/cover.webp
draft: false
---

**Choose Unstoppable Code to put an existing multi-step workflow on a schedule. Choose bb when you want a server-side check to decide whether a coding agent should start.**

## The Short Answer

| Step              | Unstoppable Code                  | bb                                        |
| ----------------- | --------------------------------- | ----------------------------------------- |
| Set the cadence   | Choose On a schedule in Workflows | Set the automation schedule and time zone |
| Start the job     | Launch a chat or another workflow | Run an agent or start with a script       |
| See what happened | Open Runs in Workflows            | Read the automation run history           |

## Start with the job the timer should do

Suppose your team wants a short report on failed CI runs before stand-up. Write down what the report needs to contain: a link to the failed run and the first useful error. Then decide what should happen on a quiet morning. A clean run might be worth recording, or you might prefer to avoid starting an agent at all. That decision affects how you build the schedule.

## Run a script first in bb

In bb, use an automation with a script to check for work. Its official guide walks through polling CI and opening an agent thread only when the check finds a failure. The automation runs on the bb server you operate. Put any credentials the check requires on that server and confirm the script can read the CI result there. [bb scheduling guide](https://getbb.app/guides/run-an-agent-on-a-schedule)

Set the cadence in the time zone that matters to the team. For a CI poll, inspect how an empty result appears in the run history, then check what happened the first time it finds a failure. That gives you examples of both paths before you depend on the schedule. [bb source repository](https://github.com/get-bb/bb)

## Schedule the whole workflow in Unstoppable Code

In Unstoppable Code, start in **Workflows**. Build the on-demand workflow first if you need several steps, such as a script to collect logs followed by an agent step that reads them. Once you have a workflow worth repeating, go to **Schedule**, create a new workflow and choose **On a schedule**. A scheduled workflow can run a chat or another workflow. Use **Runs** to look back at the work. [Unstoppable Code workflow guide](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

The part I’d test by hand is the report. Have someone who wasn’t on call try to find the failing check from the report alone. If they have to open the entire build log to work out what happened, fix the workflow while it’s still easy to run on demand. Then give it a place on the calendar.

## Which one should you pick?

Use Unstoppable Code if your team already has a reviewed set of steps and wants to run them on a cadence from the same workflow library. Use bb if the job begins with a cheap script on your bb host and you want the agent to run only when the script finds something to investigate.

Related reading · [How the Workflows page is organized](/blog/categories/ai-agents/article/how-i-keep-automations-and-pipelines-in-one-place) · [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)

## Frequently Asked Questions

**Can bb run a script before an agent starts?** Yes. The script checks CI first and starts an agent thread only when it finds a failure.

**Can Unstoppable Code schedule a workflow I already use?** Yes. A Scheduled workflow can launch another workflow. The Workflows area also shows the run history.

## Sources

Official sources checked December 7, 2026.

- [bb scheduling guide](https://getbb.app/guides/run-an-agent-on-a-schedule)
- [bb source repository](https://github.com/get-bb/bb)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
