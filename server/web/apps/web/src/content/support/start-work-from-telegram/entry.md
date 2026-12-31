---
title: 'Start work from Telegram'
description: 'Message the Unstoppable Code bot in Telegram, and Orchestrator on your computer starts the work and replies in the chat, from any phone.'
date: 2026-12-08
updated: 2026-12-28
author: drew-steadman
category: messaging-and-webhooks
keywords:
  - telegram bot
  - message agents from my phone
  - UnstoppableCodeBot
  - telegram integration
  - ask agents from telegram
heroImage: /support/messaging-and-webhooks/start-work-from-telegram/hero.png
draft: false
---

Connect Telegram, and a private chat with the Unstoppable Code bot becomes a direct line to Orchestrator on your computer. Every message you send it starts work there, and the reply comes back in the chat, so you can hand off a task from your phone in a few seconds, with no workspace or admin to set up.

## Before you start

- **Sign-in required.** Your Telegram account is linked to your Unstoppable Code account.
- The computer that does the work needs the desktop app open and online.
- Install Telegram on your phone or computer and sign in to it.

## Connect Telegram

1. Open **Settings** and go to **Connections**.
2. Under **Messaging apps**, find **Telegram** in the **Available** list and select **Connect**.
3. In **Connect Telegram**, choose the computer that should do the work. In the desktop app, **This computer** sets up the computer you're on.
4. Select **Open Telegram**. Telegram opens a chat with `@UnstoppableCodeBot`.
5. In that chat, select **Start**.

The bot replies that you're connected and names the computer that does the work. Telegram moves to the **Connected** list, with your Telegram username, and reads "Starts work on this computer".

The link works once and expires in 10 minutes. If Telegram didn't open, **Finish in Telegram** shows the link under **Didn't open?** with **Copy**, so you can open it on another device. If it expired, select **Start again**.

![The Finish in Telegram dialog. It reads In the chat with @UnstoppableCodeBot, tap Start. This link works once and expires in 10 minutes. Below that, Didn't open? with the t.me/UnstoppableCodeBot link and a Copy button, and Cancel](/support/messaging-and-webhooks/start-work-from-telegram/finish-in-telegram-dialog.png)

## Message the bot

- **In your private chat with the bot,** every message you send starts work. You don't need a command or a mention.
- **In a group,** add `@UnstoppableCodeBot` like any other member. It answers when you mention it or reply to one of its messages, and each person who has connected their own Telegram account gets their own conversation. In a group with topics, each topic is its own conversation.

Small requests get an answer in the chat. Bigger ones start a task on your computer, and the chat gets a message when it starts and the result when it's done. Long answers arrive as several messages. Each Telegram conversation is a tab in Orchestrator under **Telegram conversations**, where you can read along or reply.

Orchestrator reads the text of your messages and the captions on photos and files. It can't open photos, files, or voice messages, and it can't read earlier messages in the chat, so put what it needs in the message itself.

When a step needs your approval, the bot says "Waiting for your approval in Unstoppable Code on your computer." Answer it in the app.

In a group, everyone can see the answers, the approval note, and notes that work is still running or stopped. Notes about setup, or about a computer that is offline or can't be reached, go to your private chat with the bot. Start that chat first.

The bot waits up to 2 hours for an answer or a task's result. After that, it says the work is still running and sends nothing more for that request, so check the app.

When Bots are available on your account, one of your Bots can answer instead of Orchestrator. Turn on **Answer Telegram messages** for that Bot, then start your message with its name. The chat stays with that Bot until you start a message with the name of another Bot or Orchestrator. See [Start a Bot on a schedule or trigger](/support/agents-and-models/start-a-bot-on-a-schedule-or-trigger).

## Ideas for Telegram

- **Hand off an idea on the go.** On a walk or in line for coffee: "Start a task in acme-web to add dark mode to the settings page."
- **Check on long work.** "Did the migration task finish? Summarize what changed."
- **Run a side project with a friend.** Add the bot to a small group for the project. Each of you mentions it to start work on your own computer.
- **Unblock an agent from anywhere.** "What does the agent working on the billing fix need from me?"

## Telegram, Slack, or Discord?

Choose Telegram for a personal, private line to your computer. There's nothing to install in a workspace and no admin to ask, the chat needs no mention, and it works the same on any phone or computer. It reads only the text you send, and you can connect one Telegram account.

When your team discusses work in shared threads and you want Orchestrator to read them and their files, see [Start work from Slack](/support/messaging-and-webhooks/start-work-from-slack). For community servers and a `/ask` command, see [Start work from Discord](/support/messaging-and-webhooks/start-work-from-discord). To connect a tool or script instead of a chat app, see [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks).

## Pause, move, or disconnect

On the Telegram row under **Connected**, select the **…** button to open its menu:

- **Pause** stops your messages from starting work until you select **Resume**.
- **Change computer** sends future messages to another of your computers.
- **Disconnect** unlinks your Telegram account. You can connect again any time.

If the computer is offline, the bot replies that it can't answer yet, and the message isn't saved for later. Open Unstoppable Code on that computer and message the bot again, or select **Change computer**.

## Next steps

To choose what agents may do without asking, so fewer requests wait for approval, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).
