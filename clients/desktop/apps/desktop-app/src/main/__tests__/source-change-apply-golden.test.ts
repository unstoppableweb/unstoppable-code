import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-5940 D1: captured before changing source-change apply's Git route.
import { execFileSync, type ExecFileOptions } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import type * as Util from 'node:util';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { writeLocalLabsChoices } from '@canopy/core-platform/local-sandbox/labs-choice';
import { createLocalSandboxStore } from '@canopy/core-platform/local-sandbox/store';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
const mockSent: { channel: string; payload: unknown }[] = [];
jest.mock('../lib/window-send', () => ({
  sendToWindow: (_window: unknown, channel: string, payload: unknown): number =>
    mockSent.push({ channel, payload }),
}));
let mockPruneStarted = Promise.withResolvers<void>();
const mockCommands: {
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}[] = [];
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof ChildProcess>('node:child_process');
  const { promisify } = jest.requireActual<typeof Util>('node:util');
  const execFile = jest.fn(actual.execFile);
  Object.defineProperty(execFile, promisify.custom, {
    value: (
      command: string,
      args: string[],
      options: ExecFileOptions,
    ): Promise<unknown> => {
      mockCommands.push({
        args,
        cwd: options.cwd?.toString(),
        env: options.env,
      });
      if (args.join(' ') === 'worktree prune') mockPruneStarted.resolve();
      return promisify(actual.execFile)(command, args, options);
    },
  });
  return { ...actual, execFile };
});
const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    name: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): typeof mockHandlers => mockHandlers.set(name, handler),
}));
jest.mock('../lib/project-worktree-runtime', () => ({
  startProjectWorktreePostCreateSetup: jest.fn(),
}));
jest.mock('../lib/workspace-worktree-runtime', () => ({
  startWorkspaceWorktreePostCreateSetup: jest.fn(),
  startWorkspaceRepoSetupAndDiscovery: jest.fn(),
  resolveWorkspaceWorktreeBranchName: jest.fn(() => Promise.resolve('task')),
}));
jest.mock('../lib/workspace-reference-repo-poller', () => ({
  requestRefresh: jest.fn(),
  startPolling: jest.fn(),
  stopPolling: jest.fn(),
}));
jest.mock('../lib/org-member-multi-repo-sync-deps', () => ({
  getOrgMemberMultiRepoSync: (): {
    applySourceChanges(
      id: string,
      request: unknown,
      run: () => Promise<unknown>,
    ): Promise<unknown>;
  } => ({
    applySourceChanges: (
      _id: string,
      _request: unknown,
      run: () => Promise<unknown>,
    ): Promise<unknown> => run(),
  }),
}));

import { createDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { registerProjectHandlers } from '../ipc/projects';
import { registerWorkspaceHandlers } from '../ipc/workspaces';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { createWorktree, removeWorktree, pruneWorktrees } from '../lib/git';
import * as gitEffects from '../lib/git';
import * as animals from '../lib/animals';
import {
  registerUserEnvironmentInjector,
  registerSecretsEnvInjector,
} from '@canopy/execution-engine/pipelines/config-paths';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { controllerRemoteUrl } from '../remote-control/host/controller-remote-urls';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type {
  ProjectsLoadResult,
  WorkspaceReadRevisions,
} from '@canopy/desktop-shared/workspace-read-revisions';
import * as codeGraphBaseManager from '../lib/code-graph-base-manager';
import * as githubPoller from '../lib/github-poller';
import { getWorkspaceDir } from '../lib/paths';
import { projectsLoadRevisions } from '../lib/projects-load-revisions';
import { __resetSidebarItemsStateForTests } from '../lib/sidebar-items';
import * as worktreesFileWatcher from '../lib/worktrees-file-watcher';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import * as workspaceVisibility from '@canopy/desktop-shared/lib/workspace-visibility';
const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'source-golden',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
};
let root: string;
let data: string;
let runtime: ReturnType<typeof createDesktopRuntime>;
let saved: NodeJS.ProcessEnv;
let savedForTest: NodeJS.ProcessEnv;
function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env))
    if (!(key in snapshot)) delete process.env[key];
  Object.assign(process.env, snapshot);
}
function git(cwd: string, args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_INDEX_FILE;
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env,
  }).trim();
}

