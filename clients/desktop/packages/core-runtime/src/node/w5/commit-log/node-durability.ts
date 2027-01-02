import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { W5DurabilityPort } from './apply';

export interface NodeW5DurabilityOptions {
  readonly flushDirectory?: (directoryPath: string) => Promise<unknown>;
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const RETRIED_RENAME_CODES: readonly string[] = ['EPERM', 'EACCES', 'EBUSY'];

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code: unknown =
        error !== null && typeof error === 'object'
          ? Reflect.get(error, 'code')
          : undefined;
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      if (wait === undefined || !RETRIED_RENAME_CODES.includes(String(code)))
        throw error;
      await delay(wait);
    }
  }
}

export function createNodeW5Durability(
  os: NodeJS.Platform | null,
  options: NodeW5DurabilityOptions = {},
): W5DurabilityPort {
  const { flushDirectory } = options;
  async function syncDirectory(directoryPath: string): Promise<void> {
    if (flushDirectory !== undefined) {
      await flushDirectory(directoryPath);
      return;
    }
    if (os === 'win32') return;
    const handle = await open(directoryPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  async function writeFileDurably(
    path: string,
    contents: string,
  ): Promise<void> {
    const tempPath = join(
      dirname(path),
      `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      const handle = await open(tempPath, 'wx');
      try {
        await handle.writeFile(contents, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(tempPath, path);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    await syncDirectory(dirname(path));
  }
  return { syncDirectory, writeFileDurably };
}
