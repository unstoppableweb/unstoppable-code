import { standIn } from '@canopy/core-runtime/platform/testing';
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
import { inspectWorktreeCreationRecoveryWith } from '@canopy/core-runtime/node/worktree/creation-recovery-inspect';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';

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

import { isArchivedWorkspaceOperationLockHeld } from '../archived-containers';
import { readBranchFactsAfterFetch } from '../worktree-create-ports';
import { setTimeout as pause } from 'node:timers/promises';
import { executeArchiveIoRequest } from '../../__tests__/helpers/desktop-archive-io-engine';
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
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import * as worktreeGit from '../git';
import * as workspacePersistence from '../workspace-persistence';
import * as worktreeGitSetup from '../worktree-git-setup';
import * as adhocWorkspaces from '../adhoc-multi-repo-workspaces';
import * as worktreeAdapter from '../../canopy-runtime/worker-git-worktree-adapter';
import * as decisionPort from '../worktree-creation-decision-port';
import { isWorktreeSetupCancellationRequested } from '../worktree-setup-cancellation';
import { createGitBranch } from '@canopy/core-runtime/node/git';
import path from 'node:path';
import { AutomationsService } from '../../automations/service';
import { whenRollbackDisabledLoaded } from '../../automations/schedule-fail-closed-hold';
import { PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type AutomationPipelineTarget,
  type ChatStateSnapshot,
  type WorktreeData,
  type WorkspaceConfigFile,
  type WorkspaceReadinessIssue,
} from '@canopy/desktop-shared/types';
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
} from '@canopy/core-runtime/node/w5/maintenance-decisions';
import {
  projectW5WorktreeCreationOutcome,
  W5_STORED_OUTCOME_VERSION,
  W5OutcomeDecodeError,
} from '@canopy/core-runtime/node/w5/stored-outcome-projection';
import {
  getSidebarItemGroupsFilePath,
  getPreferencesFilePath,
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
import * as chatSessions from '../../canopy-runtime/daemon-chat-sessions-route';
import { setDaemonChatWorkSourceForTests } from '../../canopy-runtime/daemon-chat-work';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import * as daemonRuntimeClient from '../../canopy-runtime/electron-daemon-runtime-client';
import * as cloudAccounts from '../canopy-cloud-account-store';
import { importChatSessionInDaemon } from '../daemon-chat-transfer-route';
import {
  createWorktreeFromSelection,
  projectWorktreeCreationRecord,
  replaySavedCreation,
  type WorktreeCreationOutcome,
  type WorktreeCreationRecord,
  type WorktreeCreationRequest,
} from '../worktree-creation';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
} from '../worktree-service';
import { validateWorktreeHealth } from '../worktree-health';
import { IdentifierValidationError } from '../validation';
import { moveWorktree, updateWorktree } from '../worktree-update';
import { registerDaemonWorktreeLifecycleRouteSuite } from './daemon-worktree-lifecycle-route-suite';
import {
  flushPreferencesWrites,
  writePreferencesFile,
} from '../preferences-store';
import { readSavedGitExecutablePath } from '../saved-git-executable-path';

const TEST_TIMEOUT_MS = 60_000;
jest.setTimeout(TEST_TIMEOUT_MS);
const SINGLE = 'single';
const MULTI = 'multi';
const WORKTREE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const posixIt = process.platform === 'win32' ? it.skip : it;

const cleanups: (() => unknown)[] = [];
const tracked = <Spy extends { mockRestore(): void }>(spy: Spy): Spy => {
  cleanups.push(() => spy.mockRestore());
  return spy;
};
const stubbed = (spy: jest.SpyInstance): jest.SpyInstance => tracked(spy);
async function runCleanups(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
const head = (checkout: string): string => git(checkout, 'rev-parse', 'HEAD');
const branchOf = (checkout: string): string =>
  git(checkout, 'branch', '--show-current');
const hasBranch = (repo: string, name: string): boolean =>
  git(repo, 'branch', '--list', name) !== '';

async function isRegistered(repo: string, checkout: string): Promise<boolean> {
  const listed = git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => canonicalizePossiblyMissingPath(line.slice(9)));
  return (await Promise.all(listed)).includes(
    await canonicalizePossiblyMissingPath(checkout),
  );
}

