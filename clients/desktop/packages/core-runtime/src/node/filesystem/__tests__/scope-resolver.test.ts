import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as paths from 'node:path';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import { readNativeRootIdentity } from '../catalog-revision';
import { listFilesystemScopeRoots } from '../scope-queries';
import type { WorkspaceFileRead } from '../../workspace/read-formats';
import * as autoDeleteFs from '../../work-entries/auto-delete-fs';
import {
  createFilesystemScopeResolver,
  type FilesystemScopeResolverOptions,
} from '../scope-resolver';

const TEAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const binding = (organizationId: string): Record<string, unknown> => ({
  type: 'organization',
  organizationId,
  projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  instanceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  bindingGeneration: 1,
});
const invalid = (operation = 'roots'): object => ({
  payload: {
    kind: 'failed_precondition',
    code: `worker.filesystem.${operation}.invalidState`,
    retry: { kind: 'never' },
  },
});
const missing = { payload: { code: 'worker.filesystem.roots.notFound' } };

let dataRoot: string;
let options: FilesystemScopeResolverOptions;
async function json(relative: string, document: unknown): Promise<void> {
  const target = paths.join(dataRoot, relative);
  await mkdir(paths.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(document));
}
// The worktree's ID is its UUID; `task` is its name and checkout directory.
const TASK_UUID = '7a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
async function workspace(id: string, owner?: unknown): Promise<void> {
  await json(`workspaces/${id}/workspace.json`, {
    version: 1,
    type: 'single-repo',
    repos: [],
    ...(owner !== undefined && { owner }),
  });
  await json(`workspaces/${id}/worktrees.json`, {
    version: 1,
    worktrees: [
      { id: 'task', uuid: TASK_UUID, branchName: 'topic', createdAt: 'now' },
    ],
  });
  await mkdir(paths.join(dataRoot, `workspaces/${id}/worktrees/task`), {
    recursive: true,
  });
}
beforeEach(async () => {
  dataRoot = await realpath(await mkdtemp(paths.join(tmpdir(), 'can4304-')));
  options = {
    canonicalDataRoot: dataRoot,
    authorityId: 'authority',
    targetId: 'in_process_worker',
    coworkManagedDirName: '.canopy',
    paths,
    rootIdentity: readNativeRootIdentity,
  };
  await json('workspaces/index.json', {
    version: 1,
    workspaces: ['personal', 'team-a', 'team-b', 'malformed'].map((id) => ({
      id,
      name: id,
      type: 'single-repo',
      color: '#fff',
    })),
  });
  await workspace('personal');
  await workspace('team-a', binding(TEAM_A.toUpperCase()));
  await workspace('team-b', binding(TEAM_B));
  await workspace('malformed', { type: 'organization', organizationId: 'x' });
});
afterEach(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});

it('resolves Personal and two organization owners per request from one data root', async () => {
  const resolve = await createFilesystemScopeResolver(options);
  const revisions = new Set<string | undefined>();
  for (const [workspaceId, organizationId] of [
    ['personal', undefined],
    ['team-a', TEAM_A],
    ['team-b', TEAM_B],
    ['team-a', TEAM_A],
  ] as const) {
    const scope = { workspaceId, worktreeId: TASK_UUID };
    const dependencies = await resolve(scope, 'roots');
    expect(dependencies.organizationId).toBe(organizationId);
    expect(dependencies).toMatchObject({
      dataRoot,
      authorityId: 'authority',
      targetId: 'in_process_worker',
    });
    const roots = await listFilesystemScopeRoots({ scope }, dependencies);
    expect(roots.roots).toEqual([
      { fileRootId: workspaceId, name: workspaceId, kind: 'git-repo' },
    ]);
    revisions.add(roots.catalogRevision);
  }
  expect(revisions.size).toBe(3);
});

