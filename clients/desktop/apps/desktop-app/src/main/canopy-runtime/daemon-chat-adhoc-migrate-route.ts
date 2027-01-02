import { runAgentHostRead, runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import {
  type ChatAdhocMigrateTabsRequest,
  type ChatAdhocMigrateTabsResponse,
} from '@canopy/desktop-shared/types';
import type {
  CoreChatTabsAdhocMigrateParams,
  CoreChatTabsAdhocMigrateResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  DEFINITIVE_REFUSAL_KINDS,
  assertAdhocMigrateCaller,
  assertMigrationNotCancelled,
  mapAdhocMigrateRouteError,
  migrationScopePairKey,
  toParams,
  withMigrationScopeLock,
  type ChatAdhocMigrateDaemonSession,
  type ChatAdhocMigrateRouteOptions,
} from './adhoc-migrate-route-support';
import {
  pendingCodexMigrationForks,
  prepareCodexTabOverrides,
} from './daemon-chat-adhoc-migrate-forks';
import {
  openChatCopySession,
  openDaemonChatSession,
  resolveDaemonChatRoute,
} from './daemon-chat-session';

const OPERATION = 'core.chat.tabs.adhocMigrate';

export const DAEMON_CHAT_ADHOC_MIGRATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

export type {
  ChatAdhocMigrateDaemonSession,
  ChatAdhocMigrateRouteOptions,
} from './adhoc-migrate-route-support';
export {
  MAX_PENDING_CODEX_MIGRATION_FORKS,
  clearPendingCodexMigrationForksForTests,
  getPendingCodexMigrationForkCountForTests,
} from './daemon-chat-adhoc-migrate-forks';

async function sendAdhocMigrateOnDaemon(
  params: CoreChatTabsAdhocMigrateParams,
  options: ChatAdhocMigrateRouteOptions,
  signal?: AbortSignal,
  context?: CanopyHandlerContext,
): Promise<CoreChatTabsAdhocMigrateResult | null> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_ADHOC_MIGRATE_PLATFORMS, options)() !==
    'daemon'
  )
    return null;
  const caller = context?.caller ?? options.caller;
  assertAdhocMigrateCaller(
    caller,
    context ? undefined : options.senderId,
    context ? undefined : options.remoteBridge,
  );
  const openSession =
    options.session ??
    ((): Promise<ChatAdhocMigrateDaemonSession> =>
      openDaemonChatSession('electron-main:chat-lifecycle', [
        'core.chat.host',
      ]));

  if (params.admitOnly === true || params.releaseAdmission === true) {
    try {
      return await runAgentHostRead({
        operation: OPERATION,
        daemon: async (attempt) => {
          const client = await openSession();
          attempt.markReached();
          return signal !== undefined
            ? client.instruction(OPERATION, params, { signal })
            : client.instruction(OPERATION, params);
        },
      });
    } catch (error) {
      throw mapAdhocMigrateRouteError(error);
    }
  }

  if (
    params.tabOverrides !== undefined ||
    params.admissionId !== undefined ||
    params.undoTabIds !== undefined
  ) {
    const send = async (): Promise<CoreChatTabsAdhocMigrateResult> => {
      try {
        const client = await openChatCopySession(openSession);
        assertMigrationNotCancelled(signal);
        return await runAgentHostWrite({
          operation: OPERATION,
          daemon: async (attempt) => {
            attempt.markReached();
            attempt.markDispatched();
            try {
              return await (signal !== undefined
                ? client.instruction(OPERATION, params, { signal })
                : client.instruction(OPERATION, params));
            } catch (error) {
              if (signal?.aborted || client.signal?.aborted)
                throw new CanopyOutcomeUnknownError();
              throw error;
            }
          },
        });
      } catch (error) {
        throw mapAdhocMigrateRouteError(error);
      }
    };
    return withMigrationScopeLock(migrationScopePairKey(params), signal, send);
  }

  return withMigrationScopeLock(
    migrationScopePairKey(params),
    signal,
    async () => {
      assertMigrationNotCancelled(signal);
      let retryKeys: readonly string[] = [];
      let sessionClient: ChatAdhocMigrateDaemonSession | undefined;
      let heldAdmissionId: string | undefined;
      let commitDispatchedWithAdmission = false;
      let admissionReleased = false;
      const releaseHeldAdmission = async (): Promise<void> => {
        if (
          admissionReleased ||
          commitDispatchedWithAdmission ||
          heldAdmissionId === undefined ||
          !sessionClient
        ) {
          return;
        }
        admissionReleased = true;
        const admissionId = heldAdmissionId;
        await sessionClient
          .instruction(OPERATION, {
            ...params,
            admissionId,
            releaseAdmission: true,
          })
          .catch(() => undefined);
      };
      const onAbort = (): void => {
        void releaseHeldAdmission();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const admit = await runAgentHostRead({
          operation: OPERATION,
          daemon: async (attempt) => {
            sessionClient = await openSession();
            attempt.markReached();
            const admitParams: CoreChatTabsAdhocMigrateParams = {
              ...params,
              admitOnly: true,
              holdAdmission: true,
            };
            return signal !== undefined
              ? sessionClient.instruction(OPERATION, admitParams, { signal })
              : sessionClient.instruction(OPERATION, admitParams);
          },
        });
        heldAdmissionId = admit.admissionId;
        const prepared = await prepareCodexTabOverrides(
          params,
          options,
          signal,
          admit.admissionExpiresAtMs,
          {
            ...(admit.hasSourceTabs !== undefined
              ? { hasSourceTabs: admit.hasSourceTabs }
              : {}),
            ...(admit.codexCandidates !== undefined
              ? { codexCandidates: admit.codexCandidates }
              : {}),
            ...(admit.sourceRevision !== undefined
              ? { sourceRevision: admit.sourceRevision }
              : {}),
          },
        );
        retryKeys = prepared.retryKeys;
        const client =
          sessionClient ?? (await openChatCopySession(openSession));
        assertMigrationNotCancelled(signal);
        if (
          admit.admissionExpiresAtMs !== undefined &&
          Date.now() >= admit.admissionExpiresAtMs
        )
          throw new CanopyOperationError({
            kind: 'deadline_exceeded',
            message:
              'The migration admission expired before the commit; the Codex forks are kept for a retry.',
            details: { reason: 'admission_lapsed' },
            retry: { kind: 'same_request' },
          });
        const wireParams: CoreChatTabsAdhocMigrateParams = {
          ...params,
          ...(prepared.tabOverrides
            ? { tabOverrides: prepared.tabOverrides }
            : {}),
          ...(heldAdmissionId !== undefined
            ? { admissionId: heldAdmissionId }
            : {}),
        };
        const result = await runAgentHostWrite({
          operation: OPERATION,
          daemon: async (attempt) => {
            attempt.markReached();
            attempt.markDispatched();
            if (heldAdmissionId !== undefined) {
              commitDispatchedWithAdmission = true;
            }
            try {
              return await (signal !== undefined
                ? client.instruction(OPERATION, wireParams, { signal })
                : client.instruction(OPERATION, wireParams));
            } catch (error) {
              if (signal?.aborted || client.signal?.aborted)
                throw new CanopyOutcomeUnknownError();
              throw error;
            }
          },
        });
        for (const key of retryKeys) {
          const entry = pendingCodexMigrationForks.get(key);
          if (entry) entry.commitPending = false;
          pendingCodexMigrationForks.delete(key);
        }
        return result;
      } catch (error) {
        const mapped = mapAdhocMigrateRouteError(error);
        if (
          params.moveId === undefined ||
          (mapped instanceof CanopyOperationError &&
            DEFINITIVE_REFUSAL_KINDS.has(mapped.payload.kind))
        ) {
          for (const key of retryKeys) {
            const entry = pendingCodexMigrationForks.get(key);
            if (entry?.forkSettled) {
              entry.commitPending = false;
              pendingCodexMigrationForks.delete(key);
            }
          }
        }
        throw mapped;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        await releaseHeldAdmission();
      }
    },
  );
}

