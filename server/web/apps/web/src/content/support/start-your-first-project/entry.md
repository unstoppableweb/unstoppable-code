---
title: 'Start your first project'
description: 'Add a project from a folder, a remote repository, or from scratch, and import your projects from Claude and Codex.'
date: 2026-10-05
updated: 2026-11-05
author: aaron-quirk
category: getting-started
keywords:
  - add a project
  - create a new project
  - clone a repository
  - import Claude and Codex projects
  - project types
heroImage: /support/getting-started/start-your-first-project/hero.png
draft: false
---

A project is the folder or repository your agents work in. Add one, and you can start a task in it right away.

## Before you start

- Install the desktop app from the [download page](/download). See [Install the desktop app](/support/getting-started/install-the-app).

## Add a project

1. In the sidebar, select **Add project** (the plus button next to **Projects**).
2. Choose a starting point. The dialog, **Add project to Personal**, opens on **Clone repository**, or on **Use a folder** in Work mode.
   - **Clone repository** downloads a repository and adds it. Pick a repository from your GitHub account, or enter its address under **Repository URL**. If you've connected GitHub, switch between the two under **Source** (**GitHub** or **URL**). **Downloads to** shows where the copy goes. To download it somewhere else, select **Change**. Then select **Clone and add**.
   - **Existing folder** (**Use a folder** in Work mode) adds a folder that is already on your computer. Drop the folder on the dialog, or select **Choose folder** and pick it. A folder with a git repository becomes a Code project, and a folder without one becomes a **Cowork** project.
   - **Create new** starts an empty project. Choose a project type, enter a **Project name**, then select **Create project**.

![The Add project to Personal dialog with three starting points, Clone repository, Existing folder, and Create new. Clone repository is selected, with an address under Repository URL, the Downloads to folder with a Change button, and a Clone and add button](/support/getting-started/start-your-first-project/add-project.png)

If the repository you add has Cursor rules, a **Cursor rules found** notification offers **Review Cursor rules**. Review them to use the rules in new chats. The repository stays unchanged.

### Project types

**Create new** offers these project types:

- **New repository** creates a git repository with starter files, for one codebase.
- **Cowork** creates a project for Work in Unstoppable Code, for writing, research, and other work that isn't code. The button changes to **Create Cowork project**.
- **Multi-repo** creates a project for changes that touch several repositories at once. You add the repositories after you create it.
- **Temporary** combines the repositories of projects you already have, so one task can work across them. Pick the projects, then select **Create worktree**. It needs at least two Code projects, and it is removed when its last worktree is deleted.

Use **New repository** for a single codebase, **Multi-repo** for repositories that change together, **Temporary** for a one-off task across projects you already have, and **Cowork** for work that isn't code.

### Projects in an organization

When the sidebar shows an organization, the dialog usually starts with **From my org**, which adds a project your organization already set up. Projects you add from a folder or create there belong to the organization, and **Temporary** is not offered. After you pick a folder with **Choose folder**, select **Add project** to confirm.

## Import from Claude and Codex

If you already use Claude Code, Claude Desktop, or Codex, you can bring those projects and chats with you. Open **Settings** and go to **General**. In the **Get started** section, find the **Import projects** row and select **Import from Claude and Codex**. Your source folders stay where they are. The first time you open the app, its **Let's get started** page offers the same import, as described in [Install the desktop app](/support/getting-started/install-the-app).

## Start a task

With a project added, select **New task** at the top of the sidebar, choose the project, and describe the work. See [Start your first task](/support/getting-started/start-your-first-task).

## Next steps

To change how much of the app's developer controls you see, [choose Code or Work mode](/support/getting-started/choose-code-or-work-mode).

Agents need a model to run. See [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model). To control what an agent may do without asking, see [Choose an approval mode](/support/agents-and-models/choose-an-approval-mode).
