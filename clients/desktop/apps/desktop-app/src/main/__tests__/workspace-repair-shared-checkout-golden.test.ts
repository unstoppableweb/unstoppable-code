import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { BrowserWindow } from 'electron';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as FsPromises from 'node:fs/promises';
import type * as WorktreeDiscovery from '../ipc/worktree-discovery';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';

const mockSent: { channel: string; payload: unknown }[] = [];
jest.mock('../lib/window-send', () => ({
  sendToWindow: (_window: unknown, channel: string, payload: unknown): number =>
    mockSent.push({ channel, payload }),
}));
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
jest.mock('../lib/workspace-worktree-runtime', () => ({
  startWorkspaceWorktreePostCreateSetup: jest.fn(),
  startWorkspaceRepoSetupAndDiscovery: jest.fn(),
  resolveWorkspaceWorktreeBranchName: jest.fn(() => Promise.resolve('task')),
}));
jest.mock('../lib/workspace-reference-repo', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  ),
  requestRefresh: jest.fn(),
  startReferenceRepoStatusEvents: jest.fn(),
}));
jest.mock('../ipc/worktree-discovery', () => ({
  ...jest.requireActual<typeof WorktreeDiscovery>('../ipc/worktree-discovery'),
  triggerDiscovery: jest.fn(),
}));
jest.setTimeout(30_000);

import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as daemonConnection from '../canopy-runtime/electron-daemon-connection';
import * as daemonGitEnvironment from '../canopy-runtime/daemon-git-environment';
import * as daemonChatMigrate from '../canopy-runtime/daemon-chat-adhoc-migrate-route';
import { setChatScopeSplitRouteForTests } from '../canopy-runtime/daemon-chat-scope-split-route';
import * as daemonChatSessions from '../canopy-runtime/daemon-chat-sessions-route';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { registerDesktopDaemonWorktreeRepairRoute } from '../canopy-runtime/electron-daemon-worktree-repair-access';
import {
  registerDaemonWorktreeRepoMembershipRoute,
  createDaemonWorktreeRepoMembershipRoute,
  type DaemonWorktreeRepoMembershipClient,
} from '../lib/daemon-worktree-repo-membership-route';
import { createDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { registerWorkspaceHandlers } from '../ipc/workspaces';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import * as ledgerLifecycle from '../ledger/lifecycle';
import * as combineChats from '../lib/adhoc-combine-chats';
import * as combineCore from '../lib/adhoc-combine-core';
import { settleSetAsides } from '../lib/combine-set-aside-recovery';
import * as gitModule from '../lib/git';
import * as hookRunner from '../lib/hook-runner';
import * as mainProcessLogging from '../lib/main-process-logging';
import { resolveMemberCheckoutPath } from '../lib/member-checkout-path';
import {
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesRootDir,
} from '../lib/paths';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import * as sessionChatScope from '../services/session-chat-scope-reads';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import * as workspacePersistence from '../lib/workspace-persistence';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from '../lib/workspace-persistence';
import { readEffectiveWorkspaceConfig } from '../lib/workspace-source';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../lib/workspace-registry';
import { validateWorktreeHealth } from '../lib/worktree-health';
import * as hostPlatform from '@canopy/core-platform/host-platform';
import * as serviceRemoval from '@canopy/core-runtime/node/git/safe-worktree-removal';
import * as appRemoval from '../lib/worktree-process-cleanup';
import { WorktreeProcessCleanupError } from '../lib/worktree-process-cleanup';
import * as decisionPort from '../lib/worktree-record-decision-port';
import * as gitSetup from '../lib/worktree-git-setup';
import * as sourceControl from '../lib/workspace-source-control';
import { triggerDiscovery } from '../ipc/worktree-discovery';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  createRoutedCliWorkspace,
  type RoutedWorkspaceCreateRequest,
} from '@canopy/desktop-shared/node/w5-routed-writes/workspace-create';
import { createRoutedCliWorktree } from '@canopy/desktop-shared/node/w5-routed-writes/worktree-create';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'repair-golden',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [
    'worker.filesystem.read',
    'core.workspace.read',
    'core.chat.read',
    'core.chat.write',
    'core.worktree.read',
  ],
};
const UUID = 'c0ffee00-1234-4abc-8def-0123456789ab';
const WINDOW = { sender: { id: 1 } };
const ORIGIN_UNCHECKED_COPY = {
  title: "Couldn't check the branch on origin.",
  description: 'Try again when origin is reachable.',
};

async function ipcPresentation(
  thrown: unknown,
  channel: string,
  raw: boolean,
): Promise<{ appError?: unknown; legacy?: string } | undefined> {
  const { toIpcRejection } = await import('../ipc/app-error-rejection');
  const { decodeIpcAppError, formatIpcLegacyError } =
    await import('@canopy/protocol/app-errors/ipc-rejection');
  const appErrorPolicy = await import('../ipc/app-error-policy');
  const policy = jest
    .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
    .mockReturnValue(raw);
  let rejection: Error;
  try {
    rejection = toIpcRejection(channel, thrown);
  } finally {
    policy.mockRestore();
  }
  return decodeIpcAppError(
    formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
  );
}
const stableRepairPresentation = (
  thrown: unknown,
): ReturnType<typeof ipcPresentation> =>
  ipcPresentation(thrown, IPC_CHANNELS.workspaceRepairWorktree, false);
let root: string;
let data: string;
let runtime: ReturnType<typeof createDesktopRuntime>;
let saved: NodeJS.ProcessEnv;
let closeW5Store: (() => Promise<void>) | undefined;
let w5Store: W5CommitLogFileStore;
const workspaceIds: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}
function json(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function repo(name: string, source: boolean): string {
  const path = join(root, name);
  mkdirSync(path);
  git(path, ['init', '-qb', 'main']);
  git(path, ['config', 'user.name', 'Golden']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  if (source) {
    json(join(path, 'canopy.json'), { version: 1, repos: [] });
    writeFileSync(join(path, '.gitignore'), 'repos/\n');
  } else writeFileSync(join(path, 'README'), name);
  git(path, ['add', '.']);
  git(path, ['commit', '-qm', 'initial']);
  return path;
}
function registerIndex(): void {
  json(join(data, 'workspaces/index.json'), {
    version: 1,
    workspaces: workspaceIds.map((id, order) => ({
      id,
      name: id,
      type: 'multi-repo',
      color: '#000',
      collapsed: false,
      order,
    })),
  });
  registerWorkspaceTypes(
    new Map(workspaceIds.map((id) => [id, 'multi-repo' as const])),
  );
}

function seed(
  ws: string,
  included: string[] | undefined,
  recorded: boolean,
  order: string[] = ['a', 'b'],
  name = 'task',
): string {
  workspaceIds.push(ws);
  registerIndex();
  const source = repo(`${ws}-source`, true);
  const shared = repo(`${ws}-shared`, false);
  json(join(data, 'workspaces', ws, 'workspace.json'), {
    version: 1,
    type: 'multi-repo',
    sourceRepoPath: source,
    repos: order.map((id) => ({ id, name: id, repoPath: shared })),
  });
  const checkout = join(data, 'workspaces', ws, 'worktrees', name);
  json(join(data, 'workspaces', ws, 'worktrees.json'), {
    version: 2,
    worktrees: [
      {
        uuid: UUID,
        displayName: name,
        branchName: 'task',
        createdAt: '2026-12-01T00:00:00.000Z',
        setupPhase: 'git-pending',
        ...(included ? { includedRepoIds: included } : {}),
        ...(recorded
          ? {
              creation: {
                operationId: 'op-1',
                state: 'recovery-required',
                phase: 'source-root-repair',
                checkouts: [
                  { repositoryPath: source, checkoutPath: checkout },
                  {
                    repositoryPath: shared,
                    checkoutPath: join(checkout, 'repos', 'a'),
                  },
                ],
              },
            }
          : {}),
      },
    ],
  });
  git(source, ['worktree', 'add', '-qb', 'task', checkout]);
  return shared;
}

function repair(ws: string): Promise<unknown> {
  const handler = mockHandlers.get(IPC_CHANNELS.workspaceRepairWorktree);
  if (!handler) throw new Error('missing handler');
  return handler({}, { workspaceId: ws, worktreeId: UUID, branchName: 'task' });
}

function memberFolders(ws: string, name = 'task'): string[] {
  return readdirSync(join(data, 'workspaces', ws, 'worktrees', name, 'repos'));
}

function savedRow(ws: string): unknown {
  const { worktrees } = JSON.parse(
    readFileSync(join(data, 'workspaces', ws, 'worktrees.json'), 'utf8'),
  ) as {
    worktrees: { setupPhase?: string; creation?: { state?: string } }[];
  };
  return {
    setupPhase: worktrees[0]?.setupPhase,
    creation: worktrees[0]?.creation?.state,
  };
}
const READY = { setupPhase: 'git-ready', creation: 'complete' };

async function resolved(ws: string, repoId: string): Promise<string[]> {
  resetWorkspaceRegistry();
  registerIndex();
  await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false });
  return [
    resolveWorktreeCwd(ws, UUID, repoId),
    await resolveMemberCheckoutPath(
      ws,
      UUID,
      repoId,
      async () => (await readWorkspaceConfig(ws)).repos,
    ),
  ];
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'repair-shared-golden-')));
  data = join(root, 'data');
  saved = { ...process.env };
  process.env.CANOPY_DATA_DIR = data;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  const window = new BrowserWindow();
  runtime = createDesktopRuntime();
  registerWorkspaceHandlers(() => window, {
    dispatcher: runtime,
    resolveCaller: (event) =>
      event.sender?.id === 42
        ? { ...caller, clientInstanceId: 'electron-web-contents:42' }
        : caller,
  });
  registerIndex();
  closeW5Store = await installRoutedW5GoldenStore({
    onStore: (store) => {
      w5Store = store;
    },
  });
});
afterEach(async () => {
  await settleDetachedWork();
});
afterAll(async () => {
  await closeW5Store?.();
  await settleDetachedWork();
  await runtime?.shutdown();
  for (const key of Object.keys(process.env))
    if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

it('repairs an alias-only row at its recorded folder, not the current owner, where health and readers look', async () => {
  seed('alias-only', ['b'], true, ['b', 'a']);
  await repair('alias-only');
  const recordedFolder = getWorkspaceWorktreeRepoDir('alias-only', UUID, 'a');
  expect(memberFolders('alias-only')).toEqual(['a']);
  expect(git(recordedFolder, ['branch', '--show-current'])).toBe('task');
  expect(savedRow('alias-only')).toEqual(READY);
  expect(await validateWorktreeHealth('alias-only', UUID)).toBeNull();
  expect(await resolved('alias-only', 'b')).toEqual([
    recordedFolder,
    recordedFolder,
  ]);
});

it("keeps, where readers find it, a checkout an earlier repair left at the member's own folder", async () => {
  const shared = seed('earlier-repair', ['b'], true);
  const ownFolder = getWorkspaceWorktreeRepoDir('earlier-repair', UUID, 'b');
  git(shared, ['worktree', 'add', '-q', '-b', 'task', ownFolder]);
  expect(await validateWorktreeHealth('earlier-repair', UUID)).toBeNull();
  expect(await resolved('earlier-repair', 'b')).toEqual([ownFolder, ownFolder]);
  await repair('earlier-repair');
  expect(resolveWorktreeCwd('earlier-repair', UUID, 'b')).toBe(ownFolder);
  expect(memberFolders('earlier-repair')).toEqual(['b']);
  expect(git(ownFolder, ['branch', '--show-current'])).toBe('task');
  expect(savedRow('earlier-repair')).toEqual(READY);
  expect(await validateWorktreeHealth('earlier-repair', UUID)).toBeNull();
  expect(await resolved('earlier-repair', 'b')).toEqual([ownFolder, ownFolder]);
});

it("refuses, as on develop, a plain folder at a member's own path beside a valid recorded checkout", async () => {
  const shared = seed('plain-own', ['b'], true);
  git(shared, [
    'worktree',
    'add',
    '-q',
    '-b',
    'task',
    getWorkspaceWorktreeRepoDir('plain-own', UUID, 'a'),
  ]);
  const ownFolder = getWorkspaceWorktreeRepoDir('plain-own', UUID, 'b');
  mkdirSync(ownFolder);
  writeFileSync(join(ownFolder, 'notes.txt'), 'not a checkout');
  await expect(repair('plain-own')).rejects.toThrow(
    /"b" has an existing directory that is not a registered worktree/,
  );
  expect(savedRow('plain-own')).not.toEqual(READY);
  expect(await validateWorktreeHealth('plain-own', UUID)).not.toBeNull();
});

it('adds a recorded group checkout once for a full-scope row', async () => {
  seed('full-scope', undefined, true, ['b', 'a']);
  await repair('full-scope');
  const recordedFolder = getWorkspaceWorktreeRepoDir('full-scope', UUID, 'a');
  expect(memberFolders('full-scope')).toEqual(['a']);
  expect(savedRow('full-scope')).toEqual(READY);
  expect(await validateWorktreeHealth('full-scope', UUID)).toBeNull();
  for (const member of ['a', 'b'])
    expect(await resolved('full-scope', member)).toEqual([
      recordedFolder,
      recordedFolder,
    ]);
});

function keepMembers(ws: string, ids: string[], shared: string): void {
  const path = join(data, 'workspaces', ws, 'workspace.json');
  const config = JSON.parse(readFileSync(path, 'utf8')) as object;
  json(path, {
    ...config,
    repos: ids.map((id) => ({ id, name: id, repoPath: shared })),
  });
}

function removeStaleFolder(ws: string, repoId: string): Promise<unknown> {
  const handler = mockHandlers.get(
    IPC_CHANNELS.workspaceRemoveRepoFromWorktree,
  );
  if (!handler) throw new Error('missing handler');
  return handler(WINDOW, { workspaceId: ws, worktreeId: UUID, repoId });
}

it('keeps a stale folder that a remaining member still resolves to, and removes one no member uses', async () => {
  const shared = seed('owner-removed', ['b'], true);
  await repair('owner-removed');
  const sharedFolder = getWorkspaceWorktreeRepoDir('owner-removed', UUID, 'a');
  writeFileSync(join(sharedFolder, 'uncommitted.txt'), 'work');
  keepMembers('owner-removed', ['b'], shared);
  expect(await resolved('owner-removed', 'b')).toEqual([
    sharedFolder,
    sharedFolder,
  ]);
  await expect(removeStaleFolder('owner-removed', 'a')).rejects.toThrow(
    /still the checkout for b/,
  );
  expect(memberFolders('owner-removed')).toEqual(['a']);
  expect(readFileSync(join(sharedFolder, 'uncommitted.txt'), 'utf8')).toBe(
    'work',
  );

  const unrecorded = seed('unused-stale', ['a'], false);
  await repair('unused-stale');
  keepMembers('unused-stale', ['b'], unrecorded);
  await removeStaleFolder('unused-stale', 'a');
  expect(memberFolders('unused-stale')).toEqual([]);
});

it("keeps a configured owner's folder that another member reads, and removes one only its own member reads", async () => {
  seed('suppressed-owner', ['b'], true);
  await repair('suppressed-owner');
  const sharedFolder = getWorkspaceWorktreeRepoDir(
    'suppressed-owner',
    UUID,
    'a',
  );
  writeFileSync(join(sharedFolder, 'uncommitted.txt'), 'work');
  json(join(root, 'suppressed-owner-source', 'canopy.json'), {
    version: 1,
    repos: ['a', 'b'].map((id) => ({
      id,
      name: id,
      url: 'https://example.com/shared.git',
    })),
  });
  const path = join(data, 'workspaces', 'suppressed-owner', 'workspace.json');
  json(path, {
    ...(JSON.parse(readFileSync(path, 'utf8')) as object),
    suppressedRepoIds: ['a'],
  });
  const ids = (repos: { id: string }[]): string[] => repos.map(({ id }) => id);
  expect(ids((await readWorkspaceConfig('suppressed-owner')).repos)).toEqual([
    'a',
    'b',
  ]);
  expect(
    ids((await readEffectiveWorkspaceConfig('suppressed-owner')).repos),
  ).toEqual(['b']);
  expect(await resolved('suppressed-owner', 'b')).toEqual([
    sharedFolder,
    sharedFolder,
  ]);
  await expect(removeStaleFolder('suppressed-owner', 'a')).rejects.toThrow(
    /still the checkout for b/,
  );
  expect(memberFolders('suppressed-owner')).toEqual(['a']);
  expect(readFileSync(join(sharedFolder, 'uncommitted.txt'), 'utf8')).toBe(
    'work',
  );

  seed('unshared-configured', ['a'], false);
  await repair('unshared-configured');
  const config = join(
    data,
    'workspaces',
    'unshared-configured',
    'workspace.json',
  );
  const settings = JSON.parse(readFileSync(config, 'utf8')) as {
    repos: { id: string; name: string; repoPath: string }[];
  };
  json(config, {
    ...settings,
    repos: settings.repos.map((member) =>
      member.id === 'b'
        ? { ...member, repoPath: repo('unshared-configured-other', false) }
        : member,
    ),
  });
  await removeStaleFolder('unshared-configured', 'a');
  expect(memberFolders('unshared-configured')).toEqual([]);
});

it('keeps a stale folder, without refusing the removal, while settings or its row are unreadable', async () => {
  for (const [ws, unreadable] of [
    ['settings-unreadable', 'workspace.json'],
    ['row-unreadable', 'worktrees.json'],
  ]) {
    const shared = seed(ws, ['b'], true, ['a', 'b'], UUID);
    await repair(ws);
    const sharedFolder = getWorkspaceWorktreeRepoDir(ws, UUID, 'a');
    writeFileSync(join(sharedFolder, 'uncommitted.txt'), 'work');
    keepMembers(ws, ['b'], shared);
    const path = join(data, 'workspaces', ws, unreadable);
    const readable = readFileSync(path, 'utf8');
    writeFileSync(path, '{');
    await expect(removeStaleFolder(ws, 'a')).resolves.toBeUndefined();
    writeFileSync(path, readable);
    expect(memberFolders(ws, UUID)).toEqual(['a']);
    expect(readFileSync(join(sharedFolder, 'uncommitted.txt'), 'utf8')).toBe(
      'work',
    );
  }
});

it("repairs a row with no record at the member's own folder", async () => {
  seed('no-record', ['b'], false);
  await repair('no-record');
  const ownFolder = getWorkspaceWorktreeRepoDir('no-record', UUID, 'b');
  expect(memberFolders('no-record')).toEqual(['b']);
  expect(await validateWorktreeHealth('no-record', UUID)).toBeNull();
  expect(await resolved('no-record', 'b')).toEqual([ownFolder, ownFolder]);
});

describe('repair and add-repository keep the recorded checkout repository true (CAN-9520)', () => {
  const restores: (() => void)[] = [];
  afterEach(() => {
    while (restores.length) restores.pop()?.();
  });

  interface Recorded {
    a: string;
    b: string;
    member: string;
    checkout: string;
  }

  function seedRecorded(
    ws: string,
    state: 'complete' | 'recovery-required',
    record = true,
    recordedA?: (a: string) => string,
  ): Recorded {
    workspaceIds.push(ws);
    registerIndex();
    const source = repo(`${ws}-source`, true);
    const a = repo(`${ws}-a`, false);
    const b = repo(`${ws}-b`, false);
    json(join(data, 'workspaces', ws, 'workspace.json'), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: source,
      repos: [{ id: 'm', name: 'm', repoPath: a }],
    });
    const checkout = join(data, 'workspaces', ws, 'worktrees', 'task');
    const member = join(checkout, 'repos', 'm');
    const complete = state === 'complete';
    json(join(data, 'workspaces', ws, 'worktrees.json'), {
      version: 2,
      worktrees: [
        {
          uuid: UUID,
          displayName: 'task',
          branchName: 'task',
          createdAt: '2026-12-01T00:00:00.000Z',
          setupPhase: complete ? 'git-ready' : 'git-pending',
          ...(record
            ? {
                creation: {
                  operationId: 'op-1',
                  state,
                  phase: complete ? 'git-ready' : 'source-root-repair',
                  checkouts: [
                    { repositoryPath: source, checkoutPath: checkout },
                    {
                      repositoryPath: recordedA ? recordedA(a) : a,
                      checkoutPath: member,
                    },
                  ],
                },
              }
            : {}),
        },
      ],
    });
    git(source, ['worktree', 'add', '-qb', 'task', checkout]);
    if (complete) git(a, ['worktree', 'add', '-qb', 'task', member]);
    return { a, b, member, checkout };
  }

  function moveMember(ws: string, repoPath: string): void {
    const path = join(data, 'workspaces', ws, 'workspace.json');
    json(path, {
      ...(JSON.parse(readFileSync(path, 'utf8')) as object),
      repos: [{ id: 'm', name: 'm', repoPath }],
    });
  }

  function deleteMemberFolder({ a, member }: Recorded): void {
    rmSync(member, { recursive: true, force: true });
    git(a, ['worktree', 'prune']);
  }

  function rowOf(ws: string): {
    creation?: {
      checkouts: { repositoryPath: string; checkoutPath: string }[];
    };
  } {
    return (
      (
        JSON.parse(
          readFileSync(join(data, 'workspaces', ws, 'worktrees.json'), 'utf8'),
        ) as {
          worktrees: {
            creation?: {
              checkouts: { repositoryPath: string; checkoutPath: string }[];
            };
          }[];
        }
      ).worktrees[0] ?? {}
    );
  }

  function recordedRepository(
    ws: string,
    checkoutPath: string,
  ): string | undefined {
    return rowOf(ws).creation?.checkouts.find(
      (entry) => entry.checkoutPath === checkoutPath,
    )?.repositoryPath;
  }

  function commonDir(path: string): string {
    return realpathSync(
      git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
  }

  function addRepository(ws: string): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.workspaceAddRepoToWorktree);
    if (!handler) throw new Error('missing handler');
    return handler({}, { workspaceId: ws, worktreeId: UUID, repoId: 'm' });
  }

  function refuseRecordDecisions(): void {
    const apply = decisionPort.applyWorktreeRowDecision;
    const spy = jest
      .spyOn(decisionPort, 'applyWorktreeRowDecision')
      .mockImplementation((target, decision) =>
        decision.kind === 'recovery.record-checkout-repository'
          ? Promise.resolve({ status: 'not-found', worktree: null })
          : apply(target, decision),
      );
    restores.push(() => spy.mockRestore());
  }

  const TYPED_NOT_FOUND = {
    name: 'WorktreeCheckoutRecordError',
    reason: 'not-found',
  };

  it('records the repository a repair made the member checkout from after a Settings change', async () => {
    const seeded = seedRecorded('moved-repair', 'complete');
    moveMember('moved-repair', seeded.b);
    deleteMemberFolder(seeded);
    await repair('moved-repair');
    expect(recordedRepository('moved-repair', seeded.member)).toBe(seeded.b);
    expect(commonDir(seeded.member)).toBe(commonDir(seeded.b));
    expect(recordedRepository('moved-repair', seeded.checkout)).toBe(
      join(root, 'moved-repair-source'),
    );
  });

  it('records the repository add-repository made the checkout from after a Settings change', async () => {
    const seeded = seedRecorded('moved-add', 'complete');
    deleteMemberFolder(seeded);
    moveMember('moved-add', seeded.b);
    await addRepository('moved-add');
    expect(recordedRepository('moved-add', seeded.member)).toBe(seeded.b);
    expect(commonDir(seeded.member)).toBe(commonDir(seeded.b));
  });

  it('records the new repository before completing a retained source-root repair', async () => {
    const seeded = seedRecorded('moved-retained', 'recovery-required');
    moveMember('moved-retained', seeded.b);
    await repair('moved-retained');
    expect(recordedRepository('moved-retained', seeded.member)).toBe(seeded.b);
    expect(savedRow('moved-retained')).toEqual(READY);
  });

  it('leaves a retained creation incomplete when its record write is refused', async () => {
    const seeded = seedRecorded('refused-retained', 'recovery-required');
    moveMember('refused-retained', seeded.b);
    refuseRecordDecisions();
    await expect(repair('refused-retained')).rejects.toMatchObject(
      TYPED_NOT_FOUND,
    );
    expect(savedRow('refused-retained')).not.toEqual(READY);
    expect(recordedRepository('refused-retained', seeded.member)).toBe(
      seeded.a,
    );
  });

  it('writes nothing when the record already names the repository', async () => {
    const seeded = seedRecorded(
      'same-repository',
      'complete',
      true,
      (a) => `${a}/`,
    );
    deleteMemberFolder(seeded);
    await repair('same-repository');
    expect(recordedRepository('same-repository', seeded.member)).toBe(
      `${seeded.a}/`,
    );
  });

  it('adds no record to a row that has none', async () => {
    const seeded = seedRecorded('unrecorded', 'complete', false);
    moveMember('unrecorded', seeded.b);
    deleteMemberFolder(seeded);
    await repair('unrecorded');
    expect(rowOf('unrecorded').creation).toBeUndefined();
  });

  it('refuses, as on develop, an unrepaired checkout from the old repository and keeps its record', async () => {
    const seeded = seedRecorded('unrepaired', 'complete');
    moveMember('unrepaired', seeded.b);
    await expect(repair('unrepaired')).rejects.toThrow(
      /"m" has an existing directory that is not a registered worktree/,
    );
    expect(recordedRepository('unrepaired', seeded.member)).toBe(seeded.a);
  });

  it('fails a repair whose record write is refused, and a second repair records it', async () => {
    const seeded = seedRecorded('refused-repair', 'complete');
    moveMember('refused-repair', seeded.b);
    deleteMemberFolder(seeded);
    refuseRecordDecisions();
    await expect(repair('refused-repair')).rejects.toMatchObject(
      TYPED_NOT_FOUND,
    );
    expect(recordedRepository('refused-repair', seeded.member)).toBe(seeded.a);
    restores.pop()?.();
    await repair('refused-repair');
    expect(recordedRepository('refused-repair', seeded.member)).toBe(seeded.b);
  });

  it('fails an add-repository whose record write is refused without leaving its checkout, and a repair records it', async () => {
    const seeded = seedRecorded('refused-add', 'complete');
    deleteMemberFolder(seeded);
    moveMember('refused-add', seeded.b);
    refuseRecordDecisions();
    await expect(addRepository('refused-add')).rejects.toMatchObject(
      TYPED_NOT_FOUND,
    );
    expect(existsSync(seeded.member)).toBe(false);
    expect(recordedRepository('refused-add', seeded.member)).toBe(seeded.a);
    restores.pop()?.();
    await repair('refused-add');
    expect(recordedRepository('refused-add', seeded.member)).toBe(seeded.b);
  });

  it('records nothing for a row replaced after the repair observed it', async () => {
    const seeded = seedRecorded('replaced-row', 'complete');
    moveMember('replaced-row', seeded.b);
    deleteMemberFolder(seeded);
    const apply = decisionPort.applyWorktreeRowDecision;
    const spy = jest
      .spyOn(decisionPort, 'applyWorktreeRowDecision')
      .mockImplementationOnce(async (target, decision) => {
        const path = join(data, 'workspaces', 'replaced-row', 'worktrees.json');
        const list = JSON.parse(readFileSync(path, 'utf8')) as {
          worktrees: { createdAt: string }[];
        };
        for (const row of list.worktrees)
          row.createdAt = '2026-12-02T00:00:00.000Z';
        writeFileSync(path, JSON.stringify(list));
        return apply(target, decision);
      });
    restores.push(() => spy.mockRestore());
    await expect(repair('replaced-row')).rejects.toMatchObject(TYPED_NOT_FOUND);
    expect(recordedRepository('replaced-row', seeded.member)).toBe(seeded.a);
  });

  it('removes the checkout an add-repository made when its record write is refused, and a retry adds it', async () => {
    const seeded = seedRecorded('retried-add', 'complete');
    deleteMemberFolder(seeded);
    moveMember('retried-add', seeded.b);
    refuseRecordDecisions();
    await expect(addRepository('retried-add')).rejects.toMatchObject(
      TYPED_NOT_FOUND,
    );
    expect(existsSync(seeded.member)).toBe(false);
    expect(git(seeded.b, ['worktree', 'list', '--porcelain'])).not.toContain(
      seeded.member,
    );
    restores.pop()?.();
    await addRepository('retried-add');
    expect(recordedRepository('retried-add', seeded.member)).toBe(seeded.b);
    expect(commonDir(seeded.member)).toBe(commonDir(seeded.b));
  });

  it('never removes a folder an add-repository found in place', async () => {
    const seeded = seedRecorded('occupied-add', 'complete');
    deleteMemberFolder(seeded);
    moveMember('occupied-add', seeded.b);
    mkdirSync(seeded.member, { recursive: true });
    writeFileSync(join(seeded.member, 'keep.txt'), 'user work');
    refuseRecordDecisions();
    await expect(addRepository('occupied-add')).rejects.toThrow(
      /already exists and is not empty/,
    );
    expect(readFileSync(join(seeded.member, 'keep.txt'), 'utf8')).toBe(
      'user work',
    );
  });

  it('removes the checkout a combine made when its record write is refused, and a second combine adds it', async () => {
    workspaceIds.length = 0;
    resetWorkspaceRegistry();
    const seeded = seedRecorded('combine-src', 'complete');
    workspaceIds.push('combine-join');
    registerIndex();
    const joinSource = repo('combine-join-source', true);
    const joined = repo('combine-join-j', false);
    json(join(data, 'workspaces', 'combine-join', 'workspace.json'), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: joinSource,
      repos: [{ id: 'j', name: 'j', repoPath: joined }],
    });
    const combine = mockHandlers.get(
      IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace,
    );
    if (!combine) throw new Error('missing handler');
    const request = {
      sourceWorkspaceId: 'combine-src',
      sourceWorktreeId: UUID,
      joinWorkspaceId: 'combine-join',
      mode: 'update-source-workspace',
    };
    const configuredRepos = (): string[] =>
      (
        JSON.parse(
          readFileSync(
            join(data, 'workspaces', 'combine-src', 'workspace.json'),
            'utf8',
          ),
        ) as { repos: { repoPath: string }[] }
      ).repos.map((entry) => entry.repoPath);
    const members = join(seeded.checkout, 'repos');
    const activeChats = jest
      .spyOn(daemonChatSessions, 'readDaemonChatActiveSessions')
      .mockResolvedValue({ activeChatIds: [], sessions: [] });
    restores.push(() => activeChats.mockRestore());
    refuseRecordDecisions();
    await expect(combine(WINDOW, request)).rejects.toMatchObject(
      TYPED_NOT_FOUND,
    );
    expect(readdirSync(members)).toEqual(['m']);
    expect(configuredRepos()).toEqual([seeded.a]);
    restores.pop()?.();
    await combine(WINDOW, request);
    expect(activeChats.mock.calls).toEqual(
      Array(2).fill([{ projectId: 'combine-src', worktreeId: UUID }]),
    );
    expect(configuredRepos()).toContain(joined);
    const added = readdirSync(members).filter((name) => name !== 'm');
    expect(added).toHaveLength(1);
    expect(commonDir(join(members, added[0] ?? ''))).toBe(commonDir(joined));
  }, 60_000);
});

