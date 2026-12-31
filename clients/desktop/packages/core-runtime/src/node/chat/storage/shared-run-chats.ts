import { join } from 'node:path';
import { ChatStorageV2 } from './chat-storage-v2';
import { chatStorageScopeIds } from './chat-storage-discovery';
import { confinedFsAt } from './confined-fs';
import { isRecord } from '../../type-guards';

const absentAsNull = (error: unknown): null => {
  if (isRecord(error) && error.code === 'ENOENT') return null;
  throw error;
};

export async function rootMayHoldSharedRun(root: string): Promise<boolean> {
  const files = confinedFsAt(root);
  const scopeIds = await chatStorageScopeIds(root);
  for (const folder of ['chats', 'chat-archives', 'chat-journals'])
    for (const name of (await files
      .readdir(join(root, folder))
      .catch(absentAsNull)) ?? []) {
      const older = /^(.+)\.(?:json(?:\.bak)?|jsonl)$/.exec(name)?.[1];
      if (older !== undefined && !scopeIds.includes(older)) return true;
    }
  for (const scopeId of scopeIds) {
    const { live, archive } = await new ChatStorageV2(root, scopeId).indexes();
    const archived = archive.archived.map(({ tab }) => tab);
    if ([...live.tabs, ...archived].some((tab) => tab.sharedRun)) return true;
  }
  return false;
}
