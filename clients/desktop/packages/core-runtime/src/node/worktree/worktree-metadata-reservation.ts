import { lstat, mkdir, rmdir } from 'node:fs/promises';
import { KeyedAsyncLock } from '../keyed-async-lock';
import { isErrnoException } from '../type-guards';

export interface WorktreeMetadataIdentity {
  dev: number;
  ino: number;
}

const metadataReservationLocks = new KeyedAsyncLock();

export async function ensureWorktreeMetadataDirectory(
  metadataDir: string,
): Promise<void> {
  await metadataReservationLocks.run(metadataDir, async () => {
    await mkdir(metadataDir, { recursive: true });
  });
}

export async function claimWorktreeMetadataDirectory(
  metadataDir: string,
  onReserved?: () => void,
  captureIdentity = false,
): Promise<WorktreeMetadataIdentity | undefined> {
  return metadataReservationLocks.run(metadataDir, async () => {
    try {
      await mkdir(metadataDir, { recursive: false });
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') {
        const absent = await lstat(metadataDir).then(
          () => false,
          (probeError: unknown) =>
            isErrnoException(probeError) && probeError.code === 'ENOENT',
        );
        if (!absent) {
          try {
            onReserved?.();
          } catch {}
        }
      }
      throw error;
    }
    onReserved?.();
    return captureIdentity
      ? lstat(metadataDir).catch(() => undefined)
      : undefined;
  });
}

export async function removeEmptyWorktreeMetadataDirectory(
  metadataDir: string,
  identity: WorktreeMetadataIdentity | undefined,
): Promise<void> {
  await metadataReservationLocks.run(metadataDir, async () => {
    const current = await lstat(metadataDir).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!current) return;
    if (
      !identity ||
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino
    )
      throw new Error('Worktree metadata reservation identity changed');
    await rmdir(metadataDir).catch((error: unknown) => {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    });
  });
}
