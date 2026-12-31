import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { CanopyQueryHandlerMap } from '@canopy/protocol/canopy-core';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';

interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly authorityId?: string;
  readonly targetId?: string;
}
type SnapshotQuery =
  CanopyQueryHandlerMap<CanopyHandlerContext>['core.chat.queue.snapshot.get'];
type SnapshotParams = Parameters<SnapshotQuery>[0];
type SnapshotResult = Awaited<ReturnType<SnapshotQuery>>;

function refuseExternalChatSelector(scope: ChatScope): void {
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority or target is unavailable.',
      retry: { kind: 'never' },
    });
}

export function daemonChatReadScope<Scope extends ChatScope>(
  scope: Scope,
): {
  readonly daemonScope: Omit<Scope, 'authorityId'>;
  readonly answer: <T>(result: T) => T;
} {
  refuseExternalChatSelector(scope);
  const { authorityId: _localAuthority, ...localScope } = scope;
  void _localAuthority;
  const daemonScope = canonicalDaemonRoutedChatScope(localScope);
  return {
    daemonScope,
    answer: (result) =>
      daemonScope === localScope
        ? result
        : answerUnderCallerScope(result, daemonScope, scope),
  };
}

function answerUnderCallerScope<T>(
  result: T,
  daemonScope: { workspaceId: string; worktreeId: string },
  scope: { workspaceId: string; worktreeId: string },
): T {
  const relabel = <V>(value: V): V => {
    if (typeof value !== 'object' || value === null) return value;
    const named = value as { workspaceId?: unknown; worktreeId?: unknown };
    return named.workspaceId === daemonScope.workspaceId &&
      named.worktreeId === daemonScope.worktreeId
      ? {
          ...value,
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
        }
      : value;
  };
  const answered = relabel(result);
  if (typeof answered !== 'object' || answered === null) return answered;
  const { items } = answered as { items?: unknown };
  return Array.isArray(items)
    ? { ...answered, items: items.map(relabel) }
    : answered;
}

export function daemonChatQueueSnapshotScope(params: SnapshotParams): {
  readonly sent: SnapshotParams;
  readonly answer: (result: SnapshotResult) => SnapshotResult;
} {
  const { scope } = params;
  const daemonScope = canonicalDaemonRoutedChatScope(scope);
  if (daemonScope === scope)
    return { sent: params, answer: (result) => result };
  return {
    sent: { ...params, scope: daemonScope },
    answer: (result) => ({
      ...result,
      snapshots: result.snapshots.map((snapshot) =>
        snapshot.projectId === daemonScope.workspaceId &&
        snapshot.worktreeId === daemonScope.worktreeId
          ? {
              ...snapshot,
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
            }
          : snapshot,
      ),
    }),
  };
}
