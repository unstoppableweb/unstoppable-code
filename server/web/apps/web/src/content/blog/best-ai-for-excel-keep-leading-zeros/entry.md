---
title: 'Best AI for Excel imports in 2026? Try two IDs with leading zeros'
seoTitle: 'Best AI for Excel imports? Test IDs with leading zeros'
description: 'Best AI for Excel imports? Give the assistant two item IDs, 0042 and 042. Check whether its instructions keep both intact when you load the CSV.'
date: 2026-12-08
author: michael-campagnolo
tags: [education, enterprise]
keywords:
  ['best ai for excel', 'keep leading zeros in Excel', 'import CSV as text']
heroImage: /blog/best-ai-for-excel-keep-leading-zeros/cover.webp
draft: false
---

**Ask an AI assistant to import 0042 and 042 into Excel as separate item IDs. A usable answer imports the ID column as text while leaving quantities available for arithmetic.**

## Short answer

Suppose a supplier uses 0042 for a brass hinge and 042 for a steel one. If Excel reads those IDs as numbers, both become 42. You can still add up the order, but you can no longer tell which hinge to buy from the ID alone.

| Item ID in the supplier file | Quantity | Expected ID in Excel |
| ---------------------------- | -------: | -------------------- |
| 0042                         |        8 | 0042                 |
| 042                          |        3 | 042                  |

![Two supplier codes become the same number if imported as numeric values](/blog/best-ai-for-excel-keep-leading-zeros/collision.webp)

## What should I ask the assistant?

Paste the two sample rows into your chat and ask, “How do I import this CSV into desktop Excel so my item codes stay exactly as supplied and I can sum the quantities? The supplier uses variable-length codes.”

Look at the first instruction. If it tells you to double-click the CSV and add zeros afterward, stop there. Once both values read 42, how would the assistant know which row needs two zeros? A four-digit display format would make _both_ codes look like 0042.

## How do I keep the original codes in Excel?

Start in a blank workbook. Choose **From Text/CSV** on the **Data** tab. Once you select the original supplier file you can use **Transform Data** in the preview window to open Power Query and tell Excel how to read each column. Select the item ID column and set its data type to **Text**. If Excel asks whether to replace its existing type conversion, choose **Replace Current**.

Look at the preview before loading. If the zeros are already gone, find the earlier **Changed Type** step under Applied Steps and remove it. Set the item ID to Text while the source digits are still visible, then set quantity to Whole Number. Choose **Close & Load** once the two codes match the supplier file.

![The ID column is text and the quantity column is a whole number](/blog/best-ai-for-excel-keep-leading-zeros/types.webp)

## How can I tell whether the advice worked?

Put item IDs in column A and quantities in column B, with headers in row 1. In an empty cell enter `=LEN(A2)`. The brass hinge should return 4. The same check on A3 should return 3. Now enter `=SUM(B2:B3)`. You should get 11.

![Expected check results are 4 and 3 characters and 11 hinges](/blog/best-ai-for-excel-keep-leading-zeros/checks.webp)

That last check alone would pass even if both hinges had the wrong code. Keep the little supplier file around for the next time someone suggests a quicker import. You can use the same approach to [check an Excel formula](/blog/categories/education/article/best-ai-for-excel-check-a-formula) or [test a join between two CSV files](/blog/categories/education/article/how-to-use-ai-for-data-analysis-join-two-csv-files).

## Frequently Asked Questions

**Can I fix leading zeros after opening the CSV?**

Reimport the original file if the IDs have different lengths. A number such as 42 contains no record of how many zeros came before it.

**Can I type an item code directly into a worksheet?**

Yes. Format the empty cell as Text before entering the code. For a one-off entry you can also type an apostrophe before the digits, as in '0042.

## Sources

- [Microsoft Support, Keeping leading zeros and large numbers](https://support.microsoft.com/en-us/excel/keeping-leading-zeros-and-large-numbers), accessed December 8, 2026.
- [Add or change data types in Power Query](https://support.microsoft.com/en-us/excel/add-or-change-data-types-power-query), accessed December 8, 2026.
- [Format numbers as text](https://support.microsoft.com/en-us/excel/format-numbers-as-text), accessed December 8, 2026.
