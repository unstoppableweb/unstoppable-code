---
title: 'Linux AI Coding Agents With Voice Replies (2026)'
seoTitle: 'Linux AI Coding Agents With Voice Replies'
description: 'Linux AI coding agents with voice replies compared: Unstoppable Code, Paseo, VS Code’s experimental Voice Mode, and OpenChamber’s manual playback.'
date: 2026-12-14
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'linux ai coding agents with voice replies',
    'linux coding agent voice mode',
    'spoken replies on linux',
  ]
heroImage: /blog/linux-ai-coding-agents-with-voice-replies/cover.webp
draft: false
---

**Unstoppable Code v1.31.0 lets you ask a follow-up out loud from a local Linux chat and hear the reply there. Paseo handles the exchange through a separate voice session, VS Code offers experimental Voice Mode, and OpenChamber lets you dictate a follow-up and play the reply manually.**

## The Short Answer

| Tool             | Where you ask the follow-up                                | How you hear the reply                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unstoppable Code | **Voice mode** in a writable local desktop chat            | The app speaks the voice reply. [Stable release](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.31.0)                                                                                                                                       |
| Paseo            | Separate voice session, enabled under **Settings → Voice** | The voice session speaks and can steer coding agents. Speech runs by default on the machine running the Paseo service that manages the agents. [Voice docs](https://github.com/getpaseo/paseo/blob/78ce8ef31e010c3aaa8045b946b644d2a57e6db1/public-docs/voice.md)              |
| VS Code          | **Voice Mode** in the Chat view or Agents window           | The agent’s reply can play aloud. Experimental access depends on the hosted rollout or a permitted OpenAI API key with Live model access and agents.voice.useBYOKVoiceModel enabled. [Microsoft voice guide](https://code.visualstudio.com/docs/configure/accessibility/voice) |
| OpenChamber      | Dictate into the message box, then send                    | Press play on the reply. [OpenChamber voice guide](https://docs.openchamber.dev/voice/)                                                                                                                                                                                        |

## Try one follow-up on a failing test

Start with an existing session that has already looked at a failing test. Ask, “What input made the test fail?” Then ask, “What other input would you test for the same bug?” The second question is the one I’d listen for. If you have to go back to the message box between turns, that tells you how the tool will feel when you want to talk through a fix. For a longer exchange that ends in a proposed code change, see our [guide to AI pair programming](/blog/categories/education/article/ai-pair-programming).

### Unstoppable Code keeps the exchange in the chat

Open the chat that investigated the test on your Linux desktop. Select **Voice mode** and wait for **Listening…** before you speak. Recognition and playback audio are generated on the desktop. The model writing the voice reply can run locally or through a provider, depending on your setup. Use **Mute** if you need to pause the microphone. This workflow covers chats you can write to on the computer in front of you. [Linux downloads](https://unstoppable.ai/download) · [Released voice controls](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/clients/desktop/packages/ui-shared/src/components/chat/VoiceModeControls.tsx) · [Released audio routing](https://github.com/unstoppableweb/unstoppable-code/blob/e289900dde79801c7c9d6ac3ba14a21b7c74d15e/clients/desktop/apps/desktop-app/src/main/ipc/voice-call.ts)

### Paseo gives voice its own session

Turn on Voice Mode in **Settings → Voice**. Paseo uses a separate voice session that can steer coding agents. For voice reasoning, Paseo uses a Claude, Codex or OpenCode provider installed and authenticated on the machine running the Paseo service. For the failing test, identify the agent working on it when you ask the follow-up. By default, the speech models run on that same machine, even if you connect from another computer. Version 0.21.3 provides a Linux AppImage, DEB and RPM. [Paseo voice docs](https://github.com/getpaseo/paseo/blob/78ce8ef31e010c3aaa8045b946b644d2a57e6db1/public-docs/voice.md) · [Paseo v0.21.3](https://github.com/getpaseo/paseo/releases/tag/v0.21.3)

### VS Code speaks back when Voice Mode is available

Enable `agents.voice.enabled`, then select **Voice Mode** in your existing Chat or Agents window session. With `agents.voice.handsFree` enabled, VS Code starts listening again after playback so you can ask the second question without clicking. Microsoft says hosted access rolls out gradually to eligible individual GitHub Copilot plans. If your account and organization permit client-side keys, enable `agents.voice.useBYOKVoiceModel` and use an OpenAI API key with access to the Live model. [Microsoft voice guide](https://code.visualstudio.com/docs/configure/accessibility/voice) · [VS Code 1.137 release notes](https://code.visualstudio.com/updates/v1_137)

### OpenChamber lets you check the words before sending

Set up **Settings → OpenChamber → Voice**. Dictate the question and check the transcribed text for misheard test names before you send it. When the reply arrives, use its play button. For **Browser** playback on Linux desktop, OpenChamber documents `speech-dispatcher`, the `libspeechd` client library and a voice engine such as `espeak-ng`. [OpenChamber voice guide](https://docs.openchamber.dev/voice/)

## Which one should you pick?

I’d start with Unstoppable Code if I already had a local task open and wanted to hear the next answer without leaving that chat. Try VS Code’s experiment if you already work in its Agents window and your account has access. If you mostly want to check what you said before sending it, OpenChamber’s separate controls make sense.

## Frequently Asked Questions

**Does a microphone button mean the agent can speak back?** It may only fill the draft. Look for a voice conversation mode or a separate playback control.

**Is VS Code Voice Mode available on Copilot Business and Enterprise?** Microsoft’s hosted voice service excludes those plans. The OpenAI route requires agents.voice.useBYOKVoiceModel enabled and an OpenAI API key with access to the Live model. Your organization must allow client-side keys.

## Related reading

[Dictate to your agent on Linux](/blog/categories/developer-tools/article/dictate-to-your-agent-on-linux)

## Sources

Sources checked December 14, 2026.

- [Unstoppable Code v1.31.0 stable release](https://github.com/unstoppableweb/unstoppable-code/releases/tag/source-desktop/v1.31.0) and [composer help](https://unstoppable.ai/support/agents-and-models/use-the-composer)
- [Paseo v0.21.3](https://github.com/getpaseo/paseo/releases/tag/v0.21.3) and [voice configuration at that revision](https://github.com/getpaseo/paseo/blob/78ce8ef31e010c3aaa8045b946b644d2a57e6db1/public-docs/voice.md)
- [Microsoft voice guide](https://code.visualstudio.com/docs/configure/accessibility/voice)
- [Microsoft Voice Mode settings](https://code.visualstudio.com/docs/agents/reference/ai-settings)
- [OpenChamber v2.10.0](https://github.com/openchamber/openchamber/releases/tag/v2.10.0) and [voice documentation](https://docs.openchamber.dev/voice/)