// The seeded existing target: its ID is its UUID, its checkout and branch its name.
const TASK_ID = 'c0ffee00-1234-4abc-8def-0123456789ab';
function json(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function repo(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  git(path, ['init', '-qb', 'main']);
  git(path, ['config', 'user.name', 'Golden']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  json(join(path, 'canopy.json'), { version: 1, repos: [] });
  writeFileSync(join(path, '.gitignore'), 'repos/\n');
  git(path, ['add', '.']);
  git(path, ['commit', '-qm', 'initial']);
  return path;
}
async function ipc(channel: string, request: unknown): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error('missing handler');
  return handler({}, request);
}
let closeW5Store: (() => Promise<void>) | undefined;
let observeNewTarget: ((contents: string) => Promise<void>) | undefined;

const newTargetRegistry = z.object({
  worktrees: z.array(
    z.object({
      uuid: z.string(),
      displayName: z.string(),
      createdAt: z.string(),
    }),
  ),
});

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'source-apply-golden-')));
  data = join(root, 'data');
  saved = { ...process.env };
  process.env.CANOPY_DATA_DIR = data;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const window = new BrowserWindow();
  runtime = createDesktopRuntime();
  registerProjectHandlers(
    () => window,
    runtime,
    () => caller,
  );
  registerWorkspaceHandlers(() => window, {
    dispatcher: runtime,
    resolveCaller: () => caller,
  });
  registerWorkspaceTypes(
    new Map([
      ['single', 'single-repo'],
      ['multi', 'multi-repo'],
    ]),
  );
  json(join(data, 'workspaces/index.json'), {
    version: 1,
    workspaces: [
      { id: 'single', name: 'Single', type: 'single-repo' },
      { id: 'multi', name: 'Multi', type: 'multi-repo' },
    ],
  });
  closeW5Store = await installRoutedW5GoldenStore({
    wrapTransport: (transport) => ({
      ...transport,
      async commit(request): ReturnType<typeof transport.commit> {
        if (observeNewTarget) {
          for (const file of request.files) {
            if (file.target.kind === 'worktrees' && file.contents !== null)
              await observeNewTarget(file.contents);
          }
        }
        return transport.commit(request);
      },
    }),
  });
});
afterAll(async () => {
  await closeW5Store?.();
  await settleDetachedWork();
  await runtime?.shutdown();
  restoreEnv(saved);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  savedForTest = { ...process.env };
});
// A test's environment changes end with it, even when it times out before
// its own cleanup runs; otherwise later cases' Git calls hit its repository.
afterEach(() => {
  registerUserEnvironmentInjector(null);
  registerSecretsEnvInjector(null);
  restoreEnv(savedForTest);
});
it.each(['single', 'multi'] as const)(
  'pins %s existing-target IPC response and applied event bytes',
  async (id) => {
    const source = repo(id);
    const checkout = join(data, 'workspaces', id, 'worktrees/task');
    git(source, ['worktree', 'add', '-qb', 'task', checkout]);
    json(join(data, 'workspaces', id, 'workspace.json'), {
      version: 1,
      type: id === 'single' ? 'single-repo' : 'multi-repo',
      repoPath: id === 'single' ? source : undefined,
      sourceRepoPath: id === 'multi' ? source : undefined,
      repos: [],
    });
    json(join(data, 'workspaces', id, 'worktrees.json'), {
      version: 2,
      worktrees: [
        {
          uuid: TASK_ID,
          displayName: 'task',
          branchName: 'task',
          createdAt: 'now',
        },
      ],
    });
    const request = {
      [id === 'single' ? 'projectId' : 'workspaceId']: id,
      clientRequestId: 'capture-1',
      target: { mode: 'existing', worktreeId: TASK_ID },
      ...(id === 'single'
        ? { scripts: { test: 'echo test' } }
        : { workspaceScripts: { test: 'echo test' } }),
    };
    mockSent.length = 0;
    const response = await ipc(
      id === 'single'
        ? IPC_CHANNELS.projectApplySourceChanges
        : IPC_CHANNELS.workspaceApplySourceChanges,
      request,
    );
    expect(JSON.stringify(response)).toBe(
      JSON.stringify({
        worktreeId: TASK_ID,
        branchName: 'task',
        createdWorktree: false,
        ...(id === 'multi' ? { localRepoBindingsUpdated: false } : {}),
        referenceRepoPath: source,
      }),
    );
    expect(JSON.stringify(mockSent)).toBe(
      JSON.stringify([
        {
          channel:
            id === 'single'
              ? IPC_CHANNELS.projectSourceChangesApplied
              : IPC_CHANNELS.workspaceSourceChangesApplied,
          payload: {
            clientRequestId: 'capture-1',
            [id === 'single' ? 'projectId' : 'workspaceId']: id,
            worktreeId: TASK_ID,
            branchName: 'task',
            createdWorktree: false,
          },
        },
      ]),
    );
    const manifest: unknown = JSON.parse(
      readFileSync(join(checkout, 'canopy.json'), 'utf8'),
    );
    expect(manifest).toHaveProperty('scripts', { test: 'echo test' });
    await expect(
      ipc(
        id === 'single'
          ? IPC_CHANNELS.projectApplySourceChanges
          : IPC_CHANNELS.workspaceApplySourceChanges,
        { ...request, target: { mode: 'existing', worktreeId: 'absent' } },
      ),
    ).rejects.toMatchObject({
      message: 'Project worktree absent was not found',
    });
  },
);
// Every step spawns Git, so on a loaded CI shard this case alone outlasts
// Jest's 5 s default.
it('preserves create/remove/prune effects, branch reuse and hook suppression', async () => {
  const source = repo('effects');
  const target = join(root, 'checkout');
  const marker = join(root, 'hook');
  writeFileSync(
    join(source, '.git/hooks/post-checkout'),
    `#!/bin/sh\necho ran > '${marker}'\n`,
    { mode: 0o755 },
  );
  Object.assign(process.env, {
    GIT_DIR: join(source, '.git'),
    GIT_INDEX_FILE: join(source, '.git/index'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'canopy.golden',
    GIT_CONFIG_VALUE_0: 'inherited',
    GIT_TERMINAL_PROMPT: '1',
    GCM_INTERACTIVE: 'always',
  });
  registerUserEnvironmentInjector(() => ({ CANOPY_GOLDEN_USER: 'excluded' }));
  registerSecretsEnvInjector(() => ({ CANOPY_GOLDEN_SECRET: 'excluded' }));
  mockCommands.length = 0;
  expect(await createWorktree(source, target, 'task')).toBe('task');
  expect(git(target, ['branch', '--show-current'])).toBe('task');
  await removeWorktree(source, target);
  await pruneWorktrees(source);
  expect(await createWorktree(source, target, 'task')).toBe('task');
  await removeWorktree(source, target);
  expect(() => readFileSync(marker)).toThrow();
  const writes = mockCommands.filter(
    ({ args }) => args.includes('worktree') && !args.includes('list'),
  );
  expect(writes.map(({ args, cwd }) => ({ args, cwd }))).toEqual([
    {
      args: [
        '-c',
        'core.hooksPath=/dev/null',
        'worktree',
        'add',
        '-b',
        'task',
        target,
      ],
      cwd: source,
    },
    { args: ['worktree', 'remove', '--force', '--', target], cwd: source },
    { args: ['worktree', 'prune'], cwd: source },
    {
      args: [
        '-c',
        'core.hooksPath=/dev/null',
        'worktree',
        'add',
        target,
        'task',
      ],
      cwd: source,
    },
    { args: ['worktree', 'remove', '--force', '--', target], cwd: source },
  ]);
  for (const { env } of writes) {
    expect(env?.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(env?.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env?.PATH).toBeTruthy();
    expect(env?.GIT_DIR).toBe(join(source, '.git'));
    expect(env?.GIT_INDEX_FILE).toBe(join(source, '.git/index'));
    expect(env?.GIT_CONFIG_COUNT).toBe('1');
    expect(env?.GIT_CONFIG_KEY_0).toBe('canopy.golden');
    expect(env?.GIT_CONFIG_VALUE_0).toBe('inherited');
    expect(env?.CANOPY_GOLDEN_USER).toBeUndefined();
    expect(env?.CANOPY_GOLDEN_SECRET).toBeUndefined();
    expect(env?.GIT_TERMINAL_PROMPT).toBe(process.env.GIT_TERMINAL_PROMPT);
    expect(env?.GCM_INTERACTIVE).toBe(process.env.GCM_INTERACTIVE);
  }
}, 30_000);

it('adds a new member before binding publication and removes it after binding removal, with fallback prune', async () => {
  const member = repo('new-member');
  const target = { mode: 'existing', worktreeId: TASK_ID };
  await expect(
    ipc(IPC_CHANNELS.workspaceApplySourceChanges, {
      workspaceId: 'multi',
      target,
      repoAdds: [
        {
          repoId: 'api',
          repoName: 'API',
          repoPath: member,
          remoteUrl: 'https://example.invalid/api.git',
        },
      ],
    }),
  ).resolves.toEqual({
    worktreeId: TASK_ID,
    branchName: 'task',
    createdWorktree: false,
    localRepoBindingsUpdated: true,
    referenceRepoPath: join(root, 'multi'),
  });
  await settleDetachedWork();
  const path = join(data, 'workspaces/multi/worktrees/task/repos/api');
  expect(git(path, ['branch', '--show-current'])).toBe('task');
  const failure = jest
    .spyOn(gitEffects, 'removeWorktree')
    .mockRejectedValueOnce(new Error('legacy removal failure'));
  mockCommands.length = 0;
  mockPruneStarted = Promise.withResolvers<void>();
  await expect(
    ipc(IPC_CHANNELS.workspaceApplySourceChanges, {
      workspaceId: 'multi',
      target,
      repoRemovals: ['api'],
    }),
  ).resolves.toEqual({
    worktreeId: TASK_ID,
    branchName: 'task',
    createdWorktree: false,
    localRepoBindingsUpdated: true,
    referenceRepoPath: join(root, 'multi'),
  });
  await settleDetachedWork();
  failure.mockRestore();
  expect(() => readFileSync(join(path, '.git'))).toThrow();
  await mockPruneStarted.promise;
  expect(
    mockCommands
      .filter(({ args }) => args.join(' ') === 'worktree prune')
      .map(({ cwd }) => cwd),
  ).toEqual([member]);
});

// Real Git setup, fetches and worktree writes need the sibling's 30 s budget
// on loaded CI shards, rather than Jest's 5 s default.
it('starts a new branch at origin default after parallel preparation and preserves occupied-branch errors', async () => {
  const source = repo('origin-default');
  const remote = join(root, 'origin-default.git');
  git(source, ['clone', '--bare', source, remote]);
  git(source, ['remote', 'add', 'origin', remote]);
  const original = git(source, ['rev-parse', 'HEAD']);
  writeFileSync(join(source, 'local-only'), 'not on origin');
  git(source, ['add', '.']);
  git(source, ['commit', '-qm', 'local only']);
  const target = join(root, 'origin-default-checkout');
  mockCommands.length = 0;
  expect(await createWorktree(source, target, 'topic')).toBe('topic');
  expect(git(target, ['rev-parse', 'HEAD'])).toBe(original);
  const commands = mockCommands
    .filter(({ cwd }) => cwd === source)
    .map(({ args }) => args.join(' '));
  const branchProbe = commands.indexOf(
    'show-ref --verify --quiet refs/heads/topic',
  );
  const fetch = commands.indexOf('fetch origin');
  const defaultBranch = commands.indexOf('ls-remote --symref origin HEAD');
  expect(fetch).toBeGreaterThanOrEqual(0);
  expect(defaultBranch).toBeGreaterThanOrEqual(0);
  expect(branchProbe).toBeGreaterThan(fetch);
  expect(branchProbe).toBeGreaterThan(defaultBranch);
  expect(commands).toContain(
    `-c core.hooksPath=/dev/null -c core.warnAmbiguousRefs=false worktree add -b topic ${target} refs/remotes/origin/main`,
  );
  await expect(
    createWorktree(source, join(root, 'occupied'), 'topic'),
  ).rejects.toThrow(/is already (?:used by worktree|checked out at)/);
  // afterAll removes this entire fixture. App process cleanup would scan the
  // host even though this creation case launches no worktree processes.
}, 30_000);

it.each(['single', 'multi'] as const)(
  'preserves %s failed-add IPC error bytes without an applied event or worktree record',
  async (id) => {
    const legacyError = new Error(
      'legacy worktree add failed\n  fatal: branch is occupied\n',
    );
    const create = jest
      .spyOn(gitEffects, 'createWorktree')
      .mockRejectedValueOnce(legacyError);
    const name = jest
      .spyOn(animals, 'generateUniqueAnimalName')
      .mockReturnValue('failed-target');
    const recordsPath = join(data, 'workspaces', id, 'worktrees.json');
    const recordsBefore = readFileSync(recordsPath, 'utf8');
    mockSent.length = 0;
    try {
      await expect(
        ipc(
          id === 'single'
            ? IPC_CHANNELS.projectApplySourceChanges
            : IPC_CHANNELS.workspaceApplySourceChanges,
          {
            [id === 'single' ? 'projectId' : 'workspaceId']: id,
            clientRequestId: 'capture-failed-add',
            target: { mode: 'new', existingWorktreeIds: [] },
          },
        ),
      ).rejects.toBe(legacyError);
      expect(create).toHaveBeenCalledTimes(1);
      expect(mockSent).toEqual([]);
      expect(readFileSync(recordsPath, 'utf8')).toBe(recordsBefore);
    } finally {
      create.mockRestore();
      name.mockRestore();
    }
  },
);

it.each(['single', 'multi'] as const)(
  'pins %s new-target IPC response and applied event bytes through the actual Git route',
  async (id) => {
    const name = jest
      .spyOn(animals, 'generateUniqueAnimalName')
      .mockReturnValue('new-target');
    mockSent.length = 0;
    const store = createLocalSandboxStore({ dataRoot: data });
    let observedBinding = false;
    observeNewTarget = async (contents): Promise<void> => {
      const row = newTargetRegistry
        .parse(JSON.parse(contents))
        .worktrees.find((worktree) => worktree.displayName === 'new-target');
      if (!row) return;
      const binding = await store.readBinding({
        kind: 'worktree',
        projectId: id,
        worktreeId: row.uuid,
        worktreeCreatedAt: row.createdAt,
        ownerId: row.uuid,
      });
      if (!binding) throw new Error('Source-change target has no binding');
      expect(await store.loadEnvironment(binding.environmentId)).toMatchObject({
        roots: [
          {
            path: join(data, 'workspaces', id, 'worktrees', row.displayName),
            access: 'rw',
          },
        ],
      });
      observedBinding = true;
    };
    try {
      await writeLocalLabsChoices(data, {
        version: 1,
        accounts: {},
        desktop: { 'local-sandbox': true, localSandboxAvailability: 'offered' },
      });
      const response = await ipc(
        id === 'single'
          ? IPC_CHANNELS.projectApplySourceChanges
          : IPC_CHANNELS.workspaceApplySourceChanges,
        {
          [id === 'single' ? 'projectId' : 'workspaceId']: id,
          clientRequestId: 'capture-new',
          target: { mode: 'new', existingWorktreeIds: [] },
        },
      );
      // A new target's ID is a fresh UUID; the requested name is its display
      // name, checkout and branch.
      const worktreeId: unknown =
        typeof response === 'object' && response !== null
          ? Reflect.get(response, 'worktreeId')
          : undefined;
      if (!isWorktreeUuid(worktreeId))
        throw new Error(
          `Expected a UUID worktree ID, got ${String(worktreeId)}`,
        );
      const listed: unknown = JSON.parse(
        readFileSync(join(data, 'workspaces', id, 'worktrees.json'), 'utf8'),
      );
      expect(listed).toHaveProperty('version', 2);
      const listedRows: unknown =
        typeof listed === 'object' && listed !== null
          ? Reflect.get(listed, 'worktrees')
          : undefined;
      expect(listedRows).toContainEqual(
        expect.objectContaining({
          uuid: worktreeId,
          displayName: 'new-target',
          branchName: 'new-target',
        }),
      );
      expect(JSON.stringify(response)).toBe(
        JSON.stringify({
          worktreeId,
          branchName: 'new-target',
          createdWorktree: true,
          ...(id === 'multi' ? { localRepoBindingsUpdated: false } : {}),
          referenceRepoPath: join(root, id),
        }),
      );
      expect(JSON.stringify(mockSent)).toBe(
        JSON.stringify([
          {
            channel:
              id === 'single'
                ? IPC_CHANNELS.projectSourceChangesApplied
                : IPC_CHANNELS.workspaceSourceChangesApplied,
            payload: {
              clientRequestId: 'capture-new',
              [id === 'single' ? 'projectId' : 'workspaceId']: id,
              worktreeId,
              branchName: 'new-target',
              createdWorktree: true,
            },
          },
        ]),
      );
      await settleDetachedWork();
      expect(
        git(join(data, 'workspaces', id, 'worktrees/new-target'), [
          'branch',
          '--show-current',
        ]),
      ).toBe('new-target');
      expect(observedBinding).toBe(true);
    } finally {
      observeNewTarget = undefined;
      await writeLocalLabsChoices(data, { version: 1, accounts: {} });
      name.mockRestore();
    }
  },
);

// CAN-7082: a controller sees a repository's remote with its
// credential redacted, and can send that URL back as a repository add. The add
// matches the stored canopy.json entry by host and path (remoteUrlsMatch), so
// it writes nothing: canopy.json and the local bindings keep the stored
// credential byte-for-byte.
it('leaves a credentialed canopy.json entry byte-identical when a controller adds it back redacted', async () => {
  const member = repo('credentialed-member');
  const target = { mode: 'existing', worktreeId: TASK_ID };
  const secret = 'tok-0123456789';
  const stored = `https://user:${secret}@example.invalid/org/cred.git?private_token=${secret}`;
  await ipc(IPC_CHANNELS.workspaceApplySourceChanges, {
    workspaceId: 'multi',
    target,
    repoAdds: [
      { repoId: 'cred', repoName: 'Cred', repoPath: member, remoteUrl: stored },
    ],
  });
  await settleDetachedWork();
  const manifestPath = join(
    data,
    'workspaces/multi/worktrees/task/canopy.json',
  );
  const bindingsPath = join(data, 'workspaces/multi/workspace.json');
  const manifestBefore = readFileSync(manifestPath, 'utf8');
  const bindingsBefore = readFileSync(bindingsPath, 'utf8');
  expect(manifestBefore).toContain(stored);
  const seen = controllerRemoteUrl(stored);
  expect(seen).toBe('https://example.invalid/org/cred.git');
  await ipc(IPC_CHANNELS.workspaceApplySourceChanges, {
    workspaceId: 'multi',
    target,
    repoAdds: [{ repoId: 'cred', repoName: 'Cred', remoteUrl: seen }],
  });
  await settleDetachedWork();
  expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
  expect(readFileSync(bindingsPath, 'utf8')).toBe(bindingsBefore);
}, 30_000);

// CAN-3798: projects:load publishes beside its rows exactly the revisions the
// canonical core.workspace.list read publishes, taken from its own read, only
// for workspaces its reply carries, and the same to a paired controller. Its
// own data root and W5 authority, so the projects are born in the commit log.
describe('projects:load revisions (CAN-3798)', () => {
  const localSender = { id: 1 };
  const remoteSender = { id: 4242 };
  const protoId = '__proto__';
  const writer: CanopyCallerDescriptor = {
    ...caller,
    clientInstanceId: 'projects-load-revisions-golden',
    grants: [
      'core.workspace.read',
      'core.workspace.write',
      'core.worktree.read',
      'core.worktree.write',
    ],
  };
  let revisionsRoot = '';
  let revisionsRuntime: ReturnType<typeof createDesktopRuntime> | undefined;
  let closeRevisionsStore: (() => Promise<void>) | undefined;
  let alpha = '';
  let beta = '';

  async function call(
    channel: string,
    sender: { id: number },
    request?: unknown,
  ): Promise<unknown> {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`missing handler ${channel}`);
    return handler({ sender }, request);
  }

  async function load(sender = localSender): Promise<ProjectsLoadResult> {
    const file = (await call(IPC_CHANNELS.projectsLoad, sender)) as
      | ProjectsLoadResult
      | undefined;
    if (!file) throw new Error('projects:load answered nothing');
    return file;
  }

  /** What the canonical list read publishes, in the side map's shape. */
  async function canonicalRevisions(): Promise<WorkspaceReadRevisions> {
    if (!revisionsRuntime) throw new Error('runtime not started');
    const list = await revisionsRuntime.query(
      'core.workspace.list',
      {},
      { caller: writer },
    );
    const workspaces = Object.fromEntries(
      list.items.flatMap((item) =>
        item.revision === undefined ? [] : [[item.workspaceId, item.revision]],
      ),
    );
    return list.collectionRevision === undefined
      ? { workspaces }
      : { collection: list.collectionRevision, workspaces };
  }

  /** A project the W5 writer creates, so its files are born in the commit log. */
  async function createProject(
    name: string,
    temporary = false,
  ): Promise<string> {
    if (!revisionsRuntime) throw new Error('runtime not started');
    const key = `projects-load-revisions-${name}`;
    const created = await revisionsRuntime.instruction(
      'core.workspace.create',
      {
        name,
        source: { kind: 'empty', workspaceKind: 'multi_repo' },
        temporary,
        _meta: { idempotencyKey: key },
      },
      { caller: writer, metadata: { idempotencyKey: key } },
    );
    if (!created.workspace) throw new Error(`${name} was not created`);
    return created.workspace.workspaceId;
  }

  async function renameAll(suffix: string): Promise<void> {
    const delivered: SidebarItem[] = (await load()).items;
    await call(
      IPC_CHANNELS.projectsSave,
      localSender,
      delivered.map((item) => ({ ...item, name: `${item.name} ${suffix}` })),
    );
  }

  beforeEach(async () => {
    revisionsRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'projects-load-revisions-')),
    );
    process.env.CANOPY_DATA_DIR = revisionsRoot;
    // The handlers' pollers, watchers and code-graph manager would outlive
    // this data root; the loads under test need none of them.
    jest
      .spyOn(githubPoller, 'syncTrackedWorktrees')
      .mockImplementation(() => undefined);
    jest
      .spyOn(codeGraphBaseManager, 'syncCodeGraphBaseRepositories')
      .mockImplementation(() => undefined);
    jest
      .spyOn(worktreesFileWatcher, 'syncWorktreesFileWatchers')
      .mockImplementation(() => undefined);
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../lib/workspace-reference-repo-poller',
      ),
      { syncTrackedWorkspaces: jest.fn() },
    );
    // A remote-control bridge's sender; every other sender is a local window.
    jest
      .spyOn(bridgeWindow, 'resolveRemoteBridgeSender')
      .mockImplementation((sender) =>
        sender.id === remoteSender.id ? 'paired-mobile' : null,
      );
    __resetSidebarItemsStateForTests();
    closeRevisionsStore = await installRoutedW5GoldenStore();
    revisionsRuntime = createDesktopRuntime();
    const window = new BrowserWindow();
    registerProjectHandlers(
      () => window,
      revisionsRuntime,
      () => writer,
    );
    alpha = await createProject('Alpha');
    beta = await createProject('Beta');
    __resetSidebarItemsStateForTests();
  });

  afterEach(async () => {
    await settleDetachedWork();
    await revisionsRuntime?.shutdown();
    revisionsRuntime = undefined;
    await closeRevisionsStore?.();
    closeRevisionsStore = undefined;
    jest.restoreAllMocks();
    __resetSidebarItemsStateForTests();
    rmSync(revisionsRoot, { recursive: true, force: true });
  });

  it('publishes the revisions core.workspace.list publishes after a logged change', async () => {
    await renameAll('(2)');

    const loaded = await load();
    const canonical = await canonicalRevisions();

    expect(loaded.revisions).toEqual(canonical);
    expect(Object.keys(canonical.workspaces).sort()).toEqual(
      [alpha, beta].sort(),
    );
    // Opaque tokens: whole revision numbers keyed by ids the rows carry,
    // with no path, name or content.
    const tokens = Object.values(loaded.revisions?.workspaces ?? {});
    expect(
      tokens.every((token) => Number.isSafeInteger(token) && token >= 0),
    ).toBe(true);
    expect(Number.isSafeInteger(loaded.revisions?.collection)).toBe(true);
    const published = JSON.stringify(loaded.revisions);
    for (const leak of [revisionsRoot, '/', '\\', 'Alpha', 'Beta'])
      expect(published).not.toContain(leak);
  }, 30_000);

  it('publishes no revision for a workspace written outside the commit log', async () => {
    await renameAll('(2)');
    const manifest = join(getWorkspaceDir(beta), 'workspace.json');
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(
      manifest,
      JSON.stringify({
        ...(typeof parsed === 'object' && parsed !== null ? parsed : {}),
        color: '#10B981',
      }),
    );
    __resetSidebarItemsStateForTests();

    const loaded = await load();
    const canonical = await canonicalRevisions();

    expect(loaded.revisions).toEqual(canonical);
    expect(loaded.revisions?.workspaces[beta]).toBeUndefined();
    expect(loaded.revisions?.workspaces[alpha]).toBe(
      canonical.workspaces[alpha],
    );
  }, 30_000);

  it('gives a paired controller the same revisions as the local window', async () => {
    await renameAll('(2)');

    const local = await load(localSender);
    const remote = await load(remoteSender);

    expect(remote.revisions).toEqual(local.revisions);
    expect(Object.keys(remote.revisions?.workspaces ?? {}).length).toBe(2);
    for (const reply of [local, remote]) {
      const rows = new Set(reply.items.map((item) => item.id));
      expect(
        Object.keys(reply.revisions?.workspaces ?? {}).filter(
          (id) => !rows.has(id),
        ),
      ).toEqual([]);
    }
  }, 30_000);

  it('publishes no revision for a workspace the reply drops', async () => {
    await renameAll('(2)');
    // The reply's own visibility filter drops beta's row; the list read
    // still holds beta's revision.
    jest
      .spyOn(workspaceVisibility, 'isRetiredTemporaryWorkspace')
      .mockImplementation((item) => item.id === beta);

    for (const sender of [localSender, remoteSender]) {
      const loaded = await load(sender);
      expect(loaded.items.map((item) => item.id)).not.toContain(beta);
      expect((await canonicalRevisions()).workspaces[beta]).toBeDefined();
      expect(Object.hasOwn(loaded.revisions?.workspaces ?? {}, beta)).toBe(
        false,
      );
      expect(loaded.revisions?.workspaces[alpha]).toBeDefined();
    }
  }, 30_000);

  it('publishes revisions only for workspaces its own reply carries', () => {
    const eligible = (revision: number) =>
      ({ status: 'eligible', revision }) as const;
    const resource = {
      completeness: 'complete',
      filters: [],
      external: [],
    } as const;
    // The list read holds a revision for a workspace the reply leaves out
    // (a retired temporary one, filtered from the rows); it must not leak.
    const read = {
      provenance: {
        resources: [
          {
            ...resource,
            resource: { kind: 'workspaces' },
            eligibility: eligible(4),
          },
          {
            ...resource,
            resource: { kind: 'workspace', workspaceId: 'shown' },
            eligibility: eligible(2),
          },
          {
            ...resource,
            resource: { kind: 'workspace', workspaceId: 'retired' },
            eligibility: eligible(9),
          },
        ],
      },
    } as const;

    expect(projectsLoadRevisions(read, ['shown'])).toEqual({
      collection: 4,
      workspaces: { shown: 2 },
    });
    expect(projectsLoadRevisions(read, [])).toEqual({
      collection: 4,
      workspaces: {},
    });
  });

  // No logged create can mint this id (the slug drops underscores), so the
  // map is driven from a read's provenance: the schema accepts it, and
  // filling a plain object by key would run the inherited setter.
  it('keeps a workspace whose id is __proto__ as its own entry', () => {
    const eligible = (revision: number) =>
      ({ status: 'eligible', revision }) as const;
    const resource = {
      completeness: 'complete',
      filters: [],
      external: [],
    } as const;

    const revisions = projectsLoadRevisions(
      {
        provenance: {
          resources: [
            {
              ...resource,
              resource: { kind: 'workspaces' },
              eligibility: eligible(3),
            },
            {
              ...resource,
              resource: { kind: 'workspace', workspaceId: protoId },
              eligibility: eligible(7),
            },
            {
              ...resource,
              resource: { kind: 'workspace', workspaceId: 'alpha' },
              eligibility: eligible(5),
            },
          ],
        },
      },
      [protoId, 'alpha'],
    );

    expect(Object.hasOwn(revisions.workspaces, protoId)).toBe(true);
    expect(Object.getPrototypeOf(revisions.workspaces)).toBe(Object.prototype);
    expect(revisions).toEqual({
      collection: 3,
      workspaces: { [protoId]: 7, alpha: 5 },
    });
    expect(JSON.parse(JSON.stringify(revisions))).toEqual(revisions);
  });
});
