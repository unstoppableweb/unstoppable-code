---
title: 'Restore dictation access on macOS'
description: 'Check microphone and speech recognition access for Unstoppable Code on your Mac, then dictate a short message to test both permissions.'
date: 2026-11-27
author: tommy-irish
category: troubleshooting
keywords:
  - microphone denied
  - voice typing on mac
  - speech recognition access
  - missing microphone button
  - dictation permissions
heroImage: /support/troubleshooting/restore-dictation-access-on-macos/hero.png
draft: false
---

When you turn on dictation but speech never appears in the message box, the desktop app can tell you which of the two macOS permissions still needs your attention.

## Before you start

- Use a Mac running macOS 26 or later for on-device speech recognition.
- Open the Unstoppable Code desktop app on that Mac.

## Check the two permissions

1. Open **Settings** and select **Dictation**.
2. Turn on **Enable dictation** to add the microphone button to the chat input.
3. Check **Microphone** and **Speech Recognition** under **System access**. The app needs both.
4. If the app hasn't asked for access yet, select **Request access**. Allow access when macOS prompts you.
5. If either row says access was denied, select **Open System Settings** beside that row. Allow Unstoppable Code to use that permission. Repeat for the other row if needed.

For a permission restricted by system policy, ask whoever manages your Mac about that permission. To check whether your Mac supports dictation, look under **Compatibility**. Select **Re-check** beside **On-device speech recognition** to refresh the result.

## Test a short phrase

1. Open a chat and select **Dictate** in the message box.
2. Say a short phrase, then select **Stop dictation**.
3. Check the words in the message box. You can edit them before sending.

## Next steps

[Use the composer](/support/agents-and-models/use-the-composer) shows the keyboard shortcut for dictation and other ways to enter a message.
