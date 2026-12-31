import type * as GitProvisioningFixture from '../../__tests__/fixtures/git-provisioning';
jest.mock('../../canopy-runtime/daemon-git-provisioning-route', () =>
  jest.requireActual<typeof GitProvisioningFixture>(
    '../../__tests__/fixtures/git-provisioning',
  ),
);
import { randomUUID } from 'node:crypto';
import { selectPrForegroundInDaemon } from '../daemon-pr-foreground';
jest.mock('../daemon-pr-foreground', () => ({
  selectPrForegroundInDaemon: jest.fn(),
}));
import { isArchivedContainerManifest } from '@canopy/desktop-shared/lib/archived-container-contracts';
import { deleteRoutedCliWorktree } from '@canopy/desktop-shared/node/w5-routed-writes/worktree-delete';
import { refuseAbandonedWorktreeCreation } from '@canopy/desktop-shared/node/w5-routed-writes/worktree-create';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { W5_UNREACHABLE_READ_MESSAGE } from '@canopy/core-runtime/node/w5/file-store';
import { toAppError } from '@canopy/protocol/app-errors';
import { FETCH_TIMEOUT_MS } from '@canopy/core-platform/git-write/host';
import {
  startPolling,
  stopPolling,
  stopTracking,
  getForegroundWorktreeKey,
  setForegroundWorktree,
} from '../github-poller';
import { installW5StoreSide } from './fixtures/w5-store-sides';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import type * as WorkerTerminalModule from '../../terminal/worker-terminal';
import type * as RoutedWorkerTerminalModule from '../../terminal/routed-worker-terminal';
import type * as CompiledOwnership from '@canopy/core-runtime/storage/storage-ownership.generated';
import type * as CreationRecoveryInspect from '@canopy/core-runtime/node/worktree/creation-recovery-inspect';
import type * as WorktreeCreateRecovery from '../worktree-create-recovery';

jest.mock('@canopy/core-runtime/storage/storage-ownership.generated', () => {
  const actual = jest.requireActual<typeof CompiledOwnership>(
    '@canopy/core-runtime/storage/storage-ownership.generated',
  );
  return {
    ...actual,
    STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
      row.id === 'preferences'
        ? {
            ...row,
            transitionOwner: 'legacy' as const,
            currentWriters: ['electron_main' as const],
          }
        : row,
    ),
  };
});

jest.mock('../../terminal/worker-terminal', () => {
  const actual = jest.requireActual<typeof WorkerTerminalModule>(
    '../../terminal/worker-terminal',
  );
  const { RoutedWorkerTerminal } = jest.requireActual<
    typeof RoutedWorkerTerminalModule
  >('../../terminal/routed-worker-terminal');
  return {
    ...actual,
    workerTerminal: new RoutedWorkerTerminal(
      actual.createDesktopTerminalEngine({
        host: {
          environment: {
            base: () => ({
              PATH: '/usr/bin:/bin',
              HOME: process.env.TMPDIR ?? '/tmp',
              ENV: '',
            }),
            worktree: () => ({}),
            variable: () => undefined,
          },
          resources: { register: () => ({ unregister: (): void => {} }) },
        },
      }),
    ),
  };
});
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type { W5CommitLogHost } from '@canopy/core-runtime/node/w5/commit-log-host';
import {
  withW5Commit,
  type W5CommitLogFileStore,
} from '../w5-commit-log-file-store';
import { runKeyedW5Operation } from '../w5-keyed-operation';
import { worktreeCreationKeyedRequest } from '@canopy/core-runtime/node/worktree/create-orchestration';
import type { W5KeyedOperationInput } from '@canopy/core-runtime/node/w5/keyed-operation';
import { z } from 'zod';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof IdentityTestHost>(
      '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host',
    )
    .createTsxWorkerThreads(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../code-graph-eager-seed', () => ({
  eagerSeedNewWorktreeCodeGraph: jest.fn(() => Promise.resolve()),
}));

import { isArchivedWorkspaceOperationLockHeld } from '../archived-containers';
import { eagerSeedNewWorktreeCodeGraph } from '../code-graph-eager-seed';
import { executeArchiveIoRequest } from '../../archive/desktop-archive-io-engine';
import {
  captureArchivedContainerGitState,
  setArchivedContainerGitIoExecutorForTests,
} from '../archived-container-git';
import { markWorkspaceTargetRemovalPending } from '../workspace-target-exclusion';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { canonicalizePossiblyMissingPath } from '@canopy/core-runtime/node/git/worktree-registration-removal';
import { registerWorkspaceTypes } from '../workspace-registry';
import { spawnTerminalForRenderer } from '../../services/terminal-service';
import {
  workerTerminal,
  desktopTerminalShells,
} from '../../terminal/worker-terminal';
import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import * as worktreeGit from '../git';
import { readBranchFactsAfterFetch } from '../worktree-create-ports';
import * as workspacePersistence from '../workspace-persistence';
import * as worktreeGitSetup from '../worktree-git-setup';
import * as adhocMultiRepoWorkspaces from '../adhoc-multi-repo-workspaces';
import * as workerGitWorktreeAdapter from '../../canopy-runtime/worker-git-worktree-adapter';
import * as worktreeCreationDecisionPort from '../worktree-creation-decision-port';
import { isWorktreeSetupCancellationRequested } from '../worktree-setup-cancellation';
import { createGitBranch } from '@canopy/core-runtime/node/git';
import path from 'node:path';
import { inspect } from 'node:util';
import { AutomationsService } from '../../automations/service';
import { whenRollbackDisabledLoaded } from '../../automations/schedule-fail-closed-hold';
import { PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type AutomationPipelineTarget,
  type ChatStateSnapshot,
  type WorktreeData,
  type WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import {
  worktreeIdForSavedReference,
  worktreeRowFor,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CoreW5MaintenanceDecisionResultSchema,
  CoreW5MaintenanceDecisionSchema,
  CoreWorktreeCreateResultSchema,
} from '@canopy/protocol/canopy-core/core';
import { W5RecoveryReasonSchema } from '@canopy/protocol/remote-control/shell';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { toCoreLifecycleWireError } from '@canopy/core-runtime/node/workspace/lifecycle-wire-errors';
import { toW5RecordWireError } from '@canopy/core-runtime/node/w5/record-port/authority';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5_COMMIT_LOG_SCHEMA_VERSION } from '@canopy/core-runtime/node/w5/commit-log/schema-version';
import type { W5Diagnosis } from '@canopy/core-runtime/node/w5/maintenance-diagnosis';
import {
  readW5MaintenanceDecisions,
  refuseW5MaintenanceDecisions,
  runW5MaintenanceDecisions,
  type W5MaintenanceDecisionHost,
} from '@canopy/core-runtime/node/w5/maintenance-decisions';
import {
  projectW5WorktreeCreationOutcome,
  W5_STORED_OUTCOME_VERSION,
  W5OutcomeDecodeError,
} from '@canopy/core-runtime/node/w5/stored-outcome-projection';
import {
  getSidebarItemGroupsFilePath,
  getW5DestructiveLifecycleDir,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesFilePath,
  getWorktreeDir,
  getWorktreeDataDir,
  getWorktreeDataRootDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
  setWorktreeRegistryReconciler,
  writeWorkspaceWorktrees,
} from '../workspace-persistence';
import { W5AuthorityUnreachableError } from '../w5-file-store';
import { inspectWorktreeCreationRecovery } from '../worktree-create-recovery';
import { initializeSidebarItemGroups } from '../../services/sidebar-item-groups-service';
import {
  clearCachedGitExecutablePath,
  detectGitExecutableShared,
  setCachedGitExecutablePath,
} from '../git-executable';
import { ANIMAL_NAMES, getWorktreeIdClaimPrefix } from '../animals';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { setDaemonChatWorkSourceForTests } from '../../canopy-runtime/daemon-chat-work';
import * as chatSessions from '../../canopy-runtime/daemon-chat-sessions-route';
import { desktopChatReader } from '../../canopy-runtime/desktop-runtime-identity';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import * as daemonRuntimeClient from '../../canopy-runtime/electron-daemon-runtime-client';
import * as cloudAccountStore from '../canopy-cloud-account-store';
import { importChatSessionInDaemon } from '../daemon-chat-transfer-route';
import {
  createWorktreeFromSelection,
  projectWorktreeCreationRecord,
  replaySavedCreation,
  type WorktreeCreationRecord,
} from '../worktree-creation';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
} from '../worktree-service';
import { validateWorktreeHealth } from '../worktree-health';
import { IdentifierValidationError } from '../validation';
import {
  moveWorktree,
  updateWorktree,
  type WorktreeUpdateRequest,
} from '../worktree-update';
import { registerDaemonWorktreeLifecycleRouteSuite } from './daemon-worktree-lifecycle-route-suite';
import {
  flushPreferencesWrites,
  writePreferencesFile,
} from '../preferences-store';
import type * as FsPromisesModule from 'node:fs/promises';
import type * as GitExecutableModule from '../git-executable';
import type * as PathsModule from '../paths';
import type * as PreferencesStoreModule from '../preferences-store';
import { readSavedGitExecutablePath } from '../saved-git-executable-path';

const TEST_TIMEOUT_MS = 60_000;
const SINGLE = 'single';
const MULTI = 'multi';
const WORKTREE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function uuidMetadataDirs(workspaceId: string): Promise<string[]> {
  const entries = await readdir(getWorktreeDataRootDir(workspaceId)).catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return [];
      throw error;
    },
  );
  return entries.filter((entry) => WORKTREE_UUID_PATTERN.test(entry));
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function registeredWorktrees(repo: string): Promise<string[]> {
  return Promise.all(
    git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) =>
        canonicalizePossiblyMissingPath(line.slice('worktree '.length)),
      ),
  );
}

