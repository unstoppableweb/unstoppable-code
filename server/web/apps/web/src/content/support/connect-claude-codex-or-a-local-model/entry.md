---
title: 'Connect your AI models'
description: 'Sign in to Claude, Codex, or Cursor, run hosted models on AI credits, or set up Ollama to run models on your own computer.'
date: 2026-10-05
updated: 2026-11-03
author: aaron-quirk
category: agents-and-models
keywords:
  - connect Claude account
  - connect Codex account
  - use ChatGPT subscription
  - Ollama local models
  - run models with AI credits
heroImage: /support/agents-and-models/connect-claude-codex-or-a-local-model/hero.png
draft: false
---

Agents in Unstoppable Code run on the model you choose. There are three ways to run models:

- **Your own subscription.** [Use your Claude, ChatGPT, or Cursor subscription](/products/bring-your-own-subscription) by signing in to Claude, Codex, or Cursor.
- **AI credits.** Run hosted models with credits from your Unstoppable Code account.
- **Local models.** Run models on your own computer with [Ollama](https://ollama.com).

## Before you start

- **Desktop app only.** Ollama runs models on your own computer, so you set it up in the desktop app.
- To use AI credits, [sign in to your account](/support/accounts-and-billing/sign-in-to-your-account). AI credits belong to your Unstoppable Code account.

## Sign in to Claude or Codex

1. Open **Settings** and go to **Accounts**.
2. In the **LLM provider** section, find the **Claude** or **Codex** row.
3. Select **Sign in**.

![Accounts settings. The Unstoppable Code Cloud account is signed in, with Use an API key instead, Disconnect, and Change account. Below it, in the LLM provider section, Claude is signed in and offers Change account, Codex offers Sign in, Cursor offers Connect Cursor, with Only have a Grok account? below it](/support/agents-and-models/connect-claude-codex-or-a-local-model/provider-accounts.png)

For Claude, the app opens a **Connect Claude** dialog. Follow the steps in the terminal it shows.

For Codex, the app opens a **Connect Codex** dialog and your browser. Finish signing in there. If the browser does not open, select **Open browser**. To sign in with a code instead, select **Use a device code**. If Codex work is running, the dialog first asks to pause it: select **Pause work and sign in**, and check **Use a device code** first if you want a code.

When you're signed in, the row shows your account and plan. To switch accounts, select **Change account**.

## Connect Cursor

1. Open **Settings** and go to **Accounts**.
2. In the **LLM provider** section, find the **Cursor** row and select **Connect Cursor**.
3. The app downloads its own tested copy of Cursor. Your existing Cursor installation keeps its own updates.
4. Finish signing in with your browser. If you're already signed in to Cursor on this computer, the app uses that sign-in.

When you're connected, the row shows the account you're signed in as. Your Cursor models appear under **Cursor** in the model picker. They run on your Cursor plan and its usage limits, not on AI credits. To use a different Cursor account, select **Change account**.

Grok is merged with Cursor. If you only have a Grok account, select **Only have a Grok account?** under the Cursor row, then **Unify accounts**. Merge the accounts in your browser, then connect Cursor.

## Run models on AI credits

Hosted models run on AI credits, so they don't need a subscription of your own. In the model picker, a model that runs on credits shows **AI Credits** on its row. If you aren't signed in, a model that needs an account shows **Sign in** instead. Claude and Codex models can also run on credits when you aren't signed in to that provider.

To get credits and see what happens when a provider limit runs out, see [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).

## Set up Ollama for local models

1. Open **Settings** and go to **Ollama**.
2. Under **Mode**, choose how Ollama runs:
   - **Managed by Unstoppable Code** starts Ollama when a local model is needed, and stops only the server process the app started.
   - **Manual server** leaves Ollama to you. The app connects to your local server and never starts or stops it.
3. If you chose **Managed by Unstoppable Code** and the app shows **Ollama isn't installed**, select **Install Ollama**. If Ollama is already on your computer, select **Detect again** under **Existing installation**.
4. If you chose **Manual server**, select **Download Ollama** to install it yourself, then start the server.
5. Under **Server**, select **Test connection** to confirm the app can reach Ollama.

## Add a local model

Under **Models**, **Installed models** lists what you already have. To add one:

1. In the **Pull model** section, select **Ollama model list** and find the model you want.
2. Enter its exact name under **Model name**, such as `llama3:8b`.
3. Select **Pull**.

![The Models section of Ollama settings listing three installed models, above the Pull model section with the Ollama model list link, a model name, and a Pull button](/support/agents-and-models/connect-claude-codex-or-a-local-model/ollama-models.png)

## Next steps

- [Choose an approval mode](/support/agents-and-models/choose-an-approval-mode) to control what agents can do without asking.
- [Start your first task](/support/getting-started/start-your-first-task) with the model you connected.
