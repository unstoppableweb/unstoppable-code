---
title: 'Preview a Markdown file'
description: 'Select Formatted in a Markdown file tab to check headings, links and images.'
date: 2027-01-01
author: michael-campagnolo
category: projects-and-repos
keywords:
  - preview a Markdown file
  - view a formatted README
  - switch between Markdown preview and source
  - Markdown image unavailable
  - open an md file in Unstoppable Code
heroImage: /support/projects-and-repos/preview-a-markdown-file/hero.png
draft: false
---

Use **Formatted** in [Unstoppable Code](/products/agent-agnostic-ide) to see how a README looks before you share it. Missing a screenshot? Check its path in the same file tab.

## Before you start

- In the [desktop app](/download), open the project that holds your local Git repository.
- Select the worktree that contains your README. A worktree is a separate copy of your repository.
- The file viewer recognizes Markdown files with the extensions `.md`, `.markdown` and `.mdx`.

## Preview your README

1. Press ⌘P (Ctrl+P on Windows and Linux) to open **Find file**.
2. Type `README.md` in **Search files**.
3. Use the arrow keys to highlight the file you want. If several folders have a README, compare the folder paths in the results.
4. Press Enter. The file opens in a tab.
5. Select **Formatted** at the top of the file if you see Markdown symbols. For example, `## Installation` appears as a heading without the two number signs.

## Check a missing image

If you see **Image unavailable** where a screenshot belongs, check the path from the folder that holds the Markdown file.

1. Select **Source** in the file tab.
2. Find the image by its description. In `![Setup screen](./images/setup.png)`, the description is `Setup screen` and the path is inside the parentheses.
3. Check the path against the location of the image in your worktree. Suppose your README sits in the `docs` folder and the screenshot sits in the `images` folder at the top of the repository. `./images/setup.png` points to `docs/images/setup.png` from that README. The path you want is `../images/setup.png`. The two dots take you up one folder.
4. Select **Formatted** to return to the preview.

## If you can't switch views

Check the filename first. A file named `README.md.txt` ends in `.txt`.

If the viewer says the file is too large to edit, it shows only the beginning of the file. The view switch is unavailable for that partial preview. To check the rest, open the full file in your editor.

## Next steps

- [Open a file by relative path](/support/projects-and-repos/open-a-file-by-relative-path)
- [Open a worktree in your editor](/support/projects-and-repos/open-a-worktree-in-your-editor)
