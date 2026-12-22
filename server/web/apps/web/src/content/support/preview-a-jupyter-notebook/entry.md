---
title: 'Preview a Jupyter notebook'
description: 'Open an .ipynb file in Unstoppable Code and select Formatted to read code cells and saved results without running the notebook.'
date: 2026-12-21
author: mike-standing
category: projects-and-repos
keywords:
  - ipynb file viewer
  - jupyter notebook opens as json
  - missing cell output
  - view saved plots
  - notebook format 4
  - read python notebook without running code
heroImage: /support/projects-and-repos/preview-a-jupyter-notebook/hero.png
draft: false
---

Preview a Jupyter notebook in [Unstoppable Code](/products/agent-agnostic-ide) to check a chart or read an error alongside the code that produced it. The preview shows results saved in the file without running any cells.

## Before you start

- Open a Code project in the [desktop app](/download).
- Find the local worktree that contains your `.ipynb` file. A worktree is a separate copy of a repository on its own branch.
- Use notebook format 4.

## Open the notebook

1. In the project sidebar, select the worktree.
2. Open **File explorer**. If the tab is missing, choose **File explorer** from the **+** menu on the main tab strip.
3. Select **Search files**.
4. Enter part of the filename in **Filter files**. For example, enter `sales` to find `sales.ipynb`.
5. Choose the notebook from the results. It opens in a tab.
6. If you see JSON and **Formatted** is available, select it. You can now scroll through the Markdown notes and code cells.

## Check a saved result

Look below the code cell for its output. For example, a cell that plots monthly sales might have a PNG chart below it. A number in brackets above the code, such as `[7]`, is the execution count saved with that cell.

Missing a chart? Select **Source** to see the notebook's JSON. Look for the cell that contains the plotting code and check its list of saved results. `"outputs": []` means the file has no saved output for that cell. To return to the preview, choose **Formatted**.

## If the preview is incomplete

- Only see JSON? Check the version in the source. `"nbformat": 4` identifies format 4. The viewer needs valid JSON with a `cells` array.
- The preview shows up to 500 cells and the first 50 outputs per code cell. Check **Source** for later entries.
- If **Source** shows only the beginning of the file, or a notice says the notebook exceeds the preview limit, [open the worktree in your editor](/support/projects-and-repos/open-a-worktree-in-your-editor) to inspect the full file.

## Next steps

[Copy the notebook's relative path](/support/projects-and-repos/copy-a-worktree-file-path) to point a reviewer to the file.
