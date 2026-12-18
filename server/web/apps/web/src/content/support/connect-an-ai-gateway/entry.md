---
title: 'Connect an AI gateway'
description: 'Run models through your own AI gateway, such as OpenRouter or LiteLLM. The gateway bills its own account, not AI credits or your subscription.'
date: 2026-12-17
author: drew-steadman
category: agents-and-models
keywords:
  - ai gateway
  - openrouter api key
  - litellm
  - bring your own api key
  - organization ai gateway
  - use only my ai gateway
heroImage: /support/agents-and-models/connect-an-ai-gateway/hero.png
draft: false
---

An AI gateway is a service, such as OpenRouter or LiteLLM, that offers many models through one URL and one API key. Connect yours and its models appear in the model picker. Chats on those models are billed by your gateway, so they don't use AI credits or your Claude or ChatGPT subscription.

## Before you start

- **Desktop app only.** You set up the gateway in the desktop app. Each computer keeps its own encrypted copy of the gateway's API key, and chats in the desktop app send their requests straight to the gateway, not through Unstoppable servers. Whoever runs the gateway can see everything sent through it.
- If your account has cloud chats, the gateway's page also has a **Cloud chats** section, where you can save a key for them. Unstoppable stores that key, and cloud chats send their requests to your gateway from Unstoppable servers.
- Have your gateway's URL and an API key ready. For an organization's gateway, you need to be an owner or admin of the organization.

## Set up your gateway

1. Open **Settings** and select **Providers**, in the **Agents** group.
2. Select **AI gateway** ("Use models through your own gateway.").
3. Choose your gateway: **OpenRouter**, **Vercel AI Gateway**, **Requesty**, **IBM Bob**, or **LiteLLM**. For any other gateway, choose **Custom gateway URL**.
4. Enter the **Gateway URL** if the app asks for it, then your **API key**. For a hosted gateway, **Get a key from** followed by its name opens the page where you create one.
5. Select **Connect**. The app checks the key and reads the gateway's list of models.
6. Change the **Name** if you like, and turn on the models you want, up to 100. If a model you want isn't listed, select **Add model manually**.
7. Select **Save**.

The gateway's models appear in the model picker on a tab named for your gateway.

## Change a model's settings

To manage your gateway later, open **Settings** and select **AI gateway** under **Personal**. An organization's gateway has its own **AI gateway** page under the organization's name. Under **Models**, select **Edit** on a model to open **Edit model**:

- **Harness** sets whether **Claude** or **Codex** runs the model.
- **Context window** is the number of tokens the model can read at once. Codex uses it to decide when to compact a chat. See [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching).
- **Thinking levels** are the effort levels the model picker offers for the model.
- **Flat tool schema** sends simpler tool definitions. Turn it on if the model fails on tool calls.

Select **Refresh models** to add models your gateway started offering after you set it up.

## Choose where it works

- The **AI gateway** switch at the top turns your gateway on or off.
- **Where it works** shows the state on **This computer**, and on **Cloud chats** if your account has them: **Active**, **Add a key**, **Add a new key**, **Key is for an old URL**, or **Off**. Turn off **Use on this computer** or **Use in cloud chats** to stop using the gateway in that place only.
- **Use only my AI gateway** blocks every other model in your own chats. Other models leave the picker. A chat already on one of them shows "You chose to use only your AI gateway. Pick one of its models, or add its key in Providers."
- **Remove AI gateway** deletes the gateway's URL, models, and saved keys. Chats that use its models need another model.

## Share a gateway with your organization

Owners and admins set up an organization's gateway the same way, from **AI gateway** in the organization's settings. Turn on **Offer to members** to make its models available. To keep members on the gateway alone, turn on **Require members to use only the AI gateway** under **Policies**.

Each member then adds their own key. In **Settings** under **Providers**, the organization's gateway has its own row that says how many models it has. Enter your key in **API key** on that row.

## Which agents can use a gateway

Gateway models run on the Claude or Codex harness, whichever you set in **Edit model**. Claude's own side requests, such as subagents, go to the same gateway. Cursor, GitHub Copilot, Antigravity, and local Ollama models don't use a gateway.

Claude chats on a gateway can't use claude.ai connectors, such as Slack and Linear, because Claude Code turns them off when another sign-in is used. The chat shows a notice. Select **Manage connections** to connect those tools through the app instead.

## Who pays

Your gateway bills the account its API key belongs to. Gateway chats don't need an AI credits balance and don't count toward your Claude or ChatGPT usage limits. If the gateway fails, the chat doesn't move to AI credits or your subscription on its own.

## Next steps

- [AI gateway limits, context windows, and caching](/support/agents-and-models/ai-gateway-limits-context-windows-and-caching)
- [Move a chat to another provider](/support/agents-and-models/move-a-chat-to-another-provider)
- [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model)
