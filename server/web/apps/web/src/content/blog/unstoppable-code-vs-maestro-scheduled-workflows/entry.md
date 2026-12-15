---
title: 'Unstoppable Code vs Maestro (2026): Scheduled repository checks'
seoTitle: 'Unstoppable Code vs Maestro: Scheduled workflows'
description: 'Unstoppable Code vs Maestro for scheduled repo checks. Save a weekday check in Workflows or run a Maestro playbook from cron.'
date: 2026-12-14
updated: 2026-12-14
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs maestro',
    'maestro scheduled playbook',
    'scheduled repository checks',
  ]
heroImage: /blog/unstoppable-code-vs-maestro-scheduled-workflows/cover.webp
draft: false
---

**Unstoppable Code lets you schedule a repository check and review runs from Workflows. Maestro lets an external scheduler rerun a saved Markdown playbook through its CLI.** [Unstoppable Code Workflows help](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works#automate-with-workflows) · [Maestro cron example](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/cli.md#scheduling-with-cron)

Say your team wants a short report on the unit tests every weekday morning. Run the same test command each time and have the agent report the exit status and the first failing test it can identify. Ask it to include the checked-out commit and leave the code alone. The commit matters when someone tries to reproduce Tuesday's failure on Wednesday.

## The Short Answer

| Question                     | Unstoppable Code                         | Maestro with external cron                        |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------- |
| What do you save?            | A prompt targeted at the Code project    | A playbook with a Markdown checklist for the repo |
| Where do you set the time?   | The Scheduled workflow's Trigger section | Cron on the machine invoking the CLI              |
| How do you try it early?     | Select **Run now**                       | Invoke the same playbook command manually         |
| Where do you look afterward? | The new chat and the **Runs** tab        | The CLI output captured by your cron job          |

## Rerun a Maestro playbook from cron

Prepare a Markdown document with an unchecked task for the test and report. Set up the agent for the repository, then select the document in the Auto Run configuration dialog and use **Save as Playbook**. Turn on **Reset on Completion** for the document you plan to rerun. The headless runner can uncheck tasks after completion so the next invocation has work to do. [Maestro Auto Run and playbooks](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/autorun-playbooks.md) · [Maestro CLI reset implementation](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/src/cli/services/batch-processor.ts#L924-L947)

Find the saved ID with `maestro-cli list playbooks` and run `maestro-cli playbook <playbook-id>` by hand. Then try the same invocation again. The second test tells you whether tomorrow's run will still have a task to pick up. Maestro's CLI requires Node.js, so check that the scheduled job can find the CLI. Test with the account that will run the job so you catch missing repository access or agent credentials before the first morning. [Maestro CLI setup and playbook commands](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/cli.md#running-playbooks)

Put that invocation in cron with `0 8 * * 1-5` for weekday mornings at 8 in the scheduler's time zone. Use the actual CLI path for your host. Maestro's example adds `--json` and redirects output to a log. Use a path the scheduled account can write to, then check the first automatic run there. [Maestro cron example](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/cli.md#scheduling-with-cron)

## Save the check as an Unstoppable Code Scheduled workflow

Open **Schedule** in **Workflows**. Under **New workflow**, choose **On a schedule**. In **Definition**, set the target to **Project** and pick the Code project for the repo. Choose **Chat** as the type. Choose **New chat each run** and save the test instructions as the prompt. Each morning gets its own report, which gives whoever picks up the failure a place to ask a follow-up. [Unstoppable Code Workflows help](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works#automate-with-workflows) · [Repeated chat setup](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

In **Trigger**, choose **Scheduled**. Enter the cron expression or use **Generate cron expression** with “every weekday at 8 a.m.” Check **Next trigger** before saving. Use **Run now** to check the report against the repo you meant to test. Look for the run in **Runs** and keep the desktop app open for this local schedule. [Scheduled workflow controls](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work)

## Which one should you pick?

Choose Unstoppable Code if the person reading the test report also owns the schedule and already opens the repo in the desktop app. They can change the time and check the next run from Workflows, then ask about a failure in the resulting chat. [Unstoppable Code Workflows help](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works#automate-with-workflows)

Choose Maestro with cron if you already have a host and a scheduler for repo jobs. The saved playbook gives the agent its checklist, while the cron entry lets you keep the start time and log destination with the rest of those jobs. [Maestro cron example](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/cli.md#scheduling-with-cron)

## Frequently Asked Questions

**Can Maestro schedule prompts through Cue?** Yes. Cue is Maestro's built-in automation feature for triggering agent prompts. Use time.scheduled to set the clock times and days for a recurring prompt. The cron route here invokes a saved playbook by ID.

**Can Unstoppable Code schedule a saved workflow as well as a chat?** Yes. A Scheduled workflow can start an On demand workflow, so you can save a series of steps as one job if your check grows beyond a single prompt.

## Related reading

- [Automate recurring agent work with workflows](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)
- [AI workflow automation and where people fit](/blog/categories/education/article/ai-workflow-automation)

## Sources

- [Maestro CLI guide](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/cli.md), [Auto Run and playbooks](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/autorun-playbooks.md) and [Cue examples](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/maestro-cue-examples.md) (official repository revision checked December 14, 2026)
- [How Unstoppable Code works](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) and [Schedule recurring tasks in Work](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) (official help checked December 14, 2026)

- [Maestro Cue examples](https://github.com/RunMaestro/Maestro/blob/3d96857d0b10742ebcdef05a50b5c1b5788f7352/docs/maestro-cue-examples.md#scheduled-automation)
