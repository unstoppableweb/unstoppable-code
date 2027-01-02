---
title: 'Choose an approval mode'
description: 'Pick how often an agent asks before it acts: Ask, Accept edits, or Full access. Set your default in Permissions, change one chat, and add rules.'
date: 2026-10-05
updated: 2027-01-01
author: aaron-quirk
category: privacy-and-security
keywords:
  - approval mode
  - default permission mode
  - skip permissions yolo mode
  - full access mode
  - always allow a command
  - stop the agent asking for permission
heroImage: /support/privacy-and-security/choose-an-approval-mode/hero.png
draft: false
---

An approval mode decides how often an agent stops to ask before it acts. Pick the mode that matches how closely you want to follow the work.

## Before you start

- **Desktop app only.** You choose modes and answer approval requests in the desktop app.

## The three modes

- **Ask** asks you before tool calls unless a saved rule already answers. Choose it when you want to review each step.
- **Accept edits** lets the agent read and edit files in the chat's folder without asking, and asks you about other calls unless a saved rule already answers. Agent settings files follow [their own rules](#agent-settings-in-accept-edits), which depend on your version.
- **Full access** skips approval requests and safety rules. Choose it only when you're comfortable with the agent acting on its own.

In **Ask** and **Accept edits**, safety rules block some risky commands, such as a force-push to `main` or `master`, a destructive delete, or a command whose effect the app can't check. You can't approve a blocked call, so no request appears. The chat shows a note such as "Command blocked by a safety rule." and the agent is told to choose a safe alternative.

In **Full access**, Claude and Codex chats skip the app's checks for the agent's own tool calls, including your deny rules. A few requests still ask in every mode unless a saved rule answers them:

- Uploads from the in-app browser.
- An agent's request to uninstall something you installed, such as a plugin or an MCP server. In Codex chats and in **Orchestrator**, this follows the chat's mode instead.
- An agent's request to force an MCP server's removal from this computer.

Codex runs commands that only read files inside its own sandbox, so in **Ask**, a Codex chat doesn't ask about every command.

### Agent settings in Accept edits

A project's agent settings, such as skills, commands, and hooks, are the files in a `.claude` or `.codex` folder and any `.mcp.json` file. To see which version you have, open **Settings** and select **About**.

- In version 1.36.x, which includes 1.36.2, a chat in **Accept edits** treats these files like any other file in its folder. The app doesn't ask before the agent changes them. To review those changes, choose **Ask**.
- In versions after 1.36.x, **Accept edits** asks before the agent changes them. If settings at the top of the project are links to other files in the project, it asks before changing those files too. It doesn't check links from settings in subfolders, such as `packages/app/.claude`. Notes and worktrees that Claude keeps in `.claude` don't need your approval. A workflow step in this mode can't ask, so it leaves these settings as they are.

## Change the mode for one chat

The composer shows the chat's mode by name. Select it, then choose a mode. You can do this in the **New task** composer before you start, or in any open chat.

![The chat composer with the approval mode menu open, listing Ask, Accept edits, and Full access with a short description under each](/support/privacy-and-security/choose-an-approval-mode/approval-mode-picker.png)

The change applies only to that chat. Your default and your other chats stay as they are.

## Set your default

Every new chat starts in **Full access** until you change the default.

1. Open **Settings** and go to **Permissions**, in the **Agents** group.
2. In **Default permission mode**, choose **Ask**, **Accept edits**, or **Full access**.

New chats start in this mode, in every project. Chats you already started keep their own mode. A Code project's repository can make its chats start in a stricter mode than your default. See [How approval rules apply](/support/privacy-and-security/approvals-across-projects-and-chats).

## Modes for Bots

When Bots are available on your account, each Bot also has a Bot mode, from **Read-only** to **Autopilot**, that sets what it does without asking you. A chat a Bot starts while it's below **Autopilot** begins in **Accept edits** instead of **Full access**. See [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode).

## When an agent asks

When a mode calls for approval, the agent pauses until you answer. The request appears above the composer. If a long command is cut short, select **View full command** to read all of it first.

- **Allow once** lets this one action run.
- **Deny** blocks this one action.
- The menu beside **Allow once** can offer **Allow for this chat**, **Always in this project**, and **Always everywhere**.
- The menu beside **Deny** can offer **Never in this project** and **Never everywhere**, and offers **Deny and stop**, which also stops the agent's turn.
- **Add a reason** lets you tell the agent why you denied the request.

A browser or the [mobile app](/products/mobile-app) in [Remote control](/products/remote-control) can't answer approval requests. From another computer you control with Remote control, you can answer with **Allow once**, **Deny**, or **Deny and stop**. Saving a rule for a project or for everywhere, entering a secret, and choosing a file need the computer the chat runs on.

## Always allow or block something

A rule answers for you, so the agent stops asking about an action you trust or never runs one you don't. The always and never choices in a request save a rule. You can also add one in settings:

1. Open **Settings** and go to **Permissions**.
2. Use **Rules** for every project. For one project, use **Project rules** and choose the **Project**.
3. Select **Add rule** at the end of that section. The **Add a rule** dialog opens.
4. Set **Behavior** to **Allow** or **Deny**.
5. Choose a **Kind**: **Command**, **File write**, **MCP tool**, **Network host**, **Tool**, or **Browser upload**.
6. Enter what the rule matches, such as a **Command pattern** like `npm test*` or a **Host**, then select **Add rule**.

When an allow rule and a deny rule both match, the deny rule wins. Deny rules don't stop Claude or Codex chats in **Full access**, where new chats start unless you change your default. To rely on deny rules, set your default to **Ask** or **Accept edits**, and switch chats you already started out of **Full access**. A rule you saved from a request shows "Saved from an approval" under it. To remove a rule, select **Remove** beside it. Rules can't be edited, so to change one, remove it and add it again.

Some commands, such as inline scripts, ask even when a rule seems to match.

## Next steps

- [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode)
- [How approval rules apply across projects and chats](/support/privacy-and-security/approvals-across-projects-and-chats)
- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Start your first task](/support/getting-started/start-your-first-task)
