---
title: 'Change a custom MCP server URL'
description: 'Update the URL of a custom MCP server saved on your device, then test the saved address in Unstoppable Code.'
date: 2026-12-02
updated: 2026-12-28
author: tommy-irish
category: agents-and-models
keywords:
  - edit mcp server settings
  - update mcp endpoint
  - fix an old mcp server address
  - test a changed mcp url
  - custom http mcp server
heroImage: /support/agents-and-models/change-a-custom-mcp-server-url/hero.png
draft: false
---

When a custom MCP server changes address, update its URL in Unstoppable Code. You can edit the server you already use and check whether the new address responds.

## Before you start

- **Desktop app only.** Use the app on the computer where you saved the server.
- Start with a custom HTTP MCP server saved on this device. Have the full replacement URL from the service or the person who runs the server.

## Update the saved address

1. Select **Customize** in the sidebar. Your servers are on **Installed**.
2. To list only servers, open **Filter**, select **Type**, and choose **MCP servers**.
3. Open the custom HTTP server whose address you want to change.
4. From the server details, select **Edit**. The **Edit MCP server** dialog opens with the saved settings.
5. Replace the address in **URL**. Copy the whole address, including any path after the host name.
6. Select **Save**. The dialog closes once the app saves the change.

If the server has saved secrets, such as headers or access tokens, a new scheme, host, or port means you enter them again. The app says "Re-enter saved secrets after changing where this server connects or what it runs." The app sends them to the new address, so first check that you trust it and that it starts with `https`. Then enter them and save.

Any change to the URL also clears the sign-in the app holds for the server, so sign in again if it needs one.

## Test the new address

1. Reopen the same server's configuration editor.
2. Under **Config to validate**, select the name of the configuration you want to test.
3. Select **Test connection**. The dialog shows **Connected** or **Couldn't connect**.

If you run the connection test while the new URL is still in the form, the app checks the address it has on file for that server. Save the new URL first.

## If the test fails

Read the message in the test result. If the server is unreachable, compare the saved address with the one you received. Correct any differences and select **Save** before testing again.

## Next steps

- [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server)
