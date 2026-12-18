---
title: 'Open app links in the built-in browser'
description: 'Open web links from a Code worktree in the built-in browser, and check why a link might open in your system browser.'
date: 2026-12-07
updated: 2026-12-17
author: michael-campagnolo
category: projects-and-repos
keywords:
  - where app links open
  - open web links inside the desktop app
  - browser opens outside unstoppable code
  - worktree browser panel
  - links open in chrome
heroImage: /support/projects-and-repos/open-app-links-in-the-built-in-browser/hero.png
draft: false
---

Use the built-in browser to open web links from a Code worktree in the Unstoppable Code desktop app. This keeps the page alongside the chat where you found the link.

## Before you start

- **Desktop app only.** [Install the desktop app](/support/getting-started/install-the-app) if you need it.
- **Code projects only.** Select a worktree on this computer. A worktree is a separate copy of your repository on its own branch, where you and your agent work on a task.

## Open links from a worktree

1. Select the **Settings** gear in the sidebar.
2. Select **Browser**.
3. Check that **Open links in the built-in browser** is on. It is on by default. For a public website, also check that **Only allow local sites** is off.
4. Close **Settings** and return to the worktree.
5. Select a website link in the worktree chat without holding Command or Ctrl, then look for the page in the worktree's **Browser** panel.

To send website links from your worktree chat to your system browser again, return to **Browser** in **Settings** and turn off **Open links in the built-in browser**.

## If a link opens in your system browser

First, return to **Browser** in **Settings** and check that the switch is still on. If the switch is off, turn it on again. Still seeing the link open outside the app? Check the cases below.

- Return to the worktree and try the link from its chat. The app can hand a link to the system browser when there is no selected worktree or when **Settings** is open.
- GitHub pull request links selected inside the app go to the system browser even with **Open links in the built-in browser** turned on.
- If **Only allow local sites** is on under **Browser**, links to public sites open in your system browser. Try a page served on this computer, such as your project's running site at `http://localhost:3000` if it uses port 3000.

## Next steps

To choose where searches from the browser address bar go, see [Change the built-in browser search engine](/support/projects-and-repos/change-the-built-in-browser-search-engine).
