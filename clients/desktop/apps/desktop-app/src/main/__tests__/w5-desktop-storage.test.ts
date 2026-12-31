import type * as GitProvisioningFixture from './fixtures/git-provisioning';
jest.mock('../canopy-runtime/daemon-git-provisioning-route', () =>
  jest.requireActual<typeof GitProvisioningFixture>(
    './fixtures/git-provisioning',
  ),
);
import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { registerWorkspaceImportRouteSuite } from './workspace-import-daemon-route-suite';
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
 *   names the daemon, every caller main admits with the write grant (the
 *   window, the agent comment tools, an agent action, a remote device's
 *   bridge) writes on the daemon through main's writer session; a caller
 *   without that grant, or without a caller, and a write naming a file
 *   outside the project's folders (core.annotation.hostFile) are refused
 *   before anything is sent; no daemon session is an unavailable failure,
 *   never an in-process write; a write the session loses answers outcome
 *   unknown, and a committed write is announced once.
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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 as win32Path } from 'node:path';
import type * as CoreAnnotations from '@canopy/core-runtime/node/annotations';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as CorePlatform from '@canopy/core-platform';
import type * as DaemonAccess from '../canopy-runtime/electron-daemon-access';
import type {
  AnnotationCommentThread,
  AnnotationEntityPath,
  CanopyCallerDescriptor,
  FileAnnotation,
} from '@canopy/protocol/canopy-core';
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
  /** Fails the next renames onto `path` with each errno code in order. */
  failRenamesTo: undefined as { path: string; codes: string[] } | undefined,
  /** Fails the next `rm` calls whose path matches `pattern`. */
  failRmMatching: undefined as { pattern: RegExp; codes: string[] } | undefined,
  /** Simulates Windows `r+` directory open on POSIX hosts while recording `r+`. */
  allowDirWriteOpen: false,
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
      if (hook !== undefined && hook.path === target) {
        mockFs.beforeRenameTo = undefined;
        await hook.run();
      }
      const fail = mockFs.failRenamesTo;
      if (fail !== undefined && fail.path === target && fail.codes.length > 0) {
        const nextCode = fail.codes.shift();
        if (nextCode !== undefined) throw injected(nextCode);
      }
    },
    rm: ([target]): Promise<void> => {
      const fail = mockFs.failRmMatching;
      if (
        fail !== undefined &&
        typeof target === 'string' &&
        fail.pattern.test(target) &&
        fail.codes.length > 0
      ) {
        const nextCode = fail.codes.shift();
        if (nextCode !== undefined) return Promise.reject(injected(nextCode));
      }
      return Promise.resolve();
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
      const [path, flags] = args;
      const emulateWinDirOpen =
        mockFs.allowDirWriteOpen &&
        typeof path === 'string' &&
        flags === 'r+' &&
        ((): boolean => {
          try {
            return statSync(path).isDirectory();
          } catch {
            return false;
          }
        })();
      let handle: Awaited<ReturnType<typeof actual.open>>;
      try {
        handle = emulateWinDirOpen
          ? await actual.open(path, 'r')
          : await actual.open(...args);
      } catch (error) {
        throw sameRealm(error);
      }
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
  type CanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import {
  IPC_CHANNELS,
  type FileAnnotationDocument,
  type MultiRepoSidebarItem,
  type ReviewCommentThread,
} from '@canopy/desktop-shared/types';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  createCoreAnnotationAdapter,
  getDesktopAnnotationOperations,
  readAnnotationFileRoots,
  type CoreAnnotationAdapter,
} from '../canopy-runtime/core-annotation-adapter';
import {
  createAnnotationOperations,
  createAnnotationPathProjection,
  createFileAnnotationEngine,
} from '@canopy/core-runtime/node/annotations';
import { activateFileAnnotationsOwnerFlip } from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import { readIndexedProjects } from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import {
  appendFileAnnotationsForIpc,
  dismissFileAnnotationForIpc,
  getFileAnnotationsForIpc,
  saveFileAnnotationsForIpc,
} from '../ipc/file-annotations';
import { toIpcRejection } from '../ipc/app-error-rejection';
import * as preloadAppErrors from '../../preload/ipc-app-errors';
import {
  acknowledge,
  dismissSessionAnnotation,
  flush,
  markFileCommentsSubmitted,
  prepareFileCommentSubmit,
  receiveFileAnnotationUpdate,
  type CommentSession,
  type FileCommentRefusal,
} from '../../renderer/src/components/chat/useFileComments';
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
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  readFileCommentThreads,
  respondToFileComment,
} from '../canopy-tools/file-comment-core-client';
import { respondToFileCommentInSession } from '../canopy-tools/session-runtime';
import * as fileBrowserRoots from '../lib/file-browser-roots';
import * as daemonWriterRow from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import * as desktopTelemetry from '../lib/desktop-telemetry';
import * as mainProcessLogging from '../lib/main-process-logging';
import * as windowSend from '../lib/window-send';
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
/** The workspace index on disk, listing `ids`. */
function indexOnDisk(
  ids: readonly string[],
  path = join(getDataDir(), 'workspaces', 'index.json'),
): void {
  json(path, {
    version: 1,
    workspaces: ids.map((id) => ({
      id,
      name: id,
      type: 'single-repo',
      color: '#fff',
    })),
  });
}
/** An index whose `project-late` row can't be read (it has no color). */
function partialIndexOnDisk(): void {
  json(join(getDataDir(), 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: 'project-other',
        name: 'other',
        type: 'single-repo',
        color: '#fff',
      },
      { id: 'project-late', name: 'late', type: 'single-repo' },
    ],
  });
}
/** The index as a link out of the data root, to one that lists `ids`. */
function linkedIndexOnDisk(ids: readonly string[] = []): void {
  const outside = join(root, 'outside', 'index.json');
  indexOnDisk(ids, outside);
  mkdirSync(join(getDataDir(), 'workspaces'), { recursive: true });
  symlinkSync(outside, join(getDataDir(), 'workspaces', 'index.json'));
}
/**
 * The linked-index case, only where the reader can refuse a link: Windows has
 * no O_NOFOLLOW, and the daemon writes no annotations there.
 */
function linkedIndexCase(ids: readonly string[] = []): [string, () => void][] {
  return constants.O_NOFOLLOW === undefined
    ? []
    : [['is a link out of the root', (): void => linkedIndexOnDisk(ids)]];
}
/** An index that lists `project-late` beside `row`. */
function lateIndexBeside(row: Record<string, string>): void {
  json(join(getDataDir(), 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      { id: 'project-late', name: 'late', type: 'single-repo', color: '#fff' },
      row,
    ],
  });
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
  mockFs.failRenamesTo = undefined;
  mockFs.failRmMatching = undefined;
  mockFs.allowDirWriteOpen = false;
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

/** Electron main owns `id`'s row, as before its turn-on; every other row is as compiled. */
function setLegacyOwned(id: string): void {
  mockOwnership = jest
    .requireActual<typeof CoreStorage>('@canopy/core-runtime/storage')
    .STORAGE_OWNERSHIP.map(
      (row): CoreStorage.StorageOwnershipRow =>
        row.id === id
          ? {
              ...row,
              transitionOwner: 'legacy',
              currentWriters: ['electron_main'],
            }
          : row,
    );
}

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
          copyRepositories: [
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
              name: 'repo',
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
    // It creates a workspace (git init included) before the two saves, which
    // a busy CI shard can push past the default 5 s, like the creates above.
    60_000,
  );
});

