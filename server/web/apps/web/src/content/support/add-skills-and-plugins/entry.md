---
title: 'Add skills and plugins'
description: 'Find and add skills, plugins, and MCP servers in Customize, bring your own, choose which ones load in every chat, and update or remove them.'
date: 2026-11-03
updated: 2026-12-22
author: drew-steadman
category: agents-and-models
keywords:
  - install a plugin
  - install skills
  - custom skill
  - plugin marketplace
  - active plugins in every chat
  - uninstall a plugin
heroImage: /support/agents-and-models/add-skills-and-plugins/hero.png
draft: false
---

Skills and plugins give your agents abilities they don't have out of the box. You find, add, and manage them in **Customize**.

- A **skill** is a set of instructions an agent follows for one kind of task.
- A **plugin** bundles skills, commands, and often MCP servers that connect to an outside tool.
- A **collection** is a set of skills and plugins that install together.

## Find and add something

1. Select **Customize** in the sidebar. It has three tabs: **Installed** lists what you have, **Recommended** lists connectors your organization or a project suggests, and **Available** lists what you can add.
2. Select **Available**. Type in **Search skills, plugins and MCP servers**, or open **Filter** to narrow the list by **Type**, **From**, **Harness**, or **Marketplace**.
3. To learn more first, select an item to open its details. A skill's **Risk level** comes from an outside analysis service, so treat it as a guide and review the skill before you rely on it.
4. Select **Add** on the item's row. For an item someone shared, a short review first shows what it is and who published it.

To test a plugin, skill, or MCP server you've added, select **Try it** on its details. The app puts an example prompt in a chat's message box with the item turned on. Edit the prompt if you like, then send it.

## Add your own

Select **Add** at the top of **Customize** and choose:

- **Add custom MCP server** connects a server that isn't listed. See [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server).
- **Add marketplace** adds a Claude or Codex plugin marketplace from its repository. Its plugins then appear on **Available**. To see one marketplace's plugins, use **Marketplace** in the **Filter** menu, and to see the marketplaces you've added, choose **Manage marketplaces** in the same menu.
- **Install skills from GitHub** imports skills from a GitHub repository.
- **Create custom skill** writes a new skill. To change it later, open it and select **Edit**, or choose **Edit with AI** from the **•••** menu on its details to have an agent help in a new chat.
- **New model preset** saves a model preset: a model with your own instructions and plugins. See [Create and share model presets](/support/agents-and-models/create-custom-agents).

## Choose what loads in every chat

Each installed skill, plugin, collection, and MCP server on **Installed** has a status. Change it on the item's row, or under **Status** on its details:

- **Always on** items are used in new chats, either by default or because a project selects them.
- **On demand** items load only when you need them. For a skill, type / and the skill name. For a plugin, type / and the plugin name to use its skills. Other items load when you or an agent need them.
- **Disabled** items stay installed but are turned off.

To see one group at a time, open **Filter** on **Installed** and choose **Status**. A row that shows **Unavailable** has a status the app can't change there, and hovering over it says why.

A chat can still turn items on or off from **Plugins** in the composer's **+** menu (see [Use the composer](/support/agents-and-models/use-the-composer)). A project can pick the plugins its new chats start with, in **Project settings** under **Plugins**.

## When changes take effect

A status change isn't only for new chats. Chats that are already open pick it up on their next turn, and the same goes for changes in a project's **Plugins** settings and in a chat's own **Plugins** menu. A chat keeps an item it turned on itself, even when you change the default, and an item a chat turned off stays off.

The chat continues the same conversation with the new set of items. Its instructions don't change: see [How instructions combine](/support/agents-and-models/how-instructions-combine).

## Update or remove an item

When an installed item has an update, its row on **Installed** says so and shows **Update**. Rows that need you, such as an update or a sign-in, are listed first. When skills can update, **Update all** at the top of **Installed** updates them together.

To remove an item, open the **•••** menu on its row and choose **Uninstall…** for plugins and installed skills, **Delete…** for an MCP server on this device or something you made, or **Remove…** for other connections. An item that came with a plugin, shown with "acme-tools plugin" under its name for example, stays or goes with that plugin.

## Stop sharing an item

Open an item you've shared. Its details have a **Shared by you** section that lists everyone it's shared with. Select **Unshare** beside a row to stop sharing with them. Custom MCP server connections can't be shared.

## Plugins with Claude, Codex, and Cursor

Plugins work with both Claude and Codex. Many are written for Claude, and the app converts them for Codex where it can. In Cursor chats, a plugin's skills, commands, and MCP servers load, but its hooks and agents don't.

## Next steps

- [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server)
- [Create and share model presets](/support/agents-and-models/create-custom-agents)