function createRepository(root: string, name: string): string {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  git(work, 'config', 'user.name', 'Canopy Test');
  git(work, 'config', 'user.email', 'test@canopy.example');
  git(work, 'config', 'commit.gpgsign', 'false');
  git(work, 'config', 'branch.autoSetupMerge', 'true');
  git(work, 'checkout', '-q', '-b', 'main');
  writeFileSync(path.join(work, 'README.md'), 'base\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  const develop = ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'develop'];
  git(work, 'branch', 'develop', git(work, ...develop));
  git(work, 'push', '-q', 'origin', 'develop');
  return work;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
const readJson = async (filePath: string): Promise<unknown> =>
  JSON.parse(await readFile(filePath, 'utf8'));

function asLinux(): void {
  for (const [key, value] of Object.entries({
    platform: 'linux',
    arch: 'x64',
  })) {
    const original = Object.getOwnPropertyDescriptor(process, key);
    if (original)
      cleanups.push(() => Object.defineProperty(process, key, original));
    Object.defineProperty(process, key, { value, configurable: true });
  }
}
function setEnv(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    cleanups.push(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
}

type Fields = Partial<WorktreeCreationRequest>;
const selection = (
  workspaceId: string,
  fields: Fields = {},
): WorktreeCreationRequest => ({
  workspaceId,
  workspaceKind: workspaceId === MULTI ? 'multi-repo' : 'single-repo',
  branch: { kind: 'default' },
  base: { kind: 'repository-default' },
  ...fields,
});
const newBranch = (branchName: string): Fields => ({
  branch: { kind: 'new', branchName },
});
const existingBranch = (branchName: string): Fields => ({
  branch: { kind: 'existing', branchName },
});
const from = (baseBranch: string): Fields => ({
  base: { kind: 'branch', baseBranch },
});
const claimedName = (index: number): string =>
  `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[index]}`;

async function create(
  workspaceId: string,
  fields?: Fields,
): Promise<Extract<WorktreeCreationOutcome, { status: 'created' }>> {
  const outcome = await createWorktreeFromSelection(
    selection(workspaceId, fields),
  );
  if (outcome.status !== 'created') throw new Error('Expected a create');
  return outcome;
}
const failureOf = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => 'nothing failed',
    (error: unknown) => error,
  );

function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return 'nothing thrown';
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
const rowIds = async (workspaceId: string): Promise<string[]> =>
  (await readWorkspaceWorktrees(workspaceId)).map((row) => row.uuid);

async function expectRecordPersisted(
  workspaceId: string,
  record: WorktreeCreationRecord,
): Promise<void> {
  const row = await persistedRow(workspaceId, record.worktreeId);
  expect(record.worktreeId).toMatch(WORKTREE_UUID_PATTERN);
  expect(row.displayName).toMatch(/^[a-z-]+$/);
  expect(projectWorktreeCreationRecord(row)).toEqual(record);
  const { version, worktrees } = z
    .object({
      version: z.number(),
      worktrees: z.array(z.record(z.string(), z.unknown())),
    })
    .parse(await readJson(getWorkspaceWorktreesFilePath(workspaceId)));
  const saved = worktrees.find(({ uuid }) => uuid === row.uuid);
  expect(version).toBe(2);
  expect(saved).toMatchObject({ displayName: row.displayName });
  expect(saved).not.toHaveProperty('id');
  expect(saved).not.toHaveProperty('storageKey');
}

function chatsOf(
  { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
  personal: boolean,
  damaged: boolean,
): Awaited<
  ReturnType<
    ReturnType<typeof createDesktopRuntime>['queryChatStateForLegacyIpc']
  >
> {
  const shared = { archives: [], runtimeByChatId: {}, queue: [], revision: 0 };
  const question: ChatStateSnapshot['tabsFile']['tabs'][number] = {
    id: 'mine',
    title: 'Notes',
    createdAt: '2026-12-01T00:00:00.000Z',
    messages: [
      {
        id: 'question',
        role: 'user',
        timestamp: 1,
        blocks: [{ type: 'text', text: 'Keep my work' }],
      },
    ],
  };
  return {
    legacyResult: {
      ...shared,
      schemaVersion: 1,
      projectId: workspaceId,
      worktreeId,
      ...(damaged && { recoveryError: 'The chat journal is damaged.' }),
      tabsFile: {
        version: 1,
        activeTabId: personal ? 'mine' : '',
        tabs: personal ? [question] : [],
      },
    },
    canonicalResult: {
      ...shared,
      workspaceId,
      worktreeId,
      tabs: { activeTabId: '', items: [] },
    },
  };
}

describe('creating a worktree', () => {
  let root: string;
  let singleRepo: string;
  let apiRepo: string;
  let webRepo: string;
  let suffix: string;
  let uninstallRowSource: () => void;
  let runtime: ReturnType<typeof createDesktopRuntime>;
  const chatReads: { workspaceId: string; worktreeId: string }[] = [];
  let closeW5Store: (() => Promise<void>) | undefined;
  let store: W5CommitLogFileStore;
  type CommitRequest = Parameters<W5RecordPortTransport['commit']>[0];
  let onCommit: (
    request: CommitRequest,
    commit: () => Promise<unknown>,
  ) => Promise<void>;

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    runtime = createDesktopRuntime({
      chatStateReadRoute: {
        route: () => 'daemon',
        daemon: {
          snapshot: ({ scope }, attempt) => {
            attempt.markReached();
            chatReads.push(scope);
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
  });
  afterAll(async () => {
    await runtime.shutdown();
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  const member = (
    id: string,
    repoPath: string,
  ): { id: string; name: string; repoPath: string } => ({
    id,
    name: id,
    repoPath,
  });
  const configureMulti = (
    repos: ReturnType<typeof member>[],
    sourceRepoPath?: string,
  ): Promise<void> =>
    writeJson(getWorkspaceConfigPath(MULTI), {
      version: 1,
      type: 'multi-repo',
      ...(sourceRepoPath && { sourceRepoPath }),
      repos,
    });
  const memberDir = (worktreeId: string, repoId: string): string =>
    getWorkspaceWorktreeRepoDir(MULTI, worktreeId, repoId);

  beforeEach(async () => {
    const dataDir = await mkdtemp(path.join(root, 'data-'));
    suffix = path.basename(dataDir);
    setEnv({ CANOPY_DATA_DIR: dataDir });
    const item = { color: 'blue', collapsed: false };
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        { ...item, id: SINGLE, name: 'App', type: 'single-repo', order: 0 },
        { ...item, id: MULTI, name: 'Stack', type: 'multi-repo', order: 1 },
      ],
    });
    await writeJson(getWorkspaceConfigPath(SINGLE), {
      version: 1,
      type: 'single-repo',
      repoPath: singleRepo,
    });
    await configureMulti([member('api', apiRepo), member('web', webRepo)]);
    const types = new Map([
      [SINGLE, 'single-repo' as const],
      [MULTI, 'multi-repo' as const],
    ]);
    registerWorkspaceTypes(types);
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
            workspaceType: (id) => types.get(id) ?? null,
            registryComplete: () => true,
            hasCodeReviewRow: () => false,
            daemon: stubDaemonChatScopeWrite,
          }),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    cleanups.push(
      () => setChatScopeDeletionForTests(),
      () => registerWorkspaceTypes(new Map()),
    );
    onCommit = async (_request, commit): Promise<void> => {
      await commit();
    };
    closeW5Store = await installRoutedW5GoldenStore({
      onStore: (installed) => {
        store = installed;
      },
      wrapTransport: (transport) => ({
        ...transport,
        commit: async (request): ReturnType<typeof transport.commit> => {
          const pending: ReturnType<typeof transport.commit>[] = [];
          await onCommit(request, () => {
            const result = transport.commit(request);
            pending.push(result);
            return result;
          });
          return pending[0] ?? transport.commit(request);
        },
      }),
    });
  });
  afterEach(async () => {
    const [restoreDataDir, ...rest] = cleanups.splice(0);
    cleanups.push(...rest);
    await runCleanups();
    await closeW5Store?.();
    await restoreDataDir?.();
  });

  function noChatWork(): void {
    chatReads.length = 0;
    tracked(
      jest.spyOn(chatSessions, 'readDaemonChatActiveSessions'),
    ).mockResolvedValue({ activeChatIds: [], sessions: [] });
    setDaemonChatWorkSourceForTests({
      queuedChats: () => Promise.resolve([]),
      runningWork: () =>
        Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
      waitingRetries: () => Promise.resolve([]),
      savedHookChats: () => Promise.resolve([]),
    });
    cleanups.push(() => setDaemonChatWorkSourceForTests());
  }
  const cliDelete = (
    workspaceId: string,
    worktreeId: string,
    idempotencyKey: string,
  ): ReturnType<typeof deleteRoutedCliWorktree> =>
    deleteRoutedCliWorktree(
      { workspaceId, worktreeId },
      {
        store,
        idempotencyKey,
        signal: new AbortController().signal,
        assertNotInUse: () => Promise.resolve(),
      },
    );
  async function otherProjectStillWorks(): Promise<void> {
    const { record } = await create(MULTI);
    await expect(
      cliDelete(MULTI, record.worktreeId, 'delete-other'),
    ).resolves.toMatchObject({ success: true });
    expect(await rowIds(MULTI)).toEqual([]);
  }
  async function refuses(
    workspaceId: string,
    fields: Fields,
    expected: Record<string, unknown>,
  ): Promise<unknown> {
    const before = await rowIds(workspaceId);
    const refusal = await failureOf(create(workspaceId, fields));
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).toMatchObject(expected);
    expect(await rowIds(workspaceId)).toEqual(before);
    expect(await store.readReservations()).toEqual([]);
    return refusal;
  }

  it('starts watching pull requests for a new worktree, following only the last selection', async () => {
    startPolling(() => null);
    stopPolling();
    const { worktreeId } = (await create(SINGLE)).record;
    cleanups.push(async () => {
      stopTracking(SINGLE, worktreeId);
      stopPolling();
      await settleDetachedWork();
    });
    await settleDetachedWork();
    const { createdAt } = await persistedRow(SINGLE, worktreeId);
    const chosen = {
      projectId: SINGLE,
      worktreeId,
      createdAt,
      focusedIntervalMs: 60_000,
    };
    const select = jest.mocked(selectPrForegroundInDaemon);
    select.mockResolvedValueOnce(chosen);
    await setForegroundWorktree(SINGLE, worktreeId);
    expect(getForegroundWorktreeKey()).toBe(`${SINGLE}/${worktreeId}`);

    const late = Promise.withResolvers<typeof chosen>();
    select.mockReturnValueOnce(late.promise).mockResolvedValueOnce(undefined);
    const previous = setForegroundWorktree(SINGLE, worktreeId);
    await setForegroundWorktree(null, null);
    late.resolve(chosen);
    await previous;
    expect(getForegroundWorktreeKey()).toBeNull();

    select.mockResolvedValueOnce({ ...chosen, createdAt: 'different' });
    await setForegroundWorktree(SINGLE, worktreeId);
    expect(getForegroundWorktreeKey()).toBeNull();
  });

  it('captures its base and a snapshot of its files for the archive while removal is pending', async () => {
    const { worktreeId } = (await create(SINGLE, from('develop'))).record;
    const row = await persistedRow(SINGLE, worktreeId);
    cleanups.push(markWorkspaceTargetRemovalPending(SINGLE, worktreeId), () =>
      setArchivedContainerGitIoExecutorForTests(),
    );
    setArchivedContainerGitIoExecutorForTests((request, signal) =>
      executeArchiveIoRequest(request, signal ?? new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
    );
    const captured = await captureArchivedContainerGitState({
      workspaceId: SINGLE,
      containerId: worktreeId,
      workspaceType: 'single-repo',
      worktreePath: getWorktreeDir(SINGLE, worktreeId),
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
    const [repository] = captured.gitState.repositories;
    expect(repository).toMatchObject({
      comparisonBaseBranch: 'develop',
      baseBranchCommit: git(singleRepo, 'rev-parse', 'develop'),
    });
    if (!repository) throw new Error('Missing archive repository');
    expect(
      git(
        repository.referenceRepoPath,
        'rev-parse',
        `${repository.snapshotRef}^{commit}`,
      ),
    ).toBe(repository.worktreeSnapshotCommit);
  });

  describe('left registered in Git without a folder or a saved worktree', () => {
    it('keeps the registration, its branch and a quarantined archive at launch', async () => {
      await writeWorkspaceWorktrees(SINGLE, []);
      const addCheckout = async (name: string): Promise<string> => {
        const checkout = getWorktreeDir(SINGLE, name);
        await mkdir(path.dirname(checkout), { recursive: true });
        const branch = `${name}-${suffix}`;
        git(singleRepo, 'worktree', 'add', '-b', branch, checkout, 'main');
        return checkout;
      };
      const gone = await addCheckout('gone');
      await rm(gone, { recursive: true });
      const held = await addCheckout('held');
      const quarantine = path.join(
        path.dirname(held),
        '.held.archive-quarantine',
      );
      await rename(held, quarantine);
      const { reconcileGitPendingWorktrees } =
        await import('../worktree-boot-recovery');
      const workspaces = await import('../workspace-service');
      const listed = await workspaces.listWorkspaceItems();
      tracked(jest.spyOn(workspaces, 'listWorkspaceItems')).mockResolvedValue(
        listed
          .filter((entry) => entry.id === SINGLE)
          .map((entry) => ({ ...entry, worktrees: [] })),
      );
      await reconcileGitPendingWorktrees();
      for (const checkout of [gone, held])
        expect(await isRegistered(singleRepo, checkout)).toBe(true);
      for (const name of ['gone', 'held'])
        expect(hasBranch(singleRepo, `${name}-${suffix}`)).toBe(true);
      expect(existsSync(path.join(quarantine, 'README.md'))).toBe(true);
    });

    it.each<[string, string[], string]>([
      ['a repository the worktree leaves out', ['api'], 'web'],
      ['a worktree without repositories', [], 'api'],
    ])(
      'reports, and keeps, a checkout found under %s through a linked data folder',
      async (_case, includedRepoIds, stray) => {
        const repo = stray === 'api' ? apiRepo : webRepo;
        const row: WorktreeData = {
          uuid: randomUUID(),
          displayName: 'scoped',
          branchName: 'scoped',
          createdAt: '2026-01-01T00:00:00.000Z',
          includedRepoIds,
        };
        const checkout = memberDir(row.uuid, stray);
        const branchName = `stray-${suffix}`;
        await mkdir(path.dirname(checkout), { recursive: true });
        git(repo, 'worktree', 'add', '-b', branchName, checkout, 'main');
        const config = await readWorkspaceConfig(MULTI);
        const dataDir = process.env.CANOPY_DATA_DIR ?? '';
        await symlink(dataDir, `${dataDir}-alias`, 'junction');
        setEnv({ CANOPY_DATA_DIR: `${dataDir}-alias` });

        const issues = await inspectWorktreeCreationRecovery(MULTI, config, [
          row,
        ]);
        const recovery = {
          phase: 'orphan-checkout',
          repositoryPath: repo,
          branchName,
        };
        expect(issues).toMatchObject([{ fixPrompt: null, recovery }]);
        expect(
          await canonicalizePossiblyMissingPath(
            issues[0]?.recovery?.checkoutPath ?? '',
          ),
        ).toBe(await canonicalizePossiblyMissingPath(checkout));
        expect(await isRegistered(repo, checkout)).toBe(true);
        expect(existsSync(checkout)).toBe(true);
      },
    );
  });

  posixIt.each([
    [SINGLE, undefined],
    [MULTI, 'api'],
  ])(
    'opens its first terminal in the finished checkout, waiting for Git (%s)',
    async (workspaceId, repoId) => {
      const checkoutStarted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const add = worktreeGit.createWorktree;
      tracked(jest.spyOn(worktreeGit, 'createWorktree')).mockImplementation(
        async (...args) => {
          checkoutStarted.resolve();
          await release.promise;
          return add(...args);
        },
      );
      tracked(jest.spyOn(desktopTerminalShells, 'profile')).mockReturnValue({
        shell: '/bin/sh',
        args: ['-f'],
        shellBasename: 'sh',
      });
      let output = '';
      const exit = Promise.withResolvers<number | null>();
      cleanups.push(
        workerTerminal.addEventListener((event) => {
          if (event.type === 'output')
            output += Buffer.from(event.payload.data).toString('utf8');
          if (event.type === 'exit') exit.resolve(event.payload.exitCode);
        }),
        async () => {
          release.resolve();
          await settled.promise;
          workerTerminal.killAll();
        },
      );
      const { record } = await create(workspaceId, {
        deferGitSetup: true,
        onGitSetupSettled: () => settled.resolve(),
      });
      expect(record.setupPhase).toBe('git-pending');
      await checkoutStarted.promise;
      const opened = jest.fn();
      const terminal = spawnTerminalForRenderer({
        projectId: workspaceId,
        selectedRepoId: repoId,
        worktreeId: record.worktreeId,
        cols: 80,
        rows: 24,
        terminalProfileId: 'bash',
      });
      void terminal.then(opened, opened);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(opened).not.toHaveBeenCalled();
      release.resolve();
      workerTerminal.write(
        (await terminal).id,
        "printf '\nCANOPY_CWD='; pwd -P; test -f README.md; exit $?\r",
      );
      expect(await exit.promise).toBe(0);
      const cwd = repoId
        ? memberDir(record.worktreeId, repoId)
        : getWorktreeDir(workspaceId, record.worktreeId);
      expect(output).toContain(`CANOPY_CWD=${realpathSync(cwd)}\r\n`);
    },
  );

  posixIt(
    'refuses while the chosen Git is missing and creates once it is back',
    async () => {
      setEnv({
        CANOPY_GIT_EXECUTABLE: process.env.CANOPY_GIT_EXECUTABLE ?? '',
      });
      asLinux();
      const selected = path.join(root, 'selected-git', 'git');
      await mkdir(path.dirname(selected), { recursive: true });
      cleanups.push(() => clearCachedGitExecutablePath());
      await setCachedGitExecutablePath(selected);
      expect(await detectGitExecutableShared({ force: true })).toMatchObject({
        status: { required: true, ready: false },
      });
      await refuses(
        SINGLE,
        {},
        {
          message: expect.stringContaining(
            'Selected Git executable cannot be used',
          ),
        },
      );
      await symlink('/usr/bin/git', selected);
      const { record } = await create(SINGLE);
      expect(await detectGitExecutableShared()).toMatchObject({
        status: { ready: true, path: selected },
      });
      await expectRecordPersisted(SINGLE, record);
      expect(branchOf(getWorktreeDir(SINGLE, record.worktreeId))).toBe(
        record.branchName,
      );
    },
  );

  function automations(): AutomationsService {
    const service = new AutomationsService();
    service.configure({
      getMainWindow: () => null,
      ensureAppAdvisorWindow: () =>
        Promise.resolve({ open: false, focused: false }),
      sendAppAdvisorWindowCommand: () => {},
    });
    return service;
  }

  it('runs a saved workflow schedule where it was saved to run while its project gains and loses a repository', async () => {
    const NOTES = 'notes';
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
    git(codeRepo, 'add', '-A');
    git(codeRepo, 'commit', '-qm', 'Add a workflow');
    git(codeRepo, 'push', '-q');
    await writeJson(getWorkspaceConfigPath(SINGLE), {
      version: 1,
      type: 'single-repo',
      repoPath: codeRepo,
    });
    const item = { color: 'blue', collapsed: false };
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        { ...item, id: SINGLE, name: 'App', type: 'single-repo', order: 0 },
        { ...item, id: NOTES, name: 'Notes', type: 'cowork', order: 1 },
      ],
    });
    const folder = path.join(
      path.dirname(getWorkspaceConfigPath(NOTES)),
      'home',
    );
    await addWorkflow(folder);
    const nestedRepo = createRepository(folder, 'app');
    const checkouts = (): string[] =>
      [codeRepo, nestedRepo].flatMap((repo) =>
        git(repo, 'worktree', 'list', '--porcelain')
          .split('\n')
          .filter((line) => line.startsWith('worktree '))
          .map((line) => realpathSync(line.slice(9))),
      );
    const started: string[] = [];
    tracked(
      jest.spyOn(
        await import('../../pipelines/pipeline-handlers'),
        'startPipelineExecutionFromMain',
      ),
    ).mockImplementation(({ options }) => {
      started.push(options.cwd ?? '');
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
    ): Promise<unknown> => {
      registerWorkspaceTypes(new Map());
      const service = automations();
      const createdAt = '2026-10-01T00:00:00.000Z';
      const activity: Parameters<(typeof service)['executeAction']>[0] = {
        version: 1,
        id: 'schedule-1',
        name: 'Report',
        enabled: true,
        failureCount: 0,
        schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          workspaceId,
          ...(target && { target }),
          pipelineId: `project--${WORKFLOW}`,
          projectPipelineFilename: WORKFLOW,
          pipelineSource: 'project',
        },
        createdAt,
        updatedAt: createdAt,
      };
      service['ensureFile'] = (): ReturnType<(typeof service)['ensureFile']> =>
        Promise.resolve({
          version: 1,
          activities: [activity],
          recentRuns: [],
          updatedAt: createdAt,
        });
      const before = checkouts();
      started.length = 0;
      await whenRollbackDisabledLoaded();
      const refused = await service['executeAction'](
        activity,
        undefined,
        true,
        randomUUID(),
      ).then(
        () => [],
        (error: unknown) => [
          error instanceof Error ? error.message : String(error),
        ],
      );
      const added = checkouts().filter((entry) => !before.includes(entry));
      await service.dispose();
      expect(added).toHaveLength(
        started.filter((cwd) => cwd !== folder).length,
      );
      return [
        ...refused,
        ...started.map((cwd) =>
          cwd === folder
            ? 'shared folder'
            : added.includes(realpathSync(cwd))
              ? 'new worktree'
              : cwd,
        ),
      ];
    };
    const repository = { id: 'app', name: 'app', repoPath: nestedRepo };
    for (const repos of [[], [repository], []]) {
      await writeJson(getWorkspaceConfigPath(NOTES), {
        version: 1,
        type: 'cowork',
        repos,
      });
      expect([
        await runAfterRestart(NOTES),
        await runAfterRestart(NOTES, { kind: 'project' }),
        await runAfterRestart(NOTES, { kind: 'new_worktree' }),
        await runAfterRestart(SINGLE),
        await runAfterRestart(SINGLE, { kind: 'new_worktree' }),
      ]).toEqual([
        ['shared folder'],
        ['shared folder'],
        [PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR],
        ['new worktree'],
        ['new worktree'],
      ]);
    }
  });

  const ignoreFile = async (repo: string): Promise<void> => {
    const exclude = path.join(repo, '.git/info/exclude');
    const original = existsSync(exclude)
      ? await readFile(exclude, 'utf8')
      : null;
    await mkdir(path.dirname(exclude), { recursive: true });
    await writeFile(exclude, (original ?? '') + '\n.env\n');
    cleanups.push((): Promise<void> =>
      original === null ? rm(exclude) : writeFile(exclude, original),
    );
  };

  describe('for a scheduled task whose setup then fails', () => {
    const start = (
      service: AutomationsService,
      workspaceId: string,
    ): Promise<unknown> =>
      service['createReadyWorktree']({
        type: 'worktree_prompt',
        workspaceId,
        prompt: 'Never sent',
      });
    beforeEach(noChatWork);

    it.each([
      ['a personal chat', SINGLE],
      ['a file saved at the last moment', SINGLE],
      ['an ignored file', MULTI],
      ['a personal chat', MULTI],
      ['a file edit', SINGLE],
      ['a file saved at the last moment', MULTI],
      ['an ignored file', SINGLE],
      ['a commit on the new branch', MULTI],
      ['a detached HEAD commit', SINGLE],
      ['an unknown starting commit', SINGLE],
      ['unreadable chats', MULTI],
      ['damaged chats', SINGLE],
      ['a running terminal', SINGLE],
      ['nothing', SINGLE],
      ['nothing', MULTI],
    ] as const)(
      'removes the worktree only when untouched: %s (%s)',
      async (activity, workspaceId) => {
        let id = '';
        let notes = '';
        type ChatRead = Promise<ReturnType<typeof chatsOf>>;
        let readUnderLock = false;
        let commit = '';
        const repoOf = (repoId: string): string =>
          workspaceId === SINGLE
            ? getWorktreeDir(SINGLE, id)
            : memberDir(id, repoId);
        const save = (): Promise<void> => writeFile(notes, 'keep this');
        const applyRecord = decisionPort.applyReservedWorktreeRecord;
        tracked(
          jest.spyOn(decisionPort, 'applyReservedWorktreeRecord'),
        ).mockImplementation(async (target, decision) => {
          if (decision.kind !== 'worktree.create.promote')
            return applyRecord(target, decision);
          id = target.worktreeId;
          const repo = repoOf('web');
          notes = path.join(repo, 'notes.txt');
          if (activity === 'a file edit') await save();
          if (activity === 'an ignored file') {
            notes = path.join(repo, '.env');
            await ignoreFile(workspaceId === SINGLE ? singleRepo : webRepo);
            await save();
            expect(git(repo, 'status', '--porcelain')).toBe('');
          }
          if (activity.includes('commit') && activity.startsWith('a ')) {
            if (activity === 'a detached HEAD commit')
              git(repo, 'checkout', '-q', '--detach');
            await save();
            git(repo, 'add', 'notes.txt');
            git(repo, 'commit', '-qm', 'Personal work');
            commit = head(repo);
          }
          throw new Error('Setup failed after checkout');
        });
        if (activity === 'an unknown starting commit') {
          const add = worktreeAdapter.addCreatedWorktree;
          tracked(
            jest.spyOn(worktreeAdapter, 'addCreatedWorktree'),
          ).mockImplementationOnce(async (...args) => {
            const { branch, created } = await add(...args);
            return { branch, created };
          });
        }
        if (activity === 'a file saved at the last moment') {
          const admission = await import('../failed-automation-worktree');
          const admit = admission.assertUntouchedAutomationWorktree;
          tracked(
            jest.spyOn(admission, 'assertUntouchedAutomationWorktree'),
          ).mockImplementationOnce(async (...args) => {
            const result = await admit(...args);
            await save();
            return result;
          });
        }
        tracked(
          jest.spyOn(workerTerminal, 'runningWorktrees'),
        ).mockImplementation(() =>
          activity === 'a running terminal'
            ? [{ projectId: workspaceId, worktreeId: id }]
            : [],
        );
        if (activity !== 'nothing')
          tracked(
            jest.spyOn(runtime, 'queryChatStateForLegacyIpc'),
          ).mockImplementation(({ scope }): ChatRead => {
            if (scope.workspaceId === workspaceId && scope.worktreeId === id)
              readUnderLock = isArchivedWorkspaceOperationLockHeld(workspaceId);
            return activity === 'unreadable chats'
              ? Promise.reject(new Error('Chat read failed'))
              : Promise.resolve(
                  chatsOf(
                    scope,
                    activity === 'a personal chat' && scope.worktreeId === id,
                    activity === 'damaged chats',
                  ),
                );
          });

        await expect(start(automations(), workspaceId)).rejects.toThrow(
          'Setup failed after checkout',
        );
        expect(id).not.toBe('');
        if (activity === 'a personal chat') expect(readUnderLock).toBe(true);
        expect(await rowIds(workspaceId)).toEqual(
          activity === 'nothing' ? [] : [id],
        );
        expect(existsSync(getWorktreeDir(workspaceId, id))).toBe(
          activity !== 'nothing',
        );
        if (activity === 'nothing')
          expect(chatReads).toContainEqual({ workspaceId, worktreeId: id });
        if (activity.includes('file') || commit)
          expect(await readFile(notes, 'utf8')).toBe('keep this');
        if (commit) expect(head(path.dirname(notes))).toBe(commit);
        if (activity === 'a file saved at the last moment') {
          if (workspaceId === MULTI)
            expect(branchOf(repoOf('api'))).not.toBe('');
          const { assertNoDestructiveRecovery } =
            await import('../w5-destructive-recovery');
          await assertNoDestructiveRecovery(workspaceId, id);
        }
      },
    );

    it.each([
      ['a manual create', MULTI],
      ['a scheduled create, readable again by its cleanup', SINGLE],
    ])(
      'keeps every checkout when the saved list becomes unreadable during %s',
      async (caller, workspaceId) => {
        const list = getWorkspaceWorktreesFilePath(workspaceId);
        const add = worktreeGit.createWorktree;
        const checkouts: { path: string; branch: string }[] = [];
        let corrupted: Promise<string> | undefined;
        tracked(jest.spyOn(worktreeGit, 'createWorktree')).mockImplementation(
          async (...args) => {
            const branch = await add(...args);
            checkouts.push({ path: args[1], branch });
            await (corrupted ??= readFile(list, 'utf8').then(async (saved) => {
              await writeFile(list, '{broken');
              return saved;
            }));
            return branch;
          },
        );
        if (workspaceId === MULTI) {
          const settled = Promise.withResolvers<string>();
          const failures: string[] = [];
          await create(MULTI, {
            deferGitSetup: true,
            onGitFailed: ({ error }) => failures.push(error),
            onGitSetupSettled: ({ outcome }) => settled.resolve(outcome),
          });
          expect(await settled.promise).toBe('failed');
          expect(failures).toEqual([
            expect.stringMatching(/storage.*unreadable/i),
          ]);
        } else {
          const service = automations();
          const dispose = service['disposeFailedReadyWorktree'].bind(service);
          let authority = '';
          service['disposeFailedReadyWorktree'] = async (
            ...args
          ): Promise<void> => {
            await writeFile(list, (await corrupted) ?? '');
            ({ authority } = await readWorkspaceWorktreesDetailed(workspaceId, {
              persistRemovalCleanup: false,
            }));
            return dispose(...args);
          };
          await expect(start(service, workspaceId)).rejects.toThrow(
            /storage.*unreadable/i,
          );
          expect(authority).toBe('ok');
        }
        expect(checkouts).toHaveLength(workspaceId === MULTI ? 2 : 1);
        for (const checkout of checkouts) {
          expect(branchOf(checkout.path)).toBe(checkout.branch);
          expect(existsSync(path.join(checkout.path, 'README.md'))).toBe(true);
        }
      },
    );
  });

  it.each([
    'a commit nobody pushed',
    'a chat someone used',
    'a file nobody committed',
    'an ignored file',
    'unreadable chats',
    'nothing',
  ])(
    'removes the worktree made for a session import that fails only when untouched: %s',
    async (activity) => {
      const accountId = 'account-1';
      const { signal } = new AbortController();
      const failure = {
        code: 'core.chat.transfer.failed',
        message: 'The chat could not be saved.',
        retry: { kind: 'never' },
      } as const;
      let id = '';
      let branch = '';
      let commit = '';
      let file = '';
      const instruction = async (
        _name: string,
        { worktreeId }: { worktreeId?: string },
      ): Promise<never> => {
        if (worktreeId === undefined)
          throw new CanopyClientError({
            ...failure,
            kind: 'capability_unavailable',
            details: { reason: 'desktop-destination-required', warnings: [] },
          });
        id = worktreeId;
        branch = (await persistedRow(MULTI, id)).branchName;
        if (
          activity === 'an ignored file' ||
          activity === 'a file nobody committed'
        ) {
          if (activity === 'an ignored file') await ignoreFile(webRepo);
          file = path.join(
            memberDir(id, 'web'),
            activity === 'an ignored file' ? '.env' : 'notes.md',
          );
          await writeFile(file, 'mine\n');
          if (activity === 'an ignored file')
            expect(git(memberDir(id, 'web'), 'status', '--porcelain')).toBe('');
        }
        if (activity === 'unreadable chats')
          tracked(
            jest.spyOn(runtime, 'queryChatStateForLegacyIpc'),
          ).mockRejectedValue(new Error('Chat read failed'));
        if (activity === 'a commit nobody pushed') {
          const repo = memberDir(id, 'web');
          git(repo, 'commit', '-q', '--allow-empty', '-m', 'Their work');
          commit = head(repo);
        }
        if (activity === 'a chat someone used')
          tracked(
            jest.spyOn(runtime, 'queryChatStateForLegacyIpc'),
          ).mockImplementation(({ scope }) =>
            Promise.resolve(chatsOf(scope, true, false)),
          );
        throw new CanopyClientError({
          ...failure,
          kind: 'failed_precondition',
        });
      };
      noChatWork();
      const { DAEMON_DOMAIN_IDS, getDaemonDomainRoute } = daemonRuntimeClient;
      stubbed(
        jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute'),
      ).mockImplementation(
        (domain: Parameters<typeof getDaemonDomainRoute>[0]): unknown =>
          domain === DAEMON_DOMAIN_IDS.cloudAccount
            ? {
                admissionIdentity: (): Promise<string> =>
                  Promise.resolve(accountId),
              }
            : getDaemonDomainRoute(domain),
      );
      stubbed(
        jest.spyOn(cloudAccounts, 'peekCanopyCloudAccountId'),
      ).mockReturnValue(accountId);
      stubbed(
        jest.spyOn(cloudAccounts, 'peekCanopyCloudAccount'),
      ).mockReturnValue({ account: { id: accountId }, authMode: 'oauth' });
      stubbed(
        jest.spyOn(getElectronDaemonHealth(), 'isLatched'),
      ).mockReturnValueOnce(false);
      stubbed(
        jest.spyOn(daemonAccess, 'getElectronDaemonFilesContext'),
      ).mockResolvedValueOnce({
        authorityId: 'authority-1',
        canonicalDataRoot: process.env.CANOPY_DATA_DIR,
      });
      stubbed(
        jest.spyOn(daemonAccess, 'getElectronDaemonConnections'),
      ).mockReturnValueOnce({
        get: () => Promise.resolve({ signal, client: { signal, instruction } }),
      });

      const error = await failureOf(
        importChatSessionInDaemon(
          {
            transferId: 'export-1',
            workspaceId: MULTI,
            _meta: { idempotencyKey: randomUUID() },
          },
          {
            requestId: randomUUID(),
            signal,
            metadata: {},
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'test',
              authorityId: 'authority-1',
              interfaceKind: 'desktop',
              grants: ['core.chat.write'],
            },
          },
        ),
      );
      expect(id).not.toBe('');
      const kept = activity !== 'nothing';
      const checkout = getWorktreeDir(MULTI, id);
      expect(await rowIds(MULTI)).toEqual(kept ? [id] : []);
      expect(existsSync(checkout)).toBe(kept);
      for (const repo of [apiRepo, webRepo])
        expect(hasBranch(repo, branch)).toBe(kept);
      if (commit) expect(head(memberDir(id, 'web'))).toBe(commit);
      if (file) expect(await readFile(file, 'utf8')).toBe('mine\n');
      expect(error).toMatchObject({
        payload: {
          ...(kept && { details: { reason: 'destination-in-use' } }),
          message: kept
            ? `The chat could not be saved. The new worktree was kept at ${checkout}, because it may hold someone's work.`
            : 'The chat could not be saved.',
        },
      });
    },
  );

  it('avoids a name Git still has registered through a linked folder, and other deletes still work', async () => {
    const other = (await create(MULTI)).record.worktreeId;
    const taken = [0, 1]
      .map(claimedName)
      .find((name) => !getWorktreeDir(MULTI, other).endsWith(name));
    if (!taken) throw new Error('No independent checkout name');
    const checkout = getWorktreeDir(SINGLE, taken);
    const parent = path.dirname(checkout);
    const foreign = `foreign-${suffix}`;
    const moved = path.join(`${parent}-moved`, path.basename(checkout));
    await mkdir(path.dirname(moved), { recursive: true });
    git(singleRepo, 'worktree', 'add', '-b', foreign, moved, 'main');
    await rm(moved, { recursive: true });
    await symlink(path.dirname(moved), parent, 'junction');

    const { worktreeId } = (
      await create(SINGLE, {
        ...newBranch(`attempt-${suffix}`),
        claimedWorktreeId: taken,
        idempotencyKey: 'beside-foreign',
      })
    ).record;
    expect((await persistedRow(SINGLE, worktreeId)).displayName).not.toBe(
      taken,
    );
    expect(branchOf(getWorktreeDir(SINGLE, worktreeId))).toBe(
      `attempt-${suffix}`,
    );
    expect(existsSync(getWorktreeDataDir(SINGLE, taken))).toBe(false);
    expect(await store.readReservations()).toEqual([]);
    expect(await isRegistered(singleRepo, checkout)).toBe(true);
    expect(hasBranch(singleRepo, foreign)).toBe(true);
    await expect(
      cliDelete(MULTI, other, 'delete-after-create'),
    ).resolves.toMatchObject({ success: true });
    expect(await rowIds(MULTI)).toEqual([]);
    expect(await rowIds(SINGLE)).toEqual([worktreeId]);
    expect((await lstat(parent)).isSymbolicLink()).toBe(true);
  });

  it.each([true, false])(
    'needs recovery, without blocking other projects, when the reply to its reservation is lost (saved: %s)',
    async (saved) => {
      const lost = new Error('Lost reservation publication reply');
      onCommit = async (request, commit): Promise<void> => {
        const reserving =
          request.operation === 'core.worktree.create' &&
          !request.receipt &&
          request.files.length > 0;
        if (!reserving || saved) await commit();
        if (!reserving) return;
        onCommit = async (_later, next): Promise<void> => {
          await next();
        };
        throw lost;
      };
      const name = claimedName(5);
      const branchName = `uncertain-${suffix}`;
      expect(
        await failureOf(
          create(SINGLE, {
            ...newBranch(branchName),
            claimedWorktreeId: name,
            idempotencyKey: 'uncertain-publication',
          }),
        ),
      ).toBe(lost);
      const [reservation, ...others] = await store.readReservations();
      expect(others).toEqual([]);
      expect(reservation).toMatchObject({
        operation: 'core.worktree.create',
        state: 'recovery-required',
        diagnostics: { workspaceId: SINGLE, ownedPaths: [] },
      });
      expect(await readWorkspaceWorktrees(SINGLE)).toMatchObject(
        saved
          ? [
              {
                displayName: name,
                setupPhase: 'git-pending',
                creation: { operationId: reservation?.reservationId },
              },
            ]
          : [],
      );
      expect(await readdir(getWorktreeDataRootDir(SINGLE))).toHaveLength(1);
      expect(hasBranch(singleRepo, branchName)).toBe(false);
      await otherProjectStillWorks();
    },
  );

  it('keeps files another program put in its folder when a check fails, without blocking other projects', async () => {
    const failure = new Error('Read-only registration probe failed');
    let file = '';
    tracked(
      jest.spyOn(worktreeGit, 'isRegisteredWorktreePath'),
    ).mockImplementationOnce(async () => {
      const dataRoot = getWorktreeDataRootDir(SINGLE);
      const [reserved = ''] = await readdir(dataRoot);
      file = path.join(dataRoot, reserved, 'foreign.txt');
      await writeFile(file, 'keep');
      throw failure;
    });
    expect(
      await failureOf(create(SINGLE, { idempotencyKey: 'probe-failure' })),
    ).toBe(failure);
    expect(await store.readReservations()).toMatchObject([
      {
        state: 'recovery-required',
        diagnostics: { workspaceId: SINGLE, ownedPaths: [] },
      },
    ]);
    expect(await readFile(file, 'utf8')).toBe('keep');
    await otherProjectStillWorks();
  });

  it.each(['has its own folder again', 'has lost the shared folder'])(
    'is not deleted by the CLI while another worktree uses its folder, until that one %s',
    async (wayOut) => {
      const add = async (name: string): Promise<WorktreeData> => {
        const { record } = await create(SINGLE, newBranch(`${name}-${suffix}`));
        return persistedRow(SINGLE, record.worktreeId);
      };
      const row = await add('cli-shared');
      const other = await add('cli-shared-owner');
      const nameOther = async (displayName: string): Promise<void> => {
        const listed = await persistedRow(SINGLE, other.uuid);
        const { updateWorkspaceWorktrees } = workspacePersistence;
        await updateWorkspaceWorktrees(SINGLE, (rows) =>
          rows.filter((entry) => entry.uuid !== other.uuid),
        );
        await updateWorkspaceWorktrees(SINGLE, (rows) => [
          ...rows,
          { ...listed, displayName, replica: undefined },
        ]);
      };
      await nameOther(row.displayName);
      const shared = getWorktreeDir(SINGLE, row.uuid);
      expect(getWorktreeDir(SINGLE, other.uuid)).toBe(shared);
      const work = path.join(shared, 'unsaved.txt');
      await writeFile(work, 'other work\n');
      const rows = await readWorkspaceWorktrees(SINGLE);
      const remove = (): ReturnType<typeof cliDelete> =>
        cliDelete(SINGLE, row.uuid, 'delete-shared-checkout');

      await expect(remove()).rejects.toThrow('uses the same folder');
      expect(await readFile(work, 'utf8')).toBe('other work\n');
      expect(await readWorkspaceWorktrees(SINGLE)).toEqual(rows);
      expect(await store.readReservations()).toEqual([]);

      const own = wayOut === 'has its own folder again';
      if (own) await nameOther(other.displayName);
      else await rm(shared, { recursive: true });
      await expect(remove()).resolves.toMatchObject({ success: true });
      expect(existsSync(shared)).toBe(false);
      expect(await rowIds(SINGLE)).toEqual([other.uuid]);
      expect(existsSync(getWorktreeDir(SINGLE, other.uuid))).toBe(own);
    },
  );

  it.each([
    ['is not saved', false, ['fail']],
    ['is saved without a reply', true, ['save and fail']],
    ['is saved only by its retry', true, ['fail', 'save and fail']],
  ])(
    'is created once when its final receipt %s (deferred: %s)',
    async (_case, deferGitSetup, faults) => {
      const plan = [...faults];
      onCommit = async (request, commit): Promise<void> => {
        const final =
          request.operation === 'core.worktree.create' &&
          request.receipt &&
          request.files.length === 0;
        const fault = final ? plan.shift() : undefined;
        if (fault !== 'fail') await commit();
        if (fault) throw new Error('Lost final decision');
      };
      const settled = Promise.withResolvers<string>();
      const fields: Fields = {
        idempotencyKey: 'final-decision',
        deferGitSetup,
        onGitSetupSettled: ({ outcome }) => settled.resolve(outcome),
      };
      const created = await create(SINGLE, fields);
      expect(await create(SINGLE, fields)).toEqual(created);
      if (deferGitSetup) expect(await settled.promise).toBe('ready');
      expect(plan).toEqual([]);
      expect(await readWorkspaceWorktrees(SINGLE)).toMatchObject([
        { uuid: created.record.worktreeId, setupPhase: 'git-ready' },
      ]);
      expect(await store.readReservations()).toEqual([]);
      expect(branchOf(getWorktreeDir(SINGLE, created.record.worktreeId))).toBe(
        created.record.branchName,
      );
    },
  );

  describe('retried after an update, from the receipt an earlier version saved', () => {
    const createdAt = '2026-10-01T00:00:00.000Z';
    const keyed = (
      workspaceId: string,
      idempotencyKey: string,
    ): W5KeyedOperationInput => ({
      caller: 'desktop-host:worktree-selection',
      operation: 'core.worktree.create',
      idempotencyKey,
      parameters: worktreeCreationKeyedRequest(
        { workspaceId },
        workspaceId === MULTI ? 'multi-repo' : 'single-repo',
      ),
      isPreEffectRefusal: () => false,
    });
    const saveReceipt = (
      workspaceId: string,
      idempotencyKey: string,
      outcome: unknown,
    ): Promise<unknown> =>
      runKeyedW5Operation(
        keyed(workspaceId, idempotencyKey),
        () => undefined,
        (binding) =>
          withW5Commit({ ...binding, outcome }, () =>
            Promise.resolve(undefined),
          ),
      );
    const created = (
      workspaceKind: string,
      id: string,
      displayName?: string,
    ): Record<string, unknown> => ({
      status: 'created',
      workspaceKind,
      record: {
        worktreeId: id,
        branchName: 'saved-branch',
        createdAt,
        setupPhase: 'git-ready',
        trackedBaseBranch: null,
        trackedRepoBaseBranches: {},
        includedRepoIds: null,
      },
      response: {
        id,
        ...(displayName && { displayName }),
        branchName: 'saved-branch',
        createdAt,
      },
    });
    const repairIssues = [
      {
        code: 'missing-gitignore',
        message: 'Missing .gitignore',
        blocking: false,
      },
    ];

    it('answers what was saved and creates nothing', async () => {
      const legacy =
        readWorktreeRowIdentity(SINGLE, 1, { id: 'legacy-saved', createdAt })
          ?.uuid ?? '';
      expect(legacy).toMatch(WORKTREE_UUID_PATTERN);
      const needsRepair = {
        status: 'needs-repair',
        workspaceKind: 'multi-repo',
        worktreeId: 'saved-repair',
        branchName: 'saved-branch',
        repairIssues,
        response: {
          id: 'saved-repair',
          displayName: 'cedar',
          branchName: 'saved-branch',
          needsRepair: true,
          repairIssues,
        },
      };
      const receipts: [string, unknown, unknown?][] = [
        [SINGLE, created('single-repo', 'saved-single', 'maple')],
        [MULTI, created('multi-repo', 'saved-multi', 'birch')],
        [MULTI, needsRepair],
        [
          SINGLE,
          created('single-repo', 'legacy-saved'),
          created('single-repo', legacy, 'legacy-saved'),
        ],
      ];
      for (const [index, receipt] of receipts.entries()) {
        const [workspaceId, saved, expected = saved] = receipt;
        const idempotencyKey = `saved-${index}`;
        await saveReceipt(workspaceId, idempotencyKey, saved);
        expect(
          await createWorktreeFromSelection(
            selection(workspaceId, { idempotencyKey }),
          ),
        ).toEqual(expected);
        expect(await rowIds(workspaceId)).toEqual([]);
      }
      expect(await store.readReservations()).toEqual([]);
    });

    it('refuses a create that maintenance abandoned, in this version and an older one', async () => {
      const outcome = { status: 'create-abandoned' };
      await saveReceipt(SINGLE, 'abandoned-bare', outcome);
      await saveReceipt(SINGLE, 'abandoned', {
        ...outcome,
        workspaceKind: 'single-repo',
        branchName: 'kept-files',
      });
      for (const idempotencyKey of ['abandoned', 'abandoned-bare'])
        await refuses(
          SINGLE,
          { idempotencyKey },
          { name: 'W5CommitRefusedError', reason: 'create-abandoned' },
        );
      const olderDecoder = z.object({
        status: z.enum(['created', 'needs-repair']),
      });
      const work = jest.fn(() => Promise.reject(new Error('Created again')));
      await expect(
        runKeyedW5Operation(
          keyed(SINGLE, 'abandoned'),
          (saved) => olderDecoder.parse(saved),
          work,
        ),
      ).rejects.toThrow();
      expect(work).not.toHaveBeenCalled();
      await create(SINGLE, { idempotencyKey: 'after-abandoned' });
      expect(await rowIds(SINGLE)).toHaveLength(1);
    });
  });

  it('uses the name and id the client already shows, unless taken or misshapen, and replays the same one', async () => {
    const nameOf = async ({
      record,
    }: {
      record: WorktreeCreationRecord;
    }): Promise<string> => {
      await expectRecordPersisted(SINGLE, record);
      return (await persistedRow(SINGLE, record.worktreeId)).displayName;
    };
    const name = claimedName(2);
    const claim = { claimedWorktreeId: name };
    expect(await nameOf(await create(SINGLE, claim))).toBe(name);
    const keyed = { ...claim, idempotencyKey: 'claim-replay' };
    const fallback = await create(SINGLE, keyed);
    expect(await nameOf(fallback)).not.toBe(name);
    expect((await create(SINGLE, keyed)).record).toEqual(fallback.record);
    expect(
      await failureOf(
        create(SINGLE, { ...keyed, claimedWorktreeId: claimedName(3) }),
      ),
    ).toBeInstanceOf(Error);
    expect(await rowIds(SINGLE)).toHaveLength(2);

    for (const misshapen of [
      'not-an-animal',
      `other-${ANIMAL_NAMES[1]}`,
      `${claimedName(1)}-1`,
    ])
      expect(
        await nameOf(await create(SINGLE, { claimedWorktreeId: misshapen })),
      ).not.toBe(misshapen);

    const uuid = randomUUID();
    const both = await create(SINGLE, {
      claimedWorktreeId: uuid,
      claimedWorktreeName: claimedName(6),
    });
    expect(both.record.worktreeId).toBe(uuid);
    expect(await nameOf(both)).toBe(claimedName(6));
    const held = await create(SINGLE, { claimedWorktreeId: uuid });
    expect(held.record.worktreeId).not.toBe(uuid);
    await expectRecordPersisted(SINGLE, held.record);
  });

  it('makes or checks out the chosen branch at its base and saves what it tracks', async () => {
    const plain = await create(SINGLE);
    const { displayName } = await persistedRow(SINGLE, plain.record.worktreeId);
    expect(plain.response).toMatchObject({
      id: plain.record.worktreeId,
      displayName,
    });
    expect(plain.record.branchName).toMatch(
      new RegExp(`^${displayName}-\\d+$`),
    );
    expect(plain.record).toMatchObject({
      setupPhase: 'git-ready',
      trackedBaseBranch: null,
      trackedRepoBaseBranches: {},
      includedRepoIds: null,
    });

    git(singleRepo, 'push', 'origin', 'develop:refs/heads/remote-only');
    git(singleRepo, 'update-ref', '-d', 'refs/remotes/origin/remote-only');
    cleanups.push(() =>
      git(singleRepo, 'push', 'origin', '--delete', 'remote-only'),
    );
    git(singleRepo, 'branch', 'feature/existing', 'main');
    const cases: [Fields, string, string | null, string][] = [
      [
        { ...newBranch(' feature/new '), ...from('develop') },
        'feature/new',
        'develop',
        'develop',
      ],
      [
        { ...newBranch('feature/from-remote'), ...from('remote-only') },
        'feature/from-remote',
        'remote-only',
        'develop',
      ],
      [
        { ...existingBranch('feature/existing'), ...from('main') },
        'feature/existing',
        'main',
        'feature/existing',
      ],
      [
        { branch: { kind: 'suggested', branchName: 'feature/suggested' } },
        'feature/suggested',
        null,
        'main',
      ],
      [
        {
          base: { kind: 'worktree', baseWorktreeId: plain.record.worktreeId },
        },
        '',
        plain.record.branchName,
        plain.record.branchName,
      ],
    ];
    for (const [fields, branchName, trackedBaseBranch, commit] of cases) {
      const { record } = await create(SINGLE, fields);
      const checkout = getWorktreeDir(SINGLE, record.worktreeId);
      expect(record).toMatchObject({
        branchName: branchName || record.branchName,
        trackedBaseBranch,
      });
      await expectRecordPersisted(SINGLE, record);
      expect(branchOf(checkout)).toBe(record.branchName);
      expect(head(checkout)).toBe(git(singleRepo, 'rev-parse', commit));
      expect((await rowIds(SINGLE))[0]).toBe(record.worktreeId);
    }
  });

  it('starts from exactly the chosen ref when tags and odd branch names look the same', async () => {
    const distinct = (message: string): string =>
      git(singleRepo, 'commit-tree', 'main^{tree}', '-m', message);
    const other = distinct('Distinct collision commit');
    git(singleRepo, 'tag', 'develop', other);
    git(singleRepo, 'tag', 'origin/develop', other);
    const odd = ['refs/heads/origin/develop', 'refs/heads/refs/heads/develop'];
    for (const ref of odd) git(singleRepo, 'update-ref', ref, distinct(ref));
    git(singleRepo, 'config', 'branch.autoSetupRebase', 'remote');
    cleanups.push(() => {
      git(singleRepo, 'tag', '-d', 'develop', 'origin/develop');
      for (const ref of odd) git(singleRepo, 'update-ref', '-d', ref);
      git(singleRepo, 'config', '--unset', 'branch.autoSetupRebase');
    });
    const remote = 'refs/remotes/origin/develop';
    const cases: [string, boolean, string, string][] = [
      [remote, true, 'develop', remote],
      ['remote:develop', false, 'develop', remote],
      ['refs/heads/develop', true, 'develop', 'refs/heads/develop'],
      ['refs/heads/origin/develop', true, 'origin/develop', odd[0]],
      ['refs/heads/refs/heads/develop', true, 'refs/heads/develop', odd[1]],
      ['refs/heads/develop', false, 'refs/heads/develop', odd[1]],
    ];
    for (const [index, base] of cases.entries()) {
      const [baseBranch, qualified, tracked, ref] = base;
      const branchName = `feature/exact-${index}`;
      const { record } = await create(SINGLE, {
        ...newBranch(branchName),
        ...from(baseBranch),
        ...(qualified && { baseBranchIsQualified: true }),
      });
      const checkout = getWorktreeDir(SINGLE, record.worktreeId);
      expect([baseBranch, record.trackedBaseBranch, head(checkout)]).toEqual([
        baseBranch,
        tracked,
        git(singleRepo, 'rev-parse', ref),
      ]);
      if (ref !== remote) continue;
      expect(
        git(checkout, 'rev-parse', '--symbolic-full-name', '@{upstream}'),
      ).toBe(remote);
      expect(git(checkout, 'config', `branch.${branchName}.rebase`)).toBe(
        'true',
      );
    }
  });

  posixIt.each([
    ['worktree', 'exit 17'],
    ['branch', 'exit 0'],
  ])(
    'says what Git kept, and keeps it, when the new branch of a %s moves while Git makes it',
    async (operation, finish) => {
      const branch = `tracking-race-${operation}`;
      const ref = `refs/heads/${branch}`;
      const target = path.join(root, branch);
      const executable = path.join(root, `${branch}-git`);
      const marker = path.join(root, `${branch}-advanced`);
      const remote = 'refs/remotes/origin/develop';
      const before = git(singleRepo, 'rev-parse', remote);
      const advanced = git(
        singleRepo,
        ...['commit-tree', 'main^{tree}', '-p', before, '-m', 'Advance'],
      );
      const config = (key: string, value: string): string =>
        git(singleRepo, 'config', '--add', `branch.${branch}.${key}`, value);
      config('description', 'Keep this description');
      config('merge', 'refs/heads/previous-base');
      config('merge', 'refs/heads/second-base');
      await writeFile(
        executable,
        `#!/bin/sh
case " $* " in
  *" branch ${branch} ${remote} "*|*" worktree add -b ${branch} "*)
    if [ ! -f '${marker}' ]; then
      touch '${marker}'
      git "$@" || exit 16
      [ -d '${target}' ] && echo new > '${target}/new-file.txt'
      git update-ref '${ref}' '${advanced}' '${before}' || exit 18
      ${finish}
    fi
    ;;
esac
exec git "$@"
`,
        { mode: 0o700 },
      );
      setEnv({ CANOPY_GIT_EXECUTABLE: executable });
      const failure = await failureOf(
        operation === 'worktree'
          ? worktreeGit.createWorktreeFromStartPoint(
              singleRepo,
              target,
              branch,
              `${before}^{commit}`,
              { trackingRef: remote },
            )
          : createGitBranch(
              worktreeGit.gitBranchWritePort(singleRepo),
              branch,
              'develop',
              { baseBranch: { branch: 'develop', remote: true } },
            ),
      );
      const kept = operation === 'worktree';
      const message = failure instanceof Error ? failure.message : '';
      for (const fact of [
        'Branch exists.',
        `HEAD is on "${kept ? branch : 'main'}".`,
        'Upstream is configured.',
        ...(kept ? ['Worktree exists.'] : []),
      ])
        expect(message).toContain(fact);
      expect(git(singleRepo, 'rev-parse', ref)).toBe(advanced);
      const get = (key: string): string =>
        git(singleRepo, 'config', '--get-all', `branch.${branch}.${key}`);
      expect([get('description'), get('remote'), get('merge')]).toEqual([
        'Keep this description',
        'origin',
        'refs/heads/previous-base\nrefs/heads/second-base\nrefs/heads/develop',
      ]);
      expect(branchOf(singleRepo)).toBe('main');
      if (!kept) return;
      expect(branchOf(target)).toBe(branch);
      expect(existsSync(path.join(target, 'new-file.txt'))).toBe(true);
    },
  );

  it('answers at once when Git setup is deferred, then becomes ready or shows why it failed', async () => {
    const fields = (settled: (outcome: string) => void): Fields => ({
      ...from('main'),
      deferGitSetup: true,
      onGitSetupSettled: ({ outcome }) => settled(outcome),
    });
    const ready = Promise.withResolvers<string>();
    const { record } = await create(SINGLE, fields(ready.resolve));
    expect(record).toMatchObject({
      setupPhase: 'git-pending',
      trackedBaseBranch: 'main',
    });
    expect(await ready.promise).toBe('ready');
    await expectRecordPersisted(SINGLE, { ...record, setupPhase: 'git-ready' });

    const gitError = 'fatal: simulated worktree add';
    for (const add of [
      'createWorktree',
      'createWorktreeFromStartPoint',
    ] as const)
      tracked(jest.spyOn(worktreeGit, add)).mockRejectedValueOnce(
        new Error(gitError),
      );
    const settled = Promise.withResolvers<string>();
    const failures: unknown[] = [];
    const startProjectPostCreateSetup = jest.fn(() => Promise.resolve());
    const { worktreeId } = (
      await create(SINGLE, {
        ...fields(settled.resolve),
        startPostCreateSetup: true,
        startProjectPostCreateSetup,
        onGitFailed: (event) => failures.push(event),
      })
    ).record;
    expect(await settled.promise).toBe('failed');
    expect(failures).toMatchObject([
      {
        projectId: SINGLE,
        worktreeId,
        error: gitError,
        healthIssue: { code: 'git-error', status: 'broken', gitError },
      },
    ]);
    expect(startProjectPostCreateSetup).not.toHaveBeenCalled();
    expect(await persistedRow(SINGLE, worktreeId)).toMatchObject({
      setupPhase: 'git-pending',
      creation: { state: 'recovery-required', phase: 'git-setup' },
    });
  });

  it('is filed in the sidebar group it was created from', async () => {
    initializeSidebarItemGroups();
    cleanups.push(() =>
      setWorktreeRegistryReconciler((_workspaceId, _current, next) =>
        Promise.resolve({ rows: next }),
      ),
    );
    const first = (await create(SINGLE)).record.worktreeId;
    const group = {
      id: 'grp-review',
      name: 'Review',
      color: 'neutral',
      collapsed: false,
    };
    const file = getSidebarItemGroupsFilePath(SINGLE);
    await writeJson(file, {
      version: 1,
      groups: [{ ...group, memberIds: [first] }],
    });
    const { record } = await create(SINGLE, { sidebarItemGroupId: group.id });
    expect(await readJson(file)).toEqual({
      version: 1,
      groups: [{ ...group, memberIds: [first, record.worktreeId] }],
    });
  });

  it('refuses a choice the project cannot make, saving nothing and freeing the retry', async () => {
    const suggested: Fields = {
      branch: { kind: 'suggested', branchName: 'feature/x' },
    };
    const cases: [string, Fields, string | undefined, string][] = [
      [
        SINGLE,
        { base: { kind: 'per-repository', baseBranches: { app: 'main' } } },
        'invalid-selection',
        'baseBranchesByRepo is only supported for multi-repository projects',
      ],
      [
        MULTI,
        { workspaceKind: 'single-repo' },
        'unsupported-workspace',
        `Project ${MULTI} is not a single-repo project`,
      ],
      [
        SHARED_CONTAINER_VIEWER_PROJECT_ID,
        {},
        'read-only-scope',
        'Shared-container recipient workspaces are read-only',
      ],
      [
        MULTI,
        { includedRepoIds: ['docs'] },
        'invalid-repository-selection',
        'Cannot create worktree: included repo docs is not in the project.',
      ],
      [
        MULTI,
        suggested,
        'invalid-selection',
        `Project ${MULTI} has no source repository; suggestedBranch requires a source-backed multi-repo project`,
      ],
      [
        'missing',
        { workspaceKind: 'multi-repo' },
        undefined,
        'Project missing not found',
      ],
      ...['../escape', 'Upper', 'a/b', ''].map(
        (claimedWorktreeId): (typeof cases)[number] => [
          SINGLE,
          { claimedWorktreeId },
          undefined,
          'Invalid',
        ],
      ),
      [
        SINGLE,
        { ...from('origin/missing-base'), idempotencyKey: 'missing-base' },
        undefined,
        'was not found',
      ],
    ];
    for (const [workspaceId, fields, reason, message] of cases) {
      const refusal = await failureOf(create(workspaceId, fields));
      expect(refusal instanceof Error && refusal.message).toContain(message);
      if (reason) expect(refusal).toMatchObject({ reason });
      expect(await store.readReservations()).toEqual([]);
    }
    expect(await rowIds(SINGLE)).toEqual([]);
    expect(await rowIds(MULTI)).toEqual([]);

    const cause = new W5AuthorityUnreachableError('refused', 'held');
    const manifests = workspacePersistence.getWorkspaceManifestRepository();
    const read = jest
      .spyOn(manifests, 'read')
      .mockResolvedValue({ authority: 'unreadable', error: cause });
    const refusal = await failureOf(create(SINGLE));
    read.mockRestore();
    expect(refusal).toMatchObject({
      reason: 'configuration-unavailable',
      message: W5_UNREACHABLE_READ_MESSAGE,
      cause,
    });
    expect(toAppError(refusal)).toMatchObject({
      code: 'external.service_unavailable',
    });
    expect(await rowIds(SINGLE)).toEqual([]);
  });

  it('refuses a branch another worktree has, before saving anything', async () => {
    const listed = `held-in-list-${suffix}`;
    const { worktreeId } = (await create(SINGLE, newBranch(listed))).record;
    const lost = getWorktreeDir(SINGLE, worktreeId);
    git(singleRepo, 'worktree', 'remove', '--force', lost);
    git(singleRepo, 'branch', '-D', listed);
    const list = getWorkspaceWorktreesFilePath(SINGLE);
    const before = await readFile(list, 'utf8');
    const again = failureOf(
      create(SINGLE, { ...newBranch(listed), idempotencyKey: 'listed' }),
    );
    const inUse: unknown = expect.stringContaining('already in use or invalid');
    expect(await again).toMatchObject({
      message: inUse,
    });
    expect(await readFile(list, 'utf8')).toBe(before);
    expect(await store.readReservations()).toEqual([]);

    const branchName = `feature/held-${suffix}`;
    const suggested: Fields = {
      branch: { kind: 'suggested', branchName },
      deferGitSetup: true,
    };
    const hold = (repo: string, branchName: string): string => {
      const holder = path.join(root, `${path.basename(repo)}-${suffix}`);
      git(repo, 'worktree', 'add', '-q', '-b', branchName, holder);
      cleanups.push(() => git(repo, 'worktree', 'remove', '--force', holder));
      return holder;
    };
    const checkedOut: unknown = expect.stringContaining(
      `Branch "${branchName}" is already checked out at `,
    );
    const taken = { reason: 'branch-checked-out', message: checkedOut };
    const holder = hold(singleRepo, branchName);
    await refuses(SINGLE, suggested, taken);
    git(holder, 'checkout', '-q', '--detach');
    expect((await create(SINGLE, suggested)).record.branchName).toBe(
      branchName,
    );
    await settleDetachedWork();
    const memberBranch = `feature/member-${suffix}`;
    const { reason } = taken;
    hold(webRepo, memberBranch);
    await refuses(MULTI, existingBranch(memberBranch), { reason });
    expect(hasBranch(apiRepo, memberBranch)).toBe(false);
    await configureMulti([member('web', webRepo)], singleRepo);
    const branch = { kind: 'suggested', branchName: memberBranch } as const;
    await refuses(MULTI, { ...suggested, branch }, { reason });
  });

  describe('then edited or moved in the list', () => {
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
    const update = (
      worktreeId: string,
      fields: Record<string, unknown>,
    ): ReturnType<typeof updateWorktree> =>
      updateWorktree(standIn({ workspaceId: SINGLE, worktreeId, ...fields }));
    const move = (
      fields: Record<string, unknown>,
    ): ReturnType<typeof moveWorktree> =>
      moveWorktree(standIn({ workspaceId: SINGLE, ...fields }));

    it('refuses an invalid change and writes nothing', async () => {
      const [a, hidden, b] = [row(), row({ hidden: true }), row()];
      await writeWorkspaceWorktrees(SINGLE, [a, hidden, b]);
      const before = await listBytes();
      const invalid = (message: string): Record<string, unknown> => ({
        reason: 'invalid-patch',
        message,
      });
      const patch = { pinned: true };
      const notFound = { reason: 'not-found' };
      const badId = { name: IdentifierValidationError.name };
      const repoBases = (bases: unknown): Record<string, unknown> => ({
        patch: { trackedRepoBaseBranches: bases },
      });
      const updates: [Record<string, unknown>, Record<string, unknown>][] = [
        [
          { patch: { status: 'done' } },
          invalid('Unknown worktree patch field'),
        ],
        [{ patch, chatId: 'chat' }, invalid('Invalid worktree update request')],
        [{ patch: { label: 5 } }, invalid('Invalid worktree label')],
        [
          { patch: { hidden: 'yes' } },
          invalid('Invalid worktree hidden state'),
        ],
        [{ patch: { pinned: 1 } }, invalid('Invalid worktree pinned state')],
        [
          { patch: { branchGroupingOverride: 'stack' } },
          invalid('Invalid worktree branch grouping override'),
        ],
        [
          { patch: { trackedBaseBranch: '  ' } },
          invalid('baseBranch is required.'),
        ],
        [repoBases({ app: '' }), invalid('baseBranch is required.')],
        [repoBases(['main']), invalid('Invalid per-repository base branches')],
        [
          repoBases({ Repo_A: 'main' }),
          invalid(
            'Invalid repoId: must be lowercase alphanumeric with hyphens',
          ),
        ],
        [{ patch: {} }, invalid('A worktree update needs at least one field')],
        [{ worktreeId: 'Bad Id', patch }, badId],
        [{ patch, worktreeOrder: ['Bad Id'] }, badId],
        [{ worktreeId: 'gone-row', patch }, notFound],
        [{ patch, expectedCreatedAt: '2026-11-30T00:00:00.000Z' }, notFound],
        [
          { workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID, patch },
          { reason: 'read-only-scope' },
        ],
      ];
      for (const [fields, refusal] of updates)
        await expect(update(a.uuid, fields)).rejects.toMatchObject(refusal);
      const target = { activeWorktreeId: a.uuid, overWorktreeId: b.uuid };
      const moves: typeof updates = [
        [{ overWorktreeId: hidden.uuid }, notFound],
        [
          { sidebarItemGroupId: 'group-1' },
          invalid('Invalid worktree reorder request'),
        ],
        [
          { workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
          { reason: 'read-only-scope' },
        ],
      ];
      for (const [fields, refusal] of moves)
        await expect(move({ ...target, ...fields })).rejects.toMatchObject(
          refusal,
        );
      expect(await listBytes()).toBe(before);
    });

    it('saves each kind of change and reports whether anything changed', async () => {
      const bases = (
        map: Record<string, string | null>,
      ): Record<string, unknown> => ({ trackedRepoBaseBranches: map });
      const generated = {
        labelSource: 'generated',
        labelProvisional: true,
      } as const;
      const cases: [
        Partial<WorktreeData>,
        Record<string, unknown>,
        Record<string, unknown> | null,
      ][] = [
        [
          { label: 'old', ...generated },
          { label: '  Docs  ' },
          {
            label: 'Docs',
            labelSource: undefined,
            labelProvisional: undefined,
          },
        ],
        [
          { label: 'Docs' },
          { label: null },
          { labelSource: 'manual', label: undefined },
        ],
        [
          generated,
          { label: '' },
          { labelSource: 'manual', labelProvisional: undefined },
        ],
        [{ hidden: true }, { hidden: false }, { hidden: undefined }],
        [{}, { pinned: true }, { pinned: true }],
        [
          { branchGroupingOverride: 'group' },
          { branchGroupingOverride: null },
          { branchGroupingOverride: undefined },
        ],
        [
          { trackedBaseBranch: 'main' },
          { trackedBaseBranch: null },
          { trackedBaseBranch: null },
        ],
        [
          { branchGroupingParentWorktreeId: 'parent-row' },
          { trackedBaseBranch: ' develop ' },
          {
            trackedBaseBranch: 'develop',
            branchGroupingParentWorktreeId: undefined,
          },
        ],
        [
          { trackedRepoBaseBranches: { app: 'main' } },
          bases({ app: null }),
          { trackedRepoBaseBranches: undefined },
        ],
        [
          {},
          bases({ __workspace_root__: 'develop' }),
          bases({ __workspace_root__: 'develop' }),
        ],
        [
          { label: 'Docs', pinned: true },
          { label: 'Docs', pinned: true },
          null,
        ],
        [{}, { label: null }, null],
        [{}, { pinned: false }, null],
      ];
      for (const [seed, patch, change] of cases) {
        const { uuid, ...fields } = row(seed);
        await writeWorkspaceWorktrees(SINGLE, [{ uuid, ...fields }]);
        const before = await persistedRow(SINGLE, uuid);
        const bytes = await listBytes();
        const outcome = await update(uuid, { patch });
        const after = await persistedRow(SINGLE, uuid);
        expect({ patch, after }).toEqual({
          patch,
          after: { ...before, ...change },
        });
        expect(outcome).toEqual({ worktree: after, changed: change !== null });
        if (!change) expect(await listBytes()).toBe(bytes);
      }
    });

    it('orders rows around hidden ones and replays a retry without writing', async () => {
      const [a, hidden, b, c] = [row(), row({ hidden: true }), row(), row()];
      await writeWorkspaceWorktrees(SINGLE, [a, hidden, b, c]);
      const moved = {
        activeWorktreeId: a.uuid,
        overWorktreeId: c.uuid,
        idempotencyKey: 'move',
      };
      await move(moved);
      const order = [b.uuid, hidden.uuid, c.uuid, a.uuid];
      expect(await rowIds(SINGLE)).toEqual(order);
      await move(moved);
      expect(await rowIds(SINGLE)).toEqual(order);

      const keyed = {
        patch: { trackedBaseBranch: ' develop ' },
        idempotencyKey: 'update',
      };
      const first = await update(b.uuid, keyed);
      await update(b.uuid, {
        patch: { trackedBaseBranch: 'main', branchGroupingOverride: 'ungroup' },
        worktreeOrder: [c.uuid, 'gone-row', b.uuid, a.uuid, hidden.uuid],
      });
      const before = await listBytes();
      expect(
        await update(b.uuid, {
          ...keyed,
          patch: { trackedBaseBranch: 'develop' },
        }),
      ).toEqual(first);
      await expect(
        update(b.uuid, { ...keyed, patch: { trackedBaseBranch: 'release' } }),
      ).rejects.toMatchObject({ reason: 'key-reused' });
      expect(await listBytes()).toBe(before);
      expect(await rowIds(SINGLE)).toEqual([
        c.uuid,
        b.uuid,
        a.uuid,
        hidden.uuid,
      ]);
      expect(await persistedRow(SINGLE, b.uuid)).toMatchObject({
        trackedBaseBranch: 'main',
        branchGroupingOverride: 'ungroup',
      });
    });
  });

  describe('in a project with several repositories', () => {
    it('checks out each included repository at its own base', async () => {
      const both = { api: 'main', web: 'develop' };
      const first = await create(MULTI, {
        ...newBranch('feature/stack'),
        base: { kind: 'per-repository', baseBranches: both },
      });
      const { worktreeId } = first.record;
      expect(first.record).toMatchObject({
        branchName: 'feature/stack',
        setupPhase: 'git-ready',
        trackedBaseBranch: null,
        trackedRepoBaseBranches: both,
        includedRepoIds: null,
      });
      await expectRecordPersisted(MULTI, first.record);
      expect(branchOf(memberDir(worktreeId, 'api'))).toBe('feature/stack');
      const headOf = (id: string, repoId: string): string =>
        head(memberDir(id, repoId));
      expect(headOf(worktreeId, 'api')).toBe(git(apiRepo, 'rev-parse', 'main'));
      expect(headOf(worktreeId, 'web')).toBe(
        git(webRepo, 'rev-parse', 'develop'),
      );

      const next = await create(MULTI, {
        base: { kind: 'worktree', baseWorktreeId: worktreeId },
      });
      expect(next.record.trackedRepoBaseBranches).toEqual({
        api: 'feature/stack',
        web: 'feature/stack',
      });
      const web = await create(MULTI, {
        ...from('develop'),
        includedRepoIds: ['web'],
      });
      expect(web.record).toMatchObject({
        includedRepoIds: ['web'],
        trackedRepoBaseBranches: { web: 'develop' },
      });
      await expectRecordPersisted(MULTI, web.record);
      expect(
        await readdir(path.dirname(memberDir(web.record.worktreeId, 'web'))),
      ).toEqual(['web']);
    });

    it('refuses while it cannot tell who owns the project, or when an organization takes it over, and frees the retry', async () => {
      const read = workspacePersistence.readWorkspaceOwnership;
      for (const [failAt, organization] of [
        [1, false],
        [2, false],
        [3, true],
      ] as const) {
        let calls = 0;
        const ownership = jest
          .spyOn(workspacePersistence, 'readWorkspaceOwnership')
          .mockImplementation(async (workspaceId) => {
            calls += 1;
            const current = await read(workspaceId);
            if (calls < failAt || current.authority !== 'ok') return current;
            return organization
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
              : { authority: 'unreadable' };
          });
        const fields = {
          ...newBranch(`owner-${failAt}`),
          idempotencyKey: `owner-${failAt}`,
        };
        await refuses(MULTI, fields, { reason: 'configuration-unavailable' });
        expect(calls).toBeGreaterThanOrEqual(failAt);
        ownership.mockRestore();
        expect(hasBranch(apiRepo, `owner-${failAt}`)).toBe(false);
        await create(MULTI, fields);
      }
    });

    it.each<[string, string[] | undefined, string?]>([
      ['its owner cannot be read', undefined],
      ['a repository was removed', ['api'], 'repositories changed'],
      [
        'a repository was added',
        ['api', 'web', 'docs'],
        'repositories changed',
      ],
    ])(
      'needs recovery instead of becoming ready when, after checkout, %s',
      async (_case, members, message = '') => {
        const paths: Record<string, string> = {
          api: apiRepo,
          web: webRepo,
          docs: singleRepo,
        };
        const add = worktreeAdapter.addCreatedWorktree;
        const read = workspacePersistence.readWorkspaceOwnership;
        let reads = 0;
        if (!members)
          tracked(
            jest.spyOn(workspacePersistence, 'readWorkspaceOwnership'),
          ).mockImplementation((workspaceId) => {
            reads += 1;
            return reads > 3
              ? Promise.resolve({ authority: 'unreadable' })
              : read(workspaceId);
          });
        tracked(
          jest.spyOn(worktreeAdapter, 'addCreatedWorktree'),
        ).mockImplementation(async (...args) => {
          const added = await add(...args);
          if (members)
            await configureMulti(members.map((id) => member(id, paths[id])));
          return added;
        });
        const failure = await failureOf(
          create(MULTI, newBranch(`after-checkout-${suffix}`)),
        );
        expect(failure instanceof Error && failure.message).toContain(message);
        expect(failure).not.toHaveProperty('reason');
        const rows = await readWorkspaceWorktrees(MULTI);
        expect(rows).toMatchObject([
          { creation: { state: 'recovery-required' } },
        ]);
        expect(rows[0]?.setupPhase).not.toBe('git-ready');
      },
    );

    it('never makes an existing branch again from the default when it is deleted before its checkout', async () => {
      const branch = `shared-${suffix}`;
      git(apiRepo, 'branch', branch);
      git(webRepo, 'branch', branch, 'develop');
      const fetch = worktreeGit.fetchOrigin;
      let fetches = 0;
      tracked(jest.spyOn(worktreeGit, 'fetchOrigin')).mockImplementation(
        async (repoPath, ...rest) => {
          if (path.resolve(repoPath) === path.resolve(webRepo)) fetches += 1;
          if (fetches === 2 && hasBranch(webRepo, branch))
            git(webRepo, 'branch', '-D', branch);
          return fetch(repoPath, ...rest);
        },
      );
      await expect(create(MULTI, existingBranch(branch))).rejects.toThrow(
        'is gone now',
      );
      expect(hasBranch(webRepo, branch)).toBe(false);
      expect(await readWorkspaceWorktrees(MULTI)).toMatchObject([
        { creation: { state: 'recovery-required' } },
      ]);
    });

    describe('from a branch only some repositories have', () => {
      let branch: string;
      beforeEach(() => {
        branch = `partial-${suffix}`;
      });
      const failFetch = (
        repos: string[],
        fail: (signal?: AbortSignal) => Promise<never>,
      ): jest.SpyInstance => {
        const fetch = worktreeGit.fetchOrigin;
        return tracked(
          jest.spyOn(worktreeGit, 'fetchOrigin'),
        ).mockImplementation((repoPath, options) =>
          repos.includes(repoPath) && options?.timeoutMs === FETCH_TIMEOUT_MS
            ? fail(options.signal)
            : fetch(repoPath, options),
        );
      };
      const offline = (): Promise<never> =>
        Promise.reject(new Error('offline'));
      const unchecked = (): Record<string, string> => ({
        reason: 'origin-unchecked',
        message: `Couldn't check origin for branch "${branch}" in "web". Try again when origin is reachable.`,
      });
      const expectHeads = async (web: string): Promise<void> => {
        const [worktreeId = ''] = await rowIds(MULTI);
        expect(head(memberDir(worktreeId, 'api'))).toBe(
          git(apiRepo, 'rev-parse', branch),
        );
        expect(head(memberDir(worktreeId, 'web'))).toBe(
          git(webRepo, 'rev-parse', web),
        );
      };

      it('refuses when none has it, says so when offline, and frees the retry', async () => {
        const fields = { ...existingBranch(branch), idempotencyKey: 'nowhere' };
        await refuses(MULTI, fields, { reason: 'branch-not-found' });
        const fetch = failFetch([apiRepo, webRepo], offline);
        await refuses(MULTI, fields, {
          reason: 'branch-not-found',
          message: `Branch "${branch}" was not found, and origin could not be refreshed`,
        });
        fetch.mockRestore();
        for (const repo of [apiRepo, webRepo])
          expect(hasBranch(repo, branch)).toBe(false);
        git(apiRepo, 'branch', branch, 'develop');
        await create(MULTI, fields);
        await expectHeads('main');
      });

      it.each([
        ['cannot be reached', false],
        ['cannot be reached, in a project made from one repository', true],
        ['does not answer in time', false],
      ])(
        'refuses a repository without it whose origin %s, then creates once checked',
        async (origin, sourced) => {
          if (sourced) {
            git(singleRepo, 'branch', branch);
            await configureMulti(
              [member('api', apiRepo), member('web', webRepo)],
              singleRepo,
            );
          }
          git(apiRepo, 'branch', branch, 'develop');
          const slow = origin === 'does not answer in time';
          const timeout = slow ? shortenFetchTimeout() : undefined;
          const fetch = failFetch([webRepo], slow ? stalled : offline);
          const fields = { ...existingBranch(branch), idempotencyKey: 'again' };
          await refuses(MULTI, fields, unchecked());
          expect(hasBranch(webRepo, branch)).toBe(false);
          fetch.mockRestore();
          timeout?.mockRestore();
          if (sourced) return;
          await create(MULTI, fields);
          await expectHeads('main');
        },
      );

      it('uses the refs it has when every origin is slow, or when a repository has no origin', async () => {
        git(apiRepo, 'branch', branch, 'develop');
        const absent = jest
          .spyOn(worktreeGit, 'isOriginAbsent')
          .mockImplementation((repo) => Promise.resolve(repo === webRepo));
        const fetch = failFetch([webRepo], offline);
        await create(MULTI, existingBranch(branch));
        await expectHeads('main');
        absent.mockRestore();
        fetch.mockRestore();

        branch = `slow-${suffix}`;
        for (const repo of [apiRepo, webRepo])
          git(repo, 'branch', branch, 'develop');
        shortenFetchTimeout();
        failFetch([apiRepo, webRepo], stalled);
        await create(MULTI, existingBranch(branch));
        await expectHeads(branch);
      });

      const shortenFetchTimeout = (): jest.SpyInstance => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        return tracked(jest.spyOn(AbortSignal, 'timeout')).mockImplementation(
          (ms) => timeout(ms === FETCH_TIMEOUT_MS ? 20 : ms),
        );
      };
      const stalled = (signal?: AbortSignal): Promise<never> =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('timeout')));
        });
    });

    posixIt.each([
      ['succeeds', 'exec git-upload-pack "$@"', true],
      ['fails', 'exit 1', false],
    ] as const)(
      'runs one origin fetch for concurrent branch probes of a repository when it %s',
      async (_outcome, finish, originRefreshed): Promise<void> => {
        const logDir = await mkdtemp(path.join(root, 'upload-pack-'));
        const log = path.join(logDir, 'starts');
        const release = path.join(logDir, 'release');
        const script = path.join(logDir, 'upload-pack.sh');
        await writeFile(
          script,
          `#!/bin/sh\necho start >> '${log}'\nn=0\nwhile [ ! -f '${release}' ]; do n=$((n + 1)); [ "$n" -lt 400 ] || exit 1; sleep 0.05; done\n${finish}\n`,
          { mode: 0o755 },
        );
        git(webRepo, 'config', 'remote.origin.uploadpack', `'${script}'`);
        const probes: Promise<unknown>[] = [];
        try {
          const first = readBranchFactsAfterFetch(webRepo, 'main');
          probes.push(first);
          const deadline = Date.now() + 10_000;
          while (!existsSync(log) && Date.now() < deadline) await pause(20);
          expect(existsSync(log)).toBe(true);
          probes.push(readBranchFactsAfterFetch(webRepo, 'main'));
          await pause(2_000);
          await writeFile(release, '');
          const facts = { local: true, remote: true, originRefreshed };
          await expect(Promise.all(probes)).resolves.toEqual([facts, facts]);
          expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([
            'start',
          ]);
        } finally {
          await writeFile(release, '');
          await Promise.allSettled(probes);
          git(webRepo, 'config', '--unset', 'remote.origin.uploadpack');
        }
      },
    );

    posixIt(
      'keeps the ordinary fetch freshness when an askpass-off fetch fails',
      async (): Promise<void> => {
        const logDir = await mkdtemp(path.join(root, 'freshness-'));
        const log = path.join(logDir, 'starts');
        const script = path.join(logDir, 'upload-pack.sh');
        writeFileSync(
          script,
          `#!/bin/sh\necho "\${SSH_ASKPASS_REQUIRE:-ordinary}" >> '${log}'\n[ "$SSH_ASKPASS_REQUIRE" = never ] && exit 1\nexec git-upload-pack "$@"\n`,
          { mode: 0o755 },
        );
        git(webRepo, 'config', 'remote.origin.uploadpack', `'${script}'`);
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
          git(webRepo, 'config', '--unset', 'remote.origin.uploadpack');
        }
      },
    );

    it('never runs a password helper when origin asks for credentials', async () => {
      const ran = path.join(root, `askpass-ran-${suffix}`);
      const script = (name: string, body: string): string => {
        const file = path.join(root, `${name}-${suffix}.sh`);
        writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        return file;
      };
      const askpass = (name: string): string =>
        script(name, `echo ${name} >> '${ran}'\necho secret`);
      let requests = 0;
      const server = createServer((_request, response) => {
        requests += 1;
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
        response.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      cleanups.push(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
      );
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const askFor = (repo: string, url: string): void => {
        git(repo, 'config', 'core.askPass', askpass('config'));
        git(repo, 'remote', 'set-url', 'origin', url);
        cleanups.push(() => {
          git(repo, 'config', '--unset', 'core.askPass');
          git(repo, 'remote', 'set-url', 'origin', `${repo}.git`);
        });
      };
      const http = `http://127.0.0.1:${port}/repo.git`;
      askFor(apiRepo, http);
      askFor(singleRepo, http);
      askFor(webRepo, 'ssh://git@golden.invalid/web.git');
      const sshSeen = path.join(root, `ssh-${suffix}`);
      const ssh = `echo "$SSH_ASKPASS_REQUIRE" >> '${sshSeen}'\nexit 255`;
      git(webRepo, 'config', 'core.sshCommand', script('ssh', ssh));
      const originRef = 'refs/remotes/origin/develop';
      const savedBase = git(singleRepo, 'rev-parse', originRef);
      const present = git(
        singleRepo,
        ...['commit-tree', 'main^{tree}', '-p', savedBase, '-m', 'Present'],
      );
      git(singleRepo, 'update-ref', originRef, present);
      cleanups.push(() => {
        git(webRepo, 'config', '--unset', 'core.sshCommand');
        git(singleRepo, 'update-ref', originRef, savedBase);
      });
      setEnv({
        GIT_ASKPASS: askpass('git'),
        SSH_ASKPASS: askpass('ssh-askpass'),
        SSH_ASKPASS_REQUIRE: 'force',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      });

      const missing = `askpass-${suffix}`;
      await refuses(MULTI, existingBranch(missing), {
        reason: 'branch-not-found',
        message: `Branch "${missing}" was not found, and origin could not be refreshed`,
      });
      expect(requests).toBeGreaterThan(0);
      const seen = readFileSync(sshSeen, 'utf8').trim().split('\n');
      expect(new Set(seen)).toEqual(new Set(['never']));
      for (const [index, baseBranch] of [
        'origin/develop',
        'remote:develop',
        originRef,
      ].entries()) {
        const { record } = await create(SINGLE, {
          ...newBranch(`${missing}-${index}`),
          ...from(baseBranch),
          ...(baseBranch === originRef && { baseBranchIsQualified: true }),
        });
        expect(head(getWorktreeDir(SINGLE, record.worktreeId))).toBe(present);
      }
      expect(existsSync(ran)).toBe(false);
    });

    describe('with one repository listed twice', () => {
      beforeEach(() =>
        configureMulti([
          member('api', apiRepo),
          member('api-alias', `${apiRepo}/`),
          member('web', webRepo),
        ]),
      );

      it('checks it out once, and removes everything when deleted', async () => {
        const { record } = await create(MULTI, {
          ...newBranch(`feature/twice-${suffix}`),
          ...from('develop'),
        });
        const { worktreeId } = record;
        expect(record.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          'api-alias': 'develop',
          web: 'develop',
        });
        const [api, web] = ['api', 'web'].map((id) =>
          memberDir(worktreeId, id),
        );
        const row = await persistedRow(MULTI, worktreeId);
        expect(row.creation?.checkouts).toEqual([
          { repositoryPath: apiRepo, checkoutPath: api },
          { repositoryPath: webRepo, checkoutPath: web },
        ]);
        expect(await readdir(path.dirname(api))).toEqual(['api', 'web']);
        expect(await validateWorktreeHealth(MULTI, worktreeId)).toBeNull();
        await archiveMultiRepoWorktree({
          workspaceId: MULTI,
          worktreeId,
          retainAsArchivedContainer: false,
        });
        expect(await rowIds(MULTI)).toEqual([]);
        expect(await isRegistered(apiRepo, api)).toBe(false);
        expect(await isRegistered(webRepo, web)).toBe(false);

        const alias = await create(MULTI, {
          base: {
            kind: 'per-repository',
            baseBranches: { 'api-alias': 'develop' },
          },
          includedRepoIds: ['api-alias'],
        });
        const { worktreeId: aliasId } = alias.record;
        expect(alias.record).toMatchObject({
          includedRepoIds: ['api-alias'],
          trackedRepoBaseBranches: { 'api-alias': 'develop' },
        });
        const checkout = memberDir(aliasId, 'api');
        expect(await readdir(path.dirname(checkout))).toEqual(['api']);
        expect(head(checkout)).toBe(git(apiRepo, 'rev-parse', 'develop'));
        expect(await validateWorktreeHealth(MULTI, aliasId)).toBeNull();
      });
    });
  });

  describe('deleted while Git is still making its checkout', () => {
    const setDeleteBranchOnArchive = async (value: boolean): Promise<void> => {
      await writePreferencesFile({ deleteBranchOnArchive: value });
      await flushPreferencesWrites();
    };
    beforeEach(async () => {
      await setDeleteBranchOnArchive(true);
      await configureMulti([member('api', apiRepo)], singleRepo);
      cleanups.push(() => setDeleteBranchOnArchive(false));
    });

    const remove = (
      workspaceId: string,
      worktreeId: string,
      deleteBranch?: boolean,
    ): Promise<unknown> =>
      (workspaceId === SINGLE
        ? archiveSingleRepoWorktree
        : archiveMultiRepoWorktree)({
        workspaceId,
        worktreeId,
        retainAsArchivedContainer: false,
        ...(deleteBranch !== undefined && { deleteBranch }),
      });

    async function removeButFail(
      worktreeId: string,
      deleteBranch: boolean | undefined,
      onCancelled?: () => Promise<void>,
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
          await onCancelled?.();
          return { ...(await readConfig(id)), repoPath: apiRepo };
        });
      await expect(
        archiveSingleRepoWorktree({
          workspaceId: SINGLE,
          worktreeId,
          retainAsArchivedContainer: false,
          deleteBranch,
          repoPath: singleRepo,
        }),
      ).rejects.toThrow('requested repository does not match');
      registerWorkspaceTypes(
        new Map([
          [SINGLE, 'single-repo'],
          [MULTI, 'multi-repo'],
        ]),
      );
    }

    interface Removal {
      repo?: 'member';
      preference?: false;
      deleteBranch?: false;
      existing?: true;
      keepFailedFirst?: true;
      fails?: 'before row' | 'after setup' | 'row write' | 'after row';
      afterAdd?: 'moved' | 'commit unknown';
      recreated?: true;
    }
    const failure = new Error('Simulated archive failure');
    it.each<[string, string, Removal, 'deleted' | 'kept']>([
      ['by preference', MULTI, {}, 'deleted'],
      ['an existing merged branch', MULTI, { existing: true }, 'deleted'],
      ['without the preference', MULTI, { preference: false }, 'kept'],
      ['when asked to keep it', MULTI, { deleteBranch: false }, 'kept'],
      [
        'of a member when asked to keep it',
        MULTI,
        { repo: 'member', deleteBranch: false },
        'kept',
      ],
      ['when asked to keep it', SINGLE, { deleteBranch: false }, 'kept'],
      ['moved since it was made', SINGLE, { afterAdd: 'moved' }, 'kept'],
      [
        'made at an unknown commit',
        SINGLE,
        { afterAdd: 'commit unknown' },
        'kept',
      ],
      ['made again meanwhile', MULTI, { recreated: true }, 'kept'],
      [
        'after a failed deletion that kept it',
        SINGLE,
        { keepFailedFirst: true },
        'deleted',
      ],
      ['when deletion fails first', SINGLE, { fails: 'before row' }, 'kept'],
      [
        'of a member when deletion fails first',
        MULTI,
        { repo: 'member', fails: 'before row' },
        'kept',
      ],
      [
        'when deletion fails after the setup stopped',
        MULTI,
        { fails: 'after setup' },
        'kept',
      ],
      [
        'when deletion fails as its row goes',
        MULTI,
        { fails: 'row write' },
        'deleted',
      ],
      [
        'when deletion fails after its row went',
        MULTI,
        { fails: 'after row' },
        'deleted',
      ],
    ])(
      'treats the branch %s (%s) as the user expects',
      async (label, workspaceId, removal, expected) => {
        const { fails, afterAdd, recreated } = removal;
        let repo = singleRepo;
        if (removal.repo) {
          repo = apiRepo;
          await configureMulti([member('api', apiRepo)]);
        }
        if (removal.preference === false) await setDeleteBranchOnArchive(false);
        let earlier = '';
        if (afterAdd === 'moved') {
          repo = createRepository(path.join(root, 'repos'), `moved-${suffix}`);
          earlier = head(repo);
          git(repo, 'commit', '-q', '--allow-empty', '-m', 'later');
          git(repo, 'push', '-q', 'origin', 'main');
          await writeJson(getWorkspaceConfigPath(SINGLE), {
            version: 1,
            type: 'single-repo',
            repoPath: repo,
          });
        }
        const branchName = `feature/${label.replace(/\W+/g, '-')}-${workspaceId}`;
        const ref = `refs/heads/${branchName}`;
        if (removal.existing) git(repo, 'branch', branchName, 'main');

        const held = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const settled = Promise.withResolvers<string>();
        cleanups.push(() => gate.resolve());
        const hold = async (repoPath: string): Promise<void> => {
          if (realpathSync(repoPath) !== realpathSync(repo)) return;
          held.resolve();
          await gate.promise;
        };
        const add = worktreeGit.createWorktree;
        tracked(jest.spyOn(worktreeGit, 'createWorktree')).mockImplementation(
          async (repoPath, target, name, options = {}) => {
            await hold(repoPath);
            const { onAdded } = options;
            const branch = await add(repoPath, target, name, {
              ...options,
              ...(afterAdd === 'commit unknown' &&
                onAdded && {
                  onAdded: (added): void =>
                    onAdded({ branch: added.branch, created: added.created }),
                }),
            });
            if (earlier) git(repoPath, 'update-ref', ref, earlier);
            return branch;
          },
        );
        const addExisting = worktreeGit.createWorktreeForExistingBranch;
        tracked(
          jest.spyOn(worktreeGit, 'createWorktreeForExistingBranch'),
        ).mockImplementation(async (...args) => {
          await hold(args[0]);
          return addExisting(...args);
        });

        const { record } = await create(workspaceId, {
          ...(removal.existing
            ? existingBranch(branchName)
            : newBranch(branchName)),
          deferGitSetup: true,
          onGitSetupSettled: ({ outcome }) => settled.resolve(outcome),
        });
        await held.promise;
        if (removal.keepFailedFirst)
          await removeButFail(record.worktreeId, false);
        if (fails === 'after setup' || recreated) {
          const symlinks = adhocWorkspaces.cleanupCompatibilitySymlinks;
          tracked(
            jest.spyOn(adhocWorkspaces, 'cleanupCompatibilitySymlinks'),
          ).mockImplementationOnce(async (...args) => {
            gate.resolve();
            await settled.promise;
            if (recreated) {
              git(repo, 'commit', '-q', '--allow-empty', '-m', 'advance');
              git(repo, 'branch', '-f', branchName, 'HEAD');
            }
            return symlinks(...args);
          });
        }
        if (fails === 'before row' || fails === 'after setup')
          tracked(
            jest.spyOn(workspacePersistence, 'removeWorkspaceWorktrees'),
          ).mockRejectedValueOnce(failure);
        if (fails === 'row write') {
          const removeRow = decisionPort.applyReservedWorktreeRemoval;
          tracked(
            jest.spyOn(decisionPort, 'applyReservedWorktreeRemoval'),
          ).mockImplementationOnce(async (...args) => {
            await removeRow(...args);
            throw failure;
          });
        }
        if (fails === 'after row')
          tracked(
            jest.spyOn(worktreeGitSetup, 'endWorktreeGitSetup'),
          ).mockImplementationOnce(() => {
            throw failure;
          });

        const removed = remove(
          workspaceId,
          record.worktreeId,
          removal.deleteBranch,
        );
        if (fails) await expect(removed).rejects.toThrow(failure.message);
        else await removed;
        gate.resolve();
        const stillReady = fails === 'before row';
        expect(await settled.promise).toBe(stillReady ? 'ready' : 'cancelled');
        await settleDetachedWork();
        expect(hasBranch(repo, branchName)).toBe(expected === 'kept');
        expect(git(repo, 'worktree', 'list').includes(branchName)).toBe(
          stillReady,
        );
        if (earlier) expect(git(repo, 'rev-parse', ref)).toBe(earlier);
        if (recreated) expect(git(repo, 'rev-parse', ref)).toBe(head(repo));
        const listed = stillReady || fails === 'after setup';
        const rows = await readWorkspaceWorktrees(workspaceId);
        expect(rows).toHaveLength(listed ? 1 : 0);
        if (stillReady) expect(rows[0]?.setupPhase).not.toBe('git-pending');
      },
    );

    it('leaves no checkout, branch or data folder of any repository', async () => {
      await configureMulti([
        member('api', apiRepo),
        member('api-alias', `${apiRepo}/`),
        member('web', webRepo),
      ]);
      const branchName = 'feature/removed-while-pending';
      const add = worktreeGit.createWorktree;
      const added: string[] = [];
      const held = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<string>();
      cleanups.push(() => gate.resolve());
      tracked(jest.spyOn(worktreeGit, 'createWorktree')).mockImplementation(
        async (...args) => {
          if (added.push(args[1]) === 2) held.resolve();
          await gate.promise;
          return add(...args);
        },
      );
      const { worktreeId } = (
        await create(MULTI, {
          ...newBranch(branchName),
          deferGitSetup: true,
          onGitSetupSettled: ({ outcome }) => settled.resolve(outcome),
        })
      ).record;
      await held.promise;
      const folders = [
        getWorktreeDir(MULTI, worktreeId),
        getWorktreeDataDir(MULTI, worktreeId),
      ];
      const [api, web] = ['api', 'web'].map((id) => memberDir(worktreeId, id));
      await remove(MULTI, worktreeId);
      gate.resolve();
      expect(await settled.promise).toBe('cancelled');
      expect(added.sort()).toEqual([api, web]);
      expect(await rowIds(MULTI)).toEqual([]);
      expect(folders.filter(existsSync)).toEqual([]);
      expect(await isRegistered(apiRepo, api)).toBe(false);
      expect(await isRegistered(webRepo, web)).toBe(false);
      for (const repo of [apiRepo, webRepo])
        expect(hasBranch(repo, branchName)).toBe(false);
    });

    it('keeps the branch when a second deletion asks for it while the first, failed one still cleans up', async () => {
      const branchName = 'feature/kept-by-second-deletion';
      const [addHeld, addGate, cleanupHeld, cleanupGate] = [0, 1, 2, 3].map(
        () => Promise.withResolvers<void>(),
      );
      cleanups.push(
        () => addGate.resolve(),
        () => cleanupGate.resolve(),
      );
      let holdCleanup = false;
      const add = worktreeGit.createWorktree;
      tracked(jest.spyOn(worktreeGit, 'createWorktree')).mockImplementation(
        async (...args) => {
          const branch = await add(...args);
          addHeld.resolve();
          await addGate.promise;
          return branch;
        },
      );
      const lock = worktreeGit.withWorktreeRemovalLock;
      tracked(
        jest.spyOn(worktreeGit, 'withWorktreeRemovalLock'),
      ).mockImplementation(async (repoPath, operation) => {
        if (holdCleanup) {
          holdCleanup = false;
          cleanupHeld.resolve();
          await cleanupGate.promise;
        }
        return lock(repoPath, operation);
      });
      const settled = Promise.withResolvers<string>();
      const { worktreeId } = (
        await create(SINGLE, {
          ...newBranch(branchName),
          deferGitSetup: true,
          onGitSetupSettled: ({ outcome }) => settled.resolve(outcome),
        })
      ).record;
      await addHeld.promise;
      await removeButFail(worktreeId, undefined, async () => {
        holdCleanup = true;
        addGate.resolve();
        await cleanupHeld.promise;
      });
      await remove(SINGLE, worktreeId, false);
      cleanupGate.resolve();
      expect(await settled.promise).toBe('cancelled');
      await settleDetachedWork();
      expect(hasBranch(singleRepo, branchName)).toBe(true);
      expect(await rowIds(SINGLE)).toEqual([]);
    });

    it('keeps its checkout and branch when it needs repair instead', async () => {
      const branchName = 'feature/root-needs-repair';
      const repairs: unknown[] = [];
      const settled: string[] = [];
      await create(MULTI, {
        ...newBranch(branchName),
        deferGitSetup: true,
        onNeedsRepair: (event) => repairs.push(event),
        onGitSetupSettled: ({ outcome }) => settled.push(outcome),
      });
      await settleDetachedWork();
      expect(repairs).toHaveLength(1);
      expect(settled).toEqual([]);
      expect(hasBranch(singleRepo, branchName)).toBe(true);
      expect(git(singleRepo, 'worktree', 'list')).toContain(branchName);
    });
  });
});

