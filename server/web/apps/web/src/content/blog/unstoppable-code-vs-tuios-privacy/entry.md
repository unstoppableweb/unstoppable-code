---
title: 'Unstoppable Code vs TUIOS (2026): How to Keep a Failing Test Out of a Recording'
seoTitle: 'Unstoppable Code vs TUIOS: What Gets Recorded?'
description: 'Unstoppable Code vs TUIOS for keeping a failed test run private. Choose which agent transcripts upload or record a clean terminal rerun without old output.'
date: 2026-12-29
updated: 2026-12-29
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs tuios',
    'terminal recording privacy',
    'agent transcript uploads',
    'tuios pane recording',
  ]
heroImage: /blog/unstoppable-code-vs-tuios-privacy/cover.webp
draft: false
---

**Choose Unstoppable Code to [control who receives agent transcripts](https://unstoppable.ai/support/privacy-and-security/choose-what-activity-you-share), including test output an agent reads. Choose TUIOS to [record a terminal rerun](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/PANE_RECORDING.md) in a fresh pane and inspect the file before sharing it.**

## The Short Answer

| What gets recorded?                  | Unstoppable Code                                                                                                                                   | TUIOS                                                                                                                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What can include the failure?        | The [local chat history and activity logs](https://unstoppable.ai/support/privacy-and-security/where-your-data-goes) if the agent reads the output | The [starting screen, up to 500 rows of history and subsequent output](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/PANE_RECORDING.md) in a pane recording |
| What do you control?                 | [Whether transcripts upload and who sees them](https://unstoppable.ai/support/privacy-and-security/choose-what-activity-you-share)                 | [Which pane to record and when to start and stop](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/PANE_RECORDING.md)                                          |
| What should you do before the rerun? | Start a fresh chat if you plan to share it                                                                                                         | Open a fresh pane so the failure stays out of its history                                                                                                                                               |

## The test failed before you started recording

Suppose you ran `go test ./...` while debugging a change. A test failed and printed more diagnostic detail than you want in a pull request. Now that the patch is ready, a reviewer wants to see the same test pass without getting a copy of the earlier diagnostic output.

The failure has scrolled offscreen.

In TUIOS, that earlier output can still appear at the very beginning of the replay. In Unstoppable Code, the first question is whether the agent read the failure in the chat you intend to share.

## Keep the debugging chat private in Unstoppable Code

Open **Settings** beside your name. Under **System**, select **Privacy**. Scroll to **Share activity** and choose **Custom** to see the [individual sharing settings](https://unstoppable.ai/support/privacy-and-security/choose-what-activity-you-share).

Check **Transcripts** first. Every activity type starts **Off**, though enabling activity sync during setup can set them all to **Organization**. Before you run a test that might print personal information, check whether the organization you’ve selected requires transcript sharing even if you usually leave it off.

If you want the debugging transcript to stay on your computer, set **Transcripts** to **Off** before the agent reads the failure. Check **Session summaries** separately. A recap can describe what went wrong.

Already ran the test? Timing matters. Switching sharing off stops new uploads. [Previously uploaded activity stays in the account](https://unstoppable.ai/support/privacy-and-security/choose-what-activity-you-share).

For the reviewer, start a fresh chat and ask the agent to run `go test ./...` against the fix. Read the chat before choosing **Share session**. That action [uploads the chat and its code changes](https://unstoppable.ai/support/privacy-and-security/where-your-data-goes) even with activity sharing off.

An agent's [request to its model provider](https://unstoppable.ai/support/privacy-and-security/where-your-data-goes) can include command output it read. If the failure needs to stay out of that request too, keep the diagnostic output out of the agent's context.

## Give the TUIOS replay a clean opening screen

Leave the failed run where it is. Press [`Ctrl+B c` to create a pane](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/README.md). Check that you're in the right working directory.

With the fresh pane focused, follow the [pane recording workflow](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/PANE_RECORDING.md).

1. Run `tuios record-pane start -o build.cast`. Look for `rec` beside the pane.
2. Run `go test ./...`. Wait for the result.
3. With that pane still focused, run `tuios record-pane stop`.
4. Play `asciinema play build.cast`. Inspect the file before sending it.

Don't just close the terminal. The daemon keeps recording after you detach. If the rerun fails again, stop recording and keep that file private. Use another fresh pane and filename for the next attempt.

## Which one should you pick?

If your reviewer needs to understand how the agent arrived at a fix, share an Unstoppable Code chat whose full contents you're comfortable showing them. If they only need to see the command finish, a TUIOS pane recording lets you hand over that specific rerun.

## Frequently Asked Questions

**Does Just me keep my transcript on my computer?** Just me uploads it to your account even though you’re the only one who can see it there. For that upload to work, set Usage metadata, which includes token counts and the project name, to Just me as well.

**Does a TUIOS recording capture what I type?** Pane recordings exclude raw keystrokes, though echoed text appears in the output. Workflow tapes capture typed text and terminal keystrokes for replay.

**Should I disable saved scrollback before recording?** Disabling scrollback persistence changes what the daemon saves across restarts. For a clean recording today, start in a fresh pane.

## Related reading

- [Choose what usage data Unstoppable sends](/blog/categories/developer-tools/article/choose-what-usage-data-unstoppable-sends)
- [Best AI Developer Tools for Privacy-Conscious Engineering Teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)

## Sources

TUIOS sources checked December 29, 2026.

- [Pane recording guide](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/PANE_RECORDING.md)
- [README and pane shortcuts](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/README.md)
- [Tape recording guide](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/TAPE_RECORDING.md)
- [Sessions and scrollback](https://github.com/Gaurav-Gosain/tuios/blob/56d48616c162571e3c6b1cfb363e722e99e69bfe/docs/SESSIONS.md)
