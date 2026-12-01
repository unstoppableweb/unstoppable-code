---
title: 'Unstoppable Code vs Paseo: Answering your agent from a phone'
seoTitle: 'Unstoppable Code vs Paseo: Phone and remote access'
description: 'Choose a host for your coding agent, connect from your phone, and compare Paseo pairing with Unstoppable Code Remote Control.'
date: 2026-11-27
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paseo',
    'paseo phone and remote access',
    'remote access',
  ]
heroImage: /blog/unstoppable-code-vs-paseo-remote-access/cover.webp
draft: false
---

**Paseo connects your phone to a background service on a machine you choose. Unstoppable Code lets you follow an agent and answer its questions from your phone while the desktop app stays open.**

An agent is halfway through updating a settings screen when you have to leave your desk. It needs to know whether to keep the old keyboard shortcut. That's an easy question to answer on a phone, provided you can find the conversation and the machine doing the work is still available. Decide which machine that will be before you start pairing devices.

## The Short Answer

| Decision                 | Unstoppable Code                                      | Paseo                                                                             |
| ------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| Where does the task run? | Your computer with the desktop app open               | The computer or server running the Paseo daemon                                   |
| How do you reach it?     | Remote Control in a browser or mobile app             | Mobile client paired over a relay or connected directly through a private network |
| When does it fit?        | You want to answer a desktop agent away from the desk | You want to choose the host and connection route                                  |

## Pair a phone with the right Paseo host

Paseo calls the background service that runs your agents a daemon. It can live on your laptop. It can also live on a server with the repository and agent credentials you intend to use there. Your choice determines which machine needs to stay reachable after you leave. Installing a client on the phone doesn't move the checkout. [Paseo connectivity guide](https://paseo.sh/docs/connectivity)

For the relay route, open the host's settings in Paseo Desktop and find Devices, then Relay. Enable it. Scan the displayed QR code with the mobile app, or paste the pairing link into the app. The relay starts disabled, so a new installation needs that explicit setup before you can use it to connect from outside your network. [Paseo pairing instructions](https://paseo.sh/docs/connectivity)

A team that already connects phones to its machines through Tailscale can use a direct connection instead. Decide which route you want before testing from a coffee shop. A phone that reached the host on the office network may need a different route after you disconnect from Wi-Fi. Try mobile data while you're still close enough to change the host settings. [Paseo connection options](https://paseo.sh/docs/connectivity)

Where does SSH fit? Paseo documents SSH transport for desktop and CLI clients connecting to an existing daemon. For a phone, its guide points to the relay or Tailscale. That's worth settling in advance if the person setting up the server normally does all their work from a terminal.

## Follow a desktop task in Unstoppable Code

Start the task in the desktop app on the computer that has your project. Leave the app open. Remote Control lets you follow the agent from a browser or the mobile app and answer when it has a question. The agent continues running on that original computer while you read the conversation elsewhere. [Remote Control](https://unstoppable.ai/products/remote-control)

Take the keyboard shortcut example. Before leaving, give the agent the path to the settings screen and ask it to pause if changing the shortcut would affect an existing command. Open the task from the phone and check that you can read the question. A reply such as “keep the old shortcut and update the help text” contains enough information to let the agent continue without asking you to inspect a whole patch on a small screen. [Unstoppable mobile app](https://unstoppable.ai/products/mobile-app)

## Which one should you pick?

Pick Paseo when you want the working machine to be a server that can stay available even after you pack away your laptop. The host and the network route are both choices you make. That can suit a team that already maintains its own development machines and gives staff phones access to them.

Pick Unstoppable Code when the agent already runs in a desktop project and the reason to reach for your phone is a pending decision. You can leave the desktop app open and return to the same work after answering from a browser or mobile app. For that routine, a useful trial ends when the agent acts on your answer.

## FAQ

**Does pairing the phone let me shut down the host?** Keep the host available. In Paseo the daemon runs the agent, and in Unstoppable Code the agent still runs on your computer. Choose a host you can leave running for the duration of the task.

**How can I test the setup without interrupting real work?** Give the agent a small question with two acceptable answers and tell it to wait for your choice. Walk away from the desk and reply on the connection you normally use outside the office. When you return, check whether the agent received the answer in the intended project.

## Sources

- [Paseo connection options](https://paseo.sh/docs/connectivity), checked November 27, 2026.
- [Remote Control](https://unstoppable.ai/products/remote-control), checked November 27, 2026.
- [Unstoppable mobile app](https://unstoppable.ai/products/mobile-app), checked November 27, 2026.
