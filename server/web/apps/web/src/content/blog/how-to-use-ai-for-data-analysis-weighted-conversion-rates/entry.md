---
title: 'How to Use AI for Data Analysis: Check Conversion Rates (2026)'
seoTitle: 'How to Use AI for Data Analysis: Check Conversion Rates'
description: 'How to use AI for data analysis when two channels have different conversion rates. Check the counts behind a weekly report and reproduce the result in Sheets.'
date: 2026-12-16
author: michael-campagnolo
tags: [education, enterprise]
keywords:
  [
    'how to use AI for data analysis',
    'combined conversion rate',
    'weighted conversion rate',
  ]
heroImage: /blog/how-to-use-ai-for-data-analysis-weighted-conversion-rates/cover.webp
draft: false
---

**To check a combined conversion rate with AI, ask for the number of sessions that converted divided by the total number of sessions.** If one channel brings nine times as much traffic as another, its rate should carry nine times the weight in the total.

## Short answer

Suppose you have a weekly report for a shop that gets all its traffic from two channels and assigns every visit to exactly one of them. A session counts as converted if it included a purchase.

| Channel       | Sessions | Sessions with a purchase | Conversion rate |
| ------------- | -------: | -----------------------: | --------------: |
| Email         |      100 |                       10 |             10% |
| Search        |      900 |                       18 |              2% |
| Both channels |    1,000 |                       28 |            2.8% |

A plausible AI summary would say the average conversion rate was 6%. The arithmetic behind that sentence is fine: halfway between 10% and 2% is 6%. Read it aloud at a meeting, though, and someone might reasonably expect that 60 of the 1,000 sessions included a purchase. Only 28 converted. Where would the other 32 come from?

## Give the assistant a question with a denominator

“What's our average conversion rate?” leaves the assistant to decide what gets one vote. Count channels first. Each gets one vote. Now count visits. Once you ask what share of visits included a purchase, every session gets a vote, including all 900 that came to the site through search. Most of those sessions came from search, which explains why the combined figure sits much closer to 2%.

Here's a prompt you can try on the table above, with the last row removed:

> Across these two channels, what fraction of all sessions included a purchase? Show your division. Include both counts. Give me one sentence I can put in the weekly report so a colleague who hasn’t seen the table can tell exactly which visits you counted.

Look at the counts before you look at the sentence. In this example, a good answer reads “28 of 1,000 sessions included a purchase (2.8%).” You can copy that straight into the report. Someone who wants the channel breakdown can still see that email had the higher rate while search accounted for more purchase sessions.

![The fraction uses 28 purchase sessions and 1,000 total sessions](/blog/how-to-use-ai-for-data-analysis-weighted-conversion-rates/pool-the-counts.webp)

## Reproduce the total in Google Sheets

Put the table in a sheet starting at A1, with the column names in row 1. The session counts go in B and the purchase-session counts go in C. Type `=SUM(C2:C3)/SUM(B2:B3)` in D4 and format that cell as a percentage with one decimal place. You'll see 2.8%. Using the counts also means the combined result won't depend on how many decimal places someone displayed in the two channel rows.

Try one small change before you trust a formula suggested by an assistant. Double the search row to 1,800 sessions and 36 purchase sessions. Email hasn’t changed. Neither has the search rate. But if you go back to the two counts and divide the 46 visits that included a purchase by all 1,900 visits, the weekly figure drops to about 2.4%. Still seeing 6%? Check whether the formula averages the two channel percentages or points to cells outside your example.

![Doubling search traffic moves the combined rate closer to two percent](/blog/how-to-use-ai-for-data-analysis-weighted-conversion-rates/change-the-mix.webp)

Some exports leave out purchase-session counts. In Sheets, `=AVERAGE.WEIGHTED(D2:D3,B2:B3)` uses each channel's traffic as its weight. If the exported rates have already been rounded, label the result an estimate. And if all you have is two percentages, ask for the session counts. The same two percentages could describe a week dominated by email.

## Check what “converted” means in the export

A checkout can produce more than one purchase event during a visit. Google's definition of session key event rate counts a session once if the selected event happened during it. For a purchase report, select the purchase event and use sessions that had one. Dividing the raw number of purchases by sessions answers a different question: how many purchases occurred per session?

Before combining two rows, check whether the same visit can appear in both. An email session on a phone could be present in a row labeled “Email” and another labeled “Mobile.” Adding those rows counts that visit twice. Ask for a breakdown by a single session-level dimension, or use the report's overall counts for the period. Also leave any “Total” row out of the inputs when you add the detail yourself.

![Use the channel rows once and keep the report total outside the calculation](/blog/how-to-use-ai-for-data-analysis-weighted-conversion-rates/check-the-rows.webp)

If the counts came from separate files, the [two-CSV exercise](/blog/categories/education/article/how-to-use-ai-for-data-analysis-join-two-csv-files) shows how to catch a duplicated record before calculating anything. For another way to test a suggested calculation, try the [Excel formula exercise](/blog/categories/education/article/best-ai-for-excel-check-a-formula).

In Unstoppable Code, [Work mode](https://unstoppable.ai/support/getting-started/choose-code-or-work-mode) lets you work on a report by chatting with an assistant in the desktop app. Paste the two sample rows into a chat and ask for a sentence for the Monday meeting. Then change the search row and ask again. The two channel rates should read exactly as they did the first time. The sentence about the week should change.

## Frequently Asked Questions

**Can I average daily conversion rates for the week?** Add converted sessions across the days and divide by the week's sessions, provided your daily buckets count each session once. A quiet Sunday otherwise gets the same weight as a busy Monday.

**What do I do with a channel that had zero sessions?** Its rate is undefined. A row with zero sessions and zero converted sessions adds nothing to either count. If the entire report has zero sessions, show the rate as unavailable.

**Is an average of channel rates ever useful?** Yes. If you're describing the average channel and intend to give each channel equal weight, 6% answers that question for this example. Label it “unweighted average of channel rates” so the reader knows what you measured.

## Sources

- [Google Analytics, session key event rate definition](https://support.google.com/analytics/table/13948007), accessed December 16, 2026.
- [Traffic acquisition in Google Analytics and session dimensions](https://support.google.com/analytics/answer/12923437), accessed December 16, 2026.
- [AVERAGE.WEIGHTED in Google Sheets](https://support.google.com/docs/answer/9084098), accessed December 16, 2026.
