import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// First import, as in every golden on this fixture: its tsx worker_threads
// mock must be registered before any module loads node:worker_threads.
/**
 * CAN-4735 PR 5: Electron main's writes of a workspace's own CLAUDE.md pass
 * the storage ownership admission and land durably. While the row stays
 * legacy every write goes ahead as before; with the owner set to the daemon
 * (a test-only override of the runtime ownership table) the save
 * (`core.workspace.instructions.update`) and the temporary, multi-repo, bound
 * and cloud-project creates are refused before CLAUDE.md is touched. A create
 * makes the file exclusively, syncs it, then flushes its folder; off Windows
 * a save syncs a sibling, renames it over the file, then flushes the folder,
 * and on Windows it writes the file in place, keeping its ACL and its
 * hard-linked AGENTS.md alias; one save of a workspace at a time. Each create
 * runs through its real entry point against a real data root, W5 store and
 * Git.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as Fs from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type * as CorePlatform from '@canopy/core-platform';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return { ...actual, STORAGE_OWNERSHIP: [...actual.STORAGE_OWNERSHIP] };
});

/** The host platform production code branches on; the real one when unset. */
let mockPlatform: 'linux' | 'win32' | undefined;
jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: (): ReturnType<
      typeof actual.hostPlatformOperatingSystem
    > => mockPlatform ?? actual.hostPlatformOperatingSystem(),
  };
});

/** The real file system, recording what it touches, syncs and flushes. */
const mockFs = {
  /** Every path a call reads, stats, opens, creates or removes. */
  touched: [] as string[],
  /** Exclusive creates, finished writes and syncs, renames and folder flushes, in order. */
  order: [] as Array<{
    op: 'create' | 'write' | 'sync' | 'rename' | 'flush';
    path: string;
  }>,
  /** A file sync in this folder fails. */
  failFileSyncIn: undefined as string | undefined,
  /** `access` checks only that a path exists, as on Windows, which ignores ACLs. */
  accessIgnoresPermissions: false,
  /** Runs once, just before a rename onto `path`, and is awaited. */
  beforeRenameTo: undefined as
    | { path: string; run: () => Promise<void> }
    | undefined,
  /** Every explicit open: its path and flags, in order. */
  opens: [] as Array<{ path: string; flags: unknown }>,
  /** Runs once, right after a file in this folder is synced. */
  afterFileSyncIn: undefined as { folder: string; run: () => void } | undefined,
  /** The first rename onto `path` runs this, then fails with `code`. */
  failFirstRenameTo: undefined as
    | { path: string; code: string; run: () => void }
    | undefined,
  /** Runs once, right after `path` is opened write-only. */
  afterWriteOnlyOpenOf: undefined as
    | { path: string; run: () => void }
    | undefined,
  /** Runs once, just before a handle opened on `path` writes it, and is awaited. */
  beforeWriteTo: undefined as
    | { path: string; run: () => Promise<void> }
    | undefined,
};

