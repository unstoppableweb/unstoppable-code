---
title: 'Install Unstoppable on your Mac with Homebrew'
seoTitle: 'Install Unstoppable Code on macOS with Homebrew'
description: 'Install the Unstoppable desktop app on a Mac with one Homebrew command from the Unstoppable Code tap, and know where the cask stops.'
date: 2026-11-16
author: hassan-ali
tags: [developer-tools, announcements]
keywords:
  - install unstoppable code with homebrew
  - unstoppable code homebrew cask
  - brew install unstoppable code
  - unstoppable code homebrew tap
  - install the unstoppable desktop app on mac
heroImage: /blog/install-unstoppable-with-homebrew/hero.webp
draft: false
---

If you set up your Mac from Terminal, you can install the Unstoppable desktop app the same way. The [download page](/download) now lists a **macOS (Homebrew)** row under the Apple Silicon and Intel builds, marked **Apple Silicon and Intel · Homebrew cask**. Its **View guide** link opens the install instructions.

## Install it

With [Homebrew](https://brew.sh) installed, run:

```sh
brew install --cask unstoppableweb/tap/unstoppable-code
```

Homebrew picks the Apple Silicon or Intel build for your Mac and installs Unstoppable Code. Type the full name. The cask lives in the [Unstoppable Code Homebrew tap](https://github.com/unstoppableweb/homebrew-tap), not in Homebrew's own collection, and Homebrew installs from another publisher's tap only when you name it in full.

![Diagram: running brew install --cask unstoppableweb/tap/unstoppable-code makes Homebrew pick the Apple Silicon or Intel build for your Mac and install Unstoppable Code, which then keeps itself up to date. Homebrew is for Macs only and won't replace a copy installed from the download page.](/blog/install-unstoppable-with-homebrew/install-flow.svg)

When you open the app for the first time, it works the same as a downloaded copy: it asks you to agree to the terms and checks that Git is installed. You don't need an account to start.

## How it stays current

The cask follows stable releases. When a new stable version of the desktop app goes live, the release process points the cask at it, but only after both Mac builds download and match the published update feed. The cask accepts only stable version numbers, so release candidates and nightly builds don't reach it.

After that, the app keeps itself up to date, however you installed it. You don't have to run Homebrew to get new versions.

## Where it stops

- Homebrew is for Macs only. Windows and Linux keep their own installers on the download page, including the Arch Linux repository.
- If you already installed the app from the download page, Homebrew won't replace that copy. Keep using it, or move it to the Trash before you install with Homebrew.
- The cask requires macOS Ventura or newer.

To remove a Homebrew install, run `brew uninstall --cask unstoppableweb/tap/unstoppable-code`. Your projects and settings stay on your computer.

Hassan Ali built the cask publishing, the install guide and the download page row.

## Try it

Open Terminal and run the command above. Homebrew installs the current stable release of the desktop app. You can also open the [download page](/download) and choose **View guide** in the macOS (Homebrew) row. The [install guide](/support/getting-started/install-the-app) also covers first launch and Git setup.
