---
title: 'Usage data and session recordings'
description: 'What each usage data switch in Privacy sends and where, what session recordings hide and record, and what still leaves your computer with every switch off.'
date: 2026-12-17
updated: 2026-12-30
author: drew-steadman
category: privacy-and-security
keywords:
  - turn off analytics
  - turn off telemetry
  - session replay
  - error reports
  - personalized feature rollouts
  - what does unstoppable code collect
heroImage: /support/privacy-and-security/usage-data-and-session-recordings/hero.png
draft: false
---

Usage data is what the desktop app sends to help us understand and fix it, such as which features you use and the errors you hit. Each kind has its own switch in **Settings**, under **Privacy** in the **System** group. These switches are separate from **Share activity**, which decides whether your agent activity uploads to your account. See [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share).

## When usage data starts

Every usage data switch starts on. On the welcome screen, the **What you share** card shows **Help improve the app** turned on and **Sync activity to your account** turned off. Select **Customize** to set each switch on its own. The switches send nothing until you finish the welcome screen, but feature flag checks start as soon as the app opens. See [What still happens when the switches are off](#what-still-happens-when-the-switches-are-off).

Each switch saves on its own, and you can change it any time in **Privacy**.

## What each switch sends

### Usage analytics

Sent to PostHog. Events about which screens and features you use and how the app performs. When you're signed in, it adds your email's domain, such as `example.com`, never the full address. PostHog identifies you by a random ID for this install, not by your account.

Fields named for content, such as prompts, messages, file contents, commands, terminal output, and full paths, are dropped. In other text, the app replaces your home folder's name, email addresses, IP addresses, and text that looks like a secret. That text can still hold file or folder names.

### Session recordings

Sent to PostHog. Replays of how you move through the app. See [What session recordings capture](#what-session-recordings-capture). It works only while **Usage analytics** is on.

### Error reports

Sent to PostHog. Details of crashes and errors. It works whether or not **Usage analytics** is on. Error messages can include file names, paths inside your projects, or command output, after the app removes your home folder's name, email addresses, and text that looks like a secret. These reports hold crash details, not raw crash dumps. Feedback you send with diagnostics is separate: it can include recent crash dumps, even when **Error reports** is off. See [Contact support](/support/troubleshooting/contact-support).

### Active use count

Sent to Unstoppable servers, only while you're signed in. For each chat turn you start, a one-way hash of the turn and the ID of the organization that owns the work, sent with your sign-in. Never your message, model, project, chat, file path, code, or file name.

### Personalized feature rollouts

Sent to LaunchDarkly. When on: your Unstoppable Code account IDs and emails, your GitHub username, ID, and email, the Claude and Codex account emails you connected, your operating system, processor type, app version, and your organization and team IDs. When off, an anonymous ID for this install replaces your account, GitHub, Claude, and Codex details.

**Personalized feature rollouts** decides what the feature flag service learns about you. It doesn't stop the app from checking feature flags.

### Skill safety check

Sent to Vercel's skill safety service. The source and names of the skills you look up or install, so the app can show each skill's risk.

## What session recordings capture

A session recording replays how you move through the app: what you select, how you scroll, and which screens open. It records the app's own interface text, such as menus, buttons, and settings labels. "With your content hidden" means:

- Anything you type into a text field shows as asterisks.
- Chat messages, the files and code in the editor and in diffs, plans, the terminal, and the built-in browser are left out. The recording shows an empty space in their place.
- Some names you give things, such as project, chat, and worktree names and branch names, show as asterisks.
- Text that looks like a password, token, or key is hidden.
- Network request headers and bodies aren't recorded, and the details are removed from web addresses.

Content is hidden by marking the parts of the app that show it. Any other text on screen is recorded as it appears, such as file names in the file list, pull request titles, and repository names.

Unstoppable sets how many sessions are recorded, and that can be every session. While **Session recordings** is on, assume any session may be recorded.

## What still happens when the switches are off

Turning every switch off stops the flows above. It doesn't stop everything the app sends:

- **A daily "analytics is off" signal.** If you or your organization turn off **Usage analytics** after you set up the app, it sends one anonymous message a day saying so. It sends none while the app is still waiting for your choice, or when you declined analytics when you first set up the app. It holds only whether you or your organization turned it off and your release channel, with no account, cookies, or install ID.
- **Feature flag checks.** The app still asks LaunchDarkly which features to turn on. With **Personalized feature rollouts** off, the request holds the anonymous install ID, your operating system, processor type, app version, and organization and team IDs.
- **Your agents' requests,** and features such as **Auto** model choice and organization memory. See [Where your data goes](/support/privacy-and-security/where-your-data-goes).
- **Update checks.** Choose how the app updates with **Automatic updates** in **Settings**, under **About**.
- **Other automatic checks,** such as your Claude and Codex usage limits, pull request and check status on GitHub, updates to skills and plugins you installed, and downloads of tools the app needs.
- **Remote control lists.** While Remote control is on, **Sync lists to the web** sends the names and descriptions of your skills, plugins, MCP servers, and workflows, and this computer's name, so the website can show them.
- **Things you do on purpose,** such as [sharing a session](/support/remote-and-teams/share-a-session), sharing a plan, or sending feedback with diagnostics. Diagnostics can include chats, workflow run files, and recent crash dumps.

Turning a switch off stops new sends. It doesn't delete data that was already sent.

The public source code can be built as a local-only version that turns off every hosted service, including sign-in and updates. See [Is Unstoppable Code open source?](/support/getting-started/is-unstoppable-code-open-source)

## When your organization turns a switch off

An organization's owners and admins can turn off **Usage analytics**, **Session recordings**, **Error reports**, **Active use count**, and **Personalized feature rollouts** for members, under **Member usage data** in the organization's settings. They can't turn any switch on, and they can't turn off **Skill safety check**.

A switch your organization turned off shows "Turned off by" and the organization's name. It applies while that organization is selected in the sidebar's context switcher. **Session recordings** also turns off when the organization turns off **Usage analytics**. If the app can't check your organization's settings, it keeps those switches off and says why.

## Related articles

- [Where your data goes](/support/privacy-and-security/where-your-data-goes)
- [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share)
- [Share a session](/support/remote-and-teams/share-a-session)
