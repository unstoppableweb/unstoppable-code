---
title: 'Unstoppable Code vs Waku (2026): From shell to chat when paths disagree'
seoTitle: 'Unstoppable Code vs Waku: Check a checkout before chat'
description: 'Unstoppable Code vs Waku for checking why an error points to the main checkout when your agent is working in a separate Git worktree.'
date: 2026-12-29
updated: 2026-12-29
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs waku',
    'check active git worktree',
    'send terminal output to chat',
    'waku workspace terminal',
  ]
heroImage: /blog/unstoppable-code-vs-waku-terminal/cover.webp
draft: false
---

**Choose Unstoppable Code to [put selected terminal lines into an editable chat draft](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat). Choose Waku to [start a shell in the selected workspace](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/terminal.rs) and check which checkout you're in.**

## The Short Answer

| What you need to do                                         | Where to start                                                                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check the checkout attached to a local Waku task            | Open [Terminal in the right panel](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/right_panel.rs) and ask Git for the repository root. |
| Find an earlier mention of the wrong path                   | [Search terminal scrollback](https://unstoppable.ai/support/projects-and-repos/search-the-terminal) in Unstoppable Code and switch tabs with the search term intact.         |
| Give an agent the original error and a later checkout check | [Select separate blocks](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat) in Unstoppable Code and review them together before sending.        |

## Same filename, different checkout

Suppose you're editing `src/cart.ts` in a worktree on `waku/cart`. An error in your dev server terminal points to `/Users/sam/shop/src/cart.ts`. You expected the path to start with `/Users/sam/shop-cart/`.

Pause before asking for a fix. Both checkouts can contain `src/cart.ts`. If the server is reading the copy in `shop`, an agent could spend a whole turn inspecting changes in `shop-cart` that the server never saw.

Start in the shell where you saw the error. Once you're back at a prompt, run these commands.

1. Check the current directory with `pwd`.
2. Find the repository root with `git rev-parse --show-toplevel`.
3. Read the branch name with `git status --short --branch`.
4. Match branches to paths with `git worktree list`.

Git’s top-level path identifies the checkout that contains your current directory. That's useful when you're several directories deep in a package.

Now compare the branch from `git status` with the paths and branches in `git worktree list`. If Git reports `/Users/sam/shop` as the root and lists `waku/cart` beside `/Users/sam/shop-cart`, you've found a mismatch worth investigating.

Those commands describe the shell now. You may have changed directories since starting the server.

## Open a fresh workspace shell in Waku

Select the local task you meant to work on. If you chose **Work in → New worktree** when creating it, Waku [created a separate checkout and a `waku/<name>` branch](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs) from the selected or default base.

Open **View → Toggle Right Panel**. The [keyboard shortcut](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/lib.rs) is `Cmd+Shift+B` on macOS or `Ctrl+Shift+B` on Linux and Windows.

Choose **Terminal** under **Open a surface**. With tabs already open, use [**+ → Terminal**](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/right_panel.rs). Run the same commands in the fresh shell.

Compare the two roots. If the task shell points to `shop-cart` and the original shell points to `shop`, try starting the server from the intended checkout using your project's usual command. Check which path appears if the error recurs.

## Bring both paths into an Unstoppable Code draft

For the Unstoppable Code example, start with a task where the server has already printed the error in the built-in terminal. Run the Git checks there and select a chat in the same task.

Lost the original error? Focus the terminal and press `⌘F` or `Ctrl+F` on Windows. Search for `shop/src/cart.ts`. You can [switch terminals using the numbered icons](https://unstoppable.ai/support/projects-and-repos/search-the-terminal) if you've forgotten which tab ran the server.

Press **Escape** to close search. If the error and checkout details are far apart in the same terminal, hold `⌥` or `Alt` on Windows and select a line in each block. Choose [**Send to chat**](https://unstoppable.ai/support/projects-and-repos/send-terminal-output-to-chat).

The blocks appear in terminal order. Remove private details and keep the two folder names distinct. Give the agent a specific question.

> The error points to `shop`, and my changes are in `shop-cart` on `waku/cart`. Can you check how the dev server resolves its project root before editing `src/cart.ts`?

## Which one should you pick?

If you regularly switch between local worktrees, start with Waku. A fresh task terminal gives you a useful second reading when you suspect an older shell is in the wrong directory.

Pick Unstoppable Code for the handoff once you’ve identified the active checkout. It's especially useful when you need to trim a long log while keeping the original path visible beside the Git output.

## Frequently Asked Questions

**Is the branch name enough?** Include the checkout root too. That's the part you can compare directly with an absolute path in an error.

**Can I write my question before selecting output?** Yes. Unstoppable Code adds the selection below your question after a blank line. You can still edit the draft.

## Related reading

- [Arrange the terminal beside a chat](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)
- [Five tools for naming and finding terminal tabs](/blog/categories/tool-comparisons/article/tools-for-naming-terminal-tabs)

## Sources

Waku sources checked December 29, 2026.

- [Terminal and shell startup](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/terminal.rs)
- [Right panel and terminal tabs](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/app/right_panel.rs)
- [Git worktree creation](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/crates/waku-core/src/worktree.rs)
- [Menu commands and keyboard shortcuts](https://github.com/egoist/waku/blob/10bcd728c9b2f07d664cfece3c8c870d3418ddd2/src/lib.rs)
