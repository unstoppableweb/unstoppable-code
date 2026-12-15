---
title: 'Unstoppable Code vs T3 Code: Permissions and Approval Behavior'
seoTitle: 'Unstoppable Code vs T3 Code: Permissions (2026)'
description: 'Compare Unstoppable Code Plan mode against T3 Code thread permission modes, plus how each tool reviews changes and opens pull requests.'
date: 2026-12-11
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs t3 code',
    't3 code permission modes',
    'ai coding agent permissions',
    'plan mode approval',
  ]
heroImage: /blog/unstoppable-code-vs-t3-code-permissions/cover.webp
draft: false
---

**Pick Unstoppable Code if you want the agent to draft a plan, let you comment on specific passages, and wait for your approval before implementation. Pick T3 Code if you want a thread-level permission mode that governs approvals for the whole thread, with behavior that follows the provider you selected.** ([Unstoppable Code Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode), [T3 Code permission modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md))

## The short answer

| Approval model                | Unstoppable Code                                                                                | T3 Code                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Scope of the approval control | Plan mode applies to the current task. Plan mode is turned on from the composer for that chat.  | The whole thread. A permission mode is set at the thread level. |
| What the control changes      | In Plan mode, you can comment on the plan, then approve implementation or run it as a workflow. | When the agent asks you to approve an action.                   |

## How Unstoppable Code handles the approval

Open a chat in a Code project and turn on Plan mode from the composer. The agent drafts a plan for you to review before implementation. You can read the plan, select a passage, then leave a comment that goes back to the agent. The agent can revise the plan in response to your comments. After reviewing the plan, you can approve implementation or run the plan as a workflow. ([what-is-plan-mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode))

## How T3 Code handles the approval

Set the permission mode on the thread. In Auto mode, Codex uses automatic review for approval requests. OpenCode asks you to approve those requests. ([T3 Code permission modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md))

Labs workflows can chain agent steps and include triggers and approvals. ([workflows.md](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/workflows.md))

## Reviewing changes and opening pull requests

In Unstoppable Code, open the diff view, add line comments, then send them to the agent. Create PR commits and pushes changes as needed, then opens a pull request on GitHub. ([How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works))

In T3 Code, built-in diffs cover the turn's changes and branch comparisons. Thread Git actions can commit a change and open a PR. The PR view supports review and merge where the source-control integration supports them. ([source-control.md](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/source-control.md))

## Frequently asked questions

**How do I turn on Plan mode in Unstoppable Code?**

Turn on Plan mode from the composer to review a task’s plan before implementation.

**Where do I set a permission mode in T3 Code?**

Set it on the thread. Approval behavior varies by provider.

**Can either tool run an approval step without a person at the keyboard?**

Codex Auto can approve routine actions and ask about riskier ones. OpenCode falls back to asking. [T3 permission modes](https://t3.codes/docs/permission-modes) In T3 Code, Labs workflows can include approval steps.

## Sources

- [Unstoppable Code: What is Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode), 2026-12-11.
- [T3 Code permission modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md), 2026-12-11.
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), 2026-12-11.
- [T3 Code workflows](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/workflows.md), 2026-12-11.
- [Source control in T3 Code](https://github.com/pingdotgg/t3code/blob/875b1eff54d1a4af0b972639e110c19ce2bde12e/docs/user/source-control.md), 2026-12-11.
