---
title: 'Choose a model and effort level'
description: 'Pick the model for a chat, star favorites, let Auto choose for you, and set how hard the model thinks with the effort level and Fast mode.'
date: 2026-11-03
author: drew-steadman
category: agents-and-models
keywords:
  - change model
  - model picker
  - thinking level
  - reasoning effort
  - auto model routing
  - codex fast mode
heroImage: /support/agents-and-models/choose-a-model-and-effort/hero.png
draft: false
---

Each chat runs on the model you pick, and you can change it at any time. Match the model to the job: use your most capable model for hard work such as planning or tricky debugging, and a faster one for routine edits and summaries. The model list changes often, so it pays to know your way around the picker rather than a list of names.

## Pick a model

1. In the composer, select the model name, or press ⌥M (Alt+M on Windows).
2. Choose a tab on the left side of the picker. **Favorites** shows the models you starred. **All models** lists everything you can use. The tabs after them, such as **Claude** and **Codex**, show the models each harness runs.
3. To find a model by name, type in **Search models**.
4. Select the model.

![The model picker open on All models, with Claude and Codex models listed and a hover card for one model showing its Provider, Reasoning, and Context](/support/agents-and-models/choose-a-model-and-effort/model-picker.png)

A few things in the list help you choose:

- Select the star on a row to add that model to **Favorites**.
- Hover over a row to see the model's details: **Provider**, **Reasoning** (whether it can think before it answers), **Context** (how much it can read at once), and, when they apply, **Harness** and **Billing**.
- **AI Credits** on a row means the model runs on AI credits from your Unstoppable Code account. Besides Claude and Codex models, **All models** includes hosted models from other providers that run on credits. Which ones are offered changes over time. See [AI credits and usage limits](/support/accounts-and-billing/ai-credits-and-usage-limits).
- **Legacy models** collects older versions. Open it to use one.
- **Bring your subscription**, at the end of **All models**, has a row for each subscription you haven't connected yet. See [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model).
- **Agents** lists Agents you've saved: a base model with your own instructions and plugins. See [Create and share custom agents](/support/agents-and-models/create-custom-agents).

Each model runs on a harness, such as Claude, Codex, or Cursor. To change which harness runs a model, or to switch a chat that has already started, see [Choose which harness runs a model](/support/agents-and-models/choose-which-harness-runs-a-model).

## Let Auto choose

**Auto** ("Picks the best model for you") chooses a model for each message. It runs on AI credits, so it shows "Add AI Credits to use this" until you have some. It isn't available on every harness.

## Set the effort level

The effort level sets how much the model thinks before it answers. Turn it up for a hard problem you want worked through, and keep it lower for simple tasks to save time and usage.

1. In the composer, select the effort level beside the model name.
2. Move the slider to the level you want: lower is faster, higher is smarter. Depending on the model, the levels run from **None** or **Low** through **Medium**, **High**, **Extra High**, and **Max** to **Ultra**.

To step through the levels without opening the panel, press ⌥T (Alt+T on Windows). Models that don't reason have no effort level.

## Use Fast mode with Codex

For Codex models, the effort panel also has **Fast mode** ("Faster replies, 2x usage"). Where the model offers it, select it again for **Ultra fast mode** ("Fastest replies, more usage"). A speed change applies from the next turn, so it never interrupts the agent mid-turn.

## Next steps

- [Set default models](/support/agents-and-models/set-default-models) so new chats and background helpers start on the models you want.
- [Use the composer](/support/agents-and-models/use-the-composer)
