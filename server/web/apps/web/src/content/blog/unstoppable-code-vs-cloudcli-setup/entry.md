---
title: 'Unstoppable Code vs CloudCLI (2027): Start work in an existing local repository'
seoTitle: 'Unstoppable Code vs CloudCLI (2027): Local repo setup'
description: 'Unstoppable Code vs CloudCLI for an existing Git repo. Add your checkout, verify its path and start a CSV export fix in a desktop task or browser session.'
date: 2027-01-01
updated: 2027-01-01
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs CloudCLI
  - open an existing Git repository
  - Unstoppable Code first project
  - CloudCLI local project setup
  - start a coding agent in a local repository
heroImage: /blog/unstoppable-code-vs-cloudcli-setup/cover.webp
draft: false
---

**Choose [Unstoppable Code](https://unstoppable.ai/support/getting-started/start-your-first-task) to start the fix in a separate Git worktree. Choose [CloudCLI](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L100-L119) to use your existing checkout in a browser through a local server.**

## The Short Answer

| What do you need to do?  | Unstoppable Code                                | CloudCLI                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Get ready                | Install the desktop app and check Git.          | Install [Node.js 22 or newer](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L100-L117) for the npm setup.                                         |
| Add an existing checkout | Select **Add project** and pick the Git folder. | Enter the [full workspace path](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/i18n/locales/en/common.json#L197-L206) if the project is missing. |
| Start work               | Select **New task** and check **New worktree**. | Select [New Session for the project](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/sidebar/SidebarNewConversation.tsx#L85-L121).                |

## Find the checkout you want to use

Suppose the CSV export on your reports page drops the last row. Can you reproduce it from the committed code, or does it happen only with your local edits?

Run both commands from the folder where you start the app.

```sh
git rev-parse --show-toplevel && git status --short --branch
```

Use the first command’s output as the project path. Even if you started the app from `/Users/sam/code/reports/web`, the top level of the Git repository might be `/Users/sam/code/reports`.

Save the status output. You’ll want that list of changed files later if the agent needs to work in the same checkout where you’ve already started editing the export.

## Add the Git folder to Unstoppable Code

[Install the desktop app](https://unstoppable.ai/support/getting-started/install-the-app). Follow the Git setup instructions if the app can’t find Git. You can connect Claude or Codex during setup so you have a model ready for the first task.

If setup offers to import recent projects, look for `reports` in the list and import it if it’s the checkout you want to use. Otherwise, [add the project yourself](https://unstoppable.ai/support/getting-started/start-your-first-project).

1. Select **Add project** beside **Projects** in the sidebar.
2. Pick `/Users/sam/code/reports` as an existing folder. Select **Create project** if prompted. Git folders become Code projects.
3. Select **New task** at the top of the sidebar.
4. Choose `reports` above the message box and look for **New worktree** beside it.

Try this first message.

> Reproduce the missing last row with a small CSV export. Tell me how many rows you expected and how many you got. Add a failing test, then fix the export so the test passes.

When you select **Send**, Unstoppable Code creates a worktree under `reports` in the sidebar and names the new branch from your task description. To review an edit, open **Activity** and pick a file under **Changed files**.

## Point the local CloudCLI server at your checkout

On the computer that holds `reports`, check `node --version`. With Node.js 22 or newer, run the [self-hosted npm command](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L102-L117).

```sh
npx @cloudcli-ai/cloudcli
```

Open [the local interface at `http://localhost:3001`](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L115-L119). If you get the [account setup form](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/auth/SetupForm.tsx#L24-L85), enter a username and password, then confirm the password. You’ll also need to sign in with the account for [the coding agent you want to use](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L49-L55).

Check the [sessions CloudCLI discovered](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L49-L54) before adding anything. If you don’t see the project, follow these steps.

1. Select [New Project](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/i18n/locales/en/sidebar.json#L1-L12).
2. Enter `/Users/sam/code/reports` under **Workspace Path**. Leave **GitHub URL** blank. CloudCLI starts [cloning the repository](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/project-creation-wizard/ProjectCreationWizard.tsx#L85-L117) when you select **Create Project** with a URL supplied.
3. Select **Next** and compare the [path on the review screen](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/project-creation-wizard/StepReview.tsx#L40-L54) with the output from Git. A typo like `report` can leave you in an empty folder because CloudCLI can [create a missing directory](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/server/modules/projects/services/project-management.service.ts#L44-L59).
4. Select [Create Project](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/project-creation-wizard/WizardFooter.tsx#L36-L56).

Check the project name beside [New Session](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/sidebar/SidebarNewConversation.tsx#L10-L123). If `reports` isn’t among the 10 alternative projects the menu can show, select **All projects** to find it. Then [pick a model](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L49-L55) and send the CSV request.

## Which one should you pick?

**The committed code drops the row.** Choose Unstoppable Code so you can keep working in your original checkout while the agent fixes the CSV export on a branch of its own.

**Only your local edits trigger the bug.** Use CloudCLI to [add that exact workspace](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/project-creation-wizard/ProjectCreationWizard.tsx#L110-L117). Ask the agent to reproduce the missing row with your local edits in place before changing any files.

## Frequently Asked Questions

**Do I need to clone the repository again?** No. Pick the existing Git folder in Unstoppable Code. In CloudCLI, supply the workspace path without a GitHub URL.

**Why can’t I see New worktree in Unstoppable Code?** Check the project type. A folder without a Git repository becomes a Work project. To add the repository as a Code project, run git rev-parse --show-toplevel from a terminal inside your checkout and select the folder that Git returns.

**How do I check which checkout the agent is using?** Ask it to run git rev-parse --show-toplevel and git branch --show-current before editing. Expect a different checkout path for a new Unstoppable Code worktree. For the local CloudCLI setup above, compare the result with the workspace path you reviewed.

## Sources

- Running CloudCLI locally and signing in to a coding agent, checked January 1, 2027.
- When Create Project starts a clone, checked January 1, 2027.
- Missing workspace directories, checked January 1, 2027.
- Selecting a project in the New Session menu, checked January 1, 2027.
