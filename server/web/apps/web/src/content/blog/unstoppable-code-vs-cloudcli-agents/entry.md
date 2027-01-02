---
title: 'Unstoppable Code vs CloudCLI (2027): Choose an Agent for a New Session'
seoTitle: 'Unstoppable Code vs CloudCLI (2027): Pick an Agent'
description: 'Unstoppable Code vs CloudCLI for a second investigation in the same project. See how to connect Claude or Codex, start a session and check which agent will run.'
date: 2027-01-01
updated: 2027-01-01
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs CloudCLI
  - choose an agent for a new session
  - CloudCLI Claude or Codex
  - Unstoppable Code model picker
  - second coding agent in the same project
heroImage: /blog/unstoppable-code-vs-cloudcli-agents/cover.webp
draft: false
---

**Choose [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/choose-a-model-and-effort) to pick Claude or Codex for a task on its own branch. Choose [CloudCLI](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/sidebar/SidebarNewConversation.tsx#L85-L121) to start another conversation directly from the project listed in your sidebar.**

## The Short Answer

| What you need to do            | Unstoppable Code                                                                 | CloudCLI                                                                                                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Use your own account           | Log in to Claude or Codex under **Settings → Agents → Providers**.               | [Sign in with your own account for each agent](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L49-L53).                                                                            |
| Start the second investigation | Select **New task**, choose the same Code project and check **New worktree**.    | In Conversations, confirm the project for [**New Session**](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/sidebar/SidebarNewConversation.tsx#L85-L121).                         |
| Pick the agent                 | Click the model name in the composer and choose the **Claude** or **Codex** tab. | Choose a model under [**Anthropic** for Claude or **OpenAI** for Codex](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/chat/transcript/ProviderSelectionEmptyState.tsx#L29-L35). |

## Decide what the second agent should see

Claude is editing the retry loop after an intermittent failure in `test_retry_after_timeout`. The test expects two requests. Sometimes it records three.

Could the test itself be sending that extra request? For an independent investigation, start Codex at the revision where the test failed and give it the name of the test, the failing assertion and the command you used to reproduce the failure. Leave out Claude's theory.

To review Claude's proposed change, first check that the checkout Codex will read contains Claude's edits.

## Connect the account you'll use in Unstoppable Code

On desktop, open **Settings → Agents → Providers** and select **Log in** beside the agent you want to use. In the browser, use your Claude account for Claude or your ChatGPT account for Codex. Check the account and plan on the provider row.

If Codex is already working when you sign in, you can choose **Pause work and log in** or wait until the task finishes. The [provider connection guide](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) also covers device codes.

1. Select **New task** and choose the Code project containing the failing test.
2. Select **New worktree** for a separate checkout on its own branch. In a single-repository Code project, check the starting branch. Multi-repository projects skip that picker.
3. Click the model name in the composer.
4. Open the **Codex** tab and choose a model. For another Claude investigation, use **Claude**.

The [model picker](https://unstoppable.ai/support/agents-and-models/choose-a-model-and-effort) lets you choose a model for this chat without changing your default.

## Start a CloudCLI session in the right project

In Conversations, check the displayed project before selecting **New Session**. Use the [menu beside the button](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/sidebar/SidebarNewConversation.tsx#L73-L124) to pick another project if needed.

Open the model picker. Expand **OpenAI** or search for the model you want. Selecting a result [sets both the provider and the model](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/src/modules/chat/transcript/ProviderSelectionEmptyState.tsx#L158-L178).

Check the [permission mode](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L177-L181) before sending your first message. Available modes vary by agent.

## Compare the two explanations

> Trace each request counted by `test_retry_after_timeout`. Which file and line trigger each one, and under what conditions could a third request fire? Leave the files unchanged.

If Claude points to the retry loop and Codex points to fixture setup, set a breakpoint at each call site and rerun the test to see which one triggers the third request. A passing run may leave both explanations open.

## Which one should you pick?

I'd pick **Unstoppable Code** for two potential patches. With each task in its own worktree, you can test the changes separately.

When you already have the checkouts you need and want to start a second conversation from the project in your sidebar, I'd pick **CloudCLI**. Its [Git Explorer](https://github.com/siteboon/claudecodeui/blob/a7ff18e37dcc8057c0b1a5a58f1742abc385b169/README.md#L62) also supports separate worktrees.

## Frequently Asked Questions

**Will a reopened Claude session in CloudCLI switch to Codex?** No. The session's recorded provider takes precedence over the stored selection. Start a new session.

**Does changing the model in Unstoppable Code start a second investigation?** Switching models within the same agent keeps the current chat. When switching between Claude and Codex, choose Switch chat to continue in the current chat or Start new chat to carry a summary into a separate chat. Use New task when you want a separate conversation and checkout.

**Do I need both accounts to get a second opinion?** One agent can investigate twice. If you want Claude and Codex using your own subscriptions, sign in to each. CloudCLI also documents individual agent accounts.

## Sources

- CloudCLI agent accounts, worktrees and permissions, January 1, 2027.
- How Conversations selects a project for New Session, January 1, 2027.
- CloudCLI model picker, January 1, 2027.
- Provider precedence when reopening a CloudCLI session, January 1, 2027.
