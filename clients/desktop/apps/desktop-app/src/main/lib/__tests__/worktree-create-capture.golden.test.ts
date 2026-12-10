// CAN-4097 L5-0: pins today's worktree create on unchanged develop, so the
// later legs that move create orchestration into core-runtime can prove
// equivalence. Real Git and the real workspace persistence on a temporary
// data dir, through the routed W5 authority. Ordinary UUID and name claims,
// and a shared repository's plain new-branch, alias-only and cancelled
// creates, stay pinned by the creation boundary golden
// (worktree-creation.integration.test.ts) and are not repeated here.
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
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
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<object>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => mockBotsEnabled,
}));
jest.mock('../../bots/registry-store', () => {
  const actual = jest.requireActual<{ getBotRegistryStore: () => unknown }>(
    '../../bots/registry-store',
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
import {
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
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS, type WorktreeData } from '@canopy/desktop-shared/types';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5CommitLogFileStore } from '../w5-commit-log-file-store';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import * as worktreeGit from '../git';
import { ANIMAL_NAMES, getWorktreeIdClaimPrefix } from '../animals';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesFilePath,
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
import { WorktreeCreationRefusedError } from '../worktree-creation-selection';
import { archiveSingleRepoWorktree } from '../worktree-service';
import { isWorktreePostCreateSetupActive } from '../../services/worktree-setup-runtime-projection';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { IpcAppErrorRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import { isRecord } from '../type-guards';
import {
  dispatchAdvisorWorktreeAction,
  type AdvisorWorktreeActionCall,
} from '../../app-advisor/advisor-worktree-actions';
import { mainAdvisorWorktreeActionHost } from '../../app-advisor/advisor-worktree-action-host';
import { getBotMonitorService } from '../../bots/monitors-host';
import {
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';

const TEST_TIMEOUT_MS = 60_000;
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
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  }, TEST_TIMEOUT_MS);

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
          expect(await getBotMonitorService().list(botId)).toEqual([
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
          expect(await getBotMonitorService().list(botId)).toHaveLength(1);
        } finally {
          mockBotsEnabled = false;
          mockBotRecords.splice(0);
        }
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
