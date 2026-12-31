---
title: 'Start work from Discord'
description: 'Mention the Unstoppable Code bot, message it, or use /ask in Discord, and Orchestrator on your computer starts the work and answers there.'
date: 2026-12-08
updated: 2026-12-28
author: drew-steadman
category: messaging-and-webhooks
keywords:
  - discord bot
  - discord slash command
  - /ask command
  - discord integration
  - ask agents from discord
heroImage: /support/messaging-and-webhooks/start-work-from-discord/hero.png
draft: false
---

Connect Discord, and you can ask Orchestrator on your computer for help from any server the bot is in, or from a direct message. Mention the bot, message it, or use the `/ask` command. Each request in a server gets its own thread, so the channel stays readable while the work happens on your computer.

## Before you start

- **Sign-in required.** Your Discord account is linked to your Unstoppable Code account.
- The computer that does the work needs the desktop app open and online, and it must already be set up for agents. If **Connect Discord** says to connect a computer for agents first, open the account menu in the sidebar and select **External agents**, which opens in your browser. Select **Connect** next to your computer, then choose **Allow** on that computer. A computer is listed there once you turn on **Remote control** in its **Settings**.
- To use the bot in a server, add it to that server. You need permission to manage the server.

## Add the bot to a server

1. Open **Settings** and go to **Connections**.
2. Under **Messaging apps**, find **Discord** in the **Available** list and select **Connect**.
3. In **Connect Discord**, select **Add to Discord**.
4. In Discord, choose your server and approve the bot.

The bot brings the `/ask` command to that server. Removing the bot from the server stops it answering there.

## Connect your Discord account

1. In **Connect Discord**, choose the computer that should do the work.
2. Select **Log in with Discord**, then finish signing in with Discord in your browser. Discord only shares your account's identity.

![The Connect Discord dialog. It reads Mentions, DMs and /ask from your Discord account start work on the computer you choose., with the Computer list set to This computer (Work MacBook). Below that, To use it in a server, the bot has to be in that server. Add to Discord, and the Cancel and Log in with Discord buttons](/support/messaging-and-webhooks/start-work-from-discord/connect-discord-dialog.png)

Discord moves to the **Connected** list, with your Discord username, and reads "Starts work on" and the computer's name. You can connect one Discord account.

## Ask from Discord

- **Mention the bot in a server channel.** It starts a public thread named "Unstoppable Code conversation" and answers there. Mention it again in that thread to keep the conversation going.
- **Use `/ask`** in a server or a direct message, and type your request in the `question` field. The reply fills in where you asked.
- **Message the bot directly** for a private conversation.

Small requests get an answer right away. Bigger ones start a task on your computer, and Discord gets a message when it starts and the result when it's done. Each thread and each direct message is a tab in Orchestrator under **Discord conversations**, where you can read along or reply.

Orchestrator can read the earlier messages in its thread, but it can't open attachments, so paste the text it needs. Only your own messages start work on your computer. Others in the server connect their own Discord accounts to ask their own computers.

When a step needs your approval, the bot says "Waiting for your approval in Unstoppable Code on your computer." Answer it in the app.

In a server, everyone in the channel or thread can see the answers, including answers to `/ask`. They also see the approval note and notes that work is still running or stopped. Only you see notes about setup, or about a computer that is offline or can't be reached. They usually arrive in your direct messages with the bot, or for `/ask`, as a reply only you can see.

The bot waits up to 2 hours for an answer or a task's result. After that, it says the work is still running and sends nothing more for that request, so check the app.

## Ideas for Discord

- **Answer questions in your project's community.** When someone in your open source project's server reports a bug, mention the bot in their message: "Find where this error comes from and draft a fix." The thread keeps the channel tidy.
- **Check on your agents privately.** Message the bot directly, or use `/ask` in that direct message: "/ask question: What did my agents finish today?" In a server, everyone in the channel sees the answer.
- **Run a hackathon team.** Add the bot to the team's server. Each teammate mentions it to start work on their own computer, and every request gets its own thread.

## Discord, Slack, or Telegram?

Choose Discord for community and hobby servers, and when you want a `/ask` command or a separate thread for every request. You add the bot to servers you manage, and you can connect one Discord account. It reads its thread but not attachments.

When your team discusses work in Slack and you want Orchestrator to read threads and their files, see [Start work from Slack](/support/messaging-and-webhooks/start-work-from-slack). For a private line to your computer from your phone, with nothing to install in a server, see [Start work from Telegram](/support/messaging-and-webhooks/start-work-from-telegram). To connect a tool or script instead of a chat app, see [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks).

## Pause, move, or disconnect

On the Discord row under **Connected**, select the **…** button to open its menu:

- **Pause** stops your messages from starting work until you select **Resume**.
- **Change computer** sends future requests to another of your computers.
- **Disconnect** unlinks your Discord account. You can connect again any time.

If the computer is offline, the bot replies that it can't answer yet, and the request isn't saved for later. Open Unstoppable Code on that computer and ask again, or select **Change computer**.

## Next steps

To choose what agents may do without asking, so fewer requests wait for approval, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).