describe('with a fresh data folder', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'canopy-fresh-'));
    setEnv({ CANOPY_DATA_DIR: dir });
    cleanups.splice(0, 0, () => rm(dir, { recursive: true, force: true }));
  });
  afterEach(runCleanups);

  it('uses the Git path saved last, even when the file looks unchanged, and trusts only a settled file', async () => {
    const file = getPreferencesFilePath();
    const settledClock = (): number => Date.now() + 10_000;
    let loads = 0;
    const load = async (): Promise<string | null> => {
      loads += 1;
      if (!existsSync(file)) return null;
      const { preferences } = z
        .object({ preferences: z.object({ gitExecutablePath: z.string() }) })
        .parse(await readJson(file));
      return preferences.gitExecutablePath;
    };
    const read = (clock = settledClock): Promise<string | null> =>
      readSavedGitExecutablePath(load, clock);
    const readsTwice = async (clock?: () => number): Promise<void> => {
      const before = loads;
      await read(clock);
      await read(clock);
      expect(loads - before).toBe(2);
    };
    expect(await read()).toBeNull();
    await readsTwice();

    await writePreferencesFile({ gitExecutablePath: '/opt/git/bin/git' });
    await flushPreferencesWrites();
    const modified = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 60_000);
    await utimes(file, modified, modified);
    expect(await read()).toBe('/opt/git/bin/git');
    const settled = loads;
    expect(await read()).toBe('/opt/git/bin/git');
    expect(loads).toBe(settled);

    const bytes = await readFile(file, 'utf8');
    await writeFile(`${file}.next`, bytes.replace('/opt/', '/srv/'));
    await rename(`${file}.next`, file);
    await utimes(file, modified, modified);
    expect(await read()).toBe('/srv/git/bin/git');

    await writePreferencesFile({ gitExecutablePath: '/usr/local/bin/git' });
    await flushPreferencesWrites();
    expect(await read()).toBe('/usr/local/bin/git');
    await readsTwice(() => Date.now());
    const future = new Date(Date.now() + 3_600_000);
    await utimes(file, future, future);
    await readsTwice();
  });

  (process.platform === 'win32' ? describe.skip : describe)(
    'creating a project',
    () => {
      let store: W5CommitLogFileStore;
      beforeEach(async () => {
        const desktopStore = await import('../w5-commit-log-file-store');
        const { startW5TestCommitLogHost } =
          await import('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host');
        const storage = path.dirname(getWorkspaceIndexFilePath());
        const host = startW5TestCommitLogHost({
          root: storage,
          logDirectory: path.join(dir, 'w5'),
        });
        const runtime = createDesktopRuntime();
        const close = await installW5StoreSide('daemon', {
          host,
          root: storage,
          setDaemonOwned: () => undefined,
        });
        cleanups.push(
          () => host.shutdown(),
          () => runtime.shutdown(),
          () => desktopStore.__setDesktopW5FileStoreForTests(undefined),
          close,
        );
        const installed = desktopStore.getW5IdentityStore();
        if (!installed) throw new Error('Missing routed identity store');
        store = installed;
      });

      it('gives its id to one creator at a time, without blocking worktrees that name it', async () => {
        const { reserveWorkspaceCreation } =
          await import('../w5-workspace-creation-commit');
        const reservation = await reserveWorkspaceCreation('project', []);
        const rival = (reservationId: string): Promise<unknown> =>
          store.reserve({
            reservationId,
            operation: 'core.workspace.create',
            workspaceIdentity: 'project',
          });
        await expect(rival('rival')).rejects.toMatchObject({
          reason: 'identity-conflict',
        });
        await store.reserve({
          reservationId: 'worktree',
          operation: 'core.worktree.create',
          diagnostics: { workspaceId: 'project' },
        });
        await reservation.run(() => Promise.resolve());
        await reservation.releaseRemoved();
        await rival('after-release');
      });

      it('gives a reserved or overlong name a safe id and keeps the name', async () => {
        const { createAndPersistNewMultiRepoWorkspace } =
          await import('../workspace-service');
        const longest = 'a'.repeat(128);
        for (const [name, id] of [
          ['con', 'con-2'],
          [longest, longest],
          [`b${longest}`, `b${longest}`.slice(0, 128)],
        ]) {
          const created = await createAndPersistNewMultiRepoWorkspace(name);
          expect(created.id).toBe(id);
          if (id !== name) expect(created.name).toBe(name);
          const { workspaces } = z
            .object({ workspaces: z.array(z.record(z.string(), z.unknown())) })
            .parse(await readJson(getWorkspaceIndexFilePath()));
          expect(workspaces.at(-1)).toMatchObject(
            id === name ? { id } : { id, name },
          );
          expect(await readJson(getWorkspaceConfigPath(id))).toMatchObject({
            type: 'multi-repo',
          });
        }
        expect(await store.readReservations()).toEqual([]);
      });
    },
  );

  describe('launching after a project deletion that is flagged for recovery', () => {
    const WORKSPACE = 'recreated';
    const REPAIRED = { phase: 'skill-purge-debt-repair', state: 'done' };
    const failed = { status: 'failed', error: { name: 'Error' } };
    const cleanup = {
      archivedGitRefs: { status: 'done' },
      chatSearchRows: { status: 'done' },
      managedRepository: { status: 'skipped' },
      skillSuggestions: failed,
    };
    const step = (
      phase: string,
      state = 'done',
    ): { phase: string; state: string } => ({ phase, state });
    const steps = [
      step('canonical-index-removal'),
      step('workspace-directory-removal'),
      step('archived-git-refs'),
      step('chat-search-rows'),
    ];
    const outcome = (fields: Record<string, unknown> = {}): unknown => ({
      workspaceId: WORKSPACE,
      removed: 'code',
      cleanup: { ...cleanup, ...fields },
    });
    const journal = (
      fields: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      version: 1,
      operationId: '00000000-0000-4000-8000-000000004986',
      operation: 'workspace-delete',
      trigger: 'project-deletion',
      workspaceId: WORKSPACE,
      createdAt: '2026-10-20T00:00:00.000Z',
      directoryIdentity: '1:2:3',
      state: 'completed',
      cleanupRequired: true,
      steps,
      outcome: outcome(),
      ownedPaths: [],
      ...fields,
    });
    async function writeJournal(
      record: Record<string, unknown>,
    ): Promise<string> {
      const { lifecycleJournalSlotName } =
        await import('../w5-destructive-recovery');
      const { worktreeId } = record;
      const slot = lifecycleJournalSlotName(
        WORKSPACE,
        typeof worktreeId === 'string' ? worktreeId : undefined,
      );
      const file = path.join(getW5DestructiveLifecycleDir(), slot);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(record), { mode: 0o600 });
      return file;
    }
    async function launch(): Promise<void> {
      const workspaces = await import('../workspace-service');
      tracked(jest.spyOn(workspaces, 'listWorkspaceItems')).mockResolvedValue(
        [],
      );
      const { reconcileGitPendingWorktrees } =
        await import('../worktree-boot-recovery');
      await reconcileGitPendingWorktrees();
    }

    it('clears the flag once when only the skill purge had failed, and finishes retiring its terminals', async () => {
      const { terminalPersistenceStore } =
        await import('../../terminal/persistence');
      const replay = tracked(
        jest.spyOn(terminalPersistenceStore, 'replayTerminalRecordRetirement'),
      ).mockResolvedValue(true);
      tracked(
        jest.spyOn(
          terminalPersistenceStore,
          'reconcilePreparedTerminalRecordRetirements',
        ),
      ).mockResolvedValue(undefined);
      const recovery = await import('../w5-destructive-recovery');
      const blocked = (): Promise<void> =>
        recovery.assertNoDestructiveRecovery(WORKSPACE, undefined, true);
      const before = journal();
      const file = await writeJournal(before);
      await expect(blocked()).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      const repaired = {
        ...before,
        cleanupRequired: false,
        steps: [...steps, REPAIRED],
      };
      for (let launches = 0; launches < 2; launches += 1) {
        await launch();
        expect(await readJson(file)).toEqual(repaired);
      }
      expect(await recovery.reportDestructiveRecovery()).toEqual([]);
      await blocked();

      const terminalRecordRetirement = {
        projectId: WORKSPACE,
        worktreeIds: ['removed'],
        requestedAt: 1,
      };
      await writeJournal(journal({ terminalRecordRetirement }));
      await launch();
      expect(replay).toHaveBeenCalledWith(terminalRecordRetirement);
      expect(await readJson(file)).toEqual(repaired);
    });

    const partial = { status: 'partial' };
    it.each<[string, Record<string, unknown>]>([
      [
        'archived Git refs were left',
        { outcome: outcome({ archivedGitRefs: failed }) },
      ],
      [
        'chat search rows were left',
        { outcome: outcome({ chatSearchRows: failed }) },
      ],
      [
        'the managed repository was left',
        { outcome: outcome({ managedRepository: failed }) },
      ],
      [
        'a cleanup has an unknown status',
        { outcome: outcome({ chatSearchRows: partial }) },
      ],
      [
        'an unknown cleanup failed',
        { outcome: outcome({ laterCleanup: failed }) },
      ],
      [
        'the skill purge succeeded',
        { outcome: outcome({ skillSuggestions: { status: 'done' } }) },
      ],
      [
        'the receipt predates the skill purge',
        { outcome: outcome({ skillSuggestions: undefined }) },
      ],
      [
        'a step failed',
        { steps: steps.with(2, step('archived-git-refs', 'failed')) },
      ],
      [
        'a step is pending',
        { steps: steps.with(3, step('chat-search-rows', 'pending')) },
      ],
      ['the deletion needs recovery', { state: 'recovery-required' }],
      ['the journal has no outcome', { outcome: undefined }],
      ['the outcome is not a receipt', { outcome: { deleted: true } }],
      [
        'it was a worktree deletion',
        { operation: 'worktree-delete', worktreeId: 'removed' },
      ],
    ])('keeps the flag when %s', async (_case, fields) => {
      const recovery = await import('../w5-destructive-recovery');
      const record = journal(fields);
      const file = await writeJournal(record);
      const bytes = await readFile(file, 'utf8');
      await launch();
      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(await recovery.reportDestructiveRecovery()).toMatchObject([
        { operationId: record.operationId },
      ]);
    });
  });
});

