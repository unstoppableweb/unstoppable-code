import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../../storage';

/*
 * CAN-6995 (boss ruling 2a-3): core-daemon's project bundle staging area,
 * `<data>/chat-bundle-staging/{stagingId}`, under the daemon data root and
 * outside every workspace. The `chat_bundle_staging` row names the daemon as
 * its only writer, and every write here is admitted under it first. A
 * staging folder goes when its operation fails, when it is installed or
 * discarded, and at daemon start, where {@link sweepBundleStaging} removes
 * the orphans a stopped daemon left.
 */

/** The staging area's folder under the daemon data root. */
export const CHAT_BUNDLE_STAGING_DIRECTORY = 'chat-bundle-staging';

const STAGING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `id` is a staging id the daemon minted. */
export function isBundleStagingId(id: string): boolean {
  return STAGING_ID.test(id);
}

function stagingRoot(dataRoot: string): string {
  return join(dataRoot, CHAT_BUNDLE_STAGING_DIRECTORY);
}

async function isRealFolder(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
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

/** A new, empty staging folder. */
export async function openBundleStaging(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<{ readonly id: string; readonly folder: string }> {
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  if (!(await isRealFolder(dataRoot))) throw unconfined();
  const root = stagingRoot(dataRoot);
  await mkdir(root, { recursive: true });
  if (!(await isRealFolder(root))) throw unconfined();
  const id = randomUUID();
  const folder = join(root, id);
  await mkdir(folder);
  return { id, folder };
}

/** A prepared staging folder, or null when it is not there. */
export async function bundleStagingFolder(
  dataRoot: string,
  id: string,
): Promise<string | null> {
  if (!isBundleStagingId(id)) return null;
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root))) return null;
  const folder = join(root, id);
  return (await isRealFolder(folder)) ? folder : null;
}

/** Removes one staging folder; a missing one is already gone. */
export async function removeBundleStaging(
  dataRoot: string,
  id: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<void> {
  if (!isBundleStagingId(id)) return;
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root))) return;
  await rm(join(root, id), { recursive: true, force: true });
}

/**
 * Removes every folder in the staging area (a stopped daemon's orphans);
 * the number removed. A link in the area's place is never followed.
 */
export async function sweepBundleStaging(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): Promise<number> {
  const root = stagingRoot(dataRoot);
  if (!(await isRealFolder(root))) return 0;
  const entries = await readdir(root);
  if (entries.length === 0) return 0;
  assertStorageWriteAllowed('chat_bundle_staging', 'daemon', ownership);
  for (const entry of entries)
    await rm(join(root, entry), { recursive: true, force: true });
  return entries.length;
}
