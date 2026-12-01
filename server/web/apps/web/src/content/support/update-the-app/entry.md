---
title: 'Update the app'
description: 'Install updates from the sidebar prompt, choose when the app restarts, check for a new version in Settings, and retry a failed update.'
date: 2026-10-05
updated: 2026-11-11
author: aaron-quirk
category: troubleshooting
keywords:
  - update Unstoppable Code
  - restart to update
  - check for updates
  - update failed
  - install update when idle
  - app won't update
heroImage: /support/troubleshooting/update-the-app/hero.png
draft: false
---

Unstoppable Code checks for updates on its own. When one is ready, a prompt appears at the bottom of the sidebar, and you choose when the app restarts to install it.

## Install an update

By default the app downloads updates in the background. When the download finishes, the sidebar shows **Restart to update**.

- **Restart to update** restarts the app and installs the update now.
- **Install when idle**, the clock button beside it, queues the update instead. The prompt changes to **Update queued**, and the update installs when all your agents are idle. To restart right away, select **Update queued**. To back out, select the close button on the prompt, **Cancel scheduled install**.

![The bottom of the sidebar showing the Restart to update prompt, with the Install when idle tooltip on the clock button beside it](/support/troubleshooting/update-the-app/update-prompt.png)

If you see **Update available** instead, the update has not been downloaded yet. Select it to start the download, then restart when the prompt changes to **Restart to update**.

Restarting closes the app, so let running work finish first, or queue the update with **Install when idle**.

## Check for updates yourself

1. Open **Settings** and go to **General**.
2. In the **Updates** section, find the **Version** row. It shows the version you have now.
3. Select **Check for updates**.

The app tells you when it is up to date. When an update is ready to install, an **Update ready** row appears below it with **Install when idle** and **Restart to update**.

![The Updates section of General settings with the Version row, a Check for updates button, and the Download updates automatically switch turned on](/support/troubleshooting/update-the-app/updates-settings.png)

## Choose whether updates download automatically

In the same **Updates** section, **Download updates automatically** is on by default. Turn it off if you would rather confirm each download. The sidebar then shows **Update available** and waits for you.

## If you installed with Homebrew

An app you [installed with Homebrew](/support/getting-started/install-the-app#install-with-homebrew) updates itself the same way, so there is nothing extra to do. Because the app updates on its own, `brew upgrade` skips it. To update it through Homebrew instead, run:

```sh
brew upgrade --cask --greedy unstoppableweb/tap/unstoppable-code
```

## If an update fails

If the sidebar shows **Update failed**, select it to try again. To see what went wrong, hold the pointer over the prompt.

If it fails again, check your internet connection, then select **Check for updates** in **Settings**. You can also download the latest build from the [download page](/download).

Still stuck? [Contact support](/support/troubleshooting/contact-support).

## Next steps

To reinstall from scratch or pick the right build for your computer, see [Install the desktop app](/support/getting-started/install-the-app).
