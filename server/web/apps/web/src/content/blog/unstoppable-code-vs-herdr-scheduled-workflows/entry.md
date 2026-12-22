---
title: 'Unstoppable Code vs Herdr (2026): When Should a Test Report Start?'
seoTitle: 'Unstoppable Code vs Herdr: Test Report Timing (2026)'
description: 'Unstoppable Code vs Herdr for test reports. Catch an agent waiting for approval or schedule a weekday summary that flags stale test results.'
date: 2026-12-21
updated: 2026-12-21
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs herdr',
    'herdr agent wait',
    'scheduled test reports',
    'unstoppable code scheduled workflows',
  ]
heroImage: /blog/unstoppable-code-vs-herdr-scheduled-workflows/cover.webp
draft: false
---

**Use Herdr to [catch a coding agent asking for approval](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L112-L118) before a test runs. Use Unstoppable Code to [schedule a weekday report](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) from the results your test runner saves.**

## The Short Answer

| Decision                   | Herdr                                                                                                                                                                                                       | Unstoppable Code                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What starts the next step? | A script can [wait for a specific agent state](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/src/cli/agent/bindings.rs#L259-L265).                                        | A [Scheduled workflow](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) sends a prompt at a time you choose.                          |
| What do you inspect?       | [Read the visible terminal](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L86-L92) to see the question. | Read the [agent’s reply in your Work project](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) and compare it with the saved results. |

## Did the checkout test actually run?

Say you’ve asked a coding agent to check that clicking **Place order** twice creates only one order. It needs permission to start a local test server. Until someone answers, the test hasn’t even opened the checkout page.

Now suppose a script waits for the agent and then asks for a test report. In Herdr, [the default wait accepts a blocked agent](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/src/api/wait.rs#L523-L535), so the script can get past that line while the permission dialog is still on the screen.

Suppose yesterday’s test passed and the runner saved a log. Run the same test overnight. What’s in the folder at 8 am if you ask for the most recent result and the overnight job never got past that permission dialog? The old log. A report that just says “Passed” would be perfectly accurate about the wrong run.

## How to wait for approval in Herdr

Start with [an agent Herdr recognizes](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agents.mdx#L76) that’s already working on the checkout test. In another shell on the same Herdr server, use the [agent’s live name or pane ID](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L36-L56). A pane is one terminal in the Herdr window. Here the agent’s name is `reviewer`.

```sh
herdr agent wait reviewer --until blocked --timeout 120000 && herdr agent read reviewer --source visible
```

The [wait lasts up to two minutes](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L96-L118). If Herdr already sees a question or approval dialog, [the wait returns immediately](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L76-L78). The shell’s `&&` runs the second command only if the wait succeeds.

Before you answer in the agent’s terminal, check that the command awaiting approval starts the local server you expected and points it at a test database. If the two minutes expire, inspect the pane yourself. The test could have finished without asking you anything. Or [screen detection could have missed the prompt](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agents.mdx#L76) and reported `idle`.

Once the agent starts running the test, you can [wait for it to accept input again](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L76-L78).

```sh
herdr agent wait reviewer --until idle --until done --timeout 120000
```

Check the test output before writing up the result. For this case, look for the assertion that counts orders. A successful page load tells you very little about duplicate orders.

## How to schedule a test report in Unstoppable Code

Suppose your overnight test runner writes a dated log to a folder outside Git each time it finishes. For example, a file named `checkout-2026-12-17.log` contains the completion time and the result of the duplicate order test. Have the runner include the actual order count too.

In the desktop app, select **Add project** and choose [**Existing folder**](https://unstoppable.ai/support/work-without-code/create-a-work-project) in Code mode. Pick the folder where the runner saves its logs. To try the workflow first, use a separate folder of sample logs instead. A folder without a Git repository becomes a Cowork project, the kind of project the scheduler calls a Work project.

Open [**Workflows** and select **Schedule**](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work). Choose **New workflow**, then **On a schedule**. Name it “Checkout test report” and set **Target** to **Project**. Pick the project you just added.

Leave **Type** on **Chat**. Under **Run in**, choose **New chat each run** so each morning gets its own report. Put this in **Prompt**.

> Read today’s checkout-YYYY-MM-DD.log using the computer’s local date. Check the completion date inside the file too. If the file is missing or the dates disagree, say “No confirmed result for today” and stop. Otherwise, give the filename and the duplicate order test result. How many orders did two clicks create? If the count is missing, say so.

Under **Trigger**, choose **Scheduled**. Use the button at the end of **Cron expression** to enter “every weekday at 8 am” and select **Generate**. Check **Next trigger** in [your computer’s time zone](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) before selecting **Create automation**.

If you chose the sample folder, try [**Run now**](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work) with only yesterday’s file in it. Expect “No confirmed result for today.” Then add today’s sample log with two orders and a failed test, run the workflow again and check that the agent reports both the count and the failure.

For the real report, point the workflow at the project containing the actual logs.

## Which one should you pick?

If you’d interrupt your work to get the checkout test moving, use [Herdr’s blocked wait](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx#L112-L118). If you want an answer before the morning meeting even when the overnight job produced nothing, [schedule the report in Unstoppable Code](https://unstoppable.ai/support/work-without-code/schedule-recurring-tasks-in-work). Keep the desktop app open.

## Frequently Asked Questions

**Does a Herdr name stay with the pane?** No. The name expires when the agent exits or gets replaced or released. Check which agent owns the name before reusing your script.

**Does the desktop app need to stay open for an 8 am report?** Yes. Even if you miss several reports, only one runs when you reopen the app. Because the example prompt uses the date when the agent reads the file, you’ll need to ask for a specific date to recover an older report.

## Related reading

- [Six coding tools for running a repository’s test command](/blog/categories/tool-comparisons/article/coding-tools-for-running-repository-tests)
- [Automate recurring agent work with workflows](/blog/categories/ai-agents/article/automate-recurring-agent-work-with-workflows)

## Sources

- Herdr, December 17, 2026 · [Agent automation guide](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agent-automation.mdx)
- Herdr, December 17, 2026 · [Command options](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/src/cli/agent/bindings.rs#L259-L265) · [Wait defaults](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/src/api/wait.rs#L523-L535)
- Agent status in Herdr, checked December 17, 2026 · [Screen detection](https://github.com/herdrdev/herdr/blob/fc0f99a5c54e40e60270c4f91c20ebaef03bb924/docs/versions/0.9.5/website/src/content/docs/agents.mdx#L76)
