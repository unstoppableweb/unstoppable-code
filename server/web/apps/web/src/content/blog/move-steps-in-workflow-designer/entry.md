---
title: 'Move steps in Workflow Designer'
seoTitle: 'Move steps in Workflow Designer | Unstoppable Code'
description: 'Move steps in Workflow Designer on desktop. Put a test run before the report that uses its results and see where the controls stop at a job boundary.'
date: 2026-12-29
author: hassan-ali
tags: [ai-agents, developer-tools]
keywords: ['workflow designer', 'reorder workflow steps', 'AI agent workflows']
heroImage: /blog/move-steps-in-workflow-designer/cover.webp
draft: false
---

**In Unstoppable Code on desktop, open an editable workflow in Designer and use a step's menu to move it up or down within its job.** A workflow is a set of instructions you can run again. A job groups steps that run in order.

## Short Answer

| What you want to do             | Where to look                  |
| ------------------------------- | ------------------------------ |
| Put a step one place earlier    | Choose **Move up** on its card |
| Put a step one place later      | Choose **Move down**           |
| Check how separate jobs connect | Switch to **Map**              |

## Put the tests before the report

Say your workflow asks an agent to write a report from a file of test results. You've just added a step to run the tests and write that file. Look at the order of the two cards. If the report comes first, what file will the agent read?

There might still be a file from yesterday. If the agent writes a report from stale results, you'll need another run to get the right report.

To use today's results, put the step that writes the file ahead of the one that reads it.

![In the original order the report comes before the tests](/blog/move-steps-in-workflow-designer/before.webp)

Open **Workflows** and find your saved workflow in **Library**. [This guide to the workflow library](/blog/categories/ai-agents/article/how-i-keep-automations-and-pipelines-in-one-place) explains where your saved workflows and past runs live.

Open the workflow for editing and choose **Designer**. Find the numbered card for the test step. Select the card to read its details and check where it writes the results. Then look at the report step. Does it ask for the same file?

## Move one card

If the two steps are in the same job and the tests sit directly below the report, open the menu beside the test card and choose **Move up**. Once is enough.

![The test step moves up one place within the job](/blog/move-steps-in-workflow-designer/move.webp)

Read the cards from the top again. The test step should now come first, followed by the report. Check the file names before you save.

Moving a card only changes the order. If the tests write to `results.txt` and the agent's instructions say to read `summary.txt`, the report still points to the wrong file. Correct the instructions if needed and save the workflow.

## Where the move options stop

The first step in a job has nowhere to move up. The last one has nowhere to move down. A job with a single step has neither option, even if you can see another card right below it.

![Two single-step jobs have separate boundaries](/blog/move-steps-in-workflow-designer/jobs.webp)

Switch to **Map** to see which jobs depend on each other. Two jobs can run at the same time, so check the connection between them before assuming that one waits for the other.

Changing the dependency between separate jobs takes a different edit. The card menu keeps each step in its original job.

## Frequently Asked Questions

**Do I need to edit YAML to move a step?** No. YAML is the text format for the workflow definition. You can make this change in Designer and switch to YAML in the editor to read the definition.

**Why can I see the cards but can't move them?** Designer also displays workflows in a read-only view. Open an editable workflow and look for a step with another step in the same job.

**Do I need to run the workflow to check the new order?** No. Read the cards in Designer before starting another run.

## Sources

Background on the workflow text format, read December 29, 2026.

- [YAML language overview](https://yaml.org/)
- [YAML specification](https://yaml.org/spec/1.2.2/)
- [How YAML represents ordered lists](https://yaml.org/spec/1.2.2/#21-collections)
