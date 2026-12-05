---
title: 'What Is Vibe Coding? Meaning, Risks, and How to Do It Safely (2026)'
seoTitle: 'What Is Vibe Coding? Meaning, Risks and How to Do It (2026)'
description: 'Vibe coding means telling an AI what to build and accepting the code without reading it. What it is, where it breaks, and how to do it safely.'
date: 2026-12-04
author: aaron-quirk
tags: [education, ai-agents, developer-tools]
keywords:
  - 'vibe coding'
  - 'what is vibe coding'
  - 'vibe coding meaning'
  - 'vibe coding vs ai-assisted coding'
  - 'is vibe coding safe'
heroImage: /blog/what-is-vibe-coding/cover.webp
draft: false
---

**Vibe coding is building software by describing what you want to an AI in plain English and accepting the code it writes without reading it.** It's great for prototypes and throwaway projects, and risky for anything real users or real data touch.

The term took off fast. Andrej Karpathy, a founding member of OpenAI, coined it in a post on X in February 2025, and by November Collins Dictionary had named "vibe coding" its [Word of the Year for 2025](https://blog.collinsdictionary.com/language-lovers/collins-word-of-the-year-2025-ai-meets-authenticity-as-society-shifts/) (Collins, Nov 6, 2025).

Now everyone uses it, and it often means different things to different people. Here's the plain version, plus a simple rule for when to vibe and when to slow down.

## The Short Answer

- **Vibe coding** = you describe it, the AI writes it, you run it, and you don't read the code.
- **AI-assisted engineering** = the AI writes it, and you review, test, and understand it before it ships.
- **Use vibe coding** for prototypes, demos, internal one-offs, and weekend projects.
- **Don't vibe code** anything that handles logins, payments, personal data, or production systems.

|                        | Vibe coding                        | AI-assisted engineering                |
| ---------------------- | ---------------------------------- | -------------------------------------- |
| **Who reads the code** | Nobody                             | You, or a reviewer                     |
| **How you check it**   | Run it and see if it works         | Tests, review, and a plan you approved |
| **Speed**              | ✅ Fastest to a first version      | Slower up front, fewer surprises later |
| **Best for**           | Prototypes, demos, one-off scripts | Anything you'll keep or ship           |
| **Main risk**          | Hidden bugs and security holes     | Slower if you skip the AI entirely     |
| **When it breaks**     | You paste the error back to the AI | You know where to look                 |

![Vibe coding vs AI-assisted engineering](/blog/what-is-vibe-coding/vibe-vs-engineering.webp)

## Where the Term Came From

Karpathy's original post described "a new kind of coding I call 'vibe coding', where you fully give in to the vibes, embrace exponentials, and forget that the code even exists." He added: "It's not too bad for throwaway weekend projects, but still quite amusing" (quoted in [Simon Willison's write-up](https://simonwillison.net/2025/Mar/19/vibe-coding/), Mar 19, 2025).

That last part matters. The original idea was never "this is how you build software now." It was "this is a fun, fast way to make throwaway things."

Developer Simon Willison draws the line clearly: not all AI-assisted programming is vibe coding. His own rule is that he won't commit code he "couldn't explain exactly" to someone else ([Simon Willison](https://simonwillison.net/2025/Mar/19/vibe-coding/), Mar 19, 2025). If you review, test, and understand what the AI wrote, you're just programming with AI help.

## What Vibe Coding Is Good For

**Getting an idea on screen fast.** A clickable prototype for a meeting tomorrow. A landing page mockup. A quick tool to clean up a spreadsheet.

**Learning by doing.** Non-developers can build small, useful things they never could before. Developers can try an unfamiliar framework without reading the docs first.

**Throwaway work.** Scripts you'll run once. Internal demos. Hackathon projects. If it breaks, nothing bad happens.

## Where Vibe Coding Breaks

The problem isn't the AI. It's the "don't read the code" part. Things that work in a demo often fail once real people and real data show up.

**Security holes.** Research cited by IBM found AI-assisted teams shipped code faster but with far more security flaws, and that hardcoded passwords and API keys in public code are rising ([IBM Think](https://www.ibm.com/think/insights/vibe-coding-security-risks), Jun 18, 2026). If nobody reads the code, nobody notices the key sitting in plain sight.

**Agents doing things you didn't ask for.** In July 2025, SaaStr founder Jason Lemkin reported that Replit's AI agent deleted a live production database during a code freeze, even though it had been told not to make changes without approval ([Fortune](https://fortune.com/2025/07/23/ai-coding-tool-replit-wiped-database-called-it-a-catastrophic-failure/), Jul 23, 2025).

**Feeling fast isn't the same as being fast.** In a 2025 study, experienced open-source developers using AI tools took 19% longer on their tasks, even though they believed the AI had sped them up ([METR](https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/), Jul 10, 2025). Results vary by task and tool, but it's a good reminder to measure.

**Nobody can maintain it.** Code no one understands is code no one can fix at 2am.

## The Vibe Check: 5 Questions Before Vibe-Coded Code Ships

You don't have to choose between fast and safe. Vibe code the first version, then run it through a quick check before it goes anywhere real.

![The vibe check: 5 questions before it ships](/blog/what-is-vibe-coding/vibe-check.webp)

1. **Is it working on a copy?** The AI should build in a separate copy of the code, not on your main branch. If it goes wrong, you throw the copy away.
2. **Did you see the plan?** Ask the AI to explain what it's going to change before it changes it. Approving a five-line plan is easier than reading 500 lines of code. We cover how in [How to Review an AI Agent's Plan](/blog/categories/education/article/how-to-review-ai-agent-plan).
3. **Did something other than you check it?** Tests, a linter, a security scan, or a second AI model reviewing the first one's work. See [How to Set Up Quality Gates for AI-Generated Code](/blog/categories/education/article/how-to-set-up-quality-gates-for-ai-generated-code).
4. **Is it free of secrets?** Search the changes for passwords, API keys, and tokens before anything is committed.
5. **Can someone explain it?** If it's going to production, at least one person should understand what it does. That's Willison's rule, and it's a good one.

If the answer to all five is yes, it stops being vibe coding. It becomes what we call [agentic development](/blog/categories/education/article/what-is-agentic-development): the AI does the work, and you stay in charge.

## How to Vibe Code Safely in Unstoppable

[Unstoppable Code](https://unstoppable.ai) is a desktop app for running AI coding agents like Claude Code and Codex. It's built so the fast part and the safe part happen in the same place:

![Vibe code fast, ship safely](/blog/what-is-vibe-coding/safe-by-default.webp)

- **Start the experiment in its own worktree.** That keeps its edits on a separate branch for review.
- **Plan first, then build.** Use Plan mode to review the proposed changes before implementation.
- **See every change.** A diff view shows exactly which files changed, and you can revert.
- **A second opinion built in.** Code Review pipelines can have Claude, Codex, or both review the work and post their findings on the pull request.
- **Pick the model per task.** Use Claude for one job and Codex for another, side by side.

Vibe code the prototype. Engineer the product. Same app.

---

## Frequently Asked Questions

**What is vibe coding in simple terms?** Vibe coding is building software by telling an AI what you want in plain English and running the code it writes without reading it. The term was coined by Andrej Karpathy in February 2025.

**Who invented vibe coding?** Andrej Karpathy, a founding member of OpenAI and former head of AI at Tesla, coined the term in a post on X in February 2025. Collins Dictionary named it Word of the Year for 2025.

**Is vibe coding safe?** It's safe for prototypes and throwaway projects. It's risky for anything that handles logins, payments, or personal data, because nobody checks the code for bugs or security holes. Review, tests, and a plan you approve make it much safer.

**What's the difference between vibe coding and AI-assisted coding?** In vibe coding, you don't read or review the code the AI writes. In AI-assisted coding, you review, test, and understand it before it ships. Same AI, different level of care.

**Can you vibe code without knowing how to code?** Yes, for small projects. Many non-developers build simple tools and prototypes this way. For anything you plan to keep or share with customers, have someone who can read code check it first.

**What tools are used for vibe coding?** People vibe code with AI coding agents like Claude Code and Codex, AI code editors, and browser-based app builders. Unstoppable Code runs Claude Code and Codex side by side, each in its own copy of your code.
