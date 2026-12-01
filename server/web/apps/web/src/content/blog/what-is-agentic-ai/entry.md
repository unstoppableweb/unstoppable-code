---
title: 'What Is Agentic AI? What Developers Need to Know in 2027'
seoTitle: 'What Is Agentic AI? What Devs Need to Know in 2027'
description: 'What is agentic AI? This glossary defines agentic AI, skills, runtimes, orchestration, sandboxes, and every other term development teams need in 2027.'
date: 2026-07-14
updated: 2026-11-11
author: aaron-quirk
tags: [ai-agents]
keywords:
  - 'what is agentic AI'
  - 'what is a skill'
  - 'what is a runtime'
  - 'what is an agent'
  - 'what is a prompt'
  - 'what is orchestration'
  - 'what is a sandbox'
  - 'what is an API key'
heroImage: /blog/what-is-agentic-ai/hero.png
draft: false
---

New terms are showing up faster than most developers can track them. Here's what agentic AI is, plus every other term worth actually knowing before your next agent conversation.

Six months ago, "prompt engineering" was the term everyone needed to know. Now there's a whole vocabulary, skills, orchestration, worktrees, MCP, sandboxes, and half of it gets thrown around in blog posts and Slack threads without anyone stopping to define it. Stack Overflow's own editorial team ran into the same problem and published a plain-language breakdown for the same reason this article exists. This is the plain-language version for coding specifically.

Before diving in, see the concepts in action instead of just reading about them: Unstoppable Code runs Claude Code and Codex in one workspace, and it's open source and free, so you can watch a plan-review step, a worktree, and a skill actually work rather than just picture what they mean.

## What Is Agentic AI, in Plain Language?

What agentic AI is comes down to one distinction: a chatbot answers questions, an agent takes actions. Agentic AI describes a system that can plan a multi-step task, execute it, check its own work, and adjust, rather than just generating a single response and stopping. In coding specifically, that means an agent that can read a codebase, plan a change, write it across multiple files, and hand back something reviewable.

The word "agentic" gets overused in marketing, so it's worth a quick gut check: if a tool can only respond to one message at a time with no memory of a broader task, it's not really agentic, no matter what the landing page says.

## What Is an Agent, and How Is It Different From a Chatbot?

What is an agent, concretely? It's the system actually doing agentic work, the thing executing tasks rather than just answering questions. Claude Code and Codex are both agents in this sense. They can read a repository, plan a change, and make it, not just describe what someone else should do. Answering what is an agent clearly matters because the word gets applied loosely to tools that don't actually execute anything on their own.

A chatbot, by contrast, is built for conversation. It can be genuinely helpful for answering a question or drafting text, but it isn't built to take multi-step action against a real system on its own. The line has blurred as chatbots gain tool access, but the useful distinction is still whether something plans and executes a task versus just responds to one.

## What Is a Skill, a Prompt, and a Runtime?

What is a prompt, really? It's a one-off instruction typed fresh each time, useful but disposable. A skill, by comparison, is a saved, reusable version of that instruction, built once and available to an agent going forward without being retyped. Claude's own documentation defines it almost identically. If a prompt is something you say once, a skill is something you teach permanently.

Neither of those two terms is complete without a third: the runtime. A runtime is the environment an agent actually executes in, the process, permissions, and resources available to it while it's working. What is a runtime matters most when you're thinking about isolation, whether one agent's runtime can affect another's, or whether it's sandboxed away from the rest of your system entirely. A skill defines what an agent should do, a prompt is how you ask for it once, and a runtime is where it actually happens.

## What Is Orchestration, a Sandbox, and an API Key in This Context?

Orchestration is the coordination layer that manages multiple agents working at once, deciding what runs where, in what order, and how results get merged back together. What orchestration is really solving is the coordination problem that shows up the moment a team runs more than one agent regularly. Without it, someone ends up manually tracking who's working on what.

What is a sandbox, then? It's an isolated environment where an agent can execute without touching anything outside it, making it a safety boundary more than a feature. It's worth knowing what is a sandbox specifically because it's the difference between an agent testing a risky change safely and one running that same change directly against a production system.

