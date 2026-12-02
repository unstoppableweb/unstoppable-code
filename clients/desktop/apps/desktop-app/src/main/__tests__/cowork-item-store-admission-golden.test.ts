/**
 * CAN-4735 PR 4: Electron main's Cowork note and prompt writes pass the
 * storage ownership admission and install durably. While the Cowork folder
 * stays legacy every write goes ahead as before; with the owner set to the
 * daemon (a test-only override of the runtime ownership table) each write is
 * refused before the folder is read for it. A save syncs a sibling and
 * renames it over the item, then flushes the item folder; a folder under the
 * data root is made durable up to it, a user's own folder is not. Since a
 * replaced file no longer dates the item, its creation date is kept in a
 * hidden record beside its folder, so notes and prompts keep their format; a
 * delete drops the date, and losing the record never fails a write. A
 * failure after the item lands is an ordinary error, as for workspace items
 * (CAN-8029).
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as NoteItems from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { createHash } from 'node:crypto';
import {
  COWORK_FOLDER_MISSING_CODE,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return { ...actual, STORAGE_OWNERSHIP: [...actual.STORAGE_OWNERSHIP] };
});

/** The real file system, recording reads, syncs and folder flushes. */
const mockFs = {
  /** Every path read, stat'ed, listed or opened. */
  reads: [] as string[],
  /** Owner and group set on a handle, in order. */
  chowns: [] as Array<{ uid: number; gid: number }>,
  /** Runs once, just before a rename onto `path`. */
  beforeRenameTo: undefined as { path: string; run: () => void } | undefined,
  /** File creates, file syncs, renames and folder flushes, in order. */
  order: [] as Array<{
    op: 'create' | 'sync' | 'rename' | 'flush';
    path: string;
  }>,
  failFlushOf: undefined as string | undefined,
  /** A file sync in this folder fails. */
  failFileSyncIn: undefined as string | undefined,
  /** The next file sync in this folder fails, once. */
  failFileSyncOnceIn: undefined as string | undefined,
  /** A read of this path fails. */
  failReadOf: undefined as string | undefined,
  /** Runs once, just before a file is created exclusively in `folder`. */
  beforeCreateIn: undefined as
    | { folder: string; run: () => void | Promise<void> }
    | undefined,
  /** Told the key each time a keyed store lock is asked for. */
  onLockRequest: undefined as ((key: string) => void) | undefined,
  /** Each chown fails (EPERM), and the file keeps this group. */
  failChownWithGid: undefined as number | undefined,
};

const mockInjected = (code: string): Promise<never> =>
  Promise.reject(Object.assign(new Error(`${code}: injected`), { code }));

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    readFile: (
      ...args: Parameters<typeof actual.readFile>
    ): ReturnType<typeof actual.readFile> => {
      if (typeof args[0] === 'string') mockFs.reads.push(args[0]);
      return args[0] === mockFs.failReadOf
        ? mockInjected('EIO')
        : actual.readFile(...args);
    },
    stat: (
      ...args: Parameters<typeof actual.stat>
    ): ReturnType<typeof actual.stat> => {
      if (typeof args[0] === 'string') mockFs.reads.push(args[0]);
      return actual.stat(...args);
    },
    lstat: (
      ...args: Parameters<typeof actual.lstat>
    ): ReturnType<typeof actual.lstat> => {
      if (typeof args[0] === 'string') mockFs.reads.push(args[0]);
      return actual.lstat(...args);
    },
    readdir: (
      ...args: Parameters<typeof actual.readdir>
    ): ReturnType<typeof actual.readdir> => {
      if (typeof args[0] === 'string') mockFs.reads.push(args[0]);
      return actual.readdir(...args);
    },
    rename: async (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> => {
      const before = mockFs.beforeRenameTo;
      if (before?.path === args[1]) {
        mockFs.beforeRenameTo = undefined;
        before.run();
      }
      await actual.rename(...args);
      if (typeof args[1] === 'string')
        mockFs.order.push({ op: 'rename', path: args[1] });
    },
    open: async (
      ...args: Parameters<typeof actual.open>
    ): ReturnType<typeof actual.open> => {
      const [target, flags] = args;
      if (typeof target !== 'string') return actual.open(...args);
      mockFs.reads.push(target);
      if (target === mockFs.failReadOf) return mockInjected('EIO');
      const folder =
        (flags === 'r' || flags === 'r+') && statSync(target).isDirectory();
      const beforeCreate = mockFs.beforeCreateIn;
      if (flags === 'wx' && beforeCreate?.folder === dirname(target)) {
        mockFs.beforeCreateIn = undefined;
        await beforeCreate.run();
      }
      if (flags === 'wx') mockFs.order.push({ op: 'create', path: target });
      const handle = await actual.open(...args);
      const chown = handle.chown.bind(handle);
      handle.chown = (uid: number, gid: number): Promise<void> => {
        mockFs.chowns.push({ uid, gid });
        return mockFs.failChownWithGid === undefined
          ? chown(uid, gid)
          : mockInjected('EPERM');
      };
      const handleStat = handle.stat.bind(handle);
      handle.stat = (async (): Promise<Stats> => {
        const stats = await handleStat();
        if (mockFs.failChownWithGid !== undefined)
          stats.gid = mockFs.failChownWithGid;
        return stats;
      }) as typeof handle.stat;
      const sync = handle.sync.bind(handle);
      handle.sync = (): Promise<void> => {
        if (folder && mockFs.failFlushOf === target) return mockInjected('EIO');
        if (!folder && mockFs.failFileSyncIn === dirname(target))
          return mockInjected('EIO');
        if (!folder && mockFs.failFileSyncOnceIn === dirname(target)) {
          mockFs.failFileSyncOnceIn = undefined;
          return mockInjected('EIO');
        }
        mockFs.order.push({ op: folder ? 'flush' : 'sync', path: target });
        return sync();
      };
      return handle;
    },
  };
});

