---
title: 'Unstoppable Code vs Grok Build (2026): Where to Keep a Sample Test Report for a Skill'
seoTitle: 'Unstoppable Code vs Grok Build: Update a Sample Test Report'
description: 'Unstoppable Code vs Grok Build for maintaining a sample test report. Replace one file in a personal skill or keep the example in Git with your project.'
date: 2026-12-30
updated: 2026-12-30
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs grok build',
    'sample test report',
    'custom skill reference files',
    'grok build project skills',
  ]
heroImage: /blog/unstoppable-code-vs-grok-build-skills/cover.webp
draft: false
---

**Pick [Unstoppable Code](https://unstoppable.ai/support/getting-started/find-your-way-around-the-app) if you want to replace the sample test report in a personal skill and leave its other files alone. Pick [Grok Build](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#choosing-a-scope) if you want teammates to get the sample and the instructions together when they pull changes from Git.**

## The Short Answer

A skill is a set of instructions you can reuse across chats. A reference file gives the agent an example to follow. In this case, it's a completed test report showing how you'd like failures written up.

|                              | Unstoppable Code                                                                                                                                | Grok Build                                                                                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where to start               | Open [Orchestrator](https://unstoppable.ai/support/getting-started/find-your-way-around-the-app#new-task-and-the-main-items) in the desktop app | Run [`/create-skill`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#creating-skills-with-create-skill) in the project |
| Where the sample lives       | In your personal custom skill                                                                                                                   | In the [project’s skill folder](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#choosing-a-scope) under `.grok/skills/` |
| Next time the format changes | Supply the full contents of the replacement file                                                                                                | Edit the sample and [record the change in Git](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#choosing-a-scope)        |

## The report needs one more field

Say you have a skill called `test-report`. Its `SKILL.md` file tells the agent how to summarize a test run. Under `references/`, you keep a sample report called `sample.md` and a list of known intermittent failures called `known-failures.md`.

You'd like the report to include the command someone can run to reproduce a failure. Right now the sample only shows the test name and the error.

Because the instructions already tell the agent to follow the format in `references/sample.md`, the only file you need to change is the example that shows what a finished report looks like.

## Replace `sample.md` in Unstoppable Code

Open the desktop app and select [Orchestrator in the sidebar](https://unstoppable.ai/support/getting-started/find-your-way-around-the-app#new-task-and-the-main-items). That's the built-in assistant that can create or update a custom skill. Name the skill you want to change and supply a complete copy of the revised sample.

Give Orchestrator a request like this, followed by the entire report.

```text
Update my personal test-report skill. Replace references/sample.md with the contents below. Keep all other files as they are.
```

Include the parts you're keeping. If you paste only the new section with the command to reproduce the failure, that's all you've supplied for the replacement file.

You can leave `known-failures.md` out of the request. Other files stay in place unless you ask to remove them. That matters if someone has already spent time documenting which failures come and go.

Unstoppable Code ignores capitalization when it compares file paths for these updates. `references/Sample.md` and `references/sample.md` identify the same file.

## Put the report in the project with Grok Build

For the shared version, start with a Git repository, a project folder whose changes Git tracks. [Install Grok Build](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/README.md), open a terminal in the repository's top folder and run `grok`. Sign in through your browser. Use a project you trust, since [Grok checks folder trust](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md) before loading project skills at startup.

Enter [`/create-skill`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#creating-skills-with-create-skill) and name it `test-report`. Choose **Project** when Grok asks for the scope. Scope determines where the skill lives and which projects can use it.

Explain that the agent should follow `references/sample.md` when writing a report and consult `references/known-failures.md` when a test fails. Supply the revised `sample.md` with the reproduction command and the unchanged `known-failures.md`. [Review the description Grok drafts](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#how-it-works) before it writes the skill. Look for the report here.

```text
.grok/skills/test-report/references/sample.md
```

Before you commit the folder, open the sample at that path and check that the command appears next to the failing test where a teammate would look for it. Commit the folder, which records that version in Git, and push it to the shared repository. If the skill name is unique, teammates who pull the change into a trusted project can use [`/test-report`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#run-a-skill-by-name) in that project.

## Which one should you pick?

Suppose someone changes the project's test command next week. Would you ask them to update the sample in the same change?

If you would, use [Grok Build's Project scope](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md#choosing-a-scope). Whoever reviews the new command can check the example right beside it.

Maybe the command still works and you just prefer seeing it above the error. That's a personal formatting change. I'd send the revised sample to [Orchestrator](https://unstoppable.ai/support/getting-started/find-your-way-around-the-app#new-task-and-the-main-items).

## Frequently Asked Questions

**Do I have to send the old report too?** The full revised report is enough. Give Orchestrator the path so it knows which reference to replace.

**Can I keep a personal copy in Grok Build?** Yes. Choose User scope to save it under ~/.grok/skills/test-report/. The ~ stands for your home folder. That copy is available across projects.

**What happens if the whole organization wants the report format?** Grok documents packaging a skill in a plugin, a bundle people can install through a marketplace. For teammates working in one repository, committing the project folder covers the example above.

## Related reading

- [What Is an AI Agent Skill, and How Does It Help?](/blog/categories/ai-agents/article/what-is-an-ai-agent-skill)
- [Six coding tools for using a skill without restarting the chat](/blog/categories/tool-comparisons/article/coding-agents-use-a-skill-mid-session)

## Sources

Checked December 30, 2026

- [Skills](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md)
- [Plugins](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/09-plugins.md)
- [README, installation and startup](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/README.md)
