---
title: 'Unstoppable Code vs Agent of Empires (2026): Replying From Your Phone'
seoTitle: 'Unstoppable Code vs Agent of Empires: Phone Access'
description: 'Compare how to follow and reply to a running coding agent from your phone using Unstoppable Code Remote Control or the Agent of Empires web dashboard.'
date: 2026-12-13
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires phone access',
    'reply to coding agent from phone',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-remote-access/cover.webp
draft: false
---

**If you need to answer a coding agent between meetings, pick Unstoppable Code to reply in its mobile chat. Pick Agent of Empires if you want to work in the agent’s existing terminal from your phone browser.** [Unstoppable Code mobile app][mobile] · [Agent of Empires web dashboard][web]

You’ve asked an agent to update a CSV importer. On your way to a meeting, you notice it’s waiting to hear which date format to accept. You already have the answer in the issue. The job is to send that answer to the session you started at your desk.

## The Short Answer

| What you need                          | Unstoppable Code                                                     | Agent of Empires                                               |
| -------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------- |
| Open the existing session              | Find the task in the paired mobile app                               | Find the session in the web dashboard                          |
| Send your answer                       | Send a chat message                                                  | Enter your reply at the agent’s prompt in the browser terminal |
| Prepare for access away from your desk | Pair the app and leave the desktop online with Unstoppable Code open | Make a writable dashboard reachable from your phone            |

[Unstoppable Code Remote Control][remote] · [Agent of Empires dashboard setup][setup] · [Terminal view guide][terminal]

## Which one should you pick?

### Reply in the Unstoppable Code phone app

Before you leave, enable Remote Control in the desktop app and pair the mobile app with that computer. Leave the desktop online with Unstoppable Code running. On your phone, open the importer task and read the question in the chat. Send your answer as a message, for example, “Accept YYYY-MM-DD and reject dates with slashes.” The agent handling that desktop task receives the reply. [Unstoppable Code mobile app][mobile] · [How Unstoppable Code works][code]

### Reply in the Agent of Empires browser terminal

Set up dashboard access before you leave. The [dashboard setup guide][setup] covers HTTPS access via a tunnel and the credentials you’ll need on your phone. Open the dashboard in your phone browser and select the importer’s terminal session. When the agent is waiting at its prompt, enter the date-format instruction there. [Web dashboard][web] · [Terminal view guide][terminal]

## Frequently Asked Questions

**How do I reconnect after my phone loses its connection?** Once you’re back online, reopen the Unstoppable Code chat while the desktop is reachable. In Agent of Empires, the terminal session stays alive when the browser disconnects. The dashboard can reconnect when the connection returns. [How Unstoppable Code works][code] · [Terminal view guide][terminal] · [Dashboard setup][setup]

**Can I watch an Agent of Empires session without sending input?** Yes. Start the dashboard with --read-only to watch an existing terminal session. The dashboard blocks terminal input in that mode. [Terminal view guide][terminal]

## Related reading

- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Checking on agents from a phone](/blog/categories/ai-agents/article/how-i-check-on-my-agents-from-my-phone)

## Sources

- Unstoppable Code’s [mobile app][mobile], [Remote Control][remote] and [getting-started guide][code], checked December 13, 2026.
- Agent of Empires’ [web dashboard][web], [dashboard setup guide][setup] and [terminal view guide][terminal], checked December 13, 2026.

[mobile]: https://unstoppable.ai/products/mobile-app
[remote]: https://unstoppable.ai/products/remote-control
[code]: https://unstoppable.ai/support/getting-started/how-unstoppable-code-works
[web]: https://www.agent-of-empires.com/web/
[setup]: https://www.agent-of-empires.com/guides/web-dashboard/
[terminal]: https://www.agent-of-empires.com/guides/web/terminal/
