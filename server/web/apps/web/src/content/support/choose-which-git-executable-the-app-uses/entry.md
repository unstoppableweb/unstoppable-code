---
title: 'Choose which Git executable the app uses'
description: 'Open Advanced settings in Unstoppable Code and select Diagnostics to check the Git path, find Git again or choose a specific installation.'
date: 2026-12-30
author: mike-standing
category: projects-and-repos
keywords:
  - change git path
  - git installed but not detected
  - multiple git versions
  - select git.exe on windows
  - apple git shim
  - git executable permissions
heroImage: /support/projects-and-repos/choose-which-git-executable-the-app-uses/hero.png
draft: false
---

You can choose which copy of Git Unstoppable Code runs. When you have two copies of Git that report the same version, compare the full path in the app with the location of the file you want to use.

## Before you start

- **Desktop app only.** Open the [desktop app](/download) on the computer where you installed Git.
- For help setting up Git on macOS or Windows, see [Install the desktop app](/support/getting-started/install-the-app).

## Check which Git the app found

1. Open **Settings**.
2. Select **Advanced**.
3. Under **System**, select **Diagnostics**.
4. Under **Status**, find **Git executable**. The path tells you where the app found Git. The row shows the version when available.

On macOS and Windows, the app can switch away from Git versions older than 2.41.0 if it detects Git 2.41.0 or later.

If you see **No Git executable detected** after installing Git, select **Redetect** to check again.

## Choose a different copy

1. In the **Git executable** row, select **Browse**.
2. Open the folder that contains the Git program. On Windows, look in the `cmd` or `bin` folder inside your Git installation.
3. Select the program file, `git.exe` on Windows or `git` on macOS and Linux.
4. Check the path in **Git executable**. The app saves your choice once the file passes its checks.

## If the app rejects the file

- On macOS, `/usr/bin/git` is a launcher. The app rejects that path and Homebrew shims, which also redirect commands. For the copy of Git that comes with Apple's Command Line Tools, try `/Library/Developer/CommandLineTools/usr/bin/git`.
- On Windows, the file must have the name `git.exe`. Skip the installer. Use **Browse** again and choose the installed program.
- On Linux, check that your account can run the file.

The app checks that the program reports a Git version. The macOS app also tries to create a temporary repository with that copy of Git. To try another installation after a failed check, select **Browse** again.

## Next steps

[Start your first project](/support/getting-started/start-your-first-project) to open a local folder or clone a repository.
