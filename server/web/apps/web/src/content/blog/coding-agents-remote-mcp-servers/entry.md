---
title: 'Which coding agents can connect to a remote MCP server?'
seoTitle: '7 Coding Agents for Remote MCP Servers'
description: 'Compare remote MCP setup in seven coding tools, including where the connection is stored, how sign-in works, and how to verify a ticket lookup.'
date: '2026-11-30'
author: 'aaron-quirk'
tags: ['tool-comparisons', 'developer-tools', 'ai-agents']
keywords: ['remote mcp servers', 'coding agent mcp', 'mcp desktop and cloud']
heroImage: '/blog/coding-agents-remote-mcp-servers/cover.webp'
draft: false
---

**Use Unstoppable Code if an eligible remote MCP connection needs to follow you from desktop to cloud.** Its account scope lets you make a supported connection available in both environments. If the team needs a repository-owned endpoint with individual sign-in, Claude Code documents a project-scoped route.

**The scenario.** Before editing the shipping-discount bug, ask the agent to retrieve `CHECKOUT-184` from the team’s ticket tracker. You already know the title and one acceptance criterion: changing the delivery address should preserve an eligible discount. Verify both fields before work begins. A connection you set up on your laptop might be outside the environment that will actually do the work, such as a cloud chat or a separate CLI in the editor’s terminal.

**Before connecting.** Get the provider’s HTTPS Streamable HTTP MCP endpoint and its authentication requirements. Use a server with a ticket lookup tool. Check how sign-in works. Use the OAuth path when the provider supports it. The Cline example uses a bearer token. Authorize only the permissions needed for reading the ticket. Open the ticket yourself so you have a reference for the title and acceptance criterion. `https://tickets.example.com/mcp` is a placeholder for the endpoint.

**Unstoppable Code.** Choose where the connection is available.

1. In **Customize**, select **Add custom → Add custom MCP server…** and enter the HTTP endpoint.
2. Authorize the connection when prompted. Under **Advanced → Scope**, choose **This device** for a laptop pilot or **Cloud account** if you need it in cloud chats and signed-in desktops. Unstoppable documents **Make available in cloud** under **Settings → MCP servers** for eligible device connections.
3. Check the server’s connection status. Open the intended worktree or cloud chat, make sure the server is enabled for that chat, and run the ticket lookup there. If you plan to use both desktop and cloud, repeat it from both. [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server) · [Product documentation screenshot](/support/agents-and-models/connect-an-mcp-server/mcp-account-connections.png) · [Release notes on server health and cloud availability](/changelog)

**Zed.** Configure the agent path you actually use.

1. Open **Settings → AI → MCP Servers**, choose **Add Server → Add Remote Server**, and enter the endpoint. Leave the `Authorization` header unset for OAuth. Complete Zed’s authentication prompt.
2. Once the status indicator shows a connection in Zed, run the lookup from a **Zed Agent** thread so you know the built-in agent can actually call the server.
3. If you normally use an external agent over ACP, run the lookup in that agent’s thread as well. Zed can forward configured servers over ACP, and the external agent’s support determines whether it can use them. If you use a terminal thread, configure and test the CLI’s own MCP connection. [Zed MCP setup and agent paths](https://zed.dev/docs/ai/mcp)

**Claude Code.** Decide whether the endpoint belongs to one developer or the repository.

1. From the checkout repository, run `claude mcp add --transport http tickets --scope local https://tickets.example.com/mcp` for a personal pilot. Local scope applies to the current project and stores the entry in your home configuration.
2. Open Claude Code in the repository, run `/mcp` and select `tickets`. Complete browser authorization when prompted.
3. Return to that session and run the lookup. If the team later wants a common endpoint, Claude Code’s `project` scope stores the definition in the repository’s `.mcp.json`. Keep personal credentials outside the shared file and have each developer verify access with their own identity. [Claude Code HTTP setup and scopes](https://code.claude.com/docs/en/mcp)

**OpenCode.** Authenticate from the CLI where the work runs.

1. With the version covered by the current OpenCode MCP docs, run `opencode mcp add tickets --url https://tickets.example.com/mcp` from the project where you intend to use it.
2. Run `opencode mcp auth tickets` and complete browser authorization. Use `opencode mcp list` or `/mcps` to inspect the connection state. If OpenCode runs over SSH or in a container and the browser cannot reach the callback, the docs describe pasting the callback URL into OpenCode’s waiting sign-in prompt.
3. Open the intended OpenCode session and ask it to retrieve the ticket. A working OAuth flow still depends on the server accepting the client’s registration configuration and granting the identity access. [OpenCode remote servers and OAuth](https://opencode.ai/docs/mcp-servers/)

**Codex.** Share the connection between the local CLI and editor extension. In the local CLI, run `codex mcp add tickets --url https://tickets.example.com/mcp`. Run `codex mcp login tickets` for OAuth. Finish authorization in your browser. Check `codex mcp list`, then use the intended CLI or editor session to retrieve the ticket. A successful local connection establishes access from that configuration. Repeat the lookup if the job runs on a separate host. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

**Cursor.** Configure the checkout or the user’s editor. Add the HTTPS endpoint in the project’s `.cursor/mcp.json` if the repo should carry the server definition, or in `~/.cursor/mcp.json` for a personal setup. Complete OAuth. Look for the ticket tool in **Available Tools** before running the lookup. Keep personal credentials out of repository configuration. Test cloud access separately if that is where the work will run. [Cursor MCP configuration](https://prod.cursor.com/docs/mcp)

**Cline.** Use the documented bearer-token setup when the server offers one. In the editor extension, open **MCP Servers → Configure → Configure MCP Servers**. Add the endpoint with `type: "streamableHttp"` and the required authorization header. Prefer a read-only credential. Confirm the tool appears in the session that will edit the checkout, then use that session to fetch the ticket and compare it with the tracker. This path assumes the service issues a bearer token you can use in this client. [Cline remote MCP configuration](https://docs.cline.bot/mcp/mcp-overview)

**Verify the lookup in the target session.** Ask: “Use the ticket server to fetch `CHECKOUT-184`. Return its title and the acceptance criterion about changing the delivery address. Perform only the ticket read.” Check the tool activity for a server call and compare both fields with the tracker. Start with reachability when the connection fails. Check whether the runtime can reach the URL you configured. A healthy connection that cannot call the tool points toward session configuration, while an authorization error gives you a reason to check the identity and its access to the ticket project.

Make the ticket lookup the acceptance test in the environment that will do the work. Test the cloud session separately. In Zed, also verify the specific agent path. In a remote CLI, check how the browser sign-in returns to that session.
