import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import {
  IPC_CHANNELS,
  type SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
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
import type * as DaemonChatSessionsRoute from '../../canopy-runtime/daemon-chat-sessions-route';
import type { ChatScopeSplitRoute } from '../../canopy-runtime/daemon-chat-scope-split-route';
import { desktopWorkspaceAttachmentsHost } from '../../canopy-runtime/core-workspace-items-adapter';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { CorePanelLayoutFileSchema } from '@canopy/protocol/canopy-core/core';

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
const mockHeld = new Map<string, number>();
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    open: jest.fn(actual.open),
    rm: jest.fn(actual.rm),
    unlink: jest.fn(actual.unlink),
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
let mockSessionsRouteEnabled = true;
let mockRunningChats: (scope: unknown) => Promise<string[]> = () =>
  Promise.resolve([]);
jest.mock('../../canopy-runtime/daemon-chat-sessions-route', () => {
  const actual = jest.requireActual<typeof DaemonChatSessionsRoute>(
    '../../canopy-runtime/daemon-chat-sessions-route',
  );
  const query = async (
    _operation: string,
    { scope }: { scope: unknown },
  ): Promise<unknown> => ({
    activeChatIds: await mockRunningChats(scope),
    sessions: [],
  });
  return {
    ...actual,
    readDaemonChatActiveSessions: (
      scope: Parameters<typeof actual.readDaemonChatActiveSessions>[0],
    ): ReturnType<typeof actual.readDaemonChatActiveSessions> =>
      actual.readDaemonChatActiveSessions(scope, {
        route: () => (mockSessionsRouteEnabled ? 'daemon' : 'in_process'),
        session: () => Promise.resolve({ query } as never),
      }),
  };
});
let mockLatched = false;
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

import type {
  CoreMutationFencePublishParams,
  CoreMutationFencePublishResult,
} from '@canopy/protocol/canopy-core';
import { runWithCapturedWorktreeKeys } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { panelLayoutModeTargetExists } from '@canopy/core-runtime/node/panels/panel-layout-target-exists';
import { withContainedFile } from '@canopy/core-runtime/node/path-safety';
import { runAsLocalFenceHolder } from '../../app-advisor/local-fence-holder';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import {
  CHAT_SCOPE_WRITES_UNSERVED_REASON,
  createChatScopeRoute,
  type DaemonChatScopeWrite,
} from '../../canopy-runtime/daemon-chat-scope-route';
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
  getWorktreeAttachmentsDir,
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
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import { createDesktopWorkspaceCommitEventHandlers } from '../../canopy-runtime/workspace-commit-event-handlers';
import { createWorkspaceCommitEventBinding } from '../../canopy-runtime/workspace-commit-events';
import { reconcileTrackedWorkspaceWorktrees } from '../github-poller';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import * as worktreeDataPurgeQueue from '../worktree-data-purge-queue';
import { reconcileExternalWorktreeSnapshot } from '../worktree-registry-reconciliation';
import {
  migrateSplitChatsAndPlans,
  partitionSplitWorktreeItems,
  undoSplitChatsAndPlansMigration,
} from '../split-temporary-workspace-items';
import { partitionSplitPreviewItems } from '@canopy/core-runtime/node/workspace/split-temporary-preview';

import {
  acquireSplitLock,
  getSplitLockedWorktrees,
  releaseSplitLock,
  setSplitLockKeyResolver,
} from '../../services/split-lock-service';
import { createMutationFenceRegistry } from '../../../../../core-daemon/src/mutation-fence';

const PROJECT = 'fence-project';
const WORKTREE = 'fence-worktree';

let root: string;
let priorRoot: string | undefined;
let undoConfirmer: () => void = () => undefined;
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

let refuseWipe: Error | undefined;
let scopeOps: string[] = [];
let fences = 0;
const daemonScopeWrite: DaemonChatScopeWrite = (operation, params, attempt) => {
  attempt.markReached();
  attempt.markDispatched();
  const sent = params as { fence?: string; wipe?: boolean };
  switch (operation) {
    case 'core.chat.scope.deletion.begin':
      scopeOps.push(`begin ${sent.fence}`);
      return Promise.resolve({ fenceId: `fence-${(fences += 1)}` } as never);
    case 'core.chat.scope.deletion.complete':
      scopeOps.push(sent.wipe ? 'complete wipe' : 'complete');
      if (sent.wipe && refuseWipe) return Promise.reject(refuseWipe);
      return Promise.resolve({
        outcome: 'applied',
        removedChatIds: [],
      } as never);
    default:
      scopeOps.push(operation);
      return Promise.resolve({} as never);
  }
};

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
    } catch {}
  }
});

beforeEach(() => {
  priorRoot = process.env.CANOPY_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'data-cleanup-hold-'));
  process.env.CANOPY_DATA_DIR = root;
  registerWorkspaceTypes(new Map());
  resetWorkspaceTargetExclusionsForTests();
  mockLatched = false;
  mockSessionsRouteEnabled = true;
  mockRunningChats = (): Promise<string[]> => Promise.resolve([]);
  mockCancelFails = false;
  refuseWipe = undefined;
  listed = undefined;
  setPanelLayoutModeFolderCommitForTests(nativeFolderCommit ?? null);
  scopeOps = [];
  setChatScopeDeletionForTests(
    createChatScopeDeletion({
      route: () =>
        createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'darwin',
          workspaceType: () => 'single-repo',
          registryComplete: () => true,
          hasCodeReviewRow: () => false,
          daemon: daemonScopeWrite,
        }),
      revokeScopeSecrets: () => Promise.resolve(),
    }),
  );
  seed();
});

afterEach(() => {
  setChatScopeDeletionForTests();
  setPanelLayoutModeFolderCommitForTests(null);
  undoConfirmer();
  undoConfirmer = (): void => undefined;
  registerWorkspaceTypes(new Map());
  if (priorRoot === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = priorRoot;
  rmSync(root, { recursive: true, force: true });
});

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
  expect(scopeOps).toEqual([
    'begin service',
    'begin service',
    'begin storage',
    'complete wipe',
    'complete',
    'complete',
  ]);
});

