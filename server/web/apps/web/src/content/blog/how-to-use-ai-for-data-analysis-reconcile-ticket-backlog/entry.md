---
title: 'How to Use AI for Data Analysis: Reconcile a Ticket Backlog (2027)'

seoTitle: 'How to Use AI for Data Analysis: Reconcile a Ticket Backlog'

description: 'How to use AI for data analysis when your help desk shows 19 tickets and your report says 18. Trace the reopened ticket that explains the difference.'

date: 2027-01-01

updated: 2027-01-01

author: michael-campagnolo

tags: [education, ai-agents]

keywords:
  ['how to use ai for data analysis', 'ticket backlog', 'reopened tickets']

heroImage: /blog/how-to-use-ai-for-data-analysis-reconcile-ticket-backlog/cover.webp

draft: false
---

**To reconcile a support backlog with AI, start with the unsolved tickets at the last cutoff and count each move into or out of that set.** Check the result against the IDs still unsolved at the next cutoff.

## Short Answer

Suppose your whole help desk had 20 unsolved tickets on Monday night. On Tuesday six new tickets arrived and eight tickets were solved. You'd expect 18 left over. The help desk shows 19. Before anyone rewrites the report, look for a ticket that was already solved on Monday and came back on Tuesday.

| Change in this example                | Effect on the backlog |
| ------------------------------------- | --------------------: |
| Six tickets created unsolved          |                    +6 |
| Eight moves from unsolved to solved   |                    −8 |
| One previously solved ticket reopened |                    +1 |
| End of Tuesday                        |                    19 |

## Give the AI a starting list

Take the ticket IDs from Monday's closing snapshot. If you export a list on Wednesday morning and filter it to tickets created before the end of Tuesday, you'll still see their current status rather than the status they held when the shift ended. A customer could have replied overnight.

For this example, count every unsolved ticket in the account, including those waiting for a customer. Use the same time zone at both ends. An end-of-day backlog from Zendesk Explore can anchor the count. To explain _which_ ticket changed the total, you'll also need ticket IDs from a corresponding export or a saved list.

![Opening balance of 20 unsolved tickets](/blog/how-to-use-ai-for-data-analysis-reconcile-ticket-backlog/opening.webp)

Save a second snapshot of unsolved IDs at Tuesday's close and give the AI both lists so it can compare its reconstruction with the tickets actually in the queue when the shift ended. Add the events recorded between those two cutoffs. Include each new ticket's creation event and initial status along with later updates. A compact export can leave out names and message text. Keep the event time, the ticket ID and the statuses on either side of each change. Include the source event ID if your desk supplies one. Two identical copies of an update can look like two separate changes.

## Ask for the rows behind the number

Try this instruction with your files:

> Start with Monday's unsolved IDs. Count Pending as unsolved and exclude Solved and Closed. Process Tuesday's events in source order. For each event, show the ticket ID and whether it entered or left the unsolved set. Save the ending IDs and list any event you couldn't classify. Use only the supplied rows.

Consider ticket T42. A customer had accepted an answer on Monday, so T42 starts Tuesday outside the backlog. At 3 p.m. the ticket moves from Solved to Open. That's one ticket back in the queue. An agent then changes it from Open to Pending while waiting for more information. Pending still counts as unsolved under this report's definition, so that second change adds zero.

![T42 enters the backlog once and stays in it when set to Pending](/blog/how-to-use-ai-for-data-analysis-reconcile-ticket-backlog/events.webp)

Read those two lines in the output. If both add one, the calculation is counting status changes regardless of what they mean. Two zeros point to a different mistake: the AI missed the move from Solved to Open. If T42 is missing entirely, check the export filter. A report limited to tickets _created_ on Tuesday can miss T42 because the customer first wrote in on Monday.

## What if the totals match and the IDs don't?

A count of 19 is worth checking even when both reports agree. Suppose the reconstructed list includes T17 and the closing list includes T71 instead. No amount of adding up the columns will show that swap. Ask for two short lists: IDs found only in the reconstruction and IDs found only in the closing snapshot. Take one from each side and inspect its history near the cutoff.

![Two lists of 19 can differ by a ticket ID](/blog/how-to-use-ai-for-data-analysis-reconcile-ticket-backlog/compare.webp)

To look up the history of a disputed ID, you can join the difference list to the events file on ticket ID. Expect several rows for a ticket with several updates. The [guide to joining two CSV files](/blog/categories/education/article/how-to-use-ai-for-data-analysis-join-two-csv-files) shows how repeated keys can multiply rows.

For a review in Unstoppable Code on desktop, ask the agent to save the differences as a CSV. Open the [CSV table in the agent's reply](/blog/categories/ai-agents/article/see-files-your-agent-saves-in-its-reply) and pick an ID to look up in the help desk. If the history is incomplete, leave the difference visible in the handoff. The next person can investigate a named ticket.

## Frequently Asked Questions

**Does a pending ticket count?** Yes in this example. The queue includes every unsolved ticket. If your report only counts tickets waiting on an agent, define that smaller set before classifying changes.

**How should I count a ticket solved twice?** Count both exits if the ticket genuinely reopened between them. A repeated copy of the same solve event represents one exit.

**Can I reconcile a single team's queue this way?** Yes, if you also have assignment history. An unsolved ticket transferred to another team leaves the first team's queue even though the account still has the ticket.

**Can I calculate yesterday's backlog from today's open tickets alone?** You'll need more evidence. A ticket solved this morning might have been open last night. Look for a dated snapshot or enough history to reconstruct its status at the cutoff.

## Sources

- [Zendesk, Analyzing your ticket backlog history](https://support.zendesk.com/hc/en-us/articles/4408819760666-Analyzing-your-ticket-backlog-history-with-Explore), accessed January 1, 2027.
- [Metrics and attributes for Support](https://support.zendesk.com/hc/en-us/articles/4408827693594-Metrics-and-attributes-for-Zendesk-Support), accessed January 1, 2027.
- [Analyzing the metrics that matter](https://support.zendesk.com/hc/en-us/articles/4408832234394-Analyzing-the-metrics-that-matter-to-improve-customer-support), accessed January 1, 2027.