describe('a create that maintenance abandoned', () => {
  const workspaceId = 'workspace-a';
  const status = 'create-abandoned';
  const branchName = 'feature/kept-files';
  const abandoned = { status, workspaceKind: 'single-repo', branchName };
  const replays = [
    (stored: unknown): unknown => replaySavedCreation(workspaceId, stored),
    (stored: unknown): unknown =>
      refuseAbandonedWorktreeCreation(workspaceId, stored),
  ];

  it('is refused by the app and the CLI, whichever fields it recorded, unless it is malformed or newer', () => {
    const project = (stored: unknown): unknown =>
      projectW5WorktreeCreationOutcome(stored, { workspaceId });
    for (const stored of [
      abandoned,
      { ...abandoned, workspaceKind: 'multi-repo', version: 1 },
      { status },
      { status, workspaceKind: 'multi-repo' },
      { status, branchName },
    ]) {
      expect(project(stored)).toStrictEqual(
        'branchName' in stored ? { status, branchName } : { status },
      );
      for (const replay of replays)
        expect(thrownBy(() => replay(stored))).toMatchObject({
          name: 'W5CommitRefusedError',
          reason: status,
        });
    }
    for (const fields of [
      { worktreeId: 'w-1' },
      { record: { worktreeId: 'w-1' } },
      { response: { id: 'w-1' } },
      { workspaceKind: 'cowork' },
      { version: 2 },
    ])
      for (const read of [project, ...replays])
        expect(() => read({ ...abandoned, ...fields })).toThrow(
          W5OutcomeDecodeError,
        );
    expect(replays[1]({ status: 'created' })).toBeUndefined();
    expect([W5_STORED_OUTCOME_VERSION, W5_COMMIT_LOG_SCHEMA_VERSION]).toEqual([
      1, 4,
    ]);
  });

  it('tells clients never to retry it', () => {
    const create =
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.create'];
    const refusal = new W5CommitRefusedError(status, 'Start a new create.');
    const wire = toCoreLifecycleWireError(create, 'core.worktree', refusal);
    const payload =
      wire instanceof CanopyOperationError ? wire.payload : undefined;
    const never = {
      kind: 'failed_precondition',
      details: { reason: status },
      retry: { kind: 'never' },
    };
    expect(payload).toEqual({
      ...never,
      code: 'core.worktree.createAbandoned',
      message: 'Start a new create.',
    });
    expect(create.error.safeParse(payload).success).toBe(true);
    expect(toW5RecordWireError(refusal, '/records').payload).toEqual({
      ...never,
      code: 'core.workspaceRecords.invalidState',
      message: 'This change is not in the state the request needs.',
    });
    const result = { ...abandoned, operationId: 'op-1' };
    expect(CoreWorktreeCreateResultSchema.safeParse(result).success).toBe(
      false,
    );
  });

  it('is settled only once, only for a held create, and only where the service supports it', async () => {
    const settle = { kind: 'settle-reservation', reservationId: 'held-create' };
    const result = { decision: settle, status };
    expect(CoreW5MaintenanceDecisionSchema.parse(settle)).toEqual(settle);
    expect(CoreW5MaintenanceDecisionResultSchema.parse(result)).toEqual(result);
    for (const malformed of [
      { ...settle, commitId: 1 },
      { ...settle, reservationId: '' },
      { kind: 'settle-reservation' },
    ]) {
      expect(CoreW5MaintenanceDecisionSchema.safeParse(malformed).success).toBe(
        false,
      );
      expect(readW5MaintenanceDecisions([malformed])).toBeNull();
    }
    expect(readW5MaintenanceDecisions([settle, settle])).toBeNull();
    const decisions = readW5MaintenanceDecisions([settle]);
    if (!decisions) throw new Error('Expected a decision');
    expect(decisions).toEqual([settle]);

    const held = (operation?: string): W5Diagnosis => ({
      files: [],
      destructiveJournalArtifactCount: 0,
      logIssue: null,
      commits: [],
      reservations: operation
        ? [
            {
              reservationId: settle.reservationId,
              operation,
              state: 'recovery-required',
              diagnostics: '{}',
            },
          ]
        : [],
    });
    const settling = {
      settleCreateReservation: (): Promise<void> => Promise.resolve(),
    };
    const refusals = [
      refuseW5MaintenanceDecisions(held('core.worktree.create'), decisions),
      ...['core.worktree.update', undefined, 'core.worktree.create'].map(
        (operation) =>
          refuseW5MaintenanceDecisions(held(operation), decisions, settling),
      ),
    ];
    expect(refusals.map((refusal) => refusal?.reason ?? null)).toEqual([
      'exposure-gated',
      'operation-excluded',
      'invalid-state',
      null,
    ]);
    expect(W5RecoveryReasonSchema.safeParse('exposure-gated').success).toBe(
      true,
    );
    const write = jest.fn(() => Promise.reject(new Error('Not called')));
    const run = await runW5MaintenanceDecisions(
      {
        resolveRecovery: write,
        retryRecoveryRequiredCommit: write,
        abandonRecoveryRequiredCommit: write,
      },
      decisions,
      () => Promise.resolve(),
    );
    expect(run).toMatchObject({
      results: [],
      failure: { error: { reason: 'exposure-gated' } },
    });
    expect(write).not.toHaveBeenCalled();
  });
});