function createRepository(root: string, name: string): string {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  git(work, ['config', 'user.name', 'Canopy Test']);
  git(work, ['config', 'user.email', 'test@canopy.example']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['config', 'branch.autoSetupMerge', 'true']);
  execFileSync('git', ['checkout', '-q', '-b', 'main'], { cwd: work });
  execFileSync('sh', ['-c', 'echo base > README.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'base']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  git(work, ['branch', 'develop']);
  git(work, ['push', '-q', 'origin', 'develop']);
  return work;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function setDeleteBranchOnArchive(value: boolean): Promise<void> {
  await writePreferencesFile({ deleteBranchOnArchive: value });
  await flushPreferencesWrites();
}

async function persistedRow(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeData> {
  const rows = await readWorkspaceWorktrees(workspaceId);
  const row = rows.find((entry) => entry.uuid === worktreeId);
  if (!row) throw new Error(`No persisted row for ${worktreeId}`);
  return row;
}

async function expectRecordPersisted(
  workspaceId: string,
  record: WorktreeCreationRecord,
): Promise<void> {
  const persisted = await persistedRow(workspaceId, record.worktreeId);
  expect(record.worktreeId).toMatch(WORKTREE_UUID_PATTERN);
  expect(persisted.displayName).toMatch(/^[a-z-]+$/);
  expect(persisted.storageKey).toBeUndefined();
  expect(projectWorktreeCreationRecord(persisted)).toEqual(record);
  const file: unknown = JSON.parse(
    await readFile(getWorkspaceWorktreesFilePath(workspaceId), 'utf8'),
  );
  const row: unknown = expect.objectContaining({
    uuid: record.worktreeId,
    displayName: persisted.displayName,
  });
  const worktrees: unknown = expect.arrayContaining([row]);
  expect(file).toMatchObject({ version: 2, worktrees });
  const present: unknown = expect.anything();
  const rowsWithId: unknown = expect.arrayContaining([
    expect.objectContaining({ id: present }),
  ]);
  const rowsWithStorageKey: unknown = expect.arrayContaining([
    expect.objectContaining({ storageKey: present }),
  ]);
  expect(file).not.toMatchObject({ worktrees: rowsWithId });
  expect(file).not.toMatchObject({ worktrees: rowsWithStorageKey });
  expect(worktreeRowFor(workspaceId, record.worktreeId)?.uuid).toBe(
    record.worktreeId,
  );
}

describe('worktree creation boundary round trips (real git and fs)', () => {
  let root: string;
  let originalDataDir: string | undefined;
  let singleRepo: string;
  let apiRepo: string;
  let webRepo: string;
  let uninstallRowSource: () => void;
  let runtime: ReturnType<typeof createDesktopRuntime>;
  const scheduledSnapshots: { workspaceId: string; worktreeId: string }[] = [];

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    runtime = createDesktopRuntime({
      chatStateReadRoute: {
        route: () => 'daemon',
        daemon: {
          snapshot: ({ scope }, attempt) => {
            attempt.markReached();
            scheduledSnapshots.push(scope);
            return Promise.resolve({
              workspaceId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              revision: 0,
              tabs: { activeTabId: '', items: [] },
              archives: [],
              runtimeByChatId: {},
              queue: [],
            });
          },
          list: jest.fn(),
          transcriptPage: jest.fn(),
          transcriptBlocksPage: jest.fn(),
        },
      },
    });
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-worktree-create-'));
    const repos = path.join(root, 'repos');
    await mkdir(repos, { recursive: true });
    singleRepo = createRepository(repos, 'app');
    apiRepo = createRepository(repos, 'api');
    webRepo = createRepository(repos, 'web');
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await runtime.shutdown();
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  let closeW5Store: (() => Promise<void>) | undefined;
  let routedStore: W5CommitLogFileStore;
  let finalDecisionFailure: 'before' | 'after' | 'retry-after' | undefined;
  let finalDecisionAttempts: number;
  let publicationFailure: { afterDispatch: boolean; error: Error } | undefined;

  beforeEach(async () => {
    originalDataDir = process.env.CANOPY_DATA_DIR;
    const dataDir = await mkdtemp(path.join(root, 'data-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: SINGLE,
          name: 'App',
          type: 'single-repo',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
        {
          id: MULTI,
          name: 'Stack',
          type: 'multi-repo',
          color: 'green',
          collapsed: false,
          order: 1,
        },
      ],
    });
    await writeJson(getWorkspaceConfigPath(SINGLE), {
      version: 1,
      type: 'single-repo',
      repoPath: singleRepo,
    });
    await writeJson(getWorkspaceConfigPath(MULTI), {
      version: 1,
      type: 'multi-repo',
      repos: [
        { id: 'api', name: 'api', repoPath: apiRepo },
        { id: 'web', name: 'web', repoPath: webRepo },
      ],
    });
    finalDecisionFailure = undefined;
    finalDecisionAttempts = 0;
    publicationFailure = undefined;
    const { createChatScopeDeletion, setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const { createChatScopeRoute } =
      await import('../../canopy-runtime/daemon-chat-scope-route');
    const { stubDaemonChatScopeWrite } =
      await import('../../__tests__/helpers/chat-state-service-fixture');
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () =>
          createChatScopeRoute({
            route: () => 'daemon',
            workspaceType: (id) =>
              id === SINGLE
                ? 'single-repo'
                : id === MULTI
                  ? 'multi-repo'
                  : null,
            registryComplete: () => true,
            hasCodeReviewRow: () => false,
            daemon: stubDaemonChatScopeWrite,
          }),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    closeW5Store = await installRoutedW5GoldenStore({
      onStore: (store) => {
        routedStore = store;
      },
      wrapTransport: (transport) => ({
        ...transport,
        commit: async (request): ReturnType<typeof transport.commit> => {
          if (
            request.operation === 'core.worktree.create' &&
            !request.receipt &&
            request.files.length > 0 &&
            publicationFailure
          ) {
            const failure = publicationFailure;
            publicationFailure = undefined;
            if (failure.afterDispatch) await transport.commit(request);
            throw failure.error;
          }
          if (
            request.operation === 'core.worktree.create' &&
            request.receipt &&
            request.files.length === 0
          ) {
            finalDecisionAttempts += 1;
            if (finalDecisionFailure) {
              const failure = finalDecisionFailure;
              finalDecisionFailure =
                failure === 'retry-after' ? 'after' : undefined;
              if (failure === 'after') await transport.commit(request);
              throw new Error(`Lost final decision ${failure} dispatch`);
            }
          }
          return transport.commit(request);
        },
      }),
    });
  });

  afterEach(async () => {
    await closeW5Store?.();
    const { setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    setChatScopeDeletionForTests();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  });

  it(
    'enrolls a newly created worktree in PR polling without a sidebar sync',
    async () => {
      startPolling(() => null);
      stopPolling();
      const { record } = await createWorktreeFromSelection({
        workspaceId: SINGLE,
        workspaceKind: 'single-repo',
        branch: { kind: 'new', branchName: 'feature/poller-enrollment' },
        base: { kind: 'repository-default' },
      });
      try {
        await settleDetachedWork();
        const row = await persistedRow(SINGLE, record.worktreeId);
        const selection = {
          projectId: SINGLE,
          worktreeId: record.worktreeId,
          createdAt: row.createdAt,
          focusedIntervalMs: 60_000,
        };
        const select = jest.mocked(selectPrForegroundInDaemon);
        select.mockResolvedValueOnce(selection);
        await setForegroundWorktree(SINGLE, record.worktreeId);
        expect(select).toHaveBeenCalledWith(SINGLE, record.worktreeId);
        expect(getForegroundWorktreeKey()).toBe(
          `${SINGLE}/${record.worktreeId}`,
        );
        const pending = Promise.withResolvers<typeof selection>();
        select
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce(undefined);
        const previous = setForegroundWorktree(SINGLE, record.worktreeId);
        await setForegroundWorktree(null, null);
        pending.resolve(selection);
        await previous;
        expect(getForegroundWorktreeKey()).toBeNull();

        select.mockResolvedValueOnce({ ...selection, createdAt: 'different' });
        await setForegroundWorktree(SINGLE, record.worktreeId);
        expect(getForegroundWorktreeKey()).toBeNull();
        select.mockRejectedValueOnce(new Error('unavailable'));
        await expect(
          setForegroundWorktree(SINGLE, record.worktreeId),
        ).rejects.toThrow('unavailable');
        expect(getForegroundWorktreeKey()).toBeNull();
      } finally {
        stopTracking(SINGLE, record.worktreeId);
        stopPolling();
        await settleDetachedWork();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'captures the configured archive base and pinned refs while removal is pending',
    async () => {
      const { record } = await createWorktreeFromSelection({
        workspaceId: SINGLE,
        workspaceKind: 'single-repo',
        branch: { kind: 'new', branchName: 'feature/archive-base' },
        base: { kind: 'branch', baseBranch: 'develop' },
      });
      const row = await persistedRow(SINGLE, record.worktreeId);
      const release = markWorkspaceTargetRemovalPending(
        SINGLE,
        record.worktreeId,
      );
      setArchivedContainerGitIoExecutorForTests((request, signal) =>
        executeArchiveIoRequest(
          request,
          signal ?? new AbortController().signal,
          {
            progress: () => {},
            child: { started: () => {}, exited: () => {} },
          },
        ),
      );
      try {
        const captured = await captureArchivedContainerGitState({
          workspaceId: SINGLE,
          containerId: record.worktreeId,
          workspaceType: 'single-repo',
          worktreePath: getWorktreeDir(SINGLE, record.worktreeId),
          persistedWorktree: row,
        });
        expect(
          isArchivedContainerManifest({
            version: 2,
            kind: 'worktree',
            id: row.uuid,
            projectId: SINGLE,
            workspaceType: 'single-repo',
            name: 'Archived worktree',
            createdAt: row.createdAt,
            archivedAt: '2026-11-02T00:00:00.000Z',
            retentionDays: 30,
            expiresAt: '2099-12-01T00:00:00.000Z',
            chatCount: 0,
            archivedChatCount: 0,
            executionCount: 0,
            originalWorktree: row,
            ...captured,
          }),
        ).toBe(true);
        const repository = captured.gitState.repositories[0];
        expect(repository).toMatchObject({
          comparisonBaseBranch: 'develop',
          baseBranchCommit: git(singleRepo, ['rev-parse', 'develop']),
        });
        expect(repository?.snapshotRef).toBeTruthy();
        if (!repository) throw new Error('Missing archive repository');
        expect(
          git(repository.referenceRepoPath, [
            'rev-parse',
            `${repository.snapshotRef}^{commit}`,
          ]),
        ).toBe(repository.worktreeSnapshotCommit);
      } finally {
        release();
        setArchivedContainerGitIoExecutorForTests();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'keeps an absent unowned registration at startup, a quarantined archive and both branches',
    async () => {
      const { rename } = await import('node:fs/promises');
      const { reconcileGitPendingWorktrees } =
        await import('../worktree-boot-recovery');
      await writeWorkspaceWorktrees(SINGLE, []);
      const orphan = getWorktreeDir(SINGLE, 'startup-orphan');
      const held = getWorktreeDir(SINGLE, 'startup-held');
      await mkdir(path.dirname(orphan), { recursive: true });
      git(singleRepo, [
        'worktree',
        'add',
        '-b',
        `orphan-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`,
        orphan,
        'main',
      ]);
      git(singleRepo, [
        'worktree',
        'add',
        '-b',
        `held-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`,
        held,
        'main',
      ]);
      const orphanBranch = git(orphan, ['branch', '--show-current']);
      const heldBranch = git(held, ['branch', '--show-current']);
      const quarantine = path.join(
        path.dirname(held),
        '.startup-held.archive-quarantine',
      );
      await rename(held, quarantine);
      const canonicalOrphan = await canonicalizePossiblyMissingPath(orphan);
      const canonicalHeld = await canonicalizePossiblyMissingPath(held);
      const registeredBefore = await registeredWorktrees(singleRepo);
      expect(registeredBefore).toContain(canonicalOrphan);
      await rm(orphan, { recursive: true });
      const workspaces = await import('../workspace-service');
      const listed = await workspaces.listWorkspaceItems();
      const onlySingle = jest
        .spyOn(workspaces, 'listWorkspaceItems')
        .mockResolvedValue(
          listed
            .filter((entry) => entry.id === SINGLE)
            .map((entry) => ({ ...entry, worktrees: [] })),
        );
      try {
        await reconcileGitPendingWorktrees();
      } finally {
        onlySingle.mockRestore();
      }
      expect(await registeredWorktrees(singleRepo)).toEqual(
        expect.arrayContaining([canonicalOrphan, canonicalHeld]),
      );
      expect(git(singleRepo, ['branch', '--list', orphanBranch])).toContain(
        orphanBranch,
      );
      expect(git(singleRepo, ['branch', '--list', heldBranch])).toContain(
        heldBranch,
      );
      expect(
        await readFile(path.join(quarantine, 'README.md'), 'utf8'),
      ).toContain('base');
    },
    TEST_TIMEOUT_MS,
  );
  it.each([
    ['an excluded child repository', ['api'], 'web'],
    ['a root-only worktree', [], 'api'],
  ] as const)(
    'reports %s checkout through an aliased data root without broadening row ownership',
    async (_case, includedRepoIds, strayRepoId) => {
      const strayRepo = strayRepoId === 'api' ? apiRepo : webRepo;
      const row: WorktreeData = {
        uuid: '7c3e9a51-2b8d-4f60-9e1a-5d4c3b2a1f09',
        displayName: 'scoped',
        branchName: 'scoped',
        createdAt: '2026-01-01T00:00:00.000Z',
        includedRepoIds: [...includedRepoIds],
      };
      const checkout = getWorkspaceWorktreeRepoDir(
        MULTI,
        row.uuid,
        strayRepoId,
      );
      await mkdir(path.dirname(checkout), { recursive: true });
      const dataDir = process.env.CANOPY_DATA_DIR ?? '';
      const branch = `stray-${path.basename(dataDir)}`;
      git(strayRepo, ['worktree', 'add', '-b', branch, checkout, 'main']);
      const before = await registeredWorktrees(strayRepo);
      const config = await readWorkspaceConfig(MULTI);
      const alias = `${dataDir}-alias`;
      await symlink(dataDir, alias, 'junction');
      process.env.CANOPY_DATA_DIR = alias;

      const issues = await inspectWorktreeCreationRecovery(MULTI, config, [
        row,
      ]);

      expect(issues).toMatchObject([
        {
          fixPrompt: null,
          recovery: {
            phase: 'orphan-checkout',
            repositoryPath: strayRepo,
            branchName: branch,
          },
        },
      ]);
      expect(issues).toHaveLength(1);
      const reported = issues[0]?.recovery?.checkoutPath ?? '';
      expect(await canonicalizePossiblyMissingPath(reported)).toBe(
        await canonicalizePossiblyMissingPath(checkout),
      );
      expect(await registeredWorktrees(strayRepo)).toEqual(before);
      expect(existsSync(checkout)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  (process.platform === 'win32' ? it.skip : it).each([
    ['single-repo', SINGLE, undefined],
    ['multi-repo', MULTI, 'api'],
  ] as const)(
    'opens the first terminal in a completed %s checkout (%s, %s) through renderer after deferred creation',
    async (workspaceKind, workspaceId, selectedRepoId) => {
      registerWorkspaceTypes(new Map([[workspaceId, workspaceKind]]));
      const createWorktree = worktreeGit.createWorktree;
      let releaseCheckout: () => void = () => {};
      const checkoutGate = new Promise<void>((resolve) => {
        releaseCheckout = resolve;
      });
      let enteredCheckout: () => void = () => {};
      const checkoutStarted = new Promise<void>((resolve) => {
        enteredCheckout = resolve;
      });
      const gitSpy = jest
        .spyOn(worktreeGit, 'createWorktree')
        .mockImplementation(async (...args) => {
          enteredCheckout();
          await checkoutGate;
          return createWorktree(...args);
        });
      const shellSpy = jest
        .spyOn(desktopTerminalShells, 'profile')
        .mockReturnValue({
          shell: '/bin/sh',
          args: ['-f'],
          shellBasename: 'sh',
        });
      let settle: () => void = () => {};
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      let output = '';
      let exited: (code: number | null) => void = () => {};
      const exit = new Promise<number | null>((resolve) => {
        exited = resolve;
      });
      const unsubscribe = workerTerminal.addEventListener((event) => {
        if (event.type === 'output')
          output += Buffer.from(event.payload.data).toString('utf8');
        if (event.type === 'exit') exited(event.payload.exitCode);
      });
      try {
        const outcome = await createWorktreeFromSelection({
          workspaceId,
          workspaceKind,
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          onGitSetupSettled: settle,
        });
        if (outcome.status !== 'created') throw new Error('Expected a create');
        const { record } = outcome;
        expect(record.setupPhase).toBe('git-pending');
        await checkoutStarted;
        const firstTerminal = spawnTerminalForRenderer({
          projectId: workspaceId,
          selectedRepoId,
          worktreeId: record.worktreeId,
          cols: 80,
          rows: 24,
          terminalProfileId: 'bash',
        });
        let finished = false;
        void firstTerminal.then(
          () => {
            finished = true;
          },
          () => {
            finished = true;
          },
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(finished).toBe(false);
        releaseCheckout();
        const session = await firstTerminal;
        workerTerminal.write(
          session.id,
          "printf '\nCANOPY_CWD='; pwd -P; test -f README.md; exit $?\r",
        );
        const exitCode = await exit;
        const expectedCwd = selectedRepoId
          ? getWorkspaceWorktreeRepoDir(
              workspaceId,
              record.worktreeId,
              selectedRepoId,
            )
          : getWorktreeDir(workspaceId, record.worktreeId);
        expect(output).toContain(`CANOPY_CWD=${realpathSync(expectedCwd)}\r\n`);
        expect(exitCode).toBe(0);
      } finally {
        releaseCheckout();
        await settled;
        workerTerminal.killAll();
        registerWorkspaceTypes(new Map());
        unsubscribe();
        shellSpy.mockRestore();
        gitSpy.mockRestore();
      }
    },
    TEST_TIMEOUT_MS,
  );

  (process.platform === 'win32' ? it.skip : it).each(['x64', 'arm64'])(
    'settles unavailable Git and creates on retry after restoring the same selected path (%s)',
    async (arch) => {
      const originalPlatform = process.platform;
      const originalArch = process.arch;
      const originalPublished = process.env.CANOPY_GIT_EXECUTABLE;
      const originalPath = process.env.PATH;
      const selected = path.join(root, `selected-${arch}`, 'git');
      await mkdir(path.dirname(selected), { recursive: true });
      try {
        Object.defineProperty(process, 'platform', {
          value: 'linux',
          configurable: true,
        });
        Object.defineProperty(process, 'arch', {
          value: arch,
          configurable: true,
        });
        await setCachedGitExecutablePath(selected);
        const unavailable = await detectGitExecutableShared({ force: true });
        expect(unavailable.status).toMatchObject({
          required: true,
          ready: false,
        });
        await expect(
          createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          }),
        ).rejects.toThrow('Selected Git executable cannot be used');
        expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);

        await symlink('/usr/bin/git', selected);
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        });
        const ready = await detectGitExecutableShared();
        expect(ready.status).toMatchObject({ ready: true, path: selected });
        expect(record.setupPhase).toBe('git-ready');
        await expectRecordPersisted(SINGLE, record);
        expect(
          git(getWorktreeDir(SINGLE, record.worktreeId), [
            'branch',
            '--show-current',
          ]),
        ).toBe(record.branchName);
        expect(process.env.PATH).toBe(originalPath);
      } finally {
        await clearCachedGitExecutablePath();
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
        Object.defineProperty(process, 'arch', {
          value: originalArch,
          configurable: true,
        });
        if (originalPublished === undefined)
          delete process.env.CANOPY_GIT_EXECUTABLE;
        else process.env.CANOPY_GIT_EXECUTABLE = originalPublished;
      }
    },
    TEST_TIMEOUT_MS,
  );

  describe.each([
    ['single-repo', SINGLE],
    ['multi-repo', MULTI],
  ] as const)(
    'failed scheduled start in a %s workspace',
    (kind, workspaceId) => {
      let restoreSessions: () => void;
      beforeEach(() => {
        registerWorkspaceTypes(new Map([[workspaceId, kind]]));
        scheduledSnapshots.length = 0;
        const sessions = jest
          .spyOn(chatSessions, 'readDaemonChatActiveSessions')
          .mockResolvedValue({ activeChatIds: [], sessions: [] });
        restoreSessions = (): void => sessions.mockRestore();
        setDaemonChatWorkSourceForTests({
          queuedChats: () => Promise.resolve([]),
          runningWork: () =>
            Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
          waitingRetries: () => Promise.resolve([]),
          savedHookChats: () => Promise.resolve([]),
        });
      });
      afterEach(() => {
        registerWorkspaceTypes(new Map());
        restoreSessions();
        setDaemonChatWorkSourceForTests();
      });

      it.each([
        'a personal chat',
        'a file edit',
        'a file saved after admission',
        'an ignored file',
        'a commit on the new branch',
        'a detached HEAD commit',
        'an unknown starting commit',
        'an unreadable chat scope',
        'an unrecoverable chat scope',
        'a running terminal',
        'no changes',
      ] as const)(
        'rolls back only an untouched worktree after setup fails with %s',
        async (activity) => {
          const service = new AutomationsService();
          service.configure({
            getMainWindow: () => null,
            ensureAppAdvisorWindow: () =>
              Promise.resolve({ open: false, focused: false }),
            sendAppAdvisorWindowCommand: () => {},
          });
          let id = '';
          let checkout = '';
          let notes = '';
          let commit = '';
          let restoreExclude: (() => Promise<void>) | undefined;
          jest
            .mocked(eagerSeedNewWorktreeCodeGraph)
            .mockImplementationOnce(async ({ worktreeId }) => {
              id = worktreeId;
              checkout = getWorktreeDir(workspaceId, id);
              const repo =
                kind === 'single-repo'
                  ? checkout
                  : getWorkspaceWorktreeRepoDir(workspaceId, id, 'web');
              notes = path.join(
                repo,
                activity === 'an ignored file' ? '.env' : 'notes.txt',
              );
              if (activity === 'an ignored file') {
                const exclude = git(repo, [
                  'rev-parse',
                  '--path-format=absolute',
                  '--git-path',
                  'info/exclude',
                ]);
                const original = existsSync(exclude)
                  ? await readFile(exclude, 'utf8')
                  : undefined;
                restoreExclude = (): Promise<void> =>
                  original === undefined
                    ? rm(exclude, { force: true })
                    : writeFile(exclude, original);
                await mkdir(path.dirname(exclude), { recursive: true });
                await writeFile(exclude, (original ?? '') + '\n.env\n');
              }
              if (activity === 'a file edit' || activity === 'an ignored file')
                await writeFile(notes, 'keep this');
              if (
                activity === 'a commit on the new branch' ||
                activity === 'a detached HEAD commit'
              ) {
                if (activity === 'a detached HEAD commit')
                  git(repo, ['checkout', '-q', '--detach']);
                await writeFile(notes, 'keep this');
                git(repo, ['add', '-f', 'notes.txt']);
                git(repo, ['commit', '-qm', 'Personal work']);
                commit = git(repo, ['rev-parse', 'HEAD']);
              }
              if (activity === 'an ignored file' || commit)
                expect(
                  git(repo, [
                    'status',
                    '--porcelain',
                    '--untracked-files=normal',
                  ]),
                ).toBe('');
              throw new Error('Setup failed after checkout');
            });
          const add = workerGitWorktreeAdapter.addCreatedWorktree;
          const missingCommit =
            activity === 'an unknown starting commit'
              ? jest
                  .spyOn(workerGitWorktreeAdapter, 'addCreatedWorktree')
                  .mockImplementationOnce(async (...args) => {
                    const { branch, created } = await add(...args);
                    return { branch, created };
                  })
              : undefined;
          const admission = await import('../failed-automation-worktree');
          const admit = admission.assertUntouchedAutomationWorktree;
          const checked = jest.spyOn(
            admission,
            'assertUntouchedAutomationWorktree',
          );
          if (activity === 'a file saved after admission')
            checked.mockImplementationOnce(async (...args) => {
              const result = await admit(...args);
              await writeFile(notes, 'keep this');
              return result;
            });
          const terminals = jest
            .spyOn(workerTerminal, 'runningWorktrees')
            .mockImplementation(() =>
              activity === 'a running terminal'
                ? [{ projectId: workspaceId, worktreeId: id }]
                : [],
            );
          let readUnderLock = false;
          const read = jest.spyOn(runtime, 'queryChatStateForLegacyIpc');
          if (activity !== 'no changes')
            read.mockImplementation(({ scope: target }) => {
              const scope = {
                projectId: target.workspaceId,
                worktreeId: target.worktreeId,
              };
              readUnderLock =
                scope.projectId === workspaceId &&
                scope.worktreeId === id &&
                isArchivedWorkspaceOperationLockHeld(workspaceId);
              if (activity === 'an unreadable chat scope')
                return Promise.reject(new Error('Chat read failed'));
              const personal =
                activity === 'a personal chat' && scope.worktreeId === id;
              const legacyResult: ChatStateSnapshot = {
                schemaVersion: 1,
                ...scope,
                revision: personal ? 1 : 0,
                ...(activity === 'an unrecoverable chat scope'
                  ? { recoveryError: 'The chat journal is damaged.' }
                  : {}),
                tabsFile: {
                  version: 1,
                  activeTabId: personal ? 'mine' : '',
                  tabs: personal
                    ? [
                        {
                          id: 'mine',
                          title: 'Notes',
                          createdAt: new Date().toISOString(),
                          messages: [
                            {
                              id: 'question',
                              role: 'user',
                              timestamp: 1,
                              blocks: [{ type: 'text', text: 'Keep my work' }],
                            },
                          ],
                        },
                      ]
                    : [],
                },
                archives: [],
                runtimeByChatId: {},
                queue: [],
              };
              return Promise.resolve({
                legacyResult,
                canonicalResult: {
                  workspaceId: scope.projectId,
                  worktreeId: scope.worktreeId,
                  revision: legacyResult.revision,
                  tabs: { activeTabId: '', items: [] },
                  archives: [],
                  runtimeByChatId: {},
                  queue: [],
                },
              });
            });
          try {
            await expect(
              service['createReadyWorktree']({
                type: 'worktree_prompt',
                workspaceId,
                prompt: 'Never sent',
              }),
            ).rejects.toThrow('Setup failed after checkout');
            expect(id).not.toBe('');
            const rows = await readWorkspaceWorktrees(workspaceId);
            if (activity === 'no changes') {
              expect(scheduledSnapshots).toContainEqual({
                workspaceId,
                worktreeId: id,
              });
              expect(read).toHaveBeenCalledWith(
                { scope: { workspaceId, worktreeId: id } },
                expect.anything(),
              );
              expect(rows).toEqual([]);
              await expect(lstat(checkout)).rejects.toMatchObject({
                code: 'ENOENT',
              });
            } else {
              expect(rows.map((row) => row.uuid)).toEqual([id]);
              expect((await lstat(checkout)).isDirectory()).toBe(true);
              if (
                activity === 'a file edit' ||
                activity === 'a file saved after admission' ||
                activity === 'an ignored file' ||
                commit
              )
                expect(await readFile(notes, 'utf8')).toBe('keep this');
              if (commit)
                expect(git(path.dirname(notes), ['rev-parse', 'HEAD'])).toBe(
                  commit,
                );
              if (activity === 'a file saved after admission') {
                if (kind === 'multi-repo')
                  expect(
                    git(getWorkspaceWorktreeRepoDir(workspaceId, id, 'api'), [
                      'rev-parse',
                      '--is-inside-work-tree',
                    ]),
                  ).toBe('true');
                const { assertNoDestructiveRecovery } =
                  await import('../w5-destructive-recovery');
                await assertNoDestructiveRecovery(workspaceId, id);
              }
            }
            if (activity === 'a personal chat')
              expect(readUnderLock).toBe(true);
          } finally {
            missingCommit?.mockRestore();
            checked.mockRestore();
            read.mockRestore();
            terminals.mockRestore();
            await restoreExclude?.();
          }
        },
        TEST_TIMEOUT_MS,
      );
    },
  );

  describe('CAN-9907 a worktree main made for a session import that fails', () => {
    const ACCOUNT = 'account-1';
    const FAILED = 'The chat could not be saved.';
    let restore: (() => void)[];
    let use: (worktreeId: string) => Promise<void>;
    const daemonSignal = new AbortController().signal;
    const client = {
      signal: daemonSignal,
      instruction: async (
        _name: string,
        params: { worktreeId?: string },
      ): Promise<never> => {
        if (params.worktreeId === undefined)
          throw new CanopyClientError({
            kind: 'capability_unavailable',
            code: 'core.chat.transfer.failed',
            message: 'The desktop app must create the worktree.',
            details: { reason: 'desktop-destination-required', warnings: [] },
            retry: { kind: 'never' },
          });
        await use(params.worktreeId);
        throw new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.chat.transfer.failed',
          message: FAILED,
          retry: { kind: 'never' },
        });
      },
    };

    beforeEach(() => {
      registerWorkspaceTypes(new Map([[MULTI, 'multi-repo']]));
      const domainRoute = daemonRuntimeClient.getDaemonDomainRoute;
      const accountRoute: unknown = {
        admissionIdentity: () => Promise.resolve(ACCOUNT),
        admissionRefused: () => false,
      };
      const spies: jest.SpyInstance[] = [
        jest
          .spyOn(chatSessions, 'readDaemonChatActiveSessions')
          .mockResolvedValue({ activeChatIds: [], sessions: [] }),
        jest
          .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
          .mockImplementation((id) =>
            id === daemonRuntimeClient.DAEMON_DOMAIN_IDS.cloudAccount
              ? accountRoute
              : domainRoute(id),
          ),
        jest
          .spyOn(cloudAccountStore, 'peekCanopyCloudAccountId')
          .mockReturnValue(ACCOUNT),
        jest
          .spyOn(cloudAccountStore, 'peekCanopyCloudAccount')
          .mockReturnValue({
            account: { id: ACCOUNT },
            apiKey: 'test-key',
            authMode: 'oauth',
          } as ReturnType<typeof cloudAccountStore.peekCanopyCloudAccount>),
      ];
      restore = spies.map((spy) => (): void => spy.mockRestore());
      setDaemonChatWorkSourceForTests({
        queuedChats: () => Promise.resolve([]),
        runningWork: () =>
          Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
        waitingRetries: () => Promise.resolve([]),
        savedHookChats: () => Promise.resolve([]),
      });
    });
    afterEach(() => {
      for (const run of restore) run();
      registerWorkspaceTypes(new Map());
      setDaemonChatWorkSourceForTests();
    });

    const importInto = (): Promise<unknown> => {
      const connections: unknown = {
        get: () => Promise.resolve({ signal: daemonSignal, client }),
      };
      const spies: jest.SpyInstance[] = [
        jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValueOnce(false),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValueOnce({
            authorityId: 'authority-1',
            canonicalDataRoot: String(process.env.CANOPY_DATA_DIR),
          }),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValueOnce(
            connections as ReturnType<
              typeof electronDaemonAccess.getElectronDaemonConnections
            >,
          ),
      ];
      for (const spy of spies) restore.push(() => spy.mockRestore());
      return importChatSessionInDaemon(
        {
          transferId: 'export-1',
          workspaceId: MULTI,
          _meta: { idempotencyKey: randomUUID() },
        },
        {
          requestId: randomUUID(),
          signal: new AbortController().signal,
          metadata: {},
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'test',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          },
        },
      ).catch((error: unknown) => error);
    };

    it.each([
      'a file nobody committed',
      'an ignored file',
      'a commit nobody pushed',
      'a chat someone used',
      'chats that cannot be read',
      'nothing',
    ] as const)(
      'is removed only when nobody used it: with %s in it',
      async (work) => {
        let id = '';
        let checkout = '';
        let branch = '';
        let commit = '';
        const reads: jest.SpyInstance[] = [];
        use = async (worktreeId): Promise<void> => {
          id = worktreeId;
          checkout = getWorktreeDir(MULTI, id);
          branch = (await persistedRow(MULTI, id)).branchName;
          const repo = getWorkspaceWorktreeRepoDir(MULTI, id, 'web');
          if (work === 'an ignored file') {
            const exclude = path.join(webRepo, '.git', 'info', 'exclude');
            const original = existsSync(exclude)
              ? await readFile(exclude, 'utf8')
              : '';
            await mkdir(path.dirname(exclude), { recursive: true });
            await writeFile(exclude, original + '\n.env\n');
            restore.push(() => writeFileSync(exclude, original));
            await writeFile(path.join(repo, '.env'), 'mine\n');
          }
          if (work === 'a file nobody committed')
            await writeFile(path.join(repo, 'notes.md'), 'mine\n');
          if (work === 'a commit nobody pushed') {
            await writeFile(path.join(repo, 'notes.md'), 'mine\n');
            git(repo, ['add', 'notes.md']);
            git(repo, ['commit', '-qm', 'Their work']);
            commit = git(repo, ['rev-parse', 'HEAD']);
          }
          const read = jest.spyOn(runtime, 'queryChatStateForLegacyIpc');
          reads.push(read);
          if (work === 'chats that cannot be read')
            read.mockRejectedValue(new Error('Chat read failed'));
          if (work === 'a chat someone used') {
            const real = await runtime.queryChatStateForLegacyIpc(
              { scope: { workspaceId: MULTI, worktreeId } },
              { caller: desktopChatReader('worktree-creation-test') },
            );
            read.mockResolvedValue({
              ...real,
              legacyResult: {
                ...real.legacyResult,
                tabsFile: {
                  version: 1,
                  activeTabId: 'theirs',
                  tabs: [
                    {
                      id: 'theirs',
                      title: 'Theirs',
                      createdAt: '2026-12-25T00:00:00.000Z',
                      messages: [
                        {
                          id: 'question',
                          role: 'user',
                          timestamp: 1,
                          blocks: [{ type: 'text', text: 'Please keep this' }],
                        },
                      ],
                    },
                  ],
                },
              },
            });
          }
        };
        try {
          const error = await importInto();
          if (id === '')
            throw new Error(
              `The import ended before it used the worktree: ${inspect(error)}`,
            );
          const left = (await readWorkspaceWorktrees(MULTI)).map(
            ({ uuid }) => uuid,
          );
          if (work === 'nothing') {
            expect(left).toEqual([]);
            expect(existsSync(checkout)).toBe(false);
            for (const repo of [apiRepo, webRepo])
              expect(git(repo, ['branch', '--list', branch])).toBe('');
            expect(error).toMatchObject({ payload: { message: FAILED } });
            return;
          }
          expect(existsSync(checkout)).toBe(true);
          expect(left).toEqual([id]);
          const repo = getWorkspaceWorktreeRepoDir(MULTI, id, 'web');
          if (work === 'a file nobody committed' || commit)
            expect(await readFile(path.join(repo, 'notes.md'), 'utf8')).toBe(
              'mine\n',
            );
          if (work === 'an ignored file')
            expect(await readFile(path.join(repo, '.env'), 'utf8')).toBe(
              'mine\n',
            );
          if (commit) expect(git(repo, ['rev-parse', 'HEAD'])).toBe(commit);
          for (const source of [apiRepo, webRepo])
            expect(git(source, ['branch', '--list', branch])).not.toBe('');
          expect(error).toMatchObject({
            payload: {
              message: `${FAILED} The new worktree was kept at ${checkout}, because it may hold someone's work.`,
              details: { reason: 'destination-in-use' },
            },
          });
        } finally {
          for (const read of reads) read.mockRestore();
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  it.each([
    ['single-repo', SINGLE, 'creation'],
    ['multi-repo', MULTI, 'creation'],
    ['single-repo', SINGLE, 'automation'],
    ['multi-repo', MULTI, 'automation'],
    ['single-repo', SINGLE, 'automation after storage recovery'],
    ['multi-repo', MULTI, 'automation after storage recovery'],
  ] as const)(
    'keeps real %s checkouts in %s when W5 becomes unreadable during %s setup',
    async (workspaceKind, workspaceId, caller) => {
      const createWorktree = worktreeGit.createWorktree;
      const checkouts: { path: string; branch: string }[] = [];
      let readableList: string | undefined;
      let corruptStorage: Promise<void> | undefined;
      let snapshotReads = 0;
      let releaseCheckouts: () => void = () => {};
      const bothCheckouts = new Promise<void>((resolve) => {
        releaseCheckouts = resolve;
      });
      let releaseCorruption: () => void = () => {};
      const firstCorruption = new Promise<void>((resolve) => {
        releaseCorruption = resolve;
      });
      const readSnapshot = async (): Promise<string> => {
        const read = ++snapshotReads;
        if (
          workspaceKind === 'multi-repo' &&
          caller === 'automation after storage recovery'
        ) {
          if (read === 1) await bothCheckouts;
          else await firstCorruption;
        }
        return readFile(getWorkspaceWorktreesFilePath(workspaceId), 'utf8');
      };
      let storageRecovered = false;
      let storageFailed: () => void = () => {};
      const unreadable = new Promise<void>((resolve) => {
        storageFailed = resolve;
      });
      const gitSpy = jest
        .spyOn(worktreeGit, 'createWorktree')
        .mockImplementation(async (...args): Promise<string> => {
          const branch = await createWorktree(...args).catch(
            (error: unknown): never => {
              releaseCheckouts();
              throw error;
            },
          );
          checkouts.push({ path: args[1], branch });
          if (checkouts.length === 2) releaseCheckouts();
          await (corruptStorage ??= (async (): Promise<void> => {
            readableList = await readSnapshot();
            await writeFile(
              getWorkspaceWorktreesFilePath(workspaceId),
              '{broken',
            );
            releaseCorruption();
            storageFailed();
          })());
          return branch;
        });
      const failures: string[] = [];
      let settle: (outcome: string) => void = () => {};
      const settled = new Promise<string>((resolve) => {
        settle = resolve;
      });
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        if (caller !== 'creation') {
          const service = new AutomationsService();
          service.configure({
            getMainWindow: () => null,
            ensureAppAdvisorWindow: () =>
              Promise.resolve({ open: false, focused: false }),
            sendAppAdvisorWindowCommand: () => {},
          });
          if (caller === 'automation after storage recovery') {
            const dispose = service['disposeFailedReadyWorktree'].bind(service);
            service['disposeFailedReadyWorktree'] = async (
              ...args
            ): Promise<void> => {
              if (readableList === undefined)
                throw new Error('No saved W5 list');
              await writeFile(
                getWorkspaceWorktreesFilePath(workspaceId),
                readableList,
              );
              const restoredList = await readWorkspaceWorktreesDetailed(
                workspaceId,
                { persistRemovalCleanup: false },
              );
              storageRecovered = restoredList.authority === 'ok';
              expect(storageRecovered).toBe(true);
              return dispose(...args);
            };
          }
          const ready = service['createReadyWorktree']({
            type: 'worktree_prompt',
            workspaceId,
            prompt: 'Implement',
          });
          void ready.catch(() => undefined);
          await Promise.race([
            unreadable,
            ready.then(() => {
              throw new Error('Storage failure was not injected');
            }),
          ]);
          await expect(
            Promise.race([
              ready,
              new Promise<never>((_resolve, reject) => {
                deadline = setTimeout(
                  () => reject(new Error('Setup did not fail promptly')),
                  5000,
                );
              }),
            ]),
          ).rejects.toThrow(/storage.*unreadable/i);
          if (caller === 'automation after storage recovery') {
            expect(storageRecovered).toBe(true);
          }
        } else {
          await createWorktreeFromSelection({
            workspaceId,
            workspaceKind,
            branch: { kind: 'new', branchName: 'feature/unreadable-setup' },
            base: { kind: 'repository-default' },
            deferGitSetup: true,
            onGitFailed: (event) => failures.push(event.error),
            onGitSetupSettled: (event) => settle(event.outcome),
          });
          await expect(settled).resolves.toBe('failed');
          expect(failures).toEqual([
            expect.stringMatching(/storage.*unreadable/i),
          ]);
        }
        expect(checkouts).toHaveLength(workspaceKind === 'multi-repo' ? 2 : 1);
        for (const checkout of checkouts) {
          expect(git(checkout.path, ['branch', '--show-current'])).toBe(
            checkout.branch,
          );
          expect(
            await readFile(path.join(checkout.path, 'README.md'), 'utf8'),
          ).toBe('base\n');
        }
      } finally {
        releaseCheckouts();
        releaseCorruption();
        if (deadline) clearTimeout(deadline);
        gitSpy.mockRestore();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'runs a saved workflow schedule where it was saved to run while its project gains and loses a repository',
    async () => {
      const COWORK = 'notes';
      const WORKFLOW = 'report.yaml';
      const addWorkflow = async (folder: string): Promise<void> => {
        const file = path.join(folder, '.canopy', 'pipelines', WORKFLOW);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(
          file,
          'pipeline:\n  name: Report\n  on: dispatch\n  scope: [directory, worktree]\n  jobs:\n    run:\n      steps:\n        - run: echo report\n',
        );
      };
      const sources = path.join(process.env.CANOPY_DATA_DIR ?? '', 'sources');
      await mkdir(sources);
      const codeRepo = createRepository(sources, 'code');
      await addWorkflow(codeRepo);
      git(codeRepo, ['add', '-A']);
      git(codeRepo, ['commit', '-qm', 'Add a workflow']);
      git(codeRepo, ['push', '-q']);
      await writeJson(getWorkspaceConfigPath(SINGLE), {
        version: 1,
        type: 'single-repo',
        repoPath: codeRepo,
      });
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: SINGLE,
            name: 'App',
            type: 'single-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
          {
            id: COWORK,
            name: 'Notes',
            type: 'cowork',
            color: 'red',
            collapsed: false,
            order: 1,
          },
        ],
      });
      const folder = path.join(
        path.dirname(getWorkspaceConfigPath(COWORK)),
        'home',
      );
      await addWorkflow(folder);
      const nestedRepo = createRepository(folder, 'app');
      const attach = (repos: readonly object[]): Promise<void> =>
        writeJson(getWorkspaceConfigPath(COWORK), {
          version: 1,
          type: 'cowork',
          repos,
        });

      const pipelines = await import('../../pipelines/pipeline-handlers');
      const started: { cwd?: string; worktreeId?: string }[] = [];
      const start = jest
        .spyOn(pipelines, 'startPipelineExecutionFromMain')
        .mockImplementation(({ options }) => {
          started.push(options);
          return Promise.resolve({
            success: true,
            data: {
              version: 10,
              id: 'execution-1',
              pipeline_id: options.pipelineId,
              pipeline_snapshot: {
                name: 'Report',
                on: 'dispatch',
                scope: ['directory', 'worktree'],
                jobs: {},
              },
              status: 'running',
              jobs: {},
              job_definitions: {},
              job_groups: {},
              started_at: '2026-10-01T00:00:00.000Z',
              cwd: options.cwd ?? '',
              env: {},
              inputs: {},
              pending_pauses: [],
              status_reasons: [],
            },
          });
        });
      const runAfterRestart = async (
        workspaceId: string,
        target?: AutomationPipelineTarget,
      ): Promise<{
        refused?: string;
        ranIn: string[];
        newWorktrees: number;
      }> => {
        registerWorkspaceTypes(new Map());
        const service = new AutomationsService();
        service.configure({
          getMainWindow: () => null,
          ensureAppAdvisorWindow: () =>
            Promise.resolve({ open: false, focused: false }),
          sendAppAdvisorWindowCommand: () => {},
        });
        const activity: Parameters<(typeof service)['executeAction']>[0] = {
          version: 1,
          id: 'schedule-1',
          name: 'Report',
          enabled: true,
          failureCount: 0,
          schedule: {
            kind: 'cron',
            expression: '0 9 * * *',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            workspaceId,
            ...(target && { target }),
            pipelineId: `project--${WORKFLOW}`,
            projectPipelineFilename: WORKFLOW,
            pipelineSource: 'project',
          },
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        };
        service['ensureFile'] = (): ReturnType<
          (typeof service)['ensureFile']
        > =>
          Promise.resolve({
            version: 1,
            activities: [activity],
            recentRuns: [],
            updatedAt: '2026-10-01T00:00:00.000Z',
          });
        const checkouts = async (): Promise<string[]> => [
          ...(await registeredWorktrees(codeRepo)),
          ...(await registeredWorktrees(nestedRepo)),
        ];
        const before = await checkouts();
        started.length = 0;
        await whenRollbackDisabledLoaded();
        const refused = await service['executeAction'](
          activity,
          undefined,
          true,
          randomUUID(),
        ).then(
          () => undefined,
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
        const added = (await checkouts()).filter(
          (checkout) => !before.includes(checkout),
        );
        const ranIn = started.map(({ cwd = '' }) =>
          cwd === folder
            ? 'shared folder'
            : added.includes(realpathSync(cwd))
              ? 'new worktree'
              : cwd,
        );
        await service.dispose();
        return {
          ...(refused === undefined ? {} : { refused }),
          ranIn,
          newWorktrees: added.length,
        };
      };
      try {
        for (const repos of [
          [],
          [{ id: 'app', name: 'app', repoPath: nestedRepo }],
          [],
        ]) {
          await attach(repos);
          expect({
            coworkMissing: await runAfterRestart(COWORK),
            coworkNewWorktree: await runAfterRestart(COWORK, {
              kind: 'new_worktree',
            }),
            coworkFolder: await runAfterRestart(COWORK, { kind: 'project' }),
            codeMissing: await runAfterRestart(SINGLE),
            codeNewWorktree: await runAfterRestart(SINGLE, {
              kind: 'new_worktree',
            }),
          }).toEqual({
            coworkMissing: { ranIn: ['shared folder'], newWorktrees: 0 },
            coworkNewWorktree: {
              refused: PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR,
              ranIn: [],
              newWorktrees: 0,
            },
            coworkFolder: { ranIn: ['shared folder'], newWorktrees: 0 },
            codeMissing: { ranIn: ['new worktree'], newWorktrees: 1 },
            codeNewWorktree: { ranIn: ['new worktree'], newWorktrees: 1 },
          });
        }
      } finally {
        start.mockRestore();
        registerWorkspaceTypes(new Map());
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each([false, true])(
    'places a keyed create beside a missing registered checkout, untouched, before an unrelated routed delete; replaced symlink parent=%s',
    async (replacedParent) => {
      const otherWorkspace = replacedParent ? MULTI : SINGLE;
      const other = await createWorktreeFromSelection({
        workspaceId: otherWorkspace,
        workspaceKind: replacedParent ? 'multi-repo' : 'single-repo',
        branch: { kind: 'default' },
        base: { kind: 'repository-default' },
      });
      if (other.status !== 'created') throw new Error('Expected a create');
      const otherName = (
        await persistedRow(otherWorkspace, other.record.worktreeId)
      ).displayName;
      const availableName = ANIMAL_NAMES.find(
        (name) => `${getWorktreeIdClaimPrefix()}${name}` !== otherName,
      );
      if (!availableName) throw new Error('No independent checkout name');
      const claimed = `${getWorktreeIdClaimPrefix()}${availableName}`;
      const checkout = getWorktreeDir(SINGLE, claimed);
      const foreignBranch = `foreign-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`;
      const parent = path.dirname(checkout);
      const registrationParent = replacedParent ? `${parent}-moved` : parent;
      const registeredCheckout = path.join(
        registrationParent,
        path.basename(checkout),
      );
      await mkdir(registrationParent, { recursive: true });
      git(singleRepo, [
        'worktree',
        'add',
        '-b',
        foreignBranch,
        registeredCheckout,
        'main',
      ]);
      await rm(registeredCheckout, { recursive: true });
      if (replacedParent) {
        await symlink(registrationParent, parent, 'junction');
        const registeredPaths =
          await worktreeGit.listRegisteredWorktreePaths(singleRepo);
        expect(registeredCheckout).not.toBe(checkout);
        expect(registeredPaths.has(checkout)).toBe(false);
        expect(
          registeredPaths.has(
            await canonicalizePossiblyMissingPath(registeredCheckout),
          ),
        ).toBe(true);
        expect(await canonicalizePossiblyMissingPath(registeredCheckout)).toBe(
          await canonicalizePossiblyMissingPath(checkout),
        );
      }
      const request = {
        workspaceId: SINGLE,
        workspaceKind: 'single-repo',
        branch: { kind: 'new', branchName: `attempt-${foreignBranch}` },
        base: { kind: 'repository-default' },
        claimedWorktreeId: claimed,
        idempotencyKey: 'failed-create',
      } satisfies Parameters<typeof createWorktreeFromSelection>[0];
      const placed = await createWorktreeFromSelection(request);
      if (placed.status !== 'created') throw new Error('Expected a create');
      const placedRow = await persistedRow(SINGLE, placed.record.worktreeId);
      expect(placedRow.displayName).not.toBe(claimed);
      expect(getWorktreeDir(SINGLE, placed.record.worktreeId)).not.toBe(
        checkout,
      );
      expect(await routedStore.readReservations()).toEqual([]);
      await expect(
        readdir(getWorktreeDataDir(SINGLE, claimed)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await registeredWorktrees(singleRepo)).toContain(
        await canonicalizePossiblyMissingPath(checkout),
      );
      expect(git(singleRepo, ['branch', '--list', foreignBranch])).toContain(
        foreignBranch,
      );
      expect(
        git(getWorktreeDir(SINGLE, placed.record.worktreeId), [
          'branch',
          '--show-current',
        ]),
      ).toBe(`attempt-${foreignBranch}`);
      await expect(
        deleteRoutedCliWorktree(
          { workspaceId: otherWorkspace, worktreeId: other.record.worktreeId },
          {
            store: routedStore,
            idempotencyKey: 'delete-after-failed-create',
            signal: new AbortController().signal,
            assertNotInUse: () => Promise.resolve(),
          },
        ),
      ).resolves.toMatchObject({ success: true });
      if (replacedParent)
        expect(await readWorkspaceWorktrees(otherWorkspace)).toEqual([]);
      expect(
        (await readWorkspaceWorktrees(SINGLE)).map((row) => row.uuid),
      ).toEqual([placed.record.worktreeId]);
      if (replacedParent)
        expect((await lstat(path.dirname(checkout))).isSymbolicLink()).toBe(
          true,
        );
    },
    TEST_TIMEOUT_MS,
  );

  describe('single-repository', () => {
    it('rejects a repository mismatch before an unserved chat queue', async () => {
      registerWorkspaceTypes(new Map());
      const target = {
        workspaceId: SINGLE,
        worktreeId: randomUUID(),
        retainAsArchivedContainer: false,
      };
      await expect(
        archiveSingleRepoWorktree({ ...target, repoPath: apiRepo }),
      ).rejects.toThrow('requested repository does not match');
      await expect(
        archiveSingleRepoWorktree({ ...target, repoPath: singleRepo }),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'scope_queue_unserved' } },
      });
    });

    it.each([false, true])(
      'retains publication uncertainty and identity; authority applied=%s',
      async (afterDispatch) => {
        const claimed = `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[5]}`;
        const branchName = `uncertain-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`;
        const original = new Error('Lost reservation publication reply');
        publicationFailure = { afterDispatch, error: original };
        await expect(
          createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
            idempotencyKey: 'uncertain-publication',
          }),
        ).rejects.toBe(original);
        const reservations = await routedStore.readReservations();
        expect(reservations).toHaveLength(1);
        expect(reservations[0]).toMatchObject({
          operation: 'core.worktree.create',
          state: 'recovery-required',
          diagnostics: { workspaceId: SINGLE, ownedPaths: [] },
        });
        const [reservedMetadata, ...extra] = await uuidMetadataDirs(SINGLE);
        expect(extra).toEqual([]);
        expect(
          await readdir(
            path.join(getWorktreeDataRootDir(SINGLE), reservedMetadata ?? ''),
          ),
        ).toEqual([]);
        await expect(
          readdir(getWorktreeDataDir(SINGLE, claimed)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        const rows = await readWorkspaceWorktrees(SINGLE);
        if (afterDispatch) {
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({
            uuid: reservedMetadata,
            displayName: claimed,
            setupPhase: 'git-pending',
            creation: { operationId: reservations[0]?.reservationId },
          });
        } else {
          expect(rows).toEqual([]);
        }
        expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
        expect(await registeredWorktrees(singleRepo)).not.toContain(
          await canonicalizePossiblyMissingPath(
            getWorktreeDir(SINGLE, claimed),
          ),
        );
        const other = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        });
        if (other.status !== 'created')
          throw new Error('Unrelated create needs repair');
        await expect(
          deleteRoutedCliWorktree(
            { workspaceId: MULTI, worktreeId: other.record.worktreeId },
            {
              store: routedStore,
              idempotencyKey: 'delete-after-uncertain-publication',
              signal: new AbortController().signal,
              assertNotInUse: () => Promise.resolve(),
            },
          ),
        ).resolves.toMatchObject({ success: true });
      },
      TEST_TIMEOUT_MS,
    );
    it.each([
      'the other worktree has its own folder again',
      'the shared folder is gone',
    ] as const)(
      'refuses a CLI delete while another listed worktree uses its checkout, keeping both; once %s, the same request deletes only its own',
      async (wayOut) => {
        const suffix = path.basename(process.env.CANOPY_DATA_DIR ?? '');
        const create = async (branchName: string): Promise<WorktreeData> => {
          const created = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName: `${branchName}-${suffix}` },
            base: { kind: 'repository-default' },
          });
          return persistedRow(SINGLE, created.record.worktreeId);
        };
        const row = await create('cli-shared');
        const other = await create('cli-shared-owner');
        const nameOther = async (displayName: string): Promise<void> => {
          const listed = await persistedRow(SINGLE, other.uuid);
          await workspacePersistence.updateWorkspaceWorktrees(SINGLE, (rows) =>
            rows.filter((entry) => entry.uuid !== other.uuid),
          );
          await workspacePersistence.updateWorkspaceWorktrees(
            SINGLE,
            (rows) => [...rows, { ...listed, displayName, replica: undefined }],
          );
          expect(await persistedRow(SINGLE, other.uuid)).toMatchObject({
            displayName,
          });
        };
        await nameOther(row.displayName);
        const shared = getWorktreeDir(SINGLE, row.uuid);
        expect(getWorktreeDir(SINGLE, other.uuid)).toBe(shared);
        const work = path.join(shared, 'unsaved.txt');
        await writeFile(work, 'other work\n');
        const rows = await readWorkspaceWorktrees(SINGLE);
        const remove = (): Promise<string> =>
          deleteRoutedCliWorktree(
            { workspaceId: SINGLE, worktreeId: row.uuid },
            {
              store: routedStore,
              idempotencyKey: 'delete-shared-checkout',
              signal: new AbortController().signal,
              assertNotInUse: () => Promise.resolve(),
            },
          ).then(
            ({ success }) => (success ? 'deleted' : 'failed'),
            (error: unknown) =>
              error instanceof Error ? error.message : 'unknown',
          );

        const answer = await remove();
        expect({
          answer: answer.includes('uses the same folder') ? 'refused' : answer,
          work: await readFile(work, 'utf8').catch(() => null),
          rows: await readWorkspaceWorktrees(SINGLE),
        }).toEqual({ answer: 'refused', work: 'other work\n', rows });
        expect(await routedStore.readReservations()).toEqual([]);

        if (wayOut === 'the shared folder is gone')
          await rm(shared, { recursive: true });
        else {
          await nameOther(other.displayName);
          const own = getWorktreeDir(SINGLE, other.uuid);
          expect(own).not.toBe(shared);
          expect(existsSync(own)).toBe(true);
        }
        expect(await remove()).toBe('deleted');
        expect(existsSync(shared)).toBe(false);
        expect(
          (await readWorkspaceWorktrees(SINGLE)).map((entry) => entry.uuid),
        ).toEqual([other.uuid]);
      },
      TEST_TIMEOUT_MS,
    );
    it(
      'releases a canonical branch refusal before publication dispatch',
      async () => {
        const other = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'held-in-list' },
          base: { kind: 'repository-default' },
          claimedWorktreeId: `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[3]}`,
        });
        git(singleRepo, [
          'worktree',
          'remove',
          '--force',
          getWorktreeDir(SINGLE, other.record.worktreeId),
        ]);
        git(singleRepo, ['branch', '-D', 'held-in-list']);
        const before = await readFile(
          getWorkspaceWorktreesFilePath(SINGLE),
          'utf8',
        );
        const claimed = `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[4]}`;
        await expect(
          createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName: 'held-in-list' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
            idempotencyKey: 'canonical-branch-refusal',
          }),
        ).rejects.toThrow('already in use or invalid');
        expect(
          await readFile(getWorkspaceWorktreesFilePath(SINGLE), 'utf8'),
        ).toBe(before);
        expect(await routedStore.readReservations()).toEqual([]);
        await expect(
          readdir(getWorktreeDataDir(SINGLE, claimed)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      },
      TEST_TIMEOUT_MS,
    );
    it.each([
      { failure: 'before', deferGitSetup: false },
      { failure: 'after', deferGitSetup: false },
      { failure: 'before', deferGitSetup: true },
      { failure: 'after', deferGitSetup: true },
      { failure: 'retry-after', deferGitSetup: false },
      { failure: 'retry-after', deferGitSetup: true },
    ] as const)(
      'settles a final receipt failure $failure dispatch, deferred=$deferGitSetup, without recreating Git',
      async ({ failure, deferGitSetup }) => {
        finalDecisionFailure = failure;
        let finishSetup: (outcome: string) => void = () => {};
        const setupSettled = new Promise<string>((resolve) => {
          finishSetup = resolve;
        });
        const request = {
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          idempotencyKey: 'final-decision',
          deferGitSetup,
          onGitSetupSettled: (event): void => finishSetup(event.outcome),
        } satisfies Parameters<typeof createWorktreeFromSelection>[0];
        const created = await createWorktreeFromSelection(request);
        const replay = await createWorktreeFromSelection(request);
        expect(replay).toEqual(created);
        expect(finalDecisionAttempts).toBe(failure === 'after' ? 1 : 2);
        if (deferGitSetup) {
          expect(created.record.setupPhase).toBe('git-pending');
          await expect(setupSettled).resolves.toBe('ready');
        }
        const rows = await readWorkspaceWorktrees(SINGLE);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          uuid: created.record.worktreeId,
          setupPhase: 'git-ready',
        });
        expect(await routedStore.readReservations()).toEqual([]);
        expect(
          git(getWorktreeDir(SINGLE, created.record.worktreeId), [
            'branch',
            '--show-current',
          ]),
        ).toBe(created.record.branchName);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'releases a failed remote-base admission',
      async () => {
        await expect(
          createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: {
              kind: 'branch',
              baseBranch: 'origin/can-7251-missing-base',
            },
            idempotencyKey: 'missing-base',
          }),
        ).rejects.toThrow('was not found');
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    const legacyCreatedAt = '2026-10-01T00:00:00.000Z';
    const legacyId = (): string => {
      const listed = worktreeIdForSavedReference(SINGLE, 'legacy-saved');
      return listed !== 'legacy-saved'
        ? listed
        : (readWorktreeRowIdentity(SINGLE, 1, {
            id: 'legacy-saved',
            createdAt: legacyCreatedAt,
          })?.uuid ?? 'legacy-saved');
    };
    const record = (
      worktreeId: string,
      branchName: string,
    ): WorktreeCreationRecord => ({
      worktreeId,
      branchName,
      createdAt: '2026-12-01T00:00:00.000Z',
      setupPhase: 'git-ready',
      trackedBaseBranch: null,
      trackedRepoBaseBranches: {},
      includedRepoIds: null,
    });
    const repairIssues = [
      {
        code: 'missing-gitignore',
        message: 'Missing .gitignore',
        blocking: false,
      },
    ];
    it.each([
      {
        shape: 'created single-repo',
        workspaceId: SINGLE,
        kind: 'single-repo',
        saved: {
          status: 'created',
          workspaceKind: 'single-repo',
          record: record('saved-single', 'saved-single-branch'),
          response: {
            id: 'saved-single',
            displayName: 'maple',
            branchName: 'saved-single-branch',
            createdAt: '2026-12-01T00:00:00.000Z',
            setupPhase: 'git-ready',
            trackedBaseBranch: null,
          },
        },
        expected: null,
      },
      {
        shape: 'created multi-repo',
        workspaceId: MULTI,
        kind: 'multi-repo',
        saved: {
          status: 'created',
          workspaceKind: 'multi-repo',
          record: record('saved-multi', 'saved-multi-branch'),
          response: {
            id: 'saved-multi',
            displayName: 'birch',
            branchName: 'saved-multi-branch',
            createdAt: '2026-12-01T00:00:00.000Z',
            setupPhase: 'git-ready',
            trackedRepoBaseBranches: { api: 'main' },
          },
        },
        expected: null,
      },
      {
        shape: 'needs-repair',
        workspaceId: MULTI,
        kind: 'multi-repo',
        saved: {
          status: 'needs-repair',
          workspaceKind: 'multi-repo',
          worktreeId: 'saved-repair',
          branchName: 'saved-repair-branch',
          repairIssues,
          response: {
            id: 'saved-repair',
            displayName: 'cedar',
            branchName: 'saved-repair-branch',
            needsRepair: true,
            repairIssues,
          },
        },
        expected: null,
      },
      {
        shape: 'created before UUID ids',
        workspaceId: SINGLE,
        kind: 'single-repo',
        saved: {
          status: 'created',
          workspaceKind: 'single-repo',
          record: {
            ...record('legacy-saved', 'legacy-branch'),
            createdAt: legacyCreatedAt,
          },
          response: {
            id: 'legacy-saved',
            branchName: 'legacy-branch',
            createdAt: legacyCreatedAt,
          },
        },
        expected: (): Record<string, unknown> => ({
          status: 'created',
          workspaceKind: 'single-repo',
          record: {
            ...record(legacyId(), 'legacy-branch'),
            createdAt: legacyCreatedAt,
          },
          response: {
            id: legacyId(),
            displayName: 'legacy-saved',
            branchName: 'legacy-branch',
            createdAt: legacyCreatedAt,
          },
        }),
      },
    ] as const)(
      'replays a saved $shape receipt as the decoder before create-abandoned did',
      async ({ workspaceId, kind, saved, expected }) => {
        const key = `saved-${kind}-${saved.status}-${saved.response.id}`;
        await runKeyedW5Operation(
          {
            caller: 'desktop-host:worktree-selection',
            operation: 'core.worktree.create',
            idempotencyKey: key,
            parameters: worktreeCreationKeyedRequest({ workspaceId }, kind),
            isPreEffectRefusal: () => false,
          },
          () => undefined,
          (binding) =>
            withW5Commit({ ...binding, outcome: saved }, () =>
              Promise.resolve(undefined),
            ),
        );
        const rows = await readWorkspaceWorktrees(workspaceId);
        await expect(
          createWorktreeFromSelection({
            workspaceId,
            workspaceKind: kind,
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            idempotencyKey: key,
          }),
        ).resolves.toEqual(expected ? expected() : saved);
        expect(await readWorkspaceWorktrees(workspaceId)).toEqual(rows);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'replays a create abandoned by maintenance as a refusal, never a worktree',
      async () => {
        const request = {
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          idempotencyKey: 'abandoned-create',
        } satisfies Parameters<typeof createWorktreeFromSelection>[0];
        const input: W5KeyedOperationInput = {
          caller: 'desktop-host:worktree-selection',
          operation: 'core.worktree.create',
          idempotencyKey: request.idempotencyKey,
          parameters: worktreeCreationKeyedRequest(
            { workspaceId: SINGLE },
            'single-repo',
          ),
          isPreEffectRefusal: () => false,
        };
        await runKeyedW5Operation(
          input,
          () => undefined,
          (binding) =>
            withW5Commit(
              {
                ...binding,
                outcome: {
                  status: 'create-abandoned',
                  workspaceKind: 'single-repo',
                  branchName: 'kept-files',
                },
              },
              () => Promise.resolve(undefined),
            ),
        );
        expect(await routedStore.readReservations()).toEqual([]);
        const rows = await readWorkspaceWorktrees(SINGLE);
        const checkouts = await registeredWorktrees(singleRepo);

        await expect(
          createWorktreeFromSelection(request),
        ).rejects.toMatchObject({
          name: 'W5CommitRefusedError',
          reason: 'create-abandoned',
        });
        expect(await readWorkspaceWorktrees(SINGLE)).toEqual(rows);
        expect(await registeredWorktrees(singleRepo)).toEqual(checkouts);
        expect(await routedStore.readReservations()).toEqual([]);

        const olderDecoder = z.object({
          status: z.enum(['created', 'needs-repair']),
        });
        const work = jest.fn((): Promise<never> =>
          Promise.reject(new Error('An older build ran the create')),
        );
        await expect(
          runKeyedW5Operation(
            input,
            (outcome) => olderDecoder.parse(outcome),
            work,
          ),
        ).rejects.toThrow();
        expect(work).not.toHaveBeenCalled();
        expect(await routedStore.readReservations()).toEqual([]);

        const created = await createWorktreeFromSelection({
          ...request,
          idempotencyKey: 'after-abandoned-create',
        });
        expect(created.status).toBe('created');
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(
          rows.length + 1,
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'replays a create abandoned with neither field as the same refusal',
      async () => {
        const request = {
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          idempotencyKey: 'abandoned-create-bare',
        } satisfies Parameters<typeof createWorktreeFromSelection>[0];
        await runKeyedW5Operation(
          {
            caller: 'desktop-host:worktree-selection',
            operation: 'core.worktree.create',
            idempotencyKey: request.idempotencyKey,
            parameters: worktreeCreationKeyedRequest(
              { workspaceId: SINGLE },
              'single-repo',
            ),
            isPreEffectRefusal: () => false,
          },
          () => undefined,
          (binding) =>
            withW5Commit(
              { ...binding, outcome: { status: 'create-abandoned' } },
              () => Promise.resolve(undefined),
            ),
        );
        const rows = await readWorkspaceWorktrees(SINGLE);

        await expect(
          createWorktreeFromSelection(request),
        ).rejects.toMatchObject({
          name: 'W5CommitRefusedError',
          reason: 'create-abandoned',
        });
        expect(await readWorkspaceWorktrees(SINGLE)).toEqual(rows);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'retains foreign metadata after a probe failure while unrelated writes succeed',
      async () => {
        const claimed = `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[1]}`;
        let metadata = '';
        const original = new Error('Read-only registration probe failed');
        const probe = jest
          .spyOn(worktreeGit, 'isRegisteredWorktreePath')
          .mockImplementationOnce(async () => {
            const [reserved, ...extra] = await uuidMetadataDirs(SINGLE);
            if (reserved === undefined || extra.length > 0)
              throw new Error('Expected one reserved metadata directory');
            metadata = path.join(getWorktreeDataRootDir(SINGLE), reserved);
            await writeFile(path.join(metadata, 'foreign.txt'), 'keep');
            throw original;
          });
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: SINGLE,
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
              claimedWorktreeId: claimed,
              idempotencyKey: 'probe-failure',
            }),
          ).rejects.toBe(original);
          const reservations = await routedStore.readReservations();
          expect(reservations).toHaveLength(1);
          expect(reservations[0]).toMatchObject({
            state: 'recovery-required',
            diagnostics: {
              kind: 'local-workspace-create',
              workspaceId: SINGLE,
              ownedPaths: [],
            },
          });
          expect(
            await readFile(path.join(metadata, 'foreign.txt'), 'utf8'),
          ).toBe('keep');
          const other = await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          });
          if (other.status !== 'created')
            throw new Error('Unrelated create needs repair');
          await expect(
            deleteRoutedCliWorktree(
              { workspaceId: MULTI, worktreeId: other.record.worktreeId },
              {
                store: routedStore,
                idempotencyKey: 'delete-other-workspace',
                signal: new AbortController().signal,
                assertNotInUse: () => Promise.resolve(),
              },
            ),
          ).resolves.toMatchObject({ success: true });
        } finally {
          probe.mockRestore();
        }
      },
      TEST_TIMEOUT_MS,
    );

    describe('client-claimed worktree name', () => {
      const claim = (name: string): string =>
        `${getWorktreeIdClaimPrefix()}${name}`;
      const nameOf = async (record: WorktreeCreationRecord): Promise<string> =>
        (await persistedRow(SINGLE, record.worktreeId)).displayName;

      it(
        'honors a free claim and falls back when it is taken or misshapen',
        async () => {
          const claimed = claim(ANIMAL_NAMES[0]);
          const honored = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
          });
          expect(await nameOf(honored.record)).toBe(claimed);
          await expectRecordPersisted(SINGLE, honored.record);

          const taken = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
          });
          expect(await nameOf(taken.record)).not.toBe(claimed);
          await expectRecordPersisted(SINGLE, taken.record);

          for (const misshapen of [
            'not-an-animal',
            `other-${ANIMAL_NAMES[1]}`,
            claim(`${ANIMAL_NAMES[1]}-1`),
          ]) {
            const fallback = await createWorktreeFromSelection({
              workspaceId: SINGLE,
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
              claimedWorktreeId: misshapen,
            });
            expect(await nameOf(fallback.record)).not.toBe(misshapen);
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps a claimed UUID as the id, beside a claimed name, unless a row holds it',
        async () => {
          const claimedUuid = randomUUID();
          const claimedName = claim(ANIMAL_NAMES[6]);
          const honored = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimedUuid,
            claimedWorktreeName: claimedName,
          });
          expect(honored.record.worktreeId).toBe(claimedUuid);
          expect(await nameOf(honored.record)).toBe(claimedName);
          await expectRecordPersisted(SINGLE, honored.record);

          const held = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimedUuid,
          });
          expect(held.record.worktreeId).not.toBe(claimedUuid);
          await expectRecordPersisted(SINGLE, held.record);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'refuses a malformed claim before reserving anything',
        async () => {
          const before = await readWorkspaceWorktrees(SINGLE);
          for (const malformed of ['../escape', 'Upper', 'a/b', '']) {
            await expect(
              createWorktreeFromSelection({
                workspaceId: SINGLE,
                workspaceKind: 'single-repo',
                branch: { kind: 'default' },
                base: { kind: 'repository-default' },
                claimedWorktreeId: malformed,
              }),
            ).rejects.toThrow();
          }
          expect(await readWorkspaceWorktrees(SINGLE)).toEqual(before);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'replays the id a keyed call got, including a fallback, and fingerprints the claim',
        async () => {
          const claimed = claim(ANIMAL_NAMES[2]);
          await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
          });
          const first = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
            idempotencyKey: 'claim-replay',
          });
          expect(await nameOf(first.record)).not.toBe(claimed);
          const replay = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimed,
            idempotencyKey: 'claim-replay',
          });
          expect(replay.record.worktreeId).toBe(first.record.worktreeId);
          const listed = (await readWorkspaceWorktrees(SINGLE)).length;
          await expect(
            createWorktreeFromSelection({
              workspaceId: SINGLE,
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
              claimedWorktreeId: claim(ANIMAL_NAMES[3]),
              idempotencyKey: 'claim-replay',
            }),
          ).rejects.toThrow();
          expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(listed);
        },
        TEST_TIMEOUT_MS,
      );
    });

    it(
      'creates the default branch from the repository default',
      async () => {
        const outcome = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        });

        const { record } = outcome;
        const persisted = await persistedRow(SINGLE, record.worktreeId);
        expect(record.worktreeId).toMatch(WORKTREE_UUID_PATTERN);
        expect(persisted.displayName).toMatch(/^[a-z-]+$/);
        expect(outcome.response).toMatchObject({
          id: record.worktreeId,
          displayName: persisted.displayName,
        });
        expect(record.branchName).toMatch(
          new RegExp(`^${persisted.displayName}-\\d+$`),
        );
        expect(record).toEqual({
          worktreeId: record.worktreeId,
          branchName: record.branchName,
          createdAt: record.createdAt,
          setupPhase: 'git-ready',
          trackedBaseBranch: null,
          trackedRepoBaseBranches: {},
          includedRepoIds: null,
        });
        await expectRecordPersisted(SINGLE, record);
        expect(
          git(getWorktreeDir(SINGLE, record.worktreeId), [
            'branch',
            '--show-current',
          ]),
        ).toBe(record.branchName);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'creates a new branch from a base branch and tracks it',
      async () => {
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: ' feature/new ' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });

        expect(record).toMatchObject({
          branchName: 'feature/new',
          trackedBaseBranch: 'develop',
          setupPhase: 'git-ready',
        });
        await expectRecordPersisted(SINGLE, record);
        const checkout = getWorktreeDir(SINGLE, record.worktreeId);
        expect(git(checkout, ['branch', '--show-current'])).toBe('feature/new');
        expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
          git(singleRepo, ['rev-parse', 'develop']),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'fetches the Home default when the branch is missing from local and cached refs',
      async () => {
        const baseBranch = 'remote-default-only';
        const expectedCommit = git(singleRepo, [
          'rev-parse',
          'refs/heads/develop',
        ]);
        git(singleRepo, [
          'push',
          'origin',
          `refs/heads/develop:refs/heads/${baseBranch}`,
        ]);
        git(singleRepo, [
          'update-ref',
          '-d',
          `refs/remotes/origin/${baseBranch}`,
        ]);
        try {
          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName: 'feature/from-remote-default' },
            base: { kind: 'branch', baseBranch },
          });
          expect(record.trackedBaseBranch).toBe(baseBranch);
          expect(
            git(getWorktreeDir(SINGLE, record.worktreeId), [
              'rev-parse',
              'HEAD',
            ]),
          ).toBe(expectedCommit);
        } finally {
          git(singleRepo, ['push', 'origin', '--delete', baseBranch]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      [
        'remote branch shadowed by a tag',
        'refs/remotes/origin/develop',
        'develop',
      ],
      ['local branch shadowed by a tag', 'refs/heads/develop', 'develop'],
      [
        'local branch named like an origin ref',
        'refs/heads/origin/develop',
        'origin/develop',
      ],
    ])(
      'creates from the exact %s',
      async (_case, baseBranch, trackedBaseBranch) => {
        const otherCommit = git(singleRepo, [
          'commit-tree',
          'main^{tree}',
          '-m',
          'Distinct collision commit',
        ]);
        git(singleRepo, ['tag', '-f', 'develop', otherCommit]);
        git(singleRepo, ['tag', '-f', 'origin/develop', otherCommit]);
        git(singleRepo, [
          'update-ref',
          'refs/heads/origin/develop',
          otherCommit,
        ]);
        try {
          const expectedCommit = git(singleRepo, ['rev-parse', baseBranch]);
          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: {
              kind: 'new',
              branchName: `feature/from-${baseBranch.replace(/\//g, '-')}`,
            },
            base: { kind: 'branch', baseBranch },
            baseBranchIsQualified: true,
          });
          expect(record.trackedBaseBranch).toBe(trackedBaseBranch);
          const checkout = getWorktreeDir(SINGLE, record.worktreeId);
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(expectedCommit);
          if (baseBranch === 'refs/remotes/origin/develop') {
            expect(
              git(checkout, [
                'rev-parse',
                '--symbolic-full-name',
                '@{upstream}',
              ]),
            ).toBe(baseBranch);
          }
        } finally {
          git(singleRepo, ['tag', '-d', 'develop', 'origin/develop']);
          git(singleRepo, ['update-ref', '-d', 'refs/heads/origin/develop']);
        }
      },
      TEST_TIMEOUT_MS,
    );

    (process.platform === 'win32' ? it.skip : it).each([
      ['worktree', 'failed-command'],
      ['worktree', 'ref-advanced'],
      ['branch-info', 'failed-command'],
      ['branch-info', 'ref-advanced'],
    ] as const)(
      'reports retained Git state after native creation and a concurrent advance (%s, %s)',
      async (operation, outcome) => {
        const branch = `tracking-race-${operation}-${outcome}`;
        const ref = `refs/heads/${branch}`;
        const target = path.join(root, branch);
        const executable = path.join(root, `${branch}-git`);
        const marker = path.join(root, `${branch}-advanced`);
        const before = git(singleRepo, [
          'rev-parse',
          'refs/remotes/origin/develop',
        ]);
        const originalHead = git(singleRepo, ['symbolic-ref', 'HEAD']);
        const advanced = git(singleRepo, [
          'commit-tree',
          'main^{tree}',
          '-p',
          before,
          '-m',
          'Advance during tracking',
        ]);
        const previous = process.env.CANOPY_GIT_EXECUTABLE;
        const configPattern = `^branch\\.${branch}\\.`;
        git(singleRepo, [
          'config',
          `branch.${branch}.description`,
          'Keep this description',
        ]);
        git(singleRepo, [
          'config',
          `branch.${branch}.remote`,
          'previous-remote',
        ]);
        git(singleRepo, [
          'config',
          '--add',
          `branch.${branch}.merge`,
          'refs/heads/previous-base',
        ]);
        git(singleRepo, [
          'config',
          '--add',
          `branch.${branch}.merge`,
          'refs/heads/second-base',
        ]);
        await writeFile(
          executable,
          `#!/bin/sh
case " $* " in
  *" branch ${branch} refs/remotes/origin/develop "*|*" worktree add -b ${branch} "*)
    if [ ! -f '${marker}' ]; then
      touch '${marker}'
      git "$@" || exit 16
      if [ '${operation}' = 'worktree' ]; then
        printf '%s\n' 'Keep these new files' > '${target}/keep-during-create.txt'
      fi
      git update-ref '${ref}' '${advanced}' '${before}' || exit 18
      if [ '${outcome}' = 'failed-command' ]; then exit 17; fi
      exit 0
    fi
    ;;
esac
exec git "$@"
`,
          { mode: 0o700 },
        );
        process.env.CANOPY_GIT_EXECUTABLE = executable;
        try {
          const create =
            operation === 'worktree'
              ? worktreeGit.createWorktreeFromStartPoint(
                  singleRepo,
                  target,
                  branch,
                  `${before}^{commit}`,
                  {
                    trackingRef: 'refs/remotes/origin/develop',
                  },
                )
              : createGitBranch(
                  worktreeGit.gitBranchWritePort(singleRepo),
                  branch,
                  'develop',
                  {
                    baseBranch: { branch: 'develop', remote: true },
                  },
                );
          const failure = await create.catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(Error);
          const expectedHead = operation === 'worktree' ? ref : originalHead;
          const message = failure instanceof Error ? failure.message : '';
          expect(message).toContain('Branch exists.');
          expect(message).toContain(
            `HEAD is on "${expectedHead.slice('refs/heads/'.length)}".`,
          );
          expect(message).toContain('Upstream is configured.');
          if (operation === 'worktree') {
            expect(message).toContain('Worktree exists.');
            expect(
              await readFile(
                path.join(target, 'keep-during-create.txt'),
                'utf8',
              ),
            ).toBe('Keep these new files\n');
          }
          expect(
            git(singleRepo, ['for-each-ref', '--format=%(objectname)', ref]),
          ).toBe(advanced);
          expect(
            git(singleRepo, ['config', '--get-regexp', configPattern]),
          ).toContain('Keep this description');
          expect(git(singleRepo, ['config', `branch.${branch}.remote`])).toBe(
            'origin',
          );
          expect(
            git(singleRepo, ['config', '--get-all', `branch.${branch}.merge`]),
          ).toBe(
            'refs/heads/previous-base\nrefs/heads/second-base\nrefs/heads/develop',
          );
          expect(git(singleRepo, ['symbolic-ref', 'HEAD'])).toBe(originalHead);
          if (operation === 'worktree') {
            expect(git(target, ['symbolic-ref', 'HEAD'])).toBe(ref);
            expect(
              git(singleRepo, ['worktree', 'list', '--porcelain']),
            ).toContain(target);
          }
        } finally {
          if (previous === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
          else process.env.CANOPY_GIT_EXECUTABLE = previous;
          if (
            operation === 'worktree' &&
            git(singleRepo, ['worktree', 'list', '--porcelain']).includes(
              target,
            )
          )
            git(singleRepo, ['worktree', 'remove', '--force', target]);
          git(singleRepo, ['update-ref', '-d', ref]);
          git(singleRepo, ['config', '--remove-section', `branch.${branch}`]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'preserves Git upstream and rebase policy for an explicit remote branch',
      async () => {
        git(singleRepo, ['config', 'branch.autoSetupRebase', 'remote']);
        try {
          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName: 'feature/remote-rebase' },
            base: { kind: 'branch', baseBranch: 'remote:develop' },
          });
          const checkout = getWorktreeDir(SINGLE, record.worktreeId);
          expect(
            git(checkout, ['rev-parse', '--symbolic-full-name', '@{upstream}']),
          ).toBe('refs/remotes/origin/develop');
          expect(
            git(checkout, ['config', 'branch.feature/remote-rebase.rebase']),
          ).toBe('true');
        } finally {
          git(singleRepo, ['config', '--unset', 'branch.autoSetupRebase']);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'creates from a literal refs-prefixed branch name on legacy and Portal paths',
      async () => {
        const branchName = 'refs/heads/develop';
        const fullRef = `refs/heads/${branchName}`;
        const commit = git(singleRepo, [
          'commit-tree',
          'main^{tree}',
          '-m',
          'Literal branch commit',
        ]);
        git(singleRepo, ['update-ref', fullRef, commit]);
        try {
          const ordinaryCommit = git(singleRepo, ['rev-parse', 'develop']);
          const cases = [
            {
              name: 'legacy',
              baseBranch: branchName,
              expectedBranch: branchName,
              expectedCommit: commit,
            },
            {
              name: 'portal-literal',
              baseBranch: fullRef,
              expectedBranch: branchName,
              expectedCommit: commit,
            },
            {
              name: 'portal-ordinary',
              baseBranch: branchName,
              expectedBranch: 'develop',
              expectedCommit: ordinaryCommit,
            },
          ];
          for (const {
            name,
            baseBranch,
            expectedBranch,
            expectedCommit,
          } of cases) {
            const { record } = await createWorktreeFromSelection({
              workspaceId: SINGLE,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName: `feature/from-${name}` },
              base: { kind: 'branch', baseBranch },
              ...(name !== 'legacy' ? { baseBranchIsQualified: true } : {}),
            });
            expect(record.trackedBaseBranch).toBe(expectedBranch);
            expect(
              git(getWorktreeDir(SINGLE, record.worktreeId), [
                'rev-parse',
                'HEAD',
              ]),
            ).toBe(expectedCommit);
          }
        } finally {
          git(singleRepo, ['update-ref', '-d', fullRef]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'checks out an existing branch and still tracks a base branch',
      async () => {
        git(singleRepo, ['branch', 'feature/existing', 'main']);

        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'existing', branchName: 'feature/existing' },
          base: { kind: 'branch', baseBranch: 'main' },
        });

        expect(record).toMatchObject({
          branchName: 'feature/existing',
          trackedBaseBranch: 'main',
        });
        await expectRecordPersisted(SINGLE, record);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'creates a suggested branch that does not exist yet',
      async () => {
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'suggested', branchName: 'feature/suggested' },
          base: { kind: 'repository-default' },
        });

        expect(record.branchName).toBe('feature/suggested');
        await expectRecordPersisted(SINGLE, record);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses a suggested branch checked out elsewhere before reserving, so a retry is not refused as in use',
      async () => {
        const suffix = path.basename(process.env.CANOPY_DATA_DIR ?? '');
        const branchName = `feature/held-${suffix}`;
        const holder = path.join(root, `holder-${suffix}`);
        git(singleRepo, ['worktree', 'add', '-q', '-b', branchName, holder]);
        try {
          const refusal: unknown = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'suggested', branchName },
            base: { kind: 'repository-default' },
            deferGitSetup: true,
          }).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(refusal).toMatchObject({ reason: 'branch-checked-out' });
          expect(refusal instanceof Error ? refusal.message : '').toContain(
            `Branch "${branchName}" is already checked out at `,
          );
          expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);

          git(holder, ['checkout', '-q', '--detach']);
          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'suggested', branchName },
            base: { kind: 'repository-default' },
          });
          expect(record.branchName).toBe(branchName);
          await expectRecordPersisted(SINGLE, record);
        } finally {
          git(singleRepo, ['worktree', 'remove', '--force', holder]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "tracks a base worktree's current branch",
      async () => {
        const base = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'feature/base' },
          base: { kind: 'repository-default' },
        });

        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'worktree', baseWorktreeId: base.record.worktreeId },
        });

        expect(record.trackedBaseBranch).toBe('feature/base');
        await expectRecordPersisted(SINGLE, record);
        const rows = await readWorkspaceWorktrees(SINGLE);
        expect(rows.map((row) => row.uuid)).toEqual([
          record.worktreeId,
          base.record.worktreeId,
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'returns the git-pending reservation and promotes it after deferred setup',
      async () => {
        let settled: (outcome: string) => void = () => {};
        const setupSettled = new Promise<string>((resolve) => {
          settled = resolve;
        });

        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'feature/deferred' },
          base: { kind: 'branch', baseBranch: 'main' },
          deferGitSetup: true,
          onGitSetupSettled: (event) => settled(event.outcome),
        });

        expect(record).toMatchObject({
          branchName: 'feature/deferred',
          setupPhase: 'git-pending',
          trackedBaseBranch: 'main',
        });
        const reserved = projectWorktreeCreationRecord(
          await persistedRow(SINGLE, record.worktreeId),
        );
        expect({ ...reserved, setupPhase: 'git-pending' }).toEqual(record);

        await expect(setupSettled).resolves.toBe('ready');
        await expectRecordPersisted(SINGLE, {
          ...record,
          setupPhase: 'git-ready',
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'files the new worktree in the requested sidebar group',
      async () => {
        initializeSidebarItemGroups();
        try {
          const existing = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          });
          const group = {
            id: 'grp-review',
            name: 'Review',
            color: 'neutral',
            collapsed: false,
            memberIds: [existing.record.worktreeId],
          };
          await writeJson(getSidebarItemGroupsFilePath(SINGLE), {
            version: 1,
            groups: [group],
          });

          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            sidebarItemGroupId: 'grp-review',
          });

          await expectRecordPersisted(SINGLE, record);
          const groups: unknown = JSON.parse(
            await readFile(getSidebarItemGroupsFilePath(SINGLE), 'utf8'),
          );
          expect(groups).toEqual({
            version: 1,
            groups: [
              {
                ...group,
                memberIds: [existing.record.worktreeId, record.worktreeId],
              },
            ],
          });
        } finally {
          setWorktreeRegistryReconciler((_workspaceId, _current, next) =>
            Promise.resolve({ rows: next }),
          );
        }
      },
      TEST_TIMEOUT_MS,
    );

    it('refuses a per-repository base before reserving anything', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'per-repository', baseBranches: { app: 'main' } },
        }),
      ).rejects.toMatchObject({
        reason: 'invalid-selection',
        message:
          'baseBranchesByRepo is only supported for multi-repository projects',
      });
      expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);
    });

    it('refuses a workspace of the other kind with the existing message', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        }),
      ).rejects.toMatchObject({
        reason: 'unsupported-workspace',
        message: `Project ${MULTI} is not a single-repo project`,
      });
      expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
    });

    it('refuses as settings unavailable, keeping the cause, when the project read is not authoritative', async () => {
      const held = new W5AuthorityUnreachableError('refused', 'held');
      const read = jest
        .spyOn(workspacePersistence.getWorkspaceManifestRepository(), 'read')
        .mockResolvedValue({ authority: 'unreadable', error: held });
      try {
        const refusal: unknown = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        }).catch((error: unknown) => error);
        expect(refusal).toMatchObject({
          reason: 'configuration-unavailable',
          message: W5_UNREACHABLE_READ_MESSAGE,
          cause: held,
        });
        expect(toAppError(refusal)).toMatchObject({
          code: 'external.service_unavailable',
        });
      } finally {
        read.mockRestore();
      }
      expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);
    });

    it('denies the read-only shared-container scope before reading it', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        }),
      ).rejects.toMatchObject({
        reason: 'read-only-scope',
        message: 'Shared-container recipient workspaces are read-only',
      });
    });
  });

  describe('worktree metadata update and move (CAN-4097)', () => {
    function row(fields: Partial<WorktreeData> = {}): WorktreeData {
      const uuid = randomUUID();
      return {
        uuid,
        displayName: `row-${uuid.slice(0, 8)}`,
        branchName: `feature/${uuid.slice(0, 8)}`,
        createdAt: '2026-12-01T00:00:00.000Z',
        ...fields,
      };
    }
    const listBytes = (): Promise<string> =>
      readFile(getWorkspaceWorktreesFilePath(SINGLE), 'utf8');
    const order = async (): Promise<string[]> =>
      (await readWorkspaceWorktrees(SINGLE)).map((entry) => entry.uuid);

    it.each<[string, Record<string, unknown>, string]>([
      [
        'an unknown patch field',
        { patch: { status: 'done' } },
        'Unknown worktree patch field',
      ],
      [
        'an unknown request field',
        { patch: { pinned: true }, chatId: 'chat' },
        'Invalid worktree update request',
      ],
      [
        'a label that is not text',
        { patch: { label: 5 } },
        'Invalid worktree label',
      ],
      [
        'a hidden state that is not a boolean',
        { patch: { hidden: 'yes' } },
        'Invalid worktree hidden state',
      ],
      [
        'a pinned state that is not a boolean',
        { patch: { pinned: 1 } },
        'Invalid worktree pinned state',
      ],
      [
        'an unknown grouping override',
        { patch: { branchGroupingOverride: 'stack' } },
        'Invalid worktree branch grouping override',
      ],
      [
        'a blank base branch',
        { patch: { trackedBaseBranch: '  ' } },
        'baseBranch is required.',
      ],
      [
        'a blank per-repository base',
        { patch: { trackedRepoBaseBranches: { app: '' } } },
        'baseBranch is required.',
      ],
      [
        'per-repository bases that are not a record',
        { patch: { trackedRepoBaseBranches: ['main'] } },
        'Invalid per-repository base branches',
      ],
      [
        'a per-repository base key',
        { patch: { trackedRepoBaseBranches: { Repo_A: 'main' } } },
        'Invalid repoId: must be lowercase alphanumeric with hyphens',
      ],
      [
        'an empty patch',
        { patch: {} },
        'A worktree update needs at least one field',
      ],
    ])(
      'refuses %s before writing anything',
      async (_case, request, message) => {
        const target = row();
        await writeWorkspaceWorktrees(SINGLE, [target]);
        const before = await listBytes();
        await expect(
          updateWorktree({
            workspaceId: SINGLE,
            worktreeId: target.uuid,
            ...request,
          } as never),
        ).rejects.toMatchObject({ reason: 'invalid-patch', message });
        expect(await listBytes()).toBe(before);
      },
    );

    it.each<[string, Record<string, unknown>]>([
      ['a worktree id', { worktreeId: 'Bad Id', patch: { pinned: true } }],
      [
        'a worktree order entry',
        { patch: { pinned: true }, worktreeOrder: ['Bad Id'] },
      ],
    ])(
      'refuses an invalid identifier in %s before writing anything',
      async (_case, request) => {
        const target = row();
        await writeWorkspaceWorktrees(SINGLE, [target]);
        const before = await listBytes();
        await expect(
          updateWorktree({
            workspaceId: SINGLE,
            worktreeId: target.uuid,
            ...request,
          } as never),
        ).rejects.toBeInstanceOf(IdentifierValidationError);
        expect(await listBytes()).toBe(before);
      },
    );

    it('denies the read-only shared-container scope for update and move', async () => {
      await expect(
        updateWorktree({
          workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          worktreeId: 'any-row',
          patch: { pinned: true },
        }),
      ).rejects.toMatchObject({ reason: 'read-only-scope' });
      await expect(
        moveWorktree({
          workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          activeWorktreeId: 'any-row',
          overWorktreeId: 'other-row',
        }),
      ).rejects.toMatchObject({ reason: 'read-only-scope' });
    });

    it.each<
      [
        string,
        Partial<WorktreeData>,
        Record<string, unknown>,
        Partial<WorktreeData>,
        (keyof WorktreeData)[],
      ]
    >([
      [
        'sets a trimmed label and ends automatic naming',
        { label: 'old', labelSource: 'generated', labelProvisional: true },
        { label: '  Docs  ' },
        { label: 'Docs' },
        ['labelSource', 'labelProvisional'],
      ],
      [
        'clears a label and records the manual choice',
        { label: 'Docs' },
        { label: null },
        { labelSource: 'manual' },
        ['label'],
      ],
      [
        'clears a generated name and stops automatic naming',
        { labelSource: 'generated', labelProvisional: true },
        { label: '' },
        { labelSource: 'manual' },
        ['labelProvisional'],
      ],
      [
        'shows a hidden row by dropping the key',
        { hidden: true },
        { hidden: false },
        {},
        ['hidden'],
      ],
      ['pins a row', {}, { pinned: true }, { pinned: true }, []],
      [
        'clears the grouping override',
        { branchGroupingOverride: 'group' },
        { branchGroupingOverride: null },
        {},
        ['branchGroupingOverride'],
      ],
      [
        'keeps a cleared base as null',
        { trackedBaseBranch: 'main' },
        { trackedBaseBranch: null },
        { trackedBaseBranch: null },
        [],
      ],
      [
        'sets a trimmed base and drops the merge-retarget parent',
        { branchGroupingParentWorktreeId: 'parent-row' },
        { trackedBaseBranch: ' develop ' },
        { trackedBaseBranch: 'develop' },
        ['branchGroupingParentWorktreeId'],
      ],
      [
        'drops the per-repository map when its last base clears',
        { trackedRepoBaseBranches: { app: 'main' } },
        { trackedRepoBaseBranches: { app: null } },
        {},
        ['trackedRepoBaseBranches'],
      ],
      [
        'sets the workspace root base by its synthetic repository id',
        {},
        { trackedRepoBaseBranches: { __workspace_root__: 'develop' } },
        { trackedRepoBaseBranches: { __workspace_root__: 'develop' } },
        [],
      ],
    ])('%s', async (_case, seed, patch, set, unset) => {
      const target = row(seed);
      await writeWorkspaceWorktrees(SINGLE, [target]);
      const before = await persistedRow(SINGLE, target.uuid);
      const outcome = await updateWorktree({
        workspaceId: SINGLE,
        worktreeId: target.uuid,
        patch,
      });
      const want: Partial<WorktreeData> = { ...before, ...set };
      for (const key of unset) delete want[key];
      const after = await persistedRow(SINGLE, target.uuid);
      expect(after).toEqual(want);
      expect(outcome).toEqual({ worktree: after, changed: true });
    });

    it.each<[string, Partial<WorktreeData>, Record<string, unknown>]>([
      [
        'a patch that matches the row',
        { label: 'Docs', pinned: true },
        { label: 'Docs', pinned: true },
      ],
      ['clearing a label the row never had', {}, { label: null }],
      ['unpinning a row that is not pinned', {}, { pinned: false }],
    ])(
      'reports no change and writes nothing for %s',
      async (_case, seed, patch) => {
        const target = row(seed);
        await writeWorkspaceWorktrees(SINGLE, [target]);
        const before = await listBytes();
        const outcome = await updateWorktree({
          workspaceId: SINGLE,
          worktreeId: target.uuid,
          patch,
        });
        expect(outcome.changed).toBe(false);
        expect(outcome.worktree).toEqual(
          await persistedRow(SINGLE, target.uuid),
        );
        expect(await listBytes()).toBe(before);
      },
    );

    it('applies the grouping order in the same write, ignoring unknown ids', async () => {
      const [a, b, c] = [row(), row(), row()];
      await writeWorkspaceWorktrees(SINGLE, [a, b, c]);
      await updateWorktree({
        workspaceId: SINGLE,
        worktreeId: b.uuid,
        patch: { branchGroupingOverride: 'ungroup' },
        worktreeOrder: [c.uuid, 'gone-row', b.uuid, a.uuid],
      });
      expect(await order()).toEqual([c.uuid, b.uuid, a.uuid]);
      expect((await persistedRow(SINGLE, b.uuid)).branchGroupingOverride).toBe(
        'ungroup',
      );
    });

    it.each<[string, Partial<WorktreeUpdateRequest>]>([
      ['an unknown worktree', { worktreeId: 'gone-row' }],
      [
        'another incarnation of the row',
        { expectedCreatedAt: '2026-11-30T00:00:00.000Z' },
      ],
    ])('refuses %s as not found, writing nothing', async (_case, fields) => {
      const target = row();
      await writeWorkspaceWorktrees(SINGLE, [target]);
      const before = await listBytes();
      await expect(
        updateWorktree({
          workspaceId: SINGLE,
          worktreeId: target.uuid,
          patch: { pinned: true },
          ...fields,
        }),
      ).rejects.toMatchObject({ reason: 'not-found' });
      expect(await listBytes()).toBe(before);
    });

    it('replays a keyed update without writing, keyed by the admitted patch', async () => {
      const target = row();
      await writeWorkspaceWorktrees(SINGLE, [target]);
      const request = {
        workspaceId: SINGLE,
        worktreeId: target.uuid,
        patch: { trackedBaseBranch: ' develop ' },
        idempotencyKey: 'u0-update',
      };
      const first = await updateWorktree(request);
      await updateWorktree({
        workspaceId: SINGLE,
        worktreeId: target.uuid,
        patch: { trackedBaseBranch: 'main' },
      });
      const before = await listBytes();
      await expect(
        updateWorktree({ ...request, patch: { trackedBaseBranch: 'develop' } }),
      ).resolves.toEqual(first);
      expect(await listBytes()).toBe(before);
      expect((await persistedRow(SINGLE, target.uuid)).trackedBaseBranch).toBe(
        'main',
      );
      await expect(
        updateWorktree({ ...request, patch: { trackedBaseBranch: 'release' } }),
      ).rejects.toMatchObject({ reason: 'key-reused' });
      expect(await listBytes()).toBe(before);
    });

    it('moves a visible row and keeps hidden rows in their slots', async () => {
      const [a, hidden, b, c] = [row(), row({ hidden: true }), row(), row()];
      await writeWorkspaceWorktrees(SINGLE, [a, hidden, b, c]);
      await moveWorktree({
        workspaceId: SINGLE,
        activeWorktreeId: a.uuid,
        overWorktreeId: c.uuid,
        idempotencyKey: 'u0-move',
      });
      expect(await order()).toEqual([b.uuid, hidden.uuid, c.uuid, a.uuid]);
      const before = await listBytes();
      await moveWorktree({
        workspaceId: SINGLE,
        activeWorktreeId: a.uuid,
        overWorktreeId: c.uuid,
        idempotencyKey: 'u0-move',
      });
      expect(await listBytes()).toBe(before);
    });

    it.each<
      [
        string,
        (
          rows: [WorktreeData, WorktreeData, WorktreeData],
        ) => Record<string, unknown>,
        Record<string, unknown>,
      ]
    >([
      [
        'onto a hidden row as not found',
        ([a, hidden]): Record<string, unknown> => ({
          activeWorktreeId: a.uuid,
          overWorktreeId: hidden.uuid,
        }),
        { reason: 'not-found', message: 'Worktree to reorder was not found.' },
      ],
      [
        'with a group membership field',
        ([a, , b]): Record<string, unknown> => ({
          activeWorktreeId: a.uuid,
          overWorktreeId: b.uuid,
          sidebarItemGroupId: 'group-1',
        }),
        {
          reason: 'invalid-patch',
          message: 'Invalid worktree reorder request',
        },
      ],
    ])('refuses a move %s, writing nothing', async (_case, fields, refusal) => {
      const rows: [WorktreeData, WorktreeData, WorktreeData] = [
        row(),
        row({ hidden: true }),
        row(),
      ];
      await writeWorkspaceWorktrees(SINGLE, rows);
      const before = await listBytes();
      await expect(
        moveWorktree({ workspaceId: SINGLE, ...fields(rows) } as never),
      ).rejects.toMatchObject(refusal);
      expect(await listBytes()).toBe(before);
    });
  });

  describe('multi-repository', () => {
    const registerArchiveFixtures = (): void =>
      registerWorkspaceTypes(
        new Map([
          [SINGLE, 'single-repo'],
          [MULTI, 'multi-repo'],
        ]),
      );
    beforeEach(registerArchiveFixtures);
    afterEach(() => registerWorkspaceTypes(new Map()));

    it(
      'persists per-repository bases',
      async () => {
        const outcome = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'feature/stack' },
          base: {
            kind: 'per-repository',
            baseBranches: { api: 'main', web: 'develop' },
          },
        });

        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(outcome.record).toMatchObject({
          branchName: 'feature/stack',
          setupPhase: 'git-ready',
          trackedBaseBranch: null,
          trackedRepoBaseBranches: { api: 'main', web: 'develop' },
          includedRepoIds: null,
        });
        await expectRecordPersisted(MULTI, outcome.record);
        for (const [repoId, repoPath, base] of [
          ['api', apiRepo, 'main'],
          ['web', webRepo, 'develop'],
        ]) {
          const checkout = getWorkspaceWorktreeRepoDir(
            MULTI,
            outcome.record.worktreeId,
            repoId,
          );
          expect(git(checkout, ['branch', '--show-current'])).toBe(
            'feature/stack',
          );
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
            git(repoPath, ['rev-parse', base]),
          );
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'resolves one base branch for every repository',
      async () => {
        const outcome = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });

        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(outcome.record.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          web: 'develop',
        });
        await expectRecordPersisted(MULTI, outcome.record);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'scopes the checkout to the included repositories',
      async () => {
        const outcome = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          includedRepoIds: ['web'],
        });

        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(outcome.record.includedRepoIds).toEqual(['web']);
        await expectRecordPersisted(MULTI, outcome.record);
        const repos = await readdir(
          path.dirname(
            getWorkspaceWorktreeRepoDir(
              MULTI,
              outcome.record.worktreeId,
              'web',
            ),
          ),
        );
        expect(repos).toEqual(['web']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses a project that became organization-owned before the reservation, and frees the key',
      async () => {
        const read = workspacePersistence.readWorkspaceOwnership;
        let calls = 0;
        const ownership = jest
          .spyOn(workspacePersistence, 'readWorkspaceOwnership')
          .mockImplementation(async (workspaceId) => {
            calls += 1;
            const current = await read(workspaceId);
            return calls > 2 && current.authority === 'ok'
              ? {
                  ...current,
                  owner: {
                    type: 'organization',
                    organizationId: 'org-1',
                    projectId: 'project-1',
                    instanceId: 'instance-1',
                    bindingGeneration: 1,
                  },
                }
              : current;
          });
        const request = {
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'converted' },
          base: { kind: 'repository-default' },
          idempotencyKey: 'converted-mid-create',
        } as const;
        try {
          await expect(
            createWorktreeFromSelection(request),
          ).rejects.toMatchObject({ reason: 'configuration-unavailable' });
          expect(calls).toBe(3);
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
          expect(git(apiRepo, ['branch', '--list', 'converted'])).toBe('');
        } finally {
          ownership.mockRestore();
        }
        const outcome = await createWorktreeFromSelection(request);
        expect(outcome.status).toBe('created');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'leaves the row recovery-required, untyped, when ownership turns unreadable before promotion',
      async () => {
        const read = workspacePersistence.readWorkspaceOwnership;
        let calls = 0;
        const ownership = jest
          .spyOn(workspacePersistence, 'readWorkspaceOwnership')
          .mockImplementation(async (workspaceId) => {
            calls += 1;
            return calls > 3 ? { authority: 'unreadable' } : read(workspaceId);
          });
        let failure: unknown;
        try {
          await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'new', branchName: 'owner-after-checkout' },
            base: { kind: 'repository-default' },
            idempotencyKey: 'owner-after-checkout',
          }).catch((error: unknown) => {
            failure = error;
          });
        } finally {
          ownership.mockRestore();
        }
        expect(calls).toBeGreaterThanOrEqual(4);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toHaveProperty('reason');
        const rows = await readWorkspaceWorktrees(MULTI);
        expect(rows).toHaveLength(1);
        expect(rows[0].setupPhase).not.toBe('git-ready');
        expect(rows[0].creation?.state).toBe('recovery-required');
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['removed', ['api']],
      ['added', ['api', 'web', 'docs']],
    ] as const)(
      'leaves the row recovery-required when a repository is %s before promotion',
      async (change, ids) => {
        const paths: Record<string, string> = {
          api: apiRepo,
          web: webRepo,
          docs: singleRepo,
        };
        const add = workerGitWorktreeAdapter.addCreatedWorktree;
        const config = getWorkspaceConfigPath(MULTI);
        const spy = jest
          .spyOn(workerGitWorktreeAdapter, 'addCreatedWorktree')
          .mockImplementation(async (...args) => {
            const added = await add(...args);
            await writeJson(config, {
              version: 1,
              type: 'multi-repo',
              repos: ids.map((id) => ({ id, name: id, repoPath: paths[id] })),
            });
            return added;
          });
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'new', branchName: `member-${change}` },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toThrow("This project's repositories changed");
        } finally {
          spy.mockRestore();
        }
        const rows = await readWorkspaceWorktrees(MULTI);
        expect(rows).toHaveLength(1);
        expect(rows[0].setupPhase).not.toBe('git-ready');
        expect(rows[0].creation?.state).toBe('recovery-required');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'never creates an existing branch again from the default when it is deleted before its checkout',
      async () => {
        const branch = `shared-${randomUUID().slice(0, 8)}`;
        git(apiRepo, ['branch', branch]);
        git(webRepo, ['commit', '-q', '--allow-empty', '-m', 'web only']);
        git(webRepo, ['branch', branch]);
        git(webRepo, ['reset', '-q', '--hard', 'HEAD~1']);
        const fetch = worktreeGit.fetchOrigin;
        let webFetches = 0;
        const spy = jest
          .spyOn(worktreeGit, 'fetchOrigin')
          .mockImplementation(async (repoPath, ...rest) => {
            if (
              path.resolve(repoPath) === path.resolve(webRepo) &&
              ++webFetches === 2
            )
              git(webRepo, ['branch', '-D', branch]);
            return fetch(repoPath, ...rest);
          });
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toThrow('is gone now');
        } finally {
          spy.mockRestore();
        }
        expect(git(webRepo, ['branch', '--list', branch])).toBe('');
        const rows = await readWorkspaceWorktrees(MULTI);
        expect(rows).toHaveLength(1);
        expect(rows[0].creation?.state).toBe('recovery-required');
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['succeeds', 'exec git-upload-pack "$@"', true],
      ['fails', 'exit 1', false],
    ] as const)(
      'runs one origin fetch for concurrent branch probes of a repository when it %s',
      async (_outcome, finish, originRefreshed) => {
        const logDir = await mkdtemp(path.join(root, 'upload-pack-'));
        const log = path.join(logDir, 'starts');
        const release = path.join(logDir, 'release');
        const script = path.join(logDir, 'upload-pack.sh');
        await writeFile(
          script,
          `#!/bin/sh\necho start >> '${log}'\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\n${finish}\n`,
          { mode: 0o755 },
        );
        git(webRepo, ['config', 'remote.origin.uploadpack', `'${script}'`]);
        const probes: Promise<unknown>[] = [];
        try {
          const first = readBranchFactsAfterFetch(webRepo, 'main');
          probes.push(first);
          let settled = false;
          void first.then(
            () => (settled = true),
            () => (settled = true),
          );
          const deadline = Date.now() + 10_000;
          while (!existsSync(log) && !settled && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          expect(existsSync(log)).toBe(true);
          const second = readBranchFactsAfterFetch(webRepo, 'main');
          probes.push(second);
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await writeFile(release, '');
          const facts = { local: true, remote: true, originRefreshed };
          await expect(Promise.all([first, second])).resolves.toEqual([
            facts,
            facts,
          ]);
          const starts = await readFile(log, 'utf8');
          expect(starts.trim().split('\n')).toEqual(['start']);
        } finally {
          await writeFile(release, '');
          await Promise.allSettled(probes);
          git(webRepo, ['config', '--unset', 'remote.origin.uploadpack']);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses an existing branch no repository has before the key, and frees it',
      async () => {
        const branch = `nowhere-${randomUUID().slice(0, 8)}`;
        const request = {
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'existing', branchName: branch },
          base: { kind: 'repository-default' },
          idempotencyKey: `missing-${branch}`,
        } as const;
        await expect(
          createWorktreeFromSelection(request),
        ).rejects.toMatchObject({ reason: 'branch-not-found' });
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        for (const repo of [apiRepo, webRepo])
          expect(git(repo, ['branch', '--list', branch])).toBe('');
        git(apiRepo, ['branch', branch]);
        const outcome = await createWorktreeFromSelection(request);
        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(outcome.record.branchName).toBe(branch);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses an existing branch with no origin to refresh, bounded as core-daemon',
      async () => {
        const branch = `offline-${randomUUID().slice(0, 8)}`;
        const fetch = jest
          .spyOn(worktreeGit, 'fetchOrigin')
          .mockRejectedValue(new Error('offline'));
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toMatchObject({
            reason: 'branch-not-found',
            message: `Branch "${branch}" was not found, and origin could not be refreshed`,
          });
          expect(fetch).toHaveBeenCalledTimes(2);
          for (const [, options] of fetch.mock.calls)
            expect(options).toMatchObject({
              nonInteractive: true,
              timeoutMs: FETCH_TIMEOUT_MS,
            });
        } finally {
          fetch.mockRestore();
        }
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    function stallAdmissionFetches(): {
      timer: jest.SpyInstance;
      restore: () => void;
    } {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => timeout(ms === FETCH_TIMEOUT_MS ? 20 : ms));
      const fetchOrigin = worktreeGit.fetchOrigin;
      const fetch = jest
        .spyOn(worktreeGit, 'fetchOrigin')
        .mockImplementation(async (repoPath, options) => {
          const signal = options?.signal;
          if (options?.timeoutMs !== FETCH_TIMEOUT_MS || !signal)
            return fetchOrigin(repoPath, options);
          return new Promise<void>((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(new Error('fetch timed out', { cause: signal.reason })),
            ),
          );
        });
      return {
        timer,
        restore: () => {
          fetch.mockRestore();
          timer.mockRestore();
        },
      };
    }

    it(
      "creates from the refs present when a repository's fetch outlasts its bound",
      async () => {
        const branch = `slow-${randomUUID().slice(0, 8)}`;
        git(apiRepo, ['branch', branch]);
        git(webRepo, ['branch', branch]);
        const stalled = stallAdmissionFetches();
        let outcome: Awaited<ReturnType<typeof createWorktreeFromSelection>>;
        try {
          outcome = await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'existing', branchName: branch },
            base: { kind: 'repository-default' },
          });
          expect(stalled.timer).toHaveBeenCalledWith(FETCH_TIMEOUT_MS);
        } finally {
          stalled.restore();
        }
        if (outcome.status !== 'created') throw new Error('Expected a create');
        for (const [repo, repoPath] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const)
          expect(
            git(
              getWorkspaceWorktreeRepoDir(
                MULTI,
                outcome.record.worktreeId,
                repo,
              ),
              ['rev-parse', 'HEAD'],
            ),
          ).toBe(git(repoPath, ['rev-parse', branch]));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses an existing branch a repository lacks when its fetch outlasts its bound',
      async () => {
        const branch = `slow-unchecked-${randomUUID().slice(0, 8)}`;
        git(apiRepo, ['branch', branch]);
        const stalled = stallAdmissionFetches();
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toMatchObject({
            reason: 'origin-unchecked',
            message: `Couldn't check origin for branch "${branch}" in "web". Try again when origin is reachable.`,
          });
          expect(stalled.timer).toHaveBeenCalledWith(FETCH_TIMEOUT_MS);
        } finally {
          stalled.restore();
        }
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        expect(git(webRepo, ['branch', '--list', branch])).toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    function failAdmissionFetch(repo: string): jest.SpyInstance {
      const fetchOrigin = worktreeGit.fetchOrigin;
      return jest
        .spyOn(worktreeGit, 'fetchOrigin')
        .mockImplementation(async (repoPath, options) => {
          if (repoPath === repo && options?.timeoutMs === FETCH_TIMEOUT_MS)
            throw new Error('origin unreachable');
          return fetchOrigin(repoPath, options);
        });
    }
    const originUnchecked = (
      branch: string,
    ): { reason: string; message: string } => ({
      reason: 'origin-unchecked',
      message: `Couldn't check origin for branch "${branch}" in "web". Try again when origin is reachable.`,
    });

    it(
      "refuses an existing branch a repository lacks while its origin couldn't be checked, before the key, and frees it",
      async () => {
        const branch = `unchecked-${randomUUID().slice(0, 8)}`;
        git(apiRepo, ['branch', branch]);
        const request = {
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'existing', branchName: branch },
          base: { kind: 'repository-default' },
          idempotencyKey: `unchecked-${branch}`,
        } as const;
        const fetch = failAdmissionFetch(webRepo);
        try {
          await expect(
            createWorktreeFromSelection(request),
          ).rejects.toMatchObject(originUnchecked(branch));
        } finally {
          fetch.mockRestore();
        }
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        expect(git(webRepo, ['branch', '--list', branch])).toBe('');
        const outcome = await createWorktreeFromSelection(request);
        if (outcome.status !== 'created') throw new Error('Expected a create');
        const checkout = (repo: 'api' | 'web'): string =>
          getWorkspaceWorktreeRepoDir(MULTI, outcome.record.worktreeId, repo);
        expect(git(checkout('api'), ['rev-parse', 'HEAD'])).toBe(
          git(apiRepo, ['rev-parse', branch]),
        );
        expect(git(checkout('web'), ['rev-parse', 'HEAD'])).toBe(
          git(webRepo, ['rev-parse', 'main']),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "refuses with a source repository an existing branch a member lacks while its origin couldn't be checked, before the key",
      async () => {
        await writeJson(getWorkspaceConfigPath(MULTI), {
          version: 1,
          type: 'multi-repo',
          sourceRepoPath: singleRepo,
          repos: [
            { id: 'api', name: 'api', repoPath: apiRepo },
            { id: 'web', name: 'web', repoPath: webRepo },
          ],
        });
        const branch = `unchecked-source-${randomUUID().slice(0, 8)}`;
        git(singleRepo, ['branch', branch]);
        git(apiRepo, ['branch', branch]);
        const fetch = failAdmissionFetch(webRepo);
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toMatchObject(originUnchecked(branch));
        } finally {
          fetch.mockRestore();
        }
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        expect(git(webRepo, ['branch', '--list', branch])).toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'makes an existing branch new in a repository with no origin, which has nothing to check',
      async () => {
        const branch = `no-origin-${randomUUID().slice(0, 8)}`;
        git(apiRepo, ['branch', branch]);
        const fetch = failAdmissionFetch(webRepo);
        const absent = jest
          .spyOn(worktreeGit, 'isOriginAbsent')
          .mockImplementation((repoPath) =>
            Promise.resolve(repoPath === webRepo),
          );
        let outcome: Awaited<ReturnType<typeof createWorktreeFromSelection>>;
        try {
          outcome = await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'existing', branchName: branch },
            base: { kind: 'repository-default' },
          });
          expect(absent).toHaveBeenCalledWith(webRepo);
        } finally {
          absent.mockRestore();
          fetch.mockRestore();
        }
        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(
          git(
            getWorkspaceWorktreeRepoDir(
              MULTI,
              outcome.record.worktreeId,
              'web',
            ),
            ['rev-parse', 'HEAD'],
          ),
        ).toBe(git(webRepo, ['rev-parse', 'main']));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses an existing branch no repository has without running any askpass helper when origin asks for credentials',
      async () => {
        const branch = `askpass-${randomUUID().slice(0, 8)}`;
        const ran = path.join(root, 'askpass-ran');
        const askpass = (name: string): string => {
          const script = path.join(root, `${name}-askpass.sh`);
          writeFileSync(
            script,
            `#!/bin/sh\necho ${name} >> '${ran}'\necho secret\n`,
            { mode: 0o755 },
          );
          return script;
        };
        let requests = 0;
        const server = createServer((_request, response) => {
          requests += 1;
          response.writeHead(401, {
            'WWW-Authenticate': 'Basic realm="golden"',
          });
          response.end();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const address = server.address();
        const port =
          typeof address === 'object' && address !== null ? address.port : 0;
        const globalConfig = path.join(root, 'askpass-empty-gitconfig');
        writeFileSync(globalConfig, '');
        const inherited = {
          GIT_ASKPASS: askpass('git'),
          SSH_ASKPASS: askpass('ssh'),
          SSH_ASKPASS_REQUIRE: 'force',
          GIT_CONFIG_GLOBAL: globalConfig,
          GIT_CONFIG_NOSYSTEM: '1',
        };
        const saved = Object.fromEntries(
          Object.keys(inherited).map((name) => [name, process.env[name]]),
        );
        for (const repo of [apiRepo, webRepo])
          git(repo, ['config', 'core.askPass', askpass('config')]);
        git(apiRepo, [
          'remote',
          'set-url',
          'origin',
          `http://127.0.0.1:${port}/api.git`,
        ]);
        const sshSeen = path.join(root, 'ssh-askpass-require');
        const ssh = path.join(root, 'record-ssh.sh');
        writeFileSync(
          ssh,
          `#!/bin/sh\necho "$SSH_ASKPASS_REQUIRE" >> '${sshSeen}'\nexit 255\n`,
          { mode: 0o755 },
        );
        git(webRepo, ['config', 'core.sshCommand', ssh]);
        git(webRepo, [
          'remote',
          'set-url',
          'origin',
          'ssh://git@golden.invalid/web.git',
        ]);
        Object.assign(process.env, inherited);
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toMatchObject({
            reason: 'branch-not-found',
            message: `Branch "${branch}" was not found, and origin could not be refreshed`,
          });
        } finally {
          for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
          for (const repo of [apiRepo, webRepo]) {
            git(repo, ['config', '--unset', 'core.askPass']);
            git(repo, ['remote', 'set-url', 'origin', `${repo}.git`]);
          }
          git(webRepo, ['config', '--unset', 'core.sshCommand']);
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        expect(requests).toBeGreaterThan(0);
        expect(existsSync(ran)).toBe(false);
        const seen = readFileSync(sshSeen, 'utf8').trim().split('\n');
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen)).toEqual(new Set(['never']));
        expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['an origin/ base', 'origin/develop', false],
      ['an exact remote base', 'remote:develop', false],
      ['a qualified remote base', 'refs/remotes/origin/develop', true],
    ] as const)(
      'resolves %s from the refs present without running any askpass helper when origin asks for credentials',
      async (_form, baseBranch, qualified) => {
        const originRef = 'refs/remotes/origin/develop';
        const ran = path.join(root, `base-askpass-ran-${randomUUID()}`);
        const askpass = (name: string): string => {
          const script = path.join(root, `base-${name}-askpass.sh`);
          writeFileSync(
            script,
            `#!/bin/sh\necho ${name} >> '${ran}'\necho secret\n`,
            { mode: 0o755 },
          );
          return script;
        };
        let requests = 0;
        const server = createServer((_request, response) => {
          requests += 1;
          response.writeHead(401, {
            'WWW-Authenticate': 'Basic realm="golden"',
          });
          response.end();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const address = server.address();
        const port =
          typeof address === 'object' && address !== null ? address.port : 0;
        const globalConfig = path.join(root, 'base-askpass-empty-gitconfig');
        writeFileSync(globalConfig, '');
        const inherited = {
          GIT_ASKPASS: askpass('git'),
          SSH_ASKPASS: askpass('ssh'),
          SSH_ASKPASS_REQUIRE: 'force',
          GIT_CONFIG_GLOBAL: globalConfig,
          GIT_CONFIG_NOSYSTEM: '1',
        };
        const saved = Object.fromEntries(
          Object.keys(inherited).map((name) => [name, process.env[name]]),
        );
        const savedOriginBase = git(singleRepo, ['rev-parse', originRef]);
        const presentBase = git(singleRepo, [
          'commit-tree',
          'main^{tree}',
          '-p',
          savedOriginBase,
          '-m',
          'Distinct origin base',
        ]);
        git(singleRepo, ['update-ref', originRef, presentBase]);
        expect(presentBase).not.toBe(git(singleRepo, ['rev-parse', 'main']));
        expect(presentBase).not.toBe(
          git(singleRepo, ['rev-parse', 'refs/heads/develop']),
        );
        git(singleRepo, ['config', 'core.askPass', askpass('config')]);
        git(singleRepo, [
          'remote',
          'set-url',
          'origin',
          `http://127.0.0.1:${port}/app.git`,
        ]);
        Object.assign(process.env, inherited);
        let worktreeId: string;
        try {
          ({
            record: { worktreeId },
          } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: {
              kind: 'new',
              branchName: `base-askpass-${randomUUID().slice(0, 8)}`,
            },
            base: { kind: 'branch', baseBranch },
            ...(qualified && { baseBranchIsQualified: true }),
          }));
        } finally {
          for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
          git(singleRepo, ['config', '--unset', 'core.askPass']);
          git(singleRepo, ['remote', 'set-url', 'origin', `${singleRepo}.git`]);
          git(singleRepo, ['update-ref', originRef, savedOriginBase]);
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        expect(requests).toBeGreaterThan(0);
        expect(existsSync(ran)).toBe(false);
        expect(
          git(getWorktreeDir(SINGLE, worktreeId), ['rev-parse', 'HEAD']),
        ).toBe(presentBase);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps the ordinary fetch freshness when an askpass-off fetch fails',
      async () => {
        const logDir = await mkdtemp(path.join(root, 'freshness-'));
        const log = path.join(logDir, 'starts');
        const script = path.join(logDir, 'upload-pack.sh');
        writeFileSync(
          script,
          `#!/bin/sh\necho "\${SSH_ASKPASS_REQUIRE:-ordinary}" >> '${log}'\n[ "$SSH_ASKPASS_REQUIRE" = never ] && exit 1\nexec git-upload-pack "$@"\n`,
          { mode: 0o755 },
        );
        git(webRepo, ['config', 'remote.origin.uploadpack', `'${script}'`]);
        const starts = async (): Promise<string[]> =>
          (await readFile(log, 'utf8')).trim().split('\n');
        try {
          await worktreeGit.fetchOrigin(webRepo);
          await expect(
            worktreeGit.fetchOrigin(webRepo, {
              nonInteractive: true,
              timeoutMs: FETCH_TIMEOUT_MS,
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
              dropAskpass: true,
            }),
          ).rejects.toThrow();
          await worktreeGit.fetchOrigin(webRepo, { ttlMs: 60_000 });
          expect(await starts()).toEqual(['ordinary', 'never']);
        } finally {
          git(webRepo, ['config', '--unset', 'remote.origin.uploadpack']);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses an existing branch another worktree has checked out, before the key',
      async () => {
        const branch = `held-${randomUUID().slice(0, 8)}`;
        const held = path.join(root, `held-${branch}`);
        git(webRepo, ['worktree', 'add', '-q', '-b', branch, held]);
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'existing', branchName: branch },
              base: { kind: 'repository-default' },
            }),
          ).rejects.toMatchObject({ reason: 'branch-checked-out' });
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
          expect(git(apiRepo, ['branch', '--list', branch])).toBe('');
        } finally {
          git(webRepo, ['worktree', 'remove', '--force', held]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['the readiness check', 1],
      ['admission', 2],
    ] as const)(
      'refuses unreadable ownership at %s as configuration-unavailable, and frees the key',
      async (_site, unreadableAt) => {
        const read = workspacePersistence.readWorkspaceOwnership;
        let calls = 0;
        const ownership = jest
          .spyOn(workspacePersistence, 'readWorkspaceOwnership')
          .mockImplementation(async (workspaceId) => {
            calls += 1;
            return calls === unreadableAt
              ? { authority: 'unreadable' }
              : read(workspaceId);
          });
        const request = {
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: `owner-${unreadableAt}` },
          base: { kind: 'repository-default' },
          idempotencyKey: `unreadable-owner-${unreadableAt}`,
        } as const;
        try {
          await expect(
            createWorktreeFromSelection(request),
          ).rejects.toMatchObject({ reason: 'configuration-unavailable' });
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        } finally {
          ownership.mockRestore();
        }
        const outcome = await createWorktreeFromSelection(request);
        expect(outcome.status).toBe('created');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "tracks a base worktree's per-repository branches",
      async () => {
        const base = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'feature/stack-base' },
          base: { kind: 'repository-default' },
        });
        if (base.status !== 'created') throw new Error('Expected a create');

        const outcome = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'worktree', baseWorktreeId: base.record.worktreeId },
        });

        if (outcome.status !== 'created') throw new Error('Expected a create');
        expect(outcome.record.trackedRepoBaseBranches).toEqual({
          api: 'feature/stack-base',
          web: 'feature/stack-base',
        });
        await expectRecordPersisted(MULTI, outcome.record);
      },
      TEST_TIMEOUT_MS,
    );

    describe('members sharing one repository', () => {
      beforeEach(async () => {
        await writeJson(getWorkspaceConfigPath(MULTI), {
          version: 1,
          type: 'multi-repo',
          repos: [
            { id: 'api', name: 'api', repoPath: apiRepo },
            { id: 'api-alias', name: 'api alias', repoPath: `${apiRepo}/` },
            { id: 'web', name: 'web', repoPath: webRepo },
          ],
        });
      });

      it(
        'creates one checkout per repository, checks healthy and archives it',
        async () => {
          const outcome = await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'new', branchName: 'feature/shared' },
            base: { kind: 'branch', baseBranch: 'develop' },
          });

          if (outcome.status !== 'created')
            throw new Error('Expected a create');
          const { worktreeId } = outcome.record;
          expect(outcome.record.trackedRepoBaseBranches).toEqual({
            api: 'develop',
            'api-alias': 'develop',
            web: 'develop',
          });
          await expectRecordPersisted(MULTI, outcome.record);
          const checkout = (repoId: string): string =>
            getWorkspaceWorktreeRepoDir(MULTI, worktreeId, repoId);
          expect(
            (await persistedRow(MULTI, worktreeId)).creation?.checkouts,
          ).toEqual([
            { repositoryPath: apiRepo, checkoutPath: checkout('api') },
            { repositoryPath: webRepo, checkoutPath: checkout('web') },
          ]);
          expect(await readdir(path.dirname(checkout('api')))).toEqual([
            'api',
            'web',
          ]);
          expect(git(checkout('api'), ['branch', '--show-current'])).toBe(
            'feature/shared',
          );
          expect(await validateWorktreeHealth(MULTI, worktreeId)).toBeNull();

          await archiveMultiRepoWorktree({
            workspaceId: MULTI,
            worktreeId,
            retainAsArchivedContainer: false,
          });
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
          for (const [repo, repoId] of [
            [apiRepo, 'api'],
            [webRepo, 'web'],
          ])
            expect(await registeredWorktrees(repo)).not.toContain(
              await canonicalizePossiblyMissingPath(checkout(repoId)),
            );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "places an included alias's checkout at its owner's folder",
        async () => {
          const outcome = await createWorktreeFromSelection({
            workspaceId: MULTI,
            workspaceKind: 'multi-repo',
            branch: { kind: 'default' },
            base: {
              kind: 'per-repository',
              baseBranches: { 'api-alias': 'develop' },
            },
            includedRepoIds: ['api-alias'],
          });

          if (outcome.status !== 'created')
            throw new Error('Expected a create');
          const { worktreeId } = outcome.record;
          expect(outcome.record).toMatchObject({
            includedRepoIds: ['api-alias'],
            trackedRepoBaseBranches: { 'api-alias': 'develop' },
          });
          await expectRecordPersisted(MULTI, outcome.record);
          const checkout = getWorkspaceWorktreeRepoDir(
            MULTI,
            worktreeId,
            'api',
          );
          expect(await readdir(path.dirname(checkout))).toEqual(['api']);
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
            git(apiRepo, ['rev-parse', 'develop']),
          );
          expect(await validateWorktreeHealth(MULTI, worktreeId)).toBeNull();
        },
        TEST_TIMEOUT_MS,
      );

      describe('archived while its deferred create is pending', () => {
        beforeEach(() => setDeleteBranchOnArchive(true));
        afterEach(() => setDeleteBranchOnArchive(false));

        it(
          'cancels the create, leaving nothing behind',
          async () => {
            const branchName = 'feature/archived-while-pending';
            const createWorktree = worktreeGit.createWorktree;
            const added: string[] = [];
            let bothHeld: () => void = () => {};
            const held = new Promise<void>((resolve) => {
              bothHeld = resolve;
            });
            let release: () => void = () => {};
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            const addSpy = jest
              .spyOn(worktreeGit, 'createWorktree')
              .mockImplementation(async (...args) => {
                added.push(args[1]);
                if (added.length === 2) bothHeld();
                await gate;
                return createWorktree(...args);
              });
            const withRemovalLock = worktreeGit.withWorktreeRemovalLock;
            const removed: Array<[string, string]> = [];
            const removalSpy = jest
              .spyOn(worktreeGit, 'withWorktreeRemovalLock')
              .mockImplementation((repoPath, operation) =>
                withRemovalLock(repoPath, (remove) =>
                  operation(async (worktreePath) => {
                    removed.push([repoPath, worktreePath]);
                    await remove(worktreePath);
                  }),
                ),
              );
            const deleteBranch = worktreeGit.deleteBranch;
            const deleted: Array<[string, string]> = [];
            const deleteSpy = jest
              .spyOn(worktreeGit, 'deleteBranch')
              .mockImplementation((repoPath, name, ...rest) => {
                deleted.push([path.resolve(repoPath), name]);
                return deleteBranch(repoPath, name, ...rest);
              });
            let settle: (outcome: string) => void = () => {};
            const settled = new Promise<string>((resolve) => {
              settle = resolve;
            });
            try {
              const outcome = await createWorktreeFromSelection({
                workspaceId: MULTI,
                workspaceKind: 'multi-repo',
                branch: { kind: 'new', branchName },
                base: { kind: 'repository-default' },
                deferGitSetup: true,
                onGitSetupSettled: (event) => settle(event.outcome),
              });
              if (outcome.status !== 'created')
                throw new Error('Expected a create');
              const { worktreeId } = outcome.record;
              await held;
              const owner = getWorkspaceWorktreeRepoDir(
                MULTI,
                worktreeId,
                'api',
              );
              const alias = getWorkspaceWorktreeRepoDir(
                MULTI,
                worktreeId,
                'api-alias',
              );
              const web = getWorkspaceWorktreeRepoDir(MULTI, worktreeId, 'web');
              const metadataDir = getWorktreeDataDir(MULTI, worktreeId);
              expect([...added].sort()).toEqual([owner, web].sort());
              await expect(lstat(alias)).rejects.toMatchObject({
                code: 'ENOENT',
              });

              await archiveMultiRepoWorktree({
                workspaceId: MULTI,
                worktreeId,
                retainAsArchivedContainer: false,
              });
              expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
              removed.length = 0;
              deleted.length = 0;
              release();

              await expect(settled).resolves.toBe('cancelled');
              expect([...removed].sort()).toEqual(
                [
                  [apiRepo, owner],
                  [webRepo, web],
                ].sort(),
              );
              expect([...deleted].sort()).toEqual(
                [
                  [path.resolve(apiRepo), branchName],
                  [path.resolve(webRepo), branchName],
                ].sort(),
              );
              expect(added).toHaveLength(2);
              expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
              for (const [repo, checkout] of [
                [apiRepo, owner],
                [webRepo, web],
              ]) {
                expect(await registeredWorktrees(repo)).not.toContain(
                  await canonicalizePossiblyMissingPath(checkout),
                );
                expect(git(repo, ['branch', '--list', branchName])).toBe('');
              }
              await expect(
                lstat(path.dirname(path.dirname(owner))),
              ).rejects.toMatchObject({ code: 'ENOENT' });
              await expect(lstat(metadataDir)).rejects.toMatchObject({
                code: 'ENOENT',
              });
            } finally {
              release();
              addSpy.mockRestore();
              removalSpy.mockRestore();
              deleteSpy.mockRestore();
            }
          },
          TEST_TIMEOUT_MS,
        );
      });
    });

    describe('a create archived while its deferred Git add is held', () => {
      beforeEach(async () => {
        await writeJson(getWorkspaceConfigPath(MULTI), {
          version: 1,
          type: 'multi-repo',
          sourceRepoPath: singleRepo,
          repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
        });
      });
      afterEach(() => setDeleteBranchOnArchive(false));

      async function failAfterCancellation(
        worktreeId: string,
        deleteBranch: boolean | undefined,
        onCancellation?: () => Promise<void>,
      ): Promise<void> {
        const { createdAt } = await persistedRow(SINGLE, worktreeId);
        const ref = { workspaceId: SINGLE, worktreeId, createdAt };
        const readConfig = workspacePersistence.readWorkspaceConfig;
        const spy = jest
          .spyOn(workspacePersistence, 'readWorkspaceConfig')
          .mockImplementation(async (id) => {
            if (id !== SINGLE || !isWorktreeSetupCancellationRequested(ref))
              return readConfig(id);
            spy.mockRestore();
            await onCancellation?.();
            return { ...(await readConfig(id)), repoPath: apiRepo };
          });
        try {
          await expect(
            archiveSingleRepoWorktree({
              workspaceId: SINGLE,
              worktreeId,
              retainAsArchivedContainer: false,
              deleteBranch,
              repoPath: singleRepo,
            }),
          ).rejects.toThrow('requested repository does not match');
        } finally {
          spy.mockRestore();
          registerArchiveFixtures();
        }
      }

      async function archiveDuringAdd({
        workspaceKind,
        holdRepo,
        branchName,
        existingBranch = false,
        deleteBranch: deleteBranchChoice,
        failedKeepFirst = false,
        archiveFails,
        afterSetupCleanup,
        afterAdd,
        withoutAddCommit = false,
      }: {
        workspaceKind: 'single-repo' | 'multi-repo';
        holdRepo: string;
        branchName: string;
        existingBranch?: boolean;
        deleteBranch?: boolean;
        failedKeepFirst?: boolean;
        archiveFails?:
          | 'before-row-removal'
          | 'after-setup-cleanup'
          | 'after-row-write'
          | 'after-row-removal';
        afterSetupCleanup?: () => void;
        afterAdd?: (repoPath: string, branch: string) => void;
        withoutAddCommit?: boolean;
      }): Promise<{
        settled: string;
        added: string[];
        deleted: string[];
      }> {
        const workspaceId = workspaceKind === 'single-repo' ? SINGLE : MULTI;
        const archive =
          workspaceKind === 'single-repo'
            ? archiveSingleRepoWorktree
            : archiveMultiRepoWorktree;
        const source = realpathSync(holdRepo);
        const createWorktree = worktreeGit.createWorktree;
        const added: string[] = [];
        let rootHeld: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          rootHeld = resolve;
        });
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const hold = async (repoPath: string): Promise<void> => {
          added.push(realpathSync(repoPath));
          if (realpathSync(repoPath) === source) {
            rootHeld();
            await gate;
          }
        };
        const addSpy = jest
          .spyOn(worktreeGit, 'createWorktree')
          .mockImplementation(async (...args) => {
            await hold(args[0]);
            const [repoPath, worktreePath, name, options = {}] = args;
            const { onAdded } = options;
            const branch = await createWorktree(
              repoPath,
              worktreePath,
              name,
              withoutAddCommit && onAdded
                ? {
                    ...options,
                    onAdded: (added): void =>
                      onAdded({ branch: added.branch, created: added.created }),
                  }
                : options,
            );
            afterAdd?.(repoPath, branch);
            return branch;
          });
        const addExisting = worktreeGit.createWorktreeForExistingBranch;
        const addExistingSpy = jest
          .spyOn(worktreeGit, 'createWorktreeForExistingBranch')
          .mockImplementation(async (...args) => {
            await hold(args[0]);
            return addExisting(...args);
          });
        const deleteBranch = worktreeGit.deleteBranch;
        const deleted: string[] = [];
        const deleteSpy = jest
          .spyOn(worktreeGit, 'deleteBranch')
          .mockImplementation((repoPath, name, ...rest) => {
            deleted.push(name);
            return deleteBranch(repoPath, name, ...rest);
          });
        let settle: (outcome: string) => void = () => {};
        const settled = new Promise<string>((resolve) => {
          settle = resolve;
        });
        const failureSpies: Array<{ mockRestore(): void }> = [];
        try {
          const outcome = await createWorktreeFromSelection({
            workspaceId,
            workspaceKind,
            branch: { kind: existingBranch ? 'existing' : 'new', branchName },
            base: { kind: 'repository-default' },
            deferGitSetup: true,
            onGitSetupSettled: (event) => settle(event.outcome),
          });
          if (outcome.status !== 'created')
            throw new Error('Expected a create');
          await Promise.race([
            held,
            settled.then((early) => {
              throw new Error(`Git setup settled ${early} before the held add`);
            }),
          ]);
          if (failedKeepFirst)
            await failAfterCancellation(outcome.record.worktreeId, false);
          const failure = new Error('Simulated archive failure');
          if (archiveFails === 'after-setup-cleanup' || afterSetupCleanup) {
            const symlinks =
              adhocMultiRepoWorkspaces.cleanupCompatibilitySymlinks;
            failureSpies.push(
              jest
                .spyOn(adhocMultiRepoWorkspaces, 'cleanupCompatibilitySymlinks')
                .mockImplementationOnce(async (...args) => {
                  release();
                  await settled;
                  afterSetupCleanup?.();
                  return symlinks(...args);
                }),
            );
          }
          if (
            archiveFails === 'before-row-removal' ||
            archiveFails === 'after-setup-cleanup'
          ) {
            failureSpies.push(
              jest
                .spyOn(workspacePersistence, 'removeWorkspaceWorktrees')
                .mockRejectedValueOnce(failure),
            );
          }
          if (archiveFails === 'after-row-write') {
            const removeRow =
              worktreeCreationDecisionPort.applyReservedWorktreeRemoval;
            failureSpies.push(
              jest
                .spyOn(
                  worktreeCreationDecisionPort,
                  'applyReservedWorktreeRemoval',
                )
                .mockImplementationOnce(async (...args) => {
                  await removeRow(...args);
                  throw failure;
                }),
            );
          }
          if (archiveFails === 'after-row-removal') {
            failureSpies.push(
              jest
                .spyOn(worktreeGitSetup, 'endWorktreeGitSetup')
                .mockImplementationOnce(() => {
                  throw failure;
                }),
            );
          }
          const archived = archive({
            workspaceId,
            worktreeId: outcome.record.worktreeId,
            retainAsArchivedContainer: false,
            ...(deleteBranchChoice === undefined
              ? {}
              : { deleteBranch: deleteBranchChoice }),
          });
          if (archiveFails) {
            await expect(archived).rejects.toThrow(failure.message);
          } else {
            await archived;
            deleted.length = 0;
          }
          release();
          const result = { settled: await settled, added, deleted };
          await settleDetachedWork();
          return result;
        } finally {
          for (const spy of failureSpies) spy.mockRestore();
          release();
          addSpy.mockRestore();
          addExistingSpy.mockRestore();
          deleteSpy.mockRestore();
        }
      }

      it(
        'deletes the root branch it added under the delete-branch preference',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/root-cancelled';
          const { settled, added, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
          });
          expect(settled).toBe('cancelled');
          expect(added).toEqual([realpathSync(singleRepo)]);
          expect(deleted).toEqual([branchName]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
          expect(git(singleRepo, ['worktree', 'list'])).not.toContain(
            branchName,
          );
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps the root branch without the delete-branch preference',
        async () => {
          await setDeleteBranchOnArchive(false);
          const branchName = 'feature/root-cancelled-kept';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toContain(
            branchName,
          );
          expect(git(singleRepo, ['worktree', 'list'])).not.toContain(
            branchName,
          );
        },
        TEST_TIMEOUT_MS,
      );

      it.each([
        {
          added: 'a source-backed root',
          workspaceKind: 'multi-repo' as const,
          sourced: true,
          repo: (): string => singleRepo,
        },
        {
          added: 'a member after the root',
          workspaceKind: 'multi-repo' as const,
          sourced: false,
          repo: (): string => apiRepo,
        },
        {
          added: 'a single-repo checkout',
          workspaceKind: 'single-repo' as const,
          sourced: false,
          repo: (): string => singleRepo,
        },
      ])(
        'keeps the branch of $added when the archive asks to keep it',
        async ({ workspaceKind, sourced, repo }) => {
          await setDeleteBranchOnArchive(true);
          if (!sourced) {
            await writeJson(getWorkspaceConfigPath(MULTI), {
              version: 1,
              type: 'multi-repo',
              repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
            });
          }
          const branchName = `feature/kept-by-request-${workspaceKind}-${sourced}`;
          const { settled, added, deleted } = await archiveDuringAdd({
            workspaceKind,
            holdRepo: repo(),
            branchName,
            deleteBranch: false,
          });
          expect(settled).toBe('cancelled');
          expect(added).toEqual([realpathSync(repo())]);
          expect(deleted).toEqual([]);
          expect(git(repo(), ['branch', '--list', branchName])).toContain(
            branchName,
          );
          expect(git(repo(), ['worktree', 'list'])).not.toContain(branchName);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        "keeps a branch moved after its add to a merged commit, comparing the add's own commit",
        async () => {
          await setDeleteBranchOnArchive(true);
          const repo = createRepository(path.join(root, 'repos'), 'moved-tip');
          const earlier = git(repo, ['rev-parse', 'HEAD']).trim();
          git(repo, ['commit', '-q', '--allow-empty', '-m', 'later']);
          git(repo, ['push', '-q', 'origin', 'main']);
          await writeJson(getWorkspaceConfigPath(SINGLE), {
            version: 1,
            type: 'single-repo',
            repoPath: repo,
          });
          const branchName = 'feature/moved-after-add';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'single-repo',
            holdRepo: repo,
            branchName,
            afterAdd: (repoPath, branch) =>
              git(repoPath, ['update-ref', `refs/heads/${branch}`, earlier]),
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([]);
          expect(
            git(repo, ['rev-parse', `refs/heads/${branchName}`]).trim(),
          ).toBe(earlier);
          expect(git(repo, ['worktree', 'list'])).not.toContain(branchName);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps a branch its add made without answering the commit it made it at',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/added-without-commit';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'single-repo',
            holdRepo: singleRepo,
            branchName,
            withoutAddCommit: true,
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toContain(
            branchName,
          );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'drops the keep of an archive that failed, so a later archive follows the preference',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/failed-keep-then-archive';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'single-repo',
            holdRepo: singleRepo,
            branchName,
            failedKeepFirst: true,
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([branchName]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
        },
        TEST_TIMEOUT_MS,
      );

      it.each([
        {
          workspaceKind: 'multi-repo' as const,
          workspaceId: (): string => MULTI,
          repo: (): string => apiRepo,
        },
        {
          workspaceKind: 'single-repo' as const,
          workspaceId: (): string => SINGLE,
          repo: (): string => singleRepo,
        },
      ])(
        'a $workspaceKind archive failing before its row removal leaves the setup running and the branch',
        async ({ workspaceKind, workspaceId, repo }) => {
          await setDeleteBranchOnArchive(true);
          await writeJson(getWorkspaceConfigPath(MULTI), {
            version: 1,
            type: 'multi-repo',
            repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
          });
          const branchName = `feature/archive-failed-${workspaceKind}`;
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind,
            holdRepo: repo(),
            branchName,
            archiveFails: 'before-row-removal',
          });
          expect(settled).toBe('ready');
          expect(deleted).toEqual([]);
          expect(git(repo(), ['branch', '--list', branchName])).toContain(
            branchName,
          );
          const rows = await readWorkspaceWorktrees(workspaceId());
          expect(rows).toHaveLength(1);
          expect(rows[0]?.setupPhase).not.toBe('git-pending');
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a retry that asks to keep the branch keeps it while an earlier failed archive left a cleanup in flight',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/retry-keeps-after-failed-archive';
          let releaseAdd: () => void = () => {};
          const addGate = new Promise<void>((resolve) => {
            releaseAdd = resolve;
          });
          let addHeld: () => void = () => {};
          const addHolding = new Promise<void>((resolve) => {
            addHeld = resolve;
          });
          let releaseCleanup: () => void = () => {};
          const cleanupGate = new Promise<void>((resolve) => {
            releaseCleanup = resolve;
          });
          let cleanupHeld: () => void = () => {};
          const cleanupHolding = new Promise<void>((resolve) => {
            cleanupHeld = resolve;
          });
          let holdNextRemoval = false;
          const createWorktree = worktreeGit.createWorktree;
          const withRemovalLock = worktreeGit.withWorktreeRemovalLock;
          const spies = [
            jest
              .spyOn(worktreeGit, 'createWorktree')
              .mockImplementation(async (...args) => {
                const branch = await createWorktree(...args);
                addHeld();
                await addGate;
                return branch;
              }),
            jest
              .spyOn(worktreeGit, 'withWorktreeRemovalLock')
              .mockImplementation(async (repoPath, operation) => {
                if (holdNextRemoval) {
                  holdNextRemoval = false;
                  cleanupHeld();
                  await cleanupGate;
                }
                return withRemovalLock(repoPath, operation);
              }),
          ];
          let settle: (outcome: string) => void = () => {};
          const settled = new Promise<string>((resolve) => {
            settle = resolve;
          });
          try {
            const outcome = await createWorktreeFromSelection({
              workspaceId: SINGLE,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName },
              base: { kind: 'repository-default' },
              deferGitSetup: true,
              onGitSetupSettled: (event) => settle(event.outcome),
            });
            if (outcome.status !== 'created')
              throw new Error('Expected a create');
            const { worktreeId } = outcome.record;
            await addHolding;
            await failAfterCancellation(worktreeId, undefined, async () => {
              holdNextRemoval = true;
              releaseAdd();
              await cleanupHolding;
            });
            await archiveSingleRepoWorktree({
              workspaceId: SINGLE,
              worktreeId,
              retainAsArchivedContainer: false,
              deleteBranch: false,
            });
            releaseCleanup();
            expect(await settled).toBe('cancelled');
            await settleDetachedWork();
            expect(git(singleRepo, ['branch', '--list', branchName])).toContain(
              branchName,
            );
            expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);
          } finally {
            releaseAdd();
            releaseCleanup();
            for (const spy of spies) spy.mockRestore();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps the branch of a setup that cleaned up before its archive failed',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/cleaned-up-then-archive-failed';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
            archiveFails: 'after-setup-cleanup',
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toContain(
            branchName,
          );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'still deletes the branch when the archive fails after its row removal',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/archive-failed-after-commit';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
            archiveFails: 'after-row-removal',
          });
          expect(settled).toBe('cancelled');
          expect(deleted).toEqual([branchName]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'still deletes the branch when the archive fails right after its row write',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/archive-failed-after-row-write';
          const { settled, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
            archiveFails: 'after-row-write',
          });
          expect(settled).toBe('cancelled');
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
          expect(deleted).toEqual([branchName]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps a branch recreated at another merged commit before the archive commits',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/recreated-before-commit';
          let recreatedTip = '';
          const { settled } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
            afterSetupCleanup: () => {
              git(singleRepo, ['commit', '--allow-empty', '-m', 'advance']);
              git(singleRepo, ['branch', '-D', branchName]);
              git(singleRepo, ['branch', branchName, 'HEAD']);
              recreatedTip = git(singleRepo, ['rev-parse', 'HEAD']);
            },
          });
          expect(settled).toBe('cancelled');
          expect(recreatedTip).not.toBe('');
          expect(
            git(singleRepo, ['rev-parse', `refs/heads/${branchName}`]),
          ).toBe(recreatedTip);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'deletes a reused, merged root branch under the delete-branch preference',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/root-reused-merged';
          git(singleRepo, ['branch', branchName, 'main']);
          const { settled, added, deleted } = await archiveDuringAdd({
            workspaceKind: 'multi-repo',
            holdRepo: singleRepo,
            branchName,
            existingBranch: true,
          });
          expect(settled).toBe('cancelled');
          expect(added).toEqual([realpathSync(singleRepo)]);
          expect(deleted).toEqual([branchName]);
          expect(git(singleRepo, ['branch', '--list', branchName])).toBe('');
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps the checkout and branch of a root that needs repair',
        async () => {
          await setDeleteBranchOnArchive(true);
          const branchName = 'feature/root-needs-repair';
          const deleteSpy = jest.spyOn(worktreeGit, 'deleteBranch');
          const repairs: unknown[] = [];
          const settled: string[] = [];
          try {
            const outcome = await createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'new', branchName },
              base: { kind: 'repository-default' },
              deferGitSetup: true,
              onNeedsRepair: (event) => repairs.push(event),
              onGitSetupSettled: (event) => settled.push(event.outcome),
            });
            if (outcome.status !== 'created')
              throw new Error('Expected a create');
            await settleDetachedWork();
            expect(repairs).toHaveLength(1);
            expect(settled).toEqual([]);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(git(singleRepo, ['branch', '--list', branchName])).toContain(
              branchName,
            );
            expect(git(singleRepo, ['worktree', 'list'])).toContain(branchName);
          } finally {
            deleteSpy.mockRestore();
          }
        },
        TEST_TIMEOUT_MS,
      );
    });

    it('refuses an unknown included repository before reserving', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          includedRepoIds: ['docs'],
        }),
      ).rejects.toMatchObject({
        reason: 'invalid-repository-selection',
        message:
          'Cannot create worktree: included repo docs is not in the project.',
      });
      expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
    });

    it('refuses a suggested branch without a source repository', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'suggested', branchName: 'feature/x' },
          base: { kind: 'repository-default' },
        }),
      ).rejects.toMatchObject({
        reason: 'invalid-selection',
        message: `Project ${MULTI} has no source repository; suggestedBranch requires a source-backed multi-repo project`,
      });
      expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
    });

    it(
      'refuses a suggested branch a member checkout holds before reserving',
      async () => {
        await writeJson(getWorkspaceConfigPath(MULTI), {
          version: 1,
          type: 'multi-repo',
          sourceRepoPath: singleRepo,
          repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
        });
        const suffix = path.basename(process.env.CANOPY_DATA_DIR ?? '');
        const branchName = `feature/held-${suffix}`;
        const holder = path.join(root, `api-holder-${suffix}`);
        git(apiRepo, ['worktree', 'add', '-q', '-b', branchName, holder]);
        try {
          await expect(
            createWorktreeFromSelection({
              workspaceId: MULTI,
              workspaceKind: 'multi-repo',
              branch: { kind: 'suggested', branchName },
              base: { kind: 'repository-default' },
              deferGitSetup: true,
            }),
          ).rejects.toMatchObject({ reason: 'branch-checked-out' });
          expect(await readWorkspaceWorktrees(MULTI)).toEqual([]);
        } finally {
          git(apiRepo, ['worktree', 'remove', '--force', holder]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it('keeps the existing error for an absent workspace', async () => {
      await expect(
        createWorktreeFromSelection({
          workspaceId: 'missing',
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        }),
      ).rejects.toThrow('Project missing not found');
    });
  });
});

