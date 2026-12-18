---
title: 'Plan a change with Plan mode'
description: 'Turn on Plan mode, describe the change, then read the plan, its diagrams, and its revisions before any code changes. You can also import a plan file.'
date: 2026-11-04
updated: 2026-12-17
author: drew-steadman
category: planning-and-review
keywords:
  - turn on plan mode
  - plan command
  - read a plan
  - plan diagram
  - import a plan
  - plan revisions
heroImage: /support/planning-and-review/plan-a-change-with-plan-mode/hero.png
draft: false
---

Have the agent write a plan first, so you can agree on the approach before it changes any code. You review the plan in its own panel, ask for changes, and act on it when it's right.

## Before you start

- **Code projects only.** Plans belong to a worktree, so Plan mode is not in Work projects.

## Ask for a plan

1. In a chat in a Code project, select **+** and choose **Plan mode**. You can also type `/plan`. A **Plan** chip appears beside **+** while Plan mode is on. In Cursor, Copilot, and OpenCode chats, the item is named **Read-only mode**.
2. Describe the change you want, then send.

If you type a long, multi-step request first, the composer may show **Plan first?** Select **Plan first** to turn on Plan mode and keep your draft.

The agent works out the approach and writes a plan. When a tracked plan is ready, the composer names the revision, for example **Implement Revision 1?** Without a known number, it asks **Implement this plan?**

## Review the plan

1. Select **Open** to read the plan in a panel beside the chat. **Copy**, beside it, copies the plan's Markdown.
2. Decide what to do:
   - To ask for changes, type what to change in the row that reads "No, explain what to do differently", then send. The agent revises the plan and the prompt names the new revision when it's known.
   - When the plan is right, choose **Yes, implement this plan** or **Run it as a workflow**. See [Implement a plan](/support/planning-and-review/implement-a-plan).

If you close the prompt, the plan keeps waiting. Select the **Plan ready** chip beside **+** to bring the prompt back.

## Read the plan panel

![The plan panel for a plan titled Add CSV export, with the Document and Diagram tabs, the Latest revision picker, Share, Copy, and Execute, and the Diagram tab showing the Sequence view](/support/planning-and-review/plan-a-change-with-plan-mode/plan-panel.png)

- **Document** shows the plan text.
- **Diagram** draws the plan as **Sequence** (its steps) and **Current/Planned/Diff** (the code before and after). A **Data model** view appears when the plan changes a data model. If the plan has no diagrams yet, select **Generate diagrams**. Use **Refresh** to redraw them.
- **Split** opens the diagram in its own panel, so you can read the document and the diagram side by side.
- Press ⌘F (Ctrl+F on Windows) to find text in the plan or in the diagram.

Each change to the plan is saved as a new revision. To look back, choose a numbered revision in the desktop plan panel. You can't implement or run a workflow from any numbered selection, even if its number matches **Latest**. Switch back to **Latest** to implement a plan that's ready. If **Open** is available, it still takes you to an existing chat or run.

Every plan in the worktree is listed in the **Plans** card in the **Activity** panel, with its revision number and status. Select a plan to open it again.

## Import a plan you already have

You can track a plan written elsewhere, such as a Markdown file in your repository.

1. In the **Plans** card, select **Import plan**. Once the card lists plans, it's the **+** in the card's header.
2. In the **Import plan** dialog, find the file. Plans the agent wrote in your chats are under **From your chats**, and other files are under **All files**. You can search, or select **Browse…** to pick any file.
3. Select a file to preview the title the plan will get.
4. Select **Import plan**. If the file is already tracked, the button reads **Open plan** instead.

Importing saves a copy, so later edits to the file don't update the plan.

When an agent writes a plan file in a chat, a notice above the composer may offer to track it. Select **Track plan** to import it.

## Next steps

- [Comment on a plan](/support/planning-and-review/comment-on-a-plan)
- [Implement a plan](/support/planning-and-review/implement-a-plan)
- [What is Plan mode?](/support/planning-and-review/what-is-plan-mode)
