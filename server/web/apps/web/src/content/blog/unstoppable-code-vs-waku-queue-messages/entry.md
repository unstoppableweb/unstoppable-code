---
title: 'Unstoppable Code vs Waku (2026): How to Correct a Running Agent'
seoTitle: 'Unstoppable Code vs Waku: Correct a Running Agent (2026)'
description: 'Unstoppable Code vs Waku for a running agent. Get Codex to keep an old export column now or queue a test for after the current reply.'
date: 2026-12-21
updated: 2026-12-21
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'queue a follow-up message',
    'steer a running Codex turn',
    'correct a running coding agent',
    'Waku queue messages',
  ]
heroImage: /blog/unstoppable-code-vs-waku-queue-messages/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to [correct the coding agent Codex](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message) while it works or stop it before sending a correction. Choose Waku when Enter should [line up follow-ups as separate turns](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs) while the agent finishes.**

## The Short Answer

| What you need            | Unstoppable Code desktop v1.35.0                                                                                | Waku desktop                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leave a follow-up        | When the composer says “Type to queue a follow-up message…”, press Enter. The message waits above the composer. | Press Enter during an active turn to [queue a follow-up](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs).                   |
| Change the current turn  | Select **Steer** on the queued message in an eligible chat. **Interrupt** stops the turn and sends the message. | Select [**Steer** on the queued row](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs) when the active provider can take it. |
| Revise a waiting message | Use **More actions** for **Edit message** or **Delete**, or drag to reorder.                                    | Open the row’s menu for [**Edit in composer** or **Remove from queue**](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/locales/app.yml).       |

## Does the correction belong in this reply?

Say Codex is updating a CSV export to use a column called `customer_name`. While it works, you learn an existing importer still reads `name`. The new file needs both columns. That requirement changes the patch in progress, including any tests Codex is about to write against the new header.

Send one sentence that names the old column and the new one. Ask Codex to keep `name` in the export and add `customer_name` alongside it. If you just thought of a test for a customer name containing a comma, that can be a follow-up. It can run against the finished patch and has no bearing on which columns belong in it.

## Steer the export change in Unstoppable Code

In the desktop app, open **Settings → Models**. Under **Composer**, set **When a turn is running** to **Queue**. In your local Codex chat, enter the column requirement while the composer says “Type to queue a follow-up message…” and press Enter. Select **Steer** on the queued row to send the correction into the turn in progress. Choose **Interrupt** if Codex needs to stop before it takes the correction. For the test request, leave its row waiting. [Unstoppable Code support](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message)

The agent program running the chat determines whether **Steer** is available. Claude and Codex chats support it. A message that changes the chat’s plugins or tools has to wait or interrupt. [Steering limits](https://unstoppable.ai/support/agents-and-models/steer-or-queue-a-message)

## Queue the test in Waku

While the export turn is active, press Enter on the comma test request. You can queue a second request to check that the importer still reads the exported CSV. Waku starts queued requests in order as separate turns. To revise that second request, choose **Edit in composer**. Waku takes the message out of the queue and puts it back in the composer for you to revise and send again. [Queue handling](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs) · [Row controls](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs)

When Waku runs the chat through Codex CLI, select **Steer** on the queued correction if the option is available. If Codex CLI rejects the correction while the turn is still active, Waku puts the message back in the queue so it can wait for a separate turn. [Provider notes](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) · [Driver registry](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/driver/mod.rs) · [Rejected steering](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/streaming.rs)

After the export finishes in either app, check the CSV header for both columns. If Codex wrote a test before you sent the correction, check whether it still expects only `customer_name` or has been updated to expect `name` alongside it.

## Which one should you pick?

How often do you change the order of follow-ups after queuing them? If you often need to move a waiting request ahead of others, pick Unstoppable Code for drag-to-reorder. Waku fits a different editing habit. Pull a request back into the composer while you check its details, then resubmit it when you’re ready. [Waku queue handling](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs)

## Frequently Asked Questions

**Does steering undo work Codex already did?** Steering gives Codex another instruction during the current turn. Ask it to revisit any edits the new requirement affects.

**Does a queued Waku message start a new turn?** Yes. A waiting follow-up runs as a fresh turn when the active work settles.

## Related reading

- [Four tools for reviewing coding agent diffs before a commit](/blog/categories/tool-comparisons/article/tools-review-agent-diffs)
- [Six coding tools for running a repository’s test command](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)

## Sources

- Waku, December 21, 2026 · [Provider behavior](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/docs/providers.md) · [Desktop composer](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/composer.rs) · [Queue and steering](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/runtime.rs)