describe('the saved Git path across launches (CAN-6897)', () => {
  const fsPromises =
    jest.requireActual<typeof FsPromisesModule>('node:fs/promises');
  const preferencesStore = jest.requireActual<typeof PreferencesStoreModule>(
    '../preferences-store',
  );
  const gitExecutable =
    jest.requireActual<typeof GitExecutableModule>('../git-executable');
  const preferencesFile = (): string =>
    jest.requireActual<typeof PathsModule>('../paths').getPreferencesFilePath();
  const settled = (): number => Date.now() + 10_000;
  const loadSaved = jest.fn((): Promise<string | null> =>
    gitExecutable.getCachedGitExecutablePath(),
  );
  const restores: (() => void)[] = [];
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(async () => {
    loadSaved.mockClear();
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-saved-git-'));
    process.env.CANOPY_DATA_DIR = dataDir;
  });

  afterEach(async () => {
    for (const restore of restores.splice(0).reverse()) restore();
    await preferencesStore.flushPreferencesWrites();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  async function saveGitPath(gitPath: string): Promise<void> {
    await preferencesStore.writePreferencesFile({
      gitExecutablePath: gitPath,
    });
    await preferencesStore.flushPreferencesWrites();
  }

  it(
    'resolves spawn Git with one read of the saved choice while preferences.json is unchanged',
    async () => {
      const originalPlatform = process.platform;
      const originalArch = process.arch;
      restores.push(() => {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
        Object.defineProperty(process, 'arch', {
          value: originalArch,
          configurable: true,
        });
      });
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
      });
      Object.defineProperty(process, 'arch', {
        value: 'x64',
        configurable: true,
      });
      const selected = path.join(
        path.dirname(preferencesFile()),
        'saved-git',
        'git',
      );
      await mkdir(path.dirname(selected), { recursive: true });
      await symlink('/usr/bin/git', selected);
      await saveGitPath(selected);
      const now = Date.now.bind(Date);
      const clock = jest
        .spyOn(Date, 'now')
        .mockImplementation(() => now() + 10_000);
      restores.push(() => clock.mockRestore());
      const reads = jest.spyOn(preferencesStore, 'readPreferencesFile');
      restores.push(() => reads.mockRestore());
      const env = { CANOPY_GIT_EXECUTABLE: selected };

      await gitExecutable.getResolvedGitExecutableForSpawn(env);
      const warm = reads.mock.calls.length;
      const resolved = new Set<string>();
      for (let launch = 0; launch < 20; launch += 1)
        resolved.add(await gitExecutable.getResolvedGitExecutableForSpawn(env));
      const steady = reads.mock.calls.length - warm;

      expect(warm).toBe(1);
      expect(steady).toBe(0);
      expect(resolved.size).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it('reads again after a replacement with the same size and modification time', async () => {
    await saveGitPath('/opt/git/bin/git');
    const file = preferencesFile();
    const modified = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 60_000);
    await fsPromises.utimes(file, modified, modified);
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(loadSaved).toHaveBeenCalledTimes(1);

    const bytes = await fsPromises.readFile(file);
    const replacement = `${file}.replacement`;
    await fsPromises.writeFile(replacement, bytes);
    await fsPromises.rename(replacement, file);
    await fsPromises.utimes(file, modified, modified);
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(loadSaved).toHaveBeenCalledTimes(2);
    await readSavedGitExecutablePath(loadSaved, settled);
    expect(loadSaved).toHaveBeenCalledTimes(2);
  });

  it('reads on every launch while the file is inside the settle window', async () => {
    await saveGitPath('/opt/git/bin/git');
    const justWritten = (): number => Date.now();
    for (let launch = 0; launch < 20; launch += 1)
      await readSavedGitExecutablePath(loadSaved, justWritten);
    expect(loadSaved).toHaveBeenCalledTimes(20);
  });

  it('reads on every launch when a timestamp is in the future', async () => {
    await saveGitPath('/opt/git/bin/git');
    const future = new Date(Date.now() + 3_600_000);
    await fsPromises.utimes(preferencesFile(), future, future);
    for (let launch = 0; launch < 20; launch += 1)
      await readSavedGitExecutablePath(loadSaved, settled);
    expect(loadSaved).toHaveBeenCalledTimes(20);
  });

  it('reads on every launch when the file is missing or cannot be stat-ed', async () => {
    await expect(fsPromises.access(preferencesFile())).rejects.toMatchObject({
      code: 'ENOENT',
    });
    for (let launch = 0; launch < 5; launch += 1)
      expect(await readSavedGitExecutablePath(loadSaved, settled)).toBeNull();
    expect(loadSaved).toHaveBeenCalledTimes(5);

    await saveGitPath('/opt/git/bin/git');
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(loadSaved).toHaveBeenCalledTimes(6);

    const stat = jest.spyOn(fsPromises, 'stat').mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      }),
    );
    restores.push(() => stat.mockRestore());
    for (let launch = 0; launch < 5; launch += 1)
      expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
        '/opt/git/bin/git',
      );
    expect(loadSaved).toHaveBeenCalledTimes(11);
  });

  it("stats the preferences document's own file", async () => {
    await saveGitPath('/opt/git/bin/git');
    const stat = jest.spyOn(fsPromises, 'stat');
    restores.push(() => stat.mockRestore());
    await readSavedGitExecutablePath(loadSaved, settled);
    await readSavedGitExecutablePath(loadSaved, settled);
    const statted = stat.mock.calls
      .filter(([, options]) => options?.bigint === true)
      .map(([target]) => target);
    await expect(fsPromises.access(preferencesFile())).resolves.toBeUndefined();
    expect(statted).toEqual([preferencesFile(), preferencesFile()]);
    expect(loadSaved).toHaveBeenCalledTimes(1);
  });

  it('a real save of the Git path is seen by the next resolution once the file settles', async () => {
    await saveGitPath('/opt/git/bin/git');
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/opt/git/bin/git',
    );
    expect(loadSaved).toHaveBeenCalledTimes(1);

    await saveGitPath('/srv/git/bin/git');
    expect(await readSavedGitExecutablePath(loadSaved, settled)).toBe(
      '/srv/git/bin/git',
    );
    expect(loadSaved).toHaveBeenCalledTimes(2);
  });
});

