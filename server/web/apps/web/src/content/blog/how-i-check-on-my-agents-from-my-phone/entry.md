---
title: 'How I check on my agents from my phone'
seoTitle: 'Pair your phone with Unstoppable Code by QR code'
description: 'Sergii Iurevych on pairing a phone with the Unstoppable Code desktop app by scanning a QR code, what you can do from the phone once paired, and the limits.'
date: 2026-10-14
author: sergii-iurevych
tags: [ai-agents, developer-tools]
keywords:
  - remote control coding agents
  - check ai agents from phone
  - pair phone qr code
  - mobile agent monitoring
heroImage: /blog/how-i-check-on-my-agents-from-my-phone/hero.webp
draft: false
---

**Update (2026-11-14):** Open Remote Control from the desktop account menu. The mobile app can Forget computer.

Agents keep working when I leave my desk. Sometimes one of them stops to ask a question that I could answer quickly, if I were at my computer. Remote Control lets me answer from a phone instead. Pairing the phone used to mean typing a six-digit code; I built a way to do it with the phone's camera.

## Pairing in four steps

1. In the desktop app, open **Remote Control** in the left sidebar and select **Enable Remote Control**. A QR code appears, with a six-digit code under it.
2. Point the phone's camera at the QR code. It opens the Unstoppable web app in the phone's browser.
3. If the phone isn't signed in, sign in to the same account as the desktop. The pairing carries on afterwards; there's nothing to type.
4. Check that the code on the phone matches the one on the desktop, and tap **Connect**. The phone shows "Connected to" and the computer's name.

![Pairing in four steps: enable Remote Control on the desktop to show a QR code, scan it with the phone's camera, sign in if needed, check the code and tap Connect. The code expires after 10 minutes and works once.](/blog/how-i-check-on-my-agents-from-my-phone/qr-pairing.svg)

If the camera route doesn't work, typing the six-digit code into Remote Control on the web still does.

## What I do from the phone

Once paired, the phone controls the sessions running on that computer. The things I find most useful are small: answering an agent's question, sending a follow-up or queuing the next message, stopping a turn that has gone the wrong way, and approving a plan so the agent can start. I can also run or retry a pipeline and read files and diffs, though I save real review for a bigger screen.

That's what makes leaving long tasks running practical. Aaron's guide to [managing parallel agents without losing track](/blog/categories/education/article/how-to-manage-parallel-agents) covers why steering from a browser matters when several agents run at once.

## What keeps it safe

Opening the link doesn't pair anything by itself; pairing happens only when you tap Connect. The code expires after 10 minutes, works once, and only for your own account. It travels in the part of the link that browsers don't send to the server. To end the session, select **Disable Remote Control** on the desktop.

## Limits

- **The desktop app has to stay running and online.** The phone steers sessions on that computer; it doesn't run them.
- **Same account on both.** A code only pairs with the account that created it.
- **It opens in the phone's browser,** not in the mobile app.
- **Your plan may not include Remote Control.** If it doesn't, the desktop shows an upgrade option instead of the Enable button.
- **Unpairing happens on the desktop.** There's no unpair control on the phone yet.

QR pairing is in the desktop app from version 1.10.0. [Download the app](/download), open Remote Control, and scan the code.
