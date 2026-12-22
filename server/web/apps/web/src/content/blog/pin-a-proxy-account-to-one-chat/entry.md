---
title: 'Pin a proxy account to one chat in Unstoppable Code (2026)'
seoTitle: 'Pin a proxy account to one chat in Unstoppable Code'
description: 'Pin a proxy account to one chat on desktop. See where to click, when the change takes effect and what to do if that account hits a limit.'
date: 2026-12-21
author: aaron-quirk
tags: [developer-tools, ai-agents]
keywords:
  [
    'pin a proxy account to one chat',
    'Claude account per chat',
    'Codex account routing',
  ]
heroImage: /blog/pin-a-proxy-account-to-one-chat/cover.webp
draft: false
---

**In Unstoppable Code desktop v1.34.0, open the usage indicator in a chat that uses the multi-account proxy and click the pin beside the account you want.** That choice applies only to the open chat. Other chats keep their own settings.

## Short answer

The proxy picks an account to handle requests from a Claude or Codex chat. You can leave that decision to the proxy or choose a specific account yourself.

| What you want                                     | What to select                       |
| ------------------------------------------------- | ------------------------------------ |
| Let the proxy pick for this chat                  | **Automatic**                        |
| Send this chat’s requests to a particular account | **Pin to this chat** on that account |
| Move the chat to another eligible account         | The pin beside the new account       |

![One chat pinned to the Work account while a second stays on Automatic](/blog/pin-a-proxy-account-to-one-chat/chat-scope.webp)

## Which chats have a pin?

Start in Settings under **Providers**. Open **Multi-account proxy**. This is an optional connection to CLIProxyAPI, the software that routes requests to the accounts you’ve added. If you normally sign in directly to one provider, that sign-in alone won’t give you a list of proxy accounts.

With the proxy connected, check **Use the account proxy**. Under **Proxy routing**, check **Use for Claude** or **Use for Codex**, depending on which provider runs the chat. These switches apply to the device. If the chat already runs through the proxy and you can see the accounts in its usage panel, skip this step and leave the device settings alone.

There’s a similarly named setting here that’s easy to confuse with a pin. **Keep a chat on one account** keeps using the account the proxy picked until it reaches a limit. Then the proxy can switch accounts. A pin tells it exactly which account to use, even if that means waiting.

![Device routing switches and the separate pin inside a chat](/blog/pin-a-proxy-account-to-one-chat/routing-controls.webp)

## How to tell which account will handle the next message

Suppose you’re [running two coding agents in parallel](/blog/categories/education/article/how-to-manage-parallel-agents). One chat is reviewing a change for work. You want that review to use the account labeled Work, and you’re happy to let the proxy pick for the other chat.

Look near the send button in the review chat’s message box for the usage meter. It often looks like a small ring. Click the meter and read the line below the account cards. If you see **Automatic · Last used** followed by Work, you know which account handled the last request. You haven’t chosen one for the next request yet.

Find Work in the list. Hover over the pin icon beside it and look for **Pin to this chat**. Click once. The icon fills in, and the line below the cards should now read **Pinned to Work · This chat only.**

Already waiting for a reply? Look for **After this reply** followed by the new choice. The current reply finishes on the account that started it. Wait for the pinned status before sending the next message if you want to check that the change took effect.

![Last used describes the previous request. Pinned to Work shows the choice for the next one.](/blog/pin-a-proxy-account-to-one-chat/account-status.webp)

## What happens when the pinned account hits a limit?

The review waits. Even if another account has room, the proxy won’t move the pinned chat over on its own.

If the review needs to stay on Work, leave the pin in place. To continue sooner, open the usage indicator again and choose another available account. If either account will do, select **Automatic**. You can also click the filled pin to clear it.

Going back to Automatic can still send the next request to Work. You’ve given the proxy the choice again, so seeing Work under **Last used** doesn’t mean the pin is still on.

## Frequently Asked Questions

**Can I pin an account this chat hasn’t used before?** Yes. You can choose an eligible account from the list even if another account handled every previous request.

**Does pinning switch a Claude chat to Codex?** No. Choosing between Claude Code and Codex determines which tool runs the chat. The pin selects an account for that tool.

**Can I undo a pin without starting a new chat?** Yes. Click the filled pin in the same chat. Its tooltip reads Pinned to this chat. Click to unpin.

## Sources

- CLIProxyAPI project and supported providers, accessed December 21, 2026.
- Anthropic, Claude Code authentication, accessed December 21, 2026.
- OpenAI, Codex authentication, accessed December 21, 2026.
