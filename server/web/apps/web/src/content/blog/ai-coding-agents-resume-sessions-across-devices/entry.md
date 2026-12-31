---
title: 'AI Coding Agents: Resume Sessions Across Devices (2026)'
seoTitle: 'AI Coding Agents: Resume Sessions Across Devices (2026)'
description: 'Compare four AI coding agents for resuming sessions across devices. Learn how to check that your agent can still see uncommitted edits.'
date: 2026-12-29
updated: 2026-12-29
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'AI coding agents',
    'resume coding sessions across devices',
    'Claude Code Remote Control',
    'uncommitted changes',
  ]
heroImage: /blog/ai-coding-agents-resume-sessions-across-devices/cover.webp
draft: false
---

**To resume a coding session on another device with your uncommitted edits, reconnect to the agent working in the original directory.** If you need to shut down your laptop, start the task in Kilo Cloud Agent so you can reopen it elsewhere.

## The Short Answer

| Tool             | Best for                                           | Deciding feature                                     | Link                                                                                                                   |
| ---------------- | -------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Claude Code      | A fix already underway in a terminal               | Run `/remote-control` inside the active session      | [Compare browser views](/blog/categories/tool-comparisons/article/watch-ai-coding-agent-runs-from-browser)             |
| HAPI             | Checking an unfinished patch from another computer | The web app shows the session’s Git diff under Files | [Unstoppable Code vs HAPI](/blog/categories/tool-comparisons/article/unstoppable-code-vs-hapi)                         |
| Unstoppable Code | Answering a desktop agent from a trusted phone     | Pair the phone with the computer that has the edits  | [Remote Control guide](https://unstoppable.ai/support/remote-and-teams/use-remote-control)                             |
| Kilo Code        | Switching off the laptop you started on            | Reopen a hosted task under Recent Sessions           | [Unstoppable Code vs Kilo Code](/blog/categories/tool-comparisons/article/unstoppable-code-vs-kilo-code-remote-access) |

Say you’ve added a failing test to `tests/test_export.py`. The input is `Torres, Ana`. Open the exported CSV in a spreadsheet and the customer’s last name lands in one column while the first name spills into the next. You’ve saved the test locally and left it out of the last commit.

Now switch computers. The chat still shows why the export failed. Does the agent have the test you wrote? Check the file itself.

## Claude Code can connect to a terminal session mid-fix

If Claude Code already has the failing test open on your office computer, type `/remote-control` in that session. Open the URL it prints in a browser on the second computer. Once connected, you can also find the session by name on claude.ai/code.

[Anthropic’s Remote Control guide](https://code.claude.com/docs/en/remote-control) explains why this works. The terminal and browser share a conversation, and Claude Code still reads files on the office computer. Leave that computer online with the Claude Code process running.

Ask Claude to read the new test from disk and quote the assertion. If you wrote the test by hand after Claude last read the file, compare the assertion it quotes with the one you just saved before asking it to change the exporter.

Check your account before leaving the office. Remote Control requires a supported Claude subscription and direct access to Anthropic. On Team and Enterprise, an owner has to enable it.

## HAPI lets you inspect the uncommitted change yourself

HAPI is handy if you want to read the patch from a second screen. Start the [HAPI hub](https://hapi.run/docs/guide/quick-start) and launch your installed agent through a command such as `hapi codex` on the machine with the test. The hub’s default address only works on that machine. One way to get a URL you can open elsewhere is to start the hub with `hapi hub --relay`.

Keep the coding machine awake and connected. Open the hub URL on the second computer and enter the access token if prompted. Select the existing session. Open [Files](https://hapi.run/docs/guide/faq) and look at the diff for `tests/test_export.py`. You should see the line that puts a comma in the customer’s name.

It’s tempting to try a second solution in a separate directory. HAPI’s [Branch with options](https://hapi.run/docs/guide/conversation-history) can create a new Git worktree from HEAD, the current commit. Your uncommitted test stays in the original directory. If you want to compare two fixes against exactly the same test, commit the test on your working branch before you create the second worktree from that commit.

## Unstoppable Code pairs your phone with the desktop

Suppose the agent pauses to ask whether it should strip the comma from the name. You can answer that on your phone. You’ll want to pair it while you’re still at your desk.

In the desktop account menu, open **Remote control** and enable it. Sign in to the same account on your phone and select the computer. Compare the six digits on both screens, then choose **Allow** on the desktop if they match. The [pairing guide](https://unstoppable.ai/support/remote-and-teams/use-remote-control) explains the access you’re granting. A paired device can run commands on the computer, so use a device you trust.

Leave the app open on an awake computer with an internet connection. From your phone, open the existing task and reply, “Keep the comma. Run the new test and show me the exported row.” The desktop agent can work with the copy you edited there.

## Kilo Code can reopen a hosted session after shutdown

If you’re packing the laptop for a trip, make the decision before writing the test. Connect GitHub or GitLab in **Integrations** and select the repository in [Kilo Cloud Agent](https://kilo.ai/docs/code-with-ai/platforms/cloud-agent). A new cloud worktree starts with a clone and its own branch. Write the test in that session. A fresh clone won’t include the changes sitting uncommitted on your laptop.

Sign in on the next device and open **Cloud Agents → Recent Sessions**. Select the [original session](https://kilo.ai/docs/collaborate/sessions-sharing). Wait for the composer to become available, then ask the agent to run the test again.

Watch the button label. If you tap [Continue](https://kilo.ai/docs/code-with-ai/platforms/mobile) on a finished session in the mobile app, Kilo copies the conversation into a new session where you can read the earlier discussion about the CSV export. Check for the test again.

## How to choose

If two tools fit your setup, try the same test with each before you leave your desk. From the second device, ask the agent to run the test and show you the failure. Can you tell from that screen which column contains `Ana`?

## Frequently Asked Questions

**How do I check for edits to an existing test after switching devices?** Ask the agent to run git diff HEAD -- tests/test_export.py from the project root. The diff includes staged and unstaged changes to the tracked file. If the diff is empty, check that the agent is in the directory where you saved the test.

**How do I find a new test file?** Run git status --short --untracked-files=all in the project root. Git lists individual files even inside untracked directories. Look for ?? before the path to your untracked test.

**Can I close the terminal after connecting Claude Code to a browser?** Only if Claude keeps running. Closing a terminal that ends the local process cuts off the remote session.

**Why does my computer show up as Offline in Unstoppable Code?** A sleeping computer appears offline. Wake it up. Check the connection and make sure the desktop app is still open.

**Can I keep working if the HAPI hub is on a separate server?** Yes. Even if the hub’s web page loads on your second device, you’ll still need a connection to the computer where you launched the agent.

## Sources

- Anthropic, [Remote Control](https://code.claude.com/docs/en/remote-control).
- HAPI guides to [Quick Start](https://hapi.run/docs/guide/quick-start), [reviewing the files in a session](https://hapi.run/docs/guide/faq) and [branching a session](https://hapi.run/docs/guide/conversation-history).
- Unstoppable Code, [Remote Control](https://unstoppable.ai/support/remote-and-teams/use-remote-control).
- Kilo Code documentation for [Cloud Agent](https://kilo.ai/docs/code-with-ai/platforms/cloud-agent), [saving and reopening sessions](https://kilo.ai/docs/collaborate/sessions-sharing) and [Mobile Apps](https://kilo.ai/docs/code-with-ai/platforms/mobile).
- Git documentation for [git diff](https://git-scm.com/docs/git-diff) and [git status](https://git-scm.com/docs/git-status).
