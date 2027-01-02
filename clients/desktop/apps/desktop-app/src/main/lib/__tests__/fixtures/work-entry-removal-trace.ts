import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as SessionManager from '@canopy/core-runtime/node/agent/session';
import { createChatStateServiceFixture } from '../../../__tests__/helpers/chat-state-service-fixture';
import * as AgentSecrets from '../../../agent-secrets/lifecycle';
import * as Watchers from '../../../app-advisor/watchers';
import * as IoRunner from '../../../archive/desktop-archive-io-runner';
import { executeArchiveIoRequest } from '../../../__tests__/helpers/desktop-archive-io-engine';
import * as QueueDeletion from '../../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as ScopeRoutes from '../../../canopy-runtime/daemon-chat-scope-route';
import * as CostLifecycle from '../../../cost-index/lifecycle';
import * as LedgerLifecycle from '../../../ledger/lifecycle';
import * as LiveShare from '../../../live-share/entry-removal';
import * as LayoutModes from '../../../panels/layout-mode-persistence';
import * as ChatQueue from '../../../services/chat-queue-service';
import * as ChatState from '../../../services/chat-state-service';
import type * as StructureSignal from '../../../services/desktop-structure-signal';
import * as StandaloneChats from '../../../services/standalone-chat-service';
import * as TelemetrySync from '../../../services/telemetry-sync-service';
import * as ArchiveCapture from '../../archived-container-capture';
import * as DiskUsage from '../../archived-container-disk-usage';
import * as ArchiveRetention from '../../archived-container-retention';
import * as ArchivedContainers from '../../archived-containers';
import { withArchiveCaptureWriter } from '../../chat-delta-journal/writer-lock';
import * as CoworkWorkEntries from '../../cowork-work-entries';
import * as McpDefaults from '../../inherited-plugin-defaults-normalization';
import { getArchivedContainerDir, getWorktreeDataDir } from '../../paths';
import * as WorktreeDataCleanup from '../../worktree-data-cleanup';
import * as DataPurgeQueue from '../../worktree-data-purge-queue';
import { legacyW5StorageControls } from './w5-legacy-storage';

const FENCE_EXPIRY = '2026-11-20T11:00:00.000Z';

export type RemovalRoute = 'in_process' | 'daemon';

export interface RemovalFaults {
  activeWorkOnCall?: number;
  sessionList?: Error;
  causeMark?: Error;
  sessionDestroy?: Error;
  retention?: Error;
  capture?: Error;
  cleanupOnce?: Error;
  cleanupWarnings?: readonly string[];
  daemonCapture?: 'refused' | 'lost' | 'interrupted';
  daemonAbort?: Error;
  watcherCommit?: Error;
  watcherRelease?: Error;
  daemonWipe?: 'fails' | 'rejected';
  daemonServiceComplete?: Error;
}

export interface RemovalOutcome {
  result?: unknown;
  error?: { class: string; message: string };
}

export interface RemovalDisk {
  rows: readonly string[] | 'missing';
  archive:
    | 'none'
    | { locked: boolean; chatCount: number; archivedChatCount: number };
  entryData: boolean;
  liveChats: boolean;
}

export interface RemovalTrace {
  readonly effects: string[];
  readonly faults: RemovalFaults;
  outcome(run: () => Promise<unknown>): Promise<RemovalOutcome>;
  disk(): Promise<RemovalDisk>;
  addChat(id: string, text: string): Promise<void>;
  dispose(): Promise<void>;
}

function describeError(error: unknown): { class: string; message: string } {
  return error instanceof Error
    ? { class: error.constructor.name, message: error.message }
    : { class: typeof error, message: String(error) };
}

