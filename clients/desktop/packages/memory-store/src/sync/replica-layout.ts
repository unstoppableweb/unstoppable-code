import { join } from 'node:path';
import {
  MEMORY_REPLICA_ACCOUNT_FILENAME,
  MEMORY_REPLICA_PROJECTS_DIRNAME,
  MEMORY_SYNC_OUTBOX_FILENAME,
  MEMORY_SYNC_PRIVATE_DIRNAME,
  MEMORY_SYNC_STATE_FILENAME,
  memoryReplicaPathSegments,
  type MemoryScopeRef,
} from '@canopy/protocol/memory-sync';

export function memoryScopeKey(scope: MemoryScopeRef): string {
  return scope.kind === 'user' ? 'user' : `project:${scope.projectId}`;
}

export function memoryReplicaAccountDir(
  replicasRoot: string,
  accountId: string,
): string {
  return join(replicasRoot, accountId);
}

export function memoryReplicaScopeDir(
  replicasRoot: string,
  accountId: string,
  scope: MemoryScopeRef,
): string {
  const [, ...segments] = memoryReplicaPathSegments(accountId, scope);
  return join(replicasRoot, ...segments);
}

export function memoryReplicaProjectsDir(
  replicasRoot: string,
  accountId: string,
): string {
  return join(replicasRoot, accountId, MEMORY_REPLICA_PROJECTS_DIRNAME);
}

export function memoryReplicaAccountFile(accountDir: string): string {
  return join(accountDir, MEMORY_REPLICA_ACCOUNT_FILENAME);
}

export function memorySyncStateFile(scopeDir: string): string {
  return join(scopeDir, MEMORY_SYNC_STATE_FILENAME);
}

export function memorySyncOutboxFile(scopeDir: string): string {
  return join(scopeDir, MEMORY_SYNC_OUTBOX_FILENAME);
}

export type MemorySyncPrivateFolder =
  | 'base'
  | 'theirs'
  | 'conflicts'
  | 'displaced';

export function memorySyncPrivateDir(
  scopeDir: string,
  folder: MemorySyncPrivateFolder,
): string {
  return join(scopeDir, MEMORY_SYNC_PRIVATE_DIRNAME, folder);
}
