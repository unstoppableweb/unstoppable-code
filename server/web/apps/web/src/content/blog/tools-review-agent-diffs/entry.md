---
title: '4 Tools for Reviewing Coding Agent Diffs Before a Commit (2026)'
seoTitle: '4 Tools for Reviewing Coding Agent Diffs (2026)'
description: 'Keep one hunk in Zed, stage it in Diri, send selected lines to bb chat or batch comments in Orca. Compare four ways to review an agent’s patch before commit.'
date: 2026-11-27
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'review coding agent diffs',
    'review AI generated changes',
    'agent diff viewer',
  ]
heroImage: /blog/tools-review-agent-diffs/cover.webp
draft: false
---

**Use Zed to accept part of an agent's edit, Diri to stage part of a local patch, bb to ask about selected lines, or Orca to send several line comments back in one revision request.**

An agent fixes a date parser and changes the wording of its error message in the same file. The fix looks right. You're less sure about the wording because another program might read that message. A diff shows the lines that changed. What matters now is what you can do with those lines before anyone opens a pull request.

## The Short Answer

| Tool | Best for                                    | Deciding feature                          | Documentation                                                                                                                     |
| ---- | ------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Zed  | Keeping the parts of an agent edit you want | Accept or reject a block of changed lines | [Reviewing changes](https://zed.dev/docs/ai/agent-panel)                                                                          |
| Diri | Preparing a focused local commit            | Stage a file or an individual hunk        | [Worktrees and review](https://diri.sh/docs/worktrees.md)                                                                         |
| bb   | Asking why a particular line changed        | Add selected diff lines to chat           | [Git plugin](https://raw.githubusercontent.com/get-bb/bb/b0ddaad731565d7e4de68d824120d802fc78f7d5/plugins/git/PLUGIN_OVERVIEW.md) |
| Orca | Requesting a revision across several files  | Send pinned line comments together        | [Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff)                                                                 |

## Zed when you already know what to keep

Zed's Review Changes view brings agent edits from multiple files into one place. You can accept or reject a hunk, the block of neighboring changes a diff displays together. There's also an option to review changes inline within a file. If you want to read the rest of the parser before deciding, the file view gives the changed lines that context.

Check the boundaries. If the wording edit occupies its own hunk, you can reject that hunk and keep the parser fix. If both edits sit inside one hunk, read the entire block before acting. A review control that operates on a hunk treats the neighboring changes as one decision even when you have different opinions about them.

## Diri when the question is what to commit

In Diri's Review panel, you can stage a file or a hunk. Staging selects changes for the next Git commit. That's a different decision from throwing away a change. Perhaps the new error wording would be fine after someone checks the downstream program. You can leave that part unstaged while you prepare the fix, provided the edits are in separate hunks.

Read the staged diff before committing. If a new test expects the revised message, staging that test alongside the parser fix would still tie the two changes together. Make the test and the intended behavior agree first. Diri documents a limit for developers using remote hosts. Changes there are view-only in the panel, so try the staging workflow with a local checkout.

## bb when a line raises a question

Sometimes you can't tell whether an edit belongs until you understand why the agent made it. The Git plugin in bb lets you select diff lines and add them to chat. For the changed error message, a useful question would be “Which callers compare this text exactly?” Sending the actual lines tells the agent which occurrence of the string you're asking about.

Ask for evidence. If the agent points to a caller, open that code and read the comparison before deciding. If it only describes what the message means to a human, your original question is still open. Asking about a selection can help you investigate a patch even when you aren't ready to request another edit.

## Orca when two comments belong together

Orca lets you attach comments to changed lines and send them to the agent in a batch. Say the parser returns the new wording in one file and a test expects it in another. On the first change, ask to preserve the previous message. On the second, ask for a test that exercises the newly accepted date format. Send the two comments together so the agent sees the relationship before starting another revision.

Reopen the patch. A test may now pass because its expectation changed, while the original behavior you wanted to protect has disappeared. That's a reason to revisit both files even if only one comment seemed difficult to address.

## How to choose

Pick a small patch from your own work where you agreed with some of the changes. Before trying a tool, write down the decision you wanted to make at the time. “Leave this wording for another commit” calls for staging. “Keep the old wording” calls for rejecting or revising an edit. If your note starts with “Why,” try sending the specific lines to the agent and see whether the answer settles the question.

A useful trial ends when you can explain what the next commit would contain. Inspect the diff again after your action. Could you tell which edits are still in the checkout and which are ready to commit? Once a branch is ready for another set of eyes, [reviewing a branch with Claude and Codex](/blog/categories/ai-agents/article/review-a-branch-with-claude-and-codex-before-you-merge) covers a later review step. For tools that assess an entire pull request, see [AI code review tools](/blog/categories/tool-comparisons/article/ai-code-review-tools).

One more check is worth doing if the patch touches a public interface that another program depends on. Write down the precise input and output that should survive the change, then look for the assertion that would fail if the agent accidentally broke that promise while addressing your feedback.

## FAQ

**Can a single hunk include unrelated edits?** Yes. Ask for a smaller edit or adjust the file before using a whole-hunk action. Read the updated diff to make sure the change you intended to keep is still there.

**Does staging a change in Diri commit it?** Staging selects what will go into the commit. Check the staged diff before committing, particularly if the implementation and its test are in different files.

**When should I batch comments?** Batch them when the agent needs to understand how two changes depend on each other. Orca's line comments let you identify the relevant code in each file and send the feedback together.

## Sources

- [Zed agent panel](https://zed.dev/docs/ai/agent-panel), November 27, 2026.
- [Diri worktrees and review](https://diri.sh/docs/worktrees.md), November 27, 2026.
- [bb Git plugin overview](https://raw.githubusercontent.com/get-bb/bb/b0ddaad731565d7e4de68d824120d802fc78f7d5/plugins/git/PLUGIN_OVERVIEW.md), November 27, 2026.
- [Orca diff annotations](https://orca.dev/docs/review/annotate-ai-diff), November 27, 2026.
