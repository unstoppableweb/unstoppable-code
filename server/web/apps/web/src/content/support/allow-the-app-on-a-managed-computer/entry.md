---
title: 'Allow the app on a managed computer'
seoTitle: 'Allow Unstoppable Code in your endpoint security policy'
description: 'What IT needs to allow so endpoint security software stops blocking the Unstoppable Code background service on macOS and Windows.'
date: 2026-12-14
author: drew-steadman
category: troubleshooting
keywords:
  - security policy is blocking
  - blocked by a security policy
  - background service isn't running
  - endpoint security
  - allowlist
  - CrowdStrike
  - SentinelOne
  - Jamf Protect
  - Santa
  - AppLocker
  - App Control for Business
  - WDAC
  - Team ID
  - managed Mac
heroImage: /support/troubleshooting/allow-the-app-on-a-managed-computer/hero.png
draft: false
---

The Unstoppable Code desktop app runs a background service next to its window. The app sends your messages, runs your agents, and loads your files through it. On a work computer, endpoint security software can stop that service from starting, and the app then says **Blocked by a security policy**.

Only the people who manage your computer can change that policy. This page is for them.

## Before you start

- On the computer that shows the message, select **Copy details for IT** on the notice and send the copied text to your IT team. It names the app's version and paths, how the service is signed, the error the app saw, and the security software it found.
- Select **What IT needs to allow** on the same notice to open this page.

## Allow the app on macOS

The app, its background service, and every tool bundled inside it are signed with one Developer ID, with the hardened runtime and a secure timestamp, and the app is notarized by Apple.

1. Allow the Apple Team ID **22QSRWWPVJ** (Developer ID Application: UNSTOPPABLE DOMAINS INC.). A Team ID rule covers the app, the background service, and the bundled tools in every release, so it keeps working after the app updates itself.
2. If your tool needs a narrower rule, use signing identifiers together with the Team ID:
   - The app: `com.unstoppable.code.ui`
   - The background service: `unstoppable-coded`
   - The bundled Node runtime: `com.unstoppable.code.ui.node-runtime`
3. If your tool can only match paths, allow these, where the app is installed in `/Applications`:
   - `/Applications/Unstoppable Code.app`
   - `/Applications/Unstoppable Code.app/Contents/Resources/bin/unstoppable-coded`
   - The other programs in `/Applications/Unstoppable Code.app/Contents/Resources/bin/`, which the app's agents and tools run.
4. Ask the person to select **Try again** on the notice, or to restart the app.

To confirm the signature on a computer, run `codesign -dv --verbose=2 "/Applications/Unstoppable Code.app/Contents/Resources/bin/unstoppable-coded"`. It shows `TeamIdentifier=22QSRWWPVJ`.

With [Santa](https://northpole.dev), a `TEAMID` rule for `22QSRWWPVJ` covers every release. `santactl fileinfo` on the background service shows which rule blocks it today.

## Allow the app on Windows

The app installs for each person in `%LOCALAPPDATA%\Programs\Unstoppable Code\`, and its background service is `resources\bin\unstoppable-coded.exe` in that folder. The installer, the app, and the background service carry the same Authenticode signature.

1. Allow the app by its publisher, the signer named on the installer's **Digital Signatures** tab:
   - **AppLocker**: a publisher rule for that signer, for the product Unstoppable Code, covering any file name and any version.
   - **App Control for Business** (formerly WDAC): a signer rule for the same certificate.
   - **Microsoft Defender** or another antivirus: an exclusion for the background service's path, if it quarantined the file.
2. Ask the person to select **Try again** on the notice, or to restart the app.

## Avoid hash rules

The app updates itself, often several times a month, and every update changes the hash of each file. A rule that allows a file by its hash, such as a SHA-256 or CDHash rule, stops matching after the next update, and the app is blocked again. Use the Team ID on macOS and the publisher on Windows instead.

## Next steps

- [Update the app](/support/troubleshooting/update-the-app) explains how updates arrive.
- [Contact support](/support/troubleshooting/contact-support) if the app is still blocked after the rule is in place. Include the text from **Copy details for IT**.

## Frequently Asked Questions

**Why did this start after an update?** Earlier versions did more of their work in the app's own window process. Current versions run that work in a separate background service, which some security policies block until IT allows it.

**Does the app need administrator rights?** No. The app and its background service run as the person who signed in, and the app never asks for administrator rights to start the service.
