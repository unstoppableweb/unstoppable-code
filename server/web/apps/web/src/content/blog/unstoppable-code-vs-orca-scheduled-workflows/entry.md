---
title: 'Unstoppable Code vs Orca: Scheduling a weekday release report'
seoTitle: 'Unstoppable Code vs Orca: Scheduled workflows'
description: 'Compare Orca repository schedules and shell probes with scheduled chats and reusable workflows in Unstoppable Code.'
date: 2026-11-27
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs orca',
    'orca scheduled workflows',
    'scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-orca-scheduled-workflows/cover.webp
draft: false
---

**Orca lets you schedule a repository prompt with a pre-run check. Unstoppable Code lets the schedule start a chat or a saved workflow with several steps.**

A release engineer wants a list of changes every weekday morning. On an ordinary day the job takes a few minutes. On Monday there may be no new commits, and on Tuesday the laptop may still be closed at the scheduled time. Those two mornings tell you more about the right scheduler than a successful run on Wednesday.

## The Short Answer

| Decision                     | Unstoppable Code                                                    | Orca                                                  |
| ---------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------- |
| What starts?                 | A chat or saved workflow                                            | A prompt for a repository                             |
| How do you set the time?     | Schedule editor with a next-trigger preview                         | Desktop or CLI, with timezone and recurrence settings |
| What about an empty morning? | Give the job a check or tell the chat how to handle an empty result | Use a shell probe to decide whether to start          |

## Set up the repository prompt in Orca

Pick the repository first. Write the question the agent should answer there, for example, “List the commits since the last release tag and group them by the part of the application they change.” Try that question on a checkout with a tag you recognize. A schedule can repeat an ambiguous question with remarkable punctuality. [Orca automations reference](https://orca.dev/docs/cli/automations)

Choose a weekday recurrence and specify the timezone the release engineer means by morning. Orca supports cron and recurrence rules as well as common schedules. You can manage automations through its desktop interface or its CLI across hosts. This matters if the checkout on your laptop and the checkout on a build machine have different tags available when the job starts. [Orca automation options](https://orca.dev/docs/cli/automations)

Consider the empty morning. Orca offers a shell probe that can skip a run when its condition fails. For this report, the probe could check whether the current revision differs from the release tag. Test the condition against a tagged revision and against a later commit before attaching it to the schedule. Look at the missed-run grace setting too. Decide how late a delayed morning report can arrive and still help someone. [Orca CLI reference](https://orca.dev/docs/cli/automations)

## Build the scheduled job in Unstoppable Code

Open Workflows, choose Schedule, and create a workflow that runs on a schedule. For a simple report, choose a chat and give it the reporting prompt. The editor lets you pick an existing chat or start a new one each run. A fresh chat makes sense if each report stands alone. An existing chat gives the release engineer one place to ask follow-up questions about yesterday's result. [Schedule a recurring task](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

Check the next trigger. If you use the editor to generate a cron expression from a phrase such as “every weekday at eight,” read the displayed time before saving. Then use Run now. Inspect the result in the project and look at the entry in Runs, where you can return after the first scheduled execution to see what happened.

For a report that needs repeatable inputs, make an On demand workflow with a script that collects the commit list and an agent step that writes the summary. Aim the Scheduled workflow at that saved job. Now the engineer can run the same sequence before an afternoon release without creating another schedule or reconstructing the morning prompt. [How workflows run](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works)

## Which one should you pick?

Orca fits a repository owner who already knows the shell condition that makes a report worth writing. Put that decision in the probe. It also gives someone managing several hosts a CLI for administering the schedules associated with them.

Unstoppable Code fits the release engineer who wants a reusable reporting procedure and occasionally needs to run it by hand. Choose a chat for the first version. Move to a saved sequence when a specific step, such as collecting the release range, needs to behave the same way every time.

## FAQ

**Can a closed app catch up?** The Unstoppable Code scheduling guide says a due run executes once when you reopen the app. Need it on time? Keep the desktop app open. With Orca, review the automation's missed-run grace setting when you configure the host.

**How should I test a schedule before relying on it?** Try a morning with no changes. Decide whether the person reading the report expects silence or an explicit empty result. Then try a known commit and check that the summary includes it exactly once. Specify the expected answers upfront. Save the release tag you used for the trial alongside the example report so a colleague can repeat the test when the reporting prompt changes.

## Sources

- [Orca CLI reference](https://orca.dev/docs/cli/automations), checked November 27, 2026.
- [Schedule a recurring task](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work), checked November 27, 2026.
- [How workflows run](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works), checked November 27, 2026.
