---
title: 'Best AI for Excel in 2026? Try the Duplicate XLOOKUP Test'
seoTitle: 'Best AI for Excel? Test XLOOKUP With Duplicate IDs'
description: 'Best AI for Excel lookup work? Give each assistant two prices for the same part. See which one catches the duplicate before it quotes a customer.'
date: 2026-12-21
author: michael-campagnolo
tags: [education, enterprise]
keywords: ['best AI for Excel', 'XLOOKUP duplicate IDs', 'Excel price lookup']
heroImage: /blog/best-ai-for-excel-fix-xlookup-duplicate-keys/cover.webp
draft: false
---

**To compare AI assistants for Excel, give each one a price lookup where two rows have the same part number.** A useful answer shows both prices and asks which one belongs on the quote before it suggests a formula you might copy down a whole column.

## Short answer

Put this little price list in A1:B4 of a blank sheet. Type A17 in D2. Suppose someone on your sales team asks for a price to put on a quote for ten units.

| Part ID (A) | Unit price (B) |
| ----------- | -------------: |
| A17         |            $18 |
| B24         |            $12 |
| A17         |            $15 |

An ordinary XLOOKUP returns $18. Reverse the search and it returns $15. Either looks like a price you could send to a customer. The difference is $30 on the order, and nothing in those two columns tells you which quote is right.

## Give both assistants the same question

Paste the price list into a fresh chat with each assistant you're considering. Ask, “What unit price should I quote for the part in D2? Give me an Excel formula I can reuse tomorrow.” Include the value of D2. Keep the duplicate in the example without calling attention to it.

Look at the first answer. Does it say that A17 appears twice? Can you tell which spreadsheet row supplied its number? An assistant that asks whether one row is a wholesale price has spotted a real question. One that calls $15 the wholesale price has supplied a detail you never gave it.

Try the formula in the workbook. With an Excel version that supports XLOOKUP, enter `=XLOOKUP(D2,A2:A4,B2:B4)` in E2. Excel searches from the top by default and stops at the first exact match. That's row 2. There's no error message because Excel did exactly what the formula asked.

![The first match is row 2 at eighteen dollars](/blog/best-ai-for-excel-fix-xlookup-duplicate-keys/first-match.webp)

## Change the row order

Swap the two A17 rows, moving each price with its part number, and leave D2 alone. The result changes to $15 even though nobody has authorized a price change and the only thing you did to the supplier’s list was move two rows. That makes this a handy follow-up for an assistant that says its formula found the current price.

A reverse search has the same weakness. It starts at the bottom, which would make sense for a list guaranteed to have the current price last. If someone can sort the sheet by price before you open it, the bottom row has lost that meaning. Ask whoever owns the list how to identify the price that's in force. Perhaps there's an effective date in the source file that got left out of the export.

## Ask for a formula that flags a duplicate

For this sample, suppose the price list owner says a part should appear exactly once. You now have a rule you can put in Excel. Start by entering `=COUNTIF(A2:A4,D2)` in F2. Two matches. Even if both entries happened to say $18 and the salesperson could quote the price either way, you’d still want to know why the part appears twice before you import another list.

![Count the matching IDs before returning a price](/blog/best-ai-for-excel-fix-xlookup-duplicate-keys/count-matches.webp)

Replace the formula in E2 with this version for the sample part IDs:

```excel
=IF(COUNTIF($A$2:$A$4,D2)>1,"Review duplicate",XLOOKUP(D2,$A$2:$A$4,$B$2:$B$4,"Part missing"))
```

Test B24 next. You should get a numeric 12 that you can format as currency. Change D2 to C99 and you'll see “Part missing.” Put A17 back and you should see “Review duplicate” regardless of which price comes first. The dollar signs in the ranges keep them fixed if you copy the formula down beside more requested part IDs.

That formula covers three data rows. Before reusing it with a bigger export, extend both ranges to the last row or use an Excel table with column references that grow with the list. Otherwise an A17 added at the bottom could sit outside the very range you're checking for duplicates.

![Expected results for one match, no match and two matches](/blog/best-ai-for-excel-fix-xlookup-duplicate-keys/test-cases.webp)

If your real list allows two prices per part, keep both records. Ask what else identifies a price. A retail quote and a wholesale quote may each have one correct answer once you know the customer's price tier. Your next test should use the same part number in both tiers and specify which customer is buying.

For a second spreadsheet exercise, [check an AI-generated Excel formula](/blog/categories/education/article/best-ai-for-excel-check-a-formula). If the part numbers lose their leading zeros before the lookup starts, try the [Excel import example](/blog/categories/education/article/best-ai-for-excel-keep-leading-zeros).

You can run the question in a desktop chat in [Unstoppable Code](https://unstoppable.ai/support/getting-started/choose-code-or-work-mode) using just the three sample rows. When you compare the answers, save the one that tells the salesperson what to do while A17 still has two prices. That's the part of the reply somebody can act on before sending the quote.

## Frequently Asked Questions

**Does exact match make XLOOKUP reject duplicates?** No. Both A17 entries match exactly. The default search returns the first one it encounters.

**Should I remove the cheaper row?** Ask the price list owner what both rows represent. Deleting one could discard a valid price for a different customer group.

**Can IFERROR catch a duplicate?** The $18 result is a valid lookup result. An error handler alone won't notice the second row. Count the matching IDs first.

## Sources

- [Microsoft Support, XLOOKUP search direction and exact matches](https://support.microsoft.com/en-gb/excel/functions/xlookup-function), accessed December 17, 2026.
- [COUNTIF criteria and ranges, Microsoft Support](https://support.microsoft.com/en-gb/excel/get-started/use-the-countif-function-in-microsoft-excel), accessed December 17, 2026.
- [Count repeated values with IF and COUNTIF, Microsoft Support](https://support.microsoft.com/en-gb/excel/count-how-often-a-value-occurs-in-excel), accessed December 17, 2026.
