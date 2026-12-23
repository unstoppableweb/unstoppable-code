/**
 * Desktop deletion of a worktree's data holds that data on the daemon first:
 * the dataCleanup hold is confirmed before any plan, review or detected-plan
 * file is removed, and released only once they are gone. A daemon session
 * that exists is asked whatever the read routes' latch says. A failed
 * publish does not block the deletion; the worktree is queued, and the next
 * owner session holds, removes and releases it again. The daemon alone
 * removes the detected-plans file (CAN-4494); a clear it can't take now
 * keeps the file and queues the worktree, and a damaged file is not queued.
 */
// Loaded first: it mocks node:worker_threads for the W5 authority's worker.
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  loadFolderEntryCommit,
  type FolderEntryCommit,
} from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type * as BackgroundServiceStatusModule from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import type * as InProcessPlanWrites from '../../__tests__/helpers/in-process-plan-writes';
import type * as FsPromises from 'node:fs/promises';
import type * as RuntimeErrors from '@canopy/core-runtime/runtime/errors';
import type * as WorktreeFenceKey from '@canopy/core-runtime/node/filesystem/worktree-fence-key';
import type * as DetectedWriteRoute from '../daemon-plan-detected-write-route';
import type * as WorkspaceTargetExclusion from '../workspace-target-exclusion';
import type * as DaemonPanelLayoutRouteModule from '../../panels/daemon-panel-layout-route';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

// No daemon process here: the tracked-plans clear runs the daemon's own
// writer in process, as the daemon is the plans file's only writer (CAN-9910).
// The record write is a mock so a case can have the daemon refuse it.
jest.mock('../daemon-plan-write-route', () => {
  const route = jest
    .requireActual<
      typeof InProcessPlanWrites
    >('../../__tests__/helpers/in-process-plan-writes')
    .inProcessPlanWriteRoute();
  return {
    ...route,
    writePlanRecordOnDaemon: jest.fn(route.writePlanRecordOnDaemon),
  };
});
// CAN-4494 B2: the detected-plans clear runs the daemon's own handler in
// process. A dataCleanup hold a confirmer acknowledged stands for the daemon
// fence's hold; with no confirmer, or one that refused, the daemon holds
// nothing and refuses the clear, as it does with no owner session.
const mockHeld = new Map<string, number>();
// Pass-through removals, so a case can show main removes no detected file.
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return { ...actual, rm: jest.fn(actual.rm), unlink: jest.fn(actual.unlink) };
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
        .requireActual<
          typeof InProcessPlanWrites
        >('../../__tests__/helpers/in-process-plan-writes')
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
let mockPanelLayoutCleanupImpl:
  | ((
      workspaceId: string,
      worktreeId: string,
      storageKey: string,
    ) => Promise<void>)
  | null = null;
jest.mock('../../panels/daemon-panel-layout-route', () => {
  const actual = jest.requireActual<typeof DaemonPanelLayoutRouteModule>(
    '../../panels/daemon-panel-layout-route',
  );
  return {
    ...actual,
    cleanupWorktreePanelLayoutInDaemon: jest.fn(
      (
        workspaceId: string,
        worktreeId: string,
        storageKey: string,
      ): Promise<void> =>
        mockPanelLayoutCleanupImpl
          ? mockPanelLayoutCleanupImpl(workspaceId, worktreeId, storageKey)
          : Promise.resolve(),
    ),
  };
});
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
let mockCancelFails = false;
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
jest.mock('../../code-graph/daemon-code-graph-route', () => ({
  drainDaemonCodeGraphWorktree: jest.fn(() => Promise.resolve()),
  cancelUnavailableDaemonCodeGraphBuilds: jest.fn(() => Promise.resolve()),
}));
let mockLatched = false;
// Every member, so a background caller (a failed daemon host setup observes
// `host_unavailable`; a held preferences save notes it) never throws into a
// later test. Typed, so a new member fails to compile here, not at random.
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

import type {
  CoreMutationFencePublishParams,
  CoreMutationFencePublishResult,
} from '@canopy/protocol/canopy-core';
import { runWithCapturedWorktreeKeys } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { runAsLocalFenceHolder } from '../../app-advisor/local-fence-holder';
import {
  connectSplitLockFences,
  createSplitLockFencePublisher,
  ownerFenceSession,
  type FenceActivityFrame,
  type FenceOwnerClient,
  type FenceOwnerSession,
} from '../../canopy-runtime/daemon-split-lock-fences';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorkEntriesFilePath,
  w5RecordReadPaths,
} from '../paths';
import {
  resolveDetectedPlansFilePath,
  resolveTrackedPlansFilePath,
} from '../resolve-worktree';
import { restoreWorkspaceWorktrees } from '../workspace-persistence';
import { registerWorkspaceTypes } from '../workspace-registry';
import {
  resetWorkspaceTargetExclusionsForTests,
  setWorkspaceTargetHoldConfirmer,
  withWorkspaceTargetArchiveDrain,
  type WorkspaceTargetHold,
} from '../workspace-target-exclusion';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  cleanupPersistedWorktreeData,
  rollbackWorkEntryWithCleanupHolds,
} from '../worktree-data-cleanup';
import {
  holdWorktreeDataForCleanup,
  pendingWorktreeDataPurges,
  queueWorktreeDataPurge,
  listWorktreePageThroughCore,
  requestWorktreeDataPurgeSweep,
  setPanelLayoutModeFolderCommitForTests,
  setPostCommitPurgeSweepForTests,
  sweepPendingWorktreeDataPurges,
  type ListWorktreePage,
} from '../worktree-data-purge-queue';
import { writePlanRecordOnDaemon } from '../daemon-plan-write-route';
import { clearDetectedPlansOnDaemon } from '../daemon-plan-detected-write-route';
import * as fsPromises from 'node:fs/promises';
import {
  createTrackedPlan,
  readTrackedPlansFileForIndex,
} from '../plan-persistence';
import {
  migrateSplitChatsAndPlans,
  setSplitChatAdmissionForTests,
  undoSplitChatsAndPlansMigration,
} from '../split-temporary-workspace-items';

const PROJECT = 'fence-project';
const WORKTREE = 'fence-worktree';

let root: string;
let priorRoot: string | undefined;
let undoConfirmer: () => void = () => undefined;
/** The worktrees core lists, complete in one page; none listed fails. */
let listed: readonly string[] | undefined;
const listedPage: ListWorktreePage = () =>
  listed === undefined
    ? Promise.reject(new Error('No worktree listing.'))
    : Promise.resolve({
        worktreeIds: listed,
        nextCursor: null,
        collectionRevision: 1,
      });

const plansFile = (key = WORKTREE): string =>
  join(root, 'workspaces', PROJECT, 'plans', `${key}.json`);
const detectedFile = (key = WORKTREE): string =>
  join(root, 'workspaces', PROJECT, 'detected-plans', `${key}.json`);

function seed(key = WORKTREE): void {
  for (const [path, body] of [
    [plansFile(key), { version: 1, plans: [] }],
    [detectedFile(key), { version: 1, entries: [] }],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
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
  if (nativeBuildDir !== undefined) {
    try {
      rmSync(nativeBuildDir, { recursive: true, force: true });
    } catch {
      // Loaded native addon stays pinned on Windows until process exit.
    }
  }
});

beforeEach(() => {
  priorRoot = process.env.CANOPY_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'data-cleanup-hold-'));
  process.env.CANOPY_DATA_DIR = root;
  registerWorkspaceTypes(new Map());
  resetWorkspaceTargetExclusionsForTests();
  mockLatched = false;
  mockCancelFails = false;
  listed = undefined;
  setPanelLayoutModeFolderCommitForTests(nativeFolderCommit ?? null);
  seed();
});

afterEach(() => {
  setPanelLayoutModeFolderCommitForTests(null);
  undoConfirmer();
  undoConfirmer = (): void => undefined;
  registerWorkspaceTypes(new Map());
  if (priorRoot === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = priorRoot;
  rmSync(root, { recursive: true, force: true });
});

/** A confirmer that records each hold and what was on disk at each step. */
function recordingConfirmer(events: string[]): void {
  undoConfirmer = setWorkspaceTargetHoldConfirmer(
    (projectId, worktreeId, hold: WorkspaceTargetHold) => {
      events.push(
        `hold ${hold} ${projectId}/${worktreeId} plans=${existsSync(plansFile())} detected=${existsSync(detectedFile())}`,
      );
      return Promise.resolve(() => {
        events.push(
          `release ${hold} plans=${existsSync(plansFile())} detected=${existsSync(detectedFile())}`,
        );
      });
    },
  );
}

it('holds the worktree data on the daemon before removing it, and releases after', async () => {
  const events: string[] = [];
  recordingConfirmer(events);
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=false detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('still holds the data when the read routes are latched but a daemon session exists', async () => {
  mockLatched = true;
  const events: string[] = [];
  recordingConfirmer(events);
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(events[0]).toBe(
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
  );
});

it('deletes anyway when the hold cannot be published, and queues the worktree for the next owner session', async () => {
  undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner session is gone.')),
  );
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(existsSync(plansFile())).toBe(false);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: WORKTREE,
      checkoutName: WORKTREE,
    },
  ]);

  // A write that landed while the owner was away is removed by the sweep,
  // under the hold, and the queue is cleared. The list shows it is gone.
  undoConfirmer();
  listWorktrees([LIVE]);
  seed();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=false detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

// CAN-4494 B2 contract change: with no owner session the daemon holds nothing
// and refuses the detected-plans clear, so the file stays and the worktree is
// queued for the next owner lease (tracked plans clear in process here).
it('publishes nothing without a daemon to hold the data, keeps the detected plans and queues the worktree', async () => {
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(existsSync(plansFile())).toBe(false);
  expect(existsSync(detectedFile())).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: WORKTREE,
      checkoutName: WORKTREE,
    },
  ]);
});

it('deletes anyway when the worktree cannot be queued either', async () => {
  undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner session is gone.')),
  );
  // The queue file can't be read or written.
  mkdirSync(join(root, 'worktree-data-purges.json'));
  const warnings = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(existsSync(plansFile())).toBe(false);
  // CAN-4494 B2 contract change, as tracked plans: main never removes the
  // detected-plans file, and the daemon holds nothing to clear it under.
  expect(existsSync(detectedFile())).toBe(true);
  // Nothing was queued, so the warning promises no automatic removal.
  expect(warnings).toContain(
    "Failed to remove detected plans for this worktree: Couldn't remove these detected plans, and couldn't schedule their removal for later.",
  );
});

it('promises no automatic removal when the detected-plans clear is unavailable and the worktree cannot be queued', async () => {
  // The route itself refuses: latched, it sends nothing.
  mockLatched = true;
  jest
    .mocked(clearDetectedPlansOnDaemon)
    .mockImplementationOnce(
      jest.requireActual<typeof DetectedWriteRoute>(
        '../daemon-plan-detected-write-route',
      ).clearDetectedPlansOnDaemon,
    );
  const events: string[] = [];
  recordingConfirmer(events);
  mkdirSync(join(root, 'worktree-data-purges.json'));
  const warnings = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  // The hold was published, so the clear's own refusal is what went unqueued.
  expect(events[0]).toBe(
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
  );
  expect(existsSync(detectedFile())).toBe(true);
  expect(warnings).toContain(
    "Failed to remove detected plans for this worktree: Couldn't remove these detected plans, and couldn't schedule their removal for later.",
  );
  expect(warnings.join('\n')).not.toContain('removed automatically');
});

it('queues the worktree when the hold is published but the detected-plans clear is unavailable, and a sweep clears it', async () => {
  // The route itself refuses: latched, it sends nothing.
  mockLatched = true;
  jest
    .mocked(clearDetectedPlansOnDaemon)
    .mockImplementationOnce(
      jest.requireActual<typeof DetectedWriteRoute>(
        '../daemon-plan-detected-write-route',
      ).clearDetectedPlansOnDaemon,
    );
  const events: string[] = [];
  recordingConfirmer(events);
  const warnings = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=false detected=true',
  ]);
  expect(warnings).toContain(
    "Failed to remove detected plans for this worktree: Couldn't remove these detected plans because the app's background service is unavailable. They'll be removed automatically once it's back.",
  );
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: WORKTREE,
      checkoutName: WORKTREE,
    },
  ]);
  mockLatched = false;
  listWorktrees([LIVE]);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(existsSync(detectedFile())).toBe(false);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('refuses a damaged detected-plans file, keeps its bytes and does not queue it', async () => {
  writeFileSync(detectedFile(), '{bad');
  const events: string[] = [];
  recordingConfirmer(events);
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(readFileSync(detectedFile(), 'utf8')).toBe('{bad');
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it("clears a legacy-keyed worktree's detected plans on a reachable daemon under its captured key, and main removes nothing itself", async () => {
  seed('legacy-key');
  const events: string[] = [];
  recordingConfirmer(events);
  const rm = jest.mocked(fsPromises.rm);
  const unlink = jest.mocked(fsPromises.unlink);
  rm.mockClear();
  unlink.mockClear();
  const clear = jest.mocked(clearDetectedPlansOnDaemon);
  const daemonClear = clear.getMockImplementation();
  let removedByDaemon: unknown[] = [];
  clear.mockImplementationOnce(async (params) => {
    const before = rm.mock.calls.length;
    const result = await (daemonClear as typeof clearDetectedPlansOnDaemon)(
      params,
    );
    removedByDaemon = rm.mock.calls.slice(before).map(([path]) => path);
    return result;
  });
  await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
    captured: {
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: 'legacy-key',
      checkoutName: 'legacy-checkout',
    },
  });
  expect(clear).toHaveBeenCalledWith({
    scope: { projectId: PROJECT, worktreeId: WORKTREE },
    storageKey: 'legacy-key',
  });
  expect(existsSync(detectedFile('legacy-key'))).toBe(false);
  expect(existsSync(detectedFile())).toBe(true);
  // The only removal of a detected-plans file is the daemon's clear.
  const detectedRemovals = [...rm.mock.calls, ...unlink.mock.calls]
    .map(([path]) => String(path))
    .filter((path) => path.includes('detected-plans'));
  expect(detectedRemovals).toEqual([detectedFile('legacy-key')]);
  expect(removedByDaemon).toContain(detectedFile('legacy-key'));
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it("sweeps a legacy-keyed worktree's data under the key captured when it was queued", async () => {
  const legacy = {
    workspaceId: PROJECT,
    worktreeId: WORKTREE,
    storageKey: 'legacy-key',
    checkoutName: 'legacy-checkout',
  };
  await runWithCapturedWorktreeKeys(legacy, () =>
    queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE }),
  );
  // The worktree's row is gone; a write landed under its legacy key.
  listWorktrees([LIVE]);
  seed('legacy-key');
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events[0]).toMatch(`hold dataCleanup ${PROJECT}/${WORKTREE}`);
  expect(existsSync(plansFile('legacy-key'))).toBe(false);
  expect(existsSync(detectedFile('legacy-key'))).toBe(false);
  // Files under the bare ID are not this worktree's, so they stay.
  expect(existsSync(plansFile())).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('drops a queued cowork worktree, which keeps no plans, and still sweeps the entries after it', async () => {
  registerWorkspaceTypes(new Map([['cowork-project', 'cowork']]));
  await queueWorktreeDataPurge({
    projectId: 'cowork-project',
    worktreeId: 'home',
  });
  await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE });
  listWorktrees([LIVE]);
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(existsSync(plansFile())).toBe(false);
  expect(existsSync(detectedFile())).toBe(false);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

const LIVE = '22222222-2222-4222-8222-222222222222';

/** Lists the project's worktrees, as core.worktree.list does for live ones. */
function listWorktrees(ids: readonly string[]): void {
  listed = ids;
}

// CAN-9910: the daemon is the plans file's only writer. When a split has
// installed the moved plans at their destination but the daemon can't take
// the source's clear, the split no longer fails and main writes nothing: the
// source is queued, and the sweep clears its plans once it is gone and the
// daemon is back.
it("queues a split source's plans clear when the daemon is down, and the sweep clears it", async () => {
  const SOURCE = 'split-source';
  const DESTINATION = 'split-destination';
  await createTrackedPlan({
    projectId: PROJECT,
    worktreeId: SOURCE,
    source: 'claude',
    content: '# Moves with its repo',
  });
  const sourcePlans = (await readTrackedPlansFileForIndex(PROJECT, SOURCE))
    .plans;
  expect(sourcePlans).toHaveLength(1);
  const [moved] = sourcePlans;
  const kept = readFileSync(plansFile(SOURCE), 'utf8');
  const empty = {
    chatTabs: [],
    fileTabs: [],
    archivedChats: [],
    executions: [],
    plans: [],
    attachmentNames: [],
  };
  const write = jest.mocked(writePlanRecordOnDaemon);
  const daemonWrite = write.getMockImplementation();
  const refused = new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't save the plan because the app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'never' },
  });
  write.mockClear();
  write.mockImplementation((params) =>
    params.write.kind === 'clear'
      ? Promise.reject(refused)
      : (daemonWrite as typeof writePlanRecordOnDaemon)(params),
  );
  try {
    await expect(
      migrateSplitChatsAndPlans({
        workspaceId: PROJECT,
        worktreeId: SOURCE,
        analysis: {
          perRepo: new Map([['repo-a', { ...empty, plans: sourcePlans }]]),
          root: empty,
        },
        targets: [
          {
            repoId: 'repo-a',
            destinationWorkspaceId: PROJECT,
            destinationWorktreeId: DESTINATION,
            oldCheckoutPath: join(root, 'old', 'repo-a'),
            newCheckoutPath: join(root, 'new', 'repo-a'),
          },
        ],
      }),
    ).resolves.toMatchObject({ workspaceId: PROJECT, worktreeId: SOURCE });
  } finally {
    write.mockImplementation(daemonWrite);
  }
  expect(write).toHaveBeenCalledWith({
    scope: { projectId: PROJECT, worktreeId: SOURCE },
    write: { kind: 'clear' },
  });
  expect(
    (await readTrackedPlansFileForIndex(PROJECT, DESTINATION)).plans.map(
      (plan) => plan.id,
    ),
  ).toEqual([moved?.id]);
  // Nothing written in main: the source file is as it was.
  expect(readFileSync(plansFile(SOURCE), 'utf8')).toBe(kept);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    {
      projectId: PROJECT,
      worktreeId: SOURCE,
      storageKey: SOURCE,
      checkoutName: SOURCE,
    },
  ]);

  // While the source is still listed the entry stays queued, untouched.
  listWorktrees([SOURCE, DESTINATION]);
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(readFileSync(plansFile(SOURCE), 'utf8')).toBe(kept);
  await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

  // Split teardown removed the source; the daemon is back and clears it.
  listWorktrees([DESTINATION]);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events[0]).toMatch(`hold dataCleanup ${PROJECT}/${SOURCE}`);
  expect(existsSync(plansFile(SOURCE))).toBe(false);
  expect(existsSync(plansFile(DESTINATION))).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

