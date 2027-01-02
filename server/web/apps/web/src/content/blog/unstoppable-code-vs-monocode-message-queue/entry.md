---
title: 'Unstoppable Code vs Monocode (2026): Fix a Queued Prompt or Leave a Draft in Another Session'
seoTitle: 'Unstoppable Code vs Monocode: Fix a Prompt Before It Runs'
description: 'Unstoppable Code vs Monocode for correcting a queued prompt or leaving an unsent draft in a second session. See when each message goes out.'
date: 2026-12-30
updated: 2026-12-30
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs monocode',
    'edit a queued prompt',
    'monocode operator draft',
    'agent message queue',
  ]
heroImage: /blog/unstoppable-code-vs-monocode-message-queue/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message) if you spotted the wrong test file in a waiting prompt and want to fix it before the agent finishes its current reply. Pick [Monocode](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) if you want the agent to leave that prompt unsent in a second session for you to review.**

## The Short Answer

| What happens               | [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message) | [Monocode](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) |
| -------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Where does the prompt sit? | Above the message box in the current chat                                                     | In a second conversation in the same project                                                                           |
| How do you leave it there? | Choose **Queue** and press Enter while the agent works                                        | Ask `/operator` to start a session with `draft: true`                                                                  |
| When does it go out?       | Automatically when the current turn ends                                                      | A separate send action is needed                                                                                       |

Say Codex is looking into a password reset bug. A customer clicks the link twice and the second click works. You want a test that catches that.

You’ve already written the follow-up. One problem. You put `login.test.ts` in the prompt. The existing tests for used links live in `password-reset.test.ts`.

Do you know enough to send the correction as soon as Codex finishes? Or do you want to read what it found before you decide what the test should check?

## Fix the waiting prompt in Unstoppable Code

Start with a running chat. A turn is the stretch of work the agent does in response to one message. While that’s happening, check the hint in the composer, the box where you type. It tells you [what Enter will do](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message).

That matters here. Most Claude and Codex chats default to **Steer**, which lets the agent take your message while it’s still working. To make follow-ups wait, open **Settings → Models → Composer** and set **When a turn is running** to [**Queue**](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message).

Press Enter with the follow-up ready. Look just above the composer. On the row with `login.test.ts`, open **More actions** and choose [**Edit message**](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message).

Replace the filename with `password-reset.test.ts`. Click **Save**.

Say you’d already started typing a separate question about how long the link stays valid when you caught the mistake. [Saving the edit brings that draft back](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message).

You’re done. Once the current turn ends, [the queued request sends automatically](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message). If you decide you need to read the findings first, choose **Delete** on the waiting row before it goes out.

## Ask Monocode to leave the test request unsent

For this example, use [Monocode’s v1 desktop app](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/README.md). Open the project folder on your computer. This workflow uses a local session.

You’ll need an [installed agent command-line program](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/providers.md), often called a CLI. That’s the program Monocode runs on your computer to do the work. For Codex, install the Codex CLI and run `codex login` in a terminal to sign in. Choose Codex in the project.

Here’s where the password reset bug gets interesting. Maybe the second click just opens the form. You’d like to know whether the customer can actually change the password twice before you settle on a test.

In the investigation chat, send a request like this using [Monocode’s `/operator` command](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md).

```text
/operator Start a second Codex session with draft: true. Leave a draft asking Codex to add a test in password-reset.test.ts for using the same reset link twice. Leave it unsent for my review.
```

You just sent the instruction to the investigating agent. The test request is a separate message. By default, the operator’s [session creation action, `sessions.start`](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md), submits the prompt. `draft: true` saves it without starting work in the second session.

Read the findings. If the form opens twice but the second password change fails, you might want the test to check what the customer sees. Review the [unsent draft](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md) and decide which request you actually want to make.

## Which one should you pick?

If you step away for lunch and leave the agent running at your desk, would you be happy to come back to a test it’s already written?

For an automatic follow-up, fix the filename in [Unstoppable Code’s queue](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message). If the findings could change what counts as a passing test, leave yourself a [Monocode draft](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md).

## Frequently Asked Questions

**Can I queue just one message in Unstoppable Code?** Yes. With Steer selected, press Command+Enter on Mac or Ctrl+Enter on Windows. The desktop shortcut works when the chat supports steering and the queue is empty.

**What happens if the second Monocode session already exists?** Ask the operator to use sessions.draft to save the follow-up there. sessions.send submits a message to an idle session, meaning one where the agent has finished working.

**Do I need to type /operator again?** Access lasts in the original conversation across turns. The agent can use it during an active turn. Other threads start without access.

## Related reading

- [Hand part of a task to another model](/blog/categories/ai-agents/article/hand-part-of-a-task-to-another-model)
- [Plan agent work from an issue to a finished change](/blog/categories/ai-agents/article/plan-agent-work-from-issue-to-finished-change)

## Sources

Checked December 30, 2026

- [Operator access and session actions](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/agent-access.md)
- [Agent installation and authentication](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/docs/providers.md)
- [V1 desktop setup and experimental remote access](https://github.com/hardbeat920/monocode/blob/3229d3c01af6a5a52f21292c87719edf8e869c25/README.md)
