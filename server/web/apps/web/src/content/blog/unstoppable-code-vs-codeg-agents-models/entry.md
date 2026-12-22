---
title: 'Unstoppable Code vs Codeg (2026): Choose an Agent Before the First Prompt'
seoTitle: 'Unstoppable Code vs Codeg: Agent and Model Defaults (2026)'
description: 'Unstoppable Code vs Codeg before the first prompt. Set a preferred model for delegated Codex tasks or choose which agent runs a model in new chats.'
date: 2026-12-21
updated: 2026-12-21
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs codeg',
    'codeg agent defaults',
    'codeg multi-agent collaboration',
    'unstoppable code default harness',
    'choose a model for delegated tasks',
  ]
heroImage: /blog/unstoppable-code-vs-codeg-agents-models/cover.webp
draft: false
---

**Use Codeg to [pick the model Codex should use for delegated work](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L4-L19). Use Unstoppable Code to [choose which agent runs a compatible model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) whenever you start a chat with it.**

## The Short Answer

| Question                       | Codeg                                                                                                                                                                                                                                      | Unstoppable Code                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What do I pick first?          | [The agent receiving the assignment](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L4-L19), such as Codex.                                    | [The model you want to use](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model).                                                                                      |
| Where do I save my preference? | Open [**Multi-Agent Collaboration**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L833-L856), choose **Agent defaults** and select **Save** after you make your changes. | Hover over the model and open **•••**. Under [**Harness**](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model), choose the program that runs the model and its tools. |
| What happens next?             | [Your ordinary chat selections stay the same](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L9-L19).                                          | [New chats using that model](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) start with the agent you picked.                                                     |

## Who should investigate a missing search result?

A customer types `O'Neil` into your directory. No results. You can see the name on the customer’s profile and it looks right until you copy it into a text editor.

The profile says `O’Neil`. Look at the apostrophe.

First, ask one agent to check whether the search box sends the name exactly as typed. Then ask another agent to inspect the code that builds the search index, the list of names the server looks through.

Suppose Claude Code usually handles the search box and you want to send the index question to Codex. Which model will Codex use? You can settle that in Codeg before typing anything.

## Set a model for delegated work in Codeg

Open [**Collaboration** in Settings](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L2050-L2053). Find **Multi-Agent Collaboration** and turn on [**Enable delegation** under **General**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L833-L852). If the switch is off, [Codeg disables the controls for agent defaults](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-settings.tsx#L418-L434).

Open **Agent defaults**. Choose Codex here because Codex will receive the question about the index. [Codeg asks the selected agent which options are available](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L4-L19). If it offers a model choice, select the one you want for delegated work. You can [leave any other option on **Default**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L848-L860) to keep the agent’s own value.

Give the options a moment to reload. If [a warning appears under the model](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L228-L245), the agent couldn’t switch to your selection when Codeg checked. The other options on screen may belong to a different model. If you see that warning while setting up Codex, we’d pick another available model and wait for the options to reload before adjusting any of them.

Select [**Save**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-settings.tsx#L418-L434). In the Claude Code conversation, [type `@` and pick Codex](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/README.md#L102-L104) to delegate the index check. Give Codex a narrow question.

> Find the function that adds customer names to the search index. Show me what it stores for `O’Neil` and `O'Neil`. Point me to the line that handles punctuation. Leave the files alone.

## Choose Claude or Codex for a model in Unstoppable Code

To pay for hosted model requests with [AI credits](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model), sign in to the Unstoppable Code account that holds them. For a separate investigation, start a new chat and open the model picker beside the message box. Look for a model that works with both Claude and Codex. [Many hosted models available on AI credits](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) give you that choice.

Hover over the model name. The icon on the right turns into **•••**. Open that menu and [choose **Codex**](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model) for this model. Select the model for your chat and send the same question about the index.

There’s an easy way to check what you saved. Suppose you’ve finished with the index and want a fresh look at what happens on the server when someone submits a name in the search box. Start another chat and look at the model name first. The [default model for new chats](https://unstoppable.ai/support/agents-and-models/set-default-models) is a separate setting under **Models** in **Settings**.

Pick the model you used for the index question. You should see Codex again. Now you can ask where the server converts the customer’s search text and compare the two answers.

## Which one should you pick?

We’d pick Codeg if you often [delegate questions to Codex](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/README.md#L102-L104) and prefer a different model when you talk to Codex directly. We’d pick Unstoppable Code if you keep opening new chats with the same model and want [Codex to run that model every time](https://unstoppable.ai/support/agents-and-models/choose-which-harness-runs-a-model).

## Frequently Asked Questions

**Why does Codeg show no model choices for an agent?** The agent supplies its available settings. If loading failed, select Retry. An agent can also report that it has no configurable options.

**Why do I see only Usage billing in Unstoppable Code?** A model that runs on only one agent can still offer a billing choice. Pick a model that supports more than one agent if you want to choose between them.

## Related reading

- [How to bring your Claude Code and Codex projects into Unstoppable](/blog/categories/ai-agents/article/how-i-bring-claude-code-and-codex-projects-into-unstoppable)
- [Why choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)

## Sources

- Codeg v0.55.0, checked December 17, 2026 · [Multi-Agent Collaboration](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/README.md#L102-L104) · [Delegation settings](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/i18n/messages/en.json#L833-L860)
- Codeg v0.55.0, checked December 17, 2026 · [Agent defaults and model warnings](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-agent-defaults.tsx#L201-L245) · [Saving changes](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/settings/delegation-settings.tsx#L418-L434)
