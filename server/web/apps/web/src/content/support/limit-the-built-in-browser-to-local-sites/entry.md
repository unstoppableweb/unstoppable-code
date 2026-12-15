---
title: 'Limit the built-in browser to local sites'
description: 'Turn on Only allow local sites in Unstoppable Code to preview sites on your computer, and see where external links open.'
date: 2026-12-13
author: michael-campagnolo
category: projects-and-repos
keywords:
  - only allow local sites
  - limit unstoppable code browser to localhost
  - built-in browser local sites only
  - open localhost in unstoppable code
  - external links open in system browser
  - preview local html in unstoppable code
heroImage: /support/projects-and-repos/limit-the-built-in-browser-to-local-sites/hero.png
draft: false
---

Turn on **Only allow local sites** to block public websites from loading in the built-in browser in Unstoppable Code. You can still preview an app running on your computer or open a local HTML file.

## Before you start

- **Desktop app only.** Use the [Unstoppable Code desktop app](/download).
- To preview a site, start your development server and copy its local address. To preview an HTML file, have its full path on this computer handy.

## Turn on local-only browsing

1. Select the **Settings** gear in the sidebar.
2. Select **Browser**.
3. Turn on **Only allow local sites**. The setting saves automatically.
4. In your **Browser** tab, enter the server address or the full path to the HTML file, then press Enter. Try `http://localhost:3000` if your server uses port 3000.

The setting applies to the built-in browser across the app. Pages already open stay open when you turn it on.

Local server addresses can use `localhost`, `127.0.0.1`, or `[::1]`.

## If a page opens elsewhere or won't load

- If a local page fails to load, check that the server is running and that the address uses the port your server reports. If you entered a file path, check that the file is on this computer.
- A public web address typed into the address bar shows a message asking for a localhost URL or a full local file path. Searches from the address bar are also blocked when the results would open on an external site. Use your system browser for those searches.
- With **Only allow local sites** on, public website links from chat messages open in your system browser, even when **Open links in the built-in browser** is on. To load public sites inside the app again, turn **Only allow local sites** off under **Browser** in **Settings**.

## Next steps

If **Only allow local sites** is missing, [check for an app update](/support/troubleshooting/update-the-app), then look again in **Settings** under **Browser**.
