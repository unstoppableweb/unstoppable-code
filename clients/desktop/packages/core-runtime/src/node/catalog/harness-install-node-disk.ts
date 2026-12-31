import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  createHarnessInstallDisk,
  type HarnessInstallLockPlatform,
  type HarnessInstallStoreDisk,
} from './harness-install-record-store';

export interface HarnessInstallDiskPlatform extends HarnessInstallLockPlatform {
  flushDirectory(directory: string): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (
        attempt >= RENAME_ATTEMPTS ||
        typeof code !== 'string' ||
        !RENAME_RETRY_CODES.has(code)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

export function createHarnessInstallNodeDisk(
  platform: HarnessInstallDiskPlatform,
): HarnessInstallStoreDisk {
  return createHarnessInstallDisk({
    ensurePrivateLockDirectory: (directory) =>
      platform.ensurePrivateLockDirectory(directory),
    withOwnerLockFile: (lockPath, operation, options) =>
      platform.withOwnerLockFile(lockPath, operation, options),
    writeText: async (path, text) => {
      const directory = dirname(path);
      const temporary = join(
        directory,
        `.${basename(path)}-${randomUUID()}.tmp`,
      );
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await renameWithRetry(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      await platform.flushDirectory(directory);
    },
  });
}