describe('programs that name a checkout when it is removed', () => {
  const CHECKOUT = '/checkouts/task';
  const APP = 90_000_002;
  const PROGRAMS = [
    { pid: APP, parentPid: 90_000_001, command: 'the app' },
    { pid: 90_000_003, parentPid: APP, command: `git -C ${CHECKOUT} status` },
    {
      pid: 90_000_005,
      parentPid: 90_000_004,
      command: `vim ${CHECKOUT}/notes.md`,
    },
  ];

  it.each(
    ['the app', 'the background service'].flatMap((remover) => [
      { remover, os: 'darwin' as const, signals: [] },
      { remover, os: 'win32' as const, signals: [] },
      {
        remover,
        os: 'linux' as const,
        signals: [`SIGTERM git -C ${CHECKOUT} status`],
      },
    ]),
  )(
    'when $remover removes a checkout on $os, only these signals go out: $signals',
    async ({ remover, os, signals }) => {
      const sent: string[] = [];
      let lists = 0;
      let running = PROGRAMS;
      const standIns = {
        currentPid: APP,
        listProcesses: (): Promise<typeof PROGRAMS> => {
          lists += 1;
          return Promise.resolve(running);
        },
        kill: (pid: number, signal: string): void => {
          const program = PROGRAMS.find((row) => row.pid === pid);
          sent.push(`${signal} ${program?.command ?? 'an unknown program'}`);
          running = running.filter((row) => row !== program);
        },
        isAlive: (pid: number): boolean =>
          running.some((row) => row.pid === pid),
        processIdentity: (): Promise<string> =>
          Promise.resolve('the same start'),
        delay: (): Promise<void> => Promise.resolve(),
        resolveRealPath: (path: string): Promise<string> =>
          Promise.resolve(path),
      };
      const platform = jest
        .spyOn(hostPlatform, 'hostOperatingSystem')
        .mockReturnValue(os);
      try {
        const ended =
          remover === 'the app'
            ? await appRemoval.terminateProcessesReferencingPath(CHECKOUT, {
                ...standIns,
                protectedPids: (rows) =>
                  appRemoval.protectedPidsForCurrentProcess(rows, APP),
              })
            : await serviceRemoval.terminateProcessesReferencingPath(CHECKOUT, {
                ...standIns,
                platform: os,
              });
        expect({ ended, sent, listed: lists > 0 }).toEqual({
          ended: signals.length,
          sent: signals,
          listed: os === 'linux',
        });
      } finally {
        platform.mockRestore();
      }
    },
  );
});