// CAN-9908: ported s4 daemon-branch golden on develop. When main composes no
// chat state service (the #12932 flip), a plan-only split still migrates plans,
// queues the source's clear when the daemon is down, sweeps once the source is
// gone, and supports undo without touching main's ChatStateService.
it("queues a split source's plans clear when the daemon is down on the daemon chat-ownership branch, and supports undo (CAN-9908)", async () => {
  const SOURCE = 'split-source-daemon';
  const DESTINATION = 'split-destination-daemon';
  await createTrackedPlan({
    projectId: PROJECT,
    worktreeId: SOURCE,
    source: 'claude',
    content: '# Moves with its repo under daemon chat ownership',
  });
  const sourcePlans = (await readTrackedPlansFileForIndex(PROJECT, SOURCE))
    .plans;
  expect(sourcePlans).toHaveLength(1);
  const [moved] = sourcePlans;
  const kept = readFileSync(plansFile(SOURCE), 'utf8');
  const empty = {
    chatTabs: [],
    fileTabs: [],
    archivedChats: [],
    executions: [],
    plans: [],
    attachmentNames: [],
  };
  const write = jest.mocked(writePlanRecordOnDaemon);
  const daemonWrite = write.getMockImplementation();
  const refused = new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't save the plan because the app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'never' },
  });
  setSplitChatAdmissionForTests(() => false);
  write.mockClear();
  write.mockImplementation((params) =>
    params.write.kind === 'clear'
      ? Promise.reject(refused)
      : (daemonWrite as typeof writePlanRecordOnDaemon)(params),
  );
  let undo: Awaited<ReturnType<typeof migrateSplitChatsAndPlans>>;
  try {
    undo = await migrateSplitChatsAndPlans({
      workspaceId: PROJECT,
      worktreeId: SOURCE,
      analysis: {
        perRepo: new Map([['repo-a', { ...empty, plans: sourcePlans }]]),
        root: empty,
      },
      targets: [
        {
          repoId: 'repo-a',
          destinationWorkspaceId: PROJECT,
          destinationWorktreeId: DESTINATION,
          oldCheckoutPath: join(root, 'old', 'repo-a'),
          newCheckoutPath: join(root, 'new', 'repo-a'),
        },
      ],
    });
    expect(undo).toMatchObject({
      workspaceId: PROJECT,
      worktreeId: SOURCE,
      daemonChatOwned: true,
    });
    expect(
      (await readTrackedPlansFileForIndex(PROJECT, DESTINATION)).plans.map(
        (plan) => plan.id,
      ),
    ).toEqual([moved?.id]);
    expect(readFileSync(plansFile(SOURCE), 'utf8')).toBe(kept);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([
      {
        projectId: PROJECT,
        worktreeId: SOURCE,
        storageKey: SOURCE,
        checkoutName: SOURCE,
      },
    ]);

    // Undo restores source plans and prunes destination plans without touching
    // main ChatStateService.
    write.mockImplementation(daemonWrite);
    await undoSplitChatsAndPlansMigration(undo);
    expect(
      (await readTrackedPlansFileForIndex(PROJECT, SOURCE)).plans.map(
        (plan) => plan.id,
      ),
    ).toEqual([moved?.id]);
    expect(existsSync(plansFile(DESTINATION))).toBe(false);
  } finally {
    write.mockImplementation(daemonWrite);
    setSplitChatAdmissionForTests(undefined);
  }
});

// CAN-9908 C1 + F1 + F2 end-to-end goldens through previewSplitTemporaryWorkspaceWorktree
// and splitTemporaryWorkspaceWorktree while main ChatStateService construction is forbidden.
it('previews and executes split with canonical chats+attachments while ChatStateService is forbidden, and keeps daemon recovery until Stage 2 archive-target rollback settles (CAN-9908 C1 + F1)', async () => {
  const { StorageWriteRefusedError } =
    await import('@canopy/core-runtime/storage');
  const chatStateModule = await import('../../services/chat-state-service');
  const { ChatStorageV2 } = await import('../chat-storage-v2');
  const { ChatStateV2Backend } =
    await import('../../services/chat-state-v2-backend');
  const {
    resolveChatArchivesFilePath,
    resolveChatJournalFilePath,
    resolveChatTabsFilePath,
  } = await import('../resolve-worktree');
  const { getWorkspaceWorktreeRepoDir, getWorktreeAttachmentsDir } =
    await import('../paths');
  const {
    previewSplitTemporaryWorkspaceWorktree,
    splitTemporaryWorkspaceWorktree,
  } = await import('../split-temporary-workspace');
  const { listWorkspaceItems } = await import('../workspace-service');
  const { setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const { installSplitLockKeyResolver } =
    await import('../../services/split-lock-keys');
  const ledgerLifecycle = await import('../../ledger/lifecycle');

  const initRepo = (name: string): string => {
    const repoDir = join(root, 'repos', name);
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.email', 'test@canopy.local'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Canopy Test'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    writeFileSync(join(repoDir, 'README.md'), `# ${name}\n`);
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    return repoDir;
  };

  const repoAPath = initRepo('repo-a');
  const repoBPath = initRepo('repo-b');
  const tempWs = 'ws-temp-split-f1';
  const wtId = '11111111-1111-4111-8111-111111111111';

  // Register temporary multi-repo workspace + worktree in the W5 store.
  for (const [path, body] of [
    [
      getWorkspaceIndexFilePath(),
      {
        version: 1,
        workspaces: [
          {
            id: tempWs,
            name: 'Temp Split',
            type: 'multi-repo',
            color: '#2563eb',
            collapsed: false,
            order: 0,
          },
        ],
      },
    ],
    [
      getWorkspaceConfigPath(tempWs),
      {
        version: 1,
        type: 'multi-repo',
        temporary: true,
        alwaysShow: false,
        repos: [
          { id: 'repo-a', name: 'Repo A', repoPath: repoAPath },
          { id: 'repo-b', name: 'Repo B', repoPath: repoBPath },
        ],
      },
    ],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
  registerWorkspaceTypes(new Map([[tempWs, 'multi-repo']]));
  const restoreSplitLockKeys = installSplitLockKeyResolver();
  const closeStore = await installRoutedW5GoldenStore({ routeMetadata: true });
  try {
    await restoreWorkspaceWorktrees(tempWs, [
      {
        uuid: wtId,
        displayName: 'feat-split',
        branchName: 'feat-split',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
    ]);
    const checkoutA = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-a');
    const checkoutB = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-b');
    mkdirSync(dirname(checkoutA), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-split', checkoutA], {
      cwd: repoAPath,
      stdio: 'pipe',
    });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-split', checkoutB], {
      cwd: repoBPath,
      stdio: 'pipe',
    });

    // Seed canonical v2/format-4 chats + archives + attachments on source.
    const attDir = getWorktreeAttachmentsDir(tempWs, wtId);
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, 'a-att.png'), 'a-bytes');
    writeFileSync(join(attDir, 'b-att.png'), 'b-bytes');
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(tempWs, wtId),
      archives: resolveChatArchivesFilePath(tempWs, wtId),
      journal: resolveChatJournalFilePath(tempWs, wtId),
    });
    await store.migrate(() =>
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
    );
    const backend = new ChatStateV2Backend(store, { enableFormat4: true });
    await backend.transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-a',
            title: 'Chat A',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-a',
            messages: [
              {
                id: 'm-a',
                role: 'user',
                timestamp: 1766016001000,
                attachmentPaths: [join(attDir, 'a-att.png')],
                blocks: [],
              },
            ],
          },
        },
        {
          type: 'tab.created',
          tab: {
            id: 'chat-b',
            title: 'Chat B',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-b',
            messages: [
              {
                id: 'm-b',
                role: 'user',
                timestamp: 1766016002000,
                attachmentPaths: [join(attDir, 'b-att.png')],
                blocks: [],
              },
            ],
          },
        },
        {
          type: 'archive.upserted',
          entry: {
            archivedAt: '2026-12-18T00:01:00.000Z',
            turnCount: 0,
            unread: false,
            tab: {
              id: 'arch-b',
              title: 'Archived B',
              createdAt: '2026-12-18T00:00:00.000Z',
              selectedRepoId: 'repo-b',
              messages: [],
            },
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'seed-e2e-c1-f1' },
    );

    const events: string[] = [];
    let recoveryDiscarded = false;
    const restoredForB: {
      chatIds?: readonly string[];
      archiveIds?: readonly string[];
    } = {};
    const recoveryLocation = {
      kind: 'splitRecovery' as const,
      projectId: tempWs,
      recoveryId: 'rec-e2e-f1',
    };
    const sha = 'c'.repeat(64);
    const ledgerMoveSpy = jest
      .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
      .mockResolvedValue('not_needed');
    const ledgerNotifySpy = jest
      .spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved')
      .mockImplementation(() => undefined);
    const getServiceSpy = jest
      .spyOn(chatStateModule, 'getChatStateService')
      .mockImplementation(() => {
        throw new StorageWriteRefusedError(
          'chat_storage_v2',
          'electron_main',
          'daemon_owned',
        );
      });
    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests({
      flush: () => {
        events.push('flush');
        return Promise.resolve();
      },
      split: (params) => {
        events.push('split');
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation,
          destinations: params.targets.map((t) => ({
            destination: t.destination,
            migratedChatIds: [...(t.chatIds ?? [])],
            migratedArchiveIds: [...(t.archiveIds ?? [])],
            chatBaselines: (t.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: (t.archiveIds ?? []).map((chatId) => ({
              chatId,
              entrySha256: sha,
            })),
          })),
          removedSourceChatIds: ['chat-a', 'chat-b'],
          removedSourceArchiveIds: ['arch-b'],
        });
      },
      undo: (params) => {
        if (params.mode === 'discard') {
          events.push('discard');
          recoveryDiscarded = true;
          return Promise.resolve({
            outcome: 'applied',
            restoredChatIds: [],
            restoredArchiveIds: [],
            prunedDestinations: [],
            preservedDestinations: [],
            discardedRecovery: true,
          });
        }
        if (recoveryDiscarded) {
          throw new Error(
            'Recovery was discarded before Stage 2 target rollback!',
          );
        }
        events.push('undo-target');
        restoredForB.chatIds = params.restoreChatIds;
        restoredForB.archiveIds = params.restoreArchiveIds;
        return Promise.resolve({
          outcome: 'applied',
          restoredChatIds: [...(params.restoreChatIds ?? [])],
          restoredArchiveIds: [...(params.restoreArchiveIds ?? [])],
          prunedDestinations: (params.destinations ?? []).map((d) => ({
            destination: d.destination,
            removedChatIds: [...d.migratedChatIds],
            removedArchiveIds: [...d.migratedArchiveIds],
            preserved: false,
          })),
          preservedDestinations: [],
          discardedRecovery: false,
        });
      },
    });

    try {
      // 1) Preview must succeed without constructing ChatStateService (C1).
      const preview = await previewSplitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
      });
      expect(getServiceSpy).not.toHaveBeenCalled();
      const previewA = preview.repos.find((r) => r.repoId === 'repo-a');
      const previewB = preview.repos.find((r) => r.repoId === 'repo-b');
      expect(previewA?.chats.count).toBe(1);
      expect(previewB?.chats.count).toBe(2);
      expect(
        previewB?.chats.entries.filter((i) => i.archived === true),
      ).toHaveLength(1);

      // 2) Execute split: repo-a splits and promotes in Stage 1; then onSplitWorktreeReady
      // removes repo-b's source checkout so Stage 2's archive checkout move fails AFTER
      // reservation promotion (F1).
      let completeResolve!: (event: {
        success: boolean;
        error?: string;
      }) => void;
      const completed = new Promise<{ success: boolean; error?: string }>(
        (resolveComplete) => {
          completeResolve = resolveComplete;
        },
      );
      const response = await splitTemporaryWorkspaceWorktree(
        {
          workspaceId: tempWs,
          worktreeId: wtId,
          selections: { 'repo-a': 'split', 'repo-b': 'remove' },
          rootAction: 'archive',
          previewRevision: preview.previewRevision,
        },
        {
          onSplitWorktreeReady: () => {
            // Runs right after Stage 1 reservation promotion and before Stage 2 archive move.
            rmSync(checkoutB, { recursive: true, force: true });
          },
          onComplete: (event) => {
            completeResolve(event);
          },
        },
      );
      expect(response.success).toBe(true);
      const finalEvent = await completed;
      expect(finalEvent.success).toBe(false);
      expect(getServiceSpy).not.toHaveBeenCalled();

      // F1: undo-target MUST happen BEFORE discard, restoring repo-b's chats + archives!
      expect(restoredForB).toEqual({
        chatIds: ['chat-b'],
        archiveIds: ['arch-b'],
      });
      const undoIdx = events.indexOf('undo-target');
      const discardIdx = events.indexOf('discard');
      expect(undoIdx).toBeGreaterThan(-1);
      expect(discardIdx).toBeGreaterThan(undoIdx);

      // Repo B's destination record was cleaned up only after chats+archives were restored.
      const itemsAfter = await listWorkspaceItems({
        includeEmptyTemporary: true,
      });
      const repoBWs = itemsAfter.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.repoPath === repoBPath,
      );
      expect(repoBWs?.worktrees ?? []).toEqual([]);
    } finally {
      ledgerMoveSpy.mockRestore();
      ledgerNotifySpy.mockRestore();
      getServiceSpy.mockRestore();
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
    }
  } finally {
    restoreSplitLockKeys();
    await closeStore();
  }
}, 60_000);

it('keeps and marks destination worktree rows on Stage 2 rollback (archive-move failure AND unprocessed-target restoration) when destination undo preserved edited chats (CAN-9908 J5)', async () => {
  const { ChatStorageV2 } = await import('../chat-storage-v2');
  const { ChatStateV2Backend } =
    await import('../../services/chat-state-v2-backend');
  const {
    resolveChatArchivesFilePath,
    resolveChatJournalFilePath,
    resolveChatTabsFilePath,
  } = await import('../resolve-worktree');
  const { getWorkspaceWorktreeRepoDir, getWorktreeAttachmentsDir } =
    await import('../paths');
  const {
    previewSplitTemporaryWorkspaceWorktree,
    splitTemporaryWorkspaceWorktree,
  } = await import('../split-temporary-workspace');
  const { listWorkspaceItems } = await import('../workspace-service');
  const { setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const { installSplitLockKeyResolver } =
    await import('../../services/split-lock-keys');
  const ledgerLifecycle = await import('../../ledger/lifecycle');

  const initRepo = (name: string): string => {
    const repoDir = join(root, 'repos', name);
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.email', 'test@canopy.local'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Canopy Test'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    writeFileSync(join(repoDir, 'README.md'), `# ${name}\n`);
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    return repoDir;
  };

  const repoAPath = initRepo('repo-j5-a');
  const repoBPath = initRepo('repo-j5-b');
  const repoCPath = initRepo('repo-j5-c');
  const tempWs = 'ws-temp-split-j5';
  const wtId = '55555555-5555-4555-8555-555555555555';

  for (const [path, body] of [
    [
      getWorkspaceIndexFilePath(),
      {
        version: 1,
        workspaces: [
          {
            id: tempWs,
            name: 'Temp Split J5',
            type: 'multi-repo',
            color: '#2563eb',
            collapsed: false,
            order: 0,
          },
        ],
      },
    ],
    [
      getWorkspaceConfigPath(tempWs),
      {
        version: 1,
        type: 'multi-repo',
        temporary: true,
        alwaysShow: false,
        repos: [
          { id: 'repo-a', name: 'Repo A', repoPath: repoAPath },
          { id: 'repo-b', name: 'Repo B', repoPath: repoBPath },
          { id: 'repo-c', name: 'Repo C', repoPath: repoCPath },
        ],
      },
    ],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
  registerWorkspaceTypes(new Map([[tempWs, 'multi-repo']]));
  const restoreSplitLockKeys = installSplitLockKeyResolver();
  const closeStore = await installRoutedW5GoldenStore({ routeMetadata: true });
  try {
    await restoreWorkspaceWorktrees(tempWs, [
      {
        uuid: wtId,
        displayName: 'feat-j5',
        branchName: 'feat-j5',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
    ]);
    const checkoutA = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-a');
    const checkoutB = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-b');
    const checkoutC = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-c');
    mkdirSync(dirname(checkoutA), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-j5', checkoutA], {
      cwd: repoAPath,
      stdio: 'pipe',
    });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-j5', checkoutB], {
      cwd: repoBPath,
      stdio: 'pipe',
    });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-j5', checkoutC], {
      cwd: repoCPath,
      stdio: 'pipe',
    });

    const attDir = getWorktreeAttachmentsDir(tempWs, wtId);
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, 'b-att.png'), 'b-bytes');
    writeFileSync(join(attDir, 'c-att.png'), 'c-bytes');
    await createTrackedPlan({
      projectId: tempWs,
      worktreeId: wtId,
      source: 'claude',
      content: '# Repo B plan',
      sourceRepoId: 'repo-b',
    });
    await createTrackedPlan({
      projectId: tempWs,
      worktreeId: wtId,
      source: 'claude',
      content: '# Repo C plan',
      sourceRepoId: 'repo-c',
    });

    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(tempWs, wtId),
      archives: resolveChatArchivesFilePath(tempWs, wtId),
      journal: resolveChatJournalFilePath(tempWs, wtId),
    });
    await store.migrate(() =>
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
    );
    const backend = new ChatStateV2Backend(store, { enableFormat4: true });
    await backend.transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-a',
            title: 'Chat A',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-a',
            messages: [],
          },
        },
        {
          type: 'tab.created',
          tab: {
            id: 'chat-b',
            title: 'Chat B',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-b',
            messages: [
              {
                id: 'm-b',
                role: 'user',
                timestamp: 1766016002000,
                attachmentPaths: [join(attDir, 'b-att.png')],
                blocks: [],
              },
            ],
          },
        },
        {
          type: 'tab.created',
          tab: {
            id: 'chat-c',
            title: 'Chat C',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-c',
            messages: [
              {
                id: 'm-c',
                role: 'user',
                timestamp: 1766016003000,
                attachmentPaths: [join(attDir, 'c-att.png')],
                blocks: [],
              },
            ],
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'seed-j5' },
    );

    const recoveryLocation = {
      kind: 'splitRecovery' as const,
      projectId: tempWs,
      recoveryId: 'rec-j5',
    };
    const sha = 'd'.repeat(64);
    const ledgerMoveSpy = jest
      .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
      .mockResolvedValue('not_needed');
    const ledgerNotifySpy = jest
      .spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved')
      .mockImplementation(() => undefined);
    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: (params) =>
        Promise.resolve({
          outcome: 'applied',
          recoveryLocation,
          destinations: params.targets.map((t) => ({
            destination: t.destination,
            migratedChatIds: [...(t.chatIds ?? [])],
            migratedArchiveIds: [...(t.archiveIds ?? [])],
            chatBaselines: (t.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: [],
          })),
          removedSourceChatIds: ['chat-a', 'chat-b', 'chat-c'],
          removedSourceArchiveIds: [],
        }),
      undo: (params) => {
        if (params.mode === 'discard') {
          return Promise.resolve({
            outcome: 'applied',
            restoredChatIds: [],
            restoredArchiveIds: [],
            prunedDestinations: [],
            preservedDestinations: [],
            discardedRecovery: true,
          });
        }
        // Simulate edited destination chats on BOTH repo-b (archive-move failure)
        // AND repo-c (unprocessed-target restoration) so daemon undo preserves both!
        const preserved = (params.destinations ?? []).map((d) => d.destination);
        return Promise.resolve({
          outcome: 'applied',
          restoredChatIds: [...(params.restoreChatIds ?? [])],
          restoredArchiveIds: [...(params.restoreArchiveIds ?? [])],
          prunedDestinations: (params.destinations ?? []).map((d) => ({
            destination: d.destination,
            removedChatIds: [],
            removedArchiveIds: [],
            preserved: true,
          })),
          preservedDestinations: preserved,
          discardedRecovery: false,
        });
      },
    });

    try {
      const preview = await previewSplitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
      });
      let completeResolve!: (event: {
        success: boolean;
        error?: string;
      }) => void;
      const completed = new Promise<{ success: boolean; error?: string }>(
        (resolveComplete) => {
          completeResolve = resolveComplete;
        },
      );
      const response = await splitTemporaryWorkspaceWorktree(
        {
          workspaceId: tempWs,
          worktreeId: wtId,
          selections: {
            'repo-a': 'split',
            'repo-b': 'remove',
            'repo-c': 'remove',
          },
          rootAction: 'archive',
          previewRevision: preview.previewRevision,
        },
        {
          onSplitWorktreeReady: () => {
            // Trigger archive-move failure on repo-b AND unprocessed-target restoration on repo-c.
            rmSync(checkoutB, { recursive: true, force: true });
          },
          onComplete: (event) => {
            completeResolve(event);
          },
        },
      );
      expect(response.success).toBe(true);
      const finalEvent = await completed;
      expect(finalEvent.success).toBe(false);

      // J5: BOTH repo-b (archive-move failure) AND repo-c (unprocessed-target restoration)
      // MUST retain their visible, recovery-marked worktree row, attachments, and plans!
      const itemsAfter = await listWorkspaceItems({
        includeEmptyTemporary: true,
      });
      for (const [repoPath, attName] of [
        [repoBPath, 'b-att.png'],
        [repoCPath, 'c-att.png'],
      ] as const) {
        const ws = itemsAfter.find(
          (item): item is SingleRepoSidebarItem =>
            item.type === 'single-repo' && item.repoPath === repoPath,
        );
        expect(ws).toBeDefined();
        expect(ws?.worktrees).toHaveLength(1);
        const row = ws?.worktrees[0];
        expect(row?.splitRecoveryRequired).toBe(true);
        expect(row?.hidden).toBeUndefined();
        if (ws && row) {
          expect(
            existsSync(
              join(getWorktreeAttachmentsDir(ws.id, row.uuid), attName),
            ),
          ).toBe(true);
          const plans = await readTrackedPlansFileForIndex(ws.id, row.uuid);
          expect(plans.plans).toHaveLength(1);
        }
      }
    } finally {
      ledgerMoveSpy.mockRestore();
      ledgerNotifySpy.mockRestore();
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
    }
  } finally {
    restoreSplitLockKeys();
    await closeStore();
  }
}, 60_000);

