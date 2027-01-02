---
title: 'Preview SQLite databases and archives in Files (2026)'

seoTitle: 'Preview SQLite databases and archives in Files'

description: 'Preview SQLite databases and archives in the Unstoppable Code web app. Check an order in a table, then open a ZIP to see whether the CSV includes it.'

date: 2026-12-31

updated: 2026-12-31

author: hassan-ali

tags: [developer-tools, ai-agents]

keywords:
  [
    'preview SQLite databases and archives',
    'view SQLite tables online',
    'read a CSV inside a ZIP file',
  ]

heroImage: /blog/preview-sqlite-databases-and-archives/cover.webp

draft: false
---

**To preview SQLite databases and archives in the Unstoppable Code web app, open Files in a cloud chat and select the file.** You can page through a database table or open a folder inside a ZIP and read a text file without unpacking the archive yourself.

## Short Answer

Suppose you have an orders database and a ZIP containing a sales report. Did a particular order make it into the report?

| What you want to check           | File to open                        | Where to look                           |
| -------------------------------- | ----------------------------------- | --------------------------------------- |
| Which ID belongs to the order?   | `orders.sqlite`                     | The ID column in the orders table       |
| Did the export include the CSV?  | `orders.zip`                        | The list of files in the reports folder |
| Does the CSV contain that order? | `reports/orders.csv` inside the ZIP | The order ID field in the text          |

![An example database for checking a value and a ZIP for checking the exported files](/blog/preview-sqlite-databases-and-archives/export-files.webp)

## How to view a SQLite table

Start with the database. If your cloud chat shows the project files in a panel called **File explorer**, select the file there. The viewer recognizes SQLite files with the extensions `.sqlite`, `.sqlite3`, `.db` and `.db3`.

Choose the table that holds the orders. The preview opens the first table it can read, so check the selected table name before you start looking at values. You might be looking at customers.

Read the column headings. If the table has both an `id` and a `customer_id`, use the one that identifies the order. Two orders from the same customer could have the same `customer_id`.

Each page shows up to 100 rows. Look below the table for the range you're viewing and use **Next** or **Previous** to move between pages. When the viewer can count the rows, you'll also see the total.

If you're checking a note attached to the order, look at the end of the cell. The viewer adds an ellipsis when it cuts off a long text value. A note that appears to stop halfway through a sentence may still be complete in the database.

![Choose a SQLite table and use Previous or Next to browse up to 100 rows per page](/blog/preview-sqlite-databases-and-archives/table-pages.webp)

## How to read a CSV inside a ZIP file

Now select `orders.zip` in Files. Open the folder called `reports` in this example. If you keep a separate folder for each month and every folder contains a file named `orders.csv`, check the month in the folder name before you open the file.

Check **Name** and **Size**. An empty file can have exactly the name you expected. Select the CSV to read its contents as UTF-8 text.

Start at the header. If the database calls the order column `id` and the report calls it `order_id`, find `order_id` in the header and check the field in that position on each line. The same number in the customer field could point you to the wrong order.

Compare by ID even if the first few lines appear to match the database row for row. The preview doesn't request any particular row order, so a row's position tells you little about where to look in the report.

When you're done reading the CSV, use **Back to folder** to see the other files alongside it. From there, **Up one folder** takes you out of `reports`.

![Open reports/orders.csv as text and choose Back to folder to see adjacent files](/blog/preview-sqlite-databases-and-archives/archive-folders.webp)

## How to check a missing or duplicate order

Check how much of the file you're reading. If you see **Showing the first 1MB.** above the text, the order could be farther down in the CSV. You'll need the full file to rule that out.

The preview reads a copy of the database file, and the app that recorded the order may have written the latest changes to a separate file called a write-ahead log. If the order is in that log, the copy you're viewing may be missing it. Check the original app for confirmation.

If the order appears twice, check the report's source files. Matching one order to two rows in a second file can duplicate the amount. The [guide to joining two CSV files](/blog/categories/education/article/how-to-use-ai-for-data-analysis-join-two-csv-files) walks through that case.

## Frequently Asked Questions

**Can I edit a SQLite row in the preview?** No. The database preview is read-only.

**Why do I see a byte count instead of a photo in a database cell?** SQLite can store an image as binary data. The table shows the size of a binary value in bytes. If the export also includes the photo as a PNG in the ZIP, open that file to see the image.

**Why is a table missing from the list?** The viewer lists up to 500 tables by name. It skips SQLite's internal tables. A view defined by a query won't appear as a table either.

**Which archives can I open?** The viewer supports ZIP and TAR archives, including gzip-compressed TAR files ending in .tar.gz or .tgz. It also handles a single gzip-compressed file.

**Can I see images inside a ZIP?** Yes. Select a supported image such as a PNG or JPEG. Encrypted entries can't be previewed.

**Can I see a CSV as a table?** Inside an archive you read the text. On desktop, a separate feature lets you see a CSV an agent saves as a table in its reply.

## Sources

- [SQLite, Database File Format](https://www.sqlite.org/fileformat.html), accessed December 31, 2026.
- [SQLite, Write-Ahead Logging](https://www.sqlite.org/wal.html), accessed December 31, 2026.
- [GNU tar, How to List Archives](https://www.gnu.org/software/tar/manual/html_node/list.html), accessed December 31, 2026.