describe('chat scope deletion once chats route to the daemon (CAN-9908)', () => {
  const scope = { projectId: PROJECT, worktreeId: WORKTREE };
  const deletion = (options: {
    served: boolean;
    daemon?: DaemonChatScopeWrite;
    revoked?: string[];
  }): ReturnType<typeof createChatScopeDeletion> =>
    createChatScopeDeletion({
      route: () =>
        createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'darwin',
          workspaceType: () => (options.served ? 'single-repo' : null),
          registryComplete: () => true,
          hasCodeReviewRow: () => false,
          daemon: options.daemon ?? daemonScopeWrite,
        }),
      revokeScopeSecrets: (target) => {
        options.revoked?.push(`${target.projectId}/${target.worktreeId}`);
        return Promise.resolve();
      },
    });
  const renewedWhile =
    (
      held: () => boolean,
      onRenew: (params: unknown) => void,
    ): DaemonChatScopeWrite =>
    (operation, params, attempt) => {
      if (operation !== 'core.chat.scope.flush')
        return daemonScopeWrite(operation, params, attempt);
      attempt.markReached();
      attempt.markDispatched();
      onRenew(params);
      return held()
        ? Promise.resolve({ flushed: true } as never)
        : Promise.reject(
            new CanopyOperationError({
              kind: 'not_found',
              code: 'core.chat.scope.fenceNotFound',
              message: 'No such deletion fence is held.',
              retry: { kind: 'never' },
            }),
          );
    };

  it('keeps a confirmed wipe when ending the service fence fails, and revokes nothing without one', async () => {
    const revoked: string[] = [];
    const failing =
      (fail: 'complete' | 'complete wipe'): DaemonChatScopeWrite =>
      (operation, params, attempt) => {
        const wipe = (params as { wipe?: boolean }).wipe === true;
        if (
          operation === 'core.chat.scope.deletion.complete' &&
          (fail === 'complete wipe') === wipe
        ) {
          attempt.markReached();
          return Promise.reject(new Error(`${fail} failed`));
        }
        return daemonScopeWrite(operation, params, attempt);
      };
    await expect(
      deletion({
        served: true,
        daemon: failing('complete'),
        revoked,
      }).deleteScope(scope),
    ).resolves.toBeUndefined();
    expect(revoked).toEqual([`${PROJECT}/${WORKTREE}`]);
    revoked.length = 0;
    await expect(
      deletion({
        served: true,
        daemon: failing('complete wipe'),
        revoked,
      }).deleteScope(scope),
    ).rejects.toThrow();
    expect(revoked).toEqual([]);
  });

  it('refuses typed, with no daemon call, to delete the chats of a scope no host serves, and runs its cleanup unfenced', async () => {
    const unserved = deletion({ served: false });
    await expect(unserved.deleteScope(scope)).rejects.toMatchObject({
      payload: { details: { reason: CHAT_SCOPE_WRITES_UNSERVED_REASON } },
    });
    await expect(
      unserved.runWithScopeDeletion(scope, () => Promise.resolve('ran')),
    ).resolves.toBe('ran');
    expect(scopeOps).toEqual([]);
  });

  it('removes nothing when core-daemon cannot be reached or an agent process there does not end, and says why', async () => {
    const refusals = [
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background service cannot be reached.',
        retry: { kind: 'same_request' },
      }),
      new CanopyOperationError({
        kind: 'unavailable',
        message:
          'An agent process here was told to stop but is still running: claude (PID 42). Quit it, then try again.',
        details: { reason: 'agent_process_left' },
        retry: { kind: 'same_request' },
      }),
    ];
    for (const refusal of refusals) {
      let removed = false;
      await expect(
        deletion({
          served: true,
          daemon: () => Promise.reject(refusal),
        }).runWithScopeDeletionLifecycle(scope, () => {
          removed = true;
          return Promise.resolve();
        }),
      ).rejects.toThrow(refusal.message);
      expect(removed).toBe(false);
    }
  });

  it("tears down the scope's live daemon turns at a W5 removal's begin, and stops the removal's next destructive step once its fence is lost while the callback is blocked (CAN-9908 fix round 1)", async () => {
    const { destructiveStep } = await import('../w5-destructive-recovery');
    const begins: unknown[] = [];
    let held = true;
    const renewed = renewedWhile(
      () => held,
      () => scopeOps.push('flush in fence'),
    );
    const liveTurnDaemon: DaemonChatScopeWrite = (
      operation,
      params,
      attempt,
    ) => {
      if (operation === 'core.chat.scope.deletion.begin') begins.push(params);
      return renewed(operation, params, attempt);
    };
    const effects: string[] = [];
    await expect(
      deletion({
        served: true,
        daemon: liveTurnDaemon,
      }).runWithScopeDeletionLifecycle(scope, async () => {
        await destructiveStep('sidecar:before-loss', () => {
          effects.push('before');
          return Promise.resolve();
        });
        held = false;
        await destructiveStep('sidecar:after-loss', () => {
          effects.push('after');
          return Promise.resolve();
        });
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.chat.scope.fenceNotFound' },
    });
    expect(begins).toEqual([
      expect.objectContaining({ fence: 'service', teardownLiveTurns: true }),
    ]);
    expect(effects).toEqual(['before']);
    expect(scopeOps).toEqual([
      'begin service',
      'flush in fence',
      'flush in fence',
      'core.chat.scope.deletion.abort',
    ]);
  });

  it('fails the cleanup before removing anything else when the chat wipe is refused typed or its outcome is unknown (CAN-9908 fix round 1)', async () => {
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const tooLargePayload: unknown = expect.objectContaining({
      code: 'core.chat.scope.tooLarge',
    });
    const failures: [Error, unknown][] = [
      [
        new CanopyOperationError({
          kind: 'resource_exhausted',
          code: 'core.chat.scope.tooLarge',
          message: 'The chat scope has too many chats to remove at once.',
          retry: { kind: 'never' },
        }),
        expect.objectContaining({ payload: tooLargePayload }),
      ],
      [new CanopyOutcomeUnknownError(), expect.any(CanopyOutcomeUnknownError)],
    ];
    for (const [failure, expected] of failures) {
      seed();
      scopeOps.length = 0;
      const refusing: DaemonChatScopeWrite = (operation, params, attempt) => {
        if (
          operation === 'core.chat.scope.deletion.complete' &&
          (params as { wipe?: boolean }).wipe === true
        ) {
          attempt.markReached();
          attempt.markDispatched();
          return Promise.reject(failure);
        }
        return daemonScopeWrite(operation, params, attempt);
      };
      setChatScopeDeletionForTests(
        deletion({ served: true, daemon: refusing }),
      );
      await expect(
        cleanupPersistedWorktreeData(PROJECT, WORKTREE),
      ).rejects.toEqual(expected);
      expect(existsSync(plansFile())).toBe(true);
      expect(existsSync(detectedFile())).toBe(true);
      expect(scopeOps[0]).toBe('begin service');
      expect(scopeOps).toContain('core.chat.scope.deletion.abort');
    }
  });

  async function removeInLifecycle(
    daemon: DaemonChatScopeWrite,
    rowPresent: () => boolean,
    steps: () => Promise<void>,
  ): Promise<void> {
    const closeStore = await installRoutedW5GoldenStore();
    const { createDesktopRuntime } =
      await import('../../canopy-runtime/desktop-runtime');
    const { setDesktopCanopyRuntime } =
      await import('../../canopy-runtime/desktop-runtime-access');
    const { withDestructiveLifecycle } =
      await import('../w5-destructive-recovery');
    const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    setDesktopCanopyRuntime(runtime);
    const createdAt = '2026-12-01T00:00:00.000Z';
    try {
      await deletion({ served: true, daemon }).runWithScopeDeletionLifecycle(
        scope,
        () =>
          withDestructiveLifecycle(
            {
              operation: 'worktree-delete',
              workspaceId: PROJECT,
              worktreeId: WORKTREE,
              createdAt,
              capturedKeys: {
                storageKey: 'fence-worktree-legacy-name',
                checkoutName: 'legacy-checkout',
              },
              allowMissingRow: true,
              readCreatedAt: () =>
                Promise.resolve(rowPresent() ? createdAt : null),
            },
            steps,
          ),
      );
    } finally {
      setDesktopCanopyRuntime(null);
      await runtime.shutdown();
      await closeStore();
    }
  }

  it("renews its fence by id at every step after a legacy-keyed worktree's row is gone (CAN-9908 fix round 2)", async () => {
    const { destructiveStep } = await import('../w5-destructive-recovery');
    let rowPresent = true;
    const trace: string[] = [];
    const renewals: unknown[] = [];
    const after = [
      'browser-retirement',
      'watcher-commit',
      'temporary-workspace-cleanup',
    ] as const;
    await removeInLifecycle(
      renewedWhile(
        () => true,
        (params) => {
          trace.push('renew');
          if (!rowPresent) renewals.push(params);
        },
      ),
      () => rowPresent,
      async () => {
        await destructiveStep(
          'canonical-row-removal',
          () => {
            rowPresent = false;
            trace.push('row removed');
            return Promise.resolve();
          },
          true,
        );
        for (const phase of after)
          await destructiveStep(phase, () => {
            trace.push(phase);
            return Promise.resolve();
          });
      },
    );
    expect(trace.filter((entry) => entry !== 'renew')).toEqual([
      'row removed',
      ...after,
    ]);
    for (const phase of after)
      expect(trace[trace.indexOf(phase) - 1]).toBe('renew');
    expect(renewals.length).toBeGreaterThanOrEqual(after.length);
    for (const renewal of renewals)
      expect(renewal).toMatchObject({ scope, fenceId: `fence-${fences}` });
    expect(scopeOps).toEqual(['begin service', 'complete']);
  }, 60_000);

  it("stops a step before its effect when the fence is lost during that step's journal save (CAN-9908 fix round 2)", async () => {
    const { destructiveStep } = await import('../w5-destructive-recovery');
    const { destructiveJournalTransport } =
      await import('../../canopy-runtime/daemon-destructive-journal-client');
    let held = true;
    const trace: string[] = [];
    const write = destructiveJournalTransport.write.bind(
      destructiveJournalTransport,
    );
    const saving = jest
      .spyOn(destructiveJournalTransport, 'write')
      .mockImplementation(async (params) => {
        const saved = await write(params);
        if (
          params.change.kind === 'put' &&
          params.change.bytes.includes('"canonical-row-removal"')
        ) {
          held = false;
          trace.push('step saved');
        }
        return saved;
      });
    try {
      await expect(
        removeInLifecycle(
          renewedWhile(
            () => held,
            () => trace.push(held ? 'renewed' : 'refused'),
          ),
          () => true,
          () =>
            destructiveStep(
              'canonical-row-removal',
              () => {
                trace.push('row removed');
                return Promise.resolve();
              },
              true,
            ),
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.scope.fenceNotFound' },
      });
    } finally {
      saving.mockRestore();
    }
    expect(trace.slice(0, 3)).toEqual(['renewed', 'step saved', 'refused']);
    expect(trace).not.toContain('row removed');
    expect(scopeOps).toEqual([
      'begin service',
      'core.chat.scope.deletion.abort',
    ]);
  }, 60_000);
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
  mkdirSync(join(root, 'worktree-data-purges.json'));
  const warnings = await cleanupPersistedWorktreeData(PROJECT, WORKTREE);
  expect(existsSync(plansFile())).toBe(false);
  expect(existsSync(detectedFile())).toBe(true);
  expect(warnings).toContain(
    "Failed to remove detected plans for this worktree: Couldn't remove these detected plans, and couldn't schedule their removal for later.",
  );
});

it('promises no automatic removal when the detected-plans clear is unavailable and the worktree cannot be queued', async () => {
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
  listWorktrees([LIVE]);
  seed('legacy-key');
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events[0]).toMatch(`hold dataCleanup ${PROJECT}/${WORKTREE}`);
  expect(existsSync(plansFile('legacy-key'))).toBe(false);
  expect(existsSync(detectedFile('legacy-key'))).toBe(false);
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

function listWorktrees(ids: readonly string[]): void {
  listed = ids;
}

it.each([
  {
    pathFlavor: 'win32' as const,
    checkout: 'C:\\Work\\app',
    files: ['c:/work/APP/src/a.ts', 'C:\\Work\\app2\\a.ts'],
    runs: ['c:\\work\\APP\\tools', 'C:\\Work\\app2'],
  },
  {
    pathFlavor: 'posix' as const,
    checkout: '/work/app',
    files: ['/work/app/src/a.ts', '/work/app/../../etc/hosts'],
    runs: ['/work/app/tools', '/Work/app/tools'],
  },
])(
  'moves an open file and a pipeline run with their repository in a split and in its preview: $checkout',
  ({ pathFlavor, checkout, files, runs }) => {
    const input = {
      pathFlavor,
      repoIds: ['repo-1'],
      repoCheckoutPathById: new Map([['repo-1', checkout]]),
      chatTabs: files.map((filePath) => ({
        id: filePath,
        title: filePath,
        kind: 'file' as const,
        filePath,
        createdAt: '2026-12-28T00:00:00.000Z',
        messages: [],
      })),
      archivedChats: [],
      executions: runs.map((cwd) => ({
        id: cwd,
        pipeline_id: 'pipeline-1',
        pipeline_name: 'Pipeline',
        status: 'success' as const,
        status_reasons: [],
        started_at: '2026-12-28T00:00:00.000Z',
        cwd,
      })),
      plans: [],
    };
    const idsOf = (
      items:
        | {
            fileTabs: readonly { id: string }[];
            executions: readonly { id: string }[];
          }
        | undefined,
    ): string[] =>
      [...(items?.fileTabs ?? []), ...(items?.executions ?? [])].map(
        ({ id }) => id,
      );
    const expected = [
      [files[0], runs[0]],
      [files[1], runs[1]],
    ];
    const split = partitionSplitWorktreeItems(input);
    const preview = partitionSplitPreviewItems(input);
    expect({
      split: [idsOf(split.perRepo.get('repo-1')), idsOf(split.root)],
      preview: [idsOf(preview.perRepo.get('repo-1')), idsOf(preview.root)],
    }).toEqual({ split: expected, preview: expected });
  },
);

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
  const { setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const asked: unknown[] = [];
  setChatScopeSplitRouteForTests({
    flush: () => Promise.resolve(),
    split: (params) => {
      asked.push(params);
      return Promise.resolve({
        outcome: 'applied',
        destinations: [],
        removedSourceChatIds: [],
        removedSourceArchiveIds: [],
      });
    },
    undo: () => Promise.reject(new Error('Nothing to undo here.')),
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
    setChatScopeSplitRouteForTests(undefined);
  }
  expect(asked).toEqual([
    {
      source: { projectId: PROJECT, worktreeId: SOURCE },
      targets: [],
      requireIdleSource: true,
    },
  ]);
  expect(write).toHaveBeenCalledWith({
    scope: { projectId: PROJECT, worktreeId: SOURCE },
    write: { kind: 'clear' },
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

  listWorktrees([SOURCE, DESTINATION]);
  const events: string[] = [];
  recordingConfirmer(events);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(readFileSync(plansFile(SOURCE), 'utf8')).toBe(kept);
  await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

  listWorktrees([DESTINATION]);
  await sweepPendingWorktreeDataPurges(listedPage);
  expect(events[0]).toMatch(`hold dataCleanup ${PROJECT}/${SOURCE}`);
  expect(existsSync(plansFile(SOURCE))).toBe(false);
  expect(existsSync(plansFile(DESTINATION))).toBe(true);
  await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
});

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
  const { setChatScopeSplitRouteForTests } =
    await import('../../canopy-runtime/daemon-chat-scope-split-route');
  const asked: unknown[] = [];
  setChatScopeSplitRouteForTests({
    flush: () => Promise.resolve(),
    split: (params) => {
      asked.push(params);
      return Promise.resolve({
        outcome: 'applied',
        destinations: [],
        removedSourceChatIds: [],
        removedSourceArchiveIds: [],
      });
    },
    undo: () => Promise.reject(new Error('Nothing to undo here.')),
  });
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
    expect(asked).toEqual([
      {
        source: { projectId: PROJECT, worktreeId: SOURCE },
        targets: [],
        requireIdleSource: true,
      },
    ]);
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
    setChatScopeSplitRouteForTests(undefined);
  }
});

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

    const attDir = getWorktreeAttachmentsDir(tempWs, wtId);
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, 'a-att.png'), 'a-bytes');
    writeFileSync(join(attDir, 'b-att.png'), 'b-bytes');
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(tempWs, wtId),
      archives: resolveChatArchivesFilePath(tempWs, wtId),
      journal: resolveChatJournalFilePath(tempWs, wtId),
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
    const backend = new ChatStateV2Backend(store, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    });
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

      expect(restoredForB).toEqual({
        chatIds: ['chat-b'],
        archiveIds: ['arch-b'],
      });
      const undoIdx = events.indexOf('undo-target');
      const discardIdx = events.indexOf('discard');
      expect(undoIdx).toBeGreaterThan(-1);
      expect(discardIdx).toBeGreaterThan(undoIdx);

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
    }
  } finally {
    restoreSplitLockKeys();
    await closeStore();
  }
}, 60_000);

