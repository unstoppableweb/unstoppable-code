---
title: 'Unstoppable Code vs Paperclip (2026): How to Connect Codex'
seoTitle: 'Unstoppable Code vs Paperclip: Connect Codex'
description: 'Unstoppable Code vs Paperclip for connecting Codex. Set up a desktop coding task or configure the classic CLI adapter for an agent on your board.'
date: 2026-12-15
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    unstoppable code vs paperclip,
    paperclip codex adapter,
    connect codex,
    codex_local,
  ]
heroImage: /blog/unstoppable-code-vs-paperclip-agents-models/cover.webp
draft: false
---

**Choose Unstoppable Code to [connect Codex on your desktop](https://unstoppable.ai/support/getting-started/install-the-app) and give it a task in your Git repository. Choose Paperclip to [configure Codex for an agent](https://docs.paperclip.ing/guides/org/agent-adapters/) your team can assign tickets to on a board.**

## The Short Answer

| Setup question                    | Unstoppable Code                                                      | Paperclip with the classic Codex adapter                                                                      |
| --------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Where do I sign in?               | Select **Connect** beside Codex during desktop setup.                 | Use a [Codex login on the host or a key for the agent](https://docs.paperclip.ing/reference/adapters/codex/). |
| Where do I choose how Codex runs? | In the model picker, choose Codex as the program that runs the model. | Request the [legacy runner](https://docs.paperclip.ing/guides/org/agent-adapters/) when creating the agent.   |
| How do I give it work?            | Start a task in the local project.                                    | [Assign a ticket](https://docs.paperclip.ing/guides/org/agent-adapters/) in a project with a repository.      |

Suppose a customer enters “São Paulo” in your store locator and gets six stores. They type “Sao Paulo” and get zero. You want Codex to write a failing test before anyone changes the search code.

Who will ask Codex to fix the bug once the test fails? If I’m going to read the test and ask Codex to try the fix, I want the conversation open next to the changes. If a support engineer is going to file the next ten search bugs, I’d like them to be able to pick an agent called Search from a list. I’d also like to know whose account that agent uses.

## Connect Codex to a Paperclip agent

Say your team already has a Paperclip board. You want Search to use the Codex command line program installed on the machine running Paperclip. An [adapter](https://docs.paperclip.ing/reference/adapters/overview/) is the part of Paperclip that starts the program when the agent wakes up and collects the result.

There’s a choice to make before you create Search. On supported machines, new Codex agents can start on the experimental Paperclip Runner by default. To use the classic `codex_local` adapter, create the agent through the [command line with `--runner legacy`](https://github.com/paperclipai/paperclip/blob/f66c2644a45e18ced831e7833f1cad62a1d5a156/cli/src/commands/client/agent.ts#L361) or use [the API with `runner: "legacy"`](https://docs.paperclip.ing/guides/org/agent-adapters/).

Check where you installed the Codex CLI. If you open the board on your laptop and Paperclip runs on an office server, it’s the office server that needs the `codex` command for this setup. You can sign in to Codex there. If you want Search to have its own credentials, set `OPENAI_API_KEY` in the [agent’s adapter environment](https://docs.paperclip.ing/reference/adapters/codex/) and let Paperclip manage the agent’s Codex home directory.

[Choose a model if you have a preference and run the environment test](https://docs.paperclip.ing/guides/org/agent-adapters/). Then assign Search a ticket in the project connected to the store locator repository. I’d put this in the description.

> Add a test that searches for “Sao Paulo” and compares the store IDs with the results for “São Paulo”. Use the same six stores for both searches. Run the test and report the failure. Leave the search code alone for now.

Check why the test failed. A missing database connection would tell you something about the machine you picked for the agent. You want to see the six expected IDs on one side of the comparison and an empty list on the other.

## Connect Codex in Unstoppable Code

During [desktop setup](https://unstoppable.ai/support/getting-started/install-the-app), select **Connect** on the Codex row and sign in. If you already have the store locator repository on your computer, choose [**Add project** and **Existing folder**](https://unstoppable.ai/support/getting-started/start-your-first-project). Pick the repository folder. That creates a Code project.

Open [**New task**](https://unstoppable.ai/support/getting-started/start-your-first-task) and choose the store locator project above the message box. Before you send the request, open the model picker. The [model picker menu](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) lets you choose which program runs the model and uses tools. Hover over a model that supports Codex, open **•••** and choose **Codex** as the agent program. New chats using that model will remember the choice.

Send the same request with **New worktree** selected so the test gets its own branch and folder. Open [**Activity** and **Changed files**](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) and select the test file. I’d look for one easy mistake here. If the agent checks only that the two searches return the same number of stores, both could return zero and the test would pass. Ask it to check the six expected IDs explicitly.

## Which one should you pick?

I’d pick [Paperclip](https://docs.paperclip.ing/reference/adapters/overview/) if I were setting up Search for other people. The person reporting a bug can assign it to an agent whose Codex access I’ve already configured.

I’d pick Unstoppable Code if I were fixing the locator myself. I can [comment directly on the assertion](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files) and ask for another test run before I give Codex the go-ahead to change the search function.

## Related reading

- [When to use both Codex and Claude](/blog/categories/education/article/codex-vs-claude-when-to-use-both)
- [Review a branch with Claude and Codex before you merge](/blog/categories/ai-agents/article/review-a-branch-with-claude-and-codex-before-you-merge)

## Frequently Asked Questions

**Does Paperclip need a separate Codex key for each agent?** A classic Codex agent can use the host’s Codex login. The key is optional.

**Will changing the default agent program move an existing Unstoppable Code chat to Codex?** No. The default applies to new chats. Existing chats keep their original agent program.

## Sources

Paperclip documentation checked December 15, 2026.

- [Adapter overview](https://docs.paperclip.ing/reference/adapters/overview/)
- [Agent adapters and runner selection](https://docs.paperclip.ing/guides/org/agent-adapters/)
- [Codex CLI prerequisites and credentials](https://docs.paperclip.ing/reference/adapters/codex/)

## FAQ sources

- [classic Codex agent](https://docs.paperclip.ing/reference/adapters/codex/)
- [default applies to new chats](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model)
