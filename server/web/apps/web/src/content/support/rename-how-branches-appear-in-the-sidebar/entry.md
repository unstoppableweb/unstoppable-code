---
title: 'Rename how branches appear in the sidebar'
description: 'Turn built-in rules on or off, or add a custom rule to rename how branches appear in the sidebar. Preview changes before you save.'
date: 2026-12-12
updated: 2026-12-17
author: michael-campagnolo
category: projects-and-repos
keywords:
  - rename branches in sidebar
  - branch display names
  - readable branch names
  - custom branch display rule
  - strip ticket numbers from branches
  - branch name regex
heroImage: /support/projects-and-repos/rename-how-branches-appear-in-the-sidebar/hero.png
draft: false
---

If a long prefix makes it hard to find a branch in the sidebar, you can use a display rule to show just the part of the name you recognize.

## Before you start

- **Desktop app only.** Rules apply to the sidebar of the desktop app.
- **Code projects only.** Work projects don't use branches.
- Open a project so you can see the branches your rules will apply to.
- Rules are saved per computer. The first matching rule wins, so order matters.

## Turn built-in rules on or off

Built-in rules can hide ticket numbers.

1. Open **Settings** and select **Git** in the sidebar.
2. Scroll to **Branch display names**.
3. On the **Built-in rules** row, open the dropdown.
4. Select or clear the rules you want. The change saves as you go.

Your sidebar updates to reflect the new display names. To restore the original behavior, open the dropdown again and clear every built-in rule you turned on.

## Add a custom rule

A custom rule uses a regular expression to match a branch name and turn it into a shorter label.

1. In the **Branch display names** section, select **Add rule**.
2. Give the rule a name you'll recognize, such as `Strip team prefix`.
3. For **Matcher**, enter a regular expression with capture groups, such as `^team\/(.+)$`. An invalid expression shows an error under the field.
4. Set **Result** to `$1`, `$2`, and so on to refer to the matcher's capture groups. The default is `$1`.
5. To show spaces between words, turn on **Replace hyphens**. To start each word with a capital letter, turn on **Capitalize**.
6. Under **Examples**, enter a real branch name and select **Add**. Check the preview.
7. Select **Add rule** to save. The rule appears at the end of the list, after the built-in rules.

To change a saved rule later, select the pencil beside its name. To remove it, select the remove button on its row, named **Remove** followed by the rule's name.

## Next steps

- [Start your first project](/support/getting-started/start-your-first-project)
- [Clone organization projects over SSH](/support/projects-and-repos/clone-organization-projects-over-ssh)
