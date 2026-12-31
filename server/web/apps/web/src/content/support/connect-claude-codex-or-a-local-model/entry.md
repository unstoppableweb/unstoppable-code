---
title: 'Connect your AI models'
description: 'Sign in to Claude, Codex, or Cursor in Settings under Providers, run hosted models on AI credits, connect an AI gateway, or set up Ollama.'
date: 2026-10-05
updated: 2026-12-28
author: aaron-quirk
category: agents-and-models
keywords:
  - connect Claude account
  - connect Codex account
  - use ChatGPT subscription
  - Ollama local models
  - run models with AI credits
  - llm provider settings
heroImage: /support/agents-and-models/connect-claude-codex-or-a-local-model/hero.png
draft: false
---

Agents in Unstoppable Code run on the model you choose. There are four ways to run models:

- **Your own subscription.** [Use your Claude, ChatGPT, or Cursor subscription](/products/bring-your-own-subscription) by signing in to Claude, Codex, or Cursor.
- **AI credits.** Run hosted models with credits from your Unstoppable Code account.
- **An AI gateway.** Run models through your own gateway, such as OpenRouter or LiteLLM, billed by the gateway.
- **Local models.** Run models on your own computer with [Ollama](https://ollama.com).

All of them live in **Settings** under **Providers**, in the **Agents** group. Providers you've set up are listed under **Connected**, and the rest under **Available**. Besides Claude and Codex, the page lists other providers, such as Cursor, GitHub Copilot, OpenCode, and Antigravity, when your computer can run them.

## Before you start

- **Desktop app only.** Provider sign-ins, gateway keys, and Ollama all live on your computer, so you set them up in the desktop app.
- To use AI credits, [sign in to your account](/support/accounts-and-billing/sign-in-to-your-account). AI credits belong to your Unstoppable Code account.

## Sign in to Claude or Codex

1. Open **Settings** and select **Providers**.
2. Find the **Claude** or **Codex** row and select **Log in**.

For Claude, the app opens a **Connect Claude** dialog and your browser. Finish signing in there, and the dialog updates when you're done. If it doesn't, open **Trouble logging in?** and follow the steps to paste a code.

For Codex, the app opens a **Connect Codex** dialog and your browser. Finish signing in there. If the browser does not open, select **Open browser**. To sign in with a code instead, select **Use a device code**. If Codex work is running, the dialog first asks to pause it: select **Pause work and log in**, and check **Use a device code** first if you want a code.

When you're signed in, the row shows your account and plan. To switch accounts, select **Change account**. To open the provider's own settings, select **More actions** on its row, then **Settings**.

## Connect Cursor

1. Open **Settings** and select **Providers**.
2. Select the **Cursor** row. The app connects its own copy of Cursor, separate from any Cursor you installed.
3. Finish signing in with your browser.

When you're connected, the row shows the account you're signed in as. Your Cursor models appear under **Cursor** in the model picker. They run on your Cursor plan and its usage limits, not on AI credits. To use a different Cursor account, select **Change account**.

Grok is merged with Cursor. If you only have a Grok account, select the **Grok** row to unify your accounts on Cursor's site, then connect Cursor.

## Run models on AI credits

Hosted models run on AI credits, so they don't need a subscription of your own. In the model picker, a model that runs on credits shows **AI Credits** on its row.

To get credits and see what happens when a provider limit runs out, see [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

## Connect an AI gateway

Select **AI gateway** ("Use models through your own gateway.") on the **Providers** page. Select **Add gateway** if you see it, then choose your gateway and enter its API key. You can add up to 10 while signed in. For the full steps, see [Connect an AI gateway](/support/agents-and-models/connect-an-ai-gateway).

## Set up Ollama for local models

1. Open **Settings** and select **Providers**.
2. If Ollama isn't set up yet and its row reads "Installs Ollama · Models that run on this computer", select the row. The app installs Ollama for you.
3. To open Ollama's settings, select the **Ollama** row once it's set up. Before then, select **More actions** on the row, then **Settings**. Under **Mode**, choose:
   - **Managed by Unstoppable Code** starts Ollama when a local model is needed.
   - **Manual server** leaves Ollama to you. The app connects to your local server and never starts or stops it. Select **Download Ollama** to install it yourself, then start the server.
4. If the app can't find Ollama in managed mode, select **Detect again** under **Existing installation**.
5. On the **Server** row, select **Test connection** to confirm the app can reach Ollama.

## Add a local model

In Ollama's settings, the **Models** row lists what you already have. To add one:

1. Select **Pull model**.
2. Select **Ollama model list** and find the model you want.
3. Enter its exact name, such as `llama3:8b`, and select **Pull**.

## Next steps

- [Start your first project](/support/getting-started/start-your-first-project), so agents have something to work in.
- [Start your first task](/support/getting-started/start-your-first-task) with the model you connected.
- [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode) to control what agents can do without asking.
