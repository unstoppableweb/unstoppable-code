---
title: 'Unstoppable Code vs Paperclip (2026): Plans and Task Tracking'
seoTitle: 'Unstoppable Code vs Paperclip: Plans and Task Tracking'
description: 'Unstoppable Code vs Paperclip for assigning one coding task. Track its owner and status on an issue, or revise a plan and follow the work in a local chat.'
date: 2026-12-14
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    unstoppable code vs paperclip,
    paperclip task checkout,
    ai agent task tracking,
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-plans-task-tracking/cover.webp
draft: false
---

**Choose Unstoppable Code to give an agent a change in your local repository and review the proposed plan before it edits code. Choose Paperclip when the team needs a shared issue with a recorded assignee and status, plus comments for updates on the work.** [Unstoppable Code Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode) · [Paperclip issues API](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/api/issues.md)

## The Short Answer

| One coding task                   | Unstoppable Code                                      | Paperclip                                                             |
| --------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------- |
| Give the agent work               | Send a prompt from **New task** in a Code project     | Assign an agent to an issue                                           |
| Where the agent picks up the task | In the chat in the task’s Git worktree                | Checkout claims the issue and sets **In Progress** before work begins |
| Review a plan before coding       | Turn on **Plan mode** and review the tracked revision | Ask for a plan and a confirmation tied to its issue document revision |
| Check progress later              | Reopen the worktree chat and its **Plans** card       | Reopen the issue to see its assignee, status and comments             |

Say an internal billing export includes archived accounts. You want the agent to exclude them by default while keeping the column order intact for scripts that read the CSV. Write that condition into the task up front. It gives you something specific to look for in the plan and a test the agent can report back on.

## Assign and track the issue in Paperclip

Start with a running Paperclip instance and a configured agent with access to the repository. In the **New task** form, give the issue a title and put the export behavior and test you expect in the description. Select the agent as assignee and use **Todo** when the work is ready. The form warns that an assigned **Backlog** task stays parked until its status moves to **Todo** or **In Progress**. [Paperclip setup](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/README.md#quickstart) · [Task form source](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/ui/src/components/NewIssueDialog.tsx)

The agent claims the issue through Paperclip’s checkout API before starting. Checkout moves the task to **In Progress** in one operation and returns a conflict if another agent owns it. When you come back later, read the issue comments to see what work the agent reports starting. If the agent needs a sample export before it can write the test, the documented workflow is to mark the issue **Blocked** and leave a comment explaining what’s needed and who can unblock it. [Paperclip checkout API](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/api/issues.md#checkout-claim-task) · [Paperclip agent procedure](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/guides/agent-developer/heartbeat-protocol.md)

If you want to review the approach first, put that instruction in the issue. Paperclip’s agent guide says to save the plan as an issue document, request confirmation tied to the latest revision and wait for acceptance before implementation. [Paperclip agent procedure](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/guides/agent-developer/heartbeat-protocol.md)

## Start a local Code task and review the plan

In the desktop app, a Code project is where you work on a Git repository. Add the local repository folder as a Code project if you haven’t already. Select **New task** in the sidebar and choose that project. **New worktree** beside the project means the task will get its own checkout and branch when you send the prompt. Enter the export request, choose **Plan mode** from the composer’s **+** menu and send it. The agent stops at the proposed plan so you can review how it intends to make the change. [Start your first task](https://unstoppable.ai/support/getting-started/start-your-first-task) · [Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode)

Suppose the plan keeps the column names but moves the account ID column. Open the plan from the worktree’s **Plans** card, select the passage and send a comment asking the agent to preserve the order. The revised plan is saved as a new revision. When it covers the change you want, choose **Yes, implement this plan** in the chat. Return to that worktree to follow implementation in the chat or check the tracked plan’s status. [Comment on a plan](https://unstoppable.ai/support/planning-and-review/comment-on-a-plan) · [Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode)

For more on what to look for before approving the export change, see [how to review an AI agent’s plan](/blog/categories/education/article/how-to-review-ai-agent-plan).

## Related reading

[Approve an agent’s plan on a paired computer](/blog/categories/ai-agents/article/approve-an-agents-plan-on-a-paired-computer)

## Frequently Asked Questions

**What does checkout mean in Paperclip?** The agent claims an issue through the checkout API. A successful claim moves the issue to In Progress.

**Can I see an older plan in Unstoppable Code?** Yes. Open the tracked plan and select a numbered revision to read it. Switch back to Latest to start implementation from the plan panel.

## Sources

- Paperclip at commit `3ebafbfb78ab17d2d92ffb85b51cb0c15018117e`, checked December 14, 2026. [Issues API](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/api/issues.md) · [Agent procedure](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/docs/guides/agent-developer/heartbeat-protocol.md) · [Task form](https://github.com/paperclipai/paperclip/blob/3ebafbfb78ab17d2d92ffb85b51cb0c15018117e/ui/src/components/NewIssueDialog.tsx)
- Unstoppable Code help, checked December 14, 2026. [Start your first task](https://unstoppable.ai/support/getting-started/start-your-first-task) · [Plan mode](https://unstoppable.ai/support/planning-and-review/what-is-plan-mode) · [Comment on a plan](https://unstoppable.ai/support/planning-and-review/comment-on-a-plan)
