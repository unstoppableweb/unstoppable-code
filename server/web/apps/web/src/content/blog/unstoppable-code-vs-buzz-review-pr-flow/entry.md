---
title: 'Unstoppable Code vs Buzz (2026): Where Should You Open a PR?'
seoTitle: 'Unstoppable Code vs Buzz (2026): Where to Open a PR'
description: 'Unstoppable Code vs Buzz for a shipping label fix. See what you need to open a GitHub PR or publish a signed Buzz PR and what your reviewer gets.'
date: 2026-12-16
updated: 2026-12-16
author: matthew-gould
tags: [tool-comparisons, developer-tools, ai-agents]
keywords:
  [
    'unstoppable code vs buzz',
    'github pull request',
    'buzz pull request',
    'review agent changes',
  ]
heroImage: /blog/unstoppable-code-vs-buzz-review-pr-flow/cover.webp
draft: false
---

**For a GitHub pull request (PR), use Unstoppable Code’s [Create PR](https://unstoppable.ai/support/getting-started/start-your-first-task) to save your changes as a commit and push it to GitHub. If your team reviews [signed pull requests](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/commands/pr.rs) in Buzz, publish there with a Git URL your reviewer can use to download the exact commit.**

## The Short Answer

| What you need      | Unstoppable Code                                                                                                                             | Buzz                                                                                                                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Before you publish | A [Code project worktree](https://unstoppable.ai/support/getting-started/how-unstoppable-code-works) and access to push the branch to GitHub | A [signing identity and relay](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) plus a commit your reviewer can fetch                            |
| How you publish    | Select [Create PR](https://unstoppable.ai/support/getting-started/start-your-first-task)                                                     | Pass the owner’s public key, repository ID, subject, commit ID and clone URL to [buzz pr open](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs) |
| What you share     | A GitHub pull request for the branch                                                                                                         | A [Buzz PR link](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/commands/pr.rs) to the signed request                                                 |

## Which shipping label did you review?

Say a customer puts their apartment number on the second address line at checkout. You can see it on the order. Print the shipping label and it disappears.

An agent fixes the label template and adds a test for an order going to apartment 4B. You look at the PDF and there’s 4B right under the street address.

I’d print one more label for a house. Suppose the template now leaves a blank line where the apartment number would go and pushes the ZIP code off the bottom of the label.

The agent makes another change. Both labels look good now.

If you pushed the branch this morning and fixed the blank line after lunch, which version will your reviewer print?

## Open the GitHub pull request from Unstoppable Code

Return to the task’s worktree. That’s the separate copy of the project where the agent made its edits. Open **Changed files** in the **Activity** panel. Unstoppable Code groups files under [Uncommitted and Committed](https://unstoppable.ai/support/planning-and-review/review-changes-with-changed-files). The label template could be in both groups if you committed the apartment fix before you checked the house.

Select the template under **Uncommitted** to see what changed. Look for the change that skips the extra line when the second address field is empty. Check the tests, too. They should cover both the house and apartment 4B.

Check that the project points to your GitHub repository and that you can push to the branch. Select **Create PR**. [Unstoppable Code commits and pushes any outstanding changes](https://unstoppable.ai/support/getting-started/start-your-first-task) before opening the pull request.

Send the GitHub PR link to whoever owns the label template. Include both PDFs and ask them to check the ZIP code at the size the warehouse actually prints.

## Publish the reviewed commit in Buzz

Commit the second edit and push the branch. Copy the ID of the latest commit on that branch, then check that your reviewer can download it from the Git URL you plan to share.

Try downloading that commit yourself, too. A successful download confirms the URL works for you. Your reviewer may still need access if you pushed to a private copy of the repository.

The [Buzz command-line tool](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) needs a signing identity authorized to use your team’s relay, the server that receives the signed request.

Run `buzz pr open` with the repository owner’s public key (`--repo-owner`) and the repository ID (`--repo-id`). For `--subject`, try “Keep apartment numbers on shipping labels without adding blank lines.”

Use `--commit` for the reviewed commit ID and `--clone` for the Git URL. The [command requires at least one clone URL](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs). The branch name is optional.

Buzz [signs the request and submits it to the relay](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/commands/pr.rs). Share the link it returns. Your reviewer can read the subject and any description you added, then use the URL and commit ID to get the version you tested even if you’ve since pushed another edit.

## Which one should you pick?

Say the warehouse developer uses Buzz for team discussions and goes through open GitHub PRs every afternoon to decide what’s ready to merge. I’d pick Unstoppable Code for this fix and drop the GitHub link in Buzz.

I’d pick Buzz if that developer already [lists the repository’s PRs in Buzz](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/commands/pr.rs) and can fetch the branch from our shared Git server. Share both sample labels alongside the Buzz link.

## Frequently Asked Questions

**Do I need to push the branch before selecting Create PR in Unstoppable Code?** No. Create PR commits and pushes any outstanding changes.

**How do I update an open Buzz PR after fixing the blank line?** Push the revised commit. Run buzz pr update with the same --repo-owner and --repo-id values you used to open the request. Include the ID of the original signed request (the event ID), the PR author’s public key, the new commit ID and a clone URL.

## Related reading

- [How I hand off a pull request](/blog/categories/ai-agents/article/how-i-hand-off-a-pull-request)
- [Take agent work from worktree to merged pull request](/blog/categories/ai-agents/article/take-agent-work-from-worktree-to-merged-pull-request)

## Sources

- [Signing identity and relay setup](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/README.md) · Block · December 16, 2026
- [Command arguments for Buzz pull requests](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/lib.rs) · Block · December 16, 2026
- [Buzz pull request signing, submission and updates](https://github.com/block/buzz/blob/09defde5173a5c8f801f6b3e84f4864c01d85cd9/crates/buzz-cli/src/commands/pr.rs) · Block · December 16, 2026