it('never undoes a promoted daemon split at startup: restart before commit() retries only the recovery discard, and a failed Stage 2 restoration keeps recovery (CAN-9908 R4 I1)', async () => {
  const { ChatStorageV2 } = await import('../chat-storage-v2');
  const { ChatStateV2Backend } =
    await import('../../services/chat-state-v2-backend');
  const {
    resolveChatArchivesFilePath,
    resolveChatJournalFilePath,
    resolveChatTabsFilePath,
  } = await import('../resolve-worktree');
  const { getWorkspaceWorktreeRepoDir } = await import('../paths');
  const {
    previewSplitTemporaryWorkspaceWorktree,
    reconcilePendingDaemonSplitsForStartup,
    splitTemporaryWorkspaceWorktree,
  } = await import('../split-temporary-workspace');
  const { listWorkspaceItems } = await import('../workspace-service');
  const { setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const { installSplitLockKeyResolver } =
    await import('../../services/split-lock-keys');
  const items = await import('../split-temporary-workspace-items');
  const ledgerLifecycle = await import('../../ledger/lifecycle');

  const initRepo = (name: string): string => {
    const repoDir = join(root, 'repos', name);
    mkdirSync(repoDir, { recursive: true });
    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.email', 'test@canopy.local'],
      ['config', 'user.name', 'Canopy Test'],
    ])
      execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), `# ${name}\n`);
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'pipe',
    });
    return repoDir;
  };

  const runScenario = async (
    scenario: 'restart' | 'restoration',
  ): Promise<void> => {
    const tempWs = `ws-temp-split-i1-${scenario}`;
    const wtId =
      scenario === 'restart'
        ? '88888888-8888-4888-8888-888888888888'
        : '99999999-9999-4999-8999-999999999999';
    const repoAPath = initRepo(`repo-i1-${scenario}-a`);
    const repoBPath = initRepo(`repo-i1-${scenario}-b`);
    for (const [path, body] of [
      [
        getWorkspaceIndexFilePath(),
        {
          version: 1,
          workspaces: [
            {
              id: tempWs,
              name: `Temp I1 ${scenario}`,
              type: 'multi-repo',
              color: '#2563eb',
              collapsed: false,
              order: 0,
            },
          ],
        },
      ],
      [
        getWorkspaceConfigPath(tempWs),
        {
          version: 1,
          type: 'multi-repo',
          temporary: true,
          alwaysShow: false,
          repos: [
            { id: 'repo-a', name: 'Repo A', repoPath: repoAPath },
            { id: 'repo-b', name: 'Repo B', repoPath: repoBPath },
          ],
        },
      ],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(body));
    }
    registerWorkspaceTypes(new Map([[tempWs, 'multi-repo']]));
    await restoreWorkspaceWorktrees(tempWs, [
      {
        uuid: wtId,
        displayName: `feat-i1-${scenario}`,
        branchName: `feat-i1-${scenario}`,
        createdAt: '2026-12-19T00:00:00.000Z',
      },
    ]);
    const checkoutA = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-a');
    const checkoutB = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-b');
    mkdirSync(dirname(checkoutA), { recursive: true });
    for (const [repo, checkout] of [
      [repoAPath, checkoutA],
      [repoBPath, checkoutB],
    ] as const)
      execFileSync(
        'git',
        ['worktree', 'add', '-b', `feat-i1-${scenario}`, checkout],
        { cwd: repo, stdio: 'pipe' },
      );
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(tempWs, wtId),
      archives: resolveChatArchivesFilePath(tempWs, wtId),
      journal: resolveChatJournalFilePath(tempWs, wtId),
    });
    await store.migrate(() =>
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
    );
    const backend = new ChatStateV2Backend(store, { enableFormat4: true });
    await backend.transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-i1-a',
            title: 'Chat A',
            createdAt: '2026-12-19T00:00:00.000Z',
            selectedRepoId: 'repo-a',
            messages: [],
          },
        },
        {
          type: 'tab.created',
          tab: {
            id: 'chat-i1-b',
            title: 'Chat B',
            createdAt: '2026-12-19T00:00:00.000Z',
            selectedRepoId: 'repo-b',
            messages: [],
          },
        },
      ],
      { source: 'renderer-command', mutationId: `seed-i1-${scenario}` },
    );

    const sha = 'c'.repeat(64);
    const splitKeys: string[] = [];
    const undoCalls: Array<{ key: string; mode?: string }> = [];
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: (params) => {
        splitKeys.push(params.idempotencyKey ?? '');
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation: {
            kind: 'splitRecovery',
            projectId: tempWs,
            recoveryId: `rec-i1-${scenario}`,
          },
          destinations: params.targets.map((t) => ({
            destination: t.destination,
            migratedChatIds: [...(t.chatIds ?? [])],
            migratedArchiveIds: [...(t.archiveIds ?? [])],
            chatBaselines: (t.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: [],
          })),
          removedSourceChatIds: ['chat-i1-a', 'chat-i1-b'],
          removedSourceArchiveIds: [],
        });
      },
      undo: (params) => {
        undoCalls.push({ key: params.idempotencyKey ?? '', mode: params.mode });
        if (params.mode === 'discard')
          return Promise.resolve({
            outcome: 'applied',
            restoredChatIds: [],
            restoredArchiveIds: [],
            prunedDestinations: [],
            preservedDestinations: [],
            discardedRecovery: true,
          });
        if (scenario === 'restoration')
          return Promise.reject(new Error('destination restoration failed'));
        return Promise.resolve({
          outcome: 'applied',
          restoredChatIds: [...(params.restoreChatIds ?? [])],
          restoredArchiveIds: [],
          prunedDestinations: [],
          preservedDestinations: [],
          discardedRecovery: false,
        });
      },
    });
    if (scenario === 'restart') {
      // commit()'s `finalizing` write fails, as if the app died right after
      // promotion: Stage 3 still tears the source down.
      items.setPendingSplitWriteHookForTests((record) => {
        if (record.stage === 'finalizing')
          throw new Error('simulated crash before commit()');
      });
    }
    try {
      const preview = await previewSplitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
      });
      let completeResolve!: (event: { success: boolean }) => void;
      const completed = new Promise<{ success: boolean }>((resolveDone) => {
        completeResolve = resolveDone;
      });
      await splitTemporaryWorkspaceWorktree(
        {
          workspaceId: tempWs,
          worktreeId: wtId,
          selections:
            scenario === 'restart'
              ? { 'repo-a': 'split', 'repo-b': 'split' }
              : { 'repo-a': 'split', 'repo-b': 'remove' },
          rootAction: 'archive',
          previewRevision: preview.previewRevision,
        },
        {
          onSplitWorktreeReady: () => {
            if (scenario === 'restoration')
              rmSync(checkoutB, { recursive: true, force: true });
          },
          onComplete: (event) => completeResolve(event),
        },
      );
      await completed;
      items.setPendingSplitWriteHookForTests(undefined);
      const key = splitKeys[0] ?? '';
      expect(
        undoCalls.some((call) => call.key === `reconcile-undo:${key}`),
      ).toBe(false);

      // Next launch.
      undoCalls.length = 0;
      await reconcilePendingDaemonSplitsForStartup([tempWs]);
      // A promoted split is never undone: no restore undo, only (for the
      // plain restart) the idempotent recovery discard.
      expect(undoCalls.filter((call) => call.mode !== 'discard')).toEqual([]);
      if (scenario === 'restart') {
        expect(undoCalls).toEqual([
          { key: `finalize:${key}`, mode: 'discard' },
        ]);
        expect(await items.readPendingDaemonSplitRecord(tempWs, wtId)).toBe(
          undefined,
        );
      } else {
        // Recovery is kept for repair, and so is its record.
        expect(undoCalls).toEqual([]);
        expect(
          (await items.readPendingDaemonSplitRecord(tempWs, wtId))?.stage,
        ).toBe('committed');
      }
      // The promoted repo-a destination row survives.
      const after = await listWorkspaceItems({ includeEmptyTemporary: true });
      const destA = after.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.repoPath === repoAPath,
      );
      expect(destA?.worktrees).toHaveLength(1);
    } finally {
      items.setPendingSplitWriteHookForTests(undefined);
      setChatScopeSplitRouteForTests(undefined);
    }
  };

  const ledgerMoveSpy = jest
    .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
    .mockResolvedValue('not_needed');
  const ledgerNotifySpy = jest
    .spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved')
    .mockImplementation(() => undefined);
  const restoreSplitLockKeys = installSplitLockKeyResolver();
  const closeStore = await installRoutedW5GoldenStore({ routeMetadata: true });
  setSplitChatAdmissionForTests(() => false);
  try {
    await runScenario('restart');
    await runScenario('restoration');
  } finally {
    setSplitChatAdmissionForTests(undefined);
    ledgerMoveSpy.mockRestore();
    ledgerNotifySpy.mockRestore();
    restoreSplitLockKeys();
    await closeStore();
  }
}, 90_000);

it('retains destination reservations, created workspace, attachments and plans when daemon split outcome is unknown (CAN-9908 F2 desktop)', async () => {
  const { CanopyOutcomeUnknownError } =
    await import('@canopy/core-client/outcome');
  const { ChatStorageV2 } = await import('../chat-storage-v2');
  const { ChatStateV2Backend } =
    await import('../../services/chat-state-v2-backend');
  const {
    resolveChatArchivesFilePath,
    resolveChatJournalFilePath,
    resolveChatTabsFilePath,
  } = await import('../resolve-worktree');
  const { getWorkspaceWorktreeRepoDir, getWorktreeAttachmentsDir } =
    await import('../paths');
  const {
    previewSplitTemporaryWorkspaceWorktree,
    splitTemporaryWorkspaceWorktree,
  } = await import('../split-temporary-workspace');
  const { listWorkspaceItems } = await import('../workspace-service');
  const { createChatScopeSplitRoute, setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const { installSplitLockKeyResolver } =
    await import('../../services/split-lock-keys');

  const repoAPath = join(root, 'repos', 'repo-f2');
  mkdirSync(repoAPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], {
    cwd: repoAPath,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.email', 'test@canopy.local'], {
    cwd: repoAPath,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.name', 'Canopy Test'], {
    cwd: repoAPath,
    stdio: 'pipe',
  });
  writeFileSync(join(repoAPath, 'README.md'), '# f2\n');
  execFileSync('git', ['add', '.'], { cwd: repoAPath, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], {
    cwd: repoAPath,
    stdio: 'pipe',
  });

  const tempWs = 'ws-temp-split-f2';
  const wtId = '22222222-2222-4222-8222-222222222222';
  for (const [path, body] of [
    [
      getWorkspaceIndexFilePath(),
      {
        version: 1,
        workspaces: [
          {
            id: tempWs,
            name: 'Temp F2',
            type: 'multi-repo',
            color: '#2563eb',
            collapsed: false,
            order: 0,
          },
        ],
      },
    ],
    [
      getWorkspaceConfigPath(tempWs),
      {
        version: 1,
        type: 'multi-repo',
        temporary: true,
        alwaysShow: false,
        repos: [{ id: 'repo-a', name: 'Repo A', repoPath: repoAPath }],
      },
    ],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
  registerWorkspaceTypes(new Map([[tempWs, 'multi-repo']]));
  const restoreSplitLockKeys = installSplitLockKeyResolver();
  const closeStore = await installRoutedW5GoldenStore({ routeMetadata: true });
  try {
    await restoreWorkspaceWorktrees(tempWs, [
      {
        uuid: wtId,
        displayName: 'feat-f2',
        branchName: 'feat-f2',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
    ]);
    const checkoutA = getWorkspaceWorktreeRepoDir(tempWs, wtId, 'repo-a');
    mkdirSync(dirname(checkoutA), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-f2', checkoutA], {
      cwd: repoAPath,
      stdio: 'pipe',
    });

    const attDir = getWorktreeAttachmentsDir(tempWs, wtId);
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, 'f2-att.png'), 'f2-bytes');
    await createTrackedPlan({
      projectId: tempWs,
      worktreeId: wtId,
      source: 'claude',
      content: '# Repo A plan',
      sourceRepoId: 'repo-a',
    });
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(tempWs, wtId),
      archives: resolveChatArchivesFilePath(tempWs, wtId),
      journal: resolveChatJournalFilePath(tempWs, wtId),
    });
    await store.migrate(() =>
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
    );
    const backend = new ChatStateV2Backend(store, { enableFormat4: true });
    await backend.transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-f2',
            title: 'Chat F2',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-a',
            messages: [
              {
                id: 'm-f2',
                role: 'user',
                timestamp: 1766016001000,
                attachmentPaths: [join(attDir, 'f2-att.png')],
                blocks: [],
              },
            ],
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'seed-e2e-f2' },
    );

    const seenKeys: string[] = [];
    const seenSplitParams: unknown[] = [];
    const seenUndoCalls: Array<{
      idempotencyKey: string;
      discardRecovery?: boolean;
    }> = [];
    let daemonReachable = false;
    const sha = 'e'.repeat(64);
    const route = createChatScopeSplitRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      workspaceType: () => 'single-repo',
      registryComplete: () => true,
      flush: (_p, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve({ flushed: true as const });
      },
      split: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        seenKeys.push(params._meta.idempotencyKey);
        seenSplitParams.push({
          source: params.source,
          targets: params.targets,
          hardDeleteChatIds: params.hardDeleteChatIds,
          hardDeleteArchiveIds: params.hardDeleteArchiveIds,
        });
        if (!daemonReachable) {
          // Both initial reply and same-key retry reply are lost after commit.
          throw new CanopyOutcomeUnknownError();
        }
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation: {
            kind: 'splitRecovery',
            projectId: tempWs,
            recoveryId: 'rec-j4-reconcile',
          },
          destinations: params.targets.map((t) => ({
            destination: t.destination,
            migratedChatIds: [...(t.chatIds ?? [])],
            migratedArchiveIds: [...(t.archiveIds ?? [])],
            chatBaselines: (t.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: [],
          })),
          removedSourceChatIds: ['chat-f2'],
          removedSourceArchiveIds: [],
        });
      },
      splitUndo: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        seenUndoCalls.push({
          idempotencyKey: params._meta.idempotencyKey,
          discardRecovery: params.discardRecovery,
        });
        return Promise.resolve({
          outcome: 'applied',
          restoredChatIds: ['chat-f2'],
          restoredArchiveIds: [],
          prunedDestinations: (params.destinations ?? []).map((d) => ({
            destination: d.destination,
            removedChatIds: [...d.migratedChatIds],
            removedArchiveIds: [...d.migratedArchiveIds],
            preserved: false,
          })),
          preservedDestinations: [],
          discardedRecovery: true,
        });
      },
    });
    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests(route);
    try {
      const preview = await previewSplitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
      });
      const caught = await splitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
        selections: { 'repo-a': 'split' },
        rootAction: 'archive',
        previewRevision: preview.previewRevision,
      }).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/retained for recovery/i);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).toBe(seenKeys[1]);
      const originalKey = seenKeys[0];

      // J4: structured pending-split record MUST be durably persisted on disk!
      const { readPendingDaemonSplitRecord } =
        await import('../split-temporary-workspace-items');
      const { reconcilePendingDaemonSplitsForStartup } =
        await import('../split-temporary-workspace');
      const pendingRecord = await readPendingDaemonSplitRecord(tempWs, wtId);
      expect(pendingRecord).toBeDefined();
      expect(pendingRecord?.idempotencyKey).toBe(originalKey);
      expect(pendingRecord?.reservations).toHaveLength(1);

      // Newly created destination workspace + recovery-marked reservation + attachments + plans MUST survive!
      const itemsAfter = await listWorkspaceItems({
        includeEmptyTemporary: true,
      });
      const createdDest = itemsAfter.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.repoPath === repoAPath,
      );
      expect(createdDest).toBeDefined();
      expect(createdDest?.worktrees).toHaveLength(1);
      const retainedWt = createdDest?.worktrees[0];
      expect(retainedWt?.splitRecoveryRequired).toBe(true);
      if (createdDest && retainedWt) {
        expect(
          existsSync(
            join(
              getWorktreeAttachmentsDir(createdDest.id, retainedWt.uuid),
              'f2-att.png',
            ),
          ),
        ).toBe(true);
        const dstPlans = await readTrackedPlansFileForIndex(
          createdDest.id,
          retainedWt.uuid,
        );
        expect(dstPlans.plans).toHaveLength(1);
      }

      // J4 fail-closed: while daemon is STILL unreachable, a new split attempt for the
      // same source reconciles with the ORIGINAL key (never minting a new UUID) and blocks!
      const blockedRetry = await splitTemporaryWorkspaceWorktree({
        workspaceId: tempWs,
        worktreeId: wtId,
        selections: { 'repo-a': 'split' },
        rootAction: 'archive',
        previewRevision: preview.previewRevision,
      }).catch((error: unknown) => error);
      expect(blockedRetry).toBeInstanceOf(Error);
      expect((blockedRetry as Error).message).toMatch(/still unresolved/i);
      expect(seenKeys.every((k) => k === originalKey)).toBe(true);
      expect(await readPendingDaemonSplitRecord(tempWs, wtId)).toBeDefined();

      // J4 desktop restart reconciliation: daemon comes back reachable, startup sweep
      // reconciles with the ORIGINAL key + exact ORIGINAL params, runs undo, and cleans
      // reservations + created workspace + attachments + plans + pending record ONLY AFTER!
      daemonReachable = true;
      await reconcilePendingDaemonSplitsForStartup([tempWs]);

      expect(seenKeys[seenKeys.length - 1]).toBe(originalKey);
      expect(seenSplitParams[seenSplitParams.length - 1]).toEqual(
        seenSplitParams[0],
      );
      expect(seenUndoCalls).toEqual([
        {
          idempotencyKey: `reconcile-undo:${originalKey}`,
          discardRecovery: true,
        },
      ]);
      expect(await readPendingDaemonSplitRecord(tempWs, wtId)).toBeUndefined();
      const itemsReconciled = await listWorkspaceItems({
        includeEmptyTemporary: true,
      });
      const destAfterReconcile = itemsReconciled.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.repoPath === repoAPath,
      );
      expect(destAfterReconcile).toBeUndefined();
    } finally {
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
    }
  } finally {
    restoreSplitLockKeys();
    await closeStore();
  }
}, 60_000);