it('ignores a request ownership claim that the persisted owner does not match', async () => {
  const resolve = await createFilesystemScopeResolver(options);
  for (const [workspaceId, organizationId] of [
    ['personal', TEAM_A],
    ['team-a', TEAM_B],
    ['team-b', TEAM_A],
    ['team-a', 'team-a'],
  ])
    await expect(
      resolve({ workspaceId, worktreeId: 'task', organizationId }, 'roots'),
    ).rejects.toMatchObject(invalid());
  await expect(
    resolve(
      { workspaceId: 'team-a', worktreeId: 'task', organizationId: TEAM_A },
      'roots',
    ),
  ).resolves.toMatchObject({ organizationId: TEAM_A });
});

it.each([
  null,
  {},
  { type: 'user' },
  { type: 'organization', organizationId: 'team-a' },
  { ...binding(TEAM_A), instanceId: undefined },
  { ...binding(TEAM_A), bindingGeneration: undefined },
])('fails a malformed owner %j with a typed invalid state', async (owner) => {
  await workspace('malformed', owner);
  const resolve = await createFilesystemScopeResolver(options);
  const scope = { workspaceId: 'malformed', worktreeId: 'task' };
  await expect(resolve(scope, 'roots')).rejects.toMatchObject(invalid());
  await expect(resolve(scope, 'directory')).rejects.toMatchObject(
    invalid('directory'),
  );
});

it.each<[string, CanopyWorkspaceScope]>([
  ['parent workspace', { workspaceId: '../outside' }],
  ['absolute workspace', { workspaceId: '/etc' }],
  ['nested workspace', { workspaceId: 'personal/../team-a' }],
  ['upper-case workspace', { workspaceId: 'Personal' }],
  ['leading-dash workspace', { workspaceId: '-x' }],
  ['missing workspace', {}],
  ['parent worktree', { workspaceId: 'personal', worktreeId: '..' }],
  ['drive worktree', { workspaceId: 'personal', worktreeId: 'C:task' }],
  ['foreign authority', { workspaceId: 'personal', authorityId: 'foreign' }],
  ['foreign target', { workspaceId: 'personal', targetId: 'foreign' }],
  ['slug organization', { workspaceId: 'personal', organizationId: 'team' }],
])('refuses a %s selector before any read', async (_label, scope) => {
  const reads: string[] = [];
  const resolve = await createFilesystemScopeResolver({
    ...options,
    readFile: async (absolutePath): Promise<WorkspaceFileRead> => {
      reads.push(absolutePath);
      return { state: 'present', raw: await readFile(absolutePath, 'utf8') };
    },
  });
  await expect(resolve(scope, 'roots')).rejects.toMatchObject(invalid());
  expect(reads).toEqual([]);
});

it.each(['missing', 'plan-explore-chat', 'code-review-chat'])(
  'reports an untracked or alias workspace %s as not found after reading only the index',
  async (workspaceId) => {
    const reads: string[] = [];
    const resolve = await createFilesystemScopeResolver({
      ...options,
      readFile: async (absolutePath): Promise<WorkspaceFileRead> => {
        reads.push(absolutePath);
        return { state: 'present', raw: await readFile(absolutePath, 'utf8') };
      },
    });
    await expect(
      resolve({ workspaceId, worktreeId: 'task' }, 'roots'),
    ).rejects.toMatchObject(missing);
    expect(reads).toEqual([paths.join(dataRoot, 'workspaces', 'index.json')]);
  },
);

it('fails a corrupt or missing ownership record closed', async () => {
  const resolve = await createFilesystemScopeResolver(options);
  const scope = { workspaceId: 'team-a', worktreeId: 'task' };
  await writeFile(
    paths.join(dataRoot, 'workspaces/team-a/workspace.json'),
    '{',
  );
  await expect(resolve(scope, 'roots')).rejects.toMatchObject(invalid());
  await rm(paths.join(dataRoot, 'workspaces/team-a/workspace.json'));
  await expect(resolve(scope, 'roots')).rejects.toMatchObject(missing);
  await writeFile(paths.join(dataRoot, 'workspaces/index.json'), '[');
  await expect(resolve(scope, 'roots')).rejects.toMatchObject(invalid());
});

