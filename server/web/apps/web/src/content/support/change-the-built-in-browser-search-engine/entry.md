---
title: 'Change the built-in browser search engine'
description: 'Choose which search engine the Unstoppable Code browser uses when you type search words in the address bar.'
date: 2026-12-04
updated: 2026-12-17
author: mike-standing
category: projects-and-repos
keywords:
  - change built-in browser search engine
  - Unstoppable Code browser settings
  - change address bar search
  - set DuckDuckGo in Unstoppable Code
  - choose default search engine
  - search from the browser address bar
heroImage: /support/projects-and-repos/change-the-built-in-browser-search-engine/hero.png
draft: false
---

The built-in browser in Unstoppable Code uses Google by default. You can switch providers when you want the words you type in the address bar to open results from a different search engine in the same tab.

## Before you start

- **Desktop app only.** This setting is for the browser inside the [desktop app](/download).
- Have a **Browser** tab open so you can try the new search engine after you choose it.

## Choose a search engine

1. Select **Settings** using the gear in the sidebar.
2. Select **Browser**.
3. In **Search engine**, open the dropdown for address bar searches.
4. Choose a provider such as **DuckDuckGo**. There's no separate save step. You can switch back to **Google** from the same dropdown.
5. Return to the **Browser** tab. Type a phrase such as `CSS grid examples` in the address bar and press Enter. The results open on the search engine you selected. Enter a full web address in the same bar to visit that page directly.

## Add your own search engine

1. In **Search engine**, open the dropdown and choose **Add your own…**.
2. In the **Add search engine** dialog, enter a **Name**.
3. In **URL**, enter the engine's search address with `%s` where the search words go, such as `https://example.com/search?q=%s`.
4. Select **Add search engine**.

Once you add one, the dropdown groups engines under **Built in** and **Your search engines**.

## If a search opens an address or is blocked

- To search for text that looks like a web address, type a question mark before the text so the address bar sends it to the search engine. Try `? example.com`. The question mark stays out of the query.
- If the browser asks for a localhost URL (a site running on your computer) or a local file path, check **Only allow local sites** in **Settings** under **Browser**. With this setting on, the browser blocks external search results pages. To keep that restriction in place, use your regular browser for external searches.
- If you still get results from your old provider, reopen **Browser** in **Settings** to verify that your choice saved. If you still see the old provider in the dropdown, select the new one and retry.

## Next steps

- [Review other desktop settings](/support/getting-started/settings-worth-reviewing).
