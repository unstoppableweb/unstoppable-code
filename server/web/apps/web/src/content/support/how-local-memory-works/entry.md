---
title: 'How local memory works'
description: 'Local memory is on by default. Agents save what is worth keeping, see a short memory excerpt with each message, and the app tidies it up in the background.'
date: 2026-12-17
updated: 2026-12-28
author: drew-steadman
category: agents-and-models
keywords:
  - how memory works
  - claude code memory
  - codex memories
  - memory consolidation failed
  - prompt is too long
  - context window
  - organization memory
heroImage: /support/agents-and-models/how-local-memory-works/hero.png
draft: false
---

Local memory lets agents remember useful context from one chat to the next, such as your preferences, decisions and the reasons for them, and quirks of your setup. It's saved as files on your computer, and it's on unless you turn it off.

**Desktop app only.** Local memory is stored on the computer that runs the desktop app.

You'll find it in **Settings** under **Memory**, on a page titled **Local memory**. The **Use local memory** switch turns it on or off. See [Turn local memory on or off](/support/agents-and-models/turn-on-local-memory).

## How memories are saved

There are two kinds of memory: your personal memory, which every project can use, and each project's own memory. Memories reach them in these ways:

- **Agents save notes.** When an agent learns something that would be hard to work out again from your files, it can save a short note. That includes preferences, decisions and their reasons, approaches that failed, and quirks of your environment. Each note holds up to 2,000 characters.
- **You ask.** Tell the agent "remember this", and it saves a note.
- **Claude Code and Codex memory is imported.** The app copies the memory files that Claude Code and Codex keep on your computer into its own memory. It only reads those files and never changes them. Files larger than 4 MB are skipped.
- **Your past chat titles.** When the app looks for projects you've used in Claude Code or Codex, it sends the titles of those chats to the **Memory** model, which summarizes them into a short profile in your personal memory.

In this release, learning facts from your chats on its own is off by default, so what's saved comes from agents, your requests, and imports.

## What agents see with each message

With most messages you send, the app adds a short excerpt of memory to the agent's prompt. The excerpt holds the start of your personal memory index and the project's memory index, plus the three newest notes in each, up to 16 KB in all. Agents are told to treat it as reference, not instructions, and to search memory before they say they don't know something. Agents search and open the rest of memory, such as topic files, with their memory tools.

To keep a project's chats away from your other memories, open **Project settings** for that project and turn on **Private memory**. Agents in that project then won't use memory from your other projects or your organization, and new memories stay in the project.

## How memories are tidied up

New notes and imports wait as **Recent notes** until the app consolidates them. Consolidation uses an AI model to fold them into an index and a set of topic files.

- **When it runs.** After a chat finishes, the app waits until the project has been quiet for 5 minutes. It then consolidates that project's memory and your personal memory, at most once an hour each, and only when something new is waiting.
- **Which model runs it.** The **Memory** row in **Settings** > **Models** > **Per-task models** picks the model. **Automatic** uses a Codex model when the app's model list includes one, and a Claude model otherwise. You can also choose **Same as default** or a specific model, including a local Ollama model. If the chosen model can't run, the app skips the run instead of switching to another provider. Consolidation runs on your subscription or AI gateway for that model, or on AI credits when your credits settings send that provider's work there. Unlike other background jobs, it doesn't move to AI credits because you aren't signed in to the model's provider.
- **Size limits.** The index is kept to 200 lines and 25 KB. Topic files that agents haven't used or changed in 90 days are removed.
- **Fitting the model.** In version 1.36.1, each run sends up to 192 KB each of topic files, recent notes, and imports, plus the index. It takes up to 200 recent notes at a time. It doesn't check the model's context window, so a run can be too large for a model with a small one. To see which version you have, open **Settings** and select **About**.
- **Fitting the model, in versions after 1.36.1.** Each consolidation request is sized to the context window of the model on the **Memory** row, with room left for the instructions and the model's answer. When more is waiting than one request can hold, a run splits it across up to 4 requests and saves the result of each before the next starts. Anything still waiting stays in **Recent notes** for the next run, so no note is dropped. If a request to the model fails, later runs send smaller requests, down to a quarter of the model's window, as long as the instructions and the index still fit. A run that catches up goes back to the full window.