describe('worktrees that took one folder name (CAN-9913)', () => {
  const OTHER = 'c0ffee00-1234-4abc-8def-0123456789ac';
  const restores: (() => void)[] = [];
  beforeEach(() => {
    workspaceIds.length = 0;
    resetWorkspaceRegistry();
    answerAsDaemonWithoutChats();
  });
  afterEach(() => {
    while (restores.length) restores.pop()?.();
  });

  function answerAsDaemonWithoutChats(): void {
    const spies = [
      jest
        .spyOn(daemonChatSessions, 'readDaemonChatActiveSessions')
        .mockResolvedValue({ activeChatIds: [], sessions: [] }),
      jest
        .spyOn(daemonChatMigrate, 'checkDaemonChatMoveSupport')
        .mockResolvedValue(undefined),
      jest
        .spyOn(daemonChatMigrate, 'adhocMigrateTabsOnDaemon')
        .mockResolvedValue({ migratedTabIds: [] }),
      jest
        .spyOn(daemonChatMigrate, 'undoAdhocMigrateTabsOnDaemon')
        .mockResolvedValue([]),
    ];
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: () =>
        Promise.resolve({
          outcome: 'applied',
          destinations: [],
          removedSourceChatIds: [],
          removedSourceArchiveIds: [],
        }),
      undo: () => Promise.reject(new Error('Nothing to undo here.')),
    });
    restores.push(() => {
      setChatScopeSplitRouteForTests();
      for (const spy of spies) spy.mockRestore();
    });
  }

  function setup(ready: boolean, what: string): void {
    if (!ready) throw new Error(`Setup: ${what}`);
  }

  function writeRows(ws: string, worktrees: object[]): void {
    json(join(data, 'workspaces', ws, 'worktrees.json'), {
      version: 2,
      worktrees,
    });
  }

  function row(uuid: string, displayName: string, branchName: string): object {
    return {
      uuid,
      displayName,
      branchName,
      createdAt: '2026-12-01T00:00:00.000Z',
      setupPhase: 'git-ready',
    };
  }

  function seedProject(
    ws: string,
    repos: Record<string, string>,
    settings: object = {},
  ): void {
    workspaceIds.push(ws);
    registerIndex();
    json(join(data, 'workspaces', ws, 'workspace.json'), {
      version: 1,
      type: 'multi-repo',
      repos: Object.entries(repos).map(([id, repoPath]) => ({
        id,
        name: id,
        repoPath,
      })),
      ...settings,
    });
    writeRows(ws, []);
  }

  function addCheckout(
    ws: string,
    name: string,
    member: { id: string; repoPath: string },
    branch: string,
    work: string,
  ): string {
    const checkout = join(
      data,
      'workspaces',
      ws,
      'worktrees',
      name,
      'repos',
      member.id,
    );
    git(member.repoPath, ['worktree', 'add', '-qb', branch, checkout]);
    const file = join(checkout, 'unsaved.txt');
    writeFileSync(file, work);
    return file;
  }

  const read = (file: string): string | null =>
    existsSync(file) ? readFileSync(file, 'utf8') : null;

  async function listed(ws: string): Promise<string[]> {
    return (await readWorkspaceWorktrees(ws)).map(({ uuid }) => uuid);
  }

  let thrown: unknown;

  function answerOf(request: Promise<unknown>): Promise<string> {
    thrown = undefined;
    return request.then(
      () => 'done',
      (error: unknown) => {
        thrown = error;
        return error instanceof Error ? error.message : String(error);
      },
    );
  }

  function seedCombine(name: string): {
    a: string;
    j: string;
    sourceWork: string;
  } {
    const a = repo(`${name}-a`, false);
    const j = repo(`${name}-j`, false);
    seedProject(`${name}-src`, { a });
    seedProject(`${name}-join`, { j });
    const sourceWork = addCheckout(
      `${name}-src`,
      'task',
      { id: 'a', repoPath: a },
      'topic/login',
      'source work',
    );
    writeRows(`${name}-src`, [row(UUID, 'task', 'topic/login')]);
    return { a, j, sourceWork };
  }

  function combine(name: string, options: object = {}): Promise<string> {
    const handler = mockHandlers.get(
      IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace,
    );
    if (!handler) throw new Error('missing handler');
    return answerOf(
      handler(WINDOW, {
        sourceWorkspaceId: `${name}-src`,
        sourceWorktreeId: UUID,
        joinWorkspaceId: `${name}-join`,
        mode: 'temporary',
        ...options,
      }),
    );
  }

  function joinExisting(name: string, mode = 'temporary'): Promise<string> {
    const handler = mockHandlers.get(
      IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
    );
    if (!handler) throw new Error('missing handler');
    return answerOf(
      handler(WINDOW, {
        sourceWorkspaceId: `${name}-src`,
        sourceWorktreeId: UUID,
        joinWorkspaceId: `${name}-join`,
        joinWorktreeId: OTHER,
        mode,
      }),
    );
  }

  function ledgerAnswers(recording: 'not_needed' | 'not_durable'): void {
    const spies = [
      jest
        .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
        .mockResolvedValue(recording),
      jest
        .spyOn(ledgerLifecycle, 'discardLedgerMoveIntent')
        .mockImplementation(() => undefined),
      jest
        .spyOn(ledgerLifecycle, 'notifyLedgerContainerMoved')
        .mockImplementation(() => undefined),
    ];
    restores.push(() => {
      for (const spy of spies) spy.mockRestore();
    });
  }

  function onNamePicked(
    step: (ws: string, name: string) => Promise<void>,
  ): void {
    const allocate = combineCore.allocateAdhocDestinationWorktreeName;
    const spy = jest
      .spyOn(combineCore, 'allocateAdhocDestinationWorktreeName')
      .mockImplementationOnce(async (...args) => {
        const name = await allocate(...args);
        await step(args[0], name);
        return name;
      });
    restores.push(() => spy.mockRestore());
  }

  function onFolderMade(step: (folder: string) => Promise<void>): void {
    const scaffold = combineCore.scaffoldDestinationRoot;
    const spy = jest
      .spyOn(combineCore, 'scaffoldDestinationRoot')
      .mockImplementationOnce(async (...args) => {
        await scaffold(...args);
        await step(args[0]);
      });
    restores.push(() => spy.mockRestore());
  }

  function cliCreate(
    workspaceId: string,
    branchName: string,
    store: W5CommitLogFileStore = w5Store,
  ): ReturnType<typeof createRoutedCliWorktree> {
    return createRoutedCliWorktree(
      { workspaceId, branchName, seedPanelLayoutMode: false },
      {
        store,
        idempotencyKey: randomUUID(),
        signal: new AbortController().signal,
      },
    );
  }

  interface CliWorktree {
    ws: string;
    uuid: string;
    picked: string;
    displayName: string;
    folder: string;
    work: string;
  }

  function cliCreatesOnNamePicked(branch: string): () => CliWorktree {
    let made: CliWorktree | undefined;
    let failure = 'the combine picked no name';
    onNamePicked(async (ws, picked) => {
      failure = 'the CLI listed no worktree';
      const { uuid, displayName } = await cliCreate(ws, branch).catch(
        (error: unknown) => {
          failure = `the CLI create failed: ${String(error)}`;
          throw error;
        },
      );
      const work = join(
        getWorkspaceWorktreeRepoDir(ws, uuid, 'a'),
        'unsaved.txt',
      );
      writeFileSync(work, 'cli work');
      const folder = getWorkspaceWorktreeDir(ws, uuid);
      if ((await listed(ws)).includes(uuid))
        made = { ws, uuid, picked, displayName, folder, work };
    });
    return () => {
      if (!made) throw new Error(`Setup: ${failure}`);
      return made;
    };
  }

  it('a failed combine keeps a worktree the CLI created in the folder it had picked', async () => {
    const { a, j, sourceWork } = seedCombine('cli-first');
    seedProject('cli-first-temp', { a, j }, { temporary: true });
    ledgerAnswers('not_needed');
    const cliWorktree = cliCreatesOnNamePicked('task');
    const answer = await combine('cli-first');
    const cli = cliWorktree();
    setup(cli.ws === 'cli-first-temp', 'the combine used another project');
    setup(cli.displayName === cli.picked, 'the two names differ');
    expect({
      combine: answer === 'done' ? 'combined' : 'failed',
      cliWork: read(cli.work),
      cliListed: (await listed(cli.ws)).includes(cli.uuid),
      sourceWork: read(sourceWork),
      sourceListed: (await listed('cli-first-src')).includes(UUID),
    }).toEqual({
      combine: 'failed',
      cliWork: 'cli work',
      cliListed: true,
      sourceWork: 'source work',
      sourceListed: true,
    });
    expect(answer).toContain('Nothing was moved or removed.');
  });

  it("a failed join keeps the CLI's worktree and the unsaved files of both worktrees it was joining", async () => {
    const sourceRepo = repo('join-root', true);
    const { a, j } = seedCombine('join');
    const src = join(data, 'workspaces', 'join-src');
    git(a, [
      'worktree',
      'remove',
      '--force',
      join(src, 'worktrees/task/repos/a'),
    ]);
    rmSync(join(src, 'worktrees'), { recursive: true });
    json(join(src, 'workspace.json'), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: sourceRepo,
      repos: [{ id: 'a', name: 'a', repoPath: a }],
    });
    git(sourceRepo, [
      'worktree',
      'add',
      '-qb',
      'task',
      join(src, 'worktrees/task'),
    ]);
    const sourceWork = addCheckout(
      'join-src',
      'task',
      { id: 'a', repoPath: a },
      'topic/source',
      'source work',
    );
    const joinedWork = addCheckout(
      'join-join',
      'joined',
      { id: 'j', repoPath: j },
      'topic/joined',
      'joined work',
    );
    writeRows('join-join', [row(OTHER, 'joined', 'topic/joined')]);
    seedProject('join-temp', { a, j }, { temporary: true });
    ledgerAnswers('not_needed');
    const cliWorktree = cliCreatesOnNamePicked('task');
    const handler = mockHandlers.get(
      IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
    );
    if (!handler) throw new Error('missing handler');
    const answer = await answerOf(
      handler(WINDOW, {
        sourceWorkspaceId: 'join-src',
        sourceWorktreeId: UUID,
        joinWorkspaceId: 'join-join',
        joinWorktreeId: OTHER,
        mode: 'temporary',
      }),
    );
    const cli = cliWorktree();
    setup(cli.ws === 'join-temp', 'the join used another project');
    setup(cli.displayName === cli.picked, 'the two names differ');
    expect({
      join: answer === 'done' ? 'joined' : 'failed',
      cliWork: read(cli.work),
      cliListed: (await listed(cli.ws)).includes(cli.uuid),
      sourceWork: read(sourceWork),
      joinedWork: read(joinedWork),
    }).toEqual({
      join: 'failed',
      cliWork: 'cli work',
      cliListed: true,
      sourceWork: 'source work',
      joinedWork: 'joined work',
    });
    expect(answer).toContain('Nothing was moved or removed.');
  });

  it('a combine refuses to list its worktree under a name the CLI listed while the combine made the folder', async () => {
    const { a, j, sourceWork } = seedCombine('combine-first');
    seedProject('combine-first-temp', { a, j }, { temporary: true });
    ledgerAnswers('not_needed');
    let folderMade = (): void => undefined;
    const untilFolderMade = new Promise<void>((resolve) => {
      folderMade = resolve;
    });
    restores.push(() => folderMade());
    let cliAnswer: Promise<string> | undefined;
    let cliRows: string[] = [];
    let picked = '';
    onNamePicked(async (ws, name) => {
      picked = name;
      await new Promise<void>((listedRow, failed) => {
        cliAnswer = answerOf(
          cliCreate(ws, 'task', {
            ...w5Store,
            updateReservationDiagnostics: async (...args) => {
              listedRow();
              await untilFolderMade;
              return w5Store.updateReservationDiagnostics(...args);
            },
          }),
        );
        void cliAnswer.then((answer) => {
          failed(new Error(`Setup: the CLI ended early: ${answer}`));
        });
      });
      cliRows = await listed(ws);
    });
    let cliFailure = '';
    onFolderMade(async () => {
      folderMade();
      cliFailure = (await cliAnswer) ?? '';
    });
    const answer = await combine('combine-first');
    setup(picked === 'task' && cliRows.length === 1, 'the CLI listed no row');
    setup(/EEXIST/.test(cliFailure), `the CLI answered: ${cliFailure}`);
    expect({
      combine: answer === 'done' ? 'combined' : 'failed',
      rows: (await readWorkspaceWorktrees('combine-first-temp')).map(
        ({ uuid, displayName }) => ({
          worktree: uuid === cliRows[0] ? 'cli' : 'combined',
          displayName,
        }),
      ),
      sourceWork: read(sourceWork),
      sourceListed: (await listed('combine-first-src')).includes(UUID),
    }).toEqual({
      combine: 'failed',
      rows: [{ worktree: 'cli', displayName: 'task' }],
      sourceWork: 'source work',
      sourceListed: true,
    });
    expect(answer).toBe(
      'Couldn\'t combine because another worktree in the combined project uses the folder "task". Try again.',
    );
  });

  it('a failed combine that made a new project keeps it once the CLI has a worktree there', async () => {
    const { sourceWork } = seedCombine('new-project');
    ledgerAnswers('not_durable');
    const cliWorktree = cliCreatesOnNamePicked('cli-task');
    const answer = await combine('new-project');
    const cli = cliWorktree();
    setup(!cli.ws.startsWith('new-project'), 'the combine made no project');
    setup(cli.displayName === 'cli-task', 'the CLI took another name');
    const snapshot = await readAllSidebarItemsSnapshot({
      persistRemovalCleanup: false,
    });
    expect({
      combine: answer,
      cliWork: read(cli.work),
      cliListed: (await listed(cli.ws)).includes(cli.uuid),
      projectListed: snapshot.file.items.some(({ id }) => id === cli.ws),
      ownFolder: existsSync(join(cli.folder, '..', cli.picked)),
      sourceWork: read(sourceWork),
    }).toEqual({
      combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
      cliWork: 'cli work',
      cliListed: true,
      projectListed: true,
      ownFolder: false,
      sourceWork: 'source work',
    });
  });

  it("a failed combine keeps its folder while the list has a row it can't read", async () => {
    const { a, j, sourceWork } = seedCombine('partial');
    seedProject('partial-temp', { a, j }, { temporary: true });
    ledgerAnswers('not_durable');
    let otherWork = '';
    onFolderMade(async (folder) => {
      otherWork = join(folder, 'unsaved.txt');
      writeFileSync(otherWork, 'other work');
      writeRows('partial-temp', [{ uuid: OTHER, displayName: 'task' }]);
      const { authority } =
        await readWorkspaceWorktreesDetailed('partial-temp');
      setup(authority === 'partial', `the list reads as ${authority}`);
    });
    const answer = await combine('partial');
    setup(otherWork !== '', 'the combine made no folder');
    expect({
      combine: answer,
      otherWork: read(otherWork),
      sourceWork: read(sourceWork),
    }).toEqual({
      combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
      otherWork: 'other work',
      sourceWork: 'source work',
    });
  });

  it.each(['existing', 'new'] as const)(
    'an ordinary failed combine into an %s project removes what it made',
    async (project) => {
      const name = `ordinary-${project}`;
      const { a, j, sourceWork } = seedCombine(name);
      if (project === 'existing')
        seedProject(`${name}-temp`, { a, j }, { temporary: true });
      ledgerAnswers('not_durable');
      let destination = '';
      onNamePicked((ws) => {
        destination = ws;
        return Promise.resolve();
      });
      let made = '';
      onFolderMade((folder) => {
        made = folder;
        return Promise.resolve();
      });
      expect(await combine(name)).toBe(
        combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
      );
      setup(made !== '' && destination !== '', 'the combine made no folder');
      expect(existsSync(made)).toBe(false);
      expect(existsSync(join(data, 'workspaces', destination))).toBe(
        project === 'existing',
      );
      expect(read(sourceWork)).toBe('source work');
      expect(await listed(`${name}-src`)).toEqual([UUID]);
    },
  );

  function seedPair(ws: string, otherName: string): string {
    const a = repo(`${ws}-a`, false);
    seedProject(ws, { a });
    const work = addCheckout(
      ws,
      otherName,
      { id: 'a', repoPath: a },
      'topic/combined',
      'combined work',
    );
    writeRows(ws, [
      { ...row(UUID, 'task', 'task'), setupPhase: 'git-pending' },
      row(OTHER, otherName, 'topic/combined'),
    ]);
    return work;
  }

  it('refuses to remove a repo from a worktree while another listed worktree uses its folder', async () => {
    const work = seedPair('shared-folder', 'task');
    expect(await readWorkspaceWorktrees('shared-folder')).toEqual([
      expect.objectContaining({ uuid: UUID, displayName: 'task' }),
      expect.objectContaining({ uuid: OTHER, displayName: 'task' }),
    ]);
    setup(
      getWorkspaceWorktreeDir('shared-folder', UUID) ===
        getWorkspaceWorktreeDir('shared-folder', OTHER),
      'the rows have their own folders',
    );
    const stopHooks = jest.spyOn(hookRunner, 'stopHooksForRepoTarget');
    restores.push(() => stopHooks.mockRestore());
    const answer = await answerOf(removeStaleFolder('shared-folder', 'a'));
    expect({
      removal: answer === 'done' ? 'removed' : 'refused',
      work: read(work),
      hooksStopped: stopHooks.mock.calls.length,
      rows: await listed('shared-folder'),
    }).toEqual({
      removal: 'refused',
      work: 'combined work',
      hooksStopped: 0,
      rows: [UUID, OTHER],
    });
    expect(answer).toBe(
      'Couldn\'t remove "a" because another worktree in this project uses the same folder. Nothing was removed.',
    );
  });

  it("keeps a repo's folder while the list has a row it can't read", async () => {
    const work = seedPair('unreadable-row', 'task');
    writeRows('unreadable-row', [
      row(UUID, 'task', 'task'),
      { uuid: OTHER, displayName: 'task' },
    ]);
    const { authority } =
      await readWorkspaceWorktreesDetailed('unreadable-row');
    setup(authority === 'partial', `the list reads as ${authority}`);
    expect({
      removal: await answerOf(removeStaleFolder('unreadable-row', 'a')),
      work: read(work),
    }).toEqual({ removal: 'done', work: 'combined work' });
  });

  it('removes a repo from a worktree while another listed worktree has its own folder', async () => {
    const kept = seedPair('own-folders', 'other');
    const removed = join(data, 'workspaces/own-folders/worktrees/task/repos/a');
    git(join(root, 'own-folders-a'), [
      'worktree',
      'add',
      '-qb',
      'task',
      removed,
    ]);
    await removeStaleFolder('own-folders', 'a');
    expect(existsSync(removed)).toBe(false);
    expect(read(kept)).toBe('combined work');
    expect(await listed('own-folders')).toEqual([UUID, OTHER]);
  });

  describe('a paired device that is unpaired during its request', () => {
    const REVOKED = 'The paired session no longer authorizes this change.';

    function pairedWhile(isPaired: () => boolean): () => void {
      const guard = jest
        .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(isPaired);
      const restore = (): void => guard.mockRestore();
      restores.push(restore);
      return restore;
    }

    function pairedOnArrivalOnly(): () => void {
      let asked = false;
      return pairedWhile(() => {
        const paired = !asked;
        asked = true;
        return paired;
      });
    }

    function seedJoin(name: string): ReturnType<typeof seedCombine> & {
      joinedWork: string;
    } {
      const seeded = seedCombine(name);
      const joinedWork = addCheckout(
        `${name}-join`,
        'joined',
        { id: 'j', repoPath: seeded.j },
        'topic/joined',
        'joined work',
      );
      writeRows(`${name}-join`, [row(OTHER, 'joined', 'topic/joined')]);
      return { ...seeded, joinedWork };
    }

    it.each(['existing', 'new'] as const)(
      'keeps the worktree where it was when a combine into an %s project is refused before its first move',
      async (project) => {
        const name = `unpaired-${project}`;
        const { a, j, sourceWork } = seedCombine(name);
        if (project === 'existing')
          seedProject(`${name}-temp`, { a, j }, { temporary: true });
        ledgerAnswers('not_durable');
        let destination = '';
        onNamePicked((ws) => {
          destination = ws;
          return Promise.resolve();
        });
        let paired = true;
        const pairAgain = pairedWhile(() => paired);
        let made = '';
        onFolderMade((folder) => {
          made = folder;
          paired = false;
          return Promise.resolve();
        });

        expect(await combine(name)).toBe(REVOKED);
        setup(made !== '' && destination !== '', 'the combine made no folder');
        expect({
          folder: existsSync(made),
          project: existsSync(join(data, 'workspaces', destination)),
          sourceWork: read(sourceWork),
          sourceRows: await listed(`${name}-src`),
        }).toEqual({
          folder: false,
          project: project === 'existing',
          sourceWork: 'source work',
          sourceRows: [UUID],
        });

        pairAgain();
        expect(await combine(name)).toBe(
          combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
        );
      },
    );

    it('a combine whose first move has started goes on when the device is unpaired', async () => {
      const { a, j, sourceWork } = seedCombine('unpaired-late');
      seedProject('unpaired-late-temp', { a, j }, { temporary: true });
      ledgerAnswers('not_durable');
      let moves = 0;
      const move = gitModule.moveWorktree;
      const moving = jest
        .spyOn(gitModule, 'moveWorktree')
        .mockImplementation((...args) => {
          if (args[1].includes('unpaired-late')) moves += 1;
          return move(...args);
        });
      restores.push(() => moving.mockRestore());
      pairedWhile(() => moves === 0);

      expect(await combine('unpaired-late')).toBe(
        combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
      );
      expect(moves).toBeGreaterThan(0);
      expect(read(sourceWork)).toBe('source work');
    });

    it('keeps both worktrees where they were when a join is refused before its first move', async () => {
      const { a, j, sourceWork, joinedWork } = seedJoin('unpaired-join');
      seedProject('unpaired-join-temp', { a, j }, { temporary: true });
      ledgerAnswers('not_durable');
      let paired = true;
      const pairAgain = pairedWhile(() => paired);
      onFolderMade(() => {
        paired = false;
        return Promise.resolve();
      });

      expect(await joinExisting('unpaired-join')).toBe(REVOKED);
      expect(paired).toBe(false);
      expect({
        sourceWork: read(sourceWork),
        joinedWork: read(joinedWork),
        sourceRows: await listed('unpaired-join-src'),
        joinedRows: await listed('unpaired-join-join'),
        destinationRows: await listed('unpaired-join-temp'),
      }).toEqual({
        sourceWork: 'source work',
        joinedWork: 'joined work',
        sourceRows: [UUID],
        joinedRows: [OTHER],
        destinationRows: [],
      });

      pairAgain();
      expect(await joinExisting('unpaired-join')).toBe(
        combineCore.LEDGER_JOIN_NOT_SAVED_MESSAGE,
      );
    });

    it.each([
      [
        'a combine',
        (name: string, mode: string): Promise<string> =>
          combine(name, { mode }),
      ],
      ['a join', joinExisting],
    ])(
      '%s into the same project adds no repo when the device is unpaired before the first write',
      async (what, run) => {
        const name = `unpaired-update-${what === 'a join' ? 'join' : 'combine'}`;
        const { sourceWork, joinedWork } = seedJoin(name);
        ledgerAnswers('not_durable');
        const settings = join(data, 'workspaces', `${name}-src/workspace.json`);
        const saved = readFileSync(settings, 'utf8');
        pairedOnArrivalOnly();

        expect(await run(name, 'update-source-workspace')).toBe(REVOKED);
        expect({
          settings: readFileSync(settings, 'utf8'),
          members: readdirSync(
            join(data, 'workspaces', `${name}-src/worktrees/task/repos`),
          ),
          sourceWork: read(sourceWork),
          joinedWork: read(joinedWork),
          joinedRows: await listed(`${name}-join`),
        }).toEqual({
          settings: saved,
          members: ['a'],
          sourceWork: 'source work',
          joinedWork: 'joined work',
          joinedRows: [OTHER],
        });
      },
    );

    it('keeps the repo folder when the device is unpaired while the hooks stop, and this computer can still remove it', async () => {
      seedPair('unpaired-repo', 'other');
      const folder = join(
        data,
        'workspaces/unpaired-repo/worktrees/task/repos/a',
      );
      git(join(root, 'unpaired-repo-a'), [
        'worktree',
        'add',
        '-qb',
        'task',
        folder,
      ]);
      let paired = true;
      const pairAgain = pairedWhile(() => paired);
      const stopHooks = jest
        .spyOn(hookRunner, 'stopHooksForRepoTarget')
        .mockImplementation(() => {
          paired = false;
          return Promise.resolve();
        });
      restores.push(() => stopHooks.mockRestore());

      expect(await answerOf(removeStaleFolder('unpaired-repo', 'a'))).toBe(
        REVOKED,
      );
      expect(stopHooks).toHaveBeenCalledTimes(1);
      expect(existsSync(folder)).toBe(true);
      expect(git(folder, ['branch', '--show-current'])).toBe('task');

      pairAgain();
      await removeStaleFolder('unpaired-repo', 'a');
      expect(existsSync(folder)).toBe(false);
    });
  });

  describe('files left in a root that a combine or join deletes', () => {
    type Mode = 'temporary' | 'update-source-workspace';

    function seedRooted(
      ws: string,
      repos: Record<string, string>,
      uuid: string,
    ): string {
      const source = repo(`${ws}-root`, true);
      seedProject(ws, repos, { sourceRepoPath: source });
      const folder = join(data, 'workspaces', ws, 'worktrees', 'task');
      git(source, ['worktree', 'add', '-qb', `root/${ws}`, folder]);
      writeRows(ws, [row(uuid, 'task', 'task')]);
      return folder;
    }

    function seedRootedCombine(name: string): {
      a: string;
      j: string;
      folder: string;
      sourceWork: string;
    } {
      const a = repo(`${name}-a`, false);
      const j = repo(`${name}-j`, false);
      const folder = seedRooted(`${name}-src`, { a }, UUID);
      seedProject(`${name}-join`, { j });
      const sourceWork = addCheckout(
        `${name}-src`,
        'task',
        { id: 'a', repoPath: a },
        'topic/login',
        'source work',
      );
      return { a, j, folder, sourceWork };
    }

    function seedRootedJoin(name: string): {
      a: string;
      j: string;
      source: string;
      joined: string;
      sourceWork: string;
      joinedWork: string;
    } {
      const a = repo(`${name}-a`, false);
      const j = repo(`${name}-j`, false);
      const source = seedRooted(`${name}-src`, { a }, UUID);
      const joined = seedRooted(`${name}-join`, { j }, OTHER);
      return {
        a,
        j,
        source,
        joined,
        sourceWork: addCheckout(
          `${name}-src`,
          'task',
          { id: 'a', repoPath: a },
          'topic/source',
          'source work',
        ),
        joinedWork: addCheckout(
          `${name}-join`,
          'task',
          { id: 'j', repoPath: j },
          'topic/joined',
          'joined work',
        ),
      };
    }

    function joinWorktrees(
      name: string,
      mode: Mode = 'temporary',
    ): Promise<string> {
      const handler = mockHandlers.get(
        IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
      );
      if (!handler) throw new Error('missing handler');
      return answerOf(
        handler(WINDOW, {
          sourceWorkspaceId: `${name}-src`,
          sourceWorktreeId: UUID,
          joinWorkspaceId: `${name}-join`,
          joinWorktreeId: OTHER,
          mode,
        }),
      );
    }

    function addRemovedRepo(ws: string, name: string): string {
      return addCheckout(
        ws,
        'task',
        { id: 'removed', repoPath: repo(`${name}-removed`, false) },
        'topic/removed',
        'left work',
      );
    }

    function isLink(path: string): boolean {
      return lstatSync(path).isSymbolicLink();
    }

    const projectFolders = (): string[] =>
      readdirSync(join(data, 'workspaces')).sort();

    const sameRepository = (
      ...checkouts: [repo: string, project: string, file: string][]
    ): string =>
      `${checkouts
        .map(
          ([id, project, file]) =>
            `"${id}" in the project "${project}" (at "${join(file, '..')}")`,
        )
        .join(
          ' and ',
        )} are checkouts of the same repository, and a combined worktree can have only one. Nothing was moved or removed. Decide which one to keep. Move the other one's folder out of its worktree and remove it from its project, then try again.`;

    async function shown(
      action: 'combine' | 'join',
      raw = false,
    ): Promise<{ kind?: unknown; copy?: unknown; wire: string }> {
      if (thrown === undefined) return { wire: '' };
      const presented = await ipcPresentation(
        thrown,
        action === 'combine'
          ? IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace
          : IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
        raw,
      );
      const { kind, copy } = (presented?.appError ?? {}) as {
        kind?: unknown;
        copy?: unknown;
      };
      return { kind, copy, wire: JSON.stringify(presented) };
    }

    function commitSealable(path: string): string {
      const part = join(path, 'sealed/inner/part.txt');
      mkdirSync(join(part, '..'), { recursive: true });
      writeFileSync(part, 'part');
      git(path, ['add', 'sealed']);
      git(path, ['commit', '-qm', 'sealed']);
      return part;
    }

    function seal(checkout: string): void {
      const folder = join(checkout, 'sealed');
      chmodSync(folder, 0o555);
      restores.push(() => {
        if (existsSync(folder)) chmodSync(folder, 0o755);
      });
      let writable = true;
      try {
        accessSync(folder, fsConstants.W_OK);
      } catch {
        writable = false;
      }
      setup(!writable, 'this user can write to a read-only folder');
    }

    function onFirstMove(step: () => void): void {
      const move = combineCore.moveCheckoutToFreePath;
      const spy = jest
        .spyOn(combineCore, 'moveCheckoutToFreePath')
        .mockImplementationOnce(async (...args) => {
          step();
          await move(...args);
        });
      restores.push(() => spy.mockRestore());
    }

    function ignoreEnvIn(repoPath: string): void {
      const info = join(repoPath, '.git/info');
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, 'exclude'), '.env\n');
    }

    function setAsideIn(ws: string): string[] {
      const home = join(data, 'workspaces', ws);
      return readdirSync(home)
        .filter((name) => name.startsWith('.set-aside-'))
        .map((name) => join(home, name));
    }

    function combineRecordsFor(ws: string): string[] {
      const records = join(data, 'combine-journals');
      return existsSync(records)
        ? readdirSync(records).filter((name) =>
            readFileSync(join(records, name), 'utf8').includes(`"${ws}"`),
          )
        : [];
    }

    function occupy(folder: string): void {
      mkdirSync(folder);
      writeFileSync(join(folder, '.git'), 'gitdir: /somewhere/else\n');
    }

    function gitIfCheckout(path: string, args: string[]): string | null {
      try {
        return git(path, args);
      } catch {
        return null;
      }
    }

    const leftInRepos = (folder: string, name: string): string =>
      `the folder "${join(folder, 'repos')}" still has "${name}". Nothing was moved or removed. Move or delete what is there, then try again.`;

    it('a combine stops while a repo removed from the project still has files in the worktree', async () => {
      const { folder, sourceWork } = seedRootedCombine('removed-repo');
      const left = addRemovedRepo('removed-repo-src', 'removed-repo');
      ledgerAnswers('not_needed');
      const before = projectFolders();
      const answer = await combine('removed-repo');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        leftWork: read(left),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
        sourceRows: await listed('removed-repo-src'),
        projects: projectFolders(),
      }).toEqual({
        combine: 'refused',
        leftWork: 'left work',
        sourceWork: 'source work',
        sourceMoved: false,
        sourceRows: [UUID],
        projects: before,
      });
      expect(answer).toBe(
        `Couldn't combine because ${leftInRepos(folder, 'removed')}`,
      );
    });

    it.each([
      ['source', 'temporary'],
      ['joined', 'temporary'],
      ['joined', 'update-source-workspace'],
    ] as const)(
      'a join stops while the %s worktree has files of a repo removed from its project (%s)',
      async (side, mode) => {
        const name = `left-${side}-${mode === 'temporary' ? 'new' : 'update'}`;
        const seeded = seedRootedJoin(name);
        const left = addRemovedRepo(
          `${name}-${side === 'source' ? 'src' : 'join'}`,
          name,
        );
        ledgerAnswers('not_needed');
        const answer = await joinWorktrees(name, mode);
        expect({
          join: answer === 'done' ? 'joined' : 'refused',
          leftWork: read(left),
          sourceWork: read(seeded.sourceWork),
          joinedWork: read(seeded.joinedWork),
          joinedMoved: isLink(seeded.joined),
          sourceRows: await listed(`${name}-src`),
          joinedRows: await listed(`${name}-join`),
        }).toEqual({
          join: 'refused',
          leftWork: 'left work',
          sourceWork: 'source work',
          joinedWork: 'joined work',
          joinedMoved: false,
          sourceRows: [UUID],
          joinedRows: [OTHER],
        });
        expect(answer).toBe(
          `Couldn't join because ${leftInRepos(seeded[side], 'removed')}`,
        );
      },
    );

    it.each(['combine', 'join'] as const)(
      'a %s stops when the project has two clones of one repository',
      async (action) => {
        const name = `clones-${action}`;
        const { a, sourceWork } =
          action === 'combine' ? seedRootedCombine(name) : seedRootedJoin(name);
        const second = repo(`${name}-second`, false);
        for (const clone of [a, second])
          git(clone, [
            'remote',
            'add',
            'origin',
            'https://example.invalid/acme/app.git',
          ]);
        const config = join(
          data,
          'workspaces',
          `${name}-src`,
          'workspace.json',
        );
        json(config, {
          ...(JSON.parse(readFileSync(config, 'utf8')) as object),
          repos: [
            { id: 'a', name: 'a', repoPath: a },
            { id: 'second', name: 'second', repoPath: second },
          ],
        });
        const secondWork = addCheckout(
          `${name}-src`,
          'task',
          { id: 'second', repoPath: second },
          'topic/second',
          'second work',
        );
        ledgerAnswers('not_needed');
        const answer = await (action === 'combine'
          ? combine(name)
          : joinWorktrees(name));
        expect({
          answer: answer === 'done' ? 'combined' : 'refused',
          secondWork: read(secondWork),
          sourceWork: read(sourceWork),
          sourceRows: await listed(`${name}-src`),
        }).toEqual({
          answer: 'refused',
          secondWork: 'second work',
          sourceWork: 'source work',
          sourceRows: [UUID],
        });
        expect(answer).toBe(
          `Couldn't ${action} because ${sameRepository(
            ['a', `${name}-src`, sourceWork],
            ['second', `${name}-src`, secondWork],
          )}`,
        );
      },
    );

    it.each(['combine', 'join'] as const)(
      'a %s stops when another create puts a checkout where one was to move',
      async (action) => {
        const name = `taken-${action}`;
        const { a, j, sourceWork } =
          action === 'combine' ? seedRootedCombine(name) : seedRootedJoin(name);
        seedProject(`${name}-temp`, { a, j }, { temporary: true });
        ledgerAnswers('not_needed');
        let taken = '';
        onFolderMade((folder) => {
          taken = join(folder, 'repos', 'a');
          mkdirSync(taken);
          writeFileSync(join(taken, 'other.txt'), 'other work');
          return Promise.resolve();
        });
        const answer = await (action === 'combine'
          ? combine(name)
          : joinWorktrees(name));
        setup(taken !== '', 'the combine made no folder');
        expect({
          answer: answer === 'done' ? 'combined' : 'refused',
          sourceWork: read(sourceWork),
          otherWork: read(join(taken, 'other.txt')),
          sourceRows: await listed(`${name}-src`),
        }).toEqual({
          answer: 'refused',
          sourceWork: 'source work',
          otherWork: 'other work',
          sourceRows: [UUID],
        });
        expect(answer).toBe(
          `Couldn't ${action} because something is already at "${taken}". It was kept. Try again.`,
        );
      },
    );

    it('a combine stops while the project root has uncommitted edits', async () => {
      const { folder, sourceWork } = seedRootedCombine('root-edit');
      writeFileSync(join(folder, '.gitignore'), 'repos/\n# edited\n');
      writeFileSync(join(folder, 'notes.txt'), 'root notes');
      ledgerAnswers('not_needed');
      const before = projectFolders();
      const answer = await combine('root-edit');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        edited: read(join(folder, '.gitignore')),
        notes: read(join(folder, 'notes.txt')),
        sourceWork: read(sourceWork),
        sourceRows: await listed('root-edit-src'),
        projects: projectFolders(),
      }).toEqual({
        combine: 'refused',
        edited: 'repos/\n# edited\n',
        notes: 'root notes',
        sourceWork: 'source work',
        sourceRows: [UUID],
        projects: before,
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${folder}" has uncommitted changes in ".gitignore", "notes.txt". Nothing was moved or removed. Commit, move or discard them, then try again.`,
      );
    });

    it("a combine stops when Git can't check the project root", async () => {
      const { folder, sourceWork } = seedRootedCombine('git-silent');
      writeFileSync(join(folder, 'notes.txt'), 'root notes');
      writeFileSync(
        git(folder, [
          'rev-parse',
          '--path-format=absolute',
          '--git-path',
          'index',
        ]),
        'not an index',
      );
      ledgerAnswers('not_needed');
      const answer = await combine('git-silent');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        notes: read(join(folder, 'notes.txt')),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: 'refused',
        notes: 'root notes',
        sourceWork: 'source work',
      });
      expect(answer).toBe(
        `Couldn't combine because Git couldn't check the folder "${folder}" for uncommitted changes. Nothing was moved or removed. Make sure Git works in that folder, then try again.`,
      );
    });

    it("a combine stops when a plain root's repos folder can't be read", async () => {
      const { sourceWork } = seedCombine('unread-repos');
      const left = addRemovedRepo('unread-repos-src', 'unread-repos');
      const repos = join(left, '../..');
      const fsPromises =
        jest.requireActual<typeof FsPromises>('node:fs/promises');
      const { readdir } = fsPromises;
      const faulty = (path: unknown, ...rest: unknown[]): Promise<unknown> =>
        path === repos
          ? Promise.reject(
              Object.assign(new Error('EIO: i/o error, scandir'), {
                code: 'EIO',
              }),
            )
          : (Reflect.apply(readdir, fsPromises, [
              path,
              ...rest,
            ]) as Promise<unknown>);
      const spy = jest
        .spyOn(fsPromises, 'readdir')
        .mockImplementation(faulty as typeof readdir);
      restores.push(() => spy.mockRestore());
      ledgerAnswers('not_needed');
      const answer = await combine('unread-repos');
      setup(
        spy.mock.calls.some(([path]) => path === repos),
        'nothing read the repos folder',
      );
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        leftWork: read(left),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: 'refused',
        leftWork: 'left work',
        sourceWork: 'source work',
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${repos}" couldn't be read. Nothing was moved or removed. Check its permissions, then try again.`,
      );
    });

    it('a combine puts back what it moved when files appear in the old root', async () => {
      const { a, j, folder, sourceWork } = seedRootedCombine('late-combine');
      seedProject('late-combine-temp', { a, j }, { temporary: true });
      ledgerAnswers('not_needed');
      const late = join(folder, 'repos', 'late', 'work.txt');
      let made = '';
      onFolderMade((destination) => {
        made = destination;
        mkdirSync(join(late, '..'));
        writeFileSync(late, 'late work');
        return Promise.resolve();
      });
      const answer = await combine('late-combine');
      setup(made !== '', 'the combine made no folder');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        lateWork: read(late),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
        sourceRows: await listed('late-combine-src'),
        combinedFolder: existsSync(made),
      }).toEqual({
        combine: 'refused',
        lateWork: 'late work',
        sourceWork: 'source work',
        sourceMoved: false,
        sourceRows: [UUID],
        combinedFolder: false,
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${join(folder, 'repos')}" still has "late". That folder was kept. Move or delete what is there, then try again.`,
      );
    });

    it('a join puts back both worktrees when files appear in the second root', async () => {
      const seeded = seedRootedJoin('late-join');
      seedProject(
        'late-join-temp',
        { a: seeded.a, j: seeded.j },
        { temporary: true },
      );
      ledgerAnswers('not_needed');
      const late = join(seeded.joined, 'late.txt');
      let made = '';
      onFolderMade((destination) => {
        made = destination;
        writeFileSync(late, 'late work');
        return Promise.resolve();
      });
      const answer = await joinWorktrees('late-join');
      setup(made !== '', 'the join made no folder');
      expect({
        join: answer === 'done' ? 'joined' : 'refused',
        lateWork: read(late),
        sourceWork: read(seeded.sourceWork),
        joinedWork: read(seeded.joinedWork),
        sourceMoved: isLink(seeded.source),
        sourceRoot: read(join(seeded.source, '.gitignore')),
        sourceRows: await listed('late-join-src'),
        joinedRows: await listed('late-join-join'),
        combinedFolder: existsSync(made),
      }).toEqual({
        join: 'refused',
        lateWork: 'late work',
        sourceWork: 'source work',
        joinedWork: 'joined work',
        sourceMoved: false,
        sourceRoot: 'repos/\n',
        sourceRows: [UUID],
        joinedRows: [OTHER],
        combinedFolder: false,
      });
      expect(answer).toBe(
        `Couldn't join because the folder "${seeded.joined}" has uncommitted changes in "late.txt". That folder was kept. Commit, move or discard them, then try again.`,
      );
    });

    it('a join keeps a checkout it found clean once a file appears in it', async () => {
      const a = repo('late-clean-a', false);
      const j = repo('late-clean-j', false);
      seedProject('late-clean-src', { a });
      seedProject('late-clean-join', { a, j });
      const clean = join(
        addCheckout(
          'late-clean-src',
          'task',
          { id: 'a', repoPath: a },
          'topic/clean',
          '',
        ),
        '..',
      );
      rmSync(join(clean, 'unsaved.txt'));
      const joinedWork = addCheckout(
        'late-clean-join',
        'task',
        { id: 'a', repoPath: a },
        'topic/changed',
        'joined work',
      );
      addCheckout(
        'late-clean-join',
        'task',
        { id: 'j', repoPath: j },
        'topic/joined',
        'more work',
      );
      writeRows('late-clean-src', [row(UUID, 'task', 'topic/clean')]);
      writeRows('late-clean-join', [row(OTHER, 'task', 'topic/changed')]);
      ledgerAnswers('not_needed');
      const late = join(clean, 'late.txt');
      onFolderMade(() => {
        writeFileSync(late, 'late work');
        return Promise.resolve();
      });
      const answer = await joinWorktrees('late-clean');
      expect({
        join: answer === 'done' ? 'joined' : 'refused',
        lateWork: read(late),
        joinedWork: read(joinedWork),
      }).toEqual({
        join: 'refused',
        lateWork: 'late work',
        joinedWork: 'joined work',
      });
      expect(answer).toBe(
        `Couldn't join because the folder "${clean}" has uncommitted changes in "late.txt". That folder was kept. Commit, move or discard them, then try again.`,
      );
    });

    it('a failed combine keeps a new project whose worktree folder it did not make', async () => {
      const { sourceWork } = seedCombine('not-made');
      ledgerAnswers('not_needed');
      let otherWork = '';
      let project = '';
      onNamePicked((ws, name) => {
        project = ws;
        const folder = join(getWorkspaceWorktreesRootDir(ws), name);
        mkdirSync(folder, { recursive: true });
        otherWork = join(folder, 'unsaved.txt');
        writeFileSync(otherWork, 'other work');
        return Promise.resolve();
      });
      const answer = await combine('not-made');
      setup(
        project !== '' && !project.startsWith('not-made'),
        'the combine made no project',
      );
      expect({
        combine: answer === 'done' ? 'combined' : 'failed',
        otherWork: read(otherWork),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: 'failed',
        otherWork: 'other work',
        sourceWork: 'source work',
      });
      expect(answer).toContain('already exists in the combined project');
    });

    const projectRecord = (ws: string): string | null =>
      read(join(data, 'workspaces', ws, 'workspace.json'));

    it('a failed combine keeps its new project when the worktree list is missing', async () => {
      const { sourceWork } = seedCombine('no-list');
      ledgerAnswers('not_durable');
      let project = '';
      onNamePicked((ws) => {
        project = ws;
        return Promise.resolve();
      });
      onFolderMade(async () => {
        rmSync(join(data, 'workspaces', project, 'worktrees.json'));
        const { authority } = await readWorkspaceWorktreesDetailed(project);
        setup(authority === 'absent', `the list reads as ${authority}`);
      });
      const answer = await combine('no-list');
      setup(
        project !== '' && !project.startsWith('no-list'),
        'the combine made no project',
      );
      expect({
        combine: answer,
        projectKept: projectRecord(project) !== null,
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
        projectKept: true,
        sourceWork: 'source work',
      });
    });

    it('a failed combine keeps its new project when a create lists a worktree during the cleanup', async () => {
      const { sourceWork } = seedCombine('late-row');
      ledgerAnswers('not_durable');
      let project = '';
      onNamePicked((ws) => {
        project = ws;
        return Promise.resolve();
      });
      const readList = workspacePersistence.readWorkspaceWorktreesDetailed;
      let added = false;
      const spy = jest
        .spyOn(workspacePersistence, 'readWorkspaceWorktreesDetailed')
        .mockImplementation(async (...args) => {
          const list = await readList(...args);
          if (
            !added &&
            args[0] === project &&
            jest.mocked(ledgerLifecycle.recordLedgerMoveIntent).mock.calls
              .length > 0
          ) {
            added = true;
            writeRows(project, [row(OTHER, 'other', 'topic/other')]);
          }
          return list;
        });
      restores.push(() => spy.mockRestore());
      const answer = await combine('late-row');
      setup(added, 'the cleanup read no list');
      expect({
        combine: answer,
        projectKept: projectRecord(project) !== null,
        rows: await listed(project),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
        projectKept: true,
        rows: [OTHER],
        sourceWork: 'source work',
      });
    });

    it('a combine the sandbox check refused can be retried with its key while the list is partial', async () => {
      const { a, j, sourceWork } = seedCombine('refused-key');
      seedProject('refused-key-temp', { a, j }, { temporary: true });
      ledgerAnswers('not_needed');
      const refusal = 'The sandbox state could not be read.';
      const spy = jest
        .spyOn(workspacePersistence, 'admitWorktreeBeforeCheckout')
        .mockImplementation(async () => {
          writeRows('refused-key-temp', [
            { uuid: OTHER, displayName: 'other' },
          ]);
          const { authority } =
            await readWorkspaceWorktreesDetailed('refused-key-temp');
          setup(authority === 'partial', `the list reads as ${authority}`);
          throw new LocalSandboxStateError(
            'sandbox_state_unavailable',
            refusal,
          );
        });
      restores.push(() => spy.mockRestore());
      const idempotencyKey = randomUUID();
      const first = await combine('refused-key', { idempotencyKey });
      writeRows('refused-key-temp', []);
      expect({
        first,
        retry: await combine('refused-key', { idempotencyKey }),
        checks: spy.mock.calls.length,
        sourceWork: read(sourceWork),
      }).toEqual({
        first: refusal,
        retry: refusal,
        checks: 2,
        sourceWork: 'source work',
      });
    });

    it('a combine keeps the root whole, ignored files too, when it cannot be moved out of the way', async () => {
      const { folder, sourceWork } = seedRootedCombine('stuck-root');
      ignoreEnvIn(join(root, 'stuck-root-src-root'));
      writeFileSync(join(folder, '.env'), 'TOKEN=1');
      const part = commitSealable(folder);
      chmodSync(folder, 0o555);
      restores.push(() => chmodSync(folder, 0o755));
      let writable = true;
      try {
        accessSync(folder, fsConstants.W_OK);
      } catch {
        writable = false;
      }
      setup(!writable, 'this user can write to a read-only folder');
      ledgerAnswers('not_needed');
      const answer = await combine('stuck-root');
      expect({
        combine: answer === 'done' ? 'combined' : 'failed',
        part: read(part),
        ignoreFile: read(join(folder, '.gitignore')),
        env: read(join(folder, '.env')),
        status: gitIfCheckout(folder, ['status', '--porcelain']),
        branch: gitIfCheckout(folder, ['branch', '--show-current']),
        sourceWork: read(sourceWork),
        sourceRows: await listed('stuck-root-src'),
        setAside: setAsideIn('stuck-root-src'),
        records: combineRecordsFor('stuck-root-src'),
      }).toEqual({
        combine: 'failed',
        part: 'part',
        ignoreFile: 'repos/\n',
        env: 'TOKEN=1',
        status: '',
        branch: 'root/stuck-root-src',
        sourceWork: 'source work',
        sourceRows: [UUID],
        setAside: [],
        records: [],
      });
      expect(answer).toContain(
        `Couldn't combine because the folder "${folder}" may still be in use: `,
      );
      expect((await shown('combine')).copy).toEqual({
        title: 'A worktree folder may still be in use.',
        description:
          'That folder was kept. Stop anything running in it, then try again.',
      });
    });

    it('a combine finishes although Git stops partway through deleting the old root, and the next start deletes the rest', async () => {
      const { folder, sourceWork } = seedRootedCombine('half-root');
      commitSealable(folder);
      seal(folder);
      ledgerAnswers('not_needed');
      const answer = await combine('half-root');
      const left = setAsideIn('half-root-src');
      const unseal = (): void => {
        for (const folderLeft of left)
          if (existsSync(join(folderLeft, 'sealed')))
            chmodSync(join(folderLeft, 'sealed'), 0o755);
      };
      restores.push(unseal);
      expect({
        combine: answer,
        linked: isLink(folder),
        sourceWork: read(sourceWork),
        sourceRows: await listed('half-root-src'),
        left: left.length,
      }).toEqual({
        combine: 'done',
        linked: true,
        sourceWork: 'source work',
        sourceRows: [],
        left: 1,
      });
      unseal();
      await settleSetAsides();
      expect(setAsideIn('half-root-src')).toEqual([]);
      expect(combineRecordsFor('half-root-src')).toEqual([]);
    });

    it('a join puts a dropped checkout back, and keeps both a file written there since and the one it replaced', async () => {
      const a = repo('half-clean-a', false);
      const j = repo('half-clean-j', false);
      commitSealable(a);
      ignoreEnvIn(a);
      seedProject('half-clean-src', { a });
      seedProject('half-clean-join', { a, j });
      const clean = join(
        addCheckout(
          'half-clean-src',
          'task',
          { id: 'a', repoPath: a },
          'topic/clean',
          '',
        ),
        '..',
      );
      rmSync(join(clean, 'unsaved.txt'));
      writeFileSync(join(clean, '.env'), 'TOKEN=1');
      const joinedWork = addCheckout(
        'half-clean-join',
        'task',
        { id: 'a', repoPath: a },
        'topic/changed',
        'joined work',
      );
      addCheckout(
        'half-clean-join',
        'task',
        { id: 'j', repoPath: j },
        'topic/joined',
        'more work',
      );
      writeRows('half-clean-src', [row(UUID, 'task', 'topic/clean')]);
      writeRows('half-clean-join', [row(OTHER, 'task', 'topic/changed')]);
      ledgerAnswers('not_needed');
      const part = join(clean, 'sealed/inner/part.txt');
      let dropped = false;
      onFirstMove(() => {
        dropped = !existsSync(clean);
        mkdirSync(join(part, '..'), { recursive: true });
        writeFileSync(part, 'new text');
      });
      const answer = await joinWorktrees('half-clean');
      setup(dropped, 'the join dropped no checkout');
      const [aside] = setAsideIn('half-clean-src');
      expect({
        join: answer === 'done' ? 'joined' : 'failed',
        part: read(part),
        replaced: read(join(aside, 'sealed/inner/part.txt')),
        committed: read(join(clean, 'README')),
        env: read(join(clean, '.env')),
        status: gitIfCheckout(clean, ['status', '--porcelain']),
        branch: gitIfCheckout(clean, ['branch', '--show-current']),
        joinedWork: read(joinedWork),
      }).toEqual({
        join: 'failed',
        part: 'new text',
        replaced: 'part',
        committed: 'half-clean-a',
        env: 'TOKEN=1',
        status: 'M sealed/inner/part.txt',
        branch: 'topic/clean',
        joinedWork: 'joined work',
      });
      expect(answer).toContain(
        `Couldn't put back the folder "${clean}", so what is left of it was kept at "${aside}": Newer files are there now: "${part}".`,
      );
    });

    it('a combine names the folder it could not put back and where it was kept, and the next start puts it back', async () => {
      const { folder, sourceWork } = seedRootedCombine('half-stuck');
      ignoreEnvIn(join(root, 'half-stuck-src-root'));
      writeFileSync(join(folder, '.env'), 'TOKEN=1');
      const gone = saveFailsOnceGone(folder);
      onRootRestore(() => occupy(folder));
      const answer = await combine('half-stuck');
      setup(gone(), 'the combine did not remove the root');
      const [aside] = setAsideIn('half-stuck-src');
      expect({
        combine: answer === 'done' ? 'combined' : 'failed',
        saysWhy: answer.includes(combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE),
        namesFolder: answer.includes(
          `Couldn't put back the folder "${folder}", so what is left of it was kept at "${aside}": Another checkout is there now.`,
        ),
        env: read(join(aside, '.env')),
        sourceWork: read(sourceWork),
        sourceRows: await listed('half-stuck-src'),
      }).toEqual({
        combine: 'failed',
        saysWhy: true,
        namesFolder: true,
        env: 'TOKEN=1',
        sourceWork: 'source work',
        sourceRows: [UUID],
      });

      rmSync(join(folder, '.git'));
      await settleSetAsides();
      expect({
        env: read(join(folder, '.env')),
        status: gitIfCheckout(folder, ['status', '--porcelain']),
        branch: gitIfCheckout(folder, ['branch', '--show-current']),
        sourceWork: read(sourceWork),
        setAside: setAsideIn('half-stuck-src'),
        records: combineRecordsFor('half-stuck-src'),
      }).toEqual({
        env: 'TOKEN=1',
        status: '',
        branch: 'root/half-stuck-src',
        sourceWork: 'source work',
        setAside: [],
        records: [],
      });
    });

    interface IgnoredFiles {
      files: string[];
      checkouts: string[];
      links: string[];
      rows: Record<string, string[]>;
      run: () => Promise<string>;
    }

    function seedIgnored(
      what: 'a combine' | 'a join' | 'a join over a clean checkout',
      name: string,
    ): IgnoredFiles {
      const rows = { [`${name}-src`]: [UUID] };
      if (what === 'a combine') {
        const { folder } = seedRootedCombine(name);
        ignoreEnvIn(join(root, `${name}-src-root`));
        writeFileSync(join(folder, '.env'), 'TOKEN=1');
        return {
          files: [join(folder, '.env')],
          checkouts: [folder],
          links: [folder],
          rows,
          run: () => combine(name),
        };
      }
      const { a, source, joined, sourceWork } = seedRootedJoin(name);
      const checkouts = [source, joined];
      for (const side of ['src', 'join'])
        ignoreEnvIn(join(root, `${name}-${side}-root`));
      if (what === 'a join over a clean checkout') {
        ignoreEnvIn(a);
        rmSync(sourceWork);
        const config = join(data, 'workspaces', `${name}-join/workspace.json`);
        const settings = JSON.parse(readFileSync(config, 'utf8')) as {
          repos: object[];
        };
        json(config, {
          ...settings,
          repos: [...settings.repos, { id: 'a', name: 'a', repoPath: a }],
        });
        addCheckout(
          `${name}-join`,
          'task',
          { id: 'a', repoPath: a },
          'topic/changed',
          'changed work',
        );
        checkouts.push(join(sourceWork, '..'));
      }
      const files = checkouts.map((checkout) => join(checkout, '.env'));
      for (const file of files) writeFileSync(file, 'TOKEN=1');
      return {
        files,
        checkouts,
        links: [source, joined],
        rows: { ...rows, [`${name}-join`]: [OTHER] },
        run: () => joinWorktrees(name),
      };
    }

    async function expectAllBack({
      files,
      checkouts,
      links,
      rows,
    }: IgnoredFiles): Promise<void> {
      const projects = Object.keys(rows);
      expect({
        files: files.map(read),
        clean: checkouts.map((checkout) =>
          gitIfCheckout(checkout, ['status', '--porcelain']),
        ),
        links: links.filter(isLink),
        rows: await Promise.all(projects.map(listed)),
        setAside: projects.flatMap(setAsideIn),
        records: projects.flatMap(combineRecordsFor),
      }).toEqual({
        files: files.map(() => 'TOKEN=1'),
        clean: checkouts.map(() => ''),
        links: [],
        rows: Object.values(rows),
        setAside: [],
        records: [],
      });
    }

    function onChatsMove(step: () => void): void {
      const scope = jest
        .spyOn(sessionChatScope, 'readSessionChatScope')
        .mockResolvedValue({
          tabsFile: { tabs: [] },
          daemon: { archivedChatIds: new Set() },
        } as never);
      const discard = jest
        .spyOn(combineChats, 'discardDestinationChats')
        .mockResolvedValue(undefined);
      restores.push(() => {
        scope.mockRestore();
        discard.mockRestore();
      });
      jest
        .mocked(daemonChatMigrate.adhocMigrateTabsOnDaemon)
        .mockImplementation(() => {
          step();
          return Promise.reject(
            new CanopyOperationError({
              kind: 'failed_precondition',
              message: 'A chat is running.',
              details: { reason: 'source_chat_running' },
              retry: { kind: 'never' },
            }),
          );
        });
    }

    it.each([
      ['a combine', 'env-chat-combine'],
      ['a join', 'env-chat-join'],
      ['a join over a clean checkout', 'env-chat-clean'],
    ] as const)(
      '%s brings back every ignored file when a chat starts after the first removal',
      async (what, name) => {
        const seeded = seedIgnored(what, name);
        ledgerAnswers('not_needed');
        let gone = false;
        onChatsMove(() => {
          gone = seeded.links.every(isLink) && !seeded.files.some(read);
        });
        const answer = await seeded.run();
        setup(gone, 'the folders were not removed');
        expect(answer).toBe(
          'Stop active chats before adding a repo to this worktree.',
        );
        await expectAllBack(seeded);
      },
    );

    it.each([
      ['a combine', 'env-quit-combine'],
      ['a join', 'env-quit-join'],
      ['a join over a clean checkout', 'env-quit-clean'],
    ] as const)(
      'the next start puts back everything of %s that the app quit in the middle of',
      async (what, name) => {
        const seeded = seedIgnored(what, name);
        ledgerAnswers('not_needed');
        const quit = new combineChats.CombineUnfinishedError('The app quit');
        let gone = false;
        const spy = jest
          .spyOn(combineCore, 'recordLedgerIntentOfWorktreeMove')
          .mockImplementationOnce(() => {
            gone = seeded.links.every(isLink) && !seeded.files.some(read);
            return Promise.reject(quit);
          });
        restores.push(() => spy.mockRestore());
        expect(await seeded.run()).toBe('The app quit');
        setup(gone, 'the folders were not removed');
        expect(Object.keys(seeded.rows).flatMap(setAsideIn)).toHaveLength(
          seeded.files.length,
        );
        await settleSetAsides();
        await expectAllBack(seeded);
      },
    );

    it('a failed combine keeps an ignored file written in a checkout it had added', async () => {
      const { j, sourceWork } = seedCombine('added-ignored');
      ignoreEnvIn(j);
      ledgerAnswers('not_durable');
      let made = '';
      onFolderMade((folder) => {
        made = folder;
        return Promise.resolve();
      });
      const late = (): string => join(made, 'repos/j/.env');
      jest
        .mocked(ledgerLifecycle.recordLedgerMoveIntent)
        .mockImplementation(() => {
          writeFileSync(late(), 'TOKEN=1');
          return Promise.resolve('not_durable');
        });
      expect(await combine('added-ignored')).toBe(
        combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
      );
      expect(read(late())).toBe('TOKEN=1');
      expect(read(sourceWork)).toBe('source work');
    });

    it('a join names both checkouts and their projects when the two projects share a repository', async () => {
      const { a, j, sourceWork, joinedWork } = seedRootedJoin('cross');
      const second = repo('cross-second', false);
      for (const clone of [a, second, j]) {
        git(clone, [
          'remote',
          'add',
          'origin',
          'https://example.invalid/acme/app.git',
        ]);
        git(clone, ['update-ref', 'refs/remotes/origin/main', 'main']);
        git(clone, [
          'symbolic-ref',
          'refs/remotes/origin/HEAD',
          'refs/remotes/origin/main',
        ]);
      }
      const config = join(data, 'workspaces/cross-src/workspace.json');
      json(config, {
        ...(JSON.parse(readFileSync(config, 'utf8')) as object),
        repos: [
          { id: 'a', name: 'a', repoPath: a },
          { id: 'second', name: 'second', repoPath: second },
        ],
      });
      const secondWork = addCheckout(
        'cross-src',
        'task',
        { id: 'second', repoPath: second },
        'topic/second',
        'second work',
      );
      rmSync(sourceWork);
      ledgerAnswers('not_needed');
      const answer = await joinWorktrees('cross');
      expect({
        join: answer === 'done' ? 'joined' : 'refused',
        joinedWork: read(joinedWork),
        secondWork: read(secondWork),
        joinedRows: await listed('cross-join'),
      }).toEqual({
        join: 'refused',
        joinedWork: 'joined work',
        secondWork: 'second work',
        joinedRows: [OTHER],
      });
      expect(answer).toBe(
        `Couldn't join because ${sameRepository(
          ['second', 'cross-src', secondWork],
          ['j', 'cross-join', joinedWork],
        )}`,
      );
    });

    it('a combine does not call one clone listed twice two clones', async () => {
      const { a, sourceWork } = seedRootedCombine('twice');
      const config = join(data, 'workspaces/twice-src/workspace.json');
      json(config, {
        ...(JSON.parse(readFileSync(config, 'utf8')) as object),
        repos: ['a', 'again'].map((id) => ({ id, name: id, repoPath: a })),
      });
      const againWork = addCheckout(
        'twice-src',
        'task',
        { id: 'again', repoPath: a },
        'topic/again',
        'again work',
      );
      ledgerAnswers('not_needed');
      const answer = await combine('twice');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        againWork: read(againWork),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: 'refused',
        againWork: 'again work',
        sourceWork: 'source work',
      });
      expect(answer).toBe(
        `Couldn't combine because ${sameRepository(
          ['a', 'twice-src', sourceWork],
          ['again', 'twice-src', againWork],
        )}`,
      );
      expect((await shown('combine')).copy).toEqual({
        title: 'The same repository is included twice.',
        description:
          'Nothing was moved or removed. A combined worktree can have only one checkout of it. Remove one of the two from its project, then try again.',
      });
    });

    interface StableRefusal {
      arrange: (seeded: { folder: string; name: string }) => void;
      title: string;
      description: string;
    }

    const STABLE_REFUSALS: Record<
      | 'edits in the root'
      | 'edits that appear while it runs'
      | 'a repo that left the project'
      | "a root Git can't check"
      | 'a taken destination',
      StableRefusal
    > = {
      'edits in the root': {
        arrange: ({ folder }) =>
          writeFileSync(join(folder, 'notes.txt'), 'root notes'),
        title: 'A worktree folder has uncommitted changes.',
        description:
          'Nothing was moved or removed. Commit, move or discard them, then try again.',
      },
      'edits that appear while it runs': {
        arrange: ({ folder }) =>
          onFolderMade(() => {
            writeFileSync(join(folder, 'notes.txt'), 'root notes');
            return Promise.resolve();
          }),
        title: 'A worktree folder has uncommitted changes.',
        description:
          'That folder was kept. Commit, move or discard them, then try again.',
      },
      'a repo that left the project': {
        arrange: ({ name }) => {
          addRemovedRepo(`${name}-src`, name);
        },
        title:
          "A worktree folder has files or checkouts that wouldn't move with it.",
        description:
          'Nothing was moved or removed. Move them somewhere else, then try again.',
      },
      "a root Git can't check": {
        arrange: ({ folder }) =>
          writeFileSync(
            git(folder, [
              'rev-parse',
              '--path-format=absolute',
              '--git-path',
              'index',
            ]),
            'not an index',
          ),
        title: "Couldn't check a worktree folder for unsaved work.",
        description:
          'Nothing was moved or removed. Make sure the folder can be opened and Git works in it, then try again.',
      },
      'a taken destination': {
        arrange: () =>
          onFolderMade((made) => {
            mkdirSync(join(made, 'repos/a'));
            return Promise.resolve();
          }),
        title: 'Something is already where a checkout had to go.',
        description: 'It was kept. Try again.',
      },
    };

    it.each([
      ['edits in the root'],
      ['edits that appear while it runs'],
      ['a repo that left the project'],
      ["a root Git can't check"],
      ['a taken destination'],
    ] as const)(
      'a stable build says why a combine stopped, naming no folder or project (%s)',
      async (found) => {
        const { arrange, title, description } = STABLE_REFUSALS[found];
        const name = `stable-${Object.keys(STABLE_REFUSALS).indexOf(found)}`;
        const { folder, sourceWork } = seedRootedCombine(name);
        ledgerAnswers('not_needed');
        arrange({ folder, name });
        const answer = await combine(name);
        const { kind, copy, wire } = await shown('combine');
        const raw = await shown('combine', true);
        expect({
          combine: answer === 'done' ? 'combined' : 'refused',
          sourceWork: read(sourceWork),
          kind,
          copy,
          rawCopy: raw.copy,
          named: [root, name, 'notes.txt', 'topic/'].filter((text) =>
            wire.includes(text),
          ),
        }).toEqual({
          combine: 'refused',
          sourceWork: 'source work',
          kind: 'input',
          copy: { title, description },
          rawCopy: { title, description: answer },
          named: [],
        });
        expect(raw.wire).toContain(JSON.stringify(answer).slice(1, -1));
      },
    );

    it('a combine keeps the root while a process may still be using it', async () => {
      const { folder, sourceWork } = seedRootedCombine('in-use');
      ledgerAnswers('not_needed');
      const inUse = `The directory was retained at ${folder} because app-owned writers are still active (4242).`;
      const spy = jest
        .spyOn(gitModule, 'removeWorktree')
        .mockImplementationOnce(() =>
          Promise.reject(new WorktreeProcessCleanupError(inUse)),
        );
      restores.push(() => spy.mockRestore());
      const answer = await combine('in-use');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        rootFile: read(join(folder, '.gitignore')),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
      }).toEqual({
        combine: 'refused',
        rootFile: 'repos/\n',
        sourceWork: 'source work',
        sourceMoved: false,
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${folder}" may still be in use: ${inUse} That folder was kept. Stop anything running in it, then try again.`,
      );
      expect((await shown('combine')).copy).toEqual({
        title: 'A worktree folder may still be in use.',
        description:
          'That folder was kept. Stop anything running in it, then try again.',
      });
    });

    it('a combine stops while the project root is locked in Git', async () => {
      const { folder, sourceWork } = seedRootedCombine('locked');
      git(folder, ['worktree', 'lock', folder]);
      ledgerAnswers('not_needed');
      const answer = await combine('locked');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        rootFile: read(join(folder, '.gitignore')),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
      }).toEqual({
        combine: 'refused',
        rootFile: 'repos/\n',
        sourceWork: 'source work',
        sourceMoved: false,
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${folder}" is locked in Git. Nothing was moved or removed. Unlock it with "git worktree unlock", then try again.`,
      );
      expect((await shown('combine')).copy).toEqual({
        title: 'A worktree folder is locked in Git.',
        description:
          'Nothing was moved or removed. Unlock it with "git worktree unlock", then try again.',
      });
    });

    it('a combine stops when the project root lost its .git', async () => {
      const { folder, sourceWork } = seedRootedCombine('broken-root');
      rmSync(join(folder, '.git'));
      ledgerAnswers('not_needed');
      const answer = await combine('broken-root');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
      }).toEqual({
        combine: 'refused',
        sourceWork: 'source work',
        sourceMoved: false,
      });
      expect(answer).toContain(`Git couldn't check the folder "${folder}"`);
    });

    async function seedCanopyEdits(
      name: string,
    ): Promise<ReturnType<typeof seedRootedCombine>> {
      const seeded = seedRootedCombine(name);
      const { folder } = seeded;
      writeFileSync(join(folder, '.gitignore'), 'dist/\n');
      writeFileSync(join(folder, 'CLAUDE.md'), '# Rules\n');
      git(folder, ['add', '.gitignore', 'CLAUDE.md']);
      git(folder, ['commit', '-qm', 'rules']);
      await sourceControl.repairExistingWorkspaceRootWorktrees(`${name}-src`);
      const changed = git(folder, ['status', '--porcelain']).split('\n');
      setup(
        changed.length === 3 &&
          ['.gitignore', 'canopy.json', 'AGENTS.md'].every((file) =>
            changed.some((line) => line.endsWith(` ${file}`)),
          ),
        `the repair changed ${changed.join(', ')}`,
      );
      return seeded;
    }

    it("a combine stops when the user added a line to a file Canopy's repair edited", async () => {
      const { folder, sourceWork } = await seedCanopyEdits('mixed-edits');
      const ignoreFile = join(folder, '.gitignore');
      writeFileSync(ignoreFile, 'dist/\nrepos/\nmine.log\n');
      ledgerAnswers('not_needed');
      const answer = await combine('mixed-edits');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        ignoreFile: read(ignoreFile),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: 'refused',
        ignoreFile: 'dist/\nrepos/\nmine.log\n',
        sourceWork: 'source work',
      });
      expect(answer).toContain('has uncommitted changes in ".gitignore"');
    });

    it.each(['temporary', 'update-source-workspace'] as const)(
      'a failed combine keeps a file written in a checkout it had added, and logs why (%s)',
      async (mode) => {
        const name = `added-${mode === 'temporary' ? 'new' : 'update'}`;
        const { sourceWork } = seedCombine(name);
        ledgerAnswers('not_durable');
        const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
        restores.push(() => warn.mockRestore());
        let late = '';
        const writeLate = (added: string): void => {
          setup(existsSync(join(added, '.git')), 'nothing was added');
          late = join(added, 'late.txt');
          writeFileSync(late, 'late work');
        };
        if (mode === 'temporary') {
          let made = '';
          onFolderMade((folder) => {
            made = folder;
            return Promise.resolve();
          });
          jest
            .mocked(ledgerLifecycle.recordLedgerMoveIntent)
            .mockImplementation(() => {
              writeLate(join(made, 'repos/j'));
              return Promise.resolve('not_durable');
            });
        } else {
          const spy = jest
            .spyOn(combineCore, 'buildUpdatedSourceWorkspaceResponse')
            .mockImplementationOnce(() => {
              writeLate(join(sourceWork, '../../j'));
              return Promise.reject(new Error('could not be reloaded'));
            });
          restores.push(() => spy.mockRestore());
        }
        const answer = await combine(name, { mode });
        setup(late !== '', 'the combine did not get far enough');
        expect({
          combine: answer,
          lateWork: read(late),
          sourceWork: read(sourceWork),
        }).toEqual({
          combine:
            mode === 'temporary'
              ? combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE
              : 'could not be reloaded',
          lateWork: 'late work',
          sourceWork: 'source work',
        });
        expect(warn).toHaveBeenCalledWith(
          '[combine] A failed combine left something in place',
          { reason: expect.stringContaining('late.txt') as string },
        );
      },
    );

    function writeInstructions(folder: string, ws: string): void {
      writeFileSync(join(folder, 'CLAUDE.md'), getDefaultWorkspaceClaudeMd(ws));
      symlinkSync('CLAUDE.md', join(folder, 'AGENTS.md'));
    }

    function instructionsIn(folder: string): {
      claude: string | null;
      agents: string | null;
    } {
      const agents = join(folder, 'AGENTS.md');
      const entry = lstatSync(agents, { throwIfNoEntry: false });
      return {
        claude: read(join(folder, 'CLAUDE.md')),
        agents: entry?.isSymbolicLink()
          ? `link to ${readlinkSync(agents)}`
          : read(agents),
      };
    }

    function seedPlainCombine(
      name: string,
    ): ReturnType<typeof seedCombine> & { folder: string } {
      const seeded = seedCombine(name);
      const folder = join(seeded.sourceWork, '../../..');
      writeInstructions(folder, `${name}-src`);
      return { ...seeded, folder };
    }

    function seedPlainJoin(name: string): {
      source: string;
      joined: string;
      sourceWork: string;
      joinedWork: string;
    } {
      const a = repo(`${name}-a`, false);
      const j = repo(`${name}-j`, false);
      seedProject(`${name}-src`, { a });
      seedProject(`${name}-join`, { j });
      const sourceWork = addCheckout(
        `${name}-src`,
        'task',
        { id: 'a', repoPath: a },
        'topic/source',
        'source work',
      );
      const joinedWork = addCheckout(
        `${name}-join`,
        'task',
        { id: 'j', repoPath: j },
        'topic/joined',
        'joined work',
      );
      writeRows(`${name}-src`, [row(UUID, 'task', 'topic/source')]);
      writeRows(`${name}-join`, [row(OTHER, 'task', 'topic/joined')]);
      const source = join(sourceWork, '../../..');
      const joined = join(joinedWork, '../../..');
      writeInstructions(source, `${name}-src`);
      writeInstructions(joined, `${name}-join`);
      return { source, joined, sourceWork, joinedWork };
    }

    function saveFailsOnceGone(...roots: string[]): () => boolean {
      ledgerAnswers('not_durable');
      let gone = false;
      jest
        .mocked(ledgerLifecycle.recordLedgerMoveIntent)
        .mockImplementation(() => {
          gone = roots.every(isLink);
          return Promise.resolve('not_durable');
        });
      return () => gone;
    }

    function onRootRestore(step: () => void): void {
      const restore = combineCore.restoreConsumedRoot;
      const spy = jest
        .spyOn(combineCore, 'restoreConsumedRoot')
        .mockImplementationOnce(async (...args) => {
          step();
          await restore(...args);
        });
      restores.push(() => spy.mockRestore());
    }

    function watchLog(): (message: string, text: string) => boolean {
      const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
      restores.push(() => warn.mockRestore());
      return (message, text) =>
        warn.mock.calls.some(
          ([logged, context]) =>
            logged === message && JSON.stringify(context).includes(text),
        );
    }

    interface UserInstructions {
      file: 'CLAUDE.md' | 'AGENTS.md';
      arrange: (path: string, name: string) => string;
    }

    function writeText(path: string, text: string): string {
      rmSync(path);
      writeFileSync(path, text);
      return text;
    }

    const USER_INSTRUCTIONS: Record<
      | 'lines added to CLAUDE.md'
      | 'another CLAUDE.md, in a project with a source repository'
      | 'a title in CLAUDE.md that was never its name'
      | 'a CLAUDE.md nobody can read'
      | 'an AGENTS.md of its own',
      UserInstructions
    > = {
      'lines added to CLAUDE.md': {
        file: 'CLAUDE.md',
        arrange: (path, name) =>
          writeText(
            path,
            `${getDefaultWorkspaceClaudeMd(`${name}-src`)}\nRun make lint.\n`,
          ),
      },
      'another CLAUDE.md, in a project with a source repository': {
        file: 'CLAUDE.md',
        arrange: (path, name) => {
          const config = join(data, 'workspaces', `${name}-src/workspace.json`);
          json(config, {
            ...(JSON.parse(readFileSync(config, 'utf8')) as object),
            sourceRepoPath: repo(`${name}-source`, true),
          });
          return writeText(path, '# Rules\n');
        },
      },
      'a title in CLAUDE.md that was never its name': {
        file: 'CLAUDE.md',
        arrange: (path) =>
          writeText(path, getDefaultWorkspaceClaudeMd('Read the docs first')),
      },
      'a CLAUDE.md nobody can read': {
        file: 'CLAUDE.md',
        arrange: (path, name) => {
          chmodSync(path, 0o000);
          let readable = true;
          try {
            accessSync(path, fsConstants.R_OK);
          } catch {
            readable = false;
          }
          setup(!readable, 'this user can read any file');
          return getDefaultWorkspaceClaudeMd(`${name}-src`);
        },
      },
      'an AGENTS.md of its own': {
        file: 'AGENTS.md',
        arrange: (path) => writeText(path, '# My rules\n'),
      },
    };

    it.each([
      ['lines added to CLAUDE.md'],
      ['another CLAUDE.md, in a project with a source repository'],
      ['a title in CLAUDE.md that was never its name'],
      ['a CLAUDE.md nobody can read'],
      ['an AGENTS.md of its own'],
    ] as const)(
      'a combine keeps a plain root with %s, and goes ahead once the file is moved out',
      async (found) => {
        const { file, arrange } = USER_INSTRUCTIONS[found];
        const name = `user-text-${Object.keys(USER_INSTRUCTIONS).indexOf(found)}`;
        const { folder, sourceWork } = seedPlainCombine(name);
        const path = join(folder, file);
        const text = arrange(path, name);
        ledgerAnswers('not_needed');
        const answer = await combine(name);
        const { copy, wire } = await shown('combine');
        chmodSync(path, 0o600);
        expect({
          combine: answer === 'done' ? 'combined' : 'refused',
          kept: read(path) === text,
          sourceWork: read(sourceWork),
          sourceRows: await listed(`${name}-src`),
        }).toEqual({
          combine: 'refused',
          kept: true,
          sourceWork: 'source work',
          sourceRows: [UUID],
        });
        expect(answer).toBe(
          `Couldn't combine because the folder "${folder}" has instructions in "${file}" that may be yours. Nothing was moved or removed. Move "${file}" out of the folder, then try again.`,
        );
        expect(copy).toEqual({
          title:
            "A worktree folder has files or checkouts that wouldn't move with it.",
          description:
            'Nothing was moved or removed. Move them somewhere else, then try again.',
        });
        expect(
          [root, name, file].filter((part) => wire.includes(part)),
        ).toEqual([]);
        renameSync(path, join(root, `${name}.md`));
        expect(await combine(name)).toBe('done');
        expect(isLink(folder)).toBe(true);
      },
    );

    it('a combine puts back what it moved when CLAUDE.md in a plain root is edited while it runs', async () => {
      const { folder, sourceWork } = seedPlainCombine('late-text');
      ledgerAnswers('not_needed');
      let made = '';
      onFolderMade((destination) => {
        made = destination;
        writeFileSync(join(folder, 'CLAUDE.md'), '# Late rules\n');
        return Promise.resolve();
      });
      const answer = await combine('late-text');
      setup(made !== '', 'the combine made no folder');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        ...instructionsIn(folder),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
        combinedFolder: existsSync(made),
      }).toEqual({
        combine: 'refused',
        claude: '# Late rules\n',
        agents: 'link to CLAUDE.md',
        sourceWork: 'source work',
        sourceMoved: false,
        combinedFolder: false,
      });
      expect(answer).toBe(
        `Couldn't combine because the folder "${folder}" has instructions in "CLAUDE.md" that may be yours. That folder was kept. Move "CLAUDE.md" out of the folder, then try again.`,
      );
    });

    it('a join stops while the plain root of the joined worktree has an edited CLAUDE.md', async () => {
      const seeded = seedPlainJoin('join-text');
      writeFileSync(join(seeded.joined, 'CLAUDE.md'), '# Rules\n');
      ledgerAnswers('not_needed');
      const answer = await joinWorktrees('join-text');
      expect({
        join: answer === 'done' ? 'joined' : 'refused',
        ...instructionsIn(seeded.joined),
        sourceWork: read(seeded.sourceWork),
        joinedWork: read(seeded.joinedWork),
        joinedRows: await listed('join-text-join'),
      }).toEqual({
        join: 'refused',
        claude: '# Rules\n',
        agents: 'link to CLAUDE.md',
        sourceWork: 'source work',
        joinedWork: 'joined work',
        joinedRows: [OTHER],
      });
      expect(answer).toBe(
        `Couldn't join because the folder "${seeded.joined}" has instructions in "CLAUDE.md" that may be yours. Nothing was moved or removed. Move "CLAUDE.md" out of the folder, then try again.`,
      );
    });

    it('a combine that fails after it removed a plain root puts both instruction files back', async () => {
      const { folder, sourceWork } = seedPlainCombine('text-back');
      const before = projectFolders();
      const gone = saveFailsOnceGone(folder);
      const answer = await combine('text-back');
      setup(gone(), 'the combine did not remove the root');
      expect({
        combine: answer,
        ...instructionsIn(folder),
        sourceWork: read(sourceWork),
        projects: projectFolders(),
      }).toEqual({
        combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
        claude: getDefaultWorkspaceClaudeMd('text-back-src'),
        agents: 'link to CLAUDE.md',
        sourceWork: 'source work',
        projects: before,
      });
    });

    it('a join that fails after it removed two plain roots puts the instruction files of both back', async () => {
      const seeded = seedPlainJoin('texts-back');
      const gone = saveFailsOnceGone(seeded.source, seeded.joined);
      const answer = await joinWorktrees('texts-back');
      setup(gone(), 'the join did not remove both roots');
      expect({
        join: answer,
        source: instructionsIn(seeded.source),
        joined: instructionsIn(seeded.joined),
        sourceWork: read(seeded.sourceWork),
        joinedWork: read(seeded.joinedWork),
      }).toEqual({
        join: combineCore.LEDGER_JOIN_NOT_SAVED_MESSAGE,
        source: {
          claude: getDefaultWorkspaceClaudeMd('texts-back-src'),
          agents: 'link to CLAUDE.md',
        },
        joined: {
          claude: getDefaultWorkspaceClaudeMd('texts-back-join'),
          agents: 'link to CLAUDE.md',
        },
        sourceWork: 'source work',
        joinedWork: 'joined work',
      });
    });

    it('a failed combine does not overwrite a CLAUDE.md written in the plain root since', async () => {
      const { folder, sourceWork } = seedPlainCombine('text-since');
      const gone = saveFailsOnceGone(folder);
      onRootRestore(() => {
        mkdirSync(folder);
        writeFileSync(join(folder, 'CLAUDE.md'), '# Newer rules\n');
      });
      const answer = await combine('text-since');
      setup(gone(), 'the combine did not remove the root');
      expect({
        combine: answer,
        ...instructionsIn(folder),
        sourceWork: read(sourceWork),
      }).toEqual({
        combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
        claude: '# Newer rules\n',
        agents: 'link to CLAUDE.md',
        sourceWork: 'source work',
      });
    });

    it('a failed combine names the instruction file it could not put back', async () => {
      const { folder } = seedPlainCombine('text-stuck');
      const gone = saveFailsOnceGone(folder);
      let made = '';
      onFolderMade((destination) => {
        made = destination;
        return Promise.resolve();
      });
      onRootRestore(() => {
        mkdirSync(folder);
        chmodSync(folder, 0o555);
        restores.push(() => chmodSync(folder, 0o755));
        let writable = true;
        try {
          accessSync(folder, fsConstants.W_OK);
        } catch {
          writable = false;
        }
        setup(!writable, 'this user can write to a read-only folder');
      });
      const answer = await combine('text-stuck');
      setup(gone(), 'the combine did not remove the root');
      expect({
        combine: answer === 'done' ? 'combined' : 'failed',
        namesFile: answer.includes(
          `Couldn't put back "${join(folder, 'CLAUDE.md')}": `,
        ),
        movedWork: read(join(made, 'repos/a/unsaved.txt')),
      }).toEqual({
        combine: 'failed',
        namesFile: true,
        movedWork: 'source work',
      });
    });

    it('a combine whose rollback failed too counts as a defect, and logs what it could not put back', async () => {
      const { folder } = seedRootedCombine('half-logged');
      const gone = saveFailsOnceGone(folder);
      onRootRestore(() => occupy(folder));
      const logged = watchLog();
      const answer = await combine('half-logged');
      setup(gone(), 'the combine did not remove the root');
      const { kind, wire } = await shown('combine');
      expect({
        combine: answer === 'done' ? 'combined' : 'failed',
        kind,
        named: [root, 'half-logged'].filter((text) => wire.includes(text)),
        logged: logged(
          '[combine] A rollback could not put everything back',
          setAsideIn('half-logged-src')[0],
        ),
      }).toEqual({
        combine: 'failed',
        kind: 'defect',
        named: [],
        logged: true,
      });
    });

    it.each([['Git'], ['the disk']] as const)(
      'a combine logs why %s could not check a folder',
      async (failing) => {
        const name = failing === 'Git' ? 'why-git' : 'why-disk';
        const { folder } = seedRootedCombine(name);
        const repos = join(folder, 'repos');
        if (failing === 'Git')
          writeFileSync(
            git(folder, [
              'rev-parse',
              '--path-format=absolute',
              '--git-path',
              'index',
            ]),
            'not an index',
          );
        else {
          chmodSync(repos, 0o311);
          restores.push(() => {
            if (existsSync(repos)) chmodSync(repos, 0o755);
          });
          let listable = true;
          try {
            accessSync(repos, fsConstants.R_OK);
          } catch {
            listable = false;
          }
          setup(!listable, 'this user can list any folder');
        }
        ledgerAnswers('not_needed');
        const logged = watchLog();
        const answer = await combine(name);
        expect({
          combine: answer === 'done' ? 'combined' : 'stopped',
          logged:
            failing === 'Git'
              ? logged(
                  "[combine] Git couldn't check a worktree folder",
                  'index file',
                )
              : logged("[combine] Couldn't read a worktree folder", 'EACCES'),
        }).toEqual({ combine: 'stopped', logged: true });
      },
    );

    it('a combine says it could not check the root when the check for processes did not finish', async () => {
      const { folder, sourceWork } = seedRootedCombine('unfinished');
      ledgerAnswers('not_needed');
      const unfinished = 'App-owned writer inspection did not finish.';
      const spy = jest
        .spyOn(gitModule, 'removeWorktree')
        .mockImplementationOnce(() =>
          Promise.reject(
            new WorktreeProcessCleanupError(
              unfinished,
              'WORKTREE_WRITER_INSPECTION_INCOMPLETE',
            ),
          ),
        );
      restores.push(() => spy.mockRestore());
      const answer = await combine('unfinished');
      expect({
        combine: answer === 'done' ? 'combined' : 'refused',
        copy: (await shown('combine')).copy,
        rootFile: read(join(folder, '.gitignore')),
        sourceWork: read(sourceWork),
        sourceMoved: isLink(folder),
      }).toEqual({
        combine: 'refused',
        copy: {
          title: "Couldn't check a worktree folder for unsaved work.",
          description:
            'That folder was kept. Make sure the folder can be opened and Git works in it, then try again.',
        },
        rootFile: 'repos/\n',
        sourceWork: 'source work',
        sourceMoved: false,
      });
      expect(answer).toBe(
        `Couldn't combine because the check for processes still using the folder "${folder}" didn't finish: ${unfinished} That folder was kept. Try again.`,
      );
    });

    it("an ordinary combine goes ahead over Finder's .DS_Store in the project root", async () => {
      const { folder, sourceWork } = seedRootedCombine('finder');
      writeFileSync(join(folder, '.DS_Store'), 'finder');
      ledgerAnswers('not_needed');
      expect(await combine('finder')).toBe('done');
      expect(isLink(folder)).toBe(true);
      expect(read(sourceWork)).toBe('source work');
    });

    it('an ordinary combine takes a plain root in a project that has a source repository', async () => {
      const { sourceWork } = seedCombine('plain-root');
      const folder = join(sourceWork, '../../..');
      writeFileSync(
        join(folder, 'CLAUDE.md'),
        getDefaultWorkspaceClaudeMd('plain-root-src'),
      );
      const config = join(data, 'workspaces/plain-root-src/workspace.json');
      json(config, {
        ...(JSON.parse(readFileSync(config, 'utf8')) as object),
        sourceRepoPath: repo('plain-root-source', true),
      });
      ledgerAnswers('not_needed');
      expect(await combine('plain-root')).toBe('done');
      expect(isLink(folder)).toBe(true);
      expect(read(sourceWork)).toBe('source work');
    });

    it('an ordinary combine takes a plain root whose AGENTS.md is a copy of its CLAUDE.md', async () => {
      const { folder, sourceWork } = seedPlainCombine('plain-copy');
      const agents = join(folder, 'AGENTS.md');
      rmSync(agents);
      writeFileSync(agents, getDefaultWorkspaceClaudeMd('plain-copy-src'));
      ledgerAnswers('not_needed');
      expect(await combine('plain-copy')).toBe('done');
      expect(isLink(folder)).toBe(true);
      expect(read(sourceWork)).toBe('source work');
    });

    it.each([['as it was made'], ['after its project was renamed']] as const)(
      'a combined worktree nobody edited can be combined again (%s)',
      async (when) => {
        const name = when === 'as it was made' ? 'again' : 'again-renamed';
        const { sourceWork } = seedCombine(name);
        seedProject(`${name}-more`, { k: repo(`${name}-k`, false) });
        ledgerAnswers('not_needed');
        let project = '';
        let folder = '';
        onNamePicked((ws, picked) => {
          project = ws;
          folder = join(getWorkspaceWorktreesRootDir(ws), picked);
          return Promise.resolve();
        });
        const first = await combine(name);
        setup(first === 'done', `the first combine answered ${first}`);
        setup(
          instructionsIn(folder).claude !== null && !isLink(folder),
          'the first combine wrote no CLAUDE.md',
        );
        if (when === 'after its project was renamed') {
          const index = join(data, 'workspaces/index.json');
          const file = JSON.parse(readFileSync(index, 'utf8')) as {
            workspaces: { id: string; name: string }[];
          };
          json(index, {
            ...file,
            workspaces: file.workspaces.map((entry) =>
              entry.id === project ? { ...entry, name: 'Renamed' } : entry,
            ),
          });
          const { items } = (
            await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false })
          ).file;
          setup(
            items.some(
              ({ id, name: now }) => id === project && now === 'Renamed',
            ),
            'the project was not renamed',
          );
        }
        expect(
          await combine(name, {
            sourceWorkspaceId: project,
            joinWorkspaceId: `${name}-more`,
          }),
        ).toBe('done');
        expect(isLink(folder)).toBe(true);
        expect(read(sourceWork)).toBe('source work');
      },
    );

    it("an ordinary combine goes ahead over edits that are only Canopy's own", async () => {
      const { folder, sourceWork } = await seedCanopyEdits('own-edits');
      ledgerAnswers('not_needed');
      expect(await combine('own-edits')).toBe('done');
      expect(isLink(folder)).toBe(true);
      expect(read(sourceWork)).toBe('source work');
    });

    it('a join still stops while a project root has uncommitted edits', async () => {
      const seeded = seedRootedJoin('join-edit');
      writeFileSync(join(seeded.joined, 'notes.txt'), 'root notes');
      ledgerAnswers('not_needed');
      const answer = await joinWorktrees('join-edit');
      expect({
        join: answer === 'done' ? 'joined' : 'refused',
        notes: read(join(seeded.joined, 'notes.txt')),
        sourceWork: read(seeded.sourceWork),
        joinedWork: read(seeded.joinedWork),
      }).toEqual({
        join: 'refused',
        notes: 'root notes',
        sourceWork: 'source work',
        joinedWork: 'joined work',
      });
      expect(answer).toBe(
        `Couldn't join because the folder "${seeded.joined}" has uncommitted changes in "notes.txt". Nothing was moved or removed. Commit, move or discard them, then try again.`,
      );
    });

    it('an ordinary combine moves the checkouts, links the old root and drops its ignored files', async () => {
      const { a, j, folder, sourceWork } = seedRootedCombine('clean-combine');
      seedProject('clean-combine-temp', { a, j }, { temporary: true });
      const info = join(root, 'clean-combine-src-root/.git/info');
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, 'exclude'), '.env\n');
      writeFileSync(join(folder, '.env'), 'TOKEN=1');
      ledgerAnswers('not_needed');
      const answer = await combine('clean-combine');
      const combined = join(data, 'workspaces/clean-combine-temp/worktrees');
      expect({
        combine: answer,
        folders: readdirSync(combined),
        members: readdirSync(join(combined, 'task/repos')).sort(),
        branch: git(join(combined, 'task/repos/a'), [
          'branch',
          '--show-current',
        ]),
        movedWork: read(join(combined, 'task/repos/a/unsaved.txt')),
        link: isLink(folder) && realpathSync(folder),
        workThroughLink: read(sourceWork),
        ignoredFile: read(join(folder, '.env')),
        sourceRows: await listed('clean-combine-src'),
        combinedRows: await listed('clean-combine-temp'),
      }).toEqual({
        combine: 'done',
        folders: ['task'],
        members: ['a', 'j'],
        branch: 'topic/login',
        movedWork: 'source work',
        link: join(combined, 'task'),
        workThroughLink: 'source work',
        ignoredFile: null,
        sourceRows: [],
        combinedRows: [UUID],
      });
    });

    it.each(['temporary', 'update-source-workspace'] as const)(
      'an ordinary join moves both sides and links the old root (%s)',
      async (mode) => {
        const name = `clean-join-${mode === 'temporary' ? 'new' : 'update'}`;
        const seeded = seedRootedJoin(name);
        if (mode === 'temporary')
          seedProject(
            `${name}-temp`,
            { a: seeded.a, j: seeded.j },
            { temporary: true },
          );
        ledgerAnswers('not_needed');
        const answer = await joinWorktrees(name, mode);
        const combined = join(
          data,
          'workspaces',
          mode === 'temporary' ? `${name}-temp` : `${name}-src`,
          'worktrees/task',
        );
        expect({
          join: answer,
          members: readdirSync(join(combined, 'repos')).sort(),
          sourceWork: read(join(combined, 'repos/a/unsaved.txt')),
          joinedWork: read(join(combined, 'repos/j/unsaved.txt')),
          sourceLinked: isLink(seeded.source),
          joinedLink: isLink(seeded.joined) && realpathSync(seeded.joined),
          sourceRows: await listed(`${name}-src`),
          joinedRows: await listed(`${name}-join`),
        }).toEqual({
          join: 'done',
          members: ['a', 'j'],
          sourceWork: 'source work',
          joinedWork: 'joined work',
          sourceLinked: mode === 'temporary',
          joinedLink: combined,
          sourceRows: mode === 'temporary' ? [] : [UUID],
          joinedRows: [],
        });
      },
    );
  });
});

