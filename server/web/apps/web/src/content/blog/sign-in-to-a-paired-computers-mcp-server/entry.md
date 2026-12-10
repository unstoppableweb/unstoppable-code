---
title: 'Sign in to an MCP server on a paired computer'
seoTitle: 'Sign in to an MCP server on a paired computer'
description: 'Authorize an MCP server on a paired desktop from the computer in front of you. See where the browser opens and where the token stays, new in 1.30.0.'
date: 2026-12-09
author: nick-shatilo
tags: [ai-agents, developer-tools]
keywords:
  - sign in to mcp server on another computer
  - remote mcp oauth paired computer
  - paired desktop mcp authorization
  - unstoppable code mcp sign in
heroImage: /blog/sign-in-to-a-paired-computers-mcp-server/cover.webp
draft: false
---

**In Unstoppable Code 1.30.0, you can sign in to an MCP server on a paired desktop using the browser on the computer in front of you.** The paired desktop keeps the authorization.

## Short answer

| What happens                     | Where it happens                        |
| -------------------------------- | --------------------------------------- |
| Choose the MCP server            | In the paired computer’s desktop window |
| Review the service’s permissions | In your own browser                     |
| Save the access token            | On the computer that runs the agent     |

## How do I start the sign-in from the computer in front of me?

An MCP server connects an agent to tools through the Model Context Protocol. Some services ask you to grant that access through a browser. That’s OAuth. Before 1.30.0 that step had to happen on the computer running the agent. In 1.30.0 you can do it on the paired desktop you're sitting at.

Both computers need to be on 1.30.0, signed in to the same account and paired through Remote control. On the computer in front of you, pick the other computer in the sidebar picker to open it in its own window.

1. In that window, open the MCP servers section for the agent’s chat.
2. Find the server that needs authorization.
3. Choose **Log in**. The service's authorization page opens in your own browser, not the other computer's.
4. Read the permissions and complete the sign-in there.

Once you approve access, the computer that runs the agent finishes signing in. You can leave the server configured there.

![An MCP server row before and after authorization](/blog/sign-in-to-a-paired-computers-mcp-server/mcp-row.webp)

## Frequently Asked Questions

**Where does the token go?**

It stays on the computer that runs the agent. If you open a service’s sign-in page from your laptop while the agent is working on a paired desktop across town, the desktop still receives and stores the access token.

**Can I start from my phone?**

Use the desktop app. The phone and browser views can’t start this sign-in. The paired computer also needs its own desktop window. The combined one-window view doesn’t offer this action.

**Why does the app say “Update that computer to sign in from here”?**

The paired computer has to support remote MCP sign-in before it can send the authorization page to your browser. Update the other computer first.

If you've never set up a second paired desktop, the paired-plan guide walks through what the sidebar picker shows. For a primer on the protocol itself, see what an MCP is and why coding agents need one.

## Sources

- [Model Context Protocol authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), November 2025.
- [OAuth 2.0 authorization framework](https://www.rfc-editor.org/rfc/rfc6749), October 2012.
- [OAuth for native apps](https://www.rfc-editor.org/rfc/rfc8252), October 2017.
