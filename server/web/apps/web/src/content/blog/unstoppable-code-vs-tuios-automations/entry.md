---
title: 'Unstoppable Code vs TUIOS (2026): When Should a Check Run?'
seoTitle: 'Unstoppable Code vs TUIOS (2026): When Should Checks Run?'
description: 'Unstoppable Code vs TUIOS for test checks. Schedule a report for 9 a.m. or run a shell hook when a test command finishes.'
date: 2026-12-21
updated: 2026-12-21
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs tuios',
    'scheduled test report',
    'tuios command completion hook',
    'scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-tuios-automations/cover.webp
draft: false
---

**Choose Unstoppable Code for a recurring test report you want to read at a set time. Choose TUIOS when a command finishing in a terminal pane should kick off a shell script.** [Unstoppable Code scheduling guide](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) · [TUIOS hooks reference](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/HOOKS.md)

## The Short Answer

| What you need                                 | Which trigger fits                  | What starts                                                                                                                                                                                                                        |
| --------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A test report every weekday morning           | Unstoppable Code Scheduled workflow | A chat prompt or a saved workflow at a time you choose. [Scheduling guide](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule)                                                                                  |
| A follow-up as soon as a test command returns | TUIOS `after-command-finished`      | A shell command when the shell reports completion to the TUIOS background process (daemon). [Hook dispatch](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/internal/session/daemon_hooks.go) |

## Schedule a report for when someone will read it

Say a team wants a test report before its first meeting. People run the suite at different times and some mornings there’s no fresh result yet. A 9 a.m. report still has a job on those mornings. It can say when the last result was produced and that a fresh one is missing. That’s worth knowing before anyone reads yesterday’s passing result as today’s.

In Unstoppable Code, open **Workflows**, go to **Schedule**, then choose **New workflow** and **On a schedule**. Pick your project and choose **Chat** if you want an agent to summarize an existing result file. Give it the path and ask it to include the timestamp and say explicitly when the file is missing or stale. If the report should run the test suite itself, you can schedule a saved workflow with a test step instead. Use **Next trigger** to check the time in your computer’s time zone and **Run now** to try the setup before the first scheduled run. [Scheduling guide](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) · [How Workflows work](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works#automate-with-workflows)

Keep the desktop app open and the computer awake for the scheduled start. If you close the app on Friday and reopen it after Monday and Tuesday’s report times, Unstoppable Code starts one catch-up run for the oldest missed time and lists the other as **Missed** under **Runs**. If your prompt reads the latest file, that catch-up run will read whatever is there when it actually runs. [Missed schedule behavior](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule#what-happens-when-a-run-is-missed)

## Run a follow-up when the shell command finishes

Suppose you’re rerunning one test file while you debug a failing assertion. You want a script to record the exit status of the test command each time it finishes, even if you’ve detached from the session. Add the script as an `after-command-finished` hook in the TUIOS configuration’s `[hooks]` table. The daemon receives the completion mark from the pane’s shell and can run the hook with nobody attached. That needs shell integration that sends OSC 133 command marks. [Hooks reference](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/HOOKS.md) · [Shell integration](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/CONFIGURATION.md)

The hook sees completions from ordinary commands too. Have your script look for the test invocation you care about in `TUIOS_COMMAND` before logging anything. Use `TUIOS_EXIT_CODE` for the status, and leave room for an unknown result if the shell sends no status. [Hook setup and diagnostics](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/HOOKS.md) · [Completion fields](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/internal/session/shell_commands.go)

For a first trial, I’d give the script one job. Have it append a line to a local log when that exact test command finishes. Try the test once, then run an unrelated command and look at the log again. You want one entry from the test. That second step matters because a hook can be firing just fine while your filter is accepting more commands than you intended. [TUIOS hook diagnostics](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/HOOKS.md)

## Which one should you pick?

For an intermittent failure, use a TUIOS hook to keep the exit status of every run. Five passes followed by one failure tell you something a single red result can’t. For the morning handoff, use a Scheduled workflow in Unstoppable Code so the team can see how recent that red result is before deciding what to rerun. [Scheduled workflows](https://unstoppable.ai/support/workflows/run-a-workflow-on-a-schedule) · [TUIOS command events](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/protocol.md)

## Frequently Asked Questions

**Can I try the Unstoppable Code report before its scheduled time?** Yes. Select Run now in the schedule editor and inspect the result.

**Does the TUIOS hook require a successful test?** A command completion can carry a nonzero exit status. Your script decides which statuses to act on.

## Related reading

- [Automate recurring agent work with workflows](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)
- [Coding tools for running repository tests](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)

## Sources

- TUIOS, December 21, 2026 snapshot · [Hooks](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/HOOKS.md) · [Shell integration](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/docs/CONFIGURATION.md) · [Daemon hook dispatch](https://github.com/Gaurav-Gosain/tuios/blob/f50da8e6089377a49434c3ffce8ac8963d4348fe/internal/session/daemon_hooks.go)
