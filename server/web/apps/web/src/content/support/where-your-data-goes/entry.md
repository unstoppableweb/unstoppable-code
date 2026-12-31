---
title: 'Where your data goes'
description: 'Which services get your prompts and files for each way you run agents, what the desktop app stores on your computer, and what stays after you delete it.'
date: 2026-12-17
updated: 2026-12-30
author: drew-steadman
category: privacy-and-security
keywords:
  - where does my code go
  - is my code sent to unstoppable
  - is my code used for training
  - are chats encrypted
  - where are chats and api keys stored
  - data retention
heroImage: /support/privacy-and-security/where-your-data-goes/hero.png
draft: false
---

Your agents run on your computer, and in most setups your prompts and files go from your computer to the model provider you chose, without passing through Unstoppable servers. Some features do send content to Unstoppable servers. This article lists each route, what the desktop app keeps on your computer, and what stays after you turn something off.

Two other kinds of data are separate from these routes. Usage data, such as analytics and error reports, is sent unless you turn it off. See [Usage data and session recordings](/support/privacy-and-security/usage-data-and-session-recordings). Uploading your agent activity to your account is off until you turn it on. See [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share).

## Who receives your prompts and files

Each request an agent makes holds your message and what the agent read to answer it, such as file contents and command output. Where that request goes depends on how the chat runs:

| How the chat runs                                    | Where prompts and files go                                                                                                                                                                                                                | Through Unstoppable servers? |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Claude Code with your Claude subscription            | From your computer to Anthropic                                                                                                                                                                                                           | No                           |
| Codex with your ChatGPT subscription                 | From your computer to OpenAI                                                                                                                                                                                                              | No                           |
| A provider API key you added as an environment value | From your computer to that provider                                                                                                                                                                                                       | No                           |
| Your own AI gateway                                  | From your computer to the gateway URL you entered. Whoever runs the gateway can see everything sent through it.                                                                                                                           | No                           |
| The multi-account proxy                              | From your computer to the proxy, then to the providers. The proxy runs on your computer or on a server whose address you enter.                                                                                                           | No                           |
| Cursor, GitHub Copilot, Antigravity, or OpenCode     | That provider's own tool sends it to the provider. An OpenCode chat on AI credits follows the AI credits row instead.                                                                                                                     | No                           |
| A local model with Ollama                            | Stays on your computer, unless you pick an Ollama cloud model, which Ollama sends to its own servers                                                                                                                                      | No                           |
| AI credits                                           | From your computer to Unstoppable servers, then through an AI gateway service to the model provider                                                                                                                                       | Yes                          |
| Cloud chats on the website, if your account has them | From your browser to Unstoppable servers. The agent runs in an Unstoppable cloud environment with a copy of your repository. A cloud chat that uses your AI gateway calls it from Unstoppable servers with the cloud chats key you saved. | Yes                          |

A chat uses AI credits when you turn on **Use AI Credits** in its model picker, when you pick a model that only AI credits pay for, or when it continues on AI credits after a usage limit. It also uses them when you aren't signed in to the model's provider and **When a usage limit is reached** is set to **Use credits automatically**. If that setting shows **Always use credits**, every Claude and Codex chat and helper job runs on AI credits. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

Whether a model provider keeps your requests or trains on them is set by that provider's terms for your account, not by the app.

## Helper jobs can take a different route

The app's own helper jobs, such as naming chats and writing summaries, commit messages, and branch names, use their own models from **Settings** under **Models**, not the chat's route. Each job runs on your sign-in for its model's provider. If you aren't signed in to that provider, or its usage limit is reached, and **Use credits automatically** is set, the job runs on AI credits, so its content goes through Unstoppable servers. Without a sign-in or credits, it runs on your own AI gateway if you connected one, and otherwise doesn't run. For work in an organization that requires its AI gateway, jobs go to that gateway. See [What the app adds to each request](/support/agents-and-models/what-the-app-adds-to-each-request).

## Features that send content to Unstoppable servers

Even when your chats go straight to the provider, these features send some content to Unstoppable servers:

- **Auto** model choice. When a chat's model is **Auto**, the app sends your message (up to 8,000 characters), the last several messages in the chat, including the agent's replies, how many files and images you attached, and the chat's mode and settings, so Unstoppable servers can pick a model for the turn. The chat then runs on one of the routes above.
- **Use organization memory.** In an organization's projects, when organization memory is available to you, the app sends your message, your recent messages in that chat, the worktree summary, and the branch and repository names to find related knowledge from past sessions. It's on unless you turn it off in **Settings** under **Memory**. Personal work sends nothing.
- **Messaging apps, webhooks, and External agents.** When you start work from Slack, Telegram, Discord, a webhook, or an AI agent you connected under **External agents**, Unstoppable servers carry the messages and results between that service and your computer, and can read them.
- **Account connections.** Tool calls to an MCP server saved to your Unstoppable Code account go through Unstoppable servers.
- **Phone notifications.** They are sent only while you share **Usage metadata**. They go through Unstoppable servers and your phone's notification service, and can name the project and the branch, or the title of the worktree's summary while you share **Session summaries**. While you also share **Transcripts**, they can include a short excerpt, such as the agent's question or the command waiting for approval.
- **Memory sync.** If your account has **Sync across computers** on the **Local memory** page and you turn it on, your memories upload to your account. While **Consolidate in the cloud** is on, Unstoppable servers can tidy them with an AI model. See [How local memory works](/support/agents-and-models/how-local-memory-works).
- **Things you choose to share.** [Share a session](/support/remote-and-teams/share-a-session) uploads a chat, including the file contents and command output its agent read, and its code changes. Sharing a plan, a file, a skill, or a workflow, and sending feedback with diagnostics, each upload what they share. From any page, diagnostics can include recent crash dumps. Depending on the page, they can also include chats, or files from workflow runs in any of your projects. See [Contact support](/support/troubleshooting/contact-support).

