import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as SessionManager from '@canopy/core-runtime/node/agent/session';
import { createChatStateServiceFixture } from '../../../__tests__/helpers/chat-state-service-fixture';
import * as AgentSecrets from '../../../agent-secrets/lifecycle';
import * as Watchers from '../../../app-advisor/watchers';
import * as IoRunner from '../../../archive/desktop-archive-io-runner';
import { executeArchiveIoRequest } from '../../../archive/desktop-archive-io-engine';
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
  watcherCommit?: Error;
  daemonCapture?: 'refused';
  daemonAbort?: Error;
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
  readonly record: (effect: string) => void;
  outcome(run: () => Promise<unknown>): Promise<RemovalOutcome>;
  disk(): Promise<RemovalDisk>;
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
  sessions?: readonly string[];
  chats?: boolean;
  mainQueue?: boolean;
  faults?: RemovalFaults;
}): Promise<RemovalTrace> {
  const { route, workspace, entryId } = options;
  const scope = { projectId: workspace.id, worktreeId: entryId };
  const effects: string[] = [];
  const faults: RemovalFaults = { ...options.faults };
  let recording = true;
  const record = (effect: string): void => {
    if (recording) effects.push(effect);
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
  if (options.chats !== false) await chats.createChat(scope);
  await mkdir(getWorktreeDataDir(workspace.id, entryId), { recursive: true });
  await writeFile(
    join(getWorktreeDataDir(workspace.id, entryId), 'marker'),
    'data',
  );

  const sessions = options.sessions ?? ['chat-1'];
  jest.spyOn(SessionManager, 'getActiveSessionInfos').mockImplementation(() => {
    if (faults.sessionList) throw faults.sessionList;
    return sessions.map((chatId) => ({ chatId })) as unknown as ReturnType<
      typeof SessionManager.getActiveSessionInfos
    >;
  });
  jest
    .spyOn(SessionManager, 'markSessionTeardownCause')
    .mockImplementation((key, cause) => {
      record(`cause(${key.replace(workspace.id, '<ws>')},${String(cause)})`);
      if (faults.causeMark) throw faults.causeMark;
    });
  jest
    .spyOn(SessionManager, 'destroyWorktreeSessions')
    .mockImplementation(() => {
      record('sessions.destroy');
      return faults.sessionDestroy
        ? Promise.reject(faults.sessionDestroy)
        : Promise.resolve();
    });
  let activeWorkCalls = 0;
  jest
    .spyOn(SessionManager, 'assertWorktreeCanBeRemoved')
    .mockImplementation(() => {
      activeWorkCalls += 1;
      record('activeWork.check');
      if (faults.activeWorkOnCall === activeWorkCalls)
        throw new SessionManager.LiveDelegationsError(
          SessionManager.BACKGROUND_WORK_REMOVAL_REFUSAL,
        );
    });

  jest
    .spyOn(ChatQueue, 'isMainChatQueueAdmitted')
    .mockReturnValue(!daemonRoute && options.mainQueue !== false);
  const beginQueue = QueueDeletion.beginChatQueueScopeDeletion;
  jest
    .spyOn(QueueDeletion, 'beginChatQueueScopeDeletion')
    .mockImplementation((key) => {
      record('queue.begin');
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
    daemon: async (name, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      if (name === 'core.chat.scope.deletion.begin' && 'fence' in params) {
        record(`daemon.begin(${params.fence})`);
        fences += 1;
        return {
          fenceId: `${params.fence}-${String(fences)}`,
          expiresAt: FENCE_EXPIRY,
        } as never;
      }
      if (name === 'core.chat.scope.capture') {
        record('daemon.capture');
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
        return (await withArchiveCaptureWriter(root, key, async () => {
          const saved = await chats.repository.captureArchivedScope(
            scope,
            root,
            captures > 1,
            await chats.repository.scopeStorageMissing(scope),
            { check: () => {}, beforePublish: () => {}, checkCount: () => {} },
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
        })) as never;
      }
      if (name === 'core.chat.scope.deletion.abort') {
        record('daemon.abort');
        if (faults.daemonAbort) throw faults.daemonAbort;
        return {} as never;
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
          return {
            outcome: 'rejected',
            refusal: { code: 'primary_chat_protected', operation: 'archive' },
            removedChatIds: [],
          } as never;
        if (params.wipe) await chats.service.deleteScope(scope);
        return { outcome: 'applied', removedChatIds: [] } as never;
      }
      throw new Error(`Unscripted daemon call ${name}`);
    },
  });
  jest.spyOn(ScopeRoutes, 'createChatScopeRoute').mockReturnValue(pinned);
  if (daemonRoute) {
    jest.spyOn(ChatState, 'getChatStateService').mockImplementation(() => {
      throw new Error('Main cannot open chat state');
    });
  } else {
    const service = chats.service;
    const lifecycle = service.runWithScopeDeletionLifecycle.bind(service);
    const deletion = service.runWithScopeDeletion.bind(service);
    jest
      .spyOn(service, 'runWithScopeDeletionLifecycle')
      .mockImplementation(async (key, run) => {
        record('local.lifecycle{');
        try {
          return await lifecycle(key, run);
        } finally {
          record('local.lifecycle}');
        }
      });
    jest
      .spyOn(service, 'runWithScopeDeletion')
      .mockImplementation(async (key, run) => {
        record('local.scopeDeletion{');
        try {
          return await deletion(key, run);
        } finally {
          record('local.scopeDeletion}');
        }
      });
    jest.spyOn(ChatState, 'getChatStateService').mockReturnValue(service);
  }
  jest.spyOn(AgentSecrets, 'revokeScopeChatSecrets').mockImplementation(() => {
    record('secrets.revoke');
    return Promise.resolve();
  });

  const modes = LayoutModes.panelLayoutModePersistenceStore;
  const suspend = modes.suspendForCleanup.bind(modes);
  jest
    .spyOn(modes, 'suspendForCleanup')
    .mockImplementation(async (projectId, worktreeId) => {
      record('mode.suspend');
      const hold = await suspend(projectId, worktreeId);
      return {
        commitDiscard: async (): Promise<void> => {
          record('mode.discard');
          await hold.commitDiscard();
        },
        release: (): void => {
          record('mode.release');
          hold.release();
        },
      };
    });
  const holdData = DataPurgeQueue.holdWorktreeDataForCleanup;
  jest
    .spyOn(DataPurgeQueue, 'holdWorktreeDataForCleanup')
    .mockImplementation(async (projectId, worktreeId) => {
      record('data.hold');
      const release = await holdData(projectId, worktreeId);
      return (): void => {
        record('data.release');
        release();
      };
    });
  jest
    .spyOn(TelemetrySync.getTelemetrySyncService(), 'drainWorktreeForDeletion')
    .mockImplementation(() => {
      record('telemetry.drain');
      return Promise.resolve();
    });

  jest
    .spyOn(ArchiveRetention, 'resolveContainerRetentionDays')
    .mockImplementation(() => {
      record('retention.read');
      return faults.retention
        ? Promise.reject(faults.retention)
        : Promise.resolve(7);
    });
  const capture = ArchiveCapture.captureWorkEntryArchivedContainer;
  jest
    .spyOn(ArchiveCapture, 'captureWorkEntryArchivedContainer')
    .mockImplementation(async (input) => {
      record(
        `capture(retention=${String(input.retentionDays)},lock=${String(input.lockAfterArchive === true)},routed=${String(input.captureChats !== undefined)})`,
      );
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
      record(
        `cleanup(${Object.entries(cleanup ?? {})
          .map(([key, value]) => `${key}=${String(value)}`)
          .sort()
          .join(',')})`,
      );
      if (faults.cleanupOnce) {
        const error = faults.cleanupOnce;
        faults.cleanupOnce = undefined;
        throw error;
      }
      if (!cleanup?.archivedChatsWiped) {
        recording = false;
        try {
          await ChatState.getChatStateService().deleteScope({
            projectId,
            worktreeId,
          });
        } finally {
          recording = true;
        }
      }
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
    .mockImplementation((_incarnation, { retained }) => {
      record(`ledger(retained=${String(retained)})`);
    });
  jest.spyOn(LiveShare, 'endLiveShareOfRemovedEntry').mockImplementation(() => {
    record('liveShare.end');
  });
  jest.spyOn(Watchers, 'getAppAdvisorWatcherService').mockReturnValue({
    cancelLocalScope: () => {
      record('watcher.cancel');
      return Promise.resolve();
    },
    commitLocalScopeCancellation: () => {
      record('watcher.commit');
      return faults.watcherCommit
        ? Promise.reject(faults.watcherCommit)
        : Promise.resolve();
    },
    releaseLocalScopeFence: () => {
      record('watcher.release');
      return faults.watcherRelease
        ? Promise.reject(faults.watcherRelease)
        : Promise.resolve();
    },
  } as unknown as ReturnType<typeof Watchers.getAppAdvisorWatcherService>);
  jest
    .spyOn(
      jest.requireMock<typeof StructureSignal>(
        '../../../services/desktop-structure-signal',
      ),
      'scheduleDesktopStructureChanged',
    )
    .mockImplementation((source) => {
      record(`structure(${source})`);
    });
  jest
    .spyOn(StandaloneChats, 'emitStandaloneChatRemovals')
    .mockImplementation(() => {
      record('standalone.emit');
    });
  jest
    .spyOn(ArchivedContainers, 'broadcastArchivedContainersChanged')
    .mockImplementation(() => {
      record('archived.broadcast');
    });

  return {
    effects,
    faults,
    record,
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
      } catch {
        rows = 'missing';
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
      } catch {
        archive = 'none';
      }
      const entryData = await stat(
        join(getWorktreeDataDir(workspace.id, entryId), 'marker'),
      ).then(
        () => true,
        () => false,
      );
      const liveChats = !(await chats.repository.scopeStorageMissing(scope));
      return { rows, archive, entryData, liveChats };
    },
    dispose: async (): Promise<void> => {
      try {
        await chats.dispose();
      } finally {
        if (!daemonRoute)
          legacyW5StorageControls().setAgentHostInProcessForTest(false);
      }
    },
  };
}
