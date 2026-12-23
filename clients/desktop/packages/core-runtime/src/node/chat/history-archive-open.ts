import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ChatStorageV2 } from './storage/chat-storage-v2';

/*
 * CAN-6995 (boss ruling 2b, option B): a legacy standalone archive
 * (`chat-history/{chatId}`), opened without a write. Electron main reads an
 * archive core-daemon has migrated through this, and asks the daemon to
 * migrate one that is not; only history-archive-migration.ts migrates.
 */

/** Whether `error` is a missing-file error. */
export function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

/**
 * Whether `store`'s migration has finished, so opening it writes nothing: a
 * manifest selects version 2 or later and the legacy snapshot is gone (the
 * migration removes it once version 2 validates; a snapshot left beside a
 * manifest means that cleanup, a write, is still owed).
 */
async function migrationSettled(
  store: ChatStorageV2,
  filePath: string,
): Promise<boolean> {
  const format = await store.format();
  if (format === 'v1') return false;
  if (format === 'v3' || format === 'v4') return true;
  return !(await exists(filePath));
}

/** What a read-only open of a standalone archive found. */
export type StandaloneHistoryOpen =
  | { readonly kind: 'migrated'; readonly store: ChatStorageV2 }
  | { readonly kind: 'unmigrated' }
  | { readonly kind: 'missing' };

/**
 * The archive's store, read-only: no migration and no write. `unmigrated`
 * when a legacy snapshot (or an unfinished migration) is there: the caller
 * asks the migrating host, never migrates itself.
 */
export async function openMigratedStandaloneHistory(
  chatId: string,
  filePath: string,
): Promise<StandaloneHistoryOpen> {
  const store = new ChatStorageV2(dirname(filePath), chatId, [filePath]);
  if (await migrationSettled(store, filePath))
    return { kind: 'migrated', store };
  if ((await store.format()) === 'v1' && !(await exists(filePath)))
    return { kind: 'missing' };
  return { kind: 'unmigrated' };
}