jest.mock('@canopy/core-runtime/node/workspace/workspace-note-items', () => {
  const actual = jest.requireActual<typeof NoteItems>(
    '@canopy/core-runtime/node/workspace/workspace-note-items',
  );
  return {
    ...actual,
    createWorkspaceItemStoreLocks: (): ReturnType<
      typeof actual.createWorkspaceItemStoreLocks
    > => {
      const locks = actual.createWorkspaceItemStoreLocks();
      return <Result>(
        key: string,
        operation: () => Promise<Result>,
      ): Promise<Result> => {
        mockFs.onLockRequest?.(key);
        return locks(key, operation);
      };
    },
  };
});

jest.mock('../shared-containers/publish/scheduler', () => ({
  getSharedContainerPublishScheduler: (): {
    scheduleWorkspace: () => Promise<void>;
  } => ({
    scheduleWorkspace: (): Promise<void> => Promise.resolve(),
  }),
}));

import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import {
  readSharedContainerFileScope,
  writeSharedContainerFileScope,
} from '../shared-containers/file-scope-store';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  deleteTextItemForIpc,
  listTextItemsForIpc,
  saveTextItemForIpc,
} from '../canopy-runtime/workspace-item-notes-dispatch';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
} from '../lib/workspace-registry';
import { getCoworkWorkspaceRootDir, getWorkspacesRootDir } from '../lib/paths';
import { copyForkWorkspaceItems } from '../shared-containers/fork/cowork';
import type { SharedContainerReplicaStore } from '../shared-containers/replica/store';
import type { SharedContainerRevisionLayout } from '@canopy/protocol/shared-containers';

jest.setTimeout(30_000);

type Kind = 'note' | 'prompt';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};
const reader: CanopyCallerDescriptor = {
  ...caller,
  grants: ['core.workspace.read'],
};
const writer: CanopyCallerDescriptor = {
  ...caller,
  grants: ['core.workspace.write'],
};

let dir: string;
let dataDir: string;
let originalDataDir: string | undefined;
let runtime: DesktopCanopyDispatcher;
/** Every Cowork workspace of the run: a managed home (null) or its own folder. */
const roots = new Map<string, string | null>();

function setDaemonOwned(daemonOwned: boolean): void {
  const compiled = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  ).STORAGE_OWNERSHIP;
  const rows = jest.requireMock<{
    STORAGE_OWNERSHIP: CoreStorage.StorageOwnershipRow[];
  }>('@canopy/core-runtime/storage').STORAGE_OWNERSHIP;
  compiled.forEach((row, index) => {
    rows[index] =
      daemonOwned && row.id === 'cowork_managed_dir'
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row;
  });
}

/** A Cowork workspace with a managed home, or one in a folder of the user's. */
function cowork(workspaceId: string, external: boolean): string {
  let root: string | null = null;
  if (external) {
    root = join(dir, 'user-folders', workspaceId);
    mkdirSync(root, { recursive: true });
  }
  roots.set(workspaceId, root);
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map([...roots.keys()].map((id) => [id, 'cowork' as const])),
    roots,
    { completeIndex: true },
  );
  return workspaceId;
}

function itemsDir(kind: Kind, workspaceId: string): string {
  return getCoworkManagedSubdir(
    getCoworkWorkspaceRootDir(workspaceId),
    kind === 'note' ? 'notes' : 'prompts',
  );
}

/** The hidden creation-date record beside a kind's folder. */
function datesFile(kind: Kind, workspaceId: string): string {
  return join(
    dirname(itemsDir(kind, workspaceId)),
    kind === 'note' ? '.notes-dates.json' : '.prompts-dates.json',
  );
}

/** A worktree file scope that excludes `ids` of `kind`. */
function excluding(
  kind: Kind,
  ids: string[],
): Parameters<typeof writeSharedContainerFileScope>[2] {
  return {
    includedPaths: [],
    includedNoteIds: [],
    includedPromptIds: [],
    excludedNoteIds: kind === 'note' ? ids : [],
    excludedPromptIds: kind === 'prompt' ? ids : [],
  };
}

function excludedIds(
  kind: Kind,
  scope: Awaited<ReturnType<typeof readSharedContainerFileScope>>,
): string[] {
  return (
    (kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds) ?? []
  );
}

/** The IDs the hidden date record holds, none when it is absent. */
function recordedIds(kind: Kind, workspaceId: string): string[] {
  const record = datesFile(kind, workspaceId);
  if (!existsSync(record)) return [];
  const parsed = JSON.parse(readFileSync(record, 'utf8')) as {
    items: Record<string, unknown>;
  };
  return Object.keys(parsed.items);
}

async function save(
  kind: Kind,
  workspaceId: string,
  title: string,
  itemId?: string,
  content = `${title} body`,
): Promise<{ id: string; path: string; createdAt: string }> {
  // An edit keeps its title: a new one renames the item's file.
  const saved = await saveTextItemForIpc(runtime, caller, kind, {
    projectId: workspaceId,
    ...(itemId !== undefined ? { itemId } : {}),
    title,
    content,
  });
  return {
    id: saved.id,
    path: saved.absolutePath,
    createdAt: saved.createdAt,
  };
}

async function listedCreatedAt(
  kind: Kind,
  workspaceId: string,
  id: string,
): Promise<string | undefined> {
  const listed = await listTextItemsForIpc(runtime, caller, kind, workspaceId);
  return listed.find((item) => item.id === id)?.createdAt;
}