describe('repair through workspace:repair-worktree, pinned before the move (CAN-10303)', () => {
  const restores: (() => void)[] = [];
  beforeEach(() => {
    mockSent.length = 0;
    jest.mocked(triggerDiscovery).mockClear();
  });
  afterEach(() => {
    while (restores.length) restores.pop()?.();
  });

  function repairWith(ws: string, request: object): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.workspaceRepairWorktree);
    if (!handler) throw new Error('missing handler');
    return handler(
      {},
      { workspaceId: ws, worktreeId: UUID, branchName: 'task', ...request },
    );
  }

  function checkoutOf(ws: string, folder: string): string {
    return getWorkspaceWorktreeRepoDir(ws, UUID, folder);
  }

  function rootOf(ws: string): string {
    return join(data, 'workspaces', ws, 'worktrees', 'task');
  }

  function commit(path: string, file: string): string {
    writeFileSync(join(path, file), file);
    git(path, ['add', file]);
    git(path, ['commit', '-qm', file]);
    return git(path, ['rev-parse', 'HEAD']);
  }

  it('checks out an existing branch the repair names, as its create would have', async () => {
    const shared = seed('existing-local', ['a'], true);
    git(shared, ['branch', 'feature']);
    await expect(
      repairWith('existing-local', { existingBranch: 'feature' }),
    ).resolves.toEqual({
      id: UUID,
      branchName: 'task',
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(
      git(checkoutOf('existing-local', 'a'), ['branch', '--show-current']),
    ).toBe('feature');
    expect(savedRow('existing-local')).toEqual(READY);
  });

  it('makes the named branch when the existing branch it names is gone', async () => {
    seed('existing-gone', ['a'], true);
    await repairWith('existing-gone', { existingBranch: 'gone' });
    expect(
      git(checkoutOf('existing-gone', 'a'), ['branch', '--show-current']),
    ).toBe('task');
    expect(savedRow('existing-gone')).toEqual(READY);
  });

  it("refuses to make an existing branch new when origin couldn't be checked", async () => {
    const shared = seed('existing-offline', ['a'], true);
    git(shared, ['remote', 'add', 'origin', join(data, 'missing-origin.git')]);
    const thrown = await repairWith('existing-offline', {
      existingBranch: 'feature',
    }).then(
      () => {
        throw new Error('Expected the repair to be refused');
      },
      (error: unknown) => error,
    );
    expect(thrown).toMatchObject({
      message:
        'Couldn\'t check origin for branch "feature" in "a". Try again when origin is reachable.',
    });
    const presented = await stableRepairPresentation(thrown);
    expect(presented?.appError).toMatchObject({
      code: 'external.worktree_origin_unchecked',
      copy: ORIGIN_UNCHECKED_COPY,
    });
    expect(presented?.legacy).toBe(
      `Error: ${ORIGIN_UNCHECKED_COPY.title} ${ORIGIN_UNCHECKED_COPY.description}`,
    );
    expect(existsSync(checkoutOf('existing-offline', 'a'))).toBe(false);
    expect(git(shared, ['branch', '--list', 'task'])).toBe('');
  });

  it('checks out an existing branch only origin has', async () => {
    const shared = seed('existing-remote', ['a'], true);
    const origin = join(data, 'existing-remote-origin.git');
    git(shared, ['init', '-q', '--bare', origin]);
    git(shared, ['remote', 'add', 'origin', origin]);
    git(shared, ['push', '-q', 'origin', 'HEAD:refs/heads/remote-only']);
    git(shared, ['update-ref', '-d', 'refs/remotes/origin/remote-only']);
    await repairWith('existing-remote', { existingBranch: 'remote-only' });
    expect(
      git(checkoutOf('existing-remote', 'a'), ['branch', '--show-current']),
    ).toBe('remote-only');
  });

  it("starts a member's new branch at its tracked base", async () => {
    const shared = seed('tracked-base', ['a'], true);
    git(shared, ['checkout', '-qb', 'base']);
    const baseTip = commit(shared, 'base.txt');
    git(shared, ['checkout', '-q', 'main']);
    await expect(
      repairWith('tracked-base', { trackedRepoBaseBranches: { a: 'base' } }),
    ).resolves.toEqual({
      id: UUID,
      branchName: 'task',
      createdAt: '2026-12-01T00:00:00.000Z',
      trackedRepoBaseBranches: { a: 'base' },
    });
    const checkout = checkoutOf('tracked-base', 'a');
    expect(git(checkout, ['branch', '--show-current'])).toBe('task');
    expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(baseTip);
  });

  it('writes back the root files a project root lost, restoring CLAUDE.md only when asked', async () => {
    for (const restoreClaudeMd of [true, false]) {
      const ws = `root-files-${String(restoreClaudeMd)}`;
      seed(ws, ['a'], true);
      writeFileSync(join(root, `${ws}-source`, 'CLAUDE.md'), '# Project\n');
      const checkout = rootOf(ws);
      rmSync(join(checkout, '.gitignore'));
      rmSync(join(checkout, 'canopy.json'));
      await repairWith(ws, { restoreClaudeMd });
      expect(readFileSync(join(checkout, '.gitignore'), 'utf8')).toContain(
        'repos/',
      );
      expect(existsSync(join(checkout, 'canopy.json'))).toBe(true);
      expect(existsSync(join(checkout, 'CLAUDE.md'))).toBe(restoreClaudeMd);
      expect(savedRow(ws)).toEqual(READY);
    }
  });

  it("writes the project config from the settings' manifest members when the source has none", async () => {
    const ws = 'repair-manifest';
    seed(ws, ['a'], true);
    const path = join(data, 'workspaces', ws, 'workspace.json');
    const config = JSON.parse(readFileSync(path, 'utf8')) as {
      repos: Record<string, unknown>[];
    };
    json(path, {
      ...config,
      repos: config.repos.map((member) =>
        member.id === 'b'
          ? {
              ...member,
              source: 'manifest',
              manifestUrl: 'https://example.com/b.git',
            }
          : member,
      ),
    });
    rmSync(join(root, `${ws}-source`, 'canopy.json'));
    rmSync(join(rootOf(ws), 'canopy.json'));
    rmSync(join(rootOf(ws), '.gitignore'));
    writeFileSync(join(rootOf(ws), '.gitignore'), 'node_modules/\r\n');
    await repairWith(ws, {});
    expect(
      JSON.parse(readFileSync(join(rootOf(ws), 'canopy.json'), 'utf8')),
    ).toEqual({
      version: 1,
      repos: [{ id: 'b', name: 'b', url: 'https://example.com/b.git' }],
    });
    expect(readFileSync(join(rootOf(ws), '.gitignore'), 'utf8')).toBe(
      'node_modules/\r\nrepos/\r\n',
    );
    expect(savedRow(ws)).toEqual(READY);
  });

  it('refuses a project with no source repository and adds no member checkout', async () => {
    seed('no-source', ['a'], true);
    const path = join(data, 'workspaces', 'no-source', 'workspace.json');
    const config = JSON.parse(readFileSync(path, 'utf8')) as Record<
      string,
      unknown
    >;
    delete config.sourceRepoPath;
    json(path, config);
    await expect(repairWith('no-source', {})).rejects.toThrow(
      'Project does not have a source repository',
    );
    expect(existsSync(checkoutOf('no-source', 'a'))).toBe(false);
    expect(savedRow('no-source')).not.toEqual(READY);
    expect(mockSent).toEqual([]);
  });

  it('refuses when its retained creation is replaced during the repair, and completes nothing', async () => {
    seed('replaced-retained', ['a'], true);
    const repairRoot = sourceControl.repairWorkspaceRootWorktree;
    const spy = jest
      .spyOn(sourceControl, 'repairWorkspaceRootWorktree')
      .mockImplementationOnce(async (...args) => {
        const path = join(
          data,
          'workspaces',
          'replaced-retained',
          'worktrees.json',
        );
        const list = JSON.parse(readFileSync(path, 'utf8')) as {
          worktrees: { createdAt: string }[];
        };
        for (const row of list.worktrees)
          row.createdAt = '2026-12-02T00:00:00.000Z';
        writeFileSync(path, JSON.stringify(list));
        return repairRoot(...args);
      });
    restores.push(() => spy.mockRestore());
    await expect(repairWith('replaced-retained', {})).rejects.toThrow(
      'Worktree creation changed while repairing its checkout; recovery is required.',
    );
    expect(existsSync(checkoutOf('replaced-retained', 'a'))).toBe(false);
    expect(savedRow('replaced-retained')).not.toEqual(READY);
  });

  it('announces a completed retained creation as ready, then settles its held sends and starts discovery', async () => {
    seed('ready-events', ['a'], true);
    const settle = jest.spyOn(gitSetup, 'settleWorktreeGitSetup');
    restores.push(() => settle.mockRestore());
    await repairWith('ready-events', {});
    expect(mockSent).toEqual([
      {
        channel: IPC_CHANNELS.worktreeGitReady,
        payload: {
          projectId: 'ready-events',
          worktreeId: UUID,
          branchName: 'task',
        },
      },
    ]);
    expect(settle).toHaveBeenCalledWith('ready-events', UUID, 'ready');
    expect(jest.mocked(triggerDiscovery)).toHaveBeenCalledWith(
      'ready-events',
      UUID,
      expect.any(Function),
    );
  });

  it('repairs a row with no retained creation without announcing it ready, still settling and starting discovery', async () => {
    seed('not-retained', ['a'], false);
    const settle = jest.spyOn(gitSetup, 'settleWorktreeGitSetup');
    restores.push(() => settle.mockRestore());
    await expect(repairWith('not-retained', {})).resolves.toEqual({
      id: UUID,
      branchName: 'task',
    });
    expect(mockSent).toEqual([]);
    expect(settle).toHaveBeenCalledWith('not-retained', UUID, 'ready');
    expect(jest.mocked(triggerDiscovery)).toHaveBeenCalledTimes(1);
    expect(existsSync(checkoutOf('not-retained', 'a'))).toBe(true);
  });

  it('repairs every configured member of a project with no listed row, recording nothing', async () => {
    keepMembers('no-row', ['a'], seed('no-row', undefined, false));
    json(join(data, 'workspaces', 'no-row', 'worktrees.json'), {
      version: 2,
      worktrees: [],
    });
    await expect(repairWith('no-row', {})).resolves.toEqual({
      id: UUID,
      branchName: 'task',
    });
    expect(mockSent).toEqual([]);
    expect(git(checkoutOf('no-row', 'a'), ['branch', '--show-current'])).toBe(
      'task',
    );
    expect(
      JSON.parse(
        readFileSync(
          join(data, 'workspaces', 'no-row', 'worktrees.json'),
          'utf8',
        ),
      ),
    ).toEqual({ version: 2, worktrees: [] });
  });
});

