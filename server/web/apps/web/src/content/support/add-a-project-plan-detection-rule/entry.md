---
title: 'Add a project plan detection rule'
description: 'Add an include or exclude rule under Project settings > Plans so plan detection picks up the plan files your project keeps outside the defaults.'
date: 2026-12-08
author: mike-standing
category: planning-and-review
keywords:
  - project plan detection rule
  - project settings plans
  - include exclude plan pattern
  - track plan files in a project
  - turn off inherited plan rule
heroImage: /support/planning-and-review/add-a-project-plan-detection-rule/hero.png
draft: false
---

Plan detection checks file paths from assistant turns in a chat. When a path matches an include rule, confirm the import to track the document as a plan. Add a project rule when your project keeps plans in a folder the inherited rules miss, such as `docs/architecture/`, or when you want to exclude a folder the inherited rules pick up.

## Before you start

- **Desktop app only.** Project plan rules live in the project settings.
- **Code projects only.** The **Plans** tab is in a Code project's settings.
- Rules apply to files that plan detection sees after you save the rule.

## Add a project rule

1. Open **Project settings** for the project, then select **Plans**. The page lists the rules this project uses, grouped into **Inherited rules** and **Project rules**.
2. Go to the **Project rules** section. If no rules are saved yet, the section shows **No project rules yet.**
3. In the inline row at the bottom of the section, choose **Include** to suggest matching files for import or **Exclude** to leave them out.
4. In the label field (placeholder `Label (optional)`), type a short name you will recognize, such as `Architecture docs`. If you leave it blank, the pattern is used as the label.
5. In the pattern field (placeholder `docs/plans/*.md`), enter a glob relative to the project root. Use `*` for any characters in one path segment and `**` for any number of segments, for example `docs/architecture/**/*.md` or `drafts/**`.
6. Select **Add rule**. The row appears above the inline editor with its label and a line that reads `Include` or `Exclude` followed by the pattern.

Enter a pattern to enable **Add rule**.

## Turn off an inherited rule

The **Inherited rules** section lists rules that come from your settings and from the project's config file. The section only appears when the project has at least one inherited rule. Each row shows the rule name, a line like `Include · built-in · docs/plans/*.md`, and a toggle switch.

1. Find the inherited row you want to stop using in this project.
2. Turn off the switch on that row. The rule is ignored for this project while other projects keep using it.

To bring it back, turn the switch on again.

## Remove a project rule

1. In **Project rules**, find the row for the rule.
2. Select the trash button at the end of the row (labelled `Remove {name}`). The row disappears.

Inherited rules do not have a trash button. Use the toggle switch under **Inherited rules** to turn one off for this project instead.

## Next steps

- [Plan a change with Plan mode](/support/planning-and-review/plan-a-change-with-plan-mode)
- [Share a plan with your team](/support/planning-and-review/share-a-plan-with-your-team)
