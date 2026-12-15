---
title: 'How to add a second AI gateway for cloud chats'
seoTitle: 'Add a second AI gateway in Unstoppable Code'
description: 'Keep two AI gateways in your web account settings. See which one cloud chats use, how to switch the default and what happens if you remove it.'
date: 2026-12-15
author: aaron-quirk
tags: [developer-tools, ai-agents]
keywords: ['multiple AI gateways', 'default gateway for cloud chats']
heroImage: /blog/manage-multiple-ai-gateways/cover.webp
draft: false
---

**You can now save a second AI gateway in Unstoppable Code on the web and keep the first one configured. When you use a gateway for cloud chats, the row marked Default tells you which one they use.**

## Short answer

| What you want to do                      | Where to look                      |
| ---------------------------------------- | ---------------------------------- |
| Keep another model endpoint on file      | **Add gateway** under **Gateways** |
| Switch cloud chats to an enabled gateway | **Make default** in its row menu   |

## Keep your first endpoint while you add another

An AI gateway gives your account an endpoint for reaching models. If you already have one configured and want to try another, leave the working entry alone while you add the second endpoint under its own name.

Open **AI gateway** in your account settings on the web. Under **Gateways**, select **Add gateway** and enter the details for the endpoint you want to keep alongside the one you already use. Once you save it, check the hostname under its name so you can tell the two endpoints apart. Each row also shows how many models belong to that gateway.

![Two gateway rows with different hostnames and one default](/blog/manage-multiple-ai-gateways/gateway-list.webp)

## Choose which gateway cloud chats use

Look for the **Default** badge. Your first gateway gets that badge when you add it. Adding a second gateway leaves the first one as your default, so you can finish setting up the new endpoint before deciding whether to use it for cloud chats.

To switch, turn on the gateway you want to use. Choose **Make default** from its row menu. Check the hostname. The **Use in cloud chats** setting controls whether your personal cloud chats use the default gateway.

![Steps to change the default gateway](/blog/manage-multiple-ai-gateways/change-default.webp)

## Frequently Asked Questions

**Can two gateways both be the default?** No. When cloud chats use a gateway, they use one default. Another enabled entry can show Not in cloud chats yet.

**What if I remove the default gateway?** Before you confirm Remove gateway, read the dialog to see which enabled gateway will take its place if you have another one configured. Removing a gateway deletes the models and keys saved for that gateway. To switch endpoints while keeping both configurations, use Make default.

## Related gateway settings

![How switching the default differs from removing a gateway](/blog/manage-multiple-ai-gateways/keep-or-remove.webp)

For chat-level choices, see [how to choose a model for each chat](/blog/categories/ai-agents/article/bring-your-ai-accounts-and-choose-the-model-for-each-chat) and [how to switch a chat to another provider](/blog/categories/ai-agents/article/switch-a-chat-to-another-provider).

## Sources

[LiteLLM, an example of an AI gateway](https://www.litellm.ai/), December 15, 2026.
