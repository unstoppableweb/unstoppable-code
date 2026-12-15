---
title: 'AI credits and usage limits'
description: 'Buy AI credits, bill a chat to credits, and choose what happens when you reach a Claude or Codex usage limit.'
date: 2026-10-05
updated: 2026-11-14
author: aaron-quirk
category: accounts-and-billing
keywords:
  - AI credits
  - buy AI credits
  - Claude usage limit
  - Codex usage limit
  - resume after limit reset
heroImage: /support/accounts-and-billing/ai-credits-and-usage-limits/hero.png
draft: false
---

AI credits are credits on your Unstoppable Code account. They pay for hosted models and can keep a chat going when your Claude or Codex usage limit runs out. This article explains how they work next to your own subscription and what to do when you reach a limit.

## Two ways to pay for agents

Agents can run on your own subscription or on AI credits:

- Your own Claude or ChatGPT subscription. The provider sets your usage limits and resets them on its own schedule. See [Bring your own subscription](/products/bring-your-own-subscription).
- AI credits on your Unstoppable Code account. Use them for hosted models, or to keep working when a provider limit runs out.

Local models that you run with Ollama use neither.

## Buy AI credits

Select **Buy credits** wherever the app offers it. If you're not signed in, the app asks you to log in first. It then opens billing, in **Settings** or in your browser. Finish the purchase in your browser, then return to the app. It picks up new credits shortly after they land. If it has not caught up, select **Check again**.

When credits you buy from a chat's usage-limit notice arrive, the chat switches to them if its model can use AI credits. A card above the message box confirms it, with a title such as "500 AI Credits added." Once the chat's next turn starts, the card reads **Using AI Credits**. After the chat continues on AI credits, select **Switch to subscription** on that card to go back to your subscription.

On the website, select **Buy credits** on your [billing page](/account/billing).

If you're part of an organization, your admin controls your spend quota. When it runs out, the app asks you to contact your admin instead of offering to buy credits.

## Check your usage

Open the account menu in the sidebar and select **Usage**. The page shows the usage limits for each provider account and when they reset. When your account has an AI credits balance, it appears there too. The [controls and governance](/products/controls-and-governance) page shows what it tracks.

![The Usage page, which reads Limits for each account, with a Claude group and a Codex group, each showing the plan, usage bars and reset times for the 5-hour and 7-day windows, and the signed-in account with Change account](/support/accounts-and-billing/ai-credits-and-usage-limits/usage-page.png)

**Settings** also shows an **AI Credits** row under **Models**, with a status of **Available**, **No spendable credits**, or **Unable to check**.

In a personal chat paid for by AI credits, the composer also shows **{N} AI Credits**. Open that usage control to see the same balance in its **AI Credits** section. It refreshes after credit-funded turns. This is your whole personal wallet. A known zero still shows. Organization chats and balances that cannot be verified show no composer balance.

## Bill a chat to AI credits

To run one chat on AI credits instead of your subscription, open the model picker in that chat and turn on **Use AI Credits**. Turn it off to go back to your Claude or Codex subscription.

While it's on, the picker hides models that AI credits can't pay for. If you have no credits, the switch can't be turned on, and **Buy credits** appears below it.

## When you reach a provider limit

The chat shows **Claude usage limit reached** or **Codex usage limit reached** and tells you when your limit resets. You can wait, or keep going with another provider:

- **Resume at** followed by the reset time, such as **Resume at 3:00 PM**, to wait. The chat resumes automatically at that time. If the app can't find a reset time, it resumes the chat right away.
- **Continue with** followed by a provider, such as **Continue with Codex**, when exactly one other provider can keep this chat going right now. The chat moves to that provider.
- **Switch provider** to see every provider in a list: Claude, Codex, and credits on your Unstoppable Code account. Each row shows whether it's ready. Select **Use** to move the chat, or **Connect** to log in to a provider first. If a provider can't run the chat's model, its row names the model the chat continues on, and the app asks whether to switch this chat or start a new one.

When the chat moves to credits you already have, your interrupted message is sent again on credits right away. If you have no credits, the credits row offers **Buy credits**. When your credits arrive, the chat switches to them if its model can use them, and a card confirms it, such as "500 AI Credits added." Select **Continue** on that card to send your interrupted message again.

The card also says how long the chat uses credits. When you choose credits for the chat, the card says **This chat stays on AI Credits until you switch back.** Your provider's limit resetting doesn't change that. To go back to your subscription, select **Switch to subscription** on the card, or turn off **Use AI Credits** in the chat's model menu. When the chat uses credits only until your limit resets, the card names the plan and time it goes back to instead, such as **Back to Claude Pro at 5:30 PM**.

To use credits automatically whenever you reach a provider limit, open **Settings**, select **Models**, and under **Usage limits** set **When a usage limit is reached** to **Use credits automatically**. Choose **Wait** to go back to waiting for your limit to reset.

## Related articles

- To see what's free and what you might pay for, see [Is Unstoppable Code free?](/support/accounts-and-billing/is-unstoppable-code-free).
- To connect or change a provider account, see [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model).
- To log in or create an account, see [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).