describe('a split a paired device asks for just before it is unpaired (CAN-9912)', () => {
  const LOST = 'The paired session no longer authorizes this change.';
  const TEMPORARY = 'ws-temp-split-unpaired';
  const SPLIT_TASK = '22222222-2222-4222-8222-222222222222';
  const cleanups: (() => unknown)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function newRepository(name: string): string {
    const folder = join(root, 'repos', name);
    mkdirSync(folder, { recursive: true });
    const git = (...args: string[]): Buffer =>
      execFileSync('git', args, { cwd: folder, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@canopy.local');
    git('config', 'user.name', 'Canopy Test');
    writeFileSync(join(folder, 'README.md'), `# ${name}\n`);
    git('add', '.');
    git('commit', '-m', 'init');
    return folder;
  }

  async function arrange(): Promise<{
    events: string[];
    works: () => (string | null)[];
    rows: () => Promise<string[]>;
    destinations: () => Promise<SingleRepoSidebarItem[]>;
    onReserved: (step: () => void) => void;
    onFirstMove: (step: () => void) => void;
    split: (assertCanRemove?: () => void) => Promise<unknown>;
    settled: () => Promise<void>;
  }> {
    const { ChatStorageV2 } = await import('../chat-storage-v2');
    const { ChatStateV2Backend } =
      await import('../../services/chat-state-v2-backend');
    const {
      resolveChatArchivesFilePath,
      resolveChatJournalFilePath,
      resolveChatTabsFilePath,
    } = await import('../resolve-worktree');
    const { getWorkspaceWorktreeRepoDir } = await import('../paths');
    const { splitTemporaryWorkspaceWorktree } =
      await import('../split-temporary-workspace');
    const { listWorkspaceItems } = await import('../workspace-service');
    const { readWorkspaceWorktrees } = await import('../workspace-persistence');
    const { setChatScopeSplitRouteForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-split-route');
    const { installSplitLockKeyResolver } =
      await import('../../services/split-lock-keys');
    const ledgerLifecycle = await import('../../ledger/lifecycle');
    const splitRecords = await import('../split-temporary-workspace-records');
    const { settleDetachedWork } =
      await import('@canopy/desktop-shared/node/lib/detached-work');

    const repositories = [newRepository('one'), newRepository('two')];
    for (const [path, body] of [
      [
        getWorkspaceIndexFilePath(),
        {
          version: 1,
          workspaces: [
            {
              id: TEMPORARY,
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
        getWorkspaceConfigPath(TEMPORARY),
        {
          version: 1,
          type: 'multi-repo',
          temporary: true,
          alwaysShow: false,
          repos: [
            { id: 'one', name: 'One', repoPath: repositories[0] },
            { id: 'two', name: 'Two', repoPath: repositories[1] },
          ],
        },
      ],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(body));
    }
    registerWorkspaceTypes(new Map([[TEMPORARY, 'multi-repo']]));
    cleanups.push(installSplitLockKeyResolver());
    cleanups.push(await installRoutedW5GoldenStore({ routeMetadata: true }));
    await restoreWorkspaceWorktrees(TEMPORARY, [
      {
        uuid: SPLIT_TASK,
        displayName: 'feat-split',
        branchName: 'feat-split',
        createdAt: '2026-12-18T00:00:00.000Z',
      },
    ]);
    const files = ['one', 'two'].map((id, index) => {
      const checkout = getWorkspaceWorktreeRepoDir(TEMPORARY, SPLIT_TASK, id);
      mkdirSync(dirname(checkout), { recursive: true });
      execFileSync('git', ['worktree', 'add', '-b', 'feat-split', checkout], {
        cwd: repositories[index],
        stdio: 'pipe',
      });
      const file = join(checkout, 'unsaved.txt');
      writeFileSync(file, `${id} work`);
      return file;
    });
    const chats = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(TEMPORARY, SPLIT_TASK),
      archives: resolveChatArchivesFilePath(TEMPORARY, SPLIT_TASK),
      journal: resolveChatJournalFilePath(TEMPORARY, SPLIT_TASK),
    });
    await chats.migrate(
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
    await new ChatStateV2Backend(chats, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    }).transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-one',
            title: 'Chat one',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'one',
            messages: [],
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'seed-unpaired' },
    );

    const events: string[] = [];
    let reserved = (): void => undefined;
    let firstMove = (): void => undefined;
    const reserve = splitRecords.reserveSplitDestinationRecord;
    const spies = [
      jest
        .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
        .mockResolvedValue('not_needed'),
      jest
        .spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved')
        .mockImplementation(() => undefined),
      jest
        .spyOn(splitRecords, 'reserveSplitDestinationRecord')
        .mockImplementation(async (...args) => {
          const record = await reserve(...args);
          events.push('reserve');
          reserved();
          return record;
        }),
    ];
    cleanups.push(() => {
      for (const spy of spies) spy.mockRestore();
    });
    const sha = 'e'.repeat(64);
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: (params) => {
        events.push('first move');
        firstMove();
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation: {
            kind: 'splitRecovery',
            projectId: TEMPORARY,
            recoveryId: 'rec-unpaired',
          },
          destinations: params.targets.map((target) => ({
            destination: target.destination,
            migratedChatIds: [...(target.chatIds ?? [])],
            migratedArchiveIds: [],
            chatBaselines: (target.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: [],
          })),
          removedSourceChatIds: ['chat-one'],
          removedSourceArchiveIds: [],
        });
      },
      undo: (params) =>
        Promise.resolve({
          outcome: 'applied',
          restoredChatIds: [...(params.restoreChatIds ?? [])],
          restoredArchiveIds: [],
          prunedDestinations: [],
          preservedDestinations: [],
          discardedRecovery: params.mode === 'discard',
        }),
    });
    cleanups.push(() => setChatScopeSplitRouteForTests(undefined));
    cleanups.push(() => settleDetachedWork());

    return {
      events,
      works: () =>
        files.map((file) =>
          existsSync(file) ? readFileSync(file, 'utf8') : null,
        ),
      rows: async () =>
        (await readWorkspaceWorktrees(TEMPORARY)).map(({ uuid }) => uuid),
      destinations: async () =>
        (await listWorkspaceItems({ includeEmptyTemporary: true })).filter(
          (item): item is SingleRepoSidebarItem => item.type === 'single-repo',
        ),
      onReserved: (step) => {
        reserved = step;
      },
      onFirstMove: (step) => {
        firstMove = step;
      },
      split: (assertCanRemove) =>
        splitTemporaryWorkspaceWorktree(
          {
            workspaceId: TEMPORARY,
            worktreeId: SPLIT_TASK,
            selections: { one: 'split', two: 'split' },
            rootAction: 'delete',
          },
          {
            ...(assertCanRemove && { assertCanRemove }),
            consumeDestructiveApproval: () => {
              events.push('spend approval');
            },
          },
        ),
      settled: () => settleDetachedWork(),
    };
  }

  function pairing(): { check: () => void; lose: () => void } {
    let paired = true;
    return {
      check: () => {
        if (!paired) throw new Error(LOST);
      },
      lose: () => {
        paired = false;
      },
    };
  }

  it('is refused before the approval is spent, and nothing changes', async () => {
    const work = await arrange();
    const device = pairing();
    device.lose();

    await expect(work.split(device.check)).rejects.toThrow(LOST);
    expect(work.events).toEqual([]);
    expect(work.works()).toEqual(['one work', 'two work']);
    expect(await work.rows()).toEqual([SPLIT_TASK]);
    expect(await work.destinations()).toEqual([]);
  }, 60_000);

  it('is refused before the first move, and the projects it had made are removed again', async () => {
    const work = await arrange();
    const device = pairing();
    work.onReserved(device.lose);

    await expect(work.split(device.check)).rejects.toThrow(LOST);
    expect(work.events).toEqual(['spend approval', 'reserve', 'reserve']);
    expect(work.works()).toEqual(['one work', 'two work']);
    expect(await work.rows()).toEqual([SPLIT_TASK]);
    expect(await work.destinations()).toEqual([]);
  }, 60_000);

  it('finishes when the device is unpaired after the first move', async () => {
    const work = await arrange();
    const device = pairing();
    work.onFirstMove(device.lose);

    await expect(work.split(device.check)).resolves.toMatchObject({
      success: true,
    });
    expect(() => device.check()).toThrow(LOST);
    await work.settled();
    expect(work.events.at(-1)).toBe('first move');
    const { getWorktreeDir } = await import('../paths');
    const moved = (await work.destinations()).flatMap((project) =>
      project.worktrees.map(({ uuid }) =>
        readFileSync(
          join(getWorktreeDir(project.id, uuid), 'unsaved.txt'),
          'utf8',
        ),
      ),
    );
    expect(moved.sort()).toEqual(['one work', 'two work']);
  }, 60_000);
});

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
    const backend = new ChatStateV2Backend(store, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    });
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
    const backend = new ChatStateV2Backend(store, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    });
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

      undoCalls.length = 0;
      await reconcilePendingDaemonSplitsForStartup([tempWs]);
      expect(undoCalls.filter((call) => call.mode !== 'discard')).toEqual([]);
      if (scenario === 'restart') {
        expect(undoCalls).toEqual([
          { key: `finalize:${key}`, mode: 'discard' },
        ]);
        expect(await items.readPendingDaemonSplitRecord(tempWs, wtId)).toBe(
          undefined,
        );
      } else {
        expect(undoCalls).toEqual([]);
        expect(
          (await items.readPendingDaemonSplitRecord(tempWs, wtId))?.stage,
        ).toBe('committed');
      }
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
  try {
    await runScenario('restart');
    await runScenario('restoration');
  } finally {
    ledgerMoveSpy.mockRestore();
    ledgerNotifySpy.mockRestore();
    restoreSplitLockKeys();
    await closeStore();
  }
}, 90_000);

