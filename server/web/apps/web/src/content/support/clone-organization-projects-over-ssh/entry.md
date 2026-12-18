---
title: 'Clone organization projects over SSH'
description: 'Switch Unstoppable Code to clone new organization projects over SSH instead of HTTPS with one dropdown in Settings > Git.'
date: 2026-12-09
author: michael-campagnolo
category: projects-and-repos
keywords:
  - clone over SSH
  - clone organization projects
  - SSH vs HTTPS
  - Git settings
  - organization clone protocol
  - SSH key with GitHub
heroImage: /support/projects-and-repos/clone-organization-projects-over-ssh/hero.png
draft: false
---

Unstoppable Code clones your organization's projects over HTTPS by default. One dropdown in settings switches that to SSH, which is useful if you already keep an SSH key on your computer registered with your GitHub account and would rather new organization clones use it instead of an HTTPS token.

Switching the dropdown only changes how new organization projects are cloned. Projects already on your computer keep whatever remote URL they were set up with. Personal projects you add yourself use the URL you give them.

## Before you start

- **Sign-in required.** Organization projects belong to your Unstoppable Code account. See [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account).
- **Desktop app only.** The setting changes how this computer clones projects.
- Set up an SSH key with your GitHub account. See [Connecting to GitHub with SSH](https://docs.github.com/en/authentication/connecting-to-github-with-ssh) in GitHub's docs. If the key is missing or the wrong account is loaded, SSH clones will fail.
- Sign in to the organization that owns the projects you want to pull. See [Settings worth reviewing once](/support/getting-started/settings-worth-reviewing) for a tour of the other options on the same page.

## Switch the clone protocol

1. Open the desktop app and go to **Settings**.
2. In the sidebar, select **Git**.
3. Scroll to **Repositories and branches**.
4. On the **Clone with** row, open the dropdown and pick **SSH**.

The app saves the change as soon as you pick a new value. The next organization project you clone comes down over SSH. To go back later, set **Clone with** to **HTTPS**.

## Try it

Start a new project from an organization repository and watch the URL the app uses. See [Start your first project](/support/getting-started/start-your-first-project) for the walkthrough. If the clone succeeds, your key is working and the setting is in effect.

## When it doesn't work

- **Permission denied (publickey).** Your SSH key isn't registered with the right GitHub account, or your SSH agent isn't running. Open a terminal and run `ssh -T git@github.com`. If it does not greet you by name, fix the key before trying the clone again.
- **The clone still uses HTTPS.** The dropdown only affects new clones of organization projects. A project already on your computer keeps its remote. To move an existing one to SSH, change its remote URL from the project's Git tooling.
- **A personal project came down over HTTPS.** The setting applies to projects pulled from your organization. Personal projects use whatever URL you paste in.
