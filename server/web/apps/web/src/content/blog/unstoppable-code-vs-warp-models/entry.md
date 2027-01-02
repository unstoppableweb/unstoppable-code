---
title: 'Unstoppable Code vs Warp (2027): Choose a Model for One Hard Bug'
seoTitle: 'Unstoppable Code vs Warp (2027): Pick a Model for One Bug'
description: 'Unstoppable Code vs Warp for debugging a flaky test. Switch reasoning models in one chat or specify an Oz CLI model for repeat runs.'
date: 2027-01-01
updated: 2027-01-01
author: tommy-irish
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  - Unstoppable Code vs Warp
  - change model for one chat
  - Warp Oz CLI model selection
  - AI reasoning effort for debugging
  - debug a flaky test
heroImage: /blog/unstoppable-code-vs-warp-models/cover.webp
draft: false
---

**Use [Unstoppable Code](https://unstoppable.ai/support/agents-and-models/choose-a-model-and-effort) to give one debugging chat a different reasoning model without changing future chats. Use [Warp’s Oz CLI](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/model.rs) to put the model ID in a command you’ll run again.**

## The Short Answer

| What you want to do          | Unstoppable Code                                                 | Warp                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find a model for the bug     | Hover over a model to check **Reasoning** and **Context**.       | Run [`oz model list`](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/model.rs) to see the models available to the default Oz agent. |
| Give the problem another try | Select a different model in the open chat and adjust its effort. | Supply [the prompt and model together](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/agent.rs) in `oz agent run`.                  |
| Keep the choice local        | Leave **Default model** and **Thinking** alone in Settings.      | Use [`--model MODEL_ID`](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/model.rs) for that command.                                 |

## Give the next model a failure it can explain

Say `test_retry_after_timeout` passes on its own. When you run the whole file, the test occasionally fails because the HTTP client made three requests and the test expected two.

The first model suggested increasing the timeout. You tried it. The test still fails.

Save the failing assertion and the order the tests ran in, along with the command you used to run the test successfully on its own. Look up the timestamps of all three requests in the log.

Could a retry scheduled by the previous test still be running when this test starts counting requests?

Ask the next model to trace where the retry gets scheduled and identify any code that would let it survive fixture teardown. Try to reproduce that sequence before editing the code.

## Switch the model in your Unstoppable Code chat

In the chat where you tried increasing the timeout, wait for the agent to finish any queued work.

1. Click the model name in the composer or press ⌥M on Mac.
2. Open **All models**. To find a specific model, type its name in **Search models**.
3. Hover over the model to check **Reasoning**, then select it.
4. Click the effort level beside its name. Try **High** if available.
5. Send the question about the pending retry along with any evidence you haven’t already added to the chat.

When switching between Claude and Codex, choose **Switch chat** to continue in the current chat. **Start new chat** opens a separate chat with a summary and leaves the original open.

Ready for routine edits? Pick your usual model again.

To keep your [default models](https://unstoppable.ai/support/agents-and-models/set-default-models) for future chats, leave **Default model** and **Thinking** unchanged under **Settings → Agents → Models**.

## Put the model ID in an Oz command you can reuse

For the default Oz agent, run [`oz model list`](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/model.rs). Replace `MODEL_ID` below with the ID you want.

From the repository root, use [`--prompt` and `--model` together](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/agent.rs) to investigate the same failure.

```sh
oz agent run --model MODEL_ID --prompt 'Inspect tests/test_retry.py. test_retry_after_timeout passes alone but sometimes counts three requests instead of two in the full file. Trace pending retries through fixture teardown. Suggest a way to reproduce the extra request before editing anything.'
```

Save the command alongside the failing test order. Keep `--model` in the saved copy because [the model choice applies to that command](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/model.rs).

## Which one should you pick?

How much of the investigation could another developer reconstruct from the repository?

**Choose Unstoppable Code** if the chat holds most of the evidence about what you’ve already tried. Ask the next model why increasing the timeout didn’t help.

**Choose Warp** if you can reproduce the failure by running two tests in a particular order. To let a teammate repeat the investigation on their branch, put both test names in that order in the prompt and [specify the model in the Oz command](https://github.com/warpdotdev/warp/blob/c1f5e4b3c180cfd3755ca86eb54ca5b20b6f7592/crates/warp_cli/src/lib_tests.rs).

Which test owns the third request? Once you’ve traced it and changed the code, run the two tests in both orders. One passing run tells you little about an intermittent failure.

## Frequently Asked Questions

**Can I increase reasoning effort without changing models in Unstoppable Code?** Yes. Select the effort level in the composer or press ⌥T on Mac to cycle through the available levels. Models without reasoning don’t have an effort slider.

**Can I use an Oz model ID when running Claude or Codex through Oz?** Use a model name the selected agent accepts. Oz passes the model value directly to that agent.

**Will the same model give me the same diagnosis twice?** It might suggest another explanation. Keep the original failure log so you can compare both diagnoses against the same evidence.

## Sources

- Oz model selection rules, Warp, January 1, 2027.
- Agent run arguments, Warp, January 1, 2027.
- CLI command definitions, Warp, January 1, 2027.
- Model argument parsing tests, Warp, January 1, 2027.