// Jest runs tests in a separate realm, so built-in fs errors fail production
// `instanceof Error` checks; they are rethrown as same-realm errors with the
// same fields, which is what Electron main sees.
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const { constants, statSync } = jest.requireActual<typeof Fs>('node:fs');
  const sameRealm = (error: unknown): unknown =>
    typeof error === 'object' && error !== null && !(error instanceof Error)
      ? Object.assign(new Error(String(Reflect.get(error, 'message'))), error)
      : error;
  const injected = (code: string): Error =>
    Object.assign(new Error(`${code}: injected`), { code });
  const flagOf = (options: unknown): unknown =>
    typeof options === 'object' && options !== null
      ? Reflect.get(options, 'flag')
      : undefined;
  // The path each opened handle names, so a write through it is recorded.
  const handlePaths = new WeakMap<object, string>();
  const before: Record<string, (args: unknown[]) => Promise<void>> = {
    rename: async ([, target]) => {
      const failing = mockFs.failFirstRenameTo;
      if (failing !== undefined && failing.path === target) {
        mockFs.failFirstRenameTo = undefined;
        failing.run();
        throw injected(failing.code);
      }
      const hook = mockFs.beforeRenameTo;
      if (hook === undefined || hook.path !== target) return;
      mockFs.beforeRenameTo = undefined;
      await hook.run();
    },
    writeFile: ([path, , options]) => {
      if (typeof path === 'string' && flagOf(options) === 'wx')
        mockFs.order.push({ op: 'create', path });
      return Promise.resolve();
    },
  };
  const after: Record<string, (args: unknown[], result: unknown) => void> = {
    writeFile: ([target]) => {
      const path =
        typeof target === 'object' && target !== null
          ? handlePaths.get(target)
          : undefined;
      if (path !== undefined) mockFs.order.push({ op: 'write', path });
    },
    rename: ([, target]) => {
      if (typeof target === 'string')
        mockFs.order.push({ op: 'rename', path: target });
    },
    open: ([path, flags], result) => {
      if (typeof path !== 'string') return;
      mockFs.opens.push({ path, flags });
      const swap = mockFs.afterWriteOnlyOpenOf;
      if (swap?.path === path && flags === constants.O_WRONLY) {
        mockFs.afterWriteOnlyOpenOf = undefined;
        swap.run();
      }
      if (flags === 'wx') mockFs.order.push({ op: 'create', path });
      const handle = result as FsPromises.FileHandle;
      handlePaths.set(handle, path);
      const folder = statSync(path).isDirectory();
      const sync = handle.sync.bind(handle);
      handle.sync = (): Promise<void> => {
        if (!folder && mockFs.failFileSyncIn === dirname(path))
          return Promise.reject(injected('EIO'));
        return sync().then(() => {
          mockFs.order.push({ op: folder ? 'flush' : 'sync', path });
          const hook = mockFs.afterFileSyncIn;
          if (folder || hook?.folder !== dirname(path)) return;
          mockFs.afterFileSyncIn = undefined;
          hook.run();
        });
      };
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (
        ...args: Parameters<typeof writeFile>
      ): Promise<void> => {
        const hook = mockFs.beforeWriteTo;
        if (hook?.path === path) {
          mockFs.beforeWriteTo = undefined;
          await hook.run();
        }
        await writeFile(...args);
        mockFs.order.push({ op: 'write', path });
      };
    },
  };
  const wrapped = Object.fromEntries(
    [
      'access',
      'copyFile',
      'link',
      'lstat',
      'mkdir',
      'open',
      'readFile',
      'readdir',
      'readlink',
      'realpath',
      'rename',
      'rm',
      'stat',
      'symlink',
      'unlink',
      'writeFile',
    ].map((name) => {
      const original: unknown = Reflect.get(actual, name);
      if (typeof original !== 'function') throw new Error(name);
      return [
        name,
        async (...args: unknown[]): Promise<unknown> => {
          for (const arg of args.slice(0, 2))
            if (typeof arg === 'string') mockFs.touched.push(arg);
          try {
            await before[name]?.(args);
            const result: unknown = await Reflect.apply(
              original,
              actual,
              name === 'access' && mockFs.accessIgnoresPermissions
                ? args.slice(0, 1)
                : args,
            );
            after[name]?.(args, result);
            return result;
          } catch (error) {
            throw sameRealm(error);
          }
        },
      ];
    }),
  );
  return { ...actual, ...wrapped };
});
jest.mock('../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));
jest.mock('../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../lib/desktop-telemetry', () => ({
  recordWorkspaceCrudTelemetry: jest.fn(),
  recordWorktreeCrudTelemetry: jest.fn(),
}));

import { CanopyOperationError } from '@canopy/core-runtime';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import type {
  MultiRepoSidebarItem,
  WorkspaceOwnerBinding,
} from '@canopy/desktop-shared/types';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  getWorkspaceClaudeMdPath,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspacesRootDir,
  getWorkspaceWorktreesFilePath,
} from '../lib/paths';
import { __resetSidebarItemsStateForTests } from '../lib/sidebar-items';
import {
  createAndPersistNewMultiRepoWorkspace,
  createTemporaryMultiRepoWorkspace,
  registerBoundMultiRepoWorkspace,
  registerCloudProjectMultiRepoWorkspace,
} from '../lib/workspace-service';

