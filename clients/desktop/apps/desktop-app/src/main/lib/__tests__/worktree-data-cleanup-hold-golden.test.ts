import { desktopWorkspaceAttachmentsHost } from '../../canopy-runtime/core-workspace-items-adapter';
import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as BackgroundServiceStatusModule from '@canopy/desktop-shared/lib/background-service-status';
import type * as WorktreeFenceKey from '@canopy/core-runtime/node/filesystem/worktree-fence-key';
import type * as RuntimeErrors from '@canopy/core-runtime/runtime/errors';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  loadFolderEntryCommit,
  type FolderEntryCommit,
} from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { panelLayoutModeTargetExists } from '@canopy/core-runtime/node/panels/panel-layout-target-exists';
import { withContainedFile } from '@canopy/core-runtime/node/path-safety';
import { runWithCapturedWorktreeKeys } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { removePersistedWorktreeDataDirectory } from '@canopy/desktop-shared/node/lib/worktree-data-cleanup';
import {
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ChatCoreMutation,
  type SingleRepoSidebarItem,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import type {
  CoreMutationFencePublishParams,
  CoreMutationFencePublishResult,
} from '@canopy/protocol/canopy-core';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { partitionSplitPreviewItems } from '@canopy/core-runtime/node/workspace/split-temporary-preview';
import { createMutationFenceRegistry } from '../../../../../core-daemon/src/mutation-fence';
import {
  createChatStateServiceFixture,
  stubDaemonChatScopeWrite,
} from '../../__tests__/helpers/chat-state-service-fixture';
import type * as InProcessPlanWrites from '../../__tests__/helpers/in-process-plan-writes';
import { runAsLocalFenceHolder } from '../../app-advisor/local-fence-holder';
import {
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
  type ChatScopeDeletion,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as scopeRoutes from '../../canopy-runtime/daemon-chat-scope-route';
import {
  CHAT_SCOPE_WRITES_UNSERVED_REASON,
  createChatScopeRoute,
  type ChatScopeRoute,
  type DaemonChatScopeWrite,
} from '../../canopy-runtime/daemon-chat-scope-route';
import {
  createChatScopeSplitRoute,
  setChatScopeSplitRouteForTests,
  type ChatScopeSplitRoute,
} from '../../canopy-runtime/daemon-chat-scope-split-route';
import type * as DaemonChatSessionsRoute from '../../canopy-runtime/daemon-chat-sessions-route';
import { destructiveJournalTransport } from '../../canopy-runtime/daemon-destructive-journal-client';
import {
  connectSplitLockFences,
  createSplitLockFencePublisher,
  ownerFenceSession,
  type FenceActivityFrame,
  type FenceOwnerClient,
  type FenceOwnerSession,
  type SplitLockFencePublisher,
  type SplitLockFencePublisherOptions,
} from '../../canopy-runtime/daemon-split-lock-fences';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import type { ElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { createDesktopWorkspaceCommitEventHandlers } from '../../canopy-runtime/workspace-commit-event-handlers';
import { createWorkspaceCommitEventBinding } from '../../canopy-runtime/workspace-commit-events';
import * as ledgerLifecycle from '../../ledger/lifecycle';
import type * as DaemonPanelLayoutRouteModule from '../../panels/daemon-panel-layout-route';
import {
  panelLayoutModePersistenceStore,
  setModeOutboxRawReaderForTests,
} from '../../panels/layout-mode-persistence';
import * as chatStateModule from '../../services/chat-state-service';
import { ChatStateV2Backend } from '../../services/chat-state-v2-backend';
import { installSplitLockKeyResolver } from '../../services/split-lock-keys';
import {
  acquireSplitLock,
  getSplitLockedWorktrees,
  releaseSplitLock,
  setSplitLockKeyResolver,
} from '../../services/split-lock-service';
import { getTelemetrySyncService } from '../../services/telemetry-sync-service';
import * as archiveCapture from '../archived-container-capture';
import { ChatStorageV2 } from '../chat-storage-v2';
import {
  __resetWorkEntryFileCachesForTests,
  readExistingWorkEntriesFileStrict,
  readExistingWorkEntryIdentityStrict,
} from '../cowork-work-entries-file';
import type * as DetectedWriteRoute from '../daemon-plan-detected-write-route';
import { clearDetectedPlansOnDaemon } from '../daemon-plan-detected-write-route';
import { writePlanRecordOnDaemon } from '../daemon-plan-write-route';
import {
  answerUncertainDirectoryDeletions,
  beginDirectoryDeletion,
} from '../directory-effect-admission';
import { reconcileTrackedWorkspaceWorktrees } from '../github-poller';
import {
  getPlanExploreRegistryFilePath,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorkEntriesFilePath,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorktreeAttachmentsDir,
  getWorktreeDir,
  w5RecordReadPaths,
} from '../paths';
import { removePlanExploreChat } from '../plan-explore-cleanup';
import {
  createTrackedPlan,
  readTrackedPlansFileForIndex,
} from '../plan-persistence';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
  resolveTrackedPlansFilePath,
} from '../resolve-worktree';
import {
  previewSplitTemporaryWorkspaceWorktree,
  reconcilePendingDaemonSplitsForStartup,
  splitTemporaryWorkspaceWorktree,
  type SplitTemporaryWorkspaceExecutionHooks,
} from '../split-temporary-workspace';
import * as splitItems from '../split-temporary-workspace-items';
import {
  finalizeSplitChatsAndPlansMigration,
  migrateSplitChatsAndPlans,
  partitionSplitWorktreeItems,
  readPendingDaemonSplitRecord,
  reconcilePendingDaemonSplitItems,
  setPendingSplitWriteHookForTests,
  setSplitDirectoryFlushForTests,
  undoSplitChatsAndPlansMigration,
  type SplitWorktreeItemsAnalysis,
} from '../split-temporary-workspace-items';
import * as splitRecords from '../split-temporary-workspace-records';
import {
  destructiveStep,
  withDestructiveLifecycle,
} from '../w5-destructive-recovery';
import {
  acquireWorkspacePanelLayoutCleanupHolds,
  removeWorkspaceNonW5Children,
} from '../w5-workspace-directory-removal';
import { archiveWorkEntry } from '../work-entry-archive';
import { deleteWorkEntry } from '../work-entry-delete';
import * as projectRuntime from '../project-worktree-runtime';
import * as workspaceRuntime from '../workspace-worktree-runtime';
import {
  readWorkspaceWorktrees,
  restoreWorkspaceWorktrees,
} from '../workspace-persistence';
import { registerWorkspaceTypes } from '../workspace-registry';
import * as workspaceService from '../workspace-service';
import { listWorkspaceItems } from '../workspace-service';
import type * as WorkspaceTargetExclusion from '../workspace-target-exclusion';
import {
  resetWorkspaceTargetExclusionsForTests,
  setWorkspaceTargetHoldConfirmer,
  withWorkspaceTargetArchiveDrain,
} from '../workspace-target-exclusion';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import {
  cleanupPersistedWorktreeData,
  rollbackWorkEntryWithCleanupHolds,
} from '../worktree-data-cleanup';
import * as worktreeDataPurgeQueue from '../worktree-data-purge-queue';
import {
  hasConfirmedWorktreeDataHold,
  holdWorktreeDataForCleanup,
  listWorktreePageThroughCore,
  pendingWorktreeDataPurges,
  queueWorktreeDataPurge,
  requestWorktreeDataPurgeSweep,
  setPanelLayoutModeFolderCommitForTests,
  setPostCommitPurgeSweepForTests,
  sweepPendingWorktreeDataPurges,
  type ListWorktreePage,
} from '../worktree-data-purge-queue';
import {
  acquireWorktreePanelLayoutCleanupHold,
  getWorktreeItemStore,
  removeWorktreeDataDirectoryPreservingPanelLayout,
} from '../worktree-item-store';
import { retryWorktreeHealthCheck } from '../worktree-health';
import { reconcileExternalWorktreeSnapshot } from '../worktree-registry-reconciliation';
import * as worktreeRepair from '../worktree-repair';
import { inReleaseBuild } from './fixtures/release-build-error';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';

const mockHeld = new Map<string, number>();
let mockPanelLayoutCleanup:
  | ((workspaceId: string, worktreeId: string, key: string) => Promise<void>)
  | null = null;
let mockCancelFails = false;
let mockLatched = false;
let mockSessionsServed = true;
let mockRunningChats: () => Promise<string[]> = () => Promise.resolve([]);

jest.mock('../daemon-plan-write-route', () => {
  const route = jest
    .requireActual<typeof InProcessPlanWrites>(
      '../../__tests__/helpers/in-process-plan-writes',
    )
    .inProcessPlanWriteRoute();
  return {
    ...route,
    writePlanRecordOnDaemon: jest.fn(route.writePlanRecordOnDaemon),
  };
});
jest.mock('../daemon-plan-detected-write-route', () => {
  const { CanopyOperationError: Refusal } = jest.requireActual<
    typeof RuntimeErrors
  >('@canopy/core-runtime/runtime/errors');
  return {
    ...jest.requireActual<typeof DetectedWriteRoute>(
      '../daemon-plan-detected-write-route',
    ),
    clearDetectedPlansOnDaemon: jest.fn(
      jest
        .requireActual<typeof InProcessPlanWrites>(
          '../../__tests__/helpers/in-process-plan-writes',
        )
        .inProcessDetectedPlanClear((key) => {
          if (!mockHeld.get(key))
            throw new Refusal({
              kind: 'failed_precondition',
              message:
                "This worktree's data is not being deleted, so nothing was changed.",
              retry: { kind: 'never' },
            });
        }),
    ),
  };
});
jest.mock('../workspace-target-exclusion', () => {
  const actual = jest.requireActual<typeof WorkspaceTargetExclusion>(
    '../workspace-target-exclusion',
  );
  const { worktreeDataFenceKey } = jest.requireActual<typeof WorktreeFenceKey>(
    '@canopy/core-runtime/node/filesystem/worktree-fence-key',
  );
  return {
    ...actual,
    setWorkspaceTargetHoldConfirmer: (
      confirm: Parameters<typeof actual.setWorkspaceTargetHoldConfirmer>[0],
    ): ReturnType<typeof actual.setWorkspaceTargetHoldConfirmer> =>
      actual.setWorkspaceTargetHoldConfirmer(
        async (projectId, worktreeId, hold) => {
          const release = await confirm(projectId, worktreeId, hold);
          if (hold !== 'dataCleanup') return release;
          const key = worktreeDataFenceKey(projectId, worktreeId);
          mockHeld.set(key, (mockHeld.get(key) ?? 0) + 1);
          let released = false;
          return (): void => {
            if (!released) {
              released = true;
              mockHeld.set(key, (mockHeld.get(key) ?? 1) - 1);
            }
            release();
          };
        },
      ),
  };
});
jest.mock('../../panels/daemon-panel-layout-route', () => ({
  ...jest.requireActual<typeof DaemonPanelLayoutRouteModule>(
    '../../panels/daemon-panel-layout-route',
  ),
  cleanupWorktreePanelLayoutInDaemon: (
    workspaceId: string,
    worktreeId: string,
    key: string,
  ): Promise<void> =>
    mockPanelLayoutCleanup?.(workspaceId, worktreeId, key) ?? Promise.resolve(),
}));
jest.mock('../worktree-live-cleanup', () => ({
  cleanupLiveWorktreeState: (): Promise<void> => Promise.resolve(),
  purgeLiveWorktreeObservabilityData: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../chat-search/service', () => ({
  getChatSearchService: (): object => ({
    deleteWorktreeDocs: (): Promise<void> => Promise.resolve(),
    worktreeContainerPurged: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('../../plugins/plugin-cleanup', () => ({
  cleanupWorktreeChatPluginDirs: (): void => undefined,
}));
jest.mock('../../app-advisor/watchers', () => ({
  getAppAdvisorWatcherService: (): object => ({
    cancelLocalScope: (): Promise<void> =>
      mockCancelFails
        ? Promise.reject(new Error('Watcher cancellation failed.'))
        : Promise.resolve(),
    commitLocalScopeCancellation: (): Promise<void> => Promise.resolve(),
    releaseLocalScopeFence: (): Promise<void> => Promise.resolve(),
    handleChatTerminalEvent: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('../../browser/browser-profile-lifecycle', () => ({
  retireRemovedBrowserTask: (): Promise<void> => Promise.resolve(),
  prepareTaskBrowserRetirement: (): Promise<string> => Promise.resolve('op-1'),
  abortTaskBrowserRetirement: (): Promise<void> => Promise.resolve(),
  commitTaskBrowserRetirement: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../canopy-runtime/daemon-chat-sessions-route', () => {
  const actual = jest.requireActual<typeof DaemonChatSessionsRoute>(
    '../../canopy-runtime/daemon-chat-sessions-route',
  );
  return {
    ...actual,
    readDaemonChatActiveSessions: async (
      scope: Parameters<typeof actual.readDaemonChatActiveSessions>[0],
    ): Promise<object | null> =>
      mockSessionsServed
        ? { activeChatIds: await mockRunningChats(), sessions: [] }
        : actual.readDaemonChatActiveSessions(scope, {
            route: () => 'in_process',
          }),
  };
});
jest.mock('../../canopy-runtime/electron-daemon-health', () => {
  const { INITIAL_BACKGROUND_SERVICE_STATUS } = jest.requireActual<
    typeof BackgroundServiceStatusModule
  >('@canopy/desktop-shared/lib/background-service-status');
  const health: ElectronDaemonHealth = {
    getStatus: () => INITIAL_BACKGROUND_SERVICE_STATUS,
    getRecoverySequence: () => 0,
    onStatusChanged: () => () => undefined,
    observe: () => undefined,
    setConsumerEnabled: () => undefined,
    isConsumerEnabled: () => false,
    retry: () => Promise.resolve(INITIAL_BACKGROUND_SERVICE_STATUS),
    noteFallback: () => undefined,
    isLatched: () => mockLatched,
    requireRestart: () => undefined,
    noteBackupWarning: () => undefined,
    noteSettingsHeld: () => undefined,
    noteOwnLogin: () => undefined,
    noteOperationTrackingLost: () => undefined,
    noteSecurityTools: () => undefined,
    noteSecurityPolicyLikely: () => undefined,
    beginRecovery: () => undefined,
    recovery: new AbortController().signal,
    getHold: () => 'none',
    getRetrySequence: () => 0,
    setAutomaticRetry: () => () => undefined,
    endAutomaticRetry: () => undefined,
    retryNow: () => undefined,
    stop: () => undefined,
  };
  return { getElectronDaemonHealth: (): ElectronDaemonHealth => health };
});
jest.mock('../../canopy-runtime/electron-daemon-owner', () => ({
  daemonOwnerLifetime: (): AbortSignal => new AbortController().signal,
  getDaemonOwnerSession: (): unknown => undefined,
  isDaemonOwnerUnavailable: (): boolean => false,
  isDaemonPipelineOwnerPossible: (): boolean => true,
  onDaemonOwnerQuit: (): void => undefined,
}));

const PROJECT = 'fence-project';
const WORKTREE = 'fence-worktree';
const LIVE = '22222222-2222-4222-8222-222222222222';
const TASK = '44444444-4444-4444-8444-444444444444';
const CREATED_AT = '2026-12-18T00:00:00.000Z';
const HELD = `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`;
const CLEARED = 'release dataCleanup plans=false detected=false';
const NOT_REMOVED = 'Some deleted worktree data could not be removed again.';

let root: string;
let priorRoot: string | undefined;
let undoConfirmer: () => void = () => undefined;
let listed: readonly string[] | undefined;
const undo: Array<() => unknown> = [];

const inWorkspace = (projectId: string, ...parts: string[]): string =>
  join(root, 'workspaces', projectId, ...parts);
const plansFile = (key = WORKTREE): string =>
  inWorkspace(PROJECT, 'plans', `${key}.json`);
const detectedFile = (key = WORKTREE): string =>
  inWorkspace(PROJECT, 'detected-plans', `${key}.json`);
const dataFile = (
  projectId: string,
  key: string,
  name = 'panel-layout.json',
): string => inWorkspace(projectId, 'worktree-data', key, name);

function put(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}

const workEntries = (ids: string[]): object => ({
  version: 1,
  entries: ids.map((id) => ({ id, createdAt: CREATED_AT })),
});

function putIndex(...workspaces: Array<{ id: string; type: string }>): void {
  put(getWorkspaceIndexFilePath(), {
    version: 1,
    workspaces: workspaces.map(({ id, type }) => ({
      id,
      type,
      name: id,
      color: 'blue',
      collapsed: false,
      order: 0,
    })),
  });
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

function initRepository(path: string): void {
  put(join(path, 'README.md'), '# Readme');
  git(path, 'init', '-b', 'main');
  git(path, 'config', 'user.email', 'test@canopy.local');
  git(path, 'config', 'user.name', 'Canopy Test');
  git(path, 'add', '.');
  git(path, 'commit', '-m', 'init');
}

function seed(key = WORKTREE): void {
  put(plansFile(key), { version: 1, plans: [] });
  put(detectedFile(key), { version: 1, entries: [] });
}

const left = (key = WORKTREE): string =>
  `plans=${existsSync(plansFile(key))} detected=${existsSync(detectedFile(key))}`;

const entryOf = (
  worktreeId = WORKTREE,
  projectId = PROJECT,
): Record<string, string> => ({
  projectId,
  worktreeId,
  storageKey: worktreeId,
  checkoutName: worktreeId,
});

function confirmHolds(
  confirm: Parameters<typeof setWorkspaceTargetHoldConfirmer>[0],
): void {
  undoConfirmer();
  undoConfirmer = setWorkspaceTargetHoldConfirmer(confirm);
}

function recordHolds(): string[] {
  const events: string[] = [];
  confirmHolds((projectId, worktreeId, hold) => {
    events.push(`hold ${hold} ${projectId}/${worktreeId} ${left()}`);
    return Promise.resolve(() => {
      events.push(`release ${hold} ${left()}`);
    });
  });
  return events;
}

const refuseHolds = (): void =>
  confirmHolds(() =>
    Promise.reject(new Error('The daemon owner session is gone.')),
  );

const unavailable = (message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'never' },
  });

function stopDetectedClearOnce(): void {
  mockLatched = true;
  jest
    .mocked(clearDetectedPlansOnDaemon)
    .mockImplementationOnce(
      jest.requireActual<typeof DetectedWriteRoute>(
        '../daemon-plan-detected-write-route',
      ).clearDetectedPlansOnDaemon,
    );
}

const page = (
  worktreeIds: readonly string[],
  nextCursor: string | null = null,
  collectionRevision = 1,
): ReturnType<ListWorktreePage> =>
  Promise.resolve({ worktreeIds, nextCursor, collectionRevision });
const listedPage: ListWorktreePage = () =>
  listed === undefined
    ? Promise.reject(new Error('No worktree listing.'))
    : page(listed);
const sweep = (list = listedPage): Promise<void> =>
  sweepPendingWorktreeDataPurges(list);
const queue = (
  worktreeId = WORKTREE,
  projectId = PROJECT,
  extra: object = {},
): Promise<void> => queueWorktreeDataPurge({ projectId, worktreeId, ...extra });

const layoutLeavesDaemon = (): void => {
  mockPanelLayoutCleanup = (workspaceId, _worktreeId, key): Promise<void> =>
    Promise.resolve(rmSync(dataFile(workspaceId, key), { force: true }));
};
const layoutStaysInDaemon = (): void => {
  mockPanelLayoutCleanup = (): Promise<void> =>
    Promise.reject(unavailable('Daemon unavailable.'));
};

let scopeOps: string[] = [];
let fenceIds: string[] = [];
let revoked: string[] = [];
let failScopeOp: (op: string) => Error | undefined = () => undefined;

function scopeOp(operation: string, params: object): string {
  const name = operation.slice(operation.lastIndexOf('.') + 1);
  if ('fence' in params)
    return `${name} ${String(params.fence)}${'teardownLiveTurns' in params ? ' ending turns' : ''}`;
  return 'wipe' in params && params.wipe === true ? 'wipe' : name;
}
const daemonScopeWrite: DaemonChatScopeWrite = (operation, params, attempt) => {
  const op = scopeOp(operation, params);
  scopeOps.push(op);
  if ('fenceId' in params) fenceIds.push(String(params.fenceId));
  const failure = failScopeOp(op);
  if (failure === undefined)
    return stubDaemonChatScopeWrite(operation, params, attempt);
  attempt.markReached();
  attempt.markDispatched();
  return Promise.reject(failure);
};
const scopeRoute = (
  type: 'single-repo' | 'cowork' | null = 'single-repo',
  daemon = daemonScopeWrite,
): ChatScopeRoute =>
  createChatScopeRoute({
    route: () => 'daemon',
    platform: () => 'darwin',
    workspaceType: () => type,
    registryComplete: () => true,
    hasCodeReviewRow: () => false,
    daemon,
  });
const scopeDeletion = (route = scopeRoute()): ChatScopeDeletion =>
  createChatScopeDeletion({
    route: () => route,
    revokeScopeSecrets: ({ projectId, worktreeId }) => {
      revoked.push(`${projectId}/${worktreeId}`);
      return Promise.resolve();
    },
  });
type ScopeCode = 'core.chat.scope.tooLarge' | 'core.chat.scope.fenceNotFound';
const refusal = (
  kind: 'not_found' | 'resource_exhausted' | 'failed_precondition',
  extra: { code?: ScopeCode; details?: Record<string, string> },
): CanopyOperationError =>
  new CanopyOperationError({
    kind,
    message: 'The background service said no.',
    retry: { kind: 'never' },
    ...extra,
  });

function spied<T extends { mockRestore(): void }>(spy: T): T {
  undo.push(() => spy.mockRestore());
  return spy;
}

let nativeBuildDir: string | undefined;
let nativeFolderCommit: FolderEntryCommit | undefined;

beforeAll(() => {
  const os = hostOperatingSystem();
  if (os === null) return;
  nativeBuildDir = mkdtempSync(join(tmpdir(), 'canopy-purge-owned-child-'));
  const addonPath = join(nativeBuildDir, 'core-owned-child.node');
  execFileSync(
    process.execPath,
    [resolve('scripts/build-owned-child.mjs'), '--out', addonPath],
    { stdio: 'pipe' },
  );
  nativeFolderCommit = loadFolderEntryCommit(os, addonPath);
}, 60_000);

afterAll(() => {
  if (nativeBuildDir === undefined) return;
  rmSync(nativeBuildDir, { recursive: true, force: true });
});

beforeEach(() => {
  priorRoot = process.env.CANOPY_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'data-cleanup-hold-'));
  process.env.CANOPY_DATA_DIR = root;
  registerWorkspaceTypes(new Map());
  resetWorkspaceTargetExclusionsForTests();
  mockLatched = false;
  mockCancelFails = false;
  mockSessionsServed = true;
  mockPanelLayoutCleanup = null;
  mockRunningChats = (): Promise<string[]> => Promise.resolve([]);
  listed = undefined;
  scopeOps = [];
  fenceIds = [];
  revoked = [];
  failScopeOp = (): undefined => undefined;
  setChatScopeDeletionForTests(scopeDeletion());
  setPanelLayoutModeFolderCommitForTests(nativeFolderCommit ?? null);
  seed();
});

afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
  setChatScopeDeletionForTests();
  setPanelLayoutModeFolderCommitForTests(null);
  setModeOutboxRawReaderForTests(null);
  panelLayoutModePersistenceStore.resetForTests();
  undoConfirmer();
  undoConfirmer = (): void => undefined;
  registerWorkspaceTypes(new Map());
  if (priorRoot === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = priorRoot;
  rmSync(root, { recursive: true, force: true });
});

describe('deleting the data of a removed worktree', () => {
  it('holds the data on the background service from before the removal until after it', async () => {
    mockLatched = true;
    const events = recordHolds();
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
    expect(events).toEqual([HELD, CLEARED]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    expect(scopeOps).toEqual([
      'begin service',
      'begin service',
      'begin storage',
      'wipe',
      'complete',
      'complete',
    ]);
    expect(revoked).toEqual([`${PROJECT}/${WORKTREE}`]);
  });

  it('removes only the files under the key an older worktree was stored with, now or in a later sweep', async () => {
    const captured = {
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: 'legacy-key',
      checkoutName: 'legacy-checkout',
    };
    recordHolds();
    seed('legacy-key');
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE, { captured });
    expect([left('legacy-key'), left()]).toEqual([
      'plans=false detected=false',
      'plans=true detected=true',
    ]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

    registerWorkspaceTypes(new Map([['cowork-project', 'cowork']]));
    await queue('home', 'cowork-project');
    await runWithCapturedWorktreeKeys(captured, () => queue());
    seed('legacy-key');
    listed = [LIVE];
    await sweep();
    expect([left('legacy-key'), left()]).toEqual([
      'plans=false detected=false',
      'plans=true detected=true',
    ]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it.each([
    ['refuses the hold', refuseHolds, 'nothing was changed'],
    ['is not there', (): void => undefined, 'nothing was changed'],
    [
      'stops under the hold',
      (): void => {
        recordHolds();
        stopDetectedClearOnce();
      },
      "They'll be removed automatically once it's back.",
    ],
  ])(
    'leaves detected plans for a later sweep when the background service %s, and says so when it cannot',
    async (_service, fail, warning) => {
      fail();
      const warnings = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
      expect(left()).toBe('plans=false detected=true');
      expect(warnings.join()).toContain(warning);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf()]);

      mockLatched = false;
      listed = [LIVE];
      const events = recordHolds();
      await sweep();
      expect(events).toEqual([
        `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
        CLEARED,
      ]);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

      seed();
      undoConfirmer();
      rmSync(join(root, 'worktree-data-purges.json'), { force: true });
      mkdirSync(join(root, 'worktree-data-purges.json'));
      fail();
      const unscheduled = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
      expect(left()).toBe('plans=false detected=true');
      expect(unscheduled).toContain(
        "Failed to remove detected plans for this worktree: Couldn't remove these detected plans, and couldn't schedule their removal for later.",
      );
      expect(unscheduled.join()).not.toContain('removed automatically');
    },
  );

  it('keeps a damaged detected-plans file as it is, for good', async () => {
    writeFileSync(detectedFile(), '{bad');
    recordHolds();
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
    expect(readFileSync(detectedFile(), 'utf8')).toBe('{bad');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('keeps everything when the removal stops before it deletes, then and in the next sweep', async () => {
    refuseHolds();
    mockCancelFails = true;
    await expect(
      cleanupPersistedWorktreeData(PROJECT, WORKTREE),
    ).rejects.toThrow('Watcher cancellation failed.');
    recordHolds();
    listed = [WORKTREE];
    await sweep();
    expect(left()).toBe('plans=true detected=true');
  });
});

describe('wiping the chats of a removed worktree, which only the background service does', () => {
  const scope = { projectId: PROJECT, worktreeId: WORKTREE };
  const LOST = {
    payload: { code: 'core.chat.scope.fenceNotFound' as const },
  };

  it.each<[string, string, Error, unknown]>([
    [
      'refuses the wipe',
      'wipe',
      refusal('resource_exhausted', { code: 'core.chat.scope.tooLarge' }),
      { payload: { code: 'core.chat.scope.tooLarge' } },
    ],
    [
      'leaves the outcome of the wipe unknown',
      'wipe',
      new CanopyOutcomeUnknownError(),
      { name: 'CanopyOutcomeUnknownError' },
    ],
    [
      'only fails to end its hold after the wipe',
      'complete',
      new Error('The hold was not ended.'),
      undefined,
    ],
  ])(
    'removes the rest and the secrets of the chats only after a confirmed wipe, when the service %s',
    async (_how, failing, failure, thrown) => {
      let failures = 0;
      failScopeOp = (op): Error | undefined =>
        op === failing && (failures += 1) <= 2 ? failure : undefined;
      const cleanup = cleanupPersistedWorktreeData(PROJECT, WORKTREE);
      if (thrown === undefined) await cleanup;
      else await expect(cleanup).rejects.toMatchObject(Object(thrown));
      expect(scopeOps).toContain('abort');
      expect(existsSync(plansFile())).toBe(thrown !== undefined);
      expect(revoked).toEqual(
        thrown === undefined ? [`${PROJECT}/${WORKTREE}`] : [],
      );
    },
  );

  it('refuses to delete the chats of a worktree no service serves, and cleans up the rest without a hold', async () => {
    const unserved = scopeDeletion(scopeRoute(null));
    await expect(unserved.deleteScope(scope)).rejects.toMatchObject({
      payload: { details: { reason: CHAT_SCOPE_WRITES_UNSERVED_REASON } },
    });
    await expect(
      unserved.runWithScopeDeletion(scope, () => Promise.resolve('ran')),
    ).resolves.toBe('ran');
    expect([scopeOps, revoked]).toEqual([[], []]);
  });

  it.each([
    'The background service cannot be reached.',
    'An agent process here was told to stop but is still running: claude (PID 42). Quit it, then try again.',
  ])(
    'removes nothing when the service refuses its hold: %s',
    async (message) => {
      const refusing = scopeRoute('single-repo', () =>
        Promise.reject(unavailable(message)),
      );
      const remove = jest.fn(() => Promise.resolve());
      await expect(
        scopeDeletion(refusing).runWithScopeDeletionLifecycle(scope, remove),
      ).rejects.toThrow(message);
      expect(remove).not.toHaveBeenCalled();
    },
  );

  const STEPS = [
    'canonical-row-removal',
    'browser-retirement',
    'watcher-commit',
    'temporary-workspace-cleanup',
  ] as const;
  it.each<[string, number, string | undefined]>([
    ['it holds to the end', STEPS.length, undefined],
    ['it is lost after the second step', 2, 'browser-retirement'],
    ['it is lost while the first step is written down', 0, 'journal'],
  ])(
    'ends running turns, then checks its hold on the chats before every step of a removal when %s',
    async (_when, steps, lostAt) => {
      undo.push(await installRoutedW5GoldenStore());
      const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      setDesktopCanopyRuntime(runtime);
      undo.push(async () => {
        setDesktopCanopyRuntime(null);
        await runtime.shutdown();
      });
      let held = true;
      failScopeOp = (op): Error | undefined =>
        op === 'flush' && !held
          ? refusal('not_found', LOST.payload)
          : undefined;
      const write = destructiveJournalTransport.write.bind(
        destructiveJournalTransport,
      );
      spied(
        jest.spyOn(destructiveJournalTransport, 'write'),
      ).mockImplementation(async (params) => {
        const saved = await write(params);
        if (
          lostAt === 'journal' &&
          params.change.kind === 'put' &&
          params.change.bytes.includes(`"${STEPS[0]}"`)
        )
          held = false;
        return saved;
      });
      let fenceId: unknown;
      const renewals: unknown[] = [];
      const daemon: DaemonChatScopeWrite = async (
        operation,
        params,
        attempt,
      ) => {
        if (operation === 'core.chat.scope.flush') renewals.push(params);
        const result = await daemonScopeWrite(operation, params, attempt);
        if (operation === 'core.chat.scope.deletion.begin')
          fenceId = Reflect.get(Object(result), 'fenceId');
        return result;
      };
      const deletion = scopeDeletion(scopeRoute('single-repo', daemon));
      const removal = deletion.runWithScopeDeletionLifecycle(scope, () =>
        withDestructiveLifecycle(
          {
            operation: 'worktree-delete',
            workspaceId: PROJECT,
            worktreeId: WORKTREE,
            createdAt: CREATED_AT,
            capturedKeys: {
              storageKey: 'legacy-key',
              checkoutName: 'legacy-checkout',
            },
            allowMissingRow: true,
            readCreatedAt: () =>
              Promise.resolve(scopeOps.includes(STEPS[0]) ? null : CREATED_AT),
          },
          async () => {
            for (const step of STEPS)
              await destructiveStep(
                step,
                () => {
                  scopeOps.push(step);
                  if (step === lostAt) held = false;
                  return Promise.resolve();
                },
                step === STEPS[0],
              );
          },
        ),
      );
      if (lostAt === undefined) await removal;
      else await expect(removal).rejects.toMatchObject(LOST);
      const [begin, ...ops] = scopeOps;
      expect(begin).toBe('begin service ending turns');
      expect(ops.filter((op) => op !== 'flush')).toEqual([
        ...STEPS.slice(0, steps),
        lostAt === undefined ? 'complete' : 'abort',
      ]);
      expect(
        STEPS.slice(0, steps).map((step) => ops[ops.indexOf(step) - 1]),
      ).toEqual(STEPS.slice(0, steps).map(() => 'flush'));
      expect(new Set(fenceIds).size).toBe(1);
      expect(fenceId).toEqual(expect.any(String));
      expect(renewals.length).toBeGreaterThan(0);
      for (const renewal of renewals)
        expect(renewal).toMatchObject({ scope, fenceId });
    },
    60_000,
  );
});

describe('sweeping data that was queued for removal', () => {
  const listFile = (): string => w5RecordReadPaths.worktrees(PROJECT);

  it.each<[string, () => ListWorktreePage, string?]>([
    [
      'the worktree is listed again',
      () => (): Promise<worktreeDataPurgeQueue.WorktreeListPage> =>
        page([WORKTREE]),
    ],
    [
      'the list says a row was unreadable',
      () => (): Promise<{ worktreeIds: string[]; nextCursor: null }> =>
        Promise.resolve({ worktreeIds: [LIVE], nextCursor: null }),
    ],
    [
      'the list fails',
      () => (): Promise<worktreeDataPurgeQueue.WorktreeListPage> =>
        Promise.reject(new Error('The workspace list is down.')),
    ],
    [
      'a later page of the list fails',
      () =>
        (_id, cursor): Promise<worktreeDataPurgeQueue.WorktreeListPage> =>
          cursor === undefined
            ? page([LIVE], 'page-2')
            : Promise.reject(new Error('The workspace list is down.')),
    ],
    [
      'the list changes between its pages',
      () =>
        (_id, cursor): Promise<worktreeDataPurgeQueue.WorktreeListPage> =>
          cursor === undefined ? page([LIVE], 'page-2') : page([], null, 2),
    ],
    [
      'the list repeats a page',
      (): ListWorktreePage => {
        const cursors = ['a', 'b', 'a', null];
        return () => page([LIVE], cursors.shift() ?? null);
      },
    ],
    [
      'the list runs past 1000 pages',
      () =>
        (_id, cursor): Promise<worktreeDataPurgeQueue.WorktreeListPage> => {
          const number = Number(cursor ?? 0) + 1;
          return page([LIVE], number > 1000 ? null : String(number));
        },
    ],
    [
      'an empty list has no file behind it',
      () => (): Promise<worktreeDataPurgeQueue.WorktreeListPage> => page([]),
    ],
    [
      'the file behind an empty list is cut short',
      () => (): Promise<worktreeDataPurgeQueue.WorktreeListPage> => page([]),
      '{"version":2,"worktrees":',
    ],
    [
      'the file behind an empty list names a worktree',
      () => (): Promise<worktreeDataPurgeQueue.WorktreeListPage> => page([]),
      `{"version":2,"worktrees":[{"uuid":"${LIVE}"}]}`,
    ],
  ])('keeps it while %s', async (_reason, list, file = '') => {
    if (file) put(listFile(), file);
    await queue();
    const events = recordHolds();
    await sweep(list());
    expect(events).toEqual([]);
    expect(left()).toBe('plans=true detected=true');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf()]);
  });

  it('looks again under the hold and keeps a worktree that came back, then removes the last one once its list is verified empty', async () => {
    await queue();
    const events = recordHolds();
    const pages = [[LIVE], [WORKTREE]];
    await sweep(() => page(pages.shift() ?? []));
    expect(events.splice(0)).toEqual([
      HELD,
      'release dataCleanup plans=true detected=true',
    ]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf()]);

    put(listFile(), { version: 2, worktrees: [] });
    await sweep(() => page([]));
    expect(events).toEqual([HELD, CLEARED]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it("keeps a worktree whose row the app's own list cannot read", async () => {
    const repoPath = join(root, 'repo');
    mkdirSync(repoPath);
    putIndex({ id: PROJECT, type: 'single-repo' });
    put(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type: 'single-repo',
      repoPath,
    });
    undo.push(await installRoutedW5GoldenStore());
    const { createDesktopRuntime } =
      await import('../../canopy-runtime/desktop-runtime');
    const { setDesktopCanopyRuntime } =
      await import('../../canopy-runtime/desktop-runtime-access');
    const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    setDesktopCanopyRuntime(runtime);
    undo.push(() => {
      setDesktopCanopyRuntime(null);
      return runtime.shutdown();
    });
    const row = (uuid: string, branchName: unknown): object => ({
      uuid,
      displayName: uuid,
      branchName,
      createdAt: CREATED_AT,
    });
    await restoreWorkspaceWorktrees(
      PROJECT,
      standIn<WorktreeData[]>([row(LIVE, 'live'), row(TASK, 42)]),
    );
    await queue(TASK);
    seed(TASK);
    const events = recordHolds();
    await sweep(listWorktreePageThroughCore);
    expect(events).toEqual([]);
    expect(left(TASK)).toBe('plans=true detected=true');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf(TASK)]);
  }, 60_000);

  it('clears tracked and detected plans separately, reports each failure and keeps what is left for the next sweep', async () => {
    const write = jest.mocked(writePlanRecordOnDaemon);
    const clear = jest.mocked(clearDetectedPlansOnDaemon);
    const plansFail = unavailable('The plans clear failed.');
    const detectedFail = unavailable('The detected clear failed.');
    listed = [LIVE];
    await queue();
    recordHolds();

    write.mockRejectedValueOnce(plansFail);
    clear.mockRejectedValueOnce(detectedFail);
    await expect(sweep()).rejects.toMatchObject({
      errors: [{ errors: [plansFail, detectedFail] }],
    });
    expect(left()).toBe('plans=true detected=true');

    clear.mockRejectedValueOnce(detectedFail);
    await expect(sweep()).rejects.toThrow(NOT_REMOVED);
    expect(left()).toBe('plans=false detected=true');

    seed();
    write.mockRejectedValueOnce(plansFail);
    await expect(sweep()).rejects.toThrow(NOT_REMOVED);
    expect(left()).toBe('plans=true detected=false');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf()]);

    await sweep();
    expect(left()).toBe('plans=false detected=false');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('sweeps once more for what was queued while a sweep ran', async () => {
    listed = [LIVE];
    recordHolds();
    let release = (): void => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const slowPage: ListWorktreePage = async (projectId, cursor) => {
      await held;
      return listedPage(projectId, cursor);
    };
    await queue('first');
    const first = requestWorktreeDataPurgeSweep(slowPage);
    await queue();
    const second = requestWorktreeDataPurgeSweep(slowPage);
    expect(requestWorktreeDataPurgeSweep(slowPage)).toBe(second);
    release();
    await Promise.all([first, second]);
    expect(left()).toBe('plans=false detected=false');
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it.each<
    [
      string,
      string,
      () => string,
      () => string,
      object,
      (ids: string[]) => object,
      object,
    ]
  >([
    [
      'a Cowork entry',
      'cowork-project',
      (): string => dataFile('cowork-project', TASK, 'panel-layout-mode.json'),
      (): string => inWorkspace('cowork-project', 'work-entries.json'),
      { includePanelLayoutMode: true },
      workEntries,
      { version: 1, entries: [{ id: 'other', createdAt: 123 }] },
    ],
    [
      'a Bot task',
      'app-advisor',
      (): string => resolveTrackedPlansFilePath('app-advisor', TASK),
      (): string => getWorkspaceWorkEntriesFilePath('app-advisor'),
      {},
      workEntries,
      { version: 1, entries: [{ id: 'other', createdAt: 123 }] },
    ],
    [
      'a plan chat',
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      (): string => dataFile(PLAN_EXPLORE_CHAT_PROJECT_ID, TASK),
      (): string => getPlanExploreRegistryFilePath(),
      { includePanelLayout: true },
      (
        ids,
      ): {
        version: number;
        targets: { [k: string]: { projectId: string; worktreeId: string } };
      } => ({
        version: 1,
        targets: Object.fromEntries(
          ids.map((id) => [id, { projectId: PROJECT, worktreeId: WORKTREE }]),
        ),
      }),
      { version: 1, targets: { other: { bad: true } } },
    ],
  ])(
    'removes the data of %s only once its own registry reads and no longer lists it',
    async (_kind, projectId, file, registry, flags, listing, damaged) => {
      registerWorkspaceTypes(new Map([['cowork-project', 'cowork']]));
      layoutLeavesDaemon();
      put(file(), { version: 1, plans: [] });
      await queue(TASK, projectId, flags);
      const events = recordHolds();
      for (const content of [undefined, '{cut', damaged, listing([TASK])]) {
        rmSync(registry(), { force: true });
        if (content !== undefined) put(registry(), content);
        __resetWorkEntryFileCachesForTests();
        await sweep();
        expect(existsSync(file())).toBe(true);
        await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);
      }
      expect(events).toEqual([]);

      put(registry(), listing([LIVE]));
      __resetWorkEntryFileCachesForTests();
      await sweep();
      expect(existsSync(file())).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

  it('keeps the late layout mode of a deleted Cowork entry until the project list says what the project is', async () => {
    const project = 'cowork-cold-start';
    const file = dataFile(project, TASK, 'panel-layout-mode.json');
    registerWorkspaceTypes(new Map([[project, 'cowork']]));
    refuseHolds();
    (await holdWorktreeDataForCleanup(project, TASK))();
    put(file, { version: 1, mode: 'minimal' });
    put(inWorkspace(project, 'work-entries.json'), workEntries([]));

    registerWorkspaceTypes(new Map());
    recordHolds();
    put(getWorkspaceIndexFilePath(), '{not valid json');
    await sweep();
    expect(existsSync(file)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { projectId: project, worktreeId: TASK, includePanelLayoutMode: true },
    ]);

    putIndex({ id: project, type: 'cowork' });
    registerWorkspaceTypes(new Map());
    await sweep();
    expect(existsSync(file)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('keeps an entry that was queued again with more to remove while a sweep dropped it', async () => {
    registerWorkspaceTypes(new Map([['cowork-project', 'cowork']]));
    await queue(TASK, 'cowork-project');
    const running = sweep();
    await queue(TASK, 'cowork-project', { includePanelLayoutMode: true });
    await running;
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { worktreeId: TASK, includePanelLayoutMode: true },
    ]);
  });

  it('removes a late layout mode file only through a checked folder, never through a link', async () => {
    const file = dataFile(PROJECT, WORKTREE, 'panel-layout-mode.json');
    const outside = join(root, 'outside', 'panel-layout-mode.json');
    put(outside, { version: 1, mode: 'minimal' });
    listed = [LIVE];
    recordHolds();
    await queue();
    const refused = async (kept: string): Promise<void> => {
      await expect(sweep()).rejects.toThrow(NOT_REMOVED);
      expect(existsSync(kept)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);
    };

    mkdirSync(dirname(dirname(file)), { recursive: true });
    symlinkSync(dirname(outside), dirname(file), 'dir');
    await refused(outside);
    rmSync(dirname(file));
    mkdirSync(dirname(file));
    symlinkSync(outside, file);
    await refused(outside);
    rmSync(file);

    put(file, { version: 1, mode: 'minimal' });
    setPanelLayoutModeFolderCommitForTests('unavailable');
    await refused(file);
    setPanelLayoutModeFolderCommitForTests(() => {
      throw Object.assign(new Error('Memory folder commit refused.'), {
        code: 'ERR_MEMORY_FOLDER_CHANGED',
      });
    });
    await refused(file);

    setPanelLayoutModeFolderCommitForTests(nativeFolderCommit ?? null);
    await sweep();
    expect(existsSync(file)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('reads a Work Entry registry through a linked data folder, but never a linked registry file', async () => {
    const registry = inWorkspace('cowork-project', 'work-entries.json');
    const outside = join(root, 'outside.json');
    const linked = `${root}-link`;
    put(registry, workEntries([]));
    put(outside, workEntries([]));
    symlinkSync(root, linked, 'dir');
    undo.push(() => rmSync(linked));
    process.env.CANOPY_DATA_DIR = linked;
    await expect(
      readExistingWorkEntriesFileStrict('cowork-project'),
    ).resolves.toMatchObject({ entries: [] });
    rmSync(registry);
    symlinkSync(outside, registry);
    await expect(
      readExistingWorkEntriesFileStrict('cowork-project'),
    ).rejects.toThrow(/Path refused: symbolic-link/);
  });

  it('finds an entry in a registry too large to cache, and refuses that registry once a row is damaged', async () => {
    const registry = inWorkspace('cowork-project', 'work-entries.json');
    const ids = Array.from({ length: 17_000 }, (_, index) => `entry-${index}`);
    const read = (id: string): Promise<unknown> =>
      readExistingWorkEntryIdentityStrict('cowork-project', id);
    const entries: object[] = ids.map((id) => ({
      id,
      createdAt: CREATED_AT,
      title: 't',
    }));
    put(registry, { version: 1, entries });
    __resetWorkEntryFileCachesForTests();
    await expect(
      Promise.all([read('entry-16999'), read('entry-none')]),
    ).resolves.toEqual([
      { status: 'present', createdAt: CREATED_AT },
      { status: 'absent' },
    ]);
    entries[16_999] = { id: 'entry-16999', createdAt: 123, title: 't' };
    put(registry, { version: 1, entries });
    await expect(read('entry-0')).rejects.toThrow(
      /Invalid work entries registry/,
    );
  });
});

const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await check()) return;
    await pause(5);
  }
  throw new Error('It never happened.');
}

interface FenceOptions {
  revision?: number;
  answer?: (
    params: CoreMutationFencePublishParams,
    call: number,
  ) => Promise<unknown> | undefined;
  openStream?: () => Promise<{ close: () => void }>;
  adapt?: (session: FenceOwnerSession) => FenceOwnerSession;
  publisher?: Partial<SplitLockFencePublisherOptions>;
}

interface Fence {
  sent: CoreMutationFencePublishParams[];
  frames: Array<(frame: FenceActivityFrame) => void>;
  ready: jest.Mock;
  swept: jest.Mock;
  publisher: SplitLockFencePublisher;
  observe(): Promise<void>;
  keepObserving(ms: number): Promise<void>;
  reconnect(): void;
}

function fence(options: FenceOptions = {}): Fence {
  const sent: CoreMutationFencePublishParams[] = [];
  const frames: Array<(frame: FenceActivityFrame) => void> = [];
  const makeClient = (): FenceOwnerClient => ({
    manifest: {
      schemaRevisions: new Map([
        ['core.mutationFence.publish', options.revision ?? 3],
      ]),
    },
    instruction: async (_name, params) => {
      sent.push(params);
      await options.answer?.(params, sent.length);
      const result: CoreMutationFencePublishResult = {
        acknowledged: true,
        epoch: params.epoch,
      };
      return result;
    },
    openStream: (_name, _params, { onFrame }) => {
      frames.push(onFrame);
      return (
        options.openStream?.() ?? Promise.resolve({ close: () => undefined })
      );
    },
  });
  let client = makeClient();
  let lease: Promise<void> = Promise.resolve();
  const abort = new AbortController();
  undo.push(() => abort.abort());
  const raw: FenceOwnerSession = {
    signal: abort.signal,
    get client(): FenceOwnerClient {
      return client;
    },
    lease: {
      register: (_key, issue) => {
        lease = Promise.resolve(issue({}, client));
        return () => undefined;
      },
    },
  };
  const session = options.adapt?.(raw) ?? raw;
  const ready = jest.fn();
  const swept = jest.fn();
  const publisher = createSplitLockFencePublisher({
    ownerPossible: () => true,
    ownerSession: () => Promise.resolve(session),
    isOwnerUnavailable: () => false,
    locks: () => [],
    onHoldFailed: () => undefined,
    onReleaseFailed: () => undefined,
    onFenceReady: ready,
    afterSnapshot: swept,
    ...options.publisher,
  });
  return {
    sent,
    frames,
    ready,
    swept,
    publisher,
    observe: async () => {
      publisher.observe(session);
      await lease;
    },
    keepObserving: async (ms) => {
      const stop = new AbortController();
      const kept = publisher.keepObserved(stop.signal);
      await pause(ms);
      stop.abort();
      await kept;
    },
    reconnect: () => {
      client = makeClient();
    },
  };
}

describe('holding a worktree on the background service', () => {
  it.each([
    [3, 3, true],
    [2, 2, false],
    [1, undefined, false],
  ])(
    'speaks revision %s to a service of that version, and sends a data hold only to one that knows it',
    async (revision, spoken, holds) => {
      const { sent, publisher } = fence({ revision });
      undo.push(connectSplitLockFences(publisher));
      (await holdWorktreeDataForCleanup('project-1', 'wt-1'))();
      await pause(20);
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent.map((params) => params.revision))).toEqual(
        new Set([spoken]),
      );
      const target = {
        workspaceId: 'project-1',
        worktreeId: 'wt-1',
        hold: 'dataCleanup',
      };
      expect(
        sent.some(({ fenced }) =>
          fenced.some(({ hold }) => hold === 'dataCleanup'),
        ),
      ).toBe(holds);
      if (holds)
        expect(sent.at(-1)).toMatchObject({
          kind: 'change',
          epoch: sent.length,
          fenced: [],
          released: [target],
        });
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

  it.each<[string, string[], string[], string, string | undefined]>([
    [
      'sends the hold again when it is confirmed late, and archives',
      ['late', 'ack'],
      ['hold', 'hold', 'release'],
      'archived',
      undefined,
    ],
    [
      'asks the user to try again after three late answers, and releases the hold last',
      ['late', 'late', 'late'],
      ['hold', 'hold', 'hold', 'release'],
      "Couldn't archive or delete this worktree because file changes couldn't be paused. Try again.",
      'external.service_unavailable',
    ],
    [
      'does not repeat a hold the service refuses',
      ['refuse'],
      ['hold', 'release'],
      "Couldn't archive or delete this worktree",
      undefined,
    ],
  ])('%s', async (_title, answers, changes, outcome, code) => {
    const { sent, publisher } = fence({
      answer: (params) => {
        if (params.kind !== 'change' || params.fenced.length === 0)
          return undefined;
        const answer = answers.shift();
        if (answer === 'refuse')
          return Promise.reject(new Error('The daemon refused the publish.'));
        return answer === 'late' ? pause(150) : undefined;
      },
      publisher: { ackTimeoutMs: 100 },
    });
    undo.push(connectSplitLockFences(publisher));
    const ended: unknown = await withWorkspaceTargetArchiveDrain(
      'project-1',
      'wt-1',
      () => Promise.resolve('archived'),
    ).catch((error: unknown) => error);
    await pause(600);
    expect(ended instanceof Error ? ended.message : ended).toContain(outcome);
    expect(readErrorClassification(ended)?.code).toBe(code);
    expect(
      sent.flatMap((params) =>
        params.kind === 'change'
          ? [
              ...params.fenced.map(() => 'hold'),
              ...params.released.map(() => 'release'),
            ]
          : [],
      ),
    ).toEqual(changes);
  });

  it.each([false, true])(
    'refuses to confirm a split lock without a connection to the service (one is expected: %s)',
    async (ownerPossible) => {
      const { publisher } = fence({
        publisher: {
          ownerPossible: () => ownerPossible,
          ownerSession: () => Promise.reject(new Error('No connection.')),
          isOwnerUnavailable: () => true,
        },
      });
      await expect(
        publisher.confirmLocked({ workspaceId: PROJECT, worktreeId: WORKTREE }),
      ).rejects.toThrow('did not confirm the split lock');
    },
  );

  describe('split lock, once the service passed here from an app that quit without splits', () => {
    const KEY = 'worktree-key';
    const TARGET = ['project-1', 'wt-1'] as const;

    async function takeOver(
      answer: (publish: () => Promise<unknown>) => Promise<unknown>,
      publisher: FenceOptions['publisher'] = {},
    ): Promise<ReturnType<typeof createMutationFenceRegistry>> {
      const registry = createMutationFenceRegistry(() => Promise.resolve(KEY));
      const publish = (
        leaseId: string,
        params: CoreMutationFencePublishParams,
      ): Promise<unknown> =>
        registry.publish(
          { clientInstanceId: 'electron-main:owner', leaseId },
          params,
        );
      await publish('first', {
        kind: 'snapshot',
        epoch: 1,
        fenced: [],
        revision: 3,
      });
      registry.ownerLeaseEnded('first');
      undo.push(
        setSplitLockKeyResolver({
          key: () => Promise.resolve(KEY),
          keySync: () => KEY,
        }),
        connectSplitLockFences(
          fence({
            answer: (params) => answer(() => publish('second', params)),
            adapt: (session) => ({
              ...session,
              lease: { register: () => (): undefined => undefined },
            }),
            publisher: {
              locks: getSplitLockedWorktrees,
              ackTimeoutMs: 50,
              ...publisher,
            },
          }).publisher,
        ),
        () => releaseSplitLock(...TARGET),
      );
      return registry;
    }

    it('starts a split only once the service holds the worktree for it', async () => {
      const asked = Promise.withResolvers<void>();
      const answered = Promise.withResolvers<void>();
      const registry = await takeOver(async (publish) => {
        asked.resolve();
        await answered.promise;
        return publish();
      });
      const atStart: string[] = [];
      const starting = acquireSplitLock(...TARGET).then(() => {
        atStart.push(registry.splitLockState(KEY));
      });
      await asked.promise;
      expect(registry.splitLockState(KEY)).toBe('clear');
      expect(atStart).toEqual([]);
      answered.resolve();
      await starting;
      expect(atStart).toEqual(['unknown']);
      expect(registry.splitLockInstalled(KEY)).toBe(true);
    });

    it.each<[string, Error | Promise<void>, FenceOptions['publisher']]>([
      ['refuses the lock', new Error('Refused.'), {}],
      ['never answers', new Promise(() => undefined), {}],
      [
        'has no connection to the app',
        Promise.resolve(),
        {
          ownerSession: (): Promise<never> =>
            Promise.reject(new Error('No connection.')),
          isOwnerUnavailable: (): boolean => true,
        },
      ],
    ])(
      'starts no split when the service %s',
      async (_how, answer, publisher) => {
        const registry = await takeOver(
          () => (answer instanceof Error ? Promise.reject(answer) : answer),
          publisher,
        );
        await expect(acquireSplitLock(...TARGET)).rejects.toThrow(
          "Couldn't confirm this worktree is locked, so a Split PR can't start.",
        );
        expect(getSplitLockedWorktrees()).toEqual([]);
        expect(registry.splitLockState(KEY)).toBe('clear');
      },
    );
  });

  it('is ready only once the service has both the current holds and an open activity stream', async () => {
    let open: (handle: { close: () => void }) => void = () => undefined;
    const guarded = fence({
      openStream: () =>
        new Promise((done) => {
          open = done;
        }),
      adapt: (session) => {
        type OwnerClient = Parameters<typeof ownerFenceSession>[0]['client'];
        const client = new Proxy(session.client, {});
        return ownerFenceSession({
          signal: session.signal,
          get client(): OwnerClient {
            return standIn<OwnerClient>(client);
          },
          lease: {
            register: (key, issue) =>
              session.lease.register(key, (lease, raw) =>
                issue(
                  standIn(Object.assign({}, lease)),
                  standIn<OwnerClient>(raw),
                ),
              ),
            state: 'active',
            lease: null,
          },
          close: () => Promise.resolve(),
        });
      },
    });
    await guarded.observe();
    await pause(10);
    expect(guarded.sent).toMatchObject([{ kind: 'snapshot' }]);
    expect(guarded.ready).not.toHaveBeenCalled();
    open({ close: () => undefined });
    await pause(10);
    expect(guarded.ready).toHaveBeenCalledTimes(1);
  });

  it('keeps the connection and warns when the sweep after it fails', async () => {
    const warn = spied(jest.spyOn(console, 'warn')).mockImplementation(
      () => undefined,
    );
    const failing = fence({
      publisher: {
        afterSnapshot: () => {
          throw new Error('The sweep failed.');
        },
      },
    });
    await expect(failing.observe()).resolves.toBeUndefined();
    await pause(10);
    expect(failing.ready).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('sends every hold again and sweeps again after the connection is replaced', async () => {
    const replaced = fence();
    await replaced.observe();
    await pause(10);
    replaced.frames[0]?.({ kind: 'end' });
    replaced.reconnect();
    await replaced.keepObserving(25);
    expect(replaced.sent.map(({ kind }) => kind)).toEqual([
      'snapshot',
      'snapshot',
    ]);
    expect(replaced.ready).toHaveBeenCalledTimes(2);
    expect(replaced.swept).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['at once', false],
    ['on a retry when the first resend fails too', true],
  ])(
    'sends every hold again after the service refuses a change, %s',
    async (_when, resendFails) => {
      const refusing = fence({
        answer: (params, call) =>
          params.kind === 'change'
            ? Promise.reject(new Error('stale epoch'))
            : call === 3 && resendFails
              ? Promise.reject(new Error('still away'))
              : undefined,
        publisher: { retryInitialMs: 5 },
      });
      await refusing.observe();
      await pause(10);
      await expect(
        refusing.publisher.confirmHold(
          { workspaceId: PROJECT, worktreeId: WORKTREE },
          'dataCleanup',
        ),
      ).rejects.toThrow('stale epoch');
      await pause(15);
      expect(refusing.ready).toHaveBeenCalledTimes(resendFails ? 1 : 2);
      if (resendFails) await refusing.keepObserving(30);
      expect(refusing.sent.at(-1)?.kind).toBe('snapshot');
      expect(refusing.ready).toHaveBeenCalledTimes(2);
    },
  );

  it('is not ready on a stream that ended before it could say so', async () => {
    const ended = fence();
    await ended.observe();
    ended.frames[0]?.({ kind: 'end' });
    await ended.keepObserving(25);
    expect(ended.frames).toHaveLength(2);
    expect(ended.ready).toHaveBeenCalledTimes(1);
  });
});

const saveMode = (): Promise<unknown> =>
  panelLayoutModePersistenceStore.save(PROJECT, WORKTREE, 'minimal');
const SAVE_REFUSED = {
  payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
};
function breakModeOutbox(): void {
  panelLayoutModePersistenceStore.resetForTests({ preserveDiskOutbox: true });
  setModeOutboxRawReaderForTests(() =>
    Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
  );
}

describe('removing a row whose data is being deleted', () => {
  const DELETED = [
    HELD,
    'row removed',
    'release dataCleanup plans=false detected=true',
  ];
  const AGAIN = `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`;

  it.each([
    ['waits for the background service', false, DELETED],
    [
      'tries at once',
      true,
      [...DELETED, AGAIN, 'release dataCleanup plans=false detected=true'],
    ],
  ])(
    'holds data and layout until the row is gone, then %s and clears what is left once',
    async (_first, ready, before) => {
      const events = recordHolds();
      let generation = ready ? 1 : 0;
      const listeners = new Set<() => void>();
      setPostCommitPurgeSweepForTests({
        readiness: {
          generation: () => generation,
          onReady: (listener) => {
            listeners.add(listener);
            return (): boolean => listeners.delete(listener);
          },
        },
        listPage: listedPage,
      });
      undo.push(() => setPostCommitPurgeSweepForTests(null));
      const signal = (): void => {
        generation += 1;
        for (const listener of [...listeners]) listener();
      };

      listed = [LIVE, WORKTREE];
      stopDetectedClearOnce();
      if (ready)
        jest
          .mocked(clearDetectedPlansOnDaemon)
          .mockRejectedValueOnce(unavailable('The stream is closed.'));
      await runAsLocalFenceHolder(async () => {
        await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
          deferLocalWatcherCancellationCommit: true,
        });
        await expect(saveMode()).rejects.toMatchObject(SAVE_REFUSED);
        mockLatched = false;
        await sweep();
        listed = [LIVE];
        events.push('row removed');
      });
      await eventually(() => Promise.resolve(listeners.size === 1));
      if (!ready) await runAsLocalFenceHolder(() => queue());
      await pause(50);
      expect(listeners.size).toBe(1);
      expect(events.slice(0, before.length)).toEqual(before);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([entryOf()]);

      events.length = 0;
      signal();
      expect(listeners.size).toBe(0);
      await eventually(
        async () => (await pendingWorktreeDataPurges()).length === 0,
      );
      signal();
      await pause(50);
      expect(events).toEqual([AGAIN, CLEARED]);
    },
  );

  it('takes back a failed creation with its data, letting no layout change in, when the service and the layout outbox are both down', async () => {
    put(dataFile(PROJECT, WORKTREE, 'panel-layout-mode.json'), {
      version: 1,
      mode: 'minimal',
    });
    refuseHolds();
    breakModeOutbox();
    let during: unknown;
    await rollbackWorkEntryWithCleanupHolds(PROJECT, WORKTREE, async () => {
      during = await saveMode().catch((error: unknown) => error);
    });
    expect(during).toMatchObject(SAVE_REFUSED);
    expect(existsSync(inWorkspace(PROJECT, 'worktree-data', WORKTREE))).toBe(
      false,
    );
  });

  it.each<[string, 'held' | 'not held', () => void, unknown]>([
    [
      'the service refuses to delete its chats',
      'held',
      (): void => {
        failScopeOp = (op): Error | undefined =>
          op === 'wipe' ? refusal('failed_precondition', {}) : undefined;
      },
      { payload: { kind: 'failed_precondition' } },
    ],
    [
      'the service never says whether it deleted its chats',
      'held',
      (): void => {
        failScopeOp = (op): Error | undefined =>
          op === 'wipe' ? new CanopyOutcomeUnknownError() : undefined;
      },
      { name: 'CanopyOutcomeUnknownError' },
    ],
    [
      'neither its hold nor the deletion of its chats was answered',
      'not held',
      (): void => {
        refuseHolds();
        failScopeOp = (op): Error | undefined =>
          op === 'wipe' ? new CanopyOutcomeUnknownError() : undefined;
      },
      { name: 'CanopyOutcomeUnknownError' },
    ],
    [
      'the clean-up stops before the service is asked',
      'held',
      (): void => {
        mockCancelFails = true;
      },
      { message: 'Watcher cancellation failed.' },
    ],
  ])(
    'keeps a failed Cowork creation with its row and data while %s, until taking it back works',
    async (_how, hold, fail, thrown) => {
      const project = 'cowork-kept';
      registerWorkspaceTypes(new Map([[project, 'cowork']]));
      const registry = inWorkspace(project, 'work-entries.json');
      const layout = dataFile(project, LIVE, 'panel-layout-mode.json');
      put(registry, workEntries([LIVE]));
      put(layout, { version: 1, mode: 'minimal' });
      const removeRow = jest.fn(() => put(registry, workEntries([])));
      const takeBack = (): Promise<void> =>
        rollbackWorkEntryWithCleanupHolds(
          project,
          LIVE,
          async (removeChats) => {
            if (!removeChats) throw new Error('Expected the chats to go too');
            await removeChats();
            removeRow();
          },
          { removesRowWithChats: true },
        );
      recordHolds();
      fail();
      await expect(takeBack()).rejects.toMatchObject(Object(thrown));
      expect(removeRow).not.toHaveBeenCalled();
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(
        hold === 'held' ? 0 : 1,
      );
      recordHolds();
      await sweep();
      expect(existsSync(layout)).toBe(true);

      failScopeOp = (): undefined => undefined;
      mockCancelFails = false;
      await takeBack();
      expect(removeRow).toHaveBeenCalledTimes(1);
      await sweep();
      expect(existsSync(layout)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

  it.each([
    [
      'stops',
      (): void => {
        mockCancelFails = true;
      },
    ],
    [
      'only warns',
      (): void => {
        spied(
          jest.spyOn(getWorktreeItemStore(), 'purge'),
        ).mockRejectedValueOnce(new Error('EBUSY metadata purge'));
      },
    ],
  ])(
    'queues the data of a failed creation before its row goes when the clean-up %s',
    async (_how, fail) => {
      fail();
      let queued: unknown;
      await rollbackWorkEntryWithCleanupHolds(PROJECT, LIVE, async () => {
        queued = await pendingWorktreeDataPurges();
      });
      expect(queued).toEqual([
        expect.objectContaining({
          worktreeId: LIVE,
          includePanelLayoutMode: true,
        }),
      ]);
    },
  );

  it('finishes a committed clean-up without the layout outbox, and fails if it cannot start', async () => {
    const start = spied(
      jest.spyOn(panelLayoutModePersistenceStore, 'holdForCleanup'),
    );
    recordHolds();
    breakModeOutbox();
    await expect(
      cleanupPersistedWorktreeData(PROJECT, WORKTREE),
    ).resolves.toEqual([]);
    start.mockRejectedValueOnce(new Error('Unexpected hold failure'));
    await expect(
      cleanupPersistedWorktreeData(PROJECT, WORKTREE),
    ).rejects.toThrow('Unexpected hold failure');
  });

  it('keeps a Cowork entry and its unsaved layout when an archive or deletion cannot start or cannot be written', async () => {
    const entry = { workspaceId: 'cowork-default', entryId: TASK };
    const store = panelLayoutModePersistenceStore;
    registerWorkspaceTypes(new Map([[entry.workspaceId, 'cowork']]));
    spied(jest.spyOn(scopeRoutes, 'createChatScopeRoute')).mockReturnValue(
      scopeRoute('cowork'),
    );
    put(inWorkspace(entry.workspaceId, 'work-entries.json'), {
      version: 1,
      entries: [
        {
          id: TASK,
          title: 'Kept entry',
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
          lastTouchedAt: CREATED_AT,
        },
      ],
    });
    const capture = spied(
      jest.spyOn(archiveCapture, 'captureWorkEntryArchivedContainer'),
    );
    const drain = spied(
      jest.spyOn(getTelemetrySyncService(), 'drainWorktreeForDeletion'),
    );
    const refuseBoth = async (reason: RegExp): Promise<void> => {
      for (const remove of [archiveWorkEntry, deleteWorkEntry])
        await expect(remove(entry)).rejects.toThrow(reason);
      const kept = await readExistingWorkEntriesFileStrict(entry.workspaceId);
      expect(kept?.entries.map(({ id }) => id)).toEqual([TASK]);
    };
    breakModeOutbox();
    await refuseBoth(/outbox/i);
    expect(capture).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();

    setModeOutboxRawReaderForTests(null);
    store.resetForTests();
    mockLatched = true;
    const load = (): Promise<unknown> => store.load(entry.workspaceId, TASK);
    const initialize = (): Promise<unknown> =>
      store.initialize(entry.workspaceId, TASK, 'minimal');
    await expect(initialize()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    const during: unknown[] = [];
    capture.mockImplementation(async () => {
      for (const use of [load, initialize])
        during.push(await use().catch((error: unknown) => error));
      throw new Error('Archive disk full');
    });
    await refuseBoth(/Archive disk full/);
    expect(during).toHaveLength(4);
    for (const refusal of during)
      expect(refusal).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    const outbox = join(root, 'panel-layout-mode-outbox.json');
    expect(existsSync(outbox)).toBe(true);

    registerWorkspaceTypes(new Map());
    store.resetForTests({ preserveDiskOutbox: true });
    await expect(load()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(existsSync(outbox)).toBe(true);
  });
});

describe('the saved panel layout, which only the background service removes', () => {
  const GONE = 'ws-deleted';
  const putLayout = (projectId: string, key: string): string => {
    put(dataFile(projectId, key), { version: 1 });
    put(dataFile(projectId, key, 'sibling.json'), {});
    return dataFile(projectId, key);
  };
  const folder = (projectId: string, key: string): boolean =>
    existsSync(inWorkspace(projectId, 'worktree-data', key));
  const siblings = (projectId: string, key: string): boolean =>
    existsSync(dataFile(projectId, key, 'sibling.json'));

  it('stays with its queue entry while the service is down, and goes with its folder once it is back', async () => {
    const layout = putLayout(PROJECT, 'legacy-key');
    layoutStaysInDaemon();
    refuseHolds();
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
      captured: {
        workspaceId: PROJECT,
        worktreeId: WORKTREE,
        storageKey: 'legacy-key',
        checkoutName: 'legacy-key',
      },
    });
    expect(siblings(PROJECT, 'legacy-key')).toBe(false);
    expect(existsSync(layout)).toBe(true);

    recordHolds();
    listed = [LIVE];
    await expect(sweep()).rejects.toThrow(NOT_REMOVED);
    expect(existsSync(layout)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { worktreeId: WORKTREE, storageKey: 'legacy-key' },
    ]);

    layoutLeavesDaemon();
    await sweep();
    expect(folder(PROJECT, 'legacy-key')).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('of a deleted project goes once the project list reads and no longer has the project', async () => {
    const layout = putLayout(GONE, 'wt');
    refuseHolds();
    layoutLeavesDaemon();
    putIndex();
    await removeWorkspaceNonW5Children(GONE);
    expect(siblings(GONE, 'wt')).toBe(false);
    recordHolds();
    for (const listing of ['{not valid json', undefined]) {
      if (listing !== undefined) put(getWorkspaceIndexFilePath(), listing);
      else putIndex({ id: GONE, type: 'single-repo' });
      await sweep();
      expect(existsSync(layout)).toBe(true);
    }
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { projectId: GONE, includePanelLayout: true, workspaceDeleted: true },
    ]);
    putIndex();
    await sweep();
    expect(folder(GONE, 'wt')).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('is held from before the project record goes until after it, also for a worktree that appears meanwhile', async () => {
    put(inWorkspace(GONE, 'worktrees.json'), {
      version: 1,
      worktrees: [{ uuid: 'wt-1', storageKey: 'wt-1-legacy' }],
    });
    putLayout(GONE, 'wt-1-legacy');
    const events = recordHolds();
    layoutLeavesDaemon();
    const holds = await acquireWorkspacePanelLayoutCleanupHolds(GONE, {
      extraTargets: [{ worktreeId: 'wt-1', storageKey: 'wt-1-legacy' }],
    });
    const held = (): boolean[] =>
      ['wt-1', 'wt-late'].map((id) => hasConfirmedWorktreeDataHold(GONE, id));
    expect(held()).toEqual([true, false]);
    putLayout(GONE, 'wt-late');
    await removeWorkspaceNonW5Children(GONE);
    expect(held()).toEqual([true, true]);
    expect(existsSync(dataFile(GONE, 'wt-1-legacy'))).toBe(false);
    expect(existsSync(dataFile(GONE, 'wt-late'))).toBe(false);
    expect(events.map((event) => event.split(' ')[0])).toEqual([
      'hold',
      'hold',
    ]);
    holds.releaseAll();
    expect(held()).toEqual([false, false]);
    expect(events).toHaveLength(4);
  });

  it('is queued for a deleted project only when the deletion commits, and then takes the project folder with it', async () => {
    putLayout(GONE, 'wt');
    put(inWorkspace(GONE, '.w5-incarnation'), 'incarnation');
    recordHolds();
    layoutStaysInDaemon();
    const refused = await acquireWorkspacePanelLayoutCleanupHolds(GONE);
    await removeWorkspaceNonW5Children(GONE);
    refused.releaseAll();
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

    const committed = await acquireWorkspacePanelLayoutCleanupHolds(GONE);
    await removeWorkspaceNonW5Children(GONE);
    await committed.queueFailedForPostCommit();
    committed.releaseAll();
    putIndex();
    layoutLeavesDaemon();
    await sweep();
    expect(folder(GONE, 'wt')).toBe(false);
    expect(existsSync(inWorkspace(GONE))).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('is queued for every worktree of a project after one unanswered hold, without asking again', async () => {
    for (const id of ['wt-a', 'wt-b', 'wt-c']) putLayout(GONE, id);
    let asked = 0;
    confirmHolds(() => {
      asked += 1;
      return Promise.reject(new Error('Daemon stalled'));
    });
    const holds = await acquireWorkspacePanelLayoutCleanupHolds(GONE);
    await removeWorkspaceNonW5Children(GONE);
    for (const id of ['wt-a', 'wt-late'])
      await cleanupPersistedWorktreeData(GONE, id, {
        deferLocalWatcherCancellationCommit: true,
        deferTerminalRecordRetirement: true,
      });
    expect(asked).toBe(1);
    await holds.queueFailedForPostCommit();
    holds.releaseAll();
    const queued = await pendingWorktreeDataPurges();
    expect(
      queued
        .filter(({ workspaceDeleted }) => workspaceDeleted === true)
        .map(({ worktreeId }) => worktreeId)
        .sort(),
    ).toEqual(['wt-a', 'wt-b', 'wt-c', 'wt-late']);
  });

  it('stops asking for holds after six seconds, and queues the worktrees it did not ask for', async () => {
    for (const id of ['wt-a', 'wt-b', 'wt-c']) putLayout(GONE, id);
    layoutLeavesDaemon();
    let now = Date.now();
    spied(jest.spyOn(Date, 'now')).mockImplementation(() => now);
    const held: string[] = [];
    confirmHolds((_project, worktreeId) => {
      held.push(worktreeId);
      now += 3_000;
      return Promise.resolve(() => undefined);
    });
    const holds = await acquireWorkspacePanelLayoutCleanupHolds(GONE);
    expect(held).toHaveLength(2);
    await holds.queueFailedForPostCommit();
    holds.releaseAll();
    const queued = await pendingWorktreeDataPurges();
    expect(
      [...held, ...queued.map(({ worktreeId }) => worktreeId)].sort(),
    ).toEqual(['wt-a', 'wt-b', 'wt-c']);
  });

  it('stays held and queued while it is unknown whether the project was deleted', async () => {
    putLayout(GONE, 'wt');
    recordHolds();
    layoutLeavesDaemon();
    const directory = inWorkspace(GONE);
    const deletion = beginDirectoryDeletion(directory);
    const holds = await acquireWorkspacePanelLayoutCleanupHolds(GONE);
    await removeWorkspaceNonW5Children(GONE);
    await holds.queueAllForUncertainCommit();
    holds.detachScope();
    deletion.retainUntilUncertainSettled(holds.releaseAll);
    deletion.settle('uncertain');
    expect(hasConfirmedWorktreeDataHold(GONE, 'wt')).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { worktreeId: 'wt', includePanelLayout: true, workspaceDeleted: true },
    ]);
    answerUncertainDirectoryDeletions(directory);
    expect(hasConfirmedWorktreeDataHold(GONE, 'wt')).toBe(false);
  });

  it.each([
    ['the command line', removePersistedWorktreeDataDirectory],
    ['the app', removeWorktreeDataDirectoryPreservingPanelLayout],
  ])('is left behind when %s deletes the rest', async (_who, remove) => {
    const layout = putLayout(GONE, 'wt');
    layoutStaysInDaemon();
    recordHolds();
    const hold = await acquireWorktreePanelLayoutCleanupHold(GONE, 'wt', 'wt');
    await remove(GONE, 'wt', {
      worktreeDataRootDir: inWorkspace(GONE, 'worktree-data'),
      worktreeDataTargetPath: dirname(layout),
    });
    expect(siblings(GONE, 'wt')).toBe(false);
    expect(existsSync(layout)).toBe(true);
    await hold.queueDeferredPurge();
    hold.release();
    expect(hasConfirmedWorktreeDataHold(GONE, 'wt')).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toMatchObject([
      { worktreeId: 'wt', includePanelLayout: true },
    ]);
  });

  it('of a plan chat stays, with a warning, while the plan chat registry cannot be read', async () => {
    const damaged = '{"version":1,"targets":';
    put(getPlanExploreRegistryFilePath(), damaged);
    recordHolds();
    const cleanup = jest.fn(() => Promise.resolve());
    mockPanelLayoutCleanup = cleanup;
    await expect(
      removePlanExploreChat('plan-1', {
        projectId: PROJECT,
        worktreeId: WORKTREE,
      }),
    ).resolves.toEqual([expect.stringContaining('could not be read')]);
    expect(cleanup).not.toHaveBeenCalled();
    expect(readFileSync(getPlanExploreRegistryFilePath(), 'utf8')).toBe(
      damaged,
    );
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });
});

describe('reading a worktree list while it is being saved', () => {
  const LIST = {
    version: 1,
    worktrees: [{ id: LIVE, branchName: 'main', createdAt: CREATED_AT }],
  };
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = realpathSync(root);
    file = join(folder, 'workspaces', PROJECT, 'worktrees.json');
    put(file, LIST);
  });
  const saveAgain = (value: unknown = LIST): void => {
    put(`${file}.tmp`, value);
    renameSync(`${file}.tmp`, file);
  };
  const onOpen = (change: (times: number) => void): (() => number) => {
    let times = 0;
    const open = fsPromises.open.bind(fsPromises);
    spied(jest.spyOn(fsPromises, 'open')).mockImplementation(
      async (...args) => {
        const handle = await open(...args);
        if (args[0] === file) change((times += 1));
        return handle;
      },
    );
    return () => times;
  };

  it('finds the worktree in a list that is saved again meanwhile, and reads the newer one', async () => {
    const opened = onOpen((times) => {
      if (times === 1) saveAgain();
      if (times === 3) saveAgain('newer');
    });
    await expect(
      panelLayoutModeTargetExists({
        dataRoot: folder,
        container: 'workspaces',
        workspaceId: PROJECT,
        worktreeId: LIVE,
      }),
    ).resolves.toMatchObject({ state: 'present' });
    expect(opened()).toBe(2);
    await expect(
      withContainedFile(folder, file, (handle) => handle.readFile('utf8')),
    ).resolves.toBe('newer');
  });

  it('gives up on one that is replaced five times, or by a link out of the folder, without reading it', async () => {
    const read = jest.fn();
    const opened = onOpen((times) => {
      if (times <= 5) return saveAgain();
      const outside = join(folder, '..', `${LIVE}.json`);
      put(outside, LIST);
      undo.push(() => rmSync(outside, { force: true }));
      rmSync(file);
      symlinkSync(outside, file);
    });
    await expect(withContainedFile(folder, file, read)).rejects.toMatchObject({
      reason: 'symbolic-link',
    });
    expect(opened()).toBe(5);
    await expect(withContainedFile(folder, file, read)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('a missing worktree row orders no deletion', () => {
  const [A, B, C] = ['a', 'b', 'c'].map(
    (letter) =>
      `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`,
  );
  const LIMIT_MS = 15_000;
  const names: Record<string, string> = {
    [A]: 'maple',
    [B]: 'cedar',
    [C]: 'fir',
  };
  const rows = (...ids: string[]): WorktreeData[] =>
    ids.map((uuid) => ({
      uuid,
      displayName: names[uuid],
      branchName: names[uuid],
      createdAt: CREATED_AT,
    }));
  const list = (...ids: string[]): void => {
    listed = ids;
    put(inWorkspace(PROJECT, 'worktrees.json'), {
      version: 2,
      worktrees: rows(...ids),
    });
  };
  const newChats = (): ReturnType<typeof createChatStateServiceFixture> =>
    createChatStateServiceFixture({
      canonicalPaths: true,
      daemonStorage: true,
      scopeRoute: createChatScopeRoute({ route: () => 'in_process' }),
    });

  beforeEach(async () => {
    for (const id of [A, B, C])
      mkdirSync(inWorkspace(PROJECT, 'worktrees', names[id]), {
        recursive: true,
      });
    putIndex({ id: PROJECT, type: 'single-repo' });
    put(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type: 'single-repo',
      repoPath: join(root, 'repo'),
      repos: [],
    });
    registerWorkspaceTypes(new Map([[PROJECT, 'single-repo']]));
    recordHolds();
    layoutLeavesDaemon();
    const chats = newChats();
    setChatScopeDeletionForTests(
      Object.assign(chats.service, {
        assertScopeDeletable: (): void => undefined,
      }),
    );
    undo.push(() => {
      reconcileTrackedWorkspaceWorktrees(PROJECT, []);
      setChatScopeDeletionForTests();
      return chats.dispose();
    });
    list(A, B);
    for (const id of [A, B]) {
      const scope = { projectId: PROJECT, worktreeId: id };
      await chats.createChat(scope);
      await chats.acceptTurn(scope, `message-${id}`);
      await createTrackedPlan({
        ...scope,
        source: 'claude',
        content: '# Plan',
      });
      put(dataFile(PROJECT, id), { version: 1 });
    }
    reconcileTrackedWorkspaceWorktrees(PROJECT, rows(A, B));
  }, LIMIT_MS);

  async function commitEvent(id: string): Promise<void> {
    const binding = createWorkspaceCommitEventBinding({
      handlers: createDesktopWorkspaceCommitEventHandlers(),
      isOwnOrigin: () => false,
    });
    await binding.apply({
      broad: false,
      index: false,
      workspaces: [],
      manifests: [],
      worktreeLists: [PROJECT],
      revisions: { [`worktree:${PROJECT}/${id}`]: 1 },
    });
    await settleDetachedWork();
    await binding.close();
  }
  const watcher = (...ids: string[]): void =>
    reconcileExternalWorktreeSnapshot(PROJECT, rows(...ids));
  const start = async (): Promise<void> => {
    const queued = spied(
      jest.spyOn(worktreeDataPurgeQueue, 'queueWorktreeDataPurge'),
    );
    await reconcileGitPendingWorktrees();
    expect(queued).not.toHaveBeenCalled();
    await sweep();
  };
  async function kept(): Promise<Record<string, string>> {
    const cold = newChats();
    const found: Record<string, string> = {};
    for (const id of [A, B]) {
      const state = JSON.stringify(
        await cold.repository.getState({ projectId: PROJECT, worktreeId: id }),
      );
      found[names[id]] = [
        state.includes(`message-${id}`) ? 'chat' : '',
        existsSync(plansFile(id)) ? 'plan' : '',
        existsSync(dataFile(PROJECT, id)) ? 'layout' : '',
      ].join(' ');
    }
    await cold.dispose();
    return found;
  }
  const ALL = 'chat plan layout';

  it.each<[string, () => void | Promise<void>]>([
    ['a commit event', (): Promise<void> => (list(C), commitEvent(C))],
    ['an event that names it', (): Promise<void> => (list(A), commitEvent(B))],
    ['the file watcher', (): void => (list(A), watcher(A))],
    ['the loss of the last rows', (): void => (list(), watcher())],
    ['the next starts of the app', (): Promise<void> => (list(C), start())],
    [
      'a purge that the search at the start of an earlier version queued',
      async (): Promise<void> => {
        list(C);
        await queue(B, PROJECT, { checkoutName: B, includePanelLayout: true });
        await sweep();
      },
    ],
  ])(
    'keeps the data after %s, and it is back with the row',
    async (_, change) => {
      await change();
      await settleDetachedWork();
      expect(await pendingWorktreeDataPurges()).toEqual([]);
      list(A, B, C);
      expect(await kept()).toEqual({ maple: ALL, cedar: ALL });
    },
    LIMIT_MS,
  );

  it(
    'still deletes everything when a removal in the app orders it, at once or in the purge it queued',
    async () => {
      list(A);
      await queue(B, PROJECT, { storageKey: B, checkoutName: names[B] });
      await sweep();
      expect(await kept()).toEqual({ maple: ALL, cedar: 'chat  ' });
      await cleanupPersistedWorktreeData(PROJECT, B);
      expect(await kept()).toEqual({ maple: ALL, cedar: '  ' });
    },
    LIMIT_MS,
  );
});

describe('splitting a temporary workspace into its repositories', () => {
  const SOURCE = { workspaceId: 'ws-temp', worktreeId: LIVE };
  const REPO_NAMES = ['repo-a', 'repo-b', 'repo-c'];
  const repoPath = (repo: string): string => join(root, 'repos', repo);
  const checkout = (repo: string): string =>
    getWorkspaceWorktreeRepoDir(SOURCE.workspaceId, SOURCE.worktreeId, repo);

  type Scope = Parameters<ChatScopeSplitRoute['flush']>[0];
  interface SplitService {
    calls: string[];
    requests: Array<{ requireIdleSource?: boolean }>;
    restored: unknown[];
    served: boolean;
    failSplit: (() => Error) | undefined;
    onSplit: (destinations: readonly Scope[]) => void | Promise<void>;
    undoes: 'everything' | 'nothing edited' | 'nothing';
  }

  function splitService(): SplitService {
    const service: SplitService = {
      calls: [],
      requests: [],
      restored: [],
      served: true,
      failSplit: undefined,
      onSplit: () => undefined,
      undoes: 'everything',
    };
    const sha = 'c'.repeat(64);
    setChatScopeSplitRouteForTests(
      createChatScopeSplitRoute({
        route: () => (service.served ? 'daemon' : 'in_process'),
        platform: () => 'linux',
        workspaceType: () => 'single-repo',
        registryComplete: () => true,
        flush: (_params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.resolve({ flushed: true as const });
        },
        split: async ({ _meta, ...request }, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          service.calls.push(`split:${_meta.idempotencyKey}`);
          service.requests.push(request);
          await service.onSplit(
            request.targets.map((target) => target.destination),
          );
          if (service.failSplit) throw service.failSplit();
          return {
            outcome: 'applied',
            recoveryLocation: {
              kind: 'splitRecovery',
              projectId: request.source.projectId,
              recoveryId: 'recovery-1',
            },
            destinations: request.targets.map((target) => ({
              destination: target.destination,
              migratedChatIds: [...(target.chatIds ?? [])],
              migratedArchiveIds: [...(target.archiveIds ?? [])],
              chatBaselines: (target.chatIds ?? []).map((chatId) => ({
                chatId,
                tabSha256: sha,
                questionsSha256: sha,
              })),
              archiveBaselines: (target.archiveIds ?? []).map((chatId) => ({
                chatId,
                entrySha256: sha,
              })),
            })),
            removedSourceChatIds: request.targets.flatMap(
              ({ chatIds }) => chatIds ?? [],
            ),
            removedSourceArchiveIds: request.targets.flatMap(
              ({ archiveIds }) => archiveIds ?? [],
            ),
          };
        },
        splitUndo: (params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          const discard = params.mode === 'discard';
          service.calls.push(
            `${discard ? 'discard' : 'undo'}:${params._meta.idempotencyKey}`,
          );
          if (!discard) {
            if (service.undoes === 'nothing')
              return Promise.reject(new Error('destination restore failed'));
            service.restored.push({
              chats: params.restoreChatIds,
              archives: params.restoreArchiveIds,
            });
          }
          const destinations = discard ? [] : (params.destinations ?? []);
          const preserved = service.undoes === 'nothing edited';
          return Promise.resolve({
            outcome: 'applied',
            restoredChatIds: [...(params.restoreChatIds ?? [])],
            restoredArchiveIds: [...(params.restoreArchiveIds ?? [])],
            prunedDestinations: destinations.map((target) => ({
              destination: target.destination,
              removedChatIds: preserved ? [] : [...target.migratedChatIds],
              removedArchiveIds: preserved
                ? []
                : [...target.migratedArchiveIds],
              preserved,
            })),
            preservedDestinations: preserved
              ? destinations.map(({ destination }) => destination)
              : [],
            discardedRecovery: discard || params.discardRecovery === true,
          });
        },
      }),
    );
    undo.push(() => setChatScopeSplitRouteForTests(undefined));
    return service;
  }

  async function storeChats(
    { projectId, worktreeId }: Scope,
    events: ChatCoreMutation[],
  ): Promise<void> {
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(projectId, worktreeId),
      archives: resolveChatArchivesFilePath(projectId, worktreeId),
      journal: resolveChatJournalFilePath(projectId, worktreeId),
    });
    await store.migrate(
      () =>
        Promise.resolve({
          revision: 0,
          index: { activeTabId: '', runtimeByChatId: {} },
          recovery: {
            receipts: [],
            mutationIds: [],
            removedTabIds: [],
            removedArchiveEntryIds: [],
            removedMessageIds: [],
          },
          chats: (async function* (): AsyncGenerator<never> {})(),
        }),
      undefined,
      { writerPrincipal: 'daemon' },
    );
    await new ChatStateV2Backend(store, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    }).transact(() => events, {
      source: 'renderer-command',
      mutationId: 'seed',
    });
  }
  const startChat = (scope: Scope): Promise<void> =>
    storeChats(scope, [
      {
        type: 'tab.created',
        tab: {
          id: 'chat-new',
          title: 'New',
          createdAt: CREATED_AT,
          messages: [
            { id: 'new-1', role: 'user', timestamp: 1766016001000, blocks: [] },
          ],
        },
      },
    ]);

  async function temporaryWorkspace(...repos: string[]): Promise<void> {
    putIndex({ id: SOURCE.workspaceId, type: 'multi-repo' });
    put(getWorkspaceConfigPath(SOURCE.workspaceId), {
      version: 1,
      type: 'multi-repo',
      temporary: true,
      alwaysShow: false,
      repos: repos.map((id) => ({ id, name: id, repoPath: repoPath(id) })),
    });
    registerWorkspaceTypes(new Map([[SOURCE.workspaceId, 'multi-repo']]));
    undo.push(installSplitLockKeyResolver());
    undo.push(await installRoutedW5GoldenStore({ routeMetadata: true }));
    spied(
      jest.spyOn(ledgerLifecycle, 'recordLedgerMoveIntent'),
    ).mockResolvedValue('not_needed');
    spied(
      jest.spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved'),
    ).mockImplementation(() => undefined);
    await restoreWorkspaceWorktrees(SOURCE.workspaceId, [
      {
        uuid: SOURCE.worktreeId,
        displayName: 'feat',
        branchName: 'feat',
        createdAt: CREATED_AT,
      },
    ]);
    const attachments = getWorktreeAttachmentsDir(
      SOURCE.workspaceId,
      SOURCE.worktreeId,
    );
    for (const repo of repos) {
      initRepository(repoPath(repo));
      mkdirSync(dirname(checkout(repo)), { recursive: true });
      git(repoPath(repo), 'worktree', 'add', '-b', 'feat', checkout(repo));
      put(join(attachments, `${repo}.png`), repo);
      await createTrackedPlan({
        projectId: SOURCE.workspaceId,
        worktreeId: SOURCE.worktreeId,
        source: 'claude',
        content: `# ${repo}`,
        sourceRepoId: repo,
      });
    }
    await storeChats(
      { projectId: SOURCE.workspaceId, worktreeId: SOURCE.worktreeId },
      [
        ...repos.map((repo) => ({
          type: 'tab.created' as const,
          tab: {
            id: `chat-${repo}`,
            title: repo,
            createdAt: CREATED_AT,
            selectedRepoId: repo,
            messages: [
              {
                id: `message-${repo}`,
                role: 'user' as const,
                timestamp: 1766016001000,
                attachmentPaths: [join(attachments, `${repo}.png`)],
                blocks: [],
              },
            ],
          },
        })),
        {
          type: 'archive.upserted' as const,
          entry: {
            archivedAt: CREATED_AT,
            turnCount: 0,
            unread: false,
            tab: {
              id: 'archived-b',
              title: 'Archived',
              createdAt: CREATED_AT,
              selectedRepoId: 'repo-b',
              messages: [],
            },
          },
        },
      ],
    );
    spied(
      jest.spyOn(chatStateModule, 'getChatStateService'),
    ).mockImplementation(() => {
      throw new StorageWriteRefusedError(
        'chat_storage_v2',
        'electron_main',
        'daemon_owned',
      );
    });
  }

  const preview = (): ReturnType<
    typeof previewSplitTemporaryWorkspaceWorktree
  > => previewSplitTemporaryWorkspaceWorktree(SOURCE);

  async function split(
    selections: Parameters<
      typeof splitTemporaryWorkspaceWorktree
    >[0]['selections'],
    hooks: SplitTemporaryWorkspaceExecutionHooks = {},
  ): Promise<boolean> {
    const { previewRevision } = await preview();
    return new Promise((done, fail) => {
      splitTemporaryWorkspaceWorktree(
        { ...SOURCE, selections, rootAction: 'archive', previewRevision },
        {
          ...hooks,
          onComplete: ({ success }) => done(success),
        },
      ).catch(fail);
    });
  }
  const loseCheckoutB = {
    onSplitWorktreeReady: (): void =>
      rmSync(checkout('repo-b'), { recursive: true, force: true }),
  };

  async function createdFor(
    repo: string,
  ): Promise<SingleRepoSidebarItem | undefined> {
    const items = await listWorkspaceItems({ includeEmptyTemporary: true });
    return items.find(
      (item): item is SingleRepoSidebarItem =>
        item.type === 'single-repo' && item.repoPath === repoPath(repo),
    );
  }
  async function destination(repo: string): Promise<object[] | undefined> {
    const found = await createdFor(repo);
    if (!found) return undefined;
    return Promise.all(
      found.worktrees.map(async (row) => ({
        recovery: row.splitRecoveryRequired,
        hidden: row.hidden,
        attachment: existsSync(
          join(getWorktreeAttachmentsDir(found.id, row.uuid), `${repo}.png`),
        ),
        plans: (await readTrackedPlansFileForIndex(found.id, row.uuid)).plans
          .length,
      })),
    );
  }
  const KEPT_FOR_RECOVERY = [
    { recovery: true, hidden: undefined, attachment: true, plans: 1 },
  ];

  it('previews the chats the background service owns, and puts back the chats of a repository it could not archive before it drops the recovery copy', async () => {
    const service = splitService();
    await temporaryWorkspace('repo-a', 'repo-b');
    const { repos } = await preview();
    expect(
      repos.map(({ repoId, chats }) => [
        repoId,
        chats.count,
        chats.entries.filter(({ archived }) => archived === true).length,
      ]),
    ).toEqual([
      ['repo-a', 1, 0],
      ['repo-b', 2, 1],
    ]);
    await expect(
      split({ 'repo-a': 'split', 'repo-b': 'remove' }, loseCheckoutB),
    ).resolves.toBe(false);
    expect(service.restored).toEqual([
      { chats: ['chat-repo-b'], archives: ['archived-b'] },
    ]);
    expect(service.calls.map((call) => call.split(':')[0])).toEqual([
      'split',
      'undo',
      'discard',
    ]);
    expect((await destination('repo-b')) ?? []).toEqual([]);
  }, 60_000);

  it('keeps a new worktree, marked for recovery with its attachments and plans, when its chats were edited before a failed archive was undone', async () => {
    splitService().undoes = 'nothing edited';
    await temporaryWorkspace(...REPO_NAMES);
    await expect(
      split(
        { 'repo-a': 'split', 'repo-b': 'remove', 'repo-c': 'remove' },
        loseCheckoutB,
      ),
    ).resolves.toBe(false);
    await expect(destination('repo-b')).resolves.toEqual(KEPT_FOR_RECOVERY);
    await expect(destination('repo-c')).resolves.toEqual(KEPT_FOR_RECOVERY);
  }, 60_000);

  it.each<[string, boolean, string | undefined]>([
    [
      'crashed before its last step, and only drops the recovery copy',
      true,
      undefined,
    ],
    [
      'could not put chats back, and keeps the recovery copy',
      false,
      'committed',
    ],
  ])(
    'never undoes at the next start a finished split that %s',
    async (_how, crashes, stage) => {
      const service = splitService();
      await temporaryWorkspace('repo-a', 'repo-b');
      if (crashes)
        setPendingSplitWriteHookForTests((record) => {
          if (record.stage === 'finalizing') throw new Error('crash');
        });
      else service.undoes = 'nothing';
      undo.push(() => setPendingSplitWriteHookForTests(undefined));
      await split(
        { 'repo-a': 'split', 'repo-b': crashes ? 'split' : 'remove' },
        crashes ? undefined : loseCheckoutB,
      );
      setPendingSplitWriteHookForTests(undefined);
      const key = service.calls[0]?.replace('split:', '');
      expect(service.calls).not.toContain(`undo:reconcile-undo:${key}`);

      service.calls.length = 0;
      await reconcilePendingDaemonSplitsForStartup([SOURCE.workspaceId]);
      expect(service.calls).toEqual(crashes ? [`discard:finalize:${key}`] : []);
      const record = await readPendingDaemonSplitRecord(
        SOURCE.workspaceId,
        SOURCE.worktreeId,
      );
      expect(record?.stage).toBe(stage);
      await expect(destination('repo-a')).resolves.toHaveLength(1);
    },
    60_000,
  );

  const splitWithUnknownOutcome = async (originals: string): Promise<void> => {
    const service = splitService();
    await temporaryWorkspace('repo-a');
    service.failSplit = (): CanopyOutcomeUnknownError =>
      new CanopyOutcomeUnknownError();
    await expect(split({ 'repo-a': 'split' })).rejects.toThrow(
      /retained for recovery/i,
    );
    const pending = (): ReturnType<typeof readPendingDaemonSplitRecord> =>
      readPendingDaemonSplitRecord(SOURCE.workspaceId, SOURCE.worktreeId);
    const key = service.calls[0]?.replace('split:', '');
    await expect(pending()).resolves.toMatchObject({
      idempotencyKey: key,
      reservations: [expect.anything()],
    });
    await expect(destination('repo-a')).resolves.toEqual(KEPT_FOR_RECOVERY);
    await expect(split({ 'repo-a': 'split' })).rejects.toThrow(
      /still unresolved/i,
    );
    await expect(pending()).resolves.toBeDefined();
    expect(service.requests.length).toBeGreaterThan(3);
    for (const request of service.requests)
      expect(request.requireIdleSource).toBe(true);

    const created = await createdFor('repo-a');
    const from = [SOURCE.workspaceId, SOURCE.worktreeId] as const;
    const to = [created?.id ?? '', created?.worktrees[0]?.uuid ?? ''] as const;
    const planFile = resolveTrackedPlansFilePath(...from);
    const planCopy = resolveTrackedPlansFilePath(...to);
    const file = join(getWorktreeAttachmentsDir(...from), 'repo-a.png');
    const fileCopy = join(getWorktreeAttachmentsDir(...to), 'repo-a.png');
    if (originals === 'gone')
      for (const path of [planFile, dirname(file)])
        rmSync(path, { recursive: true });
    if (originals === 'unreadable') put(planFile, 'not json');
    if (originals === 'older') {
      const plan = readFileSync(planCopy, 'utf8');
      writeFileSync(planCopy, plan.replace('# repo-a', '# My new plan'));
      put(fileCopy, 'changed');
    }
    const keptFile = originals === 'in place' ? planFile : planCopy;
    const kept = readFileSync(keptFile, 'utf8');
    service.failSplit = undefined;
    await reconcilePendingDaemonSplitsForStartup([SOURCE.workspaceId]);
    expect(readFileSync(file, 'utf8')).toBe('repo-a');
    expect(existsSync(fileCopy)).toBe(/unreadable|older/.test(originals));
    expect(readFileSync(keptFile, 'utf8')).toBe(kept);
    expect(new Set(service.calls)).toEqual(
      new Set([`split:${key}`, `undo:reconcile-undo:${key}`]),
    );
    expect(service.calls.length).toBeGreaterThanOrEqual(4);
    expect(service.requests[0]?.requireIdleSource).toBe(true);
    expect(service.requests.at(-1)).toEqual(service.requests[0]);
    expect((await pending()) !== undefined).toBe(originals === 'unreadable');
    expect((await createdFor('repo-a'))?.worktrees.length).toBe(
      originals === 'in place' ? undefined : 1,
    );
  };

  it.each(['in place', 'gone', 'unreadable', 'older'])(
    'keeps everything it created while the outcome of a split is unknown, refuses another split, and undoes the same one once the service answers, but deletes no only copy (originals %s)',
    splitWithUnknownOutcome,
    60_000,
  );

  const refuseFor =
    (reason: string): (() => Error) =>
    () =>
      refusal('failed_precondition', {
        details: { reason, splitOutcome: 'compensated' },
      });
  const openTurn = ({ projectId, worktreeId }: Scope): void => {
    undo.push(resetMainHostedTurnsForTests);
    openMainHostedTurn({
      projectId,
      worktreeId,
      chatId: 'just-opened',
      userMessageId: 'not-saved-yet',
    });
  };
  const RUNNING = 'Stop active chats before splitting this project.';

  it.each<[string, string, (service: SplitService) => void]>([
    [
      'the background service runs a turn there',
      RUNNING,
      (): void => {
        mockRunningChats = (): Promise<string[]> => Promise.resolve(['chat']);
      },
    ],
    [
      'the background service cannot say whether one runs',
      "Couldn't check whether chats are still running in this worktree. Try again.",
      (): void => {
        mockRunningChats = (): Promise<string[]> =>
          Promise.reject(new Error('The background service is not answering.'));
      },
    ],
    [
      'no service keeps track of its chats',
      "Couldn't check whether chats are still running in this worktree. Try again.",
      (): void => {
        mockSessionsServed = false;
      },
    ],
    [
      'the app has a turn open there',
      RUNNING,
      (): void =>
        openTurn({
          projectId: SOURCE.workspaceId,
          worktreeId: SOURCE.worktreeId,
        }),
    ],
    [
      'the background service finds a turn that started meanwhile',
      RUNNING,
      (service): void => {
        service.failSplit = refuseFor('source_chat_running');
      },
    ],
    [
      'the background service finds a queued message',
      'A chat in this worktree has a queued message. Send or remove it, then try again.',
      (service): void => {
        service.failSplit = refuseFor('source_message_queued');
      },
    ],
  ])(
    'leaves nothing behind when %s, and says why without naming the worktree',
    async (_when, message, setUp) => {
      const service = splitService();
      await temporaryWorkspace('repo-a');
      setUp(service);
      const approve = jest.fn(() => Promise.resolve());
      const error: unknown = await split(
        { 'repo-a': 'split' },
        { consumeDestructiveApproval: approve },
      ).catch((caught: unknown) => caught);
      const asked = service.failSplit !== undefined;
      expect(service.requests).toHaveLength(asked ? 1 : 0);
      expect(approve).toHaveBeenCalledTimes(asked ? 1 : 0);
      const { shown, sent } = inReleaseBuild(
        IPC_CHANNELS.workspaceSplitTemporary,
        error,
      );
      expect(String(error)).toContain(message);
      if (message !== RUNNING) expect(shown).toBe(message);
      for (const secret of [SOURCE.workspaceId, SOURCE.worktreeId, root])
        expect(sent).not.toContain(secret);
      await expect(destination('repo-a')).resolves.toBeUndefined();
      await expect(
        readPendingDaemonSplitRecord(SOURCE.workspaceId, SOURCE.worktreeId),
      ).resolves.toBeUndefined();
      expect(existsSync(join(checkout('repo-a'), 'README.md'))).toBe(true);
    },
    60_000,
  );

  it.each<
    [
      string,
      'hasUsedSplitDestinationChats' | 'hasSplitWorktreeStoredItems' | null,
    ]
  >([
    ['someone started a chat in it before the service refused', null],
    [
      'a turn opens in it while the app looks for chats after a refusal',
      'hasUsedSplitDestinationChats',
    ],
    [
      'a turn opens in it while the app looks for chats after they had moved',
      'hasSplitWorktreeStoredItems',
    ],
  ])(
    'keeps the new worktree of a failed split, marked for recovery, when %s',
    async (_when, look) => {
      const service = splitService();
      await temporaryWorkspace('repo-a');
      if (look === 'hasSplitWorktreeStoredItems')
        service.onSplit = (): void =>
          rmSync(
            getWorktreeAttachmentsDir(SOURCE.workspaceId, SOURCE.worktreeId),
            { recursive: true },
          );
      else service.failSplit = refuseFor('source_chat_running');
      if (look === null)
        service.onSplit = ([target]): Promise<void> => startChat(target);
      else {
        const real = splitItems[look];
        spied(jest.spyOn(splitItems, look)).mockImplementationOnce(
          async (projectId, worktreeId) => {
            const used = await real(projectId, worktreeId);
            openTurn({ projectId, worktreeId });
            return used;
          },
        );
      }
      const failed = jest.fn();
      await expect(
        split({ 'repo-a': 'split' }, { onSplitWorktreeFailed: failed }),
      ).rejects.toThrow(
        look === 'hasSplitWorktreeStoredItems' ? 'ENOENT' : RUNNING,
      );
      expect(failed).toHaveBeenCalledTimes(1);
      await expect(createdFor('repo-a')).resolves.toMatchObject({
        worktrees: [{ splitRecoveryRequired: true }],
      });
    },
    60_000,
  );

  it('keeps only the new worktree someone used when a later one cannot be reserved', async () => {
    const service = splitService();
    await temporaryWorkspace('repo-a', 'repo-b');
    const reserve = splitRecords.reserveSplitDestinationRecord;
    spied(jest.spyOn(splitRecords, 'reserveSplitDestinationRecord'))
      .mockImplementationOnce(async (request, commit) => {
        await reserve(request, commit);
        await startChat({
          projectId: request.workspaceId,
          worktreeId: request.worktree.uuid,
        });
      })
      .mockRejectedValueOnce(new Error('The list was not written.'));
    await expect(
      split({ 'repo-a': 'split', 'repo-b': 'split' }),
    ).rejects.toThrow('The list was not written.');
    expect(service.requests).toEqual([]);
    await expect(createdFor('repo-a')).resolves.toMatchObject({
      worktrees: [{ splitRecoveryRequired: true }],
    });
    await expect(createdFor('repo-b')).resolves.toBeUndefined();
  }, 60_000);

  it.each<[string, 'before' | 'reserved' | 'moved']>([
    ['before its approval is spent', 'before'],
    ['before the first move', 'reserved'],
    ['after the first move, which finishes it', 'moved'],
  ])(
    'stops, leaving everything as it was, when the paired device that asked is unpaired %s',
    async (_when, lostAt) => {
      const LOST = 'The paired session no longer authorizes this change.';
      const service = splitService();
      const repos = ['repo-a', 'repo-b'];
      await temporaryWorkspace(...repos);
      for (const repo of repos) put(join(checkout(repo), 'open.txt'), repo);
      let paired = true;
      const steps: string[] = [];
      const reach = (step: string): void => {
        steps.push(step);
        if (step === lostAt) paired = false;
      };
      const reserve = splitRecords.reserveSplitDestinationRecord;
      spied(
        jest.spyOn(splitRecords, 'reserveSplitDestinationRecord'),
      ).mockImplementation(async (...args) => {
        const record = await reserve(...args);
        reach('reserved');
        return record;
      });
      service.onSplit = (): void => reach('moved');
      const { previewRevision } = await preview();
      if (lostAt === 'before') paired = false;
      const splitting = splitTemporaryWorkspaceWorktree(
        {
          ...SOURCE,
          selections: { 'repo-a': 'split', 'repo-b': 'split' },
          rootAction: 'delete',
          previewRevision,
        },
        {
          assertCanRemove: () => {
            if (!paired) throw new Error(LOST);
          },
          consumeDestructiveApproval: () => {
            reach('approval spent');
            return Promise.resolve();
          },
        },
      );
      if (lostAt === 'moved') {
        await expect(splitting).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        for (const repo of repos) {
          const made = await createdFor(repo);
          const file = join(
            getWorktreeDir(made?.id ?? '', made?.worktrees[0]?.uuid ?? ''),
            'open.txt',
          );
          expect(readFileSync(file, 'utf8')).toBe(repo);
        }
        expect(paired).toBe(false);
        return;
      }
      await expect(splitting).rejects.toThrow(LOST);
      expect(steps).toEqual(
        lostAt === 'before' ? [] : ['approval spent', 'reserved', 'reserved'],
      );
      for (const repo of repos) {
        expect(readFileSync(join(checkout(repo), 'open.txt'), 'utf8')).toBe(
          repo,
        );
        await expect(createdFor(repo)).resolves.toBeUndefined();
      }
      const left = await readWorkspaceWorktrees(SOURCE.workspaceId);
      expect(left.map(({ uuid }) => uuid)).toEqual([SOURCE.worktreeId]);
    },
    60_000,
  );

  it.each([
    {
      pathFlavor: 'win32' as const,
      path: 'C:\\Work\\app',
      moves: ['c:/work/APP/src/a.ts', 'c:\\work\\APP\\tools'],
      stays: ['C:\\Work\\app2\\a.ts', 'C:\\Work\\app2'],
    },
    {
      pathFlavor: 'posix' as const,
      path: '/work/app',
      moves: ['/work/app/src/a.ts', '/work/app/tools'],
      stays: ['/work/app/../../etc/hosts', '/Work/app/tools'],
    },
  ])(
    'moves an open file and a pipeline run with their repository, as its preview says: $path',
    ({ pathFlavor, path, moves, stays }) => {
      const input = {
        pathFlavor,
        repoIds: ['repo-a'],
        repoCheckoutPathById: new Map([['repo-a', path]]),
        chatTabs: [moves[0], stays[0]].map((filePath) => ({
          id: filePath,
          title: filePath,
          kind: 'file' as const,
          filePath,
          createdAt: CREATED_AT,
          messages: [],
        })),
        archivedChats: [],
        executions: [moves[1], stays[1]].map((cwd) => ({
          id: cwd,
          pipeline_id: 'pipeline-1',
          pipeline_name: 'Pipeline',
          status: 'success' as const,
          status_reasons: [],
          started_at: CREATED_AT,
          cwd,
        })),
        plans: [],
      };
      const ids = (
        items:
          | Record<'fileTabs' | 'executions', readonly { id: string }[]>
          | undefined,
      ): string[] =>
        [...(items?.fileTabs ?? []), ...(items?.executions ?? [])].map(
          ({ id }) => id,
        );
      for (const { perRepo, root: rest } of [
        partitionSplitWorktreeItems(input),
        partitionSplitPreviewItems(input),
      ])
        expect([ids(perRepo.get('repo-a')), ids(rest)]).toEqual([moves, stays]);
    },
  );

  const migrate = (
    items: Partial<SplitWorktreeItemsAnalysis['root']>,
  ): ReturnType<typeof migrateSplitChatsAndPlans> => {
    const empty = {
      chatTabs: [],
      fileTabs: [],
      archivedChats: [],
      executions: [],
      plans: [],
      attachmentNames: [],
    };
    return migrateSplitChatsAndPlans({
      workspaceId: PROJECT,
      worktreeId: 'source',
      analysis: {
        perRepo: new Map([['repo-a', { ...empty, ...items }]]),
        root: empty,
      },
      targets: [
        {
          repoId: 'repo-a',
          destinationWorkspaceId: PROJECT,
          destinationWorktreeId: 'destination',
          oldCheckoutPath: join(root, 'old', 'repo-a'),
          newCheckoutPath: join(root, 'new', 'repo-a'),
        },
      ],
    });
  };

  it.each([
    ['clears them later', false],
    ['puts them back when the split is undone', true],
  ])(
    'keeps moved plans in the split source when they cannot be cleared now, and %s',
    async (_then, undone) => {
      const service = splitService();
      await createTrackedPlan({
        projectId: PROJECT,
        worktreeId: 'source',
        source: 'claude',
        content: '# Moves with its repo',
      });
      const ids = async (worktreeId: string): Promise<string[]> =>
        (await readTrackedPlansFileForIndex(PROJECT, worktreeId)).plans.map(
          ({ id }) => id,
        );
      const { plans } = await readTrackedPlansFileForIndex(PROJECT, 'source');
      const moved = plans.map(({ id }) => id);
      expect(moved).toHaveLength(1);
      const write = jest.mocked(writePlanRecordOnDaemon);
      const inProcess = write.getMockImplementation();
      if (!inProcess) throw new Error('No plan writer.');
      const failClears = (): void => {
        write.mockImplementation((params) =>
          params.write.kind === 'clear'
            ? Promise.reject(unavailable("Couldn't save the plan."))
            : inProcess(params),
        );
      };
      undo.push(() => write.mockImplementation(inProcess));
      failClears();
      const migration = await migrate({ plans });
      write.mockImplementation(inProcess);
      expect(service.requests).toEqual([
        {
          source: { projectId: PROJECT, worktreeId: 'source' },
          targets: [],
          requireIdleSource: true,
        },
      ]);
      await expect(ids('destination')).resolves.toEqual(moved);
      await expect(ids('source')).resolves.toEqual(moved);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([
        entryOf('source'),
      ]);

      recordHolds();
      listed = ['source', 'destination'];
      await sweep();
      await expect(ids('source')).resolves.toEqual(moved);
      if (undone) {
        await undoSplitChatsAndPlansMigration(migration);
        expect(existsSync(plansFile('destination'))).toBe(false);
        await expect(ids('source')).resolves.toEqual(moved);
        return;
      }
      listed = ['destination'];
      await sweep();
      expect(existsSync(plansFile('source'))).toBe(false);
      await expect(ids('destination')).resolves.toEqual(moved);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

  it('keeps the split record on disk until the split is finished or undone, and resolves one left by a crash without losing what it wrote', async () => {
    const service = splitService();
    const directory = inWorkspace(PROJECT, 'split-recovery');
    const pending = join(directory, 'pending-split-source.json');
    const attachment = join(root, 'moved.png');
    const chatTabs = [
      { id: 'chat-1', title: 'Chat', createdAt: CREATED_AT, messages: [] },
    ];
    const flushed: string[] = [];
    setSplitDirectoryFlushForTests((path) => {
      flushed.push(path);
      return Promise.resolve();
    });
    undo.push(() => setSplitDirectoryFlushForTests(undefined));
    const lastKey = (): string | undefined =>
      service.calls[0]?.replace('split:', '');

    const finished = await migrate({ chatTabs });
    expect(flushed).toEqual(
      expect.arrayContaining([inWorkspace(PROJECT), directory]),
    );
    await expect(
      readPendingDaemonSplitRecord(PROJECT, 'source'),
    ).resolves.toMatchObject({
      idempotencyKey: lastKey(),
      reconciledSplitResult: { outcome: 'applied' },
    });
    await finalizeSplitChatsAndPlansMigration(finished);
    expect(service.calls.slice(1)).toEqual([`discard:finalize:${lastKey()}`]);
    expect(existsSync(pending)).toBe(false);

    service.calls.length = 0;
    const undone = await migrate({ chatTabs });
    expect(existsSync(pending)).toBe(true);
    await undoSplitChatsAndPlansMigration(undone);
    expect(service.calls.slice(1)).toEqual([
      `undo:reconcile-undo:${lastKey()}`,
    ]);
    expect(existsSync(pending)).toBe(false);

    const source = { projectId: PROJECT, worktreeId: 'source' };
    const target = { workspaceId: PROJECT, worktreeId: 'destination' };
    put(pending, {
      version: 1,
      source,
      idempotencyKey: 'left-by-crash',
      request: {
        source,
        targets: [
          {
            destination: { projectId: PROJECT, worktreeId: 'destination' },
            chatIds: ['chat-1'],
          },
        ],
      },
      reservations: [],
      createdWorkspaceIds: [],
      writtenAttachmentPaths: [
        {
          ...target,
          sourcePath: join(root, 'source.png'),
          destinationPath: attachment,
        },
      ],
      writtenPlans: [],
      createdAt: CREATED_AT,
    });
    put(attachment, 'bytes');
    service.calls.length = 0;
    const resolveLeftover = (): Promise<unknown> =>
      reconcilePendingDaemonSplitItems(PROJECT, 'source');
    const unresolved = async (): Promise<void> => {
      await expect(resolveLeftover()).rejects.toThrow(/unresolved/i);
      expect(existsSync(attachment)).toBe(true);
      expect(existsSync(pending)).toBe(true);
    };
    service.served = false;
    await unresolved();
    service.served = true;
    service.failSplit = (): RuntimeErrors.CanopyOperationError =>
      new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Chat storage format is pending.',
        retry: { kind: 'never' },
      });
    await unresolved();

    service.failSplit = undefined;
    service.onSplit = (): void => {
      renameSync(pending, `${pending}.parked`);
      mkdirSync(join(pending, 'blocker'), { recursive: true });
    };
    await expect(resolveLeftover()).rejects.toThrow();
    expect(existsSync(attachment)).toBe(true);
    service.onSplit = (): undefined => undefined;
    rmSync(pending, { recursive: true });
    renameSync(`${pending}.parked`, pending);
    expect(service.calls.join()).not.toContain('undo');

    service.calls.length = 0;
    await expect(resolveLeftover()).resolves.toBeDefined();
    expect(service.calls).toEqual([
      'split:left-by-crash',
      'undo:reconcile-undo:left-by-crash',
    ]);
    expect(existsSync(attachment)).toBe(false);
  });
});

describe('a start with an unfinished worktree that has no creation record', () => {
  const LIMIT_MS = 30_000;
  const READY = 'ready';
  const REVIEW = 'marked, broken git-error';
  const repoPath = (repo: string): string => join(root, 'repos', repo);
  const setups = jest.fn(() => Promise.resolve());

  interface Case {
    repos?: 'no root' | 'one is missing' | 'all there';
    folder: 'checkout' | 'files' | 'empty' | 'gone';
    linked?: boolean;
    marked?: boolean;
    data?: 'note.md' | 'panel-layout.json';
    plan?: boolean;
  }
  interface Made {
    folder: string;
    checkout: string;
    dataFolder: string;
    look: () => Promise<{ shown: string[]; kept: string[] }>;
  }

  beforeEach(() => {
    root = realpathSync(root);
    process.env.CANOPY_DATA_DIR = root;
    setups.mockClear();
    spied(
      jest.spyOn(projectRuntime, 'startProjectWorktreePostCreateSetup'),
    ).mockImplementation(setups);
    spied(
      jest.spyOn(workspaceRuntime, 'startWorkspaceWorktreePostCreateSetup'),
    ).mockImplementation(setups);
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: () => Promise.reject(new Error('No split here.')),
      undo: () => Promise.reject(new Error('No undo here.')),
    });
    undo.push(() => setChatScopeSplitRouteForTests(undefined));
  });

  const unfinished = (uuid: string, marked = false): WorktreeData => ({
    uuid,
    displayName: uuid === LIVE ? 'task' : uuid,
    branchName: uuid === LIVE ? 'task' : uuid,
    createdAt: CREATED_AT,
    setupPhase: 'git-pending',
    ...(marked && { splitRecoveryRequired: true }),
  });

  async function make(input: Case): Promise<Made> {
    if (input.linked) {
      mkdirSync(join(root, 'real'));
      symlinkSync(join(root, 'real'), join(root, 'linked'), 'junction');
      process.env.CANOPY_DATA_DIR = join(root, 'linked');
    }
    for (const repo of ['root-repo', 'repo-a', 'repo-b'])
      initRepository(repoPath(repo));
    const type = input.repos ? 'multi-repo' : 'single-repo';
    const withRoot = input.repos !== undefined && input.repos !== 'no root';
    const members = input.repos === 'one is missing' ? ['a', 'b'] : ['a'];
    putIndex({ id: PROJECT, type });
    put(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type,
      ...(!input.repos && { repoPath: repoPath('repo-a') }),
      ...(withRoot && { sourceRepoPath: repoPath('root-repo') }),
      repos: input.repos
        ? members.map((id) => ({
            id: `repo-${id}`,
            name: id,
            repoPath: repoPath(`repo-${id}`),
          }))
        : [],
    });
    registerWorkspaceTypes(new Map([[PROJECT, type]]));
    undo.push(await installRoutedW5GoldenStore({ routeMetadata: true }));
    await restoreWorkspaceWorktrees(PROJECT, [unfinished(LIVE, input.marked)]);
    const folder = getWorkspaceWorktreeDir(PROJECT, LIVE);
    const checkout = input.repos
      ? getWorkspaceWorktreeRepoDir(PROJECT, LIVE, 'repo-a')
      : folder;
    const dataFolder = inWorkspace(PROJECT, 'worktree-data', LIVE);
    if (input.data) put(join(dataFolder, input.data), 'saved');
    if (input.plan)
      await createTrackedPlan({
        projectId: PROJECT,
        worktreeId: LIVE,
        source: 'claude',
        content: '# Kept plan',
      });
    mkdirSync(dirname(folder), { recursive: true });
    if (input.folder === 'checkout') {
      const add = ['worktree', 'add', '-b', 'task'];
      if (withRoot) git(repoPath('root-repo'), ...add, folder);
      git(repoPath('repo-a'), ...add, checkout);
      put(join(checkout, 'README.md'), 'changed');
    }
    if (input.folder === 'empty') mkdirSync(folder);
    if (input.folder === 'checkout' || input.folder === 'files')
      put(join(checkout, 'open-work.txt'), 'open work');
    const has = (path: string, content: string): boolean =>
      existsSync(path) && readFileSync(path, 'utf8') === content;
    return {
      folder,
      checkout,
      dataFolder,
      look: async () => ({
        shown: (
          await listWorkspaceItems({ includeEmptyTemporary: true })
        ).flatMap((item) =>
          'worktrees' in item
            ? item.worktrees.map(
                ({ splitRecoveryRequired, setupPhase, healthIssue }) =>
                  [
                    splitRecoveryRequired === true && 'marked',
                    setupPhase === 'git-pending' && 'unfinished',
                    healthIssue && `${healthIssue.status} ${healthIssue.code}`,
                    healthIssue?.gitError !== undefined && 'names the split',
                  ]
                    .filter(Boolean)
                    .join(', ') || READY,
              )
            : [],
        ),
        kept: [
          existsSync(folder) && 'folder',
          has(join(checkout, 'open-work.txt'), 'open work') && 'open work',
          has(join(checkout, 'README.md'), 'changed') && 'changes',
          input.data &&
            has(join(dataFolder, input.data), 'saved') &&
            input.data,
          existsSync(plansFile(LIVE)) && 'plan',
        ].filter((name) => typeof name === 'string'),
      }),
    };
  }
  const WORK = ['folder', 'open work', 'changes'];

  it(
    'finishes it, with its open work, when Git lists the checkout of each repository',
    async () => {
      const { look } = await make({ repos: 'all there', folder: 'checkout' });
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ shown: [READY], kept: WORK });
      expect(setups).toHaveBeenCalledTimes(1);
    },
    LIMIT_MS,
  );

  it(
    'leaves it unfinished while Git cannot answer, then finishes it and starts its setup once',
    async () => {
      const { look } = await make({ folder: 'checkout' });
      const config = join(repoPath('repo-a'), '.git', 'config');
      const before = readFileSync(config, 'utf8');
      put(config, '[');
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ shown: ['unfinished'], kept: WORK });
      expect(setups).not.toHaveBeenCalled();
      put(config, before);
      for (let start = 0; start < 2; start += 1) {
        await reconcileGitPendingWorktrees();
        expect(await look()).toEqual({ shown: [READY], kept: WORK });
        expect(setups).toHaveBeenCalledTimes(1);
      }
    },
    LIMIT_MS,
  );

  it.each<[string, Case, string[], string?]>([
    [
      'has files Git does not list',
      { folder: 'files' },
      ['folder', 'open work'],
    ],
    [
      'has its data folder behind a link',
      { linked: true, folder: 'checkout' },
      WORK,
    ],
    [
      'has several repositories and no root',
      { repos: 'no root', folder: 'checkout' },
      WORK,
    ],
    [
      'lost the checkout of one repository',
      { repos: 'one is missing', folder: 'checkout' },
      WORK,
    ],
    ['has only a plan', { folder: 'gone', plan: true }, ['plan']],
    ['has only a note', { folder: 'gone', data: 'note.md' }, ['note.md']],
    [
      'has only a window layout',
      { folder: 'gone', data: 'panel-layout.json' },
      ['panel-layout.json'],
    ],
    ['has nothing', { folder: 'gone' }, []],
    ['has an empty folder', { folder: 'empty' }, ['folder']],
    [
      'was reserved by a split, which it names',
      { folder: 'files', marked: true },
      ['folder', 'open work'],
      `${REVIEW}, names the split`,
    ],
  ])(
    'keeps everything and asks for a review, at every start, when it %s',
    async (_what, input, kept, shown = REVIEW) => {
      const { look } = await make(input);
      for (let start = 0; start < 3; start += 1) {
        await reconcileGitPendingWorktrees();
        expect(await look()).toEqual({ shown: [shown], kept });
      }
      expect(await pendingWorktreeDataPurges()).toEqual([]);
      expect(setups).not.toHaveBeenCalled();
    },
    LIMIT_MS,
  );

  it.each<[string, Case]>([
    ['one repository', { folder: 'empty' }],
    [
      'several repositories and a root',
      { repos: 'one is missing', folder: 'empty' },
    ],
    ['several repositories and no root', { repos: 'no root', folder: 'empty' }],
  ])(
    'keeps a file written into its folder meanwhile, in a project of %s',
    async (_what, input) => {
      const { look, folder } = await make(input);
      const late = join(folder, 'late.txt');
      const read = listWorkspaceItems;
      const reading = spied(
        jest.spyOn(workspaceService, 'listWorkspaceItems'),
      ).mockImplementation(async (options) => {
        const items = await read(options);
        put(late, 'late work');
        return items;
      });
      await reconcileGitPendingWorktrees();
      expect(reading).toHaveBeenCalled();
      expect(readFileSync(late, 'utf8')).toBe('late work');
      expect(await look()).toEqual({ shown: [REVIEW], kept: ['folder'] });
    },
    LIMIT_MS,
  );

  it.each<[string, Case, 'files' | 'checkout' | null]>([
    ['its folder', { folder: 'gone' }, 'files'],
    ['its folder', { folder: 'gone' }, null],
    ['its folder', { folder: 'gone' }, 'checkout'],
    ['its data', { folder: 'gone' }, 'files'],
    [
      'the folder of its repositories',
      { repos: 'all there', folder: 'checkout' },
      'checkout',
    ],
    ['the folder of all checkouts', { folder: 'checkout' }, 'checkout'],
  ])(
    'touches nothing behind a link and asks for a review when %s is one (%#)',
    async (what, input, target) => {
      const made = await make(input);
      const places: Record<string, string> = {
        'its folder': made.folder,
        'its data': made.dataFolder,
        'the folder of its repositories': join(made.folder, 'repos'),
        'the folder of all checkouts': dirname(made.folder),
      };
      const link = places[what];
      const theirs = join(root, 'theirs');
      rmSync(link, { recursive: true, force: true });
      let sentinel: string | undefined;
      if (target === 'checkout') {
        const other = join(theirs, relative(link, made.checkout));
        git(repoPath('repo-a'), 'worktree', 'prune');
        git(repoPath('repo-a'), 'worktree', 'add', '-b', 'other', other);
        sentinel = join(other, 'open-work.txt');
      } else {
        mkdirSync(theirs);
        if (target === 'files') sentinel = join(theirs, 'theirs.txt');
      }
      if (sentinel) put(sentinel, 'theirs');
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(theirs, link, 'junction');
      const state = (): unknown => ({
        link: lstatSync(link).isSymbolicLink(),
        files: readdirSync(theirs, { recursive: true }).sort(),
        contents: sentinel && readFileSync(sentinel, 'utf8'),
        registered: git(repoPath('repo-a'), 'worktree', 'list'),
      });
      const before = state();
      for (let start = 0; start < 2; start += 1) {
        await reconcileGitPendingWorktrees();
        expect((await made.look()).shown).toEqual([REVIEW]);
        expect(state()).toEqual(before);
      }
      expect(setups).not.toHaveBeenCalled();
    },
    LIMIT_MS,
  );

  it(
    'keeps what Git has registered when the folders are gone',
    async () => {
      const { look, folder } = await make({
        repos: 'one is missing',
        folder: 'checkout',
        linked: true,
      });
      const repos = ['root-repo', 'repo-a'].map(repoPath);
      for (const [index, repo] of repos.entries())
        git(repo, 'worktree', 'add', '-b', 'away', join(root, `away-${index}`));
      const registered = (): string[] =>
        repos.flatMap((repo) => git(repo, 'worktree', 'list').split('\n'));
      for (const gone of [folder, join(root, 'away-0'), join(root, 'away-1')])
        rmSync(gone, { recursive: true });
      const before = registered();
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ shown: [REVIEW], kept: [] });
      expect(registered()).toEqual(before);
    },
    LIMIT_MS,
  );

  it(
    'finishes the others when the record of one cannot be written',
    async () => {
      const { look, folder } = await make({ folder: 'checkout' });
      const others = [TASK, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'];
      for (const id of others)
        git(
          repoPath('repo-a'),
          ...['worktree', 'add', '-b', id, join(dirname(folder), id)],
        );
      await restoreWorkspaceWorktrees(
        PROJECT,
        [others[0], LIVE, others[1]].map((id) => unfinished(id)),
      );
      const write = worktreeRepair.reconcileWorktreeRecovery;
      spied(
        jest.spyOn(worktreeRepair, 'reconcileWorktreeRecovery'),
      ).mockImplementation((request) =>
        request.worktreeId === others[0]
          ? Promise.reject(new Error('The list cannot be written.'))
          : write(request),
      );
      await reconcileGitPendingWorktrees();
      expect((await look()).shown.sort()).toEqual([READY, READY, 'unfinished']);
      expect(setups).toHaveBeenCalledTimes(2);
    },
    LIMIT_MS,
  );

  it(
    'asks for a review while its folder is away, and a later check finishes it once the folder is back',
    async () => {
      const { look, folder } = await make({ folder: 'checkout' });
      renameSync(folder, join(root, 'away'));
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ shown: [REVIEW], kept: [] });
      renameSync(join(root, 'away'), folder);
      expect(await retryWorktreeHealthCheck(PROJECT, LIVE)).toMatchObject({
        healthy: true,
      });
      expect(await look()).toEqual({ shown: [READY], kept: WORK });
    },
    LIMIT_MS,
  );
});

describe('a file the app itself attaches to a worktree', () => {
  it.each<[string, (during: () => Promise<void>) => Promise<unknown>, object]>([
    [
      'archived',
      (during): Promise<unknown> =>
        withWorkspaceTargetArchiveDrain(PROJECT, WORKTREE, async () => {
          await during();
          throw new Error('The archive failed.');
        }).catch((error: unknown) => error),
      {
        message:
          'This worktree is being archived. Retry after archiving finishes.',
      },
    ],
    [
      'cleaned up',
      async (during): Promise<void> => {
        const release = await holdWorktreeDataForCleanup(PROJECT, WORKTREE);
        await during();
        release();
      },
      { payload: { details: { fence: 'held' } } },
    ],
  ])(
    'is refused while the worktree is being %s, and taken once that ended',
    async (_what, whileHeld, refusal) => {
      recordHolds();
      const directory = getWorktreeAttachmentsDir(PROJECT, WORKTREE);
      const attach = (): Promise<unknown> =>
        desktopWorkspaceAttachmentsHost.importSource(
          { workspaceId: PROJECT, worktreeId: WORKTREE, scopeClass: 'code' },
          { kind: 'inline', filename: 'late.txt', bytes: Buffer.from('late') },
        );
      await whileHeld(async () => {
        await expect(attach()).rejects.toMatchObject(refusal);
        expect(existsSync(directory)).toBe(false);
      });
      await attach();
      expect(readdirSync(directory)).toEqual(['late.txt']);
    },
  );
});
