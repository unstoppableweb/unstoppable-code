---
title: 'Unstoppable Code vs Codeg (2026): Rerunning Tests in the Built-in Terminal'
seoTitle: 'Unstoppable Code vs Codeg: Built-in Terminals (2026)'
description: 'Unstoppable Code vs Codeg for rerunning tests. Keep a Codeg tab in the right folder or save a terminal preset that runs one test file in Unstoppable Code.'
date: 2026-12-21
updated: 2026-12-21
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs codeg',
    'codeg built-in terminal',
    'unstoppable code terminal presets',
    'rerun tests in a terminal',
    'terminal working directory',
  ]
heroImage: /blog/unstoppable-code-vs-codeg-built-in-terminal/cover.webp
draft: false
---

**Pick Codeg if you want to [keep a terminal tab](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L54-L165) open in the folder where you’re debugging. Pick Unstoppable Code if you want to [save a test command](https://unstoppable.ai/support/projects-and-repos/create-a-terminal-preset) and run it in a fresh terminal each time.**

## The Short Answer

| What you need             | Codeg                                                                                                                                                                                                       | Unstoppable Code                                                                                                                                              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check the starting folder | A [new terminal](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/contexts/terminal-context.tsx#L491-L522) starts in the active folder. Run `pwd` to see the path.  | Run [`!pwd` in a Code chat](https://unstoppable.ai/support/agents-and-models/use-the-composer#run-a-terminal-command) to see the path to the chat’s worktree. |
| Rerun one test file       | [Rename the tab](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L70-L142) and return to its shell to repeat the command. | Choose a [named preset](https://unstoppable.ai/support/projects-and-repos/create-a-terminal-preset) from the Terminal menu.                                   |

## Which copy of the test passed?

Say you’re working on a calendar app. When someone books a meeting until 10 a.m., the next person should be able to book the room starting at 10. Right now they can’t.

The app checks for overlapping meetings in two places. The website checks before you submit the form and the server checks again before it accepts the booking. Both have a file called `test/overlap.test.js`.

Which one did you run?

If the website lets you submit the form and the server turns down the booking, you can spend all afternoon running the website tests without ever seeing a failure.

Put the folder name in the test output. Use this command from the top of the project to check the server in `services/calendar`. This example assumes a Mac with a shell like zsh and a Node.js project that uses Node’s built-in test runner. Install the project dependencies first. If your project uses a different test runner, substitute the command you normally use to run that single file.

```sh
cd services/calendar && pwd && node --test test/overlap.test.js
```

The first part changes folders. Then `pwd` prints the working directory, the folder where your shell looks for the test file. Each `&&` means the command to its left has to succeed before the next one runs. If the folder is missing, the test won’t run.

## Rerun a test in a Codeg terminal tab

Select the project’s top folder in Codeg. From the conversations view, use the [terminal button at the top right](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/layout/right-edge-chrome.tsx#L71-L90) to open the terminal panel. Click [**+** on the terminal tab bar](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L151-L169) for a fresh shell in the [active folder](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/contexts/terminal-context.tsx#L491-L522).

Right-click the new tab, choose [**Rename**](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L102-L144) and enter `Calendar API`. Press Enter. Run the full command above and check that the printed path ends in `/services/calendar`.

Now edit the server code and go back to that tab. Leave off the `cd` this time.

```sh
pwd && node --test test/overlap.test.js
```

Why shorten it? Your shell is already in `services/calendar`. Repeating the original line would send it looking for `services/calendar/services/calendar`.

Changing the form too? [Open another tab](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L151-L169) and call it `Website`. Change to the website’s folder there. You can now switch between the two checks without changing directories again.

## Save the test as an Unstoppable Code terminal preset

Open the local Code project in the desktop app. In the chat for the server change, type `!pwd` and select [**Run terminal command**](https://unstoppable.ai/support/agents-and-models/use-the-composer#run-a-terminal-command). This opens a terminal in the chat’s Git worktree, the copy of the project where the agent is editing files. If you have two copies of the project on disk, compare the full path with the one where you made the change before saving the command.

Open **Settings** using the gear beside your name. Choose **Terminal** and select [**New preset** under **Presets**](https://unstoppable.ai/support/projects-and-repos/create-a-terminal-preset). Enter `Calendar API overlap` for **Name**. Choose the **Shell** you normally use for this project.

Paste the full line starting with `cd services/calendar` into **Command**. Select **Save preset**.

Back in the project, choose **Add panel** on the main panel bar. If you see a plus button instead, use **New tab**. Open **Terminal** and select **Calendar API overlap** under **Presets**.

Check the path on the first run. Keep the `cd` if the terminal starts at the project root. If the terminal starts somewhere else, adjust the command for that folder and confirm that the printed path points to the server in the worktree you meant to test. Each time you select the preset, [Unstoppable Code opens a new terminal](https://unstoppable.ai/support/projects-and-repos/create-a-terminal-preset#run-the-preset). You can leave the failed run open while you compare it with the next one.

## Which one should you pick?

If you’re still figuring out whether the website or the server rejected the booking, use [Codeg’s named tabs](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L54-L165). Once you know you’ll be running the same server test every time you touch the booking rules, save the [Unstoppable Code preset](https://unstoppable.ai/support/projects-and-repos/create-a-terminal-preset).

Either way, check one more booking. With the room booked from 9 to 10, try 9:59 a.m. The server should still reject it.

## Frequently Asked Questions

**Why is the new terminal button disabled in Codeg?** Select a folder first. Codeg enables the button when a folder is active.

**Why can’t I see my Unstoppable Code preset in the Terminal menu?** Open Settings and choose Terminal. Under Presets, turn on the switch beside the preset name.

## Related reading

- [Why Choose Unstoppable Code?](/blog/categories/ai-agents/article/what-is-unstoppable-code)
- [Best Git Worktree Tools for AI Coding in 2026](/blog/categories/education/article/best-git-worktree-tools-ai-coding-2026)

## Sources

- Codeg v0.55.0, checked December 17, 2026 · [Desktop terminal button](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/layout/right-edge-chrome.tsx#L71-L90) · [Terminal tabs](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/components/terminal/terminal-tab-bar.tsx#L54-L169)
- Codeg v0.55.0, checked December 17, 2026 · [New terminal directory](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src/contexts/terminal-context.tsx#L491-L522) · [Shell working directory](https://github.com/spacering-net/codeg/blob/10261bd9877b8333b48539b139d1e14087249be2/src-tauri/crates/codeg-acp/src/terminal/manager.rs#L499-L532)
