---
title: 'Unstoppable Code vs Buzz (2026): Scheduled Workflows'
seoTitle: 'Unstoppable Code vs Buzz: Scheduled Workflows'
description: 'Unstoppable Code vs Buzz for a Monday handoff: schedule a summary of project notes or post a standing reminder in a shared channel.'
date: 2026-12-13
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    unstoppable code vs buzz,
    buzz scheduled workflows,
    schedule recurring agent tasks,
  ]
heroImage: /blog/unstoppable-code-vs-buzz-scheduled-workflows/cover.webp
draft: false
---

**Pick Unstoppable Code if you need a Monday handoff draft from last week’s project notes and want to ask the agent about it in the same chat. Pick Buzz if your team writes the handoff together and needs a standing reminder in its project channel.** A Buzz relay is the server that hosts the workspace and runs the schedule. [Unstoppable Code scheduling guide](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) · [Buzz README](https://raw.githubusercontent.com/block/buzz/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) · [Buzz workflow schema](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/schema.rs)

## The short answer

| Monday handoff           | Unstoppable Code                     | Buzz                              |
| ------------------------ | ------------------------------------ | --------------------------------- |
| What you set up          | A scheduled prompt in a Work project | A YAML workflow for a channel     |
| What needs to be running | The desktop app                      | The Buzz relay                    |
| What you check on Monday | A draft in the project chat          | A reminder in the project channel |

## Draft the handoff from project notes in Unstoppable Code

If last week’s notes are already in a folder without a Git repository, open Work mode and use **Add project → Use a folder** to bring them into a Work project. Create a scheduled workflow in **Workflows** and target the project. Choose a fresh chat for each run and set the schedule for Monday morning. [Create a Work project](https://unstoppable.ai/support/work-without-code/create-a-work-project) · [Schedule recurring tasks in Work](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

Try this prompt with a folder that has dated notes.

> Read last week’s handoff notes. For each decision, include the source filename. List open questions at the end. If the notes leave a decision unresolved, say so.

Use **Run now** to preview the draft and check one decision against its source file. If the date range is ambiguous, spell out which dates or filenames the agent should look for. You can reply in the resulting project chat to ask where a particular decision was recorded. [Unstoppable Code scheduling guide](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

## Ask for handoff updates in a Buzz channel

With a working relay and permission to create workflows in the destination channel, save a definition as `handoff.yaml`. Give it a `name`. Under `trigger`, set `on: schedule` and use `cron: "0 14 * * MON"` for Mondays at 14:00 UTC. Under `steps`, add one list item with `id: remind` and `action: send_message`. Set its `text` to “Please post last week’s decisions and any open questions here before the handoff.” [Buzz workflow schema](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/schema.rs)

With the Buzz command-line tool authenticated to your relay, run `buzz workflows create --channel CHANNEL_UUID --yaml - < handoff.yaml`. Replace `CHANNEL_UUID` with the destination channel’s ID. The hyphen tells the command to read the definition from standard input. [Buzz CLI flags](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-cli/src/lib.rs) · [Buzz CLI workflow creation](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-cli/src/commands/workflows.rs)

To check the timer before Monday, use a separate test channel and set the cron expression for an upcoming UTC minute. Create the test workflow and look for the message in that channel after the relay checks for due runs. [Buzz scheduler](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/lib.rs) · [Buzz message action](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/executor.rs)

## Which schedule fits your Monday?

Work backward from the meeting. If the handoff needs a draft by 9 a.m., give yourself time to read it and make sure the desktop app will be open early enough. If teammates will supply the updates in Buzz, set the message far enough ahead for people to answer and convert the meeting time to UTC when setting the schedule. [Unstoppable Code scheduling guide](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) · [Buzz workflow schema](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/schema.rs)

## Frequently Asked Questions

**What happens if I close Unstoppable Code before the scheduled run?** The scheduling guide says a run that comes due while the desktop app is closed runs once when you reopen the app. Unstoppable Code scheduling guide

**Does the Buzz reminder read my project notes?** The example posts the text you supply in the send_message step. The request in that message is for teammates to supply the updates. Buzz message action

## Sources

- [Unstoppable Code scheduling guide](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) and [Work project setup](https://unstoppable.ai/support/work-without-code/create-a-work-project), checked December 13, 2026.
- Buzz commit `832ff39a3cd0ee568ef76ca80148d37e056e9acd`, checked December 13, 2026. [README](https://raw.githubusercontent.com/block/buzz/832ff39a3cd0ee568ef76ca80148d37e056e9acd/README.md) · [schema](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/schema.rs) · [scheduler](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/lib.rs) · [message executor](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-workflow/src/executor.rs) · [CLI flags](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-cli/src/lib.rs) · [CLI workflow creation](https://github.com/block/buzz/blob/832ff39a3cd0ee568ef76ca80148d37e056e9acd/crates/buzz-cli/src/commands/workflows.rs).
