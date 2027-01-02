---
title: 'Allow the app on a managed computer'
seoTitle: 'Allow Unstoppable Code in your endpoint security policy'
description: 'What IT needs to allow so endpoint security software stops blocking the Unstoppable Code background service on macOS and Windows.'
date: 2026-12-14
updated: 2027-01-01
author: drew-steadman
category: privacy-and-security
keywords:
  - couldn't start the background service
  - couldn't reach the background service
  - endpoint security allowlist
  - CrowdStrike, SentinelOne, or Jamf Protect
  - Santa, AppLocker, or WDAC
  - Team ID on a managed Mac
heroImage: /support/privacy-and-security/allow-the-app-on-a-managed-computer/hero.png
draft: false
---

The Unstoppable Code desktop app runs a background service next to its window. The app sends your messages, runs your agents, and loads your files through it. On a work computer, endpoint security software can stop that service from starting. The app then shows a notice such as "Couldn't start the background service" or "Couldn't reach the background service", and files and folders may not load.

Only the people who manage your computer can change a security policy. The first part of this page is for you. The rest is for your IT team.

## Before you start

- **Desktop app only.** The background service runs on the computer where the desktop app is installed.

## What you can do first

1. On the notice, select **Restart app**, or **Try again** if the notice shows it. A restart fixes a service that failed to start for a one-time reason.
2. If the notice comes back, or the app shows an error page instead of opening, select the copy button there. Its name tells you what it copies:
   - **Copy details for IT** appears when the app finds that a security policy is blocking the service. It copies what your IT team needs to write a rule, including where the app is installed. That location can include your user name.
   - **Copy diagnostics** copies a short summary of the service's state, with codes and counts only. It holds no file contents, paths, or messages. In versions after 1.36.x, this button can read **Copy details** on the error page.
3. Send the copied text to your IT team with a link to this page.

The notice may name a specific cause instead:

- "Files left by an earlier run are blocking it." The notice gives a command to run in a terminal. Run it, then restart the app. This is not a security policy problem.
- "The app's data folder is shared with another account." Remove the other account's access to that folder, then restart the app.

If neither cause applies and the service is still blocked after a restart, a security policy is the likely cause.

## Allow the app on macOS

The app and the programs bundled inside it are signed with the same Apple Developer ID and notarized by Apple.

1. Read the Team ID from the signature. In Terminal, run `codesign -dv --verbose=2 "/Applications/Unstoppable Code.app"` and note the `TeamIdentifier` value.
2. Allow that Team ID. A Team ID rule covers the app, its background service, and the bundled tools in every release, so it keeps working after the app updates itself.
3. If your tool needs a narrower rule, combine the Team ID with the app's bundle identifier, `com.unstoppable.code.ui`.
4. If your tool can only match paths, allow these, where the app is installed in `/Applications`:
   - `/Applications/Unstoppable Code.app`
   - `/Applications/Unstoppable Code.app/Contents/Resources/bin/unstoppable-coded`, the background service
   - The other programs in `/Applications/Unstoppable Code.app/Contents/Resources/bin/`, which the app's agents and tools run
5. Ask the person to restart the app.

With [Santa](https://northpole.dev), a `TEAMID` rule covers every release. `santactl fileinfo` on the background service shows which rule blocks it today.

## Allow the app on Windows

The installer sets the app up for the person who runs it, by default in `%LOCALAPPDATA%\Programs\Unstoppable Code\`. The background service is `resources\bin\unstoppable-coded.exe` in the app's folder. The app's files are signed by one publisher, named on the installer's **Digital Signatures** tab.

1. Allow the app by that publisher:
   - **AppLocker**: a publisher rule for that signer, covering any file name and any version.
   - **App Control for Business** (formerly WDAC): a signer rule for the same certificate.
   - **Microsoft Defender** or another antivirus: an exclusion for the background service's path, if it quarantined the file.
2. Ask the person to restart the app.

## Avoid hash rules

The app updates itself, and every update changes the hash of each file. A rule that allows a file by its hash, such as a SHA-256 or CDHash rule, stops matching after the next update, and the app is blocked again. Use the Team ID on macOS and the publisher on Windows instead.

## Next steps

- [Update the app](/support/troubleshooting/update-the-app) explains how updates arrive.
- [Fix common error messages](/support/troubleshooting/fix-common-error-messages) covers other background service messages.
- [Contact support](/support/troubleshooting/contact-support) if the app is still blocked after the rule is in place. Include the text you copied from the notice or the error page.

## Frequently Asked Questions

**Does the app need administrator rights?** No. The app and its background service run as the person who signed in to the computer, and the app does not ask for administrator rights to start the service.