jest.setTimeout(60_000);

const writer: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.workspace.write'],
};

let dir: string;
let originalDataDir: string | undefined;
let runtime: DesktopCanopyDispatcher;
let closeW5Store: (() => Promise<void>) | undefined;

function setDaemonOwned(daemonOwned: boolean): void {
  const compiled = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  ).STORAGE_OWNERSHIP;
  const rows = jest.requireMock<{
    STORAGE_OWNERSHIP: CoreStorage.StorageOwnershipRow[];
  }>('@canopy/core-runtime/storage').STORAGE_OWNERSHIP;
  compiled.forEach((row, index) => {
    rows[index] =
      daemonOwned && row.id === 'workspace_claude_md'
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row;
  });
}

const titled = (key: string): string =>
  key.charAt(0).toUpperCase() + key.slice(1).replaceAll('-', ' ');

/** A folder under the test root, outside the data root. */
function folder(key: string): string {
  const path = join(dir, 'folders', key);
  mkdirSync(path, { recursive: true });
  return path;
}

const organizationOwner = (): WorkspaceOwnerBinding => ({
  type: 'organization',
  organizationId: randomUUID(),
  projectId: randomUUID(),
  instanceId: randomUUID(),
  bindingGeneration: 1,
});

const boundCreate = (
  key: string,
  owner: WorkspaceOwnerBinding,
): Promise<MultiRepoSidebarItem> =>
  registerBoundMultiRepoWorkspace({
    path: folder(key),
    localWorkspaceId: key,
    owner,
    name: titled(key),
    repositories: [
      {
        repository: {
          provider: 'github',
          host: 'github.com',
          owner: 'example',
          name: 'repo',
          providerRepoId: null,
          defaultBranch: 'main',
          verification: 'VERIFIED',
        },
        relativePath: 'repos/repo',
        validated: true,
      },
    ],
  });

/** Each Electron create of a workspace's CLAUDE.md, by its real entry point. */
const CREATES: Array<[string, (key: string) => Promise<MultiRepoSidebarItem>]> =
  [
    [
      'temporary',
      (key) => {
        const repoPath = folder(key);
        execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
        return createTemporaryMultiRepoWorkspace([
          { id: key, name: titled(key), repoPath },
        ]);
      },
    ],
    ['multi-repo', (key) => createAndPersistNewMultiRepoWorkspace(titled(key))],
    ['bound', (key) => boundCreate(key, organizationOwner())],
    [
      'cloud-project',
      (key) => {
        const path = folder(key);
        return registerCloudProjectMultiRepoWorkspace({
          path,
          localWorkspaceId: key,
          name: titled(key),
          repositories: [
            { id: 'repo', name: 'repo', repoPath: join(path, 'repos', 'repo') },
          ],
          suppressedRepoIds: [],
        });
      },
    ],
  ];

/** A temporary workspace: the workspace-path save target, with its alias. */
async function temporaryWorkspace(key: string): Promise<string> {
  const create = CREATES[0][1];
  const { id } = await create(key);
  return getWorkspaceClaudeMdPath(id);
}

const save = (file: string, content: string): Promise<unknown> =>
  runtime.instruction(
    'core.workspace.instructions.update',
    { workspaceId: basename(dirname(file)), content },
    { caller: writer },
  );

async function rejection(write: Promise<unknown>): Promise<unknown> {
  return write.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** The error a write failed with, through any dispatcher or create wrapper. */
function cause(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current instanceof StorageWriteRefusedError) return current;
    const next: unknown =
      current instanceof CanopyOperationError
        ? current.runtimeCause
        : current instanceof Error
          ? Reflect.get(current, 'cause')
          : undefined;
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

/** CLAUDE.md and AGENTS.md paths in workspace folders that a call touched. */
const touchedInstructions = (): string[] =>
  mockFs.touched.filter(
    (path) =>
      path.startsWith(getWorkspacesRootDir()) &&
      (basename(path) === 'CLAUDE.md' || basename(path) === 'AGENTS.md'),
  );

/** Every workspace folder that holds a CLAUDE.md. */
const workspacesWithClaudeMd = (): string[] =>
  readdirSync(getWorkspacesRootDir()).filter((id) =>
    existsSync(join(getWorkspacesRootDir(), id, 'CLAUDE.md')),
  );

const strays = (path: string): string[] =>
  readdirSync(path).filter((name) => name.endsWith('.write-tmp'));

const later = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 25));

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-claude-md-')));
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = join(dir, 'data-0');
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
});

