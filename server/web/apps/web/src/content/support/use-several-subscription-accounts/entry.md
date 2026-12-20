---
title: 'Use several subscription accounts'
description: 'The Multi-account proxy runs Claude and Codex chats on several subscription accounts, switches accounts at a limit, and lets you pin a chat to one account.'
date: 2026-12-17
updated: 2026-12-20
author: drew-steadman
category: accounts-and-billing
keywords:
  - multiple or two claude accounts
  - second claude or codex account
  - more than one chatgpt subscription
  - switch accounts at usage limit
  - choose which account a chat uses
  - claude.ai connectors unavailable
heroImage: /support/accounts-and-billing/use-several-subscription-accounts/hero.png
draft: false
---

The **Multi-account proxy** runs your Claude and Codex chats on several subscription accounts, so work continues on another account when one reaches its limit. A chat you pin to one account waits for that account instead. The proxy is CLIProxyAPI, an open-source program that runs on your computer or on a server you run, never on Unstoppable servers. When it runs on your computer, the proxy saves each account's sign-in in the app's data folder itself, and the app doesn't encrypt them.

## Before you start

- **Desktop app only.** You set up the proxy and its accounts in the desktop app.
- Check your provider's terms. The app warns: "Using a subscription outside its provider's apps can break their terms and get it suspended."
- Only Claude and Codex chats use the proxy. Chats on Cursor, OpenCode, Copilot, Antigravity, Ollama, and AI gateway models don't.

## Set up the proxy

1. Open **Settings** and select **Providers**.
2. Select **Multi-account proxy**.
3. Under **Runs on**, choose **This device** or **A server**.
4. For **This device**, select **Download and start**. The app downloads CLIProxyAPI and runs it on this computer only. **Start with the app** is on, so the proxy starts and stops with the app.
5. For **A server**, enter your CLIProxyAPI server's **Server URL** and **Management key**, then select **Connect**. The server needs version 8 or later, an https:// address, and remote management turned on.

If you see **Turn on the account proxy** instead, select it first.

## Add accounts

With the proxy on this device, go to **Add an account**, select **Add account**, and choose Claude or Codex. Finish signing in in your browser. Repeat for each account.

With a server, sign the accounts in on the server. They appear in the app within a minute.

**Proxy accounts** lists each account with its plan, **5-hour limit**, and **Weekly limit**. Use an account's **Account actions** menu to **Turn off** the account or **Remove from proxy**.

## Choose how the proxy routes work

Under **Proxy routing**:

- **Use for Claude** and **Use for Codex** send that agent's chats, subagents, and workflow steps through the proxy. Both are on.
- **Keep a chat on one account** is on. A chat switches accounts only when its account reaches a limit. A Claude chat's helper agents may use another account. If a server has session affinity off, this switch stays off. Turn it off to let the proxy pick an account for each request. Claude chats may still stay on one account, because the proxy can recognize Claude Code's own session.
- **Account order** sets how the proxy picks an account:
  - **Round robin** sends each request to the next ready account. This is the proxy's default.
  - **Weighted round robin** spreads requests by each account's weight. The app has no weight setting. On a server, weights come from its CLIProxyAPI config. On **This device**, there's no way to set weights.
  - **Fill first** uses one account until it reaches a limit.

On a server, **Account order** applies to everyone who uses that server.

## Choose the account for one chat

A chat starts on **Automatic**, and the proxy picks its account with the settings above. From the usage control in the composer, you can pin one account to a chat instead. In a Claude chat, you can also choose **Claude login** to run it on your own Claude sign-in. Both choices apply to that chat only. See [Choose which account a chat uses](/support/accounts-and-billing/choose-which-account-a-chat-uses).

## When an account reaches its limit

When the account of a chat on **Automatic** reaches its limit, the proxy moves the chat to another ready account. The chat keeps its conversation, and a line in the chat says so, such as "Work account reached its usage limit. Continued on Team account."

When no account is ready, a chat on **Automatic** waits and continues on its own once an account is back. If every account is turned off, signed out, or missing, the chat shows **The multi-account proxy can't run this chat.** Select **Open proxy settings** to fix the accounts, or turn off **Use for Claude** or **Use for Codex**.

A pinned chat doesn't move. It waits for its own account, as [Choose which account a chat uses](/support/accounts-and-billing/choose-which-account-a-chat-uses) explains.

## AI credits and the proxy

**When a usage limit is reached** set to **Use credits automatically** covers only your own Claude or Codex sign-in. Proxy accounts never fall back to AI credits. To run one chat on credits anyway, turn on **Use AI Credits** in its model picker, which takes priority over the proxy and over a pin.

If the proxy can't be reached, rejects the key, or is stopped, a chat on **Automatic** uses your own sign-in instead. A pinned chat stops and sends nothing elsewhere.

## claude.ai connectors

Claude chats through the proxy can't use claude.ai connectors, such as Slack and Linear. Claude Code turns them off when another sign-in is used, and the chat shows **claude.ai connectors unavailable in this chat**. To use them in one Claude chat, choose **Claude login** for it. To use those tools in every chat, select **Manage connections** and connect them in Unstoppable Code. Codex chats are not affected.

## What passes through the proxy

Every request from a routed chat, including your prompts, code, and tool results, goes through the proxy to the provider. What a server logs depends on how its owner set it up.

## Next steps

- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
- [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server)
