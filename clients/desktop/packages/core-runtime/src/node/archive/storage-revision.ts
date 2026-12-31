import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';

/** Bind a prepared archive operation to this directory and the exact manifest
 * image seen before cleanup. Neither host paths nor manifest data go on wire. */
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