it('retains destination reservations, created workspace, attachments and plans when daemon split outcome is unknown (CAN-9908 F2 desktop)', async () => {
  const { CanopyClientError } = await import('@canopy/core-client');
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
    const backend = new ChatStateV2Backend(store, {
      enableFormat4: true,
      writerPrincipal: 'daemon',
    });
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
    const seenRequireIdle: unknown[] = [];
    let turnRunning = true;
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
        seenRequireIdle.push(params.requireIdleSource);
        if (turnRunning)
          throw new CanopyClientError({
            kind: 'failed_precondition',
            message: 'A chat of the source worktree is still running.',
            details: {
              reason: 'source_chat_running',
              splitOutcome: 'compensated',
            },
            retry: { kind: 'never' },
          });
        seenKeys.push(params._meta.idempotencyKey);
        seenSplitParams.push({
          source: params.source,
          targets: params.targets,
          hardDeleteChatIds: params.hardDeleteChatIds,
          hardDeleteArchiveIds: params.hardDeleteArchiveIds,
        });
        if (!daemonReachable) {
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
    setChatScopeSplitRouteForTests(route);
    try {
      const { readPendingDaemonSplitRecord } =
        await import('../split-temporary-workspace-items');
      await expect(
        splitTemporaryWorkspaceWorktree({
          workspaceId: tempWs,
          worktreeId: wtId,
          selections: { 'repo-a': 'split' },
          rootAction: 'archive',
        }),
      ).rejects.toThrow('Stop active chats before splitting this project.');
      expect(seenRequireIdle).toEqual([true]);
      expect(await readPendingDaemonSplitRecord(tempWs, wtId)).toBeUndefined();
      expect(
        (await listWorkspaceItems({ includeEmptyTemporary: true })).map(
          ({ id }) => id,
        ),
      ).toEqual([tempWs]);
      expect(existsSync(join(attDir, 'f2-att.png'))).toBe(true);
      expect(
        (await readTrackedPlansFileForIndex(tempWs, wtId)).plans,
      ).toHaveLength(1);
      turnRunning = false;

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

      const { reconcilePendingDaemonSplitsForStartup } =
        await import('../split-temporary-workspace');
      const pendingRecord = await readPendingDaemonSplitRecord(tempWs, wtId);
      expect(pendingRecord).toBeDefined();
      expect(pendingRecord?.idempotencyKey).toBe(originalKey);
      expect(pendingRecord?.reservations).toHaveLength(1);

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
      expect(seenRequireIdle.length).toBeGreaterThan(3);
      expect(seenRequireIdle.every((asked) => asked === true)).toBe(true);
      expect(await readPendingDaemonSplitRecord(tempWs, wtId)).toBeDefined();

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
    }
  } finally {
    restoreSplitLockKeys();
    await closeStore();
  }
}, 60_000);

