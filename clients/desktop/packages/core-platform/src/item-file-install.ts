import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { flushDirectory } from './directory-flush';
import { renameWithRetry } from './rename-with-retry';

export interface InstalledItemFile {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export async function installItemFile(
  target: string,
  data: string,
  newFile: 'private' | 'default' = 'private',
  onLanded?: (installed: InstalledItemFile) => void,
  beforeRename?: (replaced: Stats | null) => Promise<void>,
): Promise<void> {
  const temp = join(dirname(target), `.${randomUUID()}.write-tmp`);
  const replaced = await stat(target).catch(() => null);
  const isPrivate = replaced !== null || newFile === 'private';
  try {
    const handle = await open(temp, 'wx', isPrivate ? 0o600 : 0o666);
    let installed: Stats;
    try {
      await writeFile(handle, data, 'utf8');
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
