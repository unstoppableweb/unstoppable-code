---
title: 'What Is Shadow AI? A 2026 Guide for Engineering and Team Leads'
seoTitle: 'What Is Shadow AI? Risks and How to Manage It (2026)'
description: 'What is shadow AI? The AI tools your team uses without approval, the real risks, and a 30-day plan to bring it into the open without banning AI.'
date: 2026-12-04
author: michael-campagnolo
tags: [education, enterprise, ai-agents]
keywords:
  - 'shadow ai'
  - 'what is shadow ai'
  - 'shadow ai risks'
  - 'shadow ai vs shadow it'
  - 'how to manage shadow ai'
  - 'ai policy for employees'
heroImage: /blog/what-is-shadow-ai/cover.webp
draft: false
---

**Shadow AI is any AI tool, model, or agent people use for work without the company knowing about it or approving it, like a personal ChatGPT account, an unvetted coding assistant, or an API key paid for on someone's own card.** It is almost never malicious. It usually means the approved tools are slower, worse, or missing.

That's why banning it rarely works. The goal for a team lead isn't zero AI. It's AI you can see: known tools, approved models, clear data rules, and spend that shows up somewhere.

This guide covers what shadow AI looks like on an engineering team, what the research says about the risks, and a 30-day plan to bring it into the open.

## The Short Answer

1. **Shadow AI is unapproved AI use at work.** Chatbots, coding assistants, browser extensions, and agents nobody signed off on.
2. **It's common.** Microsoft and LinkedIn found 78% of AI users bring their own AI tools to work (2024 Work Trend Index).
3. **The main risk is data.** Code, customer data, and secrets end up in tools with unknown retention and access.
4. **It costs more when something goes wrong.** IBM found high shadow AI use added about $670,000 to the average breach (2025).
5. **Bans push it underground.** Give people a better approved option and they'll use it.
6. **The fix is visibility.** Ask what people use, approve a short list of models, set data rules, and track spend.

| Risk                            | What it looks like on an engineering team                          | How to bring it into the open                                      |
| ------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| **Data leaks**                  | Pasting source code or a customer record into a personal chatbot   | Approved accounts plus a simple green, yellow, red data rule       |
| **Agents with too much access** | A coding agent running with full shell access and a personal token | Isolated workspaces, scoped tokens, and plan approval before edits |
| **Hidden spend**                | API keys on personal cards, five overlapping subscriptions         | One place to see cost per project, chat, and pipeline run          |
| **No review**                   | AI-written code merged without anyone knowing an AI wrote it       | The same review gates for AI changes as for human ones             |
| **Compliance gaps**             | No record of which tool touched which data                         | An audit trail and a short list of approved providers              |

## What Is Shadow AI?

