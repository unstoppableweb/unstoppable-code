---
title: 'Unstoppable Code vs Jean (2026): Scheduled and Recurring Agent Runs'
seoTitle: 'Unstoppable Code vs Jean (2026): Scheduled Runs'
description: 'Unstoppable Code vs Jean for scheduled and recurring agent runs. Scheduled workflows, Watchers, Hooks and how Jean compares on timed triggers.'
date: 2026-12-08
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs jean',
    'scheduled agent runs',
    'recurring ai agent',
    'ai workflow schedule',
  ]
heroImage: /blog/unstoppable-code-vs-jean-scheduled-workflows/cover.webp
draft: false
---

**Choose Unstoppable Code when the run needs to start at a time you set. It can run a chat or a saved workflow once or on a recurring schedule. Choose Jean when you want Mr. Robot (beta) to poll eligible GitHub issues and draft plans.** [Unstoppable Code workflows overview](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows) · [Jean README](https://github.com/coollabsio/jean/blob/main/README.md)

## The Short Answer

| Job                         | Unstoppable Code                                                                                   | Jean                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Run a chat on a schedule    | A Scheduled workflow runs a chat or a saved workflow on a recurring schedule or once at a set time |                                                              |
| React to one event          | A Watcher waits for one event, then messages a chat                                                |                                                              |
| React to PR activity        | Hooks react to failing checks, merge conflicts or new review comments                              |                                                              |
| Run a saved series of steps | An On demand workflow runs steps such as agent tasks and scripts as one job                        |                                                              |
| Poll open GitHub issues     |                                                                                                    | Mr. Robot (beta) polls eligible open issues and drafts plans |

## Scheduled workflows versus event polling

A schedule can run a chat. To run a series of steps on the same timetable, save them as an On demand workflow and have the Scheduled workflow start it. [Unstoppable Code workflows overview](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)

In Jean, you can set how often Mr. Robot polls for eligible open GitHub issues in enabled projects and restrict those scans to the active hours you choose. General-purpose scheduling for chats or saved workflows remains unverified. [Mr. Robot developer guide](https://github.com/coollabsio/jean/blob/main/docs/developer/mr-robot.md) · [Jean scheduler source](https://github.com/coollabsio/jean/blob/4a3e46384b605912cb824ddf04e78af366d66c48/jean-core/src/auto_fix/scheduler.rs)

## Waiting on one event with Watchers and Hooks

A Watcher waits for one event, then messages a chat so the agent can continue. For pull request activity, set up a Hook in the project's settings to react to events such as a failing check or a new review comment. [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

## Where each one runs

Unstoppable Code has desktop builds for macOS, Windows and Linux. [Unstoppable Code downloads](https://unstoppable.ai/download)

Jean runs as a local desktop app or as a headless server on Linux amd64 or arm64. [Jean headless server guide](https://github.com/coollabsio/jean/blob/main/docs/headless-server.md)

## Which one should you pick?

If the time of day matters, keep the Unstoppable Code desktop app open so the workflow can start on time. [Unstoppable Code workflows overview](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)

## Frequently Asked Questions

**Can Unstoppable Code run an agent once at a set time?** Yes. Set up a one-time Scheduled workflow to run a chat or a saved workflow.

**What does Jean's Mr. Robot produce when it picks up an issue?** A plan. You can approve it in chat, or enable automatic approval and execution with full access. Mr. Robot developer guide

**Where can I see upcoming and past runs in Unstoppable Code?** The Schedule tab shows upcoming scheduled runs on a calendar. For past and active runs, open the Runs tab.

## Sources

- [Unstoppable Code support: How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), checked December 8, 2026.
- [Unstoppable Code support: Schedule recurring tasks in Work](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work), checked December 8, 2026.
- [Jean README](https://github.com/coollabsio/jean/blob/main/README.md), checked December 8, 2026.
- [Jean headless server guide](https://github.com/coollabsio/jean/blob/main/docs/headless-server.md), checked December 8, 2026.
