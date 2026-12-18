---
title: 'Create and share model presets'
description: 'Save a model with your own instructions and plugins as a model preset, pick it in any model picker or workflow, and share it with your team.'
date: 2026-11-03
updated: 2026-12-17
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

You manage model presets in **Customize**, under **Model presets**.

## Before you start

- **Sign-in required.** You need to be signed in to share a model preset or to add one someone shared. Creating and using your own works without it.

## Create a model preset

1. Select **Customize** in the sidebar and go to **Model presets**.
2. Select **Add custom**, then **New model preset…**. If you don't have any yet, you can also select **New model preset** on the empty list.
3. In **New model preset**, enter a **Name**. It's what you see in model pickers.
4. Check the **Model ID**. Workflows and model pickers use it to find the preset. It can only contain lowercase letters, numbers, and underscores, and you can't change it after the preset is created.
5. Under **Default model**, choose one:
   - **Use chat default** uses the default model from **Settings** that each chat starts with. See [Set default models](/support/agents-and-models/set-default-models).
   - **Specific model** always uses the model you pick. It can't be another model preset.
6. In **Instructions**, write what the agent should always do. They're added to the system prompt whenever the preset is used.
7. Optional: under **Plugins**, add skills, plugins, MCP servers, or collections. They're turned on for every chat that uses the preset.
8. Select **Create model preset**.

## Use a model preset

- **In a chat:** open the model picker and choose the preset from the **Model presets** group. See [Choose a model and effort level](/support/agents-and-models/choose-a-model-and-effort).
- **In a workflow:** refer to the preset by its **Model ID** wherever the workflow asks for a model.
- **As a helper agent:** when helper agents are on, the chat's agent can start a helper that uses one of your presets. See [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents).

If a preset shows **Unavailable**, its default model isn't available right now, so you can't pick it in a chat. Connect the provider or choose another default model for it.

## Edit or delete a model preset

Your presets are listed under **Your model presets** on the **Model presets** tab. Open one to see its default model, instructions, and plugins.

- Select **Edit** to change it in **Edit model preset**, then select **Save changes**.
- Select **Delete** to remove it, then confirm with **Delete model preset**. You can also choose **Delete…** from the **•••** menu on its row.

## Share a model preset

1. Choose **Share…** from the **•••** menu on the preset's row.
2. Choose who can use it, and confirm.

Presets that others shared with you appear under **Shared with you** on the **Model presets** tab. Open one to see what it runs and who shared it, then select **Add**. It then appears in your model pickers like your own presets.

## Next steps

- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions) that apply to every chat, not only one preset.
- [Add skills and plugins](/support/agents-and-models/add-skills-and-plugins)
- [Helper agents and subagents](/support/agents-and-models/helper-agents-and-subagents)
