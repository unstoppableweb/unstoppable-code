/**
 * CAN-4735 PR 2: Electron main's workspace note and prompt writes pass the
 * storage ownership admission and install durably. While a store stays
 * legacy every write goes ahead as before; with the owner set to the daemon
 * (a test-only override of the runtime ownership table) each write is
 * refused before the store is read for it, and reads stay open, without the
 * list's index repair writing. A write makes its folder chain durable up to
 * the data root and syncs each file before installing it; any failure is an
 * ordinary error, and a rename keeps its original unless every step landed.
 * An excluded item whose rename fails at any step is never published under
 * either ID. Answering outcome unknown for a failure after a write lands is
 * CAN-8029.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as MainProcessLogging from '../lib/main-process-logging';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return { ...actual, STORAGE_OWNERSHIP: [...actual.STORAGE_OWNERSHIP] };
});

/** The real file system, recording reads, file syncs and folder flushes. */
const mockFs = {
  reads: [] as string[],
  synced: [] as string[],
  flushed: [] as string[],
  folderOpens: [] as Array<{ folder: string; flags: string }>,
  /** File creates, file syncs and folder flushes, in the order they ran. */
  order: [] as Array<{ op: 'create' | 'sync' | 'flush'; path: string }>,
  failFlushOf: undefined as string | undefined,
  /** Folders whose injected flush failure fired. */
  failedFlushes: [] as string[],
  /** A rename onto this path fails. */
  failRenameTo: undefined as string | undefined,
  /** Renames onto `failRenameTo` to let through before one fails. */
  failRenameSkip: 0,
  /** Flushes of `failFlushOf` to let through before one fails. */
  failFlushSkip: 0,
  /** A file sync in this folder fails. */
  failFileSyncIn: undefined as string | undefined,
  /** A read of this path fails. */
  failReadOf: undefined as string | undefined,
  /** A removal of this path fails. */
  failRmOf: undefined as string | undefined,
  /** Runs once, before the read of `path` after `skip` reads of it. */
  beforeReadOf: undefined as
    | { path: string; skip: number; run: () => void }
    | undefined,
  /**
   * Runs once, after the read of `path` that follows `skip` reads of it and
   * before its content is returned; the read waits for it at most `waitMs`.
   */
  afterReadOf: undefined as
    | {
        path: string;
        skip: number;
        waitMs: number;
        run: () => Promise<unknown>;
      }
    | undefined,
  /** Runs once, just before a rename onto `path`. */
  beforeRenameTo: undefined as
    | { path: string; run: () => Promise<unknown> }
    | undefined,
  /** Runs once, just after a rename onto `path` lands. */
  afterRenameTo: undefined as
    | { path: string; run: () => Promise<unknown> }
    | undefined,
  /** The host's own platform, before a case forces win32. */
  hostPlatform: process.platform,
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
      const after = mockFs.afterReadOf;
      if (after?.path === args[0]) {
        if (after.skip > 0) after.skip -= 1;
        else {
          mockFs.afterReadOf = undefined;
          return actual.readFile(...args).then(async (content) => {
            await Promise.race([
              after.run(),
              new Promise((resolve) => setTimeout(resolve, after.waitMs)),
            ]);
            return content;
          });
        }
      }
      if (typeof args[0] === 'string') mockFs.reads.push(args[0]);
      const before = mockFs.beforeReadOf;
      if (before?.path === args[0]) {
        if (before.skip > 0) before.skip -= 1;
        else {
          mockFs.beforeReadOf = undefined;
          before.run();
        }
      }
      return args[0] === mockFs.failReadOf
        ? mockInjected('EIO')
        : actual.readFile(...args);
    },
    rename: async (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> => {
      const before = mockFs.beforeRenameTo;
      if (before?.path === args[1]) {
        mockFs.beforeRenameTo = undefined;
        await before.run();
      }
      if (args[1] === mockFs.failRenameTo) {
        if (mockFs.failRenameSkip === 0) return mockInjected('EIO');
        mockFs.failRenameSkip -= 1;
      }
      await actual.rename(...args);
      const after = mockFs.afterRenameTo;
      if (after?.path === args[1]) {
        mockFs.afterRenameTo = undefined;
        await after.run();
      }
    },
    rm: (
      ...args: Parameters<typeof actual.rm>
    ): ReturnType<typeof actual.rm> =>
      args[0] === mockFs.failRmOf ? mockInjected('EPERM') : actual.rm(...args),
    open: async (
      ...args: Parameters<typeof actual.open>
    ): ReturnType<typeof actual.open> => {
      const [target, flags] = args;
      if (typeof target !== 'string') return actual.open(...args);
      // A folder flush opens the folder 'r', or 'r+' on Windows.
      const folder =
        (flags === 'r' || flags === 'r+') && statSync(target).isDirectory();
      if (folder) mockFs.folderOpens.push({ folder: target, flags });
      if (flags === 'wx') mockFs.order.push({ op: 'create', path: target });
      // Only Windows opens a folder read-write; a forced win32 elsewhere
      // reads it, so the flush still reaches the real folder.
      const handle =
        folder && mockFs.hostPlatform !== 'win32'
          ? await actual.open(target, 'r')
          : await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = (): Promise<void> => {
        if (folder && mockFs.failFlushOf === target) {
          if (mockFs.failFlushSkip > 0) mockFs.failFlushSkip -= 1;
          else {
            mockFs.failedFlushes.push(target);
            return mockInjected('EIO');
          }
        }
        if (!folder && mockFs.failFileSyncIn === dirname(target))
          return mockInjected('EIO');
        (folder ? mockFs.flushed : mockFs.synced).push(target);
        mockFs.order.push({ op: folder ? 'flush' : 'sync', path: target });
        return sync();
      };
      return handle;
    },
  };
});

jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: jest.fn(),
}));

jest.mock('../shared-containers/publish/scheduler', () => ({
  getSharedContainerPublishScheduler: (): {
    scheduleWorkspace: () => Promise<void>;
  } => ({
    scheduleWorkspace: (): Promise<void> => Promise.resolve(),
  }),
}));

import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { CanopyOperationError } from '@canopy/core-runtime';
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
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import {
  readSharedContainerFileScope,
  replaceSharedContainerScopeItemId,
  writeSharedContainerFileScope,
} from '../shared-containers/file-scope-store';
import {
  getWorkspaceNotesDir,
  getWorkspacePromptsDir,
  getWorktreeShareFileScopePath,
} from '../lib/paths';

