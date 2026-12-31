import { dirname } from 'node:path';
import { ChatStorageV2 } from './storage/chat-storage-v2';
import { confinedFsFor } from './storage/confined-fs';

export function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await confinedFsFor(dirname(path)).stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function migrationSettled(
  store: ChatStorageV2,
  filePath: string,
): Promise<boolean> {
  const format = await store.format();
  if (format === 'v1') return false;
  if (format === 'v3' || format === 'v4') return true;
  return !(await exists(filePath));
}

export type StandaloneHistoryOpen =
  | { readonly kind: 'migrated'; readonly store: ChatStorageV2 }
  | { readonly kind: 'unmigrated' }
  | { readonly kind: 'missing' };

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
