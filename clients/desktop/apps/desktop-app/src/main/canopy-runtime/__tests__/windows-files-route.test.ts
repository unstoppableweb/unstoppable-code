import { registerWorktreeDiscardRouteSuite } from './daemon-worktree-discard-route-suite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  type FileHandle,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { connectCanopyClient } from '@canopy/core-client/node';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
  type LocalAuthorityObservation,
  windowsPrincipalObserver,
} from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyHandlerContext,
  type CanopyStreamFrame,
  type CanopyStreamHandle,
} from '@canopy/core-runtime';
import type {
  FilesystemNativeWatchListener,
  FilesystemNativeWatchOptions,
} from '@canopy/core-runtime/node';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CanopyStreamEnd,
  CanopyStreamItem,
  WorkerFilesystemWatchParams,
} from '@canopy/protocol/canopy-core';
import { openFenceOwner } from '../../../../../core-daemon/src/__tests__/fence-owner-fixtures';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import {
  seedFilesystemRecords,
  WORKTREE_IDS,
  worktreeHome,
} from '../../../../../core-daemon/src/__tests__/filesystem-fixtures';
import {
  FILE_TREE_REOPEN_DELAY_MS,
  registerFileTreeHandlers,
} from '../../ipc/file-tree';
import {
  registerFilePreviewHandlers,
  rethrowLegacyFileReadError,
} from '../../ipc/file-preview';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import * as fileBrowserRoots from '../../lib/file-browser-roots';
import * as workspaceActivity from '../../lib/workspace-activity';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import {
  getWorktreeAttachmentsDir,
  installDesktopWorktreeRowSource,
} from '../../lib/paths';
import { resolveWorktreeTargetIds } from '../../lib/resolve-worktree';
import {
  getWorkspaceType,
  registerWorkspaceTypes,
} from '../../lib/workspace-registry';
import { mainAdvisorFileTreeActionHost } from '../../app-advisor/advisor-file-tree-actions-host';
import { createDaemonEntryRoute } from '../daemon-entry-route';
import { DAEMON_FILES_PRODUCTION_SELECTION } from '../daemon-files-route';
import {
  DAEMON_ENTRY_PRODUCTION_SELECTION,
  isDaemonEntrySelected,
  routedEntryMutation,
  routedTextSave,
} from '../daemon-entry-selection';
import * as readRouteGuard from '../daemon-read-route-guard';
import {
  createDaemonEntryCapability,
  isDesktopDaemonFilesRouteTarget,
} from '../electron-daemon-files-routes';
import {
  createDaemonWatchRoute,
  DAEMON_WATCH_PLATFORMS,
  isDaemonWatchSelected,
  MAX_CHURN_REATTACHES,
  MAX_REFUSED_REOPENS,
  STABLE_REATTACH_MS,
  type DaemonWatchClient,
} from '../daemon-watch-route';
import {
  createDesktopRuntime,
  untrackOnClose,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { snapshotWorkCounters } from '@canopy/desktop-shared/node/work-counters';
import type * as FileWritesModule from '../../../../../../packages/core-runtime/src/node/filesystem/file-writes';
import {
  createElectronDaemonConnectionService,
  markUnreachable,
} from '../electron-daemon-connection';
import {
  createElectronDaemonHealth,
  getElectronDaemonHealth,
} from '../electron-daemon-health';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';
import {
  filesOutageCases,
  readDuringOutage,
} from './daemon-files-outage-cases';
import {
  bridgeCaller,
  createRouteHarness,
  deferred,
  FakeSender,
  FIXTURE_TYPES,
  localCaller,
  type RouteHarness,
} from './daemon-files-route-harness';

// A real win32 daemon loads the staged pipe module before anything else
// (`pnpm run build:core-daemon`), as the native watch golden does.
const STAGED = join(__dirname, '../../../../../../dist/core-daemon');
const WINDOWS_PROCESS_HELPER = join(STAGED, 'canopy-process-identity.exe');
const WINDOWS_DAEMON_START =
  process.platform === 'win32'
    ? {
        pipeSecurityModule: join(STAGED, 'windows-pipe-security.node'),
        windowsProcessPath: WINDOWS_PROCESS_HELPER,
      }
    : {};
// win32 has no principal fallback, so derive authority over the daemon's
// helper as main does (electron-daemon-host.ts).
const hostObservation = (): LocalAuthorityObservation =>
  hostLocalAuthorityObservation(
    process.platform === 'win32'
      ? windowsPrincipalObserver(WINDOWS_PROCESS_HELPER)
      : undefined,
  );

const scope = { workspaceId: 'single', worktreeId: WORKTREE_IDS.single };
const file = {
  scope,
  fileRootId: 'single',
  relativePath: 'README.md',
  maxBytes: 1024,
};
const search = {
  scope,
  fileRootId: 'single',
  query: '',
  mode: 'name' as const,
  limit: 1,
};
const sender = new FakeSender(5914);
const caller = localCaller(sender);
function context(signal = new AbortController().signal): CanopyHandlerContext {
  return { requestId: '5914', caller, metadata: {}, signal };
}
function refusal(
  kind: CanopyClientError['payload']['kind'],
): CanopyClientError {
  return new CanopyClientError({
    kind,
    message: 'Qualification refusal',
    retry: { kind: 'never' },
  });
}
let h: RouteHarness;

/**
 * A fresh copy of the shared write helper, standing in for another process
 * (desktop main or core-daemon): it shares no in-process replace queue.
 */
function loadFileWrites(): typeof FileWritesModule {
  let copy: typeof FileWritesModule | undefined;
  jest.isolateModules(() => {
    copy = jest.requireActual<typeof FileWritesModule>(
      '../../../../../../packages/core-runtime/src/node/filesystem/file-writes',
    );
  });
  if (!copy) throw new Error('The write helper did not load.');
  return copy;
}

/** A write host over one root that locks in `lockDirectory`. */
function sharedLockHost(root: string, lockDirectory: string): never {
  return {
    os: process.platform === 'win32' ? 'win32' : 'linux',
    assertMutable: () => undefined,
    roots: () =>
      Promise.resolve([
        { fileRootId: 'root', absolutePath: root, excludedDescendantRoots: [] },
      ]),
    fileWriteLockDirectory: lockDirectory,
  } as never;
}

async function versionOf(path: string): Promise<string> {
  const current = await stat(path);
  return `${current.size}:${Math.round(current.mtimeMs)}`;
}

async function until(done: () => boolean): Promise<void> {
  for (let wait = 0; !done() && wait < 300; wait += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Leg A's injection seams: an already-qualified table row plus explicit
// test selection. Native filesystem entry rules still come from Windows.
async function qualified(): Promise<RouteHarness> {
  h = await createRouteHarness({
    platform: 'linux',
    entryNamePlatform: 'win32',
    selectable: new Set(['roots', 'directory', 'file', 'search', 'link']),
  });
  return h;
}

afterEach(async () => {
  await h?.close();
  jest.restoreAllMocks();
});

describe('Windows Files route qualification contract', () => {
  it('selects Windows file, search and link for the daemon (CAN-9905) and keeps reserved Git cells blocked', async () => {
    h = await createRouteHarness({
      platform: 'win32',
      entryNamePlatform: 'win32',
    });
    expect([...DAEMON_FILES_PRODUCTION_SELECTION.win32]).toEqual([
      'roots',
      'directory',
      'file',
      'search',
      'link',
    ]);
    for (const operation of [
      'files.file',
      'files.search',
      'files.link',
    ] as const)
      expect(readRouteGuard.READ_ROUTE_TABLE[operation].win32.kind).toBe(
        'eligible',
      );
    for (const operation of [
      'git.branch.list',
      'git.remote.get',
      'git.worktree.health.get',
      'git.diff.get',
      'git.mergeBase.get',
      'git.branch.publication.get',
      'git.executable.get',
      // CAN-10349: the review read's Git reads joined the Windows manifest.
      'core.review.get',
    ] as const)
      expect(readRouteGuard.READ_ROUTE_TABLE[operation].win32.kind).toBe(
        'eligible',
      );
    expect(readRouteGuard.READ_ROUTE_TABLE['git.status.get'].win32.kind).toBe(
      'blocked',
    );
    const unexpected = (): Promise<never> =>
      Promise.reject(new Error('unexpected direct read'));
    const direct = jest.fn(unexpected);
    const result = await h.daemon.serve(
      'worker.filesystem.file.read',
      file,
      undefined,
    );
    await expect(
      h.route.file(file, context(), { sender }, { direct, capture: jest.fn() }),
    ).resolves.toEqual(result);
    const walk = h.route.searchWalk(scope, caller, { sender });
    expect(walk.backend).toBe('daemon');
    const directSearch = jest.fn(unexpected);
    const page = await h.route.search(
      search,
      context(),
      { sender },
      { walk, direct: directSearch, capture: jest.fn() },
    );
    expect(page.matches).toEqual(
      (await h.daemon.serve('worker.filesystem.search', search, undefined))
        .matches,
    );
    const link = await h.daemon.serve(
      'worker.filesystem.link.resolve',
      { scope, mode: 'transcript', href: 'README.md' },
      undefined,
    );
    const directLink = jest.fn(unexpected);
    await expect(
      h.route.link(
        { scope, mode: 'transcript', href: 'README.md' },
        context(),
        { sender },
        { direct: directLink, capture: jest.fn(), hostBase: false },
      ),
    ).resolves.toEqual(link);
    expect(direct).not.toHaveBeenCalled();
    expect(directSearch).not.toHaveBeenCalled();
    expect(directLink).not.toHaveBeenCalled();
    expect(h.connectionsFactory).toHaveBeenCalled();
  });

  it.each(filesOutageCases)(
    'refuses a local $operation read when $outage without replaying it',
    async (scenario) => {
      h = await createRouteHarness({ platform: 'win32' });
      const direct = jest.fn(() =>
        Promise.reject(new Error('unexpected direct read')),
      );
      const capture = jest.fn();
      await expect(
        readDuringOutage(h, scenario, direct, capture),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(direct).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      expect(h.connections.gets).toHaveLength(scenario.contacts);
      expect(h.daemon.queries).toHaveLength(scenario.queries);
    },
  );

  it('refuses a latched local read through the dispatcher and keeps the bridge on its direct reader', async () => {
    await qualified();
    h.health.noteFallback('files_reads', 'start_failed');
    await expect(h.roots(scope, sender)).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(h.direct.roots).not.toHaveBeenCalled();
    await expect(
      h.roots(scope, sender, bridgeCaller(sender, 'controller')),
    ).resolves.toHaveProperty('canonicalResult.roots');
    expect(h.direct.roots).toHaveBeenCalledTimes(1);
    expect(h.connectionsFactory).not.toHaveBeenCalled();
  });

  it.each(['latched', 'unreachable'] as const)(
    'shows the window a %s daemon as background_service_unavailable through file-tree:roots, never app.unexpected',
    async (outage) => {
      await qualified();
      if (outage === 'latched')
        h.health.noteFallback('files_reads', 'start_failed');
      else
        h.connections.fail = (): Error => {
          const error = new Error('failed to attach');
          markUnreachable(error, 'start_failed');
          return error;
        };
      const handlers = new Map<
        string,
        (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
      >();
      jest.spyOn(ipcMain, 'handle').mockImplementation((channel, listener) => {
        handlers.set(channel, listener as never);
      });
      const direct = jest.fn(() =>
        Promise.reject(new Error('unexpected direct read')),
      );
      registerFileTreeHandlers(h.runtime, () => caller);
      const rejection: unknown = await handlers
        .get(IPC_CHANNELS.fileTreeRoots)?.(
          { sender } as unknown as IpcMainInvokeEvent,
          {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
          },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      // The file preview's legacy conversion, through main's IPC rejection.
      const preview = await h.route
        .file(file, context(), { sender }, { direct, capture: jest.fn() })
        .then(
          () => undefined,
          (error: unknown) => {
            try {
              rethrowLegacyFileReadError(error);
            } catch (legacy) {
              return toIpcRejection(IPC_CHANNELS.fileReadPreview, legacy);
            }
          },
        );
      for (const [channel, refusal] of [
        [IPC_CHANNELS.fileTreeRoots, rejection],
        [IPC_CHANNELS.fileReadPreview, preview],
      ] as const) {
        if (!(refusal instanceof Error)) throw new Error('Expected a refusal');
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(channel, `${refusal.name}: ${refusal.message}`),
        );
        expect(decoded?.appError).toMatchObject({
          code: 'external.background_service_unavailable',
        });
        expect(decoded?.operationFailure).toEqual({
          status: 'unavailable',
          code: 'worker.filesystem.daemonUnavailable',
          retry: { kind: 'same_request' },
          effects: 'none',
        });
      }
      expect(h.direct.roots).not.toHaveBeenCalled();
      expect(direct).not.toHaveBeenCalled();
      expect(h.daemon.queries).toHaveLength(0);
    },
  );

  it('refuses a tagged unreachable read without sending mutations to the daemon', async () => {
    await qualified();
    const result = await h.daemon.serve(
      'worker.filesystem.file.read',
      file,
      undefined,
    );
    const direct = jest.fn(() => Promise.resolve(result));
    h.connections.fail = (): CanopyClientError => {
      const error = refusal('unavailable');
      markUnreachable(error, 'start_failed');
      return error;
    };
    await expect(
      h.route.file(file, context(), { sender }, { direct, capture: jest.fn() }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(direct).not.toHaveBeenCalled();
    expect(h.health.isLatched()).toBe(true);
    const calls = h.connections.gets.length;
    await expect(
      h.route.file(file, context(), { sender }, { direct, capture: jest.fn() }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(direct).not.toHaveBeenCalled();
    expect(h.connections.gets).toHaveLength(calls);
    await h.runtime.createFileTreeEntryForLegacyIpc(
      {
        operation: 'create-file',
        projectId: 'single',
        worktreeId: 'task',
        target: { repoId: 'single', relativePath: 'mutation-stays-local.txt' },
      },
      {
        caller: {
          ...caller,
          grants: [...caller.grants, 'worker.filesystem.write'],
        },
      },
    );
    expect(
      await readFile(
        join(
          h.dataRoot,
          'workspaces/single/worktrees/task/mutation-stays-local.txt',
        ),
        'utf8',
      ),
    ).toBe('');
    expect(h.connections.gets).toHaveLength(calls);
  }, 30_000);

  it('refuses a lost connection and preserves reached-daemon refusals', async () => {
    await qualified();
    const result = await h.daemon.serve(
      'worker.filesystem.file.read',
      file,
      undefined,
    );
    const direct = jest.fn(() => Promise.resolve(result));
    h.daemon.afterReply = (): Promise<void> => {
      h.connections.drop();
      return Promise.resolve();
    };
    await expect(
      h.route.file(file, context(), { sender }, { direct, capture: jest.fn() }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(direct).not.toHaveBeenCalled();
    expect(h.health.isLatched()).toBe(false);
    h.daemon.afterReply = null;
    direct.mockClear();
    for (const kind of [
      'permission_denied',
      'not_found',
      'capability_unavailable',
      'invalid_argument',
      'failed_precondition',
      'conflict',
      'resource_exhausted',
      'cancelled',
      'unavailable',
      'deadline_exceeded',
    ] as const) {
      h.daemon.fail = (): CanopyClientError => refusal(kind);
      await expect(
        h.route.file(
          file,
          context(),
          { sender },
          { direct, capture: jest.fn() },
        ),
      ).rejects.toMatchObject({ payload: { kind } });
    }
    expect(direct).not.toHaveBeenCalled();
  }, 30_000);

  it('cancels an in-flight read without falling back or latching unreachable', async () => {
    await qualified();
    const arrived = deferred();
    const release = deferred();
    h.daemon.beforeReply = async (): Promise<void> => {
      arrived.resolve();
      await release.promise;
    };
    const controller = new AbortController();
    const direct = jest.fn(() =>
      Promise.reject(new Error('must not fall back')),
    );
    const pending = h.route.file(
      file,
      context(controller.signal),
      { sender },
      { direct, capture: jest.fn() },
    );
    const rejected = expect(pending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    try {
      await arrived.promise;
      controller.abort();
    } finally {
      release.resolve();
    }
    await rejected;
    expect(direct).not.toHaveBeenCalled();
    expect(h.health.isLatched()).toBe(false);
  }, 30_000);

  it('pins search cursors to their original backend across loss, reattachment and the unreachable latch', async () => {
    await qualified();
    const direct = jest.fn(() =>
      Promise.reject(new Error('search must not change backend')),
    );
    const walk = h.route.searchWalk(scope, caller, { sender });
    expect(walk.backend).toBe('daemon');
    const first = await h.route.search(
      search,
      context(),
      { sender },
      { walk, direct, capture: jest.fn() },
    );
    expect(first.nextCursor).not.toBeNull();
    h.connections.reattach();
    h.health.noteFallback('files_reads', 'start_failed');
    const next = { ...search, cursor: first.nextCursor ?? undefined };
    // A latched cursor cannot be spent on a different backend.
    const before = h.connections.gets.length;
    await expect(
      h.route.search(
        next,
        context(),
        { sender },
        { walk, direct, capture: jest.fn() },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(h.connections.gets).toHaveLength(before);
    h.health.observe({ kind: 'reached' });
    const second = await h.route.search(
      next,
      context(),
      { sender },
      { walk, direct, capture: jest.fn() },
    );
    const lostCursor = second.nextCursor;
    expect(lostCursor).not.toBeNull();
    h.daemon.afterReply = (): Promise<void> => {
      h.connections.drop();
      return Promise.resolve();
    };
    await expect(
      h.route.search(
        { ...search, cursor: lostCursor ?? undefined },
        context(),
        { sender },
        { walk, direct, capture: jest.fn() },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(direct).not.toHaveBeenCalled();
    h.daemon.afterReply = null;
    h.health.noteFallback('files_reads', 'start_failed');
    const latched = h.route.searchWalk(scope, caller, { sender });
    expect(latched.backend).toBe('daemon');
    const contacts = h.connections.gets.length;
    // A walk selected during the outage stays refused even if the latch clears.
    h.health.observe({ kind: 'reached' });
    await expect(
      h.route.search(
        search,
        context(),
        { sender },
        { walk: latched, direct, capture: jest.fn() },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(direct).not.toHaveBeenCalled();
    expect(h.connections.gets).toHaveLength(contacts);
  }, 30_000);
});

describe('daemon filesystem watch route (CAN-3166)', () => {
  type WatchItem = CanopyStreamItem<'worker.filesystem.watch'>;
  type WatchEnd = CanopyStreamEnd<'worker.filesystem.watch'>;
  type WatchFrame = CanopyStreamFrame<WatchItem, WatchEnd>;
  type WatchHandle = CanopyStreamHandle<WatchItem, WatchEnd>;

  class WatchSender extends FakeSender {
    public readonly sent: Array<{ channel: string; payload: unknown }> = [];
    public send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload });
    }
  }

  async function waitFor<T>(
    read: () => T | undefined,
    label: string,
    timeoutMs = 10_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  it('routes file-tree:watch-start to a real daemon, delivers file-tree:changed, and unsubscribes on file-tree:watch-stop', async () => {
    const dataRoot = await realpath(
      await mkdtemp(join(tmpdir(), 'can3166-watch-')),
    );
    await seedFilesystemRecords(dataRoot);
    registerWorkspaceTypes(new Map(FIXTURE_TYPES));

    interface RecordedNativeWatch {
      readonly path: string;
      readonly options: FilesystemNativeWatchOptions;
      readonly listener: FilesystemNativeWatchListener;
      closed: boolean;
    }
    const nativeWatches: RecordedNativeWatch[] = [];
    const attachedRequests: string[] = [];

    // Before the daemon starts: a throw here can't leak a running daemon.
    const { authorityId } = await deriveLocalAuthorityIdentity(
      { brandId: 'canopy', dataRoot },
      hostObservation(),
    );

    const daemon = await startCanopyDaemon({
      dataRoot,
      secureDataRoot: join(dataRoot, 'secure'),
      brandId: 'canopy',
      coworkManagedDirName: '.canopy',
      runtimeMode: 'dev',
      buildVersion: 'can-3166-watch-route',
      environment: process.env,
      ...WINDOWS_DAEMON_START,
      filesystemWatch: {
        onAttached: (ctx) => {
          attachedRequests.push(ctx.requestId);
        },
        watch: (watchPath, options, listener) => {
          const entry: RecordedNativeWatch = {
            path: watchPath,
            options,
            listener,
            closed: false,
          };
          nativeWatches.push(entry);
          return {
            close: (): void => {
              entry.closed = true;
            },
            on: (): undefined => undefined,
          };
        },
      },
    });

    const lifetime = createElectronDaemonCallerLifetime();
    const health = createElectronDaemonHealth({
      warn: (): void => undefined,
      info: (): void => undefined,
    });
    const connections =
      createElectronDaemonConnectionService<ElectronDaemonClient>({
        enabled: true,
        authorityId,
        attach: async (signal) =>
          connectCanopyClient({
            endpoint: {
              kind: daemon.descriptor.endpoint.kind,
              path: daemon.descriptor.endpoint.path,
              auth: {
                secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
                dataRootHash: createHash('sha256')
                  .update(dataRoot)
                  .digest('hex'),
              },
            },
            definitions: ELECTRON_DAEMON_DEFINITIONS,
            clientName: 'desktop',
            clientVersion: '0',
            signal,
          }),
      });

    const watchRoute = createDaemonWatchRoute({
      platform: 'linux',
      lifetime,
      connections: () => connections,
      hostContext: () => Promise.resolve({ authorityId }),
      workspaceType: (id) => (id === 'single' ? 'single-repo' : null),
      resolveWorktreeTargetIds: (projectId, worktreeId) =>
        projectId === 'single' && worktreeId === WORKTREE_IDS.single
          ? { projectId, worktreeId }
          : null,
      waitToReopen: () => Promise.resolve(),
      reachability: {
        isLatched: () => health.isLatched(),
        noteFallback: (reason) => health.noteFallback('files_reads', reason),
      },
    });

    const directWatchCalled = jest.fn();
    const worktreeRoot = worktreeHome(dataRoot, 'single');
    const runtime = createDesktopRuntime({
      services: {
        listFileTreeRoots: () =>
          Promise.resolve({
            roots: [
              {
                repoId: 'single',
                repoName: 'single',
                absolutePath: worktreeRoot,
                rootKind: 'git-repo' as const,
              },
            ],
          }),
        listFileTreeDirectory: () => Promise.resolve({ entries: [] }),
      },
      daemonWatchRoute: () => watchRoute,
      filesystemWatch: {
        watch: (watchPath, options, listener) => {
          directWatchCalled(watchPath, options, listener);
          return {
            close: (): void => undefined,
            on: (): undefined => undefined,
          };
        },
      },
      shutdownTimeoutMs: 1_000,
    });

    const handlers = new Map<
      string,
      (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    >();
    const handleSpy = jest
      .spyOn(ipcMain, 'handle')
      .mockImplementation((channel, listener) => {
        handlers.set(channel, listener);
      });
    const removeSpy = jest
      .spyOn(ipcMain, 'removeHandler')
      .mockImplementation(() => undefined);

    try {
      const watchSender = new WatchSender(6166);
      const watchCaller = localCaller(watchSender);
      registerFileTreeHandlers(runtime, () => watchCaller);

      const startHandler = handlers.get(IPC_CHANNELS.fileTreeWatchStart);
      const stopHandler = handlers.get(IPC_CHANNELS.fileTreeWatchStop);
      expect(startHandler).toBeDefined();
      expect(stopHandler).toBeDefined();

      const ipcEvent = {
        sender: watchSender,
      } as unknown as IpcMainInvokeEvent;
      await startHandler?.(ipcEvent, {
        projectId: 'single',
        worktreeId: WORKTREE_IDS.single,
      });

      const native = await waitFor(
        () =>
          attachedRequests.length > 0
            ? nativeWatches.find((entry) => entry.path === worktreeRoot)
            : undefined,
        'daemon native watch attachment',
      );
      expect(directWatchCalled).not.toHaveBeenCalled();

      // Trigger a real filesystem notification on the daemon's watch handle.
      native.listener('change', 'README.md');

      const pushed = await waitFor(
        () =>
          watchSender.sent.find(
            (entry) => entry.channel === IPC_CHANNELS.fileTreeChanged,
          ),
        'file-tree:changed IPC event',
      );
      // changeCount may be > 1 if the initial-attach overflow fires within the
      // same 120 ms debounce window as the native event.
      expect(pushed.payload).toMatchObject({
        projectId: 'single',
        worktreeId: WORKTREE_IDS.single,
      });
      expect(
        (pushed.payload as { changeCount: number }).changeCount,
      ).toBeGreaterThanOrEqual(1);

      // Verify the shared window session stays active after watch-stop unsubscribes.
      const sharedSession = await connections.get(
        { ...watchCaller, authorityId },
        lifetime.ownerFor(watchSender),
      );
      expect(sharedSession.lease.state).toBe('active');

      await stopHandler?.(ipcEvent, {
        projectId: 'single',
        worktreeId: WORKTREE_IDS.single,
      });

      await waitFor(
        () => (native.closed ? true : undefined),
        'daemon native watch release via core.events.unsubscribe',
      );
      expect(sharedSession.lease.state).toBe('active');
    } finally {
      handleSpy.mockRestore();
      removeSpy.mockRestore();
      runtime.closeFileTreeWatchesForLegacyIpc();
      await runtime.shutdown();
      lifetime.disposeAll();
      await connections.dispose();
      await daemon.stop('can-3166 watch route test');
      await rm(dataRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('recovers a live daemon watch across stream drops with overflow rescans and respects the reachability latch', async () => {
    const lifetime = createElectronDaemonCallerLifetime();
    const watchSender = new WatchSender(6167);
    const watchCaller = localCaller(watchSender);
    let latched = false;
    const reopenGates: Array<{
      readonly promise: Promise<void>;
      resolve: () => void;
      reject: (reason: unknown) => void;
    }> = [];
    const openCalls: Array<{
      params: WorkerFilesystemWatchParams;
      onFrame: (frame: WatchFrame) => void;
      closed: boolean;
    }> = [];

    const watchRoute = createDaemonWatchRoute({
      platform: 'darwin',
      lifetime,
      hostContext: () => Promise.resolve({ authorityId: 'auth-watch' }),
      connections: () => ({
        get: (): Promise<{ readonly client: DaemonWatchClient }> =>
          Promise.resolve({
            client: {
              signal: new AbortController().signal,
              manifest: {
                has: (kind, name) =>
                  kind === 'streams' && name === 'worker.filesystem.watch',
              },
              openStream: (
                _name,
                params,
                streamOptions,
              ): Promise<WatchHandle> => {
                const record = {
                  params,
                  onFrame: (frame: WatchFrame): void => {
                    streamOptions?.onFrame?.(frame);
                  },
                  closed: false,
                };
                openCalls.push(record);
                const handle: WatchHandle = {
                  requestId: `req-${openCalls.length}`,
                  openResult: {
                    subscriptionId: `sub-${openCalls.length}`,
                    acceptedCursor: null,
                  },
                  frames: {
                    async *[Symbol.asyncIterator](): AsyncGenerator<WatchFrame> {},
                  },
                  onFrame: () => (): void => undefined,
                  close: (): void => {
                    record.closed = true;
                  },
                };
                return Promise.resolve(handle);
              },
            },
          }),
      }),
      workspaceType: (id) => (id === 'single' ? 'single-repo' : null),
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      waitToReopen: (signal) => {
        let resolve = (): void => undefined;
        let reject: (reason: unknown) => void = () => undefined;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const gate = { promise, resolve, reject };
        reopenGates.push(gate);
        signal.addEventListener('abort', () => gate.reject(signal.reason), {
          once: true,
        });
        return gate.promise;
      },
      reachability: {
        isLatched: () => latched,
        noteFallback: (): void => undefined,
      },
    });

    const frames: WatchFrame[] = [];
    const opened = await watchRoute.open(
      {
        scope,
        fileRootId: 'single',
        cursor: { daemonEpoch: 'epoch-0', sequence: 1 },
      },
      {
        caller: watchCaller,
        onFrame: (frame) => {
          frames.push(frame);
        },
      },
      { sender: watchSender },
    );
    await opened.attached;
    expect(openCalls).toHaveLength(1);
    // Initial attach always emits an overflow so the consumer rescans for changes
    // that happened between openStream being sent and native watching starting.
    expect(frames[0]?.kind === 'item' && frames[0].item.kind).toBe('overflow');

    // Deliver a real item, then drop the daemon stream as unavailable.
    openCalls[0].onFrame({
      kind: 'item',
      cursor: { daemonEpoch: 'epoch-1', sequence: 1 },
      item: {
        changeId: 'epoch-1:1',
        kind: 'modified',
        relativePath: 'README.md',
        previousRelativePath: null,
        version: null,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(frames[1]?.kind === 'item' && frames[1].item.kind).toBe('modified');

    // Latch reachability before dropping; recovery waits, detached, with no
    // rescan of its own (the reattach emits the one that covers the gap).
    latched = true;
    openCalls[0].onFrame({
      kind: 'end',
      cursor: { daemonEpoch: 'epoch-1', sequence: 1 },
      outcome: 'error',
      error: {
        kind: 'unavailable',
        message: 'Daemon restarted.',
        retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
      },
    });
    expect(frames).toHaveLength(2);

    await waitFor(
      () => (reopenGates.length >= 1 ? true : undefined),
      'first reopen gate',
    );
    reopenGates[0].resolve();
    await waitFor(
      () => (reopenGates.length >= 2 ? true : undefined),
      'second reopen gate while latched',
    );
    // Still latched: must not have contacted connections.get.
    expect(openCalls).toHaveLength(1);

    // Unlatch and let the next reopen proceed cleanly without cursor.
    latched = false;
    reopenGates[1].resolve();
    await waitFor(
      () => (openCalls.length === 2 ? true : undefined),
      'reopened watch stream',
    );
    expect(openCalls[1].params.cursor).toBeUndefined();
    // The reattach emits the one overflow that covers the detached gap.
    expect(frames[2]?.kind === 'item' && frames[2].item.kind).toBe('overflow');
    expect(frames).toHaveLength(3);

    openCalls[1].onFrame({
      kind: 'item',
      cursor: { daemonEpoch: 'epoch-2', sequence: 1 },
      item: {
        changeId: 'epoch-2:1',
        kind: 'created',
        relativePath: 'new.txt',
        previousRelativePath: null,
        version: null,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(frames[3]?.kind === 'item' && frames[3].item.kind).toBe('created');

    opened.handle.close();
    expect(openCalls[1].closed).toBe(true);
    lifetime.disposeAll();
  });

  it('selects win32 and keeps unknown-host, latched, non-local, unreachable, unadvertised and gitHead watches on direct fallback without premature end frames', async () => {
    // CAN-9905: Windows serves file-tree watches through the daemon too.
    expect(DAEMON_WATCH_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(isDaemonWatchSelected('darwin')).toBe(true);
    expect(isDaemonWatchSelected('linux')).toBe(true);
    expect(isDaemonWatchSelected('win32')).toBe(true);
    expect(isDaemonWatchSelected(null)).toBe(false);

    const lifetime = createElectronDaemonCallerLifetime();
    const watchSender = new WatchSender(6168);
    const watchCaller = localCaller(watchSender);
    const makeDirectHandle = (): Promise<{
      handle: WatchHandle;
      attached: Promise<void>;
    }> =>
      Promise.resolve({
        handle: {
          requestId: 'direct',
          openResult: { subscriptionId: 'direct-sub', acceptedCursor: null },
          frames: {
            async *[Symbol.asyncIterator](): AsyncGenerator<WatchFrame> {},
          },
          onFrame: () => (): void => undefined,
          close: (): void => undefined,
        },
        attached: Promise.resolve(),
      });

    const getSpy = jest.fn();
    const fallbackNote = jest.fn();

    // 1. An unknown host stays in process; Windows contacts the daemon
    // (here an older one without the stream, so it then falls back).
    const routeFor = (
      platform: 'win32' | null,
      get: jest.Mock,
    ): ReturnType<typeof createDaemonWatchRoute> =>
      createDaemonWatchRoute({
        platform,
        lifetime,
        hostContext: () => Promise.resolve({ authorityId: 'auth' }),
        connections: () => ({ get }),
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId, worktreeId) => ({
          projectId,
          worktreeId,
        }),
        waitToReopen: () => Promise.resolve(),
      });
    const unknownDirect = jest.fn(makeDirectHandle);
    await routeFor(null, getSpy).open(
      { scope, fileRootId: 'single' },
      { caller: watchCaller },
      { sender: watchSender },
      { direct: unknownDirect },
    );
    expect(unknownDirect).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();
    const winGet = jest.fn().mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: () => false },
        openStream: jest.fn(),
      },
    });
    const winDirect = jest.fn(makeDirectHandle);
    await routeFor('win32', winGet).open(
      { scope, fileRootId: 'single' },
      { caller: watchCaller },
      { sender: watchSender },
      { direct: winDirect },
    );
    expect(winGet).toHaveBeenCalledTimes(1);
    expect(winDirect).toHaveBeenCalledTimes(1);

    // 2. Latched health stays in process.
    const latchedRoute = createDaemonWatchRoute({
      platform: 'linux',
      lifetime,
      hostContext: () => Promise.resolve({ authorityId: 'auth' }),
      connections: () => ({ get: getSpy }),
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      waitToReopen: () => Promise.resolve(),
      reachability: {
        isLatched: () => true,
        noteFallback: fallbackNote,
      },
    });
    const latchedDirect = jest.fn(makeDirectHandle);
    await latchedRoute.open(
      { scope, fileRootId: 'single' },
      { caller: watchCaller },
      { sender: watchSender },
      { direct: latchedDirect },
    );
    expect(latchedDirect).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    // 3. Excluded workspace stays in process.
    const excludedDirect = jest.fn(makeDirectHandle);
    const activeRoute = createDaemonWatchRoute({
      platform: 'linux',
      lifetime,
      hostContext: () => Promise.resolve({ authorityId: 'auth' }),
      connections: () => ({ get: getSpy }),
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      waitToReopen: () => Promise.resolve(),
      reachability: {
        isLatched: () => false,
        noteFallback: fallbackNote,
      },
    });
    await activeRoute.open(
      {
        scope: {
          workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          worktreeId: 'wt-viewer',
        },
        fileRootId: 'viewer',
      },
      { caller: watchCaller },
      { sender: watchSender },
      { direct: excludedDirect },
    );
    expect(excludedDirect).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    // 4. Non-local caller stays in process.
    const remoteDirect = jest.fn(makeDirectHandle);
    const remoteCaller: CanopyCallerDescriptor = {
      ...watchCaller,
      interfaceKind: 'portal',
    };
    await activeRoute.open(
      { scope, fileRootId: 'single' },
      { caller: remoteCaller },
      { sender: watchSender },
      { direct: remoteDirect },
    );
    expect(remoteDirect).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    // 5. Unreachable daemon on initial open notes fallback and runs direct
    // without emitting a spurious end frame to onFrame.
    getSpy.mockRejectedValueOnce(
      markUnreachable(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'Daemon could not start.',
          retry: { kind: 'never' },
        }),
        'start_failed',
      ),
    );
    const unreachableFrames: WatchFrame[] = [];
    const unreachableDirect = jest.fn(makeDirectHandle);
    await activeRoute.open(
      { scope, fileRootId: 'single' },
      {
        caller: watchCaller,
        onFrame: (frame) => unreachableFrames.push(frame),
      },
      { sender: watchSender },
      { direct: unreachableDirect },
    );
    expect(unreachableDirect).toHaveBeenCalledTimes(1);
    expect(fallbackNote).toHaveBeenCalledWith('start_failed');
    expect(unreachableFrames).toEqual([]);

    // 6. Older daemon whose manifest omits worker.filesystem.watch falls back
    // to direct without emitting an end frame.
    getSpy.mockResolvedValueOnce({
      client: {
        signal: new AbortController().signal,
        manifest: { has: () => false },
        openStream: jest.fn(),
      },
    });
    const unadvertisedFrames: WatchFrame[] = [];
    const unadvertisedDirect = jest.fn(makeDirectHandle);
    await activeRoute.open(
      { scope, fileRootId: 'single' },
      {
        caller: watchCaller,
        onFrame: (frame) => unadvertisedFrames.push(frame),
      },
      { sender: watchSender },
      { direct: unadvertisedDirect },
    );
    expect(unadvertisedDirect).toHaveBeenCalledTimes(1);
    expect(unadvertisedFrames).toEqual([]);

    // 7. gitHead watches stay in process, and closeFileTreeWatchesForLegacyIpc
    // closes active daemon watch handles on shutdown.
    const daemonClosed = jest.fn();
    const daemonWatchSpy = jest.fn(() =>
      Promise.resolve({
        handle: {
          requestId: 'daemon-req',
          openResult: { subscriptionId: 'daemon-sub', acceptedCursor: null },
          frames: {
            async *[Symbol.asyncIterator](): AsyncGenerator<WatchFrame> {},
          },
          onFrame: () => (): void => undefined,
          close: daemonClosed,
        },
        attached: Promise.resolve(),
      }),
    );
    const runtime = createDesktopRuntime({
      services: {
        listFileTreeRoots: () => Promise.resolve({ roots: [] }),
        listFileTreeDirectory: () => Promise.resolve({ entries: [] }),
      },
      daemonWatchRoute: () => ({ open: daemonWatchSpy }),
      shutdownTimeoutMs: 1_000,
    });
    try {
      await runtime.openFileTreeWatchForLegacyIpc(
        { scope, fileRootId: 'single' },
        { caller: watchCaller },
        { sender: watchSender },
      );
      expect(daemonWatchSpy).toHaveBeenCalledTimes(1);
      runtime.closeFileTreeWatchesForLegacyIpc();
      expect(daemonClosed).toHaveBeenCalledTimes(1);

      const gitHeadOpen = await runtime.openGitHeadWatchForBranchObserver(
        { scope, fileRootId: 'single' },
        { caller: watchCaller },
      );
      await expect(gitHeadOpen.attached).rejects.toBeInstanceOf(
        CanopyOperationError,
      );
      // gitHead must never touch daemonWatchRoute.
      expect(daemonWatchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
      lifetime.disposeAll();
    }
  });
});

// CAN-3166: route-level unit coverage for the daemon filesystem watch (the
// open-to-attach gap rescan and the bounded recovery and hand-off), kept in
// this registered golden rather than a file of its own. Its helpers are
// scoped here so they do not collide with the round-trip fixtures above.
describe('daemon filesystem watch route units (CAN-3166)', () => {
  type WatchItem = CanopyStreamItem<'worker.filesystem.watch'>;
  type WatchEnd = CanopyStreamEnd<'worker.filesystem.watch'>;
  type WatchFrame = CanopyStreamFrame<WatchItem, WatchEnd>;
  type WatchHandle = CanopyStreamHandle<WatchItem, WatchEnd>;

  const scope = { workspaceId: 'single', worktreeId: 'wt-gap' };

  function makeHandle(onClose?: () => void): WatchHandle {
    return {
      requestId: randomUUID(),
      openResult: { subscriptionId: randomUUID(), acceptedCursor: null },
      frames: { async *[Symbol.asyncIterator]() {} },
      onFrame: () => () => undefined,
      close: onClose ?? (() => undefined),
    };
  }

  function makeClient(
    onOpen?: (params: WorkerFilesystemWatchParams) => void,
  ): DaemonWatchClient {
    return {
      signal: new AbortController().signal,
      manifest: {
        has: (kind, name) =>
          kind === 'streams' && name === 'worker.filesystem.watch',
      },
      openStream(_name, params): Promise<WatchHandle> {
        onOpen?.(params);
        // Resolves immediately — simulates the dispatcher returning the handle
        // before the daemon handler has set up the native watcher.
        return Promise.resolve(makeHandle());
      },
    };
  }

  /**
   * Tests for the gap between openStream resolving and the daemon's native
   * watcher actually starting (CAN-3166 Codex review should-fix).
   *
   * The dispatcher fires the stream handler async and returns the openResult
   * before the handler completes, so openStream resolves while the daemon is
   * still running resolveWatchTarget + planTree + registry.acquire.  Any
   * filesystem change in that window is lost unless the route covers it.
   *
   * Fix: rescan() is now called unconditionally after every accept(), not only
   * on reconnect, so the consumer always gets an overflow that triggers a
   * re-read of the current filesystem state.
   */
  describe('daemon-watch-route gap coverage (CAN-3166)', () => {
    it('emits overflow immediately after initial attach so gap changes are not lost', async () => {
      const lifetime = createElectronDaemonCallerLifetime();
      const sender = new FakeSender(9001);
      const caller = localCaller(sender);

      const route = createDaemonWatchRoute({
        platform: 'darwin',
        lifetime,
        hostContext: () => Promise.resolve({ authorityId: 'auth-gap' }),
        connections: () => ({
          get: (): Promise<{ readonly client: DaemonWatchClient }> =>
            Promise.resolve({ client: makeClient() }),
        }),
        workspaceType: (id): 'single-repo' | null =>
          id === 'single' ? 'single-repo' : null,
        resolveWorktreeTargetIds: (
          projectId,
          worktreeId,
        ): { projectId: string; worktreeId: string } => ({
          projectId,
          worktreeId,
        }),
        waitToReopen: (): Promise<void> => Promise.resolve(),
      });

      const frames: WatchFrame[] = [];
      const opened = await route.open(
        { scope, fileRootId: 'single' },
        { caller, onFrame: (frame) => frames.push(frame) },
        { sender },
      );

      await opened.attached;

      // The route must emit an overflow right after the initial openStream
      // returns, before any real daemon events arrive.  This overflow tells the
      // consumer to re-scan the current filesystem state so that changes which
      // occurred during the gap (after openStream was sent but before the daemon's
      // registry.acquire started native watching) are not silently missed.
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        kind: 'item',
        item: { kind: 'overflow', relativePath: '' },
      });

      opened.handle.close();
      lifetime.disposeAll();
    });

    it('emits overflow on initial attach even when a resume cursor is supplied', async () => {
      const lifetime = createElectronDaemonCallerLifetime();
      const sender = new FakeSender(9002);
      const caller = localCaller(sender);

      let capturedParams: WorkerFilesystemWatchParams | undefined;
      const route = createDaemonWatchRoute({
        platform: 'linux',
        lifetime,
        hostContext: () => Promise.resolve({ authorityId: 'auth-cursor' }),
        connections: () => ({
          get: (): Promise<{ readonly client: DaemonWatchClient }> =>
            Promise.resolve({
              client: makeClient((p) => {
                capturedParams = p;
              }),
            }),
        }),
        workspaceType: (id): 'single-repo' | null =>
          id === 'single' ? 'single-repo' : null,
        resolveWorktreeTargetIds: (
          projectId,
          worktreeId,
        ): { projectId: string; worktreeId: string } => ({
          projectId,
          worktreeId,
        }),
        waitToReopen: (): Promise<void> => Promise.resolve(),
      });

      const frames: WatchFrame[] = [];
      const opened = await route.open(
        {
          scope,
          fileRootId: 'single',
          // A cursor from a previous session — the route forwards it to the daemon.
          cursor: { daemonEpoch: 'epoch-prev', sequence: 42 },
        },
        { caller, onFrame: (frame) => frames.push(frame) },
        { sender },
      );

      await opened.attached;

      // The cursor is forwarded to the daemon as requested.
      expect(capturedParams?.cursor).toEqual({
        daemonEpoch: 'epoch-prev',
        sequence: 42,
      });

      // Even with a cursor, an overflow is emitted on initial attach so the
      // consumer rescans for events missed while native watching had not started.
      expect(frames[0]).toMatchObject({
        kind: 'item',
        item: { kind: 'overflow', relativePath: '' },
      });

      opened.handle.close();
      lifetime.disposeAll();
    });

    it('overflow is delivered synchronously before attached settles, so the consumer receives it on first drain', async () => {
      const lifetime = createElectronDaemonCallerLifetime();
      const sender = new FakeSender(9003);
      const caller = localCaller(sender);

      const route = createDaemonWatchRoute({
        platform: 'darwin',
        lifetime,
        hostContext: () => Promise.resolve({ authorityId: 'auth-sync' }),
        connections: () => ({
          get: (): Promise<{ readonly client: DaemonWatchClient }> =>
            Promise.resolve({ client: makeClient() }),
        }),
        workspaceType: (id): 'single-repo' | null =>
          id === 'single' ? 'single-repo' : null,
        resolveWorktreeTargetIds: (
          projectId,
          worktreeId,
        ): { projectId: string; worktreeId: string } => ({
          projectId,
          worktreeId,
        }),
        waitToReopen: (): Promise<void> => Promise.resolve(),
      });

      const framesBeforeAttached: WatchFrame[] = [];
      let attachedResolved = false;

      const framesOnFrame: WatchFrame[] = [];
      const opened = await route.open(
        { scope, fileRootId: 'single' },
        {
          caller,
          onFrame: (frame) => {
            framesOnFrame.push(frame);
            // Record whether attached has resolved by the time each frame arrives.
            // Because the promise microtask queue hasn't flushed before onFrame is
            // called synchronously during drain(), the overflow arrives in the same
            // synchronous turn as accept(), before the caller awaits attached.
            if (!attachedResolved) framesBeforeAttached.push(frame);
          },
        },
        { sender },
      );

      attachedResolved = true; // set after open() (not after await attached)
      await opened.attached;

      // The overflow was delivered synchronously during open(), before the
      // caller had a chance to await attached.
      expect(framesBeforeAttached).toHaveLength(1);
      expect(framesBeforeAttached[0]).toMatchObject({
        kind: 'item',
        item: { kind: 'overflow', relativePath: '' },
      });

      opened.handle.close();
      lifetime.disposeAll();
    });
  });

  /**
   * Review follow-up (CAN-3166): an open watch whose daemon goes away for good
   * must not go silent. With a fallback it moves to the in-process watch; with
   * none it ends retryably so the consumer reopens.
   */
  describe('daemon-watch-route recovery bounds (CAN-3166)', () => {
    const settle = async (rounds = 50): Promise<void> => {
      for (let i = 0; i < rounds; i += 1)
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const item = (relativePath: string): WatchFrame => ({
      kind: 'item',
      cursor: { daemonEpoch: 'direct', sequence: 1 },
      item: {
        changeId: `direct:${relativePath}`,
        kind: 'modified',
        relativePath,
        previousRelativePath: null,
        version: null,
        occurredAt: new Date().toISOString(),
      },
    });
    const drop: WatchFrame = {
      kind: 'end',
      cursor: { daemonEpoch: 'epoch-1', sequence: 1 },
      outcome: 'error',
      error: {
        kind: 'unavailable',
        message: 'Daemon restarted.',
        retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
      },
    };

    interface Harness {
      readonly route: ReturnType<typeof createDaemonWatchRoute>;
      readonly streams: Array<(frame: WatchFrame) => void>;
      readonly noted: string[];
      readonly direct: {
        calls: number;
        closed: number;
        relayed: number;
        /** Emits from the in-process watch, as the native watcher would. */
        emit: (frame: WatchFrame) => void;
      };
      readonly fallback: {
        readonly direct: (mode?: {
          readonly relay: (frame: WatchFrame) => void;
        }) => Promise<{
          handle: WatchHandle;
          attached: Promise<void>;
        }>;
      };
      readonly lifetime: ReturnType<typeof createElectronDaemonCallerLifetime>;
      readonly sender: FakeSender;
      readonly caller: ReturnType<typeof localCaller>;
      readonly reopens: () => number;
    }
    function harness(options: {
      readonly latched: () => boolean;
      readonly hostFails?: () => boolean;
      /** The consumer a production fallback is opened with (its onFrame). */
      readonly consumer?: (frame: WatchFrame) => void;
      /** The in-process watch's attach outcome; attached by default. */
      readonly directAttached?: () => Promise<void>;
      /** Makes every daemon reopen (after the first open) fail with this. */
      readonly reopenError?: () => Error;
      /** Makes the first daemon open fail with this. */
      readonly openError?: () => Error;
      /** The route's clock (churn window). */
      readonly now?: () => number;
      /** A frame the in-process watch emits before direct() resolves. */
      readonly directEarly?: WatchFrame;
      /** Every daemon reopen ends before openStream resolves. */
      readonly endBeforeResolve?: boolean;
    }): Harness {
      const streams: Array<(frame: WatchFrame) => void> = [];
      const noted: string[] = [];
      const subscribers: Array<(frame: WatchFrame) => void> = [];
      let reopens = 0;
      const direct = {
        calls: 0,
        closed: 0,
        relayed: 0,
        emit: (frame: WatchFrame): void => {
          for (const subscriber of subscribers) subscriber(frame);
        },
      };
      const lifetime = createElectronDaemonCallerLifetime();
      const sender = new FakeSender(7301);
      const caller = localCaller(sender);
      const route = createDaemonWatchRoute({
        platform: 'linux',
        ...(options.now && { now: options.now }),
        lifetime,
        hostContext: (): Promise<{ readonly authorityId: string }> =>
          options.hostFails?.()
            ? Promise.reject(new Error('host gone'))
            : Promise.resolve({ authorityId: 'auth-bounds' }),
        connections: () => ({
          get: (): Promise<{ readonly client: DaemonWatchClient }> =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: {
                  has: (kind, name): boolean =>
                    kind === 'streams' && name === 'worker.filesystem.watch',
                },
                openStream: (
                  _name,
                  _params,
                  streamOptions,
                ): Promise<WatchHandle> => {
                  if (streams.length === 0 && options.openError)
                    return Promise.reject(options.openError());
                  if (streams.length >= 1 && options.reopenError) {
                    reopens += 1;
                    return Promise.reject(options.reopenError());
                  }
                  streams.push((frame) => streamOptions?.onFrame?.(frame));
                  if (streams.length > 1 && options.endBeforeResolve)
                    streamOptions?.onFrame?.(drop);
                  return Promise.resolve(makeHandle());
                },
              },
            }),
        }),
        workspaceType: (id): 'single-repo' | null =>
          id === 'single' ? 'single-repo' : null,
        resolveWorktreeTargetIds: (
          projectId,
          worktreeId,
        ): { projectId: string; worktreeId: string } => ({
          projectId,
          worktreeId,
        }),
        waitToReopen: (): Promise<void> => Promise.resolve(),
        reachability: {
          isLatched: options.latched,
          noteFallback: (reason): void => {
            noted.push(reason);
          },
        },
      });
      const fallback = {
        // Like production: opened without `relay`, the in-process watch feeds
        // the caller's consumer itself, so a relaying route would see doubles.
        direct: (mode?: {
          readonly relay: (frame: WatchFrame) => void;
        }): Promise<{ handle: WatchHandle; attached: Promise<void> }> => {
          direct.calls += 1;
          // Like production: the relay is the watch's own onFrame from its
          // first frame on; without it, the consumer is.
          if (mode?.relay) {
            direct.relayed += 1;
            subscribers.push(mode.relay);
            // A frame the in-process watch emits before direct() resolves.
            if (options.directEarly) mode.relay(options.directEarly);
          } else if (options.consumer) subscribers.push(options.consumer);
          const handle: WatchHandle = {
            ...makeHandle(() => {
              direct.closed += 1;
            }),
            onFrame: (next): (() => void) => {
              subscribers.push(next);
              return (): void => undefined;
            },
          };
          const attached = options.directAttached?.() ?? Promise.resolve();
          void attached.catch(() => undefined);
          return Promise.resolve({ handle, attached });
        },
      };
      return {
        reopens: (): number => reopens,
        route,
        streams,
        noted,
        direct,
        fallback,
        lifetime,
        sender,
        caller,
      };
    }

    it('hands an open watch to the in-process watch once the latch stays set', async () => {
      let latched = false;
      const frames: WatchFrame[] = [];
      const h = harness({
        latched: () => latched,
        consumer: (frame): void => {
          frames.push(frame);
        },
      });
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
        h.fallback,
      );
      await opened.attached;
      latched = true;
      h.streams[0](drop);
      await settle();
      // No daemon reopen while latched; the direct watch took over.
      expect(h.streams).toHaveLength(1);
      expect(h.direct.calls).toBe(1);
      expect(frames.at(-1)).toMatchObject({
        kind: 'item',
        item: { kind: 'overflow' },
      });
      expect(h.direct.relayed).toBe(1);
      expect(h.noted).toEqual(['host_unavailable']);
      h.direct.emit(item('after-handoff.txt'));
      // Exactly once: the route relays, the in-process watch does not also feed
      // the consumer (it would in production without `relay`).
      expect(
        frames.filter(
          (frame) =>
            frame.kind === 'item' &&
            frame.item.relativePath === 'after-handoff.txt',
        ),
      ).toHaveLength(1);
      expect(frames.some((frame) => frame.kind === 'end')).toBe(false);
      opened.handle.close();
      expect(h.direct.closed).toBe(1);
      h.lifetime.disposeAll();
    });

    it('leaves the daemon when reattached streams keep dropping quickly, and not when they stay up', async () => {
      for (const stable of [false, true]) {
        let clock = 1_000_000;
        const h = harness({ latched: () => false, now: () => clock });
        const frames: WatchFrame[] = [];
        const opened = await h.route.open(
          { scope, fileRootId: 'single' },
          { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
          { sender: h.sender },
          h.fallback,
        );
        await opened.attached;
        // Each accepted stream is dropped again, quickly or after a stable
        // period; a quick reattach must not reset the recovery bounds.
        for (let round = 0; round < MAX_CHURN_REATTACHES + 2; round += 1) {
          if (h.direct.calls > 0) break;
          if (stable) clock += STABLE_REATTACH_MS + 1;
          h.streams[h.streams.length - 1](drop);
          await settle();
          // Each real drop counts once: nothing leaves the daemon before the
          // MAX_CHURN_REATTACHES-th quick drop.
          if (round < MAX_CHURN_REATTACHES - 1) expect(h.direct.calls).toBe(0);
        }
        if (stable) {
          expect(h.direct.calls).toBe(0);
          expect(h.streams.length).toBe(MAX_CHURN_REATTACHES + 3);
        } else {
          expect(h.direct.relayed).toBe(1);
          // The first open plus MAX_CHURN_REATTACHES - 1 quick reattaches.
          expect(h.streams.length).toBe(MAX_CHURN_REATTACHES);
        }
        expect(frames.some((frame) => frame.kind === 'end')).toBe(false);
        opened.handle.close();
        h.lifetime.disposeAll();
      }
    });

    it('counts a reopen that ends before openStream resolves as churn and leaves at the bound', async () => {
      const h = harness({ latched: () => false, endBeforeResolve: true });
      const frames: WatchFrame[] = [];
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
        h.fallback,
      );
      await opened.attached;
      h.streams[0](drop);
      await settle(200);
      // The first open plus MAX_CHURN_REATTACHES - 1 reopens that ended early.
      expect(h.streams.length).toBe(MAX_CHURN_REATTACHES);
      expect(h.direct.relayed).toBe(1);
      expect(frames.some((frame) => frame.kind === 'end')).toBe(false);
      opened.handle.close();
      h.lifetime.disposeAll();
    });

    it('loses no frame the in-process watch emits before the hand-off is in place', async () => {
      let latched = false;
      const h = harness({
        latched: () => latched,
        directEarly: {
          kind: 'end',
          cursor: { daemonEpoch: 'direct', sequence: 1 },
          outcome: 'error',
          error: {
            kind: 'internal',
            message: 'The native watcher stopped at once.',
            retry: { kind: 'never' },
          },
        },
      });
      const frames: WatchFrame[] = [];
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
        h.fallback,
      );
      await opened.attached;
      latched = true;
      h.streams[0](drop);
      await settle();
      expect(h.direct.relayed).toBe(1);
      expect(frames.at(-1)).toMatchObject({
        kind: 'end',
        outcome: 'error',
        error: { message: 'The native watcher stopped at once.' },
      });
      h.lifetime.disposeAll();
    });

    it('a failed open rejects once and sends no end frame', async () => {
      const h = harness({
        latched: () => false,
        openError: () =>
          new CanopyOperationError({
            kind: 'internal',
            message: 'The daemon watch failed.',
            retry: { kind: 'never' },
          }),
      });
      const frames: WatchFrame[] = [];
      await expect(
        h.route.open(
          { scope, fileRootId: 'single' },
          { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
          { sender: h.sender },
          h.fallback,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
      await settle();
      expect(frames).toEqual([]);
      expect(h.direct.calls).toBe(0);
      h.lifetime.disposeAll();
    });

    it('ends with the in-process attach error when the hand-off cannot attach', async () => {
      let latched = false;
      const h = harness({
        latched: () => latched,
        directAttached: () =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'internal',
              message: 'The native watcher could not attach.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const frames: WatchFrame[] = [];
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
        h.fallback,
      );
      await opened.attached;
      latched = true;
      h.streams[0](drop);
      await settle();
      expect(h.direct.relayed).toBe(1);
      expect(frames.at(-1)).toMatchObject({
        kind: 'end',
        outcome: 'error',
        error: {
          kind: 'internal',
          message: 'The native watcher could not attach.',
        },
      });
      expect(h.direct.closed).toBe(1);
      h.lifetime.disposeAll();
    });

    it.each<[string, number, CanopyOperationError]>([
      [
        'a capability_unavailable reopen (the daemon stopped serving watches)',
        1,
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'The daemon does not serve filesystem watches.',
          retry: { kind: 'never' },
        }),
      ],
      [
        'persistent resource_exhausted reopens (every stream slot taken)',
        MAX_REFUSED_REOPENS,
        new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'Too many streams.',
          retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
        }),
      ],
    ])(
      'hands off after %s, as the open-time fallback would',
      async (_name, reopens, error) => {
        const h = harness({ latched: () => false, reopenError: () => error });
        const frames: WatchFrame[] = [];
        const opened = await h.route.open(
          { scope, fileRootId: 'single' },
          { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
          { sender: h.sender },
          h.fallback,
        );
        await opened.attached;
        h.streams[0](drop);
        await settle(200);
        expect(h.direct.relayed).toBe(1);
        expect(frames.some((frame) => frame.kind === 'end')).toBe(false);
        // The reopens the route tried before it left the daemon.
        expect(h.reopens()).toBe(reopens);
        opened.handle.close();
        expect(h.direct.closed).toBe(1);
        h.lifetime.disposeAll();
      },
    );

    it('hands off after bounded unreachable reopens and reports the fallback', async () => {
      let hostDown = false;
      const h = harness({ latched: () => false, hostFails: () => hostDown });
      const frames: WatchFrame[] = [];
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
        h.fallback,
      );
      await opened.attached;
      hostDown = true;
      h.streams[0](drop);
      await settle(200);
      expect(h.direct.calls).toBe(1);
      expect(h.noted).toEqual(['host_unavailable']);
      expect(frames.some((frame) => frame.kind === 'end')).toBe(false);
      opened.handle.close();
      expect(h.direct.closed).toBe(1);
      h.lifetime.disposeAll();
    });

    it('without a fallback, ends retryably once the latch outlasts its bound', async () => {
      let latched = false;
      const h = harness({ latched: () => latched });
      const frames: WatchFrame[] = [];
      const opened = await h.route.open(
        { scope, fileRootId: 'single' },
        { caller: h.caller, onFrame: (frame): number => frames.push(frame) },
        { sender: h.sender },
      );
      await opened.attached;
      latched = true;
      h.streams[0](drop);
      await settle(200);
      expect(h.streams).toHaveLength(1);
      expect(frames.at(-1)).toMatchObject({
        kind: 'end',
        outcome: 'error',
        error: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
        },
      });
      h.lifetime.disposeAll();
    });

    it.each(['end', 'shutdown', 'attach-failed'])(
      'empties legacy watch tracking after a hand-off %s',
      async (ending) => {
        let latched = false;
        const h = harness({ latched: () => latched });
        const roots = [
          {
            repoId: 'single',
            repoName: 'single',
            absolutePath: '/watch-tracking/single',
            rootKind: 'git-repo' as const,
            gitAware: true,
            excludedDescendantRoots: [],
          },
        ];
        const runtime = createDesktopRuntime({
          services: {
            listFileTreeRoots: () => Promise.resolve({ roots }),
            listFileTreeDirectory: () => Promise.resolve({ entries: [] }),
          },
          daemonWatchRoute: () => h.route,
          daemonWatchSelected: () => true,
          filesystemWatch: {
            services: {
              getFileBrowserRoots: () =>
                Promise.resolve({
                  roots,
                  rootMap: new Map(roots.map((root) => [root.repoId, root])),
                }),
              getSupplementalWatchPaths: () => [],
              getGitHeadPath: () =>
                Promise.resolve('/watch-tracking/single/.git/HEAD'),
              isGitCheckout: () => Promise.resolve(true),
              findRepositoryCheckoutPath: () => Promise.resolve(null),
            },
            lstat: () => Promise.resolve({}),
            watch: () => {
              if (ending === 'attach-failed') throw new Error('Cannot attach.');
              return {
                close: (): void => undefined,
                on: (): undefined => undefined,
              };
            },
          },
          shutdownTimeoutMs: 1_000,
        });
        const additions = jest.spyOn(Set.prototype, 'add');
        try {
          const opened = await runtime.openFileTreeWatchForLegacyIpc(
            { scope, fileRootId: 'single' },
            { caller: h.caller, onFrame: () => undefined },
            { sender: h.sender },
          );
          await opened.attached;
          // Observe the actual tracking set without adding a production test seam.
          const candidate: unknown = additions.mock.contexts.find(
            (_set, index) => additions.mock.calls[index][0] === opened.handle,
          );
          if (!(candidate instanceof Set))
            throw new Error('Missing watch tracking set.');
          const tracked: Set<unknown> = candidate;
          expect(tracked.size).toBe(1);
          expect(opened.isDaemonRouted?.()).toBe(true);
          latched = true;
          h.streams[0](drop);
          await settle();
          if (ending === 'attach-failed') {
            expect(tracked.size).toBe(0);
            // Until the delegate attaches, its failure must trigger the IPC
            // owner's daemon recovery instead of the in-process end policy.
            expect(opened.isDaemonRouted?.()).toBe(true);
            return;
          }
          expect(tracked?.size).toBe(2);
          expect(opened.isDaemonRouted?.()).toBe(false);
          if (ending === 'end') {
            // The delegate ends independently; its end propagates to the outer handle.
            const delegate = Array.from(tracked).find(
              (handle): handle is WatchHandle =>
                handle !== opened.handle &&
                typeof handle === 'object' &&
                handle !== null &&
                'close' in handle &&
                typeof handle.close === 'function',
            );
            expect(delegate).toBeDefined();
            delegate?.close();
            await settle();
          } else await runtime.shutdown();
          expect(tracked?.size).toBe(0);
        } finally {
          additions.mockRestore();
          await runtime.shutdown();
          h.lifetime.disposeAll();
        }
      },
    );

    it('an unselected host never builds the daemon watch route (no Files consumer side effect)', async () => {
      const lifetime = createElectronDaemonCallerLifetime();
      const sender = new FakeSender(7302);
      const caller = localCaller(sender);
      const buildRoute = jest.fn(() => ({
        open: jest.fn(),
      }));
      const runtime = createDesktopRuntime({
        services: {
          listFileTreeRoots: () => Promise.resolve({ roots: [] }),
          listFileTreeDirectory: () => Promise.resolve({ entries: [] }),
        },
        daemonWatchRoute: buildRoute,
        daemonWatchSelected: () => false,
        shutdownTimeoutMs: 1_000,
      });
      try {
        const opened = await runtime
          .openFileTreeWatchForLegacyIpc(
            { scope, fileRootId: 'single' },
            { caller },
            { sender },
          )
          .catch(() => undefined);
        opened?.handle.close();
        expect(buildRoute).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
        lifetime.disposeAll();
      }
    });

    it('falls back on the shared daemon lease refusal while preserving real root failures', async () => {
      for (const [message, fallback] of [
        [DAEMON_LEASE_REQUIRED_MESSAGE, true],
        ['The file root does not exist.', false],
      ] as const) {
        const h = harness({
          latched: () => false,
          openError: () =>
            new CanopyOperationError({
              kind: 'not_found',
              message,
              retry: { kind: 'never' },
            }),
        });
        const opened = h.route.open(
          { scope, fileRootId: 'single' },
          { caller: h.caller },
          { sender: h.sender },
          h.fallback,
        );
        try {
          if (fallback) (await opened).handle.close();
          else
            await expect(opened).rejects.toMatchObject({
              payload: { kind: 'not_found', message },
            });
          expect(h.direct.calls).toBe(fallback ? 1 : 0);
        } finally {
          h.lifetime.disposeAll();
        }
      }
    });
  });
});

// CAN-3166: file-tree's side of the daemon watch, driven through the real
// IPC handlers over a fake dispatcher: an absent hidden attachments root is
// tolerated however the refusal arrives, and a root whose stream ends after
// attaching is reopened (off the daemon once it churns) instead of going
// silently stale.
describe('file-tree watch over the daemon route (CAN-3166)', () => {
  type TreeFrame = CanopyStreamFrame<
    CanopyStreamItem<'worker.filesystem.watch'>,
    CanopyStreamEnd<'worker.filesystem.watch'>
  >;
  type TreeHandle = CanopyStreamHandle<
    CanopyStreamItem<'worker.filesystem.watch'>,
    CanopyStreamEnd<'worker.filesystem.watch'>
  >;
  interface OpenCall {
    readonly fileRootId: string;
    readonly routed: boolean;
    readonly onFrame: (frame: TreeFrame) => void;
  }
  class TreeSender extends FakeSender {
    public readonly sent: Array<{ channel: string; payload: unknown }> = [];
    public send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload });
    }
  }
  const treeHandle = (
    onClose: () => void = (): void => undefined,
  ): TreeHandle => ({
    requestId: randomUUID(),
    openResult: { subscriptionId: randomUUID(), acceptedCursor: null },
    frames: { async *[Symbol.asyncIterator](): AsyncGenerator<TreeFrame> {} },
    onFrame: () => (): void => undefined,
    close: onClose,
  });
  const notFound = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'not_found',
      message: 'The file root does not exist.',
      retry: { kind: 'never' },
    });
  const request = { projectId: 'single', worktreeId: 'wt-tree' };

  function startWatch(
    open: (call: OpenCall) => Promise<{
      handle: TreeHandle;
      attached: Promise<void>;
      isDaemonRouted?: () => boolean;
    }>,
    routed = true,
  ): {
    readonly calls: OpenCall[];
    readonly sender: TreeSender;
    readonly started: Promise<unknown>;
    readonly restore: () => void;
  } {
    const calls: OpenCall[] = [];
    const dispatcher = {
      isFileTreeWatchDaemonRouted: (): boolean => routed,
      queryFileTreeRootsForLegacyIpc: (): Promise<unknown> =>
        Promise.resolve({
          canonicalResult: {
            roots: [{ fileRootId: 'single', kind: 'git-repo' }],
          },
          legacyResult: {
            roots: [
              {
                repoId: 'single',
                repoName: 'single',
                absolutePath: '/canopy-tree-test/single',
                rootKind: 'git-repo',
              },
            ],
          },
        }),
      openFileTreeWatchForLegacyIpc: (
        params: { readonly fileRootId: string },
        options: { readonly onFrame?: (frame: TreeFrame) => void },
        route: unknown,
      ): Promise<{ handle: TreeHandle; attached: Promise<void> }> => {
        const call = {
          fileRootId: params.fileRootId,
          routed: route !== undefined,
          onFrame: (frame: TreeFrame): void => options.onFrame?.(frame),
        };
        calls.push(call);
        return open(call).then((opened) => ({
          ...opened,
          isDaemonRouted: opened.isDaemonRouted ?? (() => routed),
        }));
      },
    } as unknown as DesktopCanopyDispatcher;
    const handlers = new Map<
      string,
      (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    >();
    const handleSpy = jest
      .spyOn(ipcMain, 'handle')
      .mockImplementation((channel, listener) => {
        handlers.set(channel, listener);
      });
    const removeSpy = jest
      .spyOn(ipcMain, 'removeHandler')
      .mockImplementation(() => undefined);
    const sender = new TreeSender(7401);
    registerFileTreeHandlers(dispatcher, () => localCaller(sender));
    const started = Promise.resolve(
      handlers.get(IPC_CHANNELS.fileTreeWatchStart)?.(
        { sender } as unknown as IpcMainInvokeEvent,
        request,
      ),
    );
    return {
      calls,
      sender,
      started,
      restore: (): void => {
        void handlers.get(IPC_CHANNELS.fileTreeWatchStop)?.(
          { sender } as unknown as IpcMainInvokeEvent,
          request,
        );
        handleSpy.mockRestore();
        removeSpy.mockRestore();
      },
    };
  }

  it.each([
    ['refused at open (the daemon client rejects openStream)', 'open'],
    ['refused at attach (the daemon handler ends the stream)', 'attach'],
  ])('tolerates an absent hidden attachments root %s', async (_name, where) => {
    const watch = startWatch((call) => {
      if (call.fileRootId === 'single')
        return Promise.resolve({
          handle: treeHandle(),
          attached: Promise.resolve(),
        });
      if (where === 'open') return Promise.reject(notFound());
      const attached = Promise.reject(notFound());
      attached.catch(() => undefined);
      return Promise.resolve({ handle: treeHandle(), attached });
    });
    try {
      await expect(watch.started).resolves.toBeUndefined();
      expect(watch.calls.map((call) => call.fileRootId)).toHaveLength(2);
    } finally {
      watch.restore();
    }
  });

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const sleep = (ms: number): Promise<void> =>
    jest.advanceTimersByTimeAsync(ms);
  const endWith = (retry: 'after_refresh' | 'never'): TreeFrame => ({
    kind: 'end',
    cursor: { daemonEpoch: 'e', sequence: 1 },
    outcome: 'error',
    error:
      retry === 'never'
        ? {
            kind: 'internal',
            message: 'The watch failed.',
            retry: { kind: 'never' },
          }
        : {
            kind: 'unavailable',
            message: 'The background service is unavailable; reopen the watch.',
            retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
          },
  });
  /** Every open attaches; counts closes per root so a give-up is visible. */
  function attachingWatch(routed = true): {
    readonly watch: ReturnType<typeof startWatch>;
    readonly closes: Map<string, number>;
    readonly single: () => OpenCall[];
    readonly changed: () => number;
  } {
    const closes = new Map<string, number>();
    const watch = startWatch(
      (call) =>
        Promise.resolve({
          handle: treeHandle(() =>
            closes.set(call.fileRootId, (closes.get(call.fileRootId) ?? 0) + 1),
          ),
          attached: Promise.resolve(),
        }),
      routed,
    );
    return {
      watch,
      closes,
      single: () => watch.calls.filter((call) => call.fileRootId === 'single'),
      changed: () =>
        watch.sender.sent.filter(
          (entry) => entry.channel === IPC_CHANNELS.fileTreeChanged,
        ).length,
    };
  }
  const attachments = (closes: Map<string, number>): number =>
    Array.from(closes)
      .filter(([id]) => id !== 'single')
      .reduce((sum, [, count]) => sum + count, 0);

  it('reopens a daemon root after a delay and recovers after the churn cap without another watch-start', async () => {
    const t = attachingWatch();
    try {
      await t.watch.started;
      expect(t.single()).toHaveLength(1);
      // Not reopened at once: only after FILE_TREE_REOPEN_DELAY_MS.
      t.single()[0].onFrame(endWith('after_refresh'));
      await sleep(FILE_TREE_REOPEN_DELAY_MS / 3);
      expect(t.single()).toHaveLength(1);
      await sleep(FILE_TREE_REOPEN_DELAY_MS);
      expect(t.single()).toHaveLength(2);
      expect(t.single()[1].routed).toBe(true);
      for (let end = 2; end < MAX_CHURN_REATTACHES; end += 1) {
        t.single()[t.single().length - 1].onFrame(endWith('after_refresh'));
        await sleep(FILE_TREE_REOPEN_DELAY_MS + 100);
      }
      expect(t.single()).toHaveLength(MAX_CHURN_REATTACHES);
      expect(attachments(t.closes)).toBe(0);
      // The cap slows recovery, without relying on another renderer start.
      t.single()[t.single().length - 1].onFrame(endWith('after_refresh'));
      await sleep(FILE_TREE_REOPEN_DELAY_MS + 100);
      expect(t.single()).toHaveLength(MAX_CHURN_REATTACHES);
      expect(attachments(t.closes)).toBe(0);
      expect(t.changed()).toBe(MAX_CHURN_REATTACHES * 2 - 1);
      await sleep(STABLE_REATTACH_MS);
      expect(t.single()).toHaveLength(MAX_CHURN_REATTACHES + 1);
      expect(attachments(t.closes)).toBe(0);
      const changed = t.changed();
      t.single()
        .at(-1)
        ?.onFrame({
          kind: 'item',
          cursor: { daemonEpoch: 'recovered', sequence: 1 },
          item: {
            kind: 'overflow',
            changeId: 'recovered:1',
            relativePath: '',
            previousRelativePath: null,
            version: null,
            occurredAt: new Date().toISOString(),
          },
        });
      await sleep(200);
      expect(t.changed()).toBeGreaterThan(changed);
    } finally {
      t.watch.restore();
    }
  });

  it('backs off after a terminal daemon end and recovers without another watch-start', async () => {
    const t = attachingWatch();
    try {
      await t.watch.started;
      t.single()[0].onFrame(endWith('never'));
      await sleep(FILE_TREE_REOPEN_DELAY_MS + 100);
      expect(t.single()).toHaveLength(1);
      expect(attachments(t.closes)).toBe(0);
      expect(t.changed()).toBe(1);
      await sleep(STABLE_REATTACH_MS);
      expect(t.single()).toHaveLength(2);
    } finally {
      t.watch.restore();
    }
  });

  it('never reopens an in-process root', async () => {
    const t = attachingWatch(false);
    try {
      await t.watch.started;
      t.single()[0].onFrame(endWith('after_refresh'));
      await sleep(FILE_TREE_REOPEN_DELAY_MS + 100);
      expect(t.single()).toHaveLength(1);
      // The pre-daemon behavior: the ended root is dropped, nothing else.
      expect(attachments(t.closes)).toBe(0);
      expect(t.changed()).toBe(0);
    } finally {
      t.watch.restore();
    }
  });

  it.each(['after_refresh', 'never'] as const)(
    'leaves an in-process fallback root alone on a selected host after %s',
    async (retry) => {
      const closes = jest.fn();
      const watch = startWatch((call) =>
        Promise.resolve({
          handle: treeHandle(closes),
          attached: Promise.resolve(),
          isDaemonRouted: () => call.fileRootId !== 'single',
        }),
      );
      try {
        await watch.started;
        watch.calls[0].onFrame(endWith(retry));
        await sleep(STABLE_REATTACH_MS * 2);
        expect(watch.calls).toHaveLength(2);
        expect(closes).not.toHaveBeenCalled();
        expect(watch.sender.sent).toHaveLength(0);
      } finally {
        watch.restore();
      }
    },
  );

  it.each(['open', 'attach'])(
    'keeps retrying after a fresh %s failure and closes failed handles',
    async (failure) => {
      let attempts = 0;
      const failedClose = jest.fn();
      const watch = startWatch((call) => {
        if (call.fileRootId === 'single' && ++attempts === 2) {
          if (failure === 'open') return Promise.reject(notFound());
          const attached = Promise.reject(notFound());
          void attached.catch(() => undefined);
          return Promise.resolve({ handle: treeHandle(failedClose), attached });
        }
        return Promise.resolve({
          handle: treeHandle(),
          attached: Promise.resolve(),
        });
      });
      try {
        await watch.started;
        watch.calls[0].onFrame(endWith('after_refresh'));
        await sleep(FILE_TREE_REOPEN_DELAY_MS);
        expect(attempts).toBe(2);
        expect(failedClose).toHaveBeenCalledTimes(failure === 'attach' ? 1 : 0);
        await sleep(STABLE_REATTACH_MS);
        expect(attempts).toBe(3);
      } finally {
        watch.restore();
      }
    },
  );

  it('cancels a pending recovery when the renderer stops watching', async () => {
    const t = attachingWatch();
    await t.watch.started;
    t.single()[0].onFrame(endWith('never'));
    t.watch.restore();
    await sleep(STABLE_REATTACH_MS * 2);
    expect(t.single()).toHaveLength(1);
  });

  it('a relay hand-off handle leaves the tracked set on close, not only on an end', () => {
    let innerCloses = 0;
    const inner = treeHandle(() => {
      innerCloses += 1;
    });
    const tracked = new Set<TreeHandle>([inner]);
    const wrapped = untrackOnClose(tracked, inner);
    expect(wrapped.requestId).toBe(inner.requestId);
    expect(wrapped.openResult).toBe(inner.openResult);
    wrapped.close();
    expect(tracked.has(inner)).toBe(false);
    expect(innerCloses).toBe(1);
  });
});

describe('Windows entry selection (CAN-9905)', () => {
  const entryContext = { sender, caller };
  const ownerLifetime = {
    ownerFor: (): AbortSignal => new AbortController().signal,
  };
  const hostContext = (): Promise<{ authorityId: string }> =>
    Promise.resolve({ authorityId: 'local' });

  it('selects file-tree mutations and text saves on every platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect([...DAEMON_ENTRY_PRODUCTION_SELECTION[platform]]).toEqual([
        'delete',
        'copy',
        'move',
        'create-file',
        'create-directory',
        'save',
      ]);
      for (const operation of DAEMON_ENTRY_PRODUCTION_SELECTION[platform])
        expect(isDaemonEntrySelected(operation, platform)).toBe(true);
    }
    expect(isDaemonEntrySelected('delete', null)).toBe(false);
  });

  it('keeps a desktop that cannot own the split-lock fence in process before any daemon contact', async () => {
    const get = jest.fn();
    const attached = createDaemonEntryCapability({
      lifetime: ownerLifetime as never,
      hostContext: hostContext,
      connections: () => ({ get }),
      fenceOwned: () => false,
    });
    await expect(
      attached('delete', entryContext as never),
    ).resolves.toMatchObject({ kind: 'not_capable' });
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValue({
      client: {
        manifest: {
          has: (_kind: string, operation: string): boolean =>
            operation === 'worker.filesystem.entry.move',
        },
      },
    });
    const owned = createDaemonEntryCapability({
      lifetime: ownerLifetime as never,
      hostContext: hostContext,
      connections: () => ({ get }),
      fenceOwned: () => true,
    });
    await expect(owned('move', entryContext as never)).resolves.toMatchObject({
      kind: 'capable',
    });
    await expect(owned('copy', entryContext as never)).resolves.toMatchObject({
      kind: 'not_capable',
    });
  });

  it('checks both instructions before routing a file create that may need parents', async () => {
    const lifetime = createElectronDaemonCallerLifetime();
    const advertised = new Set(['worker.filesystem.file.write']);
    const schemaRevisions = new Map<string, number>();
    const client = {
      manifest: {
        has: (_kind: string, name: string): boolean => advertised.has(name),
        schemaRevisions,
      },
    };
    const check = createDaemonEntryCapability({
      lifetime,
      hostContext,
      connections: () => ({
        get: (): Promise<{ client: typeof client }> =>
          Promise.resolve({ client }),
      }),
    });
    try {
      // A daemon that serves file.write without the shared replace lock (a
      // build before revision 2) keeps every save in main.
      expect((await check('save', entryContext)).kind).toBe('not_capable');
      schemaRevisions.set('worker.filesystem.file.write', 1);
      expect((await check('save', entryContext)).kind).toBe('not_capable');
      schemaRevisions.set('worker.filesystem.file.write', 2);
      expect((await check('save', entryContext)).kind).toBe('capable');
      expect((await check('create-file', entryContext)).kind).toBe(
        'not_capable',
      );
      advertised.add('worker.filesystem.directory.create');
      expect((await check('create-file', entryContext)).kind).toBe('capable');
      advertised.delete('worker.filesystem.file.write');
      expect((await check('create-file', entryContext)).kind).toBe(
        'not_capable',
      );
      expect((await check('create-directory', entryContext)).kind).toBe(
        'capable',
      );
    } finally {
      lifetime.disposeAll();
    }
  });

  it('runs a change the daemon is not capable of in process, never sending it', async () => {
    const mutate = jest.fn();
    const response = { ok: true } as never;
    const direct = jest.fn(() => Promise.resolve(response));
    await expect(
      routedEntryMutation(
        {
          entryRoute: () => ({
            mutate,
            save: jest.fn(),
            capability: (): Promise<{
              kind: 'not_capable';
              owner: AbortSignal;
            }> =>
              Promise.resolve({
                kind: 'not_capable',
                owner: new AbortController().signal,
              }),
          }),
          routeTarget: () => true,
          host: {} as never,
          direct,
        },
        {
          operation: 'delete',
          projectId: 'single',
          worktreeId: 'task',
          target: { repoId: 'single', relativePath: 'README.md' },
        } as never,
        caller,
        { sender },
      ),
    ).resolves.toBe(response);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('serializes a core-daemon save and a main save of one file across processes, so one gets a version conflict', async () => {
    // Two module copies of the shared write helper stand in for the two
    // processes: neither sees the other's in-process replace queue.
    const daemonProcess = loadFileWrites();
    const mainProcess = loadFileWrites();
    expect(daemonProcess.writeFilesystemFile).not.toBe(
      mainProcess.writeFilesystemFile,
    );
    const dataRoot = await mkdtemp(join(tmpdir(), 'file-write-lock-'));
    try {
      const root = join(dataRoot, 'root');
      await mkdir(root);
      const path = join(root, 'shared.txt');
      await writeFile(path, 'base');
      const expectedVersion = await versionOf(path);
      // Both hosts name the same data root, as main and the daemon do.
      const host = (copy: typeof FileWritesModule): never =>
        sharedLockHost(root, copy.fileWriteLockDirectory(dataRoot));
      let reached = 0;
      const gate = deferred();
      const io = {
        beforeEffect: async (): Promise<void> => {
          reached += 1;
          await gate.promise;
        },
      };
      const save = (
        copy: typeof FileWritesModule,
        content: string,
      ): Promise<unknown> =>
        copy.writeFilesystemFile(
          {
            scope: { workspaceId: 'single', worktreeId: 'task' },
            fileRootId: 'root',
            relativePath: 'shared.txt',
            content,
            createOnly: false,
            expectedVersion,
            _meta: { idempotencyKey: randomUUID() },
          },
          { host: host(copy), io },
        );
      const fromDaemon = save(daemonProcess, 'saved by the daemon');
      const fromMain = save(mainProcess, 'saved by main');
      for (let wait = 0; reached === 0 && wait < 200; wait += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(reached).toBe(1);
      // Without a shared lock the second save reaches its effect here too.
      await new Promise((resolve) => setTimeout(resolve, 250));
      gate.resolve();
      const results = await Promise.allSettled([fromDaemon, fromMain]);
      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const refused = results.find((result) => result.status === 'rejected');
      expect(
        (refused as PromiseRejectedResult).reason as CanopyOperationError,
      ).toMatchObject({
        payload: { code: 'worker.filesystem.file.revisionConflict' },
      });
      expect(await readFile(path, 'utf8')).toBe(
        results[0].status === 'fulfilled'
          ? 'saved by the daemon'
          : 'saved by main',
      );
      expect(reached).toBe(1);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it('never takes the lock from a live save for its age, and a save that lost its lock writes nothing', async () => {
    const daemonProcess = loadFileWrites();
    const mainProcess = loadFileWrites();
    const dataRoot = await mkdtemp(join(tmpdir(), 'file-write-lock-'));
    try {
      const root = join(dataRoot, 'root');
      await mkdir(root);
      const path = join(root, 'shared.txt');
      await writeFile(path, 'base');
      const lockDirectory = daemonProcess.fileWriteLockDirectory(dataRoot);
      const host = sharedLockHost(root, lockDirectory);
      const save = (
        copy: typeof FileWritesModule,
        content: string,
        expectedVersion: string,
        beforeEffect: () => Promise<void>,
      ): Promise<unknown> =>
        copy.writeFilesystemFile(
          {
            scope: { workspaceId: 'single', worktreeId: 'task' },
            fileRootId: 'root',
            relativePath: 'shared.txt',
            content,
            createOnly: false,
            expectedVersion,
            _meta: { idempotencyKey: randomUUID() },
          },
          { host, io: { beforeEffect } },
        );
      const ageLocks = async (): Promise<void> => {
        const old = new Date(Date.now() - 10 * 60_000);
        for (const name of await readdir(lockDirectory))
          await utimes(join(lockDirectory, name), old, old).catch(
            () => undefined,
          );
      };

      // A slow live save keeps its lock, however old its lock file looks.
      const base = await versionOf(path);
      const gate = deferred();
      let daemonReached = 0;
      const slow = save(
        daemonProcess,
        'saved by the daemon',
        base,
        async () => {
          daemonReached += 1;
          await gate.promise;
        },
      );
      await until(() => daemonReached === 1);
      await ageLocks();
      await pause(1_500);
      let mainReached = 0;
      const waiting = save(mainProcess, 'saved by main', base, () => {
        mainReached += 1;
        return Promise.resolve();
      });
      await pause(400);
      expect(mainReached).toBe(0);
      gate.resolve();
      await expect(slow).resolves.toBeDefined();
      await expect(waiting).rejects.toMatchObject({
        payload: { code: 'worker.filesystem.file.revisionConflict' },
      });
      expect(mainReached).toBe(0);
      expect(await readFile(path, 'utf8')).toBe('saved by the daemon');

      // A save whose lock was taken from it (its lock file is gone) refuses
      // before its bytes, leaving the file as it was.
      const held = deferred();
      let reached = 0;
      const robbed = save(
        mainProcess,
        'saved without a lock',
        await versionOf(path),
        async () => {
          reached += 1;
          await held.promise;
        },
      );
      await until(() => reached === 1);
      for (const name of await readdir(lockDirectory))
        await rm(join(lockDirectory, name), { force: true });
      held.resolve();
      await expect(robbed).rejects.toMatchObject({
        payload: { code: 'worker.filesystem.file.revisionConflict' },
      });
      expect(await readFile(path, 'utf8')).toBe('saved by the daemon');
      expect(await readdir(lockDirectory)).toEqual([]);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('protects a holder paused inside truncate after its last ownership check', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'file-write-lock-'));
    const gate = deferred();
    try {
      const daemon = loadFileWrites();
      const main = loadFileWrites();
      const path = join(dataRoot, 'paused.txt');
      await writeFile(path, 'base');
      const directory = daemon.fileWriteLockDirectory(dataRoot);
      const host = sharedLockHost(dataRoot, directory);
      const params = {
        scope: { workspaceId: 'single', worktreeId: 'task' },
        fileRootId: 'root',
        relativePath: 'paused.txt',
        createOnly: false as const,
        expectedVersion: await versionOf(path),
        _meta: { idempotencyKey: randomUUID() },
      };
      const sample = await open(path);
      const prototype = Object.getPrototypeOf(sample) as FileHandle;
      await sample.close();
      const paused = deferred();
      const truncate = jest
        .spyOn(prototype, 'truncate')
        .mockImplementationOnce(async function (this: FileHandle, size) {
          paused.resolve();
          await gate.promise;
          truncate.mockRestore();
          await this.truncate(size);
        });
      const first = daemon.writeFilesystemFile(
        { ...params, content: 'first' },
        { host },
      );
      await paused.promise;
      const [claim] = await readdir(directory);
      const old = new Date(Date.now() - 60_000);
      await utimes(join(directory, claim), old, old);
      const second = main
        .writeFilesystemFile(
          {
            ...params,
            content: 'second',
            _meta: { idempotencyKey: randomUUID() },
          },
          { host },
        )
        .then(
          () => 'wrote',
          (error: unknown) => error,
        );
      // The waiter sees an ancient claim while the holder cannot recheck it.
      await Promise.race([second, pause(350)]);
      gate.resolve();
      await first;
      expect(await second).toMatchObject({
        payload: { code: 'worker.filesystem.file.revisionConflict' },
      });
      expect(await readFile(path, 'utf8')).toBe('first');

      // A crashed process leaves its claim behind. Use a real exited PID
      // and a fresh timestamp so only owner liveness can permit recovery.
      const owner = execFileSync(
        process.execPath,
        ['-p', "process.pid + '.' + Math.trunc(performance.timeOrigin)"],
        { encoding: 'utf8' },
      ).trim();
      const abandoned = [claim.split('.')[0], owner, randomUUID(), 'lock'].join(
        '.',
      );
      await writeFile(join(directory, abandoned), '');
      await main.writeFilesystemFile(
        {
          ...params,
          content: 'recovered',
          expectedVersion: await versionOf(path),
          _meta: { idempotencyKey: randomUUID() },
        },
        { host },
      );
      expect(await readFile(path, 'utf8')).toBe('recovered');
      expect(await readdir(directory)).toEqual([]);
    } finally {
      gate.resolve();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it('counts a routed save the daemon cannot address as direct, not served', async () => {
    jest
      .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
      .mockReturnValue('linux');
    const count = (outcome: string): number =>
      snapshotWorkCounters().route[`files.save.${outcome}`] ?? 0;
    const before = {
      served: count('daemon.served'),
      direct: count('direct'),
    };
    const save = jest.fn(() => Promise.resolve('unrouted' as const));
    await expect(
      routedTextSave(
        {
          entryRoute: () => ({ mutate: jest.fn(), save }),
          routeTarget: () => true,
          host: {} as never,
        },
        {
          projectId: 'single',
          worktreeId: 'task',
          realPath: '/attachments/note.md',
          content: 'x',
          expectedVersion: '1:1',
        },
        caller,
        { sender },
      ),
    ).resolves.toBe('unrouted');
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(count('direct')).toBe(before.direct + 1);
    expect(count('daemon.served')).toBe(before.served);
  });
});

describe('Window saves and file-tree creates (CAN-9912)', () => {
  const target = { projectId: 'single', worktreeId: WORKTREE_IDS.single };
  const writer: CanopyCallerDescriptor = {
    ...caller,
    grants: ['worker.filesystem.write'],
  };

  interface WindowWrites {
    hostSetup: jest.SpiedFunction<() => Promise<{ authorityId: string }>>;
    get: jest.Mock<
      Promise<{ client: ElectronDaemonClient }>,
      [caller?: CanopyCallerDescriptor]
    >;
    instruction: jest.SpiedFunction<ElectronDaemonClient['instruction']>;
    /** The window's own leased session, not the proven peer. */
    window: ElectronDaemonClient;
    /** Main's core Git session on the proven peer, reused for Files (CAN-9912). */
    peer: ElectronDaemonClient;
    peerInstruction: jest.SpiedFunction<ElectronDaemonClient['instruction']>;
    /** Whether the paired controller's session may still commit. */
    paired: { authorized: boolean; guard: boolean };
    query: jest.SpiedFunction<ElectronDaemonClient['query']>;
    invoke(channel: string, request: unknown): Promise<unknown>;
    home: string;
    runtime: DesktopCanopyDispatcher;
    save: {
      projectId: string;
      worktreeId: string;
      content: string;
      realPath: string;
      expectedVersion: string;
    };
    fenceOwned: jest.Mock<boolean, []>;
    remote(): void;
    create(
      operation: 'create-file' | 'create-directory',
      relativePath: string,
    ): Promise<unknown>;
    saveFromWindow(): Promise<unknown>;
    close(): Promise<void>;
  }

  async function writes({
    bridgeSession = true,
  }: { bridgeSession?: boolean } = {}): Promise<WindowWrites> {
    h = await createRouteHarness();
    const { dataRoot, lifetime } = h;
    const ownerSecret = randomBytes(32);
    // Before the daemon starts: a throw here can't leak a running daemon.
    const { authorityId } = await deriveLocalAuthorityIdentity(
      { brandId: 'canopy', dataRoot },
      hostObservation(),
    );
    const daemon = await startCanopyDaemon({
      dataRoot,
      secureDataRoot: join(dataRoot, 'secure'),
      brandId: 'canopy',
      coworkManagedDirName: '.canopy',
      runtimeMode: 'dev',
      buildVersion: 'window-writes',
      environment: process.env,
      ...WINDOWS_DAEMON_START,
      ownerSecret,
    });
    const owner = await openFenceOwner({
      daemon,
      dataRoot,
      secret: ownerSecret,
    });
    const client = await connectCanopyClient({
      endpoint: {
        ...daemon.descriptor.endpoint,
        auth: {
          secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
          dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
        },
      },
      definitions: ELECTRON_DAEMON_DEFINITIONS,
      clientName: 'desktop',
      clientVersion: '0',
    });
    await client.instruction('core.client.lease.acquire', {
      clientInstanceId: caller.clientInstanceId,
      interfaceKind: 'desktop',
      label: 'Desktop',
      interactive: true,
      foreground: true,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
    // Main's core Git caller on the desktop's proven peer, reused for Files.
    const peer = await connectCanopyClient({
      endpoint: {
        ...daemon.descriptor.endpoint,
        auth: {
          secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
          dataRootHash,
        },
      },
      definitions: ELECTRON_DAEMON_DEFINITIONS,
      clientName: 'desktop',
      clientVersion: '0',
      desktopPeerProof: (connectionId: string): string =>
        createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
    });
    await peer.instruction('core.client.lease.acquire', {
      clientInstanceId: 'desktop-core-git',
      interfaceKind: 'desktop',
      label: 'Desktop core Files',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    const instruction = jest.spyOn(client, 'instruction');
    const peerInstruction = jest.spyOn(peer, 'instruction');
    const query = jest.spyOn(client, 'query');
    const get = jest.fn((requested?: CanopyCallerDescriptor) =>
      Promise.resolve({
        client:
          requested?.clientInstanceId === 'desktop-core-git' ||
          requested?.clientInstanceId ===
            'electron-main:app-advisor-file-writes'
            ? peer
            : client,
      }),
    );
    const fenceOwned = jest.fn(() => true);
    const bridgeOwner = new AbortController();
    const paired = { authorized: true, guard: true };
    jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockImplementation(() =>
        paired.guard ? (): boolean => paired.authorized : undefined,
      );
    const shared = {
      lifetime,
      connections: (): { get: typeof get } => ({ get }),
      hostContext: (): Promise<{ authorityId: string }> =>
        Promise.resolve({ authorityId }),
    };
    const hostSetup = jest.spyOn(shared, 'hostContext');
    // The test desktop has no W5 activity publisher. Keep actual file writes.
    jest
      .spyOn(workspaceActivity, 'touchWorkspaceTarget')
      .mockResolvedValue(undefined);
    const restoreRows = installDesktopWorktreeRowSource();
    const runtime = createDesktopRuntime({
      services: {
        listFileTreeRoots: h.direct.roots,
        listFileTreeDirectory: h.direct.directory,
      },
      daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
      daemonEntryRoute: (host, onFailure) => ({
        ...createDaemonEntryRoute({
          ...shared,
          host,
          onFailure,
          workspaceType: getWorkspaceType,
          resolveWorktreeTargetIds,
          ...(bridgeSession && {
            bridgeSession: { owner: bridgeOwner.signal, fenceOwned },
          }),
        }),
        capability: createDaemonEntryCapability({ ...shared, fenceOwned }),
      }),
    });
    const handlers = new Map<
      string,
      (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    >();
    jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
    jest.spyOn(ipcMain, 'removeHandler').mockImplementation(() => undefined);
    let current = writer;
    registerFileTreeHandlers(runtime, () => current);
    registerFilePreviewHandlers(runtime, () => current);
    const invoke = (channel: string, request: unknown): Promise<unknown> => {
      const handle = handlers.get(channel);
      if (!handle) throw new Error(`Missing handler for ${channel}`);
      return Promise.resolve(
        handle({ sender } as unknown as IpcMainInvokeEvent, request),
      );
    };
    const home = worktreeHome(dataRoot, 'single');
    const realPath = join(home, 'README.md');
    const initial = await stat(realPath);
    const save = {
      ...target,
      content: 'updated',
      realPath,
      expectedVersion: `${initial.size}:${Math.round(initial.mtimeMs)}`,
    };
    return {
      hostSetup,
      get,
      instruction,
      window: client,
      peer,
      peerInstruction,
      paired,
      query,
      invoke,
      home,
      runtime,
      save,
      fenceOwned,
      remote: (): void => {
        current = { ...bridgeCaller(sender, 'mobile'), grants: writer.grants };
      },
      create: (
        operation: 'create-file' | 'create-directory',
        relativePath: string,
      ): Promise<unknown> =>
        invoke(IPC_CHANNELS.fileTreeMutate, {
          ...target,
          operation,
          target: { repoId: 'single', relativePath },
        }),
      saveFromWindow: (): Promise<unknown> =>
        invoke(IPC_CHANNELS.fileSaveContent, {
          ...target,
          absolutePath: realPath,
          content: save.content,
        }),
      close: async (): Promise<void> => {
        await runtime.shutdown();
        restoreRows();
        bridgeOwner.abort();
        await peer.close();
        await client.close();
        await owner.close();
        await daemon.stop('window writes test');
      },
    };
  }

  it('sends a save only through the client whose lock revision it checked', async () => {
    const w = await writes();
    try {
      const current = await w.get();
      const older = {
        client: {
          ...current.client,
          manifest: {
            ...current.client.manifest,
            schemaRevisions: new Map<string, number>(),
          },
          instruction: jest
            .fn()
            .mockRejectedValue(new Error('unchecked client')),
        },
      };
      w.get
        .mockClear()
        .mockResolvedValueOnce(current)
        .mockResolvedValueOnce(current)
        .mockResolvedValue(older);
      await expect(w.saveFromWindow()).resolves.toMatchObject({
        filename: 'README.md',
      });
      expect(w.instruction).toHaveBeenCalledTimes(1);
      expect(older.client.instruction).not.toHaveBeenCalled();
      // The capability probe can also race a reconnect before dispatch.
      w.get.mockResolvedValueOnce(current);
      await expect(w.saveFromWindow()).rejects.toThrow();
      expect(older.client.instruction).not.toHaveBeenCalled();
      expect(w.instruction).toHaveBeenCalledTimes(1);
    } finally {
      await w.close();
    }
  }, 30_000);

  it('accepts the previous window save stamp finalized on writer close', async () => {
    const w = await writes();
    try {
      const sample = await open(w.save.realPath);
      const prototype = Object.getPrototypeOf(sample) as FileHandle;
      await sample.close();
      const stamp = new Date('2024-01-02T03:04:05.000Z');
      const directory = loadFileWrites().fileWriteLockDirectory(h.dataRoot);
      let claims: string[] = [];
      // Model Windows finalizing mtime on the actual writer's close, even
      // when this golden runs on a filesystem that updates it immediately.
      const truncate = jest
        .spyOn(prototype, 'truncate')
        .mockImplementationOnce(async function (this: FileHandle, size) {
          truncate.mockRestore();
          await this.truncate(size);
          const close = this.close.bind(this);
          jest.spyOn(this, 'close').mockImplementationOnce(async () => {
            await close();
            await utimes(w.save.realPath, stamp, stamp);
            claims = await readdir(directory);
          });
        });
      const first = await w.saveFromWindow();
      expect(first).toMatchObject({
        sizeBytes: Buffer.byteLength(w.save.content),
        modifiedAtMs: stamp.getTime(),
      });
      expect(claims).toHaveLength(1);
      if (!first || typeof first !== 'object' || !('modifiedAtMs' in first))
        throw new Error('Missing save stamp');
      await expect(
        w.invoke(IPC_CHANNELS.fileSaveContent, {
          ...target,
          absolutePath: w.save.realPath,
          expectedModifiedAtMs: first.modifiedAtMs,
          content: 'next edit',
        }),
      ).resolves.toMatchObject({ sizeBytes: 9 });
      expect(await readFile(w.save.realPath, 'utf8')).toBe('next edit');
    } finally {
      await w.close();
    }
  });

  it('returns the lost save descriptor stamp even when another edit follows settlement', async () => {
    const w = await writes();
    try {
      const stamp = new Date('2024-01-02T03:04:05.000Z');
      w.instruction.mockImplementationOnce(async () => {
        await writeFile(w.save.realPath, w.save.content);
        await utimes(w.save.realPath, stamp, stamp);
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'Reply lost',
          retry: { kind: 'same_idempotency_key' },
        });
      });
      const save = w.runtime.saveTextFileForLegacyIpc.bind(w.runtime);
      jest
        .spyOn(w.runtime, 'saveTextFileForLegacyIpc')
        .mockImplementationOnce(async (...args) => {
          const settled = await save(...args);
          await writeFile(w.save.realPath, 'intervening edit');
          return settled;
        });
      await expect(w.saveFromWindow()).resolves.toEqual({
        filename: 'README.md',
        sizeBytes: Buffer.byteLength(w.save.content),
        modifiedAtMs: stamp.getTime(),
      });
      expect(await readFile(w.save.realPath, 'utf8')).toBe('intervening edit');
    } finally {
      await w.close();
    }
  }, 30_000);

  it('records worktree activity before dispatching a daemon save', async () => {
    const w = await writes();
    try {
      const touch = jest.mocked(workspaceActivity.touchWorkspaceTarget);
      touch.mockClear();
      await w.saveFromWindow();
      expect(touch).toHaveBeenCalledWith(target.projectId, target.worktreeId);
      expect(touch.mock.invocationCallOrder[0]).toBeLessThan(
        w.instruction.mock.invocationCallOrder[0],
      );
    } finally {
      await w.close();
    }
  }, 30_000);

  it('sends window IPC creates and versioned saves through the owned daemon, including missing parents', async () => {
    jest
      .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
      .mockReturnValue('win32');
    const w = await writes();
    try {
      // The daemon says its replaces take the data root's shared lock.
      const { client } = await w.get();
      expect(
        client.manifest.schemaRevisions?.get('worker.filesystem.file.write'),
      ).toBe(3);
      // CAN-9912: and both admit a paired controller's origin.
      expect(
        client.manifest.schemaRevisions?.get(
          'worker.filesystem.directory.create',
        ),
      ).toBe(2);
      w.get.mockClear();
      await expect(
        w.create('create-directory', 'folder'),
      ).resolves.toMatchObject({ operation: 'create-directory' });
      await expect(
        w.create('create-file', 'folder/nested/new.txt'),
      ).resolves.toMatchObject({ operation: 'create-file' });
      await expect(w.saveFromWindow()).resolves.toMatchObject({
        filename: 'README.md',
      });
      expect(w.instruction.mock.calls.map(([name]) => name)).toEqual([
        'worker.filesystem.directory.create',
        'worker.filesystem.directory.create',
        'worker.filesystem.file.write',
        'worker.filesystem.file.write',
      ]);
      const keys = new Set<string>();
      for (const [, params, options] of w.instruction.mock.calls) {
        const key = options?.metadata?.idempotencyKey;
        if (!key) throw new Error('Missing instruction key');
        expect(params).toMatchObject({ _meta: { idempotencyKey: key } });
        keys.add(key);
      }
      expect(keys.size).toBe(4);
      expect(w.instruction.mock.calls[3][1]).toMatchObject({
        expectedVersion: w.save.expectedVersion,
        createOnly: false,
        relativePath: 'README.md',
      });
      expect(
        await readFile(join(w.home, 'folder/nested/new.txt'), 'utf8'),
      ).toBe('');
      expect(await readFile(w.save.realPath, 'utf8')).toBe('updated');
      await expect(
        w.runtime.saveTextFileForLegacyIpc(
          { ...w.save, content: 'conflicting edit' },
          { caller: writer },
          { sender },
        ),
      ).rejects.toMatchObject({ name: 'FileSaveConflictError' });
      await expect(
        w.runtime.createFileTreeEntryForLegacyIpc(
          {
            ...target,
            operation: 'create-directory',
            target: { repoId: 'single', relativePath: 'folder' },
          },
          { caller: writer },
          { sender },
        ),
      ).rejects.toMatchObject({ code: 'invalid_target' });
      await expect(
        w.invoke(IPC_CHANNELS.fileTreeMutate, {
          ...target,
          operation: 'create-file',
          target: { relativePath: 'ambiguous.txt' },
        }),
      ).rejects.toThrow('File root is ambiguous');
      expect(w.query.mock.calls.map(([name]) => name)).toEqual([
        'worker.filesystem.roots.list',
      ]);
      expect(w.instruction).toHaveBeenCalledTimes(6);
    } finally {
      await w.close();
    }
  }, 30_000);

  it('uses the same owned entry route to copy, move and delete a newly created file', async () => {
    const w = await writes();
    const source = { repoId: 'single', relativePath: 'new.txt' };
    const copy = { ...source, relativePath: 'copy.txt' };
    const moved = { ...source, relativePath: 'moved.txt' };
    try {
      await w.create('create-file', source.relativePath);
      await w.invoke(IPC_CHANNELS.fileTreeMutate, {
        ...target,
        operation: 'copy',
        source,
        target: copy,
      });
      await w.invoke(IPC_CHANNELS.fileTreeMutate, {
        ...target,
        operation: 'move',
        source: copy,
        target: moved,
      });
      await w.invoke(IPC_CHANNELS.fileTreeMutate, {
        ...target,
        operation: 'delete',
        target: moved,
      });
      expect(w.instruction.mock.calls.map(([name]) => name)).toEqual([
        'worker.filesystem.file.write',
        'worker.filesystem.entry.copy',
        'worker.filesystem.entry.move',
        'worker.filesystem.entry.delete',
      ]);
      expect(await readFile(join(w.home, source.relativePath), 'utf8')).toBe(
        '',
      );
      for (const path of [copy, moved])
        await expect(
          stat(join(w.home, path.relativePath)),
        ).rejects.toMatchObject({
          code: 'ENOENT',
        });
    } finally {
      await w.close();
    }
  }, 30_000);

  it('keeps unowned win32 creates and saves in main before daemon contact', async () => {
    const w = await writes();
    try {
      jest
        .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
        .mockReturnValue('win32');
      w.fenceOwned.mockReturnValue(false);
      await w.create('create-directory', 'direct');
      await w.create('create-file', 'direct/main.txt');
      await w.saveFromWindow();
      expect(await readFile(join(w.home, 'direct/main.txt'), 'utf8')).toBe('');
      expect(await readFile(w.save.realPath, 'utf8')).toBe('updated');
      expect(w.get).not.toHaveBeenCalled();
      expect(w.fenceOwned).toHaveBeenCalledTimes(3);
    } finally {
      await w.close();
    }
  }, 30_000);

  // CAN-9912 (#13445's named Remote Control gap): a paired controller's save
  // or create goes to the daemon on main's own proven peer session naming the
  // device, for the daemon's origin admission, or is refused. Never in main.
  const pairedOrigin = {
    kind: 'remoteDevice',
    deviceId: 'mobile',
    clientInstanceId: `remote-bridge:${sender.id}`,
  };

  it("sends a paired controller's creates and save on main's existing core Git session naming the device", async () => {
    const w = await writes();
    try {
      w.remote();
      await expect(
        w.create('create-directory', 'paired'),
      ).resolves.toMatchObject({ operation: 'create-directory' });
      await expect(
        w.create('create-file', 'paired/nested/new.txt'),
      ).resolves.toMatchObject({ operation: 'create-file' });
      await expect(w.saveFromWindow()).resolves.toMatchObject({
        filename: 'README.md',
        sizeBytes: Buffer.byteLength(w.save.content),
      });
      expect(w.instruction).not.toHaveBeenCalled();
      const sent = w.peerInstruction.mock.calls.filter(
        ([name]) => name !== 'core.client.lease.acquire',
      );
      expect(sent.map(([name]) => name)).toEqual([
        'worker.filesystem.directory.create',
        'worker.filesystem.directory.create',
        'worker.filesystem.file.write',
        'worker.filesystem.file.write',
      ]);
      for (const [, params] of sent)
        expect(params).toMatchObject({ origin: pairedOrigin });
      expect(sent[3][1]).toMatchObject({
        createOnly: false,
        expectedVersion: w.save.expectedVersion,
      });
      // Only main's existing core Git caller connects: never the bridge's identity.
      expect(w.get).toHaveBeenCalled();
      for (const [requested] of w.get.mock.calls)
        expect(requested).toMatchObject({
          principalId: 'core',
          clientInstanceId: 'desktop-core-git',
        });
      expect(
        await readFile(join(w.home, 'paired/nested/new.txt'), 'utf8'),
      ).toBe('');
      expect(await readFile(w.save.realPath, 'utf8')).toBe('updated');
    } finally {
      await w.close();
    }
  }, 30_000);

  async function expectPairedRefusal(
    w: WindowWrites,
    name: string,
  ): Promise<void> {
    const outcomes = await Promise.all(
      [
        [IPC_CHANNELS.fileTreeMutate, w.create('create-directory', name)],
        [IPC_CHANNELS.fileTreeMutate, w.create('create-file', `${name}.txt`)],
        [IPC_CHANNELS.fileSaveContent, w.saveFromWindow()],
      ].map(async ([channel, pending]) => {
        const error = await (pending as Promise<unknown>).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        return { channel: channel as string, error };
      }),
    );
    for (const { channel, error } of outcomes) {
      expect(error).toBeDefined();
      const reply = JSON.parse(toIpcRejection(channel, error).message) as {
        appError?: { code?: string };
        operationFailure?: { status?: string; code?: string };
      };
      expect(reply.operationFailure).toMatchObject({
        status: 'permission_denied',
        code: 'worker.filesystem.write.callerRefused',
      });
      expect(reply.appError).toMatchObject({
        code: 'input.remote_sidebar_change_refused',
      });
    }
    const entries = await readdir(w.home);
    expect(entries).not.toContain(name);
    expect(entries).not.toContain(`${name}.txt`);
    expect(await readFile(w.save.realPath, 'utf8')).not.toBe('updated');
    expect(w.instruction).not.toHaveBeenCalled();
  }

  it.each([
    'no pairing guard',
    'a lost pairing',
    'no bridge session',
    'unowned win32',
    'an unreachable daemon',
    'an older daemon',
    'a daemon advertising no write revisions',
  ] as const)(
    "refuses a paired controller's creates and save with %s, before any effect and never in main",
    async (kind) => {
      const w = await writes({ bridgeSession: kind !== 'no bridge session' });
      try {
        w.remote();
        if (kind === 'no pairing guard') w.paired.guard = false;
        if (kind === 'a lost pairing') w.paired.authorized = false;
        if (kind === 'unowned win32') w.fenceOwned.mockReturnValue(false);
        if (kind === 'an unreachable daemon') {
          const error = refusal('unavailable');
          markUnreachable(error, 'start_failed');
          w.get.mockRejectedValue(error);
        }
        if (kind === 'an older daemon')
          w.get.mockResolvedValue({
            client: {
              ...w.peer,
              manifest: {
                ...w.peer.manifest,
                schemaRevisions: new Map([['worker.filesystem.file.write', 2]]),
              },
              // Refused before any send: never called.
              instruction: jest.fn(),
            } as unknown as ElectronDaemonClient,
          });
        // Without the shared-lock revision either, the paired refusal stays
        // typed rather than the generic unsafe-save precondition.
        if (kind === 'a daemon advertising no write revisions')
          w.get.mockResolvedValue({
            client: {
              ...w.peer,
              manifest: { ...w.peer.manifest, schemaRevisions: new Map() },
              instruction: jest.fn(),
            } as unknown as ElectronDaemonClient,
          });
        const touch = jest.mocked(workspaceActivity.touchWorkspaceTarget);
        touch.mockClear();
        w.peerInstruction.mockClear();
        await expectPairedRefusal(w, `refused-${kind.replaceAll(' ', '-')}`);
        expect(w.peerInstruction).not.toHaveBeenCalled();
        // A controller without a live pairing records no save activity.
        if (kind === 'no pairing guard' || kind === 'a lost pairing')
          expect(touch).not.toHaveBeenCalled();
      } finally {
        await w.close();
      }
    },
    30_000,
  );

  it("is refused by the daemon's origin admission when sent on a session that is not main's proven peer", async () => {
    const w = await writes();
    try {
      w.remote();
      // A route that sends the paired write on the window's unproven session.
      const unproven = w.window.instruction.bind(w.window) as unknown;
      w.get.mockImplementation(() =>
        Promise.resolve({
          client: {
            ...w.peer,
            instruction: unproven,
          } as unknown as ElectronDaemonClient,
        }),
      );
      const error = await w.create('create-directory', 'unproven').then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(w.instruction).toHaveBeenCalledWith(
        'worker.filesystem.directory.create',
        expect.objectContaining({ origin: pairedOrigin }),
        expect.anything(),
      );
      const reply = JSON.parse(
        toIpcRejection(IPC_CHANNELS.fileTreeMutate, error).message,
      ) as { operationFailure?: { status?: string; code?: string } };
      expect(reply.operationFailure).toMatchObject({
        status: 'permission_denied',
        code: 'worker.filesystem.write.callerRefused',
      });
      expect(await readdir(w.home)).not.toContain('unproven');
    } finally {
      await w.close();
    }
  }, 30_000);

  it('uses main without a sender and refuses if the daemon cannot be reached before dispatch', async () => {
    const w = await writes();
    try {
      await w.runtime.createFileTreeEntryForLegacyIpc(
        {
          ...target,
          operation: 'create-directory',
          target: { repoId: 'single', relativePath: 'local' },
        },
        { caller: writer },
      );
      const saved = await w.runtime.saveTextFileForLegacyIpc(w.save, {
        caller: writer,
      });
      expect(saved).toEqual({
        sizeBytes: Buffer.byteLength(w.save.content),
        modifiedAtMs: Math.trunc((await stat(w.save.realPath)).mtimeMs),
      });
      expect(w.get).not.toHaveBeenCalled();
      const error = refusal('unavailable');
      markUnreachable(error, 'start_failed');
      w.get.mockRejectedValue(error);
      // CAN-9913 7.11ad: an unreachable daemon refuses instead of writing in
      // process (Ruling 17:00 option b).
      function refused(channel: string, rejection: unknown): unknown {
        if (!(rejection instanceof Error))
          throw new Error('Expected an IPC rejection');
        return decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        )?.operationFailure;
      }
      const unavailable = {
        status: 'unavailable',
        retry: { kind: 'same_request' },
      };
      await expect(
        w.create('create-directory', 'fallback').then(
          () => 'resolved',
          (rejection: unknown) =>
            refused(IPC_CHANNELS.fileTreeMutate, rejection),
        ),
      ).resolves.toMatchObject(unavailable);
      await expect(
        w.saveFromWindow().then(
          () => 'resolved',
          (rejection: unknown) =>
            refused(IPC_CHANNELS.fileSaveContent, rejection),
        ),
      ).resolves.toMatchObject(unavailable);
      expect(w.get).toHaveBeenCalledTimes(2);
      expect(w.instruction).not.toHaveBeenCalled();
      await expect(stat(join(w.home, 'fallback'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await w.close();
    }
  }, 30_000);

  it('never retries a refused create or a lost save locally, and settles a lost save by the file through stable IPC', async () => {
    const w = await writes();
    try {
      w.instruction.mockRejectedValueOnce(refusal('permission_denied'));
      await expect(
        w.runtime.createFileTreeEntryForLegacyIpc(
          {
            ...target,
            operation: 'create-directory',
            target: { repoId: 'single', relativePath: 'blocked' },
          },
          { caller: writer },
          { sender },
        ),
      ).rejects.toThrow('Qualification refusal');
      const replyLost = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'unavailable',
          message: 'Reply lost',
          retry: { kind: 'same_idempotency_key' },
        });
      // The reply is lost and the daemon never wrote: the window's save gets
      // the existing stale-version refusal, which asks to check the file.
      w.instruction.mockRejectedValueOnce(replyLost());
      const unwritten = await w.saveFromWindow().then(
        () => {
          throw new Error('Expected the unwritten save to be refused');
        },
        (error: unknown) => error,
      );
      if (!(unwritten instanceof Error)) throw new Error('Expected an Error');
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.fileSaveContent,
          `${unwritten.name}: ${unwritten.message}`,
        ),
      );
      expect(decoded?.legacy).toMatch(/^FileSaveConflictError: /);
      expect(decoded?.operationFailure).toBeUndefined();
      expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
      // The reply is lost after the daemon wrote: the save succeeds.
      w.instruction.mockImplementationOnce(async () => {
        await writeFile(w.save.realPath, w.save.content, 'utf8');
        throw replyLost();
      });
      await expect(w.saveFromWindow()).resolves.toMatchObject({
        filename: 'README.md',
        sizeBytes: Buffer.byteLength(w.save.content),
      });
      expect(w.instruction).toHaveBeenCalledTimes(3);
      await expect(stat(join(w.home, 'blocked'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(w.save.realPath, 'utf8')).toBe(w.save.content);
    } finally {
      await w.close();
    }
  }, 30_000);

  /** The legacy error a window's save was refused with, decoded from IPC. */
  const saveRefusal = (error: unknown): string | undefined =>
    error instanceof Error
      ? decodeIpcAppError(
          formatIpcLegacyError(
            IPC_CHANNELS.fileSaveContent,
            `${error.name}: ${error.message}`,
          ),
        )?.legacy
      : undefined;

  const replyLost = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'unavailable',
      message: 'Reply lost',
      retry: { kind: 'same_idempotency_key' },
    });

  describe('CAN-9913 window entry writes', () => {
    const source = { repoId: 'single', relativePath: 'README.md' };
    const destination = { ...source, relativePath: 'new.txt' };
    const rename = { operation: 'move', source, target: destination } as const;
    const requests = [
      { operation: 'create-file', target: destination },
      { operation: 'create-directory', target: destination },
      { operation: 'delete', target: source },
      { operation: 'copy', source, target: destination },
      // Rename is a move within one directory.
      rename,
      {
        operation: 'move',
        source,
        target: { ...source, relativePath: 'folder/README.md' },
      },
      { operation: 'save' },
    ] as const;
    const outages = [
      'latched',
      'unreachable acquisition',
      'host setup failed',
      'connection dropped',
      'session closed',
      'lease lapsed',
    ] as const;

    /** The routed outcomes counted for an operation since this call. */
    function outcomeCounter(
      operation: string,
    ): () => Promise<Record<string, number>> {
      const prefix = `files.${operation}.daemon.`;
      const read = (): Record<string, number> =>
        Object.fromEntries(
          Object.entries(snapshotWorkCounters().route).filter(([key]) =>
            key.startsWith(prefix),
          ),
        );
      const before = read();
      return async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return Object.fromEntries(
          Object.entries(read())
            .map(([key, count]) => [
              key.slice(prefix.length - 'daemon.'.length),
              count - (before[key] ?? 0),
            ])
            .filter(([, delta]) => delta !== 0),
        ) as Record<string, number>;
      };
    }

    function failure(channel: string, error: unknown): unknown {
      if (!(error instanceof Error))
        throw new Error('Expected an IPC rejection');
      return decodeIpcAppError(
        formatIpcLegacyError(channel, `${error.name}: ${error.message}`),
      )?.operationFailure;
    }

    it.each(
      requests.flatMap((request) =>
        outages.map((outage) => ({
          name: request === rename ? 'rename' : request.operation,
          request,
          outage,
        })),
      ),
    )(
      'refuses $name when $outage without a direct write',
      async ({ request, outage }) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue('win32');
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(outage === 'latched');
          if (request.operation === 'move') await mkdir(join(w.home, 'folder'));
          switch (outage) {
            case 'latched':
              break;
            case 'host setup failed':
              w.hostSetup.mockRejectedValue(new Error('Host unavailable'));
              break;
            case 'unreachable acquisition':
              w.get.mockRejectedValue(
                markUnreachable(new Error('Cannot attach'), 'start_failed'),
              );
              break;
            case 'connection dropped': {
              const { client } = await w.get();
              w.get.mockClear().mockResolvedValue({
                client: { ...client, signal: AbortSignal.abort() },
              });
              break;
            }
            case 'session closed':
              w.get.mockResolvedValue({
                get client(): ElectronDaemonClient {
                  throw refusal('cancelled');
                },
              });
              break;
            case 'lease lapsed':
              w.instruction.mockRejectedValueOnce(
                new CanopyClientError({
                  kind: 'not_found',
                  message: DAEMON_LEASE_REQUIRED_MESSAGE,
                  retry: { kind: 'never' },
                }),
              );
              break;
          }
          const direct = (): number =>
            snapshotWorkCounters().route[`files.${request.operation}.direct`] ??
            0;
          const before = direct();
          const outcomes = outcomeCounter(request.operation);
          const saving = request.operation === 'save';
          const channel = saving
            ? IPC_CHANNELS.fileSaveContent
            : IPC_CHANNELS.fileTreeMutate;
          const result = await (
            saving
              ? w.saveFromWindow()
              : w.invoke(channel, { ...target, ...request })
          ).then(
            () => 'resolved',
            (error: unknown) => failure(channel, error),
          );
          expect({
            result,
            direct: direct() - before,
            instructions: w.instruction.mock.calls.length,
          }).toMatchObject({
            result: {
              status: 'unavailable',
              retry: { kind: 'same_request' },
            },
            direct: 0,
            instructions: outage === 'lease lapsed' ? 1 : 0,
          });
          // Every refusal counts exactly one outcome, capability ones too.
          expect(await outcomes()).toEqual({
            [outage === 'unreachable acquisition'
              ? 'daemon.fallback.start_failed'
              : outage === 'lease lapsed'
                ? 'daemon.failed.unavailable'
                : 'daemon.fallback.host_unavailable']: 1,
          });
          if (outage === 'latched' || outage === 'host setup failed')
            expect(w.get).not.toHaveBeenCalled();
          if (outage === 'latched') expect(w.hostSetup).not.toHaveBeenCalled();
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
          if (!saving && request.operation !== 'delete')
            await expect(
              stat(join(w.home, request.target.relativePath)),
            ).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    const platforms = ['darwin', 'linux', 'win32'] as const;

    it.each(platforms)(
      'refuses a save on %s when root resolution hits an outage without a direct write',
      async (platform) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockRejectedValue(
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The background service is unavailable.',
              retry: { kind: 'same_request' },
            }),
          );
          const direct = (): number =>
            snapshotWorkCounters().route['files.save.direct'] ?? 0;
          const before = direct();
          const channel = IPC_CHANNELS.fileSaveContent;
          const result = await w.saveFromWindow().then(
            () => 'resolved',
            (error: unknown) => failure(channel, error),
          );
          expect({
            result,
            direct: direct() - before,
            instructions: w.instruction.mock.calls.length,
          }).toMatchObject({
            result: { status: 'unavailable', retry: { kind: 'same_request' } },
            direct: 0,
            instructions: 0,
          });
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it.each(
      platforms.flatMap((platform) =>
        outages
          .filter((outage) => outage !== 'lease lapsed')
          .map((outage) => ({ platform, outage })),
      ),
    )(
      'keeps the direct save of a save-only file on $platform when $outage',
      async ({ platform, outage }) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(outage === 'latched');
          switch (outage) {
            case 'latched':
              break;
            case 'host setup failed':
              w.hostSetup.mockRejectedValue(new Error('Host unavailable'));
              break;
            case 'unreachable acquisition':
              w.get.mockRejectedValue(
                markUnreachable(new Error('Cannot attach'), 'start_failed'),
              );
              break;
            case 'connection dropped': {
              const { client } = await w.get();
              w.get.mockClear().mockResolvedValue({
                client: { ...client, signal: AbortSignal.abort() },
              });
              break;
            }
            case 'session closed':
              w.get.mockResolvedValue({
                get client(): ElectronDaemonClient {
                  throw refusal('cancelled');
                },
              });
              break;
          }
          // A save-only root (CAN-4100 debt): the attachments store holds
          // only `.git`, so it lists as no explorer root, yet the legacy save
          // still accepts it. Its save never needed the daemon, on any OS.
          const store = getWorktreeAttachmentsDir(
            target.projectId,
            target.worktreeId,
          );
          await rm(store, { recursive: true, force: true });
          await mkdir(join(store, '.git'), { recursive: true });
          const saveOnly = join(store, '.git', 'draft.md');
          await writeFile(saveOnly, 'draft');
          await expect(
            w.invoke(IPC_CHANNELS.fileSaveContent, {
              ...target,
              absolutePath: saveOnly,
              content: 'saved',
            }),
          ).resolves.toMatchObject({ filename: 'draft.md' });
          expect(await readFile(saveOnly, 'utf8')).toBe('saved');
          expect(w.instruction).not.toHaveBeenCalled();
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it.each(
      platforms.flatMap((platform) =>
        (['untyped', 'typed'] as const).map((rootsError) => ({
          platform,
          rootsError,
        })),
      ),
    )(
      'refuses a save on $platform when an outage meets an $rootsError root lookup failure',
      async ({ platform, rootsError }) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(true);
          // The target can't be classified, so it is never known save-only.
          jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockRejectedValue(
            rootsError === 'typed'
              ? new CanopyOperationError({
                  kind: 'internal',
                  message: 'The roots could not be read.',
                  retry: { kind: 'never' },
                })
              : new Error('EIO: roots could not be read'),
          );
          const direct = (): number =>
            snapshotWorkCounters().route['files.save.direct'] ?? 0;
          const before = direct();
          const channel = IPC_CHANNELS.fileSaveContent;
          const result = await w.saveFromWindow().then(
            () => 'resolved',
            (error: unknown) => failure(channel, error),
          );
          expect({
            result,
            direct: direct() - before,
            instructions: w.instruction.mock.calls.length,
          }).toMatchObject({
            result: { status: 'unavailable', retry: { kind: 'same_request' } },
            direct: 0,
            instructions: 0,
          });
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it.each(platforms)(
      "never writes a paired controller's save-only file in main on %s during an outage",
      async (platform) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(true);
          const store = getWorktreeAttachmentsDir(
            target.projectId,
            target.worktreeId,
          );
          await rm(store, { recursive: true, force: true });
          await mkdir(join(store, '.git'), { recursive: true });
          const saveOnly = join(store, '.git', 'draft.md');
          await writeFile(saveOnly, 'draft');
          const direct = (): number =>
            snapshotWorkCounters().route['files.save.direct'] ?? 0;
          const before = direct();
          w.remote();
          const result = await w
            .invoke(IPC_CHANNELS.fileSaveContent, {
              ...target,
              absolutePath: saveOnly,
              content: 'saved',
            })
            .then(
              () => 'resolved',
              (error: unknown) => failure(IPC_CHANNELS.fileSaveContent, error),
            );
          expect(result).not.toBe('resolved');
          expect(direct() - before).toBe(0);
          expect(w.instruction).not.toHaveBeenCalled();
          expect(await readFile(saveOnly, 'utf8')).toBe('draft');
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it.each(platforms)(
      "keeps a paired controller's own refusal on %s when root resolution hits an outage",
      async (platform) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          jest.spyOn(fileBrowserRoots, 'getFileBrowserRoots').mockRejectedValue(
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The background service is unavailable.',
              retry: { kind: 'same_request' },
            }),
          );
          w.remote();
          w.peerInstruction.mockClear();
          const outcomes = outcomeCounter('save');
          const channel = IPC_CHANNELS.fileSaveContent;
          const error = await w.saveFromWindow().then(
            () => undefined,
            (thrown: unknown) => thrown,
          );
          expect(error).toBeDefined();
          const reply = JSON.parse(toIpcRejection(channel, error).message) as {
            appError?: { code?: string };
            operationFailure?: {
              status?: string;
              code?: string;
              retry?: { kind?: string };
            };
          };
          // CAN-9912's refusal, never a window's retry advice.
          expect(reply.operationFailure).toMatchObject({
            status: 'permission_denied',
            code: 'worker.filesystem.write.callerRefused',
          });
          expect(reply.operationFailure?.retry?.kind).not.toBe('same_request');
          expect(reply.appError).toMatchObject({
            code: 'input.remote_sidebar_change_refused',
          });
          expect(await outcomes()).toEqual({
            'daemon.failed.permission_denied': 1,
          });
          expect(w.instruction).not.toHaveBeenCalled();
          expect(w.peerInstruction).not.toHaveBeenCalled();
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it('keeps an unadvertised operation in process before send', async () => {
      const w = await writes();
      try {
        const { client } = await w.get();
        w.get.mockClear().mockResolvedValue({
          client: {
            ...client,
            manifest: { ...client.manifest, has: () => false },
          },
        });
        await w.create('create-file', destination.relativePath);
        await w.saveFromWindow();
        expect(w.get).toHaveBeenCalledTimes(2);
        expect(w.instruction).not.toHaveBeenCalled();
        expect(
          await readFile(join(w.home, destination.relativePath), 'utf8'),
        ).toBe('');
        expect(await readFile(w.save.realPath, 'utf8')).toBe('updated');
      } finally {
        await w.close();
      }
    }, 30_000);

    /** App Advisor's four file-tree writes, in an order each can apply. */
    const advisorRequests = [
      { ...target, operation: 'create-file', target: destination },
      {
        ...target,
        operation: 'copy',
        source,
        target: { ...source, relativePath: 'copy.txt' },
      },
      {
        ...target,
        operation: 'move',
        source: destination,
        target: { ...source, relativePath: 'renamed.txt' },
      },
      { ...target, operation: 'delete', target: source },
    ] as const;
    const advisorWrites = [
      'worker.filesystem.file.write',
      'worker.filesystem.entry.copy',
      'worker.filesystem.entry.move',
      'worker.filesystem.entry.delete',
    ];

    function advisorDirect(): number {
      const route = snapshotWorkCounters().route;
      return advisorRequests.reduce(
        (sum, { operation }) => sum + (route[`files.${operation}.direct`] ?? 0),
        0,
      );
    }

    it.each(platforms)(
      "sends App Advisor's senderless writes on %s to the daemon on main's own session",
      async (platform) => {
        const w = await writes();
        try {
          jest
            .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
            .mockReturnValue(platform);
          const before = advisorDirect();
          const advisor = mainAdvisorFileTreeActionHost({
            chatId: 'ad',
            runtime: () => w.runtime,
          });
          for (const request of advisorRequests) await advisor.mutate(request);
          expect(await readFile(join(w.home, 'renamed.txt'), 'utf8')).toBe('');
          expect(await readFile(join(w.home, 'copy.txt'), 'utf8')).toBe(
            'single',
          );
          await expect(stat(w.save.realPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
          // Never the window's session, and never main's direct write.
          expect(advisorDirect() - before).toBe(0);
          expect(w.instruction).not.toHaveBeenCalled();
          expect(w.get.mock.calls.length).toBeGreaterThan(0);
          expect(
            new Set(
              w.get.mock.calls.map(([called]) => called?.clientInstanceId),
            ),
          ).toEqual(new Set(['electron-main:app-advisor-file-writes']));
          expect(
            w.peerInstruction.mock.calls
              .map(([operation]) => operation)
              .filter((operation) =>
                operation.startsWith('worker.filesystem.'),
              ),
          ).toEqual(advisorWrites);
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it.each([
      'latched',
      'unreachable acquisition',
      'host setup failed',
    ] as const)(
      'refuses App Advisor writes when %s without a direct write',
      async (outage) => {
        const w = await writes();
        try {
          jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockReturnValue(outage === 'latched');
          if (outage === 'unreachable acquisition')
            w.get.mockRejectedValue(
              markUnreachable(new Error('Cannot attach'), 'start_failed'),
            );
          if (outage === 'host setup failed')
            w.hostSetup.mockRejectedValue(new Error('Host unavailable'));
          const before = advisorDirect();
          const advisor = mainAdvisorFileTreeActionHost({
            chatId: 'ad',
            runtime: () => w.runtime,
          });
          // No IPC in between: Advisor sees the route's own typed refusal.
          for (const request of advisorRequests)
            await expect(advisor.mutate(request)).rejects.toMatchObject({
              payload: {
                kind: 'unavailable',
                code: 'worker.filesystem.daemonUnavailable',
                retry: { kind: 'same_request' },
              },
            });
          expect(advisorDirect() - before).toBe(0);
          expect(w.instruction).not.toHaveBeenCalled();
          expect(w.peerInstruction).not.toHaveBeenCalledWith(
            expect.stringMatching(/^worker\.filesystem\./),
            expect.anything(),
            expect.anything(),
          );
          expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
          for (const name of [destination.relativePath, 'copy.txt'])
            await expect(stat(join(w.home, name))).rejects.toMatchObject({
              code: 'ENOENT',
            });
        } finally {
          await w.close();
        }
      },
      30_000,
    );

    it("keeps App Advisor writes in main, as a window's, on a Windows desktop that cannot own the fence", async () => {
      const w = await writes();
      try {
        jest
          .spyOn(readRouteGuard, 'resolveReadRoutePlatform')
          .mockReturnValue('win32');
        w.fenceOwned.mockReturnValue(false);
        const advisor = mainAdvisorFileTreeActionHost({
          chatId: 'ad',
          runtime: () => w.runtime,
        });
        for (const request of advisorRequests) await advisor.mutate(request);
        expect(await readFile(join(w.home, 'renamed.txt'), 'utf8')).toBe('');
        expect(await readFile(join(w.home, 'copy.txt'), 'utf8')).toBe('single');
        expect(w.get).not.toHaveBeenCalled();
        expect(w.instruction).not.toHaveBeenCalled();
        expect(w.peerInstruction).not.toHaveBeenCalled();
      } finally {
        await w.close();
      }
    }, 30_000);

    it('preserves the same-key fence after a lost reply without replay', async () => {
      const w = await writes();
      try {
        w.instruction.mockRejectedValueOnce(replyLost());
        const channel = IPC_CHANNELS.fileTreeMutate;
        const result = await w
          .invoke(channel, { ...target, operation: 'delete', target: source })
          .then(
            () => 'resolved',
            (error: unknown) => failure(channel, error),
          );
        expect(result).toMatchObject({
          status: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        });
        expect(w.instruction).toHaveBeenCalledTimes(1);
        expect(await readFile(w.save.realPath, 'utf8')).toBe('single');
      } finally {
        await w.close();
      }
    }, 30_000);
  });

  it('never settles a lost save by a file the path no longer names', async () => {
    const w = await writes();
    // Another process's replace of the same file holds the shared lock while
    // main settles the lost save; it never writes.
    const otherProcess = loadFileWrites();
    const gate = deferred();
    let reached = 0;
    let blocker: Promise<unknown> = Promise.resolve();
    let swapped: Promise<void> = Promise.resolve();
    try {
      w.instruction.mockImplementationOnce(async () => {
        // The daemon wrote the bytes in place, then the reply was lost.
        await writeFile(w.save.realPath, w.save.content, 'utf8');
        blocker = otherProcess
          .writeFilesystemFile(
            {
              scope: { workspaceId: 'single', worktreeId: WORKTREE_IDS.single },
              fileRootId: 'root',
              relativePath: 'README.md',
              content: 'never written',
              createOnly: false,
              expectedVersion: await versionOf(w.save.realPath),
              _meta: { idempotencyKey: randomUUID() },
            },
            {
              host: sharedLockHost(
                w.home,
                otherProcess.fileWriteLockDirectory(h.dataRoot),
              ),
              io: {
                beforeEffect: async (): Promise<void> => {
                  reached += 1;
                  await gate.promise;
                  throw new Error('The other process stops before writing.');
                },
              },
            },
          )
          .catch(() => undefined);
        await until(() => reached === 1);
        // While main waits on the lock, a new file replaces the path; the
        // one main may have opened still holds the saved bytes.
        swapped = pause(300).then(async () => {
          const next = join(w.home, 'README.next');
          await writeFile(next, 'replaced elsewhere', 'utf8');
          // Windows refuses a rename over a file with open handles; moving
          // the open file aside first keeps the case's intent.
          if (process.platform === 'win32') {
            await rename(w.save.realPath, join(w.home, 'README.old'));
          }
          await rename(next, w.save.realPath);
          gate.resolve();
        });
        throw replyLost();
      });
      const refused = await w.saveFromWindow().then(
        () => 'saved',
        (error: unknown) => saveRefusal(error),
      );
      expect(refused).toMatch(/^FileSaveConflictError: /);
      await swapped;
      expect(await readFile(w.save.realPath, 'utf8')).toBe(
        'replaced elsewhere',
      );
    } finally {
      gate.resolve();
      await blocker;
      await w.close();
    }
  }, 30_000);

  (process.platform === 'win32' ? it.skip : it)(
    'settles a lost save to the conflict without opening a special file',
    async () => {
      const w = await writes();
      try {
        w.instruction.mockImplementationOnce(async () => {
          await rm(w.save.realPath);
          execFileSync('mkfifo', [w.save.realPath]);
          throw replyLost();
        });
        const outcome = await Promise.race([
          w.saveFromWindow().then(
            () => 'saved',
            (error: unknown) => saveRefusal(error),
          ),
          pause(3_000).then(() => 'still blocked'),
        ]);
        expect(outcome).toMatch(/^FileSaveConflictError: /);
      } finally {
        // Releases a read still blocked opening the pipe, then removes it.
        try {
          closeSync(
            openSync(
              w.save.realPath,
              fsConstants.O_WRONLY | fsConstants.O_NONBLOCK,
            ),
          );
        } catch {
          // No reader is waiting.
        }
        await rm(w.save.realPath, { force: true });
        await w.close();
      }
    },
    30_000,
  );
});

registerWorktreeDiscardRouteSuite();
