import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import {
  getBotMemoryDir,
  getUserMemoryDir,
  getWorkspaceMemoryDir,
} from '../../lib/paths';

export interface ResolvedLocalMemoryScope {
  scope: LocalMemoryScopeRequest;
  dir: string;
  location: 'device-local' | 'account-replica';
  accountId: string | null;
  signedInAccountId: string | null;
}

export type LocalMemoryReplicaScopeRequest = Extract<
  LocalMemoryScopeRequest,
  { scope: 'user' | 'workspace' }
>;

export interface LocalMemoryReplicaLocator {
  signedInAccountId(): string | null;
  replicaDir(accountId: string, scope: LocalMemoryScopeRequest): string | null;
}

let replicaLocator: LocalMemoryReplicaLocator | null = null;

export function setLocalMemoryReplicaLocator(
  locator: LocalMemoryReplicaLocator | null,
): void {
  replicaLocator = locator;
}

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

export function isAccountReplicaScope(
  scope: LocalMemoryReplicaScopeRequest,
): boolean {
  return (
    accountReplicaDir(replicaLocator?.signedInAccountId() ?? null, scope) !==
    null
  );
}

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

export function localMemoryScopeDir(scope: LocalMemoryScopeRequest): string {
  if (scope.scope === 'bot') return deviceLocalMemoryScopeDir(scope);
  return replicaAwareLocalMemoryScopeDir(scope);
}
