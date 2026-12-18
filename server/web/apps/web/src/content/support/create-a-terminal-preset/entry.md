---
title: 'Create a terminal preset'
description: 'Save a shell and command in Unstoppable Code, then run the command when you open a terminal from the preset.'
date: 2026-11-28
updated: 2026-12-17
author: tommy-irish
category: projects-and-repos
keywords:
  - create a terminal preset
  - save a terminal command
  - run a command when a terminal opens
  - set a shell for a terminal preset
  - Unstoppable Code terminal settings
  - run a dev server from a terminal preset
heroImage: /support/projects-and-repos/create-a-terminal-preset/hero.png
draft: false
---

Save a terminal preset for a command you run often, such as starting a development server. When you select the preset, Unstoppable Code opens a new terminal and runs the command in the shell you chose.

## Before you start

- **Desktop app only.** Install the [desktop app](/download) if you need it.
- Open a local Code project where you can try the preset. To test a development server command such as `npm run dev`, use a project that already has a `dev` script and has its dependencies installed.

## Save the preset

1. Open **Settings** using the gear beside your name.
2. Go to **Terminal**.
3. Under **Presets**, select **New preset**, the first row in the list. The **New preset** dialog opens.
4. Enter a **Name** you can recognize in the terminal menu, such as `Dev server`.
5. Choose a **Shell**, or keep the one already selected.
6. Enter your startup command in **Command**. Use the same command you would type at the shell prompt.
7. Select **Save preset**. The preset appears in the **Presets** list with its switch on.

## Run the preset

1. Find the main panel bar in your local project and select **Add panel**. If the bar shows a plus button in place of **Add panel**, select **New tab** (+) on the main panel bar to reach the same menu.
2. Open **Terminal**.
3. Under **Presets**, select the name you saved. A new terminal tab opens with that name and runs the command.

## If the preset doesn't work

- **Save preset** is unavailable when either **Name** or **Command** is blank. Fill in both fields.
- For a missing menu entry, check the preset's switch in the **Presets** list in **Settings** › **Terminal**. Turn it on.
- If the terminal opens and the command fails, read the shell output. Try the command in the same shell in your local project. Select the pencil button next to the preset, named **Edit** followed by the preset's name, to change its **Shell** or **Command**. Save the change with **Save preset**, then open a new terminal from the updated preset.

## Next steps

For one-off commands from a Code chat, see [Use the composer](/support/agents-and-models/use-the-composer#run-a-terminal-command).
