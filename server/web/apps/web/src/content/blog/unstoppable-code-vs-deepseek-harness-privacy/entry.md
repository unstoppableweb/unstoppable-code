---
title: 'Unstoppable Code vs DeepSeek Harness (2026): Which Commands Should You Approve Before a Dependency Audit?'
seoTitle: 'Unstoppable Code vs DeepSeek Harness: Audit Approvals'
description: 'Unstoppable Code vs DeepSeek Harness for dependency audits. Decide when to approve npm audit and how to keep npm audit fix out of a report-only review.'
date: 2026-12-31
updated: 2026-12-31
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs deepseek harness',
    'dependency audit approvals',
    'npm audit fix',
    'coding agent command permissions',
  ]
heroImage: /blog/unstoppable-code-vs-deepseek-harness-privacy/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/privacy-and-security/choose-an-approval-mode) if you want to approve an audit once and save a project rule against a specific fix command. Pick [DeepSeek’s `dsh` developer preview](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md) for a disposable test project where you want to start the session with a [read-only preset](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md).**

## The Short Answer

| Decision                        | Unstoppable Code                                                                                                                                                     | DeepSeek Harness                                                                                                                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where do I start?               | Choose **Ask** in the desktop chat.                                                                                                                                  | Enter [`/permission read-only`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md) in the Web session.        |
| What should I expect to review? | Saved rules can answer requests. If you choose Codex as your agent in Unstoppable Code, it can read files in its sandbox without prompting you even in **Ask** mode. | The [Web UI](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/user/guide/index.md) asks when the active policy requires approval.                       |
| What about the next audit?      | Save a command rule for this project.                                                                                                                                | Set the [default for future sessions](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md) in General settings. |

## Which commands belong in a dependency audit?

Suppose you get an advisory about `minimist`. You open your app’s `package.json` and it’s nowhere in sight. Then you search `package-lock.json` and find two copies. Which package brought each one in?

I’d let the agent search both files with `rg -n 'minimist' package.json package-lock.json`. Treat the matching lines as leads. A line that mentions a version range tells you what a package asked for, so have the agent find the entry for the copy it actually resolved to. Ask it to trace each copy back to a direct dependency and show the locked version alongside the affected range in the advisory you supplied.

I’d make `npm audit` a separate decision. If you’re working with private packages, find out which registry would receive the request before you decide how much information about your dependencies you’re willing to share with it. You can still get an answer to the original question while you sort that out.

And I’d decline `npm audit fix`. Whoever reviews the proposed update will want to know which versions were in the checkout when the alert came in.

## How to review a command in Unstoppable Code

Open **New task** on desktop. Click the mode name in the composer and choose **Ask**. Before sending the task, look under **Settings → Agents → Permissions** for existing rules that might already allow the command.

If you’ll be doing this every week, select your app’s project under **Project rules → Project** and click **Add rule**. Set **Behavior** to **Deny** and **Kind** to **Command**. Enter `npm audit fix` as the command pattern and select **Add rule**. That covers the named command. Someone could propose a different way to update the package, so keep reviewing requests.

Now ask for the two dependency paths. If a request comes back with a truncated command, click **View full command**. Read to the end. A request for `npm audit && npm audit fix` includes a second command that could change the very files you’re trying to inspect.

For the standalone audit, choose **Allow once** if you’ve cleared the registry request. For the combined command, choose **Deny** if prompted and use **Add a reason** to ask for the report alone.

## How to inspect the same lockfile in DeepSeek Harness

Use a disposable environment with a sample copy of the app and no private credentials. [DeepSeek warns](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md) that the developer preview hasn’t had a security audit and its sandbox can’t guarantee isolation.

In the Web UI, click [**Choose workspace**](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/user/guide/index.md), add the sample directory and select it. Start a session. Type [`/permission`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md) to open the picker or enter `/permission read-only` directly.

Give the agent the same two files and advisory. If it asks for broader access to run the audit, decline and ask how far it can trace each copy from the lockfile alone. I’d check the workspace folder list before considering a later switch to [`workspace-write`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/user/guide/index.md). That setting can let the agent edit files in the other folders too.

## Which one should you pick?

Think about the person who opens the next chat. If that’s you on the same computer reviewing another alert tomorrow, I’d use Unstoppable Code. In Ask mode, the [project rule](https://unstoppable.ai/support/privacy-and-security/approvals-across-projects-and-chats) applies across chats in that project. Rules stay on that computer, so a teammate on another machine needs their own setup.

If you’re evaluating a sample repository that you’ll throw away after one session, I’d use [DeepSeek’s read-only permission preset](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md). Ask for a handoff that lists each dependency path and marks any unresolved parent as unknown. If you skipped `npm audit`, note in the handoff that you checked the lockfile against the supplied advisory alone.

## Frequently Asked Questions

**Will Unstoppable Code ask before Codex searches the lockfile?** Not always. In Ask mode, Codex can run a command like the rg search above without approval if it only reads files inside its sandbox.

**Can I leave a Codex chat in Full access and rely on my deny rule?** No. In Full access, Claude and Codex skip the app’s checks for their own tool calls. Switch the open chat to Ask.

**Does changing the DeepSeek default affect an open session?** No. Use /permission in that session.

## Related reading

- [Six coding tools for approving an agent’s shell commands](/blog/categories/tool-comparisons/article/coding-agent-shell-command-approvals)

## Sources

Checked December 31, 2026

- [DeepSeek safety guidance](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/SAFETY.md)
- [Web workspace and approval guide](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/user/guide/index.md)
- [Web permission presets and session defaults](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-permission-presets/README.md)
