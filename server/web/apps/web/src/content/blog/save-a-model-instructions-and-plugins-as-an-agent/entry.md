---
title: 'Save a model, instructions and plugins as an agent'
seoTitle: 'Create reusable custom agents in Unstoppable'
description: 'Unstoppable desktop 0.28.0 added Agents: a saved base model with your instructions and plugins that you can pick in chats and pipelines.'
date: 2026-07-14
author: tommy-irish
tags: [ai-agents, developer-tools]
keywords:
  - custom ai agents
  - reusable agent instructions
  - agent model preset
  - share custom agents with a team
  - claude codex custom agent
heroImage: /blog/save-a-model-instructions-and-plugins-as-an-agent/hero.webp
draft: false
---

**Update (2026-11-03):** Agents are now managed in **Customize**, on the **Agents** tab, rather than on their own page. [Create and share custom agents](/support/agents-and-models/create-custom-agents) describes the current steps; the date above is that article's date. This post describes Agents as they first shipped.

**Update (2026-11-14):** The agent editor offers additional provider models and a chat-default option, and uses Create agent. Sharing uses an audience picker; agents with Collections, local-only plugins, Model Context Protocol (MCP) servers or authentication preferences cannot be shared.

If you give the same model the same instructions and turn on the same plugins every time you start a certain kind of task, that setup can be saved. Version 0.28.0 of the Unstoppable desktop app, released on July 14, 2026, added **Agents**: reusable presets that combine a base model, instructions and plugins under one name you can choose wherever you choose a model.

## Find Agents

In version 0.28.0, **Agents** is an item in the sidebar's **More** menu. To keep it in the main sidebar, choose **Customize sidebar** from the same menu and drag **Agents** above the **More** divider.

The page reads "Create reusable model presets with instructions and plugins."

## Create an agent

Choose **New Agent** and fill in the fields below, including the model identifier (ID):

- **Name**, shown in model pickers.
- **Model ID**, which starts with `agent_model_` and is used in pipelines and model pickers. It can't be changed once the agent exists.
- **Base model**, a built-in Claude, Codex or Ollama model. Another agent can't be a base model.
- **Instructions**, added to the system prompt whenever the agent is used.
- **Plugins**, enabled automatically on top of whatever the chat or pipeline already selects. They can include skills, plugins, collections and Model Context Protocol (MCP) servers.

Choose **Create Agent** to save it.

![Diagram of an agent: a name and model ID wrap a base model, instructions and plugins; the agent then appears in the Agents group of model pickers and can be named in pipelines; at run time the base model runs with the instructions added and the plugins turned on.](/blog/save-a-model-instructions-and-plugins-as-an-agent/agent-preset.svg)

## Use it

New agents appear in an **Agents** group in the model picker. Choose one for a chat and the base model runs with your instructions added to its system prompt and your plugins turned on alongside the chat's own. Pipelines can name an agent by its model ID. Deleting an agent warns that existing chats and pipelines using it will fail until another model is selected.

## Share it

The **Local** tab lists your agents with their base model and plugins, and each row has **Edit**, **Share** and **Delete**. **Share** offers a **Sharing scope** for the agent. The **Shared** tab lets you search agents others have shared and **Import** them. Sharing and browsing shared agents need a connected cloud account, which you set up in Accounts settings, and sharing with a team or organization is available only when that account supports it.

Tommy Irish built Agents.

## Where it stops

- Agents can't be shared if they include collections, local-only plugins, MCP servers or MCP sign-in preferences.
- Instructions are limited to 64 kibibytes (KiB).
- An agent whose base model is no longer available is marked **Unavailable**.

## Try it

Agents are in version 0.28.0 of the Unstoppable desktop app for macOS and Windows. [Download it](/download), then open **Agents** from the sidebar's **More** menu.