jest.setTimeout(30_000);

type Kind = 'note' | 'prompt';
type Store = 'workspace_notes' | 'workspace_prompts';
const STORE: Record<Kind, Store> = {
  note: 'workspace_notes',
  prompt: 'workspace_prompts',
};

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

/** The daemon owns `stores`; every other row is as compiled. */
function setDaemonOwned(stores: readonly Store[]): void {
  const compiled = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  ).STORAGE_OWNERSHIP;
  const rows = jest.requireMock<{
    STORAGE_OWNERSHIP: CoreStorage.StorageOwnershipRow[];
  }>('@canopy/core-runtime/storage').STORAGE_OWNERSHIP;
  compiled.forEach((row, index) => {
    rows[index] = stores.some((store) => store === row.id)
      ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
      : row;
  });
}

function storeDir(kind: Kind, workspaceId: string): string {
  return kind === 'note'
    ? getWorkspaceNotesDir(workspaceId)
    : getWorkspacePromptsDir(workspaceId);
}

/** A fresh code workspace holding one item, written by the legacy writer. */
async function seed(
  kind: Kind,
  workspaceId: string,
): Promise<{ id: string; path: string; dir: string }> {
  registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
  rmSync(join(dataDir, 'workspaces', workspaceId), {
    recursive: true,
    force: true,
  });
  const saved = await saveTextItemForIpc(runtime, caller, kind, {
    projectId: workspaceId,
    title: 'First item',
    content: 'Kept across the flip.',
  });
  return {
    id: saved.id,
    path: saved.absolutePath,
    dir: storeDir(kind, workspaceId),
  };
}

function upsert(
  kind: Kind,
  workspaceId: string,
  item: { itemId: string; revision: number } | null,
  title: string,
): Promise<unknown> {
  return runtime.instruction(
    'core.workspace.item.upsert',
    {
      itemId: item?.itemId ?? null,
      workspaceId,
      worktreeId: null,
      kind,
      title,
      content: `${title} body`,
      artifactId: null,
      expectedRevision: item?.revision ?? null,
      originWorktreeId: null,
    },
    { caller: writer, metadata: { idempotencyKey: `${kind}-${title}` } },
  );
}

async function stored(
  kind: Kind,
  workspaceId: string,
  id: string,
): Promise<{ itemId: string; revision: number }> {
  const item = await runtime.query(
    'core.workspace.item.get',
    { itemId: `${kind}:${workspaceId}:${id}` },
    { caller: reader },
  );
  if (!item) throw new Error('Expected a stored item');
  return item;
}

async function rejection(write: Promise<unknown>): Promise<unknown> {
  return write.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** The ownership refusal, thrown directly or as an operation's cause. */
function refusal(error: unknown): unknown {
  return error instanceof CanopyOperationError ? error.runtimeCause : error;
}

/** `error` and the errors it wraps, as an operation's or an error's cause. */
function causes(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let cause = error; cause instanceof Error && chain.length < 4; ) {
    chain.push(cause);
    cause =
      cause instanceof CanopyOperationError ? cause.runtimeCause : cause.cause;
  }
  return chain;
}

/** The injected EIO, thrown directly or as a wrapping error's cause. */
function expectInjected(error: unknown): void {
  expect(
    causes(error).some((cause) => 'code' in cause && cause.code === 'EIO'),
  ).toBe(true);
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'text-item-admission-')));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
});

afterEach(() => {
  setDaemonOwned([]);
  mockFs.failFlushOf = undefined;
  mockFs.failRenameTo = undefined;
  mockFs.failRenameSkip = 0;
  mockFs.failFlushSkip = 0;
  mockFs.failFileSyncIn = undefined;
  mockFs.failReadOf = undefined;
  mockFs.failRmOf = undefined;
  mockFs.beforeRenameTo = undefined;
  mockFs.afterRenameTo = undefined;
  mockFs.beforeReadOf = undefined;
  mockFs.afterReadOf = undefined;
});

afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe.each(['note', 'prompt'] as const)('workspace %s writes', (kind) => {
  it('writes while the store is legacy', async () => {
    const item = await seed(kind, `${kind}-legacy`);
    expect(readFileSync(item.path, 'utf8')).toContain('Kept across the flip.');
  });

  it('refuses upserts, deletes and IPC saves and deletes once the daemon owns the store, without reading it for the write', async () => {
    const workspaceId = `${kind}-refused`;
    const item = await seed(kind, workspaceId);
    const current = await stored(kind, workspaceId, item.id);
    const before = readFileSync(item.path, 'utf8');
    setDaemonOwned([STORE[kind]]);
    mockFs.reads.length = 0;

    const writes = [
      upsert(kind, workspaceId, current, 'Refused edit'),
      runtime.instruction(
        'core.workspace.item.delete',
        { itemId: current.itemId, expectedRevision: current.revision },
        { caller: writer, metadata: { idempotencyKey: `${kind}-delete` } },
      ),
      saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Refused new item',
        content: 'body',
      }),
      saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        itemId: item.id,
        title: 'Refused IPC edit',
        content: 'body',
      }),
      deleteTextItemForIpc(runtime, caller, kind, workspaceId, item.id),
      // A missing item is refused too, rather than answered as deleted.
      deleteTextItemForIpc(runtime, caller, kind, workspaceId, 'missing-item'),
    ];
    for (const write of writes) {
      const error = refusal(await rejection(write));
      expect(error).toBeInstanceOf(StorageWriteRefusedError);
      expect(error).toMatchObject({
        namespaceId: STORE[kind],
        writer: 'electron_main',
        reason: 'daemon_owned',
      });
    }
    expect(mockFs.reads.filter((read) => dirname(read) === item.dir)).toEqual(
      [],
    );
    expect(readFileSync(item.path, 'utf8')).toBe(before);
    expect(readdirSync(item.dir).sort()).toEqual(
      ['first-item.md', 'index.json'].sort(),
    );
  });

  it('still lists once the daemon owns the store, and its index repair writes nothing', async () => {
    const workspaceId = `${kind}-read`;
    const item = await seed(kind, workspaceId);
    const index = join(item.dir, 'index.json');
    const indexBefore = readFileSync(index, 'utf8');
    writeFileSync(join(item.dir, 'hand-dropped.md'), 'Dropped by hand');
    setDaemonOwned([STORE[kind]]);
    const listed = await listTextItemsForIpc(
      runtime,
      caller,
      kind,
      workspaceId,
    );
    expect(listed.map((entry) => entry.id).sort()).toEqual(
      ['first-item', 'hand-dropped'].sort(),
    );
    expect(readFileSync(index, 'utf8')).toBe(indexBefore);
  });
});

