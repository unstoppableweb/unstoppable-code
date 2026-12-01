---
title: 'Test a missing desktop notification'
description: 'Send a test notification, check the alert category for the event you missed, and verify that your operating system allows notifications.'
date: 2026-11-27
author: aaron-quirk
category: troubleshooting
keywords:
  - desktop alerts missing
  - test notification
  - no script completion alert
  - windows notification settings
  - mac notification permissions
heroImage: /support/troubleshooting/test-desktop-notifications/hero.png
draft: false
---

When a script finishes while you're in another app and the expected alert never appears, you can send a test notification from settings without running the whole script again.

## Before you start

- Open Unstoppable Code on the computer where you expected the alert.

## Send a test alert

1. Open **Settings** and select **Notifications**.
2. Turn on **Send OS notifications**. This setting controls alerts outside the app.
3. Beside **Test notification**, select **Send test**. Look for an alert from Unstoppable Code on your desktop.

If you see an in-app banner during normal use, your desktop alerts can still be off. The app has a separate switch for each.

## Check the event you missed

1. On the same page, find **Categories**.
2. Find the row for the missing alert. For example, **Script** covers script completions and failures.
3. Select the checkbox in the **OS notification** column for that row.
4. Select **Test** on the same row. If the button is unavailable, check both the row's checkbox and **Send OS notifications**.

If alerts arrive while you're in another app but disappear while you're looking at Unstoppable Code, check **Skip while Unstoppable Code is focused**. Turn it off if you also want desktop alerts while the app is in front.

## If the desktop test fails

On macOS, open **Notifications** in **System Settings** to check whether Unstoppable Code can send notifications. On Windows, open **Settings**, then **System**, then **Notifications**. After changing the permission, return to the app and select **Send test** again.

## Next steps

[Settings worth reviewing](/support/getting-started/settings-worth-reviewing) covers the other notification choices in the desktop app.
