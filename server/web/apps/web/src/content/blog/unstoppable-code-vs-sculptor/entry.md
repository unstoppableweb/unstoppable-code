---
title: "Unstoppable Code vs Sculptor (2026): A Shipped Desktop App or Imbue's Research Preview"
seoTitle: 'Unstoppable Code vs Sculptor (2026): App or Preview'
description: "Sculptor is Imbue's MIT research preview on Mac and Linux. Unstoppable Code is a shipped desktop app with a git worktree per coding task."
date: 2026-12-03
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs sculptor',
    'sculptor alternative',
    'imbue sculptor',
    'sculptor coding agent',
    'sculptor ci babysitter',
    'sculptor vs claude code',
    'parallel coding agents',
  ]
heroImage: /blog/unstoppable-code-vs-sculptor/cover.webp
draft: false
---

**Use Unstoppable Code to fix a bug on the checkout page while another agent adds tests for an unrelated feature in the same repository.**

## Which one should you pick?

Each task in a Code project gets its own git worktree, a separate checkout on its own branch. If you want a second agent to review that patch before you commit it, use two tabs in one Sculptor workspace on an Apple Silicon Mac or Linux.

## The Short Answer

|               | Unstoppable Code                                         | Sculptor                                                                                |
| ------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Agents        | Includes Claude Code and Codex                           | Claude Code and Pi, plus agents you launch in the terminal                              |
| Models        | Your Claude or ChatGPT plan, AI credits, or local Ollama | Claude family through Claude CLI; Pi picker through Pi backends                         |
| Where it runs | Desktop app, Mac, Windows, Linux                         | Documented downloads for Mac (Apple Silicon) and Linux                                  |
| Parallel work | A git worktree per coding task                           | Tabs share one working copy per workspace; separate workspaces each on their own branch |
| Source code   | Desktop and mobile apps MIT, hosted services closed      | MIT, described as an experimental research preview                                      |

## What each product is

Imbue describes Sculptor as an experimental research preview and publishes its source under the MIT License. Its README lists prebuilt downloads for Apple Silicon Macs and for Linux on x64 and ARM64.

Unstoppable Code ships desktop installers for macOS and Windows as well as Linux. The desktop and mobile app source is MIT-licensed. Hosted services are closed source.

## Agents and models

Unstoppable Code runs Claude Code and Codex. Use a Claude subscription for Claude Code or a ChatGPT subscription for Codex. You can also buy AI credits for hosted models or run a local model through Ollama.

Sculptor integrates two coding agents, Claude Code and Pi. There’s also a built-in terminal for launching other agents.

## Parallel work: worktrees or shared tabs

In Unstoppable Code, review each task’s diff and open a separate pull request. Separate checkouts keep agents from overwriting each other’s work, but you may still need to resolve a merge conflict if their patches touch the same lines. For more on worktrees, see our [comparison of git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026).

In Sculptor, add an agent tab with the plus button below the chat. Both tabs share the checkout, so edits can conflict. To keep changes apart, give each agent a separate workspace on its own branch.

## Where it runs and privacy

Sculptor’s security guide describes a local setup and advises against exposing the backend port. Its docs also describe an experimental custom backend command for setups such as Docker or SSH.

In the Unstoppable Code desktop app, agents run on your computer. When you use a cloud model, the app sends prompts and relevant context to the model provider.

See our guide to [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams).

## Review, PRs and automation

In Sculptor, open the Files panel to see what changed. The **Commit** button asks the agent to write a message and commit on the workspace branch, and **Create PR** uses the GitHub CLI to push the branch and open a pull request.

In Unstoppable Code, open the diff and leave comments for the agent on individual lines. When you’re ready, **Create PR** opens a pull request after committing and pushing the changes. A bundled Code Review (Multi-Provider) workflow reviews with Claude and GPT models and can post findings as PR comments.

Sculptor’s experimental **CI Babysitter** watches open GitHub pull requests and starts an agent when it sees a failed check or a merge conflict. The agent can try a fix or rebase within a retry limit.

In Unstoppable Code, set up a **Hook** in project settings to react to events such as a failed check or a new review comment. A hook can start an on-demand workflow, which runs saved steps as one job. See our [automate recurring agent work post](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows).

## Frequently Asked Questions

**What is the difference between Unstoppable Code and Sculptor?** Unstoppable Code is a shipped desktop app for Mac and Windows as well as Linux, with a git worktree per coding task. Sculptor is Imbue's open source research preview with downloads for Apple Silicon Macs and Linux. Agents inside one workspace share a working copy.

**Is Sculptor open source?** Yes, under MIT. Unstoppable Code's desktop and mobile apps are too.

**Which desktop builds does Sculptor list?** Its README lists Apple Silicon Macs and two Linux builds (x64 and ARM64).

**What models does Sculptor support?** The Claude picker lists Opus and Sonnet alongside Fable and Haiku. Pi lists models from the providers you sign in to.

## Sources

- [Sculptor README](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/README.md), checked December 2, 2026.
- [MIT License for Sculptor](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/LICENSE.md), checked December 2, 2026.
- [Sculptor SECURITY.md](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/SECURITY.md), checked December 2, 2026.
- [Integrated agent wrappers](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/integrated_harnesses.md), checked December 2, 2026.
- [Agents, Sculptor docs](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/agents.md), checked December 2, 2026.
- [Chat and model picker](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/chat.md), checked December 2, 2026.
- [Changes panel](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/changes.md), checked December 2, 2026.
- [Pull requests](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/pull_requests.md), checked December 2, 2026.
- [CI Babysitter](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/ci_babysitter.md), checked December 2, 2026.
- [Container backend (experimental)](https://github.com/imbue-ai/sculptor/blob/15e5d27a6c444cffc0aa23c281e85787fc3f8419/docs/help/experimental/container_backend.md), checked December 2, 2026.
- [Unstoppable Code homepage](https://unstoppable.ai), checked December 3, 2026.
- [Unstoppable Code desktop release](https://github.com/unstoppableweb/unstoppable-code/releases), checked December 3, 2026.
