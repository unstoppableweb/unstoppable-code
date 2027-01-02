---
title: 'Start a Bot on a schedule or trigger'
description: 'Run a Bot on a schedule, or start it when a pull request changes, an email arrives, a webhook is called, or someone messages it on Telegram.'
date: 2026-12-30
updated: 2027-01-01
author: drew-steadman
category: agents-and-models
keywords:
  - bot schedule routine
  - bot triggers github gmail webhook
  - bot telegram
  - new trigger
  - bot events chat
heroImage: /support/agents-and-models/start-a-bot-on-a-schedule-or-trigger/hero.png
draft: false
---

A Bot starts when you message it. You can also start it on a schedule, or when something happens in GitHub, Gmail, a webhook, or Telegram. This article covers version 1.36.x of the desktop app.

## Before you start

- **Desktop app only.** Bots run on your computer.
- Create the Bot first. See [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot).

In a browser or on another computer with Remote control, a Bot's schedules and triggers are read-only.

## Open a Bot's triggers

1. Select the gear in the Bot's page header, or **Settings** in the Bot's menu in the sidebar.
2. Go to the **Triggers** tab.

The tab lists everything that starts the Bot. **You message me** is always on. Each schedule and trigger has its own row, with a switch to turn it on or off, and **Edit** or **Delete** where they apply.

## Add a schedule

1. Select **New trigger**, then **Schedule**. The **Workflows** editor opens with the Bot as the target.
2. Under **Repeats**, choose when it runs, such as **Every weekday**, and set the **Time**.
3. Write the **Prompt** the Bot gets on each run.
4. Select **Create workflow**.

Under **Run in**, **Primary chat** is the default, so each run posts in the Bot's **Primary chat**. Times use your computer's time zone. A scheduled run can't ask you anything, so a step that the Bot's mode would ask about stops the run there.

A run waits if the Bot uses your Claude or ChatGPT subscription and that subscription is at its usage limit. It starts once when the limit clears, if the app is open. Until then, the schedule's row in the **Library** in **Workflows** shows, for example, "Waiting for Claude reset". **Orchestrator**'s schedules wait the same way. If you quit the app while a run waits, that run can be skipped. See [Times skipped after you quit the app](/support/workflows/run-a-workflow-on-a-schedule#times-skipped-after-you-quit-the-app).

## Add a trigger

Select **New trigger** and choose a source:

- **GitHub** reacts to pull requests from worktrees in the Bot's pinned projects that you opened or were asked to review: **CI failed**, **PR merged**, and **Review requested**. Connect GitHub first. If the Bot has no pinned project, pick one in the dialog.
- **Gmail** starts the Bot on **New email** that matches every filter you set (**From**, **Subject has**, **Label**). With no filter, any new email in your inbox counts, but email that was already there doesn't. It's checked every 10 minutes while the app is open. Because anyone can send email, these runs are read-only. Gmail triggers need Gmail connected in Claude and your own Claude sign-in, and don't work with AI credits, an AI gateway, or a Claude API key.
- **Webhook** gives the Bot a URL that any service can call with a POST request of up to 64 KB. The request body becomes the event. Anyone with the URL can start the Bot, and unlike Gmail runs, these follow the Bot's mode, so keep the URL private. If it leaks, select **Regenerate URL**: anything using the old URL stops working.

  The first time, the app asks you to select **Set up this computer**. That lets your other devices and agents reach and control this computer, including running commands, and you can turn it off in **Settings** under **Remote control**.

- **Telegram** answers Telegram messages that start with the Bot's name, with the **Answer Telegram messages** switch. Connect Telegram first, as in [Start work from Telegram](/support/messaging-and-webhooks/start-work-from-telegram).

The menu can list other sources, which this article doesn't cover. Routines that came with a template stay off until you turn them on. Trigger events arrive in a chat named **Events** beside the Bot's **Primary chat**.

## Orchestrator's triggers

**Orchestrator** has a **Triggers** tab too, and **Pinned projects** on its **General** tab. Pins list it under those projects, and it still works in every project.

## Next steps

- [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode)
- [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule)
- [Start work from Telegram](/support/messaging-and-webhooks/start-work-from-telegram)
