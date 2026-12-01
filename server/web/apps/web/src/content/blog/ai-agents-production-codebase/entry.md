---
title: 'How to Use AI Agents Safely on a Production Codebase'
description: 'AI agents on production code, without the compliance blind spots'
date: 2026-07-07
author: aaron-quirk
tags: [education, ai-agents, developer-tools, enterprise]
keywords:
  - 'ai agents production code'
  - 'git worktree isolation'
  - 'plan approval workflow'
  - 'agent quality gates'
  - 'code data residency'
heroImage: /blog/ai-agents-production-codebase/hero.webp
draft: false
---

AI agents can work safely on production code when they operate in isolated [git worktree](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)s, go through plan review before writing code, and run through orchestrated pipelines with built-in quality gates. The core principle: prevent agents from touching your working branch directly. Unstoppable runs every agent task in its own worktree by default, with a plan-then-execute flow you can require before any code gets written.

The rest of this article breaks down the specific mechanisms that make agent-driven development safe for production repositories, why manual discipline fails at scale, and how isolation-by-default compares to bolt-on safety measures.

## Why Production Codebases Need Architectural Safety, Not Just Discipline

Most guidance on running AI agents against real code relies on developer habits: always branch first, keep tasks small, review every diff. These recommendations work until they don't. A tired developer forgets to branch. An agent writes to the wrong directory. Two agents conflict on the same file.

The 2026 generation of agentic coding tools has moved past discipline-based safety. The question is no longer whether to use AI agents on production code but how to prevent the failure modes that manual workflows leave open.

Four categories of risk exist when agents modify production code:

- Branch contamination: an agent writes directly to your working branch or main
- Merge conflicts: multiple agents edit the same files simultaneously
- Unreviewed changes: agents execute code modifications without explicit human approval
- Data exposure: code, secrets, or prompts leaving your approved trust boundary without a clear, reviewable path

Each requires a structural solution, not a process document. The first three are covered in the sections below; the fourth gets its own deep dive further down, since it's usually the first question a security or compliance reviewer asks. [How to Manage Parallel Agents Without Losing Track](/blog/categories/education/article/how-to-manage-parallel-agents) covers the coordination side of this in more depth if you're setting it up for the first time.

## Isolation by Default: How Git Worktrees Eliminate Branch Contamination

Git worktrees let you check out multiple branches simultaneously in separate directories. When an AI agent runs inside its own worktree, it physically cannot modify your working branch. The filesystem separation is absolute.

Manual worktree setup works but adds friction. You create the worktree, point the agent at it, remember to clean up afterward. With Unstoppable, every agent automatically gets its own isolated worktree at launch. No setup commands. No cleanup scripts. The architecture handles it.

This matters most when you run multiple agents in parallel. Each agent operates in its own worktree against its own branch. File conflicts become impossible because the agents never share a checkout directory. Worktree isolation isn't a setting you turn on: it's how agent sessions get created.

---

### Single-Agent Tools vs. Parallel Isolated Worktrees

#### Worktree creation

**Single-agent tools (manual worktrees):** manual git worktree add per task.

**Unstoppable (isolation by default):** automatic per agent.

#### Parallel agents

**Single-agent tools**: requires manual coordination.

**Unstoppable**: native, each agent in its own worktree.

Branch protection

**Single-agent tools:** depends on developer remembering to branch.

**Unstoppable:** enforced by filesystem-level isolation.

#### Conflict prevention

**Single-agent tools:** hope agents don't touch the same files.

**Unstoppable:** guaranteed by filesystem isolation.

#### Cleanup

**Single-agent tools:** manual git worktree remove.

**Unstoppable**: one-click removal in the app or CLI. Nothing is deleted automatically after a merge, so cleanup stays a deliberate choice rather than a command you have to remember.

#### Review before execution

**Single-agent tools:** depends on tool configuration.

**Unstoppable:** built into the plan-approve-execute flow.

#### Quality gates

**Single-agent tools:** external CI only.

**Unstoppable:** YAML pipeline engine with retries.

---

Worktree isolation is the one layer here that's genuinely non-configurable: every agent task gets a filesystem-separated checkout, full stop. Plan approval and quality gates, covered next, work differently: you configure them once, and then they apply automatically.

## The Plan-Approve-Execute Flow: Review Before Code Exists

Most AI coding tools generate code first and ask you to review it after. This inverts the cost of mistakes. If an agent writes 500 lines in the wrong direction, you either accept the waste or spend time understanding what went wrong.

Unstoppable supports a plan-approve-execute model: the agent proposes what it will do in plain language, you read and approve the plan, and only then does the agent write code. If the plan is wrong, you reject it before any code exists. [Cursor vs Unstoppable](/blog/categories/announcements/article/cursor-vs-unstoppable-code) walks through what this looks like next to an editor that writes code directly.

This flow matters for production safety because:

- You catch architectural mistakes before they become code debt
- You maintain understanding of what each agent is doing across parallel tasks
- You can redirect agents without wasting compute on unwanted changes

You can require plan approval on every agent task, and for anything touching shared code, public APIs, or production paths, you should. It's a control you turn on and leave on, not a step baked into the codebase in a way that can't be skipped for low-risk, well-scoped changes.

## Pipelines: Quality Gates as First-Class Automation

Beyond isolation and approval, production safety requires automated verification. Unstoppable's pipeline system lets you define multi-step agent workflows with built-in quality gates.

A pipeline can specify that an agent must run tests after modifying code. If tests fail, the pipeline retries or halts. You define these constraints to the pipeline creator, and they apply to every execution after that, so the gate isn't something you have to remember to invoke by hand each time.

### What Pipelines Add to Safety

