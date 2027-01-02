---
title: 'How approval rules apply across projects and chats'
description: 'Where approval rules live, which one wins, what a repository file can set, and why a message to another chat or some commands get blocked.'
date: 2026-12-17
updated: 2027-01-01
author: drew-steadman
category: privacy-and-security
keywords:
  - approval rules per project
  - unstoppable-code.json approvals
  - cannot message chat tool approvals
  - command blocked by a safety rule
  - coordinator report blocked
  - heredoc blocked
heroImage: /support/privacy-and-security/approvals-across-projects-and-chats/hero.png
draft: false
---

Every chat runs in an approval mode and follows your saved rules. The mode says how often the agent asks before it acts, and rules answer for you. This article explains where rules live, which one wins, and why some actions are blocked.

To pick a mode or add a rule, see [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode).

**Desktop app only.** Approval modes and rules are set and answered in the desktop app.

## Where modes and rules live

There's one **Default permission mode**, in **Settings** under **Permissions**. Every new chat, in every project, starts in it. Each chat then keeps its own mode: changing it in the composer changes only that chat, and changing the default doesn't change chats you already started. Settings has no default mode for a single project.

Rules have three scopes:

| Scope        | How you save a rule                                                                       | Where it applies            |
| ------------ | ----------------------------------------------------------------------------------------- | --------------------------- |
| This chat    | **Allow for this chat** on a request                                                      | Only that chat              |
| This project | **Always in this project** or **Never in this project**, or **Project rules** in Settings | Every chat in that project  |
| Everywhere   | **Always everywhere** or **Never everywhere**, or **Rules** in Settings                   | Every chat in every project |

Project rules work the same way in Code projects and in Work in Unstoppable Code. In **Project rules**, the **Project** menu lists both kinds.

When an agent starts a chat, for example a new task in another project, the new chat begins in the stricter of two modes: the starting chat's mode, or the mode a new chat there would get.

When Bots are available on your account, a Bot's mode works as a ceiling on the work it starts. A chat a Bot starts while it's below **Autopilot** begins in **Accept edits** instead of **Full access**. The turns a Bot starts in a project chat follow the lowest mode of the Bots that started them. An action that limit would ask about doesn't run there, because that chat can't ask you. Switching that chat to **Full access** lifts the limit in that chat. See [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode).

Rules are saved on this computer. The app has no way to export or import them, so on another computer, add them again under **Permissions**. Rules can't be edited either: remove a rule and add it again.

## Which rule wins

A deny rule always beats an allow rule, whatever their scope. When no rule matches, the chat's mode decides: **Ask** asks, **Accept edits** allows reading and editing files in the chat's folder and asks about the rest, and **Full access** allows the call.

Some checks ignore the mode:

- Uploads from the in-app browser ask unless a saved rule answers them, in every mode.
- An agent's request to uninstall something you installed, or to force an MCP server's removal from this computer, asks in the chat that made it unless a saved rule answers it, in every mode. In Codex chats and in **Orchestrator**, an uninstall follows the chat's mode instead.
- In **Ask** and **Accept edits**, safety rules block risky commands, such as a force-push to `main` or `master`. A blocked call can't be approved from a request.
- In **Full access**, Claude and Codex chats skip the app's checks for the agent's own tool calls, so your deny rules don't stop those calls. Deny rules still apply to browser uploads, to an agent's uninstall and forced-removal requests, and to Cursor and OpenCode chats.

## Find a chat that's waiting for you

A request waits in its own chat, even when you're looking at another project. The task's row in the sidebar shows a dot labeled **Approval needed**. Hover over the dot to see which chats are waiting, and open the task to answer. In the task, the waiting chat's tab shows the same marker.

## Rules in a repository file

**Code projects only.** Work projects don't read a repository file.

A Code project's repository can carry approval settings for the people who open it. Put them in `unstoppable-code.json` at the repository root.

The file can do two things, and both only make chats stricter:

- Set `defaultMode` to `"ask"` (**Ask**) or `"auto"` (**Accept edits**). If your own default is broader, new chats in that project start in this mode. A `"full-access"` value is ignored.
- Add deny rules. Allow rules in the file are ignored.

```json
{
  "approvals": {
    "defaultMode": "ask",
    "rules": [
      {
        "behavior": "deny",
        "target": { "kind": "command", "pattern": "npm publish *" }
      }
    ]
  }
}
```

These settings don't lock anyone in. New chats start in **Full access** unless you change the default, and a person can still switch any chat to **Full access** from the composer. In **Full access**, Claude and Codex chats skip deny rules, including the file's. To make deny rules take effect:

- Set `defaultMode` in the file, or set **Default permission mode** in **Settings** under **Permissions** to **Ask** or **Accept edits**. New chats then start in that mode.
- Switch chats you already started out of **Full access** with the mode menu in each composer. A new default doesn't change them.

The app picks up edits to the file without a restart. The rules that come from the repository file appear under **Project rules** with no **Remove** button, so you change them in the file.

## Why a message to another chat is blocked

Agents can message a chat in another project, or start a new task there with a first message. That message starts a turn under the receiving chat's approvals, so the app only delivers it when the receiving chat can't do more without asking than the sender. Otherwise an agent could get around its own limits by asking a less restricted chat to act for it.

The send is refused when the receiving chat:

- runs in a broader mode, such as **Full access** when the sender is in **Ask**
- is in **Accept edits** in a different folder, when the sender isn't in **Full access**
- has an allow rule the sender doesn't, when the sender isn't in **Full access**. Command, tool, and MCP allow rules count only in the folder of the chat that holds them, so when the two chats work in different folders (another project or another worktree), any such rule blocks the send, even one saved under **Rules** for every project.
- has a browser upload allow rule the sender doesn't, in any mode
- is missing a deny rule the sender has, even when the sender is in **Full access**

Every message is checked this way, including a short report sent back to the chat that started the work. Approving the send request in the sending chat doesn't get past the check.

The failed action appears in the sending chat, and the agent usually explains it. The text ends with "so this chat cannot message it", for example "holds tool approvals this chat doesn't, or lacks a deny rule this chat has, so this chat cannot message it." When the mode is the reason, the text names the modes "Ask", "Auto", or "Full Access". "Auto" there means **Accept edits**.

To fix it without giving any chat more access, make the receiving chat no broader than the sender:

- Narrow the receiving chat's mode with the mode menu in its composer.
- Give both chats the same deny rules. A rule under **Rules** in **Settings** > **Permissions** applies to both at once.
- Remove the receiving chat's command, tool, and MCP allow rules, under **Project rules** in **Permissions** or from the chat. Adding the same rule to the sending project doesn't help when the chats work in different folders, because those rules count only in their own folder.

Don't widen the sending chat's mode or rules only to get a message through. The check exists so that one chat can't act with another chat's approvals.

### Coordinate work across chats

When one chat hands out work to others and collects the results, set it up so messages only flow toward chats that can do no more than the sender:

- Keep the coordinating chat's approvals at least as broad as the chats it starts or messages, and keep the worker chats no broader. Then the coordinator can start tasks and send them instructions.
- Don't have the workers send reports back. A report starts a turn in the coordinator, so it's blocked whenever the coordinator holds approvals a worker doesn't.
- Instead, ask the coordinating agent to watch each worker chat and read its last reply when it finishes. Watching a chat and reading it don't start a turn there, so they aren't blocked by approvals. See [Continue a chat when something finishes](/support/workflows/get-notified-with-watchers).

For example, a coordinating chat in one project runs in **Full access** with no deny rules, and it starts worker chats in another project in **Accept edits**. The coordinator can send each worker its instructions. A worker's report back is refused, because the coordinator runs in a broader mode. So the coordinator watches each worker and reads its reply when the worker finishes.

A refusal like this is the approval check working as intended, and sending again gives the same result. It's different from "Agent send acceptance could not be confirmed; do not resend this input.", which means the message may have arrived. See [Fix common error messages](/support/troubleshooting/fix-common-error-messages).

A new task in another project can only start with a first message when the sending chat is in **Full access** with no deny rules. Otherwise, ask the agent to create the task first and send the message after.

## Why some commands always ask or are blocked

**Inline scripts.** An agent sometimes runs a script inline with a heredoc, such as `python3 - <<'EOF'`. The app checks each line of it as its own shell command, and it can't check lines such as `if` or `for` blocks, `$(...)`, or `x = (1, 2)`. In **Ask** and **Accept edits**, those commands are blocked with "Command blocked by a safety rule."

The app blocks commands it can't fully check on purpose. A heredoc that isn't blocked still asks every time, because saved rules never match commands with redirection. The same script saved as a file and run with `python3 script.py` asks once, and **Always in this project** covers later runs. To work around it:

- Ask the agent to write the script to a file, then run the file.
- Use **Allow once** for a heredoc that asks.
- Switch only that chat to **Full access**, which skips safety rules.

**MCP tools with a double underscore.** In version 1.36.x, some MCP tools can't be approved in **Ask** or **Accept edits** in Claude chats and some other harnesses. They're the ones whose tool or server name contains a double underscore (`__`). No request appears, and the call fails with "Ambiguous MCP server/tool identity; denied by default." To use the tool, use the server from a Codex chat, which asks about it normally. Or rename the server or tool so its name has no `__`. If someone else runs the server, ask them to rename the tool.

In versions after 1.36.x, the app can approve most of these tools. Claude names an MCP tool by joining the server and tool names with a double underscore (`__`). When a server or tool name contains `__` itself, as in `aws___run_script`, the name alone doesn't say which part is the server. In Claude chats, the app checks the name against the servers the chat has connected: its MCP servers in the app, and the servers Claude reports, such as claude.ai connectors and a project's `.mcp.json`. When exactly one connected server fits, the tool asks for approval as usual, and your rules apply to that server and tool only. The app never asks under a guessed name. The call is still blocked, starting "Couldn't tell which MCP server runs", when:

- Two connected servers fit the name, for example servers named `docs` and `docs__api`. Rename one of them.
- No connected server fits. Check that the server is connected and try again.
- The chat can't list its connected servers, as when Claude runs in a terminal. Rename the server or tool so its name has no `__`.

In those versions, Codex chats, and agents that name the server separately, such as Cursor and Copilot, ask about these tools as usual.

## Related articles

- [Choose a Bot mode](/support/privacy-and-security/choose-a-bot-mode)
- [Choose an approval mode](/support/privacy-and-security/choose-an-approval-mode)
- [Connect an MCP server](/support/agents-and-models/connect-an-mcp-server)
- [Fix common error messages](/support/troubleshooting/fix-common-error-messages)