Last in this group is the API key. It's the credential an agent uses to authenticate with an outside service, and understanding what is an API key matters because it's usually the thing standing between a well-scoped agent and one with more access than anyone intended it to have. A leaked or overly broad API key is one of the more common ways an agent ends up able to do more than a team actually meant to allow.

Not sure which of these terms actually apply to your current setup? Test a real worktree, a real skill, and a real plan-review step inside Unstoppable Code and see how the vocabulary maps to something concrete.

## The Full Agentic Coding Glossary

| Agent         | The system actually doing the work, reading, planning, and executing against a real codebase |
| ------------- | -------------------------------------------------------------------------------------------- |
| Skill         | A saved, reusable set of instructions an agent can apply to a recurring task                 |
| Prompt        | A one-off instruction typed fresh each time, not saved or reused automatically               |
| Runtime       | The environment an agent executes in, including its permissions and available resources      |
| Orchestration | The coordination layer managing multiple agents working on tasks at once                     |
| Sandbox       | An isolated environment where an agent executes without touching anything outside it         |
| API key       | The credential an agent uses to authenticate with an outside service or tool                 |
| MCP           | Model Context Protocol, the open standard letting agents connect to outside tools            |
| Worktree      | An isolated copy of a codebase so one agent's changes don't collide with another's           |
| Plan review   | A checkpoint where a human sees an agent's intended changes before it executes them          |
| Pipeline      | A chain of skills and scripts strung together, often triggered by a hook or schedule         |
| **Term**      | **Plain-Language Definition**                                                                |
| Agentic AI    | A system that plans and executes multi-step tasks, not just responds to single messages      |

## Why Do Prompts, Skills, and API Keys Keep Getting Confused?

Part of the confusion is that all three sound like they belong to the same category, small pieces of configuration, when they actually govern completely different things. A prompt governs what an agent is asked to do in a single moment. An API key governs what an agent is allowed to reach while doing it. Neither one has anything to do with the other, but because both show up in the same setup screen, they end up getting lumped together in casual conversation.

The cleanest way to keep them straight: what is a prompt boils down to instructions, a skill is saved instructions, a runtime is where those instructions execute, and an API key is permission to reach something outside that runtime entirely. Getting what is an API key right, specifically scoping it to only what a task actually needs, matters more than almost any other setup decision, since it's the one item on this list that determines what an agent can touch beyond its own sandbox.

## How Do These Terms Actually Fit Together in a Real Workflow?

Picture a team running Claude Code on one task and Codex on another, at the same time, against the same repository. Orchestration keeps the two from colliding. Each one works inside its own worktree so changes stay isolated until they're ready to merge. A skill saved by one developer gives both agents the same reviewed process instead of two different approaches to the same kind of task. MCP lets either agent reach a connected database or project tool without a custom integration. And a plan review step means a human sees what's about to happen before either agent touches a file.

That's what agentic AI actually looks like when assembled into a working system, not any one term in isolation, but the whole set working together inside one workspace.

Bookmark this, then go see the terms that matter most to your workflow in action: Unstoppable Code is open source and free, with real worktrees and a real plan-review step.

## Frequently Asked Questions

**What is agentic AI in one sentence?** Agentic AI is a system that plans and executes multi-step tasks on its own, checking and adjusting its work, rather than just generating a single response and stopping.

**What is a skill in agentic coding?** A saved, reusable set of instructions an agent can apply to a recurring task, instead of a developer retyping the same guidance every time the task comes up.

**What is a runtime, and why does it matter?** The runtime is the environment an agent actually executes in, including its permissions and available resources, and it matters most for isolation between multiple agents or tasks running at once.

**What is a sandbox used for in AI coding?** A sandbox is an isolated environment where an agent can execute without touching anything outside it, acting as a safety boundary rather than a core feature.

**What is orchestration in the context of AI agents?** Orchestration is the coordination layer that manages multiple agents working at once, deciding what runs where and how results merge back together, without a human manually tracking each one.
