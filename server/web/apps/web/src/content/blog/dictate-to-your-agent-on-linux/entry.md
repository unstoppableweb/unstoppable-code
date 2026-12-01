---
title: 'Dictate to your agent on Linux'
seoTitle: 'Dictate to your AI coding agent on Linux'
description: 'Talk to your agent instead of typing on Linux: download a speech model once, then dictate into the composer. Speech is recognized on your computer.'
date: 2026-11-20
updated: 2026-11-24
author: anna-nhan
tags: [developer-tools, ai-agents]
keywords:
  - dictation on linux
  - voice dictation for ai coding agents
  - speech to text in unstoppable code
  - offline speech recognition linux
  - dictate to an ai agent
heroImage: /blog/dictate-to-your-agent-on-linux/hero.webp
draft: false
---

Desktop v1.24.0 brings dictation to the Linux app. Until now the microphone in the composer was only on macOS. On Linux you can now speak an instruction to your agent instead of typing it, and the text lands in the composer for you to check and send.

Speech is recognized on your computer, not by a cloud service. That takes one download first.

## Set it up once

1. Open **Settings** and choose **Dictation**. **Enable dictation** is on by default.
2. Under **Speech model**, find **English (medium)** and select **Download (269 MB)**. A progress bar shows the download, and you can select **Cancel download** to stop it.
3. When the row reads "Downloaded. Dictation works offline.", you're ready.

The app checks every file against its expected size and checksum before it uses the model. For now the model downloads from Moonshine, the speech engine dictation uses on Linux. To free the space later, select **Remove speech model**.

![Diagram: download the English speech model once in Settings, Dictation, then select Dictate in the composer or hold Control+M and speak, and the text lands in the chat. Speech is recognized on the computer and works offline after the download. On x64, the processor needs AVX.](/blog/dictate-to-your-agent-on-linux/dictation-flow.svg)

## Dictate a message

In any chat, or in **New task**, select the microphone button (**Dictate**) and start talking. Select it again (**Stop dictation**) when you're done, and the text appears in the composer. Nothing is sent until you send it, so you can fix a misheard word first.

You can also use the keyboard. Hold Control+M while you talk and let go when you're done, or tap Control+M once to keep listening until you tap it again.

From desktop v1.25.0, if you haven't downloaded the speech model yet, selecting the microphone offers the one-time 269 MB download. Select **Download** to start dictating once it finishes.

## Where it stops

- **On x64, the processor needs AVX.** Without it, Settings and the composer say dictation is unavailable on this computer.
- **English only.** English (medium) is the only speech model in this release.
- **Your default microphone.** Dictation records from the system's default input device. If it can't hear you, check that a microphone is connected, chosen as the input in your sound settings and not in use by another app.
- **The first download needs a connection.** After that, dictation works offline.

## Try it

Starting with desktop v1.24.0, dictation is available on Linux. [Download Unstoppable Code](/download), or update the app you already have. The [composer guide](/support/agents-and-models/use-the-composer) covers everything else you can do from the message box.
