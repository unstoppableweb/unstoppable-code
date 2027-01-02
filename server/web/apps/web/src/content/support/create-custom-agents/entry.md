---
title: 'Create and share model presets'
description: 'Save a model with your own instructions and plugins as a model preset, pick it in any model picker or workflow, and share it with your team.'
date: 2026-11-03
updated: 2027-01-01
author: drew-steadman
category: agents-and-models
keywords:
  - custom agent
  - model preset
  - save model with instructions
  - share a model preset
  - reusable agent
heroImage: /support/agents-and-models/create-custom-agents/hero.png
draft: false
---

A model preset is a model saved with your own instructions and plugins. Once you save one, you can pick it in any chat like a model, and every chat that uses it starts with the same setup. For example, you could save a "Release notes writer" that runs on your favorite model and always follows your style guide.

You find model presets in **Customize**, with your other skills, plugins, and MCP servers.

## Before you start

- **Desktop app only.** You create, edit, and share model presets in the desktop app.
- **Sign-in required.** You need to be signed in to share a model preset or to add one someone shared. Creating and using your own works without it.

## Create a model preset

1. Select **Customize** in the sidebar.
2. Select **Add** at the top of the page, then **New model preset**.
3. In **New model preset**, enter a **Name**. It's what you see in model pickers.
4. Check the **Model ID**. The app fills it in from the name, after a fixed `agent_model_` start. Workflows and model pickers use it to find the preset. It can only contain lowercase letters, numbers, and underscores, and you can't change it after the preset is created.
5. Under **Default model**, choose one:
   - **Use chat default** uses the default model from **Settings** that each chat starts with. See [Set default models](/support/agents-and-models/set-default-models).
   - **Specific model** always uses the model you pick. It can't be another model preset.
6. In **Instructions**, write what the agent should always do. They're added to the system prompt whenever the preset is used.
7. Optional: under **Plugins**, select **Plugins** to add skills, plugins, or MCP servers. They're turned on for every chat that uses the preset.
8. Select **Create model preset**. The preset's page opens.

## Use a model preset

- **In a chat:** open the model picker and choose the preset from the **Model presets** group. See [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).
- **In a workflow:** refer to the preset by its **Model ID** wherever the workflow asks for a model.
- **As a helper agent:** when helper agents are on, the chat's agent can start a helper that uses one of your presets. See [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents).

If a preset's default model isn't available right now, its page says so, and you can't pick it in a chat. Connect the provider or choose another default model for it.

From version 1.36.2, a chat keeps its preset when Claude Code can't answer with the preset's model and switches to another one. See [Claude model changed](/support/troubleshooting/fix-common-error-messages#claude-model-changed).

## Find, edit, or delete a model preset

Your presets are on the **Installed** tab in **Customize**, with **You** under their name. To list only presets, open **Filter**, select **Type**, and choose **Model presets**. Select a preset to open its page, which shows its default model, its **Instructions**, and its **Plugins & skills**.

- Select **Edit** to change it in **Edit model preset**, then select **Save changes**.
- To remove it, open the **•••** menu on its page, choose **Delete**, then confirm with **Delete model preset**.

A preset's row shows **On demand**, because it's used only in chats where you pick it.

## Share a model preset

1. Choose **Share…** from the **•••** menu on the preset's row, or select **Share** on its page.
2. Under **General access**, choose who can use it: one of your teams, your organization, or **Anyone with the link**. Then select **Share**.

Presets that others shared with you are on the **Available** tab. To list only those, open **Filter**, set **Type** to **Model presets**, and set **From** to **Teammates**. Open one to see what it runs and who shared it, then select **Add**. It then appears in your model pickers like your own presets.

## Next steps

- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions) that apply to every chat, not only one preset.
- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents)