it('keeps the pending daemon split journal with its applied receipt until finalize or undo, separates RPC from journal-write failures in reconcile, and fsyncs new recovery dirs (CAN-9908 R4 desktop)', async () => {
  const items = await import('../split-temporary-workspace-items');
  const { getWorkspaceDir } = await import('../paths');
  const { createChatScopeSplitRoute, setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const SOURCE = '66666666-6666-4666-8666-666666666666';
  const DESTINATION = '77777777-7777-4777-8777-777777777777';
  const sha = 'f'.repeat(64);
  const empty = {
    chatTabs: [],
    fileTabs: [],
    archivedChats: [],
    executions: [],
    plans: [],
    attachmentNames: [],
  };
  const splitCalls: string[] = [];
  const undoCalls: Array<{ key: string; mode?: string }> = [];
  let onSplit: () => void = () => undefined;
  const route = createChatScopeSplitRoute({
    route: () => 'daemon',
    platform: () => 'linux',
    workspaceType: () => 'single-repo',
    registryComplete: () => true,
    split: (params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      splitCalls.push(params._meta.idempotencyKey);
      onSplit();
      return Promise.resolve({
        outcome: 'applied',
        recoveryLocation: {
          kind: 'splitRecovery',
          projectId: PROJECT,
          recoveryId: `rec-${params._meta.idempotencyKey.slice(0, 8)}`,
        },
        destinations: params.targets.map((t) => ({
          destination: t.destination,
          migratedChatIds: [...(t.chatIds ?? [])],
          migratedArchiveIds: [...(t.archiveIds ?? [])],
          chatBaselines: (t.chatIds ?? []).map((chatId) => ({
            chatId,
            tabSha256: sha,
            questionsSha256: sha,
          })),
          archiveBaselines: [],
        })),
        removedSourceChatIds: params.targets.flatMap((t) => t.chatIds ?? []),
        removedSourceArchiveIds: [],
      });
    },
    splitUndo: (params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      undoCalls.push({ key: params._meta.idempotencyKey, mode: params.mode });
      return Promise.resolve({
        outcome: 'applied',
        restoredChatIds: [],
        restoredArchiveIds: [],
        prunedDestinations: [],
        preservedDestinations: [],
        discardedRecovery: true,
      });
    },
  });
  const flushed: string[] = [];
  const migrate = (): ReturnType<typeof migrateSplitChatsAndPlans> =>
    migrateSplitChatsAndPlans({
      workspaceId: PROJECT,
      worktreeId: SOURCE,
      analysis: {
        perRepo: new Map([
          [
            'repo-a',
            {
              ...empty,
              chatTabs: [
                {
                  id: 'r4-chat',
                  title: 'R4',
                  createdAt: '2026-12-19T00:00:00.000Z',
                  messages: [],
                },
              ],
            },
          ],
        ]),
        root: empty,
      },
      targets: [
        {
          repoId: 'repo-a',
          destinationWorkspaceId: PROJECT,
          destinationWorktreeId: DESTINATION,
          oldCheckoutPath: join(root, 'old', 'repo-a'),
          newCheckoutPath: join(root, 'new', 'repo-a'),
        },
      ],
    });
  const recoveryDir = join(getWorkspaceDir(PROJECT), 'split-recovery');
  const pendingPath = join(recoveryDir, `pending-split-${SOURCE}.json`);
  setSplitChatAdmissionForTests(() => false);
  setChatScopeSplitRouteForTests(route);
  items.setSplitDirectoryFlushForTests((dirPath) => {
    flushed.push(dirPath);
    return Promise.resolve();
  });
  try {
    rmSync(recoveryDir, { recursive: true, force: true });
    mkdirSync(getWorkspaceDir(PROJECT), { recursive: true });

    // Live: the applied receipt is persisted and the journal survives the
    // daemon reply (a crash here can still reconcile) until finalization.
    const undo = await migrate();
    const key = splitCalls[0] ?? '';
    const flushedAtFirstWrite = [...flushed];
    expect(undo.daemonChatSplit?.recoveryLocation).toBeDefined();
    const afterReply = await items.readPendingDaemonSplitRecord(
      PROJECT,
      SOURCE,
    );
    expect(afterReply?.idempotencyKey).toBe(key);
    expect(afterReply?.reconciledSplitResult?.outcome).toBe('applied');
    await items.finalizeSplitChatsAndPlansMigration(undo);
    expect(undoCalls).toEqual([{ key: `finalize:${key}`, mode: 'discard' }]);
    expect(existsSync(pendingPath)).toBe(false);

    // Live revert: undo runs under the deterministic reconcile key and only
    // then clears the journal.
    undoCalls.length = 0;
    const undo2 = await migrate();
    const key2 = splitCalls[1] ?? '';
    expect(existsSync(pendingPath)).toBe(true);
    await undoSplitChatsAndPlansMigration(undo2);
    expect(undoCalls).toEqual([
      { key: `reconcile-undo:${key2}`, mode: undefined },
    ]);
    expect(existsSync(pendingPath)).toBe(false);

    // Reconcile: a pending record whose dispatch outcome is unknown.
    const destAttachment = join(root, 'r4-dest-attachment.png');
    const writePending = (idempotencyKey: string): void => {
      mkdirSync(recoveryDir, { recursive: true });
      writeFileSync(
        pendingPath,
        JSON.stringify({
          version: 1,
          source: { projectId: PROJECT, worktreeId: SOURCE },
          idempotencyKey,
          request: {
            source: { projectId: PROJECT, worktreeId: SOURCE },
            targets: [
              {
                destination: { projectId: PROJECT, worktreeId: DESTINATION },
                chatIds: ['r4-chat'],
              },
            ],
          },
          reservations: [],
          createdWorkspaceIds: [],
          writtenAttachmentPaths: [
            {
              workspaceId: PROJECT,
              worktreeId: DESTINATION,
              sourcePath: join(root, 'r4-src-attachment.png'),
              destinationPath: destAttachment,
            },
          ],
          writtenPlans: [],
          createdAt: '2026-12-19T00:00:00.000Z',
        }),
      );
      writeFileSync(destAttachment, 'r4-bytes');
    };

    // capability_unavailable at reconcile time says nothing about the earlier
    // dispatch: keep the record and every destination file.
    writePending('r4-unavailable');
    setChatScopeSplitRouteForTests(
      createChatScopeSplitRoute({
        route: () => 'in_process',
        platform: () => 'linux',
        workspaceType: () => 'single-repo',
        registryComplete: () => true,
      }),
    );
    await expect(
      items.reconcilePendingDaemonSplitItems(PROJECT, SOURCE),
    ).rejects.toThrow(/unresolved/i);
    expect(existsSync(destAttachment)).toBe(true);
    expect(existsSync(pendingPath)).toBe(true);
    // m2: a typed refusal without `splitOutcome: 'compensated'` (e.g. a
    // format-pending or invalid-recovery refusal of the replay) is not proof
    // that the earlier dispatch wrote nothing: keep everything.
    writePending('r4-typed-refusal');
    setChatScopeSplitRouteForTests(
      createChatScopeSplitRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        workspaceType: () => 'single-repo',
        registryComplete: () => true,
        split: (_params, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.reject(
            new CanopyOperationError({
              kind: 'failed_precondition',
              message: 'Chat storage format is pending.',
              retry: { kind: 'never' },
            }),
          );
        },
      }),
    );
    await expect(
      items.reconcilePendingDaemonSplitItems(PROJECT, SOURCE),
    ).rejects.toThrow(/unresolved/i);
    expect(existsSync(destAttachment)).toBe(true);
    expect(existsSync(pendingPath)).toBe(true);
    setChatScopeSplitRouteForTests(route);

    // Daemon replies applied but the local receipt write fails: never a
    // definite failure, never cleanup, never undo without a durable stage.
    writePending('r4-journal-fault');
    undoCalls.length = 0;
    const parked = `${pendingPath}.parked`;
    onSplit = (): void => {
      renameSync(pendingPath, parked);
      mkdirSync(join(pendingPath, 'blocker'), { recursive: true });
    };
    await expect(
      items.reconcilePendingDaemonSplitItems(PROJECT, SOURCE),
    ).rejects.toThrow();
    onSplit = (): void => undefined;
    rmSync(pendingPath, { recursive: true, force: true });
    renameSync(parked, pendingPath);
    expect(undoCalls).toEqual([]);
    expect(existsSync(destAttachment)).toBe(true);
    // Retry settles through the original key, then cleans up.
    await expect(
      items.reconcilePendingDaemonSplitItems(PROJECT, SOURCE),
    ).resolves.toBeDefined();
    expect(splitCalls[splitCalls.length - 1]).toBe('r4-journal-fault');
    expect(undoCalls).toEqual([
      { key: 'reconcile-undo:r4-journal-fault', mode: undefined },
    ]);
    expect(existsSync(destAttachment)).toBe(false);

    // Dir fsync (asserted last): the workspace dir gaining `split-recovery`
    // was flushed by the first pending-record write.
    expect(flushedAtFirstWrite).toEqual(
      expect.arrayContaining([getWorkspaceDir(PROJECT), recoveryDir]),
    );
  } finally {
    items.setSplitDirectoryFlushForTests(undefined);
    setChatScopeSplitRouteForTests(undefined);
    setSplitChatAdmissionForTests(undefined);
  }
});

it("keeps a worktree's plans when its cleanup aborts after the purge was queued", async () => {
  listWorktrees([LIVE]);
  seed(LIVE);
  undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner session is gone.')),
  );
  mockCancelFails = true;
  await expect(cleanupPersistedWorktreeData(PROJECT, LIVE)).rejects.toThrow(
    'Watcher cancellation failed.',
  );
  expect(existsSync(plansFile(LIVE))).toBe(true);

  undoConfirmer();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(existsSync(plansFile(LIVE))).toBe(true);
  expect(existsSync(detectedFile(LIVE))).toBe(true);
});

it('keeps the plans of a worktree restored under the same ID before the sweep', async () => {
  seed(LIVE);
  undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
    Promise.reject(new Error('The daemon owner session is gone.')),
  );
  await cleanupPersistedWorktreeData(PROJECT, LIVE);
  expect(existsSync(plansFile(LIVE))).toBe(false);

  // An archive restore brings the worktree back under its old ID.
  listWorktrees([LIVE]);
  seed(LIVE);
  undoConfirmer();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(existsSync(plansFile(LIVE))).toBe(true);
  expect(existsSync(detectedFile(LIVE))).toBe(true);
});

it("keeps a Bot task's plans and its queued purge while the Bot's registry still lists it", async () => {
  const BOT = 'app-advisor';
  const TASK = '44444444-4444-4444-8444-444444444444';
  for (const [path, body] of [
    [resolveTrackedPlansFilePath(BOT, TASK), { version: 1, plans: [] }],
    [resolveDetectedPlansFilePath(BOT, TASK), { version: 1, entries: [] }],
    [
      getWorkspaceWorkEntriesFilePath(BOT),
      {
        version: 1,
        entries: [{ id: TASK, createdAt: '2026-12-03T00:00:00.000Z' }],
      },
    ],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
  // A cleanup that queued the purge and then aborted, with no worktrees.json.
  await queueWorktreeDataPurge({ projectId: BOT, worktreeId: TASK });
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(existsSync(resolveTrackedPlansFilePath(BOT, TASK))).toBe(true);
  expect(existsSync(resolveDetectedPlansFilePath(BOT, TASK))).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    expect.objectContaining({ projectId: BOT, worktreeId: TASK }),
  ]);
});

/** A worktree whose purge was queued, and a write that landed since. */
async function queuedWithData(): Promise<void> {
  await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE });
  seed();
}

async function expectKept(): Promise<void> {
  expect(existsSync(plansFile())).toBe(true);
  expect(existsSync(detectedFile())).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      storageKey: WORKTREE,
      checkoutName: WORKTREE,
    },
  ]);
}

it('keeps a queued worktree whose listing is incomplete', async () => {
  // A row with no recoverable ID: worktrees.json readers drop it, and core
  // gives the listing no collectionRevision.
  const path = join(root, 'workspaces', PROJECT, 'worktrees.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          displayName: 'no id',
          branchName: 'branch-no-id',
          createdAt: '2026-12-03T00:00:00.000Z',
        },
      ],
    }),
  );
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(() =>
    Promise.resolve({ worktreeIds: [], nextCursor: null }),
  );
  expect(events).toEqual([]);
  await expectKept();
});

it('keeps a queued worktree when its listing fails on any page', async () => {
  listWorktrees([]);
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(() =>
    Promise.reject(new Error('The workspace list is unavailable.')),
  );
  await sweepPendingWorktreeDataPurges((_projectId, cursor) =>
    cursor === undefined
      ? Promise.resolve({
          worktreeIds: [],
          nextCursor: 'page-2',
          collectionRevision: 1,
        })
      : Promise.reject(new Error('The workspace list is unavailable.')),
  );
  expect(events).toEqual([]);
  await expectKept();
});

it('keeps a queued worktree when the listing changes between its pages', async () => {
  listWorktrees([]);
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges((_projectId, cursor) =>
    Promise.resolve(
      cursor === undefined
        ? {
            worktreeIds: [LIVE],
            nextCursor: 'page-2',
            collectionRevision: 1,
          }
        : { worktreeIds: [], nextCursor: null, collectionRevision: 2 },
    ),
  );
  expect(events).toEqual([]);
  await expectKept();
});

it('lists again under the hold, and keeps a worktree listed there', async () => {
  listWorktrees([]);
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  let lists = 0;
  await sweepPendingWorktreeDataPurges(() => {
    lists += 1;
    // Restored under the same ID between the first check and the hold.
    return Promise.resolve({
      worktreeIds: lists === 1 ? [LIVE] : [WORKTREE],
      nextCursor: null,
      collectionRevision: lists,
    });
  });
  expect(lists).toBe(2);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=true detected=true',
  ]);
  await expectKept();
});

it('keeps a queued worktree when the complete listing is empty', async () => {
  // An empty registry reads the same as one that lost its rows, so it
  // proves nothing.
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(() =>
    Promise.resolve({
      worktreeIds: [],
      nextCursor: null,
      collectionRevision: 1,
    }),
  );
  expect(events).toEqual([]);
  await expectKept();
});

