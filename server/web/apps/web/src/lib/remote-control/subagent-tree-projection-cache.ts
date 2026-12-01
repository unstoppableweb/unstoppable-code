import type { RemoteControlChatMessageView } from '@/components/remote-control/remote-control-types';
import type { RemoteControlSubagentTreeData } from '@/components/remote-control/subagents/remote-control-subagent-types';
import type { RemoteControlSubagentTaskRows } from './subagent-tree-projection';

/** The worktree chat a cached subagent tree projection belongs to. */
export interface RemoteControlSubagentTreeCacheKey {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

interface TreeProjectionCacheEntry {
  readonly title: string;
  readonly messages: readonly RemoteControlChatMessageView[];
  readonly taskRows: RemoteControlSubagentTaskRows | undefined;
  readonly treeData: RemoteControlSubagentTreeData | null;
}

const TREE_PROJECTION_CACHE_LIMIT = 100;
const treeProjectionCache = new Map<string, TreeProjectionCacheEntry>();

function cacheKey(key: RemoteControlSubagentTreeCacheKey): string {
  return JSON.stringify([
    key.workspaceLocalId,
    key.worktreeLocalId,
    key.chatId,
  ]);
}

function sameMessageList(
  left: readonly RemoteControlChatMessageView[],
  right: readonly RemoteControlChatMessageView[],
): boolean {
  return (
    left.length === right.length &&
    left.every((message, index) => message === right[index])
  );
}

/**
 * Reuses one root chat's subagent tree projection while its title, loaded
 * messages and task rows are unchanged, so shell updates for other chats skip the rebuild.
 * Bounded to the most recently used chats.
 */
export function cachedRemoteControlSubagentTree(
  key: RemoteControlSubagentTreeCacheKey,
  title: string,
  messages: readonly RemoteControlChatMessageView[],
  project: () => RemoteControlSubagentTreeData | null,
  taskRows?: RemoteControlSubagentTaskRows,
): RemoteControlSubagentTreeData | null {
  const entryKey = cacheKey(key);
  const cached = treeProjectionCache.get(entryKey);
  if (
    cached &&
    cached.title === title &&
    cached.taskRows === taskRows &&
    sameMessageList(cached.messages, messages)
  ) {
    treeProjectionCache.delete(entryKey);
    treeProjectionCache.set(entryKey, cached);
    return cached.treeData;
  }

  const treeData = project();
  treeProjectionCache.delete(entryKey);
  treeProjectionCache.set(entryKey, { title, messages, taskRows, treeData });
  while (treeProjectionCache.size > TREE_PROJECTION_CACHE_LIMIT) {
    const oldestKey = treeProjectionCache.keys().next().value;
    if (oldestKey === undefined) break;
    treeProjectionCache.delete(oldestKey);
  }
  return treeData;
}
