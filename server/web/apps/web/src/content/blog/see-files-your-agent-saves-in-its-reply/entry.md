---
title: 'See the tables your agent saves right in its reply'
seoTitle: 'Preview CSV files your AI coding agent saves, in the chat'
description: 'In Unstoppable desktop v1.23.0 and later, a CSV or TSV file an agent saves appears in its reply as a table when the turn ends.'
date: 2026-12-04
author: daniil-bondarenko
tags: [ai-agents, developer-tools]
keywords:
  - preview csv files in ai agent chat
  - see csv files an ai agent created
  - ai coding agent csv table preview
  - tsv preview in agent reply
  - unstoppable code desktop
heroImage: /blog/see-files-your-agent-saves-in-its-reply/hero.webp
draft: false
---

When an agent saved its results as a comma-separated values (CSV) file, the chat used to list the file under the reply, and you opened it to see the rows. In Unstoppable desktop v1.23.0 and later, a CSV or tab-separated values (TSV) file the agent saves appears in the reply itself as a table once the turn finishes. There is nothing to turn on.

## What the table shows

- The first row of the file becomes the column headings.
- Commas separate the columns of a `.csv` file, and tabs separate the columns of a `.tsv` file.
- The table shows the first 20 rows under the headings. **Show all N rows** opens the rest, and **Show less** folds them again.

The file also stays in the list under the reply, where you can open it in full.

![Diagram: an agent saves a CSV or TSV file, the turn finishes, and the file shows in the reply as a table. The first row becomes the headings, the table shows the first 20 rows, and Show all N rows opens the rest. Files the agent only edited, tables over 2,000 cells, files over 100,000 characters and empty files stay in the file list.](/blog/see-files-your-agent-saves-in-its-reply/reply-file-previews.svg)

## Which files get a table

The table is for a CSV or TSV file an agent delivers to you: one it creates or writes out in full with its file-writing tool, or one it presents for you to look at without changing it. If the agent only edits a file during the turn, the file stays in the file list without a table, even when the agent also presents it. There you can [review what the turn changed](/blog/categories/ai-agents/article/see-what-each-agent-turn-changed).

The file has to be inside the project, and the table appears only after the turn ends. While the agent is still working, the reply doesn't show it.

## Where it stops

These CSV and TSV files stay in the list under the reply, without a table:

- Tables over 2,000 cells, counting the heading row.
- Files over 100,000 characters.
- Empty files, which have no heading row.
- Files with broken quoting, such as a quote that never closes.

The table reads the file from the computer the chat runs on, so cloud chats keep their existing file controls. Remote Control on the web also shows the table for chats on your paired computer.

Daniil Bondarenko built the previews as part of a redesign of how chats display replies.

## Try it

Table previews are in desktop v1.23.0 and later. [Download the desktop app](/download), ask an agent to save its results as a CSV file, and read the reply when the turn ends.