let run = 0;
beforeEach(async () => {
  // A fresh data root per case: a refused create keeps its reservation.
  run += 1;
  process.env.CANOPY_DATA_DIR = join(dir, `data-${run}`);
  __resetSidebarItemsStateForTests();
  closeW5Store = await installRoutedW5GoldenStore();
});

afterEach(async () => {
  setDaemonOwned(false);
  mockPlatform = undefined;
  mockFs.failFileSyncIn = undefined;
  mockFs.accessIgnoresPermissions = false;
  mockFs.beforeRenameTo = undefined;
  mockFs.beforeWriteTo = undefined;
  mockFs.afterWriteOnlyOpenOf = undefined;
  mockFs.afterFileSyncIn = undefined;
  mockFs.failFirstRenameTo = undefined;
  await closeW5Store?.();
});

afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('workspace CLAUDE.md write admission', () => {
  it('refuses the save and every Electron create once the daemon owns the row, without touching CLAUDE.md, and admits them while it is legacy', async () => {
    const file = await temporaryWorkspace('refused-save');
    const before = readFileSync(file, 'utf8');
    const holding = workspacesWithClaudeMd();
    setDaemonOwned(true);
    mockFs.touched.length = 0;

    const writes: Array<[string, () => Promise<unknown>]> = [
      ['save', () => save(file, '# Refused')],
      ...CREATES.map(([name, create]): [string, () => Promise<unknown>] => [
        name,
        () => create(`refused-${name}`),
      ]),
    ];
    for (const [name, write] of writes) {
      const error = cause(await rejection(write()));
      expect({
        name,
        refused: error instanceof StorageWriteRefusedError,
      }).toEqual({ name, refused: true });
      expect(error).toMatchObject({
        namespaceId: 'workspace_claude_md',
        writer: 'electron_main',
        reason: 'daemon_owned',
      });
    }
    expect(touchedInstructions()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(workspacesWithClaudeMd()).toEqual(holding);

    setDaemonOwned(false);
    await save(file, '# Admitted');
    expect(readFileSync(file, 'utf8')).toBe('# Admitted');
    for (const [name, create] of CREATES) {
      const workspace = await create(`admitted-${name}`);
      expect(readFileSync(getWorkspaceClaudeMdPath(workspace.id), 'utf8')).toBe(
        getDefaultWorkspaceClaudeMd(workspace.name),
      );
    }
  });

  it.each(CREATES)(
    'a %s create makes CLAUDE.md exclusively, syncs it, then flushes its folder',
    async (name, create) => {
      mockFs.order.length = 0;
      mockFs.opens.length = 0;
      const workspace = await create(`durable-${name}`);
      const file = getWorkspaceClaudeMdPath(workspace.id);
      const at = (op: string, path: string, from = 0): number => {
        const index = mockFs.order.findIndex(
          (step, position) =>
            position >= from && step.op === op && step.path === path,
        );
        // A missing step must fail here, not pass an ordering check as -1.
        expect({ op, path, index }).not.toEqual({ op, path, index: -1 });
        return index;
      };
      const created = at('create', file);
      const synced = at('sync', file);
      expect(synced).toBeGreaterThan(created);
      expect(at('flush', dirname(file), synced)).toBeGreaterThan(synced);
      expect(
        mockFs.order.filter(({ op, path }) => op === 'rename' && path === file),
      ).toEqual([]);
      // It is synced through a write-only handle; no read access is needed.
      expect(
        mockFs.opens
          .filter(({ path }) => path === file)
          .map(({ flags }) => flags),
      ).toEqual([constants.O_WRONLY]);
      expect(readFileSync(file, 'utf8')).toBe(
        getDefaultWorkspaceClaudeMd(workspace.name),
      );
    },
  );

  it('off Windows a save syncs a sibling, renames it over CLAUDE.md, then flushes the folder', async () => {
    const file = await temporaryWorkspace('durable-save');
    const workspaceFolder = dirname(file);
    mockPlatform = 'linux';
    mockFs.order.length = 0;
    await save(file, '# Durable');
    const temp = mockFs.order.find(
      ({ op, path }) => op === 'create' && dirname(path) === workspaceFolder,
    )?.path;
    expect(temp).toBeDefined();
    expect(
      mockFs.order.filter(
        ({ path }) =>
          path === temp || path === file || path === workspaceFolder,
      ),
    ).toEqual([
      { op: 'create', path: temp },
      { op: 'write', path: temp },
      { op: 'sync', path: temp },
      { op: 'rename', path: file },
      { op: 'flush', path: workspaceFolder },
    ]);
    expect(readFileSync(file, 'utf8')).toBe('# Durable');
    expect(strays(workspaceFolder)).toEqual([]);
  });

  it('off Windows a save whose sibling cannot be synced fails and leaves the old CLAUDE.md, with no sibling left', async () => {
    const file = await temporaryWorkspace('save-sync-fails');
    const before = readFileSync(file, 'utf8');
    mockPlatform = 'linux';
    mockFs.failFileSyncIn = dirname(file);
    const error = cause(await rejection(save(file, '# Lost')));
    expect(Reflect.get(Object(error), 'code')).toBe('EIO');
    expect(String(error)).toContain('EIO: injected');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(strays(dirname(file))).toEqual([]);
  });

  it('on Windows a save writes CLAUDE.md in place, so its hard-linked AGENTS.md alias has the saved text', async () => {
    const file = await temporaryWorkspace('windows-save');
    const alias = join(dirname(file), 'AGENTS.md');
    // The alias a Windows create makes: a hard link to CLAUDE.md.
    rmSync(alias);
    linkSync(file, alias);
    mockPlatform = 'win32';
    await save(file, '# Saved on Windows');
    expect(readFileSync(alias, 'utf8')).toBe('# Saved on Windows');
    expect(lstatSync(alias).ino).toBe(lstatSync(file).ino);
  });

  it('on Windows a save leaves an AGENTS.md that is not a regular file as it is', async () => {
    const file = await temporaryWorkspace('windows-alias-folder');
    const alias = join(dirname(file), 'AGENTS.md');
    rmSync(alias);
    mkdirSync(alias);
    writeFileSync(join(alias, 'kept.md'), '# Kept');
    mockPlatform = 'win32';
    await save(file, '# Saved');
    expect(readFileSync(file, 'utf8')).toBe('# Saved');
    expect(lstatSync(alias).isDirectory()).toBe(true);
    expect(readFileSync(join(alias, 'kept.md'), 'utf8')).toBe('# Kept');
  });

  it('on Windows a save keeps the same CLAUDE.md, and so its ACL, writing it in place with no sibling or rename', async () => {
    const file = await temporaryWorkspace('windows-in-place');
    const workspaceFolder = dirname(file);
    const inode = lstatSync(file).ino;
    mockPlatform = 'win32';
    mockFs.order.length = 0;
    await save(file, '# In place');
    expect(lstatSync(file).ino).toBe(inode);
    expect(readFileSync(file, 'utf8')).toBe('# In place');
    expect(
      mockFs.order.filter(
        ({ path }) =>
          path === workspaceFolder || dirname(path) === workspaceFolder,
      ),
    ).toEqual([
      { op: 'write', path: file },
      { op: 'sync', path: file },
    ]);
    expect(strays(workspaceFolder)).toEqual([]);
  });

  const unlessRootOrWindows =
    process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;

  unlessRootOrWindows(
    'refuses a save over a read-only CLAUDE.md before anything is written',
    async () => {
      const file = await temporaryWorkspace('read-only-save');
      const before = readFileSync(file, 'utf8');
      chmodSync(file, 0o444);
      try {
        const error = cause(await rejection(save(file, '# Refused')));
        expect(Reflect.get(Object(error), 'code')).toBe('EACCES');
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(statSync(file).mode & 0o777).toBe(0o444);
        expect(strays(dirname(file))).toEqual([]);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  unlessRootOrWindows(
    'on Windows a save over a CLAUDE.md symbolic link replaces the link and leaves its target as it was',
    async () => {
      const file = await temporaryWorkspace('windows-symlink');
      const target = join(dir, `symlink-target-${randomUUID()}.md`);
      writeFileSync(target, '# Target');
      rmSync(file);
      symlinkSync(target, file);
      mockPlatform = 'win32';
      await save(file, '# Saved');
      expect(readFileSync(target, 'utf8')).toBe('# Target');
      expect(lstatSync(file).isSymbolicLink()).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('# Saved');
      expect(strays(dirname(file))).toEqual([]);
    },
  );

  unlessRootOrWindows(
    'on Windows a save whose CLAUDE.md is swapped for another file after the open replaces the new one and leaves the opened one as it was',
    async () => {
      const file = await temporaryWorkspace('windows-swapped');
      const moved = join(dir, `swapped-out-${randomUUID()}.md`);
      const before = readFileSync(file, 'utf8');
      mockPlatform = 'win32';
      mockFs.afterWriteOnlyOpenOf = {
        path: file,
        run: (): void => {
          renameSync(file, moved);
          writeFileSync(file, '# Swapped in');
        },
      };
      await save(file, '# Saved');
      expect(readFileSync(moved, 'utf8')).toBe(before);
      expect(readFileSync(file, 'utf8')).toBe('# Saved');
      expect(strays(dirname(file))).toEqual([]);
    },
  );

  unlessRootOrWindows(
    'saves over a CLAUDE.md that can be written but not read, as the in-place write did',
    async () => {
      const file = await temporaryWorkspace('write-only-save');
      chmodSync(file, 0o200);
      try {
        await save(file, '# Saved write-only');
      } finally {
        chmodSync(file, 0o644);
      }
      expect(readFileSync(file, 'utf8')).toBe('# Saved write-only');
      expect(strays(dirname(file))).toEqual([]);
    },
  );

  unlessRootOrWindows(
    'off Windows refuses a save whose CLAUDE.md is swapped for a read-only file while its sibling is written, leaving that file as it was',
    async () => {
      const file = await temporaryWorkspace('read-only-swapped-in');
      mockPlatform = 'linux';
      mockFs.afterFileSyncIn = {
        folder: dirname(file),
        run: (): void => {
          rmSync(file);
          writeFileSync(file, '# Read-only');
          chmodSync(file, 0o444);
        },
      };
      try {
        const error = cause(await rejection(save(file, '# Refused')));
        expect(Reflect.get(Object(error), 'code')).toBe('EACCES');
        expect(readFileSync(file, 'utf8')).toBe('# Read-only');
        expect(statSync(file).mode & 0o777).toBe(0o444);
        expect(strays(dirname(file))).toEqual([]);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  unlessRootOrWindows(
    'off Windows refuses a save whose CLAUDE.md becomes read-only while its first rename is retried, leaving it as it was',
    async () => {
      const file = await temporaryWorkspace('read-only-on-retry');
      const before = readFileSync(file, 'utf8');
      mockPlatform = 'linux';
      mockFs.failFirstRenameTo = {
        path: file,
        code: 'EBUSY',
        run: (): void => chmodSync(file, 0o444),
      };
      try {
        const error = cause(await rejection(save(file, '# Refused')));
        expect(Reflect.get(Object(error), 'code')).toBe('EACCES');
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(statSync(file).mode & 0o777).toBe(0o444);
        expect(strays(dirname(file))).toEqual([]);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  unlessRootOrWindows(
    'off Windows refuses a save whose CLAUDE.md permissions change while its sibling is written, leaving the file and its mode as they were',
    async () => {
      const file = await temporaryWorkspace('mode-changed');
      const before = readFileSync(file, 'utf8');
      chmodSync(file, 0o644);
      mockPlatform = 'linux';
      mockFs.afterFileSyncIn = {
        folder: dirname(file),
        run: (): void => chmodSync(file, 0o600),
      };
      const error = cause(await rejection(save(file, '# Refused')));
      expect(Reflect.get(Object(error), 'code')).toBe('EAGAIN');
      expect(String(error)).toContain(
        'CLAUDE.md changed while it was being saved; save again.',
      );
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(strays(dirname(file))).toEqual([]);
    },
  );

  unlessRootOrWindows(
    'refuses a save over a CLAUDE.md it may not write even when fs.access would allow it, as on Windows with an ACL',
    async () => {
      const file = await temporaryWorkspace('acl-save');
      const before = readFileSync(file, 'utf8');
      chmodSync(file, 0o444);
      mockFs.accessIgnoresPermissions = true;
      try {
        const error = cause(await rejection(save(file, '# Refused')));
        expect(Reflect.get(Object(error), 'code')).toBe('EACCES');
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(statSync(file).mode & 0o777).toBe(0o444);
        expect(strays(dirname(file))).toEqual([]);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  unlessRootOrWindows(
    'refuses a bound create that adopts an orphan folder whose CLAUDE.md is read-only, leaving it as it was',
    async () => {
      const key = 'orphan-read-only';
      const owner = organizationOwner();
      // An orphan a bound create reclaims: its manifest and worktree list,
      // with a CLAUDE.md already there.
      mkdirSync(getWorkspaceDir(key), { recursive: true });
      writeFileSync(
        getWorkspaceConfigPath(key),
        JSON.stringify({
          version: 1,
          type: 'multi-repo',
          repos: [],
          sourceRepoPath: folder(key),
          owner,
        }),
      );
      writeFileSync(
        getWorkspaceWorktreesFilePath(key),
        JSON.stringify({ version: 1, worktrees: [] }),
      );
      const file = getWorkspaceClaudeMdPath(key);
      writeFileSync(file, '# Kept\n');
      chmodSync(file, 0o444);
      try {
        const error = cause(await rejection(boundCreate(key, owner)));
        expect(Reflect.get(Object(error), 'code')).toBe('EACCES');
        expect(readFileSync(file, 'utf8')).toBe('# Kept\n');
        expect(statSync(file).mode & 0o777).toBe(0o444);
        expect(strays(dirname(file))).toEqual([]);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  it.each([
    [
      'off Windows, each syncing a sibling and renaming it',
      'linux',
      [
        'create',
        'write',
        'sync',
        'rename',
        'flush',
        'create',
        'write',
        'sync',
        'rename',
        'flush',
      ],
    ],
    [
      'on Windows, each writing in place',
      'win32',
      ['write', 'sync', 'write', 'sync'],
    ],
  ] as const)(
    'runs two concurrent saves of one workspace one at a time %s',
    async (_how, platform, steps) => {
      const file = await temporaryWorkspace(`serialized-save-${platform}`);
      const workspaceFolder = dirname(file);
      const alias = join(workspaceFolder, 'AGENTS.md');
      // The alias a Windows create makes: a hard link to CLAUDE.md.
      if (platform === 'win32') {
        rmSync(alias);
        linkSync(file, alias);
      }
      mockPlatform = platform;
      mockFs.order.length = 0;
      // The first save's last step waits, so a second save that did not wait
      // for the first would make its sibling, or write, before it.
      if (platform === 'win32')
        mockFs.beforeWriteTo = { path: file, run: later };
      else mockFs.beforeRenameTo = { path: file, run: later };
      await Promise.all([save(file, '# First'), save(file, '# Second')]);
      expect(
        mockFs.order
          .filter(
            ({ path }) =>
              path === workspaceFolder || dirname(path) === workspaceFolder,
          )
          .map(({ op }) => op),
      ).toEqual(steps);
      expect(readFileSync(file, 'utf8')).toBe('# Second');
      if (platform === 'win32')
        expect(readFileSync(alias, 'utf8')).toBe('# Second');
    },
  );
});