describe('CAN-9912 row 389: a split that fails with something in its destination', () => {
  type Scope = Parameters<ChatScopeSplitRoute['flush']>[0];
  type Rows = SingleRepoSidebarItem['worktrees'];
  type SplitAnswer = Awaited<ReturnType<ChatScopeSplitRoute['split']>>;
  type UndoAnswer = Awaited<ReturnType<ChatScopeSplitRoute['undo']>>;
  const nothingToUndo = (): Promise<UndoAnswer> =>
    Promise.reject(new Error('Nothing to undo here.'));
  const SOURCE = {
    projectId: 'ws-temp-split-kept',
    worktreeId: '44444444-4444-4444-8444-444444444444',
  };

  async function storeChat(
    { projectId, worktreeId }: Scope,
    id: string,
    attachmentPaths?: string[],
  ): Promise<void> {
    const { ChatStorageV2 } = await import('../chat-storage-v2');
    const { ChatStateV2Backend } =
      await import('../../services/chat-state-v2-backend');
    const {
      resolveChatArchivesFilePath,
      resolveChatJournalFilePath,
      resolveChatTabsFilePath,
    } = await import('../resolve-worktree');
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
    }).transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id,
            title: 'Chat',
            createdAt: '2026-12-23T00:00:00.000Z',
            selectedRepoId: 'repo-0',
            messages: [
              {
                id: `${id}-m1`,
                role: 'user',
                timestamp: 1766016001000,
                blocks: [],
                ...(attachmentPaths && { attachmentPaths }),
              },
            ],
          },
        },
      ],
      { source: 'renderer-command', mutationId: `seed-${id}` },
    );
  }

  async function failSplit(
    split: (
      params: Parameters<ChatScopeSplitRoute['split']>[0],
      attachment: string,
    ) => Promise<SplitAnswer>,
    {
      undo = nothingToUndo,
      repositories = 1,
    }: { undo?: ChatScopeSplitRoute['undo']; repositories?: number } = {},
  ): Promise<{
    readonly error: unknown;
    readonly rows: readonly (Rows | undefined)[];
    readonly failed: readonly string[];
    readonly approvals: number;
    readonly offered: readonly unknown[];
  }> {
    const { getWorkspaceWorktreeRepoDir, getWorktreeAttachmentsDir } =
      await import('../paths');
    const { splitTemporaryWorkspaceWorktree } =
      await import('../split-temporary-workspace');
    const { listWorkspaceItems } = await import('../workspace-service');
    const { setChatScopeSplitRouteForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-split-route');
    const { installSplitLockKeyResolver } =
      await import('../../services/split-lock-keys');

    const { projectId: tempWs, worktreeId: wtId } = SOURCE;
    const repos = Array.from({ length: repositories }, (_, index) => ({
      id: `repo-${index}`,
      name: `Repo ${index}`,
      repoPath: join(root, 'repos', `repo-kept-${index}`),
    }));
    const git = (cwd: string, ...args: string[]): void => {
      execFileSync('git', args, { cwd, stdio: 'pipe' });
    };
    for (const { repoPath } of repos) {
      mkdirSync(repoPath, { recursive: true });
      git(repoPath, 'init', '-b', 'main');
      git(repoPath, 'config', 'user.email', 'test@canopy.local');
      git(repoPath, 'config', 'user.name', 'Canopy Test');
      writeFileSync(join(repoPath, 'README.md'), '# kept\n');
      git(repoPath, 'add', '.');
      git(repoPath, 'commit', '-m', 'init');
    }
    for (const [path, body] of [
      [
        getWorkspaceIndexFilePath(),
        {
          version: 1,
          workspaces: [
            {
              id: tempWs,
              name: 'Temp Kept',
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
          repos,
        },
      ],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(body));
    }
    registerWorkspaceTypes(new Map([[tempWs, 'multi-repo']]));
    const restoreSplitLockKeys = installSplitLockKeyResolver();
    const closeStore = await installRoutedW5GoldenStore({
      routeMetadata: true,
    });
    try {
      await restoreWorkspaceWorktrees(tempWs, [
        {
          uuid: wtId,
          displayName: 'feat-kept',
          branchName: 'feat-kept',
          createdAt: '2026-12-23T00:00:00.000Z',
        },
      ]);
      for (const { id, repoPath } of repos) {
        const checkout = getWorkspaceWorktreeRepoDir(tempWs, wtId, id);
        mkdirSync(dirname(checkout), { recursive: true });
        git(repoPath, 'worktree', 'add', '-b', 'feat-kept', checkout);
      }
      const attachment = join(
        getWorktreeAttachmentsDir(tempWs, wtId),
        'kept.png',
      );
      mkdirSync(dirname(attachment), { recursive: true });
      writeFileSync(attachment, 'bytes');
      await storeChat(SOURCE, 'chat-kept', [attachment]);

      const offered: unknown[] = [];
      setChatScopeSplitRouteForTests({
        flush: () => Promise.resolve(),
        split: (params) => {
          offered.push(...params.targets.map(({ chatIds }) => chatIds));
          return split(params, attachment);
        },
        undo,
      });
      const failed: string[] = [];
      const approval = jest.fn((): Promise<void> => Promise.resolve());
      const error: unknown = await splitTemporaryWorkspaceWorktree(
        {
          workspaceId: tempWs,
          worktreeId: wtId,
          selections: Object.fromEntries(
            repos.map(({ id }) => [id, 'split' as const]),
          ),
          rootAction: 'archive',
        },
        {
          consumeDestructiveApproval: approval,
          onSplitWorktreeFailed: (event) => failed.push(event.worktreeId),
        },
      ).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      const items = await listWorkspaceItems({ includeEmptyTemporary: true });
      return {
        error,
        rows: repos.map(
          ({ repoPath }) =>
            items.find(
              (item): item is SingleRepoSidebarItem =>
                item.type === 'single-repo' && item.repoPath === repoPath,
            )?.worktrees,
        ),
        failed,
        approvals: approval.mock.calls.length,
        offered,
      };
    } finally {
      setChatScopeSplitRouteForTests(undefined);
      restoreSplitLockKeys();
      await closeStore();
    }
  }

  const refusedAfter = (
    meanwhile: (destination: Scope) => Promise<void>,
    reason = 'source_chat_running',
  ): ReturnType<typeof failSplit> =>
    failSplit(async (params): Promise<SplitAnswer> => {
      for (const { destination } of params.targets)
        await meanwhile(destination);
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'The source worktree still has chat work.',
        details: { reason, splitOutcome: 'compensated' },
        retry: { kind: 'never' },
      });
    });
  const REFUSAL = 'Stop active chats before splitting this project.';

  const failAfterChatsMoved = async (): ReturnType<typeof failSplit> => {
    const sha = 'f'.repeat(64);
    const undone: unknown[] = [];
    const result = await failSplit(
      (params, attachment) => {
        rmSync(attachment);
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation: {
            kind: 'splitRecovery',
            projectId: SOURCE.projectId,
            recoveryId: 'rec-kept',
          },
          destinations: params.targets.map((target) => ({
            destination: target.destination,
            migratedChatIds: [...(target.chatIds ?? [])],
            migratedArchiveIds: [],
            chatBaselines: (target.chatIds ?? []).map((chatId) => ({
              chatId,
              tabSha256: sha,
              questionsSha256: sha,
            })),
            archiveBaselines: [],
          })),
          removedSourceChatIds: ['chat-kept'],
          removedSourceArchiveIds: [],
        });
      },
      {
        undo: (params) => {
          const destinations = params.destinations ?? [];
          undone.push(...destinations);
          return Promise.resolve({
            outcome: 'applied',
            restoredChatIds: ['chat-kept'],
            restoredArchiveIds: [],
            prunedDestinations: destinations.map((entry) => ({
              destination: entry.destination,
              removedChatIds: [...entry.migratedChatIds],
              removedArchiveIds: [],
              preserved: false,
            })),
            preservedDestinations: [],
            discardedRecovery: true,
          });
        },
      },
    );
    expect(String(result.error)).toContain('ENOENT');
    expect(undone).toHaveLength(1);
    return result;
  };

  it('refused: keeps the reserved worktree someone started a chat in, marked for recovery', async () => {
    const { error, rows, failed, offered } = await refusedAfter((destination) =>
      storeChat(destination, 'chat-new'),
    );
    expect(offered).toEqual([['chat-kept']]);
    expect(error).toMatchObject({ message: REFUSAL });
    expect(rows[0]).toHaveLength(1);
    expect(rows[0]?.[0]).toMatchObject({ splitRecoveryRequired: true });
    expect(failed).toEqual([rows[0]?.[0]?.uuid]);
  }, 60_000);

  it.each([
    ['a refusal', 'hasUsedSplitDestinationChats'],
    ['a late failure', 'hasSplitWorktreeStoredItems'],
  ] as const)(
    'keeps the worktree main opens a turn in while %s looks at its chats',
    async (what, look) => {
      const { openMainHostedTurn, resetMainHostedTurnsForTests } =
        await import('../../canopy-runtime/daemon-chat-provider-event-route');
      const items = await import('../split-temporary-workspace-items');
      const real = items[look];
      const looks: unknown[] = [];
      const looking = jest
        .spyOn(items, look)
        .mockImplementationOnce(async (projectId, worktreeId) => {
          const holds = await real(projectId, worktreeId);
          looks.push({ worktreeId, holds });
          openMainHostedTurn({
            projectId,
            worktreeId,
            chatId: 'just-opened',
            userMessageId: 'not-saved-yet',
          });
          return holds;
        });
      try {
        const { rows } = await (what === 'a refusal'
          ? refusedAfter(() => Promise.resolve())
          : failAfterChatsMoved());
        expect(rows[0]).toHaveLength(1);
        expect(rows[0]?.[0]).toMatchObject({ splitRecoveryRequired: true });
        expect(looks).toEqual([
          { worktreeId: rows[0]?.[0]?.uuid, holds: false },
        ]);
      } finally {
        looking.mockRestore();
        resetMainHostedTurnsForTests();
      }
    },
    60_000,
  );

  it('keeps only the used worktree when a later one cannot be reserved', async () => {
    const records = await import('../split-temporary-workspace-records');
    const reserve = records.reserveSplitDestinationRecord;
    let used: string | undefined;
    const reserving = jest
      .spyOn(records, 'reserveSplitDestinationRecord')
      .mockImplementationOnce(async (request, commit) => {
        await reserve(request, commit);
        used = request.worktree.uuid;
        await storeChat(
          { projectId: request.workspaceId, worktreeId: used },
          'chat-new',
        );
      })
      .mockRejectedValueOnce(new Error('The list was not written'));
    try {
      const { error, rows, failed, offered } = await failSplit(
        () => Promise.reject(new Error('No chat may move here.')),
        { repositories: 2 },
      );
      expect(reserving).toHaveBeenCalledTimes(2);
      expect(offered).toEqual([]);
      expect(error).toMatchObject({ message: 'The list was not written' });
      expect(rows[0]).toHaveLength(1);
      expect(rows[0]?.[0]).toMatchObject({
        uuid: used,
        splitRecoveryRequired: true,
      });
      expect(rows[1]).toBeUndefined();
      expect(failed).toEqual([used]);
    } finally {
      reserving.mockRestore();
    }
  }, 60_000);

  it('refused: leaves no worktree behind that nobody used, and says why without naming one', async () => {
    const { error, ...left } = await refusedAfter(
      () => Promise.resolve(),
      'source_message_queued',
    );
    expect(left).toEqual({
      rows: [undefined],
      failed: [],
      approvals: 1,
      offered: [['chat-kept']],
    });
    const { inReleaseBuild } = await import('./fixtures/release-build-error');
    const { shown, sent } = inReleaseBuild(
      IPC_CHANNELS.workspaceSplitTemporary,
      error,
    );
    expect(shown).toBe(
      'A chat in this worktree has a queued message. Send or remove it, then try again.',
    );
    for (const kept of [SOURCE.projectId, SOURCE.worktreeId, root])
      expect(sent).not.toContain(kept);
  }, 60_000);

  it.each([
    ['core-daemon runs a turn there', REFUSAL],
    [
      'core-daemon cannot say',
      "Couldn't check whether chats are still running in this worktree. Try again.",
    ],
    [
      'the daemon session route is off',
      "Couldn't check whether chats are still running in this worktree. Try again.",
    ],
    ['main has a turn open there that core-daemon does not list', REFUSAL],
  ])(
    'changes nothing while %s',
    async (what, message) => {
      const { openMainHostedTurn, resetMainHostedTurnsForTests } =
        await import('../../canopy-runtime/daemon-chat-provider-event-route');
      const { readPendingDaemonSplitRecord } =
        await import('../split-temporary-workspace-items');
      const asked: unknown[] = [];
      mockSessionsRouteEnabled = what !== 'the daemon session route is off';
      mockRunningChats = (scope): Promise<string[]> => {
        asked.push(scope);
        return what === 'core-daemon cannot say'
          ? Promise.reject(new Error('The daemon is not answering'))
          : Promise.resolve(
              what === 'core-daemon runs a turn there' ? ['chat-running'] : [],
            );
      };
      if (what === 'main has a turn open there that core-daemon does not list')
        openMainHostedTurn({
          ...SOURCE,
          chatId: 'chat-kept',
          userMessageId: 'not-saved-yet',
        });
      try {
        const { error, ...left } = await failSplit(() =>
          Promise.reject(new Error('No chat may move here.')),
        );
        expect(error).toMatchObject({ message });
        expect(left).toEqual({
          rows: [undefined],
          failed: [],
          approvals: 0,
          offered: [],
        });
        expect(asked).toEqual(
          mockSessionsRouteEnabled
            ? [{ workspaceId: SOURCE.projectId, worktreeId: SOURCE.worktreeId }]
            : [],
        );
        const { getWorkspaceWorktreeRepoDir } = await import('../paths');
        expect(
          existsSync(
            join(
              getWorkspaceWorktreeRepoDir(
                SOURCE.projectId,
                SOURCE.worktreeId,
                'repo-0',
              ),
              'README.md',
            ),
          ),
        ).toBe(true);
        expect(
          await readPendingDaemonSplitRecord(
            SOURCE.projectId,
            SOURCE.worktreeId,
          ),
        ).toBeUndefined();
      } finally {
        resetMainHostedTurnsForTests();
      }
    },
    60_000,
  );
});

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
  setChatScopeSplitRouteForTests(route);
  items.setSplitDirectoryFlushForTests((dirPath) => {
    flushed.push(dirPath);
    return Promise.resolve();
  });
  try {
    rmSync(recoveryDir, { recursive: true, force: true });
    mkdirSync(getWorkspaceDir(PROJECT), { recursive: true });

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

    undoCalls.length = 0;
    const undo2 = await migrate();
    const key2 = splitCalls[1] ?? '';
    expect(existsSync(pendingPath)).toBe(true);
    await undoSplitChatsAndPlansMigration(undo2);
    expect(undoCalls).toEqual([
      { key: `reconcile-undo:${key2}`, mode: undefined },
    ]);
    expect(existsSync(pendingPath)).toBe(false);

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
    await expect(
      items.reconcilePendingDaemonSplitItems(PROJECT, SOURCE),
    ).resolves.toBeDefined();
    expect(splitCalls[splitCalls.length - 1]).toBe('r4-journal-fault');
    expect(undoCalls).toEqual([
      { key: 'reconcile-undo:r4-journal-fault', mode: undefined },
    ]);
    expect(existsSync(destAttachment)).toBe(false);

    expect(flushedAtFirstWrite).toEqual(
      expect.arrayContaining([getWorkspaceDir(PROJECT), recoveryDir]),
    );
  } finally {
    items.setSplitDirectoryFlushForTests(undefined);
    setChatScopeSplitRouteForTests(undefined);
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

async function idle(): Promise<void> {
  for (let tick = 0; tick < 20; tick += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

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

describe('a second app that takes over core-daemon after the first one quit without splits (CAN-9912)', () => {
  const PUBLISH_REVISION = 3;
  const KEY = 'worktree-key';
  type Fence = ReturnType<typeof createMutationFenceRegistry>;
  type Publish = FenceOwnerClient['instruction'];

  function owner(
    fence: Fence,
    leaseId: string,
    reach: (publish: Publish) => Publish = (publish) => publish,
  ): FenceOwnerClient {
    return {
      manifest: {
        schemaRevisions: new Map([
          ['core.mutationFence.publish', PUBLISH_REVISION],
        ]),
      },
      instruction: reach((_name, params) =>
        fence.publish(
          { clientInstanceId: 'electron-main:owner', leaseId },
          params,
        ),
      ),
      openStream: () => Promise.resolve({ close: () => undefined }),
    };
  }

  const undo: (() => void)[] = [];
  afterEach(() => {
    releaseSplitLock('project-1', 'wt-1');
    for (const step of undo.splice(0).reverse()) step();
  });

  async function takeOverBeforeOwnSnapshot(
    reach: (publish: Publish) => Publish,
    connected = true,
  ): Promise<Fence> {
    const fence = createMutationFenceRegistry(() => Promise.resolve(KEY));
    await owner(fence, 'first').instruction('core.mutationFence.publish', {
      kind: 'snapshot',
      epoch: 1,
      fenced: [],
      revision: PUBLISH_REVISION,
    });
    fence.ownerLeaseEnded('first');
    const session: FenceOwnerSession = {
      signal: new AbortController().signal,
      client: owner(fence, 'second', reach),
      lease: { register: () => () => undefined },
    };
    undo.push(
      setSplitLockKeyResolver({
        key: () => Promise.resolve(KEY),
        keySync: () => KEY,
      }),
      connectSplitLockFences(
        createSplitLockFencePublisher({
          ownerPossible: () => true,
          ownerSession: () =>
            connected
              ? Promise.resolve(session)
              : Promise.reject(new Error('No owner connection.')),
          isOwnerUnavailable: () => !connected,
          locks: getSplitLockedWorktrees,
          ackTimeoutMs: 50,
          onReleaseFailed: () => undefined,
        }),
      ),
    );
    return fence;
  }

  it('starts no split until core-daemon holds the worktree for it', async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const fence = await takeOverBeforeOwnSnapshot(
      (publish) =>
        async (name, params): Promise<CoreMutationFencePublishResult> => {
          asked.resolve();
          await answer.promise;
          return await publish(name, params);
        },
    );
    const atStart: string[] = [];
    const starting = acquireSplitLock('project-1', 'wt-1').then(() => {
      atStart.push(fence.splitLockState(KEY));
    });
    await asked.promise;
    expect(fence.splitLockState(KEY)).toBe('clear');
    expect(atStart).toEqual([]);
    answer.resolve();
    await starting;
    expect(atStart).toEqual(['unknown']);
    expect(fence.splitLockInstalled(KEY)).toBe(true);
  });

  it.each<[string, (publish: Publish) => Publish, boolean]>([
    [
      'refuses the lock',
      () => (): Promise<never> => Promise.reject(new Error('Refused.')),
      true,
    ],
    [
      'never answers',
      () => (): Promise<never> => new Promise<never>(() => undefined),
      true,
    ],
    ['has no connection to the app', (publish): Publish => publish, false],
  ])(
    'starts no split when core-daemon %s',
    async (_label, reach, connected) => {
      const fence = await takeOverBeforeOwnSnapshot(reach, connected);
      await expect(acquireSplitLock('project-1', 'wt-1')).rejects.toThrow(
        "Couldn't confirm this worktree is locked, so a Split PR can't start.",
      );
      expect(getSplitLockedWorktrees()).toEqual([]);
      expect(fence.splitLockState(KEY)).toBe('clear');
    },
  );
});

describe('an archive hold the daemon confirms late (CAN-10392)', () => {
  type Answer = 'ack' | 'late' | 'refuse';
  const ACK_TIMEOUT_MS = 100;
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
      "Couldn't archive or delete this worktree because file changes couldn't be paused. Try again.",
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
      /^Couldn't archive or delete this worktree/,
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

  it.each([false, true])(
    'refuses split confirmation without an owner session (owner possible %s)',
    async (possible) => {
      const publisher = createSplitLockFencePublisher({
        ownerPossible: () => possible,
        ownerSession: () => Promise.reject(new Error('No owner')),
        isOwnerUnavailable: () => true,
        locks: () => [],
      });
      await expect(
        publisher.confirmLocked({ workspaceId: 'w', worktreeId: 'a' }),
      ).rejects.toThrow('did not confirm the split lock');
    },
  );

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
    await issueLease?.({}, client);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onFenceReady).not.toHaveBeenCalled();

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
    await issueLease?.({}, client);
    expect(frameHandlers.length).toBe(1);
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
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(callCount).toBe(3);
    expect(onFenceReady).toHaveBeenCalledTimes(1);
    expect(afterSnapshot).toHaveBeenCalledTimes(1);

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
    const lateDir = join(coworkDir, 'worktree-data', deletedEntry);
    const lateModeFile = join(lateDir, 'panel-layout-mode.json');
    mkdirSync(lateDir, { recursive: true });
    writeFileSync(
      lateModeFile,
      JSON.stringify({ version: 1, mode: 'minimal' }),
      'utf8',
    );
    undoConfirmer();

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

  it.each([
    ['panel-layout-mode.json', { includePanelLayoutMode: true }],
    ['panel-layout.json', { includePanelLayout: true }],
  ])(
    'sweeps a deferred Cowork final-entry purge of %s on the first owner snapshot when the workspace type cache is empty',
    async (fileName, flags) => {
      const coworkProject = 'cowork-cold-start-purge';
      const deletedEntry = 'entry-final';
      const coworkDir = join(root, 'workspaces', coworkProject);
      const lateDir = join(coworkDir, 'worktree-data', deletedEntry);
      const lateModeFile = join(lateDir, fileName);
      mockPanelLayoutCleanupImpl = (): Promise<void> =>
      Promise.resolve(rmSync(join(lateDir, 'panel-layout.json'), { force: true })); // prettier-ignore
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
        ...flags,
      });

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
        mockPanelLayoutCleanupImpl = null;
      }
      expect(events[0]).toMatch(
        `hold dataCleanup ${coworkProject}/${deletedEntry}`,
      );
      expect(existsSync(lateModeFile)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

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

    setPanelLayoutModeFolderCommitForTests('unavailable');
    await expect(sweepPendingWorktreeDataPurges(listedPage)).rejects.toThrow(
      'Some deleted worktree data could not be removed again.',
    );
    expect(existsSync(modeFile)).toBe(true);
    await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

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

    await queueWorktreeDataPurge({
      projectId: coworkProject,
      worktreeId: deletedEntry,
    });
    const sweepPromise = sweepPendingWorktreeDataPurges(listedPage);
    await queueWorktreeDataPurge({
      projectId: coworkProject,
      worktreeId: deletedEntry,
      includePanelLayoutMode: true,
    });
    await sweepPromise;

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

  it.each([
    ['confirmed', 'refuses the wipe'],
    ['confirmed', 'never answers it'],
    ['not confirmed', 'never answers it'],
    ['confirmed', 'is never asked'],
  ] as const)(
    'a rollback that keeps the row while its chats stay keeps it, and no purge takes the data of a listed row (fence %s, the background service %s)',
    async (fence, how) => {
      const coworkProject = 'cowork-rollback-kept';
      const entry = 'entry-kept';
      registerWorkspaceTypes(new Map([[coworkProject, 'cowork']]));
      const registry = getWorkspaceWorkEntriesFilePath(coworkProject);
      const list = (...ids: string[]): void =>
        writeFileSync(
          registry,
          JSON.stringify({
            version: 1,
            entries: ids.map((id) => ({
              id,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            })),
          }),
          'utf8',
        );
      const { getWorktreeDataDir } = await import('../paths');
      const mode = join(
        getWorktreeDataDir(coworkProject, entry),
        'panel-layout-mode.json',
      );
      mkdirSync(dirname(mode), { recursive: true });
      writeFileSync(mode, JSON.stringify({ version: 1, mode: 'minimal' }));
      list(entry);
      if (fence === 'confirmed') recordingConfirmer([]);
      else
        undoConfirmer = setWorkspaceTargetHoldConfirmer(() =>
          Promise.reject(new Error('The fence was not confirmed in time.')),
        );
      const rowsRemoved = jest.fn(list);
      const rollback = (): Promise<void> =>
        rollbackWorkEntryWithCleanupHolds(
          coworkProject,
          entry,
          async (removeChats) => {
            if (!removeChats) throw new Error('Expected the chats to go too');
            await removeChats();
            rowsRemoved();
          },
          { removesRowWithChats: true },
        );

      mockCancelFails = how === 'is never asked';
      refuseWipe =
        how === 'never answers it'
          ? new Error('The reply was lost')
          : new CanopyClientError({
              kind: 'failed_precondition',
              message: 'These chats cannot be deleted',
              retry: { kind: 'never' },
            });
      await expect(rollback()).rejects.toThrow(
        {
          'refuses the wipe': 'These chats cannot be deleted',
          'never answers it': 'The outcome is unknown.',
          'is never asked': 'Watcher cancellation failed.',
        }[how],
      );
      expect(rowsRemoved).not.toHaveBeenCalled();
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(
        fence === 'confirmed' ? 0 : 1,
      );
      undoConfirmer();
      recordingConfirmer([]);
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(mode)).toBe(true);

      refuseWipe = undefined;
      mockCancelFails = false;
      await rollback();
      expect(rowsRemoved).toHaveBeenCalledTimes(1);
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(mode)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    },
  );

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
    const scopeRoutes =
      await import('../../canopy-runtime/daemon-chat-scope-route');
    const daemonScopeRoute = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      workspaceType: () => 'cowork',
      registryComplete: () => true,
      hasCodeReviewRow: () => false,
      daemon: daemonScopeWrite,
    });
    const routeSpy = jest
      .spyOn(scopeRoutes, 'createChatScopeRoute')
      .mockReturnValue(daemonScopeRoute);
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

      registerWorkspaceTypes(new Map([[coworkWs, 'cowork']]));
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
      routeSpy.mockRestore();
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
        mkdirSync(lateDir, { recursive: true });
        writeFileSync(lateLayoutFile, '{"version":1}', 'utf8');

        await removeWorkspaceNonW5Children(wsId);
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
        await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
      } finally {
        holdsRefused.releaseAll();
      }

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

      writeFileSync(registryPath, '{corrupt-json', 'utf8');
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(true);
      await expect(pendingWorktreeDataPurges()).resolves.toHaveLength(1);

      writeFileSync(
        registryPath,
        JSON.stringify({ version: 1, targets: {} }),
        'utf8',
      );
      await sweepPendingWorktreeDataPurges(listedPage);
      expect(existsSync(sentinelLayout)).toBe(false);
      expect(existsSync(sentinelDir)).toBe(false);
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);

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
      expect(cleaned).toEqual([]);
      expect(readFileSync(registry, 'utf8')).toBe('{"version":1,"targets":');
      await expect(pendingWorktreeDataPurges()).resolves.toEqual([]);
    } finally {
      mockPanelLayoutCleanupImpl = null;
    }
  });
});

