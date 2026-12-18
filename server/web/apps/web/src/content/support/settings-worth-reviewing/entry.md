---
title: 'Settings worth reviewing once'
description: 'The desktop settings to check once: providers, default models, permissions, branch names, notifications, privacy, appearance, and start page.'
date: 2026-11-03
updated: 2026-12-17
author: drew-steadman
category: getting-started
keywords:
  - desktop settings
  - open settings
  - recommended settings
  - preferences
  - change default model
  - branch name prefix
heroImage: /support/getting-started/settings-worth-reviewing/hero.png
draft: false
---

Most of Unstoppable Code works well with its defaults. A few settings shape every task you run, so it's worth checking them once, early. This article points out those settings and where to find them.

Open **Settings** with the gear beside your name at the bottom of the sidebar, or press ⌘, (Ctrl+, on Windows and Linux). The pages start with your organization's, then come **You**, **Agents**, **Tools**, **App**, and **System**.

## Providers and models

- **Providers**, under **Agents**, is where you connect the Claude or ChatGPT subscription your agents run on, and other providers such as Cursor or an AI gateway. See [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model) and [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).
- **Models** sets the **Default model** that new chats start with, and its **Thinking** level. **Small tasks model** handles short helper jobs, such as chat titles and summaries. Under **Per-task models**, you pick the models for jobs such as **Code review** and **Git writing**. See [Set default models](/support/agents-and-models/set-default-models).
- **Permissions** sets the **Default permission mode**, which decides how often an agent asks before it acts. See [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).

## Branch names and pull requests

When a task gets a worktree, the app names its branch for you. Under **Git**, in the **Tools** group, set a **Branch name prefix**: your **GitHub username**, a **Custom** prefix such as your initials, or **None**.

Under **Writing instructions** on the same page, tell agents how to write **Branch names**, **Commit messages**, and **Pull requests**. Under **Commits and pull requests**, turn on **Split PR** to have the app offer to split a large pull request into smaller, stacked ones. **Split PR threshold** sets how many changed lines it takes before the offer appears.

## Notifications

**Notifications**, under **You**, controls how the app tells you something happened. Choose whether notifications show **In the app**, **On this computer**, and **On your phone**, then use **Notify me about** to choose which events notify you. The same page has your work digest settings.

## Privacy

Under **Privacy**, in the **System** group, the usage data switches, such as **Usage analytics**, **Session recordings**, and **Error reports**, start on. Each one says what it sends, and you can turn any of them off. See [Usage data and session recordings](/support/privacy-and-security/usage-data-and-session-recordings).

Some features send content to Unstoppable servers whatever you choose under **Privacy**. For example, **Use organization memory**, in **Settings** under **Memory**, starts on and sends your messages in an organization's projects to search its memory. See [Where your data goes](/support/privacy-and-security/where-your-data-goes).

**Share activity**, on the same page, decides whether the app uploads your agent activity to your account, and who can see it. It starts **Off**, and you can choose for each kind of data, such as plans or transcripts. See [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share).

## Appearance

**Appearance**, under **App**, sets how the app looks: **Color mode**, **Theme**, and **Interface scale**. **Chat detail** sets how much of an agent's work a chat shows: **Detailed** gives each step its own row, **Standard** folds steps into one row and shows the latest few while an agent works, and **Compact** shows one line of what the agent is doing. **Sidebar** switches between **Default** rows and **Advanced** rows with branch and pull request details.

## A project's start page

Each project can choose the first tab that opens in each new worktree. In the sidebar, open the project's menu and choose **Project settings**, then go to **Start page**. Under **Open on start**, keep **New chat (default)**, or choose **A file…** or **A web page…**.

## Labs

**Labs**, in the **System** group, lists experimental features and extra pages. They stay off until you turn them on.

## Next steps

- [Find your way around the app](/support/getting-started/find-your-way-around-the-app)
- [Start your first task](/support/getting-started/start-your-first-task)
