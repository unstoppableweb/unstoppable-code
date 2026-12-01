---
title: 'Give every new agent session your instructions'
seoTitle: 'Set global instructions for Claude and Codex agents'
description: 'Unstoppable desktop 1.5.0 adds an Instructions page: text every new chat or pipeline step starts with, narrowed by harness, model or project type.'
date: 2026-09-11
author: tommy-irish
tags: [ai-agents, developer-tools]
keywords:
  - global instructions for ai agents
  - custom instructions claude and codex
  - agent system prompt preferences
  - scoped agent instructions
heroImage: /blog/give-every-new-agent-session-your-instructions/hero.webp
draft: false
---

**Update (2026-11-14):** Code projects also have project-specific instructions in their settings. Global sections now read Chats and Workflows; App Advisor is Orchestrator.

Some preferences apply to every chat with a coding agent, such as how commit messages should read or which test command to run. Version 1.5.0 of the Unstoppable desktop app adds one place to write them down instead of repeating them. Open **Settings** and choose **Instructions**, after Models in the Agents group. What you write there is added to every new agent session, and you can narrow parts of it to the sessions where they belong.

## Overall instructions

The page has two sections. **Chats** is "Applied to chat agent sessions across Cowork, Code, and App Advisor." **Pipelines** is "Applied to pipeline agent steps (agent prompts and Codex pipeline turns)." Each section has an **Overall instructions** field for text that applies to every session in that section. Changes save as you type.

The app combines what applies into a block called "User Overall Preferences" and adds it to the agent's system prompt when a new session starts.

## Scoped instructions

Under the overall text, **Add scoped instruction** adds a card with its own text and a scope. A scope can name:

- a **Harness**: Claude, Codex or Ollama;
- specific **models**, grouped by provider;
- in Chats only, a **Project type**: Cowork, Code or App Advisor.

A scoped instruction applies when a session matches any one of its selections. With nothing selected, it applies to every session in the section.

Each card also has a mode. **Append** adds the text after the overall instructions when the scope matches. **Replace** "Fully replaces the constructed global instructions when this scope matches. The first matching Replace wins and stops further processing." The order of the cards is their priority, and you move cards up and down to change it. When a Replace card would hide another card, the page warns you on the hidden card.

![Diagram: how instructions are put together for a new session. The overall text comes first. Each matching Append card is added in list order. The first matching Replace card replaces everything and stops. The result is added to the system prompt when the session starts.](/blog/give-every-new-agent-session-your-instructions/how-instructions-combine.svg)

## When instructions apply

Instructions are added only when a new agent session is created. A chat that is already running keeps what it started with, and so does a session the app resumes. To try a change, start a new chat. Switching a chat to another provider clears its saved block, so the next session picks up the current text.

## Where it stops

- There is no scope for a single project or repository.
- Editing instructions doesn't change chats or pipeline steps that are already running.
- The harness choices are Claude, Codex and Ollama, the harnesses the app ran in 1.5.0.

Tommy Irish built the Instructions page and scoped instructions.

## Try it

Instructions are in version 1.5.0 of the Unstoppable desktop app. [Download it](/download), open Settings, choose Instructions, and write the preferences you usually repeat.
