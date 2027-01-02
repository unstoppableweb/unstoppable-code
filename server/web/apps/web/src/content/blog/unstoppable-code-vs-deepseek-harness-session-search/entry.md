---
title: 'Unstoppable Code vs DeepSeek Harness (2026): Find a Past Chat by Error Message'
seoTitle: 'Unstoppable Code vs DeepSeek Harness: Find Chats by Error'
description: 'Unstoppable Code vs DeepSeek Harness for finding a past chat by error message. Look up contacts_email_key in tool output or search for a phrase you pasted.'
date: 2026-12-31
updated: 2026-12-31
author: michael-campagnolo
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs deepseek harness',
    'find a past chat by error message',
    'session search',
    'search archived chats',
  ]
heroImage: /blog/unstoppable-code-vs-deepseek-harness-session-search/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/work-without-code/find-past-chats-and-files) if the error appeared only in the agent's tool output. Pick [DeepSeek's developer preview](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/README.md) if you pasted the error into a prompt and want to [compare highlighted excerpts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md) across indexed sessions.**

## The Short Answer

| What you remember                           | Unstoppable Code                                         | DeepSeek Harness                                                                                                                                                                                                                |
| ------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The import failed with `contacts_email_key` | Search across sidebar projects and check **In content**. | [Search sessions](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md) across workspaces. Message matches require a search index.              |
| The agent ran the import and saw the error  | Search includes text the agent's tools returned.         | The [SQLite search provider](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/session-search/session-search-sqlite/README.md) leaves tool result indexing off by default. |
| You archived the investigation              | Open the archived result to read the history.            | [Unarchive the session](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md) to open it.                                                       |

Say you're importing a list of contacts and the job stops halfway through. You recognize the error.

`duplicate key value violates unique constraint "contacts_email_key"`

You went through this last month. Someone on the team wants to know if they can take out the duplicate rows and run the import again.

I'd hold off. Last time you may have had two rows with the same email address in the spreadsheet. Or the first half of the file may have gone through before the job stopped and you got the error on the second attempt.

The bit you want from the old chat is how you figured out which one happened.

## Find the error in Unstoppable Code

On desktop, select the **Search** magnifying glass at the top of the sidebar. Signed out? Look for the **Search** row near the top. Press **⌘K** on Mac or **Ctrl+K** on Windows if you prefer the keyboard. Type `contacts_email_key`. You can do this from whichever project you have open.

Skip down to **In content**. It's the last section. **Chats** gives you title matches and there's a good chance you called this one something like _November list upload_.

This is where I'd use Unstoppable Code if all I did last month was ask the agent to run the import. Even if the agent replied with a plain English explanation and I never typed the database error myself, [Search includes the output the tool returned](https://unstoppable.ai/support/work-without-code/find-past-chats-and-files).

Open the result, even if it has an **Archived** badge. You can read the conversation with the task still archived. Press **⌘F** on Mac or **Ctrl+F** on Windows in the open chat and look for `contacts_email_key` again.

Read back a few messages. Did the agent report saving any contacts before the job stopped? Was there a second attempt?

## Search for a phrase in DeepSeek Harness

Suppose you pasted the error into a few different sessions while sorting this out. You also remember seeing the same wording in a conversation about duplicate invoice numbers, so you'll want to check which table the error came from.

In the sidebar, choose [**View options → All conversations (show archived)**](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/src/client/locales.ts) if you're unsure where you left the investigation. Select **Search sessions** and enter `contacts_email_key`. The [sidebar searches every workspace](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md). Title matches can appear while the app is still looking through messages.

If all you have is the wording from the error, try `"duplicate key value"` with the quotes. The [SQLite search provider](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/session-search/session-search-sqlite/README.md) treats the words inside the quotes as one phrase. That can turn up both investigations. Look for the constraint name in the [highlighted excerpts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md) to pick out the contacts one.

An excerpt shows up to two lines. If you need more context, [select the session](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md) and look back through its history. The [sidebar opens the session](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx#L1179-L1188) without targeting a specific message. For an archived match, choose **Unarchive** first.

One detail worth checking before you give up on a search is [which messages the search index covers](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/session-search/session-search-sqlite/README.md). A prompt asking the agent to run an import and the output of that import are separate pieces of text. If tool results weren't indexed, try a phrase you remember typing, like `"November list"`.

## Which one should you pick?

I'd try this with a job your team runs every month. Give the person who ran it the error line and see if they can find the chat that explains what went wrong last time.

If they routinely archive finished work and only need to read the old instructions, I'd pick Unstoppable Code. If they paste logs into several chats and need to tell similar failures apart before opening one, I'd pick DeepSeek's [indexed sidebar search](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md).

## Frequently Asked Questions

**Does Unstoppable Code search inside an attached error report?** Unstoppable Code Search doesn't read attachment contents.

**Can I find a DeepSeek session without a content index?** Yes. The sidebar can still match a session title, workspace name or session ID. Try November if you remember the title.

## Related reading

- [Arrange chats, files and the terminal side by side](/blog/categories/developer-tools/article/arrange-chats-files-and-the-terminal-side-by-side)

## Sources

Checked December 31, 2026

- [DeepSeek developer preview](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/README.md)
- [Workspace sidebar and session search](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/client/ui-workspace/README.md)
- [SQLite session search settings and matching rules](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/session-search/session-search-sqlite/README.md)