describe.each(['note', 'prompt'] as const)(
  'workspace %s durability',
  (kind) => {
    it('makes the folder chain durable up to the data root and syncs each file on the first save', async () => {
      const workspaceId = `${kind}-first-write`;
      mockFs.flushed.length = 0;
      mockFs.synced.length = 0;
      const item = await seed(kind, workspaceId);
      const workspace = join(dataDir, 'workspaces', workspaceId);
      expect(mockFs.flushed).toEqual(
        expect.arrayContaining([
          join(dataDir, 'workspaces'),
          workspace,
          item.dir,
        ]),
      );
      // The item and the index are each synced before they are installed.
      expect(
        mockFs.synced.filter((synced) => dirname(synced) === item.dir).length,
      ).toBeGreaterThanOrEqual(2);
    });

    it('fails a save whose folder flush fails after the files land as an ordinary error, and the store holds the write', async () => {
      const workspaceId = `${kind}-flush-fails`;
      const item = await seed(kind, workspaceId);
      mockFs.failFlushOf = item.dir;
      mockFs.failedFlushes.length = 0;
      expect(
        await rejection(upsert(kind, workspaceId, null, 'Landed item')),
      ).toBeDefined();
      expect(mockFs.failedFlushes).toContain(item.dir);
      expect(readFileSync(join(item.dir, 'landed-item.md'), 'utf8')).toContain(
        'Landed item body',
      );
    });

    it('fails a delete whose folder chain cannot be made durable before removing anything', async () => {
      const workspaceId = `${kind}-cold-delete`;
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
      // Written by hand, so this process has not confirmed the folder chain.
      const workspace = join(dataDir, 'workspaces', workspaceId);
      const dir = storeDir(kind, workspaceId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'cold-item.md');
      writeFileSync(file, 'Cold body');
      writeFileSync(
        join(dir, 'index.json'),
        JSON.stringify({
          version: 1,
          items: {
            'cold-item': {
              id: 'cold-item',
              filename: 'cold-item.md',
              title: 'Cold item',
              createdAt: '2020-01-01T00:00:00.000Z',
              updatedAt: '2020-01-01T00:00:00.000Z',
            },
          },
        }),
      );
      const current = await stored(kind, workspaceId, 'cold-item');
      mockFs.failFlushOf = workspace;
      mockFs.failedFlushes.length = 0;
      expect(
        await rejection(
          runtime.instruction(
            'core.workspace.item.delete',
            { itemId: current.itemId, expectedRevision: current.revision },
            {
              caller: writer,
              metadata: { idempotencyKey: `${kind}-cold-delete` },
            },
          ),
        ),
      ).toBeDefined();
      expect(mockFs.failedFlushes).toContain(workspace);
      expect(existsSync(file)).toBe(true);
    });

    it('keeps the original of a rename whose flush fails, and fails the IPC save', async () => {
      const workspaceId = `${kind}-rename-flush`;
      const item = await seed(kind, workspaceId);
      mockFs.failFlushOf = item.dir;
      mockFs.failedFlushes.length = 0;
      expect(
        await rejection(
          saveTextItemForIpc(runtime, caller, kind, {
            projectId: workspaceId,
            itemId: item.id,
            title: 'Renamed item',
            content: 'Renamed body.',
          }),
        ),
      ).toBeDefined();
      expect(mockFs.failedFlushes).toContain(item.dir);
      expect(readFileSync(item.path, 'utf8')).toContain(
        'Kept across the flip.',
      );
    });

    // Windows has no POSIX modes to keep.
    (process.platform === 'win32' ? it.skip : it)(
      'creates files private to the user, and a save keeps a replaced file its own mode',
      async () => {
        const workspaceId = `${kind}-modes`;
        const item = await seed(kind, workspaceId);
        const index = join(item.dir, 'index.json');
        const mode = (path: string): number => statSync(path).mode & 0o777;
        expect([mode(item.path), mode(index)]).toEqual([0o600, 0o600]);

        chmodSync(item.path, 0o640);
        chmodSync(index, 0o604);
        await saveTextItemForIpc(runtime, caller, kind, {
          projectId: workspaceId,
          itemId: item.id,
          title: 'First item',
          content: 'Edited in place.',
        });
        expect(readFileSync(item.path, 'utf8')).toContain('Edited in place.');
        expect([mode(item.path), mode(index)]).toEqual([0o640, 0o604]);
      },
    );

    it('refuses to edit a read-only item, as a plain write would, and leaves it unchanged', async () => {
      const workspaceId = `${kind}-read-only`;
      const item = await seed(kind, workspaceId);
      chmodSync(item.path, 0o444);
      try {
        expect(
          await rejection(
            saveTextItemForIpc(runtime, caller, kind, {
              projectId: workspaceId,
              itemId: item.id,
              title: 'First item',
              content: 'Overwritten.',
            }),
          ),
        ).toBeDefined();
        expect(readFileSync(item.path, 'utf8')).toContain(
          'Kept across the flip.',
        );
      } finally {
        chmodSync(item.path, 0o600);
      }
    });

    it('replaces a read-only store index as a rename does, so edits and renames still save', async () => {
      const workspaceId = `${kind}-read-only-index`;
      const item = await seed(kind, workspaceId);
      const index = join(item.dir, 'index.json');
      chmodSync(index, 0o444);
      try {
        await saveTextItemForIpc(runtime, caller, kind, {
          projectId: workspaceId,
          itemId: item.id,
          title: 'First item',
          content: 'Edited beside a read-only index.',
        });
        expect(readFileSync(item.path, 'utf8')).toContain(
          'Edited beside a read-only index.',
        );
        const renamed = await saveTextItemForIpc(runtime, caller, kind, {
          projectId: workspaceId,
          itemId: item.id,
          title: 'Renamed item',
          content: 'Renamed beside a read-only index.',
        });
        expect(
          readdirSync(item.dir).filter((name) => name.endsWith('.md')),
        ).toEqual([`${renamed.id}.md`]);
      } finally {
        if (existsSync(index)) chmodSync(index, 0o600);
      }
    });

    it('flushes on Windows through a read-write handle', async () => {
      const workspaceId = `${kind}-windows`;
      const item = await seed(kind, workspaceId);
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        mockFs.folderOpens.length = 0;
        await saveTextItemForIpc(runtime, caller, kind, {
          projectId: workspaceId,
          itemId: item.id,
          title: 'First item',
          content: 'Edited on Windows.',
        });
        expect(mockFs.folderOpens).toContainEqual({
          folder: item.dir,
          flags: 'r+',
        });
      } finally {
        if (platform) Object.defineProperty(process, 'platform', platform);
      }
    });
  },
);

