---
title: 'Choose an approval mode'
description: 'Pick how often an agent asks before it acts: Ask, Accept edits, or Full access. Set it per chat or as a default, and add rules.'
date: 2026-10-05
updated: 2026-11-03
author: aaron-quirk
category: agents-and-models
keywords:
  - approval mode
  - agent permissions
  - full access mode
  - tool approval rules
  - always allow a command
  - stop the agent asking for permission
heroImage: /support/agents-and-models/choose-an-approval-mode/hero.png
draft: false
---

An approval mode decides how often an agent stops to ask before it acts. Pick the mode that matches how closely you want to follow the work.

## Before you start

- **Desktop app only.** You choose modes and answer approval requests in the desktop app, not in [Remote Control](/products/remote-control) or the [mobile app](/products/mobile-app).

## The three modes

- **Ask** asks you before tool calls unless a saved rule already answers. Choose it when you want to review each step.
- **Accept edits** lets the agent read and edit project files, and asks you about other calls unless a saved rule already answers.
- **Full access** skips approval prompts and safety rules, including the rules for risky commands. Saved rules that deny a call still apply, and uploads from the in-app browser still ask unless a saved rule allows them. Choose it only when you are comfortable with the agent acting on its own.

In **Ask** and **Accept edits**, safety rules block some risky commands, such as a force-push to a protected branch or a destructive delete. You can't approve a blocked call from a request, so none appears. Instead, the chat shows a note after the blocked step that names the safety rule, and the agent is told to choose a safe alternative.

Every kind of chat starts in **Full access** until you change it.

## Change the mode for a chat

The composer shows the current mode by name. Select it to change permissions, then choose a mode. You can do this in the **New task** composer before you start, or in any open chat.

![The chat composer with the approval mode menu open, listing Ask, Accept edits, and Full access with a short description under each](/support/agents-and-models/choose-an-approval-mode/approval-mode-picker.png)

Changing the mode in a chat also makes it the default for new chats of that kind. Chats you already started keep their own mode.

## Set your default

1. Open **Settings** and go to **Approvals**.
2. In the **Default mode** section, choose a mode for **Worktree chats**, **Cowork chats**, and **Orchestrator**. **Worktree chats** are chats in Code projects, and **Cowork chats** are chats in Work in Unstoppable Code.

![The Approvals settings page with a Default mode menu for Worktree chats, Cowork chats, and Orchestrator, above the Global rules section with its New rule row](/support/agents-and-models/choose-an-approval-mode/approvals-settings.png)

New chats start in the default you set. A repository's own settings can make its chats start in a stricter mode than your default.

## When an agent asks

When a mode calls for approval, the agent pauses and waits for your answer before it continues. The request appears above the composer. If a long command is cut short, select **View full command** to read all of it before you answer.

- **Allow once** lets this one action run.
- **Deny** blocks this one action.
- The menu beside **Allow once** can also offer **Allow for this chat**, **Always in this project**, and **Always everywhere**.
- The menu beside **Deny** can also offer **Never in this project** and **Never everywhere**, and always offers **Deny and stop**, which also stops the agent's turn.
- **Add a reason** lets you tell the agent why you denied the request.

## Always allow or block something

A rule answers for you, so the agent stops asking about an action you trust or never runs one you don't. The always and never choices in a request save a rule. You can also add one in settings:

1. Open **Settings** and go to **Approvals**.
2. Use **Global rules** for every project. For one project, use **Project rules** and choose the **Project**.
3. In the **New rule** row at the end of that section, set **Behavior** to **Allow** or **Deny**.
4. Choose a **Kind**: **Command**, **File write**, **MCP tool**, **Network host**, **Tool**, or **Browser upload**.
5. Enter what the rule matches, such as a command pattern, a host, or the site a file may be uploaded to, then select **Add rule**.

When an allow rule and a deny rule both match, the deny rule wins. The **Origin** column shows where each rule came from: **Prompt** for one you saved from a request, and **Settings** for one you added here. To remove a rule, select **Remove** beside it. A repository rule shows **Repo-managed** instead of **Remove**, so you change it in the repository's settings file.

## Next steps

- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Start your first task](/support/getting-started/start-your-first-task)