it("sweeps a project's last deleted worktree once worktrees.json is a verified empty list, and keeps it while that file is missing or malformed (CAN-9905)", async () => {
  // CLI deletion of the final worktree leaves the project's list empty: the
  // empty listing alone proves nothing, the file itself does.
  await queuedWithData();
  const emptyListing: ListWorktreePage = () =>
    Promise.resolve({
      worktreeIds: [],
      nextCursor: null,
      collectionRevision: 1,
    });
  const events: string[] = [];
  recordingConfirmer(events);
  const listPath = w5RecordReadPaths.worktrees(PROJECT);
  mkdirSync(dirname(listPath), { recursive: true });
  writeFileSync(listPath, '{"version":2,"worktrees":');
  await sweepPendingWorktreeDataPurges(emptyListing);
  expect(events).toEqual([]);
  await expectKept();
  // A row the reader can't read leaves the list incomplete: still kept.
  writeFileSync(
    listPath,
    JSON.stringify({ version: 2, worktrees: [{ uuid: LIVE }] }),
  );
  await sweepPendingWorktreeDataPurges(emptyListing);
  expect(events).toEqual([]);
  await expectKept();
  writeFileSync(listPath, JSON.stringify({ version: 2, worktrees: [] }));
  await sweepPendingWorktreeDataPurges(emptyListing);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=false detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('runs one follow-up sweep for entries queued while a sweep is in flight (CAN-9905)', async () => {
  // Boot discovery can queue a CLI deletion's preserved layout after the
  // owner snapshot already swept; a requested sweep picks it up at once.
  listWorktrees([LIVE]);
  const events: string[] = [];
  recordingConfirmer(events);
  let releaseFirstList!: () => void;
  const firstListHeld = new Promise<void>((resolve) => {
    releaseFirstList = resolve;
  });
  let lists = 0;
  const heldPage: ListWorktreePage = async (projectId, cursor) => {
    lists += 1;
    if (lists === 1) await firstListHeld;
    return listedPage(projectId, cursor);
  };
  await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: 'first' });
  const first = requestWorktreeDataPurgeSweep(heldPage);
  await queuedWithData();
  const second = requestWorktreeDataPurgeSweep(heldPage);
  const third = requestWorktreeDataPurgeSweep(heldPage);
  expect(third).toBe(second);
  releaseFirstList();
  await Promise.all([first, second]);
  expect(existsSync(plansFile())).toBe(false);
  expect(existsSync(detectedFile())).toBe(false);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('keeps a queued worktree when the listing cursor repeats', async () => {
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  // a, b, a: a cycle, which a cursor-following loop never leaves.
  const next = new Map<string | undefined, string | null>([
    [undefined, 'a'],
    ['a', 'b'],
    ['b', 'a'],
  ]);
  let pages = 0;
  await sweepPendingWorktreeDataPurges((_projectId, cursor) => {
    pages += 1;
    return Promise.resolve({
      worktreeIds: [LIVE],
      nextCursor: pages >= 4 ? null : (next.get(cursor) ?? null),
      collectionRevision: 1,
    });
  });
  expect(events).toEqual([]);
  await expectKept();
});

it('keeps a queued worktree when the listing runs past 1000 pages', async () => {
  await queuedWithData();
  const events: string[] = [];
  recordingConfirmer(events);
  // Every cursor is new, and the 1001st page is the last.
  await sweepPendingWorktreeDataPurges((_projectId, cursor) => {
    const page = cursor === undefined ? 1 : Number(cursor) + 1;
    return Promise.resolve({
      worktreeIds: [LIVE],
      nextCursor: page >= 1001 ? null : String(page),
      collectionRevision: 1,
    });
  });
  expect(events).toEqual([]);
  await expectKept();
});

it("keeps a queued worktree whose row core can't read, through the real core listing", async () => {
  const QUEUED = '55555555-5555-4555-8555-555555555555';
  const repo = join(root, 'repo');
  for (const [path, body] of [
    [
      getWorkspaceIndexFilePath(),
      {
        version: 1,
        workspaces: [
          {
            id: PROJECT,
            name: 'Fence',
            type: 'single-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      },
    ],
    [
      getWorkspaceConfigPath(PROJECT),
      { version: 1, type: 'single-repo', repoPath: repo },
    ],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(body));
  }
  mkdirSync(repo, { recursive: true });
  const closeStore = await installRoutedW5GoldenStore();
  const { createDesktopRuntime } =
    await import('../../canopy-runtime/desktop-runtime');
  const { setDesktopCanopyRuntime } =
    await import('../../canopy-runtime/desktop-runtime-access');
  const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  setDesktopCanopyRuntime(runtime);
  try {
    const row = (uuid: string): Record<string, unknown> => ({
      uuid,
      displayName: uuid,
      branchName: `branch-${uuid}`,
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    // The routed writer accepts the queued worktree's row; the list reader
    // can't read a numeric branch name, so the listing is incomplete.
    await restoreWorkspaceWorktrees(PROJECT, [
      row(LIVE),
      { ...row(QUEUED), branchName: 42 },
    ] as unknown as Parameters<typeof restoreWorkspaceWorktrees>[1]);
    await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: QUEUED });
    seed(QUEUED);
    const events: string[] = [];
    recordingConfirmer(events);
    await sweepPendingWorktreeDataPurges(listWorktreePageThroughCore);
    expect(events).toEqual([]);
    expect(existsSync(plansFile(QUEUED))).toBe(true);
    expect(existsSync(detectedFile(QUEUED))).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([
      {
        projectId: PROJECT,
        worktreeId: QUEUED,
        storageKey: QUEUED,
        checkoutName: QUEUED,
      },
    ]);
  } finally {
    setDesktopCanopyRuntime(null);
    await runtime.shutdown();
    await closeStore();
  }
}, 60_000);

const QUEUED_ENTRY = {
  projectId: PROJECT,
  worktreeId: WORKTREE,
  storageKey: WORKTREE,
  checkoutName: WORKTREE,
};

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'never' },
  });
}

it('clears the detected plans in the sweep when the tracked clear fails, and a later sweep clears the plans (CAN-10588)', async () => {
  await queuedWithData();
  listWorktrees([LIVE]);
  const events: string[] = [];
  recordingConfirmer(events);
  const write = jest.mocked(writePlanRecordOnDaemon);
  const clear = jest.mocked(clearDetectedPlansOnDaemon);
  // Both clears fail: both errors are reported and both files stay.
  write.mockRejectedValueOnce(unavailable('The plans clear failed.'));
  clear.mockRejectedValueOnce(unavailable('The detected clear failed.'));
  const both = await sweepPendingWorktreeDataPurges(listedPage).catch(
    (error: unknown) => error,
  );
  expect(both).toBeInstanceOf(AggregateError);
  expect(both).toMatchObject({
    errors: [
      {
        errors: [
          { message: 'The plans clear failed.' },
          { message: 'The detected clear failed.' },
        ],
      },
    ],
  });
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=true detected=true',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);

  // The tracked clear fails alone: the detected one still runs.
  events.length = 0;
  write.mockRejectedValueOnce(unavailable('The plans clear failed.'));
  await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
    AggregateError,
  );
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=true detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);

  events.length = 0;
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=false`,
    'release dataCleanup plans=false detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

it('clears the tracked plans in the sweep when the detected clear is unavailable, and a later sweep clears the detected plans (CAN-10588)', async () => {
  await queuedWithData();
  listWorktrees([LIVE]);
  const events: string[] = [];
  recordingConfirmer(events);
  jest
    .mocked(clearDetectedPlansOnDaemon)
    .mockRejectedValueOnce(unavailable('The detected clear failed.'));
  await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
    AggregateError,
  );
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
    'release dataCleanup plans=false detected=true',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);

  events.length = 0;
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events).toEqual([
    `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
    'release dataCleanup plans=false detected=false',
  ]);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

/** Readiness a case signals itself, for the sweep queued under a holder. */
function controlledFenceReadiness(ready: boolean): {
  readonly listeners: Set<() => void>;
  signal(): void;
} {
  let generation = ready ? 1 : 0;
  const listeners = new Set<() => void>();
  setPostCommitPurgeSweepForTests({
    readiness: {
      generation: () => generation,
      onReady: (listener) => {
        listeners.add(listener);
        return (): void => {
          listeners.delete(listener);
        };
      },
    },
    listPage: listedPage,
  });
  return {
    listeners,
    signal(): void {
      generation += 1;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('The background sweep never ran.');
}

/** Gives a background sweep that should not run the time to show itself. */
async function idle(): Promise<void> {
  for (let tick = 0; tick < 20; tick += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * A delete under one holder: its detected clear is unavailable, so cleanup
 * queues the worktree; a sweep in the holder finds it still listed; then its
 * row removal commits and the holder ends.
 */
async function deleteQueuingDetectedClear(events: string[]): Promise<void> {
  listWorktrees([LIVE, WORKTREE]);
  mockLatched = true;
  jest
    .mocked(clearDetectedPlansOnDaemon)
    .mockImplementationOnce(
      jest.requireActual<typeof DetectedWriteRoute>(
        '../daemon-plan-detected-write-route',
      ).clearDetectedPlansOnDaemon,
    );
  await runAsLocalFenceHolder(async () => {
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
      deferLocalWatcherCancellationCommit: true,
    });
    mockLatched = false;
    await sweepPendingWorktreeDataPurges(listedPage);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);
    listWorktrees([LIVE]);
    events.push('row removed');
  });
}

it('sweeps once after the row removal commits and the holder ends, under a hold confirmed after the delete releases its own (CAN-10588)', async () => {
  const events: string[] = [];
  recordingConfirmer(events);
  controlledFenceReadiness(true);
  try {
    await deleteQueuingDetectedClear(events);
    await eventually(
      async () => (await pendingWorktreeDataPurges()).length === 0,
    );
    await idle();
    expect(events).toEqual([
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
      'row removed',
      'release dataCleanup plans=false detected=true',
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
      'release dataCleanup plans=false detected=false',
    ]);
  } finally {
    setPostCommitPurgeSweepForTests(null);
  }
});

it('waits for the fence to be ready when the holder ends before it, then sweeps once (CAN-10588)', async () => {
  const events: string[] = [];
  recordingConfirmer(events);
  const fence = controlledFenceReadiness(false);
  try {
    await deleteQueuingDetectedClear(events);
    await eventually(() => Promise.resolve(fence.listeners.size === 1));
    // Another holder queuing meanwhile shares the one wait.
    await runAsLocalFenceHolder(() =>
      queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE }),
    );
    await idle();
    expect(fence.listeners.size).toBe(1);
    expect(events).toEqual([
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
      'row removed',
      'release dataCleanup plans=false detected=true',
    ]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);

    fence.signal();
    expect(fence.listeners.size).toBe(0);
    await eventually(
      async () => (await pendingWorktreeDataPurges()).length === 0,
    );
    fence.signal();
    await idle();
    expect(events).toEqual([
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
      'row removed',
      'release dataCleanup plans=false detected=true',
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
      'release dataCleanup plans=false detected=false',
    ]);
  } finally {
    setPostCommitPurgeSweepForTests(null);
  }
});

