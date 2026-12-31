---
title: 'Create and run a Bot'
description: 'Set up a Bot for a standing job in a guided chat, pin it to projects, see your Bots, and hide, pause, or archive one.'
date: 2026-12-23
updated: 2026-12-24
author: drew-steadman
category: agents-and-models
keywords:
  - bots
  - new bot template
  - new bot setup
  - custom orchestrator
  - pause or hide a bot
heroImage: /support/agents-and-models/create-and-run-a-bot/hero.png
draft: false
---

A Bot is an assistant you name and give a standing job, such as reviewing pull requests or writing a daily standup summary. It works across your projects by starting and watching tasks in them, and it can start on a schedule or when something happens. This article covers version 1.36.1 of the desktop app.

A Bot is not a project chat. A project chat works in one project, and in a Code project in one worktree (a separate copy of the repository on its own branch). A Bot lives in the **Bots** section of the sidebar and hands work to your projects. **Orchestrator** is the default Bot, and every Bot you create works the same way, with its own name, instructions, and job.

## Before you start

- **Desktop app only.** Bots run on your computer.
- Bots must be available on your account. When they are, the sidebar has a **Bots** section. If you hid it, select **More**, then **Customize sidebar**, turn on **Bots** under **Sections**, then select **Save**.

In a browser or on another computer with Remote control, you can't create a Bot, and a Bot's settings and triggers are read-only.

## Create a Bot

1. Beside **Bots** in the sidebar, select **+** (**New Bot**). On the Bots page, you can also select **New Bot**.
2. The setup opens as a short conversation with your new Bot. Enter a name in the **Name your Bot** box, pick a face with **Choose avatar**, then select **Continue**.
3. Pick a template, such as **PR reviewer**, **CI fixer**, **Daily standup**, or **Release notes**, or type the Bot's job in the message box, such as "Fix failing CI on my pull requests". **All templates** lists every template, with a search box. The Bot is created at this step and shows "Setting myself up…" while it saves.
4. If you picked a template that starts from GitHub, the Bot asks **Which project should I work in?** Pick the project whose pull requests it should watch.
5. Under **How should I start working?**, choose what starts the Bot. **When you message me** is always on. You can add **On a schedule** or **When something happens**, then select **Turn on**. A template ticks the choices its job usually needs.

The Bot answers "All set. Tell me what to change anytime." Type its first job in the message box and send it. It goes to the Bot's **Primary chat**, where you keep asking it for work. To change the name or job before you finish, select **Edit name and avatar** or **Edit job**. To leave the setup, select the back button. If you entered anything, the app asks **Discard this new Bot?** first.

You can also ask Orchestrator or another Bot to make one. Its suggestion is a card that opens the same setup with what it proposed filled in, and nothing runs until you select **Turn on**.

To change the Bot later, select the gear in its page header, or **Settings** in the Bot's menu in the sidebar. The **General** tab holds the avatar, name, description, and **Pinned projects**. Pinned projects list the Bot under them in the sidebar, and its GitHub trigger watches them. A Bot's instructions are saved as the `CLAUDE.md` and `AGENTS.md` files in its own home folder, and you edit them on the **Instructions** tab. When local memory is on, each Bot also keeps its own memory, separate from yours and your projects'.

If you're in an organization, each Bot belongs to **Personal** or to one organization, and the sidebar and Bots page list it only there. **Lives in** on the **General** tab shows where, and **Move to…** moves it. A Bot only counts pinned projects from the same place.

A Bot's mode decides what it may do without asking you. Unless you set a default, Bots work in **Decides small things**. Below **Autopilot**, a Bot needs a model the app can check call by call, such as a Claude model. On Codex it can't run, so choose a Claude model for it, or **Autopilot**. See [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode).

## See your Bots

The Bots page lists every Bot in a table with what starts it (**Starts when**) and where it works (**Works in**). The menu beside **New Bot** has **New from template** and **Archived Bots**.

In the sidebar, hold the pointer over a Bot to see what it's working on, whether it needs you, and when it runs next. Drag Bots to change their order. The order is saved on this computer.

An empty Bot chat shows the Bot's **Job**, what it **Starts when**, where it **Works in**, and its **Mode**. Select the pencil beside one to change it in settings.

## Start a Bot on a schedule or when something happens

A Bot starts when you message it. It can also start on a schedule, or when a pull request changes, an email arrives, a webhook is called, or someone messages it on Telegram. Add these on the **Triggers** tab of its settings. See [Start a Bot on a schedule or trigger](/support/agents-and-models/start-a-bot-on-a-schedule-or-trigger).

## Other Bot settings

- **Work at once**, on **General**, sets how many tasks the Bot works on at the same time: **1 task** (the default), **2 tasks**, or **3 tasks**.
- **Resume after usage limits**, on **General**, lets the Bot continue on its own after a usage limit clears. It starts on.
- **Default Bot model**, in **Settings** under **Models**, sets the model new Bot chats start with. See [Set default models](/support/agents-and-models/set-default-models).
- **Bots access**, in **Settings** under **Permissions**, decides whether agents in your projects may message Bots and create schedules for them: **Enabled** (the default), **Select owners**, or **Disabled**.
- **Always allow Bot changes**, in **Settings** under **Permissions**, lets agents create Bots and change their name, description, avatar, and instructions without asking you. It's off by default. Some changes still ask, such as pinning a project or creating a Bot with pins or a first message. Only you can delete or share a Bot.

Bot chats use your Claude or ChatGPT subscription, or AI credits, like any other chat. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

To take a Bot out of the sidebar, select **Hide from sidebar** in its menu. For a Bot you created, choose **Hide and pause its routines and triggers** to stop its schedules and triggers too, or **Hide only** to keep them running. A paused Bot shows **Paused** in its settings, and nothing runs until you select **Resume** there. Showing the Bot again doesn't resume it.

To stop a Bot, select **Archive** in its menu. Archiving first stops its schedules, workflow runs, queued messages, running chats, and watchers.

## Next steps

- [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode)
- [What are workflows?](/support/workflows/what-are-workflows)
- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
