---
title: 'Give agents standing instructions'
description: 'Write instructions every new chat or workflow run follows, narrow them to a harness, model, or project type, and let chats remember what they learn.'
date: 2026-11-03
updated: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - custom instructions
  - system prompt
  - global instructions
  - personalization settings
  - project instructions
  - cursor rules
heroImage: /support/agents-and-models/give-agents-standing-instructions/hero.png
draft: false
---

Standing instructions save you from repeating yourself. Write your preferences once, such as your coding style or how you like answers formatted, and every new chat starts with them. They add to a repository's `CLAUDE.md` or `AGENTS.md` and never replace those files. See [How instructions combine](/support/agents-and-models/how-instructions-combine).

Instructions are added when a chat starts. A chat that's already running keeps the instructions it started with, even after you restart the app, so your changes apply to new chats.

## Write instructions for every chat

1. Open **Settings** and go to **Personalization**, in the **Agents** group.
2. Under **Instructions**, choose a row:
   - **Chats** applies to your chats in Code projects, in Work in Unstoppable Code, and in Orchestrator.
   - **Workflows** applies to the agent steps in your workflows.
3. In the dialog that opens, type in **Every new chat** (or **Every workflow run**). Your text saves as you type.
4. Select **Done**.

## Add instructions for some chats only

Instructions in **For some chats** (or **For some workflows**) apply only when a chat or workflow run matches what you choose. For example, you might give Codex chats different instructions from Claude chats.

1. In the row's dialog, select **Add instructions**.
2. Choose a **Mode**:
   - **Append** adds the text after your main instructions.
   - **Replace** uses the text instead of your main instructions and any **Append** items above it. If more than one **Replace** matches, the first one wins.
3. Type the instructions.
4. Choose when they apply. You can pick a **Harness** (**Claude**, **Codex**, or **Ollama** where it's supported), models from the **Claude models**, **Codex models**, **AI Credits models**, or **Ollama models** lists, and, for chats, a **Project type** (**Cowork**, **Code**, or **Orchestrator**). The instructions apply when a chat matches any option you pick. Leave everything empty to apply them to every chat.
5. Select **Add instructions**.

To change an item, select **Edit** beside it, make your changes, and select **Save**. When there's more than one item, **Move up** and **Move down** in that dialog change the order, which matters when more than one **Replace** matches. Select **Remove** beside an item to delete it.

Model presets you save in **Customize** carry their own instructions too. See [Create and share model presets](/support/agents-and-models/create-custom-agents).

## Give a project its own instructions

A Code project with more than one repository has its own instructions, shared by every worktree in it. A worktree is a separate copy of a repository on its own branch.

1. In the sidebar, open the project's menu and choose **Project settings**.
2. Go to **Instructions**.
3. Type your instructions. If the page is empty, select **Initialize** to start from a template.

This page edits an instruction file that the harness reads, such as the repository's `CLAUDE.md`. Code projects with one repository don't have this page, so edit the repository's own `CLAUDE.md` or `AGENTS.md`. Work projects have an **Instructions** page too. See [Organize a Work project](/support/work-without-code/organize-a-work-project).

## Use your Cursor rules

If a repository has Cursor rules, new chats in that project can use them. You review the rules first, and the repository stays unchanged.

- When you add a project that has Cursor rules, a **Cursor rules found** notification offers **Review Cursor rules**.
- In a Code project with one repository, open **Project settings**. On **General**, the **Cursor rules** row shows whether they're on, with **Review rules** and, when they're on, **Turn off**.

Chats that are already running keep the instructions they started with.

## Let chats remember

With memory on, agents save what they learn on this computer and reuse it across your chats.

1. Open **Settings** and go to **Memory**, in the **Agents** group.
2. Turn on **Use local memory**.
3. Optional: to choose the model that sorts and rebuilds memories, go to **Models** and, under **Per-task models**, set **Memory**.

**Your memories** lists what has been saved about you, and you can search it. Select **Open folder** beside **Memory folder** to see the files on your computer. Each project also keeps its own memories in its **Memory** panel. See [How local memory works](/support/agents-and-models/how-local-memory-works).

## Next steps

- [How instructions combine](/support/agents-and-models/how-instructions-combine)
- [Create and share model presets](/support/agents-and-models/create-custom-agents)
- [Set default models](/support/agents-and-models/set-default-models)
