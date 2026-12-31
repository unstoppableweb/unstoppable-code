---
title: 'Unstoppable Code vs Grok Build (2026): How to Read a Session Cost'
seoTitle: 'Unstoppable Code vs Grok Build | Read a Session Cost'
description: 'Unstoppable Code vs Grok Build for tracing a costly debugging session. Find where the tokens went and tell a cost estimate from a bill or a usage limit.'
date: 2026-12-29
updated: 2026-12-29
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs grok build',
    'coding agent session cost',
    'grok build usage command',
    'debugging session token usage',
  ]
heroImage: /blog/unstoppable-code-vs-grok-build-pricing/cover.webp
draft: false
---

**Choose Unstoppable Code to [trace a task's cost across chats and workflow runs](https://unstoppable.ai/support/accounts-and-billing/track-usage-and-costs). Choose Grok Build to [look up the recorded cost of an individual turn](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md) from your terminal.**

## The Short Answer

| What you want to know              | Unstoppable Code                                                                      | Grok Build                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| How much work went into the fix?   | Open **Cost** for the whole task.                                                     | Run `grok usage <session-id>` for a local session.                     |
| Which part deserves a closer look? | Open a chat's **Session breakdown**.                                                  | Add a turn number to the shell command.                                |
| How much allowance is left?        | Check provider windows and reset times under **Usage**.                               | Enter `/usage` or `/cost` to check your account allowance.             |
| How should I read the cost?        | Subscription work carries an API cost estimate. AI credit work is counted in credits. | Treat the recorded cost as a session figure. Check billing separately. |

## A small fix with a big session total

You’re debugging duplicate order confirmations. You spend the morning following a message through the checkout service. Then you spot a retry in the email worker. The fix takes four lines.

The session total looks steep.

Suppose the investigation used 120,000 tokens and the work on the fix used another 30,000. That's 150,000 tokens altogether. The investigation accounts for 80% of them.

Check the cost figures. Even though the investigation used four times as many tokens as the fix, you still need to know how those tokens were priced.

## Follow the fix across chats in Unstoppable Code

On the desktop app, open the task's [**Cost** panel](https://unstoppable.ai/support/accounts-and-billing/track-usage-and-costs). For a coding task, the app groups costs by worktree, the separate copy of your repository created for that task. If you started a fresh chat in that same task when you switched to the email worker, both chats still contribute to the same task total.

A workflow run is one execution of a saved set of steps. If you ran a workflow to check the fix, its cost can explain why the task total exceeds the sum of your chats.

Open **Session breakdown** for the investigation chat. Check **Cost**, then switch to **Activity** to revisit what happened before you found the retry. Did you spend most of the morning following the wrong service?

Now check the payment label. It changes what the figure means.

For a chat marked **Subscription**, [Unstoppable Code estimates what the work would cost at API rates](https://unstoppable.ai/support/accounts-and-billing/track-usage-and-costs). You shouldn't enter that estimate as an extra charge on an expense report. For **AI Credits**, the cost view shows the credits used.

## Find the expensive turn in Grok Build

Inside the debugging session, enter [`/usage`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md). You'll see the account allowance alongside the session's context and token totals. `/cost` opens the same view.

Where you run it matters. If you open the usage view from the [Agent Dashboard](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/23-dashboard.md), the **Usage limit** tab shows your account allowance. Go back to the debugging session to see its token totals.

For a closer look, use the [session usage command](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md#the-grok-usage-subcommand) in your shell. Replace `<session-id>` with the local session's ID.

```sh
grok usage <session-id>
```

For turn six, run this instead.

```sh
grok usage <session-id> 6
```

Compare the recorded token and cost totals for that turn with the breakdown from the first command.

Suppose turn six traced every checkout event through the repository, while turn seven looked only at the email worker. If the broader search cost more and the narrower one pinpointed the bug, start with the worker’s retry logic next time a confirmation arrives twice.

## Which one should you pick?

Pick Unstoppable Code if you regularly split investigations across chats and want to revisit the whole fix during a retrospective. [Archived tasks retain their cost](https://unstoppable.ai/support/accounts-and-billing/track-usage-and-costs), so you can come back after the branch is put away.

Pick Grok Build if you're refining how you ask for debugging help. An individual turn gives you a specific request to reconsider before tackling the next incident.

## Frequently Asked Questions

**Did my debugging session use 80% of my plan?** You can’t tell from that example. The 80% measures the share of tokens spent investigating the bug within a single debugging session, even if you also worked on other tasks that day. Provider usage windows cover account activity over a period. Check the reset time.

**Does Grok Build's /cost show what I'll be billed?** No. It shows usage. For consumer billing, use /usage manage when available.

## Related reading

- [How I keep an eye on what my agents cost](/blog/categories/ai-agents/article/how-i-keep-an-eye-on-agent-costs)
- [Which AI coding tools explain why a session used so much?](/blog/categories/tool-comparisons/article/coding-tools-diagnose-agent-session-usage)

## Sources

Grok Build sources checked December 29, 2026.

- [Slash commands and account usage](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/04-slash-commands.md)
- [Session management](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md)
- [Agent Dashboard](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/23-dashboard.md)
