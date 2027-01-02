---
title: 'Choose a Bot mode'
description: 'Pick how much a Bot does on its own, from Read-only to Autopilot, answer its Waiting for you requests, and see how its mode limits the work it starts.'
date: 2026-12-23
updated: 2027-01-01
author: drew-steadman
category: privacy-and-security
keywords:
  - bot modes
  - bot autopilot read-only
  - bot waiting for you approval
  - asks first decides small things
  - bot always allow
heroImage: /support/privacy-and-security/choose-a-bot-mode/hero.png
draft: false
---

A Bot's mode sets what it may do without asking you. Pick a lower mode while you get to know a Bot, and a higher one for work you trust it with. This article covers version 1.36.x of the desktop app.

## Before you start

- **Desktop app only.** You change modes and answer a Bot's requests in the desktop app.
- Bots must be available on your account. To make one, see [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot).

## The four modes

Unless you set a default, Bots work in **Decides small things**.

- **Read-only** looks and advises. It reads files and runs commands that only look, such as `git status`, `git log`, or `ls`, and changes nothing.
- **Asks first** works on what you ask, and asks before any change, push, pull request, workflow run, merge, message, share, settings change, delete, or other shell command.
- **Decides small things** makes local changes, pushes, opens pull requests, and runs workflows and checks itself, and tells you what it decided. It asks before merging, messaging, sharing, changing settings, deleting, or running other shell commands.
- **Autopilot** approves everything itself, risky steps too, and never waits for you. It can merge pull requests, message people, share, change settings and permissions, and delete worktrees, branches, and data.

Actions the app doesn't recognize don't run below **Autopilot**.

The mode needs a model the app can check call by call, such as a Claude model. On Codex and other models it can't check, a Bot below **Autopilot** can't run. Work it starts in a project chat can't run on them either, unless that chat is on **Full access**. Choose a Claude model for it, or **Autopilot**.

## Change a Bot's mode

1. Open the Bot. Its mode badge sits beside its name in the chat header.
2. Select the badge. The **Bot mode** dialog opens.
3. Choose a mode. For **Autopilot**, read the list of what it does on its own, then select **Turn on Autopilot**.
4. Select **Done**.

**Orchestrator** has a mode badge too.

## Set a default for your Bots

1. Open **Settings** and go to **Permissions**.
2. Under **Bot modes**, choose **Default mode for your Bots**. For **Autopilot**, type `AUTOPILOT` to confirm.

Bots with their own mode keep it. A Bot that belongs to an organization starts from that organization's default instead of yours. When you work somewhere other than where the Bot belongs, it uses the lower of its mode there and its mode where you are. No Bot goes above the **Highest mode members can use** of its own organization, or of the organization you're working in. Owners and admins change both in the organization's settings, under **Policies**. If the app can't read the organization's settings, its Bots go no higher than **Decides small things**.

## When a Bot needs your approval

When the mode holds a call, the Bot's chat shows a **Waiting for you** row that names the kind of action, such as "a merge" or "a shell command".

- **Approve** lets the Bot run it once.
- **Always allow** stops this Bot asking again for that action in the Bot's own account or organization. It isn't offered for shell commands, and an organization limit below **Autopilot** keeps the Bot asking.
- **Decline** turns the request down.

A request that isn't answered within 24 hours expires.

## Work a Bot starts elsewhere

A Bot's mode is a ceiling on the work it starts:

- A chat a Bot starts while it's below **Autopilot** begins in **Accept edits** instead of **Full access**.
- The turns a Bot starts in a project chat follow the lowest mode of the Bots that started them. An action that mode would ask about doesn't run there, because that chat can't ask you. To allow it, raise the Bot's mode, or switch that chat to **Full access**, which lifts the limit in that chat, including turns that resume when background work finishes.
- A scheduled run can't ask you either, so it stops at a step that needs approval.

For the approval modes of ordinary chats, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).

## Next steps

- [Create and run a Bot](/support/agents-and-models/create-and-run-a-bot)
- [How approval rules apply across projects and chats](/support/privacy-and-security/approvals-across-projects-and-chats)
