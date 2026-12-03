import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-8357: repair adds a recorded row's shared checkout where readers look.
import { execFileSync } from 'node:child_process';
import {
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

jest.mock('../lib/window-send', () => ({ sendToWindow: (): number => 0 }));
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
jest.mock('../lib/workspace-reference-repo-poller', () => ({
  requestRefresh: jest.fn(),
  startPolling: jest.fn(),
  stopPolling: jest.fn(),
}));
// Repair starts provider discovery in the background; no assertion reads it.
jest.mock('../ipc/worktree-discovery', () => ({
  ...jest.requireActual<typeof WorktreeDiscovery>('../ipc/worktree-discovery'),
  triggerDiscovery: jest.fn(),
}));
// The two-workspace cases spawn about 20 git commands; under CI load they pass 5 s.
jest.setTimeout(30_000);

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
    resolveCaller: () => caller,
  });
  registerIndex();
  closeW5Store = await installRoutedW5GoldenStore();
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
