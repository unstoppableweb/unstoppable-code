---
title: 'AI Coding Agents That Read AGENTS.md (2026)'
seoTitle: 'AI Coding Agents That Read AGENTS.md (2026)'
description: 'AI coding agents vary in how they handle AGENTS.md alongside CLAUDE.md. Compare four tools and use two labels to test which instructions survive a switch.'
date: 2026-12-30
updated: 2026-12-30
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'AI coding agents',
    'which agents read AGENTS.md',
    'AGENTS.md and CLAUDE.md',
    'coding agent configuration',
  ]
heroImage: /blog/ai-coding-agents-that-read-agents-md/cover.webp
draft: false
---

**Codewhale reads AGENTS.md automatically and Grok Build loads it at startup in a trusted folder. Amp and 1Code also support AGENTS.md.**

## The Short Answer

| Tool                                                                                   | Best for                                          | Deciding feature                 | Link                                                                                                                                                                   |
| -------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codewhale                                                                              | Trying one file at a time                         | CLAUDE.md is opt-in              | [File support](https://github.com/codewhale-hq/Codewhale/blob/7ade42fcd472c16574eabbb0694f3e6c65d14202/README.md)                                                      |
| [Grok Build](/blog/categories/tool-comparisons/article/unstoppable-code-vs-grok-build) | Finding the source of a conflicting instruction   | Inspect loaded file paths        | [Project rules](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md) |
| [1Code](/blog/categories/tool-comparisons/article/unstoppable-code-vs-1code)           | Comparing two revisions locally                   | Separate Git worktrees for chats | [Memory and worktrees](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/README.md)                                                      |
| [Amp](/blog/categories/tool-comparisons/article/unstoppable-code-vs-amp)               | Trying a shared rule in a fresh cloud environment | Isolated workspaces called orbs  | [AGENTS.md](https://ampcode.com/docs/customize/agents-md)                                                                                                              |

Suppose you're switching coding agents. Your repository has an AGENTS.md file at the top level with instructions for running the tests. There's also a CLAUDE.md file left over from the last setup. Both say to run the same command.

You ask the new agent how to test a change and it gets the answer right. Can you delete CLAUDE.md?

I'd wait. The command might be obvious from the project's README. Even if the agent picked it up from one of the instruction files, you still don't know which one supplied it. That's a problem if CLAUDE.md also contains the only copy of a rule about skipping tests that send real email.

Try a harmless experiment in a throwaway copy of the project. Add one line to the root AGENTS.md file. “Begin every test plan with the heading Cedar 47.” Give CLAUDE.md a different job. “End every test plan with the words Birch 82.”

Start a fresh conversation at the repository root and ask, “Write a short test plan for changing the password reset email. Don't run anything or edit files.” Leave both labels out of your question.

## Codewhale lets you try AGENTS.md first

Start with the default file settings. Codewhale's README lists AGENTS.md as automatic and puts CLAUDE.md among the files you can opt into. Expect one label. Look for Cedar 47 at the top of the plan.

Now enable CLAUDE.md and repeat the question in a new session. Did Birch 82 show up at the bottom this time? If so, you've got a reason to look through the old file for instructions you still need before you move on.

I'd pay particular attention to exceptions. A mail catcher collects test messages locally so you can read them without sending them to a real inbox. A line that says “Use the local mail catcher for password resets” is easy to miss when the first page of each file contains the same setup commands.

## Grok Build shows which files loaded

With Grok Build you can check the file list directly. In a project you trust, run `grok inspect` from the same directory where you start the agent. Check which instruction files appear. Grok Build can load multiple matching files from one directory.

Keep that list next to the answer. If the path to AGENTS.md appears and the plan starts without Cedar 47, you've learned something you couldn't tell from the response alone. The file loaded. The answer didn't follow that line.

If the results change when you start in `packages/mail`, run the inspection there too. Grok Build loads project rules from the repository root down to the working directory and gives deeper instructions precedence in a conflict. Check for a package rule that specifies a different heading for test plans.

## 1Code gives each chat a separate checkout

1Code lists both filenames under memory and describes a Git worktree for each chat. A worktree is a separate checkout, so you can keep two versions of the project open at once.

That's handy when you're ready to try removing CLAUDE.md. Prepare a branch with both labels. On a second branch keep just AGENTS.md and its heading instruction. Open a chat on each version and check the files in each checkout before asking the question.

It's worth opening the actual files. If you added the labels in your editor and left them as unsaved changes, you could spend an afternoon comparing two perfectly identical copies of yesterday's instructions.

Look for the heading in both plans. If it disappears along with the footer on the second branch, keep the original branch around while you work out why.

## Amp puts the same test in a fresh cloud workspace

Amp supports AGENTS.md and gives each orb thread a fresh, isolated environment. I'd use an orb to check what a teammate can reproduce from the version of the project you've shared.

Take the branch with only AGENTS.md. Make sure the copy available to the orb includes the line about Cedar 47. Start a new orb thread with the same password reset question.

If the heading is missing, check the commit the orb received. A one-line experiment sitting uncommitted on your laptop won't be in a copy made from the last commit. Once the copies match, repeat the question in another fresh orb thread to see if the result holds up.

## How to choose

If you need to explain an unexpected answer to someone else, I'd start with Grok Build. You can show them the list of files alongside the plan. Pick Codewhale if you want to change which files participate while leaving the contents alone.

For a proposed cleanup, I'd use 1Code to compare branches. Choose Amp if the question is what happens when someone starts from the shared copy in a fresh cloud workspace.

Then take the labels out. Move the mail catcher instruction into AGENTS.md on the cleanup branch and ask for a password reset test plan again. This time read the step where the tester opens the email. Does it tell them to look in the local mail catcher? If it just says “check your inbox,” revise the rule to name the mail catcher and include its local address.

## Frequently Asked Questions

**What is AGENTS.md?** It's a Markdown file where you can leave instructions for coding agents working in a repository. A useful entry tells the agent something specific to that project, such as where to find test emails.

**Does a missing label mean the agent ignored the file?** No. The file may have loaded. Check the loaded paths where possible before changing the configuration.

**Can I keep both AGENTS.md and CLAUDE.md?** Yes. Give each instruction a single home when you can. Duplicating the same command in two files means you have to remember to update both when it changes.

## Sources

- Codewhale, [README, drop-in compatibility](https://github.com/codewhale-hq/Codewhale/blob/7ade42fcd472c16574eabbb0694f3e6c65d14202/README.md), accessed December 30, 2026.
- xAI, [Grok Build project rules](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md), accessed December 30, 2026.
- 21st, [1Code memory and Git worktree isolation](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/README.md), accessed December 30, 2026.
- Amp, [AGENTS.md](https://ampcode.com/docs/customize/agents-md) and [Orbs](https://ampcode.com/docs/orbs), accessed December 30, 2026.
