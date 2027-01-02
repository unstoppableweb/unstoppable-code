import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';

export async function createFileDurably(
  filePath: string,
  content: string,
): Promise<void> {
  await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
  const handle = await open(filePath, constants.O_WRONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await flushDirectory(dirname(filePath));
}