it('routes workspace:repair-worktree and workspace:remove-repo-from-worktree to the window peer without local retries', async () => {
  const identity = { workspaceId: 'peer-repair', worktreeId: UUID };
  const sender = { sender: { id: 42 } };
  const repairHandler = mockHandlers.get(IPC_CHANNELS.workspaceRepairWorktree);
  const removeHandler = mockHandlers.get(
    IPC_CHANNELS.workspaceRemoveRepoFromWorktree,
  );
  if (!repairHandler || !removeHandler) throw new Error('missing worktree IPC');
  const repairRequest = {
    ...identity,
    branchName: 'task',
    _meta: { idempotencyKey: 'ignored' },
  };
  const removeRequest = { ...identity, repoId: 'api', path: 'ignored' };
  const instruction = jest
    .fn()
    .mockResolvedValueOnce({
      ...identity,
      branchName: 'task',
      createdAt: 'c2',
      completedBranchName: 'ready',
    })
    .mockResolvedValueOnce({ folderRemoved: true });
  let offered = true;
  const session = (): Promise<DaemonWorktreeRepoMembershipClient> =>
    Promise.resolve({
      manifest: { has: () => offered },
      signal: new AbortController().signal,
      instruction,
    });
  const idempotencyKey: unknown = expect.stringMatching(/^[a-f0-9-]{36}$/);
  const execution: unknown = expect.any(Object);
  const track = jest.fn();
  const closeRepair = registerDesktopDaemonWorktreeRepairRoute(track, session);
  const closeRemove = registerDaemonWorktreeRepoMembershipRoute(
    createDaemonWorktreeRepoMembershipRoute({
      session,
      track,
      unreachableReason: () => null,
    }),
  );
  try {
    getElectronDaemonHealth().observe({ kind: 'reached' });
    mockSent.length = 0;
    await expect(repairHandler(sender, repairRequest)).resolves.toEqual({
      id: UUID,
      branchName: 'task',
      createdAt: 'c2',
    });
    expect(mockSent).toContainEqual({
      channel: IPC_CHANNELS.worktreeGitReady,
      payload: {
        projectId: identity.workspaceId,
        worktreeId: UUID,
        branchName: 'ready',
      },
    });
    expect(instruction).toHaveBeenCalledWith(
      'core.worktree.repair',
      expect.objectContaining({
        ...identity,
        branchName: 'task',
        restoreClaudeMd: true,
        _meta: { idempotencyKey },
      }),
      expect.objectContaining({ execution }),
    );
    await removeHandler(sender, removeRequest);
    expect(instruction).toHaveBeenCalledWith(
      'core.worktree.repo.remove',
      { ...identity, repoId: 'api' },
      expect.anything(),
    );
    expect(track).toHaveBeenCalledTimes(2);
    offered = false;
    const unavailable = { payload: { kind: 'unavailable' } };
    await expect(repairHandler(sender, repairRequest)).rejects.toMatchObject(
      unavailable,
    );
    await expect(removeHandler(sender, removeRequest)).rejects.toMatchObject(
      unavailable,
    );
    expect(instruction).toHaveBeenCalledTimes(2);
  } finally {
    closeRemove();
    closeRepair();
  }
});

