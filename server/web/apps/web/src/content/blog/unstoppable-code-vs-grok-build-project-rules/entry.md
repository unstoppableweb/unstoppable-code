---
title: 'Unstoppable Code vs Grok Build (2026) for saving project instructions'
seoTitle: 'Unstoppable Code vs Grok Build for project rules'
description: 'Unstoppable Code vs Grok Build for saving a rule about generated files. Decide which instructions belong in Git and which should reach only your chats.'
date: 2026-12-29
updated: 2026-12-29
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs grok build',
    'save project instructions',
    'AGENTS.md',
    'generated files',
    'coding agent project rules',
  ]
heroImage: /blog/unstoppable-code-vs-grok-build-project-rules/cover.webp
draft: false
---

**Choose Unstoppable Code to [give your chats and workflow runs different instructions](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions). Choose Grok Build to [scope rules to a package and inspect which files loaded](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md).**

## The Short Answer

If everyone who changes the API needs to know how to regenerate its client, commit the rule to the repository. Both tools can use `AGENTS.md`. Where you put the rest depends on who needs it.

| Who should get the instruction?   | Unstoppable Code                                                                                                             | Grok Build                                                                                                                                                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Everyone working in the repo      | Edit the repo’s [`AGENTS.md`](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions)            | Commit a [root `AGENTS.md`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md)                     |
| Your own sessions across projects | Set [Chats instructions](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions)                 | Save a Markdown file in [`~/.grok/rules/`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md)      |
| A narrower audience               | Choose [workflow runs or matching chats](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions) | Put [`AGENTS.md` inside the relevant directory](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md) |

## Write the rule where the work starts

Suppose your team checks a generated TypeScript client into `packages/client/src/generated/`. Because the source lives in `api/openapi.yaml`, a developer adding a `deliveryWindow` field to the orders API could spend the whole task in `api/` and never open the client package.

That changes where the rule belongs. Put it in the root `AGENTS.md` so someone starting with the schema gets the regeneration instructions too.

For this example, assume the repo defines an `npm run generate:client` script. Here’s the entry to commit.

### Generated API client

- Never edit files under `packages/client/src/generated/` by hand.
- To change the client, edit `api/openapi.yaml`, then run `npm run generate:client` from the repository root.
- Commit the regenerated client alongside the schema change. If regeneration fails, report the error and leave the generated files untouched.

Keep the command beside the rule. When the team renames the script, update both in the same pull request.

## Separate personal preferences in Unstoppable Code

For a [single-repository Code project](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions), edit `AGENTS.md` directly. Then decide how much detail you want when an agent finishes.

When the raw diff runs to hundreds of lines and you want a short summary grouped by endpoint, you can ask for that in your own chats without changing the shared file.

1. Open **Settings** and select **Personalization** under **Agents**.
2. Choose **Chats**, then **Add instructions** under **For some chats**.
3. Select **Append**. Set **Project type** to **Code**. This preference will apply to new chats across your Code projects, including unrelated repositories.
4. Ask for a summary of generated changes grouped by API endpoint. Select **Add instructions** to save.

Start a new chat. [Running chats keep their original instructions](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions), even after an app restart. If you want the same summary from automated runs, add that preference under **Workflows** too.

For a Code project spanning several repositories, [**Project settings** → **Instructions**](https://unstoppable.ai/support/agents-and-models/give-agents-standing-instructions) gives every worktree in that project the same guidance. Use it when the repositories share a regeneration procedure.

## Check the directory scope in Grok Build

Grant folder trust when prompted so Grok Build can load project rules at startup. Then run [`grok inspect`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md) from `api/`. Look for the root `AGENTS.md` in the listed paths.

Repeat from `packages/client/`. Open each additional file listed there and read its instructions to see if a package rule conflicts with the command at the root. Grok Build loads rules from the repo root down to the working directory, and [deeper files take precedence](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md) when instructions disagree.

## Which one should you pick?

For the orders example, I’d pick Grok Build if different packages already have their own generation instructions. Compare the commands in the loaded files with the script in `package.json` before running them.

I’d pick Unstoppable Code if the team shares one command and I want different reports depending on how the work runs. A chat can summarize endpoint changes while a workflow records the full list of regenerated files.

## Frequently Asked Questions

**Does grok inspect confirm the client was regenerated correctly?** It shows instruction paths and approximate token counts. To review the actual changes, pass the staged diff to Grok Build and ask whether the client reflects the schema change.

**Can personal instructions replace the repo rule in Unstoppable Code?** No. Personal instructions add to repository files. Replace applies to your main personalization instructions and earlier Append entries.

## Related reading

- [Give every new agent session your instructions](/blog/categories/ai-agents/article/give-every-new-agent-session-your-instructions)
- [Where should you put standing instructions for coding agents?](/blog/categories/tool-comparisons/article/standing-instructions-for-coding-agents)

## Sources

Grok Build sources checked December 29, 2026.

- [Project rules](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md)
- [Configuration and rule sources](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/05-configuration.md)
- [Headless mode](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/14-headless-mode.md)
