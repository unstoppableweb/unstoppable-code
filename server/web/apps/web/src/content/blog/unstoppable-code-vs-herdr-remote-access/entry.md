---
title: 'Unstoppable Code vs Herdr (2026): Remote Agents Across Machines'
seoTitle: 'Unstoppable Code vs Herdr: Remote Agents (2026)'
description: 'Herdr persists tmux-style panes across SSH drops on many machines. Unstoppable Code pairs a phone or browser to the desktop running the agent.'
date: 2026-12-09
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'remote ai agents',
    'ssh tmux agents',
    'herdr multi machine',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-remote-access/cover.webp
draft: false
---

**Herdr is a tmux-style server that keeps agent panes alive across SSH drops on local and remote machines ([README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)), while Unstoppable Code pairs a phone or a browser to a desktop that is already running the agent ([Remote Control](https://unstoppable.ai/products/remote-control)).**

## The Short Answer

| Tool             | Where the agent runs                                                          | How you reach it from elsewhere                                                    |
| ---------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Unstoppable Code | On a desktop you leave online (macOS, Windows, Linux)                         | A phone (iOS or Android) or a browser pairs to that desktop through Remote Control |
| Herdr            | In terminal panes managed by a Rust binary on local or SSH-connected machines | Reconnect your terminal; panes and agent state survive the drop                    |

## What "remote access" means for each tool

Herdr is a terminal server. Start Herdr and open a pane. Launch Claude Code or Codex inside it. If your SSH connection drops or the client closes, the server keeps running where it was started, and the layout comes back when you reconnect ([README, terminal session persistence](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)). You can also attach local and remote SSH machines to the same window and see every agent across them in one list ([Connecting machines docs](https://herdr.dev/docs/connecting-machines/)).

Unstoppable Code works from the other side. The desktop app runs the agent on your computer. Remote Control pairs a phone or a browser to that desktop, so you can follow the agent and answer its questions from somewhere else while the desktop stays online ([Remote Control](https://unstoppable.ai/products/remote-control), [mobile app](https://unstoppable.ai/products/mobile-app)).

## Herdr: panes that survive SSH drops across machines

A few things stand out:

- Panes and their layout persist through SSH disconnects. Processes do not survive a full server restart, but Herdr's resume logic can type a resume command back into the pane for Claude Code, Codex, pi and omp using stored session IDs or paths ([agent resume source](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/src/agent_resume.rs)).
- Every pane carries a state label. Herdr marks each agent as working or idle, with separate labels for blocked and unknown states, so you can glance at the list and see which agents need input ([agent detection states](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/scripts/agent_detection_manifest_check.py)).

If your work already lives over SSH and you want a tmux replacement that knows about agents, Herdr is the better pick. The Apache 2.0 release installs through curl or Homebrew (plus a Windows PowerShell script and mise) ([README](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md)).

## Unstoppable Code: mobile and browser companion for a desktop that stays online

The desktop app ships for macOS plus Windows and Linux.

Remote Control is how you check on that desktop from somewhere else. Sign in on your phone. Open the desktop chat to follow the agent and reply to its questions. The computer that runs the agent stays online the whole time ([Remote Control](https://unstoppable.ai/products/remote-control), [mobile app](https://unstoppable.ai/products/mobile-app), [How I check on my agents from my phone](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone)).

## Frequently Asked Questions

**Does Herdr have a mobile app or a web surface?**

Not that its public documentation describes. Herdr is a terminal binary and uses your terminal client as its interface (README).

**Does Unstoppable Code manage agents on remote SSH hosts?**

The agent runs on the desktop where you started the task. Remote Control is a way to view and reply to that desktop from a phone or a browser, not a way to spawn agents on separate SSH machines (Remote Control).

**Which agents does each tool work with?**

Herdr detects agents including Claude Code and Codex. It can also resume Claude Code and Codex as well as pi and omp (agent resume source). Unstoppable Code runs Claude Code and Codex. You can connect a Claude or ChatGPT subscription. The other options are AI credits for hosted models or a local Ollama model (Connect Claude or Codex or a local model).

## Sources

- README for Herdr at commit `e8d7d970`, [https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/README.md), checked 2026-12-09.
- Multi-machine docs on herdr.dev, [https://herdr.dev/docs/connecting-machines/](https://herdr.dev/docs/connecting-machines/), checked 2026-12-09.
- Source for agent resume logic, [https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/src/agent_resume.rs](https://github.com/herdrdev/herdr/blob/e8d7d9705a7a2c89cef4dd42079379f05685af87/src/agent_resume.rs), checked 2026-12-09.
- Remote Control for Unstoppable Code, [https://unstoppable.ai/products/remote-control](https://unstoppable.ai/products/remote-control), checked 2026-12-09.
- Mobile app for Unstoppable Code, [https://unstoppable.ai/products/mobile-app](https://unstoppable.ai/products/mobile-app), checked 2026-12-09.
- Support article on how Unstoppable Code works, [https://unstoppable.ai/support/getting-started/how-unstoppable-code-works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), checked 2026-12-09.