export async function checkDaemonChatMoveSupport(
  scope: CoreChatTabsAdhocMigrateParams['source'],
  options: ChatAdhocMigrateRouteOptions,
): Promise<void> {
  await sendAdhocMigrateOnDaemon(
    {
      source: scope,
      destination: scope,
      filePathRewrites: [],
      selectedRepoIdRewrites: [],
      admitOnly: true,
      checkMoveSupport: true,
    },
    options,
  );
}

async function readAdhocCopies(
  { source, destination }: CoreChatTabsAdhocMigrateParams,
  options: ChatAdhocMigrateRouteOptions,
): Promise<CoreChatTabsAdhocMigrateResult['copies']> {
  try {
    const listed = await sendAdhocMigrateOnDaemon(
      {
        source,
        destination,
        filePathRewrites: [],
        selectedRepoIdRewrites: [],
        admitOnly: true,
        listCopies: true,
      },
      options,
    );
    return listed?.copies;
  } catch (error) {
    logMainProcessWarn('Could not read which chats a Combine moved', {
      workspaceId: destination.workspaceId,
      worktreeId: destination.worktreeId,
      error,
    });
    return undefined;
  }
}

export async function adhocMigrateTabsOnDaemon(
  req: ChatAdhocMigrateTabsRequest,
  options: ChatAdhocMigrateRouteOptions = {},
): Promise<ChatAdhocMigrateTabsResponse | null> {
  const params = toParams(req);
  try {
    const result = await sendAdhocMigrateOnDaemon(
      {
        ...params,
        ...(options.moveId && { moveId: options.moveId }),
        ...(options.requireIdleSource && { requireIdleSource: true }),
      },
      options,
    );
    if (result === null) return null;
    const copies = options.reportCopies
      ? await readAdhocCopies(params, options)
      : undefined;
    return {
      migratedTabIds: result.migratedTabIds,
      ...(copies && { copies }),
    };
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.chat.primaryProtected'
    )
      throw new PrimaryChatProtectedError('move');
    throw error;
  }
}

export async function undoAdhocMigrateTabsOnDaemon(
  req: ChatAdhocMigrateTabsRequest,
  undoTabIds: readonly string[],
  options: ChatAdhocMigrateRouteOptions = {},
): Promise<readonly string[] | null> {
  const result = await sendAdhocMigrateOnDaemon(
    {
      ...toParams(req),
      undoTabIds: [...undoTabIds],
      ...(options.undoMoveIds && { undoMoveIds: [...options.undoMoveIds] }),
    },
    options,
  );
  return result && result.migratedTabIds;
}

export function routeChatTabsAdhocMigrate(
  options: ChatAdhocMigrateRouteOptions = {},
): (
  params: CoreChatTabsAdhocMigrateParams,
  context: CanopyHandlerContext,
) => Promise<CoreChatTabsAdhocMigrateResult> {
  return async (params, context) => {
    const result = await sendAdhocMigrateOnDaemon(
      params,
      options,
      context.signal,
      context,
    );
    if (result === null)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only the daemon chat host serves this operation.',
        details: { reason: 'unserved', operation: OPERATION },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    return result;
  };
}
