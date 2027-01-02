---
title: 'Connect Jira'
description: 'Create an Atlassian API token without scopes, paste it in Settings with your site and email, then start work from Jira issues in the desktop app.'
date: 2026-12-28
updated: 2026-12-30
author: drew-steadman
category: projects-and-repos
keywords:
  - Jira integration
  - Atlassian API token
  - start work from a Jira issue
  - Jira token expired
  - disconnect Jira
heroImage: /support/projects-and-repos/connect-jira/hero.png
draft: false
---

Connect a Jira site to start a task from one of its issues, attach issues to a chat, and see what an issue is about when a chat mentions it. You connect with an API token that you create in your Atlassian account.

## Before you start

- **Desktop app only.** Each computer keeps its own Jira connection.
- **Settings** must list **Jira**. If it doesn't, update the app. If it still isn't there, Jira isn't available to you yet.
- Your site's address must end in `atlassian.net`, such as `your-company.atlassian.net`. Jira on your company's own servers doesn't work with this connection.
- You need an Atlassian account that can open the site in a browser. The app sees only the issues that account can see.

## Create an API token

1. Open the [Atlassian API tokens page](https://id.atlassian.com/manage-profile/security/api-tokens) and sign in with the account you use for Jira. Atlassian may ask you to confirm it's you.
2. Select **Create API token**. Don't choose the option with scopes, because the app can't connect with one of those tokens.
3. Give the token a name you'll recognize, such as "Unstoppable Code on my laptop".
4. Choose an expiration date. Atlassian allows one day to one year.
5. Create the token and copy it. Atlassian shows it only once.

Treat the token like a password. Paste it only in the app's Jira settings, never in a chat.

## Connect your site

1. Open **Settings** and select **Jira**.
2. Select **Connect Jira**.
3. In **Site**, enter your site's address.
4. In **Email**, enter the email address of your Atlassian account.
5. In **API token**, paste the token.
6. Select **Connect Jira**.

The app checks the token with your site before it saves it. The site then shows **Connected as** and your email address.

You connect one site at a time. To add another, select **Connect another site** and repeat the steps.

## Use your Jira issues

- **Start a task.** In a Code project, select **New worktree** on **New task**, then select **Issues**. Search by issue key or title, then choose an issue. The task runs in its own worktree, a separate copy of your repository on its own branch. You can also paste an issue's link into the message box.
- **Attach an issue to a chat.** Select **+** in the composer, then **Jira**. If Linear is connected too, the row reads **Issues** until the project is set to one of them.
- **Preview an issue.** Point to a Jira link or issue key in a chat to see its details.
- **Use issues in a workflow.** Workflow runs on your computer can read Jira issues. Runs in the cloud can't use this connection.

If you use both Jira and Linear, you can choose one for each project under **Issue tracker**:

- **Personal project:** open the project's settings. **Automatic** uses the trackers you've connected.
- **Organization's Code project:** open the project's settings and select **Shared setup**. The choice applies to everyone on the project, so you may not be able to change it.

## Let agents update Jira

The API token lets the app read your issues. Agents use a separate connection, Atlassian's MCP server, to read and update them. It has its own login.

1. In **Settings**, select **Jira** and find **Agent access**.
2. Select **Set up**. The app adds Atlassian's MCP server, and your browser opens Atlassian's login page.
3. Log in and approve access. The app takes you back to the Jira settings, where the row reads **Connected**.
4. Select **Start chat** to open a chat with the prompt "List my Jira tickets".

If you cancel the login or it fails, the app also takes you back to the Jira settings. The row says what happened. Select its button to try again.

If the row says the setup couldn't load, check your internet connection and select **Try again**.

If the row reads **Connected for Codex only**, for example, you connected through a plugin that your other agents can't use. Select **Connect** to add the connection that works with all of them. The one you have stays as it is.

For other servers, see [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server).

## Reconnect when a token expires

When a token expires or is revoked, the site's row says that Jira no longer accepts it.

1. Create a new token on the Atlassian API tokens page.
2. In **Settings**, select **Jira**, then select **Reconnect** beside the site.
3. Paste the new token in **API token** and select **Reconnect**.

If the row says the app couldn't reach the site, your token is still saved. Check your internet connection first.

## Disconnect a site

1. In **Settings**, select **Jira**.
2. Open the menu beside the site and choose **Disconnect**.
3. Select **Disconnect** to confirm.

This deletes the token from your computer. The token still works in Atlassian until you revoke it on the Atlassian API tokens page.

## Next steps

- [Start your first task](/support/getting-started/start-your-first-task)
- [Use the composer](/support/agents-and-models/use-the-composer)
- [Where your data goes](/support/privacy-and-security/where-your-data-goes)
