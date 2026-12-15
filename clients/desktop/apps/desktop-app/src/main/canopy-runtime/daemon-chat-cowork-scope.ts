import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { CanopyQueryHandlerMap } from '@canopy/protocol/canopy-core';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';

/**
 * CAN-9909 8a-H SC-2: the scope a daemon chat route sends and answers under.
 * A legacy standalone-chat scope is sent as its cowork workspace's `home`
 * scope (the daemon refuses the raw alias), and an answer naming that scope
 * answers under the caller's own. The route files keep every daemon call.
 */

interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}
type SnapshotQuery =
  CanopyQueryHandlerMap<CanopyHandlerContext>['core.chat.queue.snapshot.get'];
type SnapshotParams = Parameters<SnapshotQuery>[0];
type SnapshotResult = Awaited<ReturnType<SnapshotQuery>>;

/**
 * A routed chat read's daemon scope, and its answer under the caller's
 * `scope`; the answer is the daemon's own when the scope is canonical.
 */
export function daemonChatReadScope<Scope extends ChatScope>(
  localScope: Scope,
  scope: ChatScope,
): { readonly daemonScope: Scope; readonly answer: <T>(result: T) => T } {
  const daemonScope = canonicalDaemonRoutedChatScope(localScope);
  return {
    daemonScope,
    answer: (result) =>
      daemonScope === localScope
        ? result
        : answerUnderCallerScope(result, daemonScope, scope),
  };
}

/**
 * A result that names the daemon's canonical scope, under the caller's: the
 * result itself, and each `items` row of a list (its cursor kept). A row of
 * another scope keeps the scope the daemon sent.
 */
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

/**
 * A queue snapshot read's daemon scope: a legacy standalone-chat scope is sent
 * as its cowork workspace's `home` scope, and the rows of that scope answer
 * under the caller's own.
 */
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
