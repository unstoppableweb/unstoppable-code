---
title: 'Change a terminal preset icon'
description: 'Give a terminal preset a character or image in Unstoppable Code. Choose separate images for light and dark modes if one icon is hard to see.'
date: 2026-12-21
author: michael-campagnolo
category: projects-and-repos
keywords:
  - custom terminal preset icon
  - terminal menu symbols
  - dark mode icon hard to see
  - use an svg for a preset
  - preset image too large
heroImage: /support/projects-and-repos/change-a-terminal-preset-icon/hero.png
draft: false
---

Give each terminal preset in Unstoppable Code its own character or image. A check mark can help you spot your tests in the terminal menu.

## Before you start

- **Desktop app only.** Use the [download page](/download) if you need the app.
- [Create a terminal preset](/support/projects-and-repos/create-a-terminal-preset) if you don't have one yet.

## Choose an icon

1. Open **Settings**.
2. Go to **Terminal**.
3. Under **Presets**, find the command you want to mark. Each command appears below its preset name.
4. Beside the preset name, select the pencil. The **Edit preset** dialog opens.
5. In **Icon**, enter a character such as `✓` for tests. For a picture, select **Image or SVG** and choose a file. To change an existing picture, select **Replace** beside its preview under **Image or SVG**.
6. Select **Save preset**. Look for the new icon beside the preset name under **Presets**.

## Use a different image in dark mode

When a black icon disappears against a dark background, open **Edit preset** again and check the previews under **Image or SVG**.

The first picture goes to the mode you're using. When the other row says **Using the other mode image**, both modes show the same picture until you choose a second one for that row.

1. Find the row for the background where the icon is hard to see, either **Light mode** or **Dark mode**.
2. If the row uses the other mode's picture, select **Set image**. For a row marked **Configured**, select **Replace**.
3. Choose a picture with more contrast, such as a white check mark for a dark background.
4. Check both previews. If the pictures are backwards, select **Swap light and dark images**.
5. Select **Save preset**.

## If the app rejects your image

Use a PNG, JPEG, GIF, WebP, or SVG file. The app checks the size after it encodes the image, so even a file under 1 MB can be too large. Try exporting a smaller copy and choosing it again.

## Next steps

- [Change the app theme](/support/getting-started/change-the-app-theme)
- [Choose which shells appear in the terminal menu](/support/projects-and-repos/choose-which-shells-appear-in-the-terminal-menu)
