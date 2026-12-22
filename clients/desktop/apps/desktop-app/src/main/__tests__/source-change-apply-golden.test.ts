import type * as GitProvisioningFixture from './fixtures/git-provisioning';
jest.mock('../canopy-runtime/daemon-git-provisioning-route', () =>
  jest.requireActual<typeof GitProvisioningFixture>(
    './fixtures/git-provisioning',
  ),
);
import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-5940 D1: captured before changing source-change apply's Git route.
import { execFileSync, type ExecFileOptions } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import type * as Util from 'node:util';
import {
  existsSync,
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
import { createLocalSandboxStore } from '@canopy/core-platform/local-sandbox/store';
// Core-daemon writes choices.json (CAN-9905); seed the committed file.
const writeLocalLabsChoices = (data: string, value: unknown): void => {
  mkdirSync(join(data, 'labs-experiments'), { recursive: true });
  writeFileSync(
    join(data, 'labs-experiments', 'choices.json'),
    JSON.stringify(value),
    { mode: 0o600 },
  );
};
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import type { useProjectsStore as ProjectsStoreHook } from '../../renderer/src/stores/projectsStore';
import type { useGitHubStore as GitHubStoreHook } from '../../renderer/src/stores/githubStore';
// The renderer projects store loads a skeleton component it never renders here.
jest.mock('@canopy/ui-shared/primitives/Skeleton', () => ({
  Skeleton: (): null => null,
}));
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
  (event: unknown, request: unknown, ...rest: unknown[]) => Promise<unknown>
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
// CAN-9912: the reference repository owner is the daemon's; main's client
// sends nothing here.
jest.mock('../lib/workspace-reference-repo', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  ),
  requestRefresh: jest.fn(),
  startReferenceRepoStatusEvents: jest.fn(),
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
import { registerChatProjectHandlers } from '../ipc/chat-projects';
import { sendWorkspaceUpdate } from '../lib/daemon-workspace-metadata-route';
import { registerWorkspaceHandlers } from '../ipc/workspaces';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { createWorktree, removeWorktree, pruneWorktrees } from '../lib/git';
import * as gitEffects from '../lib/git';
import * as manifests from '../lib/canopy-json';
import * as provisioning from '../canopy-runtime/daemon-git-provisioning-route';
import * as logging from '../lib/main-process-logging';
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
import * as codeGraphBaseMaintenance from '../code-graph/base-maintenance-runs';
import * as githubPoller from '../lib/github-poller';
import { getWorkspaceDir, getWorkspaceIndexFilePath } from '../lib/paths';
import { projectsLoadRevisions } from '../lib/projects-load-revisions';
import { toIpcRejection } from '../ipc/app-error-rejection';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { __resetSidebarItemsStateForTests } from '../lib/sidebar-items';
import * as worktreesFileWatcher from '../lib/worktrees-file-watcher';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import * as workspaceVisibility from '@canopy/desktop-shared/lib/workspace-visibility';
import * as coreWorkspaceDrift from '@canopy/core-runtime/node/workspace/workspace-drift';
import { createCoreWorkspaceDriftReadModule } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import {
  findExistingProjectConfigFile,
  getProjectConfigFileCandidates,
  readCanopyJson,
} from '../lib/canopy-json';
import * as daemonHealth from '../canopy-runtime/electron-daemon-health';
import * as daemonWorkspaceReadRoute from '../lib/daemon-workspace-read-route';
import { desktopWorkspaceConfigNormalizer } from '../lib/workspace-persistence';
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
      { id: 'single', name: 'Single', type: 'single-repo', color: '#fff' },
      { id: 'multi', name: 'Multi', type: 'multi-repo', color: '#fff' },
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
// workspace:apply-source-changes and project:apply-source-changes share
// worker.git.worktree.remove and the detached worker.git.worktree.prune.
// These captures pin the calling command's effects at that boundary.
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

// CAN-8939: only the review patch may lazily fetch, so only it runs with the
// transport allowlist, an empty core.askPass, the non-interactive switches
// and no inherited askpass variable; the other review reads are unchanged.
it('runs the review patch without prompts, askpass helpers or remote helpers', async () => {
  const source = repo('review');
  writeFileSync(join(source, '.gitignore'), 'repos/\nchanged\n');
  const inherited = {
    GIT_ASKPASS: '/x/askpass',
    SSH_ASKPASS: '/x/ssh-askpass',
    SSH_ASKPASS_REQUIRE: 'force',
    GIT_TERMINAL_PROMPT: '1',
    GCM_INTERACTIVE: 'always',
    GIT_ALLOW_PROTOCOL: 'ext',
  };
  const before: [string, string | undefined][] = Object.keys(inherited).map(
    (key) => [key, process.env[key]],
  );
  Object.assign(process.env, inherited);
  try {
    const reads = gitEffects.gitReviewFingerprintReads();
    mockCommands.length = 0;
    expect(await reads.run({ kind: 'review-patch', base: 'HEAD' }, source)).toContain('+changed'); // prettier-ignore
    expect(await reads.run({ kind: 'review-head' }, source)).toMatch(/^[0-9a-f]{40}\n$/); // prettier-ignore
    const [patch, head] = mockCommands;
    expect(patch?.args).toEqual([
      '--no-optional-locks', '-c', 'core.fsmonitor=',
      '-c', 'protocol.allow=never',
      '-c', 'protocol.file.allow=always',
      '-c', 'protocol.git.allow=always',
      '-c', 'protocol.http.allow=always',
      '-c', 'protocol.https.allow=always',
      '-c', 'protocol.ssh.allow=always',
      '-c', 'core.askPass=',
      'diff', '--no-ext-diff', '--no-textconv', '--end-of-options', 'HEAD',
    ]); // prettier-ignore
    expect(patch?.env?.GIT_TERMINAL_PROMPT).toBe('0');
    expect(patch?.env?.GCM_INTERACTIVE).toBe('never');
    // An inherited GIT_ALLOW_PROTOCOL is replaced, so no config admits ext.
    expect(patch?.env?.GIT_ALLOW_PROTOCOL).toBe('file:git:http:https:ssh');
    expect(Object.keys(patch?.env ?? {}).filter((key) => /askpass/i.test(key))).toEqual([]); // prettier-ignore
    expect(head?.args).toEqual(['--no-optional-locks', '-c', 'core.fsmonitor=', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']); // prettier-ignore
    expect(head?.env).toMatchObject({
      GIT_ASKPASS: '/x/askpass',
      SSH_ASKPASS: '/x/ssh-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_TERMINAL_PROMPT: '1',
      GCM_INTERACTIVE: 'always',
      GIT_ALLOW_PROTOCOL: 'ext',
    });
  } finally {
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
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
  // A locked registration makes the actual single-force Git removal fail.
  git(member, ['worktree', 'lock', path]);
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
  expect(
    mockCommands.some(
      ({ args }) => args.join(' ') === `worktree remove --force -- ${path}`,
    ),
  ).toBe(true);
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
  'preserves the %s source error and removes the row after a lost checkout removal reply',
  async (id) => {
    const target = 'lost-reply';
    const checkout = join(data, 'workspaces', id, 'worktrees', target);
    const records = join(data, 'workspaces', id, 'worktrees.json');
    const rows = (): z.infer<typeof newTargetRegistry>['worktrees'] =>
      newTargetRegistry.parse(JSON.parse(readFileSync(records, 'utf8')))
        .worktrees;
    const before = rows();
    const original = new Error('source manifest write failed');
    const lost = new Error('lost cleanup reply');
    const name = jest
      .spyOn(animals, 'generateUniqueAnimalName')
      .mockReturnValue(target);
    const write = jest
      .spyOn(manifests, 'writeCanopyJson')
      .mockImplementationOnce(() => {
        expect(rows()).toContainEqual(
          expect.objectContaining({ displayName: target }),
        );
        return Promise.reject(original);
      });
    const remove = provisioning.sendWorktreeRemove;
    const cleanup = jest
      .spyOn(provisioning, 'sendWorktreeRemove')
      .mockImplementationOnce(async (...args) => {
        await remove(...args);
        throw lost;
      });
    const warning = jest
      .spyOn(logging, 'logMainProcessWarn')
      .mockImplementation(() => {});
    try {
      await expect(
        ipc(
          id === 'single'
            ? IPC_CHANNELS.projectApplySourceChanges
            : IPC_CHANNELS.workspaceApplySourceChanges,
          {
            [id === 'single' ? 'projectId' : 'workspaceId']: id,
            target: { mode: 'new', existingWorktreeIds: [] },
          },
        ),
      ).rejects.toBe(original);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(before);
      expect(existsSync(checkout)).toBe(false);
      expect(warning).toHaveBeenCalledWith(expect.any(String), lost);
    } finally {
      warning.mockRestore();
      cleanup.mockRestore();
      name.mockRestore();
      write.mockRestore();
    }
  },
  30_000,
);

it('refuses a mismatched cleanup repository before removing the checkout', async () => {
  const checkout = join(data, 'workspaces/single/worktrees/task');
  mockCommands.length = 0;
  await expect(
    provisioning.sendWorktreeRemove(
      { workspaceId: 'single', worktreeId: TASK_ID },
      join(root, 'multi'),
      'task',
    ),
  ).rejects.toThrow();
  expect(mockCommands.some(({ args }) => args.includes('remove'))).toBe(false);
  expect(git(checkout, ['branch', '--show-current'])).toBe('task');
});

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
      writeLocalLabsChoices(data, {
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
      writeLocalLabsChoices(data, { version: 1, accounts: {} });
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
  /** What main's metadata route sent to the daemon's hosted commands. */
  const metadataSent: [string, unknown][] = [];
  let revisionsRuntime: ReturnType<typeof createDesktopRuntime> | undefined;
  let closeRevisionsStore: (() => Promise<void>) | undefined;
  let alpha = '';
  let beta = '';
  // The poller module mock gains syncTrackedWorkspaces for these cases only;
  // afterEach puts back what it held, so later cases see the mock unchanged.
  const pollerMock = jest.requireMock<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  );
  let pollerHadSync = false;
  let pollerSync: unknown;

  async function call(
    channel: string,
    sender: { id: number },
    request?: unknown,
    ...rest: unknown[]
  ): Promise<unknown> {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`missing handler ${channel}`);
    return handler({ sender }, request, ...rest);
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
      .spyOn(codeGraphBaseMaintenance, 'syncCodeGraphBaseRepositories')
      .mockImplementation(() => undefined);
    jest
      .spyOn(worktreesFileWatcher, 'syncWorktreesFileWatchers')
      .mockImplementation(() => undefined);
    pollerHadSync = Object.hasOwn(pollerMock, 'syncTrackedWorkspaces');
    pollerSync = pollerMock.syncTrackedWorkspaces;
    Object.assign(
      jest.requireMock<Record<string, unknown>>(
        '../lib/workspace-reference-repo',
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
    // Only the daemon decides metadata saves (CAN-9912 C1): the routed
    // store hosts its metadata commands, and each sender is the caller main
    // derives for it, a local window or the paired controller's bridge.
    metadataSent.length = 0;
    const routedStore = await installRoutedW5GoldenStore({
      routeMetadata: true,
      observeMetadata: (operation, params) =>
        metadataSent.push([operation, params]),
    });
    closeRevisionsStore = routedStore;
    revisionsRuntime = createDesktopRuntime();
    // The runtime registered its own route; the hosted commands' is newest.
    routedStore.routeMetadata();
    const window = new BrowserWindow();
    registerProjectHandlers(
      () => window,
      revisionsRuntime,
      (event: { sender: { id: number } }) =>
        event.sender.id === remoteSender.id
          ? remoteBridgeCaller(
              {
                controllerDeviceId: 'paired-mobile',
                bridgeId: remoteSender.id,
              },
              writer.grants,
            )
          : {
              ...writer,
              clientInstanceId: `electron-web-contents:${event.sender.id}`,
            },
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
    if (pollerHadSync) pollerMock.syncTrackedWorkspaces = pollerSync;
    else delete pollerMock.syncTrackedWorkspaces;
    __resetSidebarItemsStateForTests();
    rmSync(revisionsRoot, { recursive: true, force: true });
  });

  // CAN-9912 C1: these channels are decided only by the daemon. Each save
  // reaches the hosted core.workspace.update or core.workspace.reorder, and
  // the change it makes is what projects:load then reads.
  it('sends workspace:update-metadata, workspace:reorder and projects:save to the daemon (CAN-9912 C1)', async () => {
    await call(IPC_CHANNELS.workspaceUpdateMetadata, localSender, {
      workspaceId: alpha,
      pinned: true,
    });
    await call(IPC_CHANNELS.workspaceReorder, remoteSender, {
      activeWorkspaceId: beta,
      overWorkspaceId: alpha,
    });
    const delivered = (await load()).items;
    await call(
      IPC_CHANNELS.projectsSave,
      localSender,
      [...delivered]
        .reverse()
        .map((item) =>
          item.id === beta ? { ...item, name: `${item.name} (2)` } : item,
        ),
      { replaceWorkspaceOrder: true },
    );
    expect(metadataSent.map(([operation]) => operation)).toEqual([
      'core.workspace.update',
      'core.workspace.reorder',
      'core.workspace.update',
      'core.workspace.reorder',
    ]);
    expect(metadataSent[0]?.[1]).toMatchObject({
      workspaceId: alpha,
      patch: { pinned: true },
    });
    expect(metadataSent[1]?.[1]).toMatchObject({
      activeWorkspaceId: beta,
      overWorkspaceId: alpha,
    });
    expect(metadataSent[3]?.[1]).toEqual({
      workspaceOrder: [...delivered].reverse().map(({ id }) => id),
    });
    const after = await load();
    expect(after.items.find(({ id }) => id === alpha)?.pinned).toBe(true);
    expect(after.items.map(({ id }) => id)).toEqual(
      [...delivered].reverse().map(({ id }) => id),
    );
  }, 60_000);

  /** chat-project:* for a local window and the paired controller's bridge. */
  function registerChatProjects(): void {
    if (!revisionsRuntime) throw new Error('runtime not started');
    registerChatProjectHandlers({
      dispatcher: revisionsRuntime,
      resolveCaller: (event: { sender: { id: number } }) =>
        event.sender.id === remoteSender.id
          ? remoteBridgeCaller(
              {
                controllerDeviceId: 'paired-mobile',
                bridgeId: remoteSender.id,
              },
              writer.grants,
            )
          : {
              ...writer,
              clientInstanceId: `electron-web-contents:${event.sender.id}`,
            },
    });
  }

  // CAN-10226: chat-project:update's name, color and Always show reach the
  // hosted core.workspace.update from a window and a bridge, and a Cowork
  // project keeps every name and color its settings save always stored. A
  // code project keeps the palette and its 256-character name bound.
  it('saves a Cowork rename, recolor and Always show through the hosted module, with no new refusal', async () => {
    registerChatProjects();
    // A window's create goes to the daemon (CAN-9912 L6 S2), which this
    // runtime can't reach; the bridge's still runs in process.
    const created = (await call(IPC_CHANNELS.chatProjectCreate, remoteSender, {
      name: 'Notes',
    })) as { project: { id: string } };
    const cowork = created.project.id;
    const storedEntry = (): Record<string, unknown> | undefined => {
      const index = JSON.parse(
        readFileSync(getWorkspaceIndexFilePath(), 'utf8'),
      ) as { workspaces: Record<string, unknown>[] };
      return index.workspaces.find(({ id }) => id === cowork);
    };
    const storedManifest = (): Record<string, unknown> =>
      JSON.parse(
        readFileSync(join(getWorkspaceDir(cowork), 'workspace.json'), 'utf8'),
      ) as Record<string, unknown>;
    const longName = 'n'.repeat(300);
    const saves: [{ id: number }, Record<string, unknown>][] = [
      [
        localSender,
        { name: '  Renamed  ', color: '#7C3AED', alwaysShow: true },
      ],
      [remoteSender, { color: '#7c3aed', alwaysShow: false }],
      [localSender, { color: 'purple' }],
      [remoteSender, { name: longName, color: '' }],
    ];
    metadataSent.length = 0;
    for (const [sender, save] of saves) {
      await call(IPC_CHANNELS.chatProjectUpdate, sender, {
        projectId: cowork,
        ...save,
      });
      const { name, color, alwaysShow } = save;
      expect(storedEntry()).toMatchObject({
        ...(typeof name === 'string' && { name: name.trim() }),
        ...(typeof color === 'string' && { color }),
      });
      if (typeof alwaysShow === 'boolean')
        expect(storedManifest().alwaysShow).toBe(alwaysShow);
    }
    expect(metadataSent.map(([operation]) => operation)).toEqual(
      saves.map(() => 'core.workspace.update'),
    );
    expect(storedEntry()).toMatchObject({ name: longName, color: '' });

    // A code project's save is decided by the same module, unchanged.
    await expect(
      call(IPC_CHANNELS.workspaceUpdateMetadata, localSender, {
        workspaceId: alpha,
        color: '#123456',
      }),
    ).rejects.toThrow('Invalid project color.');
    await expect(
      sendWorkspaceUpdate({ workspaceId: alpha, patch: { name: longName } }),
    ).rejects.toThrow('Project names can be at most 256 characters.');
    expect((await load()).items.find(({ id }) => id === alpha)?.name).toBe(
      'Alpha',
    );
  }, 60_000);

  // CAN-10226: a Cowork save names its kind, so the hosted module refuses a
  // project that isn't Cowork in the index or in workspace.json, as the
  // in-process Cowork writer did, before any write.
  it('refuses a Cowork presentation save aimed at a code project, with nothing written', async () => {
    registerChatProjects();
    const records = (id: string): { index: string; manifest: string } => ({
      index: readFileSync(getWorkspaceIndexFilePath(), 'utf8'),
      manifest: readFileSync(
        join(getWorkspaceDir(id), 'workspace.json'),
        'utf8',
      ),
    });
    const before = records(alpha);
    metadataSent.length = 0;
    for (const sender of [localSender, remoteSender])
      for (const save of [
        { name: 'Hijacked', alwaysShow: true },
        { color: '#7C3AED' },
        {
          name: 'Hijacked',
          defaultPluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        },
      ])
        await expect(
          call(IPC_CHANNELS.chatProjectUpdate, sender, {
            projectId: alpha,
            ...save,
          }),
        ).rejects.toThrow(`Project ${alpha} not found.`);
    expect(metadataSent).toHaveLength(6);
    for (const [operation, params] of metadataSent) {
      expect(operation).toBe('core.workspace.update');
      expect(params).toMatchObject({ requireKind: 'cowork' });
    }
    expect(records(alpha)).toEqual(before);

    // A wire caller's requireKind is forwarded as sent and refused the same way.
    if (!revisionsRuntime) throw new Error('runtime not started');
    const key = 'cowork-precondition-wire';
    await expect(
      revisionsRuntime.instruction(
        'core.workspace.update',
        {
          workspaceId: alpha,
          requireKind: 'cowork',
          patch: { name: 'Hijacked' },
          _meta: { idempotencyKey: key },
        },
        { caller: writer, metadata: { idempotencyKey: key } },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
    expect(metadataSent.at(-1)?.[1]).toMatchObject({
      workspaceId: alpha,
      requireKind: 'cowork',
    });
    expect(records(alpha)).toEqual(before);

    // A Cowork row whose workspace.json isn't Cowork is refused the same way,
    // also when the save changes no manifest field.
    // A window's create goes to the daemon (CAN-9912 L6 S2), which this
    // runtime can't reach; the bridge's still runs in process.
    const created = (await call(IPC_CHANNELS.chatProjectCreate, remoteSender, {
      name: 'Notes',
    })) as { project: { id: string } };
    const cowork = created.project.id;
    const manifestPath = join(getWorkspaceDir(cowork), 'workspace.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, type: 'multi-repo', repos: [] }),
    );
    const mismatched = records(cowork);
    await expect(
      call(IPC_CHANNELS.chatProjectUpdate, remoteSender, {
        projectId: cowork,
        name: 'Renamed',
      }),
    ).rejects.toThrow(`Project ${cowork} not found.`);
    expect(records(cowork)).toEqual(mismatched);
  }, 60_000);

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

  // CAN-3798 PR B: the two workspace edits check a revision they send, and a
  // stale one reaches the renderer as a typed conflict it can refresh on.
  /** The revisions a load held, then a rename and an unchecked move past them. */
  async function staleAfterChange(): Promise<{
    workspace: number;
    collection: number;
  }> {
    const held = (await load()).revisions;
    const workspace = held?.workspaces[alpha];
    const collection = held?.collection;
    if (workspace === undefined || collection === undefined)
      throw new Error('no revisions published');
    await renameAll('(2)');
    await call(IPC_CHANNELS.workspaceReorder, localSender, {
      activeWorkspaceId: beta,
      overWorkspaceId: alpha,
    });
    return { workspace, collection };
  }

  async function refusal(
    channel: string,
    sender: { id: number },
    request: unknown,
  ): Promise<unknown> {
    try {
      await call(channel, sender, request);
    } catch (error) {
      return error;
    }
    throw new Error(`${channel} was not refused`);
  }

  /** What the renderer decodes from main's rejection of `thrown`. */
  function rendererFailure(channel: string, thrown: unknown): unknown {
    const rejection = toIpcRejection(channel, thrown);
    return decodeIpcAppError(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    )?.operationFailure;
  }

  async function pinned(id: string): Promise<boolean> {
    return (await load()).items.find((item) => item.id === id)?.pinned === true;
  }

  async function order(): Promise<string[]> {
    return (await load()).items.map((item) => item.id);
  }

  it.each([
    ['the local window', localSender],
    ['a paired controller', remoteSender],
  ])(
    'refuses a stale workspace:update-metadata from %s as a typed revision conflict, and checks only a sent revision',
    async (_label, sender) => {
      const stale = await staleAfterChange();

      const refused = await refusal(
        IPC_CHANNELS.workspaceUpdateMetadata,
        sender,
        { workspaceId: alpha, pinned: true, expectedRevision: stale.workspace },
      );

      expect(
        rendererFailure(IPC_CHANNELS.workspaceUpdateMetadata, refused),
      ).toEqual({
        status: 'conflict',
        code: 'core.workspace.revisionConflict',
        retry: { kind: 'after_refresh', resource: 'core.workspace.get' },
      });
      expect(await pinned(alpha)).toBe(false);

      await call(IPC_CHANNELS.workspaceUpdateMetadata, sender, {
        workspaceId: alpha,
        pinned: true,
        expectedRevision: (await load()).revisions?.workspaces[alpha],
      });
      expect(await pinned(alpha)).toBe(true);
      // Without a revision the edit is unchecked, as before.
      await call(IPC_CHANNELS.workspaceUpdateMetadata, sender, {
        workspaceId: alpha,
        pinned: false,
      });
      expect(await pinned(alpha)).toBe(false);
    },
    60_000,
  );

  it('refuses a stale workspace:reorder as a typed revision conflict and moves with the current one', async () => {
    const stale = await staleAfterChange();
    const before = await order();
    const [first, second] = before;
    if (!first || !second) throw new Error('two workspaces expected');

    const refused = await refusal(IPC_CHANNELS.workspaceReorder, localSender, {
      activeWorkspaceId: second,
      overWorkspaceId: first,
      expectedRevision: stale.collection,
    });

    expect(rendererFailure(IPC_CHANNELS.workspaceReorder, refused)).toEqual({
      status: 'conflict',
      code: 'core.workspace.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.workspace.list' },
    });
    expect(await order()).toEqual(before);

    await call(IPC_CHANNELS.workspaceReorder, localSender, {
      activeWorkspaceId: second,
      overWorkspaceId: first,
      expectedRevision: (await load()).revisions?.collection,
    });
    expect(await order()).toEqual([second, first]);
  }, 60_000);

  it('refuses a malformed revision before writing, and leaves other failures untyped', async () => {
    const before = await order();
    for (const expectedRevision of [-1, 1.5, '3', null, Number.NaN]) {
      await expect(
        call(IPC_CHANNELS.workspaceUpdateMetadata, localSender, {
          workspaceId: alpha,
          pinned: true,
          expectedRevision,
        }),
      ).rejects.toThrow('Invalid expectedRevision');
      await expect(
        call(IPC_CHANNELS.workspaceReorder, localSender, {
          activeWorkspaceId: beta,
          overWorkspaceId: alpha,
          expectedRevision,
        }),
      ).rejects.toThrow('Invalid expectedRevision');
    }
    expect(await pinned(alpha)).toBe(false);
    expect(await order()).toEqual(before);

    // A refusal that is not a revision conflict keeps no typed failure.
    const missing = await refusal(
      IPC_CHANNELS.workspaceUpdateMetadata,
      localSender,
      { workspaceId: 'missing-workspace', pinned: true },
    );
    expect(
      rendererFailure(IPC_CHANNELS.workspaceUpdateMetadata, missing),
    ).toBeUndefined();
  }, 60_000);

  // The renderer store over these real handlers: an edit takes the revision
  // it sends, so the window's next edit of that workspace is not refused by
  // its own earlier write, and only that workspace's revision goes.
  interface RendererStores {
    projects: typeof ProjectsStoreHook;
    sent: Record<string, unknown>[];
    toasts: unknown[];
  }

  async function rendererStores(): Promise<RendererStores> {
    const sent: Record<string, unknown>[] = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        api: {
          loadProjects: () => call(IPC_CHANNELS.projectsLoad, localSender),
          updateWorkspaceMetadata: (request: Record<string, unknown>) => {
            sent.push({ ...request });
            return call(
              IPC_CHANNELS.workspaceUpdateMetadata,
              localSender,
              request,
            );
          },
          getDiffStatsBatch: () => Promise.resolve([]),
        },
        appErrors: { resolveOperationFailure: (): undefined => undefined },
        setTimeout,
        clearTimeout,
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { visibilityState: 'visible', hasFocus: () => true },
    });
    const { useProjectsStore } =
      await import('../../renderer/src/stores/projectsStore');
    const { useGitHubStore }: { useGitHubStore: typeof GitHubStoreHook } =
      await import('../../renderer/src/stores/githubStore');
    const toasts: unknown[] = [];
    jest
      .spyOn(useGitHubStore.getState(), 'addToast')
      .mockImplementation((...args: unknown[]) => {
        toasts.push(args);
      });
    useProjectsStore.setState({ projects: [], workspaceRevisions: null });
    await useProjectsStore.getState().loadProjects({ silent: true });
    return { projects: useProjectsStore, sent, toasts };
  }

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  });

  it('lands two edits of one workspace from the renderer store: the second sends no revision', async () => {
    const { projects, sent, toasts } = await rendererStores();
    const held = projects.getState().workspaceRevisions?.workspaces[alpha];
    expect(held).toBeDefined();

    await projects.getState().setWorkspacePinned(alpha, true);
    await projects.getState().setWorkspaceItemSortMode(alpha, 'last-updated');

    expect(sent).toEqual([
      { workspaceId: alpha, pinned: true, expectedRevision: held },
      { workspaceId: alpha, itemSortMode: 'last-updated' },
    ]);
    expect(toasts).toEqual([]);
    expect(
      (await load()).items.find((item) => item.id === alpha),
    ).toMatchObject({ pinned: true, itemSortMode: 'last-updated' });
  }, 60_000);

  it("takes only the edited workspace's revision: another workspace's stays held and its edit sends it", async () => {
    const { projects, sent, toasts } = await rendererStores();
    const held = projects.getState().workspaceRevisions;
    const betaRevision = held?.workspaces[beta];
    expect(held?.workspaces[alpha]).toBeDefined();
    expect(betaRevision).toBeDefined();

    await projects.getState().setWorkspacePinned(alpha, true);

    expect(projects.getState().workspaceRevisions).toEqual({
      ...held,
      workspaces: { [beta]: betaRevision },
    });

    await projects.getState().setWorkspacePinned(beta, true);

    expect(sent.at(-1)).toEqual({
      workspaceId: beta,
      pinned: true,
      expectedRevision: betaRevision,
    });
    expect(toasts).toEqual([]);
    expect((await load()).items.find((item) => item.id === beta)?.pinned).toBe(
      true,
    );
  }, 60_000);
});

describe('workspace:read-drift-summary on core-daemon (CAN-9910)', () => {
  const WORKTREE = 'wt';
  // The daemon's real module over the same data root, as core-daemon wires it.
  const daemonModule = (): ReturnType<
    typeof createCoreWorkspaceDriftReadModule
  > =>
    createCoreWorkspaceDriftReadModule({
      dataRoot: data,
      normalizer: desktopWorkspaceConfigNormalizer,
      canopyJson: {
        candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
        async read(dirPath) {
          const path = (await findExistingProjectConfigFile(dirPath)) ?? '';
          try {
            const file = await readCanopyJson(dirPath);
            return file === null
              ? { kind: 'missing' }
              : { kind: 'valid', path, file };
          } catch (error) {
            return {
              kind: 'invalid',
              path,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        },
      },
      repoRoot: () => Promise.reject(new Error('no reference read')),
      productName: 'Golden',
    });
  const repoRow = (
    id: string,
    extra: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    name: id,
    repoPath: join(root, 'drift-repos', id),
    ...extra,
  });
  function seed(
    workspaceId: string,
    manifest: Record<string, unknown>,
    config: string | Record<string, unknown> | null,
  ): void {
    json(join(data, 'workspaces', workspaceId, 'workspace.json'), {
      version: 1,
      name: workspaceId,
      repos: [],
      ...manifest,
    });
    const checkout = join(
      data,
      'workspaces',
      workspaceId,
      'worktrees',
      WORKTREE,
    );
    mkdirSync(checkout, { recursive: true });
    if (config === null) return;
    const [primary] = getProjectConfigFileCandidates(checkout);
    if (!primary) throw new Error('no config file name');
    writeFileSync(
      primary,
      typeof config === 'string' ? config : JSON.stringify(config),
    );
  }

  let sent: jest.SpyInstance;
  beforeEach(() => {
    const module = daemonModule();
    const handler = module.handlers.queries['core.workspace.drift.summary.get'];
    if (!handler) throw new Error('drift summary is not served');
    sent = jest
      .spyOn(daemonWorkspaceReadRoute, 'readWorkspaceDriftSummaryInDaemon')
      // The handler context carries nothing this read uses.
      .mockImplementation(
        async (params) => (await handler(params, {} as never)) as never,
      );
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const cases: ReadonlyArray<{
    readonly id: string;
    // Built per test: the temporary root exists only once beforeAll ran.
    readonly manifest: () => Record<string, unknown>;
    readonly config: string | Record<string, unknown> | null;
    readonly expected: readonly [boolean, number, number];
  }> = [
    // A local combination has no source manifest to drift from.
    {
      id: 'drift-local',
      manifest: () => ({ type: 'multi-repo' }),
      config: null,
      expected: [false, 0, 0],
    },
    {
      id: 'drift-missing',
      manifest: () => ({ type: 'multi-repo', sourceRepoPath: root }),
      config: null,
      expected: [true, 1, 0],
    },
    {
      id: 'drift-invalid',
      manifest: () => ({ type: 'multi-repo', sourceRepoPath: root }),
      config: '{ not json',
      expected: [true, 1, 0],
    },
    {
      id: 'drift-single-ok',
      manifest: () => ({ type: 'single-repo', repoPath: root }),
      config: null,
      expected: [false, 0, 0],
    },
    {
      id: 'drift-single-repos',
      manifest: () => ({ type: 'single-repo', repoPath: root }),
      config: { version: 1, repos: [] },
      expected: [true, 1, 0],
    },
    {
      id: 'drift-multi-no-repos',
      manifest: () => ({ type: 'multi-repo', sourceRepoPath: root }),
      config: { version: 1 },
      expected: [true, 1, 0],
    },
    {
      id: 'drift-multi-bindings',
      manifest: () => ({
        type: 'multi-repo',
        sourceRepoPath: root,
        suppressedRepoIds: ['quiet'],
        repos: [
          repoRow('same', {
            source: 'manifest',
            manifestUrl: 'https://x/same',
          }),
          repoRow('moved', {
            source: 'manifest',
            manifestUrl: 'https://x/old',
          }),
          repoRow('gone', {
            source: 'manifest',
            manifestUrl: 'https://x/gone',
          }),
          repoRow('local', { source: 'local' }),
          repoRow('quiet', { source: 'manifest', manifestUrl: 'https://x/q' }),
        ],
      }),
      config: {
        version: 1,
        repos: [
          { id: 'same', name: 'same', url: 'https://x/same' },
          { id: 'moved', name: 'moved', url: 'https://x/new' },
          { id: 'extra', name: 'extra', url: 'https://x/extra' },
          { id: 'quiet', name: 'quiet', url: 'https://x/other' },
        ],
      },
      // moved: URL mismatch; extra: no local binding; gone: left out.
      expected: [true, 3, 0],
    },
  ];

  it.each(cases)(
    '$id answers the daemon counts, equal to main in-process check',
    async ({ id, manifest, config, expected }) => {
      seed(id, manifest(), config);
      const answer = await ipc(IPC_CHANNELS.workspaceReadDriftSummary, {
        workspaceId: id,
        worktreeId: WORKTREE,
      });
      const [hasDrift, blockingIssueCount, warningIssueCount] = expected;
      expect(answer).toEqual({
        hasDrift,
        blockingIssueCount,
        warningIssueCount,
      });
      expect(sent).toHaveBeenCalledWith(
        { workspaceId: id, worktreeId: WORKTREE },
        caller,
      );
    },
    60_000,
  );

  it('refuses an invalid id with the desktop message before sending', async () => {
    await expect(
      ipc(IPC_CHANNELS.workspaceReadDriftSummary, {
        workspaceId: 'Bad/..',
        worktreeId: WORKTREE,
      }),
    ).rejects.toThrow('Invalid workspaceId');
    expect(sent).not.toHaveBeenCalled();
    const handler =
      daemonModule().handlers.queries['core.workspace.drift.summary.get'];
    await expect(
      Promise.resolve(
        handler?.(
          { workspaceId: 'drift-local', worktreeId: '../x' },
          {} as never,
        ),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });

  it('a latched daemon refuses as unavailable and nothing reads in process', async () => {
    sent.mockRestore();
    // Main has no drift check of its own (CAN-9912): none runs anywhere.
    const compute = jest.spyOn(
      coreWorkspaceDrift,
      'computeWorkspaceDriftIssues',
    );
    const health = daemonHealth.getElectronDaemonHealth();
    jest
      .spyOn(daemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({ ...health, isLatched: () => true });
    seed('drift-latched', { type: 'multi-repo', sourceRepoPath: root }, null);
    await expect(
      ipc(IPC_CHANNELS.workspaceReadDriftSummary, {
        workspaceId: 'drift-latched',
        worktreeId: WORKTREE,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(compute).not.toHaveBeenCalled();
  });
});

describe('workspace:request-reference-repo-refresh (CAN-9912)', () => {
  it('stays a best-effort hint that resolves without waiting on the daemon', async () => {
    const { requestRefresh } = jest.requireMock<{ requestRefresh: jest.Mock }>(
      '../lib/workspace-reference-repo',
    );
    requestRefresh.mockClear();
    await expect(
      ipc(IPC_CHANNELS.workspaceRequestReferenceRepoRefresh, {
        workspaceId: 'multi',
        force: true,
      }),
    ).resolves.toBeUndefined();
    await expect(
      ipc(IPC_CHANNELS.workspaceRequestReferenceRepoRefresh, {
        workspaceId: 'multi',
      }),
    ).resolves.toBeUndefined();
    expect(requestRefresh.mock.calls).toEqual([
      ['multi', true],
      ['multi', false],
    ]);
  });
});
