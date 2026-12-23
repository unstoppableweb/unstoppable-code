import { formatGitActionDispatchId } from '@canopy/core-runtime/node/git';
// CAN-4097 L5-0: pins today's worktree create on unchanged develop, so the
// later legs that move create orchestration into core-runtime can prove
// equivalence. Real Git and the real workspace persistence on a temporary
// data dir, through the routed W5 authority. Ordinary UUID and name claims,
// and a shared repository's plain new-branch, alias-only and cancelled
// creates, stay pinned by the creation boundary golden
// (worktree-creation.integration.test.ts) and are not repeated here.
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type * as BotProposalsLazy from '../bot-proposals-lazy';
import type * as BotProposalsLogic from '../bot-proposals-logic';
import type { BotMonitorService } from '@canopy/core-runtime/node/bots/monitors';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof IdentityTestHost
    >('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host')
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

// CAN-8697: the Labs Bots toggle and a Bot with a Primary chat, the inputs the
// real Bot monitor service reads; off and empty except in that case.
let mockBotsEnabled = false;
const mockBotRecords: Array<{
  botId: string;
  deletedAt: null;
  primaryChatId: string;
  primaryRevision: number;
}> = [];
// CAN-9910 S-A: core-daemon is the Bot monitors' only writer. While a case
// sets this, main's owner session reaches a daemon fake that runs
// core-runtime's own monitor service, as core-daemon does.
let mockBotMonitorDaemon: BotMonitorService | null = null;
function mockBotMonitorDaemonClient(service: BotMonitorService): object {
  return {
    signal: new AbortController().signal,
    manifest: {
      has: (_kind: string, operation: string): boolean =>
        operation.startsWith('core.bots.monitors.'),
      schemaRevisions: new Map(),
    },
    query: (): Promise<never> => Promise.reject(new Error('unused')),
    instruction: (
      operation: string,
      params: Parameters<BotMonitorService['start']>[0],
    ): Promise<unknown> =>
      operation === 'core.bots.monitors.start'
        ? service.start(params)
        : Promise.resolve({ accepted: true }),
    openStream: (): Promise<object> => Promise.resolve({ close: () => {} }),
  };
}
jest.mock('../../canopy-runtime/electron-daemon-owner', (): object => {
  const actual = jest.requireActual<{
    getDaemonPipelineOwnerClient: () => Promise<unknown>;
  }>('../../canopy-runtime/electron-daemon-owner');
  return {
    ...actual,
    getDaemonPipelineOwnerClient: (): Promise<unknown> =>
      mockBotMonitorDaemon === null
        ? actual.getDaemonPipelineOwnerClient()
        : Promise.resolve(mockBotMonitorDaemonClient(mockBotMonitorDaemon)),
  };
});
jest.mock('../../pipelines/daemon-pipeline-owner', (): object => {
  const actual = jest.requireActual<{
    ensureDaemonPipelineOwnerSettlement: () => Promise<void>;
  }>('../../pipelines/daemon-pipeline-owner');
  return {
    ...actual,
    ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
      mockBotMonitorDaemon === null
        ? actual.ensureDaemonPipelineOwnerSettlement()
        : Promise.resolve(),
  };
});
// CAN-10058: main loads the Bot proposals code from its built leaf; here the
// same loader reads the leaf's source instead.
jest.mock('../bot-proposals-lazy', (): object => {
  const actual = jest.requireActual<typeof BotProposalsLazy>(
    '../bot-proposals-lazy',
  );
  return {
    ...actual,
    botProposalsLogic: actual.lazyBotProposalsLogic(() =>
      jest.requireActual<typeof BotProposalsLogic>('../bot-proposals-logic'),
    ),
  };
});
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<object>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => mockBotsEnabled,
}));
jest.mock('../../bots/store-runtime', () => {
  const actual = jest.requireActual<{ getBotRegistryStore: () => unknown }>(
    '../../bots/store-runtime',
  );
  return {
    ...actual,
    getBotRegistryStore: (): unknown =>
      mockBotsEnabled
        ? { snapshot: () => mockBotRecords }
        : actual.getBotRegistryStore(),
  };
});
jest.mock('../../project-discovery/bots/registry', () => ({
  ...jest.requireActual<object>('../../project-discovery/bots/registry'),
  ensureBotRegistryLoaded: (): Promise<void> => Promise.resolve(),
}));

