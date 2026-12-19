/**
 * CAN-9998: a trace recorder for a Work Entry removal (the automatic
 * archive, `archiveWorkEntry`, and the manual delete, `deleteWorkEntry`).
 *
 * It spies on the modules the Electron removal files import, so the same
 * spies hold once their bodies run in core-runtime behind a host port, and
 * records each effect in order. The chat scope route is pinned per trace
 * (`in_process` or a scripted `daemon`); the capture, the archive commit
 * and the registry row removal are the real ones. The persisted-data
 * cleanup is a stand-in: the real one reaches the daemon's code graph, the
 * search worker and the browser store, and its own goldens pin it. The
 * stand-in records every option and keeps the on-disk effects `disk()`
 * reads (the live chats unless already wiped, and the entry's data).
 *
 * Install it after the test's workspace and rows exist, and dispose it in
 * the test's `finally`. Its spies are restored by the caller's
 * `jest.restoreAllMocks()`. The caller mocks
 * `services/desktop-structure-signal` with a factory, as the CAN-4476
 * equivalence golden does.
 */
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as SessionManager from '@canopy/core-runtime/node/agent/session';
import { createChatStateServiceFixture } from '../../../__tests__/helpers/chat-state-service-fixture';
import * as AgentSecrets from '../../../agent-secrets/lifecycle';
import * as Watchers from '../../../app-advisor/watchers';
import * as IoRunner from '../../../archive/archive-io-runner';
import { executeArchiveIoRequest } from '../../../archive/archive-io-engine';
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

const FENCE_EXPIRY = '2026-11-20T11:00:00.000Z';

export type RemovalRoute = 'in_process' | 'daemon';

/** The failures a trace can inject; each names where it fires. */
export interface RemovalFaults {
  /** `assertWorktreeCanBeRemoved` throws on this call (1-based). */
  activeWorkOnCall?: number;
  /** Listing the entry's live sessions throws. */
  sessionList?: Error;
  /** Each session's teardown cause mark throws. */
  causeMark?: Error;
  /** `destroyWorktreeSessions` rejects. */
  sessionDestroy?: Error;
  /** `resolveContainerRetentionDays` rejects. */
  retention?: Error;
  /** Inside the real capture, after its watcher cancel. */
  capture?: Error;
  /** `cleanupPersistedWorktreeData` rejects once. */
  cleanupOnce?: Error;
  /** The warnings `cleanupPersistedWorktreeData` returns. */
  cleanupWarnings?: readonly string[];
  /** The watcher cancellation commit after row removal rejects. */
  watcherCommit?: Error;
  /** The scripted daemon refuses the capture. */
  daemonCapture?: 'refused';
  /** The scripted daemon's wipe: throws, or answers `rejected`. */
  daemonWipe?: 'fails' | 'rejected';
  /** The scripted daemon's service fence complete throws. */
  daemonServiceComplete?: Error;
}

export interface RemovalOutcome {
  result?: unknown;
  error?: { class: string; message: string };
}

export interface RemovalDisk {
  /** The registry's row ids, or `missing`. */
  rows: readonly string[] | 'missing';
  /** `archived-containers/<id>/container.json`. */
  archive:
    | 'none'
    | { locked: boolean; chatCount: number; archivedChatCount: number };
  /** The entry's data directory. */
  entryData: boolean;
  /** The entry's live chat storage. */
  liveChats: boolean;
}

export interface RemovalTrace {
  readonly effects: string[];
  readonly faults: RemovalFaults;
  /** Records a caller's own effect, such as its admission or revalidation. */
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

/**
 * Records a removal of `entryId` from `workspace`. `sessions` are the entry's
 * live chat sessions; `chats` creates live chat storage for the entry first.
 * Under `in_process` main's queue is admitted unless `mainQueue` is false;
 * under `daemon` main holds no queue and no ChatStateService.
 */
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
  // Off while the stand-in cleanup runs: its effects are not the removal's.
  let recording = true;
  const record = (effect: string): void => {
    if (recording) effects.push(effect);
  };

  // Chats are created before the route is pinned, on the fixture's own
  // in-process route, as the S27b rows do. Canonical paths keep a custom
  // Bot's chats inside its folder, where its storage guard wants them.
  const chats = createChatStateServiceFixture({ canonicalPaths: true });
  if (options.chats !== false) await chats.createChat(scope);
  await mkdir(getWorktreeDataDir(workspace.id, entryId), { recursive: true });
  await writeFile(
    join(getWorktreeDataDir(workspace.id, entryId), 'marker'),
    'data',
  );

  // Sessions and active work.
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

  // The chat queue half: the real one, its commit and rollback recorded.
  const daemonRoute = route === 'daemon';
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

  // The pinned chat scope route.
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

  // The layout-mode hold, the data hold and the telemetry drain.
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

  // Retention and the real capture.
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

  // The stand-in cleanup records every option it is passed and keeps the two
  // effects `disk()` reads: the chat state task (skipped once the archive
  // wiped the chats) and the entry's data directory.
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

  // Past the commit point.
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
      return Promise.resolve();
    },
  } as unknown as ReturnType<typeof Watchers.getAppAdvisorWatcherService>);
  // The caller mocks the signal with a factory, and a namespace import of a
  // factory mock is a per-file copy: spy on the module its importers share.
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
    dispose: () => chats.dispose(),
  };
}
