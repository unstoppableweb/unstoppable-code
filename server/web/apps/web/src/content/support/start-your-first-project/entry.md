---
title: 'Start your first project'
description: 'Add a project from a name, a folder, or a GitHub repository, and import your projects from Claude and Codex.'
date: 2026-10-05
updated: 2026-12-28
author: aaron-quirk
category: getting-started
keywords:
  - add a project
  - create a new project
  - clone a repository
  - import Claude and Codex projects
  - code or work project
heroImage: /support/getting-started/start-your-first-project/hero.png
draft: false
---

A project is the folder or repository your agents work in. Add one, and you can start a task in it right away.

## Before you start

- Install the desktop app from the [download page](/download). See [Install the desktop app](/support/getting-started/install-the-app).

## Add a project

1. In the sidebar, select **Add project** (the plus button next to **Projects**). The **New project** dialog opens.
2. Under **Name**, enter a project name. If you add a folder or repository first, the name fills in from it.
3. Add what the project works from, or leave both empty:
   - Under **Source folder**, select **Add folder** and pick a folder on your computer, or drop the folder on the dialog.
   - Under **GitHub**, paste a repository address and select **Add**. If you've connected GitHub, select **Browse** instead, check the repositories you want, then select **Confirm**. **Clone to** shows where each copy goes. Select the folder to change it.
4. Select **Create project**.

You don't choose a project type. What you add decides it:

- A name alone makes a Work project, for writing, research, and other work that isn't code. See [Create a Work project](/support/work-without-code/create-a-work-project).
- A folder with a git repository makes a Code project. A folder without one makes a Work project.
- One repository makes a Code project.
- A folder and a repository, or two or more repositories, make a multi-repo project, for changes that touch several repositories at once.

While a repository downloads, its row in the dialog shows **Cloning**. If the download fails, the row shows **Clone failed**. Open the row's menu and select **Try again**. A download still running when the dialog closes shows under **Projects** with its progress. If it fails there, select **Try again** to reopen the dialog on that repository.

If the repository you add has Cursor rules, a **Cursor rules found** notification offers **Review Cursor rules**. Review them to use the rules in new chats. The repository stays unchanged.

### More ways to start

**More actions** beside **Projects** in the sidebar offers:

- **New Git project…** creates an empty Code project.
- **New multi-repo project…** creates a multi-repo project. You add the repositories in project settings after you create it.
- **Combine projects…** combines the repositories of projects you already have, so one task can work across them. Pick the projects, then select **Create worktree**. It needs at least two Code projects, and it is removed when its last worktree is deleted.

### Projects in an organization

When the sidebar shows an organization, **Add project** lists the projects your organization already set up. Select one to add it to this computer, or select **Create new project…** to open the same dialog, titled with your organization's name. Projects you add or create there belong to the organization, and **Combine projects…** is not offered.

## Import from Claude and Codex

If you already use Claude Code, Claude Desktop, or Codex, you can bring those projects and chats with you. Open **Settings** and select **Advanced**. In the **This computer** section, find the **Import projects** row and select its button. The button names the apps it found, such as **Import from Claude and Codex**. Your source folders stay where they are. The first time you open the app, its setup dialog can offer the same import. See [Install the desktop app](/support/getting-started/install-the-app).

## Start a task

With a project added, select **New task** at the top of the sidebar, choose the project, and describe the work. See [Start your first task](/support/getting-started/start-your-first-task).

## Next steps

- [Start your first task](/support/getting-started/start-your-first-task)
- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model), if you haven't yet. Agents need a model to run.
- [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode) to control what an agent may do without asking.
