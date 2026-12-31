---
title: 'Connect your tools to Work'
description: 'Install plugins and MCP servers from Customize, set them as defaults for a Work project, and turn them on or off for a single chat.'
date: 2026-10-22
updated: 2026-12-28
author: drew-steadman
category: work-without-code
keywords:
  - connect apps
  - install a plugin
  - add an MCP server
  - project plugin defaults
  - sign in to an MCP server
  - Cowork connectors
heroImage: /support/work-without-code/connect-tools-to-work/hero.png
draft: false
---

Connect the apps you use to Work in Unstoppable Code, and the agent can use their tools in your chats instead of only giving advice. Tools come from **Customize** as plugins and MCP servers. An MCP server links the agent to another app or service. A plugin packages tools for the agent, such as skills and MCP servers.

## Before you start

- **Desktop app only.** Project defaults and the steps below use the desktop app.
- Create a Work project. See [Create a Work project](/support/work-without-code/create-a-work-project).
- [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account). When you're signed in, most MCP servers you install are saved to your account. You can then add them to projects and chats on every desktop where you're signed in.

## Add a tool from Customize

1. In the sidebar, select **Customize**.
2. Select **Available**. To list only plugins or only MCP servers, open **Filter**, select **Type**, and choose one.
3. Select **Add** on the tool's row. An MCP server you added earlier but never signed in to is on **Installed** instead, and its details show **Connect** followed by the service's name.
4. If the service asks you to sign in, your default browser opens its sign-in page. Finish signing in there.

When the tool is ready, the button changes to **Try it**, which puts an example prompt that uses the tool in a chat's message box. If the tool still needs you to sign in, the chat asks you to authorize it first. Select **Authorize** to sign in beside the chat, then send your prompt.

Installing a plugin or an MCP server doesn't turn it on for your Work chats yet. That includes a server saved to your account. Make it a project default, or turn it on in a chat. If the app asks **Use this account in** when you connect a server, all projects may already be selected. Keep that choice to add the server to all of them.

## Make it a default for a project

Project defaults are the tools every chat in a Work project uses.

1. Open **Project settings**. Select the project name at the top of a task, or open the project's menu in the sidebar and choose **Project settings**.
2. Select the **Plugins** tab.
3. Choose the plugins, skills, and MCP servers this project should use. Choosing a plugin here does not install it, so install it from **Customize** first.
4. Select **Save**.

Your choices apply to every chat in the project, including existing chats, starting with their next message. Chats also get your global defaults, unless you turn them off for the project. In a Personal project, a connection saved to your account needs one more step before it loads. Add it to the project, turn it on in a chat, or set it to **Always on** in **Customize**. An organization's project also gets the connections the organization shares, and your own load only if you add them to that project. See [Use your servers in an organization project](/support/agents-and-models/connect-an-mcp-server#use-your-servers-in-an-organization-project).

## Turn a tool on or off for one chat

To use a plugin in one chat only:

1. In the message box, select **+** or type `@`.
2. Under **Plugins**, choose the plugin. It turns on for this chat, and a mention of it is added to your message. Plugins already on for the chat show **Turned on**.

The **Plugins** group lists only installed plugins that work with the chat's current model.

To see or change what a chat uses, open the **Plugins** card in the activity panel on the right side of the chat. It lists the chat's plugins, including project defaults. Select **Remove** beside one to turn it off for this chat only. Other chats in the project keep it.

## Sign in to an MCP server from a chat

Some MCP servers, including those that come with a plugin, need you to sign in before the agent can use them.

1. Open the **MCP servers** card in the activity panel.
2. Find the server and select **Log in**. If an earlier sign-in failed, the button reads **Reconnect** instead.
3. Finish signing in to the service in your browser.

Unless the service lets you pick an account, it connects whichever account your browser is already signed in to, and the app doesn't show which account or workspace that is. Sign in to the right account in your browser first, and check the account name on the service's page before you allow access. For a server saved to your account, your browser must also be signed in to the same Unstoppable Code account as the app. When you use **Authorize** beside the chat instead, sign in there to the account you want.

Some connections in an organization's projects are shared by the organization and sign in as the organization, not as you. The **MCP servers** card shows them as **Shared by your organization**. For more, see [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server).

## Use your tools on every desktop

When you're signed in to Unstoppable Code, an MCP server can live in your account instead of on one computer. Open the server's details in **Customize**. For a server you added yourself, **Placement** shows **Cloud account** or **This device**. You can add a **Cloud account** server to projects and chats on every desktop where you're signed in. An HTTP server on **This device** stays on this computer until you select **Move to cloud**. A connector from **Available** lists its connections under **Accounts** instead. In a chat's **MCP servers** card, servers saved to your account show as **Account connection**.

## Ask for what you need

Once a tool is connected, ask for what you want in plain words, and the agent uses the tool in the chat, where you can follow each step. To make sure a plugin is used, type `@` and choose it.

## Next steps

- [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode) to decide what the agent may do in your apps without asking.
- [Organize a Work project](/support/work-without-code/organize-a-work-project).
