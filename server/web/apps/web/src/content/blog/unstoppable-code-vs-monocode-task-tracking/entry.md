---
title: 'Unstoppable Code vs Monocode (2026): How to Archive a Finished Investigation'
seoTitle: 'Unstoppable Code vs Monocode: Archive an Investigation'
description: 'Unstoppable Code vs Monocode for archiving a finished investigation. Restore a Work task or use /operator to manage another local agent session.'
date: 2026-12-30
updated: 2026-12-30
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs monocode',
    'archive an investigation',
    'restore archived chats',
    'monocode operator',
  ]
heroImage: /blog/unstoppable-code-vs-monocode-task-tracking/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats) if you want to put away a finished investigation and bring the whole task back when the bug comes up again. Pick [Monocode](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) if you want your current agent to check another local session and archive it for you.**

## The Short Answer

| What you want to do        | Unstoppable Code                                                                                                                     | Monocode                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Put the investigation away | [Archive the Work task](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats) with its messages.                  | Have the agent [archive another session](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) for later restoration. |
| Check what happened        | [Search archived chats](https://unstoppable.ai/support/work-without-code/find-past-chats-and-files) by words in the conversation.    | Ask the agent to [read recent exchanges](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) in another session.    |
| Delete the investigation   | [Deleted tasks](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats) stay recoverable for seven days by default. | [Operator deletion](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) permanently removes the conversation.       |

Say a customer got two receipts for order `1842`. You've checked the payment records in one chat and the email logs in another. One charge. Two emails.

A retry sent the second receipt. You've got enough to answer the customer, and you'd like the investigation out of your way. If another customer reports the same problem a few weeks from now, you’ll want the original investigation close enough to check whether the retry happened at the same point.

## Put the whole task away in Unstoppable Code

Start with a Work project in the desktop app. Since each task in a Work project can hold several chats, you can keep the payment records and the email logs in separate conversations under one task called `Duplicate receipt for order 1842`. [Here's how Work organizes chats](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats).

Hover over the task in the sidebar. Select **More actions → Archive**. Check the name before you confirm. The task leaves the sidebar with its messages. [You can restore it later](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats).

Two weeks later, another customer gets a duplicate receipt. All you remember about the first investigation is the order number.

Press **⌘K** on Mac or **Ctrl+K** on Windows and enter `1842`. [Search covers archived conversations](https://unstoppable.ai/support/work-without-code/find-past-chats-and-files), including text returned by the agent's tools, so a match in the email log pasted into a reply is enough to find the chat.

Just need the retry time? Read the result. To restore the entire task, open **Archived and deleted** under the project. Find the task and [select **Restore**](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats).

### Closing one tab has a different deadline

Suppose you'd closed the payment chat as soon as you confirmed the charge. Closing a used tab archives that chat inside the task. Click **Archived Chats (N)**. The number beside the tabs tells you how many chats are archived. [Restore Chat](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats) is available for seven days after the chat’s last activity. Use it during that window to reopen the tab.

Two weeks is too late for that button. You can still [read the conversation or choose **Summarize**](https://unstoppable.ai/support/work-without-code/fork-and-archive-chats) to start another chat from a summary.

## Manage the email investigation from another Monocode session

For [Monocode's v1 desktop app](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/README.md), you’ll need a supported agent’s command-line program (CLI). Install it and sign in. For Codex, run `codex login`. Open the project folder and [choose the agent you've set up](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/providers.md). Use a local project for `/operator`.

Say you're still in the payment session. The email investigation is running in another session in the same project. Start a message with [the `/operator` command](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md).

`/operator Find the email investigation for order 1842 and tell me what time the retry happened. Leave it running for now.`

The agent can [list sessions and read up to three recent exchanges](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) at a time. It can request older exchanges too. The command gives the payment agent access to Monocode’s session controls during this turn and later turns in the same conversation.

Once you've got the retry time, ask it to archive the email session. The wording matters. Here's what the [session commands](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) do.

| Command            | What happens                                                     |
| ------------------ | ---------------------------------------------------------------- |
| `sessions.stop`    | Cancels the current response and pauses messages waiting to run. |
| `sessions.archive` | Stops the session and saves the conversation for restoration.    |
| `sessions.delete`  | Stops the session and permanently removes the conversation.      |

## Which one should you pick?

Picture the next customer report. Would you recognize the old investigation by a single line from the email log? I'd use [Unstoppable Code's chat search](https://unstoppable.ai/support/work-without-code/find-past-chats-and-files) and archive the whole task.

Or does the decision to put it away depend on what a second agent just found? I'd use [Monocode's `/operator`](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) in the payment conversation and ask the agent to check first.

## Frequently Asked Questions

**Can I leave the finished task in the sidebar?** Yes. Mark done adds a check mark in Unstoppable Code. Choose Mark active to undo it.

**When does the seven-day clock start for a closed chat?** The chat's last activity sets the deadline. Closing a week-old tab today could leave you with very little time to reopen it.

**Can /operator archive the conversation I'm typing in?** Those commands target another session. Send the request from the payment session to archive the email investigation.

## Related reading

- [Fork a chat, or branch it into a new worktree](/blog/categories/ai-agents/article/fork-a-chat-or-branch-it-into-a-new-worktree)
- [Plan agent work from an issue to a finished change](/blog/categories/ai-agents/article/plan-agent-work-from-issue-to-finished-change)

## Sources

Checked December 30, 2026

- [Agent access and session commands](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md)
- [Provider setup and authentication](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/providers.md)
- [Desktop installation and feature overview](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/README.md)
