---
title: 'Hosted vs Local Coding Agent Costs in 2026: Amp, Codex, Devin and Zed'
seoTitle: 'Hosted vs Local Coding Agent Costs: 4 Tools (2026)'
description: 'Hosted vs local coding agent costs for a long job. Compare Amp’s runner minutes, Codex and Devin plan usage, and Zed’s hosted or local models.'
date: 2026-12-02
author: aaron-quirk
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'hosted vs local coding agent costs',
    'long coding agent sessions',
    'coding agent billing',
    'cloud coding agent costs',
  ]
heroImage: /blog/hosted-vs-local-coding-agent-costs-2026/cover.webp
draft: false
---

**For a long coding job, compare where the commands run and where the model runs. Amp meters hosted runner time separately, Codex includes cloud access on Plus and Devin pools usage on Teams, and Zed lets you keep the editor local while choosing who runs the model.**

Say a dependency upgrade needs an hour of tests. You could leave a checkout running on your own machine or hand the job to a service that supplies a machine. Either way, an agent may still ask a hosted model to interpret the failures.

## The Short Answer

| Tool  | Best for                                                          | Deciding billing detail                                    | Link                                                                                    |
| ----- | ----------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Amp   | Comparing a rented sandbox with one you run                       | Hosted orb minutes are metered separately from agent usage | [Amp comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-amp)     |
| Codex | Switching between your terminal and cloud tasks on a ChatGPT plan | Plus includes local and cloud access                       | [Codex comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-codex) |
| Devin | Handing off cloud work with a team budget                         | Teams draws from shared on-demand credits                  | [Devin comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-devin) |
| Zed   | Using a locally served model from an editor                       | Use Zed-hosted tokens, your own provider or a local model  | [Zed comparison](/blog/categories/tool-comparisons/article/unstoppable-code-vs-zed)     |

## Amp charges separately for the machine

Amp calls its coding sandboxes orbs. An Amp-hosted orb runs the tools that edit files and execute commands. Amp bills hosted orb time by the minute, separately from agent usage. On the free Hobby plan, hosted orbs are pay-as-you-go. Amp lists a standard rate of $0.08 per hour for an `a1.tiny` orb and charges nothing while an orb is paused. [Amp pricing](https://ampcode.com/pricing) · [Orb sizes and costs](https://ampcode.com/docs/orbs/sizes-and-costs)

Suppose that hour of tests fits on a tiny orb and the orb stays active for exactly an hour. At that rate the sandbox costs eight cents, before agent usage charges. Check the orb size. A build that needs more memory may put you on a higher rate. Two active orbs running for an hour each also give you two hours of compute to account for, even if both finish before lunch.

You can host the orb yourself. Amp includes self-hosted orbs on Hobby and on Individual. The same goes for Teams. Your machine or infrastructure bill takes the place of Amp’s hosted orb charge, while agent usage still has to be covered. Amp still runs the agent loop and inference when you self-host the orb. [Amp self-hosting docs](https://ampcode.com/docs/orbs/self-hosted) · [Amp usage charges](https://ampcode.com/docs/pricing)

## Codex offers cloud tasks on ChatGPT Plus

With ChatGPT Plus, which OpenAI lists at $20 per month, you can use Codex locally or send a task to Codex Cloud. If you sign in to the CLI with an OpenAI API key instead, model usage goes on the API bill at per-token rates. [Codex plan pricing](https://learn.chatgpt.com/docs/pricing) · [OpenAI API rates](https://developers.openai.com/api/docs/pricing)

Suppose you work interactively in the morning and hand off a migration to Codex Cloud after lunch.

## Devin pools team usage

Cognition lists cloud access on the $20 monthly Pro plan. Pro has an included usage allowance and additional usage billed at API pricing after you use it up. The Teams plan is $80 per month for up to 100 members. Under Teams, paid usage draws on shared on-demand credits. [Devin product overview](https://devin.ai) · [Devin pricing](https://devin.ai/pricing)

A team planning a batch of overnight jobs can start by checking how many credits the team has left. A team with one person doing the long jobs can also use a single run to gauge how much of the pool that workload takes before more people start using it.

## Zed can keep the model on your hardware

Zed is a local editor. On Personal, you can use your own API key or run an external agent with its own billing. Pro costs $10 per month and includes $5 of tokens for Zed-hosted usage. Additional hosted usage is billed at the model’s API list price plus 10%. [Zed pricing](https://zed.dev/pricing) · [External agents](https://zed.dev/docs/ai/external-agents)

Zed Agent can use Ollama or LM Studio. Both can serve models locally. Before you budget for the dependency upgrade, see whether the build and the model fit in memory together on the hardware you already have. Price out a bigger machine if the job needs one. [Use a local model in Zed](https://zed.dev/docs/ai/use-a-local-model)

## How to choose between hosted and local

Pick one real job. A dependency upgrade that builds from a clean checkout and has a test suite you trust will do. Start both runs from the same commit. Keep the checks the same and, where possible, use the same model and billing route so you can see what changing the execution environment does to the bill.

Count setup time too. A cloud runner may need dependencies or credentials you already have on your machine, which matters if you have to rebuild that environment for every new repo. A local run may tie up the workstation you need for another job. Include the cost of any tests you still run on a separate build server. The useful number is what it costs to get through the same job on each setup.

## Frequently Asked Questions

**Does running a coding agent locally avoid model fees?** Local execution puts the commands on your machine. If the agent calls a hosted model, those requests still draw on a plan or go on a provider bill. With a model you run yourself, you supply the compute for inference as well.

**Can a coding agent bill for time spent waiting on tests?** An active Amp-hosted orb is billed by the minute, which can include time spent running tests. Amp stops charging for orb time when the orb pauses. Count active runner time separately from model usage.

## Sources

- [Amp plans](https://ampcode.com/pricing), [usage billing](https://ampcode.com/docs/pricing), [orb sizes and costs](https://ampcode.com/docs/orbs/sizes-and-costs) plus [self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted), accessed December 2, 2026.
- [OpenAI pricing and Codex allowances](https://learn.chatgpt.com/docs/pricing) and [OpenAI API rates](https://developers.openai.com/api/docs/pricing), accessed December 2, 2026.
- [Devin product overview](https://devin.ai) and [plans and pricing](https://devin.ai/pricing), accessed December 2, 2026.
- [Zed pricing](https://zed.dev/pricing) and docs for [external agents](https://zed.dev/docs/ai/external-agents) or [local models](https://zed.dev/docs/ai/use-a-local-model), accessed December 2, 2026.

![Two execution paths for the same coding job, on your machine and on a hosted runner](/blog/hosted-vs-local-coding-agent-costs-2026/cover.webp)