export async function traceWorkEntryRemoval(options: {
  route: RemovalRoute;
  workspace: { id: string; root: string };
  entryId: string;
  faults?: RemovalFaults;
}): Promise<RemovalTrace> {
  const { route, workspace, entryId } = options;
  const scope = { projectId: workspace.id, worktreeId: entryId };
  const effects: string[] = [];
  const faults: RemovalFaults = { ...options.faults };
  const record = (effect: string): void => {
    effects.push(effect);
  };

  const daemonRoute = route === 'daemon';
  if (!daemonRoute)
    legacyW5StorageControls().setAgentHostInProcessForTest(true);
  const chats = createChatStateServiceFixture({
    canonicalPaths: true,
    ...(daemonRoute && {
      daemonStorage: true as const,
      scopeRoute: ScopeRoutes.createChatScopeRoute({
        route: () => 'in_process',
      }),
    }),
  });
  await chats.createChat(scope);
  await mkdir(getWorktreeDataDir(workspace.id, entryId), { recursive: true });
  await writeFile(
    join(getWorktreeDataDir(workspace.id, entryId), 'marker'),
    'data',
  );

  jest.spyOn(SessionManager, 'getActiveSessionInfos').mockImplementation(() => {
    if (faults.sessionList) throw faults.sessionList;
    return standIn<ReturnType<typeof SessionManager.getActiveSessionInfos>>([
      { chatId: 'chat-1' },
    ]);
  });
  jest
    .spyOn(SessionManager, 'markSessionTeardownCause')
    .mockImplementation(() => {
      if (faults.causeMark) throw faults.causeMark;
    });
  jest
    .spyOn(SessionManager, 'destroyWorktreeSessions')
    .mockImplementation(() =>
      faults.sessionDestroy
        ? Promise.reject(faults.sessionDestroy)
        : Promise.resolve(),
    );
  let activeWorkCalls = 0;
  jest
    .spyOn(SessionManager, 'assertWorktreeCanBeRemoved')
    .mockImplementation(() => {
      activeWorkCalls += 1;
      if (faults.activeWorkOnCall === activeWorkCalls)
        throw new SessionManager.LiveDelegationsError(
          SessionManager.BACKGROUND_WORK_REMOVAL_REFUSAL,
        );
    });

  jest
    .spyOn(ChatQueue, 'isMainChatQueueAdmitted')
    .mockReturnValue(!daemonRoute);
  const beginQueue = QueueDeletion.beginChatQueueScopeDeletion;
  jest
    .spyOn(QueueDeletion, 'beginChatQueueScopeDeletion')
    .mockImplementation((key) => {
      const deletion = beginQueue(key);
      return {
        commit: (): void => {
          record('queue.commit');
          deletion.commit();
        },
        rollback: (rollback): void => {
          record(
            `queue.rollback(sessionsDestroyed=${String(rollback?.sessionsDestroyed)})`,
          );
          deletion.rollback(rollback);
        },
      };
    });

  let fences = 0;
  let captures = 0;
  const pinned = ScopeRoutes.createChatScopeRoute({
    route: () => route,
    platform: () => 'darwin',
    daemon: async (name, params, attempt): Promise<never> => {
      attempt.markReached();
      attempt.markDispatched();
      if (name === 'core.chat.scope.deletion.begin' && 'fence' in params) {
        fences += 1;
        return standIn<never>({
          fenceId: `${params.fence}-${String(fences)}`,
          expiresAt: FENCE_EXPIRY,
        });
      }
      if (name === 'core.chat.scope.capture') {
        if (faults.daemonCapture === 'refused')
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.scope.leaseExpired',
            message: 'The capture was refused',
            retry: { kind: 'never' },
          });
        captures += 1;
        const key = params._meta?.idempotencyKey;
        if (!key) throw new Error('Expected a capture idempotency key');
        const root = getArchivedContainerDir(workspace.id, entryId);
        const fs = jest.requireActual<typeof FsPromises>('node:fs/promises');
        const move = fs.rename.bind(fs);
        const interrupted =
          faults.daemonCapture === 'interrupted'
            ? jest
                .spyOn(fs, 'rename')
                .mockImplementation((from, to) =>
                  String(to).startsWith(root) &&
                  String(to).endsWith('live-index.json')
                    ? Promise.reject(new Error('Interrupted'))
                    : move(from, to),
                )
            : undefined;
        const answer = standIn<never>(
          await withArchiveCaptureWriter(root, key, async () => {
            const saved = await chats.repository.captureArchivedScope(
              scope,
              root,
              captures > 1,
              await chats.repository.scopeStorageMissing(scope),
              {
                check: () => {},
                beforePublish: () => {},
                checkCount: () => {},
              },
            );
            return {
              location: {
                kind: 'archivedContainer',
                projectId: workspace.id,
                containerId: entryId,
              },
              capturedChatIds: saved.tabsFile.tabs.map((tab) => tab.id),
              capturedArchiveIds: saved.archivesFile.archived.map(
                (archived) => archived.tab.id,
              ),
            };
          }).finally(() => interrupted?.mockRestore()),
        );
        if (faults.daemonCapture === 'lost') throw new Error('Answer lost');
        return answer;
      }
      if (name === 'core.chat.scope.deletion.abort') {
        if (faults.daemonAbort) throw faults.daemonAbort;
        return standIn({});
      }
      if ('wipe' in params) {
        record(`daemon.complete(wipe=${String(params.wipe)})`);
        if (!params.wipe && faults.daemonServiceComplete)
          throw faults.daemonServiceComplete;
        if (params.wipe && faults.daemonWipe === 'fails')
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.scope.leaseExpired',
            message: 'The wipe failed after the capture',
            retry: { kind: 'never' },
          });
        if (params.wipe && faults.daemonWipe === 'rejected')
          return standIn<never>({
            outcome: 'rejected',
            refusal: { code: 'primary_chat_protected', operation: 'archive' },
            removedChatIds: [],
          });
        if (params.wipe) await chats.service.deleteScope(scope);
        return standIn<never>({ outcome: 'applied', removedChatIds: [] });
      }
      throw new Error(`Unscripted daemon call ${name}`);
    },
  });
  jest.spyOn(ScopeRoutes, 'createChatScopeRoute').mockReturnValue(pinned);
  jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
    if (daemonRoute) throw new Error('Main cannot open chat state');
    return chats.service;
  });
  jest
    .spyOn(AgentSecrets, 'revokeScopeChatSecrets')
    .mockImplementation((): Promise<void> => {
      record('secrets.revoke');
      return Promise.resolve();
    });

  const modes = LayoutModes.panelLayoutModePersistenceStore;
  const suspend = modes.suspendForCleanup.bind(modes);
  jest
    .spyOn(modes, 'suspendForCleanup')
    .mockImplementation(async (projectId, worktreeId) => {
      const hold = await suspend(projectId, worktreeId);
      return {
        commitDiscard: async (): Promise<void> => {
          record('mode.discard');
          await hold.commitDiscard();
        },
        release: (): void => hold.release(),
      };
    });
  const holdData = DataPurgeQueue.holdWorktreeDataForCleanup;
  jest
    .spyOn(DataPurgeQueue, 'holdWorktreeDataForCleanup')
    .mockImplementation((projectId, worktreeId) => {
      record('data.hold');
      return holdData(projectId, worktreeId);
    });
  jest
    .spyOn(TelemetrySync.getTelemetrySyncService(), 'drainWorktreeForDeletion')
    .mockResolvedValue(undefined);

  jest
    .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
    .mockImplementation(() =>
      faults.retention ? Promise.reject(faults.retention) : Promise.resolve(7),
    );
  const capture = ArchiveCapture.captureWorkEntryArchivedContainer;
  jest
    .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
    .mockImplementation(async (input) => {
      await capture(input);
      record('capture.committed');
    });
  jest.spyOn(CostLifecycle, 'prepareEntryCostArchive').mockResolvedValue();
  jest.spyOn(CostLifecycle, 'finishEntryCostArchive').mockResolvedValue();
  jest.spyOn(CostLifecycle, 'captureEntryCostArchive').mockResolvedValue();
  jest.spyOn(McpDefaults, 'readMcpServersBefore').mockImplementation(() => {
    if (faults.capture) return Promise.reject(faults.capture);
    return Promise.resolve([]);
  });
  jest
    .spyOn(DiskUsage, 'scheduleArchivedContainerDiskUsage')
    .mockImplementation(() => undefined);
  jest.spyOn(IoRunner, 'runArchiveIoRequest').mockImplementation((request) =>
    executeArchiveIoRequest(request, new AbortController().signal, {
      progress: () => {},
      child: { started: () => {}, exited: () => {} },
    }),
  );

  jest
    .spyOn(WorktreeDataCleanup, 'cleanupPersistedWorktreeData')
    .mockImplementation(async (projectId, worktreeId, cleanup) => {
      if (faults.cleanupOnce) {
        const error = faults.cleanupOnce;
        faults.cleanupOnce = undefined;
        throw error;
      }
      if (!cleanup?.archivedChatsWiped)
        await ChatState.getChatStateService().deleteScope({
          projectId,
          worktreeId,
        });
      await rm(getWorktreeDataDir(projectId, worktreeId), {
        recursive: true,
        force: true,
      });
      return [...(faults.cleanupWarnings ?? [])];
    });
  const removeRow = CoworkWorkEntries.removeWorkEntryRow;
  jest
    .spyOn(CoworkWorkEntries, 'removeWorkEntryRow')
    .mockImplementation((projectId, id) => {
      record('row.remove');
      return removeRow(projectId, id);
    });

  jest
    .spyOn(LedgerLifecycle, 'notifyLedgerContainerArchived')
    .mockImplementation(() => undefined);
  jest
    .spyOn(LiveShare, 'endLiveShareOfRemovedEntry')
    .mockImplementation(() => undefined);
  jest.spyOn(Watchers, 'getAppAdvisorWatcherService').mockReturnValue(
    standIn<ReturnType<typeof Watchers.getAppAdvisorWatcherService>>({
      cancelLocalScope: () => Promise.resolve(),
      commitLocalScopeCancellation: (): Promise<void> =>
        faults.watcherCommit
          ? Promise.reject(faults.watcherCommit)
          : Promise.resolve(),
      releaseLocalScopeFence: () =>
        faults.watcherRelease
          ? Promise.reject(faults.watcherRelease)
          : Promise.resolve(),
    }),
  );
  jest
    .spyOn(
      jest.requireMock<typeof StructureSignal>(
        '../../../services/desktop-structure-signal',
      ),
      'scheduleDesktopStructureChanged',
    )
    .mockImplementation(() => undefined);
  jest
    .spyOn(StandaloneChats, 'emitStandaloneChatRemovals')
    .mockImplementation(() => undefined);
  jest
    .spyOn(ArchivedContainers, 'broadcastArchivedContainersChanged')
    .mockImplementation(() => {
      record('archived.broadcast');
    });

  return {
    effects,
    faults,
    async outcome(run): Promise<RemovalOutcome> {
      try {
        return { result: await run() };
      } catch (error) {
        return { error: describeError(error) };
      }
    },
    async disk(): Promise<RemovalDisk> {
      let rows: readonly string[] | 'missing' = 'missing';
      try {
        const file = JSON.parse(
          await readFile(join(workspace.root, 'work-entries.json'), 'utf8'),
        ) as { entries: { id: string }[] };
        rows = file.entries.map((row) => row.id);
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
      }
      let archive: RemovalDisk['archive'] = 'none';
      try {
        const manifest = JSON.parse(
          await readFile(
            join(
              getArchivedContainerDir(workspace.id, entryId),
              'container.json',
            ),
            'utf8',
          ),
        ) as {
          lockedAt?: string;
          chatCount: number;
          archivedChatCount: number;
        };
        archive = {
          locked: manifest.lockedAt !== undefined,
          chatCount: manifest.chatCount,
          archivedChatCount: manifest.archivedChatCount,
        };
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
      }
      const entryData = await stat(
        join(getWorktreeDataDir(workspace.id, entryId), 'marker'),
      ).then(
        () => true,
        (error: unknown): false => {
          if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
          return false;
        },
      );
      const liveChats = !(await chats.repository.scopeStorageMissing(scope));
      return { rows, archive, entryData, liveChats };
    },
    async addChat(id, text): Promise<void> {
      const createdAt = '2026-11-20T10:00:00.000Z';
      const blocks = [{ type: 'text' as const, text }];
      const message = { id: `${id}-1`, role: 'user' as const, blocks };
      const timestamp = Date.parse(createdAt);
      await chats.repository.transact(
        scope,
        [
          {
            type: 'tab.created',
            tab: {
              id,
              title: id,
              createdAt,
              messages: [{ ...message, timestamp }],
            },
          },
        ],
        { source: 'renderer-command', mutationId: `add-${id}` },
      );
    },
    async dispose(): Promise<void> {
      try {
        await chats.dispose();
      } finally {
        if (!daemonRoute)
          legacyW5StorageControls().setAgentHostInProcessForTest(false);
      }
    },
  };
}