// The failure rows CAN-8029 starts from; each fails as an ordinary error.
describe.each(['note', 'prompt'] as const)(
  'workspace %s failure table',
  (kind) => {
    const named = (dir: string, prefix: string): string[] =>
      existsSync(dir)
        ? readdirSync(dir)
            .filter((name) => name.startsWith(prefix))
            .sort()
        : [];
    const temps = (dir: string): string[] =>
      readdirSync(dir).filter((name) => name.endsWith('.write-tmp'));
    const deleteOnce = (
      current: { itemId: string; revision: number },
      key: string,
    ): Promise<unknown> =>
      runtime.instruction(
        'core.workspace.item.delete',
        { itemId: current.itemId, expectedRevision: current.revision },
        { caller: writer, metadata: { idempotencyKey: key } },
      );

    it('S1: a save whose folder chain cannot be made durable writes nothing and frees its key', async () => {
      const workspaceId = `${kind}-s1`;
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
      mockFs.failFlushOf = join(dataDir, 'workspaces', workspaceId);
      expectInjected(
        await rejection(upsert(kind, workspaceId, null, 'Chain fails')),
      );
      expect(named(storeDir(kind, workspaceId), 'chain-fails')).toEqual([]);
      mockFs.failFlushOf = undefined;
      await upsert(kind, workspaceId, null, 'Chain fails');
      expect(named(storeDir(kind, workspaceId), 'chain-fails')).toEqual([
        'chain-fails.md',
      ]);
    });

    it('S2: a save whose item sync fails writes nothing, leaves no temp file and frees its key', async () => {
      const workspaceId = `${kind}-s2`;
      const item = await seed(kind, workspaceId);
      mockFs.failFileSyncIn = item.dir;
      expectInjected(
        await rejection(upsert(kind, workspaceId, null, 'Sync fails')),
      );
      expect(named(item.dir, 'sync-fails')).toEqual([]);
      expect(temps(item.dir)).toEqual([]);
      mockFs.failFileSyncIn = undefined;
      await upsert(kind, workspaceId, null, 'Sync fails');
      expect(named(item.dir, 'sync-fails')).toEqual(['sync-fails.md']);
    });

    it('S3: a save whose item rename fails writes nothing, leaves no temp file and frees its key', async () => {
      const workspaceId = `${kind}-s3`;
      const item = await seed(kind, workspaceId);
      mockFs.failRenameTo = join(item.dir, 'rename-fails.md');
      expectInjected(
        await rejection(upsert(kind, workspaceId, null, 'Rename fails')),
      );
      expect(named(item.dir, 'rename-fails')).toEqual([]);
      expect(temps(item.dir)).toEqual([]);
      mockFs.failRenameTo = undefined;
      await upsert(kind, workspaceId, null, 'Rename fails');
      expect(named(item.dir, 'rename-fails')).toEqual(['rename-fails.md']);
    });

    it('S8: a save whose read-back fails keeps its key, and a same-key repeat reads again without a second item', async () => {
      const workspaceId = `${kind}-s8`;
      const item = await seed(kind, workspaceId);
      mockFs.failReadOf = join(item.dir, 'read-fails.md');
      const error = await rejection(
        upsert(kind, workspaceId, null, 'Read fails'),
      );
      if (!(error instanceof CanopyOperationError))
        throw new Error('Expected a typed workspace item error');
      expect(error.payload).toMatchObject({
        kind: 'internal',
        retry: { kind: 'same_idempotency_key' },
      });
      mockFs.failReadOf = undefined;
      await expect(
        upsert(kind, workspaceId, null, 'Read fails'),
      ).resolves.toMatchObject({ title: 'Read fails' });
      expect(named(item.dir, 'read-fails')).toEqual(['read-fails.md']);
    });

    it('R3: a rename whose index install fails keeps the original', async () => {
      const workspaceId = `${kind}-r3`;
      const item = await seed(kind, workspaceId);
      const current = await stored(kind, workspaceId, item.id);
      mockFs.failRenameTo = join(item.dir, 'index.json');
      expect(
        await rejection(upsert(kind, workspaceId, current, 'Index lost')),
      ).toBeDefined();
      expect(existsSync(item.path)).toBe(true);
    });

    it('R5: a rename whose old-file removal fails keeps the original', async () => {
      const workspaceId = `${kind}-r5`;
      const item = await seed(kind, workspaceId);
      const current = await stored(kind, workspaceId, item.id);
      mockFs.failRmOf = item.path;
      expect(
        await rejection(upsert(kind, workspaceId, current, 'Old kept')),
      ).toBeDefined();
      expect(existsSync(item.path)).toBe(true);
    });

    it('R6: a rename whose last folder flush fails fails, with the original gone', async () => {
      const workspaceId = `${kind}-r6`;
      const item = await seed(kind, workspaceId);
      const current = await stored(kind, workspaceId, item.id);
      // The new file's and the index's flushes pass; the one after the
      // original's removal fails.
      mockFs.failFlushOf = item.dir;
      mockFs.failFlushSkip = 2;
      mockFs.failedFlushes.length = 0;
      expect(
        await rejection(upsert(kind, workspaceId, current, 'Last flush')),
      ).toBeDefined();
      expect(mockFs.failedFlushes).toContain(item.dir);
      expect(existsSync(item.path)).toBe(false);
      expect(named(item.dir, 'last-flush')).toEqual(['last-flush.md']);
    });

    it('D2: a delete whose unlink fails changes nothing and frees its key', async () => {
      const workspaceId = `${kind}-d2`;
      const item = await seed(kind, workspaceId);
      const current = await stored(kind, workspaceId, item.id);
      mockFs.failRmOf = item.path;
      expect(await rejection(deleteOnce(current, `${kind}-d2`))).toBeDefined();
      expect(existsSync(item.path)).toBe(true);
      mockFs.failRmOf = undefined;
      await expect(deleteOnce(current, `${kind}-d2`)).resolves.toEqual({
        deleted: true,
      });
      expect(existsSync(item.path)).toBe(false);
    });
  },
);

