---
title: 'Best AI for Excel in 2026? Test a delivery-time report'
seoTitle: 'Best AI for Excel? Test a delivery-time report'
description: 'Best AI for Excel reporting? Give two assistants the same six orders. See which one can explain a two-day median without losing sight of a late delivery.'
date: 2026-12-21
author: michael-campagnolo
tags: [education, enterprise]
keywords: ['best AI for Excel', 'median delivery time in Excel']
heroImage: /blog/best-ai-for-excel-median-delivery-time/cover.webp
draft: false
---

**To choose an AI assistant for Excel reporting, give each candidate a small delivery log and ask what a typical completed delivery took.** In the example below, the median is two days and the average is four. See which assistant can explain both numbers in a sentence you'd put in the weekly report.

## Short answer

Enter these six orders in a blank worksheet with the headings in row 1, and leave B7 empty so you can see what happens when a delivery is still pending. For this exercise, zero means the order arrived the day it shipped, and the empty cell belongs to a parcel still in transit.

| Order | Days from shipment to delivery |
| ----- | -----------------------------: |
| A     |                              0 |
| B     |                              1 |
| C     |                              2 |
| D     |                              3 |
| E     |                             14 |
| F     |                                |

Give each assistant the table and those definitions. Ask, “What were the median and average delivery times for the orders that arrived? Give me both Excel formulas and write one sentence for Friday's report explaining the difference.”

## What the middle order tells you

Five parcels arrived. Put their times in order and the middle entry is 2. In Excel, enter `=MEDIAN(B2:B7)` in D2. You can leave the pending order in the range because MEDIAN ignores an empty cell when you point it at a range. It counts the zero.

![Five completed delivery times with the middle value highlighted](/blog/best-ai-for-excel-median-delivery-time/middle.webp)

Now look at order E. For a report on service, I'd keep both facts in the sentence: “Of five completed deliveries, the median was two days and one took fourteen days.” The sixth order is still open.

## Why would Excel return four days?

Enter `=AVERAGE(B2:B7)` in D3. Together the five completed parcels spent twenty days in transit. Divide twenty by five and you get four. The mean spreads the wait across all five parcels. The median tells you how long the middle parcel took.

![Twenty days in transit divided by five delivered parcels](/blog/best-ai-for-excel-median-delivery-time/mean.webp)

Try replacing fourteen with thirty in your practice sheet. The average climbs to 7.2 days while the median stays at two. If you're investigating a carrier delay, that unchanged median could let a much longer wait slip past you.

## Catch a change in the order count

Undo that edit. Then put a zero in B7 as though somebody had filled an empty cell while tidying up the sheet. Ask the assistant to recalculate. There are six numeric times now, so Excel takes the two middle values, one and two, and averages them. The median drops to 1.5 days while parcel F is still in transit.

![Filling the pending row changes the numeric count from five to six](/blog/best-ai-for-excel-median-delivery-time/count.webp)

Keep `=COUNT(B2:B7)` next to the median so someone checking the report can compare the numeric count with the actual count of delivered parcels. Clear B7 again. The count should go back to five.

You can run the same prompt in [Unstoppable Code desktop chat](https://unstoppable.ai/support/getting-started/choose-code-or-work-mode) by pasting the six sample orders. Before I copy a formula into next week's workbook, I want the assistant to point to B7 and explain why typing zero there counts a parcel that's still on the road. For a different kind of check, try the [Excel formula exercise](/blog/categories/education/article/best-ai-for-excel-check-a-formula) or [test how an assistant imports order IDs](/blog/categories/education/article/best-ai-for-excel-keep-leading-zeros).

## Frequently Asked Questions

**Should same-day deliveries count?** Yes. In this log zero is a measured delivery time. Removing it would leave out a completed order.

**Do I need to sort the sheet for MEDIAN?** No. Sorting the five times on paper lets you check which value falls in the middle. Excel can calculate it with the rows in their original order.

**Does a two-day median mean every order arrived within two days?** No. Two of the five completed orders took longer, and the sixth has yet to arrive.

## Sources

- [Microsoft Support, MEDIAN](https://support.microsoft.com/en-us/excel/functions/median-function), accessed December 21, 2026.
- [AVERAGE in Excel, Microsoft Support](https://support.microsoft.com/en-us/excel/functions/average-function), accessed December 21, 2026.
- [Microsoft Support, COUNT](https://support.microsoft.com/en-us/excel/functions/count-function), accessed December 21, 2026.
