---
title: 'Choose what activity you share'
description: 'Decide which agent activity the desktop app uploads to your account and who can see it: Off, Just me, or Organization, for each kind of data.'
date: 2026-11-03
updated: 2026-12-17
author: drew-steadman
category: privacy-and-security
keywords:
  - activity sharing
  - share activity
  - share transcripts with my organization
  - sync paused
  - what data leaves my computer
  - cloud sync
heroImage: /support/privacy-and-security/choose-what-activity-you-share/hero.png
draft: false
---

Activity sharing decides which of your agent activity the desktop app uploads to your Unstoppable Code account, and who can see it there. Shared activity lets you search past runs and share work with your team. Every kind of activity starts **Off**.

Activity sharing isn't the only thing the app sends. The usage data switches on the same page, such as **Usage analytics** and **Error reports**, start on and are set separately. See [Usage data and session recordings](/support/privacy-and-security/usage-data-and-session-recordings). Your agents' requests go to the model provider whatever you choose here. See [Where your data goes](/support/privacy-and-security/where-your-data-goes).

## Open the Privacy settings

1. Open **Settings** with the gear beside your name at the bottom of the sidebar.
2. Under **System**, select **Privacy**.

The page starts with **See everything that leaves your device**, then the usage data switches, such as **Active use count**, which counts the chat turns you start but never their content. **Share activity** comes last.

## Choose what to share

**Share activity** sets every kind of activity at once:

- **Off** keeps your activity on your computer. This is where every kind starts.
- **Just me** uploads it, and only you can see it.
- **Organization** uploads it, and everyone in your organization can see it. It appears only when you belong to an organization, and it applies only to work you do in that organization. Your Personal work stays private.
- **Custom** shows a row for each kind, so you can choose for each one.

The kinds of activity are:

- **Usage metadata**: token counts, cost, timing, tool usage, the project name, model, workflow names, branch, repository and pull request names, and the provider account that was billed, including its email.
- **Plans**: the implementation plans agents write.
- **Session summaries**: recaps of what each agent session did, written by AI from the conversation.
- **Transcripts**: the full record of each chat, including the agent's tool activity, such as file contents and command output it read.

When your organization uses organization memory, transcripts you share with it are also used to build that memory. Unstoppable servers process them with an AI model, and what they learn can be added to your teammates' agent requests. Turn on **Private memory** in a project's settings to keep that project out.

When **Plans**, **Session summaries**, or **Transcripts** is shared with your organization, its row says "Your organization's owners can view and download it."

**Session summaries** and **Transcripts** upload only when **Usage metadata** is shared the same way. Your organization sees plans, summaries, and transcripts only when **Usage metadata** is also shared with it. If it isn't, the row says it also needs **Usage metadata**.

If you turned on **Sync activity to your account** on the welcome screen, every kind is set to **Organization**. That applies only to work in your organizations, and Personal work stays private.

Before anything uploads, the app removes text that looks like a secret, such as API keys and tokens. It matches common patterns, so it can miss something. The text of transcripts and plans is encrypted when Unstoppable stores it, with keys Unstoppable manages, so this isn't end-to-end encryption. Usage metadata, session summaries, and plan titles aren't covered by that encryption.

Turning sharing off, or setting a kind to **Off**, stops new uploads only. What already uploaded stays in your account, and activity shared with an organization stays with that organization, even after you leave it.

[Share a session](/support/remote-and-teams/share-a-session) is a separate choice. It uploads a chat even when **Share activity** is **Off**.

## When your organization sets a choice for you

An organization can require or block each kind of activity for work done in it. While that organization is selected in the sidebar's context switcher, its rules show on the page:

- A required kind is set to **Organization**, and its row says "Required by" and the organization's name.
- A blocked kind is set to **Off**, and its row says "Turned off by" and the organization's name. That organization's work stays on your computer.

While any kind is locked, each kind shows its own row. **Share activity** then changes only the kinds that aren't locked. The organization's rules apply to its own work, and your own choices still apply to your Personal work.

## Check that sharing works

While sharing is on, a status line under **Share activity** shows how uploads are going:

- **Privacy enabled** means nothing is being shared.
- **Synced** with a time means the last upload worked.
- **Sync paused** means shared activity hasn't reached your account in over 6 hours. It stays saved on your computer and uploads when the connection works again. If it lasts, check your internet connection.

When uploads can't go through, the line under **Share activity** says why:

- "Log in to sync." means you need to sign in first. Select **Log in**. See [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).
- "Couldn't sync." means an upload failed. The app tries again on its own, or select **Try again** to upload now.
- "Couldn't sync some activity. It won't be retried." means some activity was dropped after it failed. The next upload that works clears the message.

## Next steps

- [Usage data and session recordings](/support/privacy-and-security/usage-data-and-session-recordings)
- [Share a session](/support/remote-and-teams/share-a-session)
- [Invite your team](/support/remote-and-teams/invite-your-team)
