---
title: 'Set a prefix for new branch names'
description: 'Set the prefix used for new project branch names the app or an agent creates. Choose GitHub username, a custom prefix, or no prefix at all.'
date: 2026-12-12
updated: 2026-12-17
author: mike-standing
category: projects-and-repos
keywords:
  - set branch prefix
  - branch name prefix
  - custom branch prefix
  - GitHub username branch prefix
  - new branch naming
  - branch naming settings
heroImage: /support/projects-and-repos/set-a-prefix-for-new-branch-names/hero.png
draft: false
---

A branch prefix keeps the new branches Unstoppable Code creates grouped under a label you recognize, like your GitHub username or a team tag. The prefix applies to new project branches only, so existing branches are left alone.

## Before you start

- **Desktop app only.** The setting is saved per computer.
- **Code projects only.** Work projects don't use branches.
- If you want the prefix to track your GitHub username, sign in with the GitHub CLI first so the app can read your username.

## Choose a prefix mode

1. Open **Settings** and select **Git** in the sidebar.
2. Scroll to **Repositories and branches**.
3. On the **Branch name prefix** row, open the dropdown.
4. Select **GitHub username**, **Custom**, or **None**. **GitHub username** is the default.

The app saves the change as soon as you pick a value.

## What each option means

- **GitHub username**. The app uses your GitHub username as the prefix, shown in the dropdown as `GitHub username (login)` once you are signed in with the GitHub CLI. If no username is detected, the option still appears but no prefix is added until you sign in.
- **Custom**. A **Custom prefix** text field appears under the row. Type the label you want, such as `my-prefix`. If you paste a prefix that ends in a slash, the app trims the slash before it adds the prefix to the next branch name.
- **None**. New branches are created without a prefix.

## Next steps

- [Clone organization projects over SSH](/support/projects-and-repos/clone-organization-projects-over-ssh)
- [Start your first project](/support/getting-started/start-your-first-project)
