---
title: 'Fix common error messages'
description: 'What common messages in chats, workflows, connectors, and the command-line tool mean, and what to do about each one.'
date: 2026-12-17
updated: 2027-01-01
author: drew-steadman
category: troubleshooting
keywords:
  - error message
  - the reply came back empty
  - your sign-in has expired
  - you're out of credits
  - request exceeded the size limit
  - couldn't start the background service
heroImage: /support/troubleshooting/fix-common-error-messages/hero.png
draft: false
---

This page lists messages you might see in a chat, a workflow, or the command-line tool, what each one means, and what to do. Some entries say how a message differs between version 1.36.x of the desktop app and later versions. Version 1.36.x means 1.36.2 and any other version that starts with 1.36. To see which version you have, open **Settings** and select **About**. Search the page for the words you see. Each entry links to the article that explains the feature in more detail.

## The app and its background service

### Couldn't start the background service

Also shown as "Couldn't reach the background service". The desktop app runs a background service that loads your files and saves your projects. Until it's back, files and folders may not load, and projects can't be added or changed. Select the button the notice shows, **Restart app** or **Try again**. If the notice comes back, or the app shows an error page instead of opening, select **Copy diagnostics** or **Copy details for IT**, whichever you see. In versions after 1.36.x, the button on the error page can read **Copy details**. Include the copied text when you [contact support](/support/troubleshooting/contact-support). A title that starts with "Still couldn't" means the last try failed too.

The notice can name a cause:

- "Files left by an earlier run are blocking it." Run the command the notice shows in a terminal, then restart the app.
- "The app's data folder is shared with another account." Remove the other account's access to that folder, then restart the app.

On a work computer, security software can stop the service from starting. See [Allow the app on a managed computer](/support/privacy-and-security/allow-the-app-on-a-managed-computer).

### Something's stuck in the background

The app lost its background service for the rest of this run, so you can't add or change projects. Restart the app.

## Chats and models

### Sending paused

The composer holds new messages for one of two reasons, which the line after the title names:

- "Unstoppable Code is at its limit of 10 concurrent chat turns, so wait for one to finish before sending another." The number is your cap on active chat turns. Your draft stays in the composer. Wait for a turn to finish, or select **Open performance settings** to raise the cap. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).
- "Memory pressure is high, so sends resume when active work finishes." You see this in version 1.36.x when memory use is high and new turns are held. Either you turned on the memory pause, or you're also at your cap on active chat turns. If the pause is off, wait for a turn to finish or raise the cap. See [Pause new work when your computer is low on memory](/support/troubleshooting/pause-new-work-when-memory-is-low).

Another wording, "Sends resume when active work finishes.", means the same as the first.

### Waiting because the maximum number of chats is running

In versions after 1.36.x, a message in a chat's queue shows "Waiting because the maximum number of chats is running. Sends by itself when one finishes." You've reached your cap on active chat turns. The message starts on its own when a turn finishes. To start it sooner, raise the cap in **Settings** > **Advanced** > **Limits**. See [Cap how many chats and workflow runs run at once](/support/troubleshooting/cap-active-chats-and-workflow-runs).

### Messages waiting for memory

In versions after 1.36.x, "1 message waiting for memory", or a number of messages, means the app's memory is high, so new turns wait while running ones finish. Your messages start on their own, in order, and nothing is lost. Select **Start now** to start the oldest one right away. See [Pause new work when your computer is low on memory](/support/troubleshooting/pause-new-work-when-memory-is-low).

### Claude usage limit reached

Also shown as "Codex usage limit reached". Your Claude or ChatGPT subscription hit one of its usage windows. Wait for the reset time the notice shows, continue with another provider, or use AI credits. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits). If you use several accounts through the Multi-account proxy, see [Use several subscription accounts](/support/accounts-and-billing/use-several-subscription-accounts).

### You're out of credits

The chat runs on AI credits and your balance is empty. Your message is saved. Select **Buy credits** to add more, then send it again, or choose another provider. If an organization pays for your credits, ask an org admin to raise your spending limit. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

### This chat reached its credits limit

This chat used all the credits it was allowed. Buying more credits doesn't raise the limit for this chat, and trying again stops the same way. Start a new chat, which starts with a fresh limit.

### You're no longer in this organization

The chat bills to an organization you left, so its credits can't pay for it. Ask an org admin to add you back.

### Claude model changed

The chat shows "Claude model changed from" one model "to" another. Claude Code usually does this when it can't answer with the chat's model. From version 1.36.2, the chat then keeps the model or model preset you chose. Its replies can still come from the other model. To try your model again, quit and reopen the app, then send a message in the same chat. You can also start a new chat with that model. If the message appears again, choose another model for now. See [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).

### Your sign-in has expired

A sign-in that the action needed has ended. It may be your Unstoppable Code account, GitHub (for example, when a push fails), or a connector. Sign in again to the service you were using, then retry. For your Unstoppable Code account, see [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).

### This chat is too large to send

