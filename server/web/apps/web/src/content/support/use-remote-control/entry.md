---
title: 'Use Remote control from a browser or phone'
description: 'Turn on Remote control in the desktop app, pair a browser, phone, or computer with a QR code or a six-digit code, and follow your agents from anywhere.'
date: 2026-12-17
author: drew-steadman
category: remote-and-teams
keywords:
  - remote control
  - pair a device
  - control my computer from my phone
  - remote access
  - portal
  - that computer is offline
heroImage: /support/remote-and-teams/use-remote-control/hero.png
draft: false
---

Remote control lets you follow and answer your agents from a browser, the mobile app, or another computer. Your agents keep running on your computer.

## Before you start

- **Sign-in required.** Every device you pair must be signed in to the same Unstoppable Code account. See [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).
- Keep the desktop app open, online, and awake on the computer you want to reach. A computer that is closed or asleep shows as **Offline** on your other devices.
- A paired device gets full access to the computer, including running commands. Pair only devices you trust.

## Turn on Remote control

1. In the desktop app, select your name in the sidebar to open the account menu, then select **Remote control**.
2. Select **Enable Remote control**. The dialog shows a QR code and a link for pairing.

You can also open **Settings**, go to **Remote control**, and turn on **Allow your other devices to control this computer**. It stays off until you turn it on.

## Pair with the QR code or link

With the QR code on screen, do one of these:

- Scan the QR code with your phone's camera.
- Select **Copy link**, then open the link in a browser on the other device.

The code lasts 10 minutes and works once. If it expires, select **Get a new code**. Devices you already paired keep working. When pairing finishes, select **Done**.

## Pair from the other device

You can also start on the device you want to use:

1. In a browser, sign in and open [Chat](/chat). Select **Connect desktop app to Remote control**.
2. Under **Connect a computer**, choose your computer and select **Connect**. Only computers on your account with Remote control turned on are listed.
3. The browser shows a six-digit code, and your computer asks for approval. Check that both show the same code, then select **Allow** on the computer. Select **Deny** if you don't recognize the request.

A request that nobody answers is denied after 3 minutes. In the mobile app, sign in with the same account, choose your computer from the list, and confirm the code on the computer the same way. Get the app from the [App Store](https://apps.apple.com/us/app/unstoppable-ai/id6786961568) or [Google Play](https://play.google.com/store/apps/details?id=com.unstoppabledomains.canopy).

To control another computer from this one, open **Settings**, go to **Remote control**, and select **Add a computer** under **Computers you can control**.

## What you can do remotely

From a browser or the mobile app, you can follow your chats, send messages, start new chats, answer an agent's questions, and work with your projects. In a browser, you can also browse the files in a project and check workflow runs.

To get an alert on your phone when an agent needs you, see [Turn on phone notifications](/support/remote-and-teams/turn-on-phone-notifications).

## End or remove access

- When a device connects, the desktop app shows a notice, **A device is controlling this computer**. Select **Disconnect** on it to end that session. Later, the **Remote control** item in the account menu shows a dot while a device is connected and opens the list of connected devices.
- To remove a device for good, open **Settings**, go to **Remote control**, and remove it from **Devices that can control this computer**. It needs your approval to pair again.
- To stop all remote access, turn off **Allow your other devices to control this computer** and select **Turn off**. Paired devices disconnect, and their pairings are kept until you turn it back on.

## How the connection is protected

Remote control traffic between your paired devices passes through an Unstoppable relay service. Your paired devices encrypt it end to end, so the relay forwards your chats and files without being able to read them. The relay still sees connection details, such as device names and when they connect. The web page that runs Remote control in your browser is served by Unstoppable.

Some things travel another way and are not covered by that encryption:

- Requests from Slack, Telegram, Discord, webhooks, and AI agents you connected under **External agents** reach this computer through our servers, which can read them.
- Phone notifications go through our servers and your phone's notification service.
- Activity you choose to upload with **Share activity** goes to our servers.
- **Sync lists to the web**, on by default in **Settings** under **Remote control**, sends the names and descriptions of this computer's skills, plugins, MCP servers, and workflows, and this computer's name, to our servers so the website can show them. It syncs only while Remote control is on.

See [Where your data goes](/support/privacy-and-security/where-your-data-goes).

## If it can't connect

- **That computer is offline.** Open the desktop app on that computer, and check that it's online and awake.
- **Can't reach the connection service** on the desktop means paired devices can't connect for now. The app retries on its own.
- If the browser says the computer's app is too old to connect from the web, [update the app](/support/troubleshooting/update-the-app) on that computer, then try again.

## Next steps

- [Turn on phone notifications](/support/remote-and-teams/turn-on-phone-notifications)
- [End an active session on another computer](/support/accounts-and-billing/end-an-active-session-on-another-computer)
