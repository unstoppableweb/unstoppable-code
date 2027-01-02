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

export const DAEMON_CHAT_SCOPE_ROUTE_TTL_MS = CORE_CHAT_SCOPE_FENCE_TTL_MS.max;

export const DAEMON_CHAT_SCOPE_FENCE_RENEW_MS = Math.floor(
  DAEMON_CHAT_SCOPE_ROUTE_TTL_MS / 3,
);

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
  const holdFence: ChatScopeFenceOps['holdFence'] = (
    scope,
    fenceId,
    keepAlive,
  ) => {
    let lost: { readonly error: unknown } | undefined;
    let pending: Promise<void> | undefined;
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
        await pending;
        if (!lost) await renew();
        if (lost) throw lost.error;
      },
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
