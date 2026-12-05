---
title: 'Unstoppable Code vs Xum (2026): Per-Task Worktrees and Configurable Workspaces'
seoTitle: 'Unstoppable Code vs Xum (2026): Agents and Isolation'
description: 'Use Unstoppable Code to run two coding tasks in separate worktrees and review the diffs. Choose Xum when your local workspace needs a Dev Container.'
date: 2026-12-03
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs xum',
    'xum alternative',
    'coder xum',
    'xum ai agent',
    'xum workspaces',
    'xum vs claude code',
    'xum multi-model',
  ]
heroImage: /blog/unstoppable-code-vs-xum/cover.webp
draft: false
---

**Pick Unstoppable Code to fix a CSV export bug while adding tests for a separate date filter in the same repo.**

## Which one should you pick?

In a Code project, use **New task** to start the export fix and again to start the tests, so each agent gets its own worktree and branch. Open the diff for each change before you merge.

Choose Xum if both tasks need the toolchain defined in your repo’s `devcontainer.json`. In a Local project, select **Dev Container** for each workspace.

## The Short Answer

|               | Unstoppable Code                                                              | Xum                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agents        | Claude Code and Codex                                                         | Built-in Exec, Plan, Explore, Compact, Desktop and Dream agents, plus custom `.md` agents                                                                |
| Models        | Claude or ChatGPT subscriptions, hosted models on AI credits, or local Ollama | Curated Anthropic, OpenAI, Google, xAI, DeepSeek, Moonshot, Meta and Z.ai models, plus Ollama, OpenRouter, Bedrock, Vertex, Copilot and custom providers |
| Where it runs | Desktop app on your computer                                                  | Desktop app plus `xum server` web/mobile UI                                                                                                              |
| Parallel work | A git worktree per task in Code projects                                      | Worktree, Docker or Dev Container in the Local runtime, plus a shared-directory option                                                                   |
| Phone         | Remote Control in a browser or the mobile app                                 | Responsive mobile web served by `xum server`                                                                                                             |
| Cost          | Desktop app is free to download and use                                       | Model providers bill for requests made with your API keys                                                                                                |
| License       | Desktop and mobile apps MIT, hosted services closed                           | AGPL-3.0                                                                                                                                                 |

## Agents and models

Unstoppable Code runs Claude Code and Codex. Connect your Claude or ChatGPT subscription to use its plan. You can also use hosted models on AI credits or run a local model through Ollama.

Xum integrates with providers such as Anthropic and OpenAI. Its catalog also includes Google models alongside DeepSeek and Moonshot. To specify a model from a configured provider, use `/model <provider:model_id>`. The docs also describe Ollama, OpenRouter, Bedrock, Vertex, GitHub Copilot and custom OpenAI or Anthropic providers. [Xum models configuration](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/config/models.mdx)

Xum provides a Plan agent for planning and an Exec agent for implementation. You can define custom agents in Markdown files with YAML frontmatter under `.xum/agents/`. [Xum agents documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/agents/index.mdx)

For multiple attempts at one task, Xum's Best of N launches sibling sub-agents and synthesizes their results. [Xum Best of N documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/agents/best-of-n.mdx)

## Parallel work and isolation

Xum gives each workspace its own chat history. For a Local project, Worktree gives the workspace a separate Git checkout. Docker runs the workspace in a container, and Dev Container uses the project's `devcontainer.json`. None mode shares the project directory. [Xum runtime documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/runtime/index.mdx)

## Where it runs and where your code goes

Unstoppable Code runs agents from the desktop app. With **Remote Control**, you can follow a task and answer the agent from a browser or the mobile app while the desktop app stays open. Unstoppable Code leaves activity sync off by default, so it does not sync your code or chats through that feature unless you enable sharing. Hosted model requests still send prompts and relevant code context to the selected provider. Local Ollama models run on your computer.

Xum has a desktop app and a browser UI served by `xum server`. To reach that UI from another device over your LAN or VPN, enable the **Expose API server on LAN/VPN** experiment. The server uses bearer-token authentication by default. [Xum server access documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/config/server-access.mdx)

Xum uses the model provider you configure for model requests. Separately, it documents anonymous usage telemetry and excludes message content and code from those events. Set `XUM_DISABLE_TELEMETRY=1` to disable it. [Xum telemetry documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/reference/telemetry.mdx)

## Pricing and license

The Unstoppable Code desktop app is free to download and use. The desktop and mobile apps are open source under the MIT License. Hosted services are closed source.

Xum's repository is licensed under AGPL-3.0. When you use your own provider API keys, those providers bill for model usage. [Xum README](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/README.md) · [Xum license](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/LICENSE)

## Review and automations

In an Unstoppable Code project, **Plan mode** drafts a plan and waits for you to decide whether to implement it. You can leave comments on the plan before giving the go-ahead. After the edits, open the diff and send line comments back to the agent. Select **Create PR** when the change is ready for GitHub.

In Xum, you can review the agent’s edits before deciding whether to ask it to commit or push. The Artifacts tab renders `.diff` and `.patch` files inline. [Xum workspaces documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/workspaces/index.mdx) · [Xum artifacts documentation](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/workspaces/artifacts.mdx)

For a second opinion on the diff, start the bundled **Code Review (Multi-Provider)** workflow on demand. It reviews the change with Claude and GPT.

For automation, `xum run` starts a task from the command line. A Goal Run can continue across turns toward a stated objective, and a CI job can use the exit status to tell whether it completed or hit a limit. Use `xum workflow` to run a saved JavaScript workflow. [Xum CLI reference](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/reference/cli.mdx)

## Frequently Asked Questions

**What is the difference between Unstoppable Code and Xum?** Unstoppable Code creates a worktree for each new task in a Code project. Xum integrates with multiple model providers and lets you choose workspace isolation based on the project runtime.

**Is Xum open source?** Yes. The repo ships under AGPL-3.0. Unstoppable Code's desktop and mobile apps are open source under the MIT License.

**How much does Xum cost?** Xum's README does not list app pricing. Your model provider bills for API calls made with your keys.

**Does Xum work on Windows?** The install docs mark Windows as alpha and note that WSL is not supported.

**Can I reach Xum from my phone?** Yes. Enable Expose API server on LAN/VPN in Xum and open the xum server web UI from your phone on that network.

## Sources

- [README for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/README.md), checked December 2, 2026.
- [LICENSE in the Xum repo, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/LICENSE), checked December 2, 2026.
- [Models config docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/config/models.mdx), checked December 2, 2026.
- [Agents docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/agents/index.mdx), checked December 2, 2026.
- [Best of N docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/agents/best-of-n.mdx), checked December 2, 2026.
- [Workspaces docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/workspaces/index.mdx), checked December 2, 2026.
- [Runtime docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/runtime/index.mdx), checked December 2, 2026.
- [Server access docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/config/server-access.mdx), checked December 2, 2026.
- [Telemetry docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/reference/telemetry.mdx), checked December 2, 2026.
- [Artifacts docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/workspaces/artifacts.mdx), checked December 2, 2026.
- [CLI reference for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/reference/cli.mdx), checked December 2, 2026.
- [Install docs for Xum, pinned at commit 87502b9](https://github.com/coder/xum/blob/87502b9536ba41c4c9b7acf6c8337e42fe9c6483/docs/install.mdx), checked December 2, 2026.
- [Git worktree tools for AI coding](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)
- [What is Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Unstoppable Code homepage](https://unstoppable.ai), checked November 27, 2026.
- [AI developer tools for privacy-conscious teams](/blog/categories/education/article/best-ai-developer-tools-privacy-conscious-teams).
