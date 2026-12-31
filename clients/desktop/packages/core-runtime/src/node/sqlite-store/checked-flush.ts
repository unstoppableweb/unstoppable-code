import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import {
  type CheckedFolder,
  folderNotTrusted,
  isSameCheckedFolder,
  matchesCheckedFolderStats,
} from './store-root';

/**
 * Opens the checked folder, not a configured alias, for the host's flush port.
 * The port owns sync and close, and must report failure from either.
 */
export async function openCheckedFolderForFlush(
  folder: CheckedFolder,
  flags: 'r' | 'r+',
): Promise<FileHandle> {
  if (
    flags !== 'r' ||
    !constants.O_DIRECTORY ||
    !constants.O_NOFOLLOW ||
    !(await isSameCheckedFolder(folder))
  ) {
    throw folderNotTrusted();
  }
  const handle = await open(
    folder.path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const held = await handle.stat({ bigint: true });
    if (
      !matchesCheckedFolderStats(folder, held) ||
      !(await isSameCheckedFolder(folder))
    ) {
      throw folderNotTrusted();
    }
    return handle;
  } catch (error) {
    await handle.close().catch((): undefined => undefined);
    throw error;
  }
}
