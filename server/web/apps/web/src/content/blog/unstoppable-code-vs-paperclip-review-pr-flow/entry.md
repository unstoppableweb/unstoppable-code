---
title: 'Unstoppable Code vs Paperclip (2026): Reviewing Agent Changes and Approvals'
seoTitle: 'Unstoppable Code vs Paperclip (2026): Review Flow'
description: 'Compare how Unstoppable Code and Paperclip review an agent’s changes, gate approvals and open pull requests.'
date: 2026-12-09
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs paperclip',
    'ai agent approvals',
    'ai code review workflow',
    'create pr unstoppable code',
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-review-pr-flow/cover.webp
draft: false
---

**Pick Unstoppable Code for a diff-and-chat review loop that ends with a GitHub pull request. Pick Paperclip when a team needs board approval workflows with per-action connection gateways around what agents do.** See the [Unstoppable Code review docs](https://unstoppable.ai/support/planning-and-review/review-code-with-multiple-models) and the [Paperclip README governance section](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#the-systems).

## The Short Answer

| What you want              | Unstoppable Code                                                                                                                                                                                                                                                         | Paperclip                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review an agent's patch    | Open the diff from **Changed files**, queue line comments, submit them to the worktree chat, then run **Create PR** to open a GitHub pull request. Optionally run the bundled **Code Review (Multi-Provider)** workflow with Claude and GPT and post findings on the PR. | Review proposed work inside board approval workflows with configurable review and approval stages, with pause, resume and terminate controls on the agent.                                                           |
| Gate what the agent can do | Plan mode lets you approve a plan before implementation. Per-task worktrees isolate changes by task.                                                                                                                                                                     | Execution policies with configurable review stages, a connection gateway where each action is **Allowed**, **Ask first** or **Off**, budget hard-stops with warning thresholds, and revisioned config with rollback. |

## How Unstoppable Code reviews an agent's changes

Unstoppable Code is a desktop app for macOS, Windows or Linux. In a Code project, every new task opens its own git worktree: a separate checkout of the repository on its own branch. Several agents can work at the same time and each only edits its own copy.

The review loop lives in that worktree. Open **Changed files** in the Activity panel and click a file to see the diff. Select the rewritten lines, write a comment, then queue another on a different file. Submit the queue together to the worktree chat. The agent reads the comments next to the diff context and returns a revision. The [Changed files guide](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) walks through queuing and submitting those comments.

For a second model's take, run the bundled **Code Review (Multi-Provider)** workflow. It reviews the same changes with both Claude and GPT and, when the worktree has an open PR, can post findings as a PR comment that names the reviewed commit and flags a mismatch with the PR head or any uncommitted changes picked up during review. The [multiple-model review guide](https://unstoppable.ai/support/planning-and-review/review-code-with-multiple-models) covers both behaviors.

When the patch looks right, select **Create PR**. The app commits and pushes as needed, then opens the GitHub pull request. If something comes in later, a **Hook** can react to pull request events such as failing checks or new review comments and nudge the agent to address them. See [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) for the end-to-end flow.

## How Paperclip governs what agents do

Paperclip is self-hosted by default. Its center of gravity is not the diff view. It is the approvals system around the agent.

When a team configures a board approval workflow, execution policies determine which review and approval stages apply. Pause and resume controls on the agent sit on top, with a separate terminate action. For outside actions covered by the gateway, Paperclip ships a **connection gateway**: each action is set to **Allowed**, **Ask first** or **Off**, so a team can require a person to approve specific calls.

Budget hard-stops with warning thresholds cap spend on agent API tokens. Spend passes through to the team's own provider keys, and Paperclip tracks and caps it without a markup. Config changes are revisioned with rollback support, so a policy change that goes wrong can be reverted. All of the above is listed in the [README governance section](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#the-systems) and the [features table](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#features).

Paperclip also tracks document comments anchored to specific passages with revision history, which fits a workflow where a plan or spec is reviewed on the way to execution rather than a code diff at the end.

## Frequently Asked Questions

**Can Unstoppable Code post a review on an existing PR?** Yes. The bundled Code Review (Multi-Provider) workflow uses Claude and GPT to review the same changes, and when the worktree has an open PR it can post the findings there with the reviewed commit named.

**Does Paperclip require an account to use?** No. Local runs need no Paperclip account and ship as a single Node.js process with embedded Postgres, per the README quickstart.

**Can Paperclip limit what an agent is allowed to call?** Yes. The connection gateway sets each action to Allowed, Ask first or Off, for actions covered by the gateway. A team can configure review and approval stages separately.

## Sources

- [Unstoppable Code guide to Changed files](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files)
- [Unstoppable Code guide to multiple-model review](https://unstoppable.ai/support/planning-and-review/review-code-with-multiple-models)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)
- [Paperclip README governance and systems](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#the-systems)
- [Features table in the Paperclip README](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#features)
- [Quickstart and parallel work in the Paperclip README](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/README.md#quickstart)
