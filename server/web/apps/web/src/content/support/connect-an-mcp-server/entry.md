---
title: 'Connect an MCP server'
description: 'Add an MCP server from Customize or your own URL or command, sign in with the right account, keep it on this device or your account, and check it.'
date: 2026-11-03
updated: 2026-12-28
author: drew-steadman
category: agents-and-models
keywords:
  - add MCP server
  - model context protocol
  - connector signed in to the wrong account
  - login came back from a different service
  - disconnect vs delete connector
  - MCP server not connecting
heroImage: /support/agents-and-models/connect-an-mcp-server/hero.png
draft: false
---

An MCP server connects your agents to an outside tool or service, such as an issue tracker or a database, so they can do more than edit files. Once a server is connected, Claude and Codex chats can both use it.

## Add a server from Customize

1. Select **Customize** in the sidebar, then select **Available**.
2. To list only servers, open **Filter**, select **Type**, and choose **MCP servers**. Then select a server to open its details.
3. Select **Add**. If the server needs you to sign in, your browser opens its sign-in page, so finish there. First check which account your browser uses, as described below. To sign in later, select **Connect** on the server's details. The button may include the service's name, such as **Connect Linear**.

Once it's ready, select **Try it** on the server's details. The app puts an example prompt that uses the server in a chat's message box, ready to edit and send.

Many plugins bring their own MCP servers. A listed server that one of your plugins already provides reads **Installed** on its row. Open the menu beside it and choose **Open the acme-tools plugin**, for example, to manage it there instead of adding another copy. See [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins).

## Add your own server

1. In **Customize**, select **Add**, then **Add custom MCP server**.
2. In **Add custom MCP server**, enter a **Name** and a **Server URL**.
3. Open **Advanced** if you need anything else:
   - **Server type** switches to **Command**, which starts a server on your computer, such as a local tool. Enter the **Command** and its **Arguments** in place of the URL.
   - **Scope** chooses where an HTTP server lives: **This device** or **Cloud account**. Both are explained below.
4. Select **Add server**. An HTTP server that uses the app's sign-in handler on this device is checked before the dialog closes, and you sign in if it asks you to. If it can't connect, the server stays saved: fix the details and select **Try again**, or select **Close** and connect it later.

Command servers always run on this device.

## Sign in with the right account

When you add or connect a server, the app opens the service's sign-in page in your default browser. Unless the service lets you pick an account there, it connects whichever account that browser is already signed in to. The app doesn't show which account or workspace a connection uses, so check before you approve:

- Before you connect, sign in to the account you want in your default browser. If the browser is signed in to another account with that service, sign out of it first.
- On the service's approval page, check the account or workspace name before you allow access.
- For a **Cloud account** server, your browser must also be signed in to the same Unstoppable Code account as the app. If it isn't, the app says "This login started from a different account." Sign in to that account in your browser and connect again.
- If the app says "Login came back from a different service", the sign-in answer came from a different service than the one the server uses, so the app didn't accept it. Start the connection again and finish on the page the app opens. If it keeps happening, the server's sign-in may be set up wrong, so contact whoever runs the server.

If the wrong account connected, disconnect or delete that connection, sign in to the right account in your browser, and connect again. To use two accounts with one service, see [Add a second account to a connector](/support/agents-and-models/add-a-second-connector-account).

## Keep a server on this device or your account

For a server you added yourself, the details in **Customize** show where it lives under **Placement**:

- **This device** keeps the server and its sign-in on this computer. Chats and workflow runs on this computer can use it.
- **Cloud account** saves the server to your Unstoppable Code account as an account connection, so every desktop where you're signed in can use it. New HTTP servers with an `https` address start here when you're signed in. Chats use it once you add it to a project, turn it on in a chat, or set it to **Always on**. Organization projects have [their own rule](#use-your-servers-in-an-organization-project).

For an HTTP server you added yourself, **Move to cloud** and **Move to device** change where it lives. An OAuth sign-in doesn't move to the cloud, so sign in again after the move. Your account can hold up to 32 custom servers.

Anything that runs away from this computer can't use a **This device** server. If your account runs workflows in the cloud, a server the workflow requires that is set up only on this computer stops the run, with a message that says so. Move the server to your **Cloud account**, use a plugin that brings the server, or run the workflow on **This computer**. A server the workflow can do without is left out of cloud runs, with a warning.

## Choose how sign-in works

Open **Settings** and go to **Advanced**. Under **MCP servers**, **Default auth path** sets who handles sign-in for HTTP servers on this device:

- **Unstoppable Code proxy** handles sign-in for you and shares one connection between Claude and Codex.
- **Agent provider** lets Claude and Codex each handle sign-in, so you may need to sign in to the same server twice.
- **Account (via cloud)** uses the connection saved to your Unstoppable Code account.

Leave it on **Unstoppable Code proxy** unless you already sign in through Claude or Codex directly. To set this for one server, use **Auth handling** in that server's settings.

## Use your servers in an organization project

Your own servers don't load in an organization project unless you add them there. The first time it matters, the message box shows **Your connectors stay out of organization projects**, with a button such as **Add Linear** for each server. You can also add servers in the project's settings on the **Plugins** tab.

An organization can also share connections with its projects. They're listed in the organization's settings under **Integrations** > **Shared connections**, and they sign in as the organization, not as you. People on its projects use them without signing in. In a chat's **MCP servers** card, they show as **Shared by your organization**. You manage them in the organization's settings, not from the chat.

## Check, disconnect, or delete a server

Open a server's details in **Customize** to manage it:

**Health** shows **Connected**, **Auth required**, **Unreachable**, or **Not checked**, with the time of the last check or **No recorded check**. For a server on this device, select **Test connection** to check it again, on its details or in its row's menu. **Test connection** isn't available for a **Cloud account** server.

When a connector from **Available** has an account connection, its details show an **Accounts** list instead of **Health** and **Placement**. Each account's row shows its status.

To stop using a server, choose one of these:

| Action                                                          | What it does                                                                                                                                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Disconnect** (on a **Cloud account** server)                  | Deletes the sign-in that Unstoppable Code stored. The server stays in your account with its name, headers, and tool settings, and projects and chats set to use it keep it. Connect again to use it. |
| **Delete…** (in the row's **•••** menu or on the details)       | Removes the server and its sign-in. The confirmation says what goes: the copy on this device, the server in your cloud account, or both. Chats that use it lose access.                              |
| **Remove…** (on a row with only a **Cloud account** connection) | Removes the connection and its sign-in from your account.                                                                                                                                            |

While a sign-in is still waiting, **Disconnect** reads **Cancel connection**.

None of these signs you out at the service or takes back the access you approved there. To do that, remove the app's access in the service's own settings, such as its list of connected apps.

Like other installed items, each server has a status of **Always on**, **On demand**, or **Disabled** that decides whether new chats load it. A chat can still turn a server off from **Plugins** in the composer's **+** menu. If you ask Orchestrator which servers are installed, it may name some by ID. **Customize** always lists them by name.

## Next steps

- [Add a second account to a connector](/support/agents-and-models/add-a-second-connector-account)
- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Use the composer](/support/agents-and-models/use-the-composer)
