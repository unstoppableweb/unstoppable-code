---
title: 'Choose which account a chat uses'
description: 'Pin one Multi-account proxy account to a chat, or run a Claude chat on your own Claude sign-in, and see what the chat does at a limit.'
date: 2026-12-20
updated: 2026-12-28
author: drew-steadman
category: accounts-and-billing
keywords:
  - pin a proxy account
  - use a specific claude account
  - keep a chat on one subscription account
  - use my own claude sign-in with the proxy
  - claude login direct
heroImage: /support/accounts-and-billing/choose-which-account-a-chat-uses/hero.png
draft: false
---

When the Multi-account proxy runs your chats, it picks an account for each one. You can choose instead, one chat at a time. Pin a proxy account to the chat, or run a Claude chat on your own Claude sign-in.

## Before you start

- **Desktop app only.** You choose in the desktop app's composer.
- Set up the proxy and add its accounts. See [Use several subscription accounts](/support/accounts-and-billing/use-several-subscription-accounts).

## Pin an account to a chat

1. In the chat, select the usage control in the composer.
2. Find the account cards under **Proxy accounts**. In a Claude chat, the section is called **Accounts**, and the cards are under **Multi-account proxy**. If no cards show, select the section's name to open it.
3. Select the pin on an account's card. Its tooltip reads "Pin to this chat".

The line under the cards now starts with "Pinned to" and ends with "This chat only." To undo it, select the pin again or choose **Automatic**. If the agent is replying, the line reads "After this reply:" until that reply ends on the account it started on. Then your choice applies. In versions after 1.36.1, the same goes for a spoken reply.

A pin is not the same as **Keep a chat on one account** in the proxy's settings. That setting keeps a chat on the account it started on until that account reaches a limit. A pin chooses the account, and the chat doesn't move on its own.

A pin works like this:

- It applies to that chat only. There's no pin for a project or for all chats.
- It stays after you restart the app.
- It covers the chat's turns, its helper agents, and the agent's background calls, such as compacting a long conversation.
- In version 1.36.1, it doesn't cover spoken replies, which stay on **Automatic**. In versions after 1.36.1, it pays for them only if your **Voice agent model** is from the same provider. Otherwise, they're paid for as in a chat with no pin.
- The app's own small tasks stay on **Automatic**. These include branch names, commit messages, summaries, and the chat's title.

Some accounts can't be pinned. Their pin's tooltip reads "Can't pin this account", and the card says why. For example, the account is turned off, or another account shares its model prefix.

The first pin may give that account its own model prefix in the proxy. On a server, everyone who uses it sees that prefix. Chats on **Automatic** work as before.

## Use your Claude sign-in for one chat

In a Claude chat, **Accounts** also offers **Claude login**. Choose it to run that one chat on the Claude account signed in on this computer, outside the proxy. The line under the cards reads "Using Claude login · This chat only."

With **Claude login**, the chat can use your claude.ai connectors, such as Slack and Linear. Codex chats don't have this choice.

In version 1.36.1, spoken replies don't follow this choice. In versions after 1.36.1, while the proxy runs Codex, spoken replies in a **Claude login** chat need a Claude **Voice agent model**. With a Codex one, the app asks you to choose a Claude model. An account you pinned in that chat earlier, for Codex, doesn't pay for them.

Sometimes the choice is off, and the app says why:

- Claude isn't signed in on this computer. Select **Log in to Claude**.
- Your organization requires its AI gateway.
- The chat's model runs only on AI credits.

## When the chosen account can't take work

A pinned chat doesn't move to another account. When its account reaches its limit, the card shows **Limit reached**, and the chat waits for that account. To continue sooner, choose another account or **Automatic**. In versions after 1.36.1, voice doesn't wait longer than a minute. If the account isn't back by then, voice can't answer.

When the pinned account has another problem, the card names it, and the chat sends nothing to another account until you choose again:

- **Account removed** or **Account turned off**: the account was removed from the proxy, or turned off there.
- **Login needed**: the account needs a new sign-in.
- **Account replaced**: the account pinned under that name was replaced on the proxy.
- **No route to this account**: the proxy no longer has a route to that account alone.
- **On another proxy**: the account is on a proxy this computer is no longer connected to.
- **Couldn't check the account**: the app couldn't reach the proxy to check the account. For some pins, it also means the app couldn't confirm for over 10 minutes that only this account has its route on the proxy. Then the chat's requests pause until the app confirms it or you choose another account or **Automatic**.

If the proxy can't be reached, rejects the key, or is stopped, a pinned chat stops and says "the account proxy can't take its work now". It doesn't fall back to your own sign-in or to AI credits. Check the proxy, or choose **Automatic**.

A chat on **Claude login** doesn't move to the proxy or to AI credits. If Claude is signed out on this computer, the chat sends nothing until you sign in again or choose another option.

A few settings take priority:

- **Use AI Credits** in a chat's model picker runs a pinned chat on AI credits. In version 1.36.1, its spoken replies use them only when nothing else can pay. In versions after 1.36.1, credits pay for those too. A chat on **Claude login** stays on your Claude sign-in.
- When you turn off **Use for Claude** or **Use for Codex**, those chats run as they would without the proxy. Their choices wait until the proxy runs them again.
- When your organization requires its AI gateway, the gateway runs the chat.

## Next steps

- [Use several subscription accounts](/support/accounts-and-billing/use-several-subscription-accounts)
- [Track usage and costs](/support/accounts-and-billing/track-usage-and-costs)
- [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits)
