import {
  acquireSplitLock,
  releaseSplitLock,
} from '../services/split-lock-service';
import { useFakeSplitLockKeys } from './split-lock-key-fixture';
import { registerGitHubRepositoriesRouteSuite } from './github-repositories-route-suite';
import { beginExclusiveGitAction } from '../services/git-action-exclusion';
import {
  finishGitActionCancellationScope,
  isGitActionActive,
} from '../ipc/git-action-cancellation';
// CAN-5884: unchanged-handler captures over real local Git worktrees.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  mkdir as fsMkdir,
  rename as fsRename,
  rm as fsRm,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  IPC_CHANNELS,
  SINGLE_REPO_USAGE_REPO_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import type { MergeLocalBranchesResponse } from '@canopy/desktop-shared/types/github';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import type * as CoreModule from '@canopy/core-runtime/node/github/pr-state/hook-state';
import type * as HostModule from '@canopy/core-runtime/node/github/pr-state/host';
import {
  prPollerGuardFor,
  withReadIdentity,
} from '@canopy/core-runtime/node/github/pr-poller-guard';
import type * as MainModule from '../lib/github-pr-hook-state';
import type * as PullRequestRouteAdapterModule from '../canopy-runtime/core-pull-request-route-adapter';
import type * as DaemonAccessModule from '../canopy-runtime/electron-daemon-access';
import type * as DaemonHealthModule from '../canopy-runtime/electron-daemon-health';
import type * as DaemonConnectionModule from '../canopy-runtime/electron-daemon-connection';

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../lib/github-poller', () => ({
  refreshNow: jest.fn(() => Promise.resolve(null)),
  requestRefresh: jest.fn(),
  startPolling: jest.fn(),
  enqueueFastRefresh: jest.fn(),
  enqueueKnownPrFastRefresh: jest.fn(() => Promise.resolve(false)),
  setForegroundWorktree: jest.fn(),
  isPrHookActiveForRepo: jest.fn(() => false),
  suspendTrackingForE2e: jest.fn(),
}));
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../lib/main-process-logging'),
  logMainProcessWarn: jest.fn(),
}));
jest.mock('../lib/github-client', () => ({
  getGitHubClient: jest.fn(() => ({})),
}));
jest.mock('../lib/rebase-resolution-chat', () => ({
  launchRebaseResolutionChat: jest.fn(() =>
    Promise.resolve({ chatId: 'chat-1' }),
  ),
}));
jest.mock('../ipc/preferences', () => ({
  readPreferencesFile: jest.fn(),
}));
jest.mock('../observability', () => ({
  getObservabilityService: jest.fn(() => ({ recordAppDiagnostic: jest.fn() })),
}));

import { registerGitHubHandlers } from '../ipc/github';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import {
  enqueueFastRefresh,
  requestRefresh,
  setForegroundWorktree,
} from '../lib/github-poller';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { registerPrWatchLedgerRouteSuite } from './pr-watch-ledger-route-suite';

jest.setTimeout(120_000);

const SINGLE = 'merge-ws';
let dir: string;
let dataDir: string;
let runtime: DesktopCanopyDispatcher;
let originalDataDir: string | undefined;
let originalGitEnv: [string, string | undefined][];
const sent: { channel: string; payload: unknown }[] = [];
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function commit(path: string, content: string): string {
  writeFileSync(join(path, 'file.txt'), content);
  git(path, ['add', '.']);
  git(path, ['commit', '-qm', content]);
  return git(path, ['rev-parse', 'HEAD']);
}
function fixture(
  id: string,
  temporary = false,
): { source: string; base: string; tip: string } {
  const base = join(dir, id);
  mkdirSync(base);
  git(base, ['init', '-q', '-b', 'main']);
  git(base, ['config', 'user.email', 'merge@example.com']);
  git(base, ['config', 'user.name', 'Merge']);
  commit(base, 'initial');
  const source = join(dataDir, 'workspaces', SINGLE, 'worktrees', id);
  git(base, ['worktree', 'add', '-qb', id, source]);
  const tip = commit(source, 'source');
  if (temporary) git(base, ['checkout', '-qb', 'other']);
  writeJson(join(dataDir, 'workspaces', SINGLE, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: base,
    repos: [],
  });
  writeJson(join(dataDir, 'workspaces', SINGLE, 'worktrees.json'), {
    version: 1,
    worktrees: [
      {
        id,
        name: id,
        branchName: id,
        createdAt: 'now',
        trackedBaseBranch: 'main',
      },
    ],
  });
  return { source, base, tip };
}
/** The worktree ID readers assign to a seeded version 1 row named `name`. */
function worktreeUuid(name: string): string {
  return deriveWorktreeUuid(SINGLE, name, 'now');
}
async function merge(id: string): Promise<MergeLocalBranchesResponse> {
  const handler = mockHandlers.get(IPC_CHANNELS.githubMergeLocalBranches);
  if (!handler) throw new Error('merge handler missing');
  sent.length = 0;
  return (await handler(
    {},
    { projectId: SINGLE, worktreeId: worktreeUuid(id) },
  )) as MergeLocalBranchesResponse;
}
const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};
// The IPC sender check; the route suite swaps in the real derivation.
let resolveCaller: (event: unknown) => CanopyCallerDescriptor = () => caller;
function adoptHostRealmErrors(): () => void {
  const ordinary = Function.prototype[Symbol.hasInstance];
  Object.defineProperty(Error, Symbol.hasInstance, {
    configurable: true,
    value: function (this: unknown, value: unknown): boolean {
      return this === Error
        ? Object.prototype.toString.call(value) === '[object Error]'
        : ordinary.call(this, value);
    },
  });
  return () => {
    Reflect.deleteProperty(Error, Symbol.hasInstance);
  };
}
let restoreErrorRealm = (): void => undefined;