const describeIdentityHost =
  process.platform === 'win32' ? describe.skip : describe;
describeIdentityHost(
  'CAN-5757 desktop workspace identity reservation compatibility',
  () => {
    it(
      'supplies an exclusive claim while worktree reservations naming that workspace remain valid',
      async () => {
        const desktopStore = await import('../w5-commit-log-file-store');
        const { reserveWorkspaceCreation } =
          await import('../w5-workspace-creation-commit');
        const { startW5TestCommitLogHost } =
          await import('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host');
        const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-identity-'));
        const root = path.join(dir, 'workspaces');
        const host = startW5TestCommitLogHost({
          root,
          logDirectory: path.join(dir, 'w5'),
        });
        const store = desktopStore.createW5CommitLogFileStore(() => host);
        const identity = jest
          .spyOn(desktopStore, 'getW5IdentityStore')
          .mockReturnValue(store);
        try {
          const reservation = await reserveWorkspaceCreation('project', []);
          await expect(
            store.reserve({
              reservationId: 'rival',
              operation: 'core.workspace.create',
              workspaceIdentity: 'project',
            }),
          ).rejects.toMatchObject({ reason: 'identity-conflict' });
          await expect(
            store.reserve({
              reservationId: 'worktree',
              operation: 'core.worktree.create',
              diagnostics: { workspaceId: 'project' },
            }),
          ).resolves.toBeUndefined();
          await reservation.run(() => Promise.resolve());
          await reservation.releaseRemoved();
          await expect(
            store.reserve({
              reservationId: 'after-release',
              operation: 'core.workspace.create',
              workspaceIdentity: 'project',
            }),
          ).resolves.toBeUndefined();
        } finally {
          identity.mockRestore();
          await host.shutdown();
          await rm(dir, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );
  },
);
describeIdentityHost('desktop creation claim qualification', () => {
  let dir: string;
  let originalDataDir: string | undefined;
  let host: W5CommitLogHost;
  let store: W5CommitLogFileStore;
  let closeStoreSide: (() => Promise<void>) | undefined;
  let runtime: ReturnType<typeof createDesktopRuntime>;
  beforeAll(() => {
    runtime = createDesktopRuntime();
  });
  afterAll(async () => {
    await runtime.shutdown();
  });
  beforeEach(async () => {
    const desktopStore = await import('../w5-commit-log-file-store');
    const { startW5TestCommitLogHost } =
      await import('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host');
    dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-qualification-'));
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dir;
    host = startW5TestCommitLogHost({
      root: path.dirname(getWorkspaceIndexFilePath()),
      logDirectory: path.join(dir, 'w5'),
    });
    closeStoreSide = await installW5StoreSide('daemon', {
      host,
      root: path.dirname(getWorkspaceIndexFilePath()),
      setDaemonOwned: () => undefined,
    });
    const installed = desktopStore.getW5IdentityStore();
    if (!installed) throw new Error('Missing routed identity store');
    store = installed;
  });
  afterEach(async () => {
    await closeStoreSide?.();
    const desktopStore = await import('../w5-commit-log-file-store');
    desktopStore.__setDesktopW5FileStoreForTests(undefined);
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  it.each([
    {
      name: 'con',
      id: 'con-2',
      title:
        'desktop workspace con is created and indexed with a safe allocated ID',
    },
    {
      name: 'a'.repeat(128),
      id: 'a'.repeat(128),
      title: `creates desktop workspace ${'a'.repeat(128)} through the commit log`,
    },
    {
      name: 'a'.repeat(129),
      id: 'a'.repeat(128),
      title: `desktop workspace ${'a'.repeat(129)} is created and indexed with a safe allocated ID`,
    },
  ])(
    '$title',
    async ({ name, id }) => {
      const { createAndPersistNewMultiRepoWorkspace } =
        await import('../workspace-service');
      const result = await createAndPersistNewMultiRepoWorkspace(name);
      expect(result.id).toBe(id);
      if (id !== name) expect(result.name).toBe(name);
      const index: unknown = JSON.parse(
        await readFile(getWorkspaceIndexFilePath(), 'utf8'),
      );
      expect(index).toHaveProperty(
        'workspaces',
        expect.arrayContaining([
          expect.objectContaining(id === name ? { id } : { id, name }),
        ]),
      );
      expect(
        JSON.parse(await readFile(getWorkspaceConfigPath(id), 'utf8')),
      ).toMatchObject({ type: 'multi-repo' });
      expect(await store.readReservations()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
describe('launch repair of core.workspace.delete journals flagged only by the skill purge (CAN-4986)', () => {
  type Journal = {
    [key: string]: unknown;
    steps: { phase: string; state: string }[];
  };
  const WORKSPACE = 'recreated';
  const REPAIR_PHASE = 'skill-purge-debt-repair';
  const REPAIRED_LOG = 'W5 completed journal cleanup debt repaired';
  const failed = { status: 'failed', error: { name: 'Error' } };
  let dir: string;
  let originalDataDir: string | undefined;
  let restores: (() => void)[];

  function journal(
    cleanup: Record<string, unknown> = {},
    removeSkillSuggestions = false,
  ): Journal {
    const receipt: Record<string, unknown> = {
      archivedGitRefs: { status: 'done' },
      chatSearchRows: { status: 'done' },
      managedRepository: { status: 'skipped' },
      skillSuggestions: failed,
      ...cleanup,
    };
    if (removeSkillSuggestions) delete receipt.skillSuggestions;
    return {
      version: 1,
      operationId: '00000000-0000-4000-8000-000000004986',
      operation: 'workspace-delete',
      trigger: 'project-deletion',
      workspaceId: WORKSPACE,
      createdAt: '2026-10-20T00:00:00.000Z',
      directoryIdentity: '1:2:3',
      state: 'completed',
      cleanupRequired: true,
      steps: [
        'canonical-index-removal',
        'workspace-directory-removal',
        'archived-git-refs',
        'chat-search-rows',
      ].map((phase) => ({ phase, state: 'done' })),
      outcome: { workspaceId: WORKSPACE, removed: 'code', cleanup: receipt },
      ownedPaths: [],
    };
  }

  async function writeJournal(record: Journal): Promise<string> {
    const { lifecycleJournalSlotName } =
      await import('../w5-destructive-recovery');
    const worktreeId =
      typeof record.worktreeId === 'string' ? record.worktreeId : undefined;
    await mkdir(getW5DestructiveLifecycleDir(), { recursive: true });
    const file = path.join(
      getW5DestructiveLifecycleDir(),
      lifecycleJournalSlotName(WORKSPACE, worktreeId),
    );
    await writeFile(file, JSON.stringify(record), { mode: 0o600 });
    return file;
  }

  async function launch(): Promise<jest.SpyInstance> {
    const logging = await import('../main-process-logging');
    const workspaces = await import('../workspace-service');
    const info = jest
      .spyOn(logging, 'logMainProcessInfo')
      .mockImplementation(() => undefined);
    const listed = jest
      .spyOn(workspaces, 'listWorkspaceItems')
      .mockResolvedValue([]);
    restores.push(
      () => info.mockRestore(),
      () => listed.mockRestore(),
    );
    const { reconcileGitPendingWorktrees } =
      await import('../worktree-boot-recovery');
    await reconcileGitPendingWorktrees();
    return info;
  }

  function repairLogs(info: jest.SpyInstance): unknown[] {
    return info.mock.calls.filter(([message]) => message === REPAIRED_LOG);
  }

  beforeEach(async () => {
    restores = [];
    dir = await mkdtemp(path.join(os.tmpdir(), 'skill-purge-debt-'));
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dir;
  });
  afterEach(async () => {
    for (const restore of restores.splice(0)) restore();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(dir, { recursive: true, force: true });
  });

  it(
    'clears the manual-recovery flag of a deletion whose only failed cleanup was the skill purge',
    async () => {
      const recovery = await import('../w5-destructive-recovery');
      const before = journal();
      const file = await writeJournal(before);
      await expect(
        recovery.assertNoDestructiveRecovery(WORKSPACE, undefined, true),
      ).rejects.toMatchObject({ reason: 'recovery-required' });

      const info = await launch();

      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
        ...before,
        cleanupRequired: false,
        steps: [...before.steps, { phase: REPAIR_PHASE, state: 'done' }],
      });
      expect(await recovery.reportDestructiveRecovery()).toEqual([]);
      await expect(
        recovery.assertNoDestructiveRecovery(WORKSPACE, undefined, true),
      ).resolves.toBeUndefined();
      expect(repairLogs(info)).toEqual([
        [
          REPAIRED_LOG,
          {
            operationId: before.operationId,
            workspaceId: WORKSPACE,
            phase: REPAIR_PHASE,
          },
        ],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'keeps the repair when the same scan transfers the journal terminal retirement',
    async () => {
      const { terminalPersistenceStore } =
        await import('../../terminal/persistence');
      const replay = jest
        .spyOn(terminalPersistenceStore, 'replayTerminalRecordRetirement')
        .mockResolvedValue(true);
      const reconcile = jest
        .spyOn(
          terminalPersistenceStore,
          'reconcilePreparedTerminalRecordRetirements',
        )
        .mockResolvedValue(undefined);
      restores.push(
        () => replay.mockRestore(),
        () => reconcile.mockRestore(),
      );
      const retirement = {
        projectId: WORKSPACE,
        worktreeIds: ['removed'],
        requestedAt: 1,
      };
      const file = await writeJournal({
        ...journal(),
        terminalRecordRetirement: retirement,
      });

      await launch();

      expect(replay).toHaveBeenCalledWith(retirement);
      const after: unknown = JSON.parse(await readFile(file, 'utf8'));
      const steps: unknown = expect.arrayContaining([
        { phase: REPAIR_PHASE, state: 'done' },
      ]);
      expect(after).toMatchObject({ cleanupRequired: false, steps });
      expect(after).not.toHaveProperty('terminalRecordRetirement');
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ['archived Git ref cleanup failed', journal({ archivedGitRefs: failed })],
    ['chat search row cleanup failed', journal({ chatSearchRows: failed })],
    [
      'managed repository cleanup failed',
      journal({ managedRepository: failed }),
    ],
    [
      'a cleanup has an unknown status',
      journal({ chatSearchRows: { status: 'partial' } }),
    ],
    ['an unknown cleanup failed', journal({ laterCleanup: failed })],
    [
      'the skill purge succeeded',
      journal({ skillSuggestions: { status: 'done' } }),
    ],
    ['the receipt predates the skill purge', journal({}, true)],
    [
      'a step failed',
      ((): Journal => {
        const record = journal();
        record.steps[2] = { phase: 'archived-git-refs', state: 'failed' };
        return record;
      })(),
    ],
    [
      'a step is pending',
      ((): Journal => {
        const record = journal();
        record.steps[3] = { phase: 'chat-search-rows', state: 'pending' };
        return record;
      })(),
    ],
    [
      'the deletion needs recovery',
      { ...journal(), state: 'recovery-required' },
    ],
    [
      'the journal has no outcome',
      ((): Journal => {
        const record = journal();
        delete record.outcome;
        return record;
      })(),
    ],
    [
      'the outcome is not a deletion receipt',
      { ...journal(), outcome: { deleted: true } },
    ],
    [
      'the journal is a worktree deletion',
      { ...journal(), operation: 'worktree-delete', worktreeId: 'removed' },
    ],
  ])(
    'leaves a flagged journal untouched when %s',
    async (_name, record) => {
      const recovery = await import('../w5-destructive-recovery');
      const file = await writeJournal(record);
      const bytes = await readFile(file, 'utf8');

      const info = await launch();

      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(
        (await recovery.reportDestructiveRecovery()).map(
          (found) => found.operationId,
        ),
      ).toEqual([record.operationId]);
      expect(repairLogs(info)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'repairs a journal once across launches',
    async () => {
      const file = await writeJournal(journal());
      const first = await launch();
      const repaired = await readFile(file, 'utf8');
      expect(repairLogs(first)).toHaveLength(1);
      for (const restore of restores.splice(0)) restore();

      const second = await launch();

      expect(await readFile(file, 'utf8')).toBe(repaired);
      expect(repairLogs(second)).toEqual([]);
      expect(repaired.split(`"phase":"${REPAIR_PHASE}"`)).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('the create-abandoned receipt contract (CAN-7263)', () => {
  const context = { workspaceId: 'workspace-a' };
  const abandoned = {
    status: 'create-abandoned',
    workspaceKind: 'single-repo',
    branchName: 'feature/kept-files',
  };

  describe('the stored create-abandoned outcome', () => {
    const replays = [
      (stored: unknown): unknown =>
        replaySavedCreation(context.workspaceId, stored),
      (stored: unknown): unknown =>
        refuseAbandonedWorktreeCreation(context.workspaceId, stored),
    ];
    const thrownBy = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error('Expected the replay to throw');
    };

    it('lets the CLI replay decode every other saved outcome', () => {
      expect(
        refuseAbandonedWorktreeCreation(context.workspaceId, {
          status: 'created',
        }),
      ).toBeUndefined();
    });

    it('decodes with no worktree, with or without the version field', () => {
      expect(projectW5WorktreeCreationOutcome(abandoned, context)).toEqual({
        status: 'create-abandoned',
        branchName: 'feature/kept-files',
      });
      expect(
        projectW5WorktreeCreationOutcome(
          { ...abandoned, workspaceKind: 'multi-repo', version: 1 },
          context,
        ),
      ).toEqual({
        status: 'create-abandoned',
        branchName: 'feature/kept-files',
      });
    });

    it.each([
      ['neither field', { status: 'create-abandoned' }],
      [
        'no branch',
        { status: 'create-abandoned', workspaceKind: 'multi-repo' },
      ],
      [
        'no kind',
        { status: 'create-abandoned', branchName: 'feature/kept-files' },
      ],
    ])(
      'decodes a settle that recorded %s, with no branchName key it lacks',
      (_case, stored) => {
        const projected = projectW5WorktreeCreationOutcome(stored, context);
        expect(projected).toStrictEqual(
          'branchName' in stored
            ? { status: 'create-abandoned', branchName: stored.branchName }
            : { status: 'create-abandoned' },
        );
        for (const replay of replays)
          expect(thrownBy(() => replay(stored))).toMatchObject({
            name: 'W5CommitRefusedError',
            reason: 'create-abandoned',
          });
      },
    );

    it.each([
      ['names a worktree', { ...abandoned, worktreeId: 'w-1' }],
      ['carries a record', { ...abandoned, record: { worktreeId: 'w-1' } }],
      ['carries a response', { ...abandoned, response: { id: 'w-1' } }],
      ['has a cowork kind', { ...abandoned, workspaceKind: 'cowork' }],
      ['has a newer version', { ...abandoned, version: 2 }],
    ])('is refused when it %s', (_case, stored) => {
      expect(() => projectW5WorktreeCreationOutcome(stored, context)).toThrow(
        W5OutcomeDecodeError,
      );
      for (const replay of replays)
        expect(thrownBy(() => replay(stored))).toBeInstanceOf(
          W5OutcomeDecodeError,
        );
    });

    it('keeps the stored-outcome and commit-log versions (no downgrade bump)', () => {
      expect(W5_STORED_OUTCOME_VERSION).toBe(1);
      expect(W5_COMMIT_LOG_SCHEMA_VERSION).toBe(4);
    });
  });

  describe("a create-abandoned key's replay refusal on the wire", () => {
    const create =
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.create'];

    it('is failed_precondition, never retried, coded createAbandoned', () => {
      const wire = toCoreLifecycleWireError(
        create,
        'core.worktree',
        new W5CommitRefusedError(
          'create-abandoned',
          'This create was abandoned and settled; its files were kept. Start a new create.',
        ),
      );
      expect(wire).toBeInstanceOf(CanopyOperationError);
      const payload =
        wire instanceof CanopyOperationError ? wire.payload : undefined;
      expect(payload).toEqual({
        kind: 'failed_precondition',
        code: 'core.worktree.createAbandoned',
        message:
          'This create was abandoned and settled; its files were kept. Start a new create.',
        details: { reason: 'create-abandoned' },
        retry: { kind: 'never' },
      });
      expect(create.error.safeParse(payload).success).toBe(true);
    });

    it('never reaches a create result', () => {
      expect(
        CoreWorktreeCreateResultSchema.safeParse({
          ...abandoned,
          operationId: 'op-1',
        }).success,
      ).toBe(false);
    });

    it('is a never-retried invalid-state refusal on the record port', () => {
      const wire = toW5RecordWireError(
        new W5CommitRefusedError(
          'create-abandoned',
          'This create was abandoned and settled; its files were kept. Start a new create.',
        ),
        '/records',
      );
      expect(wire.payload).toEqual({
        kind: 'failed_precondition',
        code: 'core.workspaceRecords.invalidState',
        message: 'This change is not in the state the request needs.',
        details: { reason: 'create-abandoned' },
        retry: { kind: 'never' },
      });
    });
  });

  describe('the settle-reservation decision', () => {
    const settle = { kind: 'settle-reservation', reservationId: 'held-create' };

    it('round-trips the strict wire schemas', () => {
      expect(CoreW5MaintenanceDecisionSchema.parse(settle)).toEqual(settle);
      expect(
        CoreW5MaintenanceDecisionSchema.safeParse({ ...settle, extra: true })
          .success,
      ).toBe(false);
      expect(
        CoreW5MaintenanceDecisionSchema.safeParse({
          ...settle,
          reservationId: '',
        }).success,
      ).toBe(false);
      expect(
        CoreW5MaintenanceDecisionResultSchema.parse({
          decision: settle,
          status: 'create-abandoned',
        }),
      ).toEqual({ decision: settle, status: 'create-abandoned' });
    });

    it('is read once per reservation and refuses malformed input', () => {
      expect(readW5MaintenanceDecisions([settle])).toEqual([settle]);
      expect(readW5MaintenanceDecisions([settle, settle])).toBeNull();
      expect(
        readW5MaintenanceDecisions([{ ...settle, commitId: 1 }]),
      ).toBeNull();
      expect(
        readW5MaintenanceDecisions([{ kind: 'settle-reservation' }]),
      ).toBeNull();
    });

    const diagnosis = (operation: string): W5Diagnosis => ({
      files: [],
      destructiveJournalArtifactCount: 0,
      logIssue: null,
      commits: [],
      reservations: [
        {
          reservationId: 'held-create',
          operation,
          state: 'recovery-required',
          diagnostics: '{}',
        },
      ],
    });

    it('refuses, writing nothing, on a host without the settle', async () => {
      const decisions = readW5MaintenanceDecisions([settle]);
      if (!decisions) throw new Error('Expected a decision');
      const refusal = refuseW5MaintenanceDecisions(
        diagnosis('core.worktree.create'),
        decisions,
      );
      expect(refusal).toEqual({ reason: 'exposure-gated', decision: 0 });
      expect(W5RecoveryReasonSchema.safeParse(refusal?.reason).success).toBe(
        true,
      );
      const resolveRecovery = jest.fn(() => Promise.resolve());
      const abandonRecoveryRequiredCommit = jest.fn(() => Promise.resolve());
      const host: W5MaintenanceDecisionHost = {
        resolveRecovery,
        retryRecoveryRequiredCommit: () =>
          Promise.reject(new Error('Not called')),
        abandonRecoveryRequiredCommit,
      };
      const run = await runW5MaintenanceDecisions(host, decisions, () =>
        Promise.resolve(),
      );
      expect(run.results).toEqual([]);
      expect(run.failure?.error).toMatchObject({
        reason: 'exposure-gated',
      });
      expect(resolveRecovery).not.toHaveBeenCalled();
      expect(abandonRecoveryRequiredCommit).not.toHaveBeenCalled();
    });

    it('settles only a create reservation that exists', () => {
      const decisions = readW5MaintenanceDecisions([settle]);
      if (!decisions) throw new Error('Expected a decision');
      const settleHost: Pick<
        W5MaintenanceDecisionHost,
        'settleCreateReservation'
      > = { settleCreateReservation: () => Promise.resolve() };
      expect(
        refuseW5MaintenanceDecisions(
          diagnosis('core.worktree.update'),
          decisions,
          settleHost,
        ),
      ).toEqual({ reason: 'operation-excluded', decision: 0 });
      expect(
        refuseW5MaintenanceDecisions(
          { ...diagnosis('core.worktree.create'), reservations: [] },
          decisions,
          settleHost,
        ),
      ).toEqual({ reason: 'invalid-state', decision: 0 });
      expect(
        refuseW5MaintenanceDecisions(
          diagnosis('core.worktree.create'),
          decisions,
          settleHost,
        ),
      ).toBeNull();
    });
  });
});

describe('creation recovery inspection in core-runtime (CAN-9912)', () => {
  const INSPECT_MODULE =
    '@canopy/core-runtime/node/worktree/creation-recovery-inspect';
  type Ports =
    CreationRecoveryInspect.CreationRecoveryInspectPorts<WorktreeData>;
  const load = (): Promise<typeof CreationRecoveryInspect> =>
    import(INSPECT_MODULE);

  function fakePorts(
    pathApi: typeof path.posix,
    dataRoot: string,
    options: {
      authority?: string;
      worktrees?: WorktreeData[];
      registered?: Record<string, string[]>;
      branches?: Record<string, [string, string][]>;
      unreadable?: string[];
    } = {},
  ): { calls: string[]; ports: Ports } {
    const calls: string[] = [];
    const ws = (id: string): string => pathApi.join(dataRoot, 'workspaces', id);
    return {
      calls,
      ports: {
        path: pathApi,
        readWorktrees: (id) => {
          calls.push(`read:${id}`);
          return Promise.resolve({
            authority: options.authority ?? 'ok',
            worktrees: options.worktrees ?? [],
          });
        },
        worktreeDir: (id, wt) => pathApi.join(ws(id), 'worktrees', wt),
        rootRepoDir: (id, wt) => pathApi.join(ws(id), 'worktrees', wt, 'root'),
        repoDir: (id, wt, repo) =>
          pathApi.join(ws(id), 'worktrees', wt, 'repos', repo),
        worktreesRootDir: (id) => pathApi.join(ws(id), 'worktrees'),
        projectReferenceRepoPath: (repo) => Promise.resolve(`${repo}-ref`),
        workspaceReferenceRepoPath: (repo) => Promise.resolve(`${repo}-src`),
        canonicalizePossiblyMissingPath: (p) => Promise.resolve(p),
        listRegisteredWorktreePaths: (repo) => {
          calls.push(`list:${repo}`);
          if (options.unreadable?.includes(repo))
            return Promise.reject(new Error('no git'));
          return Promise.resolve(new Set(options.registered?.[repo] ?? []));
        },
        listCheckedOutBranches: (repo) =>
          Promise.resolve(new Map(options.branches?.[repo] ?? [])),
      },
    };
  }

  it.each([
    ['posix', path.posix, '/data'],
    ['win32', path.win32, 'C:\\data'],
  ] as const)(
    'reports recorded and orphan checkouts on %s without reading outside the worktrees root',
    async (_platform, pathApi, dataRoot) => {
      const { inspectWorktreeCreationRecoveryWith } = await load();
      const wtRoot = pathApi.join(dataRoot, 'workspaces', 'w1', 'worktrees');
      const orphan = pathApi.join(wtRoot, 'stray');
      const owned = pathApi.join(wtRoot, 'a', 'root');
      const outside = pathApi.join(dataRoot, 'workspaces', 'w1', 'elsewhere');
      const rows: WorktreeData[] = [
        {
          uuid: 'a',
          displayName: 'a',
          branchName: 'feat-a',
          createdAt: '2026-01-01T00:00:00.000Z',
          creation: {
            operationId: 'op-a',
            state: 'recovery-required',
            phase: 'reserved',
            checkouts: [],
          },
        },
        {
          uuid: 'b',
          displayName: 'b',
          branchName: 'feat-b',
          createdAt: '2026-01-01T00:00:00.000Z',
          creation: {
            operationId: 'op-b',
            state: 'recovery-required',
            phase: 'git-setup',
            checkouts: [{ repositoryPath: '/repo', checkoutPath: owned }],
          },
        },
      ];
      const { ports } = fakePorts(pathApi, dataRoot, {
        worktrees: rows,
        registered: {
          'repo-ref': [owned, orphan, outside, 'Z:\\other', '/other'],
        },
        branches: { 'repo-ref': [['stray-branch', orphan]] },
      });
      const config: WorkspaceConfigFile = {
        version: 1,
        type: 'single-repo',
        repoPath: 'repo',
        repos: [],
      };
      const issues = await inspectWorktreeCreationRecoveryWith(
        ports,
        'w1',
        config,
      );
      expect(issues.map((entry) => entry.recovery)).toEqual([
        {
          workspaceId: 'w1',
          worktreeId: 'a',
          operationId: 'op-a',
          phase: 'reserved',
          branchName: 'feat-a',
          repositoryPath: owned,
          checkoutPath: owned,
        },
        {
          workspaceId: 'w1',
          worktreeId: 'b',
          operationId: 'op-b',
          phase: 'git-setup',
          branchName: 'feat-b',
          repositoryPath: '/repo',
          checkoutPath: owned,
        },
        {
          workspaceId: 'w1',
          phase: 'orphan-checkout',
          repositoryPath: 'repo-ref',
          checkoutPath: orphan,
          branchName: 'stray-branch',
        },
      ]);
      expect(issues[0]).toMatchObject({
        code: 'recovery-required',
        title: 'Recover interrupted worktree creation',
        fixPrompt: null,
        repoName: owned,
      });
      expect(issues[0]?.message).toContain('Creation stopped before Git ran');
      expect(issues[1]?.message).toContain('Its files and Git registration');
    },
  );

  it('skips the orphan scan for a partial registry and scans past an unreadable repository', async () => {
    const { inspectWorktreeCreationRecoveryWith } = await load();
    const config: WorkspaceConfigFile = {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: '/src',
      repos: [
        { id: 'api', name: 'api', repoPath: '/api' },
        { id: 'web', name: 'web', repoPath: '/web' },
      ],
    };
    const partial = fakePorts(path.posix, '/data', { authority: 'partial' });
    expect(
      await inspectWorktreeCreationRecoveryWith(partial.ports, 'w2', config),
    ).toEqual([]);
    expect(partial.calls).toEqual(['read:w2']);

    const stray = '/data/workspaces/w2/worktrees/x/repos/web';
    const scan = fakePorts(path.posix, '/data', {
      unreadable: ['/src-src', '/api'],
      registered: { '/web': [stray] },
    });
    const issues = await inspectWorktreeCreationRecoveryWith(
      scan.ports,
      'w2',
      config,
    );
    expect(scan.calls).toEqual([
      'read:w2',
      'list:/src-src',
      'list:/api',
      'list:/web',
    ]);
    expect(issues.map((entry) => entry.recovery)).toEqual([
      {
        workspaceId: 'w2',
        phase: 'orphan-checkout',
        repositoryPath: '/web',
        checkoutPath: stray,
        branchName: 'HEAD',
      },
    ]);
  });

  it('answers cowork with no read and no Git listing', async () => {
    const { inspectWorktreeCreationRecoveryWith } = await load();
    const { ports, calls } = fakePorts(path.posix, '/data');
    expect(
      await inspectWorktreeCreationRecoveryWith(ports, 'w3', {
        type: 'cowork',
        repos: [],
      }),
    ).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("main's inspection delegates to core-runtime with main's own ports", async () => {
    const inspected = jest.fn<Promise<never[]>, unknown[]>(() =>
      Promise.resolve([]),
    );
    let main: typeof WorktreeCreateRecovery | undefined;
    let helpers: Record<string, unknown> = {};
    const config: WorkspaceConfigFile = {
      version: 1,
      type: 'single-repo',
      repoPath: '/repo',
      repos: [],
    };
    const rows: WorktreeData[] = [];
    try {
      jest.isolateModules(() => {
        jest.doMock(INSPECT_MODULE, () => ({
          ...jest.requireActual<typeof CreationRecoveryInspect>(INSPECT_MODULE),
          inspectWorktreeCreationRecoveryWith: inspected,
        }));
        main = jest.requireActual<typeof WorktreeCreateRecovery>(
          '../worktree-create-recovery',
        );
        helpers = {
          ...jest.requireActual<Record<string, unknown>>('../paths'),
          ...jest.requireActual<Record<string, unknown>>('../git'),
          ...jest.requireActual<Record<string, unknown>>(
            '../project-reference-repo',
          ),
          ...jest.requireActual<Record<string, unknown>>(
            '../workspace-reference-repo',
          ),
          ...jest.requireActual<Record<string, unknown>>(
            '@canopy/core-runtime/node/git/worktree-registration-removal',
          ),
        };
      });
      await main?.inspectWorktreeCreationRecovery('w4', config, rows);
    } finally {
      jest.dontMock(INSPECT_MODULE);
    }
    expect(inspected).toHaveBeenCalledTimes(1);
    const [ports, ...rest] = inspected.mock.calls[0] ?? [];
    expect(rest).toEqual(['w4', config, rows]);
    const bound = ports as Record<keyof Ports, unknown>;
    expect(bound).toMatchObject({
      rootRepoDir: helpers.getWorkspaceWorktreeRootRepoDir,
      repoDir: helpers.getWorkspaceWorktreeRepoDir,
      worktreesRootDir: helpers.getWorkspaceWorktreesRootDir,
      projectReferenceRepoPath: helpers.resolveProjectReferenceRepoPath,
      workspaceReferenceRepoPath: helpers.resolveWorkspaceReferenceRepoPath,
      canonicalizePossiblyMissingPath: helpers.canonicalizePossiblyMissingPath,
      listRegisteredWorktreePaths: helpers.listRegisteredWorktreePaths,
      listCheckedOutBranches: helpers.listCheckedOutBranches,
    });
    const worktreeDir = helpers.getWorktreeDir as (
      a: string,
      b: string,
    ) => string;
    expect((bound.worktreeDir as typeof worktreeDir)('w4', 'wt')).toBe(
      worktreeDir('w4', 'wt'),
    );
    expect(typeof bound.readWorktrees).toBe('function');
  });
});

registerDaemonWorktreeLifecycleRouteSuite();
