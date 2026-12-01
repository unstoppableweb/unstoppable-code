---
title: 'Connect an MCP server'
description: 'Add an MCP server from Customize or your own URL or command, sign in to it, save it to your account for every device, and check its connection.'
date: 2026-11-03
updated: 2026-11-05
author: drew-steadman
category: agents-and-models
keywords:
  - add MCP server
  - custom MCP server
  - model context protocol
  - connect a tool to agents
  - MCP authentication
  - MCP server not connecting
heroImage: /support/agents-and-models/connect-an-mcp-server/hero.png
draft: false
---

An MCP server connects your agents to an outside tool or service, such as an issue tracker or a database, so they can do more than edit files. Once a server is connected, Claude and Codex chats can both use it.

## Add a server from Customize

1. Select **Customize** in the sidebar and go to **MCP servers**.
2. Under **Browse MCP servers**, select the server you want.
3. Select **Install**. If the server needs you to sign in, select **Connect** and finish in your browser.

Once it's ready, select **Try it** on the server's details. The app puts an example prompt that uses the server in a chat's message box, ready to edit and send.

Many plugins bring their own MCP servers. Search **MCP servers** for the server or plugin name to find them. A result labeled **From acme-tools** opens that plugin, where an installed server can offer **Connect**. Device and plugin sign-in is available in the desktop app; supported account connections can sign in on the web. Without a search, bundled servers are listed on their plugin's page. A listed server that one of your plugins already provides shows **Installed via** and the plugin's name under its title. Select **Open plugin** to manage it instead of installing another copy. See [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins).

## Add your own server

1. In **Customize**, select **Add custom**, then **Add custom MCP server…**.
2. In **Add custom MCP server**, enter a **Name** and a **Server URL**.
3. Open **Advanced** if you need anything else:
   - **Server type** switches to **Command**, which starts a server on your computer, such as a local tool. Enter the **Command** and its **Arguments** in place of the URL.
   - **Scope** chooses where an HTTP server lives. **Cloud account** saves it to your Unstoppable Code account, so cloud chats and every desktop you sign in to can use it. New HTTP servers start here when you're signed in. **This device** keeps it and its credentials on this computer.
4. Select **Add server**. An HTTP server using the app's sign-in handler on this device is checked before the dialog closes, and you sign in if it asks you to. If it can't connect, the server stays saved: fix the details and select **Try again**, or select **Close** and connect it later. Command, account, and provider-managed servers keep their existing save flow.

Command servers always run on this device.

## Choose how sign-in works

Open **Settings** and go to **MCP servers**. Under **HTTP MCP server auth**, **Default auth path** sets who handles sign-in for HTTP servers on this device:

- **Unstoppable Code proxy** handles sign-in for you and shares one connection between Claude and Codex.
- **Agent provider** lets Claude and Codex each handle sign-in, so you may need to sign in to the same server twice.
- **Account (via cloud)** uses the connection saved to your Unstoppable Code account.

Leave it on **Unstoppable Code proxy** unless you already sign in through Claude or Codex directly. To set this for one server, use **Auth handling** in that server's settings.

## Use a server on every device

When you're signed in, the **MCP servers** page in **Settings** shows **Account connections**, a table of your servers with their **Status**. **Cloud + desktop** means the server is saved to your account, and **Desktop only** means it runs on this computer. Select **Make available in cloud** to save a server to your account, or **Disconnect** to remove that connection.

![Account connections in MCP servers settings, listing three example servers with Cloud + desktop and Desktop only badges, a Connected status, and Make available in cloud and Disconnect buttons](/support/agents-and-models/connect-an-mcp-server/mcp-account-connections.png)

## Check or move a server

Open a server's details in **Customize** to manage it:

- On an installed row, health appears under the name. Hover the health status for the last check time. The icon beside the name shows **This device** or **Cloud account**. The row shows **Checking…** while a connection check runs. Select **Test connection** from the row menu; only sign-in and reconnect actions stay beside the name.
- A signed-in plugin server shows **Connected** with a green dot even before a connection test. On the web, this requires a known paired-server status; plugin-only sign-in status is not available yet.
- **Health** on the details shows its status: **Connected**, **Auth required**, **Unreachable**, or **Not checked**. Select **Test connection** to check it again. The time of the last check appears beside it.
- **Move to cloud** or **Move to device** changes where the server lives.
- To delete a server you added on this device, choose **Delete…** from the row's **•••** menu or on its details. A server in your **Cloud account** shows **Remove…** on its row instead. On the web, a row that also has a **Cloud account** connection shows **Remove…**, which removes only that connection; delete the device's server from the desktop app. To disconnect it, select **Disconnect** on its details where offered, or under **Account connections**.

Like other installed items, each server has a status of **Active**, **Available**, or **Disabled** that decides whether new chats load it. A chat can still turn a server off from **Plugins** in the composer's **+** menu.

## Next steps

- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Use the composer](/support/agents-and-models/use-the-composer)
