---
title: 'Create and run a Bot'
description: 'Create a Bot for a standing job, pin it to projects, and start it on a schedule or from GitHub, Gmail, a webhook, or Telegram.'
date: 2026-12-23
author: drew-steadman
category: agents-and-models
keywords:
  - bots
  - new bot template
  - bot schedule routine
  - bot triggers github gmail webhook
  - custom orchestrator
heroImage: /support/agents-and-models/create-and-run-a-bot/hero.png
draft: false
---

A Bot is an assistant you name and give a standing job, such as reviewing pull requests or writing a daily standup summary. It works across your projects by starting and watching tasks in them, and it can start on a schedule or when something happens. This article covers version 1.35.0 of the desktop app.

A Bot is not a project chat. A project chat works in one project, and in a Code project in one worktree (a separate copy of the repository on its own branch). A Bot lives in the **Bots** section of the sidebar and hands work to your projects. **Orchestrator** is the default Bot, and every Bot you create works the same way, with its own name, instructions, and job.

## Before you start

- **Desktop app only.** Bots run on your computer.
- Bots must be available on your account. When they are, the sidebar has a **Bots** section. If you hid it, select **More**, then **Customize sidebar**, turn on **Bots** under **Sections**, then select **Save**.

In a browser or on another computer with Remote control, a Bot's settings, triggers, and schedules are read-only.

## Create a Bot

1. Beside **Bots** in the sidebar, select **+** (**New Bot**).
2. Pick a template, such as **PR reviewer**, **CI fixer**, **Daily standup**, or **Release notes**, or select **Start from scratch**. A template fills in the Bot's job and can suggest triggers and schedules under **Comes with**. Each one stays off until you turn it on.
3. Enter a **Name** and a one-line **Description**. Other agents read the description to know when to message this Bot.
4. Under **Pinned projects**, choose the projects to pin it to. The Bot shows under them in the sidebar, and its GitHub trigger watches them.
5. Check the **Instructions**, then select **Create Bot**.

The new Bot opens. Ask it for work in its **Primary chat**.

To change the Bot later, select the gear in its page header, or **Settings** in the Bot's menu in the sidebar. The **General** tab holds the avatar, name, description, and pins. A Bot's instructions are saved as the `CLAUDE.md` and `AGENTS.md` files in its own home folder, and you edit them on the **Instructions** tab. When local memory is on, each Bot also keeps its own memory, separate from yours and your projects'.

A Bot's mode decides what it may do without asking you. Unless you set a default, Bots work in **Decides small things**. Below **Autopilot**, a Bot needs a model the app can check call by call, such as a Claude model. On Codex it can't run, so choose a Claude model for it, or **Autopilot**. See [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode).

## Start a Bot on a schedule

1. Open the Bot's settings and go to **Schedules**.
2. Select **New schedule**. The **Workflows** editor opens with the Bot as the target.
3. Under **Repeats**, choose when it runs, such as **Every weekday**, and set the **Time**.
4. Write the **Prompt** the Bot gets, then select **Create workflow**.

Each run starts a new task with the Bot. Schedules also appear in **Workflows**, and times use your computer's time zone. A scheduled run can't ask you anything, so a step that the Bot's mode would ask about stops the run there. Schedules that came with a template show **Review and turn on** until you turn them on.

## Start a Bot when something happens

Open the Bot's settings and go to **Triggers**, then choose a source and select **Turn on** or **Create URL**:

- **GitHub** reacts to pull requests from worktrees in the Bot's pinned projects that you opened or were asked to review: **CI failed**, **PR merged**, and **Review requested**. Connect GitHub and pin a project first.
- **Gmail** starts the Bot on **New email** that matches every filter you set (**From**, **Subject has**, **Label**). With no filter, any new email in your inbox counts, but email that was already there doesn't. It's checked every 10 minutes while the app is open. Because anyone can send email, these runs are read-only. Gmail triggers need Gmail connected in Claude and your own Claude sign-in, and don't work with AI credits, an AI gateway, or a Claude API key.
- **Webhook** gives the Bot a URL that any service can call with a POST request of up to 64 KB. The request body becomes the event. Anyone with the URL can start the Bot, and unlike Gmail runs, these follow the Bot's mode, so keep the URL private. If it leaks, select **Regenerate URL**: anything using the old URL stops working.

  The first time, the app asks you to select **Set up this computer**. That lets your other devices and agents reach and control this computer, including running commands, and you can turn it off in **Settings** under **Remote control**.

- **Telegram** answers Telegram messages that start with the Bot's name, once you turn on **Answer Telegram messages**. Connect Telegram first, as in [Start work from Telegram](/support/messaging-and-webhooks/start-work-from-telegram).

The tab can list other sources, which this article doesn't cover. Trigger events arrive in a chat named **Events** beside the Bot's **Primary chat**.

## Other Bot settings

- **Work at once**, on **General**, sets how many tasks the Bot works on at the same time: **1 task** (the default), **2 tasks**, or **3 tasks**.
- **Resume after usage limits**, on **General**, lets the Bot continue on its own after a usage limit clears. It starts on.
- **Default Bot model**, in **Settings** under **Models**, sets the model new Bot chats start with. See [Set default models](/support/agents-and-models/set-default-models).
- **Bots access**, in **Settings** under **Permissions**, decides whether agents in your projects may message Bots and create schedules for them: **Enabled** (the default), **Select owners**, or **Disabled**.
- **Always allow Bot changes**, in **Settings** under **Permissions**, lets agents create Bots and change their name, description, avatar, and instructions without asking you. It's off by default. Some changes still ask, such as pinning a project or creating a Bot with pins or a first message. Only you can delete or share a Bot.

Bot chats use your Claude or ChatGPT subscription, or AI credits, like any other chat. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

To stop a Bot, select **Archive** in its menu. Archiving first stops its schedules, workflow runs, queued messages, running chats, and watchers.

## Next steps

- [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode)
- [What are workflows?](/support/workflows/what-are-workflows)
- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
