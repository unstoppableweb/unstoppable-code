import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// First import: its tsx worker_threads mock must be registered before any
// module loads node:worker_threads.
/**
 * Electron main's W5 storage admission, against a real data root and W5 store.
 * - CAN-4063: core.workspace.sourceChanges.apply admits storage, and a keyed
 *   apply the wire, before its injected Git port runs (recreated for the
 *   CAN-5940 source-change slice).
 * - CAN-4735: workspace CLAUDE.md and file-annotation writes pass the storage
 *   ownership admission. With the row daemon-owned (a test-only override of
 *   the runtime ownership table) every write is refused before the file is
 *   touched; while it is legacy they land, and each Electron create makes
 *   CLAUDE.md exclusively, syncs it, then flushes its folder.
 * - CAN-4735 7b-1: Electron main's annotation writes follow the
 *   file_annotations row: in process while it names Electron main; where it
 *   names the daemon, the window's write goes to the daemon, any other
 *   caller is refused core.annotation.daemonOwned before anything is
 *   written, a write the session loses answers outcome unknown, and a
 *   committed write is announced once.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type * as W5Storage from '../lib/w5-storage';
import type * as Fs from 'node:fs';
import {
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as CorePlatform from '@canopy/core-platform';
import type * as DaemonAccess from '../canopy-runtime/electron-daemon-access';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
// The rows a case overrides; `var`, since modules read the table while loading.
// eslint-disable-next-line no-var
var mockOwnership: readonly CoreStorage.StorageOwnershipRow[] | undefined;
// The host platform a case overrides; unset, the real one.
// eslint-disable-next-line no-var
var mockPlatform: 'darwin' | 'linux' | 'win32' | undefined;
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
jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return {
    ...actual,
    get STORAGE_OWNERSHIP(): readonly CoreStorage.StorageOwnershipRow[] {
      return mockOwnership ?? actual.STORAGE_OWNERSHIP;
    },
  };
});
// Opt-in per test: unset, main's daemon access is the real module.
// eslint-disable-next-line no-var
var mockDaemon:
  | {
      get: jest.Mock;
      filesContext: () => Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }>;
    }
  | undefined;
jest.mock('../canopy-runtime/electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../canopy-runtime/electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonConnections: (): unknown =>
      mockDaemon
        ? { get: mockDaemon.get }
        : actual.getElectronDaemonConnections(),
    getElectronDaemonFilesContext: (): Promise<unknown> =>
      mockDaemon
        ? mockDaemon.filesContext()
        : actual.getElectronDaemonFilesContext(),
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
  /** Every explicit open: its path and flags, in order. */
  opens: [] as Array<{ path: string; flags: unknown }>,
  /** Every finished rename: its source and target, in order. */
  renames: [] as Array<{ from: string; to: string }>,
  /** A file sync in this folder fails. */
  failFileSyncIn: undefined as string | undefined,
  /** Runs once, just before a rename onto `path`, and is awaited. */
  beforeRenameTo: undefined as
    | { path: string; run: () => Promise<void> }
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
  const { statSync } = jest.requireActual<typeof Fs>('node:fs');
  const sameRealm = (error: unknown): unknown =>
    typeof error === 'object' && error !== null && !(error instanceof Error)
      ? Object.assign(new Error(String(Reflect.get(error, 'message'))), error)
      : error;
  const touch = (args: readonly unknown[]): void => {
    for (const arg of args.slice(0, 2))
      if (typeof arg === 'string') mockFs.touched.push(arg);
  };
  const injected = (code: string): Error =>
    Object.assign(new Error(`${code}: injected`), { code });
  // The path each opened handle names, so a write through it is recorded.
  const handlePaths = new WeakMap<object, string>();
  const before: Record<string, (args: unknown[]) => Promise<void>> = {
    rename: async ([, target]) => {
      const hook = mockFs.beforeRenameTo;
      if (hook === undefined || hook.path !== target) return;
      mockFs.beforeRenameTo = undefined;
      await hook.run();
    },
  };
  const after: Record<string, (args: unknown[]) => void> = {
    writeFile: ([path, , options]) => {
      if (
        typeof path === 'string' &&
        typeof options === 'object' &&
        options !== null &&
        Reflect.get(options, 'flag') === 'wx'
      )
        mockFs.order.push({ op: 'create', path });
      const written =
        typeof path === 'object' && path !== null
          ? handlePaths.get(path)
          : undefined;
      if (written !== undefined)
        mockFs.order.push({ op: 'write', path: written });
    },
    rename: ([source, target]) => {
      if (typeof target === 'string')
        mockFs.order.push({ op: 'rename', path: target });
      if (typeof source === 'string' && typeof target === 'string')
        mockFs.renames.push({ from: source, to: target });
    },
  };
  const wrapped = Object.fromEntries(
    [
      'access',
      'copyFile',
      'link',
      'lstat',
      'mkdir',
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
          touch(args);
          try {
            await before[name]?.(args);
            const result: unknown = await Reflect.apply(original, actual, args);
            after[name]?.(args);
            return result;
          } catch (error) {
            throw sameRealm(error);
          }
        },
      ];
    }),
  );
  return {
    ...actual,
    ...wrapped,
    open: async (
      ...args: Parameters<typeof actual.open>
    ): ReturnType<typeof actual.open> => {
      touch(args);
      let handle: Awaited<ReturnType<typeof actual.open>>;
      try {
        handle = await actual.open(...args);
      } catch (error) {
        throw sameRealm(error);
      }
      const [path, flags] = args;
      if (typeof path !== 'string') return handle;
      mockFs.opens.push({ path, flags });
      if (flags === 'wx') mockFs.order.push({ op: 'create', path });
      handlePaths.set(handle, path);
      const folder = statSync(path).isDirectory();
      const sync = handle.sync.bind(handle);
      handle.sync = async (): Promise<void> => {
        if (!folder && mockFs.failFileSyncIn === dirname(path))
          throw injected('EIO');
        await sync();
        mockFs.order.push({ op: folder ? 'flush' : 'sync', path });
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
      return handle;
    },
  };
});
const mockOrder: string[] = [];
let mockAllowed = true;
jest.mock('../lib/w5-storage', () => {
  const actual = jest.requireActual<typeof W5Storage>('../lib/w5-storage');
  return {
    ...actual,
    withStorageAdmission: <T>(
      targets: Parameters<typeof actual.withStorageAdmission>[0],
      run: () => Promise<T>,
    ): Promise<T> => {
      mockOrder.push('admission');
      if (!mockAllowed) return Promise.reject(new Error('admission refused'));
      return actual.withStorageAdmission(targets, run);
    },
  };
});
jest.mock('../lib/project-worktree-runtime', () => ({
  startProjectWorktreePostCreateSetup: jest.fn(),
}));
jest.mock('../lib/workspace-worktree-runtime', () => ({
  startWorkspaceWorktreePostCreateSetup: jest.fn(),
  startWorkspaceRepoSetupAndDiscovery: jest.fn(),
}));
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { applySourceChanges } from '../lib/workspace-source-changes';
import * as git from '../lib/git';
import * as w5Store from '../lib/w5-commit-log-file-store';
import type { SourceChangeGit } from '../canopy-runtime/worker-git-worktree-adapter';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import type { MultiRepoSidebarItem } from '@canopy/desktop-shared/types';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  createCoreAnnotationAdapter,
  getDesktopAnnotationOperations,
  type CoreAnnotationAdapter,
} from '../canopy-runtime/core-annotation-adapter';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { getFileAnnotationsForIpc } from '../ipc/file-annotations';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { withDaemonAnnotationReads } from '../lib/daemon-annotation-reads-route';
import {
  CanopyClientError,
  decodeCanopyClientResponseError,
} from '@canopy/core-client';
import {
  ANNOTATION_INSTRUCTION_DEFINITIONS,
  ANNOTATION_QUERY_DEFINITIONS,
  encodeCanopyError,
  safeParseCanopySchema,
} from '@canopy/protocol/canopy-core';
import * as fileBrowserRoots from '../lib/file-browser-roots';
import * as desktopTelemetry from '../lib/desktop-telemetry';
import * as structureSignal from '../services/desktop-structure-signal';
import {
  getDataDir,
  getFileAnnotationsStateFilePath,
  getWorkspaceClaudeMdPath,
  getWorkspacesRootDir,
} from '../lib/paths';
import { __resetSidebarItemsStateForTests } from '../lib/sidebar-items';
import {
  createAndPersistNewMultiRepoWorkspace,
  createTemporaryMultiRepoWorkspace,
  registerBoundMultiRepoWorkspace,
  registerCloudProjectMultiRepoWorkspace,
} from '../lib/workspace-service';
let root: string;
let saved: NodeJS.ProcessEnv;
function json(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function command(path: string, args: string[]): void {
  execFileSync('git', ['-C', path, ...args], { stdio: 'pipe' });
}
let closeW5Store: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'source-w5-')));
  saved = { ...process.env };
  process.env.CANOPY_DATA_DIR = join(root, 'data');
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  mockOrder.length = 0;
  mockAllowed = true;
  mockOwnership = undefined;
  mockPlatform = undefined;
  mockDaemon = undefined;
  mockFs.touched.length = 0;
  mockFs.order.length = 0;
  mockFs.opens.length = 0;
  mockFs.renames.length = 0;
  mockFs.failFileSyncIn = undefined;
  mockFs.beforeRenameTo = undefined;
  mockFs.beforeWriteTo = undefined;
  closeW5Store = await installRoutedW5GoldenStore();
});
afterEach(async () => {
  await closeW5Store?.();
  await settleDetachedWork();
  Object.assign(process.env, saved);
  for (const key of Object.keys(process.env))
    if (!(key in saved)) delete process.env[key];
  jest.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
it.each(['project', 'workspace'] as const)(
  'CAN-4063 %s source apply refuses admission before touching its injected Git port',
  async (kind) => {
    const createWorktree = jest.fn(() => Promise.resolve('topic'));
    const injected: SourceChangeGit = {
      createWorktree,
      removeWorktree: jest.fn(),
      bestEffortPruneWorktrees: jest.fn(),
    };
    mockAllowed = false;
    const target = { mode: 'new' as const, existingWorktreeIds: [] };
    const result =
      kind === 'project'
        ? applySourceChanges({
            kind,
            source: 'project_settings',
            request: { projectId: 'workspace', target },
            getWindow: () => null,
            git: injected,
          })
        : applySourceChanges({
            kind,
            source: 'workspace_settings',
            request: { workspaceId: 'workspace', target },
            getWindow: () => null,
            git: injected,
          });
    await expect(result).rejects.toThrow('admission refused');
    expect(mockOrder).toEqual(['admission']);
    expect(createWorktree).not.toHaveBeenCalled();
    expect(injected.removeWorktree).not.toHaveBeenCalled();
    expect(injected.bestEffortPruneWorktrees).not.toHaveBeenCalled();
  },
);
it.each(['project', 'workspace'] as const)(
  'CAN-4063 %s source apply admits before creating a target through the injected port',
  async (kind) => {
    const source = join(root, 'repo');
    mkdirSync(source);
    command(source, ['init', '-qb', 'main']);
    command(source, ['config', 'user.name', 'Golden']);
    command(source, ['config', 'user.email', 'golden@example.com']);
    json(join(source, 'canopy.json'), { version: 1, repos: [] });
    writeFileSync(join(source, '.gitignore'), 'repos/\n');
    command(source, ['add', '.']);
    command(source, ['commit', '-qm', 'initial']);
    const type = kind === 'project' ? 'single-repo' : 'multi-repo';
    registerWorkspaceTypes(new Map([['workspace', type]]));
    json(join(root, 'data/workspaces/index.json'), {
      version: 1,
      workspaces: [{ id: 'workspace', name: 'Workspace', type }],
    });
    json(join(root, 'data/workspaces/workspace/workspace.json'), {
      version: 1,
      type,
      ...(kind === 'project'
        ? { repoPath: source }
        : { sourceRepoPath: source }),
      repos: [],
    });
    json(join(root, 'data/workspaces/workspace/worktrees.json'), {
      version: 1,
      worktrees: [],
    });
    const createWorktree = jest.fn(
      async (...args: Parameters<typeof git.createWorktree>) => {
        mockOrder.push('git');
        return git.createWorktree(...args);
      },
    );
    const injected: SourceChangeGit = {
      createWorktree,
      removeWorktree: git.removeWorktree,
      bestEffortPruneWorktrees: git.bestEffortPruneWorktrees,
    };
    const target = { mode: 'new' as const, existingWorktreeIds: [] };
    const response =
      kind === 'project'
        ? await applySourceChanges({
            kind,
            source: 'project_settings',
            request: { projectId: 'workspace', target },
            getWindow: () => null,
            git: injected,
          })
        : await applySourceChanges({
            kind,
            source: 'workspace_settings',
            request: { workspaceId: 'workspace', target },
            getWindow: () => null,
            git: injected,
          });
    expect(response.createdWorktree).toBe(true);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(mockOrder[0]).toBe('admission');
    expect(mockOrder.indexOf('git')).toBeGreaterThan(0);
  },
  // Match the source-change golden's real-Git/W5 budget. If this still times out,
  // investigate a stalled operation rather than increasing the budget again.
  30_000,
);

it.each(['project', 'workspace'] as const)(
  'CAN-4063 keyed %s source apply refuses wire admission before storage admission or Git',
  async (kind) => {
    const createWorktree = jest.fn(() => Promise.resolve('topic'));
    const removeWorktree = jest.fn();
    const bestEffortPruneWorktrees = jest.fn();
    const injected: SourceChangeGit = {
      createWorktree,
      removeWorktree,
      bestEffortPruneWorktrees,
    };
    const reserve = jest.fn(() => Promise.resolve());
    jest.spyOn(w5Store, 'getW5ReceiptStore').mockReturnValue({
      lookupReceipt: () => Promise.resolve({ status: 'none' }),
      reserve,
      releaseReservation: () => Promise.resolve(),
      markReservationRecoveryRequired: () => Promise.resolve(),
    });
    const wireCall = {
      caller: 'daemon:local-desktop-user:source-changes',
      admit: (): Promise<void> => {
        mockOrder.push('wire-admission');
        return Promise.reject(new Error('wire admission refused'));
      },
    };
    const target = { mode: 'new' as const, existingWorktreeIds: [] };
    const result =
      kind === 'project'
        ? applySourceChanges({
            kind,
            source: 'project_settings',
            request: { projectId: 'workspace', target },
            getWindow: () => null,
            git: injected,
            idempotencyKey: 'review-key',
            wireCall,
          })
        : applySourceChanges({
            kind,
            source: 'workspace_settings',
            request: { workspaceId: 'workspace', target },
            getWindow: () => null,
            git: injected,
            idempotencyKey: 'review-key',
            wireCall,
          });
    await expect(result).rejects.toThrow('wire admission refused');
    expect(mockOrder).toEqual(['wire-admission']);
    expect(reserve).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(bestEffortPruneWorktrees).not.toHaveBeenCalled();
  },
);

/** The daemon owns `id`'s row; every other row is as compiled. */
function setDaemonOwned(id: string): void {
  mockOwnership = jest
    .requireActual<typeof CoreStorage>('@canopy/core-runtime/storage')
    .STORAGE_OWNERSHIP.map(
      (row): CoreStorage.StorageOwnershipRow =>
        row.id === id
          ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
          : row,
    );
}

describe('workspace CLAUDE.md write admission (CAN-4735)', () => {
  const writer: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
  };
  let runtime: DesktopCanopyDispatcher;

  const titled = (key: string): string =>
    key.charAt(0).toUpperCase() + key.slice(1).replaceAll('-', ' ');

  /** A folder under the test root, outside the data root. */
  function folder(key: string): string {
    const path = join(root, 'folders', key);
    mkdirSync(path, { recursive: true });
    return path;
  }

  const temporaryCreate = (key: string): Promise<MultiRepoSidebarItem> => {
    const repoPath = folder(key);
    command(repoPath, ['init', '-q', '-b', 'main']);
    return createTemporaryMultiRepoWorkspace([
      { id: key, name: titled(key), repoPath },
    ]);
  };

  /** Each Electron create of a workspace's CLAUDE.md, by its real entry point. */
  const CREATES: Array<
    [string, (key: string) => Promise<MultiRepoSidebarItem>]
  > = [
    ['temporary', temporaryCreate],
    ['multi-repo', (key) => createAndPersistNewMultiRepoWorkspace(titled(key))],
    [
      'bound',
      (key) =>
        registerBoundMultiRepoWorkspace({
          path: folder(key),
          localWorkspaceId: key,
          owner: {
            type: 'organization',
            organizationId: randomUUID(),
            projectId: randomUUID(),
            instanceId: randomUUID(),
            bindingGeneration: 1,
          },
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
        }),
    ],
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

  const save = (file: string, content: string): Promise<unknown> =>
    runtime.instruction(
      'core.workspace.instructions.update',
      { workspaceId: basename(dirname(file)), content },
      { caller: writer },
    );

  /** A temporary workspace: the workspace-path save target, with its alias. */
  async function temporaryWorkspace(key: string): Promise<string> {
    const create = CREATES[0][1];
    const { id } = await create(key);
    return getWorkspaceClaudeMdPath(id);
  }

  const strays = (path: string): string[] =>
    readdirSync(path).filter((name) => name.endsWith('.write-tmp'));

  const later = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 200));

  const rejection = (write: Promise<unknown>): Promise<unknown> =>
    write.then(
      () => undefined,
      (error: unknown) => error,
    );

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

  beforeEach(() => {
    __resetSidebarItemsStateForTests();
    jest
      .spyOn(desktopTelemetry, 'recordWorkspaceCrudTelemetry')
      .mockImplementation(() => undefined);
    jest
      .spyOn(desktopTelemetry, 'recordWorktreeCrudTelemetry')
      .mockImplementation(() => undefined);
    jest
      .spyOn(structureSignal, 'scheduleDesktopStructureChanged')
      .mockImplementation(() => undefined);
    runtime = createDesktopRuntime();
    setDesktopCanopyRuntime(runtime);
  });

  afterEach(async () => {
    await settleDetachedWork();
    setDesktopCanopyRuntime(null);
    await runtime.shutdown();
  });

  it('refuses the save and every Electron create once the daemon owns the row, without touching CLAUDE.md, and admits them while it is legacy', async () => {
    const { id } = await temporaryCreate('refused-save');
    const file = getWorkspaceClaudeMdPath(id);
    const before = readFileSync(file, 'utf8');
    const holding = workspacesWithClaudeMd();
    setDaemonOwned('workspace_claude_md');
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

    mockOwnership = undefined;
    await save(file, '# Admitted');
    expect(readFileSync(file, 'utf8')).toBe('# Admitted');
    for (const [name, create] of CREATES) {
      const workspace = await create(`admitted-${name}`);
      expect(readFileSync(getWorkspaceClaudeMdPath(workspace.id), 'utf8')).toBe(
        getDefaultWorkspaceClaudeMd(workspace.name),
      );
    }
  }, 60_000);

  it.each(CREATES)(
    'a %s create makes CLAUDE.md exclusively, syncs it, then flushes its folder',
    async (name, create) => {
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
    60_000,
  );

  // CAN-9488: restored from workspace-claude-md-admission-golden (#12066).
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
    // The rename installs the synced sibling itself, not a copy of it.
    expect(mockFs.renames.filter(({ to }) => to === file)).toEqual([
      { from: temp, to: file },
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
      ['create', 'write', 'sync'],
    ],
    [
      'on Windows, each writing in place',
      'win32',
      ['write', 'sync', 'write', 'sync'],
      [],
    ],
  ] as const)(
    'runs two concurrent saves of one workspace one at a time %s',
    async (_how, platform, steps, heldSteps) => {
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
      // The first save is held at its last step until the test releases it,
      // so a second save that did not wait for it would make its sibling, or
      // write, meanwhile.
      let reached = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = {
        path: file,
        run: (): Promise<void> => {
          reached();
          return gate;
        },
      };
      if (platform === 'win32') mockFs.beforeWriteTo = hold;
      else mockFs.beforeRenameTo = hold;
      const folderSteps = (): string[] =>
        mockFs.order
          .filter(
            ({ path }) =>
              path === workspaceFolder || dirname(path) === workspaceFolder,
          )
          .map(({ op }) => op);
      const first = save(file, '# First');
      await held;
      const second = save(file, '# Second');
      try {
        // This only bounds the wait: a second save that does not wait for the
        // first has finished well before it.
        await Promise.race([rejection(second), later()]);
        expect(folderSteps()).toEqual(heldSteps);
      } finally {
        release();
      }
      await Promise.all([first, second]);
      expect(folderSteps()).toEqual(steps);
      expect(readFileSync(file, 'utf8')).toBe('# Second');
      if (platform === 'win32')
        expect(readFileSync(alias, 'utf8')).toBe('# Second');
    },
  );
});

