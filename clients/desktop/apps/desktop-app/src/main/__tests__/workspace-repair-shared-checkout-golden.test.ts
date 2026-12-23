import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-8357: repair adds a recorded row's shared checkout where readers look.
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as WorktreeDiscovery from '../ipc/worktree-discovery';

// CAN-10303: the window events a repair sends, by channel and payload.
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
// CAN-9912: the reference repository owner is the daemon's; main's client
// sends nothing here.
jest.mock('../lib/workspace-reference-repo', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  ),
  requestRefresh: jest.fn(),
  startReferenceRepoStatusEvents: jest.fn(),
}));
// Repair starts provider discovery in the background; no assertion reads it.
jest.mock('../ipc/worktree-discovery', () => ({
  ...jest.requireActual<typeof WorktreeDiscovery>('../ipc/worktree-discovery'),
  triggerDiscovery: jest.fn(),
}));
// The two-workspace cases spawn about 20 git commands; under CI load they pass 5 s.
jest.setTimeout(30_000);

import { CanopyOperationError } from '@canopy/core-runtime';
import * as daemonConnection from '../canopy-runtime/electron-daemon-connection';
import * as daemonGitEnvironment from '../canopy-runtime/daemon-git-environment';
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
import { resolveMemberCheckoutPath } from '../lib/member-checkout-path';
import { getWorkspaceWorktreeRepoDir } from '../lib/paths';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { readEffectiveWorkspaceConfig } from '../lib/workspace-source';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../lib/workspace-registry';
import { validateWorktreeHealth } from '../lib/worktree-health';
import * as decisionPort from '../lib/worktree-record-decision-port';
import * as gitSetup from '../lib/worktree-git-setup';
import * as sourceControl from '../lib/workspace-source-control';
import { triggerDiscovery } from '../ipc/worktree-discovery';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';

// The grants every desktop IPC caller carries (desktop-ipc-caller.ts).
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
let root: string;
let data: string;
let runtime: ReturnType<typeof createDesktopRuntime>;
let saved: NodeJS.ProcessEnv;
let closeW5Store: (() => Promise<void>) | undefined;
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

/**
 * A row that create reserved and stopped at the source-root repair, before
 * any member checkout: two members share `shared`, recorded at `repos/a`
 * when `recorded`. `order` is the members' current order; `b` first means
 * they were reordered after create, so the owner is no longer the record's.
 * `name` is the row's checkout folder.
 */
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

/** The sync resolver's and the async resolver's answer for `repoId`. */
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
  closeW5Store = await installRoutedW5GoldenStore();
});
// Repair and add queue detached work (diff stats); drain it so each row starts clean.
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
  // Before CAN-8357, repair added each member at repos/<id>.
  git(shared, ['worktree', 'add', '-q', '-b', 'task', ownFolder]);
  // Its recorded folder is missing, so readers use the member's own, as on develop.
  expect(await validateWorktreeHealth('earlier-repair', UUID)).toBeNull();
  expect(await resolved('earlier-repair', 'b')).toEqual([ownFolder, ownFolder]);
  await repair('earlier-repair');
  // What a terminal waiting on the repair resolves, with no registry reload.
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

/** Settings now list only `ids`, all on the row's shared repository. */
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
  return handler({}, { workspaceId: ws, worktreeId: UUID, repoId });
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

  // Without a record b reads its own folder, so repos/a is unused, as on develop.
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
  // Suppression applies only to members the manifest declares.
  json(join(root, 'suppressed-owner-source', 'canopy.json'), {
    version: 1,
    repos: ['a', 'b'].map((id) => ({
      id,
      name: id,
      url: 'https://example.com/shared.git',
    })),
  });
  // A suppressed manifest member stays in settings' repos.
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

  // Members on distinct repositories each read their own folder, as on develop.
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
    // Named by its id, so the removal's path is this folder even unlisted.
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

  /**
   * A row whose create recorded member `m` from repository `a`: completed with
   * its checkout made, or retained at the source-root repair before it.
   */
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

  /** Settings now point member `m` at `repoPath`. */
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

  /** Record decisions report the row as another incarnation; others apply. */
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
    // Combine lists every indexed project; keep only the two this row uses.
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
    refuseRecordDecisions();
    await expect(combine({}, request)).rejects.toMatchObject(TYPED_NOT_FOUND);
    expect(readdirSync(members)).toEqual(['m']);
    expect(configuredRepos()).toEqual([seeded.a]);
    restores.pop()?.();
    await combine({}, request);
    expect(configuredRepos()).toContain(joined);
    const added = readdirSync(members).filter((name) => name !== 'm');
    expect(added).toHaveLength(1);
    expect(commonDir(join(members, added[0] ?? ''))).toBe(commonDir(joined));
  });
});

// CAN-10303 PR-1a: develop's repair, pinned through the real channel before
// its orchestration moves into core-runtime (and then onto the daemon). The
// branch modes, the root files, the retained creation's guard, what the
// handler answers, and the window-side effects it keeps after the answer.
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

  // CAN-10906: with origin unreachable, a branch absent here can't be told
  // apart from one only origin has, so the repair refuses rather than make
  // it new from HEAD. With origin reachable, a branch only origin has is
  // checked out; with no origin, the named branch is made (the row above).
  it("refuses to make an existing branch new when origin couldn't be checked", async () => {
    const shared = seed('existing-offline', ['a'], true);
    git(shared, ['remote', 'add', 'origin', join(data, 'missing-origin.git')]);
    await expect(
      repairWith('existing-offline', { existingBranch: 'feature' }),
    ).rejects.toThrow(
      'Couldn\'t check origin for branch "feature" in "a". Try again when origin is reachable.',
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
    // One member: with no record, members on one repository would each add
    // the branch at their own folder, which Git refuses.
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
    // Earlier Git preference reads can latch the daemon as unavailable.
    // Report the successful connection that the injected peer bypasses.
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
  /** A served daemon peer answering each send in turn, keeping its keys. */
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
    // Earlier Git preference reads can latch the daemon as unavailable.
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
      // A plain answer under a new key: the create completed in the lost call.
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
      // Nothing is pending any more, so a later repair announces nothing.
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
      // What the renderer decodes from the channel's real IPC rejection,
      // under stable policy. Its legacy text is what a paired controller's
      // bridge relays for a code outside the remote display set.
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
