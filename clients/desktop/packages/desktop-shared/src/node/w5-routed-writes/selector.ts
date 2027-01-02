import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type GuardedStorageNamespace,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

export const W5_RECORD_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
] as const satisfies readonly GuardedStorageNamespace[];

export type W5WritePath = 'routed' | 'legacy';

export function selectW5WritePath(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): W5WritePath {
  return W5_RECORD_NAMESPACES.every(
    (namespace) => evaluateStorageWrite(namespace, 'daemon', rows).allowed,
  )
    ? 'routed'
    : 'legacy';
}
