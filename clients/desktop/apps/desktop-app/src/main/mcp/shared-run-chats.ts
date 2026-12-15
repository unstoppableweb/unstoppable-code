import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { chatStorageScopeIds } from '../lib/chat-storage-discovery';
import { getWorkspaceChatHistoryRootDir, getWorkspaceDir } from '../lib/paths';
import { isRecord } from '../lib/type-guards';

const absentAsNull = (error: unknown): null => {
  if (isRecord(error) && error.code === 'ENOENT') return null;
  throw error;
};

/**
 * Whether a chat stored under `root` is shared as a run, open or archived. A
 * chat file from before current chat storage counts as one until it is moved
 * there, as opening its scope does. Nothing is moved to find out.
 */
async function rootMayHoldSharedRun(root: string): Promise<boolean> {
  const scopeIds = await chatStorageScopeIds(root);
  for (const folder of ['chats', 'chat-archives', 'chat-journals'])
    for (const name of (await readdir(join(root, folder)).catch(
      absentAsNull,
    )) ?? []) {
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

/**
 * Whether a chat of the project may be shared as a run from this computer
 * (CAN-7661). Shared runs are published again as they go on, so what a turn
 * reads through an "All projects" account could reach the people they are
 * shared with. A project that can't be read counts as one.
 */
export async function projectMayHoldSharedRun(
  projectId: string,
): Promise<boolean> {
  try {
    if (await rootMayHoldSharedRun(getWorkspaceDir(projectId))) return true;
    // A Chat project's older archives, each a root of its own. Resuming one
    // keeps its share.
    const history = getWorkspaceChatHistoryRootDir(projectId);
    const archives = await readdir(history, { withFileTypes: true }).catch(
      absentAsNull,
    );
    for (const archive of archives ?? []) {
      if (!archive.isDirectory()) continue;
      const root = join(history, archive.name);
      const older = await stat(join(root, 'conversation.json')).catch(
        absentAsNull,
      );
      if (
        (older && (await chatStorageScopeIds(root)).length === 0) ||
        (await rootMayHoldSharedRun(root))
      )
        return true;
    }
    return false;
  } catch {
    return true;
  }
}