## Remote control

Remote control connects your browser or phone to the desktop app through an Unstoppable relay server. The two ends encrypt the session (AES-256-GCM) with keys they agree on each time they connect, using identities set up when you paired them, so the relay passes along data it can't read. The relay still sees which devices connect, their names, platform, and app version, when they connect, and how much data moves.

The agent keeps running on your computer, so its requests follow the routes above. Remote control's encryption covers the session between your paired devices only. It doesn't cover phone notifications, messaging apps, webhooks, External agents, or cloud chats. While Remote control is on, **Sync lists to the web**, which starts on, sends the names and descriptions of your skills, plugins, MCP servers, and workflows, and this computer's name, to Unstoppable servers so the website can show them. See [Use Remote control from a browser or phone](/support/remote-and-teams/use-remote-control).

## What the app stores on your computer

The desktop app keeps its data in a `.unstoppable-code` folder in your home folder: `~/.unstoppable-code` on macOS and Linux, and `C:\Users\<you>\.unstoppable-code` on Windows.

| What                                                                                      | Where                                                                                                                                   | Encrypted by the app?                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chats, plans, memory, attachments, settings, and cost records                             | The data folder                                                                                                                         | No                                                                                                                                                                                             |
| Worktrees (separate copies of your repositories, one per task)                            | The data folder, under `workspaces`                                                                                                     | No                                                                                                                                                                                             |
| Activity logs, with the full record of each chat turn                                     | The data folder, under `agent-observability`                                                                                            | No                                                                                                                                                                                             |
| App logs                                                                                  | `~/Library/Logs/unstoppable-code-ui` on macOS, `%APPDATA%\Unstoppable Code\logs` on Windows, `~/.config/Unstoppable Code/logs` on Linux | No                                                                                                                                                                                             |
| MCP server settings, including headers, environment values, and access tokens you type in | The data folder, under `mcp-servers`                                                                                                    | No, they are stored in plain text                                                                                                                                                              |
| Your account sign-in, GitHub, Linear and Jira tokens, AI gateway keys, MCP sign-in tokens | The data folder, under `secure-storage`                                                                                                 | Yes, with keys protected by the macOS Keychain, Windows data protection (DPAPI), or the Linux Secret Service (libsecret)                                                                       |
| Environment values, such as a provider API key, and Remote control's device key           | The data folder                                                                                                                         | Yes, when your system's encryption is available. On macOS and Windows, if it isn't, they are saved in plain text                                                                               |
| Secrets you give an agent through its secrets form                                        | The data folder, under `agent-secrets`                                                                                                  | Yes. If encryption isn't available, they stay in memory only. In **Full access**, a chat's secrets are also kept in a plain-text file in `agent-secrets` until the chat leaves **Full access** |
| Sign-ins for the multi-account proxy, when it runs on your computer                       | The data folder, under `account-proxy-local`                                                                                            | No, the proxy program saves them itself                                                                                                                                                        |
| Claude Code and Codex sign-ins and session files                                          | Those tools' own folders, `~/.claude` and `~/.codex`. On macOS, Claude Code can keep its sign-in in the Keychain                        | Managed by those tools, not the app                                                                                                                                                            |

If you ask an agent to write a secret to a file, that file holds the secret in plain text.

Because chats, memory, and MCP server settings are plain files, anyone who can read your user account's files can read them. Protect your computer: turn on disk encryption, such as FileVault on macOS or BitLocker on Windows, use a strong password for your user account, and don't share that account. On Linux, the app saves credentials only when the Secret Service is running and unlocked.

## What stays after you delete or turn something off

Turning a feature off stops what it sends from then on. It doesn't remove what was already sent or saved:

- **Deleted chats.** Archiving a chat keeps its transcript. Deleting a chat removes its transcript, but a copy stays in the activity logs until **Keep activity logs for**, in **Settings** under **Advanced**, runs out, 7 days by default. Attachments stay with the worktree. To remove all of it at once, open the item in its archive and select **Delete permanently**.
- **Activity you shared.** Setting **Share activity** to **Off** stops new uploads. What already uploaded stays in your account, and what you shared with an organization stays with that organization, even after you leave it. See [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share).
- **Shared sessions.** **Stop sharing** removes the shared session, its comments and the private copy the app uploaded to your account to build it. A copy can stay if you stopped sharing in an earlier version or an upload was interrupted. Only you can see it. To remove it, share the chat again, then stop sharing. See [Share a session](/support/remote-and-teams/share-a-session).
- **Usage data.** Turning a switch off stops new sends. Data already sent isn't deleted by the app.
- **Remote control lists.** Turning off **Sync lists to the web** removes this computer's lists from the website. Turning off Remote control only pauses syncing, and the lists stay.
- **Memory.** Turning off **Use local memory** keeps the memories already saved on your computer. If you use memory sync, **Delete from the cloud** removes the copy in your account.
- **Agent secrets.** They are deleted when you archive or delete the chat, or 7 days after you gave them. A secret an agent wrote to a file stays in that file until you delete it.
- **Claude Code and Codex files.** The app doesn't delete the session files that Claude Code and Codex keep in their own folders.

## Related articles

- [Usage data and session recordings](/support/privacy-and-security/usage-data-and-session-recordings)
- [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share)
- [Share a session](/support/remote-and-teams/share-a-session)
- [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway)
- [Use Remote control from a browser or phone](/support/remote-and-teams/use-remote-control)
