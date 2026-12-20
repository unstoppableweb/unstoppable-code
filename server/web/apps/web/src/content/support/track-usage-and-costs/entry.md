---
title: 'Track usage and costs'
description: 'Where the app shows your Claude and Codex limits, AI credits, and estimated costs, what each view counts, and how long activity is kept.'
date: 2026-12-17
updated: 2026-12-20
author: drew-steadman
category: accounts-and-billing
keywords:
  - usage page
  - how much of my limit is left
  - ChatGPT credits remaining
  - Opus usage weighting
  - statistics page
  - cost not priced
heroImage: /support/accounts-and-billing/track-usage-and-costs/hero.png
draft: false
---

Unstoppable Code shows your usage in a few places. The **Usage** page shows the limits your provider accounts report, such as Claude and Codex, and your AI credits balance. The cost views and the **Statistics** page show the tokens your agents used on this computer and what that work would cost at API prices.

**Desktop app only.** The cost views and the **Statistics** page read activity stored on this computer.

## Usage page and limit alerts

Open the account menu in the sidebar and select **Usage**. For each provider you use, the page shows your plan, each usage window with how much is used, and when it resets. It also shows your AI credits balance, chats that stopped at a limit, and other accounts you've signed in with. With Remote control, the web shows the same provider limits for your paired computer, but no costs.

When a limit is at 80 percent or more, a dot appears beside **Usage** in the account menu. It turns red at 98 percent. When the [Multi-account proxy](/support/accounts-and-billing/use-several-subscription-accounts) serves Claude or Codex, the dot follows the proxy's accounts instead: it warns when every ready account is at 80 percent or more, and turns red when no account can take a request. On the **Usage** page, that provider's card shows the plan **Account proxy** and lists each proxy account with its limits.

## Usage in a chat

The usage control in the composer shows how much of the context window the chat uses and the limits that apply to its model. In a personal chat on AI credits, it also shows your balance. In a chat that runs through the Multi-account proxy, a **Proxy accounts** section usually lists the proxy's accounts, with each one's share of the chat's turns, its limits, and when it's back if it reached a limit. In a Claude chat, the section is called **Accounts**. You can choose the chat's account there. See [Choose which account a chat uses](/support/accounts-and-billing/choose-which-account-a-chat-uses). Select **Manage** to open the proxy's settings.

## What Codex "credits left" means

Next to your Codex limits, the app may show a number such as **62,500 credits left**. This is the credit balance OpenAI reports for your ChatGPT account. It is a count of credits, not dollars. OpenAI decides which usage draws on this balance, and the app does not spend it or track what uses it. It shows the number as OpenAI reports it. To see how it changes, check it again after you work. It is separate from AI credits on your Unstoppable Code account.

## Model weighting and plan limits

The app doesn't weight usage by model, and it can't show how much of your plan one request used. It shows the percentages and reset times that Anthropic or OpenAI report. When Anthropic reports a separate window for a model family, such as **7-day Opus** or **7-day Sonnet**, the **Usage** page shows it. How a provider counts Opus, Sonnet, or Haiku against your plan is set by that provider.

## What each view counts

| How the chat runs                        | Usage page                  | Cost views and Statistics                                |
| ---------------------------------------- | --------------------------- | -------------------------------------------------------- |
| Your Claude or ChatGPT subscription      | Your plan's limits          | Tokens, and an estimate at API prices. Not what you pay. |
| AI credits                               | Your AI credits balance     | Tokens and cost. The cost views show it in credits.      |
| Multi-account proxy                      | Each proxy account's limits | Tokens, and an estimate at API prices                    |
| AI gateway, yours or your organization's | Not shown                   | Tokens only, no cost                                     |
| Ollama                                   | Not shown                   | Tokens only, no cost                                     |

An [AI gateway](/support/agents-and-models/connect-an-ai-gateway) bills its owner directly, so the app never puts a price on that work.

## Cost views

The **Cost** panel shows what the work in one task cost, with its chats and workflow runs. In a Code project, a task is one worktree, a separate copy of your repository on its own branch. A chat's **Session breakdown** panel has **Cost**, **Context**, and **Activity** tabs, and the composer's usage control has a **Cost** row.

Each part is labeled by how it was paid: **Subscription**, **AI Credits**, **Account proxy**, **API key**, **Organization gateway**, **Local**, or **Unknown**. The app uses the **Organization gateway** label for work on any AI gateway, including your personal one. Gateway work, local models, and models without published prices add tokens but no cost. A total made only of such work reads **Not priced**.

A task keeps its cost after you archive it. The cost is gone only when you delete the task permanently.

## Statistics page

The **Statistics** page charts the tokens, cost, chats, plans, workflows, and tool calls from this computer. It is a Labs feature, so it's off unless you turn on **Statistics** in **Settings** under **Labs**. See [What's in Labs](/support/agents-and-models/whats-in-labs).

Tokens include every chat, gateway chats too. The **Cost** tab adds the cost Claude reports and the app's estimate for Codex at OpenAI's API prices, so gateway work adds nothing to it. These amounts are estimates, not what you're billed.

The page reads the activity log on this computer, which isn't synced. To change how long it's kept, open **Settings**, select **Advanced**, and under **System** set **Keep activity logs for** to 1 to 90 days. The default is 7 days. Older activity is removed, and charts can't show it.

## Organization statistics

The **Statistics** item in the sidebar's context switcher is a different page. It shows statistics for **Personal** or an organization, built from the activity you share with Unstoppable. In an organization, only owners and admins see it. It shows the **Last 7 days** by default, and you can choose a range up to **Last 90 days**. See [Choose what activity you share](/support/privacy-and-security/choose-what-activity-you-share).

What this article says about AI gateway work and how long activity is kept applies to the cost views and **Statistics** page on this computer, not to this shared page.

## Related articles

- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
- [Use several subscription accounts](/support/accounts-and-billing/use-several-subscription-accounts)
- [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway)