describe('a missing worktree row orders no deletion', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const LIMIT_MS = 15_000;
  const names: Record<string, string> = {
    [A]: 'maple',
    [B]: 'cedar',
    [C]: 'fir',
  };
  const project = (...parts: string[]): string =>
    join(root, 'workspaces', PROJECT, ...parts);
  const checkout = (id: string): string => project('worktrees', names[id]);
  const layout = (id: string): string =>
    project('worktree-data', id, 'panel-layout.json');
  const rows = (...ids: string[]): WorktreeData[] =>
    ids.map((uuid) => ({
      uuid,
      displayName: names[uuid],
      branchName: names[uuid],
      createdAt: '2026-12-18T00:00:00.000Z',
    }));
  const put = (path: string, value: unknown): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const list = (...ids: string[]): void => {
    listWorktrees(ids);
    put(project('worktrees.json'), { version: 2, worktrees: rows(...ids) });
  };
  const newChats = (): ReturnType<typeof createChatStateServiceFixture> =>
    createChatStateServiceFixture({
      canonicalPaths: true,
      daemonStorage: true,
      scopeRoute: createChatScopeRoute({ route: () => 'in_process' }),
    });
  let chats: ReturnType<typeof newChats>;

  beforeEach(async () => {
    for (const id of [A, B, C]) mkdirSync(checkout(id), { recursive: true });
    const item = { id: PROJECT, name: PROJECT, type: 'single-repo', color: 'blue', collapsed: false, order: 0 } as const; // prettier-ignore
    put(getWorkspaceIndexFilePath(), { version: 1, workspaces: [item] });
    put(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type: 'single-repo',
      repoPath: join(root, 'repo'),
      repos: [],
    });
    registerWorkspaceTypes(new Map([[PROJECT, 'single-repo']]));
    recordingConfirmer([]);
    mockPanelLayoutCleanupImpl = (_ws, _wt, key): Promise<void> =>
      Promise.resolve(rmSync(layout(key), { force: true }));
    chats = newChats();
    setChatScopeDeletionForTests(
      Object.assign(chats.service, {
        assertScopeDeletable: (): void => undefined,
      }),
    );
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
      put(layout(id), { version: 1 });
    }
    reconcileTrackedWorkspaceWorktrees(PROJECT, rows(A, B));
  }, LIMIT_MS);
  afterEach(async () => {
    mockPanelLayoutCleanupImpl = null;
    reconcileTrackedWorkspaceWorktrees(PROJECT, []);
    setChatScopeDeletionForTests();
    await chats.dispose();
  });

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
    const queued = jest.spyOn(worktreeDataPurgeQueue, 'queueWorktreeDataPurge');
    await reconcileGitPendingWorktrees();
    expect(queued).not.toHaveBeenCalled();
    queued.mockRestore();
    await sweepPendingWorktreeDataPurges(listedPage);
    await settleDetachedWork();
  };
  async function kept(): Promise<Record<string, string>> {
    const cold = newChats();
    const found: Record<string, string> = {};
    for (const id of [A, B]) {
      const scope = { projectId: PROJECT, worktreeId: id };
      const state = JSON.stringify(await cold.repository.getState(scope));
      found[names[id]] = [
        state.includes(`message-${id}`) && 'chat',
        existsSync(plansFile(id)) && 'plan',
        existsSync(layout(id)) && 'layout',
      ]
        .filter(Boolean)
        .join('+');
    }
    await cold.dispose();
    return found;
  }
  const ALL = 'chat+plan+layout';
  const sweep = (): Promise<void> => sweepPendingWorktreeDataPurges(listedPage);
  const queue = (checkoutName: string, layout: boolean): Promise<void> =>
    queueWorktreeDataPurge({
      projectId: PROJECT,
      worktreeId: B,
      storageKey: B,
      checkoutName,
      ...(layout ? { includePanelLayout: true } : {}),
    });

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
        await queue(B, true);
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
    'still deletes everything when a removal in the app orders it',
    async () => {
      await cleanupPersistedWorktreeData(PROJECT, B);
      expect(await kept()).toEqual({ maple: ALL, cedar: '' });
    },
    LIMIT_MS,
  );

  it(
    'still runs a purge that a removal in the app queued',
    async () => {
      list(A);
      await queue(names[B], false);
      await sweep();
      expect(await kept()).toEqual({ maple: ALL, cedar: 'chat' });
    },
    LIMIT_MS,
  );
});

