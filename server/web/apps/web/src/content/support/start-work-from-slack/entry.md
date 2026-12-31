---
title: 'Start work from Slack'
description: 'Mention @unstoppable in a Slack thread or message it directly, and Orchestrator on your computer starts the work and answers in the thread.'
date: 2026-12-08
updated: 2026-12-30
author: drew-steadman
category: messaging-and-webhooks
keywords:
  - slack integration
  - mention @unstoppable
  - slack bot
  - ask agents from slack
  - add to slack
heroImage: /support/messaging-and-webhooks/start-work-from-slack/hero.png
draft: false
---

Connect Slack, and you can mention `@unstoppable` in any thread to ask Orchestrator on your computer for help. It reads the thread, starts the work on your computer, and answers right there, so a bug report, a screenshot, or a request from a teammate turns into work without leaving the conversation.

## Before you start

- **Sign-in required.** Your Slack account is linked to your Unstoppable Code account.
- The computer that does the work needs the desktop app open and online.
- Someone in your Slack workspace adds the app once. Go to the [Add to Slack page](/slack) and select **Add to Slack**. If your workspace needs approval for new apps, Slack asks an admin first.

## Connect your Slack account

1. Open **Settings** and go to **Connections**.
2. Under **Messaging apps**, find **Slack** in the **Available** list and select **Connect**.
3. In **Connect Slack**, if you have more than one computer, choose the one that should do the work. In the desktop app, **This computer** comes first and sets up the computer you're on.
4. Select **Connect**, then finish signing in with Slack in your browser.

![The Connect Slack dialog over the Messaging apps list. It reads When you mention @unstoppable in Slack, your agents on this computer can start work. Only your own posts reach it. Below that, Is your workspace new to Unstoppable Code? Add it to Slack first., and the Cancel and Connect buttons](/support/messaging-and-webhooks/start-work-from-slack/connect-slack-dialog.png)

Your workspace moves to the **Connected** list as "Acme · Slack", with your workspace's name, and reads "Starts work on this computer". To add another workspace you belong to, select **Connect** on **Another Slack workspace** in the **Available** list. Each workspace starts work on one computer.

If **Connect Slack** says your workspace is new, select **Add it to Slack first.** and come back when the app is added.

## Ask from Slack

- **In a channel,** mention `@unstoppable` with your request. The answer arrives in a thread under your message.
- **In a direct message,** message `@unstoppable` and the answer arrives in a thread. Slack shows its agent view for direct messages only on paid Slack plans; the messages work on any plan.
- **Keep talking without mentioning it.** After a reply, your next messages in that thread are answered without another mention, until 24 hours after the last answer. To end it early, send `@unstoppable stop` in the thread.

Orchestrator can read the thread it was mentioned in and open the files and screenshots posted there, so "@unstoppable fix the bug in this screenshot" works as written. Only your own messages start work on your computer. Teammates who want to ask their own computers connect their own Slack accounts.

Small requests get an answer in the thread. Bigger ones start a task on your computer, and the thread gets a message when it starts and the result when it's done. Each Slack conversation is a tab in Orchestrator under **Slack conversations**, where you can read along or reply.

When a step needs your approval, the thread says "Waiting for your approval in Unstoppable Code on your computer." Answer it in the app.

In a channel thread, everyone can see the answers, the approval note, and notes that work is still running or stopped. Only you see notes about setup or about a computer that is offline or can't be reached.

If the first answer takes more than 2 hours, the thread says the work is still running, and no answer follows there. A longer task can also stop sending updates to the thread before it ends, so check the app for the result.

When Bots are available on your account, one of your Bots can answer instead of Orchestrator, for example when your request names it.

## Ideas for Slack

- **Turn a bug report into a fix.** Reply in the thread where someone posted the error and a screenshot: "@unstoppable reproduce this in acme-web and open a pull request with a fix."
- **Answer a question with the code at hand.** When a teammate asks how a feature works, mention `@unstoppable` in their thread and let Orchestrator read the code on your computer to answer.
- **Check in from your phone.** Message `@unstoppable` in the Slack app on your phone: "What are my agents working on, and does anything need me?"
- **Hand off at the end of a meeting.** In the meeting's thread: "@unstoppable start a task to add the three follow-ups above to the roadmap doc."

## Slack, Telegram, or Discord?

Choose Slack when your team already works there. It's the one built for work in shared threads: Orchestrator reads the whole thread and its files, you can keep talking for 24 hours without mentioning it, and you can connect several workspaces. A workspace admin may need to approve the app first.

For a private line to your computer from your phone, with no workspace to set up, see [Start work from Telegram](/support/messaging-and-webhooks/start-work-from-telegram). For community servers and a `/ask` command, see [Start work from Discord](/support/messaging-and-webhooks/start-work-from-discord). To connect a tool or script instead of a chat app, see [Connect other tools with webhooks](/support/messaging-and-webhooks/connect-other-tools-with-webhooks).

## Pause, move, or disconnect

On the workspace's row under **Connected**, select the **…** button to open its menu:

- **Pause** stops mentions from starting work until you select **Resume**.
- **Change computer** sends future mentions to another of your computers.
- **Disconnect** stops your mentions in that workspace from reaching your computer. You can connect again any time.

If the computer is offline, `@unstoppable` replies that it can't answer yet. Open Unstoppable Code on that computer and mention it again, or select **Change computer**. If it says your computer isn't listening for Slack mentions, select **Turn on** next to your Slack workspace in **Settings** under **Connections** on that computer.

## Next steps

To choose what agents may do without asking, so fewer requests wait for approval, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).