To start over from your saved notes and imports, choose **Rebuild memories…** from the menu in your memory list. The app saves a snapshot of the current index and topics first. A rebuild can take several minutes.

To go back to an earlier state, ask Orchestrator to restore a memory snapshot. It asks you to confirm before it replaces the index and topics. The app keeps the 10 newest snapshots, plus the latest one from before a rebuild and before a restore.

**Your memories**, in **Settings** under **Memory**, shows how consolidation is going: how many notes are waiting, when it last ran, or why it failed.

## Claude Code and Codex memory

Claude Code has its own auto memory, and Codex has its own memories. While **Use local memory** is on, the app turns both off in the sessions it starts, so two memory systems don't run at once. Your instruction files, such as `CLAUDE.md` and `AGENTS.md`, aren't affected. See [How instructions combine](/support/agents-and-models/how-instructions-combine).

When you turn local memory off, sessions the app starts follow Claude Code's and Codex's own memory settings again. When you run Claude Code or Codex outside the app, they work as you've set them up.

## Sync across computers

Memory sync isn't available for every account. If **Sync across computers** doesn't appear on the **Local memory** page after you sign in, your memories stay only on this computer.

Where it is available and you turn it on, your memories upload to your Unstoppable Code account so your other computers get them. While **Consolidate in the cloud** is on, which it is by default, Unstoppable servers can consolidate new memories with an AI model when none of your computers is on. **Delete from the cloud** removes them from your account and turns sync off. Each computer keeps its own copy.

## Organization memory

Organization memory is a separate, hosted feature. It's built from sessions shared with an organization, not from the memory files on your computer. The **Use organization memory** switch on the **Local memory** page is on by default.

For chats in projects that an organization owns, the app sends your message and some context from the chat, such as recent messages and the branch name, to Unstoppable Code. It searches the organization's memory and adds what's relevant to the turn. Chats in your personal projects send no such request. If the switch reads "Not available for your account.", organization memory isn't available to you. See [Where your data goes](/support/privacy-and-security/where-your-data-goes).

## Models that can consolidate

Any model the **Memory** row offers can consolidate memory, including Claude, Codex, and local Ollama models. A local Ollama model set to a small context window can cut a request short without an error. Give the model you use for memory at least 128K tokens of context.

In versions after 1.36.1, the app reads the model's context window from its model list. When the list doesn't give one, as with many Ollama models, it assumes 128K tokens. A model with a larger context window consolidates more per request, so a large memory finishes in fewer runs. A model with a very small context window, such as 8K tokens, can't hold even the instructions and the index. The run then stops before it sends anything, and your notes stay saved.

## If consolidation can't run

When a run fails, **Settings** > **Memory** > **Your memories** shows why, usually after "Couldn't consolidate memories:". Your recent notes and imports stay saved until a run can consolidate them.

In version 1.36.1 and earlier, a run with a lot to send can fail with an error that the prompt or input is too long. In versions after 1.36.1, a run that can't fit the selected model stops before it sends anything. The next run doesn't send the same oversized request again.

These steps help in every version:

- **The context window is too small.** Choose a model with a larger context window for the **Memory** row in **Settings** > **Models** > **Per-task models**, or set it back to **Automatic**.
- **The memory index is too large.** The index normally stays under 25 KB, but an index edited outside the app can grow past what a model can read. In **Settings** > **Memory**, select **Your memories**, filter the list to **Index**, and choose **Edit** from its **More actions** menu to shorten it. A model with a larger context window also helps.
- **A Codex model is another option** when runs on a Claude model keep failing because the model's answer can't be used. Choose one for the **Memory** row. Claude models consolidate memory too. A Codex model doesn't help when a run is too large, because Codex models usually have a smaller context window than the largest Claude models.
- **Delete what you don't need.** Filter the list to **Topics** or **Recent notes**, and choose **Delete** from a memory's **More actions** menu.
- **Turn off local memory** as a last resort. Consolidation stops, and the memories already saved stay on your computer.

## Related articles

- [Turn local memory on or off](/support/agents-and-models/turn-on-local-memory)
- [Give agents standing instructions](/support/agents-and-models/give-agents-standing-instructions)
- [Set default models](/support/agents-and-models/set-default-models)
- [Where your data goes](/support/privacy-and-security/where-your-data-goes)