describe('file annotation write admission (CAN-4735)', () => {
  // A platform where the daemon writes annotations, whatever the CI host.
  beforeEach(() => {
    mockPlatform = 'darwin';
    // Each row starts from the row before the turn-on and hands it on itself.
    setLegacyOwned('file_annotations');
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
    // A saved project's scope, which the daemon serves.
    registerWorkspaceTypes(new Map([[scope.projectId, 'single-repo']]));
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

  // Writes follow reads: the daemon never serves the app's own scopes, so
  // main keeps writing them, and the flip leaves their files at version 1.
  it("admits main's own write to an app-managed chat's scope where the row names the daemon", async () => {
    const scope = {
      projectId: CODE_REVIEW_CHAT_PROJECT_ID,
      worktreeId: 'review',
    };
    setDaemonOwned('file_annotations');
    await expect(
      getDesktopAnnotationOperations().appendAnnotations({
        scope,
        file,
        annotations: [annotation],
        commentThreads: [],
      }),
    ).resolves.toMatchObject({ document: { revision: 1 } });
  });

  // Main's list may predate a project another client saved: the index on
  // disk decides, and one it can't read leaves the scope to the daemon.
  it.each([
    ['lists it', (): void => indexOnDisk(['project-late'])],
    ...linkedIndexCase(),
    ["has a row for it main can't read", (): void => partialIndexOnDisk()],
  ])(
    "refuses main's own write to a project main's list doesn't have yet when the workspace index %s, where the row names the daemon",
    async (_state, index) => {
      const scope = { projectId: 'project-late', worktreeId: 'late' };
      registerWorkspaceTypes(new Map());
      index();
      setDaemonOwned('file_annotations');
      await expect(
        getDesktopAnnotationOperations().appendAnnotations({
          scope,
          file,
          annotations: [annotation],
          commentThreads: [],
        }),
      ).rejects.toMatchObject({
        name: 'StorageWriteRefusedError',
        namespaceId: 'file_annotations',
        writer: 'electron_main',
        reason: 'daemon_owned',
      });
      expect(
        existsSync(
          getFileAnnotationsStateFilePath(scope.projectId, scope.worktreeId),
        ),
      ).toBe(false);
    },
  );

  // As the daemon's host does: main's own write to a scope the daemon
  // doesn't serve never goes through a linked folder out of the root.
  it("refuses main's own write to a scope the daemon doesn't serve, writing nothing outside, when its worktree folder is a link out of the root, where the row names the daemon", async () => {
    const scope = { projectId: 'project-linked', worktreeId: 'linked' };
    const statePath = getFileAnnotationsStateFilePath(
      scope.projectId,
      scope.worktreeId,
    );
    const outside = join(root, 'outside-worktree');
    mkdirSync(outside, { recursive: true });
    mkdirSync(dirname(dirname(statePath)), { recursive: true });
    symlinkSync(outside, dirname(statePath));
    setDaemonOwned('file_annotations');
    await expect(
      getDesktopAnnotationOperations().appendAnnotations({
        scope,
        file,
        annotations: [annotation],
        commentThreads: [],
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(readdirSync(outside)).toEqual([]);
  });

  // CAN-9905: Windows routes daemon-served annotations through core-daemon
  // alongside macOS and Linux, so main refuses its own in-process write once
  // the row names the daemon.
  it("refuses a Windows host's own in-process write for a daemon-served scope where the row names the daemon", async () => {
    const scope = { projectId: 'project-windows', worktreeId: 'windows' };
    registerWorkspaceTypes(new Map([[scope.projectId, 'single-repo']]));
    setDaemonOwned('file_annotations');
    mockPlatform = 'win32';
    await expect(
      getDesktopAnnotationOperations().appendAnnotations({
        scope,
        file,
        annotations: [annotation],
        commentThreads: [],
      }),
    ).rejects.toMatchObject({
      name: 'StorageWriteRefusedError',
      namespaceId: 'file_annotations',
      writer: 'electron_main',
      reason: 'daemon_owned',
    });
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

  describe("the file viewer's comments over main's refusal (CAN-9927)", () => {
    const WINDOW: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [],
    };
    const scope = { projectId: 'project-viewer', worktreeId: 'viewer' };
    // Outside the project's folders: only main resolves its host handle.
    const outside = (): string => join(root, 'elsewhere', 'notes.md');
    const thread: ReviewCommentThread = {
      id: 'thread-1',
      status: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
      anchor: { source: 'code', filePath: 'notes.md', quote: '', view: 'file' },
      anchorState: 'matched',
      comments: [
        {
          id: 'comment-1',
          author: 'user',
          body: 'First',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    };
    let runtime: ReturnType<typeof createDesktopRuntime>;

    beforeEach(() => {
      registerWorkspaceTypes(new Map([[scope.projectId, 'single-repo']]));
      runtime = createDesktopRuntime();
      // The window's preload bridge, which the renderer reads a rejection's
      // status, retry and catalog shape through.
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          appErrors: {
            resolve: preloadAppErrors.resolveIpcAppError,
            resolveOperationFailure:
              preloadAppErrors.resolveIpcOperationFailure,
          },
        },
      });
    });
    afterEach(async () => {
      Reflect.deleteProperty(globalThis, 'window');
      await runtime.shutdown();
    });

    /** A call as the window makes it: main's handler, its rejection encoding, Electron's wrap and the preload's restore. */
    const overIpc = <T>(channel: string, call: () => Promise<T>): Promise<T> =>
      call().catch((error: unknown) =>
        preloadAppErrors.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
          ),
        ),
      );

    /** The viewer's session for the outside file, showing `acknowledged` until it reads. */
    function viewer(
      acknowledged: FileAnnotationDocument,
      /** What main answers a save with; its real handler when omitted. */
      save?: () => Promise<FileAnnotationDocument>,
      /** Held until it settles before each read reaches main. */
      readGate: Promise<void> = Promise.resolve(),
    ): {
      session: CommentSession;
      shown: FileAnnotationDocument[];
      refused: FileCommentRefusal[];
      saves: jest.Mock<
        ReturnType<CommentSession['api']['save']>,
        Parameters<CommentSession['api']['save']>
      >;
      gets: jest.Mock;
      reading: Promise<void>;
    } {
      const shown: FileAnnotationDocument[] = [];
      const refused: FileCommentRefusal[] = [];
      const saves = jest.fn(
        (request: Parameters<CommentSession['api']['save']>[0]) =>
          overIpc(IPC_CHANNELS.fileAnnotationsSave, () =>
            save ? save() : saveFileAnnotationsForIpc(runtime, WINDOW, request),
          ),
      );
      let started = (): void => undefined;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gets = jest.fn(
        (request: Parameters<CommentSession['api']['get']>[0]) => {
          started();
          return overIpc(IPC_CHANNELS.fileAnnotationsGet, () =>
            readGate.then(() =>
              getFileAnnotationsForIpc(runtime, WINDOW, request),
            ),
          );
        },
      );
      const session: CommentSession = {
        ...scope,
        filePath: outside(),
        api: {
          save: saves,
          get: gets,
          dismiss: (request) =>
            overIpc(IPC_CHANNELS.fileAnnotationsDismiss, () =>
              dismissFileAnnotationForIpc(runtime, WINDOW, request),
            ),
        },
        acknowledged,
        pending: [],
        flushing: null,
        show: (document) => shown.push(document),
        refuse: (refusal) => refused.push(refusal),
        submitted: new Map(),
      };
      return { session, shown, refused, saves, gets, reading };
    }

    it('follows updates from another window using the path main returned for an alias', () => {
      const first = {
        filePath: join(root, 'configured', 'notes.md'),
        revision: 7,
        annotations: [],
        commentThreads: [],
      };
      const { session, shown } = viewer(first);
      const next = { ...first, revision: 8 };
      receiveFileAnnotationUpdate(session, {
        ...scope,
        document: { ...next, filePath: join(root, 'unrelated.md') },
      });
      receiveFileAnnotationUpdate(session, {
        ...scope,
        worktreeId: 'other',
        document: next,
      });
      receiveFileAnnotationUpdate(session, { ...scope, document: next });
      expect(shown).toEqual([next]);
    });

    /** The outside file's comments, saved while main still writes them. */
    async function seed(): Promise<FileAnnotationDocument> {
      await appendFileAnnotationsForIpc(runtime, WINDOW, {
        ...scope,
        filePath: outside(),
        annotations: [{ ...annotation, filePath: outside() }],
        commentThreads: [],
      });
      return saveFileAnnotationsForIpc(runtime, WINDOW, {
        ...scope,
        document: {
          filePath: outside(),
          annotations: [{ ...annotation, filePath: outside() }],
          commentThreads: [
            { ...thread, anchor: { ...thread.anchor, filePath: outside() } },
          ],
        },
        baseCommentThreadIds: [],
        expectedRevision: 1,
      });
    }

    const reply = (
      current: FileAnnotationDocument,
    ): FileAnnotationDocument => ({
      ...current,
      commentThreads: current.commentThreads.map((entry) =>
        entry.id === thread.id
          ? {
              ...entry,
              comments: [
                ...entry.comments,
                {
                  id: 'comment-2',
                  author: 'user',
                  body: 'Second',
                  createdAt: '2026-12-10T00:00:01.000Z',
                  staged: true,
                },
              ],
            }
          : entry,
      ),
    });

    /** The comment ids of a document's threads, in order. */
    const replyIdsIn = (document?: FileAnnotationDocument): string[] =>
      (document?.commentThreads ?? []).flatMap((entry) =>
        entry.comments.map((comment) => comment.id),
      );

    it("drops a reply main refuses for good, shows the stored comments and the refusal's own copy, and never sends it again", async () => {
      const stored = await seed();
      setDaemonOwned('file_annotations');
      const statePath = getFileAnnotationsStateFilePath(
        scope.projectId,
        scope.worktreeId,
      );
      const before = readFileSync(statePath, 'utf8');
      const { session, shown, refused, saves, gets } = viewer(stored);
      session.pending.push(reply);
      await flush(session);

      expect(saves).toHaveBeenCalledTimes(1);
      expect(replyIdsIn(saves.mock.calls[0]?.[0].document)).toContain(
        'comment-2',
      );
      expect(gets).toHaveBeenCalledTimes(1);
      expect(session.pending).toEqual([]);
      // No phantom reply: the view is the stored document, read again.
      expect(shown.at(-1)).toEqual(stored);
      expect(refused).toEqual([
        expect.objectContaining({
          code: 'external.file_comment_unchangeable',
          copy: {
            title: "Couldn't change the comments on this file.",
            description:
              "Comments on a file outside the project's folders can't be changed.",
          },
        }),
      ]);
      expect(readFileSync(statePath, 'utf8')).toBe(before);
      // The next edit's save carries only that edit: the refused reply is not replayed.
      session.pending.push((current) => ({
        ...current,
        commentThreads: current.commentThreads.map((entry) => ({
          ...entry,
          status: 'resolved' as const,
        })),
      }));
      await flush(session);
      expect(saves).toHaveBeenCalledTimes(2);
      expect(replyIdsIn(saves.mock.calls[1]?.[0].document)).toEqual([
        'comment-1',
      ]);
    });

    it('leaves a refused reply out of the shown comments while the reread is still out, so a submit then sends nothing', async () => {
      const stored = await seed();
      setDaemonOwned('file_annotations');
      let release = (): void => undefined;
      const readGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { session, shown, refused, gets, reading } = viewer(
        stored,
        undefined,
        readGate,
      );
      // As the hook queues an edit: the reply shows before it saves.
      session.pending.push(reply);
      acknowledge(session, session.acknowledged);
      expect(replyIdsIn(shown.at(-1))).toContain('comment-2');
      const run = flush(session);
      // Wait for the actual reread even when directory probes are slow.
      await Promise.race([reading, run]);
      expect(gets).toHaveBeenCalledTimes(1);

      // The reread is held open: what the viewer shows now is what submit reads.
      const view = shown.at(-1);
      expect(view).toBeDefined();
      expect(replyIdsIn(view)).not.toContain('comment-2');
      if (view) expect(prepareFileCommentSubmit(view).message).toBe('');
      expect(refused).toHaveLength(1);
      release();
      await run;
      expect(refused).toHaveLength(1);
    });

    it('shows the refusal and the stored note when main refuses a dismissal for good', async () => {
      const stored = await seed();
      setDaemonOwned('file_annotations');
      const { session, shown, refused } = viewer({
        filePath: outside(),
        annotations: [],
        commentThreads: [],
      });
      await dismissSessionAnnotation(session, annotation.id);

      expect(shown.at(-1)).toEqual(stored);
      expect(shown.at(-1)?.annotations).toEqual([
        expect.objectContaining({ id: annotation.id }),
      ]);
      expect(refused).toEqual([
        expect.objectContaining({ code: 'external.file_comment_unchangeable' }),
      ]);
    });

    /** Runs a write main refuses for good, with `meanwhile` run while its reread is held open. */
    async function refusedWithReadHeld(
      write: 'reply' | 'dismissal',
      stored: FileAnnotationDocument,
      meanwhile: (session: CommentSession) => void,
    ): Promise<ReturnType<typeof viewer>> {
      let release = (): void => undefined;
      const readGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const seen = viewer(stored, undefined, readGate);
      const { session, gets, reading } = seen;
      let run: Promise<void>;
      if (write === 'reply') {
        session.pending.push(reply);
        run = flush(session);
      } else {
        run = dismissSessionAnnotation(session, annotation.id);
      }
      // Wait for the actual reread even when directory probes are slow.
      await Promise.race([reading, run]);
      expect(gets).toHaveBeenCalledTimes(1);
      meanwhile(session);
      release();
      await run;
      return seen;
    }

    it.each(['reply', 'dismissal'] as const)(
      'keeps a newer document that arrives while its reread is out when main refuses a %s for good',
      async (write) => {
        const stored = await seed();
        setDaemonOwned('file_annotations');
        // A newer write another window made: the note is gone.
        const newer = {
          ...stored,
          revision: (stored.revision ?? 0) + 1,
          annotations: [],
        };
        const { shown, refused } = await refusedWithReadHeld(
          write,
          stored,
          (session) => acknowledge(session, newer),
        );
        expect(refused).toHaveLength(1);
        expect(shown.at(-1)).toEqual(newer);
      },
    );

    it.each(['reply', 'dismissal'] as const)(
      'shows the stored comments after main refuses a %s for good, even when they were reset to revision 0',
      async (write) => {
        const stored = await seed();
        setDaemonOwned('file_annotations');
        // The state file becomes unreadable: reads answer it as empty, revision 0.
        const { shown, refused } = await refusedWithReadHeld(
          write,
          stored,
          () =>
            writeFileSync(
              getFileAnnotationsStateFilePath(
                scope.projectId,
                scope.worktreeId,
              ),
              'not json',
            ),
        );
        const reset = await getFileAnnotationsForIpc(runtime, WINDOW, {
          ...scope,
          filePath: outside(),
        });
        expect(reset.revision ?? 0).toBe(0);
        expect(refused).toHaveLength(1);
        expect(shown.at(-1)).toEqual(reset);
      },
    );

    it('keeps comments chat accepted as submitted when main refuses that save for good, on screen and on disk, so they are not sent again', async () => {
      const stored = await seed();
      const staged = await saveFileAnnotationsForIpc(runtime, WINDOW, {
        ...scope,
        document: {
          filePath: outside(),
          annotations: [{ ...annotation, filePath: outside() }],
          commentThreads: [
            {
              ...thread,
              anchor: { ...thread.anchor, filePath: outside() },
              comments: [
                ...thread.comments,
                {
                  id: 'comment-2',
                  author: 'user',
                  body: 'Second',
                  createdAt: '2026-12-10T00:00:01.000Z',
                  staged: true,
                },
              ],
            },
          ],
        },
        baseCommentThreadIds: [thread.id],
        expectedRevision: stored.revision ?? 0,
      });
      setDaemonOwned('file_annotations');
      const { session, shown, refused } = viewer(staged);
      const { message, submittedComments } = prepareFileCommentSubmit(staged);
      expect(message).not.toBe('');
      // As the hook does once chat accepts the message.
      for (const [id, body] of submittedComments)
        session.submitted.set(id, body);
      session.pending.push((current) =>
        markFileCommentsSubmitted(current, submittedComments),
      );
      await flush(session);

      expect(refused).toHaveLength(1);
      const view = shown.at(-1);
      expect(
        view?.commentThreads[0]?.comments.map((comment) => comment.staged),
      ).toEqual([undefined, false]);
      if (view) expect(prepareFileCommentSubmit(view).message).toBe('');

      // Main writes the file again; the next edit's save stores them as
      // submitted, so a reopen doesn't send them again.
      setLegacyOwned('file_annotations');
      session.pending.push((current) => ({ ...current }));
      await flush(session);
      const reopened = await session.api.get({
        ...scope,
        filePath: outside(),
      });
      expect(refused).toHaveLength(1);
      expect(prepareFileCommentSubmit(reopened).message).toBe('');
    });

    // Ruling (R4, feature owner): a thread reply or resolve by ID is allowed
    // in a daemon scope, out-of-folder files included. It resolves no host
    // path and keys nothing new; a save carrying a host-file ref stays refused.
    it.each([false, true])(
      "updates an out-of-folder thread by ID on the daemon for an agent's comment-tool reply (resolve: %s), keeping its file key and adding no thread or document",
      async (resolve) => {
        await seed();
        setDaemonOwned('file_annotations');
        const statePath = getFileAnnotationsStateFilePath(
          scope.projectId,
          scope.worktreeId,
        );
        // The daemon's own engine over the same state file, as it composes it.
        const daemonOperations = createAnnotationOperations({
          engine: createFileAnnotationEngine({
            statePath: () => statePath,
            dataRoot: getDataDir,
            platform: hostPlatformOperatingSystem(),
          }),
          roots: readAnnotationFileRoots,
          isWritable: () => true,
        });
        const instruction = jest.fn(
          (
            name: string,
            params: Parameters<typeof daemonOperations.replyToThread>[0],
          ) =>
            name === 'core.annotation.thread.reply'
              ? daemonOperations.replyToThread(params)
              : Promise.reject(new Error(`Unexpected ${name}`)),
        );
        mockDaemon = {
          get: jest.fn(() =>
            Promise.resolve({
              client: {
                query: jest.fn(),
                instruction,
                signal: new AbortController().signal,
              },
            }),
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
        const before = JSON.parse(readFileSync(statePath, 'utf8')) as {
          files: Array<{
            filePath: string;
            commentThreads: Array<{
              id: string;
              status: string;
              comments: unknown[];
            }>;
          }>;
        };
        // As the session does: it reads the threads in main, then replies.
        const request = { ...scope, threadId: thread.id };
        await expect(
          readFileCommentThreads(request, runtime),
        ).resolves.toMatchObject({ ok: true, filePath: outside() });
        const result = await respondToFileComment(
          { ...request, body: 'Done.', resolve },
          runtime,
        );

        expect(instruction).toHaveBeenCalledTimes(1);
        expect(instruction).toHaveBeenCalledWith(
          'core.annotation.thread.reply',
          { scope, threadId: thread.id, body: 'Done.', resolve },
        );
        expect(result).toMatchObject({
          ok: true,
          resolved: resolve,
          document: { filePath: outside() },
        });
        const after = JSON.parse(
          readFileSync(statePath, 'utf8'),
        ) as typeof before;
        expect(after.files.map((file) => file.filePath)).toEqual(
          before.files.map((file) => file.filePath),
        );
        const [stored] = after.files;
        expect(stored?.commentThreads.map((entry) => entry.id)).toEqual([
          thread.id,
        ]);
        expect(stored?.commentThreads[0]?.comments).toHaveLength(2);
        expect(stored?.commentThreads[0]?.status).toBe(
          resolve ? 'resolved' : 'open',
        );
      },
    );

    /**
     * A daemon session on the daemon's own engine over `statePath`, loaded in
     * its own module registry so it keeps its own host-handle map, as a
     * separate process does. Answers with its `instruction` mock; the
     * session closes when `signal` aborts.
     */
    async function isolatedDaemon(
      statePath: string,
      signal: AbortSignal = new AbortController().signal,
    ): Promise<jest.Mock> {
      const daemon: { annotations?: typeof CoreAnnotations } = {};
      await jest.isolateModulesAsync(async () => {
        daemon.annotations =
          await import('@canopy/core-runtime/node/annotations');
      });
      if (daemon.annotations === undefined) throw new Error('not loaded');
      const operations = daemon.annotations.createAnnotationOperations({
        engine: daemon.annotations.createFileAnnotationEngine({
          statePath: () => statePath,
          dataRoot: getDataDir,
          platform: hostPlatformOperatingSystem(),
        }),
        roots: readAnnotationFileRoots,
        isWritable: () => true,
      });
      const handlers = new Map<string, (params: never) => Promise<unknown>>([
        [
          'core.annotation.document.save',
          (params): Promise<unknown> => operations.saveDocument(params),
        ],
        [
          'core.annotation.document.append',
          (params): Promise<unknown> => operations.appendAnnotations(params),
        ],
        [
          'core.annotation.document.dismiss',
          (params): Promise<unknown> => operations.dismissAnnotation(params),
        ],
        [
          'core.annotation.thread.reply',
          (params): Promise<unknown> => operations.replyToThread(params),
        ],
      ]);
      const instruction = jest.fn((name: string, params: never) => {
        const handle = handlers.get(name);
        return handle
          ? handle(params)
          : Promise.reject(new Error(`Unexpected ${name}`));
      });
      mockDaemon = {
        get: jest.fn(() =>
          Promise.resolve({
            client: {
              query: jest.fn(),
              instruction,
              signal,
            },
          }),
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

    // R5: host handles resolve only in the process that issued them, and the
    // document also holds an out-of-folder note main never projected.
    it('reports a saved out-of-folder reply saved and publishes it once, when the daemon answers with host handles main never issued', async () => {
      await seed();
      setDaemonOwned('file_annotations');
      const statePath = getFileAnnotationsStateFilePath(
        scope.projectId,
        scope.worktreeId,
      );
      const other = join(root, 'elsewhere', 'never-projected.md');
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
        files: Array<{ annotations: Array<{ id: string; filePath: string }> }>;
      };
      state.files[0]?.annotations.push({
        ...annotation,
        id: 'note-other',
        filePath: other,
      });
      writeFileSync(statePath, JSON.stringify(state));
      const instruction = await isolatedDaemon(statePath);
      const published = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const request = { ...scope, threadId: thread.id };
      await expect(
        readFileCommentThreads(request, runtime),
      ).resolves.toMatchObject({ ok: true, filePath: outside() });

      const result = await respondToFileComment(
        { ...request, body: 'Done.', resolve: false },
        runtime,
      );

      expect(instruction).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        ok: true,
        resolved: false,
        document: { filePath: outside() },
      });
      expect(
        result.document?.annotations.map(({ id, filePath }) => [id, filePath]),
      ).toContainEqual(['note-other', other]);
      expect(published).toHaveBeenCalledTimes(1);
      const [channel, event] = published.mock.calls[0] ?? [];
      expect(channel).toBe(IPC_CHANNELS.fileAnnotationsUpdated);
      expect(event).toMatchObject({ document: { filePath: outside() } });
      const after = JSON.parse(readFileSync(statePath, 'utf8')) as {
        files: Array<{ commentThreads: Array<{ comments: unknown[] }> }>;
      };
      expect(after.files[0]?.commentThreads[0]?.comments).toHaveLength(2);
    });

    // R6: a save, append or dismiss the daemon saved, on a project file whose
    // document also holds an out-of-folder note and thread main never projected.
    it.each(['save', 'append', 'dismiss'] as const)(
      "reports a window's %s the daemon saved as saved and publishes it once, when its document holds host handles main never issued",
      async (op) => {
        setDaemonOwned('file_annotations');
        // Its own worktree, so main's briefly cached file roots are this test's.
        const opScope = { ...scope, worktreeId: `r6-${op}` };
        const statePath = getFileAnnotationsStateFilePath(
          opScope.projectId,
          opScope.worktreeId,
        );
        const file = join(root, 'checkout', 'src', 'a.ts');
        const other = join(root, 'elsewhere', `never-projected-${op}.md`);
        mkdirSync(dirname(statePath), { recursive: true });
        writeFileSync(
          statePath,
          JSON.stringify({
            version: 1,
            files: [
              {
                filePath: file,
                revision: 1,
                annotations: [
                  { ...annotation, filePath: file },
                  { ...annotation, id: 'note-other', filePath: other },
                ],
                commentThreads: [
                  {
                    ...thread,
                    id: 'thread-other',
                    anchor: { ...thread.anchor, filePath: other },
                  },
                ],
              },
            ],
          }),
        );
        const instruction = await isolatedDaemon(statePath);
        const published = jest
          .spyOn(windowSend, 'sendToAllWindows')
          .mockImplementation(() => undefined);

        const result =
          op === 'save'
            ? await saveFileAnnotationsForIpc(runtime, WINDOW, {
                ...opScope,
                document: {
                  filePath: file,
                  annotations: [{ ...annotation, filePath: file }],
                  commentThreads: [],
                },
                baseCommentThreadIds: [],
                expectedRevision: 1,
              })
            : op === 'append'
              ? await appendFileAnnotationsForIpc(runtime, WINDOW, {
                  ...opScope,
                  filePath: file,
                  annotations: [
                    { ...annotation, id: 'note-2', filePath: file },
                  ],
                  commentThreads: [],
                })
              : await dismissFileAnnotationForIpc(runtime, WINDOW, {
                  ...opScope,
                  filePath: file,
                  annotationId: annotation.id,
                });

        expect(instruction).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ filePath: file, revision: 2 });
        expect(
          result.commentThreads.map(({ id, anchor }) => [id, anchor.filePath]),
        ).toContainEqual(['thread-other', other]);
        expect(published).toHaveBeenCalledTimes(1);
        const [channel, event] = published.mock.calls[0] ?? [];
        expect(channel).toBe(IPC_CHANNELS.fileAnnotationsUpdated);
        expect(event).toMatchObject({ document: { filePath: file } });
        const after = JSON.parse(readFileSync(statePath, 'utf8')) as {
          files: Array<{
            revision: number;
            annotations: Array<{ id: string }>;
          }>;
        };
        expect(after.files).toHaveLength(1);
        expect(after.files[0]?.revision).toBe(2);
        expect(after.files[0]?.annotations.map(({ id }) => id)).toEqual(
          // A save merges annotations by ID, so the stored note stays.
          op === 'save'
            ? [annotation.id, 'note-other']
            : op === 'append'
              ? [annotation.id, 'note-other', 'note-2']
              : ['note-other'],
        );
      },
    );

    // R6: an append the daemon committed but whose answer was lost is
    // outcome-unknown, and the engine skips an entry whose ID is stored, so
    // the caller's retry of the same append stores it once.
    it('stores an append once when the session closes after the daemon committed it and the caller retries it', async () => {
      setDaemonOwned('file_annotations');
      // Its own worktree, so main's briefly cached file roots are this test's.
      const retryScope = { ...scope, worktreeId: 'append-retry' };
      const statePath = getFileAnnotationsStateFilePath(
        retryScope.projectId,
        retryScope.worktreeId,
      );
      const file = join(root, 'checkout', 'src', 'a.ts');
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          files: [
            {
              filePath: file,
              revision: 1,
              annotations: [{ ...annotation, filePath: file }],
              commentThreads: [],
            },
          ],
        }),
      );
      const closed = new AbortController();
      const instruction = await isolatedDaemon(statePath, closed.signal);
      const commit = instruction.getMockImplementation();
      instruction.mockImplementationOnce(
        async (name: string, params: never) => {
          await commit?.(name, params);
          closed.abort();
          throw new Error('The connection closed.');
        },
      );
      const append = {
        scope: retryScope,
        file: { kind: 'root', rootId: 'root', path: 'src/a.ts' } as const,
        annotations: [{ ...annotation, id: 'note-2' }],
        commentThreads: [],
      };
      const metadata: { caller: CanopyCallerDescriptor } = {
        caller: { ...WINDOW, grants: ['core.annotation.write'] },
      };

      await expect(
        runtime.instruction(
          'core.annotation.document.append',
          append,
          metadata,
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'OUTCOME_UNKNOWN' } },
      });
      await expect(
        runtime.instruction(
          'core.annotation.document.append',
          append,
          metadata,
        ),
      ).resolves.toMatchObject({ document: { file: append.file } });

      expect(instruction).toHaveBeenCalledTimes(2);
      const after = JSON.parse(readFileSync(statePath, 'utf8')) as {
        files: Array<{ annotations: Array<{ id: string }> }>;
      };
      expect(after.files[0]?.annotations.map(({ id }) => id)).toEqual([
        annotation.id,
        'note-2',
      ]);
    });

    // R5: main's own reads refuse a linked state file, as the daemon's do.
    it("refuses an agent's in-process thread read through a linked state file once the daemon owns the store", async () => {
      await seed();
      setDaemonOwned('file_annotations');
      const statePath = getFileAnnotationsStateFilePath(
        scope.projectId,
        scope.worktreeId,
      );
      const moved = join(root, 'elsewhere', 'linked-state.json');
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(statePath, moved);
      symlinkSync(moved, statePath);

      await expect(
        readFileCommentThreads({ ...scope, threadId: thread.id }, runtime),
      ).rejects.toThrow(
        "These file comments can't be used through a linked folder.",
      );
    });

    // The CAN-9976 limit, pinned: the renderer reads a refusal's retry advice
    // from the preload's cache, keyed by the error's display text. Two
    // failures with one text but different advice make the entry
    // unattributable, so the lookup misses and the edit is kept, as before
    // CAN-9927: never dropped.
    it('keeps the edit and shows no refusal when two refusals share their text but not their retry advice', async () => {
      const stored = await seed();
      const failures = [
        new CanopyOperationError({
          kind: 'conflict',
          code: 'core.annotation.revisionConflict',
          message: 'CAN-9927 collision probe.',
          details: { reason: 'REVISION_CONFLICT', currentRevision: 0 },
          retry: {
            kind: 'after_refresh',
            resource: 'core.annotation.document',
          },
        }),
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.annotation.damagedState',
          message: 'CAN-9927 collision probe.',
          details: { reason: 'DAMAGED_STATE' },
          retry: { kind: 'never' },
        }),
      ];
      let next = 0;
      const { session, shown, refused, saves } = viewer(stored, () =>
        Promise.reject(failures[Math.min(next++, 1)]),
      );
      session.pending.push(reply);
      // The first answer advises a refresh, the second never to retry.
      await flush(session);
      await flush(session);

      expect(saves).toHaveBeenCalledTimes(2);
      expect(refused).toEqual([]);
      expect(session.pending).toHaveLength(1);
      expect(replyIdsIn(shown.at(-1))).toContain('comment-2');
    });

    // Main's other refusal, raised when its daemon's data folder isn't the
    // app's (daemonOwnedRefusal), names no file, so it never gets the
    // outside-the-project copy: the edit is still dropped, with the generic one.
    it("drops an edit main refuses because the daemon's data folder isn't the app's, without the outside-the-project copy", async () => {
      const stored = await seed();
      const { session, refused } = viewer(stored, () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.annotation.daemonOwned',
            message: 'Only the desktop app can change annotations.',
            details: { reason: 'DAEMON_OWNED' },
            retry: { kind: 'never' },
          }),
        ),
      );
      session.pending.push(reply);
      await flush(session);

      expect(session.pending).toEqual([]);
      // The catalog's fallback for a code it doesn't present, not the
      // outside-the-project copy.
      expect(refused).toEqual([
        expect.objectContaining({ code: 'app.unexpected' }),
      ]);
    });

    it('still replays a reply on the latest comments when another write landed first, showing no refusal', async () => {
      const stored = await seed();
      const { session, refused, saves } = viewer(stored);
      // Another window's thread moves the revision on.
      await saveFileAnnotationsForIpc(runtime, WINDOW, {
        ...scope,
        document: {
          ...stored,
          commentThreads: [
            ...stored.commentThreads,
            {
              ...thread,
              id: 'thread-2',
              anchor: { ...thread.anchor, filePath: outside() },
            },
          ],
        },
        baseCommentThreadIds: stored.commentThreads.map((entry) => entry.id),
        expectedRevision: stored.revision ?? 0,
      });
      session.pending.push(reply);
      await flush(session);

      expect(refused).toEqual([]);
      expect(saves).toHaveBeenCalledTimes(2);
      expect(session.pending).toEqual([]);
      const latest = await getFileAnnotationsForIpc(runtime, WINDOW, {
        ...scope,
        filePath: outside(),
      });
      // The other window's thread kept, and the reply replayed on top.
      expect(
        latest.commentThreads.map((entry) => [
          entry.id,
          entry.comments.map((comment) => comment.id),
        ]),
      ).toEqual([
        ['thread-1', ['comment-1', 'comment-2']],
        ['thread-2', ['comment-1']],
      ]);
    });
  });
});

