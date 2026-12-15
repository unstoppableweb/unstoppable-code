---
title: "Clear the built-in browser's cache for a profile"
description: 'Clear the HTTP cache for a built-in browser profile from Settings > Browser without signing out of your sites.'
date: 2026-12-10
author: mike-standing
category: projects-and-repos
keywords:
  - clear built-in browser cache
  - browser profile cache
  - clear http cache
  - clear browser data
  - reset browser profile
heroImage: /support/projects-and-repos/clear-the-built-in-browser-cache/hero.png
draft: false
---

Unstoppable Code includes a built-in browser you can open inside the desktop app, and each profile keeps its own cookies, site data, and cache. Clearing a profile's cache removes the saved copies of pages and files the browser kept to load them faster, without signing you out of any site. Reach for it when a site shows stale content, a logged-in page misbehaves after an update, or you want to free some disk space.

## Before you start

- The built-in browser and its profiles live in the Unstoppable Code desktop app, so this only works there.
- Profiles are stored per computer, so you clear a profile on each computer where you use it.
- A profile only runs one cleanup at a time. If one is already running or the app is measuring the profile's storage, wait for it to finish before starting another.

## Clear the cache

1. Open **Settings** and go to **Browser**.
2. Under **Profiles**, select the profile whose cache you want to clear.
3. In the dialog that opens, scroll to the **Data** section.
4. Next to **Cache**, select **Clear cache**.
5. The app shows a **Clear the cache?** dialog with a summary of what will be cleared, how many saved tabs are affected, and any cookie domains that go with it. Select **Clear** to confirm.

While the cleanup runs, a notice at the top of the **Data** section shows "Data cleanup: Running" and the line "Removing the HTTP cache." When it finishes, the notice reads "Data cleanup: Complete" with "Removed the HTTP cache." A second notice then reads either "Data cleared. Old storage files will be removed after restart." or "Browser data operation complete."

## What else you can clear

The **Data** section has a few other controls for the same profile.

- **Size** row, **Measure** button. Reads how much browser data this profile has stored. The row shows about how many MiB are in use and when you last measured.
- **Reset profile** row, **Reset** button. Signs out of every site in this profile and clears all its data. Use this when **Clear cache** is not enough.
- **Sites** list. Each site has its own **Clear** button, which clears the data that site stored in this profile and leaves the rest of the profile alone. If there are more sites than fit the list, a **Load more sites** button appears at the end.

## Troubleshooting

- The **Clear cache** button is dim. A measurement or cleanup is already running for this profile. Wait for it to finish, or use **Cancel data cleanup** in the notice to stop it.
- You see "Data cleared. Old storage files will be removed after restart." Restart the app to finish removing the files from disk.
- The cleanup notice says "Data cleanup: Failed" or "Data cleanup: Interrupted". Some cached files may still be stored. Select **Try again** in the notice if it appears, or run **Clear cache** again.
- A site still shows stale content after you clear the cache. Reload the page in the built-in browser. If the site still looks wrong, use the per-site **Clear** button for that site under **Sites**.

## Next steps

- [Open app links in the built-in browser](/support/projects-and-repos/open-app-links-in-the-built-in-browser)
- [Change the built-in browser's search engine](/support/projects-and-repos/change-the-built-in-browser-search-engine)
