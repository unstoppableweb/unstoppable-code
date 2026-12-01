---
title: 'How to Review an AI Pull Request Before You Merge'
seoTitle: 'How to Review an AI Pull Request Before You Merge'
description: 'Trace a change through the diff, test the original bug, and interpret an existing Unstoppable Code summary when reviewing an AI pull request.'
date: 2026-11-25
author: matthew-gould
tags: [ai-agents, developer-tools]
keywords:
  [
    'how to review an AI pull request',
    'AI code review checklist',
    'pull request provenance',
  ]
heroImage: /blog/review-ai-pull-requests-model-cost-plan/cover.webp
draft: false
---

Start with one question you can answer by running the code. Suppose an agent opens a pull request titled “Keep the export date range when retrying.” If a customer selects March, the export fails, and they click **Retry**, which dates does the second request send? That question gives you a route through the diff and a way to judge the tests.

## Follow one request through the diff

Find the place where the user selects the range. Follow the values into the first export request, then into the retry handler. A change that keeps “March” visible in the date picker can still send the default range to the server. Inspect the outgoing request at the point where the two paths diverge.

Read the issue for the boundary of the fix. If the agent changed a shared date helper, check another caller, such as a scheduled export. If the requirement leaves a choice open, ask about that choice directly. Should Retry reuse the original dates even if the user has since changed the selection?

## Look for a test that could have caught the bug

Use dates that differ from the default range. Make the first export fail, trigger Retry through the same control the customer uses, and inspect the second request. A test that checks the picker label can pass even when the customer downloads the wrong records.

For a regression fix, run that test with the old handler and again with the proposed change. A failure on the old handler should point to the wrong dates. A passing run on the revised handler then gives you evidence for the fix. Check that the required CI jobs ran against the commit you are reviewing, especially if the author pushed a follow-up after your first pass.

## How to read an existing Unstoppable Code summary

New organization work in Unstoppable Code currently does not produce an automatic pull request summary. You can do the review above using the issue, diff and test results. If you encounter an existing **Unstoppable Code summary**, read it as context about the work behind the change.

The intent line always appears. It can summarize the plan or give its title. The fallback reads “This PR was produced with Unstoppable Code agent assistance.” In that case, use the issue or ask the author for the intended behavior. If a Plan row is present, compare its description of success with what the test actually asserts.

Model names identify the models recorded for the work. Cost and token totals, when present, cover recorded activity in the worktree, the working copy used for the task. Two pull requests from the same worktree can therefore reflect overlapping work. Adding their totals can count the same activity twice.

## Leave a review the author can act on

For the export example, a useful review comment would be: “The retry test checks that March stays selected. Can you also assert that the second request sends March 1 through March 31? The handler rebuilds the request after the first attempt fails.”

That tells the author which behavior matters, where to look, and what evidence would answer your question. Once the assertion exercises the retry path and the required checks pass on the revised commit, you can close that specific concern.
