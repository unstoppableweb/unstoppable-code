---
title: 'Share a file as an artifact in Unstoppable Code (2026)'
seoTitle: 'Share a file as an artifact in Unstoppable Code'
description: 'Share a file as an artifact from Unstoppable Code desktop. Send a PDF to your team, then correct it without sending everyone a new link.'
date: 2026-12-29
author: aaron-quirk
tags: [developer-tools, ai-agents]
keywords:
  [
    'share a file as an artifact',
    'share a PDF by link',
    'update a shared file without changing the link',
  ]
heroImage: /blog/share-a-file-as-an-artifact/cover.webp
draft: false
---

**To share a file as an artifact, open the saved file in Unstoppable Code on desktop, click Share and choose who can view it.** Use **Copy link** to send people a web page where they can read the copy you published.

## Short answer

Suppose you send your team a PDF of a [store reorder report](/blog/categories/education/article/ai-agents-for-business-inventory-reorder-report) and then spot a mistake in the total. You can put the corrected report at the same address. Saving the PDF on your computer is only the first step.

| What you want to do                              | Where to start                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Send the report to your team                     | Open **Share** and select your team by name.                                                 |
| Send a public copy to someone without an account | Choose **Anyone with the link** and confirm with **Share publicly**.                         |
| Correct the report at the original link          | Open **Sharing settings** from the source file’s Share panel and choose **Update artifact**. |
| Retire the link                                  | Choose **Stop sharing** in **Sharing settings** and confirm.                                 |

## Share a PDF with your team

Sign in to your cloud account in the Unstoppable Code desktop app. For a team report, start with a project that belongs to your organization. Files from Personal work can’t be shared with a team.

In the main window, open the PDF you saved in that project on your computer. If you’re looking at a comparison between two versions of the report, open the file itself because the comparison view leaves out the Share button.

1. Click **Share** in the file viewer. Check the title. For a new artifact you can change it to something your teammates will recognize when they open the link, such as “December reorder report.”
2. Check the team name before you select it from the access options because choosing the team publishes the copy for everyone on that team.
3. Look for **Copied**. The app tries to copy the link as you share. If you don’t see the confirmation, click **Copy link** and paste the address where your teammates are discussing the report.

![A saved PDF on desktop and the published copy a teammate opens in a browser](/blog/share-a-file-as-an-artifact/report-copy.webp)

A teammate who opens the link in a signed-out browser will see a login prompt. They need to use an account that belongs to the team.

## Who can open a public link?

Before you send the PDF outside your team, check your organization’s policy. An organization can turn off public sharing for its work.

If you choose **Anyone with the link**, the panel asks **Share with anyone who has the link?** Pause here. Even if you send the address to just one person, anyone they forward it to can open the report in a browser without signing in to Unstoppable Code. Check the saved PDF for customer details or internal notes before you click **Share publicly**.

![Team access requires a team account while a public link works without a login](/blog/share-a-file-as-an-artifact/link-access.webp)

## Correct the report without changing the link

Save the corrected PDF in its original location. Then click **Share** again from that file on desktop and wait while Unstoppable Code checks to see if you’ve shared the file before. Check the audience.

Open the gear labeled **Sharing settings** and click **Update artifact**. Public updates require confirmation. Once you’ve published the correction, the teammate who goes back to your first message and opens the link there will see the corrected total.

![The original link still opens the first copy after a local save and opens the revision after Update artifact](/blog/share-a-file-as-an-artifact/update-report.webp)

If you only want to check the address, use **Copy link**. That copies the address even if you’ve edited the file since you last published it. It won’t publish the correction.

## When the report is out of date

If you no longer want anyone to use the report, open **Sharing settings** and choose **Stop sharing**. Check the title in the confirmation. If you’re about to retire the December report, for example, make sure you haven’t opened November’s copy by mistake.

## What changes when you share an HTML folder?

For a report made of several web pages, check which pages belong together before you share. You can [preview a local HTML file](/blog/categories/developer-tools/article/preview-local-html-files-in-the-built-in-browser) on desktop first.

Open an `index.html` inside a subfolder of your project, such as `report/index.html`. Click **Share**. Choose **Share this file** for the page alone. Choose **Share folder as a site** if the report needs the other pages in that folder.

Check the folder for drafts. The site includes every HTML page in it, even pages Git ignores. If you left `report/notes.html` there for your own use, move it out before sharing the folder. Adding it to `.gitignore` won’t keep it out of the site.

## Frequently Asked Questions

**Can I publish the file from a browser?** Start on desktop. The web viewer lets people open the artifact, but the browser’s file viewer can’t publish a local file.

**Which files can I share?** You can share a PDF, a Markdown file, an HTML file or a supported image. An artifact can be up to 8 MB. For a site, the limit applies after the app adds resources such as images and stylesheets to each page.

**Why can’t I see Update artifact?** Start from the original file in the desktop app. The update action needs the source file and permission to edit the artifact. Opening the shared link alone doesn’t supply the source.

**Can I undo Stop sharing?** No. Once you confirm, the link stops working for everyone. Your own file stays on your computer.

## Sources

- [MDN, HTML](https://developer.mozilla.org/en-US/docs/Web/HTML), accessed December 29, 2026.
- [Markdown Guide, Basic Syntax](https://www.markdownguide.org/basic-syntax/), accessed December 29, 2026.
- [Git, gitignore](https://git-scm.com/docs/gitignore), accessed December 29, 2026.
