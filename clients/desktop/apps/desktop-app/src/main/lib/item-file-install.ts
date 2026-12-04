import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from './atomic-file';

/** A file as installed: what a later check compares to tell it is unchanged. */
export interface InstalledItemFile {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/**
 * Installs `data` at `target`: a complete, synced sibling is renamed over it,
 * then the folder is flushed. The sibling's name stays short so an item name
 * near the limit still fits. A replaced file keeps its mode and, where the
 * user may set them, its owner and group; when its group can't be kept, it
 * loses its group access. ACLs and extended attributes are not carried over.
 * A new file is private to the user, or gets the mode a plain write would
 * (`'default'`, a user's own Cowork folder, CAN-4735). Whether a user may edit
 * a file is the item store's check, not this one's. `onLanded` runs as soon
 * as the file is in place, before the flush that can still fail, with the
 * installed file's identity, size and modification time. `beforeRename`
 * runs after the sibling is synced and before every rename attempt, with the
 * target as it was when the install began (null if missing); if it throws,
 * nothing is installed and the sibling is removed.
 */
export async function installItemFile(
  target: string,
  data: string,
  newFile: 'private' | 'default' = 'private',
  onLanded?: (installed: InstalledItemFile) => void,
  beforeRename?: (replaced: Stats | null) => Promise<void>,
): Promise<void> {
  const temp = join(dirname(target), `.${randomUUID()}.write-tmp`);
  // The rename replaces the target's inode, so a replaced file's mode and
  // ownership are set on the sibling explicitly.
  const replaced = await stat(target).catch(() => null);
  const isPrivate = replaced !== null || newFile === 'private';
  try {
    // One handle from the exclusive create to the sync, so nothing swapped in
    // at the temp's path is written, chmodded or synced. It stays private
    // until its owner and group are set.
    const handle = await open(temp, 'wx', isPrivate ? 0o600 : 0o666);
    let installed: Stats;
    try {
      await writeFile(handle, data, 'utf8');
      // Best effort: a user may give their file a group they belong to, and
      // nothing more (EPERM otherwise).
      if (replaced !== null)
        await handle.chown(replaced.uid, replaced.gid).catch(() => undefined);
      installed = await handle.stat();
      if (replaced !== null)
        await handle.chmod(
          replaced.mode & (installed.gid === replaced.gid ? 0o777 : 0o707),
        );
      else if (isPrivate) await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeRename?.(replaced);
    await renameWithRetry(
      temp,
      target,
      beforeRename && {
        beforeRetry: (): Promise<void> => beforeRename(replaced),
      },
    );
    onLanded?.({
      dev: installed.dev,
      ino: installed.ino,
      size: installed.size,
      mtimeMs: installed.mtimeMs,
    });
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
  await flushDirectory(dirname(target));
}