beforeAll(() => {
  restoreErrorRealm = adoptHostRealmErrors();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'merge-golden-')));
  dataDir = join(dir, 'data');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  originalGitEnv = Object.entries(process.env).filter(([key]) =>
    key.startsWith('GIT_'),
  );
  for (const [key] of originalGitEnv) delete process.env[key];
  const config = join(dir, 'gitconfig');
  writeFileSync(
    config,
    '[user]\n\temail = merge@example.com\n\tname = Merge\n',
  );
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: SINGLE,
        name: SINGLE,
        type: 'single-repo',
        color: '#38BDF8',
        collapsed: false,
        order: 0,
      },
    ],
  });
  registerWorkspaceTypes(
    new Map<string, WorkspaceType>([[SINGLE, 'single-repo']]),
  );
  runtime = createDesktopRuntime();
  registerGitHubHandlers(
    () =>
      ({
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            sent.push({ channel, payload });
          },
          isDestroyed: () => false,
          isCrashed: () => false,
          mainFrame: { isDestroyed: () => false, detached: false },
        },
      }) as unknown as BrowserWindow,
    { dispatcher: runtime, resolveCaller: (event) => resolveCaller(event) },
  );
});
afterAll(async () => {
  await runtime.shutdown();
  restoreErrorRealm();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) delete process.env[key];
  for (const [key, value] of originalGitEnv) process.env[key] = value;
  rmSync(dir, { recursive: true, force: true });
});
useFakeSplitLockKeys();
beforeEach(() => {
  jest.mocked(requestRefresh).mockClear();
  jest.mocked(enqueueFastRefresh).mockClear();
});
for (const temporary of [false, true]) {
  it(`merges source into ${temporary ? 'temporary' : 'existing'} base worktree, keeping source unchanged`, async () => {
    const id = temporary ? 'temp-success' : 'existing-success';
    const { source, base, tip } = fixture(id, temporary);
    const beforeWorktrees = git(base, ['worktree', 'list', '--porcelain']);
    expect(await merge(id)).toEqual({
      repos: [
        {
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          repoName: id,
          branchName: id,
          baseBranch: 'main',
          mergeCommitHash: tip,
          status: 'success',
        },
      ],
      skippedRepos: [],
      failedRepos: [],
    });
    expect(git(base, ['rev-parse', 'main'])).toBe(tip);
    expect(git(source, ['rev-parse', 'HEAD'])).toBe(tip);
    expect(git(source, ['branch', '--show-current'])).toBe(id);
    expect(
      git(base, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree ')),
    ).toEqual(
      beforeWorktrees
        .split('\n')
        .filter((line) => line.startsWith('worktree ')),
    );
    expect(requestRefresh).toHaveBeenCalledWith(SINGLE, worktreeUuid(id), true);
    expect(enqueueFastRefresh).toHaveBeenCalledWith(
      SINGLE,
      worktreeUuid(id),
      false,
    );
  });
  it(`aborts conflict in ${temporary ? 'temporary' : 'existing'} base without changing either head or refreshing`, async () => {
    const id = temporary ? 'temp-conflict' : 'existing-conflict';
    const { source, base, tip } = fixture(id);
    const baseTip = commit(base, 'base');
    if (temporary) git(base, ['checkout', '-qb', 'other']);
    const result = await merge(id);
    const anyString: unknown = expect.any(String);
    expect(result).toEqual({
      repos: [],
      skippedRepos: [],
      failedRepos: [
        {
          repoId: SINGLE_REPO_USAGE_REPO_ID,
          repoName: id,
          branchName: id,
          baseBranch: 'main',
          error: anyString,
          status: 'failed',
        },
      ],
    });
    expect(
      result.failedRepos[0]?.error?.replace(
        /^Command failed: .+ (?=merge --no-edit )/,
        'Command failed: <git> ',
      ),
    ).toBe(`Command failed: <git> merge --no-edit ${id}\n`);
    expect(
      isGitActionActive({ projectId: SINGLE, worktreeId: worktreeUuid(id) }),
    ).toBe(false);
    expect(git(base, ['rev-parse', 'main'])).toBe(baseTip);
    expect(git(source, ['rev-parse', 'HEAD'])).toBe(tip);
    expect(git(base, ['status', '--porcelain'])).toBe('');
    expect(
      git(base, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree ')),
    ).toHaveLength(2);
    expect(requestRefresh).not.toHaveBeenCalled();
    expect(enqueueFastRefresh).not.toHaveBeenCalled();
  });
}
it('refuses a dirty base without changing it', async () => {
  const { base } = fixture('dirty-base');
  writeFileSync(join(base, 'untracked.txt'), 'keep');
  expect(await merge('dirty-base')).toEqual({
    repos: [],
    skippedRepos: [],
    failedRepos: [
      {
        repoId: SINGLE_REPO_USAGE_REPO_ID,
        repoName: 'dirty-base',
        branchName: 'dirty-base',
        baseBranch: 'main',
        error:
          'Cannot merge into "main" because its worktree has uncommitted changes',
        status: 'failed',
      },
    ],
  });
  expect(readFileSync(join(base, 'untracked.txt'), 'utf8')).toBe('keep');
});
it('skips an uncommitted source', async () => {
  const { source } = fixture('dirty-source');
  writeFileSync(join(source, 'untracked.txt'), 'keep');
  expect(await merge('dirty-source')).toEqual({
    repos: [],
    failedRepos: [],
    skippedRepos: [
      {
        repoId: SINGLE_REPO_USAGE_REPO_ID,
        repoName: 'dirty-source',
        reason: 'uncommitted_changes',
      },
    ],
  });
});
it('refuses detached HEAD', async () => {
  const { source } = fixture('detached');
  git(source, ['checkout', '-q', '--detach']);
  expect(await merge('detached')).toEqual({
    repos: [],
    skippedRepos: [],
    failedRepos: [
      {
        repoId: SINGLE_REPO_USAGE_REPO_ID,
        repoName: 'detached',
        branchName: 'HEAD',
        error:
          'Cannot merge from detached HEAD. Check out a named branch first.',
        status: 'failed',
      },
    ],
  });
});
it('reports the all-remote refusal without refreshing', async () => {
  const { source } = fixture('remote');
  git(source, ['remote', 'add', 'origin', join(dir, 'absent.git')]);
  await expect(merge('remote')).rejects.toThrow(
    'No local-only repos had committed changes to merge.',
  );
  expect(requestRefresh).not.toHaveBeenCalled();
});
it('skips a source with no commits ahead', async () => {
  const { source } = fixture('no-ahead');
  git(source, ['reset', '--hard', 'main']);
  expect(await merge('no-ahead')).toEqual({
    repos: [],
    failedRepos: [],
    skippedRepos: [
      {
        repoId: SINGLE_REPO_USAGE_REPO_ID,
        repoName: 'no-ahead',
        reason: 'no_commits_ahead',
      },
    ],
  });
});

it('creates a real merge commit on divergent nonconflicting branches', async () => {
  const { source, base, tip } = fixture('merge-commit');
  writeFileSync(join(base, 'base-only'), 'base');
  git(base, ['add', '.']);
  git(base, ['commit', '-qm', 'base-only']);
  const baseTip = git(base, ['rev-parse', 'HEAD']);
  const result = await merge('merge-commit');
  const merged = git(base, ['rev-parse', 'HEAD']);
  expect(result.repos[0]?.mergeCommitHash).toBe(merged);
  expect(git(base, ['rev-parse', 'HEAD^1'])).toBe(baseTip);
  expect(git(base, ['rev-parse', 'HEAD^2'])).toBe(tip);
  expect(git(source, ['rev-parse', 'HEAD'])).toBe(tip);
});
it('skips same or missing tracked base without events', async () => {
  fixture('base-skips');
  for (const [base, reason] of [
    ['base-skips', 'same_branch'],
    ['missing', 'missing_base_branch'],
  ]) {
    writeJson(join(dataDir, 'workspaces', SINGLE, 'worktrees.json'), {
      version: 1,
      worktrees: [
        {
          id: 'base-skips',
          branchName: 'base-skips',
          createdAt: 'now',
          trackedBaseBranch: base,
        },
      ],
    });
    expect(await merge('base-skips')).toEqual({
      repos: [],
      failedRepos: [],
      skippedRepos: [
        { repoId: SINGLE_REPO_USAGE_REPO_ID, repoName: 'base-skips', reason },
      ],
    });
    expect(requestRefresh).not.toHaveBeenCalled();
    expect(enqueueFastRefresh).not.toHaveBeenCalled();
  }
});

it('keeps source Split exclusion and Git-action locking ahead of every merge', async () => {
  const { base } = fixture('locked');
  const tip = git(base, ['rev-parse', 'HEAD']);
  const worktreeId = worktreeUuid('locked');
  await acquireSplitLock(SINGLE, worktreeId);
  try {
    await expect(merge('locked')).rejects.toThrow(
      'This worktree is locked while a Split PR is in progress; running a Git action is unavailable until it finishes.',
    );
  } finally {
    releaseSplitLock(SINGLE, worktreeId);
  }
  const request = { projectId: SINGLE, worktreeId };
  const held = beginExclusiveGitAction(request);
  try {
    await expect(merge('locked')).rejects.toThrow();
  } finally {
    finishGitActionCancellationScope(request, held);
  }
  expect(git(base, ['rev-parse', 'HEAD'])).toBe(tip);
  expect(isGitActionActive(request)).toBe(false);
  expect(requestRefresh).not.toHaveBeenCalled();
});

// CAN-9488: restored from ba690578057^1 (apps/desktop-app/src/main/__tests__/github-pr-state-host-binding-golden.test.ts).
describe('the core PR state module runs only behind its host binding (CAN-4176 PR 5)', () => {
  const PROJECT = 'golden-github-host-binding';
  const HOST_FUNCTIONS = [
    'mkdir',
    'writeFile',
    'rename',
    'rm',
    'getGitHubPrStateDir',
    'getWorktreeDataDir',
    'getExecutionObservabilityIngest',
    'logMainProcessWarn',
    'interpretPrMergeQueueHookSample',
    'readPrMergeQueueSnapshot',
  ] as const;

  const REPO_ROOT = resolve(__dirname, '../../../../..');
  const ADAPTER = 'apps/desktop-app/src/main/lib/github-pr-hook-state.ts';
  // CAN-9912 S3f: the portable poller advance takes the advance's types and
  // ledger source name; the store itself stays injected (never bound there).
  const POLLER_ADVANCE =
    'packages/core-runtime/src/node/github/pr-poller-advance.ts';
  const THIS_FILE =
    'apps/desktop-app/src/main/__tests__/github-merge-local-ipc-golden.test.ts';
  const CORE_DIR = 'packages/core-runtime/src/node/github/pr-state/';
  const SKIP = new Set([
    'node_modules',
    'dist',
    'out',
    'coverage',
    'generated',
  ]);
  const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
  const CORE_SPECIFIER = /['"][^'"]*pr-state\/(?:hook-state|host)['"]/;

  function sourceFiles(dir: string, found: string[]): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) sourceFiles(path, found);
      else if (SOURCE.test(entry.name)) found.push(path);
    }
    return found;
  }

  it('throws a named error from each host function until the host is bound', async () => {
    await jest.isolateModulesAsync(async () => {
      const host: typeof HostModule =
        await import('@canopy/core-runtime/node/github/pr-state/host');
      expect(host.isPrStateHostBound()).toBe(false);
      for (const name of HOST_FUNCTIONS) {
        const call = host[name] as () => unknown;
        expect(call).toThrow(host.PrStateHostUnboundError);
        expect(call).toThrow(`PR state host is not bound: ${name}`);
      }
      const core: typeof CoreModule =
        await import('@canopy/core-runtime/node/github/pr-state/hook-state');
      await expect(
        core.deletePrTrackingState({
          projectId: PROJECT,
          worktreeId: 'unbound-wt',
          repoStorageKey: core.getProjectRepoStorageKey(),
        }),
      ).rejects.toMatchObject({
        name: 'PrStateHostUnboundError',
        message: 'PR state host is not bound: getGitHubPrStateDir',
      });
    });
  });

  it('binds the host when the main-process module loads, before any export runs', async () => {
    await jest.isolateModulesAsync(async () => {
      const host: typeof HostModule =
        await import('@canopy/core-runtime/node/github/pr-state/host');
      expect(host.isPrStateHostBound()).toBe(false);
      const main: typeof MainModule =
        await import('../lib/github-pr-hook-state');
      expect(host.isPrStateHostBound()).toBe(true);
      await expect(
        main.deletePrTrackingState({
          projectId: PROJECT,
          worktreeId: 'bound-wt',
          repoStorageKey: main.getProjectRepoStorageKey(),
        }),
      ).resolves.toBeUndefined();
    });
  });

  it('lets only the main-process module and the poller advance import the core PR state module', () => {
    const importers = [
      ...sourceFiles(join(REPO_ROOT, 'apps'), []),
      ...sourceFiles(join(REPO_ROOT, 'packages'), []),
    ]
      .map((path) => relative(REPO_ROOT, path).split(sep).join('/'))
      .filter((path) => !path.startsWith(CORE_DIR))
      .filter((path) =>
        CORE_SPECIFIER.test(readFileSync(join(REPO_ROOT, path), 'utf8')),
      )
      .sort();
    expect(importers).toEqual([ADAPTER, POLLER_ADVANCE, THIS_FILE].sort());
  });

  it('retries staged PR advance promotion on win32 transient rename errors, surfaces final failure, avoids double-retry behind pr-state-store, and leaves POSIX unchanged (CAN-9912)', async () => {
    const EXPECTED_WIN32_DELAYS = [50, 100, 150, 200, 250, 300, 350, 400, 450];
    const errnoError = (code: string): NodeJS.ErrnoException =>
      Object.assign(new Error(`${code}: simulated rename failure`), { code });

    const seedStagedAdvance = (
      stateDir: string,
      head: string,
    ): {
      projectId: string;
      worktreeId: string;
      repoStorageKey: string;
    } => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'state.next.json'),
        JSON.stringify({
          version: 1,
          branchName: 'feat/win32',
          syncedAt: '2026-12-12T00:00:00.000Z',
          currentPrId: null,
          snapshotCompleteness: {
            includesComments: false,
            includesReviews: false,
            includesReviewComments: false,
          },
        }),
      );
      writeFileSync(
        join(stateDir, 'advance.next.json'),
        JSON.stringify({
          version: 1,
          head,
          current: false,
          previous: false,
        }),
      );
      return {
        projectId: PROJECT,
        worktreeId: 'wt-win32',
        repoStorageKey: 'project-root',
      };
    };

    // 1. win32: fails N times with EPERM/EBUSY then succeeds.
    await jest.isolateModulesAsync(async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'hook-state-w1-')));
      const stateDir = join(
        root,
        'workspaces',
        PROJECT,
        'worktree-data',
        'wt-win32',
        'github-pr',
        'project-root',
      );
      try {
        const location = seedStagedAdvance(stateDir, 'head-retry-ok');
        const failures = ['EPERM', 'EBUSY'];
        const delays: number[] = [];
        let stateRenameCalls = 0;
        const host: typeof HostModule =
          await import('@canopy/core-runtime/node/github/pr-state/host');
        host.bindPrStateHost({
          mkdir: async (path, options) => {
            await fsMkdir(path, options);
          },
          writeFile: async (path, data, encoding) => {
            await fsWriteFile(path, data, encoding);
          },
          rename: async (from, to) => {
            if (to.endsWith('state.json')) {
              stateRenameCalls += 1;
              const code = failures[stateRenameCalls - 1];
              if (code) throw errnoError(code);
            }
            await fsRename(from, to);
          },
          rm: (path, options) => fsRm(path, options),
          promote: () => Promise.reject(new Error('Not used by this case')),
          getGitHubPrStateDir: () => stateDir,
          getWorktreeDataDir: () => join(root, 'worktree-data'),
          getExecutionObservabilityIngest: () => ({
            recordUsageMetricEvent: (): void => undefined,
          }),
          logMainProcessWarn: () => undefined,
          interpretPrMergeQueueHookSample: () => ({
            triggers: [],
            mergeQueue: undefined,
          }),
          readPrMergeQueueSnapshot: () => undefined,
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        });
        const core: typeof CoreModule =
          await import('@canopy/core-runtime/node/github/pr-state/hook-state');
        await core.settlePrTrackingState(location, () =>
          Promise.resolve('head-retry-ok'),
        );
        expect(stateRenameCalls).toBe(3);
        expect(delays).toEqual([50, 100]);
        expect(
          JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')),
        ).toMatchObject({ branchName: 'feat/win32' });
        expect(readdirSync(stateDir)).toEqual(['state.json']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // 2. win32: always fails with EPERM -> 10 attempts, surfaces exact error, staged files stay intact.
    await jest.isolateModulesAsync(async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'hook-state-w2-')));
      const stateDir = join(
        root,
        'workspaces',
        PROJECT,
        'worktree-data',
        'wt-win32',
        'github-pr',
        'project-root',
      );
      try {
        const location = seedStagedAdvance(stateDir, 'head-always-fail');
        const delays: number[] = [];
        let calls = 0;
        const host: typeof HostModule =
          await import('@canopy/core-runtime/node/github/pr-state/host');
        host.bindPrStateHost({
          mkdir: async (path, options) => {
            await fsMkdir(path, options);
          },
          writeFile: async (path, data, encoding) => {
            await fsWriteFile(path, data, encoding);
          },
          rename: () => {
            calls += 1;
            return Promise.reject(errnoError('EPERM'));
          },
          rm: (path, options) => fsRm(path, options),
          promote: () => Promise.reject(new Error('Not used by this case')),
          getGitHubPrStateDir: () => stateDir,
          getWorktreeDataDir: () => join(root, 'worktree-data'),
          getExecutionObservabilityIngest: () => ({
            recordUsageMetricEvent: (): void => undefined,
          }),
          logMainProcessWarn: () => undefined,
          interpretPrMergeQueueHookSample: () => ({
            triggers: [],
            mergeQueue: undefined,
          }),
          readPrMergeQueueSnapshot: () => undefined,
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        });
        const core: typeof CoreModule =
          await import('@canopy/core-runtime/node/github/pr-state/hook-state');
        await expect(
          core.settlePrTrackingState(location, () =>
            Promise.resolve('head-always-fail'),
          ),
        ).rejects.toMatchObject({ code: 'EPERM' });
        expect(calls).toBe(10);
        expect(delays).toEqual(EXPECTED_WIN32_DELAYS);
        expect(readdirSync(stateDir).sort()).toEqual([
          'advance.next.json',
          'state.next.json',
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // 3. win32 stacked with pr-state-store gateway: 10 attempts total (no 10x10 multiplication).
    await jest.isolateModulesAsync(async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'hook-state-w3-')));
      const stateDir = join(
        root,
        'workspaces',
        PROJECT,
        'worktree-data',
        'wt-win32',
        'github-pr',
        'project-root',
      );
      try {
        const location = seedStagedAdvance(stateDir, 'head-stacked-fail');
        const delays: number[] = [];
        let calls = 0;
        const { createGitHubPrStateWriter } =
          await import('@canopy/core-runtime/node/github/pr-state-store');
        const writer = createGitHubPrStateWriter({
          isStateDir: (dir) => dir === stateDir,
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
          rename: () => {
            calls += 1;
            return Promise.reject(errnoError('EBUSY'));
          },
        });
        const host: typeof HostModule =
          await import('@canopy/core-runtime/node/github/pr-state/host');
        host.bindPrStateHost({
          mkdir: (path, options) => writer.mkdir(path, options),
          writeFile: (path, data, encoding) =>
            writer.writeFile(path, data, encoding),
          rename: (from, to) => writer.rename(from, to),
          rm: (path, options) => writer.rm(path, options),
          promote: (set) => writer.promote(set),
          getGitHubPrStateDir: () => stateDir,
          getWorktreeDataDir: () => join(root, 'worktree-data'),
          getExecutionObservabilityIngest: () => ({
            recordUsageMetricEvent: (): void => undefined,
          }),
          logMainProcessWarn: () => undefined,
          interpretPrMergeQueueHookSample: () => ({
            triggers: [],
            mergeQueue: undefined,
          }),
          readPrMergeQueueSnapshot: () => undefined,
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        });
        const core: typeof CoreModule =
          await import('@canopy/core-runtime/node/github/pr-state/hook-state');
        await expect(
          core.settlePrTrackingState(location, () =>
            Promise.resolve('head-stacked-fail'),
          ),
        ).rejects.toMatchObject({ code: 'EBUSY' });
        expect(calls).toBe(10);
        expect(delays).toEqual(EXPECTED_WIN32_DELAYS);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // 4. POSIX (linux): transient EBUSY surfaces immediately on attempt 1 with no retries.
    await jest.isolateModulesAsync(async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'hook-state-p1-')));
      const stateDir = join(
        root,
        'workspaces',
        PROJECT,
        'worktree-data',
        'wt-win32',
        'github-pr',
        'project-root',
      );
      try {
        const location = seedStagedAdvance(stateDir, 'head-posix-fail');
        const delays: number[] = [];
        let calls = 0;
        const host: typeof HostModule =
          await import('@canopy/core-runtime/node/github/pr-state/host');
        host.bindPrStateHost({
          mkdir: async (path, options) => {
            await fsMkdir(path, options);
          },
          writeFile: async (path, data, encoding) => {
            await fsWriteFile(path, data, encoding);
          },
          rename: () => {
            calls += 1;
            return Promise.reject(errnoError('EBUSY'));
          },
          rm: (path, options) => fsRm(path, options),
          promote: () => Promise.reject(new Error('Not used by this case')),
          getGitHubPrStateDir: () => stateDir,
          getWorktreeDataDir: () => join(root, 'worktree-data'),
          getExecutionObservabilityIngest: () => ({
            recordUsageMetricEvent: (): void => undefined,
          }),
          logMainProcessWarn: () => undefined,
          interpretPrMergeQueueHookSample: () => ({
            triggers: [],
            mergeQueue: undefined,
          }),
          readPrMergeQueueSnapshot: () => undefined,
          platform: 'linux',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        });
        const core: typeof CoreModule =
          await import('@canopy/core-runtime/node/github/pr-state/hook-state');
        await expect(
          core.settlePrTrackingState(location, () =>
            Promise.resolve('head-posix-fail'),
          ),
        ).rejects.toMatchObject({ code: 'EBUSY' });
        expect(calls).toBe(1);
        expect(delays).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
  /*
   * CAN-9912 revive, finding C: the real PR state store: `stands` is
   * checked inside its lock, after its awaits and before every write.
   */
  function storeSnapshot(
    state: 'open' | 'closed' | 'merged',
    capturedAt: string,
  ): PersistedPrSnapshotFileV1 {
    return {
      version: 1,
      provider: 'github',
      capturedAt,
      includesComments: false,
      includesReviews: false,
      includesReviewComments: false,
      repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
      branch: {
        currentName: 'feature',
        headRefName: 'feature',
        baseRefName: 'main',
        headSha: 'abc123',
        baseSha: null,
      },
      pr: {
        id: 70,
        number: 7,
        nodeId: null,
        htmlUrl: 'https://github.com/acme/app/pull/7',
        apiUrl: null,
        state,
        isDraft: false,
        title: 'Seven',
        body: '',
        author: null,
        createdAt: '2026-12-17T10:00:00.000Z',
        updatedAt: capturedAt,
        mergedAt: state === 'merged' ? capturedAt : null,
        closedAt: state === 'closed' ? capturedAt : null,
        mergeCommitSha: null,
        mergedBy: null,
        isCrossRepository: false,
        labels: [],
        assignees: [],
        requestedReviewers: [],
      },
      issueComments: [],
      reviews: [],
      reviewComments: [],
    };
  }

  async function withRealStore(
    run: (args: {
      core: typeof CoreModule;
      stateDir: string;
      onWrite: (observer: (path: string) => void) => void;
      /** After the gateway made a write. */
      onWritten: (observer: (path: string) => void) => void;
      /** Each time the gateway validates a path. */
      onValidate: (observer: () => void) => void;
      /** When a staged set starts moving into place. */
      onPromote: (observer: () => void) => void;
      /** Before each filesystem rename; throwing fails that rename. */
      onRename: (observer: (to: string) => void) => void;
    }) => Promise<void>,
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'pr-guard-')));
      const stateDir = join(root, 'w1', 'github-pr', 'project-root');
      const observers: Array<(path: string) => void> = [];
      const written: Array<(path: string) => void> = [];
      const validating: Array<() => void> = [];
      const promoting: Array<() => void> = [];
      const renaming: Array<(to: string) => void> = [];
      try {
        const host: typeof HostModule =
          await import('@canopy/core-runtime/node/github/pr-state/host');
        // The real write gateway, from this module registry, so its guard
        // is the one the store sets.
        const { createGitHubPrStateWriter } =
          await import('@canopy/core-runtime/node/github/pr-state-store');
        const writer = createGitHubPrStateWriter({
          isStateDir: (dir) => {
            for (const observer of validating) observer();
            return dir === stateDir;
          },
          platform: process.platform,
          onWrite: (write) => {
            for (const observer of written) observer(write.path);
          },
          rename: async (from, to) => {
            for (const observer of renaming) observer(to);
            await fsRename(from, to);
          },
        });
        host.bindPrStateHost({
          mkdir: (path, options): Promise<void> => writer.mkdir(path, options),
          writeFile: async (path, data, encoding): Promise<void> => {
            for (const observer of observers) observer(path);
            await writer.writeFile(path, data, encoding);
          },
          rename: async (from, to): Promise<void> => {
            for (const observer of promoting) observer();
            for (const observer of observers) observer(to);
            await writer.rename(from, to);
          },
          rm: (path, options): Promise<void> => writer.rm(path, options),
          promote: async (set): Promise<void> => {
            for (const observer of promoting) observer();
            await writer.promote(set);
          },
          getGitHubPrStateDir: (): string => stateDir,
          getWorktreeDataDir: (): string => join(root, 'w1'),
          getExecutionObservabilityIngest: () => ({
            recordUsageMetricEvent: (): void => undefined,
          }),
          logMainProcessWarn: (): void => undefined,
          interpretPrMergeQueueHookSample: () => ({
            triggers: [],
            mergeQueue: undefined,
          }),
          readPrMergeQueueSnapshot: (): undefined => undefined,
          platform: process.platform,
        });
        const core: typeof CoreModule =
          await import('@canopy/core-runtime/node/github/pr-state/hook-state');
        await run({
          core,
          stateDir,
          onWrite: (observer) => observers.push(observer),
          onWritten: (observer) => written.push(observer),
          onValidate: (observer) => validating.push(observer),
          onPromote: (observer) => promoting.push(observer),
          onRename: (observer) => renaming.push(observer),
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  const LOCATION = {
    projectId: 'p1',
    worktreeId: 'w1',
    repoStorageKey: 'project-root',
    branchName: 'feature',
  };

  it.each(['ledger', 'direct'])(
    'recovers a %s merge superseded during promotion without repeating hooks or retargets',
    async (path) => {
      await withRealStore(async ({ core, onWritten }) => {
        await core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
        });
        let generation = 1;
        const writes: string[] = [];
        const accept = jest.fn(() => Promise.resolve());
        const observe = (
          sample: number,
        ): ReturnType<typeof core.advancePrTrackingState> =>
          core.advancePrTrackingState({
            ...LOCATION,
            currentSnapshot: storeSnapshot(
              'merged',
              '2026-12-17T11:30:00.000Z',
            ),
            stands: () => sample === generation,
            commit:
              path === 'ledger'
                ? {
                    accept,
                    committedHead: (): Promise<null> => Promise.resolve(null),
                  }
                : undefined,
            retarget: {
              authenticationScope: 'account',
              apply: (snapshot): Promise<void> => {
                if (sample === generation)
                  writes.push(snapshot.branch.baseRefName);
                return Promise.resolve();
              },
            },
          });
        onWritten((file) => {
          if (file.endsWith('current.json')) generation = 2;
        });
        expect((await observe(1)).triggers).toContain('pr:merged');
        expect(writes).toEqual([]);
        expect((await observe(2)).triggers).toEqual([]);
        expect((await observe(2)).triggers).toEqual([]);
        expect(writes).toEqual(['main']);
        expect(accept).toHaveBeenCalledTimes(path === 'ledger' ? 1 : 0);
      });
    },
  );

  it('C: the store makes no state directory once the guard fell before its lock', async () => {
    await withRealStore(async ({ core, stateDir }) => {
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
          stands: () => false,
        }),
      ).rejects.toThrow('The PR read no longer stands');
      expect(existsSync(stateDir)).toBe(false);
    });
  });

  it('C: the store writes no tracking file once the guard falls while the observer runs', async () => {
    await withRealStore(async ({ core, stateDir }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      const before = readFileSync(join(stateDir, 'current.json'), 'utf8');
      let stands = true;
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
          observe: () => {
            stands = false;
            return Promise.resolve();
          },
          stands: () => stands,
        }),
      ).rejects.toThrow('The PR read no longer stands');
      expect(readFileSync(join(stateDir, 'current.json'), 'utf8')).toBe(before);
    });
  });

  it('C: the store writes no staging marker once the guard falls while it stages, and leaves no staging', async () => {
    await withRealStore(async ({ core, stateDir, onWrite }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      const before = readFileSync(join(stateDir, 'current.json'), 'utf8');
      let stands = true;
      onWrite((path) => {
        if (path.endsWith('.next.json')) stands = false;
      });
      const accepted: unknown[] = [];
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
          commit: {
            committedHead: () => Promise.resolve(null),
            accept: (advance) => {
              accepted.push(advance);
              return Promise.resolve();
            },
          },
          stands: () => stands,
        }),
      ).rejects.toThrow('The PR read no longer stands');
      expect(accepted).toEqual([]);
      // No marker: the staging is never promoted, and the gateway refused
      // its removal under the fallen guard.
      expect(readdirSync(stateDir)).not.toContain('advance.next.json');
      expect(readFileSync(join(stateDir, 'current.json'), 'utf8')).toBe(before);
      // The next advance's settlement discards it.
      stands = true;
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
        committedHead: () => Promise.resolve(null),
      });
      expect(
        readdirSync(stateDir).filter((name) => name.endsWith('.next.json')),
      ).toEqual([]);
    });
  });

  it('C: a switch while a canonical file set is validated and staged changes no canonical file and leaves nothing aside', async () => {
    await withRealStore(async ({ core, stateDir, onWrite }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      const before = readdirSync(stateDir)
        .sort()
        .map((name) => [name, readFileSync(join(stateDir, name), 'utf8')]);
      let stands = true;
      onWrite((path) => {
        // The switch lands while the set's first file is written.
        if (path.endsWith('state.direct.json') || path.endsWith('state.json'))
          stands = false;
      });
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
          stands: () => stands,
        }),
      ).rejects.toThrow('The PR read no longer stands');
      expect(
        readdirSync(stateDir)
          .sort()
          .map((name) => [name, readFileSync(join(stateDir, name), 'utf8')]),
      ).toEqual(before);
    });
  });

  it('C: a canonical file set the guard let through completes as a whole', async () => {
    await withRealStore(async ({ core, stateDir, onWritten }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      let stands = true;
      onWritten((path) => {
        // The switch lands once the set was let through and starts moving.
        if (path.endsWith('direct.next.json')) stands = false;
      });
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
        stands: () => stands,
      });
      expect(
        JSON.parse(readFileSync(join(stateDir, 'current.json'), 'utf8')),
      ).toMatchObject({ pr: { state: 'closed' } });
      expect(
        JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')),
      ).toMatchObject({ branchName: 'feature' });
      expect(
        readdirSync(stateDir).filter((name) => name.includes('direct')),
      ).toEqual([]);
    });
  });

  // The real poller guard: an account switch fails the read's identity, a
  // removal fails the worktree guard.
  function realGuard(kind: 'switch' | 'remove'): {
    guard: () => boolean;
    fall: () => void;
  } {
    let identity = 'account-a';
    let removalPending = false;
    const entry = { createdAt: '2026-12-17T10:00:00.000Z' };
    const worktree = prPollerGuardFor(
      {
        isStopped: () => false,
        trackedEntry: () => entry,
        isRemovalPending: () => removalPending,
        removalGeneration: () => 0,
      },
      'p1',
      'w1',
      entry,
      entry.createdAt,
      0,
    );
    const guard = withReadIdentity(
      worktree,
      (read: { account: string }) => read.account === identity,
      { account: 'account-a', remote: true },
    );
    return {
      guard,
      fall: () => {
        if (kind === 'switch') identity = 'account-b';
        else removalPending = true;
      },
    };
  }

  it.each(['switch', 'remove'] as const)(
    'C: an account %s while the gateway validates a staged set before moving it changes no canonical file',
    async (kind) => {
      await withRealStore(async ({ core, stateDir, onPromote, onValidate }) => {
        await core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
        });
        const before = readdirSync(stateDir)
          .sort()
          .map((name) => [name, readFileSync(join(stateDir, name), 'utf8')]);
        const { guard, fall } = realGuard(kind);
        let promoting = false;
        onPromote(() => {
          promoting = true;
        });
        let validations = 0;
        onValidate(() => {
          // The marker and three source/destination pairs, through the last destination.
          if (promoting && ++validations === 7) fall();
        });
        await expect(
          core.advancePrTrackingState({
            ...LOCATION,
            currentSnapshot: storeSnapshot(
              'closed',
              '2026-12-17T11:30:00.000Z',
            ),
            stands: guard,
          }),
        ).rejects.toThrow('The PR read no longer stands');
        expect(promoting).toBe(true);
        expect(
          readdirSync(stateDir)
            .sort()
            .map((name) => [name, readFileSync(join(stateDir, name), 'utf8')]),
        ).toEqual(before);
      });
    },
  );

  it('keeps recovery pending if a required staged snapshot disappears before its move', async () => {
    await withRealStore(async ({ core, stateDir, onRename }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      onRename((to) => {
        if (to.endsWith('current.json'))
          rmSync(join(stateDir, 'current.direct.json'), { force: true });
      });
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
          stands: () => true,
        }),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        core.settlePrTrackingState(LOCATION, () => Promise.resolve(null)),
      ).rejects.toThrow();
      expect(readdirSync(stateDir)).toContain('direct.next.json');
    });
  });

  it('retains the promoted previous snapshot across two attempts to recover a torn direct marker', async () => {
    await withRealStore(async ({ core, stateDir, onRename }) => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'direct.next.json'), '{');
      for (const name of ['state', 'previous', 'current'])
        writeFileSync(
          join(stateDir, name + '.direct.json'),
          JSON.stringify({ name }),
        );
      let fail = true;
      onRename((to) => {
        if (fail && to.endsWith('current.json')) {
          fail = false;
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      });
      const recover = (): Promise<void> =>
        core.settlePrTrackingState(LOCATION, () => Promise.resolve(null));
      await expect(recover()).rejects.toMatchObject({ code: 'EIO' });
      await recover();
      expect(
        JSON.parse(readFileSync(join(stateDir, 'previous.json'), 'utf8')),
      ).toEqual({ name: 'previous' });
    });
  });

  it('C: a let-through set whose last move fails is finished before the next advance reads it', async () => {
    await withRealStore(async ({ core, stateDir, onRename }) => {
      await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('open', '2026-12-17T11:00:00.000Z'),
      });
      const opened = readFileSync(join(stateDir, 'current.json'), 'utf8');
      let fail = true;
      onRename((to) => {
        if (fail && to.endsWith('current.json')) {
          fail = false;
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      });
      await expect(
        core.advancePrTrackingState({
          ...LOCATION,
          currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
          stands: () => true,
        }),
      ).rejects.toMatchObject({ code: 'EIO' });
      // Mixed on disk, and recorded for settlement.
      expect(readdirSync(stateDir)).toContain('direct.next.json');
      // The next advance settles it first, so its baseline is the whole set.
      const next = await core.advancePrTrackingState({
        ...LOCATION,
        currentSnapshot: storeSnapshot('closed', '2026-12-17T11:30:00.000Z'),
        stands: () => true,
      });
      expect(next.triggers).toEqual([]);
      expect(
        JSON.parse(readFileSync(join(stateDir, 'previous.json'), 'utf8')),
      ).toMatchObject({ pr: { state: 'closed' } });
      expect(readFileSync(join(stateDir, 'previous.json'), 'utf8')).not.toBe(
        opened,
      );
      expect(
        readdirSync(stateDir).filter((name) => name.includes('direct')),
      ).toEqual([]);
    });
  });
});

