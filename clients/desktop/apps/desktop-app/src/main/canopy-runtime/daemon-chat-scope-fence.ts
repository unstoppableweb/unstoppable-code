import { randomUUID } from 'node:crypto';
import { CORE_CHAT_SCOPE_FENCE_TTL_MS } from '@canopy/protocol/canopy-core';
import {
  isSavedWorktreeReference,
  worktreeIdForSavedReference,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  ChatScopeFenceHold,
  ScopeKey,
  ScopeOperation,
  ScopeParams,
  ScopeResult,
} from './daemon-chat-scope-route-helpers';

/*
 * CAN-9199: the hold on a routed chat scope fence over one route's
 * `sendScope`, kept apart from the route so the route stays a thin forwarder.
 * The route hands in its owner policy and capture check, so this module
 * imports no main module that writes daemon-owned storage.
 */

/** A routed fence's lifetime: the protocol's cap, as a fence is never extended. */
export const DAEMON_CHAT_SCOPE_ROUTE_TTL_MS = CORE_CHAT_SCOPE_FENCE_TTL_MS.max;

/** How often a kept-alive fence is renewed: a third of its lifetime. */
export const DAEMON_CHAT_SCOPE_FENCE_RENEW_MS = Math.floor(
  DAEMON_CHAT_SCOPE_ROUTE_TTL_MS / 3,
);

/** One route's typed send of a `core.chat.scope.*` operation. */
export type ChatScopeSend = <Name extends ScopeOperation>(
  operation: Name,
  params: ScopeParams<Name>,
) => Promise<ScopeResult<Name>>;

export const scopeMeta = (): { idempotencyKey: string } => ({
  idempotencyKey: randomUUID(),
});

export interface ChatScopeFenceOps {
  readonly holdFence: (
    scope: ScopeKey,
    fenceId: string,
    keepAlive: boolean,
  ) => ChatScopeFenceHold & { stop(): void };
}

/** What the hold needs from the route: its owner policy and capture check. */
export interface ChatScopeFenceDeps {
  readonly servedScope: (scope: ScopeKey) => ScopeKey;
  readonly writesUnserved: () => Error;
  readonly assertCaptureLocation: (
    result: ScopeResult<'core.chat.scope.capture'>,
    projectId: string,
    containerId: string,
  ) => void;
}

export function createChatScopeFenceOps(
  sendScope: ChatScopeSend,
  {
    servedScope: daemonServedChatScope,
    writesUnserved: chatScopeWritesUnservedError,
    assertCaptureLocation: assertArchivedContainerCaptureLocation,
  }: ChatScopeFenceDeps,
): ChatScopeFenceOps {
  /**
   * CAN-9908 fix round 1 (S-I2): the hold on `fenceId`. A flush inside the
   * fence both renews it on the daemon and proves it is still held;
   * concurrent checks share one flush.
   */
  const holdFence: ChatScopeFenceOps['holdFence'] = (
    scope,
    fenceId,
    keepAlive,
  ) => {
    let lost: { readonly error: unknown } | undefined;
    let pending: Promise<void> | undefined;
    // Once the operation settled, the fence is the caller's complete or
    // abort to end: work the operation left running checks nothing more.
    let stopped = false;
    const renew = (): Promise<void> =>
      (pending ??= sendScope('core.chat.scope.flush', {
        scope: daemonServedChatScope(scope),
        fenceId,
      })
        .then(
          () => undefined,
          (error: unknown) => {
            lost ??= { error };
          },
        )
        .finally(() => {
          pending = undefined;
        }));
    const timer = keepAlive
      ? setInterval(() => {
          void renew();
        }, DAEMON_CHAT_SCOPE_FENCE_RENEW_MS)
      : undefined;
    timer?.unref?.();
    return {
      async assertHeld() {
        if (stopped) return;
        if (!lost) await renew();
        if (lost) throw lost.error;
      },
      // CAN-9912 L6: only this fence's own scope, while the fence is held.
      // A resumed worktree archive keeps the container ID it began under,
      // the row's old name from before UUID IDs (worktree-service.ts
      // archiveContainerIdForRow): a saved reference of this worktree.
      captureArchivedContainer: async (projectId, containerId, key) => {
        const target = daemonServedChatScope(scope);
        if (
          stopped ||
          projectId !== target.projectId ||
          (containerId !== target.worktreeId &&
            !isSavedWorktreeReference(
              projectId,
              worktreeIdForSavedReference(projectId, target.worktreeId),
              containerId,
            ))
        )
          throw chatScopeWritesUnservedError();
        const result = await sendScope('core.chat.scope.capture', {
          scope: target,
          fenceId,
          destination: { kind: 'archivedContainer', projectId, containerId },
          _meta: { idempotencyKey: key },
        });
        assertArchivedContainerCaptureLocation(result, projectId, containerId);
        return result;
      },
      stop() {
        stopped = true;
        if (timer) clearInterval(timer);
      },
    };
  };

  return { holdFence };
}