One request from the chat was larger than 8 MiB, the limit for chats that run on AI credits or on an AI gateway. The limit counts the bytes the app sends, not tokens, so long chats with many screenshots, files, or large tool results reach it sooner. It cannot be changed, and sending again builds the same request. Select **Start new chat** on the notice. The app opens a new chat with a summary of this one in the message box, for you to review and send. A chat on another computer you control from this one, and a cloud chat, offer only **Copy details**. Start a new chat there yourself. To keep it from happening again, see [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching).

### invalid_encrypted_content in a Codex chat

An error that mentions `invalid_encrypted_content` means a Codex chat's saved history holds content that the current provider or account can't read. It can follow a change of ChatGPT account. It can also follow a move of a compacted Codex chat between AI credits and a gateway that reach the same provider. When the provider refuses that content, the app rebuilds the chat's history once, in a form that provider can read, and sends your message again. You see this error only if that doesn't work. Then start a new chat on the provider you want. See [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider).

### The reply came back empty

The agent's turn ended without any reply, tool result, or file change. This notice appears in the desktop app. Choose what to do:

- **Resume** has the agent pick up where it stopped.
- **Try again** sends your message again. It's off when the turn already ran tools, because it could repeat work that's done.
- **Report this** sends us a report about the empty reply.

In version 1.36.x, the notice can also appear after a turn that another chat, a Bot, or a watcher started. If the agent had nothing to add, close the notice.

In versions after 1.36.x, a turn that another chat, a Bot, or a watcher started can end without a reply, and it doesn't show this notice: the agent had nothing to add, for example after a message that said no reply was needed. A message from a workflow or an automation still shows it, and so does a hook's prompt.

If you get the notice after your own message that needed no answer, close it. Nothing is lost. If the notice goes away on its own, the reply arrived late and nothing needs doing.

If messages still wait in the queue after a turn ends, select **Try again** on the waiting message. See [Steer or queue a message](/support/agents-and-models/steer-or-queue-a-message).

### claude.ai connectors unavailable in this chat

Also shown as "claude.ai connectors may be unavailable in this chat". The connectors you added on claude.ai only load when Claude runs on your own Claude sign-in. Chats that run through the Multi-account proxy, on AI credits, on an AI gateway, or with an API key can't use them. For one Claude chat on the Multi-account proxy, choose **Claude login** in its usage control (see [Choose which account a chat uses](/support/accounts-and-billing/choose-which-account-a-chat-uses)). To use the same tools in every chat, select **Manage connections** and add them to the app. See [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server).

### The multi-account proxy can't run this chat

The chat runs through the Multi-account proxy, and none of the proxy's Claude or Codex accounts can take it. The line under the title says why:

- The proxy has no accounts for that agent.
- Its accounts need a new sign-in.
- None of them can be used, because they're turned off or signed out.

Select **Open proxy settings**, then sign in again, turn an account on, or add one. To stop using the proxy for that agent, turn off **Use for Claude** or **Use for Codex** there. See [Use several subscription accounts](/support/accounts-and-billing/use-several-subscription-accounts).

### Account proxy routing changed before this request was sent

The full message is "Account proxy routing changed before this request was sent. Retry to use the updated routing settings." The Multi-account proxy's settings changed while the chat was sending. For example, you turned the proxy off, changed **Use for Claude** or **Use for Codex**, or reconnected to the proxy. Nothing went to the old route. Send your message again, and it goes by the new settings. See [Choose which account a chat uses](/support/accounts-and-billing/choose-which-account-a-chat-uses).

### Agent send acceptance could not be confirmed