async function rejection(write: Promise<unknown>): Promise<unknown> {
  return write.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function refusal(error: unknown): unknown {
  return error instanceof CanopyOperationError ? error.runtimeCause : error;
}

/**
 * Forks one item into a Cowork workspace's folder, the way a shared
 * container's fork imports it, with the fork's rollback actions collected.
 */
async function forkItem(
  kind: Kind,
  workspaceId: string,
): Promise<{ error: unknown; rollback: () => Promise<void> }> {
  const forked = [{ itemId: 'forked-item', title: 'Forked item' }];
  const store = {
    resolvePathBelowForRead: (root: string, ...segments: string[]): string =>
      join(root, ...segments),
    readBoundedFileForRead: (): Promise<Buffer> =>
      Promise.resolve(Buffer.from('Forked body')),
  } as unknown as SharedContainerReplicaStore;
  const layout = {
    notes: kind === 'note' ? forked : [],
    prompts: kind === 'prompt' ? forked : [],
  } as unknown as SharedContainerRevisionLayout;
  const deferred: Array<() => Promise<unknown>> = [];
  const error = await rejection(
    copyForkWorkspaceItems({
      store,
      revisionRoot: join(dir, 'fork-revision'),
      layout,
      workspaceId,
      sourceContainerId: 'container-1',
      sourceRevisionId: 'revision-1',
      rollback: {
        defer: (action): void => {
          deferred.push(action);
        },
      },
    }),
  );
  return {
    error,
    rollback: async (): Promise<void> => {
      for (const action of deferred.reverse()) await action();
    },
  };
}

/** The ID `forkItem` imports its item under (fork/cowork.ts's scheme). */
function forkedItemId(kind: Kind): string {
  const suffix = createHash('sha256')
    .update(
      `${kind === 'note' ? 'notes' : 'prompts'}\0container-1\0revision-1\0forked-item`,
    )
    .digest('hex')
    .slice(0, 12);
  return `forked-item-${suffix}`;
}

/** The last item file read in `folder`: a fork's target, checked absent. */
function lastItemRead(folder: string): string {
  const path = [...mockFs.reads]
    .reverse()
    .find((read) => dirname(read) === folder && read.endsWith('.md'));
  if (path === undefined) throw new Error('Expected an item read');
  return path;
}

/** The failure injected into the file system, not some other one. */
function expectInjected(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  expect(Reflect.get(Object(error), 'code')).toBe('EIO');
  expect(String(error)).toContain('EIO: injected');
}

const strays = (folder: string): string[] =>
  readdirSync(folder).filter((name) => name.endsWith('.write-tmp'));

const later = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 25));

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-item-admission-')));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
});

afterEach(() => {
  setDaemonOwned(false);
  mockFs.failFlushOf = undefined;
  mockFs.failFileSyncIn = undefined;
  mockFs.failReadOf = undefined;
  mockFs.beforeRenameTo = undefined;
  mockFs.failChownWithGid = undefined;
  mockFs.beforeCreateIn = undefined;
  mockFs.failFileSyncOnceIn = undefined;
  mockFs.onLockRequest = undefined;
});

afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe.each(['note', 'prompt'] as const)('Cowork %s writes', (kind) => {
  it('refuses saves, upserts and deletes once the daemon owns the Cowork folder, without reading it, and admits them while it is legacy', async () => {
    const workspaceId = cowork(`${kind}-refused`, false);
    const item = await save(kind, workspaceId, 'Kept item');
    const folder = dirname(item.path);
    const before = readFileSync(item.path, 'utf8');
    const current = await runtime.query(
      'core.workspace.item.get',
      { itemId: `${kind}:${workspaceId}:${item.id}` },
      { caller: reader },
    );
    if (!current) throw new Error('Expected a stored item');
    setDaemonOwned(true);
    mockFs.reads.length = 0;

    const writes = [
      save(kind, workspaceId, 'Refused new item'),
      save(kind, workspaceId, 'Refused edit', item.id),
      runtime.instruction(
        'core.workspace.item.upsert',
        {
          itemId: current.itemId,
          workspaceId,
          worktreeId: null,
          kind,
          title: 'Refused upsert',
          content: 'body',
          artifactId: null,
          expectedRevision: current.revision,
          originWorktreeId: null,
        },
        { caller: writer, metadata: { idempotencyKey: `${kind}-upsert` } },
      ),
      runtime.instruction(
        'core.workspace.item.delete',
        { itemId: current.itemId, expectedRevision: current.revision },
        { caller: writer, metadata: { idempotencyKey: `${kind}-delete` } },
      ),
      deleteTextItemForIpc(runtime, caller, kind, workspaceId, item.id),
    ];
    for (const write of writes) {
      const error = refusal(await rejection(write));
      expect(error).toBeInstanceOf(StorageWriteRefusedError);
      expect(error).toMatchObject({
        namespaceId: 'cowork_managed_dir',
        writer: 'electron_main',
        reason: 'daemon_owned',
      });
    }
    // Nothing in the folder, the folder itself or the date record beside it
    // is read, stat'ed, listed or opened.
    const record = datesFile(kind, workspaceId);
    expect(
      mockFs.reads.filter(
        (read) =>
          read === folder || dirname(read) === folder || read === record,
      ),
    ).toEqual([]);
    expect(readFileSync(item.path, 'utf8')).toBe(before);
    expect(readdirSync(folder).filter((name) => name.endsWith('.md'))).toEqual([
      `${item.id}.md`,
    ]);

    setDaemonOwned(false);
    await save(kind, workspaceId, 'Kept item', item.id, 'Admitted edit body');
    expect(readFileSync(item.path, 'utf8')).toContain('Admitted edit body');
  });

  it('syncs a sibling and renames it over the item, then flushes the folder chain up to the data root', async () => {
    const workspaceId = cowork(`${kind}-durable`, false);
    mockFs.order.length = 0;
    const item = await save(kind, workspaceId, 'Durable item');
    const folder = dirname(item.path);
    const temp = mockFs.order.find(
      ({ op, path }) => op === 'create' && dirname(path) === folder,
    )?.path;
    expect(temp).toBeDefined();
    const at = (op: string, path: string | undefined): number => {
      const index = mockFs.order.findIndex(
        (step) => step.op === op && step.path === path,
      );
      // A missing step must fail here, not pass an ordering check as -1.
      expect({ op, path, index }).not.toEqual({ op, path, index: -1 });
      return index;
    };
    expect(at('sync', temp)).toBeLessThan(at('rename', item.path));
    const lastFlush = mockFs.order.reduce(
      (last, { op, path }, index) =>
        op === 'flush' && path === folder ? index : last,
      -1,
    );
    expect(lastFlush).toBeGreaterThan(-1);
    expect(at('rename', item.path)).toBeLessThan(lastFlush);
    // The new folder's entry, and each new folder above it up to the
    // workspace's own folder, is durable before the item lands in it.
    const workspaceFolder = join(dataDir, 'workspaces', workspaceId);
    for (
      let parent = dirname(folder);
      parent.startsWith(workspaceFolder);
      parent = dirname(parent)
    )
      expect(at('flush', parent)).toBeLessThan(at('rename', item.path));
    expect(strays(folder)).toEqual([]);
  });

  it("in a user's own folder flushes only the item folder, gives a new item a plain write's mode, and keeps a replaced item's", async () => {
    const workspaceId = cowork(`${kind}-external`, true);
    const root = roots.get(workspaceId) ?? '';
    mockFs.order.length = 0;
    const item = await save(kind, workspaceId, 'External item');
    const folder = dirname(item.path);
    expect(folder.startsWith(root)).toBe(true);
    const flushed = mockFs.order
      .filter(({ op }) => op === 'flush')
      .map(({ path }) => path);
    expect(flushed).toContain(folder);
    // Only the item folder and the record's folder beside it are flushed:
    // nothing else in the user's folder, nor the folders that hold it.
    expect(
      flushed.filter(
        (path) =>
          root.startsWith(path) ||
          (path.startsWith(root) &&
            path !== folder &&
            path !== dirname(folder)),
      ),
    ).toEqual([]);
    expect(mockFs.order.some(({ op }) => op === 'rename')).toBe(true);
    const control = join(folder, 'control.txt');
    writeFileSync(control, 'plain');
    expect(statSync(item.path).mode & 0o777).toBe(
      statSync(control).mode & 0o777,
    );
    rmSync(control);
    // A replaced item keeps the mode it had.
    chmodSync(item.path, 0o640);
    await save(kind, workspaceId, 'External item', item.id);
    expect(statSync(item.path).mode & 0o777).toBe(0o640);
    expect(strays(folder)).toEqual([]);
  });

  it('keeps the creation date across an edit and a rename', async () => {
    const workspaceId = cowork(`${kind}-dated`, false);
    const item = await save(kind, workspaceId, 'Dated item');
    const created = await listedCreatedAt(kind, workspaceId, item.id);
    expect(created).toBeDefined();
    await later();
    await save(kind, workspaceId, 'Dated item', item.id);
    expect(await listedCreatedAt(kind, workspaceId, item.id)).toBe(created);
    await later();
    const renamed = await save(
      kind,
      workspaceId,
      'Renamed dated item',
      item.id,
    );
    expect(renamed.id).not.toBe(item.id);
    expect(renamed.createdAt).toBe(created);
    expect(await listedCreatedAt(kind, workspaceId, renamed.id)).toBe(created);
    expect(existsSync(item.path)).toBe(false);
  });

  it('fails a save whose sibling cannot be synced, with the item unchanged and no sibling left', async () => {
    const workspaceId = cowork(`${kind}-sync-fails`, false);
    const item = await save(kind, workspaceId, 'Synced item');
    const before = readFileSync(item.path, 'utf8');
    mockFs.failFileSyncIn = dirname(item.path);
    expect(
      await rejection(
        save(kind, workspaceId, 'Synced item', item.id, 'Lost edit body'),
      ),
    ).toBeDefined();
    expect(readFileSync(item.path, 'utf8')).toBe(before);
    expect(strays(dirname(item.path))).toEqual([]);
  });

  it('fails a save whose folder flush fails after the item lands as an ordinary error, with the item in place', async () => {
    const workspaceId = cowork(`${kind}-flush-fails`, false);
    const item = await save(kind, workspaceId, 'Flushed item');
    mockFs.failFlushOf = dirname(item.path);
    expect(
      await rejection(
        save(kind, workspaceId, 'Flushed item', item.id, 'Landed edit body'),
      ),
    ).toBeDefined();
    expect(readFileSync(item.path, 'utf8')).toContain('Landed edit body');
  });

  it("keeps the surviving item's original date when a rename fails to install, and takes the new ID back out", async () => {
    const workspaceId = cowork(`${kind}-rename-fails`, false);
    const item = await save(kind, workspaceId, 'Surviving item');
    const created = await listedCreatedAt(kind, workspaceId, item.id);
    await later();
    await save(kind, workspaceId, 'Surviving item', item.id, 'Edited body');
    await writeSharedContainerFileScope(
      workspaceId,
      'wt-1',
      excluding(kind, [item.id]),
    );
    await later();
    // A name past the file system's limit fails at the install.
    expect(
      await rejection(save(kind, workspaceId, 'x'.repeat(300), item.id)),
    ).toBeDefined();
    expect(readFileSync(item.path, 'utf8')).toContain('Edited body');
    expect(await listedCreatedAt(kind, workspaceId, item.id)).toBe(created);
    expect(recordedIds(kind, workspaceId)).toEqual([item.id]);
    expect(
      excludedIds(
        kind,
        await readSharedContainerFileScope(workspaceId, 'wt-1'),
      ),
    ).toEqual([item.id]);
  });

  it("takes a failed rename's new ID out of only the lists it added it to", async () => {
    const workspaceId = cowork(`${kind}-precise-undo`, false);
    const item = await save(kind, workspaceId, 'Precise item');
    // wt-1 already lists the name the rename takes; wt-2 doesn't.
    await writeSharedContainerFileScope(
      workspaceId,
      'wt-1',
      excluding(kind, [item.id, 'staletarget']),
    );
    await writeSharedContainerFileScope(
      workspaceId,
      'wt-2',
      excluding(kind, [item.id]),
    );
    mockFs.failFileSyncIn = dirname(item.path);
    expect(
      await rejection(save(kind, workspaceId, 'staletarget', item.id)),
    ).toBeDefined();
    mockFs.failFileSyncIn = undefined;
    expect(
      excludedIds(
        kind,
        await readSharedContainerFileScope(workspaceId, 'wt-1'),
      ),
    ).toEqual([item.id, 'staletarget']);
    expect(
      excludedIds(
        kind,
        await readSharedContainerFileScope(workspaceId, 'wt-2'),
      ),
    ).toEqual([item.id]);
  });

  it('refuses to edit a read-only item, as a plain write would, and leaves it unchanged', async () => {
    const workspaceId = cowork(`${kind}-read-only`, false);
    const item = await save(kind, workspaceId, 'Read-only item');
    chmodSync(item.path, 0o444);
    try {
      expect(
        await rejection(
          save(kind, workspaceId, 'Read-only item', item.id, 'Overwritten'),
        ),
      ).toBeDefined();
      expect(readFileSync(item.path, 'utf8')).toContain('Read-only item body');
      expect(existsSync(datesFile(kind, workspaceId))).toBe(false);
    } finally {
      chmodSync(item.path, 0o644);
    }
  });

  it('keeps a renamed item excluded from sharing under its new ID when the rename fails after the install', async () => {
    const workspaceId = cowork(`${kind}-excluded-rename`, false);
    const item = await save(kind, workspaceId, 'Excluded item');
    await writeSharedContainerFileScope(workspaceId, 'wt-1', {
      includedPaths: [],
      includedNoteIds: [],
      includedPromptIds: [],
      excludedNoteIds: kind === 'note' ? [item.id] : [],
      excludedPromptIds: kind === 'prompt' ? [item.id] : [],
    });
    const folder = dirname(item.path);
    mockFs.failFlushOf = folder;
    expect(
      await rejection(save(kind, workspaceId, 'Renamed excluded', item.id)),
    ).toBeDefined();
    mockFs.failFlushOf = undefined;
    const renamed = readdirSync(folder).filter(
      (name) => name.endsWith('.md') && name !== `${item.id}.md`,
    );
    expect(renamed).toHaveLength(1);
    const scope = await readSharedContainerFileScope(workspaceId, 'wt-1');
    expect(
      (kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds) ?? [],
    ).toContain(renamed[0]?.slice(0, -3));
  });

  it("takes a renamed item's new ID back out of sharing and the date record when the rename fails before its file lands", async () => {
    const workspaceId = cowork(`${kind}-unlanded-rename`, false);
    const item = await save(kind, workspaceId, 'Unlanded item');
    await writeSharedContainerFileScope(workspaceId, 'wt-1', {
      includedPaths: [],
      includedNoteIds: [],
      includedPromptIds: [],
      excludedNoteIds: kind === 'note' ? [item.id] : [],
      excludedPromptIds: kind === 'prompt' ? [item.id] : [],
    });
    const before = await readSharedContainerFileScope(workspaceId, 'wt-1');
    const folder = dirname(item.path);
    mockFs.failFileSyncIn = folder;
    expect(
      await rejection(save(kind, workspaceId, 'Unlanded rename', item.id)),
    ).toBeDefined();
    mockFs.failFileSyncIn = undefined;
    expect(readdirSync(folder)).toEqual([`${item.id}.md`]);
    expect(await readSharedContainerFileScope(workspaceId, 'wt-1')).toEqual(
      before,
    );
    expect(
      recordedIds(kind, workspaceId).filter((id) => id !== item.id),
    ).toEqual([]);
  });

  it("removes a fork's imported item when its save fails after the file lands", async () => {
    const workspaceId = cowork(`${kind}-fork-flush`, false);
    // The folder is made durable once per process, by this first save.
    const local = await save(kind, workspaceId, 'Local item');
    const folder = dirname(local.path);
    mockFs.failFlushOf = folder;
    const fork = await forkItem(kind, workspaceId);
    mockFs.failFlushOf = undefined;
    expectInjected(fork.error);
    expect(readFileSync(lastItemRead(folder), 'utf8')).toContain('Forked body');
    await fork.rollback();
    expect(readdirSync(folder)).toEqual([`${local.id}.md`]);
  });

  it("never removes another writer's file at a fork's target when the fork's save fails before its file lands", async () => {
    const workspaceId = cowork(`${kind}-fork-other-writer`, false);
    const local = await save(kind, workspaceId, 'Local item');
    const folder = dirname(local.path);
    let other = '';
    // Another writer takes the name after the fork found it free.
    mockFs.beforeCreateIn = {
      folder,
      run: (): void => {
        other = lastItemRead(folder);
        writeFileSync(other, 'Another writer');
      },
    };
    mockFs.failFileSyncIn = folder;
    const fork = await forkItem(kind, workspaceId);
    mockFs.failFileSyncIn = undefined;
    expectInjected(fork.error);
    expect(readFileSync(other, 'utf8')).toBe('Another writer');
    await fork.rollback();
    expect(readFileSync(other, 'utf8')).toBe('Another writer');
  });

  it("never removes a file another writer put over a fork's landed item before the rollback", async () => {
    const workspaceId = cowork(`${kind}-fork-replaced`, false);
    const local = await save(kind, workspaceId, 'Local item');
    const folder = dirname(local.path);
    mockFs.failFlushOf = folder;
    const fork = await forkItem(kind, workspaceId);
    mockFs.failFlushOf = undefined;
    expectInjected(fork.error);
    const target = lastItemRead(folder);
    expect(readFileSync(target, 'utf8')).toContain('Forked body');
    const replacement = join(dir, `${kind}-fork-replacement.md`);
    writeFileSync(replacement, 'Another writer');
    renameSync(replacement, target);
    await fork.rollback();
    expect(readFileSync(target, 'utf8')).toBe('Another writer');
  });

  it("never removes a fork's landed item that another writer edited in place before the rollback", async () => {
    const workspaceId = cowork(`${kind}-fork-edited`, false);
    const local = await save(kind, workspaceId, 'Local item');
    const folder = dirname(local.path);
    mockFs.failFlushOf = folder;
    const fork = await forkItem(kind, workspaceId);
    mockFs.failFlushOf = undefined;
    expectInjected(fork.error);
    const target = lastItemRead(folder);
    expect(readFileSync(target, 'utf8')).toContain('Forked body');
    const inode = statSync(target).ino;
    await later();
    // Same file, new content: an in-place write keeps the inode.
    writeFileSync(target, 'Edited in place');
    expect(statSync(target).ino).toBe(inode);
    await fork.rollback();
    expect(readFileSync(target, 'utf8')).toBe('Edited in place');
  });

  it('keeps a renamed item excluded when its old file is gone and the rename lands but its flush fails', async () => {
    const workspaceId = cowork(`${kind}-rename-old-gone`, false);
    const item = await save(kind, workspaceId, 'Gone item');
    await writeSharedContainerFileScope(
      workspaceId,
      'wt-1',
      excluding(kind, [item.id]),
    );
    const folder = dirname(item.path);
    // Removed outside the store, as an agent or the Files browser would.
    rmSync(item.path);
    mockFs.failFlushOf = folder;
    expect(
      await rejection(save(kind, workspaceId, 'gonerenamed', item.id)),
    ).toBeDefined();
    mockFs.failFlushOf = undefined;
    expect(existsSync(join(folder, 'gonerenamed.md'))).toBe(true);
    expect(
      excludedIds(
        kind,
        await readSharedContainerFileScope(workspaceId, 'wt-1'),
      ),
    ).toContain('gonerenamed');
  });

  it('refuses a rename of an item whose file is gone before anything lands when its selection is full', async () => {
    const workspaceId = cowork(`${kind}-rename-gone-full`, false);
    const item = await save(kind, workspaceId, 'Full item');
    // The old ID's list is at the 1,000-ID cap, so the new ID can't join it.
    const fillers = Array.from(
      { length: 999 },
      (_, index) => `filler-${index}`,
    );
    await writeSharedContainerFileScope(
      workspaceId,
      'wt-1',
      excluding(kind, [item.id, ...fillers]),
    );
    const folder = dirname(item.path);
    rmSync(item.path);
    mockFs.failFlushOf = folder;
    expect(
      await rejection(save(kind, workspaceId, 'fullrenamed', item.id)),
    ).toBeDefined();
    mockFs.failFlushOf = undefined;
    expect(existsSync(join(folder, 'fullrenamed.md'))).toBe(false);
    expect(
      excludedIds(
        kind,
        await readSharedContainerFileScope(workspaceId, 'wt-1'),
      ),
    ).toContain(item.id);
  });

  it("keeps another save's creation date when a fork writes the date record at the same time", async () => {
    const workspaceId = cowork(`${kind}-fork-record-race`, false);
    const dated = await save(kind, workspaceId, 'Dated item');
    await save(kind, workspaceId, 'Dated item', dated.id, 'Edited');
    const other = await save(kind, workspaceId, 'Other item');
    const record = datesFile(kind, workspaceId);
    // A stale date for the fork's name, so the fork rewrites the record.
    const stale = JSON.parse(readFileSync(record, 'utf8')) as {
      items: Record<string, unknown>;
    };
    stale.items[forkedItemId(kind)] = { createdAt: '2020-01-01T00:00:00.000Z' };
    writeFileSync(record, JSON.stringify(stale));
    let edit: Promise<unknown> = Promise.resolve();
    // As the fork installs its record, another item's edit starts. The fork
    // goes on once that edit has finished or is waiting for the record.
    mockFs.beforeCreateIn = {
      folder: dirname(record),
      run: async (): Promise<void> => {
        const waiting = new Promise<void>((resolve) => {
          mockFs.onLockRequest = (key): void => {
            if (key === record) resolve();
          };
        });
        edit = save(kind, workspaceId, 'Other item', other.id, 'Edited');
        await Promise.race([
          edit.then(
            () => undefined,
            () => undefined,
          ),
          waiting,
        ]);
        mockFs.onLockRequest = undefined;
      },
    };
    const fork = await forkItem(kind, workspaceId);
    expect(fork.error).toBeUndefined();
    await edit;
    expect(recordedIds(kind, workspaceId)).toEqual(
      expect.arrayContaining([dated.id, other.id]),
    );
  });

  it("drops a replaced item's group access when its group can't be kept", async () => {
    const workspaceId = cowork(`${kind}-group-lost`, false);
    const item = await save(kind, workspaceId, 'Group lost item');
    chmodSync(item.path, 0o640);
    // The new file got another group, and the user may not set the item's.
    mockFs.failChownWithGid = statSync(item.path).gid + 1;
    await save(kind, workspaceId, 'Group lost item', item.id, 'Edited body');
    mockFs.failChownWithGid = undefined;
    expect(readFileSync(item.path, 'utf8')).toContain('Edited body');
    expect(statSync(item.path).mode & 0o777).toBe(0o600);
  });

  it("keeps a replaced item's owner and group", async () => {
    const workspaceId = cowork(`${kind}-group`, false);
    const item = await save(kind, workspaceId, 'Grouped item');
    const original = statSync(item.path);
    // A supplementary group the user may give the file, when there is one.
    const other = process.getgroups?.().find((group) => group !== original.gid);
    if (other !== undefined) chownSync(item.path, original.uid, other);
    const gid = other ?? original.gid;
    mockFs.chowns.length = 0;
    await save(kind, workspaceId, 'Grouped item', item.id, 'Regrouped body');
    expect(mockFs.chowns).toContainEqual({ uid: original.uid, gid });
    expect(statSync(item.path).gid).toBe(gid);
  });

  it('creates the date record private to the user', async () => {
    const workspaceId = cowork(`${kind}-private-record`, false);
    const item = await save(kind, workspaceId, 'Private item');
    chmodSync(dirname(item.path), 0o755);
    await save(kind, workspaceId, 'Private item', item.id, 'Edited body');
    expect(statSync(datesFile(kind, workspaceId)).mode & 0o777).toBe(0o600);
  });

  it("reports a user's folder that disappears mid-save as missing, never recreates it, and leaves nothing", async () => {
    const workspaceId = cowork(`${kind}-vanishing`, true);
    const root = roots.get(workspaceId) ?? '';
    const item = await save(kind, workspaceId, 'Vanishing item');
    const folder = dirname(item.path);
    mockFs.order.length = 0;
    let syncedFirst = false;
    mockFs.beforeRenameTo = {
      path: item.path,
      run: (): void => {
        syncedFirst = mockFs.order.some(
          ({ op, path }) => op === 'sync' && dirname(path) === folder,
        );
        rmSync(root, { recursive: true, force: true });
      },
    };
    const error = await rejection(
      save(kind, workspaceId, 'Vanishing item', item.id, 'Vanishing edit'),
    );
    expect(syncedFirst).toBe(true);
    expect(
      [error, refusal(error)].some(
        (cause) =>
          cause instanceof Error &&
          Reflect.get(cause, 'code') === COWORK_FOLDER_MISSING_CODE,
      ),
    ).toBe(true);
    expect(existsSync(root)).toBe(false);
  });
});

