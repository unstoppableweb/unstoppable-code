---
title: 'View a CSV file as a table'
description: 'Select Table in a CSV file tab in Unstoppable Code to read rows and columns. Switch to Source to check the commas and quotes in a row.'
date: 2026-12-21
author: michael-campagnolo
category: projects-and-repos
keywords:
  - csv file viewer
  - preview comma separated values
  - csv opens as plain text
  - csv columns out of alignment
  - invalid record length
  - csv table limit
heroImage: /support/projects-and-repos/view-a-csv-file-as-a-table/hero.png
draft: false
---

Use **Table** in [Unstoppable Code](/products/agent-agnostic-ide) to check which values fall under each column in a CSV file. If a value looks out of place, switch to **Source** to see exactly how the row reads.

## Before you start

- Open a local Code project in the [desktop app](/download).
- Choose the worktree that contains your `.csv` file. A worktree is a separate copy of a repository on its own branch.

## Open the table

1. Open **File explorer**. If you don't see the tab, select **File explorer** from the **+** menu on the tab strip.
2. Above the file list, select **Search files**.
3. Type part of the filename in **Filter files**.
4. Select the file to open it in a tab.
5. If you see comma-separated text, choose **Table** at the top of the file.

Scroll down. When the viewer recognizes the first row as column headings, those headings stay in view as you scroll.

## Check a row against the source

The table is read-only. Suppose you want to check whether a city and state share one cell in a two-column export.

1. Select **Source** at the top of the file.
2. Check the quotes. When a value contains a comma, look for double quotes around the whole value in the source. `"Portland, OR",12` has two fields because the first comma falls inside the quotes.
3. Return to **Table**. The example row shows `Portland, OR` in one cell and `12` in the next.

## If you still see plain text

Missing **Table**? Check that the filename ends in `.csv`. The viewer also hides the control when it loads only part of a file. Try a smaller excerpt in a separate `.csv` file.

Still seeing text with **Table** selected? Check the message above the text.

- For a row length error, compare the number of fields in that row with the first row. Look for an extra comma outside the quotes.
- For an unclosed quote, check where the quoted field ends.
- Hit the table limit? Split the export into smaller files. Each table can contain up to 10,000 rows and 100,000 cells, including any heading row.

## Next steps

[Copy a worktree file path](/support/projects-and-repos/copy-a-worktree-file-path) to point a teammate to the same file.
