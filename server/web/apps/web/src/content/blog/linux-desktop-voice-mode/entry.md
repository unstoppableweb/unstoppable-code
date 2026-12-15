---
title: 'Linux desktop voice mode: Talk to your agent in 2026'
seoTitle: 'Linux desktop voice mode in Unstoppable Code'
description: 'Linux desktop voice mode lets you speak to your agent and hear replies in Unstoppable Code v1.31.0. Open a local chat and select Voice mode.'
date: 2026-12-10
author: anna-nhan
tags: [developer-tools, ai-agents]
keywords:
  [
    'linux desktop voice mode',
    'talk to an AI coding agent on Linux',
    'spoken agent replies',
  ]
heroImage: /blog/linux-desktop-voice-mode/cover.webp
draft: false
---

**Linux desktop voice mode lets you talk to your agent and hear spoken replies in Unstoppable Code v1.31.0. Open a writable chat on your Linux computer and select Voice mode in the message box.**

## Short answer

| What you want to do                         | Which control to use | What happens                                           |
| ------------------------------------------- | -------------------- | ------------------------------------------------------ |
| Talk through a question and hear the answer | **Voice mode**       | The voice agent listens and can reply out loud.        |
| Check your wording before sending a message | **Dictate**          | Your words land in the draft for you to edit and send. |

## Start a voice conversation on Linux

In your local chat, look beside the dictation microphone for **Voice mode**. Select it. If either speech model is missing, the app will download it before it starts listening, so the first session may take longer to get ready. Allow microphone access if prompted.

Wait for **Listening…**. Your words appear in the message box as you speak, and you can leave the session open to ask a follow-up once you hear the reply.

![Voice mode sits beside Dictate in the message box and shows Listening when ready](/blog/linux-desktop-voice-mode/start-voice-mode.webp)

## What the app downloads

The app uses a speech recognition model to turn what you say into text. Voice mode and dictation share that recognition model on Linux. The spoken replies use a separate model that turns text into audio.

Your computer recognizes your speech locally. With a local speech model, it also generates the audio you hear. With a cloud speech model, the app sends the reply text to your speech provider to generate the audio. The model that writes the voice reply can run locally or through your model provider, depending on your setup.

![Voice mode and dictation share recognition, while a separate voice model speaks replies](/blog/linux-desktop-voice-mode/shared-speech-model.webp)

## Pause or stop voice mode

**Mute** pauses the microphone. To speak again, select **Unmute**. When you’re done with the conversation, use **Stop** to bring back the normal message box.

![Mute pauses the microphone and Stop brings back the message box](/blog/linux-desktop-voice-mode/mute-or-stop.webp)

## Where voice mode is available

In an existing chat, the **Voice mode** control is available in writable chats on the Linux desktop you're using. Cloud chats, chats on a paired computer and read-only chats are outside that scope.

The [composer guide](https://unstoppable.ai/support/agents-and-models/use-the-composer) covers the other message-box controls. For longer coding tasks, see [how to work with a coding agent](/blog/categories/education/article/ai-pair-programming) and [how to review an agent’s plan](/blog/categories/education/article/how-to-review-ai-agent-plan).

## Frequently Asked Questions

**Does voice mode use the same microphone button as dictation?**

Use Voice mode, the button next to Dictate, when you want a spoken conversation. Use Dictate when you want editable text in the message box.

**Do I need to download speech recognition twice?**

Voice mode and dictation share a recognition model. If you already have the shared model, the app reuses it and only downloads the separate model for spoken replies if that model is missing.

**How do I end a voice conversation?**

Press Esc or select Stop.

## Sources

- [Moonshine Voice speech recognition project](https://github.com/moonshine-ai/moonshine) (accessed December 10, 2026)
- [Kokoro speech synthesis model card](https://huggingface.co/hexgrad/Kokoro-82M) (accessed December 10, 2026)
- [Electron microphone permission documentation](https://www.electronjs.org/docs/latest/api/session) (accessed December 10, 2026)