// The post-create setup starters every desktop create path passes. Each start
// is recorded; it succeeds at once unless a case holds it to settle itself.
// Detached-work settling waits for a held start, so hold only where settled.
interface MockSetupStart {
  worktreeId: string;
  settle: (failure?: Error) => void;
}
const mockSetupStarts: MockSetupStart[] = [];
const mockSetupWaiters: Array<() => void> = [];
let mockHoldSetup = false;
function mockStartSetup(params: { worktreeId: string }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    mockSetupStarts.push({
      worktreeId: params.worktreeId,
      settle: (failure) => (failure ? reject(failure) : resolve()),
    });
    if (!mockHoldSetup) resolve();
    for (const wake of mockSetupWaiters.splice(0)) wake();
  });
}
async function setupStarts(count: number): Promise<MockSetupStart[]> {
  while (mockSetupStarts.length < count)
    await new Promise<void>((resolve) => mockSetupWaiters.push(resolve));
  return mockSetupStarts;
}
jest.mock('../project-worktree-runtime', () => ({
  ...jest.requireActual<object>('../project-worktree-runtime'),
  startProjectWorktreePostCreateSetup: (params: {
    worktreeId: string;
  }): Promise<void> => mockStartSetup(params),
}));
jest.mock('../workspace-worktree-runtime', () => ({
  ...jest.requireActual<object>('../workspace-worktree-runtime'),
  startWorkspaceWorktreePostCreateSetup: (params: {
    worktreeId: string;
  }): Promise<void> => mockStartSetup(params),
}));

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type AppAdvisorAction,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5CommitLogFileStore } from '../w5-commit-log-file-store';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import * as worktreeGit from '../git';
import * as createPorts from '../worktree-create-ports';
import { ANIMAL_NAMES, getWorktreeIdClaimPrefix } from '../animals';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesFilePath,
  getWorkspaceWorktreesRootDir,
  getWorktreeDataDir,
  getWorktreeDataRootDir,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import {
  createWorktreeFromSelection,
  type SingleRepoWorktreeCreationOutcome,
} from '../worktree-creation';
import { WorktreeCreationRefusedError } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import { readErrorClassification } from '@canopy/protocol/app-errors';
import {
  archiveSingleRepoWorktree,
  createMultiRepoWorktree,
  createSingleRepoWorktree,
} from '../worktree-service';
import { isWorktreePostCreateSetupActive } from '../../services/worktree-setup-runtime-projection';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import { requestAppAdvisorRendererTool } from '../../ipc/app-advisor';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { IpcAppErrorRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import { isRecord } from '../type-guards';
import {
  dispatchAdvisorWorktreeAction,
  type AdvisorWorktreeActionCall,
} from '../../app-advisor/advisor-worktree-actions';
import { mainAdvisorWorktreeActionHost } from '../../app-advisor/advisor-worktree-action-host';
import { createBotMonitorStore } from '@canopy/core-runtime/node/bots/monitor-store';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { createBotMonitorService } from '@canopy/core-runtime/node/bots/monitors';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import {
  connectCanopyClient,
  connectCanopyFramedConnection,
} from '@canopy/core-client/node';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  CanopyOperationError,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import {
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  type WorkerGitCommitParams,
  type WorkerGitCommitResult,
  type WorkerGitOperationHandle,
  type WorkerGitPushParams,
  type WorkerGitWorktreeAddParams,
  type WorkerGitWorktreeAddResult,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import {
  createDaemonGitWriteRoute,
  DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION,
  DAEMON_GIT_LIFECYCLE_DEADLINE_MS,
  DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION,
  DAEMON_GIT_WRITE_PRODUCTION_SELECTION,
  isWorktreeCreateGitCaller,
  RoutedGitWriteDispatcher,
  type DaemonGitWriteClient,
  type DesktopGitWriteDispatcher,
} from '../../canopy-runtime/daemon-git-write-route';
import { ELECTRON_DAEMON_DEFINITIONS } from '../../canopy-runtime/electron-daemon-host';
import { ELECTRON_DAEMON_OWNER_DEFINITIONS } from '../../canopy-runtime/electron-daemon-owner';
import {
  commitForLegacyIpc,
  createGitCommitPhases,
  createWorkerGitCommitPushAdapter,
  isCommitCancelled,
  isCommitOutcomeUnknown,
  isCommitStagingFailure,
  RoutedGitCommitError,
  type GitCommitPhases,
  type WorkerGitCommitPushDispatcher,
} from '../../canopy-runtime/worker-git-commit-push-adapter';
import {
  beginGitActionCancellationScope,
  finishGitActionCancellationScope,
  requestGitActionCancellation,
  GitActionCancelledError,
  isGitActionCancelledError,
} from '../../ipc/git-action-cancellation';
import { getPrecommitFailureErrorText } from '../worktree-precommit-failure-hook';
import { daemonGitRequestExecution } from '../../canopy-runtime/daemon-git-environment';
import { createElectronDaemonCallerLifetime } from '../../canopy-runtime/electron-daemon-caller-lifetime';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  installWorktreeCreateAddRoute,
  routeWorktreeCreateAdd,
} from '../../canopy-runtime/worktree-create-add-route';
import { addCreatedWorktree } from '../../canopy-runtime/worker-git-worktree-adapter';
import * as localGitMutations from '../../canopy-runtime/worker-git-local-mutations-dispatch';
import * as workspacePersistence from '../workspace-persistence';
import { runWithGitAttributeSources } from '../git-attribute-source-scope';
import {
  bridgeCaller,
  FakeSender,
  localCaller,
} from '../../canopy-runtime/__tests__/daemon-files-route-harness';
import {
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';

const TEST_TIMEOUT_MS = 60_000;

/** CAN-10304: the desktop create's port calls, pinned for the daemon's create. */
const TRACES = {
  singleRepo: {
    // A new branch is added at its base as a start point.
    created: [
      'claim.readTaken',
      'claim.claim',
      'row.build',
      'step.commit',
      'decisions.applyWorktreeCreationReservation',
      'dirs.prepareParent',
      'decisions.applyReservedWorktreeRecord',
      'git.add trace/new startPoint',
      'decisions.applyWorktreeSetupRecord',
    ],
    existing: [
      'claim.readTaken',
      'claim.claim',
      'row.build',
      'step.commit',
      'decisions.applyWorktreeCreationReservation',
      'dirs.prepareParent',
      'decisions.applyReservedWorktreeRecord',
      'git.add trace/existing existingBranch',
      'decisions.applyWorktreeSetupRecord',
    ],
  },
  // The keyed wire create makes the same calls; its replay answers from
  // the stored outcome and makes none.
  wire: {
    created: [
      'claim.readTaken',
      'claim.claim',
      'row.build',
      'step.commit',
      'decisions.applyWorktreeCreationReservation',
      'dirs.prepareParent',
      'decisions.applyReservedWorktreeRecord',
      'git.add trace/wire startPoint',
      'decisions.applyWorktreeSetupRecord',
    ],
    replay: [],
  },
} as const;
const SINGLE = 'single';
const MULTI = 'multi';
const SOURCED = 'sourced';
// Members sharing one repository (CAN-8356): `api-alias` names api's
// repository in other path text, and `api`, first in config order, owns it.
const SHARED = 'shared';
const WORKTREE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LOCAL_USER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * A clone of a bare origin with `main` and `develop`, both pushed. The remote
 * name, branch names, tracking and hooks are pinned so the user's global Git
 * config (clone.defaultRemoteName, init.defaultBranch, branch.autoSetupMerge,
 * core.hooksPath) can't change the start points and upstreams the cases
 * assert, or fail the fixture's own commits and pushes.
 */
function createRepository(root: string, name: string): string {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  git(origin, ['config', 'core.hooksPath', os.devNull]);
  execFileSync('git', ['clone', '-q', '-o', 'origin', origin, work]);
  git(work, ['config', 'core.hooksPath', os.devNull]);
  git(work, ['config', 'user.name', 'Canopy Test']);
  git(work, ['config', 'user.email', 'test@canopy.example']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['config', 'branch.autoSetupMerge', 'true']);
  execFileSync('git', ['checkout', '-q', '-b', 'main'], { cwd: work });
  execFileSync('sh', ['-c', 'echo base > README.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'base']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  git(work, ['checkout', '-q', '-b', 'develop']);
  execFileSync('sh', ['-c', 'echo develop > DEVELOP.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'develop']);
  git(work, ['push', '-q', '-u', 'origin', 'develop']);
  git(work, ['checkout', '-q', 'main']);
  return work;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function rowOf(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeData> {
  const row = (await readWorkspaceWorktrees(workspaceId)).find(
    (entry) => entry.uuid === worktreeId,
  );
  if (!row) throw new Error(`No persisted row for ${worktreeId}`);
  return row;
}

/** The identity and create phase of a persisted row. */
function summary(row: WorktreeData): Record<string, unknown> {
  return {
    uuid: row.uuid,
    branchName: row.branchName,
    setupPhase: row.setupPhase,
    creation: row.creation
      ? { state: row.creation.state, phase: row.creation.phase }
      : undefined,
  };
}

/**
 * What a project source repository without its root files needs repaired.
 * Codes and blocking are the contract; the messages are display copy.
 */
const ROOT_REPAIR_ISSUES = (
  [
    ['missing-gitignore', true],
    ['missing-canopy-json', true],
    ['missing-claude-md', false],
    ['invalid-agents-md', false],
  ] as const
).map(([code, blocking]) => ({
  code,
  blocking,
  message: expect.any(String) as unknown,
}));

/** Checkouts Git has registered for `repo`, by branch. */
function checkoutsOn(repo: string, branch: string): string[] {
  const checkouts: string[] = [];
  let current = '';
  for (const line of git(repo, ['worktree', 'list', '--porcelain']).split(
    '\n',
  )) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    if (line === `branch refs/heads/${branch}`) checkouts.push(current);
  }
  return checkouts;
}

const reservationPorts = createPorts.worktreeCreateReservationPorts;
const singleRepoPorts = createPorts.singleRepoWorktreeCreatePorts;

/**
 * CAN-10304: each create port call in order, so the daemon's create can be
 * held to the desktop's; Git add also names its branch and mode. The
 * lifecycle port is left out: the daemon starts no setup by design.
 */
function traced(): string[] {
  const trace: string[] = [];
  const record = <T extends object>(port: string, value: T): T =>
    new Proxy(value, {
      get(target, key, receiver) {
        const member: unknown = Reflect.get(target, key, receiver);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]): unknown => {
          const call = `${port}.${String(key)}`;
          if (call === 'git.add') {
            const mode = args[2];
            trace.push(
              `git.add ${String(args[1])} ${
                isRecord(mode) ? String(mode.kind) : 'new'
              }`,
            );
          } else trace.push(call);
          return Reflect.apply(member, target, args);
        };
      },
    });
  jest
    .spyOn(createPorts, 'worktreeCreateReservationPorts')
    .mockImplementation((binding) => {
      const ports = reservationPorts(binding);
      return {
        claim: record('claim', ports.claim),
        row: record('row', ports.row),
        step: record('step', ports.step),
        decisions: record('decisions', ports.decisions),
      };
    });
  jest
    .spyOn(createPorts, 'singleRepoWorktreeCreatePorts')
    .mockImplementation((binding) => {
      const ports = singleRepoPorts(binding);
      return {
        ...ports,
        decisions: record('decisions', ports.decisions),
        git: record('git', ports.git),
        branchFacts: record('branchFacts', ports.branchFacts),
        dirs: record('dirs', ports.dirs),
      };
    });
  return trace;
}

/**
 * CAN-10290: one Bot's rows in the held-start store main wrote in this
 * case's data dir. Main keeps the saved rows in memory, so rows an earlier
 * case held (another Bot's) are written along in a later case's dir.
 */
async function readHeldStartRows(botId: string): Promise<unknown[]> {
  try {
    const rows: unknown = JSON.parse(
      await readFile(
        path.join(process.env.CANOPY_DATA_DIR ?? '', 'bot-held-starts.json'),
        'utf8',
      ),
    );
    const list: readonly unknown[] = Array.isArray(rows) ? rows : [];
    return list.filter((row) => isRecord(row) && row.botId === botId);
  } catch {
    return [];
  }
}

describe('worktree create capture (CAN-4097 L5-0, real git and fs)', () => {
  let root: string;
  let originalDataDir: string | undefined;
  let singleRepo: string;
  let apiRepo: string;
  let webRepo: string;
  let sourceRepo: string;
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let routedStore: W5CommitLogFileStore;
  // Create's Git dispatches worker.git.worktree.add on the registered runtime
  // (CAN-4097 L5-2a), as the app composes it before any create.
  let gitRuntime: DesktopCanopyDispatcher;

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-create-capture-'));
    const repos = path.join(root, 'repos');
    await mkdir(repos, { recursive: true });
    singleRepo = createRepository(repos, 'app');
    apiRepo = createRepository(repos, 'api');
    webRepo = createRepository(repos, 'web');
    // A project source repository without the root files a source-backed
    // project needs (.gitignore with repos/, canopy.json).
    sourceRepo = createRepository(repos, 'stack');
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    mockSetupStarts.splice(0);
    mockHoldSetup = false;
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = await mkdtemp(path.join(root, 'data-'));
    // The index and manifests are seeded raw, as files a user's data dir
    // already holds, the way the creation boundary golden seeds them: the
    // baseline's inputs stay fixed bytes rather than whatever the W5 writers
    // this migration may change (writeAllSidebarItems) would write.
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
        {
          id: SOURCED,
          name: 'Sourced',
          type: 'multi-repo',
          color: 'red',
          collapsed: false,
          order: 2,
        },
        {
          id: SHARED,
          name: 'Shared',
          type: 'multi-repo',
          color: 'blue',
          collapsed: false,
          order: 3,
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
    await writeJson(getWorkspaceConfigPath(SOURCED), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: sourceRepo,
      repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
    });
    await writeJson(getWorkspaceConfigPath(SHARED), {
      version: 1,
      type: 'multi-repo',
      repos: [
        { id: 'api', name: 'api', repoPath: apiRepo },
        { id: 'api-alias', name: 'api alias', repoPath: `${apiRepo}/` },
        { id: 'web', name: 'web', repoPath: webRepo },
      ],
    });
    // CAN-6995: the compiled rows hand chats to core-daemon, so an archive's
    // chat fence and wipe go to the daemon. No daemon runs here, so the route
    // names it and the stub daemon answers, as
    // worktree-archive-confirmed-branch.golden.test.ts does.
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
    // The queue half of the removal decides the scope from main's registry,
    // so it reads this test's workspaces first.
    const { refreshWorkspaceRegistries } = await import('../sidebar-items');
    await refreshWorkspaceRegistries();
    closeW5Store = await installRoutedW5GoldenStore({
      onStore: (store) => {
        routedStore = store;
      },
    });
    gitRuntime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  }, TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockHoldSetup = false;
    for (const start of mockSetupStarts) start.settle();
    await settleDetachedWork();
    await gitRuntime.shutdown();
    await closeW5Store?.();
    const { setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    setChatScopeDeletionForTests();
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  }, TEST_TIMEOUT_MS);

  describe("create's port trace, as the daemon must keep it (CAN-10304)", () => {
    // The desktop's create runs the shared orchestration over these ports;
    // the daemon's create (C1) builds the same ports, so it must make the
    // same calls in the same order.

    it(
      'single-repo: a new branch from a base and an existing branch',
      async () => {
        const trace = traced();
        await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'trace/new' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });
        const created = trace.splice(0);
        git(singleRepo, ['branch', 'trace/existing', 'main']);
        await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'existing', branchName: 'trace/existing' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });
        const existing = trace.splice(0);
        expect({ created, existing }).toEqual(TRACES.singleRepo);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('Git modes leave the checkout they name', () => {
    it(
      'single-repo: new branch from a base, existing branch, and a remote start point with its tracking ref',
      async () => {
        const developTip = git(singleRepo, ['rev-parse', 'develop']);
        const mainTip = git(singleRepo, ['rev-parse', 'main']);

        // New branch: created at the base's tip, tracking nothing upstream.
        const created = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/new' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });
        const newCheckout = getWorktreeDir(SINGLE, created.record.worktreeId);
        expect(created.record).toMatchObject({
          branchName: 'capture/new',
          trackedBaseBranch: 'develop',
          setupPhase: 'git-ready',
        });
        expect(git(newCheckout, ['branch', '--show-current'])).toBe(
          'capture/new',
        );
        expect(git(newCheckout, ['rev-parse', 'HEAD'])).toBe(developTip);

        // Existing branch: checked out as it is, never recreated or moved.
        git(singleRepo, ['branch', 'capture/existing', 'main']);
        const existing = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'existing', branchName: 'capture/existing' },
          base: { kind: 'branch', baseBranch: 'develop' },
        });
        const existingCheckout = getWorktreeDir(
          SINGLE,
          existing.record.worktreeId,
        );
        expect(existing.record).toMatchObject({
          branchName: 'capture/existing',
          trackedBaseBranch: 'develop',
        });
        expect(git(existingCheckout, ['branch', '--show-current'])).toBe(
          'capture/existing',
        );
        expect(git(existingCheckout, ['rev-parse', 'HEAD'])).toBe(mainTip);
        expect(checkoutsOn(singleRepo, 'capture/existing')).toHaveLength(1);

        // Start point with a tracking ref: an origin base starts at the
        // remote-tracking ref and sets it as the upstream.
        const tracked = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/tracked' },
          base: { kind: 'branch', baseBranch: 'remote:develop' },
        });
        const trackedCheckout = getWorktreeDir(
          SINGLE,
          tracked.record.worktreeId,
        );
        expect(tracked.record.trackedBaseBranch).toBe('develop');
        expect(git(trackedCheckout, ['rev-parse', 'HEAD'])).toBe(
          git(singleRepo, ['rev-parse', 'refs/remotes/origin/develop']),
        );
        expect(
          git(trackedCheckout, [
            'rev-parse',
            '--symbolic-full-name',
            '@{upstream}',
          ]),
        ).toBe('refs/remotes/origin/develop');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'multi-repo: new branch per repository base, existing branch in every repository, and a remote start point with its tracking ref',
      async () => {
        const created = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'capture/stack-new' },
          base: {
            kind: 'per-repository',
            baseBranches: { api: 'develop', web: 'main' },
          },
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        for (const [repoId, repo, base] of [
          ['api', apiRepo, 'develop'],
          ['web', webRepo, 'main'],
        ] as const) {
          const checkout = getWorkspaceWorktreeRepoDir(
            MULTI,
            created.record.worktreeId,
            repoId,
          );
          expect(git(checkout, ['branch', '--show-current'])).toBe(
            'capture/stack-new',
          );
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', base]),
          );
        }

        for (const repo of [apiRepo, webRepo])
          git(repo, ['branch', 'capture/stack-existing', 'main']);
        const existing = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'existing', branchName: 'capture/stack-existing' },
          base: { kind: 'repository-default' },
        });
        if (existing.status !== 'created') throw new Error('Expected a create');
        expect(existing.record.branchName).toBe('capture/stack-existing');
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const) {
          const checkout = getWorkspaceWorktreeRepoDir(
            MULTI,
            existing.record.worktreeId,
            repoId,
          );
          expect(git(checkout, ['branch', '--show-current'])).toBe(
            'capture/stack-existing',
          );
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', 'main']),
          );
        }

        // Multi-repo takes a tracking ref only from qualified per-repository
        // refs, as the Portal catalogue and archive restore send them.
        const tracked = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'capture/stack-tracked' },
          base: {
            kind: 'per-repository',
            baseBranches: {
              api: 'refs/remotes/origin/develop',
              web: 'refs/remotes/origin/develop',
            },
          },
          baseBranchIsQualified: true,
        });
        if (tracked.status !== 'created') throw new Error('Expected a create');
        expect(tracked.record.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          web: 'develop',
        });
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const) {
          const checkout = getWorkspaceWorktreeRepoDir(
            MULTI,
            tracked.record.worktreeId,
            repoId,
          );
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', 'refs/remotes/origin/develop']),
          );
          expect(
            git(checkout, ['rev-parse', '--symbolic-full-name', '@{upstream}']),
          ).toBe('refs/remotes/origin/develop');
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'multi-repo without a source repository: the default branch name is shared by every repository, under an empty root folder',
      async () => {
        const created = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'default' },
          base: {
            kind: 'per-repository',
            baseBranches: { api: 'develop', web: 'main' },
          },
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId, branchName } = created.record;
        expect(branchName).toEqual(expect.any(String));
        expect((await rowOf(MULTI, worktreeId)).branchName).toBe(branchName);
        for (const repoId of ['api', 'web'] as const) {
          expect(
            git(getWorkspaceWorktreeRepoDir(MULTI, worktreeId, repoId), [
              'branch',
              '--show-current',
            ]),
          ).toBe(branchName);
        }
        // The project has no source repository, so its root is a plain folder
        // holding the repository checkouts, never a checkout itself.
        const rootDir = path.dirname(
          path.dirname(getWorkspaceWorktreeRepoDir(MULTI, worktreeId, 'api')),
        );
        expect((await lstat(rootDir)).isDirectory()).toBe(true);
        await expect(lstat(path.join(rootDir, '.git'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
      TEST_TIMEOUT_MS,
    );
  });

  // The creation golden pins a shared repository's new-branch create, an
  // alias-only create and a cancelled deferred create; these pin the other Git
  // modes, a group's differing bases, and a deferred create that settles.
  describe('members sharing one repository (CAN-8356)', () => {
    const checkout = (worktreeId: string, repoId: string): string =>
      getWorkspaceWorktreeRepoDir(SHARED, worktreeId, repoId);

    /** One checkout per repository, at the owner's folder, recorded once. */
    async function expectOneCheckoutPerRepository(
      worktreeId: string,
      branchName: string,
    ): Promise<void> {
      expect((await rowOf(SHARED, worktreeId)).creation?.checkouts).toEqual([
        { repositoryPath: apiRepo, checkoutPath: checkout(worktreeId, 'api') },
        { repositoryPath: webRepo, checkoutPath: checkout(worktreeId, 'web') },
      ]);
      expect(
        (await readdir(path.dirname(checkout(worktreeId, 'api')))).sort(),
      ).toEqual(['api', 'web']);
      await expect(
        lstat(checkout(worktreeId, 'api-alias')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      for (const repo of [apiRepo, webRepo])
        expect(checkoutsOn(repo, branchName)).toEqual([
          await realpath(
            checkout(worktreeId, repo === apiRepo ? 'api' : 'web'),
          ),
        ]);
    }

    it(
      'new branch: the first mapped member in config order sets the shared base, and every member tracks it',
      async () => {
        const branchName = 'capture/shared-new';
        const created = await createWorktreeFromSelection({
          workspaceId: SHARED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: {
            kind: 'per-repository',
            baseBranches: { api: 'develop', 'api-alias': 'main', web: 'main' },
          },
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId } = created.record;
        expect(created.record.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          'api-alias': 'develop',
          web: 'main',
        });
        await expectOneCheckoutPerRepository(worktreeId, branchName);
        expect(git(checkout(worktreeId, 'api'), ['rev-parse', 'HEAD'])).toBe(
          git(apiRepo, ['rev-parse', 'develop']),
        );
        expect(git(checkout(worktreeId, 'web'), ['rev-parse', 'HEAD'])).toBe(
          git(webRepo, ['rev-parse', 'main']),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'existing branch: checked out once per repository, never recreated',
      async () => {
        const branchName = 'capture/shared-existing';
        for (const repo of [apiRepo, webRepo])
          git(repo, ['branch', branchName, 'main']);
        const created = await createWorktreeFromSelection({
          workspaceId: SHARED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'existing', branchName },
          base: { kind: 'repository-default' },
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId } = created.record;
        expect(created.record.branchName).toBe(branchName);
        await expectOneCheckoutPerRepository(worktreeId, branchName);
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const)
          expect(git(checkout(worktreeId, repoId), ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', 'main']),
          );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a remote start point: the shared checkout starts at the tracking ref and sets it upstream',
      async () => {
        const branchName = 'capture/shared-tracked';
        const created = await createWorktreeFromSelection({
          workspaceId: SHARED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: {
            kind: 'per-repository',
            baseBranches: {
              api: 'refs/remotes/origin/develop',
              'api-alias': 'refs/remotes/origin/develop',
              web: 'refs/remotes/origin/develop',
            },
          },
          baseBranchIsQualified: true,
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId } = created.record;
        expect(created.record.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          'api-alias': 'develop',
          web: 'develop',
        });
        await expectOneCheckoutPerRepository(worktreeId, branchName);
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const) {
          expect(git(checkout(worktreeId, repoId), ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', 'refs/remotes/origin/develop']),
          );
          expect(
            git(checkout(worktreeId, repoId), [
              'rev-parse',
              '--symbolic-full-name',
              '@{upstream}',
            ]),
          ).toBe('refs/remotes/origin/develop');
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a deferred create, as IPC sends it, settles ready with one checkout per repository and starts setup once',
      async () => {
        const branchName = 'capture/shared-deferred';
        let settle: (outcome: string) => void = () => {};
        const settled = new Promise<string>((resolve) => {
          settle = resolve;
        });
        const created = await createWorktreeFromSelection({
          workspaceId: SHARED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startWorkspacePostCreateSetup: mockStartSetup,
          onGitSetupSettled: (event) => settle(event.outcome),
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId } = created.record;
        expect(created.record.setupPhase).toBe('git-pending');
        await expect(settled).resolves.toBe('ready');
        await settleDetachedWork();
        expect(summary(await rowOf(SHARED, worktreeId))).toEqual({
          uuid: worktreeId,
          branchName,
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        await expectOneCheckoutPerRepository(worktreeId, branchName);
        expect(mockSetupStarts.map((start) => start.worktreeId)).toEqual([
          worktreeId,
        ]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a legacy-name worktree (a list written before UUID IDs)', () => {
    const LEGACY_CREATED_AT = '2026-01-02T03:04:05.000Z';
    const legacyName = (): string =>
      `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[7]}`;
    let legacyId: string;

    beforeEach(async () => {
      const name = legacyName();
      legacyId = deriveWorktreeUuid(SINGLE, name, LEGACY_CREATED_AT);
      // Written raw on purpose: a version 1 row keyed by name, with no UUID,
      // is what an older version left on disk, and the W5 boundary only
      // writes today's rows.
      await writeJson(getWorkspaceWorktreesFilePath(SINGLE), {
        version: 1,
        worktrees: [
          {
            id: name,
            branchName: `legacy-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`,
            createdAt: LEGACY_CREATED_AT,
          },
        ],
      });
      const checkout = getWorktreeDir(SINGLE, legacyId);
      await mkdir(path.dirname(checkout), { recursive: true });
      git(singleRepo, [
        'worktree',
        'add',
        '-b',
        `legacy-${path.basename(process.env.CANOPY_DATA_DIR ?? '')}`,
        checkout,
        'develop',
      ]);
      await mkdir(getWorktreeDataDir(SINGLE, legacyId), { recursive: true });
      await writeFile(
        path.join(getWorktreeDataDir(SINGLE, legacyId), 'legacy.txt'),
        'keep',
      );
    });

    it(
      'keys its checkout and storage by its old name, and a create beside it keeps them',
      async () => {
        const name = legacyName();
        expect(path.basename(getWorktreeDir(SINGLE, legacyId))).toBe(name);
        expect(path.basename(getWorktreeDataDir(SINGLE, legacyId))).toBe(name);

        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        });
        expect(record.worktreeId).toMatch(WORKTREE_UUID_PATTERN);
        expect(record.worktreeId).not.toBe(legacyId);
        const created = await rowOf(SINGLE, record.worktreeId);
        expect(created.displayName).not.toBe(name);
        expect(created.storageKey).toBeUndefined();
        // The legacy row keeps its identity and storage key through the
        // create's rewrite of the list.
        expect(await rowOf(SINGLE, legacyId)).toMatchObject({
          uuid: legacyId,
          displayName: name,
          storageKey: name,
        });
        const file: unknown = JSON.parse(
          await readFile(getWorkspaceWorktreesFilePath(SINGLE), 'utf8'),
        );
        expect(file).toMatchObject({
          version: 2,
          worktrees: expect.arrayContaining([
            expect.objectContaining({
              uuid: legacyId,
              displayName: name,
              storageKey: name,
            }),
          ]) as unknown,
        });
        expect(
          await readFile(
            path.join(getWorktreeDataRootDir(SINGLE), name, 'legacy.txt'),
            'utf8',
          ),
        ).toBe('keep');
        expect((await readdir(getWorktreeDataRootDir(SINGLE))).sort()).toEqual(
          [name, record.worktreeId].sort(),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses its name and its UUID as claims, falling back to new ones',
      async () => {
        const name = legacyName();
        // A free name of the same shape is honoured, so the refusals are real.
        const free = `${getWorktreeIdClaimPrefix()}${ANIMAL_NAMES[9]}`;
        const control = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          claimedWorktreeName: free,
        });
        expect(
          (await rowOf(SINGLE, control.record.worktreeId)).displayName,
        ).toBe(free);
        const byName = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          claimedWorktreeName: name,
        });
        expect(
          (await rowOf(SINGLE, byName.record.worktreeId)).displayName,
        ).not.toBe(name);
        const byNameAsId = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          claimedWorktreeId: name,
        });
        expect(
          (await rowOf(SINGLE, byNameAsId.record.worktreeId)).displayName,
        ).not.toBe(name);
        const byUuid = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          claimedWorktreeId: legacyId,
        });
        expect(byUuid.record.worktreeId).not.toBe(legacyId);
        expect(byUuid.record.worktreeId).toMatch(WORKTREE_UUID_PATTERN);
        expect(
          (await readWorkspaceWorktrees(SINGLE)).filter(
            (row) => row.displayName === name,
          ),
        ).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'serves as a base worktree by its UUID',
      async () => {
        const legacyBranch = (await rowOf(SINGLE, legacyId)).branchName;
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/from-legacy' },
          base: { kind: 'worktree', baseWorktreeId: legacyId },
        });
        expect(record.trackedBaseBranch).toBe(legacyBranch);
        expect(
          git(getWorktreeDir(SINGLE, record.worktreeId), ['rev-parse', 'HEAD']),
        ).toBe(git(singleRepo, ['rev-parse', legacyBranch]));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'serves as a base worktree by its legacy name',
      async () => {
        const legacyBranch = (await rowOf(SINGLE, legacyId)).branchName;
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/from-legacy-name' },
          base: { kind: 'worktree', baseWorktreeId: legacyName() },
        });
        expect(record.trackedBaseBranch).toBe(legacyBranch);
      },
      TEST_TIMEOUT_MS,
    );
  });

  it.each([
    ['new', 'capture/contended'],
    ['existing', 'capture/contended-existing'],
  ] as const)(
    'two concurrent creates for one %s branch: one checkout holds it',
    async (kind, branchName) => {
      if (kind === 'existing') git(singleRepo, ['branch', branchName, 'main']);
      const create = (): Promise<SingleRepoWorktreeCreationOutcome> =>
        createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind, branchName },
          base: { kind: 'repository-default' },
        });
      const settled = await Promise.allSettled([create(), create()]);
      const won = settled.flatMap((entry) =>
        entry.status === 'fulfilled' ? [entry.value] : [],
      );
      const lost = settled.flatMap((entry): unknown[] =>
        entry.status === 'rejected' ? [entry.reason] : [],
      );
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]).toBeInstanceOf(WorktreeCreationRefusedError);
      expect(lost[0]).toMatchObject({ reason: 'branch-reserved' });
      const [winner] = won;
      if (!winner) throw new Error('Expected one create to win');
      expect(winner.record.branchName).toBe(branchName);
      expect(checkoutsOn(singleRepo, branchName)).toEqual([
        await realpath(getWorktreeDir(SINGLE, winner.record.worktreeId)),
      ]);
      // The loser leaves no row, reservation or second checkout behind.
      expect(
        (await readWorkspaceWorktrees(SINGLE)).map((row) => row.uuid),
      ).toEqual([winner.record.worktreeId]);
      expect(await routedStore.readReservations()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  describe('setup', () => {
    it(
      'success: deferred Git setup settles ready, then post-create setup runs while the row is git-ready',
      async () => {
        mockHoldSetup = true;
        const ready: unknown[] = [];
        let settle: (outcome: string) => void = () => {};
        const settled = new Promise<string>((resolve) => {
          settle = resolve;
        });
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/setup-ok' },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startProjectPostCreateSetup: mockStartSetup,
          onGitReady: (event) => ready.push(event),
          onGitSetupSettled: (event) => settle(event.outcome),
        });
        expect(record.setupPhase).toBe('git-pending');
        await expect(settled).resolves.toBe('ready');
        const [start] = await setupStarts(1);
        expect(start?.worktreeId).toBe(record.worktreeId);
        expect(ready).toEqual([
          expect.objectContaining({
            projectId: SINGLE,
            worktreeId: record.worktreeId,
            branchName: 'capture/setup-ok',
          }),
        ]);
        expect(await rowOf(SINGLE, record.worktreeId)).toMatchObject({
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        // The row is ready; the session projects setup as running until it settles.
        expect(isWorktreePostCreateSetupActive(SINGLE, record.worktreeId)).toBe(
          true,
        );
        start?.settle();
        await settleDetachedWork();
        expect(isWorktreePostCreateSetupActive(SINGLE, record.worktreeId)).toBe(
          false,
        );
        expect(mockSetupStarts).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failed post-create setup never rolls back the ready worktree',
      async () => {
        mockHoldSetup = true;
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/setup-script-fails' },
          base: { kind: 'repository-default' },
          startPostCreateSetup: true,
          startProjectPostCreateSetup: mockStartSetup,
        });
        expect(record.setupPhase).toBe('git-ready');
        const [start] = await setupStarts(1);
        expect(start?.worktreeId).toBe(record.worktreeId);
        start?.settle(new Error('setup script exited 1'));
        await settleDetachedWork();
        expect(isWorktreePostCreateSetupActive(SINGLE, record.worktreeId)).toBe(
          false,
        );
        expect(await rowOf(SINGLE, record.worktreeId)).toMatchObject({
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        expect(
          (await rowOf(SINGLE, record.worktreeId)).healthIssue,
        ).toBeUndefined();
        expect(
          git(getWorktreeDir(SINGLE, record.worktreeId), [
            'branch',
            '--show-current',
          ]),
        ).toBe('capture/setup-script-fails');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'failure: a deferred Git setup failure settles failed, starts no post-create setup and keeps the row for recovery',
      async () => {
        const settled: string[] = [];
        const failed: unknown[] = [];
        jest
          .spyOn(worktreeGit, 'createWorktreeFromStartPoint')
          .mockRejectedValueOnce(new Error('fatal: simulated worktree add'));
        jest
          .spyOn(worktreeGit, 'createWorktree')
          .mockRejectedValueOnce(new Error('fatal: simulated worktree add'));
        const { record } = await createWorktreeFromSelection({
          workspaceId: SINGLE,
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'capture/setup-git-fails' },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startProjectPostCreateSetup: mockStartSetup,
          onGitFailed: (event) => failed.push(event),
          onGitSetupSettled: (event) => settled.push(event.outcome),
        });
        expect(record.setupPhase).toBe('git-pending');
        await settleDetachedWork();
        expect(settled).toEqual(['failed']);
        expect(failed).toEqual([
          expect.objectContaining({
            projectId: SINGLE,
            worktreeId: record.worktreeId,
            error: 'fatal: simulated worktree add',
            healthIssue: expect.objectContaining({
              code: 'git-error',
              status: 'broken',
              gitError: 'fatal: simulated worktree add',
            }) as unknown,
          }),
        ]);
        expect(mockSetupStarts).toEqual([]);
        // Retained for explicit recovery; nothing promotes or removes it.
        expect((await readWorkspaceWorktrees(SINGLE)).map(summary)).toEqual([
          {
            uuid: record.worktreeId,
            branchName: 'capture/setup-git-fails',
            setupPhase: 'git-pending',
            creation: { state: 'recovery-required', phase: 'git-setup' },
          },
        ]);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'multi-repo failure: one repository failing its worktree add settles failed, starts no setup and keeps the row for recovery',
      async () => {
        const branchName = 'capture/stack-git-fails';
        const createFromStartPoint = worktreeGit.createWorktreeFromStartPoint;
        const createPlain = worktreeGit.createWorktree;
        jest
          .spyOn(worktreeGit, 'createWorktreeFromStartPoint')
          .mockImplementation((repoPath, ...rest) =>
            repoPath === webRepo
              ? Promise.reject(new Error('fatal: simulated web worktree add'))
              : createFromStartPoint(repoPath, ...rest),
          );
        jest
          .spyOn(worktreeGit, 'createWorktree')
          .mockImplementation((repoPath, ...rest) =>
            repoPath === webRepo
              ? Promise.reject(new Error('fatal: simulated web worktree add'))
              : createPlain(repoPath, ...rest),
          );
        const settled: string[] = [];
        const failed: unknown[] = [];
        const created = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startWorkspacePostCreateSetup: mockStartSetup,
          onGitFailed: (event) => failed.push(event),
          onGitSetupSettled: (event) => settled.push(event.outcome),
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { record } = created;
        expect(record.setupPhase).toBe('git-pending');
        await settleDetachedWork();
        expect(settled).toEqual(['failed']);
        expect(failed).toEqual([
          expect.objectContaining({
            projectId: MULTI,
            worktreeId: record.worktreeId,
            healthIssue: expect.objectContaining({
              code: 'git-error',
              status: 'broken',
              gitError: 'fatal: simulated web worktree add',
            }) as unknown,
          }),
        ]);
        expect(mockSetupStarts).toEqual([]);
        const [row, ...others] = await readWorkspaceWorktrees(MULTI);
        expect(others).toEqual([]);
        if (!row) throw new Error('Expected the retained row');
        expect(summary(row)).toEqual({
          uuid: record.worktreeId,
          branchName,
          setupPhase: 'git-pending',
          creation: { state: 'recovery-required', phase: 'git-setup' },
        });
        expect(row.healthIssue).toMatchObject({
          code: 'git-error',
          status: 'broken',
        });
        // Nothing rolls back the repository that succeeded: its checkout
        // stays, recorded beside the failed one, for explicit recovery.
        expect(row.creation?.checkouts).toEqual([
          {
            repositoryPath: apiRepo,
            checkoutPath: getWorkspaceWorktreeRepoDir(
              MULTI,
              record.worktreeId,
              'api',
            ),
          },
          {
            repositoryPath: webRepo,
            checkoutPath: getWorkspaceWorktreeRepoDir(
              MULTI,
              record.worktreeId,
              'web',
            ),
          },
        ]);
        expect(checkoutsOn(apiRepo, branchName)).toEqual([
          await realpath(
            getWorkspaceWorktreeRepoDir(MULTI, record.worktreeId, 'api'),
          ),
        ]);
        expect(checkoutsOn(webRepo, branchName)).toEqual([]);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'multi-repo failure: every repository failing its worktree add reports one combined error, in config order',
      async () => {
        const branchName = 'capture/stack-all-fail';
        const reject = (repoPath: string): Promise<never> =>
          Promise.reject(
            new Error(
              `fatal: simulated ${repoPath === apiRepo ? 'api' : 'web'} worktree add`,
            ),
          );
        jest
          .spyOn(worktreeGit, 'createWorktreeFromStartPoint')
          .mockImplementation(reject);
        jest.spyOn(worktreeGit, 'createWorktree').mockImplementation(reject);
        const settled: string[] = [];
        const failed: unknown[] = [];
        const created = await createWorktreeFromSelection({
          workspaceId: MULTI,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startWorkspacePostCreateSetup: mockStartSetup,
          onGitFailed: (event) => failed.push(event),
          onGitSetupSettled: (event) => settled.push(event.outcome),
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { record } = created;
        await settleDetachedWork();
        expect(settled).toEqual(['failed']);
        const combined =
          '2 repos failed worktree creation:\n' +
          '  1. fatal: simulated api worktree add\n' +
          '  2. fatal: simulated web worktree add';
        expect(failed).toEqual([
          expect.objectContaining({
            projectId: MULTI,
            worktreeId: record.worktreeId,
            error: combined,
            healthIssue: expect.objectContaining({
              code: 'git-error',
              status: 'broken',
            }) as unknown,
          }),
        ]);
        // Neither failure names a source repository, so none is reported.
        expect(failed[0]).not.toHaveProperty('sourceRepoId');
        expect(mockSetupStarts).toEqual([]);
        expect((await readWorkspaceWorktrees(MULTI)).map(summary)).toEqual([
          {
            uuid: record.worktreeId,
            branchName,
            setupPhase: 'git-pending',
            creation: { state: 'recovery-required', phase: 'git-setup' },
          },
        ]);
        expect(checkoutsOn(apiRepo, branchName)).toEqual([]);
        expect(checkoutsOn(webRepo, branchName)).toEqual([]);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'cancel: archiving a single-repo worktree while its deferred Git setup runs settles cancelled and leaves nothing behind',
      async () => {
        const branchName = 'capture/setup-cancelled';
        const createWorktree = worktreeGit.createWorktree;
        let held: () => void = () => {};
        const holding = new Promise<void>((resolve) => {
          held = resolve;
        });
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        jest
          .spyOn(worktreeGit, 'createWorktree')
          .mockImplementation(async (...args) => {
            held();
            await gate;
            return createWorktree(...args);
          });
        const settled: string[] = [];
        let done: () => void = () => {};
        const settledOnce = new Promise<void>((resolve) => {
          done = resolve;
        });
        try {
          const { record } = await createWorktreeFromSelection({
            workspaceId: SINGLE,
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName },
            base: { kind: 'repository-default' },
            deferGitSetup: true,
            startPostCreateSetup: true,
            startProjectPostCreateSetup: mockStartSetup,
            onGitSetupSettled: (event) => {
              settled.push(event.outcome);
              done();
            },
          });
          await holding;
          await archiveSingleRepoWorktree({
            workspaceId: SINGLE,
            worktreeId: record.worktreeId,
            retainAsArchivedContainer: false,
          });
          release();
          await settledOnce;
          await settleDetachedWork();
          expect(settled).toEqual(['cancelled']);
          expect(mockSetupStarts).toEqual([]);
          expect(await readWorkspaceWorktrees(SINGLE)).toEqual([]);
          expect(checkoutsOn(singleRepo, branchName)).toEqual([]);
        } finally {
          release();
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a project root that needs repair', () => {
    it(
      'a synchronous create answers needs-repair and retains the reservation for recovery',
      async () => {
        const outcome = await createWorktreeFromSelection({
          workspaceId: SOURCED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'capture/needs-repair' },
          base: { kind: 'repository-default' },
          surfaceNeedsRepairInResponse: true,
        });
        if (outcome.status !== 'needs-repair')
          throw new Error('Expected needs-repair');
        expect(outcome).toMatchObject({
          workspaceKind: 'multi-repo',
          branchName: 'capture/needs-repair',
          response: {
            id: outcome.worktreeId,
            branchName: 'capture/needs-repair',
            needsRepair: true,
          },
        });
        expect(outcome.repairIssues).toEqual(ROOT_REPAIR_ISSUES);
        expect(outcome.response.repairIssues).toEqual(ROOT_REPAIR_ISSUES);
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: outcome.worktreeId,
            branchName: 'capture/needs-repair',
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a keyed create answers needs-repair, and its replay answers the same without another effect',
      async () => {
        const request = {
          workspaceId: SOURCED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName: 'capture/needs-repair-keyed' },
          base: { kind: 'repository-default' },
          surfaceNeedsRepairInResponse: true,
          idempotencyKey: 'needs-repair-keyed',
        } satisfies Parameters<typeof createWorktreeFromSelection>[0];
        const first = await createWorktreeFromSelection(request);
        const replay = await createWorktreeFromSelection(request);
        expect(first.status).toBe('needs-repair');
        expect(replay).toEqual(first);
        expect(await readWorkspaceWorktrees(SOURCED)).toHaveLength(1);
        expect(await routedStore.readReservations()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'without a response shape the synchronous create refuses with the CLI repair error',
      async () => {
        // An untyped error: its text is what the CLI prints, so it is the contract.
        await expect(
          createWorktreeFromSelection({
            workspaceId: SOURCED,
            workspaceKind: 'multi-repo',
            branch: { kind: 'new', branchName: 'capture/needs-repair-cli' },
            base: { kind: 'repository-default' },
          }),
        ).rejects.toThrow('cannot be finalized from the CLI');
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
            branchName: 'capture/needs-repair-cli',
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a deferred create reports the root repair once, adds no member and leaves its setup unsettled',
      async () => {
        const branchName = 'capture/needs-repair-deferred';
        const repairs: unknown[] = [];
        const settled: string[] = [];
        const created = await createWorktreeFromSelection({
          workspaceId: SOURCED,
          workspaceKind: 'multi-repo',
          branch: { kind: 'new', branchName },
          base: { kind: 'repository-default' },
          deferGitSetup: true,
          startPostCreateSetup: true,
          startWorkspacePostCreateSetup: mockStartSetup,
          onNeedsRepair: (event) => repairs.push(event),
          onGitSetupSettled: (event) => settled.push(event.outcome),
        });
        if (created.status !== 'created') throw new Error('Expected a create');
        const { worktreeId } = created.record;
        await settleDetachedWork();
        expect(repairs).toEqual([
          expect.objectContaining({
            projectId: SOURCED,
            worktreeId,
            branchName,
            repairIssues: ROOT_REPAIR_ISSUES,
          }),
        ]);
        expect(repairs[0]).not.toHaveProperty('existingBranch');
        // The repair detour keeps the Git setup pending until it is repaired
        // or dismissed, so nothing settles it here.
        expect(settled).toEqual([]);
        expect(mockSetupStarts).toEqual([]);
        expect(checkoutsOn(sourceRepo, branchName)).toHaveLength(1);
        expect(checkoutsOn(apiRepo, branchName)).toEqual([]);
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: worktreeId,
            branchName,
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('wire versus IPC', () => {
    type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
    const handlers = new Map<string, Handler>();
    let runtime: DesktopCanopyDispatcher;
    const event = {
      sender: { isDestroyed: (): boolean => false, send: (): void => {} },
    } as unknown as IpcMainInvokeEvent;

    beforeEach(() => {
      handlers.clear();
      jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
        handlers.set(channel, handler as Handler);
      });
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      const host = {
        dispatcher: runtime,
        resolveCaller: (): CanopyCallerDescriptor => LOCAL_USER,
      };
      registerWorktreeHandlers(() => null, host);
      registerWorkspaceHandlers(() => null, host);
    });

    afterEach(async () => {
      await runtime.shutdown();
    });

    function invokeIpc(channel: string, request: unknown): Promise<unknown> {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`${channel} is unregistered`);
      return Promise.resolve(handler(event, request));
    }

    function invokeIpcCreate(request: unknown): Promise<unknown> {
      return invokeIpc(IPC_CHANNELS.worktreeCreate, request);
    }

    /** Each repository's checkout is on `branch`, at `repo`'s `base` tip. */
    function expectCheckouts(
      workspaceId: string,
      worktreeId: string,
      branch: string,
      repos: ReadonlyArray<readonly [repoId: string, repo: string]>,
      base: string,
    ): void {
      for (const [repoId, repo] of repos) {
        const checkout = getWorkspaceWorktreeRepoDir(
          workspaceId,
          worktreeId,
          repoId,
        );
        expect(git(checkout, ['branch', '--show-current'])).toBe(branch);
        expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(
          git(repo, ['rev-parse', base]),
        );
      }
    }

    function idOf(answer: unknown): string {
      if (
        typeof answer !== 'object' ||
        answer === null ||
        !('id' in answer) ||
        typeof answer.id !== 'string'
      )
        throw new Error('Expected an answer with an id');
      return answer.id;
    }

    function wireCreate(
      params: { workspaceId: string; branch: string; baseBranch?: string },
      idempotencyKey: string,
    ): Promise<unknown> {
      return runtime.instruction(
        'core.worktree.create',
        { ...params, _meta: { idempotencyKey } },
        {
          caller: { ...LOCAL_USER, grants: ['core.worktree.write'] },
          metadata: { idempotencyKey },
        },
      );
    }

    it(
      'CAN-10304: a keyed wire create makes the port calls the daemon must keep, and its replay makes none',
      async () => {
        const trace = traced();
        const params = {
          workspaceId: SINGLE,
          branch: 'trace/wire',
          baseBranch: 'develop',
        };
        const first = await wireCreate(params, 'trace-wire');
        const created = trace.splice(0);
        expect(await wireCreate(params, 'trace-wire')).toEqual(first);
        expect({ created, replay: trace.splice(0) }).toEqual(TRACES.wire);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "CAN-10087: a custom Bot's relayed create_from and create_from_link record the Bot from main's relay record; a person's, the Orchestrator's, another window's, a reused, an unknown and another action's relay record none; at the Bot's limit a create_from is held (CAN-10290 S2a), and so is a prompted link, whose answer says botHold (S2b)",
      async () => {
        const botId = 'bot_01m8tdffjbbnz65jchh8st2gth';
        const RELAY_WINDOW = 41;
        let delivered = 0;
        const webContents = Object.assign(new FakeSender(RELAY_WINDOW), {
          send: (channel: string): void => {
            if (channel === IPC_CHANNELS.appAdvisorToolRequest) delivered += 1;
          },
          isCrashed: (): boolean => false,
          mainFrame: { isDestroyed: (): boolean => false, detached: false },
        });
        const relayWindow = {
          isDestroyed: (): boolean => false,
          webContents,
        } as unknown as BrowserWindow;
        const surfaces = {
          getMainWindow: (): BrowserWindow => relayWindow,
          getAppAdvisorWindow: (): null => null,
          openAppAdvisorWindow: (): Promise<never> =>
            Promise.reject(new Error('unused')),
          ensureAppAdvisorWindow: (): Promise<never> =>
            Promise.reject(new Error('unused')),
        };
        const relays: Array<() => Promise<unknown>> = [];
        // The real relay main sends a renderer; it stays pending until the
        // test aborts it, as a renderer still running the action does.
        const relay = async (
          requestId: string,
          originProjectId: string,
          action: AppAdvisorAction,
        ): Promise<{ requestId: string; originChatId: string }> => {
          const controller = new AbortController();
          const before = delivered;
          const settled = requestAppAdvisorRendererTool(
            {
              kind: 'dispatch_action',
              requestId,
              action,
              originProjectId,
              originWorktreeId: 'bot-worktree',
              originChatTabId: 'bot-chat',
            },
            surfaces,
            { signal: controller.signal, followChatDriver: false },
          );
          relays.push(() => {
            controller.abort();
            return settled;
          });
          while (delivered === before)
            await new Promise((resolve) => setImmediate(resolve));
          return { requestId, originChatId: 'bot-chat' };
        };
        const createFrom: AppAdvisorAction = {
          type: 'worktree.create_from',
          workspaceId: SINGLE,
          source: 'branch',
          reference: 'develop',
        };
        const fromWindow = (sender: number): IpcMainInvokeEvent =>
          ({
            sender: { id: sender, isDestroyed: (): boolean => false },
          }) as unknown as IpcMainInvokeEvent;
        const create = async (
          channel: string,
          request: Record<string, unknown>,
          sender = RELAY_WINDOW,
        ): Promise<WorktreeData> => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`${channel} is unregistered`);
          const answer = await handler(fromWindow(sender), {
            existingWorktreeIds: [],
            ...request,
          });
          await settleDetachedWork();
          const workspaceId =
            typeof request.projectId === 'string' ? request.projectId : MULTI;
          return rowOf(workspaceId, idOf(answer));
        };
        const single = (
          relayedAction: unknown,
          sender?: number,
        ): Promise<WorktreeData> =>
          create(
            IPC_CHANNELS.worktreeCreate,
            { projectId: SINGLE, relayedAction },
            sender,
          );
        try {
          const byBot = await relay(
            'request-bot',
            projectIdForBotId(botId),
            createFrom,
          );
          expect((await single(byBot)).createdBy).toEqual({
            kind: 'bot',
            botId,
          });
          // One relay stamps one create.
          expect((await single(byBot)).createdBy).toBeUndefined();
          // CAN-10290 S2a: the Bot now runs its limit of one task, so its
          // next relayed create is created and held, not refused: its row,
          // with no message yet, is on disk before the answer.
          const heldRow = await single(
            await relay(
              'request-bot-held',
              projectIdForBotId(botId),
              createFrom,
            ),
          );
          expect(heldRow.createdBy).toEqual({ kind: 'bot', botId });
          expect(await readHeldStartRows(botId)).toEqual([
            expect.objectContaining({ v: 2, botId, taskId: heldRow.uuid }),
          ]);
          expect(await readHeldStartRows(botId)).not.toContainEqual(
            expect.objectContaining({ text: expect.anything() as unknown }),
          );
          // CAN-10290 S2b: a create_from_link with a prompt is held too, and
          // its answer says so, so the window holds back the prompt for main.
          const prompted: AppAdvisorAction = {
            type: 'worktree.create_from_link',
            url: 'https://example.com',
            prompt: 'Brief',
          };
          const promptedHandler = handlers.get(IPC_CHANNELS.worktreeCreate);
          if (!promptedHandler)
            throw new Error('worktreeCreate is unregistered');
          const promptedAnswer = await promptedHandler(
            fromWindow(RELAY_WINDOW),
            {
              existingWorktreeIds: [],
              projectId: SINGLE,
              relayedAction: await relay(
                'request-bot-at-limit',
                projectIdForBotId(botId),
                prompted,
              ),
            },
          );
          await settleDetachedWork();
          expect(promptedAnswer).toMatchObject({ botHold: true });
          const promptedRow = await rowOf(SINGLE, idOf(promptedAnswer));
          expect(promptedRow.createdBy).toEqual({ kind: 'bot', botId });
          expect(await readHeldStartRows(botId)).toEqual([
            expect.objectContaining({ taskId: heldRow.uuid }),
            expect.objectContaining({ taskId: promptedRow.uuid }),
          ]);
          // CAN-10101: the refusal left (its running tasks unreadable) and
          // the work limit stay classified, so no build shows "Something
          // went wrong."
          expect(
            readErrorClassification(
              new WorktreeCreationRefusedError(
                'bot-work-limit',
                'This Bot is at its limit of 1 task at once.',
              ),
            )?.code,
          ).toBe('external.bot_work_limit');
          // CAN-10092: the first Bot is at its limit of one task while its
          // new worktree starts, so a second Bot makes the link create.
          const linkBotId = 'bot_01m8tdffjbbnz65jchh8st2gtj';
          const byBotLink = await relay(
            'request-bot-link',
            projectIdForBotId(linkBotId),
            { type: 'worktree.create_from_link', url: 'https://example.com' },
          );
          const linkRow = await create(IPC_CHANNELS.workspaceCreateWorktree, {
            workspaceId: MULTI,
            baseBranch: 'develop',
            relayedAction: byBotLink,
          });
          expect(linkRow.createdBy).toEqual({ kind: 'bot', botId: linkBotId });

          // The Orchestrator's relay.
          const byOrchestrator = await relay(
            'request-orchestrator',
            APP_ADVISOR_PROJECT_ID,
            createFrom,
          );
          expect((await single(byOrchestrator)).createdBy).toBeUndefined();
          // A Bot's relay named from another window.
          const elsewhere = await relay(
            'request-other-window',
            projectIdForBotId(botId),
            createFrom,
          );
          expect(
            (await single(elsewhere, RELAY_WINDOW + 1)).createdBy,
          ).toBeUndefined();
          // A Bot's relay for an action that creates nothing here.
          const settings = await relay(
            'request-settings',
            projectIdForBotId(botId),
            {
              type: 'worktree.get_settings',
              projectId: SINGLE,
              worktreeId: linkRow.uuid,
            },
          );
          expect((await single(settings)).createdBy).toBeUndefined();
          // A relay main never sent.
          expect(
            (
              await single({
                requestId: 'request-unknown',
                originChatId: 'bot-chat',
              })
            ).createdBy,
          ).toBeUndefined();
          // A person's create with a forged creator in the payload.
          const forged = await create(IPC_CHANNELS.worktreeCreate, {
            projectId: SINGLE,
            createdBy: { kind: 'bot', botId },
            botId,
          });
          expect(forged.createdBy).toBeUndefined();
        } finally {
          await Promise.all(relays.map((abort) => abort()));
        }
      },
      TEST_TIMEOUT_MS * 2,
    );

    it(
      "CAN-10101: a workflow step's worktree is the Bot's task when a Bot's agent started the run: recorded, and refused pre-effect at the Bot's limit; a run with no Bot origin records none",
      async () => {
        const { runCreateWorktreeHostAction } =
          await import('../../pipelines/host-create-worktree');
        const stepBot = 'bot_01m8tdffjbbnz65jchh8st2gtk';
        const artifacts = await mkdtemp(path.join(root, 'step-'));
        const step = (
          key: string,
          originProjectId?: string,
        ): ReturnType<typeof runCreateWorktreeHostAction> =>
          runCreateWorktreeHostAction(
            {
              projectId: SINGLE,
              branch: { kind: 'default' },
              repair: false,
              setup: 'skip',
            },
            {
              executionId: `run-${key}`,
              jobId: 'job',
              stepId: 'create',
              attempt: 0,
              iteration: 0,
              idempotencyKey: `step-${key}`,
              ...(originProjectId !== undefined
                ? {
                    agentOrigin: {
                      projectId: originProjectId,
                      worktreeId: 'bot-worktree',
                      chatId: 'bot-chat',
                    },
                  }
                : {}),
            },
            {
              assertTargetOwner: (): Promise<void> => Promise.resolve(),
              getWindow: (): null => null,
            },
            new AbortController().signal,
            {
              deadlineAt: Date.now() + TEST_TIMEOUT_MS,
              artifactsDir: path.join(artifacts, key),
              registerTimeoutFinalizer: (): void => undefined,
            },
          );
        const rowFor = async (
          result: Awaited<ReturnType<typeof step>>,
        ): Promise<WorktreeData | undefined> => {
          expect(result.status).toBe('success');
          await settleDetachedWork();
          return (await readWorkspaceWorktrees(SINGLE)).find(
            (row) => row.uuid === result.outputs.task_id,
          );
        };

        const byBot = await rowFor(
          await step('bot', projectIdForBotId(stepBot)),
        );
        expect(byBot?.createdBy).toEqual({ kind: 'bot', botId: stepBot });
        // The Bot now runs its limit of one task (its new worktree starts):
        // the next step is refused with the sentence and creates nothing.
        const rowsBefore = (await readWorkspaceWorktrees(SINGLE)).length;
        expect(
          await step('bot-at-limit', projectIdForBotId(stepBot)),
        ).toMatchObject({
          status: 'failure',
          failureReason: 'target_not_ready',
          error:
            'This Bot is at its limit of 1 task at once. It can start another when one finishes.',
        });
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(rowsBefore);
        // An admission read that failed is its own classified refusal.
        expect(
          readErrorClassification(
            new WorktreeCreationRefusedError(
              'bot-work-limit-unreadable',
              "This Bot's running tasks could not be read. Try again.",
            ),
          )?.code,
        ).toBe('external.bot_work_limit_unreadable');
        // A run no custom Bot's agent started records no creator and is
        // never limited, the Orchestrator's included (as its relays).
        expect((await rowFor(await step('person')))?.createdBy).toBeUndefined();
        expect(
          (await rowFor(await step('orchestrator', APP_ADVISOR_PROJECT_ID)))
            ?.createdBy,
        ).toBeUndefined();
      },
      TEST_TIMEOUT_MS * 2,
    );

    it(
      'IPC answers the git-pending reservation and starts post-create setup; the wire finishes Git first and starts none',
      async () => {
        const ipc = await invokeIpcCreate({
          projectId: SINGLE,
          branchName: 'capture/ipc',
        });
        expect(ipc).toMatchObject({
          id: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          branchName: 'capture/ipc',
          setupPhase: 'git-pending',
        });
        await settleDetachedWork();
        expect(mockSetupStarts).toHaveLength(1);

        const wire = await wireCreate(
          { workspaceId: SINGLE, branch: 'capture/wire' },
          'wire-create',
        );
        expect(wire).toMatchObject({
          kind: 'core.worktree.create',
          status: 'completed',
          workspaceId: SINGLE,
          worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          branchName: 'capture/wire',
          setupPhase: 'git-ready',
        });
        await settleDetachedWork();
        expect(mockSetupStarts).toHaveLength(1);
        const replay = await wireCreate(
          { workspaceId: SINGLE, branch: 'capture/wire' },
          'wire-create',
        );
        expect(replay).toEqual(wire);
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(2);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'multi-repo: workspace:create-worktree answers git-pending and starts post-create setup; the wire finishes Git first and starts none',
      async () => {
        const stack = [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const;
        const ipc = await invokeIpc(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: MULTI,
          existingWorktreeIds: [],
          branchName: 'capture/ipc-stack',
          baseBranch: 'develop',
        });
        expect(ipc).toMatchObject({
          id: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          branchName: 'capture/ipc-stack',
          setupPhase: 'git-pending',
        });
        const ipcId = idOf(ipc);
        await settleDetachedWork();
        const ipcRow = await rowOf(MULTI, ipcId);
        expect(summary(ipcRow)).toEqual({
          uuid: ipcId,
          branchName: 'capture/ipc-stack',
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        expect(ipcRow.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          web: 'develop',
        });
        expectCheckouts(MULTI, ipcId, 'capture/ipc-stack', stack, 'develop');
        expect(mockSetupStarts.map((start) => start.worktreeId)).toEqual([
          ipcId,
        ]);

        const wire = await wireCreate(
          {
            workspaceId: MULTI,
            branch: 'capture/wire-stack',
            baseBranch: 'develop',
          },
          'wire-stack',
        );
        expect(wire).toMatchObject({
          kind: 'core.worktree.create',
          status: 'completed',
          workspaceId: MULTI,
          worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          branchName: 'capture/wire-stack',
          setupPhase: 'git-ready',
        });
        const wireRow = (await readWorkspaceWorktrees(MULTI)).find(
          (row) => row.uuid !== ipcId,
        );
        if (!wireRow) throw new Error('Expected the wire row');
        expect(wire).toMatchObject({ worktreeId: wireRow.uuid });
        expect(summary(wireRow)).toEqual({
          uuid: wireRow.uuid,
          branchName: 'capture/wire-stack',
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        expect(wireRow.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          web: 'develop',
        });
        expectCheckouts(
          MULTI,
          wireRow.uuid,
          'capture/wire-stack',
          stack,
          'develop',
        );
        await settleDetachedWork();
        expect(mockSetupStarts).toHaveLength(1);
        const replay = await wireCreate(
          {
            workspaceId: MULTI,
            branch: 'capture/wire-stack',
            baseBranch: 'develop',
          },
          'wire-stack',
        );
        expect(replay).toEqual(wire);
        expect(await readWorkspaceWorktrees(MULTI)).toHaveLength(2);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'shared members: workspace:create-worktree checks a shared repository out once, at its owner, and starts setup once',
      async () => {
        const branchName = 'capture/ipc-shared';
        const ipc = await invokeIpc(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: SHARED,
          existingWorktreeIds: [],
          branchName,
          baseBranch: 'develop',
        });
        expect(ipc).toMatchObject({ branchName, setupPhase: 'git-pending' });
        const worktreeId = idOf(ipc);
        await settleDetachedWork();
        const row = await rowOf(SHARED, worktreeId);
        expect(summary(row)).toEqual({
          uuid: worktreeId,
          branchName,
          setupPhase: 'git-ready',
          creation: { state: 'complete', phase: 'git-ready' },
        });
        const checkout = (repoId: string): string =>
          getWorkspaceWorktreeRepoDir(SHARED, worktreeId, repoId);
        expect(row.creation?.checkouts).toEqual([
          { repositoryPath: apiRepo, checkoutPath: checkout('api') },
          { repositoryPath: webRepo, checkoutPath: checkout('web') },
        ]);
        expect(row.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          'api-alias': 'develop',
          web: 'develop',
        });
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const)
          expect(checkoutsOn(repo, branchName)).toEqual([
            await realpath(checkout(repoId)),
          ]);
        await expect(lstat(checkout('api-alias'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(mockSetupStarts.map((start) => start.worktreeId)).toEqual([
          worktreeId,
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a root that needs repair: workspace:create-worktree answers the git-pending reservation and keeps it for repair, starting no setup',
      async () => {
        const ipc = await invokeIpc(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: SOURCED,
          existingWorktreeIds: [],
          branchName: 'capture/ipc-repair',
        });
        expect(ipc).toMatchObject({
          branchName: 'capture/ipc-repair',
          setupPhase: 'git-pending',
        });
        expect(ipc).not.toHaveProperty('needsRepair', true);
        const worktreeId = idOf(ipc);
        await settleDetachedWork();
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: worktreeId,
            branchName: 'capture/ipc-repair',
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
        expect(mockSetupStarts).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'the wire checks a shared repository out once, at its owner, and every member tracks its base',
      async () => {
        const wire = await wireCreate(
          {
            workspaceId: SHARED,
            branch: 'capture/wire-shared',
            baseBranch: 'develop',
          },
          'wire-shared',
        );
        expect(wire).toMatchObject({
          kind: 'core.worktree.create',
          status: 'completed',
          workspaceId: SHARED,
          branchName: 'capture/wire-shared',
          setupPhase: 'git-ready',
        });
        const [row] = await readWorkspaceWorktrees(SHARED);
        if (!row) throw new Error('Expected a row');
        expect(wire).toMatchObject({ worktreeId: row.uuid });
        const checkout = (repoId: string): string =>
          getWorkspaceWorktreeRepoDir(SHARED, row.uuid, repoId);
        expect(row.creation?.checkouts).toEqual([
          { repositoryPath: apiRepo, checkoutPath: checkout('api') },
          { repositoryPath: webRepo, checkoutPath: checkout('web') },
        ]);
        expect(row.trackedRepoBaseBranches).toEqual({
          api: 'develop',
          'api-alias': 'develop',
          web: 'develop',
        });
        for (const [repoId, repo] of [
          ['api', apiRepo],
          ['web', webRepo],
        ] as const) {
          expect(checkoutsOn(repo, 'capture/wire-shared')).toEqual([
            await realpath(checkout(repoId)),
          ]);
          expect(git(checkout(repoId), ['rev-parse', 'HEAD'])).toBe(
            git(repo, ['rev-parse', 'develop']),
          );
        }
        await expect(lstat(checkout('api-alias'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await settleDetachedWork();
        expect(mockSetupStarts).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'the wire answers a root that needs repair as a failed git-pending create',
      async () => {
        const wire = await wireCreate(
          { workspaceId: SOURCED, branch: 'capture/wire-repair' },
          'wire-repair',
        );
        expect(wire).toMatchObject({
          kind: 'core.worktree.create',
          status: 'failed',
          workspaceId: SOURCED,
          worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          branchName: 'capture/wire-repair',
          setupPhase: 'git-pending',
        });
        expect(mockSetupStarts).toEqual([]);
        const [row] = await readWorkspaceWorktrees(SOURCED);
        expect(wire).toMatchObject({ worktreeId: row?.uuid });
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: row?.uuid,
            branchName: 'capture/wire-repair',
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'IPC create refusals reach the window as readable copy, not a defect, and save no row (CAN-9854)',
      async () => {
        const held = idOf(
          await invokeIpcCreate({ projectId: SINGLE, branchName: 'cap/held' }),
        );
        await settleDetachedWork();
        const presented = async (
          request: Record<string, unknown>,
        ): Promise<{ appError: Record<string, unknown> }> => {
          const thrown = await invokeIpcCreate({
            projectId: SINGLE,
            ...request,
          }).then(
            () => {
              throw new Error('Expected the create to be refused');
            },
            (error: unknown) => error,
          );
          // The registered handler rejects as the window reads it.
          if (!(thrown instanceof IpcAppErrorRejection))
            throw new Error('Expected an IPC app error rejection');
          expect(thrown.cause).toBeInstanceOf(WorktreeCreationRefusedError);
          const wire: unknown = JSON.parse(thrown.message);
          if (!isRecord(wire) || !isRecord(wire.appError))
            throw new Error('Expected an app error on the rejection');
          return { appError: wire.appError };
        };
        // A new branch whose name is taken, and an existing branch another
        // worktree has checked out (CAN-9852's refusal).
        expect(await presented({ branchName: 'cap/held' })).toMatchObject({
          appError: {
            code: 'external.worktree_branch_name_taken',
            kind: 'external',
            copy: {
              title: 'This branch name is already taken.',
              description: 'Pick another name.',
            },
          },
        });
        const checkedOut = await presented({ existingBranch: 'cap/held' });
        expect(checkedOut).toMatchObject({
          appError: {
            code: 'external.worktree_branch_in_use',
            kind: 'external',
            copy: {
              title: 'Another worktree has this branch checked out.',
              description: 'Pick another branch, or remove that worktree.',
            },
          },
        });
        expect(await presented({ existingBranch: 'cap/gone' })).toMatchObject({
          appError: {
            code: 'external.worktree_branch_not_found',
            kind: 'external',
          },
        });
        expect(await presented({ branchName: 'cap/bad..name' })).toMatchObject({
          appError: {
            code: 'input.worktree_branch_name_invalid',
            kind: 'input',
          },
        });
        // The copy repeats neither the branch nor the checkout path the
        // refusal's own message names.
        expect(JSON.stringify(checkedOut.appError.copy)).not.toMatch(
          /cap\/held|\//,
        );
        expect(
          (await readWorkspaceWorktrees(SINGLE)).map((row) => row.uuid),
        ).toEqual([held]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe("App Advisor's worktree.create through the keyed host", () => {
    const selected: Array<[string, string]> = [];
    const advisorHost = (): ReturnType<typeof mainAdvisorWorktreeActionHost> =>
      mainAdvisorWorktreeActionHost({
        getMainWindow: () => null,
        selectWorktree: (projectId, worktreeId) => {
          selected.push([projectId, worktreeId]);
          return Promise.resolve();
        },
      });
    const call = (toolUseId: string): AdvisorWorktreeActionCall => ({
      requestId: `request-${toolUseId}`,
      keyFor: (step: string): string =>
        `app-advisor-action:chat:${toolUseId}:${step}`,
    });

    beforeEach(() => {
      selected.splice(0);
    });

    it(
      'one key creates one worktree; a repeat answers it again without a second create',
      async () => {
        const action = {
          type: 'worktree.create',
          workspaceId: SINGLE,
          baseBranch: 'develop',
        } as const;
        const first = await dispatchAdvisorWorktreeAction(
          action,
          advisorHost(),
          call('toolu_1'),
        );
        expect(first).toEqual({
          ok: true,
          requestId: 'request-toolu_1',
          result: {
            workspaceId: SINGLE,
            worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          },
        });
        await settleDetachedWork();
        const repeat = await dispatchAdvisorWorktreeAction(
          action,
          advisorHost(),
          call('toolu_1'),
        );
        expect(repeat).toEqual({ ...first, requestId: 'request-toolu_1' });
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(1);
        expect(mockSetupStarts).toHaveLength(1);
        const [row] = await readWorkspaceWorktrees(SINGLE);
        expect(first).toMatchObject({ result: { worktreeId: row?.uuid } });
        expect(row?.trackedBaseBranch).toBe('develop');
        // CAN-9531: without select the person's view stays where it was.
        expect(selected).toEqual([]);

        const other = await dispatchAdvisorWorktreeAction(
          action,
          advisorHost(),
          call('toolu_2'),
        );
        expect(other).toMatchObject({ ok: true });
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(2);
        expect(selected).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'CAN-9531: select: true selects the worktree on each answer, the replay included',
      async () => {
        const action = {
          type: 'worktree.create',
          workspaceId: SINGLE,
          baseBranch: 'develop',
          select: true,
        } as const;
        const first = await dispatchAdvisorWorktreeAction(
          action,
          advisorHost(),
          call('toolu_select'),
        );
        expect(first).toMatchObject({ ok: true });
        await settleDetachedWork();
        const repeat = await dispatchAdvisorWorktreeAction(
          action,
          advisorHost(),
          call('toolu_select'),
        );
        expect(repeat).toEqual(first);
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(1);
        expect(mockSetupStarts).toHaveLength(1);
        const [row] = await readWorkspaceWorktrees(SINGLE);
        expect(first).toMatchObject({ result: { worktreeId: row?.uuid } });
        expect(selected).toEqual([
          [SINGLE, row?.uuid],
          [SINGLE, row?.uuid],
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "CAN-8697: a custom Bot's worktree records the Bot from the chat's trusted project and gets its default monitor; the Orchestrator's and a forged creator get neither",
      async () => {
        const botId = 'bot_01m8tdffjbbnz65jchh8st2gth';
        const hostFor = (
          chatProjectId: string,
        ): ReturnType<typeof mainAdvisorWorktreeActionHost> =>
          mainAdvisorWorktreeActionHost({
            chatProjectId,
            getMainWindow: () => null,
            selectWorktree: () => Promise.resolve(),
          });
        const rowOf = async (outcome: {
          ok: boolean;
          result?: unknown;
        }): Promise<WorktreeData | undefined> => {
          const result = outcome.ok ? outcome.result : undefined;
          const worktreeId =
            typeof result === 'object' &&
            result !== null &&
            'worktreeId' in result
              ? result.worktreeId
              : undefined;
          return (await readWorkspaceWorktrees(SINGLE)).find(
            (row) => row.uuid === worktreeId,
          );
        };
        mockBotsEnabled = true;
        mockBotRecords.splice(0, mockBotRecords.length, {
          botId,
          deletedAt: null,
          primaryChatId: 'bot-primary-chat',
          primaryRevision: 1,
        });
        const daemonMonitors = createBotMonitorService({
          store: createBotMonitorStore({
            filePath: path.join(
              process.env.CANOPY_DATA_DIR ?? os.tmpdir(),
              'daemon',
              'bot-monitors.json',
            ),
            now: () => new Date(),
            isEnabled: () => mockBotsEnabled,
            log: () => undefined,
          }),
          isEnabled: () => mockBotsEnabled,
          readLivePrimary: (id) =>
            Promise.resolve(
              mockBotRecords.some((record) => record.botId === id)
                ? {
                    projectId: projectIdForBotId(botId),
                    worktreeId: 'primary',
                    chatId: 'bot-primary-chat',
                  }
                : null,
            ),
          sameProject: (left, right) => left === right,
          deliver: () => Promise.resolve(),
          schedule: (run, ms) => {
            const timer = setTimeout(run, ms);
            timer.unref?.();
            return { cancel: (): void => clearTimeout(timer) };
          },
          log: () => undefined,
        });
        mockBotMonitorDaemon = daemonMonitors;
        // A daemon earlier cases latched would refuse the monitor (there is
        // no in-process monitor writer); this case's daemon is healthy.
        const healthy = jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValue(false);
        try {
          const action = {
            type: 'worktree.create',
            workspaceId: SINGLE,
            select: false,
          } as const;
          const byBot = await dispatchAdvisorWorktreeAction(
            action,
            hostFor(projectIdForBotId(botId)),
            call('toolu_bot'),
          );
          expect(byBot).toEqual({
            ok: true,
            requestId: 'request-toolu_bot',
            result: {
              workspaceId: SINGLE,
              worktreeId: expect.stringMatching(
                WORKTREE_UUID_PATTERN,
              ) as unknown,
              monitoring: { state: 'started' },
            },
          });
          await settleDetachedWork();
          const botRow = await rowOf(byBot);
          expect(botRow).toBeDefined();
          expect(botRow?.createdBy).toEqual({ kind: 'bot', botId });
          // A lost reply's retry answers the same worktree and one monitor.
          const replay = await dispatchAdvisorWorktreeAction(
            action,
            hostFor(projectIdForBotId(botId)),
            call('toolu_bot'),
          );
          expect(replay).toEqual(byBot);
          expect(await daemonMonitors.list(botId)).toEqual([
            expect.objectContaining({
              botId,
              projectId: SINGLE,
              taskId: botRow?.uuid,
              startedBy: 'creation',
            }),
          ]);

          // The Orchestrator's worktree keeps today's answer and row.
          const byOrchestrator = await dispatchAdvisorWorktreeAction(
            action,
            hostFor(APP_ADVISOR_PROJECT_ID),
            call('toolu_orchestrator'),
          );
          expect(byOrchestrator).toEqual({
            ok: true,
            requestId: 'request-toolu_orchestrator',
            result: {
              workspaceId: SINGLE,
              worktreeId: expect.stringMatching(
                WORKTREE_UUID_PATTERN,
              ) as unknown,
            },
          });

          // A creator in the payload is not read: a chat outside a Bot
          // records none, whatever the action carries.
          const forged = {
            ...action,
            createdBy: { kind: 'bot', botId },
          } as const;
          const byForger = await dispatchAdvisorWorktreeAction(
            forged,
            hostFor(SINGLE),
            call('toolu_forged'),
          );
          expect(byForger).toEqual({
            ok: true,
            requestId: 'request-toolu_forged',
            result: {
              workspaceId: SINGLE,
              worktreeId: expect.stringMatching(
                WORKTREE_UUID_PATTERN,
              ) as unknown,
            },
          });
          await settleDetachedWork();
          for (const outcome of [byOrchestrator, byForger]) {
            const row = await rowOf(outcome);
            expect(row).toBeDefined();
            expect(row?.createdBy).toBeUndefined();
          }
          expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(3);
          expect(await daemonMonitors.list(botId)).toHaveLength(1);
        } finally {
          healthy.mockRestore();
          mockBotMonitorDaemon = null;
          daemonMonitors.dispose();
          mockBotsEnabled = false;
          mockBotRecords.splice(0);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "CAN-10290 S2a: a Bot's worktree.create at its limit is created and held, not refused; its row is on disk before the answer, and a replay writes no second row",
      async () => {
        const botId = 'bot_01m8tdffjbbnz65jchh8st2gtm';
        const host = mainAdvisorWorktreeActionHost({
          chatProjectId: projectIdForBotId(botId),
          getMainWindow: () => null,
          selectWorktree: () => Promise.resolve(),
        });
        const action = {
          type: 'worktree.create',
          workspaceId: SINGLE,
          select: false,
        } as const;
        // The Bot's first worktree starts and takes its one slot.
        const first = await dispatchAdvisorWorktreeAction(
          action,
          host,
          call('toolu_limit_1'),
        );
        expect(first).toMatchObject({ ok: true });
        expect(await readHeldStartRows(botId)).toEqual([]);
        // At its limit, the next one is created and held, not refused.
        const held = await dispatchAdvisorWorktreeAction(
          action,
          host,
          call('toolu_limit_2'),
        );
        expect(held).toMatchObject({
          ok: true,
          result: {
            workspaceId: SINGLE,
            worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          },
        });
        const heldId =
          held.ok && isRecord(held.result) ? held.result.worktreeId : undefined;
        await settleDetachedWork();
        // Its row, with no message yet, was durable before the answer.
        expect(await readHeldStartRows(botId)).toEqual([
          {
            v: 2,
            seq: expect.any(Number) as unknown,
            botId,
            heldAt: expect.any(Number) as unknown,
            projectId: SINGLE,
            taskId: heldId,
          },
        ]);
        const rows = await readWorkspaceWorktrees(SINGLE);
        expect(rows.find((row) => row.uuid === heldId)?.createdBy).toEqual({
          kind: 'bot',
          botId,
        });
        // A lost reply's retry answers the same worktree; nothing is decided
        // again and no second row is written.
        const replay = await dispatchAdvisorWorktreeAction(
          action,
          host,
          call('toolu_limit_2'),
        );
        expect(replay).toEqual(held);
        expect(await readWorkspaceWorktrees(SINGLE)).toHaveLength(rows.length);
        expect(await readHeldStartRows(botId)).toHaveLength(1);
        // R11: the Bot can't start the held worktree with a fix chat.
        if (typeof heldId !== 'string') throw new Error('Expected an id');
        await expect(
          host.launchFixChat('worktree.start_ci_check_fix', {
            projectId: SINGLE,
            worktreeId: heldId,
          }),
        ).rejects.toThrow(
          'This task is waiting for a free slot. Start this chat after the task starts.',
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a root that needs repair still answers success, with the git-pending worktree kept for repair',
      async () => {
        const outcome = await dispatchAdvisorWorktreeAction(
          { type: 'worktree.create', workspaceId: SOURCED },
          advisorHost(),
          call('toolu_repair'),
        );
        // The advisor creates deferred, so a root that needs repair is not
        // its answer: it answers the git-pending worktree it reserved.
        expect(outcome).toEqual({
          ok: true,
          requestId: 'request-toolu_repair',
          result: {
            workspaceId: SOURCED,
            worktreeId: expect.stringMatching(WORKTREE_UUID_PATTERN) as unknown,
          },
        });
        await settleDetachedWork();
        // Its deferred Git setup found the root needs repair and retained
        // the reservation for the repair flow.
        const [row] = await readWorkspaceWorktrees(SOURCED);
        expect(outcome).toMatchObject({ result: { worktreeId: row?.uuid } });
        expect((await readWorkspaceWorktrees(SOURCED)).map(summary)).toEqual([
          {
            uuid: row?.uuid,
            branchName: expect.stringMatching(/^[a-z-]+-\d+$/) as unknown,
            setupPhase: 'git-pending',
            creation: {
              state: 'recovery-required',
              phase: 'source-root-repair',
            },
          },
        ]);
        expect(mockSetupStarts).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });
});

/**
 * CAN-9221: worktree create's `git worktree add` (worker.git.worktree.add,
 * reached from worktree:create and workspace:create-worktree through
 * core.worktree.create) on the daemon route. Only create's own caller is
 * sent, once, on macOS and Linux, under main's runtime owner; every other
 * caller, platform and unserved daemon stays in process, and a quit never
 * sends an add that was not sent yet.
 */
describe('worktree create add on the daemon route (CAN-9221)', () => {
  const AUTHORITY = 'daemon-authority';
  const NOW = Date.parse('2026-12-05T00:00:00.000Z');
  const createCaller: CanopyCallerDescriptor = {
    principalId: 'core',
    clientInstanceId: 'desktop-core-git',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['worker.git.worktree.write'],
  };
  const params: WorkerGitWorktreeAddParams = {
    scope: { workspaceId: 'project', worktreeId: 'reserved' },
    branch: 'topic',
  };
  const moded: WorkerGitWorktreeAddParams = {
    ...params,
    revision: 2,
    startPoint: 'main',
  };

  interface Sent {
    readonly name: string;
    readonly params: unknown;
    readonly options: unknown;
  }

  function fakeClient(
    options: {
      readonly offered?: boolean;
      readonly revision?: number;
      readonly reply?: () => Promise<unknown>;
    } = {},
  ): { client: DaemonGitWriteClient; sent: Sent[]; close: () => void } {
    const sent: Sent[] = [];
    const controller = new AbortController();
    const client: DaemonGitWriteClient = {
      signal: controller.signal,
      manifest: {
        has: (_kind, name) =>
          (options.offered ?? true) && name === 'worker.git.worktree.add',
        schemaRevisions: new Map(
          options.revision === undefined
            ? []
            : [['worker.git.worktree.add', options.revision]],
        ),
      },
      instruction: jest
        .fn()
        .mockImplementation(
          (name: string, sentParams: unknown, sentOptions: unknown) => {
            sent.push({ name, params: sentParams, options: sentOptions });
            return (
              options.reply ?? (() => Promise.resolve({ branch: 'topic-2' }))
            )();
          },
        ),
    };
    return { client, sent, close: () => controller.abort() };
  }

  function harness(
    options: {
      readonly client?: DaemonGitWriteClient;
      readonly connect?: () => Promise<{ client: DaemonGitWriteClient }>;
      readonly platform?: 'darwin' | 'linux' | 'win32';
      readonly type?: WorkspaceType | null;
      readonly owner?: AbortController | null;
    } = {},
  ): {
    run: (
      caller: CanopyCallerDescriptor,
      sent?: WorkerGitWorktreeAddParams,
    ) => Promise<string>;
    direct: string[];
    owner: AbortController | null;
  } {
    const direct: string[] = [];
    const owner =
      options.owner === undefined ? new AbortController() : options.owner;
    const route = createDaemonGitWriteRoute({
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () => ({
        get: (): Promise<{ client: DaemonGitWriteClient }> =>
          options.connect?.() ??
          Promise.resolve({ client: options.client ?? fakeClient().client }),
      }),
      hostContext: () => Promise.resolve({ authorityId: AUTHORITY }),
      workspaceType: () =>
        options.type === undefined ? 'single-repo' : options.type,
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: options.platform ?? 'darwin',
      ...(owner && { lifecycleOwner: owner.signal }),
      now: () => NOW,
    });
    return {
      run: (caller, sent = params) =>
        route
          .runForLifecycle('worker.git.worktree.add', caller, sent, () => {
            direct.push(caller.clientInstanceId);
            return Promise.resolve({ branch: 'in-process' });
          })
          .then(({ branch }) => branch),
      direct,
      owner,
    };
  }

  it('selects worktree create add on macOS, Linux and Windows, whose fetch may show a Git Credential Manager sign-in (CAN-9905)', () => {
    expect(
      Object.fromEntries(
        Object.entries(DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION).map(
          ([platform, selected]) => [platform, [...selected]],
        ),
      ),
    ).toEqual({
      darwin: ['worker.git.worktree.add'],
      linux: ['worker.git.worktree.add'],
      win32: ['worker.git.worktree.add'],
    });
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    "sends create's add once on %s through main's connection, with a deadline and the write environment, and never in process",
    async (platform) => {
      const { client, sent } = fakeClient({ revision: 2 });
      const { run, direct } = harness({ client, platform });
      await expect(run(createCaller)).resolves.toBe('topic-2');
      await expect(run(createCaller, moded)).resolves.toBe('topic-2');
      expect(direct).toEqual([]);
      expect(sent).toMatchObject([
        {
          name: 'worker.git.worktree.add',
          params: {
            ...params,
            scope: { ...params.scope, authorityId: AUTHORITY },
          },
          options: {
            metadata: {
              deadlineAt: new Date(
                NOW + DAEMON_GIT_LIFECYCLE_DEADLINE_MS,
              ).toISOString(),
            },
            execution: daemonGitRequestExecution('repository-write'),
          },
        },
        expect.objectContaining({
          params: {
            ...moded,
            scope: { ...moded.scope, authorityId: AUTHORITY },
          },
        }),
      ]);
    },
  );

  it("keeps every caller but create's own in process: a window, a bridge, and core callers of another instance or authority", async () => {
    const sender = new FakeSender(7);
    const callers: CanopyCallerDescriptor[] = [
      localCaller(sender),
      bridgeCaller(sender, 'controller-device'),
      { ...createCaller, clientInstanceId: 'source-change' },
      { ...createCaller, authorityId: 'another-authority' },
      { ...createCaller, principalId: 'local-desktop-user' },
    ];
    const { client, sent } = fakeClient();
    const { run, direct } = harness({ client });
    for (const caller of callers) {
      expect(isWorktreeCreateGitCaller(caller)).toBe(false);
      await expect(run(caller)).resolves.toBe('in-process');
    }
    expect(isWorktreeCreateGitCaller(createCaller)).toBe(true);
    expect(sent).toEqual([]);
    expect(direct).toHaveLength(callers.length);
  });

  it('keeps a Cowork or unknown workspace, a scope with no worktree and a runtime without an owner in process', async () => {
    const { client, sent } = fakeClient();
    for (const options of [
      { type: 'cowork' as const },
      { type: null },
      { owner: null },
    ]) {
      const { run, direct } = harness({ client, ...options });
      await expect(run(createCaller)).resolves.toBe('in-process');
      expect(direct).toEqual(['desktop-core-git']);
    }
    const { run, direct } = harness({ client });
    await expect(
      // A scope with no worktree, which only an untyped caller could send.
      run(createCaller, {
        ...params,
        scope: { workspaceId: 'project' },
      } as unknown as WorkerGitWorktreeAddParams),
    ).resolves.toBe('in-process');
    expect(direct).toEqual(['desktop-core-git']);
    expect(sent).toEqual([]);
  });

  it('keeps the add in process when the daemon does not offer it, does not advertise its revision, or cannot be reached before dispatch', async () => {
    const unoffered = fakeClient({ offered: false });
    const unrevised = fakeClient({ revision: 1 });
    // A daemon serving revision 2 cannot check the expected checkout name.
    const older = fakeClient({ revision: 2 });
    const runs = [
      harness({ client: unoffered.client }).run(createCaller),
      harness({ client: unrevised.client }).run(createCaller, moded),
      harness({ client: older.client }).run(createCaller, {
        ...moded,
        revision: 3,
        expectedCheckoutName: 'reserved',
      }),
      harness({
        connect: () => {
          const down = new Error('no daemon');
          markUnreachable(down, 'connection_lost');
          return Promise.reject(down);
        },
      }).run(createCaller),
    ];
    await expect(Promise.all(runs)).resolves.toEqual([
      'in-process',
      'in-process',
      'in-process',
      'in-process',
    ]);
    expect([...unoffered.sent, ...unrevised.sent, ...older.sent]).toEqual([]);
  });

  it("passes create's revision 5 add and its commit through a daemon that serves it, and sends a daemon that doesn't the lowest revision the add's fields need, still on the daemon (CAN-10710)", async () => {
    const commit = 'e'.repeat(40);
    const current = fakeClient({
      revision: 5,
      reply: () => Promise.resolve({ branch: 'topic', created: true, commit }),
    });
    const named = {
      ...moded,
      revision: 5 as const,
      expectedCheckoutName: 'reserved',
    };
    const route = (
      client: DaemonGitWriteClient,
      sent: WorkerGitWorktreeAddParams,
    ): Promise<WorkerGitWorktreeAddResult> =>
      createDaemonGitWriteRoute({
        lifetime: createElectronDaemonCallerLifetime(),
        connections: () => ({
          get: (): Promise<{ client: DaemonGitWriteClient }> =>
            Promise.resolve({ client }),
        }),
        hostContext: () => Promise.resolve({ authorityId: AUTHORITY }),
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId, worktreeId) => ({
          projectId,
          worktreeId,
        }),
        platform: 'darwin',
        lifecycleOwner: new AbortController().signal,
        now: () => NOW,
      }).runForLifecycle('worker.git.worktree.add', createCaller, sent, () =>
        Promise.reject(new Error('the add must not run in process')),
      );
    await expect(route(current.client, named)).resolves.toEqual({
      branch: 'topic',
      created: true,
      commit,
    });
    expect(current.sent.map(({ params }) => params)).toEqual([
      { ...named, scope: { ...named.scope, authorityId: AUTHORITY } },
    ]);

    // An older daemon: the expected name needs 3, a mode 2, a bare add none.
    const third = fakeClient({ revision: 3 });
    const fourth = fakeClient({ revision: 4 });
    const second = fakeClient({ revision: 2 });
    const first = fakeClient({ revision: 1 });
    const bare = { ...params, revision: 5 as const };
    await expect(
      Promise.all([
        route(third.client, named),
        route(fourth.client, named),
        route(second.client, { ...moded, revision: 5 }),
        route(first.client, bare),
      ]),
    ).resolves.toEqual([
      { branch: 'topic-2' },
      { branch: 'topic-2' },
      { branch: 'topic-2' },
      { branch: 'topic-2' },
    ]);
    const scoped = (sent: WorkerGitWorktreeAddParams): unknown => ({
      ...sent,
      scope: { ...sent.scope, authorityId: AUTHORITY },
    });
    expect(
      [third, fourth, second, first].map(({ sent }) => sent[0]?.params),
    ).toEqual([
      scoped({ ...named, revision: 3 }),
      scoped({ ...named, revision: 3 }),
      scoped(moded),
      scoped(params),
    ]);
  });

  it('never sends an add once the app is quitting, and refuses one in flight as "may have completed" without a second send', async () => {
    const quit = harness();
    quit.owner?.abort();
    await expect(quit.run(createCaller)).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(quit.direct).toEqual([]);

    let abort = (): void => undefined;
    const inFlight = fakeClient({
      reply: () => {
        abort();
        return Promise.reject(new Error('connection closed'));
      },
    });
    const sending = harness({ client: inFlight.client });
    abort = (): void => sending.owner?.abort();
    await expect(sending.run(createCaller)).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(inFlight.sent).toHaveLength(1);
    expect(sending.direct).toEqual([]);
  });

  it('refuses a lost reply as "may have completed" and passes the daemon\'s own refusal through, never retrying in process', async () => {
    const lost = fakeClient({
      reply: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'lost',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
    });
    const refused = fakeClient({
      reply: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            message: 'held',
            details: { fence: 'held' },
            retry: { kind: 'never' },
          }),
        ),
    });
    const a = harness({ client: lost.client });
    const b = harness({ client: refused.client });
    await expect(a.run(createCaller)).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    await expect(b.run(createCaller)).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', details: { fence: 'held' } },
    });
    expect([...a.direct, ...b.direct]).toEqual([]);
  });

  it('runs create in process until composition installs the route, and stops when it is uninstalled', async () => {
    const direct = (): Promise<WorkerGitWorktreeAddResult> =>
      Promise.resolve({ branch: 'in-process' });
    await expect(
      routeWorktreeCreateAdd(createCaller, params, direct),
    ).resolves.toEqual({ branch: 'in-process' });
    const uninstall = installWorktreeCreateAddRoute(() =>
      Promise.resolve({ branch: 'routed' }),
    );
    try {
      await expect(
        routeWorktreeCreateAdd(createCaller, params, direct),
      ).resolves.toEqual({ branch: 'routed' });
    } finally {
      uninstall();
    }
    await expect(
      routeWorktreeCreateAdd(createCaller, params, direct),
    ).resolves.toEqual({ branch: 'in-process' });
  });

  describe("create's choice between the daemon and in process", () => {
    type WorkspaceConfig = Awaited<
      ReturnType<typeof workspacePersistence.readWorkspaceConfig>
    >;
    type LocalDispatcher = ReturnType<
      typeof localGitMutations.activeLocalGitMutationDispatcher
    >;
    const scope = { workspaceId: 'project', worktreeId: 'reserved' };
    const worktreePath = (): string =>
      path.join(getWorkspaceWorktreesRootDir('project'), 'projected-name');
    const inProcess = jest.fn(
      (_name: string, params: { readonly branch: string }) =>
        Promise.resolve({ branch: `in-process-${params.branch}` }),
    );
    const spies: jest.SpyInstance[] = [];
    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
      inProcess.mockClear();
    });

    /**
     * The workspace's records: its member ids, a read that throws, or a
     * manifest read as `absent` or `unreadable`, which both readers normalize
     * to a config with no members instead of throwing.
     */
    function recorded(
      members: readonly string[] | 'throws' | 'absent' | 'unreadable',
    ): void {
      const authority =
        members === 'absent' || members === 'unreadable' ? members : 'ok';
      const config = {
        type:
          typeof members === 'string' || members.length === 0
            ? 'single-repo'
            : 'multi-repo',
        repoPath: '/repositories/project',
        repos:
          typeof members === 'string'
            ? []
            : members.map((id) => ({
                id,
                name: id,
                repoPath: `/repositories/${id}`,
              })),
      } as unknown as WorkspaceConfig;
      const read = <T>(value: T): Promise<T> =>
        members === 'throws'
          ? Promise.reject(new Error('The workspace config is unreadable.'))
          : Promise.resolve(value);
      spies.push(
        jest
          .spyOn(workspacePersistence, 'readWorkspaceConfig')
          .mockImplementation(() => read(config)),
        jest
          .spyOn(workspacePersistence, 'readWorkspaceConfigDetailed')
          .mockImplementation(() =>
            read({
              config,
              authority,
              ownerMalformed: false,
              memoryMalformed: false,
            }),
          ),
        jest
          .spyOn(localGitMutations, 'activeLocalGitMutationDispatcher')
          .mockReturnValue({
            instruction: inProcess,
          } as unknown as LocalDispatcher),
      );
    }

    async function create(
      addScope: WorkerGitWorktreeAddParams['scope'],
      options: {
        readonly worktreePath?: string;
        readonly mode?: { kind: 'startPoint'; startPoint: string };
        readonly reply?: () => Promise<string>;
      } = {},
    ): Promise<{ result: unknown; sent: WorkerGitWorktreeAddParams[] }> {
      const sent: WorkerGitWorktreeAddParams[] = [];
      const uninstall = installWorktreeCreateAddRoute(
        (_caller, params): Promise<WorkerGitWorktreeAddResult> => {
          sent.push(params);
          return (options.reply ?? (() => Promise.resolve('routed')))().then(
            (branch) => ({ branch }),
          );
        },
      );
      try {
        const result = await addCreatedWorktree(
          {
            scope: addScope,
            repoPath: '/repositories/project',
            worktreePath: options.worktreePath ?? worktreePath(),
          },
          'topic',
          options.mode ? { mode: options.mode } : {},
        ).then(
          ({ branch }) => branch as unknown,
          (error: unknown) => error,
        );
        return { result, sent };
      } finally {
        uninstall();
      }
    }

    it("sends the checkout name of create's projected folder as an expected name at revision 5 (CAN-10710: the add answers its commit), and none for a folder outside the worktrees root", async () => {
      recorded([]);
      const named = await create(scope, {
        mode: { kind: 'startPoint', startPoint: 'main' },
      });
      const outside = await create(scope, {
        worktreePath: '/elsewhere/projected-name',
      });
      expect([named.result, outside.result]).toEqual(['routed', 'routed']);
      expect([...named.sent, ...outside.sent]).toEqual([
        {
          scope,
          branch: 'topic',
          revision: 5,
          startPoint: 'main',
          expectedCheckoutName: 'projected-name',
        },
        { scope, branch: 'topic', revision: 5 },
      ]);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a member add whose member id is a legacy one',
        ['legacy_repo'],
        { ...scope, repoId: 'legacy_repo' },
      ],
      [
        'a root add in a workspace with an unrelated legacy member',
        ['web', 'legacy_repo'],
        scope,
      ],
      ['an add whose workspace config read throws', 'throws', scope],
      ['an add whose workspace manifest is absent', 'absent', scope],
      [
        'an add whose workspace manifest is unreadable, which reads as no members',
        'unreadable',
        scope,
      ],
    ] as const)(
      'keeps %s in process, as develop does, without reaching the route',
      async (_case, members, addScope) => {
        recorded(members);
        const { result, sent } = await create(addScope);
        expect(sent).toEqual([]);
        expect(result).toBe('in-process-topic');
        expect(inProcess).toHaveBeenCalledTimes(1);
        expect(inProcess.mock.calls[0]?.[1]).toEqual({
          scope: addScope,
          branch: 'topic',
          revision: 5,
        });
      },
    );

    it('still routes a multi-repository workspace whose member ids all pass the daemon rule, with the same params', async () => {
      recorded(['web', 'api']);
      const addScope = { ...scope, repoId: 'api' };
      const { result, sent } = await create(addScope);
      expect(result).toBe('routed');
      expect(sent).toEqual([
        {
          scope: addScope,
          branch: 'topic',
          revision: 5,
          expectedCheckoutName: 'projected-name',
        },
      ]);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it("surfaces the daemon's typed refusal when the records change after the check, and never retries in process", async () => {
      recorded(['web']);
      const refusal = new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'worker.git.worktree.scopeUnsupported',
        message: 'The workspace records do not resolve this scope.',
        retry: { kind: 'never' },
      });
      const { result, sent } = await create(scope, {
        reply: () => Promise.reject(refusal),
      });
      expect(sent).toHaveLength(1);
      expect(result).toBe(refusal);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it("keeps an add that runs inside archive restore's Git attribute-source scope in process, without reaching the route", async () => {
      recorded(['web']);
      const { result, sent } = await runWithGitAttributeSources(
        new Map([['/repositories/project', 'refs/heads/main']]),
        () => create(scope),
      );
      expect(sent).toEqual([]);
      expect(result).toBe('in-process-topic');
      expect(inProcess).toHaveBeenCalledTimes(1);
    });
  });

  describe("archive restore's attribute-source scope through the real create chain", () => {
    let root: string;
    let single: string;
    let api: string;
    let web: string;
    let originalDataDir: string | undefined;
    let uninstallRowSource: () => void;
    let closeStore: (() => Promise<void>) | undefined;
    let runtime: DesktopCanopyDispatcher;
    let sent: WorkerGitWorktreeAddParams[];
    let uninstallRoute: () => void;

    beforeAll(() => {
      uninstallRowSource = installDesktopWorktreeRowSource();
    });
    afterAll(() => uninstallRowSource());

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'canopy-create-scope-'));
      const repos = path.join(root, 'repos');
      await mkdir(repos, { recursive: true });
      single = createRepository(repos, 'app');
      api = createRepository(repos, 'api');
      web = createRepository(repos, 'web');
      originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = await mkdtemp(path.join(root, 'data-'));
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
        repoPath: single,
      });
      await writeJson(getWorkspaceConfigPath(MULTI), {
        version: 1,
        type: 'multi-repo',
        repos: [
          { id: 'api', name: 'api', repoPath: api },
          { id: 'web', name: 'web', repoPath: web },
        ],
      });
      closeStore = await installRoutedW5GoldenStore({
        onStore: () => undefined,
      });
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      sent = [];
      uninstallRoute = installWorktreeCreateAddRoute(
        (_caller, params): Promise<WorkerGitWorktreeAddResult> => {
          sent.push(params);
          return Promise.resolve({ branch: params.branch });
        },
      );
    }, TEST_TIMEOUT_MS);

    afterEach(async () => {
      uninstallRoute();
      await settleDetachedWork();
      await runtime.shutdown();
      await closeStore?.();
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      await rm(root, { recursive: true, force: true });
    }, TEST_TIMEOUT_MS);

    const scopeOf = (...repos: string[]): ReadonlyMap<string, string> =>
      new Map(
        repos.map((repo) => [repo, git(repo, ['rev-parse', 'HEAD^{tree}'])]),
      );
    const restoreOptions = {
      allowBaseBranchNetwork: false,
      startPostCreateSetup: false,
      seedPanelLayoutMode: false,
      getWindow: () => null,
      deferGitSetup: false,
    } as const;

    it(
      "keeps a single-repository create's add in process inside the scope, so Git runs it under the scope",
      async () => {
        const outcome = await runWithGitAttributeSources(scopeOf(single), () =>
          createSingleRepoWorktree({
            workspaceId: SINGLE,
            branchName: 'restore/scoped',
            ...restoreOptions,
          }),
        ).catch((error: unknown) => error);
        expect(sent).toEqual([]);
        expect(outcome).not.toBeInstanceOf(Error);
        expect(checkoutsOn(single, 'restore/scoped')).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "keeps every repository's add of a multi-repository create in process inside the scope",
      async () => {
        const outcome = await runWithGitAttributeSources(
          scopeOf(api, web),
          () =>
            createMultiRepoWorktree({
              workspaceId: MULTI,
              branchName: 'restore/scoped',
              ...restoreOptions,
            }),
        ).catch((error: unknown) => error);
        expect(sent).toEqual([]);
        expect(outcome).not.toBeInstanceOf(Error);
        expect(checkoutsOn(api, 'restore/scoped')).toHaveLength(1);
        expect(checkoutsOn(web, 'restore/scoped')).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );
  });
});

describe('daemon Git write route: commit and branch delete (CAN-4731)', () => {
  const AUTHORITY = 'daemon-authority';
  const HEAD_SHA = '1'.repeat(40);
  const NEW_SHA = '2'.repeat(40);

  interface Sent {
    readonly name: string;
    readonly params: unknown;
    readonly options: unknown;
  }

  function makeFakeClient(
    options: {
      readonly offered?: readonly string[];
      readonly revisions?: ReadonlyMap<string, number>;
      readonly reply?: (
        name: string,
        params: unknown,
        callOptions: unknown,
      ) => Promise<unknown>;
    } = {},
  ): { client: DaemonGitWriteClient; sent: Sent[]; close: () => void } {
    const sent: Sent[] = [];
    const controller = new AbortController();
    const offered = new Set(
      options.offered ?? ['worker.git.commit', 'worker.git.branch.delete'],
    );
    const revisions =
      options.revisions ??
      new Map([['worker.git.commit', WORKER_GIT_COMMIT_SCHEMA_REVISION]]);
    const client: DaemonGitWriteClient = {
      signal: controller.signal,
      manifest: {
        has: (_kind, name) => offered.has(name),
        schemaRevisions: revisions,
      },
      instruction: jest
        .fn()
        .mockImplementation(
          (name: string, sentParams: unknown, sentOptions: unknown) => {
            sent.push({ name, params: sentParams, options: sentOptions });
            if (options.reply)
              return options.reply(name, sentParams, sentOptions);
            if (name === 'worker.git.commit')
              return Promise.resolve({
                operationId: 'op-commit',
                kind: 'worker.git.commit',
                status: 'completed',
                headSha: NEW_SHA,
              });
            return Promise.resolve({ branch: 'feature' });
          },
        ),
    };
    return { client, sent, close: () => controller.abort() };
  }

  function makeDirect(): {
    direct: DesktopGitWriteDispatcher;
    calls: Sent[];
  } {
    const calls: Sent[] = [];
    const direct = {
      instruction: jest
        .fn()
        .mockImplementation(
          (name: string, params: unknown, options: unknown) => {
            calls.push({ name, params, options });
            if (name === 'worker.git.commit')
              return Promise.resolve({
                operationId: 'direct-commit',
                kind: 'worker.git.commit',
                status: 'completed',
                headSha: '3'.repeat(40),
              });
            return Promise.resolve({ branch: 'direct-branch' });
          },
        ),
    } as unknown as DesktopGitWriteDispatcher;
    return { direct, calls };
  }

  function makeDispatcher(
    options: {
      readonly client?: DaemonGitWriteClient;
      readonly connect?: () => Promise<{ client: DaemonGitWriteClient }>;
      readonly platform?: 'darwin' | 'linux' | 'win32';
      readonly type?: WorkspaceType | null;
      readonly sender?: FakeSender | null;
      readonly track?: (pending: Promise<unknown>) => void;
    } = {},
  ): {
    dispatcher: RoutedGitWriteDispatcher;
    sender: FakeSender;
    directCalls: Sent[];
  } {
    const sender = options.sender ?? new FakeSender(42);
    const { direct, calls: directCalls } = makeDirect();
    const route = createDaemonGitWriteRoute({
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () => ({
        get: (): Promise<{ client: DaemonGitWriteClient }> =>
          options.connect?.() ??
          Promise.resolve({
            client: options.client ?? makeFakeClient().client,
          }),
      }),
      hostContext: () => Promise.resolve({ authorityId: AUTHORITY }),
      workspaceType: () =>
        options.type === undefined ? 'single-repo' : options.type,
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: options.platform ?? 'darwin',
      track: options.track,
    });
    const dispatcher = new RoutedGitWriteDispatcher(
      route,
      direct,
      options.sender === null ? undefined : { sender },
    );
    return { dispatcher, sender, directCalls };
  }

  it('selects all 9 git_mutations writes (including commit and branch delete) on macOS and Linux', () => {
    const expected = [
      'worker.git.checkout',
      'worker.git.branch.rename',
      'worker.git.branch.delete',
      'worker.git.fetch',
      'worker.git.pull',
      'worker.git.commit',
      'worker.git.push',
      'worker.git.merge',
      'worker.git.branch.create',
    ].sort();
    expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.darwin].sort()).toEqual(
      expected,
    );
    expect([...DAEMON_GIT_WRITE_PRODUCTION_SELECTION.linux].sort()).toEqual(
      expected,
    );
  });

  // T1w (CAN-9905): Windows routes every Git write. The remote and
  // content-writing ones (a Git LFS smudge may download) may need a Git
  // Credential Manager sign-in, which their write environment asks for.
  it('T1w: Windows selects every Git write that macOS and Linux select', () => {
    for (const selection of [
      DAEMON_GIT_WRITE_PRODUCTION_SELECTION,
      DAEMON_GIT_CHECKOUT_WRITE_PRODUCTION_SELECTION,
      DAEMON_GIT_LIFECYCLE_PRODUCTION_SELECTION,
    ] as const) {
      expect([...selection.win32].sort()).toEqual([...selection.darwin].sort());
      expect([...selection.win32].sort()).toEqual([...selection.linux].sort());
    }
  });

  it('T1w-env: a Windows write asks for a Git Credential Manager sign-in unless the user turned its prompts off; reads and POSIX never do', () => {
    const switches = (
      family: 'repository-read' | 'repository-write',
      platform: 'darwin' | 'linux' | 'win32',
    ): Record<string, string> => {
      const { childEnvironment = {} } = daemonGitRequestExecution(
        family,
        platform,
      );
      return Object.fromEntries(
        Object.entries(childEnvironment).filter(([key]) =>
          ['GCM_INTERACTIVE', 'GIT_TERMINAL_PROMPT'].includes(
            key.toUpperCase(),
          ),
        ),
      );
    };
    const saved = process.env.GCM_INTERACTIVE;
    try {
      delete process.env.GCM_INTERACTIVE;
      expect(switches('repository-write', 'win32')).toEqual({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'auto',
      });
      for (const [family, platform] of [
        ['repository-read', 'win32'],
        ['repository-write', 'linux'],
        ['repository-write', 'darwin'],
      ] as const)
        expect(switches(family, platform)).toEqual({
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        });
      for (const off of ['never', 'false', '0', 'No']) {
        process.env.GCM_INTERACTIVE = off;
        expect(switches('repository-write', 'win32')).toEqual({
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        });
      }
      process.env.GCM_INTERACTIVE = 'always';
      expect(switches('repository-write', 'win32')).toEqual({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'auto',
      });
    } finally {
      if (saved === undefined) delete process.env.GCM_INTERACTIVE;
      else process.env.GCM_INTERACTIVE = saved;
    }
  });

  it("T1w-remote: sends a window's fetch, pull, push, checkout and branch rename to the daemon on Windows", async () => {
    const scope = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
    const fake = makeFakeClient({
      offered: [
        'worker.git.fetch',
        'worker.git.pull',
        'worker.git.push',
        'worker.git.checkout',
        'worker.git.branch.rename',
      ],
    });
    const { dispatcher, sender, directCalls } = makeDispatcher({
      client: fake.client,
      platform: 'win32',
    });
    const caller = localCaller(sender);
    const keyed = { caller, metadata: { idempotencyKey: 'win32-remote-key' } };
    await dispatcher.instruction(
      'worker.git.fetch',
      { scope, prune: false },
      { caller },
    );
    await dispatcher.instruction(
      'worker.git.pull',
      { scope, branch: 'main', strategy: 'fast-forward' },
      { caller },
    );
    await dispatcher.instruction(
      'worker.git.push',
      {
        scope,
        remote: 'origin',
        branch: 'main',
        expectedLocalHeadSha: HEAD_SHA,
        setUpstream: true,
      },
      keyed,
    );
    await dispatcher.instruction(
      'worker.git.checkout',
      { scope, branch: 'main' },
      { caller },
    );
    await dispatcher.instruction(
      'worker.git.branch.rename',
      { scope, name: 'renamed' },
      { caller },
    );
    expect(fake.sent.map((sent) => sent.name)).toEqual([
      'worker.git.fetch',
      'worker.git.pull',
      'worker.git.push',
      'worker.git.checkout',
      'worker.git.branch.rename',
    ]);
    expect(directCalls).toEqual([]);
  });

  it('keeps non-window callers (bridge and mismatched sender) in process for every selected git_mutations operation', async () => {
    const scope = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
    const repoScope = { workspaceId: 'ws-1' };
    const otherSender = new FakeSender(999);
    const nonWindowCallers = (sender: FakeSender): CanopyCallerDescriptor[] => [
      bridgeCaller(sender, 'controller-1'),
      localCaller(otherSender),
    ];

    for (const makeCaller of [
      (s: FakeSender): CanopyCallerDescriptor => nonWindowCallers(s)[0],
      (s: FakeSender): CanopyCallerDescriptor => nonWindowCallers(s)[1],
    ]) {
      const fake = makeFakeClient();
      const { dispatcher, sender, directCalls } = makeDispatcher({
        client: fake.client,
        platform: 'darwin',
      });
      const caller = makeCaller(sender);
      const keyed = { caller, metadata: { idempotencyKey: 'non-window-key' } };

      await dispatcher.instruction(
        'worker.git.checkout',
        { scope, branch: 'main' },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.branch.rename',
        { scope, name: 'renamed' },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.branch.delete',
        { scope: repoScope, branch: 'old', deletion: { kind: 'merged' } },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.fetch',
        { scope, prune: false },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.pull',
        { scope, branch: 'main', strategy: 'fast-forward' },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.commit',
        { scope, message: 'msg', expectedHeadSha: HEAD_SHA },
        keyed,
      );
      await dispatcher.instruction(
        'worker.git.push',
        {
          scope,
          remote: 'origin',
          branch: 'main',
          expectedLocalHeadSha: HEAD_SHA,
          setUpstream: true,
        },
        keyed,
      );
      await dispatcher.instruction(
        'worker.git.merge',
        { scope, sourceBranch: 'feat', baseBranch: 'main' },
        { caller },
      );
      await dispatcher.instruction(
        'worker.git.branch.create',
        {
          scope,
          name: 'feat-new',
          startPoint: { branch: 'main', remote: false },
        },
        { caller },
      );

      expect(fake.sent).toEqual([]);
      expect(directCalls.map((c) => c.name)).toEqual([
        'worker.git.checkout',
        'worker.git.branch.rename',
        'worker.git.branch.delete',
        'worker.git.fetch',
        'worker.git.pull',
        'worker.git.commit',
        'worker.git.push',
        'worker.git.merge',
        'worker.git.branch.create',
      ]);
    }
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes worker.git.commit at revision 2 on %s for github:commit-and-push through commitForLegacyIpc with phases and returns headSha',
    async (platform) => {
      const { client, sent } = makeFakeClient();
      const { dispatcher, sender, directCalls } = makeDispatcher({
        client,
        platform,
      });
      const events: string[] = [];
      const phases: GitCommitPhases = {
        stage: async (run) => {
          events.push('stage:before');
          await run();
          events.push('stage:after');
        },
        commit: async (run) => {
          events.push('commit:before');
          const hash = await run();
          events.push(`commit:after:${hash}`);
          return hash;
        },
      };
      const hash = await commitForLegacyIpc(
        dispatcher,
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          message: 'feat: routed commit',
          expectedHeadSha: HEAD_SHA,
        },
        {
          caller: localCaller(sender),
          metadata: { idempotencyKey: 'commit-key-1' },
        },
        phases,
      );
      expect(hash).toBe(NEW_SHA);
      expect(directCalls).toEqual([]);
      expect(events).toEqual([
        'stage:before',
        'stage:after',
        'commit:before',
        `commit:after:${NEW_SHA}`,
      ]);
      expect(sent).toMatchObject([
        {
          name: 'worker.git.commit',
          params: {
            scope: {
              workspaceId: 'ws-1',
              worktreeId: 'wt-1',
              authorityId: AUTHORITY,
            },
            message: 'feat: routed commit',
            expectedHeadSha: HEAD_SHA,
            revision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
          },
          options: {
            metadata: { idempotencyKey: 'commit-key-1' },
            execution: daemonGitRequestExecution('repository-write'),
          },
        },
      ]);
    },
  );

  it('keeps worker.git.commit in process without revision 2, on cowork/unoffered/unreachable, or for non-window callers', async () => {
    const noRev2 = makeFakeClient({
      revisions: new Map([['worker.git.commit', 1]]),
    });
    const unoffered = makeFakeClient({ offered: [] });
    const valid = makeFakeClient();
    const sender = new FakeSender(50);
    const params = {
      scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
      message: 'msg',
      expectedHeadSha: HEAD_SHA,
    };
    const cases: Array<{
      dispatcher: RoutedGitWriteDispatcher;
      directCalls: Sent[];
      caller: CanopyCallerDescriptor;
    }> = [
      {
        ...makeDispatcher({ client: noRev2.client, sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: unoffered.client, sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, type: 'cowork', sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, sender: null }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, sender }),
        caller: bridgeCaller(sender, 'remote-1'),
      },
      {
        ...makeDispatcher({
          sender,
          connect: () => {
            const down = new Error('unreachable');
            markUnreachable(down, 'connection_lost');
            return Promise.reject(down);
          },
        }),
        caller: localCaller(sender),
      },
    ];
    for (const c of cases) {
      await expect(
        c.dispatcher.instruction('worker.git.commit', params, {
          caller: c.caller,
          metadata: { idempotencyKey: randomUUID() },
        }),
      ).resolves.toMatchObject({ operationId: 'direct-commit' });
      expect(c.directCalls).toHaveLength(1);
    }
    expect([...valid.sent, ...noRev2.sent, ...unoffered.sent]).toEqual([]);
  });

  it('aborts commit in phases.stage before sending, delivers daemon failures to phases.commit, and refuses lost replies as mayHaveCompleted', async () => {
    // 1. Pre-dispatch cancellation stops before sending anything to daemon and tracks nothing.
    const untouched = makeFakeClient();
    const trackedOnCancel: Promise<unknown>[] = [];
    const a = makeDispatcher({
      client: untouched.client,
      track: (pending) => {
        trackedOnCancel.push(pending);
      },
    });
    const cancelError = new Error('cancelled before dispatch');
    const commitHook = jest.fn();
    await expect(
      commitForLegacyIpc(
        a.dispatcher,
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          message: 'cancel me',
          expectedHeadSha: HEAD_SHA,
        },
        {
          caller: localCaller(a.sender),
          metadata: { idempotencyKey: 'cancel-key' },
        },
        {
          stage: () => Promise.reject(cancelError),
          commit: commitHook,
        },
      ),
    ).rejects.toBe(cancelError);
    expect(untouched.sent).toEqual([]);
    expect(trackedOnCancel).toEqual([]);
    expect(commitHook).not.toHaveBeenCalled();

    // 2. Daemon failure with details.commitOutput unwraps to RoutedGitCommitError
    //    in phases.commit so the pre-commit failure hook and UI error keep hook text;
    //    a failure without commitOutput still reaches phases.commit as CanopyOperationError.
    const hookFailureWithOutput = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: {
              gitFailure: 'hookRejected',
              exitCode: 1,
              commitOutput: 'eslint: src/foo.ts:9 unused variable',
            },
            retry: { kind: 'never' },
          }),
        ),
    });
    const trackedDuringHook: Promise<unknown>[] = [];
    let notifyHookEntered: (() => void) | undefined;
    const hookEntered = new Promise<void>((resolve) => {
      notifyHookEntered = resolve;
    });
    let releaseHook: (() => void) | undefined;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const bOut = makeDispatcher({
      client: hookFailureWithOutput.client,
      track: (pending) => {
        trackedDuringHook.push(pending);
      },
    });
    const seenOutputErrors: unknown[] = [];
    const failingCommit = commitForLegacyIpc(
      bOut.dispatcher,
      {
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        message: 'hook fails with output',
        expectedHeadSha: HEAD_SHA,
      },
      {
        caller: localCaller(bOut.sender),
        metadata: { idempotencyKey: 'hook-output-key' },
      },
      {
        stage: (run) => run(),
        commit: async (run) => {
          try {
            return await run();
          } catch (error) {
            seenOutputErrors.push(error);
            notifyHookEntered?.();
            await hookGate;
            throw error;
          }
        },
      },
    );
    // Tracked promise settles with the daemon RPC, without waiting on hookGate.
    await hookEntered;
    expect(trackedDuringHook).toHaveLength(1);
    await expect(trackedDuringHook[0]).rejects.toBeInstanceOf(
      CanopyOperationError,
    );
    releaseHook?.();
    await expect(failingCommit).rejects.toBeInstanceOf(RoutedGitCommitError);
    expect(seenOutputErrors).toHaveLength(1);
    expect(seenOutputErrors[0]).toBeInstanceOf(RoutedGitCommitError);
    expect(getPrecommitFailureErrorText(seenOutputErrors[0])).toBe(
      'eslint: src/foo.ts:9 unused variable',
    );
    expect(isCommitOutcomeUnknown(seenOutputErrors[0])).toBe(false);
    expect(bOut.directCalls).toEqual([]);

    // 2-unphased. Unphased commitForLegacyIpc also unwraps RoutedGitCommitError
    //             and surfaces gpgFailed guidance when commitOutput is absent.
    const unphasedOut = makeDispatcher({
      client: hookFailureWithOutput.client,
    });
    await expect(
      commitForLegacyIpc(
        unphasedOut.dispatcher,
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          message: 'unphased hook fail',
          expectedHeadSha: HEAD_SHA,
        },
        {
          caller: localCaller(unphasedOut.sender),
          metadata: { idempotencyKey: 'unphased-hook-key' },
        },
      ),
    ).rejects.toMatchObject({
      name: 'RoutedGitCommitError',
      stderr: 'eslint: src/foo.ts:9 unused variable',
      message: 'eslint: src/foo.ts:9 unused variable',
    });

    const gpgFailure = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: {
              gitFailure: 'gpgFailed',
              exitCode: 128,
              commitOutput: 'error: gpg failed to sign the data',
            },
            retry: { kind: 'never' },
          }),
        ),
    });
    const bGpg = makeDispatcher({ client: gpgFailure.client });
    const gpgErr = await commitForLegacyIpc(
      bGpg.dispatcher,
      {
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        message: 'gpg fails',
        expectedHeadSha: HEAD_SHA,
      },
      {
        caller: localCaller(bGpg.sender),
        metadata: { idempotencyKey: 'gpg-fail-key' },
      },
    ).then(
      () => {
        throw new Error('Expected gpg commit to fail');
      },
      (error: unknown) => error,
    );
    expect(gpgErr).toBeInstanceOf(RoutedGitCommitError);
    expect(gpgErr instanceof Error ? gpgErr.message : '').toContain(
      'non-interactively',
    );
    expect(gpgErr instanceof Error ? gpgErr.message : '').toContain(
      'error: gpg failed to sign the data',
    );

    // 2-stage. A daemon staging failure (details.phase = 'stage') is flagged by
    //          isCommitStagingFailure so ipc/github.ts skips the pre-commit hook.
    const stageFailure = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: { gitFailure: 'other', exitCode: 128, phase: 'stage' },
            retry: { kind: 'never' },
          }),
        ),
    });
    const bStage = makeDispatcher({ client: stageFailure.client });
    const stageErr = await commitForLegacyIpc(
      bStage.dispatcher,
      {
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        message: 'stage fails',
        expectedHeadSha: HEAD_SHA,
      },
      {
        caller: localCaller(bStage.sender),
        metadata: { idempotencyKey: 'stage-fail-key' },
      },
      {
        stage: (run) => run(),
        commit: (run) => run(),
      },
    ).then(
      () => {
        throw new Error('Expected stage failure');
      },
      (error: unknown) => error,
    );
    expect(isCommitStagingFailure(stageErr)).toBe(true);
    expect(isCommitOutcomeUnknown(stageErr)).toBe(false);

    // 1b. If the requesting window closes during phases.stage before dispatch,
    //     sendToDaemon cancels cleanly without invoking the daemon or reporting mayHaveCompleted.
    const closedClient = makeFakeClient();
    const trackedOnClose: Promise<unknown>[] = [];
    const closing = makeDispatcher({
      client: closedClient.client,
      track: (pending) => {
        trackedOnClose.push(pending);
      },
    });
    const closeErr = await commitForLegacyIpc(
      closing.dispatcher,
      {
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        message: 'window closes in stage',
        expectedHeadSha: HEAD_SHA,
      },
      {
        caller: localCaller(closing.sender),
        metadata: { idempotencyKey: 'close-in-stage-key' },
      },
      {
        stage: (run) => {
          closing.sender.destroy();
          return run();
        },
        commit: (run) => run(),
      },
    ).then(
      () => {
        throw new Error('Expected close during stage to cancel');
      },
      (error: unknown) => error,
    );
    expect(closeErr).toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
    expect(isCommitCancelled(closeErr)).toBe(true);
    expect(closedClient.sent).toEqual([]);
    expect(trackedOnClose).toEqual([]);

    // 2a. Daemon failure without commitOutput translates to CanopyOperationError and reaches phases.commit catch.
    const hookFailure = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: { gitFailure: 'hookRejected', exitCode: 1 },
            retry: { kind: 'never' },
          }),
        ),
    });
    const b = makeDispatcher({ client: hookFailure.client });
    const seenErrors: unknown[] = [];
    await expect(
      commitForLegacyIpc(
        b.dispatcher,
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          message: 'hook fails',
          expectedHeadSha: HEAD_SHA,
        },
        {
          caller: localCaller(b.sender),
          metadata: { idempotencyKey: 'hook-fail-key' },
        },
        {
          stage: (run) => run(),
          commit: async (run) => {
            try {
              return await run();
            } catch (error) {
              seenErrors.push(error);
              throw error;
            }
          },
        },
      ),
    ).rejects.toBeInstanceOf(CanopyOperationError);
    expect(seenErrors).toHaveLength(1);
    expect(seenErrors[0]).toMatchObject({
      payload: {
        kind: 'internal',
        details: { gitFailure: 'hookRejected', exitCode: 1 },
      },
    });
    // A real hook rejection is a pre-commit failure: the hook runs for it.
    expect(isCommitOutcomeUnknown(seenErrors[0])).toBe(false);
    expect(b.directCalls).toEqual([]);

    // 2b. A lost reply or a reply without headSha inside the commit phase is
    // outcome-unknown, so the pre-commit failure hook, onCommitted and downstream
    // push steps do not run; the no-phases path also throws committedWithoutHeadSha.
    const outcomeUnknownReplies: ReadonlyArray<() => Promise<unknown>> = [
      () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'lost',
            details: { idempotencyKey: 'phase-lost-key' },
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      () =>
        Promise.resolve({
          operationId: 'op-commit',
          kind: 'worker.git.commit',
          status: 'completed',
        }),
    ];
    for (const reply of outcomeUnknownReplies) {
      const unknown = makeDispatcher({
        client: makeFakeClient({ reply }).client,
      });
      const phaseErrors: unknown[] = [];
      const onCommitted = jest.fn();
      const pushAfterCommit = jest.fn();
      let commitPrepared = false;
      const runCommitThenPush = async (): Promise<void> => {
        await commitForLegacyIpc(
          unknown.dispatcher,
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            message: 'outcome unknown',
            expectedHeadSha: HEAD_SHA,
          },
          {
            caller: localCaller(unknown.sender),
            metadata: { idempotencyKey: 'phase-lost-key' },
          },
          {
            stage: (run) => run(),
            commit: async (run) => {
              try {
                const hash = await run();
                onCommitted();
                return hash;
              } catch (error) {
                phaseErrors.push(error);
                throw error;
              }
            },
          },
        );
        commitPrepared = true;
        pushAfterCommit();
      };
      await expect(runCommitThenPush()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(phaseErrors).toHaveLength(1);
      expect(isCommitOutcomeUnknown(phaseErrors[0])).toBe(true);
      expect(onCommitted).not.toHaveBeenCalled();
      expect(commitPrepared).toBe(false);
      expect(pushAfterCommit).not.toHaveBeenCalled();
      expect(unknown.directCalls).toEqual([]);
    }
    // No-phases path matches the phased path on a missing headSha reply.
    const missingShaNoPhases = makeDispatcher({
      client: makeFakeClient({
        reply: () =>
          Promise.resolve({
            operationId: 'op-commit',
            kind: 'worker.git.commit',
            status: 'completed',
          }),
      }).client,
    });
    const missingShaErr = await commitForLegacyIpc(
      missingShaNoPhases.dispatcher,
      {
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        message: 'missing sha without phases',
        expectedHeadSha: HEAD_SHA,
      },
      {
        caller: localCaller(missingShaNoPhases.sender),
        metadata: { idempotencyKey: 'no-phase-missing-sha' },
      },
    ).then(
      () => {
        throw new Error('Expected missing headSha to reject');
      },
      (error: unknown) => error,
    );
    expect(missingShaErr).toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { outcomeUnknown: true },
        retry: { kind: 'never' },
      },
    });
    expect(isCommitOutcomeUnknown(missingShaErr)).toBe(true);

    // 3. Lost reply refuses with details.outcomeUnknown: true and retry: never
    //    (the daemon keeps no keyed commit receipts until CAN-4733, so a replay
    //    would stage and commit again) without retrying in process.
    const lost = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'lost',
            details: { idempotencyKey: 'lost-key' },
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
    });
    const c = makeDispatcher({ client: lost.client });
    const lostErr = await c.dispatcher
      .instruction(
        'worker.git.commit',
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          message: 'lost reply',
          expectedHeadSha: HEAD_SHA,
        },
        {
          caller: localCaller(c.sender),
          metadata: { idempotencyKey: 'lost-key' },
        },
      )
      .then(
        () => {
          throw new Error('Expected lost commit reply to reject');
        },
        (error: unknown) => error,
      );
    expect(lostErr).toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'never' },
        details: { outcomeUnknown: true, idempotencyKey: 'lost-key' },
      },
    });
    expect(isCommitOutcomeUnknown(lostErr)).toBe(true);
    expect(c.directCalls).toEqual([]);
  });

  it(
    'keeps pre-commit failure actions off on precondition refusals (routed vs in-process equivalence)',
    async () => {
      const staleHead = '1'.repeat(40);
      const currentHead = '2'.repeat(40);
      const makeIpcPhases = (): {
        readonly phases: GitCommitPhases;
        readonly failureHookErrors: unknown[];
        readonly onCommitted: jest.Mock;
      } => {
        const failureHookErrors: unknown[] = [];
        const onCommitted = jest.fn();
        const phases = createGitCommitPhases({
          onStage: () => undefined,
          onCommit: () => undefined,
          runGitStep: (run) => run(),
          onCommitted,
          isCancelled: isGitActionCancelledError,
          onPrecommitFailure: (error) => {
            failureHookErrors.push(error);
            return Promise.resolve();
          },
        });
        return { phases, failureHookErrors, onCommitted };
      };

      // 1. Stale HEAD (in-process): daemon-logic handler runs in-process;
      //    head() returns currentHead but expectedHeadSha = staleHead → conflict.
      //    No commit ran: failure hook must not fire (0 actions = in-process baseline).
      const inProcessHandlers = createWorkerGitCommitPushAdapter({
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        resolveCheckout: () => Promise.resolve('/tmp/unused-repo'),
        port: () => ({
          currentBranch: (): Promise<string> => Promise.resolve('feature/test'),
          head: (): Promise<string | null> => Promise.resolve(currentHead),
          trackingHead: (): Promise<string | null> => Promise.resolve(null),
          stageAll: (): Promise<void> => Promise.resolve(),
          commit: (): Promise<string> =>
            Promise.reject(new Error('commit must not run')),
          push: (): Promise<void> => Promise.resolve(),
        }),
      });
      function dispatchInProcess(
        name: 'worker.git.commit',
        params: WorkerGitCommitParams,
        options: CanopyInstructionOptions,
      ): Promise<WorkerGitCommitResult>;
      function dispatchInProcess(
        name: 'worker.git.push',
        params: WorkerGitPushParams,
        options: CanopyInstructionOptions,
      ): Promise<WorkerGitOperationHandle>;
      function dispatchInProcess(
        ...args:
          | [
              name: 'worker.git.commit',
              params: WorkerGitCommitParams,
              options: CanopyInstructionOptions,
            ]
          | [
              name: 'worker.git.push',
              params: WorkerGitPushParams,
              options: CanopyInstructionOptions,
            ]
      ): Promise<WorkerGitCommitResult | WorkerGitOperationHandle> {
        if (args[0] === 'worker.git.commit') {
          const [, params, options] = args;
          return Promise.resolve().then(() =>
            inProcessHandlers['worker.git.commit'](params, {
              requestId: randomUUID(),
              caller: options.caller,
              metadata: options.metadata ?? { idempotencyKey: randomUUID() },
              signal: new AbortController().signal,
            }),
          );
        }
        return Promise.reject(new Error(`unexpected op: ${args[0]}`));
      }
      const inProcessDispatcher: WorkerGitCommitPushDispatcher = {
        instruction: dispatchInProcess,
      };
      const { sender } = makeDispatcher({ client: makeFakeClient().client });
      const inProcessBranchRun = makeIpcPhases();
      await expect(
        commitForLegacyIpc(
          inProcessDispatcher,
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            message: 'stale HEAD in-process',
            expectedHeadSha: staleHead,
          },
          {
            caller: localCaller(sender),
            metadata: { idempotencyKey: 'branch-inproc-key' },
          },
          inProcessBranchRun.phases,
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', code: 'worker.git.commit.headChanged' },
      });
      expect(inProcessBranchRun.failureHookErrors).toHaveLength(0);

      // 2. Stale HEAD (routed): daemon sends back 'conflict' for the same scenario.
      //    Must give the same result as in-process: 0 failure hook actions.
      const conflictClient = makeFakeClient({
        reply: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'conflict',
              code: 'worker.git.commit.headChanged',
              message: 'The branch changed. Start a new push.',
              retry: {
                kind: 'after_refresh',
                resource: 'worker.git.branch.list',
              },
            }),
          ),
      });
      const routedDispatcher = makeDispatcher({
        client: conflictClient.client,
      });
      const routedBranchRun = makeIpcPhases();
      await expect(
        commitForLegacyIpc(
          routedDispatcher.dispatcher,
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            message: 'stale HEAD routed',
            expectedHeadSha: staleHead,
          },
          {
            caller: localCaller(routedDispatcher.sender),
            metadata: { idempotencyKey: 'branch-routed-key' },
          },
          routedBranchRun.phases,
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', code: 'worker.git.commit.headChanged' },
      });
      // Core assertion: routed must equal in-process (0 failure hook actions).
      expect(routedBranchRun.failureHookErrors).toHaveLength(
        inProcessBranchRun.failureHookErrors.length,
      );
      expect(routedBranchRun.failureHookErrors).toHaveLength(0);

      // 3. Other precondition refusals on the routed path also skip the hook.
      const nonCommitRoutedFailures: ReadonlyArray<{
        readonly label: string;
        readonly error: Error;
      }> = [
        {
          label: 'fence held',
          error: new CanopyClientError({
            kind: 'failed_precondition',
            message: 'This worktree is locked.',
            details: { fence: 'held' },
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'scopeUnsupported',
          error: new CanopyClientError({
            kind: 'failed_precondition',
            code: 'worker.git.commit.scopeUnsupported',
            message: 'Scope unsupported.',
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'callerRefused',
          error: new CanopyClientError({
            kind: 'permission_denied',
            code: 'worker.git.commit.callerRefused',
            message: 'Caller refused.',
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'empty message',
          error: new CanopyClientError({
            kind: 'invalid_argument',
            message: 'The commit message is empty.',
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'precondition git read failure',
          error: new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: {
              gitFailure: 'other',
              exitCode: 128,
              phase: 'precondition',
            },
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'staging failure',
          error: new CanopyClientError({
            kind: 'internal',
            message: 'The operation failed.',
            details: { gitFailure: 'other', exitCode: 128, phase: 'stage' },
            retry: { kind: 'never' },
          }),
        },
        {
          label: 'raw client transport error',
          error: new Error('ECONNRESET before daemon reply'),
        },
      ];
      for (const { label, error } of nonCommitRoutedFailures) {
        const routedCase = makeDispatcher({
          client: makeFakeClient({
            reply: () => Promise.reject(error),
          }).client,
        });
        const routedRun = makeIpcPhases();
        await expect(
          commitForLegacyIpc(
            routedCase.dispatcher,
            {
              scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
              message: `refused: ${label}`,
              expectedHeadSha: currentHead,
            },
            {
              caller: localCaller(routedCase.sender),
              metadata: { idempotencyKey: `refused-${label}` },
            },
            routedRun.phases,
          ),
        ).rejects.toBeDefined();
        expect(routedRun.failureHookErrors).toEqual([]);
        expect(routedRun.onCommitted).not.toHaveBeenCalled();
      }

      // 4. Cancellation via GitActionCancelledError skips the failure hook.
      const cancelRun = makeIpcPhases();
      await expect(
        cancelRun.phases.commit(() =>
          Promise.reject(new GitActionCancelledError()),
        ),
      ).rejects.toBeInstanceOf(GitActionCancelledError);
      expect(cancelRun.failureHookErrors).toEqual([]);

      // 5. Genuine commit-message failures DO run the pre-commit failure hook.
      const genuineCommitFailures: ReadonlyArray<CanopyClientError> = [
        new CanopyClientError({
          kind: 'internal',
          message: 'The operation failed.',
          details: {
            gitFailure: 'hookRejected',
            exitCode: 1,
            phase: 'commit',
            commitOutput: 'eslint failed',
          },
          retry: { kind: 'never' },
        }),
        new CanopyClientError({
          kind: 'internal',
          message: 'The operation failed.',
          details: { gitFailure: 'hookRejected', exitCode: 1, phase: 'commit' },
          retry: { kind: 'never' },
        }),
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'worker.git.commit.nothingToCommit',
          message: 'There are no changes to commit.',
          retry: { kind: 'never' },
        }),
      ];
      for (const clientError of genuineCommitFailures) {
        const routedCase = makeDispatcher({
          client: makeFakeClient({
            reply: () => Promise.reject(clientError),
          }).client,
        });
        const routedRun = makeIpcPhases();
        await expect(
          commitForLegacyIpc(
            routedCase.dispatcher,
            {
              scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
              message: 'genuine commit-message failure',
              expectedHeadSha: currentHead,
            },
            {
              caller: localCaller(routedCase.sender),
              metadata: { idempotencyKey: randomUUID() },
            },
            routedRun.phases,
          ),
        ).rejects.toBeDefined();
        expect(routedRun.failureHookErrors).toHaveLength(1);
        expect(routedRun.onCommitted).not.toHaveBeenCalled();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes worker.git.branch.delete on %s with recorded repository scope (no worktreeId)',
    async (platform) => {
      const { client, sent } = makeFakeClient();
      const { dispatcher, sender, directCalls } = makeDispatcher({
        client,
        platform,
      });
      await expect(
        dispatcher.instruction(
          'worker.git.branch.delete',
          {
            scope: { workspaceId: 'ws-1', repoId: 'api' },
            branch: 'feature',
            deletion: { kind: 'tip', tip: HEAD_SHA },
          },
          { caller: localCaller(sender) },
        ),
      ).resolves.toEqual({ branch: 'feature' });
      expect(directCalls).toEqual([]);
      expect(sent).toMatchObject([
        {
          name: 'worker.git.branch.delete',
          params: {
            scope: {
              workspaceId: 'ws-1',
              repoId: 'api',
              authorityId: AUTHORITY,
            },
            branch: 'feature',
            deletion: { kind: 'tip', tip: HEAD_SHA },
          },
          options: {
            execution: daemonGitRequestExecution('repository-write'),
          },
        },
      ]);
      // Ensure no worktreeId was injected on the repository scope.
      const sentFirst = sent[0];
      expect(sentFirst).toBeDefined();
      expect(
        (sentFirst?.params as { scope?: Record<string, unknown> } | undefined)
          ?.scope,
      ).not.toHaveProperty('worktreeId');
    },
  );

  it('keeps worker.git.branch.delete in process on cowork, unoffered, unreachable, or non-window callers, and maps refusals and lost replies', async () => {
    const valid = makeFakeClient();
    const unoffered = makeFakeClient({ offered: [] });
    const sender = new FakeSender(60);
    const params = {
      scope: { workspaceId: 'ws-1' },
      branch: 'feature',
      deletion: { kind: 'merged' as const },
    };
    for (const c of [
      {
        ...makeDispatcher({ client: valid.client, type: 'cowork', sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, type: null, sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: unoffered.client, sender }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, sender: null }),
        caller: localCaller(sender),
      },
      {
        ...makeDispatcher({ client: valid.client, sender }),
        caller: bridgeCaller(sender, 'remote-1'),
      },
    ]) {
      await expect(
        c.dispatcher.instruction('worker.git.branch.delete', params, {
          caller: c.caller,
        }),
      ).resolves.toEqual({ branch: 'direct-branch' });
      expect(c.directCalls).toHaveLength(1);
    }
    expect([...valid.sent, ...unoffered.sent]).toEqual([]);

    // Refusal passthrough (checkedOut) without falling back to direct.
    const refused = makeFakeClient({
      reply: () =>
        Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'worker.git.branch.checkedOut',
            message: 'Branch is checked out.',
            retry: {
              kind: 'after_refresh',
              resource: 'worker.git.branch.list',
            },
          }),
        ),
    });
    const r = makeDispatcher({ client: refused.client });
    await expect(
      r.dispatcher.instruction('worker.git.branch.delete', params, {
        caller: localCaller(r.sender),
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'worker.git.branch.checkedOut',
      },
    });
    expect(r.directCalls).toEqual([]);

    // Terminal retry.kind === 'never' answers on non-commit routed writes
    // (both runRepository's branch.delete and run's checkout) and terminal
    // outcomeUnknown commit answers are preserved as-is even if the requesting
    // window closes as the reply arrives.
    const definiteSender = new FakeSender(77);
    const definiteOnAbort = makeFakeClient({
      reply: () => {
        definiteSender.destroy();
        return Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'worker.git.branch.protected',
            message: 'Branch is protected.',
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const d = makeDispatcher({
      client: definiteOnAbort.client,
      sender: definiteSender,
    });
    await expect(
      d.dispatcher.instruction('worker.git.branch.delete', params, {
        caller: localCaller(definiteSender),
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'worker.git.branch.protected',
        retry: { kind: 'never' },
      },
    });
    expect(d.directCalls).toEqual([]);

    const checkoutAbortSender = new FakeSender(78);
    const checkoutAbortClient = makeFakeClient({
      offered: ['worker.git.checkout'],
      reply: () => {
        checkoutAbortSender.destroy();
        return Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'worker.git.checkout.dirty',
            message: 'Working tree has uncommitted changes.',
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const cAbort = makeDispatcher({
      client: checkoutAbortClient.client,
      sender: checkoutAbortSender,
    });
    await expect(
      cAbort.dispatcher.instruction(
        'worker.git.checkout',
        {
          scope: {
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
          },
          branch: 'main',
        },
        { caller: localCaller(checkoutAbortSender) },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'worker.git.checkout.dirty',
        retry: { kind: 'never' },
      },
    });
    expect(cAbort.directCalls).toEqual([]);

    const outcomeUnknownSender = new FakeSender(79);
    const outcomeUnknownClient = makeFakeClient({
      reply: () => {
        outcomeUnknownSender.destroy();
        return Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message:
              'The commit may have completed, but HEAD could not be read.',
            details: { outcomeUnknown: true },
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const uAbort = makeDispatcher({
      client: outcomeUnknownClient.client,
      sender: outcomeUnknownSender,
    });
    await expect(
      uAbort.dispatcher.instruction(
        'worker.git.commit',
        {
          scope: {
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
          },
          expectedHeadSha: 'a'.repeat(40),
          message: 'feat: outcome unknown on abort',
          revision: 2,
        },
        {
          caller: localCaller(outcomeUnknownSender),
          metadata: { idempotencyKey: 'outcome-unknown-abort-key' },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'internal',
        details: { outcomeUnknown: true },
        retry: { kind: 'never' },
      },
    });
    expect(uAbort.directCalls).toEqual([]);

    // Client-local abort (`CanopyClientError({ kind: 'cancelled', retry: never })`)
    // and transport-drop (`kind: 'internal', retry: never` with no domain code
    // or daemon details) after dispatch MUST still map to mayHaveCompleted —
    // never to plain `cancelled` or `internal` — because the write may have landed.
    const commitClientAbortSender = new FakeSender(80);
    const commitClientAbortClient = makeFakeClient({
      reply: () => {
        commitClientAbortSender.destroy();
        return Promise.reject(
          new CanopyClientError({
            kind: 'cancelled',
            message: 'The request was cancelled.',
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const commitClientAbort = makeDispatcher({
      client: commitClientAbortClient.client,
      sender: commitClientAbortSender,
    });
    const commitAbortErr = await commitClientAbort.dispatcher
      .instruction(
        'worker.git.commit',
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          expectedHeadSha: 'a'.repeat(40),
          message: 'feat: post-dispatch window close',
          revision: 2,
        },
        {
          caller: localCaller(commitClientAbortSender),
          metadata: { idempotencyKey: 'post-dispatch-abort-key' },
        },
      )
      .then(
        () => {
          throw new Error('Expected post-dispatch abort to reject');
        },
        (error: unknown) => error,
      );
    expect(commitAbortErr).toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { outcomeUnknown: true },
        retry: { kind: 'never' },
      },
    });
    expect(isCommitOutcomeUnknown(commitAbortErr)).toBe(true);
    expect(isCommitCancelled(commitAbortErr)).toBe(false);
    expect(commitClientAbort.directCalls).toEqual([]);

    // Even if a client-local abort error carried a non-operation code (e.g.
    // `core.transport.aborted`), it must still map to mayHaveCompletedCommit
    // rather than pass through as a plain `cancelled` error.
    const codedAbortSender = new FakeSender(81);
    const codedAbortClient = makeFakeClient({
      reply: () => {
        codedAbortSender.destroy();
        return Promise.reject(
          new CanopyClientError({
            kind: 'cancelled',
            code: 'core.transport.aborted',
            message: 'The request was cancelled.',
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const codedAbort = makeDispatcher({
      client: codedAbortClient.client,
      sender: codedAbortSender,
    });
    await expect(
      codedAbort.dispatcher.instruction(
        'worker.git.commit',
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          expectedHeadSha: 'a'.repeat(40),
          message: 'feat: post-dispatch coded client abort',
          revision: 2,
        },
        {
          caller: localCaller(codedAbortSender),
          metadata: { idempotencyKey: 'post-dispatch-coded-abort-key' },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { outcomeUnknown: true },
        retry: { kind: 'never' },
      },
    });
    expect(codedAbort.directCalls).toEqual([]);

    const checkoutDropClient = makeFakeClient({
      offered: ['worker.git.checkout'],
      reply: () => {
        checkoutDropClient.close();
        return Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The daemon connection closed.',
            retry: { kind: 'never' },
          }),
        );
      },
    });
    const checkoutDrop = makeDispatcher({ client: checkoutDropClient.client });
    await expect(
      checkoutDrop.dispatcher.instruction(
        'worker.git.checkout',
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          branch: 'feature/drop',
        },
        { caller: localCaller(checkoutDrop.sender) },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(checkoutDrop.directCalls).toEqual([]);

    // Lost reply -> mayHaveCompleted without retrying in process.
    const lost = makeFakeClient({
      reply: () => {
        lost.close();
        return Promise.reject(new Error('socket closed'));
      },
    });
    const l = makeDispatcher({ client: lost.client });
    await expect(
      l.dispatcher.instruction('worker.git.branch.delete', params, {
        caller: localCaller(l.sender),
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(l.directCalls).toEqual([]);
  });

  const posix = process.platform === 'win32' ? it.skip : it;
  posix(
    'round-trips worker.git.commit (revision 2) and worker.git.branch.delete through RoutedGitWriteDispatcher to a real daemon socket and real Git repo',
    async () => {
      const root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-git-write-rt-')),
      );
      let daemon: Awaited<ReturnType<typeof startCanopyDaemon>> | undefined;
      let ownerClient:
        | CanopyClient<
            typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.queries,
            typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions,
            typeof ELECTRON_DAEMON_OWNER_DEFINITIONS.streams
          >
        | undefined;
      let activity: { close(): void } | undefined;
      let peerClient:
        | CanopyClient<
            typeof ELECTRON_DAEMON_DEFINITIONS.queries,
            typeof ELECTRON_DAEMON_DEFINITIONS.instructions,
            typeof ELECTRON_DAEMON_DEFINITIONS.streams
          >
        | undefined;
      try {
        const dataRoot = path.join(root, 'data');
        const secureDataRoot = path.join(root, 'secure');
        const homeDir = path.join(root, 'home');
        const repoPath = path.join(root, 'repo');
        const createdAt = '2026-12-10T00:00:00.000Z';
        const worktreeName = 'wt-roundtrip';
        const worktreeId = deriveWorktreeUuid('ws-rt', worktreeName, createdAt);
        const worktreePath = path.join(
          dataRoot,
          'workspaces',
          'ws-rt',
          'worktrees',
          worktreeName,
        );
        await mkdir(dataRoot, { recursive: true });
        await chmod(dataRoot, 0o700);
        await mkdir(secureDataRoot, { recursive: true });
        await mkdir(homeDir, { recursive: true });
        await mkdir(repoPath, { recursive: true });
        await mkdir(path.dirname(worktreePath), { recursive: true });

        // Initialize a real repo + linked worktree for the daemon's recorded scope.
        git(repoPath, ['init', '-q', '-b', 'main']);
        git(repoPath, ['config', 'user.name', 'Test']);
        git(repoPath, ['config', 'user.email', 'test@example.invalid']);
        await writeFile(path.join(repoPath, 'README.md'), 'base\n');
        git(repoPath, ['add', '-A']);
        git(repoPath, ['commit', '-qm', 'initial']);
        git(repoPath, ['worktree', 'add', '-qb', 'feature', worktreePath]);
        git(repoPath, ['branch', 'merged-to-delete', 'main']);

        await writeJson(path.join(dataRoot, 'workspaces', 'index.json'), {
          version: 1,
          workspaces: [
            {
              id: 'ws-rt',
              name: 'RT',
              type: 'single-repo',
              color: 'blue',
              collapsed: false,
              order: 0,
            },
          ],
        });
        await writeJson(
          path.join(dataRoot, 'workspaces', 'ws-rt', 'workspace.json'),
          {
            version: 1,
            type: 'single-repo',
            repoPath,
            repos: [],
          },
        );
        await writeJson(
          path.join(dataRoot, 'workspaces', 'ws-rt', 'worktrees.json'),
          {
            version: 1,
            worktrees: [
              {
                id: worktreeName,
                name: worktreeName,
                branchName: 'feature',
                baseBranch: 'main',
                createdAt,
              },
            ],
          },
        );

        const ownerSecret = randomBytes(32);
        daemon = await startCanopyDaemon({
          dataRoot,
          secureDataRoot,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          coworkManagedDirName: '.canopy',
          ownerSecret,
          environment: {
            HOME: homeDir,
            TMPDIR: os.tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin',
          },
        });
        const dataRootHash = createHash('sha256')
          .update(dataRoot)
          .digest('hex');
        const secret = await readFile(daemon.descriptor.tokenRef, 'utf8');
        const endpoint = {
          kind: 'socket' as const,
          path: daemon.descriptor.endpoint.path,
          auth: { secret, dataRootHash },
        };

        // Publish an empty fence snapshot as the daemon owner.
        ownerClient = await connectCanopyClient({
          endpoint,
          clientName: 'rt-owner',
          clientVersion: '1',
          definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
          ownerProof: (connectionId) =>
            createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
        });
        await ownerClient.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:owner',
          interfaceKind: 'desktop',
          label: 'owner',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });
        activity = await ownerClient.openStream(
          'core.mutationFence.activity',
          {},
          { onFrame: () => undefined },
        );
        await ownerClient.instruction('core.mutationFence.publish', {
          kind: 'snapshot',
          epoch: 1,
          fenced: [],
          revision: CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
        });

        // Connect as the launching desktop's proven peer with ELECTRON_DAEMON_DEFINITIONS.
        peerClient = await connectCanopyClient({
          endpoint,
          clientName: 'rt-peer',
          clientVersion: '1',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
          desktopPeerProof: (connectionId) =>
            createCanopyDesktopPeerProof(
              ownerSecret,
              connectionId,
              dataRootHash,
            ),
        });
        await peerClient.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:window',
          interfaceKind: 'desktop',
          label: 'window',
          interactive: true,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });

        const { authorityId } = await deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot },
          hostLocalAuthorityObservation(),
        );
        const sender = new FakeSender(99);
        const { direct, calls: directCalls } = makeDirect();
        const connectedPeer = peerClient;
        const route = createDaemonGitWriteRoute({
          lifetime: createElectronDaemonCallerLifetime(),
          connections: () => ({
            get: (): Promise<{ client: DaemonGitWriteClient }> =>
              Promise.resolve({ client: connectedPeer }),
          }),
          hostContext: () => Promise.resolve({ authorityId }),
          workspaceType: (id) => (id === 'ws-rt' ? 'single-repo' : null),
          resolveWorktreeTargetIds: (projectId, wtId) => ({
            projectId,
            worktreeId: wtId,
          }),
          platform: process.platform === 'darwin' ? 'darwin' : 'linux',
        });
        const dispatcher = new RoutedGitWriteDispatcher(route, direct, {
          sender,
        });

        // 1. Failing pre-commit hook over real daemon Unix socket surfaces its
        //    diagnostic stderr to phases.commit and getPrecommitFailureErrorText.
        await writeFile(path.join(worktreePath, 'added.txt'), 'hello daemon\n');
        const beforeHead = git(worktreePath, ['rev-parse', 'HEAD']);
        const preCommitHook = path.join(
          repoPath,
          '.git',
          'hooks',
          'pre-commit',
        );
        await writeFile(
          preCommitHook,
          '#!/bin/sh\necho "lint: src/added.ts:1 missing semicolon" >&2\nexit 1\n',
        );
        await chmod(preCommitHook, 0o755);
        const hookPhaseErrors: unknown[] = [];
        let nonLaunchingPeer:
          | Awaited<ReturnType<typeof connectCanopyClient>>
          | undefined;
        let rawNonPeer:
          | Awaited<ReturnType<typeof connectCanopyFramedConnection>>
          | undefined;
        try {
          // Non-launching peer (no desktopPeerProof) has no worker.git.write
          // grant on the real production daemon: its manifest omits
          // worker.git.commit, and even a raw wire request bypassing the
          // client manifest check is refused permission_denied by the daemon
          // server before Git runs, never leaking details.commitOutput.
          nonLaunchingPeer = await connectCanopyClient({
            endpoint,
            clientName: 'rt-non-launching-peer',
            clientVersion: '1',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await nonLaunchingPeer.instruction('core.client.lease.acquire', {
            clientInstanceId: 'non-launching:cli',
            interfaceKind: 'desktop',
            label: 'non-launching',
            interactive: true,
            foreground: false,
            renewalIntervalMs: 15_000,
            _meta: { idempotencyKey: randomUUID() },
          });
          expect(
            nonLaunchingPeer.manifest.has('operations', 'worker.git.commit'),
          ).toBe(false);

          rawNonPeer = await connectCanopyFramedConnection({ endpoint });
          await rawNonPeer.send({
            jsonrpc: '2.0',
            id: 'init-1',
            method: 'core.runtime.initialize',
            params: {
              client: {
                name: 'raw-non-peer',
                version: '1',
                protocolVersions: [1],
                capabilities: [],
              },
            },
          });
          await rawNonPeer.receive();
          await rawNonPeer.send({
            jsonrpc: '2.0',
            id: 'lease-1',
            method: 'core.client.lease.acquire',
            params: {
              clientInstanceId: 'raw-non-peer:cli',
              interfaceKind: 'desktop',
              label: 'raw-non-peer',
              interactive: true,
              foreground: false,
              renewalIntervalMs: 15_000,
              _meta: { idempotencyKey: randomUUID() },
            },
          });
          await rawNonPeer.receive();
          await rawNonPeer.send({
            jsonrpc: '2.0',
            id: 'commit-1',
            method: 'worker.git.commit',
            params: {
              scope: { workspaceId: 'ws-rt', worktreeId },
              message: 'ungranted peer must not run hook',
              expectedHeadSha: beforeHead,
              revision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
              _meta: { idempotencyKey: randomUUID() },
            },
          });
          const rawReply = await rawNonPeer.receive();
          expect(rawReply).toMatchObject({
            id: 'commit-1',
            error: { data: { kind: 'permission_denied' } },
          });
          expect(JSON.stringify(rawReply)).not.toContain('commitOutput');
          expect(JSON.stringify(rawReply)).not.toContain('missing semicolon');

          await expect(
            commitForLegacyIpc(
              dispatcher,
              {
                scope: { workspaceId: 'ws-rt', worktreeId },
                message: 'blocked by pre-commit hook',
                expectedHeadSha: beforeHead,
              },
              {
                caller: localCaller(sender),
                metadata: { idempotencyKey: randomUUID() },
              },
              {
                stage: (run) => run(),
                commit: async (run) => {
                  try {
                    return await run();
                  } catch (error) {
                    hookPhaseErrors.push(error);
                    throw error;
                  }
                },
              },
            ),
          ).rejects.toBeInstanceOf(RoutedGitCommitError);
        } finally {
          rawNonPeer?.close();
          await nonLaunchingPeer?.close();
          await rm(preCommitHook, { force: true });
        }
        expect(hookPhaseErrors).toHaveLength(1);
        expect(getPrecommitFailureErrorText(hookPhaseErrors[0])).toContain(
          'lint: src/added.ts:1 missing semicolon',
        );
        expect(isCommitOutcomeUnknown(hookPhaseErrors[0])).toBe(false);
        expect(git(worktreePath, ['rev-parse', 'HEAD'])).toBe(beforeHead);

        // 2. Round-trip worker.git.commit (rev 2) via commitForLegacyIpc.
        const phasesSeen: string[] = [];
        const newSha = await commitForLegacyIpc(
          dispatcher,
          {
            scope: { workspaceId: 'ws-rt', worktreeId },
            message: 'daemon routed commit',
            expectedHeadSha: beforeHead,
          },
          {
            caller: localCaller(sender),
            metadata: { idempotencyKey: randomUUID() },
          },
          {
            stage: async (run) => {
              phasesSeen.push('stage');
              await run();
            },
            commit: async (run) => {
              phasesSeen.push('commit');
              return run();
            },
          },
        );
        expect(newSha).toBe(git(worktreePath, ['rev-parse', 'HEAD']));
        expect(newSha).not.toBe(beforeHead);
        expect(git(worktreePath, ['log', '-1', '--format=%s'])).toBe(
          'daemon routed commit',
        );
        expect(phasesSeen).toEqual(['stage', 'commit']);
        expect(directCalls).toEqual([]);

        // 3. Round-trip worker.git.branch.delete via RoutedGitWriteDispatcher.
        await expect(
          dispatcher.instruction(
            'worker.git.branch.delete',
            {
              scope: { workspaceId: 'ws-rt' },
              branch: 'merged-to-delete',
              deletion: { kind: 'merged' },
            },
            { caller: localCaller(sender) },
          ),
        ).resolves.toEqual({ branch: 'merged-to-delete' });
        expect(() =>
          git(repoPath, [
            'show-ref',
            '--verify',
            'refs/heads/merged-to-delete',
          ]),
        ).toThrow();
        expect(directCalls).toEqual([]);
      } finally {
        activity?.close();
        await peerClient?.close();
        await ownerClient?.close();
        await daemon?.stop('test');
        await rm(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('CAN-9912 pre-dispatch cancellation during daemon connection setup', () => {
  it('cancels a routed Git write if cancellation arrives while connections().get is pending, without calling send or direct', async () => {
    let enteredConnect!: () => void;
    const connectEntered = new Promise<void>((resolve) => {
      enteredConnect = resolve;
    });
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const sentOps: string[] = [];
    const directOps: string[] = [];
    const client: DaemonGitWriteClient = {
      instruction: jest.fn().mockImplementation((name: string) => {
        sentOps.push(name);
        if (name === 'worker.git.action.cancel') {
          return Promise.resolve({
            accepted: false,
            reason: 'not_active',
          });
        }
        return Promise.resolve({});
      }),
      signal: new AbortController().signal,
      manifest: {
        has: () => true,
        schemaRevisions: new Map(),
      },
    };
    let firstConnect = true;
    const lifetime = createElectronDaemonCallerLifetime();
    const route = createDaemonGitWriteRoute({
      lifetime,
      connections: () => ({
        get: async (): Promise<{ client: typeof client }> => {
          if (firstConnect) {
            firstConnect = false;
            enteredConnect();
            await connectGate;
          }
          return { client };
        },
      }),
      hostContext: () => Promise.resolve({ authorityId: 'local-authority' }),
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: 'darwin',
    });
    const sender = new FakeSender(42);
    const caller = localCaller(sender);
    const direct: DesktopGitWriteDispatcher = {
      instruction: jest.fn().mockImplementation((name: string) => {
        directOps.push(name);
        return Promise.resolve({});
      }),
    };
    const dispatcher = new RoutedGitWriteDispatcher(route, direct, {
      sender,
    });

    const scope = beginGitActionCancellationScope({
      projectId: 'ws-connect-cancel',
      worktreeId: 'wt-connect-cancel',
      operationId: 'op-connect-cancel',
    });
    try {
      // Matches github.ts runGitStep: passes only dispatchId, no AbortSignal.
      const pendingWrite = dispatcher.instruction(
        'worker.git.fetch',
        {
          scope: {
            workspaceId: 'ws-connect-cancel',
            worktreeId: 'wt-connect-cancel',
          },
          prune: false,
        },
        {
          caller: { ...caller, grants: ['worker.git.write'] },
          metadata: {
            dispatchId: formatGitActionDispatchId(scope.operationId, 'step-1'),
          },
        },
      );
      await connectEntered;

      const localCancel = requestGitActionCancellation({
        projectId: 'ws-connect-cancel',
        worktreeId: 'wt-connect-cancel',
        operationId: scope.operationId,
      });
      expect(localCancel).toEqual({
        accepted: true,
        reason: 'cancel_requested',
      });
      const remoteCancel = await route.cancelGitAction(
        { ...caller, grants: ['worker.git.write'] },
        { sender },
        {
          scope: {
            workspaceId: 'ws-connect-cancel',
            worktreeId: 'wt-connect-cancel',
          },
          operationId: scope.operationId,
        },
      );
      expect(remoteCancel).toEqual({
        accepted: true,
        reason: 'cancel_requested',
      });

      releaseConnect();
      await expect(pendingWrite).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      expect(sentOps.filter((op) => op === 'worker.git.fetch')).toEqual([]);
      expect(directOps).toEqual([]);
    } finally {
      finishGitActionCancellationScope(
        {
          projectId: 'ws-connect-cancel',
          worktreeId: 'wt-connect-cancel',
          operationId: 'op-connect-cancel',
        },
        scope,
      );
      lifetime.disposeAll();
    }
  });
});

describe('Window Git writes during a daemon outage (CAN-9913 7.11af)', () => {
  const { DAEMON_LEASE_REQUIRED_MESSAGE } = jest.requireActual<{
    DAEMON_LEASE_REQUIRED_MESSAGE: string;
  }>('@canopy/core-runtime/runtime/errors');
  const scope = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
  const repository = { workspaceId: scope.workspaceId };
  const lease = new CanopyClientError({
    kind: 'not_found',
    message: DAEMON_LEASE_REQUIRED_MESSAGE,
    retry: { kind: 'never' },
  });
  const denied = new CanopyClientError({
    kind: 'permission_denied',
    message: 'Denied',
    retry: { kind: 'never' },
  });
  const lost = new CanopyClientError({
    kind: 'unavailable',
    message: 'Reply lost',
    retry: { kind: 'same_idempotency_key' },
    details: { idempotencyKey: 'key' },
  });

  type Writes = Record<string, () => Promise<unknown>>;
  function setup(
    platform: 'linux' | 'darwin' | 'win32' | null,
    options: {
      outage?:
        | 'latched'
        | 'host_unavailable'
        | 'start_failed'
        | 'connection_lost'
        | 'lease'
        | 'closed';
      refusal?: Error;
      responseError?: Error;
      unadvertised?: boolean;
      caller?: 'bridge' | 'agent' | 'relay';
      excluded?: boolean;
      failClosed?: boolean;
      reachable?: () => boolean;
    } = {},
  ): {
    writes: Writes;
    direct: jest.Mock;
    send: jest.Mock;
    hostContext: () => Promise<{ authorityId: string }>;
    get: () => Promise<{ client: DaemonGitWriteClient }>;
    route: ReturnType<typeof createDaemonGitWriteRoute>;
    connection: AbortController;
    request: { sender: FakeSender };
    windowCaller: CanopyCallerDescriptor;
  } {
    const { outage } = options;
    const sender = new FakeSender(42);
    const caller = localCaller(sender);
    if (options.caller === 'agent') caller.principalId = 'agent';
    if (options.caller === 'relay') {
      caller.principalId = 'local-desktop-renderer:main';
      caller.clientInstanceId = 'renderer-relay:main';
    }
    const request = { sender };
    const windowCaller =
      options.caller === 'bridge' ? bridgeCaller(sender, 'controller') : caller;
    const connection = new AbortController();
    if (outage === 'closed') connection.abort();
    const send = jest.fn().mockImplementation(() => {
      if (options.responseError) return Promise.reject(options.responseError);
      return Promise.resolve({ headSha: '1'.repeat(40) });
    });
    const client: DaemonGitWriteClient = {
      signal: connection.signal,
      manifest: {
        has: () => !options.unadvertised,
        schemaRevisions: new Map([
          ['worker.git.commit', WORKER_GIT_COMMIT_SCHEMA_REVISION],
        ]),
      },
      instruction: send,
    };
    const hostContext = jest.fn(() => {
      if (outage === 'host_unavailable')
        return Promise.reject(new Error('Host setup failed'));
      return Promise.resolve({ authorityId: 'daemon' });
    });
    const get = jest.fn(() => {
      if (outage === 'start_failed' || outage === 'connection_lost')
        return Promise.reject(markUnreachable(new Error(), outage));
      if (outage === 'lease') return Promise.reject(lease);
      if (options.refusal) return Promise.reject(options.refusal);
      return Promise.resolve({ client });
    });
    const route = createDaemonGitWriteRoute({
      platform,
      failClosed: options.failClosed ?? true,
      reachable: options.reachable ?? ((): boolean => outage !== 'latched'),
      lifetime: createElectronDaemonCallerLifetime(),
      hostContext,
      connections: () => ({ get }),
      workspaceType: () => (options.excluded ? null : 'single-repo'),
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
    });
    const direct = jest.fn().mockResolvedValue(undefined);
    const dispatcher = new RoutedGitWriteDispatcher(
      route,
      { instruction: direct },
      request,
    );
    const plain = { caller: windowCaller };
    const keyed = { ...plain, metadata: { idempotencyKey: 'key' } };
    const head = '1'.repeat(40);
    const writes: Writes = {
      checkout: () =>
        dispatcher.instruction(
          'worker.git.checkout',
          { scope, branch: 'main' },
          plain,
        ),
      create: () =>
        dispatcher.instruction(
          'worker.git.branch.create',
          { scope, name: 'new', startPoint: { branch: 'main', remote: false } },
          plain,
        ),
      rename: () =>
        dispatcher.instruction(
          'worker.git.branch.rename',
          { scope, name: 'new' },
          plain,
        ),
      delete: () =>
        dispatcher.instruction(
          'worker.git.branch.delete',
          { scope: repository, branch: 'old', deletion: { kind: 'merged' } },
          plain,
        ),
      fetch: () =>
        dispatcher.instruction(
          'worker.git.fetch',
          { scope, prune: false },
          plain,
        ),
      pull: () =>
        dispatcher.instruction(
          'worker.git.pull',
          { scope, branch: 'main', strategy: 'fast-forward' },
          plain,
        ),
      merge: () =>
        dispatcher.instruction(
          'worker.git.merge',
          { scope, sourceBranch: 'new', baseBranch: 'main' },
          plain,
        ),
      commit: () =>
        dispatcher.instruction(
          'worker.git.commit',
          { scope, message: 'msg', expectedHeadSha: head },
          keyed,
        ),
      push: () =>
        dispatcher.instruction(
          'worker.git.push',
          {
            scope,
            remote: 'origin',
            branch: 'main',
            expectedLocalHeadSha: head,
            setUpstream: true,
          },
          keyed,
        ),
      attach: () =>
        route.attachRemote(
          windowCaller,
          request,
          { scope: repository, remoteUrl: 'https://example.org/repo.git' },
          direct,
        ),
    };
    return {
      writes,
      direct,
      hostContext,
      get,
      send,
      route,
      connection,
      request,
      windowCaller,
    };
  }

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it.each([
      'latched',
      'host_unavailable',
      'start_failed',
      'connection_lost',
      'lease',
      'closed',
    ] as const)(
      `${platform} refuses every selected write before dispatch on %s`,
      async (outage) => {
        const { writes, direct, hostContext, get, send } = setup(platform, {
          outage,
        });
        for (const [name, write] of Object.entries(writes)) {
          const keyed = name === 'commit' || name === 'push';
          const result = write();
          await expect(result).rejects.toBeInstanceOf(CanopyOperationError);
          await expect(result).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: { kind: keyed ? 'same_idempotency_key' : 'same_request' },
              ...(keyed && { details: { idempotencyKey: 'key' } }),
            },
          });
          await expect(result).rejects.not.toHaveProperty('payload.code');
          await expect(result).rejects.not.toHaveProperty(
            'payload.details.outcomeUnknown',
          );
        }
        if (outage === 'latched') expect(hostContext).not.toHaveBeenCalled();
        if (outage === 'latched' || outage === 'host_unavailable')
          expect(get).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(direct).not.toHaveBeenCalled();
      },
    );

    it(`${platform} sends advertised writes once and keeps unadvertised writes local`, async () => {
      for (const unadvertised of [true, false]) {
        const { writes, direct, send } = setup(platform, { unadvertised });
        for (const write of Object.values(writes)) await write();
        expect(send).toHaveBeenCalledTimes(unadvertised ? 0 : 10);
        expect(direct).toHaveBeenCalledTimes(unadvertised ? 10 : 0);
      }
    });
  }

  it('keeps unselected platforms, excluded scopes and non-window callers local without dialing', async () => {
    for (const test of [
      setup(null),
      setup('linux', { excluded: true }),
      setup('linux', { caller: 'bridge' }),
      setup('linux', { caller: 'agent' }),
      setup('linux', { caller: 'relay' }),
    ]) {
      for (const write of Object.values(test.writes)) await write();
      expect(test.hostContext).not.toHaveBeenCalled();
      expect(test.direct).toHaveBeenCalledTimes(10);
    }
  });

  it('retains the opt-out and propagates typed session refusals unchanged', async () => {
    const local = setup('linux', { failClosed: false, outage: 'start_failed' });
    const refused = setup('linux', { refusal: denied });
    for (const write of Object.values(local.writes)) await write();
    for (const write of Object.values(refused.writes))
      await expect(write()).rejects.toBe(denied);
    expect(local.direct).toHaveBeenCalledTimes(10);
    expect(refused.direct).not.toHaveBeenCalled();
  });

  it.each(['disconnect', 'latch'])(
    'does not send a commit after a %s during staging',
    async (cause) => {
      let reachable = true;
      const { route, connection, direct, send, request, windowCaller } = setup(
        'linux',
        { reachable: () => reachable },
      );
      const pending = route.run(
        'worker.git.commit',
        scope,
        windowCaller,
        request,
        send,
        direct,
        {
          wrap: async (dispatch) => {
            if (cause === 'disconnect') connection.abort();
            else reachable = false;
            return dispatch();
          },
        },
      );
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(send).not.toHaveBeenCalled();
      expect(direct).not.toHaveBeenCalled();
    },
  );

  it('recognizes the pre-effect lease refusal and preserves typed refusals and lost replies', async () => {
    const fenced = new CanopyClientError({
      ...lease.payload,
      retry: { kind: 'same_idempotency_key' },
    });
    for (const responseError of [lease, denied, lost, fenced]) {
      const { writes, direct, send } = setup('linux', { responseError });
      for (const [name, write] of Object.entries(writes)) {
        const result = write();
        if (responseError === denied) {
          await expect(result).rejects.toMatchObject({
            payload: denied.payload,
          });
        } else if (responseError === lease) {
          await expect(result).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: {
                kind:
                  name === 'commit' || name === 'push'
                    ? 'same_idempotency_key'
                    : 'same_request',
              },
            },
          });
        } else {
          await expect(result).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              message:
                'The Git change may have completed. Check the repository before trying again.',
              retry: {
                kind: name === 'commit' ? 'never' : 'same_idempotency_key',
              },
            },
          });
        }
      }
      expect(send).toHaveBeenCalledTimes(10);
      expect(direct).not.toHaveBeenCalled();
    }
  });

  /** What the window sees: the IPC rejection, decoded as the renderer does. */
  async function presented(
    channel: string,
    thrown: unknown,
  ): Promise<Record<string, unknown>> {
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const rejection = toIpcRejection(channel, thrown);
    const decoded = decodeIpcAppError(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    );
    return {
      appErrorCode: isRecord(decoded?.appError)
        ? decoded.appError.code
        : undefined,
      operationFailure: decoded?.operationFailure,
    };
  }

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`${platform} presents every pre-send refusal as a background-service outage, never a defect`, async () => {
      const { toAppError } = await import('@canopy/protocol/app-errors');
      const { writes } = setup(platform, { outage: 'latched' });
      for (const [name, write] of Object.entries(writes)) {
        const keyed = name === 'commit' || name === 'push';
        const thrown = await write().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect([
          name,
          await presented(IPC_CHANNELS.githubPull, thrown),
        ]).toEqual([
          name,
          {
            appErrorCode: 'external.background_service_unavailable',
            operationFailure: {
              status: 'unavailable',
              code: keyed
                ? 'worker.git.keyedWrite.daemonUnavailable'
                : 'worker.git.write.daemonUnavailable',
              retry: {
                kind: keyed ? 'same_idempotency_key' : 'same_request',
              },
              effects: 'none',
            },
          },
        ]);
        // What a per-repository failure report records (reportRepoGitFailure).
        expect([name, toAppError(thrown)?.code]).toEqual([
          name,
          'external.background_service_unavailable',
        ]);
      }
    });

    it(
      `${platform} Pull runs no local Git when the daemon refuses between fetch and pull`,
      async () => {
        const { registerGitHubHandlers } = await import('../../ipc/github');
        const { stopPolling } = await import('../github-poller');
        const tmp = await mkdtemp(path.join(os.tmpdir(), 'canopy-711af-pull-'));
        const savedDataDir = process.env.CANOPY_DATA_DIR;
        process.env.CANOPY_DATA_DIR = path.join(tmp, 'data');
        const uninstallRows = installDesktopWorktreeRowSource();
        const handlers = new Map<
          string,
          (event: unknown, request: unknown) => Promise<unknown>
        >();
        const handle = jest
          .spyOn(ipcMain, 'handle')
          .mockImplementation((channel, handler) => {
            handlers.set(channel, handler as never);
          });
        const projectId = 'ws-711af-pull';
        const worktreeId = 'wt-711af-pull';
        const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
        try {
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [
              {
                id: projectId,
                name: 'Pull',
                type: 'single-repo',
                color: 'blue',
                collapsed: false,
                order: 0,
              },
            ],
          });
          const source = createRepository(tmp, 'app');
          await writeJson(getWorkspaceConfigPath(projectId), {
            version: 1,
            type: 'single-repo',
            repoPath: source,
          });
          // The checkout trails origin/main, and develop is gone upstream: a
          // local `git fetch --prune` would drop origin/develop.
          const checkout = getWorkspaceWorktreeDir(projectId, worktreeId);
          const origin = path.join(tmp, 'app.git');
          await mkdir(path.dirname(checkout), { recursive: true });
          execFileSync('git', [
            'clone',
            '-q',
            '-o',
            'origin',
            origin,
            checkout,
          ]);
          git(checkout, ['config', 'core.hooksPath', os.devNull]);
          execFileSync('sh', ['-c', 'echo ahead >> README.md'], {
            cwd: source,
          });
          git(source, ['commit', '-q', '-am', 'ahead']);
          git(source, ['push', '-q', 'origin', 'main']);
          git(checkout, ['fetch', '-q', 'origin']);
          git(source, ['push', '-q', 'origin', '--delete', 'develop']);
          const develop = git(checkout, [
            'rev-parse',
            'refs/remotes/origin/develop',
          ]);
          const head = git(checkout, ['rev-parse', 'HEAD']);

          let reachable = true;
          const test = setup(platform, { reachable: () => reachable });
          test.send.mockImplementation((operation: string) => {
            // The fetch reaches the daemon; it is lost before the pull.
            if (operation === 'worker.git.fetch') reachable = false;
            return Promise.resolve({});
          });
          registerGitHubHandlers(() => null, {
            dispatcher: runtime,
            resolveCaller: () => test.windowCaller,
            gitWriteDispatcher: () =>
              new RoutedGitWriteDispatcher(
                test.route,
                { instruction: test.direct },
                test.request,
              ),
          });
          const pull = handlers.get(IPC_CHANNELS.githubPull);
          if (!pull) throw new Error('github:pull is unregistered');
          const response = (await pull(test.request, {
            projectId,
            worktreeId,
          })) as { failedRepos: unknown[] };

          expect(
            test.send.mock.calls.map(([operation]: unknown[]) => operation),
          ).toEqual(['worker.git.fetch']);
          expect(test.direct).not.toHaveBeenCalled();
          expect(
            git(checkout, ['rev-parse', 'refs/remotes/origin/develop']),
          ).toBe(develop);
          expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(head);
          expect(response.failedRepos).toEqual([
            expect.objectContaining({ status: 'failed' }),
          ]);
        } finally {
          stopPolling();
          handle.mockRestore();
          await runtime.shutdown();
          uninstallRows();
          if (savedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
          else process.env.CANOPY_DATA_DIR = savedDataDir;
          await rm(tmp, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      `${platform} rebase Pull keeps a lost reply's outage and runs no local Git after a conflict`,
      async () => {
        const { registerGitHubHandlers } = await import('../../ipc/github');
        const { stopPolling } = await import('../github-poller');
        const tmp = await mkdtemp(
          path.join(os.tmpdir(), 'canopy-711af-rebase-'),
        );
        const savedDataDir = process.env.CANOPY_DATA_DIR;
        process.env.CANOPY_DATA_DIR = path.join(tmp, 'data');
        const uninstallRows = installDesktopWorktreeRowSource();
        const handlers = new Map<
          string,
          (event: unknown, request: unknown) => Promise<unknown>
        >();
        const handle = jest
          .spyOn(ipcMain, 'handle')
          .mockImplementation((channel, handler) => {
            handlers.set(channel, handler as never);
          });
        const projectId = 'ws-711af-rebase';
        const worktreeId = 'wt-711af-rebase';
        const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
        try {
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [
              {
                id: projectId,
                name: 'Rebase',
                type: 'single-repo',
                color: 'blue',
                collapsed: false,
                order: 0,
              },
            ],
          });
          const source = createRepository(tmp, 'app');
          await writeJson(getWorkspaceConfigPath(projectId), {
            version: 1,
            type: 'single-repo',
            repoPath: source,
          });
          // The checkout and origin/main both change README.md (diverged, so
          // Pull rebases), and develop is gone upstream: a local
          // `git fetch --prune` would drop origin/develop.
          const checkout = getWorkspaceWorktreeDir(projectId, worktreeId);
          const origin = path.join(tmp, 'app.git');
          await mkdir(path.dirname(checkout), { recursive: true });
          execFileSync('git', [
            'clone',
            '-q',
            '-o',
            'origin',
            origin,
            checkout,
          ]);
          git(checkout, ['config', 'core.hooksPath', os.devNull]);
          git(checkout, ['config', 'user.name', 'Canopy Test']);
          git(checkout, ['config', 'user.email', 'test@canopy.example']);
          git(checkout, ['config', 'commit.gpgsign', 'false']);
          execFileSync('sh', ['-c', 'echo mine > README.md'], {
            cwd: checkout,
          });
          git(checkout, ['commit', '-q', '-am', 'mine']);
          execFileSync('sh', ['-c', 'echo theirs > README.md'], {
            cwd: source,
          });
          git(source, ['commit', '-q', '-am', 'theirs']);
          git(source, ['push', '-q', 'origin', 'main']);
          git(checkout, ['fetch', '-q', 'origin']);
          git(source, ['push', '-q', 'origin', '--delete', 'develop']);
          const develop = git(checkout, [
            'rev-parse',
            'refs/remotes/origin/develop',
          ]);

          const test = setup(platform);
          test.send.mockImplementation((operation: string) => {
            if (operation !== 'worker.git.pull') return Promise.resolve({});
            // The daemon's rebase stops on the conflict; its reply is lost.
            try {
              git(checkout, ['rebase', 'origin/main']);
            } catch {
              // The conflict is the point.
            }
            return Promise.reject(lost);
          });
          const rebaseHead = (): string =>
            git(checkout, ['rev-parse', 'REBASE_HEAD']);
          registerGitHubHandlers(() => null, {
            dispatcher: runtime,
            resolveCaller: () => test.windowCaller,
            gitWriteDispatcher: () =>
              new RoutedGitWriteDispatcher(
                test.route,
                { instruction: test.direct },
                test.request,
              ),
          });
          const pull = handlers.get(IPC_CHANNELS.githubPull);
          if (!pull) throw new Error('github:pull is unregistered');
          const response = (await pull(test.request, {
            projectId,
            worktreeId,
          })) as {
            failedRepos: Array<{ error: string }>;
            agentResolutionRepos?: unknown[];
          };

          expect(
            test.send.mock.calls.map(([operation]: unknown[]) => operation),
          ).toEqual(['worker.git.fetch', 'worker.git.pull']);
          expect(test.direct).not.toHaveBeenCalled();
          expect(
            git(checkout, ['rev-parse', 'refs/remotes/origin/develop']),
          ).toBe(develop);
          // The conflicted rebase is left exactly as the daemon left it.
          expect(rebaseHead()).toMatch(/^[0-9a-f]{40}$/);
          expect(response.agentResolutionRepos ?? []).toEqual([]);
          expect(response.failedRepos).toEqual([
            expect.objectContaining({
              error:
                'The Git change may have completed. Check the repository before trying again.',
            }),
          ]);
        } finally {
          stopPolling();
          handle.mockRestore();
          await runtime.shutdown();
          uninstallRows();
          if (savedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
          else process.env.CANOPY_DATA_DIR = savedDataDir;
          await rm(tmp, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );
  }
});