describe('a start with a pending worktree that has no creation record', () => {
  const ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const LIMIT_MS = 30_000;
  let closeStore: () => Promise<void> = () => Promise.resolve();
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

  interface Case {
    several?: 'no root' | 'one is missing' | 'all there';
    registered?: boolean;
    linked?: boolean;
    note?: boolean;
    folder: 'checkout' | 'files' | 'empty' | 'gone';
    plan?: boolean;
    marked?: boolean;
  }

  async function make(input: Case): Promise<{
    look: () => Promise<Record<string, unknown>>;
    folder: string;
    checkout: string;
    dataFolder: string;
    registrations: () => string[];
  }> {
    const { getWorkspaceWorktreeDir } = await import('../paths');
    const { listWorkspaceItems } = await import('../workspace-service');
    if (input.linked) {
      mkdirSync(join(root, 'real'));
      symlinkSync(join(root, 'real'), join(root, 'linked'), 'junction');
      process.env.CANOPY_DATA_DIR = join(root, 'linked');
    }
    const repo = join(root, 'repos', 'repo-a');
    const type = input.several ? 'multi-repo' : 'single-repo';
    const put = (path: string, value: unknown): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    };
    const rootRepo = join(root, 'repos', 'root-repo');
    const missingRepo = join(root, 'repos', 'repo-b');
    for (const path of [repo, rootRepo, missingRepo]) {
      mkdirSync(path, { recursive: true });
      git(path, 'init', '-b', 'main');
      git(path, 'config', 'user.email', 'test@canopy.local');
      git(path, 'config', 'user.name', 'Canopy Test');
      writeFileSync(join(path, 'tracked.txt'), 'old');
      git(path, 'add', '.');
      git(path, 'commit', '-m', 'init');
    }
    const withRoot =
      input.several === 'one is missing' || input.several === 'all there';
    put(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: PROJECT,
          type,
          name: PROJECT,
          color: 'blue',
          collapsed: false,
          order: 0,
        },
      ],
    });
    put(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type,
      ...(input.several ? {} : { repoPath: repo }),
      ...(withRoot ? { sourceRepoPath: rootRepo } : {}),
      repos: input.several
        ? [
            { id: 'repo-a', name: 'repo-a', repoPath: repo },
            ...(input.several === 'one is missing'
              ? [{ id: 'repo-b', name: 'repo-b', repoPath: missingRepo }]
              : []),
          ]
        : [],
    });
    registerWorkspaceTypes(new Map([[PROJECT, type]]));
    closeStore = await installRoutedW5GoldenStore({ routeMetadata: true });
    await restoreWorkspaceWorktrees(PROJECT, [
      {
        uuid: ID,
        displayName: 'task',
        branchName: 'task',
        createdAt: '2026-10-01T00:00:00.000Z',
        setupPhase: 'git-pending',
        ...(input.marked ? { splitRecoveryRequired: true } : {}),
      },
    ]);
    const folder = getWorkspaceWorktreeDir(PROJECT, ID);
    const checkout = input.several ? join(folder, 'repos', 'repo-a') : folder;
    const dataFolder = join(root, 'workspaces', PROJECT, 'worktree-data', ID);
    if (!input.linked) {
      mkdirSync(dataFolder, { recursive: true });
      writeFileSync(join(dataFolder, 'panel-layout-mode.json'), '{}');
      if (input.note) writeFileSync(join(dataFolder, 'note.md'), 'a note');
    }
    if (input.folder === 'checkout') {
      mkdirSync(dirname(folder), { recursive: true });
      if (withRoot) git(rootRepo, 'worktree', 'add', '-b', 'task', folder);
      mkdirSync(dirname(checkout), { recursive: true });
      git(repo, 'worktree', 'add', '-b', 'task', checkout);
      writeFileSync(join(checkout, 'tracked.txt'), 'changed');
    } else if (input.folder !== 'gone')
      mkdirSync(input.folder === 'empty' ? folder : checkout, {
        recursive: true,
      });
    const away = join(root, 'away');
    if (input.registered) {
      for (const [path, at] of [
        [rootRepo, folder],
        [repo, checkout],
        [missingRepo, join(folder, 'repos', 'repo-b')],
      ] as const) {
        mkdirSync(dirname(at), { recursive: true });
        git(path, 'worktree', 'add', '-b', 'task', at);
        git(path, 'worktree', 'add', '-b', 'away', join(away, basename(path)));
      }
      rmSync(folder, { recursive: true });
      renameSync(away, `${away}-disk`);
    }
    if (input.folder === 'checkout' || input.folder === 'files')
      writeFileSync(join(checkout, 'open-work.txt'), 'open work');
    if (input.plan)
      await createTrackedPlan({
        projectId: PROJECT,
        worktreeId: ID,
        source: 'claude',
        content: '# Kept plan',
      });
    const read = (name: string): string =>
      existsSync(join(checkout, name))
        ? readFileSync(join(checkout, name), 'utf8')
        : 'gone';
    return {
      folder,
      checkout,
      dataFolder,
      registrations: () =>
        [rootRepo, repo, missingRepo].flatMap((path) =>
          git(path, 'worktree', 'list', '--porcelain')
            .split('\n')
            .filter((line) => line.startsWith('worktree '))
            .slice(1)
            .map((line) => basename(dirname(line))),
        ),
      look: async () => ({
        rows: (
          await listWorkspaceItems({ includeEmptyTemporary: true })
        ).flatMap((item) =>
          'worktrees' in item
            ? item.worktrees.map((row) => ({
                marked: row.splitRecoveryRequired === true,
                pending: row.setupPhase === 'git-pending',
                health: row.healthIssue
                  ? {
                      status: row.healthIssue.status,
                      code: row.healthIssue.code,
                      fromSplit: row.healthIssue.gitError !== undefined,
                    }
                  : 'good',
              }))
            : [],
        ),
        folder: existsSync(folder),
        note: existsSync(join(dataFolder, 'note.md')),
        work: read('open-work.txt'),
        tracked: read('tracked.txt'),
        plans: existsSync(plansFile(ID))
          ? (await readTrackedPlansFileForIndex(PROJECT, ID)).plans.map(
              (plan) => plan.content,
            )
          : [],
      }),
    };
  }

  const setups = jest.fn();
  let setupSpies: jest.SpyInstance[] = [];
  beforeEach(async () => {
    root = realpathSync(root);
    process.env.CANOPY_DATA_DIR = root;
    setups.mockClear();
    setupSpies = [
      jest
        .spyOn(
          await import('../project-worktree-runtime'),
          'startProjectWorktreePostCreateSetup',
        )
        .mockImplementation((...args) => {
          setups(...args);
          return Promise.resolve();
        }),
      jest
        .spyOn(
          await import('../workspace-worktree-runtime'),
          'startWorkspaceWorktreePostCreateSetup',
        )
        .mockImplementation((...args) => {
          setups(...args);
          return Promise.resolve();
        }),
    ];
    const { setChatScopeSplitRouteForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-split-route');
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: () => Promise.reject(new Error('No split here.')),
      undo: () => Promise.reject(new Error('No undo here.')),
    });
  });
  afterEach(async () => {
    const { setChatScopeSplitRouteForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-split-route');
    setChatScopeSplitRouteForTests(undefined);
    for (const spy of setupSpies) spy.mockRestore();
    await closeStore();
    closeStore = (): Promise<void> => Promise.resolve();
  });

  const READY = { marked: false, pending: false, health: 'good' };
  const KEPT = {
    marked: true,
    pending: false,
    health: { status: 'broken', code: 'git-error', fromSplit: false },
  };
  const NOTHING = {
    folder: false,
    note: false,
    work: 'gone',
    tracked: 'gone',
    plans: [],
  };
  const WORK = {
    ...NOTHING,
    folder: true,
    work: 'open work',
    tracked: 'changed',
  };

  it(
    'makes a worktree ready with its open work when Git lists the checkout of each repository',
    async () => {
      const { look } = await make({ several: 'all there', folder: 'checkout' });
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ rows: [READY], ...WORK });
      expect(setups).toHaveBeenCalledTimes(1);
    },
    LIMIT_MS,
  );

  it(
    'leaves a worktree unfinished while Git can not be asked, and starts its setup one time when Git answers again',
    async () => {
      const { look } = await make({ folder: 'checkout' });
      const config = join(root, 'repos', 'repo-a', '.git', 'config');
      const before = readFileSync(config, 'utf8');
      writeFileSync(config, '[');
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({
        rows: [{ marked: false, pending: true, health: 'good' }],
        ...WORK,
      });
      expect(setups).not.toHaveBeenCalled();
      writeFileSync(config, before);
      for (let start = 0; start < 2; start += 1) {
        await reconcileGitPendingWorktrees();
        expect(await look()).toEqual({ rows: [READY], ...WORK });
        expect(setups).toHaveBeenCalledTimes(1);
      }
    },
    LIMIT_MS,
  );

  it.each<[string, Case, Record<string, unknown>]>([
    [
      'files that Git does not list',
      { folder: 'files' },
      { ...WORK, tracked: 'gone' },
    ],
    [
      'the checkout of a worktree while the data folder is behind a link',
      { linked: true, folder: 'checkout' },
      WORK,
    ],
    [
      'the checkouts of a project of several repositories without a root repository',
      { several: 'no root', folder: 'checkout' },
      WORK,
    ],
    [
      'the good checkout of a project of several repositories when another one is missing',
      { several: 'one is missing', folder: 'checkout' },
      WORK,
    ],
    [
      'a plan of a worktree that has no folder',
      { folder: 'gone', plan: true },
      { ...NOTHING, plans: ['# Kept plan'] },
    ],
    [
      'a file in the data folder of a worktree that has no folder',
      { folder: 'gone', note: true },
      { ...NOTHING, note: true },
    ],
    ['the row of a worktree that has no folder', { folder: 'gone' }, NOTHING],
    [
      'the row of a worktree with an empty folder',
      { folder: 'empty' },
      { ...NOTHING, folder: true },
    ],
  ])(
    'keeps %s, and shows the worktree for a review',
    async (_, input, expected) => {
      const { look } = await make(input);
      for (let start = 0; start < 3; start += 1) {
        await reconcileGitPendingWorktrees();
        expect(await look()).toEqual({ rows: [KEPT], ...expected });
      }
    },
    LIMIT_MS,
  );

  it(
    'keeps a saved window layout of a worktree that has no folder',
    async () => {
      const { look, dataFolder } = await make({ folder: 'gone' });
      const layout = join(dataFolder, 'panel-layout.json');
      const saved = CorePanelLayoutFileSchema.parse({
        version: 1,
        grid: {
          root: {
            type: 'leaf',
            groupId: 'main',
            panels: [],
            activePanelId: null,
            size: 1,
          },
          orientation: 0,
          width: 800,
          height: 600,
        },
        activeGroupId: 'main',
        mostRecentActiveGroupIds: ['main'],
      });
      writeFileSync(layout, JSON.stringify(saved));
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ rows: [KEPT], ...NOTHING });
      expect(
        CorePanelLayoutFileSchema.parse(
          JSON.parse(readFileSync(layout, 'utf8')),
        ),
      ).toEqual(saved);
      expect(await pendingWorktreeDataPurges()).toEqual([]);
    },
    LIMIT_MS,
  );

  it.each<[string, Case]>([
    ['one repository', { folder: 'empty' }],
    [
      'several repositories with a root repository',
      { several: 'one is missing', folder: 'empty' },
    ],
    [
      'several repositories without a root repository',
      { several: 'no root', folder: 'empty' },
    ],
  ])(
    'keeps a file that is written while the start runs, in a project of %s',
    async (_, input) => {
      const { look, folder } = await make(input);
      const workspaces = await import('../workspace-service');
      const late = join(folder, 'late.txt');
      const write = jest.fn((): void => writeFileSync(late, 'late work'));
      const read = workspaces.listWorkspaceItems;
      const readSpy = jest
        .spyOn(workspaces, 'listWorkspaceItems')
        .mockImplementation(async (options) => {
          const items = await read(options);
          const unfinished = items.some(
            (item) =>
              'worktrees' in item &&
              item.worktrees.some((row) => row.setupPhase === 'git-pending'),
          );
          if (unfinished) write();
          return items;
        });
      await reconcileGitPendingWorktrees().finally(() => readSpy.mockRestore());
      expect(write).toHaveBeenCalled();
      expect(existsSync(late) ? readFileSync(late, 'utf8') : 'gone').toBe(
        'late work',
      );
      expect(await look()).toEqual({ ...NOTHING, folder: true, rows: [KEPT] });
    },
    LIMIT_MS,
  );

  it(
    'control: makes the other worktrees ready when the record of one can not be written',
    async () => {
      const { look, folder } = await make({ folder: 'checkout' });
      const repair = await import('../worktree-repair');
      const repo = join(root, 'repos', 'repo-a');
      const ids = [
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      ];
      for (const id of ids)
        git(repo, 'worktree', 'add', '-b', id, join(dirname(folder), id));
      await restoreWorkspaceWorktrees(
        PROJECT,
        [ids[0], ID, ids[1]].map((uuid) => ({
          uuid,
          displayName: uuid === ID ? 'task' : uuid,
          branchName: uuid === ID ? 'task' : uuid,
          createdAt: '2026-10-01T00:00:00.000Z',
          setupPhase: 'git-pending' as const,
        })),
      );
      const write = repair.reconcileWorktreeRecovery;
      const writeSpy = jest
        .spyOn(repair, 'reconcileWorktreeRecovery')
        .mockImplementation((request) =>
          request.worktreeId === ids[0]
            ? Promise.reject(new Error('The list can not be written.'))
            : write(request),
        );
      await reconcileGitPendingWorktrees().finally(() =>
        writeSpy.mockRestore(),
      );
      const { rows } = await look();
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(
        expect.arrayContaining([
          READY,
          { marked: false, pending: true, health: 'good' },
        ]),
      );
      expect(setups).toHaveBeenCalledTimes(2);
    },
    LIMIT_MS,
  );

  it.each<[string, 'checkout' | 'data', string[]]>([
    [
      'checkout path is a link to a folder with a file',
      'checkout',
      ['theirs.txt'],
    ],
    ['checkout path is a link to an empty folder', 'checkout', []],
    ['data folder is a link to a folder with a file', 'data', ['theirs.txt']],
  ])(
    'control: removes nothing behind a link when the %s, and shows the worktree for a review',
    async (_, linked, names) => {
      const { look, folder, dataFolder } = await make({ folder: 'gone' });
      const link = linked === 'checkout' ? folder : dataFolder;
      const theirs = join(root, 'theirs');
      mkdirSync(theirs);
      for (const name of names) writeFileSync(join(theirs, name), 'theirs');
      rmSync(link, { recursive: true, force: true });
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(theirs, link, 'junction');
      for (let start = 0; start < 2; start += 1) {
        await reconcileGitPendingWorktrees();
        expect({
          rows: (await look()).rows,
          link: lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(),
          names: readdirSync(theirs),
        }).toEqual({ rows: [KEPT], link: true, names });
      }
    },
    LIMIT_MS,
  );

  it(
    'leaves another checkout alone that the checkout path is a link to, and shows the worktree for a review',
    async () => {
      const { look, folder } = await make({ folder: 'gone' });
      const repo = join(root, 'repos', 'repo-a');
      const other = join(dirname(folder), 'other');
      const OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      mkdirSync(dirname(folder), { recursive: true });
      git(repo, 'worktree', 'add', '-b', 'other', other);
      writeFileSync(join(other, 'open-work.txt'), 'theirs');
      await restoreWorkspaceWorktrees(PROJECT, [
        {
          uuid: ID,
          displayName: 'task',
          branchName: 'task',
          createdAt: '2026-10-01T00:00:00.000Z',
          setupPhase: 'git-pending',
        },
        {
          uuid: OTHER,
          displayName: 'other',
          branchName: 'other',
          createdAt: '2026-10-02T00:00:00.000Z',
        },
      ]);
      symlinkSync(other, folder, 'junction');
      const both: unknown = expect.arrayContaining([KEPT, READY]);
      for (let start = 0; start < 2; start += 1) {
        await reconcileGitPendingWorktrees();
        const { rows } = await look();
        expect({
          rows,
          link: lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink(),
          file: existsSync(join(other, 'open-work.txt')),
          registered: git(repo, 'worktree', 'list', '--porcelain').includes(
            'branch refs/heads/other',
          ),
        }).toEqual({
          rows: both,
          link: true,
          file: true,
          registered: true,
        });
      }
      expect(setups).not.toHaveBeenCalled();
    },
    LIMIT_MS,
  );

  it.each<[string, Case, (folder: string) => string]>([
    [
      'the folder of its repositories',
      { several: 'all there', folder: 'checkout' },
      (folder): string => join(folder, 'repos'),
    ],
    ['the folder of all checkouts', { folder: 'checkout' }, dirname],
  ])(
    'shows a worktree for a review when %s is a link to other checkouts, and starts no setup there',
    async (_, input, linked) => {
      const { look, folder, checkout } = await make(input);
      const repo = join(root, 'repos', 'repo-a');
      const link = linked(folder);
      const other = join(root, 'theirs', basename(checkout));
      rmSync(link, { recursive: true });
      git(repo, 'worktree', 'prune');
      git(repo, 'worktree', 'add', '-b', 'other', other);
      writeFileSync(join(other, 'open-work.txt'), 'theirs');
      symlinkSync(dirname(other), link, 'junction');
      await reconcileGitPendingWorktrees();
      expect((await look()).rows).toEqual([KEPT]);
      expect(setups).not.toHaveBeenCalled();
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(other, 'open-work.txt'), 'utf8')).toBe('theirs');
    },
    LIMIT_MS,
  );

  it(
    'keeps the Git registrations of a worktree whose folders are gone',
    async () => {
      const { look, registrations } = await make({
        several: 'one is missing',
        folder: 'gone',
        registered: true,
        linked: true,
      });
      expect(registrations()).toHaveLength(6);
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ rows: [KEPT], ...NOTHING });
      expect(registrations()).toHaveLength(6);
    },
    LIMIT_MS,
  );

  it(
    'names the split for a worktree that a split reserved',
    async () => {
      const { look } = await make({ folder: 'files', marked: true });
      await reconcileGitPendingWorktrees();
      expect(await look()).toMatchObject({
        rows: [{ ...KEPT, health: { ...KEPT.health, fromSplit: true } }],
        work: 'open work',
      });
    },
    LIMIT_MS,
  );

  it(
    'shows a worktree for a review while its folder is away, and a later check makes it ready when the folder is back',
    async () => {
      const { retryWorktreeHealthCheck } = await import('../worktree-health');
      const { look, folder } = await make({ folder: 'checkout' });
      const away = join(root, 'away');
      renameSync(folder, away);
      await reconcileGitPendingWorktrees();
      expect(await look()).toEqual({ rows: [KEPT], ...NOTHING });
      renameSync(away, folder);
      expect(await retryWorktreeHealthCheck(PROJECT, ID)).toMatchObject({
        healthy: true,
      });
      expect(await look()).toEqual({ rows: [READY], ...WORK });
    },
    LIMIT_MS,
  );
});

