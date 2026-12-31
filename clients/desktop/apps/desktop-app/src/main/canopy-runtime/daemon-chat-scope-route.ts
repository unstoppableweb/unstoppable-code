import { runAgentHostWrite } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import { hasCodeReviewTargetRowSync } from '../lib/code-review-registry';
import {
  getWorkspaceType,
  hasCompleteWorkspaceRegistryIndex,
} from '../lib/workspace-registry';
import {
  chatScopeWritesUnservedError,
  daemonOwnsChatScope,
  daemonServedChatScope,
} from './daemon-chat-scope-owner';
import {
  createChatScopeFenceOps,
  DAEMON_CHAT_SCOPE_ROUTE_TTL_MS,
  scopeMeta,
  type ChatScopeSend,
} from './daemon-chat-scope-fence';
import {
  assertAppliedFenceCompletion,
  assertArchivedContainerCaptureLocation,
  createFencedChatScopeOps,
  hasScopeCode,
  hostPlatform,
  normalizeScopeWriteError,
  type ChatScopeRoute,
  type ChatScopeRouteOptions,
  type DaemonChatScopeWrite,
  type ScopeKey,
  type ScopeResult,
} from './daemon-chat-scope-route-helpers';
import { daemonSession } from './daemon-chat-scope-session';
import { forgetDaemonWaitingPlans } from './daemon-chat-plan-review-list';

export const DAEMON_CHAT_SCOPE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

export { DAEMON_CHAT_SCOPE_ROUTE_TTL_MS } from './daemon-chat-scope-fence';
export type {
  ArchiveChatCapture,
  ChatScopeFenceHold,
  ChatScopeFenceOptions,
  ChatScopeRoute,
  ChatScopeRouteOptions,
  DaemonChatScopeWrite,
} from './daemon-chat-scope-route-helpers';
export {
  CHAT_SCOPE_OWNER_UNRESOLVED_REASON,
  CHAT_SCOPE_WRITES_UNSERVED_REASON,
  chatScopeOwnerUnresolvedError,
  chatScopeWritesUnservedError,
  daemonChatScopeDecided,
  daemonServesChatScope,
  ownerDecisionScope,
} from './daemon-chat-scope-owner';

export { daemonSession } from './daemon-chat-scope-session';

export const electronDaemonChatScopeWrite: DaemonChatScopeWrite = async (
  operation,
  params,
  attempt,
) => {
  const client = await daemonSession();
  attempt.markReached();
  attempt.markDispatched();
  return client.instruction(operation, params);
};

export async function flushDaemonChatScope(
  scope: ScopeKey,
  injected?: DaemonChatScopeWrite,
): Promise<void> {
  const params = { scope: daemonServedChatScope(scope) };
  try {
    await runAgentHostWrite({
      operation: 'core.chat.scope.flush',
      daemon: (attempt) =>
        injected
          ? injected('core.chat.scope.flush', params, attempt)
          : electronDaemonChatScopeWrite(
              'core.chat.scope.flush',
              params,
              attempt,
            ),
    });
  } catch (error) {
    throw normalizeScopeWriteError(error);
  }
}

export function resolveChatScopeRoute(
  options: ChatScopeRouteOptions = {},
): () => AgentHostRoute {
  const select =
    options.route ?? ((): AgentHostRoute => selectAgentHostRoute());
  const readPlatform = options.platform ?? hostPlatform;
  return (): AgentHostRoute => {
    const platform = readPlatform();
    return platform !== null && DAEMON_CHAT_SCOPE_PLATFORMS[platform]
      ? select()
      : 'in_process';
  };
}

