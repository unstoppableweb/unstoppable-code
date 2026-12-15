---
title: 'Unstoppable Code vs Agent of Empires (2026): Self-hosting'
seoTitle: 'Unstoppable Code vs Agent of Empires: Self-hosting'
description: 'Compare Unstoppable Code and Agent of Empires on self-hosting: where your coding agent runs and how to reconnect from another computer.'
date: 2026-12-13
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs agent of empires',
    'agent of empires self-host',
    'self-host ai coding agent',
    'local agent runtime',
  ]
heroImage: /blog/unstoppable-code-vs-agent-of-empires-self-hosting/cover.webp
draft: false
---

**Choose Unstoppable Code to reopen a task from a browser while the agent runs on your workstation and the relay runs on your server. Choose Agent of Empires if you already run your coding agent on a Linux or Mac host and want to pick up the same session after an SSH disconnect.** [Unstoppable Code self-hosting features](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md) · [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

Say you start a test refactor on one machine and want to check the same task from your laptop later.

## The short answer

| Question                       | Unstoppable Code                                                                          | Agent of Empires                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Where does the agent run?      | On the machine running the desktop app for a local task                                   | On the host where you start the session                             |
| What do I set up?              | Web app and device relay with Docker Compose, plus a desktop build pointed at your server | Agent of Empires, tmux and your chosen agent on a Linux or Mac host |
| How do I get back to the task? | Open the self-hosted web app and connect to the desktop through the relay                 | Reconnect over SSH and run `aoe`                                    |

## Which one should you pick?

### Keep the repo on your workstation with Unstoppable Code

Run the web app and device relay with Docker Compose. For browser access from another computer, configure HTTPS and a secure WebSocket address for the relay. [Server setup guide](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/README.md) · [HTTPS setup](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/operations.md#https-with-the-tls-profile)

Start a scratch task. Leave the desktop app running, then open your server in the laptop browser and use Remote Control to return to the task. Your workstation still runs the local agent. [Self-hosting features](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md) · [How the browser connects to the desktop](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md)

### Keep the repo on an SSH host with Agent of Empires

Install Agent of Empires and tmux on the machine where you want to run the session. Create a session and open it from the terminal interface. [Session quick start](https://github.com/agent-of-empires/agent-of-empires/blob/e69645ebb291ff678c3e39a1b74cb3878c147e6c/docs/quick-start.md) Use an agent you already have set up on the host. If you’re unsure which agents are installed there, run `aoe agents`. [Agent of Empires setup](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md) · [Agent detection code](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/src/cli/agents.rs#L5-L35)

Start the refactor over SSH and disconnect. The task can keep running in tmux, so SSH back in and run `aoe` to find it again. [Session instructions](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## Frequently asked questions

**Can the Unstoppable Code server run my cloud chats?** Cloud chats run on the hosted service and are unavailable in the documented self-hosted setup. The desktop app runs local tasks on the desktop machine. [Self-hosting features](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md) · [Hosted service scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md)

**Can I use Windows for the Agent of Empires host?** The project documents Linux and macOS as native hosts and WSL2 for Windows. [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md)

## Related reading

- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [AI tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams)

## Sources

- [Unstoppable Code server setup guide](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/README.md), [HTTPS setup](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/operations.md#https-with-the-tls-profile). [Feature matrix](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/server/web/guide/features.md) and [hosted service scope](https://github.com/unstoppableweb/unstoppable-code/blob/3cec21c838a3d30f5fbb75a2d8f4533de1605851/HOSTED-SERVICES.md) (desktop v1.29.0 public source, checked December 13, 2026)
- [Agent of Empires README](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/README.md). [Agent detection code](https://github.com/agent-of-empires/agent-of-empires/blob/17610e675cf55ffedb306352f7906e8741336aca/src/cli/agents.rs#L5-L35) (pinned source, checked December 13, 2026)