describe('file annotation write admission (CAN-4735)', () => {
  // A platform where the daemon writes annotations, whatever the CI host.
  beforeEach(() => {
    mockPlatform = 'darwin';
  });
  const file = { kind: 'root', rootId: 'root', path: 'src/a.ts' } as const;
  const annotation = {
    id: 'note-1',
    repoId: 'root',
    filePath: 'src/a.ts',
    side: 'new',
    lineStart: 1,
    lineEnd: 1,
    kind: 'context',
    title: 'First note',
    body: 'Kept across the flip.',
  } as const;

  beforeEach(() => {
    const checkout: fileBrowserRoots.FileBrowserRoot = {
      repoId: 'root',
      repoName: 'root',
      absolutePath: join(root, 'checkout'),
      rootKind: 'git-repo',
      gitAware: false,
      excludedDescendantRoots: [],
    };
    jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockResolvedValue({
      roots: [checkout],
      rootMap: new Map([['root', checkout]]),
    });
  });

  it('reads a stored document back over file-annotations:get as core.annotation.document.get on the desktop dispatcher, still once the daemon owns file_annotations', async () => {
    const scope = { projectId: 'project-read', worktreeId: 'read' };
    await getDesktopAnnotationOperations().appendAnnotations({
      scope,
      file,
      annotations: [annotation],
      commentThreads: [],
    });
    setDaemonOwned('file_annotations');
    const runtime = createDesktopRuntime();
    try {
      // An unregistered project reads in process on every host.
      const document = await getFileAnnotationsForIpc(
        runtime,
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: [],
        },
        { ...scope, filePath: join(root, 'checkout', 'src', 'a.ts') },
      );
      expect(document).toMatchObject({
        filePath: join(root, 'checkout', 'src', 'a.ts'),
        revision: 1,
        annotations: [{ id: 'note-1', title: 'First note' }],
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it('refuses every write once the daemon owns file_annotations, without reading or changing the state file', async () => {
    const scope = { projectId: 'project-refused', worktreeId: 'refused' };
    const operations = getDesktopAnnotationOperations();
    await operations.appendAnnotations({
      scope,
      file,
      annotations: [annotation],
      commentThreads: [],
    });
    const statePath = getFileAnnotationsStateFilePath(
      scope.projectId,
      scope.worktreeId,
    );
    const before = readFileSync(statePath, 'utf8');
    setDaemonOwned('file_annotations');
    mockFs.touched.length = 0;

    const writes = [
      operations.appendAnnotations({
        scope,
        file,
        annotations: [{ ...annotation, id: 'note-2' }],
        commentThreads: [],
      }),
      operations.saveDocument({
        scope,
        document: { file, annotations: [], commentThreads: [] },
        baseCommentThreadIds: [],
      }),
      operations.dismissAnnotation({ scope, file, annotationId: 'note-1' }),
    ];
    for (const write of writes) {
      await expect(write).rejects.toBeInstanceOf(StorageWriteRefusedError);
      await expect(write).rejects.toMatchObject({
        namespaceId: 'file_annotations',
        writer: 'electron_main',
        reason: 'daemon_owned',
      });
    }
    // Not read, opened, statted or replaced for any refused write.
    expect(mockFs.touched.filter((path) => path === statePath)).toEqual([]);
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  });

  // Gate item 3: Windows keeps annotations with Electron main even where the
  // row names the daemon, so main's own write is still admitted there.
  it("admits a Windows host's own write where the row names the daemon", async () => {
    const scope = { projectId: 'project-windows', worktreeId: 'windows' };
    setDaemonOwned('file_annotations');
    mockPlatform = 'win32';
    await expect(
      getDesktopAnnotationOperations().appendAnnotations({
        scope,
        file,
        annotations: [annotation],
        commentThreads: [],
      }),
    ).resolves.toMatchObject({ document: { revision: 1 } });
  });

  // Windows skips the check only for the daemon_owned refusal.
  it("refuses a Windows host's write where the row takes file_annotations offline, changing nothing", async () => {
    const scope = { projectId: 'project-offline', worktreeId: 'offline' };
    const operations = getDesktopAnnotationOperations();
    await operations.appendAnnotations({
      scope,
      file,
      annotations: [annotation],
      commentThreads: [],
    });
    const statePath = getFileAnnotationsStateFilePath(
      scope.projectId,
      scope.worktreeId,
    );
    const before = readFileSync(statePath, 'utf8');
    mockOwnership = jest
      .requireActual<typeof CoreStorage>('@canopy/core-runtime/storage')
      .STORAGE_OWNERSHIP.map(
        (row): CoreStorage.StorageOwnershipRow =>
          row.id === 'file_annotations'
            ? { ...row, transitionOwner: 'offline' }
            : row,
      );
    mockPlatform = 'win32';
    await expect(
      operations.appendAnnotations({
        scope,
        file,
        annotations: [{ ...annotation, id: 'note-2' }],
        commentThreads: [],
      }),
    ).rejects.toMatchObject({
      name: 'StorageWriteRefusedError',
      namespaceId: 'file_annotations',
      writer: 'electron_main',
      reason: 'offline',
    });
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  });

  it("refuses every write to a state file the daemon's owner flip rewrote at version 2, changing nothing, and still reads it (7b-2)", async () => {
    const scope = { projectId: 'project-fenced', worktreeId: 'fenced' };
    const operations = getDesktopAnnotationOperations();
    await operations.appendAnnotations({
      scope,
      file,
      annotations: [annotation],
      commentThreads: [],
    });
    const statePath = getFileAnnotationsStateFilePath(
      scope.projectId,
      scope.worktreeId,
    );
    const fenced = JSON.stringify({
      ...JSON.parse(readFileSync(statePath, 'utf8')),
      version: 2,
    });
    writeFileSync(statePath, fenced);

    for (const write of [
      operations.appendAnnotations({
        scope,
        file,
        annotations: [{ ...annotation, id: 'note-2' }],
        commentThreads: [],
      }),
      operations.saveDocument({
        scope,
        document: { file, annotations: [], commentThreads: [] },
        baseCommentThreadIds: [],
      }),
      operations.dismissAnnotation({ scope, file, annotationId: 'note-1' }),
    ])
      await expect(write).rejects.toMatchObject({
        payload: {
          code: 'core.annotation.damagedState',
          details: { reason: 'DAMAGED_STATE' },
        },
      });
    expect(readFileSync(statePath, 'utf8')).toBe(fenced);
    await expect(
      operations.getDocument({ scope, file }),
    ).resolves.toMatchObject({
      document: {
        revision: 1,
        annotations: [{ id: 'note-1', title: 'First note' }],
      },
    });
  });
});

describe('annotation writes follow the file_annotations row (CAN-4735 7b-1)', () => {
  // A platform where the daemon writes annotations, whatever the CI host.
  beforeEach(() => {
    mockPlatform = 'darwin';
  });
  const SCOPE = { projectId: 'golden-project', worktreeId: 'golden-worktree' };
  const FILE = {
    kind: 'root',
    rootId: 'golden-project',
    path: 'a.ts',
  } as const;
  const SAVE = {
    scope: SCOPE,
    document: { file: FILE, annotations: [], commentThreads: [] },
    baseCommentThreadIds: [],
  };
  const SAVED = {
    document: { file: FILE, revision: 1, annotations: [], commentThreads: [] },
  };
  const roots = (): Promise<{ id: string; absolutePath: string }[]> =>
    Promise.resolve([{ id: 'golden-project', absolutePath: '/repo' }]);
  const WINDOW_CALLER: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.annotation.write'],
  };
  const AGENT_CALLER: CanopyCallerDescriptor = {
    ...WINDOW_CALLER,
    clientInstanceId: 'agent-action:chat-1',
    interfaceKind: 'mcp',
  };
  const context = (caller: unknown): CanopyHandlerContext =>
    ({ caller }) as unknown as CanopyHandlerContext;
  const settle = (call: unknown): Promise<unknown> =>
    Promise.resolve(call).then(
      (answer) => ({ answered: answer }),
      (refusal: unknown) => refusal,
    );

  /** A daemon session whose `instruction` answers as given. */
  function daemonSession(
    instruction: jest.Mock = jest.fn(() => Promise.resolve(SAVED)),
    signal: AbortSignal = new AbortController().signal,
  ): jest.Mock {
    mockDaemon = {
      get: jest.fn(() =>
        Promise.resolve({ client: { query: jest.fn(), instruction, signal } }),
      ),
      filesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({
          authorityId: 'local',
          canonicalDataRoot: getDataDir(),
        }),
    };
    return instruction;
  }

  const withSave = (save: jest.Mock): CoreAnnotationAdapter =>
    withDaemonAnnotationReads(
      {
        queries: {},
        instructions: { 'core.annotation.document.save': save },
      } as unknown as CoreAnnotationAdapter,
      roots,
    );

  it('writes in process, never opening a daemon session, while the row names Electron main', async () => {
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        SAVE,
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(inProcess).toHaveBeenCalledWith(SAVE, context(WINDOW_CALLER));
    expect(mockDaemon?.get).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
  });

  // Gate item 3: on Windows the window's write stays in process.
  it('writes in process on Windows, never opening a daemon session, even where the row names the daemon', async () => {
    setDaemonOwned('file_annotations');
    mockPlatform = 'win32';
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        SAVE,
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(inProcess).toHaveBeenCalledWith(SAVE, context(WINDOW_CALLER));
    expect(mockDaemon?.get).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
  });

  it.each([
    'core.annotation.document.save',
    'core.annotation.document.append',
    'core.annotation.document.dismiss',
    'core.annotation.thread.reply',
  ] as const)(
    "sends the renderer window's %s to the daemon where the row names it, writing nothing in process",
    async (name) => {
      setDaemonOwned('file_annotations');
      const instruction = daemonSession();
      const inProcess = jest.fn(() => Promise.resolve(SAVED));
      const routed = withDaemonAnnotationReads(
        {
          queries: {},
          instructions: {
            'core.annotation.document.save': inProcess,
            'core.annotation.document.append': inProcess,
            'core.annotation.document.dismiss': inProcess,
            'core.annotation.thread.reply': inProcess,
          },
        } as unknown as CoreAnnotationAdapter,
        roots,
      );
      const params = { ...SAVE, annotationId: 'a', threadId: 't', body: 'b' };
      await expect(
        routed.instructions[name](params as never, context(WINDOW_CALLER)),
      ).resolves.toEqual(SAVED);
      expect(instruction).toHaveBeenCalledWith(name, params);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['an agent action', AGENT_CALLER],
    [
      "a remote device's bridge",
      remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, [
        'core.annotation.write',
      ]),
    ],
    ['a context without a caller', undefined],
  ])(
    'refuses the save of %s with core.annotation.daemonOwned where the row names the daemon, before anything is written',
    async (_label, caller) => {
      setDaemonOwned('file_annotations');
      daemonSession();
      const inProcess = jest.fn(() => Promise.resolve(SAVED));
      expect(
        await settle(
          withSave(inProcess).instructions['core.annotation.document.save'](
            SAVE,
            context(caller),
          ),
        ),
      ).toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.annotation.daemonOwned',
          details: { reason: 'DAEMON_OWNED' },
          retry: { kind: 'never' },
        },
      });
      expect(inProcess).not.toHaveBeenCalled();
      expect(mockDaemon?.get).not.toHaveBeenCalled();
    },
  );

  it('answers outcome unknown, never a plain failure, when the session closes after the daemon received the save', async () => {
    setDaemonOwned('file_annotations');
    const closed = new AbortController();
    const instruction = daemonSession(
      jest.fn(() => {
        closed.abort();
        return Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The connection closed.',
            retry: { kind: 'same_request' },
          }),
        );
      }),
      closed.signal,
    );
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    expect(
      await settle(
        withSave(inProcess).instructions['core.annotation.document.save'](
          SAVE,
          context(WINDOW_CALLER),
        ),
      ),
    ).toMatchObject({
      payload: {
        code: 'core.annotation.outcomeUnknown',
        details: { reason: 'OUTCOME_UNKNOWN', effects: 'unknown' },
        retry: { kind: 'never' },
      },
    });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('announces a save the daemon committed once', async () => {
    setDaemonOwned('file_annotations');
    const instruction = daemonSession();
    const publish = jest.fn(() => Promise.resolve());
    await createCoreAnnotationAdapter({ publish }).instructions[
      'core.annotation.document.save'
    ](SAVE, context(WINDOW_CALLER));
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(SCOPE, SAVED.document);
  });

  it("surfaces a refused write as core.annotation.daemonOwned through main's dispatcher and core-client's decode, never internal", async () => {
    setDaemonOwned('file_annotations');
    daemonSession();
    const adapter = createCoreAnnotationAdapter({
      publish: jest.fn(() => Promise.resolve()),
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: ANNOTATION_QUERY_DEFINITIONS,
        instructions: ANNOTATION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: adapter.queries,
        instructions: adapter.instructions,
        streams: {},
      },
    });
    const error = await settle(
      dispatcher.instruction('core.annotation.document.save', SAVE, {
        caller: AGENT_CALLER,
      }),
    );
    expect(error).toBeInstanceOf(CanopyOperationError);
    if (!(error instanceof CanopyOperationError)) return;
    // core-client's exported decode of the wire error, then the declared-schema
    // check its private operationError runs (client.ts), which isn't exported.
    const decoded = decodeCanopyClientResponseError(encodeCanopyError(error));
    expect(decoded.payload).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.annotation.daemonOwned',
      details: { reason: 'DAEMON_OWNED' },
      retry: { kind: 'never' },
    });
    expect(
      safeParseCanopySchema(
        ANNOTATION_INSTRUCTION_DEFINITIONS['core.annotation.document.save']
          .error,
        decoded.payload,
      ).success,
    ).toBe(true);
    expect(mockDaemon?.get).not.toHaveBeenCalled();
  });
});
