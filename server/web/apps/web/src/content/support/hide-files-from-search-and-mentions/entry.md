---
title: 'Hide files from file search and @ mentions'
description: 'Add a glob in Files settings to keep generated or bulky folders out of the Cmd+P file picker and @ file mentions.'
date: 2026-12-08
author: michael-campagnolo
category: projects-and-repos
keywords:
  - do not index
  - exclude files
  - '@ mentions'
  - hide generated folders from file search
  - Cmd+P file picker
  - custom glob patterns
  - skip build folders
heroImage: /support/projects-and-repos/hide-files-from-search-and-mentions/hero.png
draft: false
---

Big generated, build, or vendor folders crowd the file picker and @ file mentions. Add a glob in **Files** settings to keep those paths off those surfaces, while the files stay on disk and in the file explorer.

## Before you start

- **Desktop app only.** The **Files** settings page lives in the [desktop app](/download).

## Add a pattern

1. Open **Settings** using the gear beside your name.
2. Select **Files** in the settings sidebar.
3. Scroll to **Do not index**. The section description reads "Matching files stay in the file explorer but are hidden from Cmd+P and @ file mentions."
4. Select **Add pattern** at the bottom of the group. An **Add pattern** dialog opens.
5. In the **Pattern** field, type a glob such as `**/generated/**`. The field describes a pattern as "A glob. Files whose path matches it are not indexed." A pattern like `**/generated/**` matches any `generated` folder at any depth.
6. Select **Add pattern** to save, or press Enter in the field. Select **Cancel** to close without saving.

The pattern then appears in a row inside the **Do not index** group, shown in monospace. The change saves on its own and applies the next time the app fetches files. If the save fails, the group shows "Unable to save Do not index settings." and your other rows stay as they were.

## Pick which built-in patterns are on

The **Built-in patterns** row covers "Dependency folders, caches and build output." Select the dropdown next to that row to open a multi-select list of built-in patterns. Check the ones you want hidden and uncheck any you want searchable again. Your choice saves at once.

## Remove a custom pattern

Each custom row shows the pattern and a remove button with the label **Remove {pattern}**. Select the remove button to drop that pattern. Hidden files it was matching appear in the file picker and @ file mentions again.

## Check what's hidden

Open the file picker with ⌘P (Ctrl+P on Windows), or type `@` in the composer to start a file mention. Matching files no longer appear in the suggestions. They stay in the file explorer, so you can still open them by hand.

## Next steps

- [Find past chats and files](/support/work-without-code/find-past-chats-and-files)
- [Use the composer](/support/agents-and-models/use-the-composer)