describe.each(['note', 'prompt'] as const)(
  'Cowork %s creation dates',
  (kind) => {
    it('keeps the item format and records its date in a hidden file beside its folder', async () => {
      const workspaceId = cowork(`${kind}-record`, false);
      const item = await save(kind, workspaceId, 'Recorded item');
      await save(kind, workspaceId, 'Recorded item', item.id);
      expect(readFileSync(item.path, 'utf8')).toBe(
        kind === 'note'
          ? 'Recorded item body'
          : '---\ntitle: "Recorded item"\ntags: []\n---\nRecorded item body',
      );
      expect(readdirSync(dirname(item.path))).toEqual([`${item.id}.md`]);
      const record: unknown = JSON.parse(
        readFileSync(datesFile(kind, workspaceId), 'utf8'),
      );
      expect(record).toEqual({
        version: 1,
        items: { [item.id]: { createdAt: item.createdAt } },
      });
    });

    it('drops the date when the item is deleted, and removes an empty record', async () => {
      const workspaceId = cowork(`${kind}-forget`, false);
      const kept = await save(kind, workspaceId, 'Kept dated item');
      await save(kind, workspaceId, 'Kept dated item', kept.id);
      const gone = await save(kind, workspaceId, 'Deleted dated item');
      await save(kind, workspaceId, 'Deleted dated item', gone.id);
      await deleteTextItemForIpc(runtime, caller, kind, workspaceId, gone.id);
      expect(
        JSON.parse(readFileSync(datesFile(kind, workspaceId), 'utf8')),
      ).toEqual({
        version: 1,
        items: { [kept.id]: { createdAt: kept.createdAt } },
      });
      await deleteTextItemForIpc(runtime, caller, kind, workspaceId, kept.id);
      expect(existsSync(datesFile(kind, workspaceId))).toBe(false);
    });

    it('never fails a save over an unreadable date record, and leaves the record as it was', async () => {
      const workspaceId = cowork(`${kind}-unreadable-record`, false);
      const record = datesFile(kind, workspaceId);
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, '{"version":1,"items":{}}');
      const item = await save(kind, workspaceId, 'Unrecorded item');
      mockFs.failReadOf = record;
      await save(kind, workspaceId, 'Unrecorded item', item.id, 'Edited body');
      expect(readFileSync(item.path, 'utf8')).toContain('Edited body');
      expect(readFileSync(record, 'utf8')).toBe('{"version":1,"items":{}}');
    });

    it('reports the same creation date from a save over an unreadable record as the next list', async () => {
      const workspaceId = cowork(`${kind}-unreadable-agrees`, false);
      const record = datesFile(kind, workspaceId);
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, '{"version":1,"items":{}}');
      const item = await save(kind, workspaceId, 'Agreeing item');
      await later();
      mockFs.failReadOf = record;
      const saved = await save(
        kind,
        workspaceId,
        'Agreeing item',
        item.id,
        'Edited body',
      );
      expect(await listedCreatedAt(kind, workspaceId, item.id)).toBe(
        saved.createdAt,
      );
    });

    it.each([
      ['not JSON', '{"version":1,"items":'],
      ['another version', '{"version":2,"items":{"kept":{"createdAt":1}}}'],
      ['version 1 with items as an array', '{"version":1,"items":[]}'],
      ['version 1 with items as a string', '{"version":1,"items":"kept"}'],
    ])(
      'leaves a date record that is %s as it was, and dates edits and renames by their files',
      async (label, content) => {
        const workspaceId = cowork(
          `${kind}-foreign-record-${label.toLowerCase().replace(/ /g, '-')}`,
          false,
        );
        const record = datesFile(kind, workspaceId);
        mkdirSync(dirname(record), { recursive: true });
        writeFileSync(record, content);
        const item = await save(kind, workspaceId, 'Foreign record item');
        await later();
        const edited = await save(
          kind,
          workspaceId,
          'Foreign record item',
          item.id,
          'Edited body',
        );
        expect(edited.createdAt).toBe(
          statSync(edited.path).birthtime.toISOString(),
        );
        const renamed = await save(
          kind,
          workspaceId,
          'Foreign record renamed',
          item.id,
        );
        expect(renamed.createdAt).toBe(
          statSync(renamed.path).birthtime.toISOString(),
        );
        expect(await listedCreatedAt(kind, workspaceId, renamed.id)).toBe(
          renamed.createdAt,
        );
        expect(readFileSync(record, 'utf8')).toBe(content);
      },
    );

    it('reports the same creation date from a save whose record write fails as the next list', async () => {
      const workspaceId = cowork(`${kind}-record-write-fails`, false);
      const item = await save(kind, workspaceId, 'Unwritten date item');
      await later();
      mockFs.failFileSyncIn = dirname(datesFile(kind, workspaceId));
      const saved = await save(
        kind,
        workspaceId,
        'Unwritten date item',
        item.id,
        'Edited body',
      );
      mockFs.failFileSyncIn = undefined;
      expect(await listedCreatedAt(kind, workspaceId, item.id)).toBe(
        saved.createdAt,
      );
    });

    it('reports the same creation date as the next list when the record lands but its folder flush fails', async () => {
      const workspaceId = cowork(`${kind}-record-flush-fails`, false);
      const item = await save(kind, workspaceId, 'Flushed date item');
      await later();
      mockFs.failFlushOf = dirname(datesFile(kind, workspaceId));
      const saved = await save(
        kind,
        workspaceId,
        'Flushed date item',
        item.id,
        'Edited body',
      );
      mockFs.failFlushOf = undefined;
      expect(await listedCreatedAt(kind, workspaceId, item.id)).toBe(
        saved.createdAt,
      );
    });

    it("reports the same creation date as the next list when a rename's first record write fails and a later one lands", async () => {
      const workspaceId = cowork(`${kind}-record-later-write`, false);
      const item = await save(kind, workspaceId, 'Dated before rename');
      // An edit records the item, so the rename's later write drops it.
      await save(kind, workspaceId, 'Dated before rename', item.id, 'Edited');
      await later();
      mockFs.failFileSyncOnceIn = dirname(datesFile(kind, workspaceId));
      const renamed = await save(
        kind,
        workspaceId,
        'Dated after rename',
        item.id,
      );
      expect(renamed.id).not.toBe(item.id);
      expect(await listedCreatedAt(kind, workspaceId, renamed.id)).toBe(
        renamed.createdAt,
      );
    });

    it("dates an item named 'constructor' by its own date, and its list clones", async () => {
      const workspaceId = cowork(`${kind}-constructor`, false);
      // Listed and saved before the record holds a date for it.
      const item = await save(kind, workspaceId, 'Constructor');
      const listed = await listTextItemsForIpc(
        runtime,
        caller,
        kind,
        workspaceId,
      );
      const created = listed.find((entry) => entry.id === item.id)?.createdAt;
      expect(typeof created).toBe('string');
      expect(Number.isNaN(Date.parse(String(created)))).toBe(false);
      expect(() => structuredClone(listed)).not.toThrow();
      const saved = await save(
        kind,
        workspaceId,
        'Constructor',
        item.id,
        'Again',
      );
      expect(typeof saved.createdAt).toBe('string');
    });

    it('never follows a linked date record, and never writes through it', async () => {
      const workspaceId = cowork(`${kind}-linked-record`, false);
      const item = await save(kind, workspaceId, 'Linked item');
      const outside = join(dir, `${kind}-outside.json`);
      const planted = JSON.stringify({
        version: 1,
        items: { [item.id]: { createdAt: '2001-01-01T00:00:00.000Z' } },
      });
      writeFileSync(outside, planted);
      symlinkSync(outside, datesFile(kind, workspaceId));
      expect(await listedCreatedAt(kind, workspaceId, item.id)).not.toBe(
        '2001-01-01T00:00:00.000Z',
      );
      await save(kind, workspaceId, 'Linked item', item.id, 'Edited body');
      expect(readFileSync(outside, 'utf8')).toBe(planted);
    });

    it('replaces a linked item with a regular file on save, leaving the link target as it was', async () => {
      const workspaceId = cowork(`${kind}-linked-item`, false);
      const item = await save(kind, workspaceId, 'Linked body item');
      const target = join(dir, `${kind}-linked-item-target.md`);
      writeFileSync(target, 'Target body');
      rmSync(item.path);
      symlinkSync(target, item.path);
      await save(kind, workspaceId, 'Linked body item', item.id, 'Edited body');
      expect(lstatSync(item.path).isSymbolicLink()).toBe(false);
      expect(readFileSync(item.path, 'utf8')).toContain('Edited body');
      expect(readFileSync(target, 'utf8')).toBe('Target body');
    });

    it('never waits on a FIFO at the date record', async () => {
      // Windows has no mkfifo, so there is no FIFO to create there.
      if (process.platform === 'win32') return;
      const workspaceId = cowork(`${kind}-fifo-record`, false);
      const item = await save(kind, workspaceId, 'Fifo item');
      const record = datesFile(kind, workspaceId);
      execFileSync('mkfifo', [record]);
      try {
        const answered = await Promise.race([
          listedCreatedAt(kind, workspaceId, item.id).then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 5_000),
          ),
        ]);
        expect(answered).toBe(true);
        expect(
          await Promise.race([
            save(kind, workspaceId, 'Fifo item', item.id, 'Edited').then(
              () => true,
            ),
            new Promise<boolean>((resolve) =>
              setTimeout(() => resolve(false), 5_000),
            ),
          ]),
        ).toBe(true);
      } finally {
        // Releases a reader left waiting on the FIFO, so the run can end.
        try {
          closeSync(
            openSync(record, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK),
          );
        } catch {
          // No reader was waiting.
        }
      }
    });

    it("drops a stale date when a new item takes a removed item's name", async () => {
      const workspaceId = cowork(`${kind}-stale-record`, false);
      const removed = await save(kind, workspaceId, 'Reused name');
      // Removed outside the store, as an agent or the Files browser would.
      rmSync(removed.path);
      const stale = '2020-01-01T00:00:00.000Z';
      writeFileSync(
        datesFile(kind, workspaceId),
        JSON.stringify({
          version: 1,
          items: { [removed.id]: { createdAt: stale } },
        }),
      );
      const item = await save(kind, workspaceId, 'Reused name');
      expect(item.id).toBe(removed.id);
      expect(item.createdAt).not.toBe(stale);
      expect(await listedCreatedAt(kind, workspaceId, item.id)).not.toBe(stale);
    });
  },
);
