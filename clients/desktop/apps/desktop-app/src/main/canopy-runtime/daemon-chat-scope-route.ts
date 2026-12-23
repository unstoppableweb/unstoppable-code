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

/*
 * CAN-9199 S27a: ChatStateService's scope flush and deletion fence follow
 * the agent host route. Under `in_process`, which production compiles to,
 * the service runs them on its own repository as before. Under `daemon`,
 * Electron main holds no writer of the daemon-owned chat store, so for a
 * scope the daemon serves `flushScope` and `deleteScope` take the daemon's
 * `core.chat.scope.*` fence over Electron main's proven-peer session and
 * never fall back: an unreachable daemon throws typed, and a reached
 * daemon's refusal stays typed.
 *
 * Per scope (`daemonServesChatScope`), an allow-list of the kinds the
 * daemon's workspace port serves (chat-workspace-port.ts
 * `assertServedChatScope`, chat-targets.ts `DAEMON_SERVED_CHAT_SCOPE_KINDS`):
 * a scope of a single-repo, multi-repo or (CAN-9909 8a-H SC-2) cowork
 * workspace, a legacy standalone chat scope whose cowork `home` scope is
 * that of a cowork workspace, any scope of a cowork workspace the cowork
 * id-map records before main's registry types it (sent canonical, as its
 * reads and commands are), (SC-1) a custom Bot's or App Advisor's scope by
 * its exact canonical project ID, and (SC-5a) a code review scope whose key
 * main's review registry holds, while `code-review-chat` is not indexed as a
 * user workspace. Every other kind (a Bot or code review ID in another
 * letter case, workflow assistant, pipeline editor, plan explore, a
 * standalone chat scope that resolves to no cowork workspace or names the
 * sentinel in another letter case, the app's own scopes, and a workspace
 * whose type is not known) stays in process under either route, as the
 * daemon refuses them and Electron main is their only writer. Until main's
 * registry has decided it, a workspace scope, or a standalone one whose
 * cowork `home` target it has not typed, is refused retryably instead
 * (Codex Run 4 I1, Run 5 I1).
 *
 * S27b: Work Entry archival captures under the storage fence it will
 * complete with wipe after the container is published, and host-owned
 * staging uses opaque ids on this session. Generic capture, import and copy
 * of arbitrary stores and other writes Electron main would make inside a
 * fence remain refused: under the daemon route ChatStateService refuses
 * them, and the public fence methods its callers wrap them in, with
 * `chatScopeWritesUnservedError` before any fence or write, so no deletion
 * is left half done.
 *
 * Electron main keeps its own command admission and drain around a routed
 * fence, as its sessions still run here. A routed fence lives for the
 * protocol's longest lifetime; a caller still inside it when it expires
 * gets `core.chat.scope.leaseExpired` on completion.
 */

export const DAEMON_CHAT_SCOPE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

// Sibling modules keep this route thin; re-exported for their importers.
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

/** The default daemon side: the instruction on Electron main's own session. */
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

/**
 * CAN-9908: a flush of a scope the daemon serves, `core.chat.scope.flush` on
 * Electron main's chat scope session (or the injected daemon side), with no
 * in-process fallback: an unreachable daemon throws typed and a refusal
 * stays typed. The scope route's `flush` and chat:flush-scope both send it
 * here, so the one send is named where the census can prove it.
 */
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

/** Where scope operations run: the injected route, else the compiled one. */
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
        // Main's own write is named so the census proves each send (CAN-7837).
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
  ): Promise<string> => {
    const { fenceId } = await sendScope('core.chat.scope.deletion.begin', {
      scope: daemonServedChatScope(scope),
      fence,
      ttlMs: DAEMON_CHAT_SCOPE_ROUTE_TTL_MS,
      ...(teardownLiveTurns ? { teardownLiveTurns: true as const } : {}),
      _meta: scopeMeta(),
    });
    return fenceId;
  };

  /** Ends a fence; answers whether the daemon no longer holds it. */
  const abort = async (fenceId: string): Promise<boolean> => {
    try {
      await sendScope('core.chat.scope.deletion.abort', {
        fenceId,
        _meta: scopeMeta(),
      });
      return true;
    } catch (error) {
      // Already ended (completed, expired or its lease ended).
      return hasScopeCode(error, 'fenceNotFound');
    }
  };

  /**
   * A lost complete reply is retried once under the same key: it answers the
   * first result, or runs once if the daemon never saw it. Only the replayed
   * final failure of a claimed complete (`queueNotDiscarded`, CQ-2c-0)
   * settles it; any other retry failure (unreached, or fenceNotFound after a
   * restart) proves nothing, so the outcome stays unknown.
   */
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
    flush: (scope) => flushDaemonChatScope(scope, injected),
    withFence: async (scope, fence, operation, fenceOptions = {}) => {
      const fenceId = await begin(
        scope,
        fence,
        fenceOptions.teardownLiveTurns === true,
      );
      const hold = holdFence(scope, fenceId, fenceOptions.keepAlive === true);
      let result: Awaited<ReturnType<typeof operation>>;
      try {
        result = await operation(hold);
      } catch (error) {
        // The operation's own failure is the one the caller sees; an abort
        // that fails leaves a fence that ends at its expiry or lease end.
        await abort(fenceId);
        throw error;
      } finally {
        hold.stop();
      }
      if (fenceOptions.shouldCommit && !fenceOptions.shouldCommit()) {
        if (!(await abort(fenceId))) throw chatScopeWritesUnservedError();
        return result;
      }
      // CAN-9199 CQ-2c-0: the daemon commits the scope's queue deletion
      // (discarding its queued sends) only on a complete it applied; an
      // abort or expiry rolls it back. So this answers success only once
      // complete applied, and a deletion whose complete failed fails too,
      // never a success whose queued sends the daemon kept.
      try {
        const completed = await complete(fenceId, false);
        // A schema-valid refusal did not apply either.
        assertAppliedFenceCompletion(completed);
      } catch (error) {
        // An expired fence reopened the scope while the operation ran.
        if (hasScopeCode(error, 'leaseExpired')) throw error;
        // Ends a fence the daemon still holds; the queue deletion rolls back.
        await abort(fenceId);
        throw error;
      }
      return result;
    },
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
        // Never acquire a new wipe fence after a slow capture. An expired
        // fence may already have admitted another write to the live scope.
        assertAppliedFenceCompletion(await complete(fenceId, true));
      } catch (error) {
        await abort(fenceId);
        throw error;
      }
    },
    wipe: async (scope) => {
      const fenceId = await begin(scope, 'storage');
      let completed: ScopeResult<'core.chat.scope.deletion.complete'>;
      try {
        completed = await complete(fenceId, true);
      } catch (error) {
        // Complete ends the fence on the daemon whatever it answers; the
        // abort only covers a call the daemon never saw.
        await abort(fenceId);
        throw error;
      }
      if (completed.outcome === 'rejected')
        throw new PrimaryChatProtectedError(
          completed.refusal?.operation ?? 'delete',
        );
      return completed.removedChatIds;
    },
  };
}