IBM defines shadow AI as "the unsanctioned use of any artificial intelligence (AI) tool or application by employees or end users" without IT approval or oversight ([IBM](https://www.ibm.com/think/topics/shadow-ai), Oct 2024).

On an engineering team, it usually looks like one of these:

- **A personal chatbot account** used to debug production logs or explain a stack trace.
- **A coding assistant or IDE plugin** someone installed because it was faster than the approved one.
- **An API key on a personal card,** wired into a script or an agent.
- **A browser extension** that reads every page, including internal dashboards.
- **An agent with real permissions,** like a coding agent that can run shell commands, push to git, or call internal APIs with someone's own token.
- **A model switch** nobody discussed, like moving sensitive work to a new provider because it scored well on a benchmark.

None of these people are trying to cause trouble. They're trying to get work done. That's the most useful thing to remember about shadow AI.

## Shadow AI vs Shadow IT

Shadow IT is any software or service used without IT approval. Shadow AI is the AI slice of it. IBM notes it raises AI-specific concerns about data, model outputs, and decision-making ([IBM](https://www.ibm.com/think/topics/shadow-ai)).

|                             | Shadow IT                      | Shadow AI                                                            |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| **Example**                 | An unapproved file-sharing app | A personal AI account used on work code                              |
| **What leaves the company** | The files you upload           | Anything you paste or the agent reads, often far more than you meant |
| **How it acts**             | Stores and shares              | Generates code and text, and agents can take actions                 |
| **How easy to spot**        | A new app or a new login       | Often just a browser tab or a terminal command                       |
| **Cost pattern**            | A flat subscription            | Subscriptions plus usage-based API charges that grow quietly         |

The big difference is **agency**. A file-sharing app holds what you give it. An AI agent can read your repo, run commands, and make changes. OWASP lists "Excessive Agency" as a top risk for AI applications and names its root causes as excessive functionality, permissions, and autonomy ([OWASP Top 10 for LLM Applications, LLM06:2025](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)).

## How Common Is Shadow AI?

Common enough that you should assume it's already on your team.

- **78% of AI users bring their own AI tools to work,** according to Microsoft and LinkedIn's 2024 Work Trend Index, a survey of 31,000 knowledge workers in 31 markets ([Microsoft](https://www.microsoft.com/en-us/worklab/work-trend-index/ai-at-work-is-here-now-comes-the-hard-part), May 2024).
- **69% of cybersecurity leaders** said they suspect or have evidence that employees use prohibited public generative AI tools, per a Gartner survey. Gartner predicts that by 2030, more than 40% of organizations will have security or compliance incidents tied to shadow AI ([Infosecurity Magazine on Gartner](https://www.infosecurity-magazine.com/news/gartner-40-firms-hit-shadow-ai/), Nov 2025).
- **84% of developers** use or plan to use AI tools in their development process, and 51% of professional developers use them daily ([Stack Overflow Developer Survey 2025](https://survey.stackoverflow.co/2025/ai)).

Put those together and the math is simple. Most developers use AI every day. If the company hasn't given them a good option, they've found their own.

## The Real Risks of Shadow AI

![Five shadow AI risks for engineering teams: data leaks, agents with too much access, hidden spend, unreviewed code, and compliance gaps](/blog/what-is-shadow-ai/shadow-ai-risks-for-engineering-teams.webp)

### 1. Source code and data leaving the company

This is the risk everyone remembers. In 2023, Samsung restricted staff use of ChatGPT and similar tools on company devices after engineers uploaded internal source code to ChatGPT, according to an internal memo reported by Bloomberg ([Bloomberg via Yahoo Finance](https://ca.finance.yahoo.com/news/samsung-bans-generative-ai-staff-004831399.html), May 2, 2023).

The problem isn't that AI providers are careless. It's that a personal account is outside your company's contracts, retention settings, and access controls.

### 2. Breaches that cost more

IBM's 2025 Cost of a Data Breach report, based on breaches at 600 organizations, found ([IBM](https://newsroom.ibm.com/2025-07-30-ibm-report-13-of-organizations-reported-breaches-of-ai-models-or-applications,-97-of-which-reported-lacking-proper-ai-access-controls), July 2025):

- **One in five organizations** reported a breach due to shadow AI.
- **High shadow AI use added about $670,000** to average breach costs, compared with low or no shadow AI.
- **Only 37%** have policies to manage AI or detect shadow AI.
- **97% of organizations** that reported a breach of an AI model or application lacked proper AI access controls.

### 3. Agents with keys to everything

Coding agents are the newest kind of shadow AI, and the most powerful. An agent started from someone's laptop with their personal GitHub token can read every repo they can, run shell commands, and open pull requests. If nobody knows it exists, nobody has checked what it can touch.

### 4. Spend nobody can see

Shadow AI spend hides in expense reports, personal cards, and overlapping seats. Usage-based API charges are the hardest to see because they grow with use. We've written about how this adds up in [AI sprawl and your coding budget](/blog/categories/enterprise/article/is-ai-sprawl-draining-your-coding-budget).

### 5. AI code nobody reviewed as AI code

When AI use is hidden, the code it writes gets reviewed like any other change, or not at all. Stack Overflow's 2025 survey found more developers distrust the accuracy of AI tools (46%) than trust it (33%). Hidden use means you can't apply the extra checks that distrust calls for.

## Why Banning AI Doesn't Work

Samsung's own response is the lesson. Alongside the restrictions, Bloomberg reported the company was building its own internal AI tools for translation, summarizing documents, and software development. The ban bought time. The approved alternative was the real fix.

Bans fail for a simple reason. The work still needs doing, and AI makes it faster. If the approved path is "no," people pick the unapproved path and stop telling you. You end up with the same AI use and less visibility.

Gartner's advice points the same way: set enterprise-wide rules for AI tool use, audit for shadow AI regularly, and add AI risk checks to software reviews ([Infosecurity Magazine](https://www.infosecurity-magazine.com/news/gartner-40-firms-hit-shadow-ai/)). That's governance, not prohibition.

## How to Bring Shadow AI Into the Open: The 30-Day Sunlight Plan

This is the plan we'd give any engineering or team lead. It takes about a month, and the first step is a conversation, not a tool.

![The 30-day shadow AI sunlight plan: week one amnesty, week two approve, week three data rules, week four visibility and spend](/blog/what-is-shadow-ai/30-day-shadow-ai-sunlight-plan.webp)

### Week 1: Amnesty

Ask everyone what AI they use for work, with a clear promise that nobody gets in trouble for answering. Keep it to four questions:

- Which AI tools, models, or agents do you use for work?
- What do you use them for?
- What data goes into them?
- Who pays, and how?

You'll learn more from this than from any scan. You'll also learn why people chose those tools, which tells you what the approved option has to beat.

### Week 2: Approve a short list

Pick the models and accounts people can use, based on what they told you. A short list beats a long one. For most engineering teams that means one or two frontier providers on company accounts, plus a local option for the most sensitive work.

Make the approved path the easy path. If the approved tool is slower or worse than what people use on their own, shadow AI comes right back.

### Week 3: Set data rules

Give people a rule they can apply in two seconds. A traffic light works:

![Shadow AI data rules as a traffic light: green for public code and docs, yellow for internal code in approved tools only, red for secrets, credentials and customer data](/blog/what-is-shadow-ai/shadow-ai-data-traffic-light.webp)

- **Green:** public code, open-source libraries, public docs. Any approved tool.
- **Yellow:** internal source code, architecture, internal docs. Approved company accounts only.
- **Red:** secrets, credentials, customer personal data, regulated data. Never pasted into a chat. Local models only, if at all.

Write it on one page. If it needs a training session, it's too complicated.

### Week 4: Visibility and spend

Now make AI use show up somewhere. You want to answer three questions at any time:

- **Who is using which model** on which project?
- **What did it cost,** and how was it paid?
- **What did the agents do,** and can you check it later?

Then repeat the amnesty question every quarter. New tools show up constantly. A standing "tell us what you're trying" habit keeps shadow AI from coming back.

## A One-Page Shadow AI Policy

You don't need a 30-page document. This covers most engineering teams:

- **Approved models and accounts:** the short list from week 2, and how to request a new one.
- **Data rules:** the green, yellow, red traffic light.
- **Agents:** run in isolated workspaces with scoped tokens, and approve the plan before edits.
- **Review:** AI-written changes go through the same review and checks as any other change.
- **Spend:** company accounts or keys only, with cost visible per project.
- **Asking is safe:** trying a new tool is fine. Tell the team first.

For a deeper look at tools that help enforce this, see our guide to [AI governance tools for coding agents](/blog/categories/enterprise/article/best-ai-governance-tools-for-coding-agents).

## Where Unstoppable Code Fits

A lot of shadow AI on engineering teams is really tool sprawl: a chatbot here, an agent in a terminal there, a different model for each person. [Unstoppable Code](https://unstoppable.ai) puts that work in one desktop app your team can see, without taking model choice away.

- **Approved models in one place.** Claude, Codex, and local Ollama models run side by side. Each chat picks a model, and each project can set its own default.
- **Company accounts, not personal ones.** Sign in to Claude with an Anthropic subscription or API key. Use Codex with a ChatGPT login, an OpenAI key, or Amazon Bedrock.
- **A local option for red data.** With Ollama, the model runs on your machine, so your code can stay there. With Claude or Codex, prompts and code context go to the provider you choose.
- **Spend you can see.** The Cost panel shows what each project, chat, and pipeline run cost, and splits it by how it was paid. We walk through it in [how I keep an eye on what my agents cost](/blog/categories/ai-agents/article/how-i-keep-an-eye-on-agent-costs).
- **An audit trail for agents.** The app records what agents did across chats, helper tasks, and pipelines, kept for seven days by default and configurable.
- **Agents with a fence.** Start the task in a separate git worktree, ask for a plan, and review the diff before merging.
- **Local by default.** Your code and project data are stored on your machine, and activity sharing with your team is off until someone turns it on.

You still decide what's approved. Unstoppable just makes approved AI easier to use than the shadow kind.

---

## Frequently Asked Questions

**What is shadow AI?** Shadow AI is the use of AI tools, models, or agents at work without the company's knowledge or approval. Common examples are personal chatbot accounts used on work code, unapproved coding assistants, and API keys paid for on personal cards.

**What is the difference between shadow AI and shadow IT?** Shadow IT is any unapproved software or service. Shadow AI is the AI part of it. It carries extra risk because AI tools take in whatever you paste or they read, and AI agents can take actions like running commands or changing code.

**What are the biggest risks of shadow AI?** Data leaks are the biggest, especially source code, secrets, and customer data. Others include agents with too much access, hidden spend, AI-written code that skips review, and compliance gaps. IBM's 2025 breach report found high shadow AI use added about $670,000 to average breach costs.

**How common is shadow AI?** Very common. Microsoft and LinkedIn's 2024 Work Trend Index found 78% of AI users bring their own AI tools to work. A Gartner survey found 69% of cybersecurity leaders suspect or have evidence of prohibited AI use by employees.

**Should companies ban AI tools to stop shadow AI?** Usually no. Bans tend to push AI use out of sight, not stop it. A better approach is to approve a short list of good tools, set clear data rules, and make AI use and spend visible.

**How do you detect shadow AI on an engineering team?** Start by asking. An amnesty survey that asks which tools people use, for what, with which data, and who pays usually finds more than a network scan. Then review expense reports and API billing, and repeat the survey every quarter.

**What should a shadow AI policy include?** An approved list of models and accounts, simple data rules (what can and can't go into AI tools), rules for agents, the same review process for AI-written code, company-paid accounts only, and a clear way to request new tools.

## Sources

[What is shadow AI?](https://www.ibm.com/think/topics/shadow-ai), IBM, Oct 25, 2024. [IBM Cost of a Data Breach Report 2025 press release](https://newsroom.ibm.com/2025-07-30-ibm-report-13-of-organizations-reported-breaches-of-ai-models-or-applications,-97-of-which-reported-lacking-proper-ai-access-controls), IBM, July 30, 2025. [2024 Work Trend Index: AI at work is here, now comes the hard part](https://www.microsoft.com/en-us/worklab/work-trend-index/ai-at-work-is-here-now-comes-the-hard-part), Microsoft and LinkedIn, May 8, 2024. [Gartner: 40% of firms to be hit by shadow AI security incidents](https://www.infosecurity-magazine.com/news/gartner-40-firms-hit-shadow-ai/), Infosecurity Magazine, Nov 20, 2025. [Stack Overflow Developer Survey 2025: AI](https://survey.stackoverflow.co/2025/ai), Stack Overflow, 2025. [LLM06:2025 Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/), OWASP. [Samsung bans staff's AI use after spotting ChatGPT data leak](https://ca.finance.yahoo.com/news/samsung-bans-generative-ai-staff-004831399.html), Mark Gurman, Bloomberg (via Yahoo Finance), May 2, 2023. All accessed Nov 10, 2026.
