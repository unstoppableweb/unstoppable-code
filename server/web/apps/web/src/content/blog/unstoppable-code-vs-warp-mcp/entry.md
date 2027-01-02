---
title: 'Unstoppable Code vs Warp (2027): Connect an issue tracker over MCP'
seoTitle: 'Unstoppable Code vs Warp (2027): Issue tracking over MCP'
description: 'Unstoppable Code vs Warp for connecting an issue tracker over MCP. Set up a read-only lookup, check agent access and diagnose a missing tool.'
date: 2027-01-01
updated: 2027-01-01
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs Warp
  - connect an issue tracker over MCP
  - read-only MCP server
  - Warp MCP server configuration
  - MCP tool unavailable
heroImage: /blog/unstoppable-code-vs-warp-mcp/cover.webp
draft: false
---

**Choose [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/connect-an-mcp-server) to control which projects can use your issue tracker. Choose [Warp](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/server_card.rs#L442-L526) to inspect the tools a running server exposes.**

## The Short Answer

| Task                 | Unstoppable Code                                          | Warp                                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a remote tracker | Enter a name and server URL in **Customize**.             | Fill in the name and `serverUrl` in the [JSON template](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/edit_page.rs#L62-L68). |
| Check availability   | Inspect **Health** and test a device connection.          | Expand the [tool count](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/server_card.rs#L466-L526) on the server card.          |
| Control agent access | Check the project's **Plugins** tab and the current chat. | Review [Call MCP servers](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/agent_profiles_page.rs#L3135-L3178) in the agent profile.        |

## Set up a read-only lookup

Replace the example ID `PAY-184` with an issue ID from your tracker. Open it in the tracker and note its title and current status so you can verify the agent’s answer without including either detail in your prompt.

In this example, `https://issues.example.com/mcp` exposes one tool, `get_issue`. The tracker account can read issues in the PAY project but can’t edit them. Ask your server owner for the actual endpoint and tool name, and confirm that the account has read-only access.

## Connect the tracker in Unstoppable Code

1. Open **Customize → Add → Add custom MCP server**. On some desktops, look for **Add custom**.
2. Name it `issues`. Paste the full endpoint into **Server URL**.
3. Open **Advanced → Scope** and select **This device** for this test.
4. Select **Add server**. If prompted, verify the tracker account and workspace in your browser before granting access. Unstoppable Code doesn’t show which workspace you signed in to.

Check **Health** in the server details. A failed connection can leave the device configuration saved, so correct any errors and select **Try again**.

For an organization project, add the personal server under **Plugins** in project settings. Then open **+ → Plugins** in the current chat to make sure the server is enabled there.

## Add the same endpoint in Warp

Open [**Settings → Agents → MCP servers**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mod.rs#L1395-L1402) and select [**Add**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/list_page.rs#L214). Fill in the [remote server template](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/edit_page.rs#L62-L68) with your endpoint.

```json
{ "issues": { "serverUrl": "https://issues.example.com/mcp" } }
```

Select [**Save**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/edit_page.rs#L135). Once the [server is running](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/list_page.rs#L396-L416), expand the [tool count on its card](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/server_card.rs#L1024-L1045). Look for `get_issue`.

In the agent profile, open **Call MCP servers**. If the [MCP denylist](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/agent_profiles_page.rs#L3160-L3178) is available, add `issues` to it so Warp asks for permission before each call to that server.

## Find out why the lookup failed

Substitute your tool name and issue ID in this prompt. Compare the result with the issue you opened earlier.

```text
Use get_issue on the issues MCP server to fetch PAY-184. Return its title and current status. If the tool is unavailable, tell me where the lookup stopped.
```

**Unstoppable Code shows Unreachable.** Compare the saved URL with the full address your server owner gave you. To [change a custom server URL](https://unstoppable.ai/support/agents-and-models/change-a-custom-mcp-server-url) on this device, open **Edit** or **Advanced configuration**, correct the URL and save. Reopen the editor, select the saved configuration under **Config to validate** and choose **Test connection**. Testing before you save checks the old address.

**Warp shows [No tools available](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/server_card.rs#L474-L483).** Hover over the running server's card and select [**Show logs**](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/server_card.rs#L741-L755). Check for connection or authentication errors.

**The tool runs but can’t find PAY-184.** Sign in to the tracker with the connected account and check whether you can open `PAY-184` in the PAY project.

## Which one should you pick?

**Unstoppable Code** is a good fit if you switch between personal and organization projects and want to decide which organization projects can use your personal tracker connection.

**Warp** is handy when your team distributes several MCP servers in a repository and you only need the tracker. You can [enable detected repository servers individually](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/app/src/settings_view/mcp_servers/list_page.rs#L1150-L1157), even with automatic detection enabled for global configurations.

## Frequently Asked Questions

**Can Claude and Codex use the same tracker connection in Unstoppable Code?** Yes. For an HTTP server scoped to This device, Unstoppable Code proxy lets Claude and Codex share one sign-in.

**Does Warp's MCP denylist block issue updates?** No. It requires approval for calls to the listed server. Enforce read-only access through the tracker account and the tools the server exposes.

**Can I use the tracker on another computer?** In Unstoppable Code, choose Cloud account for the HTTP server to make it available across signed-in desktops. Check both Plugins menus there.

## Sources

- Warp settings navigation for MCP servers, January 1, 2027.
- How Warp detects MCP servers in repositories, January 1, 2027.
- Remote server JSON template, January 1, 2027.
- Tool counts and log controls on Warp’s server card, January 1, 2027.
- MCP call approvals, January 1, 2027.
