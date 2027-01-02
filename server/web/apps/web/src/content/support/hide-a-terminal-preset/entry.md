---
title: 'Hide a terminal preset without deleting it'
description: 'Turn off a preset in Terminal settings to hide it from the menu. Turn it back on to use the same shell and command again.'
date: 2027-01-01
author: mike-standing
category: projects-and-repos
keywords:
  - hide a terminal preset
  - disable a saved terminal command
  - restore a missing terminal preset
  - keep a command out of the terminal menu
  - Unstoppable Code terminal settings
heroImage: /support/projects-and-repos/hide-a-terminal-preset/hero.png
draft: false
---

If you only use a command on release days, you can hide its preset from the terminal menu between releases. Unstoppable Code keeps the shell and command so you can bring it back with one switch.

## Before you start

- **Desktop app only.** Use the [desktop app](/download) on the computer where you saved the preset.
- Open a project that holds a Git repository on your computer. The terminal menu for a task on a paired computer leaves out your local presets.

## Hide the preset

1. Open **Settings**.
2. Select **Terminal** in the sidebar.
3. Under **Presets**, find the name you want to hide. For similar names, check the command below each one.
4. Turn off the switch beside the preset. The app saves the change automatically. Leave the switch under **Shells** alone if you still want to open that shell directly.

The preset stays in the settings list with its switch off. To check what changed, return to your project and open the **Terminal** menu again. The name should be gone.

## Bring the preset back

1. Open **Settings**.
2. Select **Terminal** in the sidebar.
3. Under **Presets**, turn on the switch beside the saved command.
4. Reopen the **Terminal** menu in your local project.

Look for the name under **Presets**. To check the list without running anything, close the menu as soon as you see the name. Selecting the name opens a terminal and runs the command.

## If the switch is unavailable

Wait for the app to finish loading your settings or saving the previous change. Check the switch after a save error under **Presets**. If the switch still shows the old setting, try again.

When your saved presets are missing, look under **Shells** for "Couldn't load Terminal settings." Select another settings page and return to **Terminal** to reload the list.

## Next steps

- [Create a terminal preset](/support/projects-and-repos/create-a-terminal-preset)
- [Choose which shells appear in the terminal menu](/support/projects-and-repos/choose-which-shells-appear-in-the-terminal-menu)