it('fails the first snapshot when ownership changes after resolution', async () => {
  const resolve = await createFilesystemScopeResolver(options);
  const scope = { workspaceId: 'team-a', worktreeId: 'task' };
  const dependencies = await resolve(scope, 'roots');
  await workspace('team-a', binding(TEAM_B));
  await expect(
    listFilesystemScopeRoots({ scope }, dependencies),
  ).rejects.toMatchObject(invalid());
  await workspace('team-a');
  await expect(
    listFilesystemScopeRoots({ scope }, dependencies),
  ).rejects.toMatchObject(invalid());
});

it('refuses untrusted host inputs at creation', async () => {
  const linked = `${dataRoot}-link`;
  await symlink(dataRoot, linked);
  try {
    for (const canonicalDataRoot of [
      linked,
      `${dataRoot}/`,
      'relative',
      paths.join(dataRoot, 'missing'),
    ])
      await expect(
        createFilesystemScopeResolver({ ...options, canonicalDataRoot }),
      ).rejects.toThrow();
  } finally {
    await rm(linked);
  }
  for (const coworkManagedDirName of ['', 'canopy', '.Canopy', '../x', '.'])
    await expect(
      createFilesystemScopeResolver({ ...options, coworkManagedDirName }),
    ).rejects.toThrow('managed Cowork folder');
  for (const identity of [{ authorityId: ' ' }, { targetId: '' }])
    await expect(
      createFilesystemScopeResolver({ ...options, ...identity }),
    ).rejects.toThrow('authority and target');
});

