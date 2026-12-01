import { join } from 'node:path';

const stores = [
  {
    id: 'worktree-data',
    rootKind: 'chat-root',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
  {
    id: 'chat-storage-v2',
    rootKind: 'chat-root',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
  {
    id: 'chat-storage-manifests',
    rootKind: 'chat-root',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'chats',
    rootKind: 'chat-root',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'chat-journals',
    rootKind: 'chat-root',
    entryKind: 'file',
    extension: '.jsonl',
    restoreCheck: true,
  },
  {
    id: 'chat-archives',
    rootKind: 'chat-root',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'summaries',
    rootKind: 'chat-root',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'cost',
    rootKind: 'chat-root',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
  {
    id: 'attachments',
    rootKind: 'chat-root',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
  {
    id: 'plans',
    rootKind: 'workspace-dir',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'detected-plans',
    rootKind: 'workspace-dir',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'script-runs',
    rootKind: 'workspace-dir',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
  {
    id: 'split-maps',
    rootKind: 'workspace-dir',
    entryKind: 'file',
    extension: '.json',
    restoreCheck: true,
  },
  {
    id: 'chat-plugins',
    rootKind: 'data-root-per-workspace',
    entryKind: 'directory',
    extension: '',
    restoreCheck: true,
  },
] as const;

/** Metadata only; restore order is part of the existing adoption check. */
export const WORKTREE_STORES = Object.freeze(
  stores.map((store) => Object.freeze(store)),
);
export type WorktreeStore = (typeof WORKTREE_STORES)[number];
export type WorktreeStoreId = WorktreeStore['id'];
export type WorktreeChatRootKind = 'workspace' | 'app-managed';

export interface WorktreeStoreRoots {
  readonly 'chat-root': string;
  readonly 'workspace-dir': string;
  readonly 'data-root-per-workspace': string;
  readonly workspaceId: string;
}

const storesById = new Map(WORKTREE_STORES.map((store) => [store.id, store]));
const restoreStores = Object.freeze(
  WORKTREE_STORES.filter((store) => store.restoreCheck),
);

export function resolveWorktreeStoreRoots(options: {
  dataRoot: string;
  workspaceId: string;
  chatRootKind: WorktreeChatRootKind;
}): WorktreeStoreRoots {
  const { dataRoot, workspaceId, chatRootKind } = options;
  const workspaceDir = join(dataRoot, 'workspaces', workspaceId);
  return {
    'chat-root':
      chatRootKind === 'app-managed'
        ? join(dataRoot, 'app-workspaces', workspaceId)
        : workspaceDir,
    'workspace-dir': workspaceDir,
    'data-root-per-workspace': dataRoot,
    workspaceId,
  };
}

export function worktreeStorePath(
  store: WorktreeStore | WorktreeStoreId,
  roots: WorktreeStoreRoots,
  key: string,
): string {
  const definition = typeof store === 'string' ? storesById.get(store) : store;
  if (!definition)
    throw new Error(
      `Unknown worktree store: ${typeof store === 'string' ? store : store.id}`,
    );
  const root = join(roots[definition.rootKind], definition.id);
  return definition.rootKind === 'data-root-per-workspace'
    ? join(root, roots.workspaceId, `${key}${definition.extension}`)
    : join(root, `${key}${definition.extension}`);
}

export function restoreCheckedWorktreeStores(): readonly WorktreeStore[] {
  return restoreStores;
}

/** Recovery siblings retain the complete keyed base name, including its extension. */
export function isKeyedSiblingOf(entry: string, baseName: string): boolean {
  return (
    entry.startsWith(`${baseName}.`) ||
    entry === `.${baseName}` ||
    entry.startsWith(`.${baseName}.`)
  );
}