/**
 * Every step of a rename, each failed in turn. `scope` is the worktree's
 * selections file: the first rename onto it adds the new ID, the second
 * drops the old one.
 */
const RENAME_STEPS: ReadonlyArray<
  [
    string,
    (paths: { dir: string; old: string; next: string; scope: string }) => void,
  ]
> = [
  ['the selections update', ({ scope }) => (mockFs.failRenameTo = scope)],
  ['the item sync', ({ dir }) => (mockFs.failFileSyncIn = dir)],
  ['the item install', ({ next }) => (mockFs.failRenameTo = next)],
  ['the item flush', ({ dir }) => (mockFs.failFlushOf = dir)],
  [
    'the index install',
    ({ dir }) => (mockFs.failRenameTo = join(dir, 'index.json')),
  ],
  [
    'the index flush',
    ({ dir }) => {
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 1;
    },
  ],
  ['the original removal', ({ old }) => (mockFs.failRmOf = old)],
  [
    'the last flush',
    ({ dir }) => {
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 2;
    },
  ],
  [
    'the old ID removal',
    ({ scope }) => {
      mockFs.failRenameTo = scope;
      mockFs.failRenameSkip = 1;
    },
  ],
];

describe.each(['note', 'prompt'] as const)(
  'workspace %s rename exclusions',
  (kind) => {
    /** IDs the next publication of wt-1 takes, by the rule in code-inventory.ts. */
    async function published(workspaceId: string): Promise<string[]> {
      // An item's origin names the worktree by its ID, which for a version 1
      // row is derived from the `wt-1` storage key.
      const worktreeId = worktreeIdForStorageKey(workspaceId, 'wt-1');
      const scope = await readSharedContainerFileScope(workspaceId, worktreeId);
      const excluded = new Set(
        (kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds) ??
          [],
      );
      const listed = await listTextItemsForIpc(
        runtime,
        caller,
        kind,
        workspaceId,
      );
      return listed
        .filter(
          (item) =>
            item.origin?.worktreeId === worktreeId && !excluded.has(item.id),
        )
        .map((item) => item.id);
    }

    /**
     * A wt-1 item that wt-1 excludes from sharing, alongside `others` (also
     * excluded).
     */
    async function seedExcluded(
      workspaceId: string,
      others: readonly string[] = [],
    ): Promise<{ id: string; absolutePath: string }> {
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
      rmSync(join(dataDir, 'workspaces', workspaceId), {
        recursive: true,
        force: true,
      });
      const workspaceDir = join(dataDir, 'workspaces', workspaceId);
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(
        join(workspaceDir, 'worktrees.json'),
        JSON.stringify({
          version: 1,
          worktrees: [
            {
              id: 'wt-1',
              branchName: 'feature/one',
              createdAt: '2020-01-01T00:00:00.000Z',
            },
          ],
        }),
      );
      const item = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Private item',
        content: 'Never shared.',
        originWorktreeId: 'wt-1',
      });
      const excluded = [item.id, ...others];
      await writeSharedContainerFileScope(workspaceId, 'wt-1', {
        includedPaths: [],
        includedNoteIds: [],
        excludedNoteIds: excluded,
        includedPromptIds: [],
        excludedPromptIds: excluded,
      });
      expect(await published(workspaceId)).toEqual([]);
      return item;
    }

    const rename = (workspaceId: string, itemId: string): Promise<unknown> =>
      saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        itemId,
        title: 'Renamed item',
        content: 'Still private.',
      });

    it('refuses a rename whose new ID would pass the 1,000-ID selection cap, with nothing changed', async () => {
      const workspaceId = `${kind}-excluded-full`;
      const others = Array.from(
        { length: 999 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      const item = await seedExcluded(workspaceId, others);
      const scopeBefore = await readSharedContainerFileScope(
        workspaceId,
        'wt-1',
      );
      const error = await rejection(rename(workspaceId, item.id));
      expect(
        causes(error).some((cause) =>
          cause.message.includes('sharing selection is full'),
        ),
      ).toBe(true);
      expect(await readSharedContainerFileScope(workspaceId, 'wt-1')).toEqual(
        scopeBefore,
      );
      expect(readdirSync(storeDir(kind, workspaceId)).sort()).toEqual(
        ['index.json', 'private-item.md'].sort(),
      );
      expect(await published(workspaceId)).toEqual([]);
    });

    it('keeps a renamed item excluded when a sharing save holding only its old ID lands during the rename', async () => {
      const workspaceId = `${kind}-excluded-race`;
      const item = await seedExcluded(workspaceId);
      const stale = await readSharedContainerFileScope(workspaceId, 'wt-1');
      // The save the user built before the rename, landing while its new
      // file installs, after the new ID joined the selections.
      mockFs.beforeRenameTo = {
        path: join(storeDir(kind, workspaceId), 'renamed-item.md'),
        run: (): Promise<unknown> =>
          writeSharedContainerFileScope(workspaceId, 'wt-1', stale),
      };
      await rename(workspaceId, item.id);
      expect(mockFs.beforeRenameTo).toBeUndefined();
      const scope = await readSharedContainerFileScope(workspaceId, 'wt-1');
      expect(
        kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds,
      ).toEqual(['renamed-item']);
      expect(await published(workspaceId)).toEqual([]);
    });

    it('keeps a renamed item excluded when a stale sharing save lands during the rename and a flush after the index install fails', async () => {
      const workspaceId = `${kind}-excluded-race-fails`;
      const item = await seedExcluded(workspaceId);
      const stale = await readSharedContainerFileScope(workspaceId, 'wt-1');
      const dir = storeDir(kind, workspaceId);
      mockFs.beforeRenameTo = {
        path: join(dir, 'renamed-item.md'),
        run: (): Promise<unknown> =>
          writeSharedContainerFileScope(workspaceId, 'wt-1', stale),
      };
      // The new file's flush passes; the index's flush fails, after the new
      // index entry is installed.
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 1;
      mockFs.failedFlushes.length = 0;
      expect(await rejection(rename(workspaceId, item.id))).toBeDefined();
      expect(mockFs.beforeRenameTo).toBeUndefined();
      expect(mockFs.failedFlushes).toContain(dir);
      mockFs.failFlushOf = undefined;
      expect(await published(workspaceId)).toEqual([]);
    });

    it('refuses a rename when a sharing save fills its selection list to the cap after the check, and every exclusion survives', async () => {
      const workspaceId = `${kind}-excluded-filled`;
      const others = Array.from(
        { length: 998 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      const item = await seedExcluded(workspaceId, others);
      const full = [item.id, ...others, 'other-998'];
      const scopePath = getWorktreeShareFileScopePath(workspaceId, 'wt-1');
      // The cap check reads the scope first; the save lands before the
      // rewrite's own read, filling the list to exactly 1,000.
      mockFs.beforeReadOf = {
        path: scopePath,
        skip: 1,
        run: (): void =>
          writeFileSync(
            scopePath,
            JSON.stringify({
              version: 1,
              includedPaths: [],
              includedNoteIds: [],
              excludedNoteIds: full,
              includedPromptIds: [],
              excludedPromptIds: full,
              runSharingEnabled: false,
              includedRunScripts: [],
            }),
          ),
      };
      const error = await rejection(rename(workspaceId, item.id));
      expect(mockFs.beforeReadOf).toBeUndefined();
      expect(
        causes(error).some((cause) =>
          cause.message.includes('sharing selection is full'),
        ),
      ).toBe(true);
      const scope = await readSharedContainerFileScope(workspaceId, 'wt-1');
      expect(
        kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds,
      ).toEqual([...full].sort());
      expect(await published(workspaceId)).toEqual([]);
    });

    it("applies a selection rewrite that lands between another rewrite's read and its write, losing neither", async () => {
      const workspaceId = `${kind}-excluded-locked`;
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
      rmSync(join(dataDir, 'workspaces', workspaceId), {
        recursive: true,
        force: true,
      });
      const excluded = ['item-a', 'item-b'];
      await writeSharedContainerFileScope(workspaceId, 'wt-1', {
        includedPaths: [],
        includedNoteIds: [],
        excludedNoteIds: excluded,
        includedPromptIds: [],
        excludedPromptIds: excluded,
      });
      const second: { done?: Promise<void> } = {};
      // The first rewrite's cap check reads the scope, then the rewrite
      // reads it; the second rewrite runs right after that read. Unlocked it
      // would finish before the first one writes; under the lock it waits.
      // The 200 ms bound only weakens the red (a loaded machine may not
      // finish the unlocked rewrite in time); the green assertion below does
      // not depend on timing.
      mockFs.afterReadOf = {
        path: getWorktreeShareFileScopePath(workspaceId, 'wt-1'),
        skip: 1,
        waitMs: 200,
        run: (): Promise<void> => {
          second.done = replaceSharedContainerScopeItemId(
            workspaceId,
            kind,
            'item-b',
            'item-b-renamed',
            { keepPrevious: true, preAdd: true },
          );
          return second.done;
        },
      };
      await replaceSharedContainerScopeItemId(
        workspaceId,
        kind,
        'item-a',
        'item-a-renamed',
        { keepPrevious: true, preAdd: true },
      );
      expect(mockFs.afterReadOf).toBeUndefined();
      await second.done;
      const scope = await readSharedContainerFileScope(workspaceId, 'wt-1');
      expect(
        kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds,
      ).toEqual(['item-a', 'item-a-renamed', 'item-b', 'item-b-renamed']);
    });

    /** The worktree's exclusion list for this kind, as persisted. */
    async function excluded(workspaceId: string): Promise<string[]> {
      const scope = await readSharedContainerFileScope(workspaceId, 'wt-1');
      return (
        (kind === 'note' ? scope.excludedNoteIds : scope.excludedPromptIds) ??
        []
      );
    }

    it('makes the pre-add durable before the new item file is created', async () => {
      const workspaceId = `${kind}-alias-durable`;
      const item = await seedExcluded(workspaceId);
      const scopePath = getWorktreeShareFileScopePath(workspaceId, 'wt-1');
      const store = storeDir(kind, workspaceId);
      mockFs.order.length = 0;
      await rename(workspaceId, item.id);
      const created = mockFs.order.findIndex(
        (entry) => entry.op === 'create' && dirname(entry.path) === store,
      );
      expect(created).toBeGreaterThan(0);
      const before = mockFs.order.slice(0, created);
      expect(
        before.some(
          (entry) =>
            entry.op === 'sync' && entry.path.startsWith(`${scopePath}.`),
        ),
      ).toBe(true);
      expect(before).toContainEqual({ op: 'flush', path: dirname(scopePath) });
    });

    /**
     * A workspace whose worktree list is version 2: each row's owned storage
     * sits under its `storageKey`, or its UUID when it has none.
     */
    function seedKeyedWorkspace(
      workspaceId: string,
      rows: ReadonlyArray<{ uuid: string; name: string; storageKey?: string }>,
    ): (dirName: string) => string {
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
      const workspaceDir = join(dataDir, 'workspaces', workspaceId);
      rmSync(workspaceDir, { recursive: true, force: true });
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(
        join(workspaceDir, 'worktrees.json'),
        JSON.stringify({
          version: 2,
          worktrees: rows.map((row) => ({
            uuid: row.uuid,
            displayName: row.name,
            ...(row.storageKey !== undefined
              ? { storageKey: row.storageKey }
              : {}),
            branchName: `feature/${row.name}`,
            createdAt: '2020-01-01T00:00:00.000Z',
          })),
        }),
      );
      return (dirName) =>
        join(workspaceDir, 'worktree-data', dirName, 'share-file-scope.json');
    }

    const scopeWith = (field: string, ids: string[]): string =>
      JSON.stringify({
        version: 1,
        includedPaths: [],
        includedNoteIds: [],
        includedPromptIds: [],
        [field]: ids,
        runSharingEnabled: false,
        includedRunScripts: [],
      });

    it('keeps a failed rename excluded in a UUID-keyed worktree', async () => {
      const workspaceId = `${kind}-keyed-readd`;
      const worktree = '1a2b3c4d-0000-4000-8000-00000000000a';
      const scopeAt = seedKeyedWorkspace(workspaceId, [
        { uuid: worktree, name: 'alpha' },
      ]);
      const item = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Private item',
        content: 'Never shared.',
      });
      const field = kind === 'note' ? 'excludedNoteIds' : 'excludedPromptIds';
      const scopePath = scopeAt(worktree);
      mkdirSync(dirname(scopePath), { recursive: true });
      writeFileSync(scopePath, scopeWith(field, [item.id]));
      const dir = storeDir(kind, workspaceId);
      // While the new file installs, a stale save leaves the keyed scope with
      // only the old ID, so only the re-add can bring the new one back.
      mockFs.beforeRenameTo = {
        path: join(dir, 'renamed-item.md'),
        run: (): Promise<void> => {
          writeFileSync(scopePath, scopeWith(field, [item.id]));
          return Promise.resolve();
        },
      };
      // The last flush fails, after the new index entry and the original's
      // removal, so the failure path's re-add runs.
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 2;
      expect(await rejection(rename(workspaceId, item.id))).toBeDefined();
      mockFs.failFlushOf = undefined;
      expect(mockFs.beforeRenameTo).toBeUndefined();
      const stored: unknown = JSON.parse(readFileSync(scopePath, 'utf8'));
      expect(stored).toMatchObject({ [field]: [item.id, 'renamed-item'] });
    });

    it("refuses a rename up front when a worktree whose storage key looks like another worktree's ID is full", async () => {
      const workspaceId = `${kind}-keyed-preflight`;
      // Row A keeps storage under `alpha`. Row B keeps storage under a key
      // equal to A's ID, so only a key-to-ID lookup finds B's scope.
      const idA = '1a2b3c4d-0000-4000-8000-0000000000a1';
      const idB = '1a2b3c4d-0000-4000-8000-0000000000b2';
      const scopeAt = seedKeyedWorkspace(workspaceId, [
        { uuid: idA, name: 'alpha', storageKey: 'alpha' },
        { uuid: idB, name: 'beta', storageKey: idA },
      ]);
      const item = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Private item',
        content: 'Never shared.',
      });
      const field = kind === 'note' ? 'excludedNoteIds' : 'excludedPromptIds';
      const others = Array.from(
        { length: 999 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      const roomy = scopeAt('alpha');
      const full = scopeAt(idA);
      mkdirSync(dirname(roomy), { recursive: true });
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(roomy, scopeWith(field, [item.id]));
      writeFileSync(full, scopeWith(field, [item.id, ...others]));
      const before = [readFileSync(roomy, 'utf8'), readFileSync(full, 'utf8')];
      const error = await rejection(rename(workspaceId, item.id));
      expect(
        causes(error).some((cause) =>
          cause.message.includes('sharing selection is full'),
        ),
      ).toBe(true);
      // Refused by the up-front check, so neither worktree was written.
      expect([readFileSync(roomy, 'utf8'), readFileSync(full, 'utf8')]).toEqual(
        before,
      );
    });

    it('saves an item under a requested ID with no file as a create, even when that stale ID fills a selection list', async () => {
      const workspaceId = `${kind}-alias-missing-id`;
      const others = Array.from(
        { length: 998 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      // wt-1's list is at the cap and still holds a stale ID with no file.
      await seedExcluded(workspaceId, ['ghost-item', ...others]);
      const saved = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        itemId: 'ghost-item',
        title: 'Renamed item',
        content: 'A new item.',
      });
      expect(saved.id).toBe('renamed-item');
      // The stale ID moves to the new one, so the list never grows.
      const list = await excluded(workspaceId);
      expect(list).toHaveLength(1000);
      expect(list).toContain('renamed-item');
      expect(list).not.toContain('ghost-item');
    });

    it('leaves every worktree untouched when the up-front cap check refuses a rename', async () => {
      const workspaceId = `${kind}-alias-preflight`;
      const item = await seedExcluded(workspaceId);
      const others = Array.from(
        { length: 999 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      const field = kind === 'note' ? 'excludedNoteIds' : 'excludedPromptIds';
      const first = getWorktreeShareFileScopePath(workspaceId, 'wt-1');
      const second = getWorktreeShareFileScopePath(workspaceId, 'wt-2');
      mkdirSync(dirname(second), { recursive: true });
      writeFileSync(
        second,
        JSON.stringify({
          version: 1,
          includedPaths: [],
          includedNoteIds: [],
          includedPromptIds: [],
          [field]: [item.id, ...others],
          runSharingEnabled: false,
          includedRunScripts: [],
        }),
      );
      const before = [
        readFileSync(first, 'utf8'),
        readFileSync(second, 'utf8'),
      ];
      const error = await rejection(rename(workspaceId, item.id));
      expect(
        causes(error).some((cause) =>
          cause.message.includes('sharing selection is full'),
        ),
      ).toBe(true);
      expect([
        readFileSync(first, 'utf8'),
        readFileSync(second, 'utf8'),
      ]).toEqual(before);
      // A new item under the would-be ID is shared from wt-1 as usual.
      const later = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Renamed item',
        content: 'A different item.',
        originWorktreeId: 'wt-1',
      });
      expect(later.id).toBe('renamed-item');
      expect(await published(workspaceId)).toEqual(['renamed-item']);
    });

    it('runs no re-add when the pre-add fails before installing anything', async () => {
      const workspaceId = `${kind}-alias-preadd-unwritten`;
      const item = await seedExcluded(workspaceId);
      const scopePath = getWorktreeShareFileScopePath(workspaceId, 'wt-1');
      const before = readFileSync(scopePath, 'utf8');
      // The pre-add's scope rename fails once, so nothing is in place.
      mockFs.beforeRenameTo = {
        path: scopePath,
        run: (): Promise<never> => mockInjected('EIO'),
      };
      expectInjected(await rejection(rename(workspaceId, item.id)));
      expect(mockFs.beforeRenameTo).toBeUndefined();
      expect(readFileSync(scopePath, 'utf8')).toEqual(before);
      // A new item under the would-be ID is shared from wt-1 as usual.
      const later = await saveTextItemForIpc(runtime, caller, kind, {
        projectId: workspaceId,
        title: 'Renamed item',
        content: 'A different item.',
        originWorktreeId: 'wt-1',
      });
      expect(later.id).toBe('renamed-item');
      expect(await published(workspaceId)).toEqual(['renamed-item']);
    });

    it('re-adds the new ID in a worktree that excluded the old one mid-rename, even when the pre-add wrote nowhere', async () => {
      const workspaceId = `${kind}-alias-readd-unwritten`;
      const item = await seedExcluded(workspaceId);
      // At the rename no worktree excludes the item, so the pre-add writes
      // nothing.
      await writeSharedContainerFileScope(workspaceId, 'wt-1', {
        includedPaths: [],
        includedNoteIds: [],
        excludedNoteIds: ['other'],
        includedPromptIds: [],
        excludedPromptIds: ['other'],
      });
      const dir = storeDir(kind, workspaceId);
      // While the new file installs, the user excludes the item in wt-1.
      mockFs.beforeRenameTo = {
        path: join(dir, 'renamed-item.md'),
        run: (): Promise<unknown> =>
          writeSharedContainerFileScope(workspaceId, 'wt-1', {
            includedPaths: [],
            includedNoteIds: [],
            excludedNoteIds: ['other', item.id],
            includedPromptIds: [],
            excludedPromptIds: ['other', item.id],
          }),
      };
      // The last flush fails, after the new index entry and the original's
      // removal, so the item is now the renamed one and no move runs.
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 2;
      expect(await rejection(rename(workspaceId, item.id))).toBeDefined();
      mockFs.failFlushOf = undefined;
      expect(await excluded(workspaceId)).toContain('renamed-item');
      expect(await published(workspaceId)).toEqual([]);
    });

    it("re-adds the new ID where a worktree excluded the old one mid-rename while another worktree's full list refuses it, and nothing publishes since the full one isn't the item's origin", async () => {
      const workspaceId = `${kind}-alias-readd-cap`;
      const item = await seedExcluded(workspaceId);
      // At the rename no worktree holds the item, so the up-front cap check
      // passes and the pre-add writes nothing.
      await writeSharedContainerFileScope(workspaceId, 'wt-1', {
        includedPaths: [],
        includedNoteIds: [],
        excludedNoteIds: ['other'],
        includedPromptIds: [],
        excludedPromptIds: ['other'],
      });
      const others = Array.from(
        { length: 999 },
        (_, index) => `other-${String(index).padStart(3, '0')}`,
      );
      const field = kind === 'note' ? 'excludedNoteIds' : 'excludedPromptIds';
      const second = getWorktreeShareFileScopePath(workspaceId, 'wt-2');
      const dir = storeDir(kind, workspaceId);
      // While the new file installs, the user excludes the item in wt-1, and
      // a save fills wt-2's list to the cap with it.
      mockFs.beforeRenameTo = {
        path: join(dir, 'renamed-item.md'),
        run: async (): Promise<void> => {
          await writeSharedContainerFileScope(workspaceId, 'wt-1', {
            includedPaths: [],
            includedNoteIds: [],
            excludedNoteIds: ['other', item.id],
            includedPromptIds: [],
            excludedPromptIds: ['other', item.id],
          });
          mkdirSync(dirname(second), { recursive: true });
          writeFileSync(second, scopeWith(field, [item.id, ...others]));
        },
      };
      // The last flush fails after the original's removal, so the item now
      // has its new ID and the failure path's re-add runs. It is not refused
      // up front: wt-2 refuses alone and wt-1 still gets the new ID.
      mockFs.failFlushOf = dir;
      mockFs.failFlushSkip = 2;
      const warn = jest.mocked(logMainProcessWarn).mockClear();
      expect(await rejection(rename(workspaceId, item.id))).toBeDefined();
      mockFs.failFlushOf = undefined;
      expect(await excluded(workspaceId)).toContain('renamed-item');
      // wt-2 keeps only the old ID (the CAN-8040 limit), and the refusal is
      // logged.
      expect(JSON.parse(readFileSync(second, 'utf8'))).toMatchObject({
        [field]: [item.id, ...others],
      });
      expect(warn).toHaveBeenCalledWith(
        '[shared-containers] failed to keep a failed rename excluded',
        expect.anything(),
      );
      // Items publish only from their origin worktree, wt-1, which excludes
      // the new ID; wt-2's gap would publish only an item that wt-2 owns.
      expect(await published(workspaceId)).toEqual([]);
    });

    it('reports a scope save as written once it is in place, even when the folder flush after it fails', async () => {
      const workspaceId = `${kind}-scope-flush`;
      await seedExcluded(workspaceId);
      const scopePath = getWorktreeShareFileScopePath(workspaceId, 'wt-1');
      const written = { count: 0 };
      mockFs.afterRenameTo = {
        path: scopePath,
        run: (): Promise<void> => {
          mockFs.failFlushOf = dirname(scopePath);
          return Promise.resolve();
        },
      };
      const error = await rejection(
        writeSharedContainerFileScope(
          workspaceId,
          'wt-1',
          {
            includedPaths: [],
            includedNoteIds: [],
            excludedNoteIds: ['kept-out'],
            includedPromptIds: [],
            excludedPromptIds: ['kept-out'],
          },
          {
            onWritten: () => {
              written.count += 1;
            },
          },
        ),
      );
      mockFs.failFlushOf = undefined;
      expectInjected(error);
      expect(mockFs.failedFlushes).toContain(dirname(scopePath));
      expect(written.count).toBe(1);
      expect(await excluded(workspaceId)).toEqual(['kept-out']);
    });

    it.each(RENAME_STEPS)(
      'never publishes an excluded item whose rename fails at %s, under either ID',
      async (step, fail) => {
        const workspaceId = `${kind}-excluded-${step.toLowerCase().replace(/ /g, '-')}`;
        const item = await seedExcluded(workspaceId);
        const dir = storeDir(kind, workspaceId);
        fail({
          dir,
          old: item.absolutePath,
          next: join(dir, 'renamed-item.md'),
          scope: getWorktreeShareFileScopePath(workspaceId, 'wt-1'),
        });

        expect(await rejection(rename(workspaceId, item.id))).toBeDefined();
        mockFs.failRenameTo = undefined;
        mockFs.failFileSyncIn = undefined;
        mockFs.failFlushOf = undefined;
        mockFs.failRmOf = undefined;
        expect(await published(workspaceId)).toEqual([]);
      },
    );
  },
);
