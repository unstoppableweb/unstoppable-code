---
title: 'Open project files on your phone with Unstoppable Code (2026)'
seoTitle: 'Open project files on your phone with Unstoppable Code'
description: 'Open project files on your phone from an Unstoppable Code chat. Follow a link to a report, browse its folder or download the PDF from your paired computer.'
date: 2026-12-29
updated: 2026-12-29
author: aaron-quirk
tags: [ai-agents, developer-tools]
keywords:
  [
    'open project files on your phone',
    'download a PDF from a paired computer',
    'browse worktree files',
  ]
heroImage: /blog/open-project-files-on-your-phone/cover.webp
draft: false
---

**To open a project file on your phone, tap the file link in your agent’s reply in the Unstoppable mobile app.** If the agent didn’t link the file, stay in that chat on your phone, open **Activity & files** and choose **Files** → **Browse all files**.

## Short answer

If you’re setting up your phone, use the [mobile app pairing instructions](/blog/categories/ai-agents/article/keep-your-agents-moving-from-your-phone). Keep Unstoppable Code running on your paired computer and leave it online. What you tap next depends on the file.

| Example      | What you can do on your phone                                |
| ------------ | ------------------------------------------------------------ |
| `report.md`  | Read the formatted Markdown in the viewer.                   |
| `report.csv` | Check the text or tap **Download** to use a spreadsheet app. |
| `report.pdf` | Tap **Download** to save a copy on your phone.               |

## Find a report the agent didn’t link

Suppose the agent linked `docs/report.md` in its reply and you want to check the page breaks in the PDF sitting beside it.

Start in the chat where the agent wrote the report so you’re looking at the same worktree, or working copy of the project, on your computer. Two [separate worktrees](/blog/categories/ai-agents/article/fork-a-chat-or-branch-it-into-a-new-worktree) can have a folder called `docs` with different versions of the same report. Check which chat you’re in before you download a copy.

![Open Activity & files, select Files and choose Browse all files above the list of changes](/blog/open-project-files-on-your-phone/find.webp)

Tap the sidebar button labeled **Activity & files** at the top right of the chat. Choose **Files**. The list of changes won’t tell you much about a PDF that hasn’t changed. Look just above that list for **Browse all files**.

Tap **Browse all files**. If the chat has several top-level folders to choose from, pick the one that contains `docs` first. Open `docs` and tap `report.pdf`.

## When to download a copy

For the PDF, choose **Download** and keep the screen open while the file transfers from your computer. The app limits downloads to 100 MB. Once the transfer finishes, you can use your phone’s PDF viewer to check where each page ends.

![Markdown opens in the viewer, CSV offers text and a download, and PDF offers a download](/blog/open-project-files-on-your-phone/formats.webp)

A CSV gives you a choice. If all you need to know is whether the export includes a column called `delivery_date`, read the first line in the viewer. Want to sort the rows? Tap **Download** in the header and open the copy in a spreadsheet app on your phone.

The connection is read-only for these files. Sorting the copy on your phone leaves the original CSV on the computer alone.

## Where did the download go?

On an iPhone, open the Files app and go to **On My iPhone** to find the Downloads folder inside the folder for the Unstoppable app. Android 10 and later use the shared Downloads folder. Earlier Android versions keep the file in the app’s own Downloads folder.

![Look in Files on iPhone or the shared Downloads folder on Android 10 and later](/blog/open-project-files-on-your-phone/save.webp)

## Frequently Asked Questions

**Does the file have to be open on my computer?** No. You can browse to a file in the chat’s worktree even if it has no open tab.

**Can I browse the rest of the computer?** No. The file browser can only show you what’s inside the worktree attached to the chat you opened on your phone.

**Why won’t a link open?** You may see “File not found in this worktree.” That means the computer couldn’t match the link to a file in that working copy. Check the chat and browse to the folder to see which files are there.

**Which versions support this?** The Unstoppable mobile app v1.1.14 and Unstoppable Code desktop v1.36.0 support these steps together. If the phone asks you to update the app on your computer, update the desktop app before trying the link again.

## Sources

- [Git documentation on worktrees](https://git-scm.com/docs/git-worktree), accessed December 29, 2026.
- [Apple Support on finding files on iPhone](https://support.apple.com/en-us/102570), accessed December 29, 2026.
- [Android Help on finding downloaded files](https://support.google.com/android/answer/9110661?hl=en), accessed December 29, 2026.
