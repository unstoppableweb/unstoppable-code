---
title: 'Choose how many agent steps to show in a chat'
description: 'Open Settings and select Appearance. Use Chat detail to show every agent step, keep the latest three in view or follow progress on one line.'
date: 2026-12-15
author: michael-campagnolo
category: getting-started
keywords:
  - chat detail
  - expand grouped commands
  - hide tool calls
  - compact chat view
  - show agent activity
  - missing steps in chat
heroImage: /support/getting-started/change-chat-detail/hero.png
draft: false
---

Use **Chat detail** in Unstoppable Code to choose how much of an agent's work you see as it happens. If you only need to check one command, you can open a group of steps without changing your settings.

## Before you start

- Use the desktop app. You can get it from the [download page](/download).
- To compare the views, pick a chat where an agent is running several commands in a row.

## Change the level of detail

1. Open **Settings**.
2. Select **Appearance**.
3. Open the **Chat detail** dropdown below **Interface scale**.
4. Choose a level. The description under **Chat detail** changes to match your choice.

The app saves your choice on this computer and updates open chats right away.

## Choose a view

- **Detailed** gives each step its own row. When a test fails, you can trace the commands that led up to it.
- **Standard** keeps the latest three steps in view while the agent works. Earlier commands fold into one row when there are at least two to group. This is the default.
- **Compact** shows the current activity on one line. Choose it if you want to follow progress without reading each command.

Suppose you're [tracking down a bug](/products/bug-investigation) and the agent is running its fifth test command in a row. With **Standard**, you can see the last three commands in the chat and open the group above them to check which two commands ran first. With **Detailed**, you can read all five in order.

To restore the default view, go back to **Chat detail** and choose **Standard**.

## Check a grouped step

1. Expand the agent's work if it is collapsed, then find the row that summarizes the commands.
2. Select the row to see the individual steps.
3. Select the row again to close the group.

## If the chat looks the same

- Compare **Standard** and **Compact** while the agent works. Once it finishes, both views group consecutive steps together.
- If you can't open the dropdown, wait for the app to load your preference.
- If the previous level returns with a save error, choose the level again.

## Next steps

- [Copy text from a chat](/support/agents-and-models/copy-text-from-a-chat)
- [Change the interface scale](/support/getting-started/change-interface-scale)
