---
title: 'Install the desktop app'
description: 'Download Unstoppable Code for macOS, Windows, or Linux, pick the right build, and follow the first-run steps, including Git if you need it.'
date: 2026-10-05
updated: 2027-01-01
author: aaron-quirk
category: getting-started
keywords:
  - install Unstoppable Code
  - download desktop app
  - install with Homebrew
  - install on Ubuntu
  - install on Linux
  - one-command install
  - Git on Windows
  - Git installation is required
  - install command line tools on mac
heroImage: /support/getting-started/install-the-app/hero.png
draft: false
---

The Unstoppable Code desktop app runs on macOS, Windows, and Linux. A [mobile app](/products/mobile-app) for iOS and Android lets you steer your agents when you are away from your computer.

## Choose a build

Open the [download page](/download). Its **Desktop** section names the current version and lists each desktop build with its size:

- **macOS (Apple Silicon)** for Macs with an Apple chip.
- **macOS (Intel)** for Macs with an Intel processor.
- **Windows** for Windows computers.
- **Linux (x64)** and **Linux (arm64)** for Ubuntu 24.04 LTS or newer. See [Install and troubleshoot the app on Ubuntu](/support/getting-started/ubuntu-install) to pick and verify the right package.
- On Arch Linux, follow [Install on Arch Linux](/support/getting-started/install-on-arch-linux) instead. The app installs from a signed pacman repository.

![The Desktop section of the download page listing the macOS (Apple Silicon), macOS (Intel), Windows, Linux (x64), and Linux (arm64) builds, each with its size and a download button](/support/getting-started/install-the-app/download-page.png)

Not sure which Mac you have? Open the Apple menu and choose **About This Mac**. The chip or processor line tells you which build to pick.

Select the download button next to your build, then open the downloaded file to install the desktop app.

A build marked **Coming soon** is not available yet. If the page says desktop downloads could not be loaded, refresh it and try again.

## Install with Homebrew

On a Mac with [Homebrew](https://brew.sh), you can install the app from Terminal instead of the download page:

```sh
brew install --cask unstoppableweb/tap/unstoppable-code
```

Homebrew picks the Apple Silicon or Intel build for your Mac. Type the full name shown above: Homebrew installs an app from another publisher's collection, here the [Unstoppable Code Homebrew tap](https://github.com/unstoppableweb/homebrew-tap), only when you name it in full.

If you already installed the app from the download page, Homebrew won't replace it. Keep using that copy, or move it to the Trash before you install with Homebrew.

The app keeps itself up to date either way; see [Update the app](/support/troubleshooting/update-the-app). To remove a Homebrew install, run `brew uninstall --cask unstoppableweb/tap/unstoppable-code`. Your projects and settings stay on your computer.

## Install with one command on Ubuntu

On Ubuntu 24.04 or 26.04 LTS on x64 or arm64, you can install the app from a terminal instead of the download page:

```sh
curl -fsSL https://unstoppable.ai/install.sh | sh
```

The script adds the signed Unstoppable Code APT repository, then installs the app with APT. Updates then arrive with your other system updates. On other Ubuntu versions and other Linux distributions, the script changes nothing.

To read the script before you run it, use `wget` instead of `curl`, or fix an error, see [Install with one command](/support/getting-started/ubuntu-install#install-with-one-command) in the Ubuntu guide.

## Open the desktop app for the first time

The first time you open Unstoppable Code, a setup dialog walks you through a few steps. You don't need an account to start. You can sign in later.

The app needs Git to work with your projects. If your computer doesn't have it, you set up Git first. Follow the section for your computer below.

1. On **Welcome to Unstoppable Code**, read the linked Terms of Service and Privacy Policy. If the dialog shows switches for sharing data, set them the way you want. Select **Get started** to agree to the terms and continue.
2. On **Connect an agent** or **Connect an account**, select a provider, such as Claude or Codex, and sign in. Then select **Next**. You can also select **Next** without connecting anything, and [connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model) later.
3. Finish with the step the dialog shows:
   - **Import your projects** lists projects it found on this computer. Check the ones you want, or select **Choose a folder** to add another, then select **Done**. To add none, select **Skip**. Your source folders stay where they are.
   - If Bots are available on your account and you connected a provider, you meet Orchestrator, the app's built-in assistant, instead. In version 1.36.x, keep the suggested name or type another, then select **Next**. In versions after 1.36.x, the app names it for you. Then pick its first job and select **Start**, or select **Skip**. To change the name or avatar later, select the gear in its page header. You can [add a project](/support/getting-started/start-your-first-project) afterward.

## Set up Git on macOS

On a Mac without Git, the setup dialog starts with **Install Git**. Git comes free from Apple and takes a few minutes to install.

- To install it, select **Install**, then follow the steps in Apple's window. The dialog moves on by itself when Git is ready.
- If you already have Git, select **Check again**. If the app still can't find it, select **Browse** and choose your Git installation.

## Set up Git on Windows

If Git is missing on Windows, a **Git installation is required** screen opens before the setup dialog. It gives you three ways forward:

- **Install** sets up Git for you. This option requires winget. The app continues by itself when the install finishes.
- **Manual** opens the [Git for Windows download page](https://git-scm.com/install/windows) so you can install it yourself.
- **Browse** points the app at a Git installation you already have.

If you installed Git yourself, select **Recheck**. When **Recheck** or **Browse** finds Git, the screen shows **Git is ready**. Select **Continue** to open the app.

## Set up Git on Linux

If Git is missing on Linux, the same screen opens with instructions for installing it from a terminal. After you install it, select **Recheck**. If you already have Git, select **Browse** and choose your Git installation. When the screen shows **Git is ready**, select **Continue**.

## Get the mobile app

The [download page](/download) also links to the iOS app on the [App Store](https://apps.apple.com/us/app/unstoppable-ai/id6786961568) and the Android app on [Google Play](https://play.google.com/store/apps/details?id=com.unstoppabledomains.canopy). To see what you can do from your phone, read about the [mobile app](/products/mobile-app) and [Remote control](/products/remote-control).

## Next steps

- [Log in to your account](/support/accounts-and-billing/sign-in-to-your-account)
- [Connect your AI models](/support/agents-and-models/connect-claude-codex-or-a-local-model)
- [Start your first project](/support/getting-started/start-your-first-project)
