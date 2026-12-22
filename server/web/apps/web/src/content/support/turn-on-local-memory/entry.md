---
title: 'Turn local memory on or off'
description: 'Local memory is on by default. Turn Use local memory off or on in Settings > Memory, and see, edit, or delete what agents remember.'
date: 2026-12-10
updated: 2026-12-21
author: mike-standing
category: agents-and-models
keywords:
  - turn off local memory
  - turn on local memory
  - memory across chats
  - chat memory settings
  - memory folder
  - make the agent forget something
heroImage: /support/agents-and-models/turn-on-local-memory/hero.png
draft: false
---

Local memory lets agents remember useful context across your chats, such as your preferences and decisions. It's on by default and saved on this computer. This article shows how to turn it off or back on, and how to see what agents remember. For how memories are saved and used, see [How local memory works](/support/agents-and-models/how-local-memory-works).

## Before you start

- **Desktop app only.** Local memory is saved on the computer that runs the desktop app.
- Turning local memory off keeps the memories already saved. Turn it back on to use them again.

## Turn local memory on or off

1. Open **Settings** and select **Memory** in the **Agents** group. The page is titled **Local memory**.
2. Turn **Use local memory** off to stop agents from saving and using memories, or on to start again.
3. Start a new chat to work with the new setting.

While local memory is on, the app turns off Claude Code's auto memory and Codex memories in the sessions it starts, so only one memory system runs. When you turn it off, those sessions follow Claude Code's and Codex's own memory settings.

## See what agents remember

1. On the **Local memory** page, select **Your memories**.
2. Search the list, or filter it to **Index**, **Topics**, or **Recent notes**. Open a memory to read it.
3. To change a memory, choose **Edit** from its **More actions** menu. To remove one you no longer want, choose **Delete** from the same menu. The index can be edited but not deleted.

**Your memories** holds your personal memories, which every project can use. Each project also keeps its own memories in its **Memory** panel. Open a project to find it.

To keep a project's chats away from your other memories, open **Project settings** for the project and turn on **Private memory**.

## Where memories live

On the **Your memories** page, select **Open folder** beside **Memory folder** to open it in your file browser. You can back up the files there or copy them to a new computer.

## Change which model tidies up your memories

The app regularly folds new notes into your memories with an AI model. To choose that model, open **Settings**, select **Models**, and find the **Memory** row under **Per-task models**. Choose **Automatic** to let the app pick, **Same as default** to use your default model, or a specific model. If the model you choose can't run, the app skips that run instead of using another provider.

For how model choices work across the app, see [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).

## Troubleshooting

- **Nothing is being saved.** Check that **Use local memory** is on. Agents save a note only when something is worth keeping, so ask the agent to "remember this" when you want something saved.
- **Consolidation stops because the model's context window is too small, or the input is too long.** Choose a model with a larger context window for the **Memory** row, or set it back to **Automatic**. Your notes stay saved until a run can consolidate them. See [How local memory works](/support/agents-and-models/how-local-memory-works#if-consolidation-cant-run).

## Next steps

- [How local memory works](/support/agents-and-models/how-local-memory-works)
- [Set default models](/support/agents-and-models/set-default-models)
