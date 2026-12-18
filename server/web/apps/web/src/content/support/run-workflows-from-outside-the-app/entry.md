---
title: 'Run workflows from outside the app'
description: 'Start a workflow from another tool with a webhook, or from a terminal with unstoppable-code. Steps that message chats or create tasks need the desktop app.'
date: 2026-12-17
author: drew-steadman
category: workflows
keywords:
  - run a workflow from the command line
  - This step needs the desktop app
  - cannot run in scope
  - webhook trigger for a workflow
  - pipelines executions run
heroImage: /support/workflows/run-workflows-from-outside-the-app/hero.png
draft: false
---

You can start a saved workflow without opening it in the app: from another tool that sends a web request, or from a terminal. Pick the way that matches where the request comes from.

- **Workflow webhooks** let a tool such as a CI job, n8n, Zapier, or a phone shortcut start a workflow on your computer and get its results back.
- **The command-line tool** runs a workflow from a terminal or a script on the same computer.

## Before you start

- Install the desktop app. Workflows run on your computer, and some steps run only inside the app.
- For a workflow webhook, sign in, and give the workflow a **Manual** start on its **Trigger** tab. Keep the app open and the computer online for webhook runs.
- For the command-line tool, add `unstoppable-code` to your terminal. See [Use the command-line tool](/support/remote-and-teams/use-the-command-line-tool).

## Start a workflow from another tool

Workflow webhooks run in the desktop app, so every step works, including steps that send messages to chats. You choose where each run happens (a task, a project folder, or **No project**), which inputs the request may send, and which results come back.

To react to events in another service, such as an issue tracker or a CI system, point that service's outgoing webhook at a workflow webhook. That replaces a script that polls the service and starts the workflow from a terminal, and it runs steps the command-line tool can't.

Set one up in **Settings** > **Connections** > **Webhooks**, or from the workflow's **Trigger** tab. For every step, see [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks).

## Run a workflow from the command line

1. In a terminal, go to the folder the workflow should run in, such as your project folder.
2. Find the workflow's file. `unstoppable-code pipelines list` lists your saved workflows, and `unstoppable-code pipelines get-path <id>` prints a workflow's file path.
3. Start it:

   ```sh
   unstoppable-code pipelines executions run path/to/workflow.yml --input ticket=4821
   ```

   Add `--input` once for each input. Use `--cwd` to run it in a different folder.

### Workflows set to No project

The command-line tool runs a workflow in a folder. It has no way to run a workflow with **No project**, so a workflow that can only run that way is refused with a message like this:

`Workflow "daily-digest.yml" cannot run in scope "directory"; supported scopes: global`

The scope can also read "worktree" when you run it from inside a task's folder.

To run that workflow from outside the app, use a workflow webhook with **No project** selected, or start it in the app.

### Steps that need the desktop app

Some steps ask the desktop app to do their work. From the command line, these steps fail with "This step needs the desktop app.":

- **Send message to chat**
- **Wait for chat reply**
- **Create task**
- **Create Orchestrator task**
- **Move to group**

**Create worktree** works from the command line only in its simplest form: when it starts a new branch, has no base task or group, and skips worktree setup. Other steps, such as scripts, agent steps, and **Publish review**, run from the command line.

To run a workflow that uses these steps from outside the app, use a workflow webhook instead.

## Next steps

- [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks)
- [Use the command-line tool](/support/remote-and-teams/use-the-command-line-tool)
- [What are workflows?](/support/workflows/what-are-workflows)