describe("a window's routed repair names its outcome (CAN-10428)", () => {
  const identity = { workspaceId: 'peer-repair', worktreeId: UUID };
  const sender = { sender: { id: 42 } };
  const request = { ...identity, branchName: 'task' };
  const completion = {
    ...identity,
    branchName: 'task',
    createdAt: 'c2',
    completedBranchName: 'ready',
  };
  function peer(
    answers: (() => Promise<unknown>)[],
    signal: AbortSignal = new AbortController().signal,
  ): {
    readonly keys: string[];
    readonly session: () => Promise<DaemonWorktreeRepoMembershipClient>;
  } {
    const keys: string[] = [];
    const keyOf = (params: unknown): string => {
      if (typeof params === 'object' && params !== null && '_meta' in params) {
        const meta: unknown = params._meta;
        if (
          typeof meta === 'object' &&
          meta !== null &&
          'idempotencyKey' in meta &&
          typeof meta.idempotencyKey === 'string'
        )
          return meta.idempotencyKey;
      }
      throw new Error('A repair was sent without a key.');
    };
    const instruction = jest
      .fn()
      .mockImplementation(
        (_operation: unknown, params: unknown): Promise<unknown> => {
          keys.push(keyOf(params));
          return (
            answers.shift() ?? (() => Promise.reject(new Error('extra')))
          )();
        },
      );
    return {
      keys,
      session: () =>
        Promise.resolve({
          manifest: { has: () => true },
          signal,
          instruction,
        }),
    };
  }
  const readyEvents = (): unknown[] =>
    mockSent.filter(({ channel }) => channel === IPC_CHANNELS.worktreeGitReady);

  function repairHandler(): (
    event: unknown,
    request: unknown,
  ) => Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.workspaceRepairWorktree);
    if (!handler) throw new Error('missing worktree IPC');
    return handler;
  }

  function routeWith(
    session: () => Promise<DaemonWorktreeRepoMembershipClient>,
  ): () => void {
    getElectronDaemonHealth().observe({ kind: 'reached' });
    mockSent.length = 0;
    return registerDesktopDaemonWorktreeRepairRoute(jest.fn(), session);
  }

  it('refuses before the send, effects none, when the daemon is unreachable or does not serve repair', async () => {
    const instruction = jest.fn();
    const close = routeWith(() =>
      Promise.reject(
        markUnreachable(new Error('no daemon'), 'connect_timeout'),
      ),
    );
    try {
      await expect(repairHandler()(sender, request)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.worktree.repair.daemonUnavailable',
          details: { reason: 'connect_timeout', effects: 'none' },
        },
      });
    } finally {
      close();
    }
    const closeUnserved = routeWith(() =>
      Promise.resolve({
        manifest: { has: () => false },
        signal: new AbortController().signal,
        instruction,
      }),
    );
    try {
      await expect(repairHandler()(sender, request)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.worktree.repair.daemonUnavailable',
          details: { reason: 'operation_unadvertised', effects: 'none' },
        },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(readyEvents()).toEqual([]);
    } finally {
      closeUnserved();
    }
  });

  const lostReply = (): Promise<unknown> =>
    Promise.reject(
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The connection closed.',
        retry: { kind: 'never' },
      }),
    );

  it('answers a lost reply as possibly done, retrying nothing itself, and a later repair goes under a new key', async () => {
    const { keys, session } = peer([
      lostReply,
      (): Promise<unknown> => Promise.resolve(completion),
    ]);
    const close = routeWith(session);
    try {
      const lost: unknown = await repairHandler()(sender, request).catch(
        (error: unknown) => error,
      );
      expect(keys).toHaveLength(1);
      expect(lost).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.worktree.repair.outcomeUnknown',
          details: { idempotencyKey: keys[0], effects: 'unknown' },
          retry: { kind: 'after_refresh' },
        },
      });
      expect(readyEvents()).toEqual([]);
      await expect(repairHandler()(sender, request)).resolves.toMatchObject({
        createdAt: 'c2',
      });
      expect(keys).toHaveLength(2);
      expect(keys[1]).not.toBe(keys[0]);
      expect(readyEvents()).toEqual([
        {
          channel: IPC_CHANNELS.worktreeGitReady,
          payload: {
            projectId: identity.workspaceId,
            worktreeId: UUID,
            branchName: 'ready',
          },
        },
      ]);
    } finally {
      close();
    }
  });

  it('announces ready once when a later repair settles the deferred create a lost answer left pending (CAN-10720)', async () => {
    const plain = { ...identity, branchName: 'task' };
    gitSetup.beginWorktreeGitSetup(identity.workspaceId, UUID);
    const held = gitSetup.waitForWorktreeGitSetup(identity.workspaceId, UUID);
    const { keys, session } = peer([
      lostReply,
      (): Promise<unknown> => Promise.resolve(plain),
      (): Promise<unknown> => Promise.resolve(plain),
    ]);
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toMatchObject({
        payload: { code: 'core.worktree.repair.outcomeUnknown' },
      });
      expect(readyEvents()).toEqual([]);
      await repairHandler()(sender, request);
      expect(keys).toHaveLength(2);
      const ready = {
        channel: IPC_CHANNELS.worktreeGitReady,
        payload: {
          projectId: identity.workspaceId,
          worktreeId: UUID,
          branchName: 'task',
        },
      };
      expect(readyEvents()).toEqual([ready]);
      await expect(held).resolves.toBe('ready');
      await repairHandler()(sender, request);
      expect(readyEvents()).toEqual([ready]);
    } finally {
      gitSetup.endWorktreeGitSetup(identity.workspaceId, UUID);
      close();
    }
  });

  it('announces no ready for a plain repair with nothing pending, and one for a completion (CAN-10720)', async () => {
    const plain = { ...identity, branchName: 'task' };
    const { session } = peer([
      (): Promise<unknown> => Promise.resolve(plain),
      (): Promise<unknown> => Promise.resolve(completion),
      (): Promise<unknown> => Promise.resolve(plain),
    ]);
    const close = routeWith(session);
    try {
      await repairHandler()(sender, request);
      expect(readyEvents()).toEqual([]);
      gitSetup.beginWorktreeGitSetup(identity.workspaceId, UUID);
      await repairHandler()(sender, request);
      await repairHandler()(sender, request);
      expect(readyEvents()).toEqual([
        {
          channel: IPC_CHANNELS.worktreeGitReady,
          payload: {
            projectId: identity.workspaceId,
            worktreeId: UUID,
            branchName: 'ready',
          },
        },
      ]);
    } finally {
      gitSetup.endWorktreeGitSetup(identity.workspaceId, UUID);
      close();
    }
  });

  it('answers a lease fenced after admission as possibly done', async () => {
    const { session } = peer([
      (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
    ]);
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toMatchObject({
        payload: {
          code: 'core.worktree.repair.outcomeUnknown',
          details: { effects: 'unknown' },
        },
      });
    } finally {
      close();
    }
  });

  it("passes on the daemon's definite answers, a refusal before admission included, as its own", async () => {
    const leaseRequired = new CanopyOperationError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
    const refused = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.worktree.invalidState',
      message: 'Refused.',
      retry: { kind: 'never' },
    });
    const { session } = peer([
      (): Promise<unknown> => Promise.reject(leaseRequired),
      (): Promise<unknown> => Promise.reject(refused),
    ]);
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toBe(
        leaseRequired,
      );
      await expect(repairHandler()(sender, request)).rejects.toBe(refused);
    } finally {
      close();
    }
  });

  it('answers a call the session refused before forwarding as unavailable, even with its transport closing', async () => {
    const refusals = new Set<unknown>();
    const spy = jest
      .spyOn(daemonConnection, 'isElectronDaemonPreForwardRefusal')
      .mockImplementation((error: unknown): boolean => refusals.has(error));
    const closing = new AbortController();
    const { session } = peer(
      [
        (): Promise<unknown> => {
          const error = new CanopyOperationError({
            kind: 'unavailable',
            message: 'Desktop daemon is not accepting this call now.',
            retry: { kind: 'never' },
          });
          refusals.add(error);
          closing.abort();
          return Promise.reject(error);
        },
      ],
      closing.signal,
    );
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toMatchObject({
        payload: {
          code: 'core.worktree.repair.daemonUnavailable',
          details: { reason: 'not_forwarded', effects: 'none' },
          retry: { kind: 'same_request' },
        },
      });
    } finally {
      spy.mockRestore();
      close();
    }
  });

  it("passes on the daemon's origin-unchecked refusal, which the window reads as its catalog copy", async () => {
    const refused = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.worktree.originUnchecked',
      message:
        'Couldn\'t check origin for branch "feature" in "api". Try again when origin is reachable.',
      details: { reason: 'origin-unchecked' },
      retry: { kind: 'never' },
    });
    const { session } = peer([(): Promise<unknown> => Promise.reject(refused)]);
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toBe(refused);
    } finally {
      close();
    }
    expect(readyEvents()).toEqual([]);
    const presented = await stableRepairPresentation(refused);
    expect(presented?.appError).toMatchObject({
      code: 'external.worktree_origin_unchecked',
      copy: ORIGIN_UNCHECKED_COPY,
    });
    expect(presented?.legacy).toBe(
      `Error: ${ORIGIN_UNCHECKED_COPY.title} ${ORIGIN_UNCHECKED_COPY.description}`,
    );
  });

  it("passes on main's own Git environment refusal, nothing sent, as its app error (CAN-10721, CAN-10730)", async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const refusal = new daemonGitEnvironment.DaemonGitEnvironmentError();
    const spy = jest
      .spyOn(daemonGitEnvironment, 'daemonGitRequestExecution')
      .mockImplementation(() => {
        throw refusal;
      });
    const { keys, session } = peer([
      (): Promise<unknown> => Promise.resolve(completion),
    ]);
    const close = routeWith(session);
    try {
      await expect(repairHandler()(sender, request)).rejects.toBe(refusal);
      expect(keys).toEqual([]);
      expect(readyEvents()).toEqual([]);
      const appErrorPolicy = await import('../ipc/app-error-policy');
      const stable = jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      const channel = IPC_CHANNELS.workspaceRepairWorktree;
      let rejection: Error;
      try {
        rejection = toIpcRejection(channel, refusal);
      } finally {
        stable.mockRestore();
      }
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      const title = "Couldn't run this Git action.";
      const description =
        "The app's environment variables are too many or too large to pass to Git, so nothing ran. Remove unused ones or shorten long values, then restart the app.";
      expect(decoded?.appError).toMatchObject({
        code: 'external.git_environment_too_large',
        copy: { title, description },
      });
      expect(decoded?.legacy).toBe(`Error: ${title} ${description}`);
    } finally {
      spy.mockRestore();
      close();
    }
  });
});