it('enforces auto-delete confinement, held-fd dir-sync, UTC-Z, and 50k cap', async () => {
  const F = autoDeleteFs;
  const E = F.AUTO_DELETE_FS_ERROR_CODES;
  const ISO = '2026-12-19T01:00:00.000Z';
  const er = (c: string): NodeJS.ErrnoException =>
    Object.assign(new Error(c), { code: c });
  const ref = { payload: { code: E.callerRefused } };
  const root = paths.join(dataRoot, 'ad');
  await mkdir(root, { recursive: true });
  const base = { dataRoot: root, platform: process.platform };
  const fs = F.createAutoDeleteFs({ ...base, canonicalDataRoot: root });
  const bad = F.createAutoDeleteFs({ ...base, canonicalDataRoot: dataRoot });
  const arms = paths.join(root, 'ws', 'arms.json');
  expect(await fs.readConfinedUtf8(arms)).toBeNull();
  await fs.writeAtomically(arms, '{"v":1}\n');
  expect(await fs.readConfinedUtf8(arms)).toBe('{"v":1}\n');
  const secret = paths.join(dataRoot, 's.json');
  await writeFile(secret, 'no');
  await writeFile(paths.join(dataRoot, 'arms.json'), 'outside');
  const link = paths.join(root, 'ws', 'l.json');
  const dl = paths.join(root, 'ws', 'dl');
  await symlink(secret, link);
  await symlink(dataRoot, dl);
  expect(await fs.readConfinedUtf8(`${dl}/../arms.json`)).toBe('{"v":1}\n');
  await expect(fs.readConfinedUtf8(link)).rejects.toMatchObject(ref);
  await expect(fs.readConfinedUtf8(secret)).rejects.toMatchObject(ref);
  await expect(bad.readConfinedUtf8(arms)).rejects.toMatchObject(ref);
  const ok = F.isAutoDeleteUtcIsoTimestamp;
  const u = F.isUnsupportedDirectorySyncError;
  const z65 = `2026-12-19T01:00:00.${'1'.repeat(60)}Z`;
  const goodZ = ['0000-02-29T00:00:00Z', '2026-12-19T01:00Z', z65];
  const badZ = ['2026-02-29T00:00:00Z', '2026-12-19T01:00:00+01:00'];
  expect(goodZ.every((v) => ok(v)) && !badZ.some((v) => ok(v))).toBe(true);
  expect([u(er('ENOTSUP')), u(er('EIO'))]).toEqual([true, false]);
  expect(F.directorySyncOpenFlags('win32')).toBe('r+');
  const file = paths.join(dataRoot, 'archive-on-merge.json');
  const { dev, ino } = await lstat(dataRoot, { bigint: true });
  const [log, bL, eL, uL]: string[][] = [[], [], [], []];
  let fl: string | number | undefined;
  let [tries, disp] = [0, 0];
  type Opt = { s?: Error; c?: Error; i?: bigint };
  type DirH = autoDeleteFs.AutoDeleteDirectoryHandle;
  const step = (l: string[], k: string, e?: Error): Promise<void> => {
    l.push(k);
    return e ? Promise.reject(e) : Promise.resolve();
  };
  const mkD = (l: string[], o: Opt = {}): DirH => ({
    stat: () =>
      Promise.resolve({ isDirectory: () => true, dev, ino: o.i ?? ino }),
    sync: () => step(l, 's', o.s),
    close: () => step(l, 'c', o.c),
  });
  const mark = (): void => {
    disp += 1;
  };
  const win = F.createAutoDeleteFs({
    dataRoot,
    platform: 'win32',
    openDirectory: (_d, f) => {
      fl = f;
      log.push('o');
      return Promise.resolve(mkD(log));
    },
    renameFile: async (a, b) => {
      log.push(`r${++tries}`);
      if (tries === 1) throw er('EBUSY');
      await rename(a, b);
    },
    sleep: () => Promise.resolve(),
  });
  await win.writeAtomically(file, 'ok\n', { markDispatched: mark });
  expect([fl, disp, log]).toEqual(['r+', 2, ['o', 'r1', 'r2', 's', 'c']]);
  expect(await readFile(file, 'utf8')).toBe('ok\n');
  const wr = (l: string[], o?: Opt): Promise<void> =>
    F.createAutoDeleteFs({
      dataRoot,
      platform: 'linux',
      openDirectory: () => Promise.resolve(mkD(l, o)),
    }).writeAtomically(file, 'x');
  // A sync or close failure after rename() leaves durability unknown.
  const eio = {
    payload: { kind: 'unavailable', code: 'core.runtime.outcomeUnknown' },
    runtimeCause: { code: 'EIO' },
  };
  await expect(wr(bL, { i: ino + 1n })).rejects.toMatchObject(ref);
  await expect(wr(eL, { s: er('EIO') })).rejects.toMatchObject(eio);
  await expect(wr([], { c: er('EIO') })).rejects.toMatchObject(eio);
  await wr(uL, { s: er('EINVAL') });
  expect([bL, eL, uL]).toEqual([['c'], ['s', 'c'], ['s', 'c']]);
  const ac = new AbortController();
  ac.abort();
  const ab = { signal: ac.signal, markDispatched: mark };
  const can = { payload: { code: E.cancelledBeforeCommit } };
  await expect(win.writeAtomically(file, 'n', ab)).rejects.toMatchObject(can);
  expect(disp).toBe(2);
  const cap = F.AUTO_DELETE_MAX_HANDLED_MERGES;
  const full = Array.from({ length: cap }, (_, i) => `w/t-${i}/${ISO}/a`);
  const cur = { version: 1 as const, since: ISO, handled: full };
  const ex = `w/t-new/${ISO}/b`;
  const plan = F.planHandledMergeUpdate;
  const add = { current: cur, addKeys: [ex] };
  const lim = { payload: { code: E.handledMergeLimit } };
  const capErr = Promise.resolve().then(() => plan(add));
  await expect(capErr).rejects.toMatchObject(lim);
  expect(() => plan({ ...add, maxHandled: cap + 1 })).toThrow(/Bad limit/);
  const np = plan({ current: cur, addKeys: [full[0]] });
  const p = plan({ ...add, dropHandled: [full[0]] });
  const fb = plan({
    current: null,
    addKeys: [ex],
    fallbackSince: '2026-12-18T01:00:00+02:00',
    nowIso: ISO,
  });
  const h = p.records?.handled;
  expect([np.kind, np.records === cur]).toEqual(['noop', true]);
  expect([p.kind, p.records?.since, h?.length]).toEqual(['write', ISO, cap]);
  const got = [h?.includes(full[0]), h?.at(-1), fb.records?.since];
  expect(got).toEqual([false, ex, ISO]);
});