export function createChatScopeRoute(
  options: ChatScopeRouteOptions = {},
): ChatScopeRoute {
  const route = resolveChatScopeRoute(options);
  const injected = options.daemon;
  const workspaceType = options.workspaceType ?? getWorkspaceType;
  const registryComplete =
    options.registryComplete ?? hasCompleteWorkspaceRegistryIndex;
  const hasCodeReviewRow =
    options.hasCodeReviewRow ?? hasCodeReviewTargetRowSync;

  const sendScope: ChatScopeSend = async (operation, params) => {
    try {
      return await runAgentHostWrite({
        operation,
        daemon: (attempt) =>
          injected
            ? injected(operation, params, attempt)
            : electronDaemonChatScopeWrite(operation, params, attempt),
      });
    } catch (error) {
      throw normalizeScopeWriteError(error);
    }
  };
  const { holdFence } = createChatScopeFenceOps(sendScope, {
    servedScope: daemonServedChatScope,
    writesUnserved: chatScopeWritesUnservedError,
    assertCaptureLocation: assertArchivedContainerCaptureLocation,
  });

  const begin = async (
    scope: ScopeKey,
    fence: 'service' | 'storage',
    teardownLiveTurns = false,
    requireEmpty = false,
  ): Promise<string> => {
    const { fenceId } = await sendScope('core.chat.scope.deletion.begin', {
      scope: daemonServedChatScope(scope),
      fence,
      ttlMs: DAEMON_CHAT_SCOPE_ROUTE_TTL_MS,
      ...(teardownLiveTurns ? { teardownLiveTurns: true as const } : {}),
      ...(requireEmpty ? { requireEmpty: true as const } : {}),
      _meta: scopeMeta(),
    });
    return fenceId;
  };

  const abort = async (fenceId: string): Promise<boolean> => {
    try {
      await sendScope('core.chat.scope.deletion.abort', {
        fenceId,
        _meta: scopeMeta(),
      });
      return true;
    } catch (error) {
      return hasScopeCode(error, 'fenceNotFound');
    }
  };

  const complete = async (
    fenceId: string,
    wipe: boolean,
  ): Promise<ScopeResult<'core.chat.scope.deletion.complete'>> => {
    const params = { fenceId, wipe, _meta: scopeMeta() };
    try {
      return await sendScope('core.chat.scope.deletion.complete', params);
    } catch (error) {
      if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
      try {
        return await sendScope('core.chat.scope.deletion.complete', params);
      } catch (retryError) {
        if (hasScopeCode(retryError, 'queueNotDiscarded')) throw retryError;
        throw error;
      }
    }
  };

  const isDaemon = (scope: ScopeKey): boolean =>
    route() === 'daemon' &&
    daemonOwnsChatScope(
      scope,
      workspaceType,
      registryComplete,
      hasCodeReviewRow,
    );

  const { withFence, wipe } = createFencedChatScopeOps({
    begin,
    abort,
    complete,
    holdFence,
  });

  return {
    isDaemon,
    captureStaging: async (scope, idempotencyKey) => {
      if (!isDaemon(scope)) throw chatScopeWritesUnservedError();
      const target = daemonServedChatScope(scope);
      const result = await sendScope('core.chat.scope.capture', {
        scope: target,
        destination: { kind: 'staging', projectId: target.projectId },
        _meta: { idempotencyKey },
      });
      const { location } = result;
      if (
        location.kind !== 'staging' ||
        location.projectId !== target.projectId
      )
        throw new CanopyOperationError({
          kind: 'internal',
          message:
            'The captured staging location does not match the requested project.',
          retry: { kind: 'never' },
        });
      return { ...result, location };
    },
    importStaging: async (scope, source, idempotencyKey) => {
      if (!isDaemon(scope)) throw chatScopeWritesUnservedError();
      const target = daemonServedChatScope(scope);
      if (source.kind !== 'staging' || source.projectId !== target.projectId)
        throw chatScopeWritesUnservedError();
      return sendScope('core.chat.scope.import', {
        scope: target,
        source: {
          kind: 'staging',
          projectId: target.projectId,
          stagingId: source.stagingId,
        },
        merge: true,
        dropApprovalState: true,
        _meta: { idempotencyKey },
      });
    },
    importArchivedContainer: async (scope, containerId, returning) => {
      if (!isDaemon(scope)) throw chatScopeWritesUnservedError();
      const target = daemonServedChatScope(scope);
      const params = {
        scope: target,
        source: {
          kind: 'archivedContainer' as const,
          projectId: target.projectId,
          containerId,
        },
        returning,
        _meta: scopeMeta(),
      };
      const send = (): Promise<ScopeResult<'core.chat.scope.import'>> =>
        sendScope('core.chat.scope.import', params);
      let result: ScopeResult<'core.chat.scope.import'>;
      try {
        result = await send();
      } catch (error) {
        if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
        try {
          result = await send();
        } catch {
          throw error;
        }
      }
      if (result.outcome !== 'applied')
        throw new PrimaryChatProtectedError(
          result.refusal?.operation ?? 'delete',
        );
    },
    flush: (scope) => flushDaemonChatScope(scope, injected),
    withFence,
    archiveWorkEntry: async (scope, publish) => {
      const fenceId = await begin(scope, 'storage');
      const { projectId, worktreeId: containerId } = scope;
      let captured = false;
      try {
        await publish(async (project, container, idempotencyKey) => {
          if (project !== projectId || container !== containerId || captured)
            throw chatScopeWritesUnservedError();
          const result = await sendScope('core.chat.scope.capture', {
            scope,
            fenceId,
            destination: { kind: 'archivedContainer', projectId, containerId },
            _meta: { idempotencyKey },
          });
          assertArchivedContainerCaptureLocation(
            result,
            projectId,
            containerId,
          );
          captured = true;
          return result;
        });
        if (!captured) throw chatScopeWritesUnservedError();
        assertAppliedFenceCompletion(await complete(fenceId, true));
        forgetDaemonWaitingPlans(scope);
      } catch (error) {
        await abort(fenceId);
        throw error;
      }
    },
    wipe: async (scope) => {
      const removed = await wipe(scope);
      forgetDaemonWaitingPlans(scope);
      return removed;
    },
  };
}