describe('a repository name that is no plain folder name', () => {
  beforeAll(() => {
    workspaceIds.length = 0;
    registerIndex();
    mkdirSync(join(data, 'repos'), { recursive: true });
  });

  const folders = (): string[] => readdirSync(join(data, 'repos')).sort();

  function projectWith(name: string, first?: string): string {
    const id = randomUUID();
    const loaded = repo(`loaded-${id}`, false);
    const source = repo(`named-${id}`, true);
    const before = first ? repo(`first-${id}`, false) : undefined;
    json(join(source, 'canopy.json'), {
      version: 1,
      repos: [
        ...(first && before
          ? [{ id: 'first', name: first, url: `file://${before}` }]
          : []),
        { id: 'app', name, url: `file://${loaded}` },
      ],
    });
    git(source, ['commit', '-qam', 'name']);
    return source;
  }

  const create = (
    request: RoutedWorkspaceCreateRequest,
  ): ReturnType<typeof createRoutedCliWorkspace> =>
    createRoutedCliWorkspace(request, {
      store: w5Store,
      idempotencyKey: randomUUID(),
      signal: new AbortController().signal,
      initializationProfile: 'cli',
    });

  it.each([
    ['.git', '.git'],
    ['.git in capital letters', '.GIT'],
    ['.git with a dot at its end', '.git.'],
    ['.git with a colon', '.git::$INDEX_ALLOCATION'],
    ['.git with a sign without width', '.g\u200cit'],
    ['.git with a sign that only changes a look', '.g\ufe0fit'],
    ['.git with a blank before a colon', '.git ::$INDEX_ALLOCATION'],
    ['a slash before .git', 'x/.git'],
    ['a slash after .git', '.git/x'],
    ['a backslash before .git', 'x\\.git'],
  ])('is refused when a project is imported: %s', async (_, name) => {
    const repoPath = projectWith(name);
    const before = folders();
    await expect(create({ kind: 'import', repoPath })).rejects.toThrow(
      /repository name/i,
    );
    expect(folders()).toEqual(before);
  });

  it('is refused when a project comes from an address, and only the project itself is loaded', async () => {
    const source = projectWith('.git', `site-${randomUUID()}`);
    const destinationDir = join(root, `from-address-${randomUUID()}`);
    const before = folders();
    await expect(
      create({ kind: 'remote', remoteUrl: `file://${source}`, destinationDir }),
    ).rejects.toThrow(/repository name/i);
    expect(existsSync(join(destinationDir, 'canopy.json'))).toBe(true);
    expect(folders()).toEqual(before);
  });

  it('is refused at the end of an address before anything is loaded', async () => {
    mkdirSync(join(root, 'address'));
    const source = repo('address/.git.git', true);
    const destinationDir = join(root, 'from-short-address');
    await expect(
      create({ kind: 'remote', remoteUrl: `file://${source}`, destinationDir }),
    ).rejects.toThrow(/repository name/i);
    expect(existsSync(destinationDir)).toBe(false);
  });

  it('is not a name that only begins with .git', async () => {
    const repoPath = projectWith('.github');
    expect(await create({ kind: 'import', repoPath })).toMatchObject({
      repos: [{ name: '.github' }],
    });
    expect(existsSync(join(data, 'repos', '.github', 'README'))).toBe(true);
  });

  it('gives an imported folder that is named "Standalone chat" an ID that no single chat uses', async () => {
    const repoPath = join(root, `folder-${randomUUID()}`, 'Standalone chat');
    mkdirSync(repoPath, { recursive: true });
    expect((await create({ kind: 'import', repoPath })).id).toBe(
      'standalone-chat-2',
    );
  });

  it('gives an imported folder an ID that is not the older ID of a moved project', async () => {
    const moved = { default: 'cowork-default', shop: 'shop-2' };
    const map = join(data, 'cowork-migration.json');
    json(map, { version: 1, idMap: moved });
    try {
      const givenIds: string[] = [];
      for (const name of ['default', 'shop']) {
        const repoPath = join(root, `folder-${randomUUID()}`, name);
        mkdirSync(repoPath, { recursive: true });
        givenIds.push((await create({ kind: 'import', repoPath })).id);
      }
      expect(
        Object.keys(moved).filter((older) => givenIds.includes(older)),
      ).toEqual([]);
    } finally {
      rmSync(map);
    }
  });
});