describe('looking for interrupted creates', () => {
  interface Found {
    worktrees?: WorktreeData[];
    authority?: string;
    registered?: Record<string, string[]>;
    branches?: Record<string, [string, string][]>;
  }
  async function inspect(
    config: Parameters<typeof inspectWorktreeCreationRecoveryWith>[2],
    pathApi: typeof path.posix,
    dataRoot: string,
    { worktrees = [], authority = 'ok', registered, branches }: Found,
  ): Promise<WorkspaceReadinessIssue[]> {
    const checkouts = pathApi.join(dataRoot, 'worktrees');
    return inspectWorktreeCreationRecoveryWith(
      {
        path: pathApi,
        readWorktrees: () => Promise.resolve({ authority, worktrees }),
        worktreeDir: (_id, wt) => pathApi.join(checkouts, wt),
        rootRepoDir: (_id, wt) => pathApi.join(checkouts, wt, 'root'),
        repoDir: (_id, wt, repo) => pathApi.join(checkouts, wt, 'repos', repo),
        worktreesRootDir: () => checkouts,
        projectReferenceRepoPath: (repo) => Promise.resolve(`${repo}-ref`),
        workspaceReferenceRepoPath: (repo) => Promise.resolve(`${repo}-src`),
        canonicalizePossiblyMissingPath: (p) => Promise.resolve(p),
        listRegisteredWorktreePaths: (repo) =>
          registered?.[repo]
            ? Promise.resolve(new Set(registered[repo]))
            : Promise.reject(new Error('no git')),
        listCheckedOutBranches: (repo) =>
          Promise.resolve(new Map(branches?.[repo] ?? [])),
      },
      'w1',
      config,
    );
  }

  it.each([
    ['posix', path.posix, '/data'],
    ['win32', path.win32, 'C:\\data'],
  ] as const)(
    'shows stopped creates and stray checkouts, ignoring folders outside the project (%s)',
    async (_platform, pathApi, dataRoot) => {
      const at = (...parts: string[]): string =>
        pathApi.join(dataRoot, 'worktrees', ...parts);
      const [stray, owned] = [at('stray'), at('a', 'root')];
      const row = (
        uuid: string,
        phase: 'reserved' | 'git-setup',
      ): WorktreeData => ({
        uuid,
        displayName: uuid,
        branchName: `feat-${uuid}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        creation: {
          operationId: `op-${uuid}`,
          state: 'recovery-required',
          phase,
          checkouts:
            phase === 'reserved'
              ? []
              : [{ repositoryPath: '/repo', checkoutPath: owned }],
        },
      });
      const outside = pathApi.join(dataRoot, 'elsewhere');
      const issues = await inspect(
        { type: 'single-repo', repoPath: 'repo', repos: [] },
        pathApi,
        dataRoot,
        {
          worktrees: [row('a', 'reserved'), row('b', 'git-setup')],
          registered: {
            'repo-ref': [owned, stray, outside, 'Z:\\other', '/other'],
          },
          branches: { 'repo-ref': [['stray-branch', stray]] },
        },
      );
      const created = (id: string): Record<string, string> => ({
        workspaceId: 'w1',
        worktreeId: id,
        operationId: `op-${id}`,
        branchName: `feat-${id}`,
        checkoutPath: owned,
      });
      expect(issues.map((entry) => entry.recovery)).toEqual([
        { ...created('a'), phase: 'reserved', repositoryPath: owned },
        { ...created('b'), phase: 'git-setup', repositoryPath: '/repo' },
        {
          workspaceId: 'w1',
          phase: 'orphan-checkout',
          repositoryPath: 'repo-ref',
          checkoutPath: stray,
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

  it('looks past a repository it cannot read, and calls nothing stray when the saved list is incomplete', async () => {
    const stray = '/data/worktrees/x/repos/web';
    const config: WorkspaceConfigFile = {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: '/src',
      repos: [
        { id: 'api', name: 'api', repoPath: '/api' },
        { id: 'web', name: 'web', repoPath: '/web' },
      ],
    };
    const found = { registered: { '/web': [stray] } };
    const look = (extra: Found): ReturnType<typeof inspect> =>
      inspect(config, path.posix, '/data', { ...found, ...extra });
    expect((await look({})).map((entry) => entry.recovery)).toEqual([
      {
        workspaceId: 'w1',
        phase: 'orphan-checkout',
        repositoryPath: '/web',
        checkoutPath: stray,
        branchName: 'HEAD',
      },
    ]);
    expect(await look({ authority: 'partial' })).toEqual([]);
    expect(
      await inspect({ type: 'cowork', repos: [] }, path.posix, '/data', found),
    ).toEqual([]);
  });
});

registerDaemonWorktreeLifecycleRouteSuite();
