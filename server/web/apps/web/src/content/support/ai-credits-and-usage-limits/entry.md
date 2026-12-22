---
title: 'AI credits and usage limits'
description: 'Buy AI credits, bill a chat to credits, and choose what happens when you reach a Claude or Codex usage limit.'
date: 2026-10-05
updated: 2026-12-22
author: aaron-quirk
category: accounts-and-billing
keywords:
  - buy AI credits
  - claude usage limit reached
  - codex usage limit reached
  - 5-hour or weekly limit
  - rate limit resume after reset
  - out of credits
heroImage: /support/accounts-and-billing/ai-credits-and-usage-limits/hero.png
draft: false
---

AI credits are credits on your Unstoppable Code account. They pay for hosted models and can keep a chat going when your Claude or Codex usage limit runs out. This article explains how they work next to your own subscription and what to do when you reach a limit.

## Three ways to pay for agents

Agents can run on your own subscription, on AI credits, or through an AI gateway:

- Your own Claude or ChatGPT subscription. The provider sets your usage limits and resets them on its own schedule. See [Bring your own subscription](/products/bring-your-own-subscription).
- AI credits on your Unstoppable Code account. Use them for hosted models, or to keep working when a provider limit runs out.
- An AI gateway that you or your organization set up. The gateway bills its owner directly, so its models never use AI credits or your subscription's limits. See [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway).

Local models that you run with Ollama use none of these.

## Buy AI credits

Select **Buy credits** wherever the app offers it. If you're not signed in, the app asks you to sign in first. It then opens billing, in **Settings** or in your browser. Finish the purchase in your browser, then return to the app. It picks up new credits shortly after they land. If it has not caught up, select **Check again**.

When credits you buy from a chat's usage-limit notice arrive, the chat switches to them if its model can use AI credits. A card above the message box confirms it, with a title such as "500 AI Credits added." Once the chat's next turn starts, the card reads **Using AI Credits**. After the chat continues on AI credits, select **Switch to subscription** on that card to go back to your subscription.

On the website, select **Buy credits** on your [billing page](/account/billing).

If you're part of an organization, your admin controls your spend quota. When it runs out, the app asks you to contact your admin instead of offering to buy credits.

## Check your usage

Open the account menu in the sidebar and select **Usage**. The page shows the usage limits for each provider account and when they reset. When your account has an AI credits balance, it appears there too. AI gateway usage isn't shown, because the gateway bills its owner. For what each view counts, including Codex credits and the Multi-account proxy, see [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs).

![The Usage page, which reads Limits for each account, with a Claude group and a Codex group, each showing the plan, usage bars and reset times for the 5-hour and 7-day windows, and the signed-in account with Change account](/support/accounts-and-billing/ai-credits-and-usage-limits/usage-page.png)

When you're signed in, your balance is also on the **AI Credits** page in **Settings**, under **Balance**.

In a personal chat paid for by AI credits, the composer also shows your balance, such as **500 AI Credits**. It refreshes after each turn on credits. Organization chats don't show it.

## Bill a chat to AI credits

To run one chat on AI credits instead of your subscription, open the model picker in that chat and turn on **Use AI Credits**. Turn it off to go back to your Claude or Codex subscription.

While it's on, the picker hides models that AI credits can't pay for. If you have no credits, the switch can't be turned on, and **Buy credits** appears below it.

## When you reach a provider limit

The chat shows **Claude usage limit reached** or **Codex usage limit reached** and, when your provider says, when your limit resets. You can wait, or keep going with another provider:

- To wait, select **Resume at** followed by the reset time, such as **Resume at 3:00 PM**. The chat resumes automatically at that time. If your provider doesn't say when the limit resets, the notice says so and offers **Resume when** followed by the provider, such as **Resume when Claude is back**. The app then checks your usage from time to time and resumes the chat once the limit clears. It stops checking after 7 days.
- When exactly one other provider can run the chat right now, select **Continue**, then **Continue with** that provider, such as **Continue with Codex**. Select **Choose provider** in the same menu to see the full list instead.
- Otherwise, select **Switch provider** to see every provider in a list: Claude, Codex, credits on your Unstoppable Code account, and any AI gateway you can use. Each row shows whether it's ready. Select **Continue** to move the chat, or **Connect** to sign in to a provider first. If a provider can't run the chat's model, its row names the model the chat continues on, and the app asks whether to switch this chat or start a new one.

Orchestrator chats resume on their own after a usage limit, so you don't need to select anything. The app checks your usage and continues the chat once your limit clears. The notice says when it checks again, with **Cancel resume**. It stops checking after 7 days.

When Bots are available, a custom Bot's chats do the same. That needs **Resume after usage limits** on in the Bot's settings, in the desktop app. It starts on.

Two kinds of Orchestrator and Bot chats don't resume on their own. One is a chat whose limit was reached more than 7 days ago. The other is a Bot with the setting off. For those, select **Resume at** or **Resume when** as in a project chat. If the app can't check your usage, no chat resumes by itself, and the notice says so.

If an Orchestrator or Bot chat doesn't take its scheduled resume, it shows "This chat didn't take its scheduled resume, so it won't resume by itself. Send a message to keep going."

When the chat moves to credits you already have, your interrupted message is sent again on credits right away. If you have no credits, the credits row offers **Buy credits**. When your credits arrive, the chat switches to them if its model can use them, and a card confirms it, such as "500 AI Credits added." Select **Continue** on that card to send your interrupted message again.

The card also says how long the chat uses credits. When you move the chat to credits from a limit notice and the reset time is known, the card names the plan and time the chat goes back to, such as **Back to Claude Pro at 5:30 PM**. When the reset time isn't known, it says **This chat stays on AI Credits until you switch back.** When you turned on **Use AI Credits** yourself, the chat stays on credits until you turn it off, and the card shows when your provider resets. To go back to your subscription at any time, select **Switch to subscription** on the card, or turn off **Use AI Credits** in the chat's model menu.

To use credits automatically whenever you reach a provider limit, sign in, open **Settings**, and select **AI Credits**. Under **Balance**, set **When a usage limit is reached** to **Use credits automatically**. Choose **Wait** to go back to waiting for your limit to reset. The setting applies to this computer. Claude chats on credits can't use claude.ai connectors.

This setting covers only your own Claude or Codex sign-in. Chats that run through the [Multi-account proxy](/support/accounts-and-billing/use-several-subscription-accounts) never move to credits on their own. They wait for a proxy account instead.

## Related articles

- To see what's free and what you might pay for, see [Is Unstoppable Code free?](/support/accounts-and-billing/is-unstoppable-code-free).
- To connect or change a provider account, see [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model).
- To sign in or create an account, see [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).
- To see your limits, credits, and costs in one place, see [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs).
- If a long chat stops with "This chat is too large to send.", see [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching).
