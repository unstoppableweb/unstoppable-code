import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import {
  getBotMemoryDir,
  getUserMemoryDir,
  getWorkspaceMemoryDir,
} from '../../lib/paths';

/**
 * Where a memory scope's files live, as the cloud memory sync design's
 * resolver (docs/planning/2026-10-27-cloud-memory-sync/README.md §16.4)
 * decides it: the signed-in account's replica of the scope when this device
 * holds one, otherwise the device-local folder.
 */
export interface ResolvedLocalMemoryScope {
  scope: LocalMemoryScopeRequest;
  dir: string;
  location: 'device-local' | 'account-replica';
  /** The account whose replica holds the scope; null for a device-local one. */
  accountId: string | null;
  /**
   * The signed-in account the scope was resolved for, also when it has no
   * replica of the scope yet; null when signed out, a guest, or sync is off.
   */
  signedInAccountId: string | null;
}

/** Scopes that the account memory sync engine can own. */
export type LocalMemoryReplicaScopeRequest = Extract<
  LocalMemoryScopeRequest,
  { scope: 'user' | 'workspace' }
>;

/**
 * The account replicas this device holds. The sync engine (CAN-5185)
 * installs one; until then no replica exists and nothing asks for the
 * account.
 */
export interface LocalMemoryReplicaLocator {
  /** The signed-in account's ID; null when signed out or a guest. */
  signedInAccountId(): string | null;
  /**
   * The account's replica folder for the scope when one exists, whatever
   * its sync state (syncing, paused, device-only or deleted in the cloud).
   */
  replicaDir(accountId: string, scope: LocalMemoryScopeRequest): string | null;
}

let replicaLocator: LocalMemoryReplicaLocator | null = null;

/** Installs (or, with null, removes) the replica locator. */
export function setLocalMemoryReplicaLocator(
  locator: LocalMemoryReplicaLocator | null,
): void {
  replicaLocator = locator;
}

/**
 * The scope's device-local folder, whether or not a replica holds the scope:
 * the first enable of a scope reads it (design §16.4, §17).
 */
export function deviceLocalMemoryScopeDir(
  scope: LocalMemoryScopeRequest,
): string {
  switch (scope.scope) {
    case 'user':
      return getUserMemoryDir();
    case 'workspace':
      return getWorkspaceMemoryDir(scope.workspaceId);
    case 'bot':
      return getBotMemoryDir(scope.botId);
  }
}

function accountReplicaDir(
  accountId: string | null,
  scope: LocalMemoryReplicaScopeRequest,
): string | null {
  if (accountId === null) return null;
  return replicaLocator?.replicaDir(accountId, scope) || null;
}

/**
 * Whether the signed-in account's replica holds the scope, so its memory is
 * not this device's own folder (CAN-9905). Resolves no folder.
 */
export function isAccountReplicaScope(
  scope: LocalMemoryReplicaScopeRequest,
): boolean {
  return (
    accountReplicaDir(replicaLocator?.signedInAccountId() ?? null, scope) !==
    null
  );
}

/** The account-aware folder for user or workspace memory. */
export function replicaAwareLocalMemoryScopeDir(
  scope: LocalMemoryReplicaScopeRequest,
): string {
  const accountId = replicaLocator?.signedInAccountId() ?? null;
  const replicaDir = accountReplicaDir(accountId, scope);
  if (replicaDir !== null) return replicaDir;
  return scope.scope === 'workspace'
    ? getWorkspaceMemoryDir(scope.workspaceId)
    : getUserMemoryDir();
}

/**
 * The one mapping from a scope to its folder: every local memory reader and
 * writer resolves its scope here. Synchronous and free of I/O, so the turn
 * path pays nothing for it.
 */
export function resolveLocalMemoryScope(
  scope: LocalMemoryScopeRequest,
): ResolvedLocalMemoryScope {
  const signedInAccountId = replicaLocator?.signedInAccountId() ?? null;
  if (scope.scope === 'bot') {
    return {
      scope,
      dir: deviceLocalMemoryScopeDir(scope),
      location: 'device-local',
      accountId: null,
      signedInAccountId,
    };
  }
  const replicaDir = accountReplicaDir(signedInAccountId, scope);
  return replicaDir !== null
    ? {
        scope,
        dir: replicaDir,
        location: 'account-replica',
        accountId: signedInAccountId,
        signedInAccountId,
      }
    : {
        scope,
        dir:
          scope.scope === 'workspace'
            ? getWorkspaceMemoryDir(scope.workspaceId)
            : getUserMemoryDir(),
        location: 'device-local',
        accountId: null,
        signedInAccountId,
      };
}

/** The folder {@link resolveLocalMemoryScope} picks for the scope. */
export function localMemoryScopeDir(scope: LocalMemoryScopeRequest): string {
  if (scope.scope === 'bot') return deviceLocalMemoryScopeDir(scope);
  return replicaAwareLocalMemoryScopeDir(scope);
}
