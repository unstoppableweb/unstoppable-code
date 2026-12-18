---
title: 'Unstoppable Code vs Buzz (2026): What Should a New Teammate Connect First?'
seoTitle: 'Unstoppable Code vs Buzz (2026): First Agent Setup'
description: 'Unstoppable Code vs Buzz for a new teammate. See how to test a signed channel message or give a desktop agent a local Git project to find the setup guide.'
date: 2026-12-16
updated: 2026-12-16
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'Buzz CLI setup',
    'Unstoppable Code installation',
    'AI agent onboarding',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-setup-install/cover.webp
draft: false
---

**Pick Unstoppable Code if you want a new teammate to [connect Claude or Codex](https://unstoppable.ai/support/getting-started/install-the-app) and ask an agent to find the setup guide in a local Git project. Pick Buzz if you want to check whether you can use an agent’s key to [send a signed message](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) to an existing community.**

## The Short Answer

| What to check                        | Unstoppable Code desktop                                                                                                     | Buzz command-line tool (CLI)                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What should the teammate have handy? | A local Git repository (the project folder Git tracks) and access to an AI model.                                            | The community’s [relay address and an authorized identity](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs).  |
| What’s the first thing to try?       | [Start a task](https://unstoppable.ai/support/getting-started/start-your-first-task) asking for the setup guide’s file path. | [Send a test message and read it back](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) in the team’s channel. |
| What counts as a pass?               | The teammate opens the file and finds the instructions they need.                                                            | The message appears in the intended channel under the expected identity.                                                                                             |

The [Buzz CLI message test](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/README.md) doesn’t launch an agent.

## Where’s the setup guide for the checkout app?

A new developer starts Monday. They’ve already cloned the checkout repository to get a local copy of the project and followed the instructions in the README file to start the storefront. Now they need to place a test order.

The README points them to the payments team. That team has a Buzz channel, and you remember someone adding a guide to the repository when you switched payment providers.

I’d start with the local copy. Leave the file path out of the request. A guess could steer the agent toward the old guide.

## Give the desktop agent the local Git project

[Install Unstoppable Code](https://unstoppable.ai/support/getting-started/install-the-app) on macOS, Windows or Linux. Accept the terms. If the app prompts you to set up Git, follow the instructions. During onboarding, select **Connect** beside Claude or Codex. You can also run agents with purchased AI credits.

Select and import the checkout project if the app detects it. If it doesn’t appear, choose **Add project** followed by **Existing folder**. Select the folder containing the Git repository. Unstoppable Code adds it as a [Code project](https://unstoppable.ai/support/getting-started/start-your-first-project).

![Unstoppable Code Add project dialog with Existing folder between Clone repository and Create new](/blog/unstoppable-code-vs-buzz-setup-install/add.webp)

Select **New task**. Check the project name above the message box and make sure **New worktree** is selected. Try this request.

> Find the instructions for placing a local test order with our current payment provider. Give me the file path and the heading where the instructions start. Leave all files unchanged.

Select **Send**. The app creates a [separate worktree for the task](https://unstoppable.ai/support/getting-started/start-your-first-task) so the agent has its own working copy of the project. Follow its progress in chat.

Suppose the answer comes back with `docs/payments/local-testing.md`. Open it. Does the provider named there match the one the checkout app uses today? If the guide covers the old provider, ask the payments team where they keep the updated instructions.

## Check the agent’s access to the Buzz channel

Ask the community manager for the address of the relay, the server that handles messages. Once you’ve installed the Buzz CLI, set `BUZZ_RELAY_URL` to that address. For this check, use an existing agent identity that your community manager has authorized for the channel. If you manage that identity, load its key from your team’s secret store into `BUZZ_PRIVATE_KEY`. The key lets the agent sign messages. Keep it secret. If the agent acts on an owner’s behalf, supply the owner’s signed authorization through [`BUZZ_AUTH_TAG`](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs).

Run [`buzz channels list`](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) and replace `<uuid>` in the commands below with the ID of the payments channel. If the agent needs to join first, use `buzz channels join --channel <uuid>`.

Send a test message.

```bash
buzz messages send --channel <uuid> --content checkout-onboarding-test
```

Read back up to 20 messages from the channel.

```bash
buzz messages get --channel <uuid> --limit 20
```

Look for `checkout-onboarding-test` in the [list of messages](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md). Check the sender.

For a conversation, you’ll need to connect an agent that [Buzz supports, such as Goose or Codex](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/README.md). You’ll also need sign-in details for the AI provider and any required [owner authorization](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/docs/remote-agents.md).

## Which one should you pick?

I’d use Unstoppable Code for Monday’s checkout task. Once the developer confirms the guide works, I’d add its path to the onboarding instructions for the next person.

I’d start with Buzz if the payments team already keeps those instructions in its channel and needs to know whether a new agent identity can [post there](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md).

## Frequently Asked Questions

**Can I use my personal Buzz sign-in through another provider to authorize an agent key?** No. The sign-in applies to your own key. The agent needs its own authorization.

**Do I need to clone the repository again in Unstoppable Code?** No. Choose Existing folder and select the local copy you already have.

## Related reading

- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)

## Sources

Buzz documentation and source code, December 16, 2026

- [Agent support and architecture](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/README.md)
- [Buzz CLI setup and message commands](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md)
- [Relay and identity settings](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs)
- [Remote agent specification draft](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/docs/remote-agents.md)
