---
title: 'Add custom instructions for AI-generated branch names'
description: 'Add a short note that the branch-naming model reads every time it writes a branch name, so generated names follow your repo or team style.'
date: 2026-12-14
author: mike-standing
category: projects-and-repos
keywords:
  - branch naming instructions
  - ai generated branch names
  - branch names settings
  - writing instructions git
  - custom branch rules
  - git writing model
heroImage: /support/projects-and-repos/add-custom-instructions-for-ai-generated-branch-names/hero.png
draft: false
---

When a new task gets a worktree, the app asks a model to write the branch name. A short note in **Settings** steers that model so generated names match the style your repo or team already uses.

## Before you start

- **Desktop app only.** The **Git** settings page is in the desktop app.
- **Code projects only.** Branch names are a git feature. Work projects do not have one.

## Write your instructions

1. Open **Settings** with the gear beside your name at the bottom of the sidebar, or press ⌘, (Ctrl+, on Windows).
2. Select **Git** in the sidebar.
3. Scroll to **Writing instructions**.
4. Select the **Branch names** field and type the guidance you want the model to follow.

The field saves as you type, so there is no **Save** button to select. You can close **Settings** when you are done.

The next time a task needs a new branch, the model reads what you wrote along with the task.

## Tips for good instructions

- Keep it to a few lines. The field is for a short style note, not a long policy.
- Name the shape you want. The empty field suggests "Follow the repo's naming style and keep names short."
- Mention a ticket or scope prefix if your team uses one.

## If new branches don't change

- Instructions only shape branch names the app writes for new tasks. Branches that already exist are not renamed.
- The same model also writes commit messages and pull request text. There is no picker for branch names on their own, so if you want a different model to write branch names you have to change the shared one under **Settings** → **Models** → **Per-task models** → **Git writing**. See [Set default models](/support/agents-and-models/set-default-models).

## Next steps

- [Set default models](/support/agents-and-models/set-default-models)
- [Settings worth reviewing once](/support/getting-started/settings-worth-reviewing)