it('sweeps once more on the next readiness when the fence was ready before but its sweep leaves the worktree queued (CAN-10588)', async () => {
  const events: string[] = [];
  recordingConfirmer(events);
  const fence = controlledFenceReadiness(true);
  try {
    const deleted = deleteQueuingDetectedClear(events);
    // Queued behind the delete's own clear: the fence has since closed, so
    // the daemon refuses the post-commit sweep's clear.
    jest
      .mocked(clearDetectedPlansOnDaemon)
      .mockRejectedValueOnce(unavailable('The activity stream is closed.'));
    await deleted;
    await eventually(() => Promise.resolve(fence.listeners.size === 1));
    expect(events).toEqual([
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
      'row removed',
      'release dataCleanup plans=false detected=true',
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
      'release dataCleanup plans=false detected=true',
    ]);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([QUEUED_ENTRY]);

    fence.signal();
    expect(fence.listeners.size).toBe(0);
    await eventually(
      async () => (await pendingWorktreeDataPurges()).length === 0,
    );
    fence.signal();
    await idle();
    expect(fence.listeners.size).toBe(0);
    expect(events).toEqual([
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=true detected=true`,
      'row removed',
      'release dataCleanup plans=false detected=true',
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
      'release dataCleanup plans=false detected=true',
      `hold dataCleanup ${PROJECT}/${WORKTREE} plans=false detected=true`,
      'release dataCleanup plans=false detected=false',
    ]);
  } finally {
    setPostCommitPurgeSweepForTests(null);
  }
});

describe('the dataCleanup hold by publish revision', () => {
  /**
   * Electron main publishes the dataCleanup hold only to a daemon that
   * advertises publish revision 3, and keeps publishing revision 2 to one that
   * advertises only revision 2, as the previous release does: the bump never
   * drops an older daemon back to revision 1 publishes.
   */
  interface Sent {
    params: Omit<CoreMutationFencePublishParams, 'revision'>;
    revision: number | undefined;
  }

  function ownerSession(advertised: number): {
    session: FenceOwnerSession;
    sent: Sent[];
  } {
    const sent: Sent[] = [];
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', advertised]]),
      },
      instruction: (_name, params) => {
        const { revision, ...body } = params;
        sent.push({ params: body, revision });
        const result: CoreMutationFencePublishResult = {
          acknowledged: true,
          epoch: params.epoch,
        };
        return Promise.resolve(result);
      },
      openStream: () => Promise.resolve({ close: () => undefined }),
    };
    return {
      sent,
      session: {
        signal: new AbortController().signal,
        client,
        lease: {
          register: (_key, issue) => {
            void Promise.resolve(issue({}, client)).catch(() => undefined);
            return () => undefined;
          },
        },
      },
    };
  }

  let root: string;
  let priorRoot: string | undefined;
  let disconnect: () => void = () => undefined;

  beforeEach(() => {
    priorRoot = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'data-cleanup-fence-'));
    process.env.CANOPY_DATA_DIR = root;
    resetWorkspaceTargetExclusionsForTests();
  });

  afterEach(() => {
    disconnect();
    disconnect = (): void => undefined;
    if (priorRoot === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = priorRoot;
    rmSync(root, { recursive: true, force: true });
  });

  function connect(session: FenceOwnerSession): void {
    disconnect = connectSplitLockFences(
      createSplitLockFencePublisher({
        ownerPossible: () => true,
        ownerSession: () => Promise.resolve(session),
        isOwnerUnavailable: () => false,
        locks: () => [],
        ackTimeoutMs: 50,
        onReleaseFailed: () => undefined,
      }),
    );
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  }

  const cleanup = {
    workspaceId: 'project-1',
    worktreeId: 'wt-1',
    hold: 'dataCleanup',
  };

  it('publishes the dataCleanup hold at revision 3 to a daemon that advertises it', async () => {
    const owner = ownerSession(3);
    connect(owner.session);
    await settle();
    const release = await holdWorktreeDataForCleanup('project-1', 'wt-1');
    release();
    await settle();
    expect(owner.sent.map(({ revision }) => revision)).toEqual(
      owner.sent.map(() => 3),
    );
    // The owner session opens on the hold's first publish, so its snapshot
    // already carries the hold; the release is the last publish.
    const params = owner.sent.map((sent) => sent.params);
    expect(
      params.some(({ fenced }) =>
        fenced.some(({ hold }) => hold === 'dataCleanup'),
      ),
    ).toBe(true);
    expect(params.at(-1)).toEqual({
      kind: 'change',
      epoch: params.length,
      fenced: [],
      released: [cleanup],
    });
  });

  it('keeps revision 2 for a daemon that advertises only revision 2, and skips the hold without queuing a purge', async () => {
    const owner = ownerSession(2);
    connect(owner.session);
    await settle();
    const release = await holdWorktreeDataForCleanup('project-1', 'wt-1');
    release();
    await settle();
    expect(owner.sent.map(({ revision }) => revision)).toEqual(
      owner.sent.map(() => 2),
    );
    expect(
      owner.sent.some(({ params }) =>
        params.fenced.some(({ hold }) => hold === 'dataCleanup'),
      ),
    ).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('sends neither a revision nor the hold to a daemon that advertises no publish revision', async () => {
    const owner = ownerSession(1);
    connect(owner.session);
    await settle();
    const release = await holdWorktreeDataForCleanup('project-1', 'wt-1');
    release();
    await settle();
    expect(owner.sent.map(({ revision }) => revision)).toEqual(
      owner.sent.map(() => undefined),
    );
    expect(
      owner.sent.some(({ params }) =>
        params.fenced.some(({ hold }) => hold === 'dataCleanup'),
      ),
    ).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it("schedules the purge sweep after a lease's snapshot without delaying or failing the lease, and logs a sweep failure", async () => {
    const owner = ownerSession(3);
    const events: string[] = [];
    let lease: Promise<void> | undefined;
    const session: FenceOwnerSession = {
      ...owner.session,
      lease: {
        register: (_key, issue) => {
          lease = Promise.resolve(issue({}, owner.session.client)).then(
            () => {
              events.push('lease issued');
            },
            () => {
              events.push('lease failed');
            },
          );
          return () => undefined;
        },
      },
    };
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    try {
      disconnect = connectSplitLockFences(
        createSplitLockFencePublisher({
          ownerPossible: () => true,
          ownerSession: () => Promise.resolve(session),
          isOwnerUnavailable: () => false,
          locks: () => [],
          ackTimeoutMs: 50,
          onReleaseFailed: () => undefined,
          afterSnapshot: () => {
            events.push('sweep');
            throw new Error('The sweep failed.');
          },
        }),
      );
      const release = await holdWorktreeDataForCleanup('project-1', 'wt-1');
      release();
      await lease;
      await new Promise((resolve) => setImmediate(resolve));
      expect(owner.sent[0]?.params.kind).toBe('snapshot');
      expect(events).toEqual(['lease issued', 'sweep']);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('an archive hold the daemon confirms late (CAN-10392)', () => {
  /**
   * A loaded daemon acknowledges a hold after the ack timeout. The confirm is
   * sent again on the same counted hold, never released in between, up to
   * three attempts; a timeout that outlasts them is refused as a transient
   * "try again" failure, not a defect. Any other refusal is not sent again.
   */
  type Answer = 'ack' | 'late' | 'refuse';
  const ACK_TIMEOUT_MS = 100;
  // Past one ack timeout, within the next attempt's.
  const LATE_MS = 150;
  const target = {
    workspaceId: 'project-1',
    worktreeId: 'wt-1',
    hold: 'archive',
  };

  function lateOwner(answers: Answer[]): {
    session: FenceOwnerSession;
    sent: CoreMutationFencePublishParams[];
  } {
    const sent: CoreMutationFencePublishParams[] = [];
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: (_name, params) => {
        sent.push(params);
        // Snapshots and releases are answered at once; each change that
        // fences the target takes the next scripted answer.
        const answer =
          params.kind === 'change' && params.fenced.length > 0
            ? (answers.shift() ?? 'ack')
            : 'ack';
        const result: CoreMutationFencePublishResult = {
          acknowledged: true,
          epoch: params.epoch,
        };
        if (answer === 'refuse')
          return Promise.reject(new Error('The daemon refused the publish.'));
        if (answer === 'late')
          return new Promise((resolve) =>
            setTimeout(() => resolve(result), LATE_MS),
          );
        return Promise.resolve(result);
      },
      openStream: () => Promise.resolve({ close: () => undefined }),
    };
    return {
      sent,
      session: {
        signal: new AbortController().signal,
        client,
        lease: {
          register: (_key, issue) => {
            void Promise.resolve(issue({}, client)).catch(() => undefined);
            return () => undefined;
          },
        },
      },
    };
  }

  let disconnect: () => void = () => undefined;
  beforeEach(() => {
    resetWorkspaceTargetExclusionsForTests();
  });
  afterEach(() => {
    disconnect();
    disconnect = (): void => undefined;
  });

  function connect(session: FenceOwnerSession): void {
    disconnect = connectSplitLockFences(
      createSplitLockFencePublisher({
        ownerPossible: () => true,
        ownerSession: () => Promise.resolve(session),
        isOwnerUnavailable: () => false,
        locks: () => [],
        ackTimeoutMs: ACK_TIMEOUT_MS,
        onHoldFailed: () => undefined,
        onReleaseFailed: () => undefined,
      }),
    );
  }

  /** Waits for the publishes still queued, late answers included. */
  async function drain(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, LATE_MS * 4));
  }

  const changes = (
    sent: CoreMutationFencePublishParams[],
  ): { fenced: number; released: number }[] =>
    sent.flatMap((body) =>
      body.kind === 'change'
        ? [{ fenced: body.fenced.length, released: body.released.length }]
        : [],
    );

  it('sends a late-acknowledged hold again, never released in between, and the archive runs', async () => {
    const owner = lateOwner(['late', 'ack']);
    connect(owner.session);
    let ran = false;
    await withWorkspaceTargetArchiveDrain('project-1', 'wt-1', () => {
      ran = true;
      return Promise.resolve();
    });
    await drain();
    expect(ran).toBe(true);
    expect(changes(owner.sent)).toEqual([
      { fenced: 1, released: 0 },
      { fenced: 1, released: 0 },
      { fenced: 0, released: 1 },
    ]);
    expect(owner.sent.at(-1)).toMatchObject({
      kind: 'change',
      fenced: [],
      released: [target],
    });
  });

  it('refuses the archive as a transient try-again failure once every attempt is late, then releases the hold last', async () => {
    const owner = lateOwner(['late', 'late', 'late']);
    connect(owner.session);
    let ran = false;
    const refusal: unknown = await withWorkspaceTargetArchiveDrain(
      'project-1',
      'wt-1',
      () => {
        ran = true;
        return Promise.resolve();
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await drain();
    expect(ran).toBe(false);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal instanceof Error ? refusal.message : '').toBe(
      "Couldn't archive this worktree because file changes couldn't be paused. Try again.",
    );
    expect(readErrorClassification(refusal)?.code).toBe(
      'external.service_unavailable',
    );
    expect(changes(owner.sent)).toEqual([
      { fenced: 1, released: 0 },
      { fenced: 1, released: 0 },
      { fenced: 1, released: 0 },
      { fenced: 0, released: 1 },
    ]);
  });

  it('does not send a refused hold again, and keeps the refusal unclassified', async () => {
    const owner = lateOwner(['refuse']);
    connect(owner.session);
    const refusal: unknown = await withWorkspaceTargetArchiveDrain(
      'project-1',
      'wt-1',
      () => Promise.resolve(),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await drain();
    expect(refusal instanceof Error ? refusal.message : '').toMatch(
      /^Couldn't archive this worktree/,
    );
    expect(readErrorClassification(refusal)).toBeUndefined();
    expect(
      owner.sent.filter(
        (body) =>
          body.kind === 'change' &&
          body.fenced.some(({ hold }) => hold === 'archive'),
      ),
    ).toHaveLength(1);
  });
});

describe('code-graph engine cleanup-path fallback (CAN-9913 L7-S71b)', () => {
  it('calls drainDaemonCodeGraphWorktree from the in-process module when no daemon route is registered', async () => {
    // getDaemonDomainRoute returns null in this test environment (no domain is
    // registered), so the ?? fallback must call the in-process module instead
    // of silently skipping the drain.
    const mockDaemonRoute = jest.requireMock(
      '../../code-graph/daemon-code-graph-route',
    ) as { drainDaemonCodeGraphWorktree: jest.Mock };
    mockDaemonRoute.drainDaemonCodeGraphWorktree.mockClear();
    await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
    expect(mockDaemonRoute.drainDaemonCodeGraphWorktree).toHaveBeenCalledTimes(
      1,
    );
    expect(mockDaemonRoute.drainDaemonCodeGraphWorktree).toHaveBeenCalledWith(
      PROJECT,
      WORKTREE,
    );
  });

  it('cancels unavailable daemon builds from the in-process module when no daemon route is registered', async () => {
    // reconcileCodeGraphAvailability's other steps (build runner, scheduler,
    // base manager) start real maintenance work, so they are stubbed in a
    // fresh module registry that leaves the rest of this suite untouched.
    const lifecycleModules = [
      '../../code-graph/build-runner',
      '../code-graph-scheduler',
      '../../code-graph/base-maintenance-runs',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../code-graph/build-runner', () => ({
          reconcileCodeGraphBuildAvailability: (): Promise<void> =>
            Promise.resolve(),
        }));
        jest.doMock('../code-graph-scheduler', () => ({
          reconcileCodeGraphSchedulerAvailability: (): Promise<void> =>
            Promise.resolve(),
        }));
        jest.doMock('../../code-graph/base-maintenance-runs', () => ({
          reconcileCodeGraphBaseMaintenance: (): Promise<void> =>
            Promise.resolve(),
        }));
        const { getDaemonDomainRoute, DAEMON_DOMAIN_IDS } =
          await import('../../canopy-runtime/electron-daemon-runtime-client');
        expect(getDaemonDomainRoute(DAEMON_DOMAIN_IDS.codeGraph)).toBeNull();
        const mockDaemonRoute = jest.requireMock(
          '../../code-graph/daemon-code-graph-route',
        ) as { cancelUnavailableDaemonCodeGraphBuilds: jest.Mock };
        const {
          reconcileCodeGraphAvailability,
          isCodeGraphAvailableForWorkspace,
        } = await import('../code-graph-availability');

        await reconcileCodeGraphAvailability();

        // The CAN-5840 cancel must run with the availability predicate, not
        // be skipped because no daemon route is registered.
        expect(
          mockDaemonRoute.cancelUnavailableDaemonCodeGraphBuilds,
        ).toHaveBeenCalledTimes(1);
        expect(
          mockDaemonRoute.cancelUnavailableDaemonCodeGraphBuilds,
        ).toHaveBeenCalledWith(isCodeGraphAvailableForWorkspace);
      });
    } finally {
      for (const modulePath of lifecycleModules) jest.dontMock(modulePath);
    }
  });
});

describe('panel layout mode exclusion across work-entry cleanup and row removal (CAN-9905)', () => {
  it('blocks layout-mode saves through row removal even when remote dataCleanup confirmation times out', async () => {
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
      Promise.reject(new Error('The fence was not confirmed in time.')),
    );
    const releaseModeHold =
      await panelLayoutModePersistenceStore.holdForCleanup(PROJECT, WORKTREE);
    let releaseDataHold: () => void = () => undefined;
    try {
      releaseDataHold = await holdWorktreeDataForCleanup(PROJECT, WORKTREE);
      await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
        worktreeDataHoldHeld: true,
      });
      // Between directory purge and row removal, even after remote hold
      // confirmation timed out, local mode-write exclusion blocks saves.
      await expect(
        panelLayoutModePersistenceStore.save(PROJECT, WORKTREE, 'minimal'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          retry: { kind: 'never' },
        },
      });
    } finally {
      releaseDataHold();
      releaseModeHold();
    }
  });

  it('waits until both snapshot ack and open activity stream resolve before firing onFenceReady (snapshot-first ordering)', async () => {
    let resolveStream: ((handle: { close: () => void }) => void) | undefined;
    const onFenceReady = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: jest.fn(() =>
        Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: 1,
        }),
      ),
      openStream: jest.fn(
        () =>
          new Promise<{ close: () => void }>((resolve) => {
            resolveStream = resolve;
          }),
      ),
    };
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      client,
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
    });
    publisher.observe(session);
    expect(issueLease).toBeDefined();
    // Snapshot acknowledges while openStream() is still pending.
    await issueLease?.({}, client);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).not.toHaveBeenCalled();

    // Once openStream() resolves, onFenceReady fires exactly once.
    resolveStream?.({ close: (): void => undefined });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    abort.abort();
  });

  it('notifies onFenceReady again after a recovery snapshot replaces a refused change on the same lease', async () => {
    const onFenceReady = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    let publishCount = 0;
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: jest.fn((_name, params: { readonly kind: string }) => {
        publishCount += 1;
        if (params.kind === 'change') {
          return Promise.reject(new Error('stale epoch'));
        }
        return Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: publishCount,
        });
      }),
      openStream: jest.fn(() =>
        Promise.resolve({ close: (): void => undefined }),
      ),
    };
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      client,
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
    });
    publisher.observe(session);
    await issueLease?.({}, client);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(1);

    // Non-busy change refusal triggers a recovery snapshot on the same client,
    // which must notify onFenceReady once acknowledged.
    await expect(
      publisher.confirmHold(
        { workspaceId: PROJECT, worktreeId: WORKTREE },
        'dataCleanup',
      ),
    ).rejects.toThrow('stale epoch');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(2);
    abort.abort();
  });

  it('suppresses a stale deferred onFenceReady callback when the activity stream is replaced before setImmediate', async () => {
    const onFenceReady = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    const frameHandlers: Array<(frame: FenceActivityFrame) => void> = [];
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: jest.fn(() =>
        Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: 1,
        }),
      ),
      openStream: jest.fn((_name, _params, opts) => {
        frameHandlers.push(opts.onFrame);
        return Promise.resolve({ close: (): void => undefined });
      }),
    };
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      client,
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
    });
    publisher.observe(session);
    // Initial snapshot + stream #1 schedules deferred onFenceReady.
    await issueLease?.({}, client);
    expect(frameHandlers.length).toBe(1);
    // End stream #1 before setImmediate runs and reopen stream #2 on the same client.
    frameHandlers[0]?.({ kind: 'end' });
    const stop = new AbortController();
    const keep = publisher.keepObserved(stop.signal);
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    stop.abort();
    await keep;
    expect(frameHandlers.length).toBe(2);
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    abort.abort();
  });

  it('unifies guarded session.client Proxy and raw lease client in ownerFenceSession so onFenceReady fires in production', async () => {
    const onFenceReady = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    const rawClient: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: jest.fn(() =>
        Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: 1,
        }),
      ),
      openStream: jest.fn(() =>
        Promise.resolve({ close: (): void => undefined }),
      ),
    };
    const guardedClient = new Proxy(rawClient, {});
    expect(guardedClient).not.toBe(rawClient);
    const abort = new AbortController();
    const adapted = ownerFenceSession({
      signal: abort.signal,
      get client(): never {
        return guardedClient as never;
      },
      lease: {
        register: (_key, issue) => {
          issueLease = (lease, client): void | Promise<void> =>
            issue(lease as never, client as never);
          return (): void => undefined;
        },
        state: 'active',
        lease: null,
      },
      close: (): Promise<void> => Promise.resolve(),
    });
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(adapted),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
    });
    publisher.observe(adapted);
    // Lease callback passes the raw underlying client while session.client
    // returns the guarded Proxy wrapper, matching electron-daemon-connection.ts.
    await issueLease?.({}, rawClient);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    abort.abort();
  });

  it('republishes snapshot and triggers both onFenceReady and afterSnapshot purge sweep on same-lease transport replacement', async () => {
    const onFenceReady = jest.fn();
    const afterSnapshot = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    const client1Frames: Array<(frame: FenceActivityFrame) => void> = [];
    const client2Instruction = jest.fn(() =>
      Promise.resolve<CoreMutationFencePublishResult>({
        acknowledged: true,
        epoch: 1,
      }),
    );
    const makeClient = (
      instructionFn: FenceOwnerClient['instruction'],
      frames?: Array<(frame: FenceActivityFrame) => void>,
    ): FenceOwnerClient => ({
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: instructionFn,
      openStream: jest.fn((_name, _params, opts) => {
        frames?.push(opts.onFrame);
        return Promise.resolve({ close: (): void => undefined });
      }),
    });
    const client1 = makeClient(
      jest.fn(() =>
        Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: 1,
        }),
      ),
      client1Frames,
    );
    const client2 = makeClient(client2Instruction);
    let currentClient: FenceOwnerClient = client1;
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      get client(): FenceOwnerClient {
        return currentClient;
      },
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
      afterSnapshot,
    });
    publisher.observe(session);
    await issueLease?.({}, client1);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    expect(afterSnapshot).toHaveBeenCalledTimes(1);

    // Simulate a same-lease transport reconnect: stream ends, session swaps to
    // replacement client2 without re-running lease registration.
    client1Frames[0]?.({ kind: 'end' });
    currentClient = client2;
    const stop = new AbortController();
    const keep = publisher.keepObserved(stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 25));
    stop.abort();
    await keep;

    expect(client2Instruction).toHaveBeenCalledTimes(1);
    expect(onFenceReady).toHaveBeenCalledTimes(2);
    expect(afterSnapshot).toHaveBeenCalledTimes(2);
    abort.abort();
  });

  it('republishes snapshot and emits readiness on the same live client after both a change and its immediate recovery snapshot fail', async () => {
    const onFenceReady = jest.fn();
    const afterSnapshot = jest.fn();
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    let callCount = 0;
    const clientInstruction = jest.fn(
      (_name: string, params: { readonly kind: string }) => {
        callCount += 1;
        // Call 1: initial lease snapshot succeeds.
        // Call 2: change fails (stale epoch).
        // Call 3: immediate recovery snapshot also fails transiently.
        // Call 4: periodic keepObserved check republishes snapshot and succeeds.
        if (callCount === 2 && params.kind === 'change') {
          return Promise.reject(new Error('stale epoch'));
        }
        if (callCount === 3 && params.kind === 'snapshot') {
          return Promise.reject(new Error('transient recovery snapshot error'));
        }
        return Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: callCount,
        });
      },
    );
    const client: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: clientInstruction,
      openStream: jest.fn(() =>
        Promise.resolve({ close: (): void => undefined }),
      ),
    };
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      client,
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      onFenceReady,
      afterSnapshot,
      retryInitialMs: 5,
    });
    publisher.observe(session);
    await issueLease?.({}, client);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    expect(afterSnapshot).toHaveBeenCalledTimes(1);

    await expect(
      publisher.confirmHold(
        { workspaceId: PROJECT, worktreeId: WORKTREE },
        'dataCleanup',
      ),
    ).rejects.toThrow('stale epoch');
    // Allow immediate recovery snapshot (call 3) to reject and clear in-flight state.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(callCount).toBe(3);
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    expect(afterSnapshot).toHaveBeenCalledTimes(1);

    // Periodic observation rechecks the live client and republishes snapshot (call 4).
    const stop = new AbortController();
    const keep = publisher.keepObserved(stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop.abort();
    await keep;

    expect(callCount).toBe(4);
    expect(onFenceReady).toHaveBeenCalledTimes(2);
    expect(afterSnapshot).toHaveBeenCalledTimes(2);
    abort.abort();
  });

  it('keeps daemon dataCleanup and local layout-mode write holds active after deferred cleanup until the enclosing LocalFenceHolder ends', async () => {
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    let remoteHeld = false;
    let releasedCount = 0;
    undoConfirmer = setWorkspaceTargetHoldConfirmer((_project, _wt, hold) => {
      if (hold === 'dataCleanup') {
        remoteHeld = true;
      }
      return Promise.resolve(() => {
        if (hold === 'dataCleanup') {
          remoteHeld = false;
          releasedCount += 1;
        }
      });
    });
    await runAsLocalFenceHolder(async () => {
      await cleanupPersistedWorktreeData(PROJECT, WORKTREE, {
        deferLocalWatcherCancellationCommit: true,
      });
      // After metadata purge completes (before canonical row removal), BOTH
      // the daemon dataCleanup fence and local mode-write exclusion stay held.
      expect(remoteHeld).toBe(true);
      expect(releasedCount).toBe(0);
      await expect(
        panelLayoutModePersistenceStore.save(PROJECT, WORKTREE, 'minimal'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          retry: { kind: 'never' },
        },
      });
    });
    // Once the enclosing LocalFenceHolder exits (after row removal), both
    // holds release cleanly.
    expect(remoteHeld).toBe(false);
    expect(releasedCount).toBe(1);
  });

  it('removes a late panel-layout-mode.json file during sweepPendingWorktreeDataPurges', async () => {
    const modeFile = join(
      root,
      'workspaces',
      PROJECT,
      'worktree-data',
      WORKTREE,
      'panel-layout-mode.json',
    );
    mkdirSync(join(root, 'workspaces', PROJECT, 'worktree-data', WORKTREE), {
      recursive: true,
    });
    writeFileSync(
      modeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE });
    listWorktrees([LIVE]);
    const events: string[] = [];
    recordingConfirmer(events);
    await sweepPendingWorktreeDataPurges(listedPage);
    expect(existsSync(modeFile)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('holds both local mode-write exclusion and daemon dataCleanup fence through row removal during rollbackWorkEntryWithCleanupHolds', async () => {
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
      Promise.reject(new Error('The fence was not confirmed in time.')),
    );
    let sawSaveRejectedDuringRowRemoval = false;
    await rollbackWorkEntryWithCleanupHolds(PROJECT, WORKTREE, async () => {
      await expect(
        panelLayoutModePersistenceStore.save(PROJECT, WORKTREE, 'minimal'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          retry: { kind: 'never' },
        },
      });
      sawSaveRejectedDuringRowRemoval = true;
    });
    expect(sawSaveRejectedDuringRowRemoval).toBe(true);
  });

  it('defers and sweeps late panel-layout-mode.json for a Cowork Work Entry (including the final entry) when remote fence confirmation times out', async () => {
    const coworkProject = 'cowork-deferred-mode';
    const deletedEntry = 'entry-deleted';
    registerWorkspaceTypes(new Map([[coworkProject, 'cowork']]));
    const coworkDir = join(root, 'workspaces', coworkProject);
    mkdirSync(coworkDir, { recursive: true });
    undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
      Promise.reject(new Error('The fence was not confirmed in time.')),
    );
    const release = await holdWorktreeDataForCleanup(
      coworkProject,
      deletedEntry,
    );
    release();
    // Simulate a delayed daemon mkdir + rename landing after the timed-out hold.
    const lateDir = join(coworkDir, 'worktree-data', deletedEntry);
    const lateModeFile = join(lateDir, 'panel-layout-mode.json');
    mkdirSync(lateDir, { recursive: true });
    writeFileSync(
      lateModeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    undoConfirmer();

    // Missing work-entries.json proves nothing: sweep keeps both file and queue entry.
    const missingEvents: string[] = [];
    recordingConfirmer(missingEvents);
    await sweepPendingWorktreeDataPurges(listedPage);
    expect(missingEvents).toEqual([]);
    expect(existsSync(lateModeFile)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([
      expect.objectContaining({
        projectId: coworkProject,
        worktreeId: deletedEntry,
        includePanelLayoutMode: true,
      }),
    ]);

    // Deleting the final Work Entry writes a validated empty registry
    // (`entries: []`); sweep confirms dataCleanup and removes the late file.
    writeFileSync(
      join(coworkDir, 'work-entries.json'),
      JSON.stringify({ version: 1, entries: [] }),
      'utf8',
    );
    const events: string[] = [];
    recordingConfirmer(events);
    await sweepPendingWorktreeDataPurges(listedPage);
    expect(events[0]).toMatch(
      `hold dataCleanup ${coworkProject}/${deletedEntry}`,
    );
    expect(existsSync(lateModeFile)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('sweeps a deferred Cowork final-entry purge on the first owner snapshot when the workspace type cache is empty', async () => {
    const coworkProject = 'cowork-cold-start-purge';
    const deletedEntry = 'entry-final';
    const coworkDir = join(root, 'workspaces', coworkProject);
    const lateDir = join(coworkDir, 'worktree-data', deletedEntry);
    const lateModeFile = join(lateDir, 'panel-layout-mode.json');
    mkdirSync(lateDir, { recursive: true });
    writeFileSync(
      lateModeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    writeFileSync(
      join(coworkDir, 'work-entries.json'),
      JSON.stringify({ version: 1, entries: [] }),
      'utf8',
    );
    await queueWorktreeDataPurge({
      projectId: coworkProject,
      worktreeId: deletedEntry,
      includePanelLayoutMode: true,
    });

    // Simulate restart before sidebar load: workspace type cache is empty.
    // First check fail-closed behavior when workspaces.json is unreadable.
    const indexPath = getWorkspaceIndexFilePath();
    mkdirSync(dirname(indexPath), { recursive: true });
    writeFileSync(indexPath, '{not valid json', 'utf8');
    registerWorkspaceTypes(new Map());
    const unreadableEvents: string[] = [];
    recordingConfirmer(unreadableEvents);
    await sweepPendingWorktreeDataPurges(listedPage);
    expect(unreadableEvents).toEqual([]);
    expect(existsSync(lateModeFile)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

    // Durable Cowork workspace index row present with empty in-memory cache:
    // the very first owner snapshot sweep resolves the Cowork type from disk,
    // reads the validated empty work-entries.json, and removes the mode file.
    writeFileSync(
      indexPath,
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            id: coworkProject,
            name: 'Cowork',
            type: 'cowork',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      }),
      'utf8',
    );
    registerWorkspaceTypes(new Map());
    const events: string[] = [];
    recordingConfirmer(events);
    let issueLease:
      | ((lease: unknown, client: FenceOwnerClient) => void | Promise<void>)
      | undefined;
    let sweepPromise: Promise<void> | undefined;
    const ownerClient: FenceOwnerClient = {
      manifest: {
        schemaRevisions: new Map([['core.mutationFence.publish', 3]]),
      },
      instruction: jest.fn(() =>
        Promise.resolve<CoreMutationFencePublishResult>({
          acknowledged: true,
          epoch: 1,
        }),
      ),
      openStream: jest.fn(() =>
        Promise.resolve({ close: (): void => undefined }),
      ),
    };
    const abort = new AbortController();
    const session: FenceOwnerSession = {
      signal: abort.signal,
      client: ownerClient,
      lease: {
        register: (_key, issue) => {
          issueLease = issue;
          return (): void => undefined;
        },
      },
    };
    const publisher = createSplitLockFencePublisher({
      ownerPossible: () => true,
      ownerSession: () => Promise.resolve(session),
      isOwnerUnavailable: () => false,
      locks: () => [],
      afterSnapshot: () => {
        sweepPromise = sweepPendingWorktreeDataPurges(listedPage);
      },
    });
    publisher.observe(session);
    try {
      await issueLease?.({}, ownerClient);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sweepPromise).toBeDefined();
      await sweepPromise;
    } finally {
      abort.abort();
    }
    expect(events[0]).toMatch(
      `hold dataCleanup ${coworkProject}/${deletedEntry}`,
    );
    expect(existsSync(lateModeFile)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('keeps the purge queued when handle-relative mode-file unlink is unavailable or detects a changed directory', async () => {
    const modeFile = join(
      root,
      'workspaces',
      PROJECT,
      'worktree-data',
      WORKTREE,
      'panel-layout-mode.json',
    );
    mkdirSync(dirname(modeFile), { recursive: true });
    writeFileSync(
      modeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    await queueWorktreeDataPurge({ projectId: PROJECT, worktreeId: WORKTREE });
    listWorktrees([LIVE]);
    const events: string[] = [];
    recordingConfirmer(events);

    // Unavailable handle-relative helper refuses path-based unlink and retains the queue entry.
    setPanelLayoutModeFolderCommitForTests('unavailable');
    await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
      'Some deleted worktree data could not be removed again.',
    );
    expect(existsSync(modeFile)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

    // Directory/entry identity mismatch also refuses unlink and retains the queue entry.
    setPanelLayoutModeFolderCommitForTests(() => {
      throw Object.assign(new Error('Memory folder commit refused.'), {
        code: 'ERR_MEMORY_FOLDER_CHANGED',
      });
    });
    await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
      'Some deleted worktree data could not be removed again.',
    );
    expect(existsSync(modeFile)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);
  });

  it('retains a concurrently upgraded Cowork purge entry when a sweep drops an older unflagged copy', async () => {
    const coworkProject = 'cowork-upgraded-purge';
    const deletedEntry = 'entry-upgraded';
    registerWorkspaceTypes(new Map([[coworkProject, 'cowork']]));
    const coworkDir = join(root, 'workspaces', coworkProject);
    const lateDir = join(coworkDir, 'worktree-data', deletedEntry);
    const lateModeFile = join(lateDir, 'panel-layout-mode.json');
    mkdirSync(lateDir, { recursive: true });
    writeFileSync(
      join(coworkDir, 'work-entries.json'),
      JSON.stringify({ version: 1, entries: [] }),
      'utf8',
    );
    writeFileSync(
      lateModeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );

    // Seed an older unflagged entry for the Cowork Work Entry.
    await queueWorktreeDataPurge({
      projectId: coworkProject,
      worktreeId: deletedEntry,
    });
    // Start sweeping while concurrently upgrading the entry with
    // includePanelLayoutMode: true before the sweep finishes dropping it.
    const sweepPromise = sweepPendingWorktreeDataPurges(listedPage);
    await queueWorktreeDataPurge({
      projectId: coworkProject,
      worktreeId: deletedEntry,
      includePanelLayoutMode: true,
    });
    await sweepPromise;

    // The upgraded entry must remain queued so the next sweep confirms the
    // hold and removes the late panel-layout-mode.json.
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([
      expect.objectContaining({
        projectId: coworkProject,
        worktreeId: deletedEntry,
        includePanelLayoutMode: true,
      }),
    ]);
    const events: string[] = [];
    recordingConfirmer(events);
    await sweepPendingWorktreeDataPurges(listedPage);
    expect(events[0]).toMatch(
      `hold dataCleanup ${coworkProject}/${deletedEntry}`,
    );
    expect(existsSync(lateModeFile)).toBe(false);
    await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
  });

  it('reads strict work-entries.json through a symlinked data root while still rejecting symlinked registry files beneath it', async () => {
    const { readExistingWorkEntriesFileStrict } =
      await import('../cowork-work-entries-file');
    const scratch = mkdtempSync(join(tmpdir(), 'canopy-strict-registry-link-'));
    const realRoot = join(scratch, 'real-data');
    const linkRoot = join(scratch, 'link-data');
    const coworkProject = 'cowork-symlink-root';
    const coworkDir = join(realRoot, 'workspaces', coworkProject);
    mkdirSync(coworkDir, { recursive: true });
    symlinkSync(realRoot, linkRoot, 'dir');
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = linkRoot;
    try {
      const registryPath = join(coworkDir, 'work-entries.json');
      writeFileSync(
        registryPath,
        JSON.stringify({ version: 1, entries: [] }),
        'utf8',
      );
      await expect(
        readExistingWorkEntriesFileStrict(coworkProject),
      ).resolves.toEqual({ version: 1, entries: [], byId: new Map() });

      // Replace work-entries.json with a symlink below the canonical root.
      rmSync(registryPath);
      const outsideRegistry = join(scratch, 'outside-work-entries.json');
      writeFileSync(
        outsideRegistry,
        JSON.stringify({ version: 1, entries: [] }),
        'utf8',
      );
      symlinkSync(outsideRegistry, registryPath);
      await expect(
        readExistingWorkEntriesFileStrict(coworkProject),
      ).rejects.toThrow(/Path refused: symbolic-link/);
    } finally {
      if (previousDataDir === undefined) {
        delete process.env.CANOPY_DATA_DIR;
      } else {
        process.env.CANOPY_DATA_DIR = previousDataDir;
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('completes committed cleanup under local write exclusion on mode outbox EIO and releases code-graph fence if holdForCleanup throws', async () => {
    const readRunner = await import('../../code-graph/read-runner');
    const modePersistence =
      await import('../../panels/layout-mode-persistence');
    const originalFence = readRunner.fenceCodeGraphReads;
    let releasedCount = 0;
    const fenceSpy = jest
      .spyOn(readRunner, 'fenceCodeGraphReads')
      .mockImplementation((key: string) => {
        const release = originalFence(key);
        return (): void => {
          releasedCount += 1;
          release();
        };
      });
    try {
      // Committed sidecar cleanup (e.g. Code-worktree archive after Git
      // quarantine or external removal) must not abort on a transient mode
      // outbox EIO; it holds local exclusion, drains writes, and retires the
      // key in memory so cleanup and canonical row removal still finish.
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      modePersistence.setModeOutboxRawReaderForTests(() =>
        Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
      );
      await expect(
        cleanupPersistedWorktreeData(PROJECT, WORKTREE),
      ).resolves.toEqual([]);
      expect(fenceSpy).toHaveBeenCalledWith(`${PROJECT}/${WORKTREE}`);
      expect(releasedCount).toBe(1);

      // If holdForCleanup ever rejects unexpectedly, the code-graph reader
      // fence must still be released.
      const holdSpy = jest
        .spyOn(
          modePersistence.panelLayoutModePersistenceStore,
          'holdForCleanup',
        )
        .mockRejectedValueOnce(new Error('Unexpected hold failure'));
      try {
        await expect(
          cleanupPersistedWorktreeData(PROJECT, WORKTREE),
        ).rejects.toThrow(/Unexpected hold failure/);
        expect(releasedCount).toBe(2);
      } finally {
        holdSpy.mockRestore();
      }
    } finally {
      modePersistence.setModeOutboxRawReaderForTests(null);
      fenceSpy.mockRestore();
    }
  });

  it('rollbackWorkEntryWithCleanupHolds still removes the published row and purges metadata under local write exclusion when the mode outbox hits EIO', async () => {
    const modePersistence =
      await import('../../panels/layout-mode-persistence');
    const { rollbackWorkEntryWithCleanupHolds } =
      await import('../worktree-data-cleanup');
    const { getWorktreeDataDir } = await import('../paths');
    const metadataDir = getWorktreeDataDir(PROJECT, WORKTREE);
    mkdirSync(metadataDir, { recursive: true });
    writeFileSync(
      join(metadataDir, 'panel-layout-mode.json'),
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    modePersistence.panelLayoutModePersistenceStore.resetForTests({
      preserveDiskOutbox: true,
    });
    modePersistence.setModeOutboxRawReaderForTests(() =>
      Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
    );
    let saveBlockedDuringRowRemoval = false;
    const removeRow = jest.fn(async () => {
      await expect(
        modePersistence.panelLayoutModePersistenceStore.save(
          PROJECT,
          WORKTREE,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
      });
      saveBlockedDuringRowRemoval = true;
    });
    try {
      await rollbackWorkEntryWithCleanupHolds(PROJECT, WORKTREE, removeRow);
      expect(removeRow).toHaveBeenCalledTimes(1);
      expect(saveBlockedDuringRowRemoval).toBe(true);
      expect(existsSync(metadataDir)).toBe(false);

      // When cleanupPersistedWorktreeData rejects after both holds are acquired
      // (e.g. watcher cancellation fails before metadata purge runs), rollback
      // must queue a deferred purge with includePanelLayoutMode before removing
      // the row so any remaining panel-layout-mode.json is swept later.
      modePersistence.setModeOutboxRawReaderForTests(null);
      mockCancelFails = true;
      const lateEntryId = 'wt-rollback-cleanup-reject';
      let purgesBeforeRowRemoval: Awaited<
        ReturnType<typeof pendingWorktreeDataPurges>
      > = [];
      await rollbackWorkEntryWithCleanupHolds(
        PROJECT,
        lateEntryId,
        async () => {
          purgesBeforeRowRemoval = await pendingWorktreeDataPurges();
        },
      );
      expect(purgesBeforeRowRemoval).toContainEqual(
        expect.objectContaining({
          projectId: PROJECT,
          worktreeId: lateEntryId,
          includePanelLayoutMode: true,
        }),
      );

      // When cleanupPersistedWorktreeData resolves with warnings (e.g. the
      // worktree metadata purge task fails inside runCleanupTasks), rollback
      // must also queue a flagged deferred purge before removing the row.
      mockCancelFails = false;
      const { getWorktreeItemStore } = await import('../worktree-item-store');
      const purgeSpy = jest
        .spyOn(getWorktreeItemStore(), 'purge')
        .mockRejectedValueOnce(new Error('EBUSY metadata purge'));
      const warnedEntryId = 'wt-rollback-metadata-warning';
      let purgesOnWarning: Awaited<
        ReturnType<typeof pendingWorktreeDataPurges>
      > = [];
      try {
        await rollbackWorkEntryWithCleanupHolds(
          PROJECT,
          warnedEntryId,
          async () => {
            purgesOnWarning = await pendingWorktreeDataPurges();
          },
        );
      } finally {
        purgeSpy.mockRestore();
      }
      expect(purgesOnWarning).toContainEqual(
        expect.objectContaining({
          projectId: PROJECT,
          worktreeId: warnedEntryId,
          includePanelLayoutMode: true,
        }),
      );
    } finally {
      mockCancelFails = false;
      modePersistence.setModeOutboxRawReaderForTests(null);
    }
  });

  it('archiveWorkEntry and deleteWorkEntry abort cleanly on mode outbox EIO before capturing an archive or draining telemetry', async () => {
    const modePersistence =
      await import('../../panels/layout-mode-persistence');
    const archiveCapture = await import('../archived-container-capture');
    const telemetrySync = await import('../../services/telemetry-sync-service');
    const { archiveWorkEntry } = await import('../work-entry-archive');
    const { deleteWorkEntry } = await import('../work-entry-delete');
    const { readExistingWorkEntriesFileStrict } =
      await import('../cowork-work-entries-file');
    const { getDataDir } = await import('../paths');
    const coworkWs = 'cowork-default';
    const entryId = '33333333-3333-4333-8333-333333333333';
    registerWorkspaceTypes(new Map([[coworkWs, 'cowork']]));
    const wsDir = join(getDataDir(), 'workspaces', coworkWs);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(wsDir, 'work-entries.json'),
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: entryId,
            title: 'Outbox EIO ordering test',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            lastTouchedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    const captureSpy = jest.spyOn(
      archiveCapture,
      'captureWorkEntryArchivedContainer',
    );
    const drainSpy = jest.spyOn(
      telemetrySync.getTelemetrySyncService(),
      'drainWorktreeForDeletion',
    );
    try {
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      modePersistence.setModeOutboxRawReaderForTests(() =>
        Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
      );
      await expect(
        archiveWorkEntry({ workspaceId: coworkWs, entryId }),
      ).rejects.toThrow(/outbox/i);
      expect(captureSpy).not.toHaveBeenCalled();
      expect(drainSpy).not.toHaveBeenCalled();
      expect(
        (await readExistingWorkEntriesFileStrict(coworkWs))?.entries.map(
          (entry) => entry.id,
        ),
      ).toEqual([entryId]);

      await expect(
        deleteWorkEntry({ workspaceId: coworkWs, entryId }),
      ).rejects.toThrow(/outbox/i);
      expect(captureSpy).not.toHaveBeenCalled();
      expect(drainSpy).not.toHaveBeenCalled();
      expect(
        (await readExistingWorkEntriesFileStrict(coworkWs))?.entries.map(
          (entry) => entry.id,
        ),
      ).toEqual([entryId]);

      // When archive capture fails after suspendForCleanup succeeds, the queued
      // creation-time layout mode seed MUST remain intact in memory and on disk
      // so the still-live Work Entry does not lose its Minimal layout mode.
      modePersistence.setModeOutboxRawReaderForTests(null);
      modePersistence.panelLayoutModePersistenceStore.resetForTests();
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          coworkWs,
          entryId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      const outboxFile = join(getDataDir(), 'panel-layout-mode-outbox.json');
      expect(existsSync(outboxFile)).toBe(true);
      let loadErrorDuringSuspend: unknown;
      captureSpy.mockImplementationOnce(async () => {
        // A mode read while archive capture holds the reversible suspension
        // must fail with a retryable unavailable error (not a permanent
        // failed_precondition) so the mounted renderer still recovers if
        // capture aborts and the queued Minimal seed later replays.
        try {
          await modePersistence.panelLayoutModePersistenceStore.load(
            coworkWs,
            entryId,
          );
        } catch (error) {
          loadErrorDuringSuspend = error;
        }
        throw new Error('Archive disk full');
      });
      await expect(
        archiveWorkEntry({ workspaceId: coworkWs, entryId }),
      ).rejects.toThrow(/Archive disk full/);
      expect(loadErrorDuringSuspend).toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
      expect(existsSync(outboxFile)).toBe(true);
      captureSpy.mockRejectedValue(new Error('Archive disk full'));
      await expect(
        deleteWorkEntry({ workspaceId: coworkWs, entryId }),
      ).rejects.toThrow(/Archive disk full/);
      expect(existsSync(outboxFile)).toBe(true);

      // Startup replay with an empty in-memory workspace type cache must still
      // verify a persisted Cowork Work Entry against work-entries.json instead
      // of pruning the durable Minimal seed as absent.
      registerWorkspaceTypes(new Map());
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(coworkWs, entryId),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(existsSync(outboxFile)).toBe(true);

      // A creation-time initialize() arriving while archive capture holds a
      // reversible suspension must still record the pending seed so releasing
      // the suspension after an aborted capture preserves Minimal mode.
      modePersistence.panelLayoutModePersistenceStore.resetForTests();
      let initErrorDuringSuspend: unknown;
      captureSpy.mockImplementationOnce(async () => {
        try {
          await modePersistence.panelLayoutModePersistenceStore.initialize(
            coworkWs,
            entryId,
            'minimal',
          );
        } catch (error) {
          initErrorDuringSuspend = error;
        }
        throw new Error('Archive disk full');
      });
      await expect(
        archiveWorkEntry({ workspaceId: coworkWs, entryId }),
      ).rejects.toThrow(/Archive disk full/);
      expect(initErrorDuringSuspend).toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
      expect(existsSync(outboxFile)).toBe(true);
    } finally {
      mockLatched = false;
      modePersistence.setModeOutboxRawReaderForTests(null);
      modePersistence.panelLayoutModePersistenceStore.resetForTests();
      captureSpy.mockRestore();
      drainSpy.mockRestore();
    }
  });

  it('readExistingWorkEntryIdentityStrict resolves present and absent entries in registries exceeding the cache budget', async () => {
    const { getDataDir } = await import('../paths');
    const coworkWs = 'ws-large-cowork-registry';
    const wsDir = join(getDataDir(), 'workspaces', coworkWs);
    mkdirSync(wsDir, { recursive: true });
    const registryPath = join(wsDir, 'work-entries.json');
    const createdAt = '2026-01-01T00:00:00.000Z';
    const rowCount = 17_000;
    const rows: string[] = [];
    for (let i = 0; i < rowCount; i += 1) {
      rows.push(
        `{"id":"entry-${String(i)}","createdAt":"${createdAt}","title":"t"}`,
      );
    }
    writeFileSync(
      registryPath,
      `{"version":1,"entries":[${rows.join(',')}]}`,
      'utf8',
    );
    const {
      readExistingWorkEntryIdentityStrict,
      __resetWorkEntryFileCachesForTests,
    } = await import('../cowork-work-entries-file');
    __resetWorkEntryFileCachesForTests();

    const [presentResult, absentResult] = await Promise.all([
      readExistingWorkEntryIdentityStrict(
        coworkWs,
        `entry-${String(rowCount - 1)}`,
      ),
      readExistingWorkEntryIdentityStrict(coworkWs, 'entry-not-present'),
    ]);
    expect(presentResult).toEqual({ status: 'present', createdAt });
    expect(absentResult).toEqual({ status: 'absent' });

    // A corrupt row near the tail must still fail closed even past the cache cap.
    rows[rowCount - 1] =
      `{"id":"entry-${String(rowCount - 1)}","createdAt":123,"title":"t"}`;
    writeFileSync(
      registryPath,
      `{"version":1,"entries":[${rows.join(',')}]}`,
      'utf8',
    );
    await expect(
      readExistingWorkEntryIdentityStrict(coworkWs, 'entry-0'),
    ).rejects.toThrow(/Invalid work entries registry/);
  });

  it('delegates panel-layout.json unlink to daemon cleanup during teardown and deferred purge, preserving the file and pending purge when daemon cleanup fails (CAN-9905)', async () => {
    const projectId = 'proj-layout-cleanup';
    const worktreeId = 'wt-layout-cleanup';
    const storageKey = 'legacy-layout-key';
    const wtDir = join(
      root,
      'workspaces',
      projectId,
      'worktree-data',
      storageKey,
    );
    const layoutFile = join(wtDir, 'panel-layout.json');
    const siblingFile = join(wtDir, 'other-state.json');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(layoutFile, '{"version":1}', 'utf8');
    writeFileSync(siblingFile, '{"sibling":true}', 'utf8');

    const cleanupCalls: Array<{
      workspaceId: string;
      worktreeId: string;
      storageKey: string;
    }> = [];
    // Simulate daemon fence publication failure + daemon cleanup unavailable.
    undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
      Promise.reject(new Error('Fence publish failed.')),
    );
    mockPanelLayoutCleanupImpl = (ws, wt, key): Promise<void> => {
      cleanupCalls.push({ workspaceId: ws, worktreeId: wt, storageKey: key });
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Daemon unavailable.',
          retry: { kind: 'same_request' },
        }),
      );
    };
    try {
      await cleanupPersistedWorktreeData(projectId, worktreeId, {
        captured: {
          workspaceId: projectId,
          worktreeId,
          storageKey,
          checkoutName: storageKey,
        },
      });
      // Fence confirmation failed, so teardown suppressed immediate daemon
      // cleanup (zero unlink RPCs sent), removed sibling metadata, preserved
      // panel-layout.json, and queued deferred purge.
      expect(cleanupCalls).toEqual([]);
      expect(existsSync(siblingFile)).toBe(false);
      expect(existsSync(layoutFile)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            projectId,
            worktreeId,
            storageKey,
          }),
        ]),
      );

      // Deferred purge while daemon cleanup still fails keeps both panel-layout.json and queue entry.
      undoConfirmer();
      listWorktrees([LIVE]);
      const sweepEvents: string[] = [];
      recordingConfirmer(sweepEvents);
      await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
        'Some deleted worktree data could not be removed again.',
      );
      expect(cleanupCalls).toEqual([
        { workspaceId: projectId, worktreeId, storageKey },
      ]);
      expect(existsSync(layoutFile)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

      // Once daemon cleanup succeeds under the confirmed dataCleanup hold,
      // the daemon unlinks panel-layout.json and the purge entry is dropped.
      mockPanelLayoutCleanupImpl = (ws, wt, key): Promise<void> => {
        cleanupCalls.push({ workspaceId: ws, worktreeId: wt, storageKey: key });
        rmSync(
          join(
            root,
            'workspaces',
            ws,
            'worktree-data',
            key,
            'panel-layout.json',
          ),
          {
            force: true,
          },
        );
        return Promise.resolve();
      };
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(layoutFile)).toBe(false);
      expect(existsSync(wtDir)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

      // Whole-workspace removal also preserves panel-layout.json when daemon
      // cleanup fails, queues a workspaceDeleted deferred purge, and sweeps it
      // once the workspace is absent from workspaces/index.json.
      const wsId = 'ws-full-delete';
      const wsStorageKey = 'ws-legacy-key';
      const wsDir = join(root, 'workspaces', wsId);
      const wsWtDir = join(wsDir, 'worktree-data', wsStorageKey);
      const wsLayoutFile = join(wsWtDir, 'panel-layout.json');
      const wsSiblingFile = join(wsWtDir, 'sibling.json');
      mkdirSync(wsWtDir, { recursive: true });
      writeFileSync(wsLayoutFile, '{"version":1}', 'utf8');
      writeFileSync(wsSiblingFile, '{"sibling":true}', 'utf8');
      writeFileSync(
        join(root, 'workspaces', 'index.json'),
        JSON.stringify({ version: 1, workspaces: [] }),
        'utf8',
      );
      undoConfirmer();
      undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
        Promise.reject(
          new Error('Fence publish failed during workspace delete.'),
        ),
      );
      const { removeWorkspaceNonW5Children } =
        await import('../w5-workspace-directory-removal');
      await removeWorkspaceNonW5Children(wsId);
      expect(existsSync(wsSiblingFile)).toBe(false);
      expect(existsSync(wsLayoutFile)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            projectId: wsId,
            worktreeId: wsStorageKey,
            storageKey: wsStorageKey,
            includePanelLayout: true,
            workspaceDeleted: true,
          }),
        ]),
      );
      undoConfirmer();
      recordingConfirmer(sweepEvents);
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(wsLayoutFile)).toBe(false);
      expect(existsSync(wsWtDir)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    } finally {
      mockPanelLayoutCleanupImpl = null;
    }
  });

  it('keeps workspace panel-layout holds active through record removal, adopts late holds, avoids queuing on refused commit, and sweeps sentinel registries strictly (CAN-9905)', async () => {
    const wsId = 'ws-hold-continuity';
    const wtId = 'wt-legacy-uuid';
    const wtStorageKey = 'wt-legacy-storage';
    const lateWtId = 'wt-late-arrival';
    const wsDir = join(root, 'workspaces', wsId);
    const wtDir = join(wsDir, 'worktree-data', wtStorageKey);
    const lateDir = join(wsDir, 'worktree-data', lateWtId);
    const wtLayoutFile = join(wtDir, 'panel-layout.json');
    const lateLayoutFile = join(lateDir, 'panel-layout.json');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wsDir, 'worktrees.json'),
      JSON.stringify({
        version: 1,
        worktrees: [{ uuid: wtId, storageKey: wtStorageKey }],
      }),
      'utf8',
    );
    writeFileSync(wtLayoutFile, '{"version":1}', 'utf8');
    writeFileSync(join(wsDir, '.w5-incarnation'), 'incarnation-1', 'utf8');

    const holdEvents: string[] = [];
    undoConfirmer();
    recordingConfirmer(holdEvents);
    mockPanelLayoutCleanupImpl = (ws, wt, key): Promise<void> => {
      holdEvents.push(`cleanup:${ws}/${wt}/${key}`);
      const target = join(
        root,
        'workspaces',
        ws,
        'worktree-data',
        key,
        'panel-layout.json',
      );
      rmSync(target, { force: true });
      return Promise.resolve();
    };
    const {
      acquireWorkspacePanelLayoutCleanupHolds,
      removeWorkspaceNonW5Children,
    } = await import('../w5-workspace-directory-removal');
    const { hasConfirmedWorktreeDataHold } =
      await import('../worktree-data-purge-queue');
    try {
      const holds = await acquireWorkspacePanelLayoutCleanupHolds(wsId, {
        extraTargets: [{ worktreeId: wtId, storageKey: wtStorageKey }],
      });
      try {
        expect(hasConfirmedWorktreeDataHold(wsId, wtId)).toBe(true);
        // Simulate a late worktree-data entry appearing after initial hold enumeration.
        mkdirSync(lateDir, { recursive: true });
        writeFileSync(lateLayoutFile, '{"version":1}', 'utf8');

        await removeWorkspaceNonW5Children(wsId);
        // Both the initial hold AND the late-adopted hold MUST still be held
        // after daemon cleanup succeeds, until workspace record removal commits
        // and the caller releases them.
        expect(hasConfirmedWorktreeDataHold(wsId, wtId)).toBe(true);
        expect(hasConfirmedWorktreeDataHold(wsId, lateWtId)).toBe(true);
        expect(holdEvents.filter((e) => e.startsWith('release:'))).toEqual([]);
        expect(existsSync(wtLayoutFile)).toBe(false);
        expect(existsSync(lateLayoutFile)).toBe(false);
      } finally {
        holds.releaseAll();
      }
      expect(hasConfirmedWorktreeDataHold(wsId, wtId)).toBe(false);
      expect(hasConfirmedWorktreeDataHold(wsId, lateWtId)).toBe(false);
      expect(
        holdEvents.filter((e) => e.startsWith('release dataCleanup')),
      ).toHaveLength(2);

      // Failed daemon cleanup inside a scoped workspace hold does NOT queue
      // before commit; only calling queueFailedForPostCommit() enqueues it.
      const ws2 = 'ws-refused-vs-committed';
      const wt2 = 'wt-2';
      const ws2Dir = join(root, 'workspaces', ws2);
      const wt2Dir = join(ws2Dir, 'worktree-data', wt2);
      const wt2Layout = join(wt2Dir, 'panel-layout.json');
      mkdirSync(wt2Dir, { recursive: true });
      writeFileSync(wt2Layout, '{"version":1}', 'utf8');
      writeFileSync(join(ws2Dir, '.w5-incarnation'), 'incarnation-2', 'utf8');
      mockPanelLayoutCleanupImpl = (): Promise<void> =>
        Promise.reject(new Error('Daemon busy.'));

      const holdsRefused = await acquireWorkspacePanelLayoutCleanupHolds(ws2);
      try {
        await removeWorkspaceNonW5Children(ws2);
        // Refused commit path: do not call queueFailedForPostCommit().
        await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
      } finally {
        holdsRefused.releaseAll();
      }

      // Committed path: queueFailedForPostCommit() enqueues workspaceDeleted,
      // and sweep tidies panel-layout.json + .w5-incarnation + workspace dir.
      const holdsCommitted = await acquireWorkspacePanelLayoutCleanupHolds(ws2);
      try {
        await removeWorkspaceNonW5Children(ws2);
        await holdsCommitted.queueFailedForPostCommit();
      } finally {
        holdsCommitted.releaseAll();
      }
      writeFileSync(
        join(root, 'workspaces', 'index.json'),
        JSON.stringify({ version: 1, workspaces: [] }),
        'utf8',
      );
      mockPanelLayoutCleanupImpl = (ws, _wt, key): Promise<void> => {
        rmSync(
          join(
            root,
            'workspaces',
            ws,
            'worktree-data',
            key,
            'panel-layout.json',
          ),
          { force: true },
        );
        return Promise.resolve();
      };
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(wt2Layout)).toBe(false);
      expect(existsSync(wt2Dir)).toBe(false);
      if (nativeFolderCommit !== null) {
        expect(existsSync(ws2Dir)).toBe(false);
      }
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

      // Sentinel registries (plan-explore / code-review): acquireWorktreePanelLayoutCleanupHold
      // keeps the hold open until release(), preserves panel-layout.json on failure,
      // fails closed when registry.json is corrupt, and sweeps once absent.
      const { PLAN_EXPLORE_CHAT_PROJECT_ID } =
        await import('@canopy/desktop-shared/types');
      const {
        acquireWorktreePanelLayoutCleanupHold,
        removeWorktreeDataDirectoryPreservingPanelLayout,
      } = await import('../worktree-item-store');
      const { getPlanExploreRegistryFilePath, getWorktreeDataRootDir } =
        await import('../paths');
      const planId = 'plan-sentinel-1';
      const sentinelRoot = getWorktreeDataRootDir(PLAN_EXPLORE_CHAT_PROJECT_ID);
      const sentinelDir = join(sentinelRoot, planId);
      const sentinelLayout = join(sentinelDir, 'panel-layout.json');
      const sentinelSibling = join(sentinelDir, 'terminal-state.json');
      mkdirSync(sentinelDir, { recursive: true });
      writeFileSync(sentinelLayout, '{"version":1}', 'utf8');
      writeFileSync(sentinelSibling, '{}', 'utf8');

      mockPanelLayoutCleanupImpl = (): Promise<void> =>
        Promise.reject(new Error('Daemon down.'));
      const sentinelHold = await acquireWorktreePanelLayoutCleanupHold(
        PLAN_EXPLORE_CHAT_PROJECT_ID,
        planId,
        planId,
      );
      try {
        expect(
          hasConfirmedWorktreeDataHold(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
        ).toBe(true);
        await removeWorktreeDataDirectoryPreservingPanelLayout(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
          {
            worktreeDataRootDir: sentinelRoot,
            worktreeDataTargetPath: sentinelDir,
          },
        );
        expect(existsSync(sentinelSibling)).toBe(false);
        expect(existsSync(sentinelLayout)).toBe(true);
        await sentinelHold.queueDeferredPurge();
      } finally {
        sentinelHold.release();
      }
      expect(
        hasConfirmedWorktreeDataHold(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
      ).toBe(false);

      // Missing (ENOENT) and malformed-entry plan-explore registries must fail closed.
      const registryPath = getPlanExploreRegistryFilePath();
      rmSync(registryPath, { force: true });
      mockPanelLayoutCleanupImpl = (_ws, _wt, key): Promise<void> => {
        rmSync(join(sentinelRoot, key, 'panel-layout.json'), { force: true });
        return Promise.resolve();
      };
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

      mkdirSync(dirname(registryPath), { recursive: true });
      writeFileSync(
        registryPath,
        JSON.stringify({ version: 1, targets: { other: { bad: true } } }),
        'utf8',
      );
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

      // Corrupt plan-explore registry.json must fail closed (never sweep).
      writeFileSync(registryPath, '{corrupt-json', 'utf8');
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

      // Valid empty registry proves the target is gone and sweeps cleanly.
      writeFileSync(
        registryPath,
        JSON.stringify({ version: 1, targets: {} }),
        'utf8',
      );
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(false);
      expect(existsSync(sentinelDir)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

      // [M4] Single workspace-wide confirmation failure short-circuits remaining
      // targets without serial retries in acquireWorkspacePanelLayoutCleanupHolds
      // or removeWorkspaceNonW5Children.
      const ws3 = 'ws-budget-short-circuit';
      const ws3Dir = join(root, 'workspaces', ws3);
      for (const id of ['wt-a', 'wt-b', 'wt-c']) {
        const dir = join(ws3Dir, 'worktree-data', id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'panel-layout.json'), '{"version":1}', 'utf8');
      }
      let confirmCalls = 0;
      undoConfirmer();
      undoConfirmer = setWorkspaceTargetHoldConfirmer(() => {
        confirmCalls += 1;
        return Promise.reject(new Error('Daemon stalled'));
      });
      const budgetHolds = await acquireWorkspacePanelLayoutCleanupHolds(ws3);
      try {
        expect(confirmCalls).toBe(1);
        await removeWorkspaceNonW5Children(ws3);
        expect(confirmCalls).toBe(1);
        // Per-entry cleanup inside the same workspace deletion (Cowork) reuses
        // its scope: no entry, listed or late, confirms a hold of its own.
        for (const id of ['wt-a', 'wt-b', 'wt-late'])
          await cleanupPersistedWorktreeData(ws3, id, {
            deferLocalWatcherCancellationCommit: true,
            deferTerminalRecordRetirement: true,
          });
        expect(confirmCalls).toBe(1);
        await budgetHolds.queueFailedForPostCommit();
        const deferred = await pendingWorktreeDataPurges();
        expect(
          deferred
            .filter((entry) => entry.projectId === ws3)
            .map((entry) => [entry.worktreeId, entry.workspaceDeleted === true])
            .sort(),
        ).toEqual([
          ['wt-a', true],
          ['wt-b', true],
          ['wt-c', true],
          ['wt-late', true],
        ]);
      } finally {
        budgetHolds.releaseAll();
      }

      // [M3] Uncertain staged W5 removal retains daemon holds until
      // answerUncertainDirectoryDeletions settles and queues ALL targets.
      const ws4 = 'ws-uncertain-staged';
      const wt4 = 'wt-cleaned-before-staged';
      const ws4Dir = join(root, 'workspaces', ws4);
      const wt4Dir = join(ws4Dir, 'worktree-data', wt4);
      mkdirSync(wt4Dir, { recursive: true });
      writeFileSync(join(wt4Dir, 'panel-layout.json'), '{"version":1}', 'utf8');
      undoConfirmer();
      const uncertainEvents: string[] = [];
      recordingConfirmer(uncertainEvents);
      mockPanelLayoutCleanupImpl = (ws, _wt, key): Promise<void> => {
        rmSync(
          join(
            root,
            'workspaces',
            ws,
            'worktree-data',
            key,
            'panel-layout.json',
          ),
          { force: true },
        );
        return Promise.resolve();
      };
      const { beginDirectoryDeletion, answerUncertainDirectoryDeletions } =
        await import('../directory-effect-admission');
      const dirLease = beginDirectoryDeletion(ws4Dir);
      const uncertainHolds = await acquireWorkspacePanelLayoutCleanupHolds(ws4);
      await removeWorkspaceNonW5Children(ws4);
      await uncertainHolds.queueAllForUncertainCommit();
      uncertainHolds.detachScope();
      dirLease.retainUntilUncertainSettled(uncertainHolds.releaseAll);
      dirLease.settle('uncertain');
      expect(hasConfirmedWorktreeDataHold(ws4, wt4)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            projectId: ws4,
            worktreeId: wt4,
            includePanelLayout: true,
            workspaceDeleted: true,
          }),
        ]),
      );
      answerUncertainDirectoryDeletions(ws4Dir);
      expect(hasConfirmedWorktreeDataHold(ws4, wt4)).toBe(false);

      // [S3] Shared removePersistedWorktreeDataDirectory (used by CLI) preserves
      // daemon-owned panel-layout.json while removing sibling files.
      const { removePersistedWorktreeDataDirectory } =
        await import('@canopy/desktop-shared/node/lib/worktree-data-cleanup');
      const cliWs = 'ws-cli-preserve';
      const cliWt = 'wt-cli-preserve';
      const cliRoot = join(root, 'workspaces', cliWs, 'worktree-data');
      const cliDir = join(cliRoot, cliWt);
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(join(cliDir, 'panel-layout.json'), '{"version":1}', 'utf8');
      writeFileSync(join(cliDir, 'sibling.json'), '{}', 'utf8');
      await removePersistedWorktreeDataDirectory(cliWs, cliWt, {
        worktreeDataRootDir: cliRoot,
        worktreeDataTargetPath: cliDir,
      });
      expect(existsSync(join(cliDir, 'sibling.json'))).toBe(false);
      expect(existsSync(join(cliDir, 'panel-layout.json'))).toBe(true);
    } finally {
      mockPanelLayoutCleanupImpl = null;
    }
  });
});

describe('Plan Explore teardown ownership (CAN-9905)', () => {
  it("keeps the sentinel's layout and reports a warning while the registry can't be read", async () => {
    const { removePlanExploreChat } = await import('../plan-explore-cleanup');
    const { getPlanExploreRegistryFilePath } = await import('../paths');
    const registry = getPlanExploreRegistryFilePath();
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, '{"version":1,"targets":');
    const cleaned: string[] = [];
    recordingConfirmer([]);
    mockPanelLayoutCleanupImpl = (ws, wt): Promise<void> => {
      cleaned.push(`${ws}/${wt}`);
      return Promise.resolve();
    };
    try {
      const warnings = await removePlanExploreChat('plan-1', {
        projectId: PROJECT,
        worktreeId: WORKTREE,
      });
      expect(warnings).toEqual([expect.stringContaining('could not be read')]);
      // Nothing sentinel-keyed was unlinked, and the row-removal step that
      // follows a clean teardown never ran.
      expect(cleaned).toEqual([]);
      expect(readFileSync(registry, 'utf8')).toBe('{"version":1,"targets":');
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    } finally {
      mockPanelLayoutCleanupImpl = null;
    }
  });
});