The full message is "Agent send acceptance could not be confirmed; do not resend this input." An agent or a workflow step sent a message to another chat, and the app couldn't confirm that the chat took it. It may have arrived anyway, so don't resend it right away. Open the other chat and check its transcript and its queue. If the message is there, don't send it again. If the chat is busy, wait for its turn to end and check again. Send the message again only if it still hasn't arrived. See [Continue a chat when something finishes](/support/workflows/get-notified-with-watchers#when-a-message-cant-be-confirmed).

## Approvals and files

### Command blocked by a safety rule

The app could not check what the command would do, so it can't be approved from a prompt. A common cause is a script passed inline with `<<` (a heredoc), whose lines look like separate shell commands. Ask the agent to save the script to a file and run the file instead. See [How approval rules apply across projects and chats](/support/privacy-and-security/approvals-across-projects-and-chats).

### Couldn't tell which MCP server runs a tool

In version 1.36.x, the message is "Ambiguous MCP server/tool identity; denied by default." It appears when the name of an MCP server or tool contains two underscores in a row (`__`). Use the server from a Codex chat, which asks for approval as usual, or rename the server or tool so its name has no `__`.

In versions after 1.36.x, the message starts "Couldn't tell which MCP server runs" and names the tool. The tool's name has two underscores in a row (`__`) in a place that could split it between more than one server and tool, and the app couldn't match it to exactly one connected server, so it blocks the call instead of asking. The message says which servers the name could belong to:

- If it says both servers are connected, two servers fit the name. Rename one of them so neither name starts with the other's name followed by `__`.
- If it says two servers appear as the same name in tool calls, rename one of them.
- If it says no connected server has that name, check that the server is connected in the chat, then try again.
- If it says the chat couldn't list its connected servers, rename the server or tool so its name has no `__`.

See [How approval rules apply across projects and chats](/support/privacy-and-security/approvals-across-projects-and-chats#why-some-commands-always-ask-or-are-blocked).

### A chat can't send a message to another chat

The agent's refusal ends with "so this chat cannot message it". The agent tried to send a message to a chat that runs with broader approvals than its own, such as a more permissive mode, extra allow rules, or fewer deny rules. The message would start a turn under the other chat's approvals, so the app blocks it. The refusal names modes as "Ask", "Auto", and "Full Access".

If the refusal says a chat's tool approvals "could not be read in full", and ends with "so it cannot message chat" and an ID, a rule, setting, or folder they depend on could not be found, and the app blocks the message to be safe. See [How approval rules apply across projects and chats](/support/privacy-and-security/approvals-across-projects-and-chats).

### Couldn't open file

In the desktop app, a file link in a chat that runs on your computer didn't open. The file may have moved or been deleted, or the path may match more than one file. In version 1.36.x, the file may also be outside the folders the chat works in. Check that the file still exists at the path in the link, or open it from your file browser.

### Outside this chat's folder

You see this in versions of the desktop app after 1.36.x. A link in a chat that runs on your computer points to a document outside the folders the chat works in, such as a note in an Obsidian vault or a file in a synced Google Drive folder. The app doesn't show those files itself. Select **Open in default app** beside the message to open the document in the app your computer uses for that kind of file. Nothing opens until you select it. Links written as `file://` addresses work the same way.

Version 1.36.x shows "Couldn't open file" instead, and shows `file://` links as plain text.

### Couldn't open this kind of file from a chat

You see this in versions of the desktop app after 1.36.x. A link in a chat points outside the chat's folder to something a chat can't open, such as a script, an app, a folder, a web page, or an archive. Opening those could run a program, so the app leaves them where they are and doesn't offer **Open in default app**. To look at it, find it in your file browser.

Version 1.36.x shows "Couldn't open file" instead.

### Couldn't find an app for this link

You see this in versions of the desktop app after 1.36.x. You selected a link to another app, such as an `obsidian://` link, and no app on your computer opens that kind of link. Install the app, then select the link again. The desktop app opens only some kinds of app links, such as Obsidian's links that open or search for a note. Other app links show as plain text, not as links. Version 1.36.x shows all of them as plain text.

### This file isn't in the task's folder

This appears in cloud chats, in the desktop app and on the website. The link points outside the folders the chat works in, so it doesn't open.

A link that shows **File not found**, in the desktop app or on the website, points inside those folders, but no file is there.

## Workflows

### This step needs the desktop app

The workflow ran from the command-line tool, and one of its steps, such as sending a message to an agent's chat, only runs inside the desktop app. Start the workflow from the app, or have another tool start it with a workflow webhook, which runs it in the desktop app. See [Run workflows from outside the app](/support/workflows/run-workflows-from-outside-the-app).

### Previous run is still active

The **Runs** tab shows it as "The previous run was still going, so this one was skipped". A scheduled time arrived before the schedule's previous run had finished starting, so the app skipped that time. Once a run's workflow has started, it doesn't hold up the next one. See [Run a workflow on a schedule](/support/workflows/run-a-workflow-on-a-schedule).

### The name doesn't match a bundled action

The full message starts with the name a workflow step uses and ends with "doesn't match the name of a bundled action. The spelling must match exactly, as in builtin/run-pipeline." The step's `uses` line isn't written exactly as the action's name. For example, it has a capital letter or an extra space. Correct it in the workflow, then run the workflow again.

You can also see this when an agent writes a workflow that names an action your version doesn't have. When you run a workflow with a name that doesn't exist, the message starts with "Unable to resolve action" instead.

### Workflow not found

The workflow behind a run was deleted, so the run can't be retried or started over. A paused run of a deleted workflow can still be resumed. See [Turn off schedules, cancel runs, and delete workflows](/support/workflows/pause-cancel-and-delete-workflow-runs).

## Connectors and the command-line tool

### Login came back from a different service

The full message ends with "Connect again." or "Log in again." The sign-in page sent its answer from a different service than the one the connector uses, so the app didn't accept it. Select **Connect** again and finish on the page the app opens. If it keeps happening, the connector's sign-in may be set up wrong, so contact whoever runs it. See [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server).

### Couldn't find a running Unstoppable Code

The full message is "Couldn't find a running Unstoppable Code. Open Unstoppable Code, then try again." The command-line tool needs the desktop app for this command. Open the app and run the command again. See [Use the command-line tool](/support/remote-and-teams/use-the-command-line-tool).

## Related articles

- [Contact support](/support/troubleshooting/contact-support)
- [Feature guide](/support/getting-started/feature-guide)
