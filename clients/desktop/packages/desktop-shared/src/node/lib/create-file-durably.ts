import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';

/**
 * Creates a new file exclusively (EEXIST when one is there), syncs it, then
 * flushes its folder.
 */
export async function createFileDurably(
  filePath: string,
  content: string,
): Promise<void> {
  await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
  // shortcut: syncs through a second, write-only handle on the path, safe
  // while the folder is unpublished; upgrade if a create ever writes a live
  // folder.
  const handle = await open(filePath, constants.O_WRONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await flushDirectory(dirname(filePath));
}