describe('annotation writes follow the file_annotations row (CAN-4735 7b-1)', () => {
  // A platform where the daemon writes annotations, whatever the CI host.
  beforeEach(() => {
    mockPlatform = 'darwin';
    // Each row starts from the row before the turn-on and hands it on itself.
    setLegacyOwned('file_annotations');
    // A saved project's scope, which the daemon serves.
    registerWorkspaceTypes(new Map([['golden-project', 'single-repo']]));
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

  // Writes follow reads: a Bot's or an app-managed chat's scope stays with
  // main, which is still its writer.
  it.each([
    APP_ADVISOR_PROJECT_ID,
    CODE_REVIEW_CHAT_PROJECT_ID,
    PLAN_EXPLORE_CHAT_PROJECT_ID,
    PIPELINE_EDITOR_PROJECT_ID,
  ])(
    "writes %s's annotations in process, never reading the workspace index or opening a daemon session, where the row names the daemon",
    async (projectId) => {
      setDaemonOwned('file_annotations');
      // Unreadable, so a read would send the scope to the daemon.
      linkedIndexOnDisk();
      const readIndex = jest.spyOn(daemonWriterRow, 'readIndexedProjects');
      const instruction = daemonSession();
      const inProcess = jest.fn(() => Promise.resolve(SAVED));
      const save = { ...SAVE, scope: { ...SCOPE, projectId } };
      await expect(
        withSave(inProcess).instructions['core.annotation.document.save'](
          save,
          context(WINDOW_CALLER),
        ),
      ).resolves.toEqual(SAVED);
      expect(inProcess).toHaveBeenCalledWith(save, context(WINDOW_CALLER));
      expect(readIndex).not.toHaveBeenCalled();
      expect(mockDaemon?.get).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
    },
  );

  // Main's list may predate a project another client saved: the index on
  // disk decides, and one it can't read sends the scope to the daemon.
  it.each([
    ['lists it', (): void => indexOnDisk(['project-late'])],
    ...linkedIndexCase(),
    ["has a row for it main can't read", (): void => partialIndexOnDisk()],
  ])(
    "sends a window's save to the daemon, never in process, for a project main's list doesn't have yet when the workspace index %s",
    async (_state, index) => {
      registerWorkspaceTypes(new Map());
      index();
      setDaemonOwned('file_annotations');
      const instruction = daemonSession();
      const inProcess = jest.fn(() => Promise.resolve(SAVED));
      const save = {
        ...SAVE,
        scope: { ...SCOPE, projectId: 'project-late' },
        document: {
          ...SAVE.document,
          file: { ...FILE, rootId: 'project-late' },
        },
      };
      await expect(
        withSave(inProcess).instructions['core.annotation.document.save'](
          save,
          context(WINDOW_CALLER),
        ),
      ).resolves.toEqual(SAVED);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(
        'core.annotation.document.save',
        save,
      );
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  // A row main can't read keeps a write from main only where the daemon's
  // scope reader might take it for the project: one with its id or with none.
  it("writes in process, never opening a daemon session, for a project the workspace index doesn't list when its only row main can't read is another project's, where the row names the daemon", async () => {
    registerWorkspaceTypes(new Map());
    json(join(getDataDir(), 'workspaces', 'index.json'), {
      version: 1,
      workspaces: [{ id: 'project-other', name: 'other', type: 'single-repo' }],
    });
    setDaemonOwned('file_annotations');
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    const save = {
      ...SAVE,
      scope: { ...SCOPE, projectId: 'project-late' },
      document: {
        ...SAVE.document,
        file: { ...FILE, rootId: 'project-late' },
      },
    };
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        save,
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(inProcess).toHaveBeenCalledWith(save, context(WINDOW_CALLER));
    expect(mockDaemon?.get).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
  });

  /** A window's read of `project-late`'s document, as main's dispatcher routes it. */
  async function readLate(): Promise<{
    answer: unknown;
    inProcess: jest.Mock;
  }> {
    const scope = { ...SCOPE, projectId: 'project-late' };
    const read = { scope, file: { ...FILE, rootId: 'project-late' } };
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    const routed = withDaemonAnnotationReads(
      {
        queries: { 'core.annotation.document.get': inProcess },
        instructions: {},
      } as unknown as CoreAnnotationAdapter,
      roots,
    );
    const answer = await settle(
      routed.queries['core.annotation.document.get'](
        read,
        context(WINDOW_CALLER),
      ),
    );
    return { answer, inProcess };
  }

  // Until the rows name the daemon, main owns every store: a read of a
  // project main's list doesn't have yet stays here, whatever the index says.
  it("reads a project main's list doesn't have yet in process, never opening a daemon session, while the row names Electron main, even when the workspace index lists it", async () => {
    registerWorkspaceTypes(new Map());
    indexOnDisk(['project-late']);
    daemonSession();
    const { answer, inProcess } = await readLate();
    // The daemon path opens a session first; a read must never get that far.
    expect(mockDaemon?.get).not.toHaveBeenCalled();
    expect(answer).toEqual({ answered: SAVED });
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  // Where the rows name the daemon, an index main can't read, or one the
  // daemon's scope reader refuses the project from, still keeps the read in
  // process; only writes fail closed to the daemon. Each index lists the
  // project, so a reader that followed the link or took every listed row
  // would send the read to the daemon, which refuses it.
  it.each([
    ...linkedIndexCase(['project-late']),
    [
      'lists it beside a row with no id',
      (): void =>
        lateIndexBeside({
          name: 'nameless',
          type: 'single-repo',
          color: '#fff',
        }),
    ],
    [
      "lists it beside a row for it main can't read",
      (): void => lateIndexBeside({ id: 'project-late', name: 'late' }),
    ],
    [
      'lists it twice',
      (): void => indexOnDisk(['project-late', 'project-late']),
    ],
  ])(
    "reads a project main's list doesn't have yet in process, never opening a daemon session, when the workspace index %s, where the row names the daemon",
    async (_state, index) => {
      setDaemonOwned('file_annotations');
      registerWorkspaceTypes(new Map());
      index();
      daemonSession();
      const { answer, inProcess } = await readLate();
      expect(mockDaemon?.get).not.toHaveBeenCalled();
      expect(answer).toEqual({ answered: SAVED });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  // Only main resolves a host file handle, and the daemon owns the scope's
  // state file: refused before anything is sent, never not_found.
  it('refuses a save naming a host file handle in a scope the daemon serves, sending nothing', async () => {
    setDaemonOwned('file_annotations');
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    const save = {
      ...SAVE,
      document: {
        ...SAVE.document,
        file: { kind: 'host', handle: `h-${'0'.repeat(32)}` } as const,
      },
    };
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        save,
        context(WINDOW_CALLER),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.annotation.hostFile',
        details: { reason: 'HOST_FILE' },
        retry: { kind: 'never' },
      },
    });
    expect(mockDaemon?.get).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
    expect(inProcess).not.toHaveBeenCalled();
  });

  function linkedDataRoot(): { canonical: string; alias: string } {
    const canonical = getDataDir();
    mkdirSync(canonical, { recursive: true });
    const alias = join(root, 'configured');
    symlinkSync(canonical, alias, 'junction');
    process.env.CANOPY_DATA_DIR = alias;
    expect(getDataDir()).toBe(alias);
    return { canonical, alias };
  }

  it('routes all seven operations through a symlink to the same data root', async () => {
    setDaemonOwned('file_annotations');
    const { canonical } = linkedDataRoot();
    // Other cases exercise real daemon outages. This session is reachable.
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
    const send = jest.fn(() => Promise.resolve(SAVED));
    const local = jest.fn(() => Promise.resolve(SAVED));
    mockDaemon = {
      get: jest.fn(() =>
        Promise.resolve({
          client: {
            query: send,
            instruction: send,
            signal: new AbortController().signal,
          },
        }),
      ),
      filesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({
          authorityId: 'local',
          canonicalDataRoot: canonical,
        }),
    };
    const { queries, instructions } = withDaemonAnnotationReads(
      {
        queries: {
          'core.annotation.document.get': local,
          'core.annotation.thread.get': local,
          'core.annotation.thread.list': local,
        },
        instructions: {
          'core.annotation.document.save': local,
          'core.annotation.document.append': local,
          'core.annotation.document.dismiss': local,
          'core.annotation.thread.reply': local,
        },
      } as unknown as CoreAnnotationAdapter,
      roots,
    );
    const ctx = context(WINDOW_CALLER);
    const file = { scope: SCOPE, file: FILE };
    const thread = { scope: SCOPE, threadId: 'thread-1' };
    const results = await Promise.allSettled([
      queries['core.annotation.document.get'](file, ctx),
      queries['core.annotation.thread.get'](thread, ctx),
      queries['core.annotation.thread.list']({ scope: SCOPE }, ctx),
      instructions['core.annotation.document.save'](SAVE, ctx),
      instructions['core.annotation.document.append'](
        { ...file, annotations: [], commentThreads: [] },
        ctx,
      ),
      instructions['core.annotation.document.dismiss'](
        { ...file, annotationId: 'note-1' },
        ctx,
      ),
      instructions['core.annotation.thread.reply'](
        { ...thread, body: 'Done', resolve: true },
        ctx,
      ),
    ]);
    expect(send).toHaveBeenCalledTimes(7);
    expect(local).not.toHaveBeenCalled();
    expect(results.every(({ status }) => status === 'fulfilled')).toBe(true);
  });

  function aliasStore(
    version: number,
    collision = false,
  ): {
    engine: CoreAnnotations.FileAnnotationEngine;
    statePath: string;
    target: string;
    filePath: string;
  } {
    const { canonical, alias } = linkedDataRoot();
    const statePath = join(canonical, 'file-annotations.json');
    const filePath = join(alias, 'repo', 'a.ts');
    const target = join(canonical, 'repo', 'a.ts');
    const legacy = {
      filePath,
      revision: 7,
      annotations: [noteAt(`${alias}/repo/./a.ts`)],
      commentThreads: [threadAt(`${alias}//repo/a.ts`)],
    };
    json(statePath, {
      version,
      files: collision
        ? [legacy, { ...legacy, filePath: target, revision: 3 }]
        : [legacy],
    });
    const engine = createFileAnnotationEngine({
      dataRoot: () => canonical,
      platform: hostPlatformOperatingSystem(),
      statePath: () => statePath,
      stateVersion: 2,
      flushDirectory: () => Promise.resolve(),
    });
    return { engine, statePath, target, filePath };
  }

  // The v2 writer and its path conversion run only on POSIX hosts.
  const posixTest = constants.O_NOFOLLOW === undefined ? it.skip : it;
  posixTest(
    'projects canonical documents back through the configured root for local callers',
    async () => {
      setDaemonOwned('file_annotations');
      const { canonical, alias } = linkedDataRoot();
      const repo: fileBrowserRoots.FileBrowserRoot = {
        repoId: FILE.rootId,
        repoName: FILE.rootId,
        absolutePath: join(canonical, 'repo'),
        rootKind: 'git-repo',
        gitAware: false,
        excludedDescendantRoots: [],
      };
      jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockResolvedValue({
        roots: [repo],
        rootMap: new Map([[repo.repoId, repo]]),
      });
      const filePath = join(canonical, 'repo', 'a.ts');
      const statePath = getFileAnnotationsStateFilePath(
        SCOPE.projectId,
        SCOPE.worktreeId,
      );
      json(statePath, {
        version: 2,
        files: [
          {
            filePath,
            revision: 8,
            annotations: [noteAt(filePath)],
            commentThreads: [threadAt(filePath)],
          },
        ],
      });
      const configured = join(alias, 'repo', 'a.ts');
      const result = await getFileAnnotationsForIpc(
        annotationDispatcher(),
        AGENT_CALLER,
        { ...SCOPE, filePath: configured },
      );
      expect(result).toMatchObject({
        filePath: configured,
        revision: 8,
        annotations: [{ filePath: configured }],
        commentThreads: [{ anchor: { filePath: configured } }],
      });

      const instruction = daemonSession(
        jest.fn(() =>
          Promise.resolve({
            document: {
              ...SAVED.document,
              annotations: [noteAt(FILE)],
              commentThreads: [threadAt(FILE)],
            },
          }),
        ),
      );
      if (!mockDaemon) throw new Error('Missing daemon session');
      mockDaemon.filesContext = (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: canonical });
      const other = join(root, 'second-alias');
      symlinkSync(canonical, other, 'junction');
      for (const input of [configured, filePath, join(other, 'repo', 'a.ts')]) {
        const saved = await saveFileAnnotationsForIpc(
          annotationDispatcher(),
          WINDOW_CALLER,
          {
            ...SCOPE,
            document: {
              ...result,
              filePath: input,
              annotations: result.annotations.map((note) => ({
                ...note,
                filePath: `${dirname(input)}/./a.ts`,
              })),
              commentThreads: result.commentThreads.map((thread) => ({
                ...thread,
                anchor: {
                  ...thread.anchor,
                  filePath: `${dirname(input)}//a.ts`,
                },
              })),
            },
            baseCommentThreadIds: [],
          },
        );
        expect(saved).toMatchObject({
          filePath: configured,
          annotations: [{ filePath: configured }],
          commentThreads: [{ anchor: { filePath: configured } }],
        });
      }
      expect(instruction).toHaveBeenCalledTimes(3);
      expect(instruction).toHaveBeenLastCalledWith(
        'core.annotation.document.save',
        expect.objectContaining({
          document: {
            file: FILE,
            annotations: [noteAt(FILE)],
            commentThreads: [threadAt(FILE)],
          },
        }),
      );
    },
  );

  posixTest(
    'keeps the configured spelling for a retained version 1 writer',
    async () => {
      const { alias } = linkedDataRoot();
      const statePath = join(alias, 'file-annotations.json');
      const filePath = join(alias, 'repo', 'a.ts');
      const engine = createFileAnnotationEngine({
        dataRoot: () => alias,
        platform: hostPlatformOperatingSystem(),
        statePath: () => statePath,
      });
      const document = await engine.saveDocument({
        scope: SCOPE,
        document: { filePath, annotations: [], commentThreads: [] },
        baseCommentThreadIds: [],
      });
      expect(document.filePath).toBe(filePath);
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({
        version: 1,
        files: [document],
      });
    },
  );

  posixTest.each([1, 2])(
    'keeps one revision chain for v%i documents under a data root alias',
    async (version) => {
      const { engine, statePath, target, filePath } = aliasStore(version);
      const original = readFileSync(statePath, 'utf8');
      const before = await engine.readDocument(SCOPE, target);
      expect(readFileSync(statePath, 'utf8')).toBe(original);
      const saved = await engine.saveDocument({
        scope: SCOPE,
        document: { filePath: target, annotations: [], commentThreads: [] },
        baseCommentThreadIds: [],
        expectedRevision: before.revision,
      });
      const state: unknown = JSON.parse(readFileSync(statePath, 'utf8'));
      expect([before.revision, saved.revision]).toEqual([7, 8]);
      expect(state).toMatchObject({
        version: 2,
        files: [
          {
            filePath: target,
            revision: 8,
            annotations: [{ filePath: target }],
            commentThreads: [{ anchor: { filePath: target } }],
          },
        ],
      });
      expect(await engine.readDocument(SCOPE, filePath)).toEqual(saved);
      await expect(
        engine.dismissAnnotation({
          scope: SCOPE,
          filePath,
          annotationId: 'note-1',
          expectedRevision: 7,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', details: { currentRevision: 8 } },
      });
    },
  );

  posixTest(
    'refuses colliding canonical and aliased documents without changing either',
    async () => {
      const { engine, statePath, target } = aliasStore(2, true);
      const original = readFileSync(statePath, 'utf8');
      const refusal = { payload: { code: 'core.annotation.damagedState' } };
      await expect(engine.readDocument(SCOPE, target)).rejects.toMatchObject(
        refusal,
      );
      await expect(
        engine.dismissAnnotation({
          scope: SCOPE,
          filePath: target,
          annotationId: 'note-1',
        }),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(statePath, 'utf8')).toBe(original);
    },
  );

  it("refuses a saved project's writes and keeps reads local for a different data directory, logging once", async () => {
    setDaemonOwned('file_annotations');
    const instruction = daemonSession();
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
    const spelled = join(root, 'different');
    mkdirSync(spelled);
    mkdirSync(getDataDir(), { recursive: true });
    if (mockDaemon !== undefined)
      mockDaemon.filesContext = (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: spelled });
    const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(
        withSave(inProcess).instructions['core.annotation.document.save'](
          SAVE,
          context(WINDOW_CALLER),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.annotation.daemonOwned',
          retry: { kind: 'never' },
        },
      });
    expect(warn.mock.calls).toEqual([
      ['Annotation writes refused: daemon serves a different data root'],
    ]);
    expect(instruction).not.toHaveBeenCalled();
    expect(inProcess).not.toHaveBeenCalled();
    const read = jest.fn(() => Promise.resolve(SAVED));
    const routed = withDaemonAnnotationReads(
      {
        queries: { 'core.annotation.document.get': read },
        instructions: {},
      } as unknown as CoreAnnotationAdapter,
      roots,
    );
    await expect(
      routed.queries['core.annotation.document.get'](
        { scope: SCOPE, file: FILE },
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(read).toHaveBeenCalledTimes(1);
  });

  const HOST_REF = { kind: 'host', handle: `h-${'0'.repeat(32)}` } as const;
  const noteAt = (filePath: AnnotationEntityPath): FileAnnotation => ({
    id: 'note-1',
    repoId: 'golden-project',
    side: 'new',
    lineStart: 1,
    lineEnd: 1,
    kind: 'context',
    title: 'Note',
    body: '',
    filePath,
  });
  const threadAt = (
    filePath: AnnotationEntityPath,
  ): AnnotationCommentThread => ({
    id: 'thread-1',
    status: 'open',
    createdAt: '2026-12-10T00:00:00.000Z',
    anchorState: 'matched',
    comments: [],
    anchor: { source: 'code', quote: '', filePath },
  });

  it.each([
    [
      "an annotation's file path",
      { annotations: [noteAt(HOST_REF)], commentThreads: [] },
    ],
    [
      "a thread anchor's file path",
      { annotations: [], commentThreads: [threadAt(HOST_REF)] },
    ],
  ])(
    'refuses a save naming a host file handle in %s, in a scope the daemon serves, sending nothing',
    async (_where, entities) => {
      setDaemonOwned('file_annotations');
      const instruction = daemonSession();
      const inProcess = jest.fn(() => Promise.resolve(SAVED));
      await expect(
        withSave(inProcess).instructions['core.annotation.document.save'](
          { ...SAVE, document: { ...SAVE.document, ...entities } },
          context(WINDOW_CALLER),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.annotation.hostFile',
          details: { reason: 'HOST_FILE' },
          retry: { kind: 'never' },
        },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  // Only the refs the daemon resolves name a host file: an annotation's own
  // fields, kept verbatim, never do, whatever they hold.
  it("sends a save to the daemon when an annotation's other fields hold a host-like pair and every file ref is in the project", async () => {
    setDaemonOwned('file_annotations');
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    const save = {
      ...SAVE,
      document: {
        ...SAVE.document,
        annotations: [{ ...noteAt('a.ts'), meta: HOST_REF }],
      },
    };
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        save,
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(instruction).toHaveBeenCalledWith(
      'core.annotation.document.save',
      save,
    );
    expect(inProcess).not.toHaveBeenCalled();
  });

  // The turn-on: the compiled rows themselves name the daemon outside Windows.
  it("sends the renderer window's save to the daemon under the compiled rows, writing nothing in process", async () => {
    mockOwnership = undefined;
    const instruction = daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    await expect(
      withSave(inProcess).instructions['core.annotation.document.save'](
        SAVE,
        context(WINDOW_CALLER),
      ),
    ).resolves.toEqual(SAVED);
    expect(instruction).toHaveBeenCalledWith(
      'core.annotation.document.save',
      SAVE,
    );
    expect(inProcess).not.toHaveBeenCalled();
  });

  // CAN-9905: Windows routes all seven annotation operations (reads and
  // writes) to core-daemon for a saved project's scope, returning each
  // operation's own daemon answer without running in process.
  it('routes all seven annotation operations to the daemon on Windows, running nothing in process', async () => {
    setDaemonOwned('file_annotations');
    mockPlatform = 'win32';
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
    const threadEntry = {
      file: FILE,
      revision: 3,
      thread: threadAt(FILE),
    };
    const responses: Record<string, unknown> = {
      'core.annotation.document.get': {
        document: { ...SAVED.document, revision: 2 },
      },
      'core.annotation.thread.get': threadEntry,
      'core.annotation.thread.list': { threads: [threadEntry] },
      'core.annotation.document.save': {
        document: { ...SAVED.document, revision: 4 },
      },
      'core.annotation.document.append': {
        document: { ...SAVED.document, revision: 5 },
      },
      'core.annotation.document.dismiss': {
        document: { ...SAVED.document, revision: 6 },
      },
      'core.annotation.thread.reply': {
        resolved: true,
        document: { ...SAVED.document, revision: 7 },
      },
    };
    const query = jest.fn((name: string) => Promise.resolve(responses[name]));
    const instruction = jest.fn((name: string) =>
      Promise.resolve(responses[name]),
    );
    const local = jest.fn(() => Promise.resolve(SAVED));
    mockDaemon = {
      get: jest.fn(() =>
        Promise.resolve({
          client: {
            query,
            instruction,
            signal: new AbortController().signal,
          },
        }),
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
    const { queries, instructions } = withDaemonAnnotationReads(
      {
        queries: {
          'core.annotation.document.get': local,
          'core.annotation.thread.get': local,
          'core.annotation.thread.list': local,
        },
        instructions: {
          'core.annotation.document.save': local,
          'core.annotation.document.append': local,
          'core.annotation.document.dismiss': local,
          'core.annotation.thread.reply': local,
        },
      } as unknown as CoreAnnotationAdapter,
      roots,
    );
    const ctx = context(WINDOW_CALLER);
    const fileParams = { scope: SCOPE, file: FILE };
    const threadParams = { scope: SCOPE, threadId: 'thread-1' };
    await expect(
      queries['core.annotation.document.get'](fileParams, ctx),
    ).resolves.toEqual(responses['core.annotation.document.get']);
    await expect(
      queries['core.annotation.thread.get'](threadParams, ctx),
    ).resolves.toEqual(responses['core.annotation.thread.get']);
    await expect(
      queries['core.annotation.thread.list']({ scope: SCOPE }, ctx),
    ).resolves.toEqual(responses['core.annotation.thread.list']);
    await expect(
      instructions['core.annotation.document.save'](SAVE, ctx),
    ).resolves.toEqual(responses['core.annotation.document.save']);
    await expect(
      instructions['core.annotation.document.append'](
        { ...fileParams, annotations: [], commentThreads: [] },
        ctx,
      ),
    ).resolves.toEqual(responses['core.annotation.document.append']);
    await expect(
      instructions['core.annotation.document.dismiss'](
        { ...fileParams, annotationId: 'note-1' },
        ctx,
      ),
    ).resolves.toEqual(responses['core.annotation.document.dismiss']);
    await expect(
      instructions['core.annotation.thread.reply'](
        { ...threadParams, body: 'Done', resolve: true },
        ctx,
      ),
    ).resolves.toEqual(responses['core.annotation.thread.reply']);
    expect(query).toHaveBeenCalledTimes(3);
    expect(instruction).toHaveBeenCalledTimes(4);
    expect(local).not.toHaveBeenCalled();
  });

  it('projects Windows drive paths including turn-diff mixed separators with path.win32 and rejects backslash wire paths', () => {
    const winRoot = 'C:\\Users\\dev\\repo';
    const projection = createAnnotationPathProjection(
      SCOPE,
      [{ id: 'repo-win', absolutePath: winRoot }],
      win32Path,
    );
    const inside = 'C:\\Users\\dev\\repo\\src\\feature\\panel.ts';
    const projected = projection.fileRef(inside);
    expect(projected).toEqual({
      kind: 'root',
      rootId: 'repo-win',
      path: 'src/feature/panel.ts',
    });
    expect(projection.resolveFile(projected)).toBe(inside);

    // TurnDiffSummary builds mixed-separator Windows paths (`<worktree>/<rel>`).
    const mixed = 'C:\\Users\\dev\\repo/src/feature/panel.ts';
    expect(projection.fileRef(mixed)).toEqual(projected);
    expect(projection.entityPath(mixed)).toEqual(projected);
    expect(
      projection.fileRef('c:\\Users\\dev\\repo/src/feature/panel.ts'),
    ).toEqual(projected);

    // Parent traversals never collapse into a root ref.
    const traversal = 'C:\\Users\\dev\\repo\\..\\other\\secret.ts';
    expect(projection.fileRef(traversal)).toMatchObject({ kind: 'host' });

    const outside = 'D:\\outside\\notes.md';
    const hostRef = projection.fileRef(outside);
    expect(hostRef).toMatchObject({ kind: 'host' });
    expect(projection.resolveFile(hostRef)).toBe(outside);

    expect(() =>
      projection.resolveFile({
        kind: 'root',
        rootId: 'repo-win',
        path: 'src\\..\\secret.ts',
      }),
    ).toThrow(CanopyOperationError);
    expect(() =>
      projection.resolveFile({
        kind: 'root',
        rootId: 'repo-win',
        path: 'src\\panel.ts',
      }),
    ).toThrow(CanopyOperationError);
  });

  it('preserves one revision chain on win32 across a data root alias and refuses collisions', async () => {
    const { canonical, alias } = linkedDataRoot();
    const statePath = join(canonical, 'file-annotations.json');
    const aliasedFile = join(alias, 'repo', 'a.ts');
    const canonicalFile = join(canonical, 'repo', 'a.ts');
    json(statePath, {
      version: 1,
      files: [
        {
          filePath: aliasedFile,
          revision: 4,
          annotations: [noteAt(aliasedFile)],
          commentThreads: [threadAt(aliasedFile)],
        },
      ],
    });
    const engine = createFileAnnotationEngine({
      dataRoot: () => canonical,
      platform: 'win32',
      statePath: () => statePath,
      stateVersion: 2,
      flushDirectory: () => Promise.resolve(),
    });
    const read = await engine.readDocument(SCOPE, canonicalFile);
    expect(read).toMatchObject({
      filePath: canonicalFile,
      revision: 4,
      annotations: [{ filePath: canonicalFile }],
      commentThreads: [{ anchor: { filePath: canonicalFile } }],
    });
    const saved = await engine.saveDocument({
      scope: SCOPE,
      document: {
        filePath: canonicalFile,
        annotations: [],
        commentThreads: [],
      },
      baseCommentThreadIds: [],
      expectedRevision: 4,
    });
    expect(saved.revision).toBe(5);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
      version: 2,
      files: [{ filePath: canonicalFile, revision: 5 }],
    });

    // Colliding canonical + aliased documents are refused without modifying disk.
    json(statePath, {
      version: 2,
      files: [
        {
          filePath: aliasedFile,
          revision: 5,
          annotations: [],
          commentThreads: [],
        },
        {
          filePath: canonicalFile,
          revision: 2,
          annotations: [],
          commentThreads: [],
        },
      ],
    });
    const beforeCollision = readFileSync(statePath, 'utf8');
    await expect(
      engine.readDocument(SCOPE, canonicalFile),
    ).rejects.toMatchObject({
      payload: { code: 'core.annotation.damagedState' },
    });
    expect(readFileSync(statePath, 'utf8')).toBe(beforeCollision);
  });

  it('completes the file_annotations owner flip on win32 even if restore-test scratch cleanup hits EBUSY', async () => {
    const dataRoot = getDataDir();
    indexOnDisk([SCOPE.projectId]);
    const statePath = getFileAnnotationsStateFilePath(
      SCOPE.projectId,
      SCOPE.worktreeId,
    );
    json(statePath, {
      version: 1,
      files: [
        {
          filePath: join(root, 'checkout', 'src', 'a.ts'),
          revision: 2,
          annotations: [],
          commentThreads: [],
        },
      ],
    });
    mockFs.failRmMatching = {
      pattern: /\.restore-test$/,
      codes: ['EBUSY', 'EPERM', 'EACCES', 'EBUSY', 'EBUSY', 'EBUSY'],
    };
    const logged: unknown[] = [];
    const daemonRows = jest
      .requireActual<typeof CoreStorage>('@canopy/core-runtime/storage')
      .STORAGE_OWNERSHIP.map(
        (row): CoreStorage.StorageOwnershipRow =>
          row.id === 'file_annotations'
            ? { ...row, transitionOwner: 'daemon' }
            : row,
      );
    const outcome = await activateFileAnnotationsOwnerFlip({
      dataRoot,
      ownership: daemonRows,
      preFlipWriters: () => Promise.resolve([]),
      syncDirectory: () => Promise.resolve('flushed'),
      flushRequiresWriteHandle: true,
      log: {
        error: (message, error): void => {
          logged.push([message, error]);
        },
      },
    });
    expect(outcome.kind).toBe('activated');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
      version: 2,
    });
    expect(logged.length).toBeGreaterThan(0);
  });

  it('opens directories with r+, retries transient Windows rename sharing violations, and fails bounded when blocked on win32', async () => {
    const dataRoot = getDataDir();
    const statePath = join(
      dataRoot,
      'workspaces',
      SCOPE.projectId,
      'worktree-data',
      SCOPE.worktreeId,
      'file-annotations.json',
    );
    mockFs.allowDirWriteOpen = true;
    mockFs.failRenamesTo = {
      path: statePath,
      codes: ['EPERM', 'EBUSY', 'EACCES'],
    };
    const engine = createFileAnnotationEngine({
      statePath: () => statePath,
      dataRoot: () => dataRoot,
      platform: 'win32',
      stateVersion: 2,
    });
    const saved = await engine.saveDocument({
      scope: SCOPE,
      document: {
        filePath: join(root, 'checkout', 'src', 'win.ts'),
        annotations: [],
        commentThreads: [],
      },
      baseCommentThreadIds: [],
    });
    expect(saved.revision).toBe(1);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
      version: 2,
    });
    expect(mockFs.failRenamesTo.codes).toEqual([]);
    expect(
      mockFs.opens.some(
        (entry) => entry.path === dirname(statePath) && entry.flags === 'r+',
      ),
    ).toBe(true);

    // Exhausted retries fail with the underlying error, leaving the state file
    // intact and cleaning up the staged temp file.
    const before = readFileSync(statePath, 'utf8');
    mockFs.failRenamesTo = {
      path: statePath,
      codes: Array<string>(10).fill('EBUSY'),
    };
    await expect(
      engine.saveDocument({
        scope: SCOPE,
        document: {
          filePath: join(root, 'checkout', 'src', 'win.ts'),
          annotations: [],
          commentThreads: [],
        },
        baseCommentThreadIds: [],
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject({ code: 'EBUSY' });
    expect(readFileSync(statePath, 'utf8')).toBe(before);
    expect(
      readdirSync(dirname(statePath)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('refuses a linked workspaces folder in readIndexedProjects without relying on O_NOFOLLOW', async () => {
    const outsideWorkspaces = join(root, 'outside-workspaces');
    const linkedRoot = join(root, 'linked-index-data');
    indexOnDisk(['project-linked'], join(outsideWorkspaces, 'index.json'));
    mkdirSync(linkedRoot, { recursive: true });
    symlinkSync(outsideWorkspaces, join(linkedRoot, 'workspaces'), 'junction');
    expect(await readIndexedProjects(linkedRoot)).toBeUndefined();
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

  const REMOTE_CALLER = remoteBridgeCaller(
    { controllerDeviceId: 'phone-1', bridgeId: 7 },
    ['core.annotation.write'],
  );

  /** Main's dispatcher over the real annotation adapter, as every caller reaches it. */
  function annotationDispatcher(): CanopyDispatcher<
    typeof ANNOTATION_QUERY_DEFINITIONS,
    typeof ANNOTATION_INSTRUCTION_DEFINITIONS,
    Record<never, never>
  > {
    const adapter = createCoreAnnotationAdapter({
      publish: jest.fn(() => Promise.resolve()),
    });
    return createCanopyDispatcher({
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
  }

  it.each([
    ['an agent action', AGENT_CALLER],
    ["a remote device's bridge", REMOTE_CALLER],
  ])(
    "sends the save of %s through main's dispatcher to the daemon on main's writer session where the row names it, writing nothing in process",
    async (_label, caller) => {
      setDaemonOwned('file_annotations');
      const instruction = daemonSession();
      await expect(
        annotationDispatcher().instruction(
          'core.annotation.document.save',
          SAVE,
          { caller },
        ),
      ).resolves.toEqual(SAVED);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(
        'core.annotation.document.save',
        SAVE,
      );
      expect(mockDaemon?.get).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:annotation-writes',
          grants: ['core.annotation.write'],
        }),
        expect.anything(),
      );
      expect(
        existsSync(
          getFileAnnotationsStateFilePath(SCOPE.projectId, SCOPE.worktreeId),
        ),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    "sends an agent's comment-tool reply (resolve: %s) to the daemon with its scope, writing nothing in process",
    async (resolve) => {
      setDaemonOwned('file_annotations');
      const repo: fileBrowserRoots.FileBrowserRoot = {
        repoId: 'golden-project',
        repoName: 'golden-project',
        absolutePath: '/repo',
        rootKind: 'git-repo',
        gitAware: false,
        excludedDescendantRoots: [],
      };
      jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockResolvedValue({
        roots: [repo],
        rootMap: new Map([['golden-project', repo]]),
      });
      const instruction = daemonSession(
        jest.fn(() => Promise.resolve({ resolved: resolve, ...SAVED })),
      );
      const result = await respondToFileComment(
        { ...SCOPE, threadId: 'thread-1', body: 'Done.', resolve },
        annotationDispatcher(),
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith('core.annotation.thread.reply', {
        scope: SCOPE,
        threadId: 'thread-1',
        body: 'Done.',
        resolve,
      });
      expect(result).toMatchObject({
        ok: true,
        resolved: resolve,
        document: { filePath: '/repo/a.ts', revision: 1 },
      });
      expect(
        existsSync(
          getFileAnnotationsStateFilePath(SCOPE.projectId, SCOPE.worktreeId),
        ),
      ).toBe(false);
    },
  );

  it("reports a reply the daemon acknowledged as outcome-unknown, never not found, when main can't read the saved document back", async () => {
    setDaemonOwned('file_annotations');
    // A host handle only the daemon resolves, for a thread main has no record of.
    const instruction = daemonSession(
      jest.fn(() =>
        Promise.resolve({
          resolved: false,
          document: {
            ...SAVED.document,
            file: { kind: 'host', handle: `h-${'0'.repeat(32)}` },
          },
        }),
      ),
    );
    await expect(
      respondToFileComment(
        { ...SCOPE, threadId: 'thread-1', body: 'Done.', resolve: false },
        annotationDispatcher(),
      ),
    ).resolves.toEqual({
      ok: false,
      resolved: false,
      error:
        'The reply may already be saved. Reload the thread before trying again.',
    });
    expect(instruction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an agent action', { ...AGENT_CALLER, grants: [] }],
    [
      "a remote device's bridge",
      remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, []),
    ],
  ])(
    'refuses the save of %s without its own write grant, sending nothing',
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
      ).toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(inProcess).not.toHaveBeenCalled();
      expect(mockDaemon?.get).not.toHaveBeenCalled();
    },
  );

  it('refuses a context without a caller with core.annotation.daemonOwned where the row names the daemon, sending nothing', async () => {
    setDaemonOwned('file_annotations');
    daemonSession();
    const inProcess = jest.fn(() => Promise.resolve(SAVED));
    expect(
      await settle(
        withSave(inProcess).instructions['core.annotation.document.save'](
          SAVE,
          context(undefined),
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
  });

  it("refuses an agent's reply for a code-review chat with no review target, sending nothing", async () => {
    setDaemonOwned('file_annotations');
    daemonSession();
    await expect(
      respondToFileCommentInSession({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: 'no-such-review',
        threadId: 'thread-1',
        body: 'Done.',
        resolve: true,
      }),
    ).resolves.toEqual({
      ok: false,
      resolved: false,
      error: 'No code-review target registered.',
    });
    expect(mockDaemon?.get).not.toHaveBeenCalled();
  });

  it.each([
    ['an agent action', AGENT_CALLER],
    ["a remote device's bridge", REMOTE_CALLER],
  ])(
    'answers the save of %s unavailable, never writing in process, when no daemon session opens',
    async (_label, caller) => {
      setDaemonOwned('file_annotations');
      const instruction = daemonSession();
      if (mockDaemon)
        mockDaemon.get = jest.fn(() =>
          Promise.reject(new Error('connect ECONNREFUSED')),
        );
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
          kind: 'unavailable',
          message: 'The annotation change could not be saved.',
        },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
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
    // A different data root refuses the agent's save.
    if (mockDaemon)
      mockDaemon.filesContext = (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({
          authorityId: 'local',
          canonicalDataRoot: join(root, 'different'),
        });
    const error = await settle(
      annotationDispatcher().instruction(
        'core.annotation.document.save',
        SAVE,
        { caller: AGENT_CALLER },
      ),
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

// CAN-9912 L6: desktop daemon route for core.workspace.import.
registerWorkspaceImportRouteSuite();
