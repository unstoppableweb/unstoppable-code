---
title: 'Add reference files to a custom agent skill'
seoTitle: 'Add reference files to a custom agent skill'
description: 'Add reference files to a custom agent skill in Unstoppable Code. Give your agent a sample report and change one example without rewriting the instructions.'
date: 2026-12-29
author: hassan-ali
tags: [ai-agents, developer-tools]
keywords: ['custom agent skill', 'SKILL.md', 'skill reference files']
heroImage: /blog/add-reference-files-to-a-custom-agent-skill/cover.webp
draft: false
---

**In Unstoppable Code on desktop, you can ask Orchestrator, the built-in assistant, to add a reference file to a custom skill you wrote.** A skill gives your agent reusable instructions. The extra file can hold an example you'd like the agent to follow.

## Short Answer

| What you want to change           | What to ask Orchestrator to edit                                         |
| --------------------------------- | ------------------------------------------------------------------------ |
| The instructions for every report | The main file, `SKILL.md`                                                |
| A sample of a finished report     | A separate file such as `references/report.md`                           |
| One line in that sample           | Ask it to read the sample first and write back the complete revised file |

## Give your agent an example to follow

Say you've written a skill that turns test results into a report. Every report should start with the name of the test that failed and give the reader the exact command to run if they want to reproduce the failure.

What should that look like on the page? You could paste a sample report into the instructions. But if you want to try a different layout next week, it's handy to have the sample in its own file.

Open Orchestrator in the desktop app. If your skill is called `test-report`, try this request, followed by a sample you've written with dummy data.

> Read my custom skill named test-report. Save the sample below as references/report.md inside that skill. Add a line to SKILL.md telling the agent to read references/report.md for the layout when it writes a report. Keep the other instructions.

![The instructions point to the example by its path inside the skill](/blog/add-reference-files-to-a-custom-agent-skill/path.webp)

The path starts inside the skill's folder. That's why the request names `references/report.md` without a drive name or a path to your project. Asking for the line in the instructions gives the agent a reason to open the example.

## Change the sample after you try it

Before testing the sample in a new chat, [check that the chat loads your skill](/blog/categories/ai-agents/article/how-i-keep-agent-skills-and-mcp-servers-in-order). Ask the agent to use the skill to write a report from a set of test results.

Suppose the report puts the command at the bottom, a long scroll from the name of the failed test. You want those two lines together. Give Orchestrator a narrower request this time.

> Read references/report.md in my test-report skill. Move the command directly below the test name. Write the whole revised example back to the same path and show me the saved file.

![Move the command next to the test name in the example](/blog/add-reference-files-to-a-custom-agent-skill/revision.webp)

Why ask for the whole file? Writing to an existing path replaces its contents. If the agent sends only the two lines you've moved, those lines become the entire example.

The other supporting files stay as they were. To take one out, ask Orchestrator to remove it by its path. You can't remove `SKILL.md` that way.

## Check what will travel with the skill

Before sharing a custom skill, ask Orchestrator to list its files and open the example. When you share the skill with another person, they get a copy of the sample report along with the instructions you wrote for the agent.

![Check the instructions and sample together before sharing](/blog/add-reference-files-to-a-custom-agent-skill/share.webp)

If the sample contains a real project name, swap in a fictional one. For details that belong to one project, see [how project memory works](/blog/categories/ai-agents/article/how-i-use-memory-with-agents).

## Frequently Asked Questions

**Can I add a reference file when I create a skill?** Yes. Include the example's path and text in your request.

**What happens if I change the capitalization of a file name?** The update matches paths without regard to case. Use a different name if you want to keep both examples.

**Can I keep a sample out of the shared copy?** Remove it from the custom skill before sharing and take out the line that directs the agent to it.

## Sources

Background on the file format, read December 29, 2026.

- [Agent Skills overview](https://agentskills.io/what-are-skills)
- [Agent Skills specification](https://agentskills.io/specification)
- [Best practices for skill creators](https://agentskills.io/skill-creation/best-practices)
