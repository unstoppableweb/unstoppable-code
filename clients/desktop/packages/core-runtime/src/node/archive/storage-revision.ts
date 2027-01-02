import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';

export function archiveStorageRevision(
  directory: Stats,
  manifest: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([directory.dev, directory.ino, directory.birthtimeMs]),
    )
    .update(manifest)
    .digest('hex');
}
