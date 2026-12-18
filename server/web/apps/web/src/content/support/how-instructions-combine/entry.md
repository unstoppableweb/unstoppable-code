---
title: 'How instructions combine'
description: 'Instructions from Settings add to CLAUDE.md and AGENTS.md, never replace them, and a chat picks up changes only when it starts.'
date: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - claude.md and agents.md
  - instruction order
  - global instructions vs claude.md
  - scoped instructions
  - system prompt
  - instructions not updating
heroImage: /support/agents-and-models/how-instructions-combine/hero.png
draft: false
---

An agent's instructions come from two places. The harness, such as Claude Code or Codex, reads instruction files like `CLAUDE.md` and `AGENTS.md` on its own. Unstoppable Code then adds your instructions from **Settings** on top. The app's instructions always add to those files. They never replace or change them.

## Where instructions come from

**Files the harness reads.** Claude Code reads `CLAUDE.md` files, including the one in the repository and your own personal file. Codex reads `AGENTS.md`, and the app also lets it read `CLAUDE.md` when a folder has no `AGENTS.md`. Which files each harness reads, and when it reads them again, is that harness's own behavior.

**A project's Instructions page.** This page edits a file, so the harness reads it like any other instruction file:

- In a Code project with more than one repository, **Instructions** in **Project settings** edits the instructions file for the whole project. When the project comes from a repository, that's the repository's own `CLAUDE.md` or `AGENTS.md`.
- In a Work project, the **Instructions** page edits `AGENTS.md` or `CLAUDE.md` at the top of the project's folder.
- A Code project with one repository has no Instructions page. Edit the repository's file instead.

**What the app adds.** On top of those files, the app adds a block of text to each chat when it starts:

1. The app's own guidance for its tools.
2. The instructions of a model preset, when the chat uses one you saved in **Customize**.
3. Your instructions from **Settings** under **Personalization**: the **Every new chat** text, then each matching item from **For some chats**, in list order.
4. A project's Cursor rules, in Code chats that don't run on Cursor, after you turn them on for that project.

Work chats and Orchestrator chats get the same block without Cursor rules. When imported Cursor rules conflict with `AGENTS.md` or `CLAUDE.md`, the agent is told that those files take precedence.

## Append and Replace

Each item under **For some chats** or **For some workflows** has a **Mode**:

- **Append** adds the item after your main instructions when the chat matches.
- **Replace** uses the item instead of your main instructions: the **Every new chat** text and any **Append** items above it. The first matching **Replace** wins, and items below it are skipped.

**Replace** only affects instructions from **Settings**. It never removes what the harness reads from `CLAUDE.md` or `AGENTS.md`.

An item applies when the chat matches any option you selected under **Harness**, the model columns, or **Project type**. An item with nothing selected applies to every chat. **Harness** offers **Claude**, **Codex**, and **Ollama** where Ollama is supported. To target Cursor chats, use **Project type**, or leave everything empty.

## How each harness receives them

| Harness | How the app's block arrives                                          | Instruction files                                                                                        |
| ------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Claude  | Added to the end of Claude Code's system prompt. No file is written. | Claude Code reads `CLAUDE.md` itself.                                                                    |
| Codex   | Sent as Codex developer instructions when a chat starts.             | Codex reads `AGENTS.md`, or `CLAUDE.md` when there's no `AGENTS.md`, up to 128 KiB of instruction files. |
| Ollama  | Runs on the Codex harness by default, so the same as Codex.          | Same as Codex. On the Claude harness, the same as Claude.                                                |
| Cursor  | Added in front of each message you send.                             | Not controlled by the app.                                                                               |

In workflows, the **Every workflow run** text and matching **For some workflows** items are added to the agent steps of each run.

## When changes take effect

The app works out its block when a chat starts and keeps it with the chat. A chat that's already running keeps the instructions it started with, even after you restart the app. Start a new chat to use your changes. An existing chat picks them up only when its agent starts over, for example after you switch it to another harness or provider.

Workflows read your current instructions each time a run starts or resumes.

Changes to `CLAUDE.md` or `AGENTS.md` follow the harness's own rules for rereading files.

## Memory

Memory isn't part of your instructions. When local memory is on, the app tells the agent how to save and search memories. In Code and Work chats, it also attaches a short memory block to the messages you send, with the main notes it has saved. Claude Code's and Codex's own memory features are turned off while local memory is on. See [How local memory works](/support/agents-and-models/how-local-memory-works).

## Related articles

- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
- [Create and share model presets](/support/agents-and-models/create-custom-agents)
- [What the app adds to each request](/support/agents-and-models/what-the-app-adds-to-each-request)
