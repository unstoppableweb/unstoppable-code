---
title: 'Follow a workflow run from your browser'
seoTitle: 'See a workflow run in your browser from a paired computer'
description: "Open a paired computer's chat in your browser and watch its workflow card tick through phases and agents. New in Unstoppable Code 1.29.0."
date: 2026-12-08
author: nick-shatilo
tags: [ai-agents, developer-tools]
keywords:
  - follow workflow run from browser
  - watch ai agent workflow remotely
  - paired computer workflow card
  - unstoppable code remote control workflow
heroImage: /blog/follow-a-workflow-run-from-your-browser/cover.webp
draft: false
---

Suppose a workflow is running on your work computer and you've stepped away. Unstoppable Code pairs computers on the same account through a feature called Remote Control. One thing it lets you do: open a paired computer's chat in a web browser. Until this release, a workflow step in that chat was a plain tool row with no detail about the run. In Unstoppable Code 1.29.0 the step is a card. The Workflow name and a short summary sit at the top, next to a done-out-of-total count. Underneath are the phases with their agents. It ticks every couple of seconds.

## How do I see the workflow card in my browser?

The computer running the workflow needs to be on 1.29.0, and you need to open its chat in a browser signed in to the same account. Pick the chat that launched the workflow and find the workflow step. On 1.29.0 that step is a header row. Across the top sit the **Workflow** label, the workflow's name and a count like **2/5**. A short summary of what the workflow does sits under the name.

Choose the header row to open the card. You'll see the aggregate counts, then each phase with its agents under it. An agent row shows its prompt preview and its usage line. Once the agent is done, its result preview appears under that.

![The header row and the expanded phases and agents.](/blog/follow-a-workflow-run-from-your-browser/card.webp)

## What does the browser read from the computer?

The browser identifies the run by the chat's ids and by a run id the workflow writes down when it starts, and the id only ever travels back to the computer that launched the run so nothing else crosses the session. That is the whole call. The card checks for an update every two seconds while the run is working, then stops once the status is terminal.

Images in a result stay as their alt text in the browser. If the run's result references an image at a path on the computer, you'll see the description rather than the picture itself. To view the image, open the chat on the computer that ran the workflow.

## What if the other computer is on an older version?

| What you see in Remote Control           | Why                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| The plain tool row, as before            | The computer running the chat is on a release older than 1.29.0, so it doesn't serve the new read.           |
| **Launching workflow…** in an empty card | The workflow hasn't written down its run id yet. The card fills once it does.                                |
| The row that says the launch failed      | The call ended with no run id, so the step keeps the row that shows what went wrong.                         |
| An agent row with no transcript          | The browser card shows the prompt and result preview; open the agent on the desktop for the full transcript. |

## Where are the agent transcripts?

The card omits full transcripts. An agent row shows its prompt and its result preview. For the full transcript, open the agent on the computer. That isn't new.

Related reading on the site: [how workflows fit together in the desktop app](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows) and [how to approve an agent's plan on a paired computer](/blog/categories/ai-agents/article/approve-an-agents-plan-on-a-paired-computer).
