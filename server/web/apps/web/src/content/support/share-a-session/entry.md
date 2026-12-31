---
title: 'Share a session'
description: 'Share a chat with your team or organization, see what Share session uploads, including your code changes, and what Stop sharing removes.'
date: 2026-12-17
author: drew-steadman
category: remote-and-teams
keywords:
  - share session
  - share a chat with my team
  - shared run
  - stop sharing
  - unshare
heroImage: /support/remote-and-teams/share-a-session/hero.png
draft: false
---

Share a chat so your team or organization can read it on the website and comment on it. A shared session holds the whole conversation and the code changes in its worktree, so check both before you share.

## Before you start

- **Sign-in required.** Shared sessions live in your Unstoppable Code account, and only signed-in members can open them.
- Select your organization in the sidebar's context switcher. **Share session** doesn't appear while **Personal** is selected.
- The chat needs at least one finished turn, and the agent can't be working on a turn while you share.

## What a shared session includes

- **The conversation.** Every finished turn: your messages, the agent's replies, and its tool activity, including file contents and command output the agent read.
- **Totals** for cost, tokens, and tools used.
- **The code changes.** The diff of everything changed in the chat's worktree, a separate copy of your repository on its own branch. Very long conversations and diffs may be cut short.
- **A title**, taken from the worktree's summary or its plan.
- **The session's plans**, unless your organization blocks sharing plans.

Before upload, the app removes text that looks like a secret, such as API keys and tokens. It matches common patterns, so read the conversation and the diff for anything private it might miss.

After you share, the chat's new turns are added to the shared session automatically, until you stop sharing.

## Share a session

1. Open the chat. Right-click its tab and choose **Share session**. You can also share from the actions under an agent's reply.
2. Read the note in the panel: "This shared session is redacted, may be truncated, stays synchronized as the session continues, and can be unshared at any time."
3. Under **General access**, choose one of your teams or everyone in your organization.
4. Select **Copy link** and send it to the people you chose. They open it after signing in.

A shared session can't be made public. Only signed-in members of the team or organization you chose can open it. Once it's shared, **Comments** in the actions under a reply shows what people said about it.

## Your activity sharing settings don't apply

**Share session** is its own choice. It uploads the session even when **Share activity** is **Off** or **Transcripts** is off in **Settings** under **Privacy**.

Only your organization can block it. If the organization blocks **Transcripts** or **Usage metadata** for its work, the panel says "This session cannot be shared" and names the organization. Only an organization admin can change that. If the organization blocks **Plans**, the session is shared without its plans.

The panel says "This session can no longer be shared" when the session is older than your activity logs. Sessions are built from those logs, and **Keep activity logs for**, in **Settings** under **Advanced**, keeps them 7 days by default. If the panel says "This organization has no active plan", sharing isn't available for that organization's work. Ask an organization admin.

## Stop sharing

1. Open the panel again: right-click the chat's tab and choose **Share session**, or use the actions under a reply.
2. Select **Sharing settings**, the gear, then **Stop sharing**.
3. Confirm.

You can also choose **Unshare** from the actions under a reply.

The link stops working, people lose access, and the shared session and its comments are removed. The chat on your computer stays as it is. Only the person who shared a session can stop sharing it. If you share it again later, it gets a new link.

To build the shared session, the app first uploads its turns to your own account, where only you can see them. Stopping sharing removes the shared session and that private copy. A copy can stay if you stopped sharing in an earlier version or an upload was interrupted. Only you can see it. To remove it, share the chat again, then stop sharing.

## Next steps

- [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share)
- [Where your data goes](/support/privacy-and-security/where-your-data-goes)
- [Share a plan with your team](/support/planning-and-review/share-a-plan-with-your-team)
