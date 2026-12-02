---
title: 'Four coding-agent tools for a repository on an existing SSH host'
description: 'Compare four coding tools for an existing SSH host, including remote editors, agent tasks, and terminal workspaces.'
date: '2026-12-01'
author: 'aaron-quirk'
tags: ['tool-comparisons', 'developer-tools', 'ai-agents']
keywords: ['coding agents SSH host', 'remote AI coding tools']
heroImage: '/blog/coding-agent-tools-for-existing-ssh-hosts/cover.webp'
draft: false
---

**Choose the tool by what you need on top of SSH: a remote editor, a remote agent task, a terminal with project features, or a terminal workspace that can open the server’s local pages.**

This is the setup for a repository that already lives on a development server. Use a host you’re authorized to access. Confirm that SSH works. Then choose a small task to run from a fresh branch.

| Tool           | Why to try it with your SSH host                                               |
| -------------- | ------------------------------------------------------------------------------ |
| Zed            | Edit remote files while language servers, terminals, and tasks run on the host |
| Emdash Classic | Keep an agent task, remote checkout, and development preview together          |
| Warp           | Keep your terminal workflow and add supported remote project features          |
| cmux           | Organize SSH terminals and view a remote local page from the same workspace    |

## Zed for editing the remote project

Open the remote project in Zed after verifying SSH access. Zed installs and starts its headless server on the host. The editor UI stays local while the repository and language servers stay on the remote machine. Tasks and terminal commands run there too. Open one project directory and run a test from Zed’s terminal to check which environment you’re using. [Zed Remote Development](https://zed.dev/docs/remote-development)

## Emdash Classic for task-based work and previews

Set up a reusable SSH connection to your development machine. Emdash documents running the agent on that host. The repository and development tools stay there too. If your task opens a development server, the in-app or system browser can use a forwarded URL. Try one existing repository and a single preview before migrating a larger project. [Emdash Remote Development](https://emdash.com/docs/remote-development) · [Emdash in-app browser](https://emdash.com/docs/in-app-browser)

## Warp for an SSH session with project tools

Warp documents an SSH extension for supported macOS and Linux hosts. With the extension installed, the remote session can show a file tree alongside the terminal. The extension also supports editing and codebase indexing. Check the host requirements and installation policy. Warp also documents a legacy wrapper with a smaller terminal feature set. [Warp SSH support](https://docs.warp.dev/terminal/warpify/ssh) · [Warp legacy SSH wrapper](https://docs.warp.dev/terminal/warpify/ssh-legacy)

## cmux for arranging remote terminals

From cmux on a Mac, `cmux ssh user@remote` creates an SSH workspace. The project documents routing browser panes through the remote network so you can view a service listening on the host’s `localhost`. That makes a practical test: put the test runner in one terminal and open the remote development server beside it. [cmux official README](https://github.com/manaflow-ai/cmux/blob/7787a79f88de654903cd47dc0689d94bdaa4d433/README.md)

## Verify where the work ran

Open the same remote directory in each tool. Run the same test. Check where its output lands. Note which agent account and helper each tool uses, then reconnect to see which parts of the session survived. Check the provider’s own documentation to see where model requests and credentials are handled.
