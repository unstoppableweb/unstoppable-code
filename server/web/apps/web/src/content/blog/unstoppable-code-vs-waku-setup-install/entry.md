---
title: 'Unstoppable Code vs Waku (2026) for your first Codex task on a Mac'
seoTitle: 'Unstoppable Code vs Waku for your first Mac task'
description: 'Unstoppable Code vs Waku on Mac. Connect Codex, open an existing Git repo and ask where the reports page gets its data before editing any code.'
date: 2026-12-29
updated: 2026-12-29
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'codex setup mac',
    'waku installation macos',
    'unstoppable code setup',
    'first codex task',
  ]
heroImage: /blog/unstoppable-code-vs-waku-setup-install/cover.webp
draft: false
---

**Choose Unstoppable Code if you want to [sign in to Codex from the desktop app](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model) and get a separate worktree automatically. Choose Waku if you already have an [authenticated Codex CLI](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md) and want to ask about your current checkout.**

## The Short Answer

An existing Codex login gets you partway there. The first thing to check is whether you've already set up Codex in Terminal on this Mac.

| Setup step               | Unstoppable Code                                                                                               | Waku                                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Install on macOS         | [Apple Silicon or Intel download, or Homebrew](https://unstoppable.ai/support/getting-started/install-the-app) | [Signed `.dmg`](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)               |
| Connect Codex            | **Settings → Providers → Codex**                                                                               | Install and authenticate Codex CLI before launching Waku                                                              |
| Open your repo           | **Add project → Existing folder**                                                                              | **Open project folder… → Add project**                                                                                |
| Choose where Codex works | [Fresh worktree for each Code task](https://unstoppable.ai/support/getting-started/start-your-first-task)      | [Local or New worktree](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/locales/app.yml) |

## Start with a question you can verify

You’ve cloned the team’s web app to `~/Projects/acme-web`, and your first assignment is to add a CSV export that includes every row on the reports page.

Before you ask Codex to build the export, find out whether the browser has every row you need or just the current page of results.

Use this prompt in either app.

> Read the repository without modifying files or running the app. Where does the reports page get its rows? Trace the request from the page component to the code that serves the data. Cite file paths and function names. Explain where pagination happens and flag anything you can't determine from the code.

That's a read-only instruction. A separate worktree isolates changes, but it doesn't enforce that instruction. Check the file diff afterward.

## Set up Unstoppable Code on your Mac

If you use Homebrew, run the [full install command](https://unstoppable.ai/support/getting-started/install-the-app) in Terminal.

`brew install --cask unstoppableweb/tap/unstoppable-code`

Homebrew picks the right build. For a manual install, check **Apple menu → About This Mac** and match the chip or processor to the [desktop download](https://unstoppable.ai/download).

Open the app and accept the terms. If the Git setup screen appears, choose **Install Command Line Tools** or use **Browse for Git** to locate an existing installation.

Next, connect your Codex account. Select **Connect** beside Codex during onboarding, or open **Settings → Providers** and select **Log in** on the Codex row. [Finish signing in through your browser](https://unstoppable.ai/support/agents-and-models/connect-claude-codex-or-a-local-model). Check the account shown afterward.

If onboarding offers `acme-web` as a recent Codex project, import it. Otherwise, select [**Add project → Existing folder**](https://unstoppable.ai/support/getting-started/start-your-first-project) and choose `~/Projects/acme-web`.

Press **⌘N** and pick `acme-web`. Look for **New worktree** beside the project picker. Choose your Codex model and send the question. Once Codex replies, open [**Activity → Changed files**](https://unstoppable.ai/support/getting-started/start-your-first-task) to check for edits.

## Open the same repo in Waku

Waku [detects installed agent CLIs automatically](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md). If you normally use Codex through another interface, make sure Codex CLI is installed on this Mac. Run `codex login` if it still needs authentication.

Download the signed disk image from [Waku](https://waku.sh) and install the app. Launch it and select **Open project folder…** or [**New project…** in the sidebar](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/sidebar.rs). Choose `~/Projects/acme-web` and select **Add project**.

Start **New Task**. Choose **Local** under **Work in** to inspect your current checkout. Open [**View → Toggle Model Picker**](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/lib.rs) and select a Codex model.

Send the same prompt. After the reply, open [**Review → Last Turn**](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/locales/app.yml) in the right panel to inspect that turn's diff.

## What a useful answer looks like

Follow the cited paths yourself. If the request includes a page number and the server limits how many rows it returns, an export built from the visible table could leave out most of the report.

Check the response handling, too. Does the browser fetch subsequent pages in the background? That's a useful follow-up if Codex stops at the first request.

## Which one should you pick?

For the reports assignment, I'd pick Unstoppable Code if I expected to start implementing the export in the same conversation. The task already has its own branch.

I'd pick Waku's **Local** option if a teammate's unfinished pagination changes were sitting in my checkout and I wanted Codex to explain them. For later work on a separate branch, [**New worktree** creates a checkout from your selected or default base](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs).

## Frequently Asked Questions

**Do I need to clone my repo again?** Both apps let you select the existing folder. Unstoppable Code creates a separate working copy when you start a Code task.

**How can I finish signing in if the browser stays closed?** In Unstoppable Code, select Open browser or Use a device code in the Connect Codex dialog.

## Related reading

- [Check whether your repository is ready for agents](/blog/categories/ai-agents/article/check-whether-your-repository-is-ready-for-agents)
- [Bring your AI accounts and choose the model for each chat](/blog/categories/ai-agents/article/bring-your-ai-accounts-and-choose-the-model-for-each-chat)

## Sources

Waku sources checked December 29, 2026.

- [Installation and agent prerequisites](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/README.md)
- [Project sidebar](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/sidebar.rs)
- [Desktop menus](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/lib.rs)
- [Task and review controls](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/locales/app.yml)
- [Git worktree creation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs)
