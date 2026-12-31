import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../../storage';
import {
  confinedFsAt,
  DerivedChatStorageConfinementTransientError,
  type ConfinedFs,
} from './confined-fs';

export const CHAT_BUNDLE_STAGING_DIRECTORY = 'chat-bundle-staging';

const STAGING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isBundleStagingId(id: string): boolean {
  return STAGING_ID.test(id);
}

function stagingRoot(dataRoot: string): string {
  return join(dataRoot, CHAT_BUNDLE_STAGING_DIRECTORY);
}

async function isRealFolder(
  path: string,
  files: Pick<ConfinedFs, 'lstat'>,
): Promise<boolean> {
  try {
    const info = await files.lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (error instanceof DerivedChatStorageConfinementTransientError)
      throw error;
    return false;
  }
}

function unconfined(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'The staging location is not confined to the data root.',
    details: { reason: 'staging_unconfined' },
    retry: { kind: 'never' },
  });
}

export async function openBundleStaging(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<{ readonly id: string; readonly folder: string }> {
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  if (!(await isRealFolder(dataRoot, { lstat }))) throw unconfined();
  const files = confinedFsAt(dataRoot);
  const root = stagingRoot(dataRoot);
  await files.mkdir(root, { recursive: true });
  if (!(await isRealFolder(root, files))) throw unconfined();
  const id = randomUUID();
  const folder = join(root, id);
  await files.mkdir(folder);
  return { id, folder };
}

export async function bundleStagingFolder(
  dataRoot: string,
  id: string,
): Promise<string | null> {
  if (!isBundleStagingId(id)) return null;
  const files = confinedFsAt(dataRoot);
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root, files))) return null;
  const folder = join(root, id);
  return (await isRealFolder(folder, files)) ? folder : null;
}

export async function removeBundleStaging(
  dataRoot: string,
  id: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<void> {
  if (!isBundleStagingId(id)) return;
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  const files = confinedFsAt(dataRoot);
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root, files))) return;
  await files.rm(join(root, id), { recursive: true, force: true });
}

export async function sweepBundleStaging(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<number> {
  const files = confinedFsAt(dataRoot);
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root, files))) return 0;
  const entries = await files.readdir(root);
  if (entries.length === 0) return 0;
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  for (const entry of entries)
    await files.rm(join(root, entry), { recursive: true, force: true });
  return entries.length;
}