Pipelines solve the "agent finished but broke something" problem. Without them, you rely on catching issues during code review. With them, the agent workflow itself enforces standards before presenting results.

Concrete pipeline capabilities for production safety:

- Run linters and type checkers after agent modifications
- Execute test suites as a gate before marking a task complete
- Chain multiple agents where one verifies another's output
- Add retry logic for flaky operations without human intervention
- Route failures to specific handling steps rather than silent breakage

This moves quality enforcement from a human review bottleneck to an automated pipeline stage. You still review the final output, but obvious failures never reach you. Skipping this step is exactly where the hidden costs of AI coding tools tend to show up later.

## Choosing Your Model Without Vendor Lock-In

Production safety also means controlling which models touch your code. Different tasks have different risk profiles. A refactoring task might warrant a more capable model. A documentation update might use a smaller, faster one.

Unstoppable supports multi-provider model choice across Claude, [Codex](/blog/categories/education/article/codex-vs-claude-when-to-use-both), and Ollama. You pick the model per agent or per pipeline step. Local-first execution through Ollama means sensitive code never leaves your machine if that's your constraint; Claude and Codex, by contrast, send prompts and code context to Anthropic and OpenAI respectively, since that's how those providers work.

This matters for teams with compliance requirements. Code that cannot be sent to external APIs runs locally through Ollama. Code where speed or capability matters more than data locality uses a hosted model. The choice is per-task, not per-tool.

One platform note for planning purposes: Unstoppable has Mac and Windows support.

## Data Residency and Compliance: Where Your Code and Prompts Actually Go

For a production or regulated codebase, "safe" isn't only about merge conflicts and bad diffs. It also means knowing exactly where your code and prompts travel, and being able to show that to a security reviewer without hand-waving.

By default, Unstoppable stores your code and project data locally. Workspaces, worktrees, chat transcripts, plans, and pipeline run history all live under a local data directory, not on Unstoppable's own servers. That baseline holds until you turn on one of two optional paths, or route work to a provider that isn't Ollama.

The first path is your model provider choice, covered above: Claude and Codex send prompts and code context to Anthropic and OpenAI. Ollama is the one path that keeps everything on-device, since it runs as a local server bound to your machine.

The second path covers two features that are off by default and stay off until you turn them on. Portal, the browser-based remote-control feature, relays chat and transcript content through Unstoppable's cloud while a session is actively open, so you can drive a desktop session from a browser; it requires a connected cloud account. Teams cloud sync is a separate, per-data-type opt-in (transcripts, plans, and metadata, each independently scoped to off, just me, or your organization) for sharing work across a team. If you turn it on, opted-in content travels over TLS and is encrypted at rest, but it is not end-to-end encrypted, and secrets are scrubbed client-side before anything uploads. That distinction, encrypted versus end-to-end encrypted, is exactly the kind of detail a security review will ask about, so it's worth stating precisely rather than rounding up to "encrypted."

Telemetry is a separate axis from all of this. Product analytics are off by default, and even where an organization turns them on, the collected data is coarse operational metadata: durations, statuses, provider and model names, token and cost rollups, and an anonymous per-install ID. It explicitly excludes file paths, prompts, transcripts, terminal output, and repository names.

Credentials get their own protection. GitHub tokens, Linear tokens, MCP OAuth tokens, and your cloud account credentials are encrypted at rest locally rather than stored in plaintext config files.

None of this substitutes for your own compliance review. Unstoppable doesn't publish SOC 2 or ISO/IEC 42001 attestations as of this writing, so treat these architectural facts as inputs to your own risk assessment, not a replacement for it. What you can say with confidence: the default posture is local-first, the paths that leave your machine are opt-in or provider-driven rather than silent, and there's a specific, checkable answer to "where does this go" for every path your code or prompts can take.

## A Practical Safety Checklist for Production Agent Use

If you're evaluating whether your current setup protects production code from agent mistakes, check these properties:

- Does every agent run in filesystem-isolated space that cannot touch your working branch?
- Do you approve what the agent will do before it writes any code?
- Can you run multiple agents in parallel without coordination overhead?
- Do automated quality gates catch failures before you review output?
- Can you choose models per-task based on sensitivity and capability needs?
- Do you know exactly which systems see your code, prompts, or secrets outside your own infrastructure, and can you point to that in a review?
- Are credentials encrypted at rest, and is telemetry off by default and free of code, prompts, and file paths?

If any answer is no, you have a discipline gap that will eventually produce an incident. The question is whether your tooling fills that gap architecturally or leaves it to human memory. For a broader look at this same three-part model outside the production-safety angle, see [AI IDE vs. Agentic Development Environment](/blog/categories/education/article/ai-ide-vs-agentic-development-environment).

## Moving from Manual Safety to Structural Safety

The industry trajectory is clear. Manual branching and review-only workflows gave way to single-agent tools with configurable safety. Those are now giving way to environments where isolation is built into the execution model and approval and quality gates are one-time configuration rather than daily discipline.

Unstoppable represents this shift. Parallel agents in isolated worktrees, a plan-approve-execute flow you can require on every task, YAML-defined quality pipelines, and a documented, local-first data path address the four core risks of production agent use: branch contamination, merge conflicts, unreviewed changes, and unclear data exposure. Worktree isolation runs automatically, with nothing to configure. Plan approval, pipeline gates, and the opt-in cloud features take one-time setup, then apply consistently without you having to remember to invoke them.

For teams using AI agents on production code today, the evaluation framework is straightforward. Count the safety properties that depend on someone remembering to do something. Each one is a future incident. Then look for tooling where those properties are structural or, at minimum, configured once instead of enforced by habit.

Unstoppable ships all three layers out of the box. Try it at [unstoppable.ai](https://unstoppable.ai)
