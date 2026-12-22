---
title: 'Connect an AI gateway'
description: 'Run models through up to 10 AI gateways of your own, such as OpenRouter or LiteLLM. Each gateway bills its own account, not AI credits or your subscription.'
date: 2026-12-17
updated: 2026-12-22
author: drew-steadman
category: agents-and-models
keywords:
  - ai gateway
  - openrouter api key
  - bring your own api key
  - organization ai gateway
  - use only my ai gateways
  - add a second ai gateway
heroImage: /support/agents-and-models/connect-an-ai-gateway/hero.png
draft: false
---

An AI gateway is a service, such as OpenRouter or LiteLLM, that offers many models through one URL and one API key. Connect one or more and their models appear in the model picker. Chats on those models are billed by your gateway, so they don't use AI credits or your Claude or ChatGPT subscription.

## Before you start

- You can add and manage gateways in the desktop app, or on the web under **AI gateway** in your account settings. Each computer keeps its own encrypted copy of a gateway's API key, so add the key in the desktop app on each computer. Desktop chats send their requests straight to the gateway, not through Unstoppable servers. Whoever runs the gateway can see everything sent through it.
- If your account has cloud chats, the **AI gateway** page also has a **Cloud chats** section while your default gateway is on. Save a key there for cloud chats. Unstoppable stores that key, and cloud chats send their requests to your gateway from Unstoppable servers.
- Have your gateway's URL and an API key ready. For an organization's gateway, you need to be an owner or admin of the organization.

## Set up your gateway

1. Open **Settings** and select **Providers**, in the **Agents** group.
2. Select **AI gateway** ("Use models through your own gateway."). Once you have a gateway, the row reads "Add another gateway, such as OpenRouter or LiteLLM."
3. Select **Add gateway**.
4. Choose your gateway: **OpenRouter**, **Vercel AI Gateway**, **Requesty**, **IBM Bob**, or **LiteLLM**. For any other gateway, choose **Custom gateway URL**.
5. Enter the **Gateway URL** if the app asks for it, then your **API key**. For a hosted gateway, **Get a key from** followed by its name opens the page where you create one.
6. Select **Connect**. The app checks the key and reads the gateway's list of models.
7. Change the **Name** if you like, and turn on the models you want, up to 100. If a model you want isn't listed, select **Add model manually**.
8. Select **Save**.

The model picker has a tab for each gateway, named for it. You can add up to 10 gateways. Each needs its own name, so a second LiteLLM gateway starts as "LiteLLM 2". When you reach the limit, **Gateways** shows "10 of 10" and **Add gateway** goes away.

If you aren't signed in, the app sets up one gateway for this computer, with no **Add gateway** step. When you sign in, it moves to your account if your account has no gateway or one with the same URL. If your account has a different gateway, **Settings** shows "This computer has a different AI gateway", with **Keep my account's** and **Use this computer's gateway**.

## Manage your gateways

To manage them later, open **Settings** and select **AI gateway** under **Personal**. An organization's gateways have their own **AI gateway** page under the organization's name. The **Gateways** list has a row for each gateway, with its address and how many models it has. The row also says whether this computer has its key: **Key ready** or **Add your key**. It shows **Replace your key** when the gateway refused the saved key.

- The switch on a row turns that gateway on or off.
- One gateway is the **Default**, listed first. To change it, open the row's menu and select **Make default**. You can't make a gateway that's off the default. When you turn off or remove the default, the next gateway that's on takes its place, and the page says so.
- Expand a row, or select **Edit** in its menu, to rename the gateway and see its **Models**. You can also change its **API key** there (**Your API key** on an organization's gateway). **Refresh models** adds models your gateway started offering after you set it up.
- **Remove gateway**, in the row's menu or at the bottom of the expanded row, deletes the gateway's URL, models, and saved keys. Chats that use its models need another model.

To change a model's settings, expand its gateway and select **Edit** beside the model, under **Models**. **Edit model** has these settings:

- **Harness** sets whether **Claude** or **Codex** runs the model.
- **Context window** is the number of tokens the model can read at once. Codex uses it to decide when to compact a chat. See [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching).
- **Thinking levels** are the effort levels the model picker offers for the model.
- **Flat tool schema** sends simpler tool definitions. Turn it on if the model fails on tool calls.

## Choose where they work

The **Where they work** card applies to every gateway that's on:

- **Use on this computer** lets desktop chats use your gateways. It starts on.
- **Use in cloud chats** appears if your account has cloud chats. Cloud chats use your default gateway only, so the other gateways that are on show **Not in cloud chats yet**.
- **Use only my AI gateways** hides every other model, including AI credits, everywhere. Other models leave the picker. A chat already on one of them shows "You chose to use only your AI gateway. Pick one of its models, or add its key in Providers."

If your account uses an older server, the page shows one gateway with its own switches instead of a list.

## Share gateways with your organization

Owners and admins set up an organization's gateways the same way, from **AI gateway** in the organization's settings. Turn on **Offer to members** to make every gateway that's on available to members. To keep members on these gateways alone, select **Policies** on the **Route all models through these gateways** row. Then turn on **Require members to use only the AI gateway**.

Each member then adds their own key. In **Settings** under **Providers**, each of the organization's gateways has its own row that says how many models it has. Enter your key in **API key** on that row.

## Which agents can use a gateway

Gateway models run on the Claude or Codex harness, whichever you set in **Edit model**. Claude's own side requests, such as subagents, go to the same gateway. Cursor, GitHub Copilot, Antigravity, and local Ollama models don't use a gateway.

Claude chats on a gateway can't use claude.ai connectors, such as Slack and Linear, because Claude Code turns them off when another sign-in is used. The chat shows a notice. Select **Manage connections** to connect those tools through the app instead.

## Who pays

Your gateway bills the account its API key belongs to. Gateway chats don't need an AI credits balance and don't count toward your Claude or ChatGPT usage limits. If the gateway fails, the chat doesn't move to AI credits or your subscription on its own.

## Next steps

- [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching)
- [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
