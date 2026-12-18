---
title: 'Fix a missing desktop notification'
description: 'Turn on notifications on this computer, choose which events notify you and where, and check that your operating system allows alerts from the app.'
date: 2026-11-27
updated: 2026-12-17
author: aaron-quirk
category: troubleshooting
keywords:
  - desktop notifications missing
  - test notification
  - no alert when agent finishes
  - windows notification settings
  - mac notification permissions
heroImage: /support/troubleshooting/test-desktop-notifications/hero.png
draft: false
---

When an agent finishes or a script fails while you're in another app and no alert appears, check three things: that the app may notify you on this computer, that the event you missed is turned on, and that your operating system allows the alerts.

The app has no button that sends a test notification. To check your settings, let a short task finish while the app is in the background.

## Before you start

- **Desktop app only.** Open Unstoppable Code on the computer where you expected the alert.

## Turn on notifications on this computer

1. Open **Settings** and select **Notifications**.
2. Under **Show notifications**, check the two places the app can notify you:
   - **In the app** shows banners while you work in the app. It is on unless you turned it off.
   - **On this computer** shows your operating system's notifications when the app is in the background. It is off until you turn it on.
3. Turn on **On this computer**. A **Sound** menu appears beside it. Choose **None** if you want silent alerts.

If you see banners inside the app but nothing on your desktop, **On this computer** is usually off.

When **On this computer** is off and an agent finishes while you're away, the app may show "A task finished while you were away". Select **Turn on notifications** in that notice to turn it on.

## Check the event you missed

On the same page, **Notify me about** lists the kinds of events that can notify you:

- **Chats**: an agent finished or needs you.
- **Git**: commits, pushes, and pull requests.
- **Runs**: scripts, hooks, the terminal, and workflows.
- **Comments**: comments on runs you shared.

1. Find the row for the event you missed and make sure its switch is on.
2. Open the menu beside the switch. It shows where that kind of event notifies you: **Everywhere**, **In the app**, or **On this computer**.
3. Make sure **On this computer** is selected if you want desktop alerts for that event.

Turning off both places for an event turns its switch off.

If you're already looking at the chat or worktree an alert is about, the app doesn't send a desktop notification for it. Switch to another app or another chat and the alerts come through.

## If alerts still don't appear

Your operating system can block notifications even when the app sends them.

- **macOS:** Open **System Settings**, select **Notifications**, then select Unstoppable Code. Make sure **Allow notifications** is on. Focus modes such as Do Not Disturb also hide alerts.
- **Windows:** Open **Settings**, select **System**, then **Notifications**. Make sure notifications are on for Unstoppable Code. Do not disturb also hides alerts.

After you change a permission, return to the app and let another task finish in the background.

## Next steps

- [Change the desktop notification sound](/support/getting-started/change-desktop-notification-sound)
- [Turn on phone notifications](/support/remote-and-teams/turn-on-phone-notifications)
