---
title: 'Unstoppable Code vs Waku (2026): Continue a Task from Your Phone'
seoTitle: 'Unstoppable Code vs Waku: Continue a Task from Your Phone'
description: 'Unstoppable Code vs Waku for remote access. Scan a QR code to reopen a desktop chat or connect Waku’s mobile client to the daemon that runs your task.'
date: 2026-12-21
updated: 2026-12-21
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'remote access',
    'continue a coding task from your phone',
    'waku mobile',
    'remote control',
  ]
heroImage: /blog/unstoppable-code-vs-waku-remote-access/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to [pair your phone’s browser by scanning a QR code](https://unstoppable.ai/support/remote-and-teams/use-remote-control) and reply in your desktop chat. Choose Waku if you want to use the [mobile client](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/README.md) to reopen a session on the computer running it, as long as your phone can connect to that computer.**

## The Short Answer

| What you need  | Unstoppable Code                                                                                                                                    | Waku                                                                                                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| On the host    | Leave the desktop app signed in, open and online with [Remote control enabled](https://unstoppable.ai/support/remote-and-teams/use-remote-control). | Keep a [Waku daemon](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md) running and reachable from the phone.                |
| On the phone   | Open the pairing link in a browser and use the same Unstoppable Code account.                                                                       | Install the mobile client and add the [daemon address and token](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/README.md).                |
| Where to reply | Reopen the chat on the paired computer.                                                                                                             | Open the existing session and [send from its composer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/mobile-composer.tsx). |

## Give the task one more instruction from home

Say you left a coding agent working on a CSV export. It finished the first pass while you were away from your desk and reported that the usual rows export correctly. You remember one edge case on the way home. What happens when a customer’s name contains a comma?

That’s a small enough follow-up to send from a phone. Ask the agent to add a test with a name like “Smith, Jane” and report whether it comes back as one field. You’ll want the conversation with the export work already in it. When you get back to your desk, you can read the result alongside the original request and review the changes on a bigger screen.

## Pair a browser with Unstoppable Code

Start at the computer running the task. Open the account menu in the desktop sidebar and select **Remote control**. If it’s off, choose **Enable Remote control**. Scan the QR code with your phone camera to open the browser. You can also open the link from **Copy link**. Sign in with the same account as on the desktop and finish pairing. The QR code is good for ten minutes and works once, so do the scan while you’re at the computer. [Remote control setup](https://unstoppable.ai/support/remote-and-teams/use-remote-control)

Leave the computer awake and online with the desktop app open. From home, open the paired computer’s chats in the browser and find the CSV export conversation. Read the last reply and send the test request there. The agent runs on the computer you paired. If the browser shows the computer as **Offline**, check the host when you’re back at it. [Remote control help](https://unstoppable.ai/support/remote-and-teams/use-remote-control)

## Connect Waku Mobile to the daemon that has the task

A Waku daemon is the process on the host that runs the agent sessions and holds the task data. On the host, install and sign in to a supported command-line coding agent such as Codex CLI. If you use the daemon that comes with Waku Desktop, enable remote daemon access in **Settings → Daemon**. For the phone to connect from home, that daemon needs to be running and reachable from there. [Waku host requirements](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) · [Daemon documentation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md)

In the mobile client, add the daemon using its address and token. Once connected, use the task drawer to find the export session. Open it to read the transcript and send the follow-up in the composer. [Mobile setup](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/README.md) · [Task drawer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/task-drawer.tsx) · [Session view](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/session-view.tsx) · [Mobile composer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/mobile-composer.tsx)

## Which one should you pick?

Think about where your next task is likely to run. If you usually work from the same desktop, choose Unstoppable Code and use that computer as your starting point. [Unstoppable Code support](https://unstoppable.ai/support/remote-and-teams/use-remote-control)

If you already use Waku Mobile, you can give each connection a project name so you know which one to open when a colleague asks about a particular export. [Waku Mobile](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/README.md) · [Daemon profile editor](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/app/daemon-editor.tsx)

## Frequently Asked Questions

**Do I need the Unstoppable mobile app to reply?** A paired phone browser can open the desktop chat and send a message.

**Can Waku Mobile open a task I started at my desk?** Yes. Connect to the daemon that hosts the task and select the existing session in the task drawer.

## Related reading

- [Keep your agents moving from your phone](/blog/categories/ai-agents/article/keep-your-agents-moving-from-your-phone)
- [Follow your agents from the Unstoppable mobile app](/blog/categories/announcements/article/follow-your-agents-from-the-unstoppable-mobile-app)

## Sources

- Waku · December 21, 2026 · [Host and agent setup](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) · [Daemon](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-daemon/README.md) · [Mobile connection](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/README.md)
- Waku · December 21, 2026 · [Profile editor](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/app/daemon-editor.tsx) · [Task drawer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/task-drawer.tsx) · [Session view](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/session-view.tsx) · [Mobile composer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/apps/mobile/src/components/mobile-composer.tsx)