// CAN-9913 PR 7.11o: core.pullRequest.get, .list and .mergeQueue.get from
// this computer's own windows (window IPC and the main renderer relay) fail
// closed. A latched or unreachable daemon, a host setup failure, a session
// that closes under the read and a lapsed lease refuse as unavailable with
// nothing read in process. A read inside a GitHub projection, a daemon with no
// GitHub credential (core.pullRequest.notAuthenticated), and every other
// caller, a Remote Control bridge included, keep today's path.
describe('pull request reads fail closed for local windows (CAN-9913 PR 7.11o)', () => {
  type Adapter = typeof PullRequestRouteAdapterModule;
  type Access = typeof DaemonAccessModule;
  type Health = typeof DaemonHealthModule;
  type Connection = typeof DaemonConnectionModule;
  const unavailable = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const OPERATIONS = [
    'core.pullRequest.get',
    'core.pullRequest.list',
    'core.pullRequest.mergeQueue.get',
  ] as const;
  const spies: jest.SpyInstance[] = [];
  let adapter: Adapter;
  let access: Access;
  let health: ReturnType<Health['getElectronDaemonHealth']>;
  let connection: Connection;
  let noteFallback: jest.SpyInstance;
  const local = {
    'core.pullRequest.get': jest.fn(() => ({ pullRequestId: 'in-process' })),
    'core.pullRequest.list': jest.fn(() => ({ items: [], nextCursor: null })),
    'core.pullRequest.mergeQueue.get': jest.fn(() => ({ entries: [] })),
  };
  const windowCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7111',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.pullRequest.read'],
  };
  const relayCaller: CanopyCallerDescriptor = {
    ...windowCaller,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:7111',
  };
  const bridgeCaller: CanopyCallerDescriptor = {
    ...windowCaller,
    principalId: 'remote-device:controller-7111',
    clientInstanceId: 'remote-bridge:7111',
  };

  function reads(): Record<
    (typeof OPERATIONS)[number],
    (caller: CanopyCallerDescriptor) => Promise<unknown>
  > {
    const routed = adapter.routePullRequestReadsToDaemon({
      queries: local,
    } as never) as unknown as {
      queries: Record<
        (typeof OPERATIONS)[number],
        (params: unknown, context: unknown) => Promise<unknown>
      >;
    };
    const context = (caller: CanopyCallerDescriptor): unknown => ({
      caller,
      signal: new AbortController().signal,
    });
    return {
      'core.pullRequest.get': (caller) =>
        routed.queries['core.pullRequest.get'](
          { pullRequestId: 'pr-711o', refresh: false },
          context(caller),
        ),
      'core.pullRequest.list': (caller) =>
        routed.queries['core.pullRequest.list'](
          {
            integrationId: 'github',
            repositoryId: 'repo-711o',
            states: ['open'],
            cursor: null,
            limit: 10,
          },
          context(caller),
        ),
      'core.pullRequest.mergeQueue.get': (caller) =>
        routed.queries['core.pullRequest.mergeQueue.get'](
          { repository: 'owner/repo', baseBranch: 'main' },
          context(caller),
        ),
    };
  }
  const inProcessCalls = (): number =>
    Object.values(local).reduce((sum, read) => sum + read.mock.calls.length, 0);

  function hostResolves(): void {
    spies.push(
      jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
        authorityId: 'daemon-authority',
        canonicalDataRoot: dataDir,
      }),
    );
  }
  function connections(get: jest.Mock): void {
    spies.push(
      jest
        .spyOn(access, 'getElectronDaemonConnections')
        .mockReturnValue({ get } as unknown as ReturnType<
          Access['getElectronDaemonConnections']
        >),
    );
  }
  function session(
    query: jest.Mock,
    signal: AbortSignal = new AbortController().signal,
  ): void {
    hostResolves();
    connections(jest.fn(() => Promise.resolve({ client: { query, signal } })));
  }
  async function refusal(payload: {
    kind: string;
    code?: string;
    message: string;
  }): Promise<Error> {
    const { CanopyClientError } = await import('@canopy/core-client');
    return new CanopyClientError({
      ...payload,
      retry: { kind: 'never' },
    } as never);
  }

  beforeAll(async () => {
    adapter = await import('../canopy-runtime/core-pull-request-route-adapter');
    access = await import('../canopy-runtime/electron-daemon-access');
    health = (
      await import('../canopy-runtime/electron-daemon-health')
    ).getElectronDaemonHealth();
    connection = await import('../canopy-runtime/electron-daemon-connection');
  });
  beforeEach(() => {
    Object.values(local).forEach((read) => read.mockClear());
    noteFallback = jest.spyOn(health, 'noteFallback');
    spies.push(
      noteFallback,
      jest.spyOn(health, 'isLatched').mockReturnValue(false),
    );
  });
  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore());
  });

  it('refuses a window and a main relay caller as unavailable on a latched daemon, before any dial or in-process read', async () => {
    spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(true));
    const get = jest.fn();
    connections(get);
    for (const caller of [windowCaller, relayCaller]) {
      for (const operation of OPERATIONS) {
        await expect(reads()[operation](caller)).rejects.toMatchObject(
          unavailable,
        );
      }
    }
    expect(get).not.toHaveBeenCalled();
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable on an unreachable daemon (dial failure), with no in-process read', async () => {
    hostResolves();
    const get = jest.fn(() =>
      Promise.reject(
        connection.markUnreachable(new Error('dial failed'), 'connect_timeout'),
      ),
    );
    connections(get);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(get).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(noteFallback).toHaveBeenCalledWith(
      'pull_request_reads',
      'connect_timeout',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable when the daemon host is unavailable, with no in-process read', async () => {
    spies.push(
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host')),
    );
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(noteFallback).toHaveBeenCalledWith(
      'pull_request_reads',
      'host_unavailable',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable when the session closes under the read, with no in-process read', async () => {
    const dropped = new AbortController();
    const query = jest.fn(() => {
      dropped.abort();
      return Promise.reject(new Error('socket closed'));
    });
    session(query, dropped.signal);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(noteFallback).toHaveBeenCalledWith(
      'pull_request_reads',
      'connection_lost',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable on a lapsed lease, with no in-process read', async () => {
    const lapsed = await refusal({
      kind: 'not_found',
      code: 'core.client.lease.notFound',
      message: 'The client lease has lapsed.',
    });
    const query = jest.fn(() => Promise.reject(lapsed));
    session(query);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable on the code-free lease-required refusal, with no in-process read', async () => {
    const lapsed = await refusal({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
    });
    const query = jest.fn(() => Promise.reject(lapsed));
    session(query);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(inProcessCalls()).toBe(0);
  });

  // A page read with a cursor the daemon minted takes the daemon-only path; it
  // fails closed the same way as the first page.
  async function cursorPage(outage: () => void): Promise<unknown> {
    const routed = adapter.routePullRequestReadsToDaemon({
      queries: local,
    } as never) as unknown as {
      queries: Record<
        'core.pullRequest.list',
        (params: unknown, context: unknown) => Promise<unknown>
      >;
    };
    const list = (cursor: string | null): Promise<unknown> =>
      routed.queries['core.pullRequest.list'](
        {
          integrationId: 'github',
          repositoryId: 'repo-711o',
          states: ['open'],
          cursor,
          limit: 10,
        },
        { caller: windowCaller, signal: new AbortController().signal },
      );
    session(
      jest.fn(() =>
        Promise.resolve({ items: [], nextCursor: 'daemon-cursor-711o' }),
      ),
    );
    await list(null);
    outage();
    return list('daemon-cursor-711o');
  }

  it('refuses a daemon-cursor page as unavailable on a latched daemon, before any dial or in-process read', async () => {
    const get = jest.fn();
    await expect(
      cursorPage(() => {
        spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(true));
        connections(get);
      }),
    ).rejects.toMatchObject(unavailable);
    expect(get).not.toHaveBeenCalled();
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a daemon-cursor page as unavailable on an unreachable daemon, with no in-process read', async () => {
    const get = jest.fn(() =>
      Promise.reject(
        connection.markUnreachable(new Error('dial failed'), 'connect_timeout'),
      ),
    );
    await expect(cursorPage(() => connections(get))).rejects.toMatchObject(
      unavailable,
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(noteFallback).toHaveBeenCalledWith(
      'pull_request_reads',
      'connect_timeout',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('still reads in process where the daemon has no GitHub credential (core.pullRequest.notAuthenticated)', async () => {
    const unauthenticated = await refusal({
      kind: 'failed_precondition',
      code: 'core.pullRequest.notAuthenticated',
      message: 'GitHub is not connected on the daemon.',
    });
    const query = jest.fn(() => Promise.reject(unauthenticated));
    session(query);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).resolves.toBeDefined();
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(inProcessCalls()).toBe(3);
  });

  it("keeps a Remote Control bridge caller on today's path: a latched daemon still reads in process", async () => {
    spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(true));
    const get = jest.fn();
    connections(get);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](bridgeCaller)).resolves.toBeDefined();
    }
    expect(get).not.toHaveBeenCalled();
    expect(inProcessCalls()).toBe(3);
  });

  it('selects Windows hosts too, so the refusal holds on win32', async () => {
    const { DAEMON_PULL_REQUEST_READ_PLATFORMS } =
      await import('../lib/daemon-pull-request-route');
    expect(DAEMON_PULL_REQUEST_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });
});