describe('reading a worktree list while it is being saved (CAN-9912)', () => {
  let root: string;
  let listFile: string;
  const open = jest.mocked(fsPromises.open);
  const actualOpen =
    jest.requireActual<typeof FsPromises>('node:fs/promises').open;
  const list = JSON.stringify({
    version: 1,
    worktrees: [
      {
        id: 'wt-one',
        branchName: 'main',
        createdAt: '2026-12-29T00:00:00.000Z',
      },
    ],
  });

  function afterEachOpen(change: (opened: number) => void): () => number {
    let opened = 0;
    open.mockImplementation(async (...args) => {
      const handle = await actualOpen(...args);
      if (args[0] === listFile) change((opened += 1));
      return handle;
    });
    return () => opened;
  }

  function saveListAgain(content = list): void {
    writeFileSync(`${listFile}.tmp`, content);
    renameSync(`${listFile}.tmp`, listFile);
  }

  const target = (): ReturnType<typeof panelLayoutModeTargetExists> =>
    panelLayoutModeTargetExists({
      dataRoot: root,
      container: 'workspaces',
      workspaceId: 'demo',
      worktreeId: 'wt-one',
    });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'list-save-')));
    mkdirSync(join(root, 'workspaces', 'demo'), { recursive: true });
    listFile = join(root, 'workspaces', 'demo', 'worktrees.json');
    writeFileSync(listFile, list);
  });

  afterEach(() => {
    open.mockImplementation(actualOpen);
    rmSync(root, { recursive: true, force: true });
  });

  it('still finds the worktree when the list is saved during the read', async () => {
    const opened = afterEachOpen((count) => {
      if (count === 1) saveListAgain();
    });

    expect((await target()).state).toBe('present');
    expect(opened()).toBe(2);
  });

  it('reads the list that replaced the one it opened', async () => {
    afterEachOpen((count) => {
      if (count === 1) saveListAgain('newer');
    });

    await expect(
      withContainedFile(root, listFile, (handle) => handle.readFile('utf8')),
    ).resolves.toBe('newer');
  });

  it('stops after five tries and never reads a file that keeps being replaced', async () => {
    const opened = afterEachOpen(() => saveListAgain());
    const read = jest.fn();

    await expect(withContainedFile(root, listFile, read)).rejects.toMatchObject(
      { reason: 'symbolic-link' },
    );
    expect(opened()).toBe(5);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a link that leads outside the folder when it replaces the list', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'list-outside-'));
    try {
      writeFileSync(join(outside, 'secret.json'), list);
      afterEachOpen(() => {
        rmSync(listFile);
        symlinkSync(join(outside, 'secret.json'), listFile);
      });
      const read = jest.fn();

      await expect(withContainedFile(root, listFile, read)).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('files the app itself attaches', () => {
  const importFile = (filename: string): Promise<unknown> =>
    desktopWorkspaceAttachmentsHost.importSource(
      { workspaceId: PROJECT, worktreeId: WORKTREE, scopeClass: 'code' },
      { kind: 'inline', filename, bytes: Buffer.from(filename) },
    );
  const attached = (): string[] => {
    const directory = getWorktreeAttachmentsDir(PROJECT, WORKTREE);
    return existsSync(directory) ? readdirSync(directory) : [];
  };

  it('are refused during an archive and can be attached after it fails', async () => {
    recordingConfirmer([]);
    const before = attached();
    await expect(
      withWorkspaceTargetArchiveDrain(PROJECT, WORKTREE, async () => {
        await expect(importFile('late.txt')).rejects.toThrow(
          'This worktree is being archived. Retry after archiving finishes.',
        );
        expect(attached()).toEqual(before);
        throw new Error('The archive failed.');
      }),
    ).rejects.toThrow('The archive failed.');
    await importFile('late.txt');
    expect(attached()).toContain('late.txt');
  });

  it('are refused while the worktree data is being removed', async () => {
    recordingConfirmer([]);
    const before = attached();
    const release = await holdWorktreeDataForCleanup(PROJECT, WORKTREE);
    await expect(importFile('late.txt')).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', details: { fence: 'held' } },
    });
    expect(attached()).toEqual(before);
    release();
    await importFile('late.txt');
    expect(attached()).toContain('late.txt');
  });
});
