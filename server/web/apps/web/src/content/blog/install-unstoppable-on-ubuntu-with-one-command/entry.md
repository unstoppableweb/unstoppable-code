---
title: 'Install Unstoppable on Ubuntu with one command'
seoTitle: 'Install Unstoppable Code on Ubuntu with one command'
description: 'Install the Unstoppable desktop app on Ubuntu 24.04 or 26.04 LTS with one terminal command that adds the signed APT repository, and know where it stops.'
date: 2026-12-04
author: anna-nhan
tags: [developer-tools, announcements]
keywords:
  - install unstoppable code on ubuntu
  - unstoppable code linux install script
  - unstoppable code apt repository
  - curl install unstoppable code
  - install the unstoppable desktop app on linux
heroImage: /blog/install-unstoppable-on-ubuntu-with-one-command/hero.webp
draft: false
---

If you use Ubuntu, you can now install the Unstoppable desktop app from a terminal with a single command. You don't have to download a `.deb`, check it and install it by hand.

## Install it

On Ubuntu 24.04 or 26.04 LTS, on an x64 or arm64 computer, open a terminal and run:

```sh
curl -fsSL https://unstoppable.ai/install.sh | sh
```

If `curl` isn't installed, use `wget`:

```sh
wget -qO- https://unstoppable.ai/install.sh | sh
```

The script asks for your password through `sudo`, adds the signed Unstoppable Code APT repository and installs the `unstoppable-code-desktop` package with APT. When it finishes, it prints the installed version. Open Unstoppable Code from your app menu, or run `unstoppable-code-desktop` as your normal user, not with `sudo`.

![Diagram: running curl -fsSL https://unstoppable.ai/install.sh | sh checks for Ubuntu 24.04 or 26.04 LTS on x64 or arm64, outside Windows Subsystem for Linux (WSL), adds the signed Unstoppable Code APT repository, and installs the app with APT, which then delivers updates. Any other system, including WSL, gets a message and the manual-install link, and nothing changes.](/blog/install-unstoppable-on-ubuntu-with-one-command/install-flow.svg)

## What it does before it changes anything

The script checks your system first and writes nothing until those checks pass. It reads your Ubuntu version and your computer's architecture, and stops with a message if either isn't supported.

It then adds the same signing keyring and APT source file that the `.deb` package installs, at the same paths and with the same contents. If one of those files already exists with different contents, the script stops and changes nothing. APT checks the repository's signature, downloads the package and installs what it depends on.

To read the script before you run it, download it first:

```sh
curl -fsSLO https://unstoppable.ai/install.sh
less install.sh
sh install.sh
```

## How it stays current

Because the app comes from the APT repository, updates arrive with the rest of your system, through Ubuntu's Software Updater or:

```sh
sudo apt update && sudo apt upgrade
```

If the app is already installed, running the install command again checks for a newer version.

## Where it stops

- It supports Ubuntu 24.04 and 26.04 LTS on x64 and arm64 only. On other Ubuntu versions, other Linux distributions and Windows Subsystem for Linux (WSL), it prints a message with the link to the manual steps and changes nothing.
- If you installed a test build of the app before, even one you later removed, run `sudo apt purge unstoppable-code-desktop` first. Your settings and workspaces in your home folder are kept.
- It needs `sudo` and a terminal, so `sudo` can ask for your password.
- Sign-in uses GNOME Keyring. On a desktop without it, run `sudo apt install gnome-keyring`.

To uninstall, run `sudo apt remove unstoppable-code-desktop`.

Anna Nhan built the install script and the one-command section of the Ubuntu guide.

## Try it

Open a terminal on Ubuntu and run the command above. The [Ubuntu installation guide](/support/getting-started/ubuntu-install) also covers the manual `.deb` steps, signing keys and common problems. On a Mac, you can [install with Homebrew](/blog/categories/developer-tools/article/install-unstoppable-with-homebrew), and the [download page](/download) has every other build.