// CAN-9912 L6: github:list-user-repos and main's resource.list GitHub port
// read core-daemon's listing only.
registerGitHubRepositoriesRouteSuite({
  listUserRepos: () => {
    const handler = mockHandlers.get(IPC_CHANNELS.githubListUserRepos);
    if (!handler) throw new Error('github:list-user-repos is not registered.');
    return handler;
  },
  runtime: () => runtime,
  setResolveCaller: (resolve) => {
    resolveCaller = resolve ?? ((): CanopyCallerDescriptor => caller);
  },
});
// CAN-9912 L6 P0: the poller's refresh ledger goes to core-daemon only.
registerPrWatchLedgerRouteSuite();

// CAN-9912 L6: the renderer fires github:set-foreground-worktree without
// awaiting it, so a core-daemon refusal resolves void and logs once per change.
it('resolves github:set-foreground-worktree when core-daemon refuses, logging once per change', async () => {
  const handler = mockHandlers.get(IPC_CHANNELS.githubSetForegroundWorktree);
  if (!handler) throw new Error('github:set-foreground-worktree is missing.');
  const select = jest.mocked(setForegroundWorktree);
  const warn = jest.mocked(logMainProcessWarn);
  warn.mockClear();
  const request = { projectId: SINGLE, worktreeId: worktreeUuid('focus') };
  try {
    select.mockRejectedValue(new Error('daemon latched'));
    for (let call = 0; call < 3; call += 1) {
      await expect(handler({}, request)).resolves.toBeUndefined();
    }
    await expect(
      handler({}, { projectId: null, worktreeId: null }),
    ).resolves.toBeUndefined();
    expect(select).toHaveBeenCalledWith(SINGLE, request.worktreeId);
    expect(select).toHaveBeenCalledWith(null, null);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('core-daemon'), {
      error: 'daemon latched',
    });

    select.mockRejectedValue(new Error('data root mismatch'));
    await expect(handler({}, request)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);

    select.mockResolvedValue(undefined);
    await expect(handler({}, request)).resolves.toBeUndefined();
    select.mockRejectedValue(new Error('data root mismatch'));
    await expect(handler({}, request)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  } finally {
    select.mockReset();
  }
});
