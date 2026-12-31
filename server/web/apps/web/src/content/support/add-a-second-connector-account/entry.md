---
title: 'Add a second account to a connector'
description: 'Connect another account to a supported MCP server, make sure the right account signs in, name each account, and choose the default.'
date: '2026-12-01'
updated: 2026-12-28
author: 'drew-steadman'
category: 'agents-and-models'
keywords:
  - add another account
  - second linear workspace
  - connector uses the wrong account
  - switch connector account
  - default connector account
heroImage: '/support/agents-and-models/add-a-second-connector-account/hero.png'
draft: false
---

Connect a second account to the same supported connector, such as a work account and a personal one. Each account gets a name you choose, and one of them is the default.

## Before you start

- Use the desktop app, with a supported connector that already has an account connection.
- Many services let you choose an account when their sign-in page opens. If yours doesn't, it connects whichever account your default browser is signed in to. So sign in to the second account there first, and sign out of the first if the service has no account switcher. The app doesn't show which account or workspace was used.

## Connect and name the account

1. Select **Customize** in the sidebar, find the connector on **Installed**, and open it.
2. Under **Accounts**, select **Add account**.
3. Under **Account name**, enter a name you'll recognize, such as the workspace name.
4. If the dialog asks **Use this account in**, keep **Specific projects** to choose the projects after you sign in. If you choose all projects, the new account replaces the current one, except in projects that picked their own account.
5. Select **Continue**. Your default browser opens the service's sign-in page. Check the account or workspace name on the page before you allow access.
6. Return to Unstoppable Code. The new account appears under **Accounts**.
7. If you kept **Specific projects**, select the new account's name to open its row. Open the **No projects** menu beside the name, check the projects you want, then close the menu to save.

New chats use the default account unless a project or chat picks another. To change the default, open an account's menu and select **Make default**. To change a name, select **Rename**.

## Choose which account to use

- **Projects and chats.** Each account is listed by its name wherever you pick plugins and servers, such as a project's **Plugins** settings. Pick the one you want.
- **Scheduled workflows and workflow steps.** A scheduled workflow, or a workflow step that sends a message, shows **Send as** for each connector where you have more than one account. Choose the account there. A scheduled run never falls back to the default account, and a run stops if its account was removed.

## If the wrong account connected

If the new account turns out to be one you already had, open its menu and select **Remove…**, then **Remove account**. Its sign-in is deleted, and projects and chats set to use it stop using it. If it was the default, another account becomes the default. Removing it doesn't take back the access you approved at the service; do that in the service's own settings if you want to.

In your browser, sign out of that account at the service and sign in to the one you want. Then select **Add account** again.

## If you can't add the account

- Finish any sign-in that is still waiting. Until it finishes, **Accounts** asks you to finish signing in to the new account in your browser, or to remove it to cancel.
- If **Add account** is missing and the connector only has a connection on this device, select **Add a cloud account** to add its first account connection. Some connectors are available only on this device.

## Next steps

- [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server)
