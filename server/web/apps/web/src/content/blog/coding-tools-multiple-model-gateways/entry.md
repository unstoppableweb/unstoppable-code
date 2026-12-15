---
title: 'Coding tools with multiple model gateways (2026)'
seoTitle: 'Coding tools with multiple model gateways (2026)'
description: 'Coding tools with multiple model gateways let you save two endpoints. Compare how to switch for one run, a thread, a project or your cloud chats.'
date: 2026-12-15
updated: 2026-12-15
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'coding tools with multiple model gateways',
    'switch AI gateway',
    'multiple model endpoints',
  ]
heroImage: /blog/coding-tools-multiple-model-gateways/cover.webp
draft: false
---

**All five coding tools let you save two model gateways. For one run through the second gateway, I’d use [OpenCode v2](https://opencode.ai/docs/models/). To change the default for personal cloud chats, I’d use Unstoppable Code on the web.**

## The Short Answer

| Tool                                                                             | How to choose the second gateway                         | Where the choice applies |
| -------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------ |
| Unstoppable Code                                                                 | Choose **Make default** with **Use in cloud chats** on   | Personal cloud chats     |
| [OpenCode v2](https://opencode.ai/docs/models/)                                  | Pass `--model west/coder` to `opencode run`              | One run                  |
| [Zed Agent](https://zed.dev/docs/ai/agent-panel#changing-models)                 | Cmd-click or Ctrl-click West’s model                     | Current thread           |
| [Kilo Code CLI](https://kilo.ai/docs/ai-providers/openai-compatible)             | Set `model` to `west/coder` in the project’s `kilo.json` | Project default          |
| [Codex CLI](https://learn.chatgpt.com/docs/config-file/config-advanced#profiles) | Start with `codex --profile west`                        | That CLI session         |

Say you’re moving from one model gateway to another. A gateway is the endpoint your coding tool contacts to reach a model. You’ve got East working, and West is ready for a trial. Both list a model called `coder`.

You want to send West a sample request. “Write a unit test for a cart with two identical items.” Even if you like the test West wrote for that cart, you may want to keep using East for the rest of your work until you’ve tried a few more examples. Where should tomorrow’s first request go? I’d answer that before changing a setting.

## Try West once in OpenCode or keep a thread on it in Zed

Add `east` and `west` under `providers` in the project’s [OpenCode v2 configuration](https://opencode.ai/docs/providers/#custom) file, `opencode.jsonc`. Give each a `settings.baseURL`. List the name of each gateway’s key variable in its `env` field and set both variables on the OpenCode server. The `package` value for OpenAI-compatible Chat Completions is `@opencode/ai/providers/openai-compatible`. Set each provider’s `models.coder.modelID` to the model ID its gateway accepts.

Leave the project default on East. Send the sample request through West with this command.

```sh
opencode run --model west/coder "Write a unit test for a cart with two identical items."
```

To use West in an interactive session, choose `west/coder` with [`/models`](https://opencode.ai/docs/models/). The configured default stays put.

Open **LLM Providers** in [Zed’s Agent Settings](https://zed.dev/docs/ai/use-api-access#openai-compatible). Choose **Add Provider** for each OpenAI-compatible gateway. Give each a distinct name, its own URL and a key. In settings, each provider has an `available_models` list. Use `name` for the model ID and `max_tokens` for the context window. You can set a separate `display_name` for each copy of the model. I’d use the model display names “Coder East” and “Coder West” so you can tell them apart in the Agent Panel.

A regular click on Coder West also makes it the default for new threads. For [just this thread](https://zed.dev/docs/ai/agent-panel#changing-models), hold Cmd on macOS or Ctrl on Windows and Linux while clicking Coder West. If a model requires Responses in [Zed](https://zed.dev/docs/ai/use-api-access#openai-compatible), set `capabilities.chat_completions` to `false`.

## Change the default for personal cloud chats

In Unstoppable Code, sign in on the web with an account that has gateway access. Open **AI gateway** in account settings. Select **Add gateway** under **Gateways** and save West. East keeps its **Default** badge.

Check the hostname under West’s name. Enable West and choose **Make default** from its row menu. With **Use in cloud chats** on, your personal cloud chats use West. To switch back, choose **Make default** on East. Both configurations stay on file.

## Set a project default or pick a terminal profile

For [Kilo Code CLI](https://kilo.ai/docs/ai-providers/openai-compatible), use `./kilo.json` for this project or `~/.config/kilo/kilo.json` for user settings. Under `provider` create separate entries for East and West so that each gateway has its own `options.baseURL` and `options.apiKey`. List at least one model under `models`. If both gateways support Chat Completions, set `npm` to `@ai-sdk/openai-compatible`. Change the top-level `model` from `east/coder` to `west/coder` when you’re ready to use West by default.

[Codex CLI](https://learn.chatgpt.com/docs/config-file/config-advanced#custom-model-providers) requires the Responses API. Add `[model_providers.east]` and `[model_providers.west]` to `~/.codex/config.toml`. Each needs a `name` and `base_url`. Set `wire_api = "responses"` and use `env_key` to name the environment variable holding each key. Export both variables in your shell.

Set `model_provider = "west"` and `model = "coder"` in `~/.codex/west.config.toml`. Use `~/.codex/east.config.toml` for East. Choose the [profile at startup](https://learn.chatgpt.com/docs/config-file/config-advanced#profiles) with `codex --profile west` or `codex --profile east`.

## Which one should you pick?

I’d use OpenCode for a single trial and Zed if I expected to spend the afternoon refining that test in one thread. Codex fits a workflow where you choose the endpoint each time you open the CLI. If you decide to keep using West, pick Kilo for a project that should start on West or Unstoppable Code for a switch across your personal cloud chats.

## Frequently Asked Questions

**Will a Chat Completions-only gateway work with Codex CLI?** No. Codex requires Responses.

**Does saving West change my cloud chats in Unstoppable Code?** Adding West leaves East as the default. Check the Default badge and Use in cloud chats before sending the sample request.

## Related reading

- [Choose a model for each chat](/blog/categories/ai-agents/article/bring-your-ai-accounts-and-choose-the-model-for-each-chat)
- [Switch a chat to another provider](/blog/categories/ai-agents/article/switch-a-chat-to-another-provider)

## Sources

- OpenCode v2 (December 15, 2026) · [Provider configuration](https://github.com/anomalyco/opencode/blob/ca85cea8984bf59b0208f368965753a2a7731254/packages/core/src/config/plugin/provider.ts#L41-L109) · [Models](https://opencode.ai/docs/models/)
- Zed (December 15, 2026) · [API access](https://zed.dev/docs/ai/use-api-access#openai-compatible) · [Changing the model for one thread in the Agent Panel](https://zed.dev/docs/ai/agent-panel#changing-models)
- Kilo Code (December 15, 2026) · [Custom providers](https://kilo.ai/docs/ai-providers/openai-compatible)
- OpenAI Codex (December 15, 2026) · [Advanced configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)

## FAQ sources

- [Codex requires Responses](https://github.com/openai/codex/blob/62889d2f07d189856864ffb05b8dd0cc55b30c82/codex-rs/model-provider-info/src/lib.rs#L115)
