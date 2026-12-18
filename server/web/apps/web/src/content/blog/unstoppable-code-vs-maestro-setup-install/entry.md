---
title: 'Unstoppable Code vs Maestro (2026) for Onboarding a Developer'
seoTitle: 'Unstoppable Code vs Maestro for Developer Onboarding'
description: 'Unstoppable Code vs Maestro for onboarding a developer. See when to generate a project playbook and when to start by tracing a checkout form.'
date: 2026-12-16
updated: 2026-12-16
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs maestro',
    'developer onboarding',
    'maestro guided setup',
    'how to understand an unfamiliar repository',
  ]
heroImage: /blog/unstoppable-code-vs-maestro-setup-install/cover.webp
draft: false
---

**Pick Maestro if you want [Guided Setup](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md) to help a developer explore an existing project and generate a checklist of suggested tasks called a playbook. Pick Unstoppable Code if you already have a [first task](https://unstoppable.ai/support/getting-started/start-your-first-task) in mind, like tracing what happens to a delivery note when someone submits the checkout form.**

## The Short Answer

| Onboarding step            | Maestro                                                                                                                                                                           | Unstoppable Code                                                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Set up the desktop app     | Install and sign in to a [supported coding agent](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/installation.md) separately.           | Set up Git if prompted and select [Connect](https://unstoppable.ai/support/getting-started/install-the-app) for Claude or Codex during onboarding.                                       |
| Open the project           | Choose [New Agent and Guided Setup](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md), then select the project folder. | Select [Add project](https://unstoppable.ai/support/getting-started/start-your-first-project) and clone the repository (copy the project to your computer) or choose an existing folder. |
| Decide what to investigate | Review the generated [Auto Run checklist](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/autorun-playbooks.md).                         | Select [New task](https://unstoppable.ai/support/getting-started/start-your-first-task) and describe the part of checkout you want explained.                                            |

## Where did the delivery note go?

Say a customer types “Leave at reception” in the delivery instructions field at checkout. It shows up on the order confirmation page. The packing slip comes out without it.

A developer starts Monday. I’d give them the bug report and ask them to investigate before changing any code.

Where does the confirmation page get the note? It could read the saved order or simply show what the customer typed.

If the saved order includes the delivery note, I’d invite someone who knows how we print packing slips to show us where the printer gets the delivery note.

## How to get started with Maestro Guided Setup

Once the developer has a coding agent like Codex [installed and signed in](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/installation.md), have them open Maestro and select **New Agent**. Choose **Guided Setup**. Select the coding tool and the local project folder.

![Maestro New Agent dialog offering Manual Setup and Guided Setup](/blog/unstoppable-code-vs-maestro-setup-install/maestro.webp)

For an existing project, Guided Setup includes a [discovery step](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md). I’d bring up the missing delivery note here.

Suppose the developer finds two checkout forms. One’s for guests and the other lets returning customers pick a saved address. I’d ask whoever took the report one question. Was the customer signed in?

For a guest order, ask Maestro to focus the playbook on guest checkout and leave the saved address book alone.

Maestro saves the [generated documents](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md) under `.maestro/playbooks/Initiation/`. I’d go through the checklist with the developer and take out any proposed fixes for now. To run the investigation, select the checklist in [Auto Run](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/autorun-playbooks.md) and click **Run**. Review the instructions and click **Go**.

## How to give a developer their first task in Unstoppable Code

If the ticket already says guest checkout, I’d send the developer the repository URL along with it.

Select **Add project** and **Clone repository**. Paste the address under **Repository URL**. Check where the copy will go and select [Clone and add](https://unstoppable.ai/support/getting-started/start-your-first-project).

![Unstoppable Code Add project dialog with Existing folder between Clone repository and Create new](/blog/unstoppable-code-vs-maestro-setup-install/add.webp)

Open **New task** and choose the project above the message box. [New worktree](https://unstoppable.ai/support/getting-started/start-your-first-task) gives the task a separate copy of the project with its own branch, so Git tracks changes there separately.

I’d ask the agent to trace the delivery instructions field from the guest checkout form through the request that creates the order. Have it include the file paths and the field name on each side of the request. Ask it to leave the code alone.

Then have the developer open those files. Suppose the form calls the field `deliveryNote` and the code that receives the order expects `delivery_note`. Where does the conversion happen?

They can ask a [follow-up in the same chat](https://unstoppable.ai/support/getting-started/start-your-first-task) to find the function that builds the request. Ask them to compare the note in the outgoing request with the value stored on the order.

## Which one should you pick?

If we know the note appeared at checkout but we don’t know which form the customer used, I’d use Maestro’s [guided discovery](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md) to plan which checkout forms to investigate.

With guest checkout confirmed, I’d [start a task](https://unstoppable.ai/support/getting-started/start-your-first-task) in Unstoppable Code. During our walkthrough I’d ask the developer to show me where the delivery note last appears and which file they’d open next.

## Frequently Asked Questions

**Can I skip playbook generation in Maestro?** Yes. Select Skip that, just create the agent. You can send the checkout question directly in the AI Terminal.

**Do I need to clone the repository again in Unstoppable Code?** No. Select Add project and Existing folder. A folder containing a Git repository becomes a Code project.

## Related reading

- [AI pair programming](/blog/categories/education/article/ai-pair-programming)
- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)

## Sources

Maestro documentation as of December 16, 2026

- [Installation and requirements](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/installation.md)
- [Getting started and Guided Setup](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/getting-started.md)
- [Auto Run and Playbooks](https://github.com/RunMaestro/Maestro/blob/f8e60371f8a9b72b8b28d467bfd655c1b8664578/docs/autorun-playbooks.md)
