// CAN-8398 1a, 1c and link golden: a browser controller reads, searches and
// resolves links in the file tree over its
// session's `core.call` as its own `remote-device:<id>` principal, with exactly
// `worker.filesystem.read`, behind the CAN-4182 per-call gate. Each read
// answers the canonical result the bridge channel builds its reply from:
// both paths run the same in-process reader (Remote Control callers keep the
// direct reader). It drives a real host session over the in-memory relay, the
// real desktop runtime and the real file-tree IPC handlers replayed as the
// bridge window, on a temporary data root with a real Git checkout and the
// default Bot's (Orchestrator's) home. Only IPC registration is replaced.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import type * as FsPromises from 'node:fs/promises';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  WORKER_FILESYSTEM_SEARCH_MAX_LIMIT,
  type WorkerFilesystemSearchParams,
  type WorkerFilesystemSearchResult,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import {
  deriveDesktopIpcCaller,
  type DesktopIpcCallerOptions,
  type DesktopIpcFrame,
} from '../../canopy-runtime/desktop-ipc-caller';
import type {
  RendererRelayEvent,
  RendererRelaySender,
} from '../../canopy-runtime/renderer-relay/relay';
import type * as BotGuardModule from '../../bots/bot-entry-guard';
import type * as ReadAdapterModule from '../../canopy-runtime/worker-filesystem-read-adapter';
import type * as SearchAdapterModule from '../../canopy-runtime/worker-filesystem-search-adapter';
import {
  REMOTE_DEVICE_MAX_SEARCH_WALKS,
  REMOTE_SEARCHES_IN_FLIGHT,
} from '../../canopy-runtime/worker-filesystem-search-adapter';
import type * as GitModule from '../../lib/git';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import {
  createRemoteCoreAccess,
  type RemoteCoreAccess,
} from '../host/remote-core-access';
import { RemoteUploadStore } from '../host/uploads';
import {
  CoreCallResultSchema,
  HelloResultSchema,
  REMOTE_CORE_OPERATIONS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import { InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';

jest.setTimeout(60_000);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

/** The signal each search's Git ignore listing was given, in order. */
const mockListSignals: unknown[] = [];
/** When set, each search's Git ignore listing waits for `wait`. */
let mockListGate: { entered: () => void; wait: Promise<void> } | null = null;
/** The signal each Git ignore check was given, in order. */
const mockIgnoreSignals: unknown[] = [];
/** When set, the next Git ignore check waits (up to 3 s) for its signal. */
let mockIgnoreHold: { entered: () => void; released: () => void } | null = null;
jest.mock('../../lib/git', () => {
  const actual = jest.requireActual<typeof GitModule>('../../lib/git');
  return {
    ...actual,
    checkIgnoredPaths: async (
      ...args: Parameters<typeof actual.checkIgnoredPaths>
    ): ReturnType<typeof actual.checkIgnoredPaths> => {
      const signal = args[2]?.signal;
      mockIgnoreSignals.push(signal);
      const hold = mockIgnoreHold;
      if (hold) {
        mockIgnoreHold = null;
        hold.entered();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3_000);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        hold.released();
      }
      return actual.checkIgnoredPaths(...args);
    },
    listIgnoredPathEntries: async (
      ...args: Parameters<typeof actual.listIgnoredPathEntries>
    ): ReturnType<typeof actual.listIgnoredPathEntries> => {
      mockListSignals.push(args[1]);
      const gate = mockListGate;
      if (gate) {
        gate.entered();
        await gate.wait;
      }
      return actual.listIgnoredPathEntries(...args);
    },
  };
});

/** Every project the Bot entry guard was asked about, in order. */
const mockGuardProjects: string[] = [];
/** When set, the Bot entry guard refuses this project, as for an archived Bot. */
let mockRefusedBotProject: string | null = null;
/** When set, the next Bot entry guard for `project` waits for `wait`. */
let mockGuardGate: {
  project: string;
  entered: () => void;
  wait: Promise<void>;
} | null = null;
jest.mock('../../bots/bot-entry-guard', () => {
  const actual = jest.requireActual<typeof BotGuardModule>(
    '../../bots/bot-entry-guard',
  );
  return {
    ...actual,
    guardBotEntry: async (
      ...args: Parameters<typeof actual.guardBotEntry>
    ): ReturnType<typeof actual.guardBotEntry> => {
      mockGuardProjects.push(args[0]);
      if (args[0] === mockRefusedBotProject)
        throw new Error('This Bot is archived.');
      const gate = mockGuardGate;
      if (gate?.project === args[0]) {
        mockGuardGate = null;
        gate.entered();
        await gate.wait;
      }
      return actual.guardBotEntry(...args);
    },
  };
});

/** Every path the process resolved or stat-ed, in order. */
const mockProbedPaths: string[] = [];
/** When set, the first realpath it matches waits for `wait`. */
let mockRealpathGate: {
  matches: (path: string) => boolean;
  entered: () => void;
  wait: Promise<void>;
} | null = null;
/** Every directory the process read, in order. */
const mockReaddirPaths: string[] = [];
/** Every path the process lstat-ed, in order. */
const mockLstatPaths: string[] = [];
/** When set, an lstat of a path it matches rejects. */
let mockLstatFails: ((path: string) => boolean) | null = null;
/** When set, the first lstat it matches waits for `wait`. */
let mockLstatGate: {
  matches: (path: string) => boolean;
  entered: () => void;
  wait: Promise<void>;
} | null = null;
/** When set, the first directory read it matches waits for `wait`. */
let mockReaddirGate: {
  matches: (path: string) => boolean;
  entered: () => void;
  wait: Promise<void>;
} | null = null;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    readdir: async (
      ...args: Parameters<typeof actual.readdir>
    ): Promise<Awaited<ReturnType<typeof actual.readdir>>> => {
      const path = String(args[0]);
      mockReaddirPaths.push(path);
      const gate = mockReaddirGate;
      if (gate?.matches(path)) {
        mockReaddirGate = null;
        gate.entered();
        await gate.wait;
      }
      return actual.readdir(...args);
    },
    realpath: async (
      ...args: Parameters<typeof actual.realpath>
    ): Promise<Awaited<ReturnType<typeof actual.realpath>>> => {
      const path = String(args[0]);
      mockProbedPaths.push(path);
      const gate = mockRealpathGate;
      if (gate?.matches(path)) {
        mockRealpathGate = null;
        gate.entered();
        await gate.wait;
      }
      return actual.realpath(...args);
    },
    stat: async (
      ...args: Parameters<typeof actual.stat>
    ): Promise<Awaited<ReturnType<typeof actual.stat>>> => {
      mockProbedPaths.push(String(args[0]));
      return actual.stat(...args);
    },
    lstat: async (
      ...args: Parameters<typeof actual.lstat>
    ): Promise<Awaited<ReturnType<typeof actual.lstat>>> => {
      const path = String(args[0]);
      mockLstatPaths.push(path);
      if (mockLstatFails?.(path)) throw new Error(`EIO: lstat ${path}`);
      const gate = mockLstatGate;
      if (gate?.matches(path)) {
        mockLstatGate = null;
        gate.entered();
        await gate.wait;
      }
      return actual.lstat(...args);
    },
  };
});

/** Each search handler's settle, in call order, whatever its outcome. */
const mockSearchHandlers: Promise<void>[] = [];
// A Proxy, not a spread: the adapter sits in an import cycle, so its other
// exports are read only when used.
jest.mock('../../canopy-runtime/worker-filesystem-search-adapter', () => {
  const actual = jest.requireActual<typeof SearchAdapterModule>(
    '../../canopy-runtime/worker-filesystem-search-adapter',
  );
  const createWorkerFilesystemSearchAdapter = (
    ...args: Parameters<typeof actual.createWorkerFilesystemSearchAdapter>
  ): ReturnType<typeof actual.createWorkerFilesystemSearchAdapter> => {
    const search = actual.createWorkerFilesystemSearchAdapter(...args)[
      'worker.filesystem.search'
    ];
    return {
      'worker.filesystem.search': (
        params,
        context,
      ): ReturnType<typeof search> => {
        const running = Promise.resolve(search(params, context));
        mockSearchHandlers.push(
          running.then(
            (): void => undefined,
            (): void => undefined,
          ),
        );
        return running;
      },
    };
  };
  return new Proxy(actual, {
    get: (target, key): unknown =>
      key === 'createWorkerFilesystemSearchAdapter'
        ? createWorkerFilesystemSearchAdapter
        : Reflect.get(target, key),
  });
});

/** Each link resolution handler's settle, in call order, whatever its outcome. */
const mockLinkHandlers: Promise<void>[] = [];
jest.mock('../../canopy-runtime/worker-filesystem-read-adapter', () => {
  const actual = jest.requireActual<typeof ReadAdapterModule>(
    '../../canopy-runtime/worker-filesystem-read-adapter',
  );
  const createWorkerFilesystemReadAdapter = (
    ...args: Parameters<typeof actual.createWorkerFilesystemReadAdapter>
  ): ReturnType<typeof actual.createWorkerFilesystemReadAdapter> => {
    const handlers = actual.createWorkerFilesystemReadAdapter(...args);
    const link = handlers['worker.filesystem.link.resolve'];
    return {
      ...handlers,
      'worker.filesystem.link.resolve': (params, context) => {
        const running = Promise.resolve(link(params, context));
        mockLinkHandlers.push(
          running.then(
            (): void => undefined,
            (): void => undefined,
          ),
        );
        return running;
      },
    };
  };
  return new Proxy(actual, {
    get: (target, key): unknown =>
      key === 'createWorkerFilesystemReadAdapter'
        ? createWorkerFilesystemReadAdapter
        : Reflect.get(target, key),
  });
});

const WORKSPACE_ID = 'remote-fs-golden';
const WORKTREE_ID = 'golden-wt';
const FIXED_TIME = '2026-11-01T12:00:00.000Z';
/** An unregistered custom Bot: the Bot entry guard refuses its folder. */
const UNKNOWN_BOT_ID = 'bot--01hzzzzzzzzzzzzzzzzzzzzzzz';
const BROWSER_OPERATIONS = {
  'worker.filesystem.roots.list': 1,
  'worker.filesystem.directory.list': 1,
  'worker.filesystem.search': 1,
  'worker.filesystem.link.resolve': 1,
};
/** The host default deadline a forwarded read is capped at. */
const DEFAULT_DEADLINE_MS = 30_000;

let root: string;
let dataDir: string;
let worktreePath: string;
let dispatcher: DesktopCanopyDispatcher;
let querySpy: jest.SpyInstance;
const originalDataDir = process.env.CANOPY_DATA_DIR;

type Json = Record<string, unknown>;
function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function frameFor(url: string): DesktopIpcFrame {
  return { url, detached: false, isDestroyed: () => false };
}
function sender(id: number, url: string): RendererRelaySender {
  const mainFrame = frameFor(url);
  return {
    id,
    mainFrame,
    getURL: () => url,
    isDestroyed: () => false,
    on: () => undefined,
    removeListener: () => undefined,
  };
}
const RENDERER_URL = 'file:///app/renderer/index.html';
const MAIN_WINDOW = sender(1, RENDERER_URL);
// The hidden window a paired controller's calls replay through.
const BRIDGE_WINDOW = sender(7, 'file:///app/renderer/remote-bridge.html');
const BRIDGE_EVENT: RendererRelayEvent = {
  sender: BRIDGE_WINDOW,
  senderFrame: BRIDGE_WINDOW.mainFrame,
};
let bridgeController: string | null = null;
const CALLER_OPTIONS: DesktopIpcCallerOptions = {
  getAppWindows: () => [{ isDestroyed: () => false, webContents: MAIN_WINDOW }],
  packagedRendererUrls: [RENDERER_URL],
  resolveRemoteBridgeSender: (from) =>
    from === BRIDGE_WINDOW ? bridgeController : null,
};

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}
function writeJson(path: string, value: unknown): void {
  writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
function git(args: string[]): void {
  execFileSync('git', args, {
    cwd: worktreePath,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Owner',
      GIT_AUTHOR_EMAIL: 'owner@example.test',
      GIT_AUTHOR_DATE: FIXED_TIME,
      GIT_COMMITTER_NAME: 'Owner',
      GIT_COMMITTER_EMAIL: 'owner@example.test',
      GIT_COMMITTER_DATE: FIXED_TIME,
    },
    stdio: 'ignore',
  });
}

// --- Remote Control host session ---------------------------------------------

interface ControllerSession {
  controller: RpcPeer;
  host: RemoteHostSession;
  hello: ReturnType<typeof HelloResultSchema.parse>;
}

const noop = (): void => undefined;

type TestDevice = ReturnType<typeof createTestDevice>;

/** One session of `controllerDevice` on a real host session to `hostDevice`. */
async function openSession(
  controllerDevice: TestDevice,
  hostDevice: TestDevice,
  kind: DeviceKind,
  helloParams: Json,
  core: RemoteCoreAccess,
): Promise<ControllerSession & { close: () => void }> {
  const { initiator, responder } = await openControlSession(
    controllerDevice,
    hostDevice,
  );
  const bridge: HostBridge = {
    window: null,
    getChatInterest: (): undefined => undefined,
    invoke: async (channel, args) => {
      const registered = handlers.get(channel);
      if (!registered) throw new Error(`No handler for ${channel}`);
      const result: unknown = await registered(BRIDGE_EVENT, ...args);
      return result;
    },
    post: noop,
    onPush: () => noop,
    onClosed: () => noop,
    destroy: noop,
  };
  const version = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    appVersion: '2.0.0',
  };
  const host = new RemoteHostSession({
    session: responder,
    kind,
    attributedDeviceId: controllerDevice.identity.deviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: { subscribe: (): (() => void) => noop },
    uploads: new RemoteUploadStore(join(root, 'uploads')),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('Unexpected file read')),
    disposition: getRemoteChannelDisposition,
    isAuthorized: (): boolean => true,
    version,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Host',
      platform: 'darwin',
    }),
    onClose: noop,
    core,
  });
  bridgeController = host.controllerDeviceId;
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('Unexpected host request')),
    onEvent: noop,
  });
  const close = (): void => {
    controller.close('closed');
    host.close('closed');
  };
  try {
    const hello = HelloResultSchema.parse(
      await controller.request(REMOTE_METHODS.hello, {
        version,
        ...helloParams,
      }),
    );
    return { controller, host, hello, close };
  } catch (error) {
    close();
    throw error;
  }
}

// One paired controller of `kind` on a real host session; the bridge window
// replays each call through the real IPC handler as the bridge's sender.
async function withController(
  kind: DeviceKind,
  helloParams: Json,
  run: (session: ControllerSession) => Promise<void>,
  core: RemoteCoreAccess = createRemoteCoreAccess(() => dispatcher),
): Promise<void> {
  const hub = new InMemoryRelayHub();
  const controllerDevice = createTestDevice(hub, 'Controller');
  const hostDevice = createTestDevice(hub, 'Host');
  try {
    const session = await openSession(
      controllerDevice,
      hostDevice,
      kind,
      helloParams,
      core,
    );
    try {
      await run(session);
    } finally {
      session.close();
    }
  } finally {
    bridgeController = null;
    for (const device of [controllerDevice, hostDevice]) {
      device.manager.dispose();
      device.endpoint.stop();
    }
  }
}

const COMPATIBLE = { expiries: true };

function withBrowser(
  run: (session: ControllerSession) => Promise<void>,
): Promise<void> {
  return withController('browser', COMPATIBLE, run);
}

async function clock(
  session: ControllerSession,
): Promise<{ reading: number; generation: number }> {
  const value: unknown = await session.controller.request(
    REMOTE_METHODS.sessionClock,
    {},
  );
  if (
    !isRecord(value) ||
    typeof value.reading !== 'number' ||
    typeof value.generation !== 'number'
  )
    throw new Error('session.clock answered no reading');
  return { reading: value.reading, generation: value.generation };
}

/** A stamped core.call, its expiry `budgetMs` ahead on the session clock. */
async function core(
  session: ControllerSession,
  operation: string,
  params: Json,
  budgetMs = 60_000,
): Promise<ReturnType<typeof CoreCallResultSchema.parse>> {
  const { reading, generation } = await clock(session);
  return CoreCallResultSchema.parse(
    await session.controller.request(REMOTE_METHODS.coreCall, {
      operation,
      version: 1,
      params,
      expiry: { at: reading + budgetMs, generation },
    }),
  );
}

function okResult(result: ReturnType<typeof CoreCallResultSchema.parse>): Json {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`);
  if (!isRecord(result.result)) throw new Error('no result object');
  return result.result;
}

function remoteInvoke(
  session: ControllerSession,
  channel: string,
  request: Json,
): Promise<unknown> {
  return session.controller.request(REMOTE_METHODS.invoke, {
    channel,
    args: [request],
  });
}

const scopeOf = (projectId: string): Json => ({
  workspaceId: projectId,
  worktreeId: WORKTREE_ID,
});

/** The bridge's roots, as the canonical fields it renamed them from. */
async function bridgeRoots(
  session: ControllerSession,
  projectId: string,
): Promise<Json[]> {
  const reply = await remoteInvoke(session, IPC_CHANNELS.fileTreeRoots, {
    projectId,
    worktreeId: WORKTREE_ID,
  });
  return records(isRecord(reply) ? reply.roots : undefined).map((entry) => ({
    fileRootId: entry.repoId,
    name: entry.repoName,
    kind: entry.rootKind,
  }));
}

async function coreRoots(
  session: ControllerSession,
  projectId: string,
): Promise<Json[]> {
  const result = okResult(
    await core(session, 'worker.filesystem.roots.list', {
      scope: scopeOf(projectId),
    }),
  );
  return records(result.roots).map(({ fileRootId, name, kind }) => ({
    fileRootId,
    name,
    kind,
  }));
}

/** The bridge's entries without the host paths it adds. */
async function bridgeDirectory(
  session: ControllerSession,
  projectId: string,
  fileRootId: unknown,
  relativePath: string,
): Promise<Json[]> {
  const reply = await remoteInvoke(session, IPC_CHANNELS.fileTreeDirectory, {
    projectId,
    worktreeId: WORKTREE_ID,
    repoId: fileRootId,
    relativeDir: relativePath,
  });
  return records(isRecord(reply) ? reply.entries : undefined).map((entry) => {
    const canonical = { ...entry };
    delete canonical.absolutePath;
    return canonical;
  });
}

async function coreDirectory(
  session: ControllerSession,
  projectId: string,
  fileRootId: unknown,
  relativePath: string,
): Promise<Json[]> {
  const result = okResult(
    await core(session, 'worker.filesystem.directory.list', {
      scope: scopeOf(projectId),
      fileRootId,
      relativePath,
    }),
  );
  return records(result.entries);
}

function queriedOperations(): string[] {
  return querySpy.mock.calls.map((call: unknown[]) => String(call[0]));
}

/** The `deadlineAt` each forwarded read carried, as epoch ms. */
function forwardedDeadlines(operation: string): number[] {
  return querySpy.mock.calls
    .filter((call: unknown[]) => call[0] === operation)
    .map((call: unknown[]) => {
      const options = call[2];
      const metadata = isRecord(options) ? options.metadata : undefined;
      const deadlineAt = isRecord(metadata) ? metadata.deadlineAt : undefined;
      return typeof deadlineAt === 'string'
        ? Date.parse(deadlineAt)
        : Number.POSITIVE_INFINITY;
    });
}

const SEARCH = 'worker.filesystem.search';

/** `promise`, or a failure after `ms`: wait on a condition, never a delay. */
async function within<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Not settled within ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A deferred: a promise and the function that resolves it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = noop;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The params every page of one browser search repeats. */
function searchParams(
  projectId: string,
  fileRootId: unknown,
  extra: Json = {},
): Json {
  return {
    scope: scopeOf(projectId),
    fileRootId,
    query: '',
    mode: 'name',
    purpose: 'file-explorer',
    ...extra,
  };
}

/** Every path a browser's search lists, following its cursor page by page. */
async function coreSearchPaths(
  session: ControllerSession,
  projectId: string,
  fileRootId: unknown,
  extra: Json = {},
): Promise<{ paths: string[]; pages: number }> {
  const paths: string[] = [];
  let pages = 0;
  let cursor: unknown = null;
  do {
    const result = okResult(
      await core(session, SEARCH, {
        ...searchParams(projectId, fileRootId, extra),
        ...(typeof cursor === 'string' && { cursor }),
      }),
    );
    pages += 1;
    for (const match of records(result.matches))
      if (typeof match.path === 'string') paths.push(match.path);
    cursor = result.nextCursor;
  } while (typeof cursor === 'string');
  return { paths: paths.sort(), pages };
}

async function bridgeIndexPaths(
  session: ControllerSession,
  projectId: string,
): Promise<Map<unknown, string[]>> {
  const reply = await remoteInvoke(session, IPC_CHANNELS.fileIndexGet, {
    projectId,
    worktreeId: WORKTREE_ID,
    purpose: 'file-explorer',
  });
  return new Map(
    records(isRecord(reply) ? reply.repos : undefined).map((repo) => [
      repo.repoId,
      records(repo.files)
        .map((file) => file.relativePath)
        .filter((path): path is string => typeof path === 'string')
        .sort(),
    ]),
  );
}

/** The main window's own search, as the desktop renderer runs it. */
const RENDERER_EVENT: RendererRelayEvent = {
  sender: MAIN_WINDOW,
  senderFrame: MAIN_WINDOW.mainFrame,
};
function rendererSearch(
  params: WorkerFilesystemSearchParams,
): Promise<WorkerFilesystemSearchResult> {
  return dispatcher.query(SEARCH, params, {
    caller: deriveDesktopIpcCaller(RENDERER_EVENT, CALLER_OPTIONS),
  });
}

/** The renderer's paths from `params` on, page by page, in walk order. */
async function rendererPaths(
  params: WorkerFilesystemSearchParams,
): Promise<string[]> {
  const paths: string[] = [];
  let next: WorkerFilesystemSearchParams = params;
  for (;;) {
    const page = await rendererSearch(next);
    paths.push(...page.matches.map((match) => match.path));
    if (page.nextCursor === null) return paths;
    next = { ...params, cursor: page.nextCursor };
  }
}

// --- Setup --------------------------------------------------------------------

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'remote-fs-golden-')));
  dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  worktreePath = join(
    dataDir,
    'workspaces',
    WORKSPACE_ID,
    'worktrees',
    WORKTREE_ID,
  );
  mkdirSync(worktreePath, { recursive: true });
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: WORKSPACE_ID,
        name: 'Widgets',
        type: 'single-repo',
        color: '#38BDF8',
        collapsed: false,
        order: 0,
      },
    ],
  });
  writeJson(join(dataDir, 'workspaces', WORKSPACE_ID, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: worktreePath,
    repos: [],
  });
  writeJson(join(dataDir, 'workspaces', WORKSPACE_ID, 'worktrees.json'), {
    version: 1,
    worktrees: [
      { id: WORKTREE_ID, branchName: 'golden', createdAt: FIXED_TIME },
    ],
  });
  writeFile(join(worktreePath, 'README.md'), '# Widgets\n');
  writeFile(join(worktreePath, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFile(join(worktreePath, 'src', 'b.ts'), 'export const b = 2;\n');
  // A file next to the checkout: no read may reach it.
  writeFile(join(worktreePath, '..', 'outside.txt'), 'outside\n');
  git(['init', '--quiet', '--initial-branch=golden']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'Initial commit']);

  const { getBotHomeDirForProjectId } = await import('../../lib/paths');
  writeFile(
    join(getBotHomeDirForProjectId(APP_ADVISOR_PROJECT_ID), 'notes.md'),
    '# Orchestrator\n',
  );
  writeFile(
    join(getBotHomeDirForProjectId(APP_ADVISOR_PROJECT_ID), 'todo.md'),
    '- ship\n',
  );
  writeFile(
    join(getBotHomeDirForProjectId(APP_ADVISOR_PROJECT_ID), 'ideas.md'),
    '- later\n',
  );

  const registry = await import('../../lib/workspace-registry');
  registry.registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
  const { createDesktopRuntime } =
    await import('../../canopy-runtime/desktop-runtime');
  dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  querySpy = jest.spyOn(dispatcher, 'query');
  const { registerFileTreeHandlers } = await import('../../ipc/file-tree');
  registerFileTreeHandlers(dispatcher, (event) =>
    deriveDesktopIpcCaller(event, CALLER_OPTIONS),
  );
});

afterAll(async () => {
  await dispatcher.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  querySpy.mockClear();
});

// --- Cases --------------------------------------------------------------------

describe('Filesystem reads over a browser controller core.call (CAN-8398 1a)', () => {
  it('advertises the reads and the session clock to a compatible browser only', async () => {
    await withBrowser(({ hello }) => {
      expect(hello.coreOperations).toEqual(BROWSER_OPERATIONS);
      expect(hello.clock).toBeDefined();
      return Promise.resolve();
    });
    await withController('desktop', COMPATIBLE, ({ hello }) => {
      expect(hello.coreOperations).toEqual(REMOTE_CORE_OPERATIONS);
      return Promise.resolve();
    });
  });

  it.each([
    ['a workspace', WORKSPACE_ID],
    ['the Orchestrator project', APP_ADVISOR_PROJECT_ID],
  ])(
    'lists the roots and directories the bridge lists, for %s',
    async (_label, projectId) => {
      await withBrowser(async (session) => {
        const roots = await coreRoots(session, projectId);
        expect(roots.length).toBeGreaterThan(0);
        expect(roots).toEqual(await bridgeRoots(session, projectId));
        for (const { fileRootId } of roots)
          expect(
            await coreDirectory(session, projectId, fileRootId, ''),
          ).toEqual(await bridgeDirectory(session, projectId, fileRootId, ''));
      });
    },
  );

  it('answers a nested directory as the bridge does, with no host path', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const entries = await coreDirectory(
        session,
        WORKSPACE_ID,
        fileRootId,
        'src',
      );
      expect(entries.map((entry) => entry.relativePath)).toEqual([
        'src/a.ts',
        'src/b.ts',
      ]);
      expect(entries).toEqual(
        await bridgeDirectory(session, WORKSPACE_ID, fileRootId, 'src'),
      );
      expect(JSON.stringify(entries)).not.toContain(root);
    });
  });

  it('refuses a custom Bot the entry guard refuses, on both paths', async () => {
    await withBrowser(async (session) => {
      await expect(bridgeRoots(session, UNKNOWN_BOT_ID)).rejects.toThrow();
      const result = await core(session, 'worker.filesystem.roots.list', {
        scope: scopeOf(UNKNOWN_BOT_ID),
      });
      expect(result.ok).toBe(false);
    });
  });

  it('holds exactly worker.filesystem.read', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      for (const [operation, params] of [
        ['core.update.status.get', {}],
        [
          'worker.filesystem.file.read',
          {
            scope: scopeOf(WORKSPACE_ID),
            fileRootId,
            relativePath: 'README.md',
          },
        ],
        ['worker.filesystem.entry.move', { scope: scopeOf(WORKSPACE_ID) }],
      ] as const)
        expect(await core(session, operation, params)).toMatchObject({
          ok: false,
          error: { kind: 'capability_unavailable' },
        });
      expect(queriedOperations()).toEqual([]);
    });
  });

  // This host issues no catalog revision (revisions come with the daemon
  // route), so any revision a browser sends is one it can't honor.
  it('answers a supplied catalog revision with revisionConflict, before dispatch', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      for (const [operation, params, code] of [
        [
          'worker.filesystem.roots.list',
          { scope: scopeOf(WORKSPACE_ID) },
          'worker.filesystem.roots.revisionConflict',
        ],
        [
          'worker.filesystem.directory.list',
          { scope: scopeOf(WORKSPACE_ID), fileRootId, relativePath: '' },
          'worker.filesystem.directory.revisionConflict',
        ],
        [
          'worker.filesystem.search',
          searchParams(WORKSPACE_ID, fileRootId),
          'worker.filesystem.search.revisionConflict',
        ],
      ] as const)
        expect(
          await core(session, operation, {
            ...params,
            catalogRevision: 'stale-revision',
          }),
        ).toMatchObject({
          ok: false,
          error: {
            kind: 'conflict',
            code,
            retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
          },
        });
      expect(queriedOperations()).toEqual([]);
    });
  });

  it('keeps a directory read inside the root', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      expect(
        await core(session, 'worker.filesystem.directory.list', {
          scope: scopeOf(WORKSPACE_ID),
          fileRootId,
          relativePath: '..',
        }),
      ).toMatchObject({ ok: false });
    });
  });

  // The forwarded deadline ends a directory read's Git ignore check too.
  it("gives a directory read's Git ignore check the request's abort signal", async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      mockIgnoreSignals.length = 0;
      await coreDirectory(session, WORKSPACE_ID, fileRootId, '');
      expect(mockIgnoreSignals).toHaveLength(1);
      expect(mockIgnoreSignals[0]).toBeInstanceOf(AbortSignal);
    });
  });

  // Nobody can receive a read once its session has closed for good, so the
  // close aborts it (a resumable suspension holds the close, and the read).
  it("aborts a browser read's handler signal when its session closes", async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      mockIgnoreSignals.length = 0;
      const hold = { entered: noop, released: noop };
      const reached = new Promise<void>((resolve) => {
        hold.entered = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        hold.released = resolve;
      });
      mockIgnoreHold = hold;
      void core(session, 'worker.filesystem.directory.list', {
        scope: scopeOf(WORKSPACE_ID),
        fileRootId,
        relativePath: '',
      }).catch(noop);
      await reached;
      session.host.close('closed');
      await finished;
      const [signal] = mockIgnoreSignals;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal instanceof AbortSignal && signal.reason).toBe('caller');
    });
  });

  it('caps the forwarded budget at the host default deadline', async () => {
    await withBrowser(async (session) => {
      const params = { scope: scopeOf(WORKSPACE_ID) };
      // The host stamps the deadline between these two readings.
      const before = Date.now();
      okResult(
        await core(session, 'worker.filesystem.roots.list', params, 600_000),
      );
      const after = Date.now();
      const [far] = forwardedDeadlines('worker.filesystem.roots.list');
      expect(far).toBeLessThanOrEqual(after + DEFAULT_DEADLINE_MS);
      expect(far).toBeGreaterThanOrEqual(before + DEFAULT_DEADLINE_MS);
      querySpy.mockClear();
      const near = Date.now();
      okResult(
        await core(session, 'worker.filesystem.roots.list', params, 5_000),
      );
      const nearAfter = Date.now();
      const [short] = forwardedDeadlines('worker.filesystem.roots.list');
      expect(short).toBeLessThanOrEqual(nearAfter + 5_000);
      expect(short).toBeGreaterThan(near);
      // An expiry already reached is refused at the gate; nothing runs.
      querySpy.mockClear();
      expect(
        await core(session, 'worker.filesystem.roots.list', params, 0),
      ).toMatchObject({
        ok: false,
        error: { kind: 'deadline_exceeded', code: 'delivery_expired' },
      });
      expect(queriedOperations()).toEqual([]);
    });
  });

  it('keeps the per-call gate and the controller kinds', async () => {
    const params = { scope: scopeOf(WORKSPACE_ID) };
    await withBrowser(async (session) => {
      const { reading, generation } = await clock(session);
      expect(
        CoreCallResultSchema.parse(
          await session.controller.request(REMOTE_METHODS.coreCall, {
            operation: 'worker.filesystem.roots.list',
            version: 1,
            params,
            expiry: { at: reading + 60_000, generation: generation + 1 },
          }),
        ),
      ).toMatchObject({ ok: false, error: { code: 'stale_clock' } });
    });
    // A compatible browser that did not announce expiries.
    await withController('browser', {}, async (session) => {
      expect(
        CoreCallResultSchema.parse(
          await session.controller.request(REMOTE_METHODS.coreCall, {
            operation: 'worker.filesystem.roots.list',
            version: 1,
            params,
          }),
        ),
      ).toMatchObject({
        ok: false,
        error: { code: 'controller_incompatible' },
      });
    });
    // Desktop keeps its update operations only; mobile and hosted get none.
    await withController('desktop', COMPATIBLE, async (session) => {
      expect(
        await core(session, 'worker.filesystem.roots.list', params),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    });
    for (const kind of ['mobile', 'hosted'] as const)
      await withController(kind, COMPATIBLE, async (session) => {
        await expect(
          session.controller.request(REMOTE_METHODS.coreCall, {
            operation: 'worker.filesystem.roots.list',
            version: 1,
            params,
          }),
        ).rejects.toMatchObject({ code: 'remote_controller_refused' });
      });
  });
});

describe('Filesystem search over a browser controller core.call (CAN-8398 1c)', () => {
  it.each([
    ['a workspace', WORKSPACE_ID],
    ['the Orchestrator project', APP_ADVISOR_PROJECT_ID],
  ])(
    'searches each root by name, page by page, as the bridge file index lists it, for %s',
    async (_label, projectId) => {
      await withBrowser(async (session) => {
        const index = await bridgeIndexPaths(session, projectId);
        for (const { fileRootId } of await coreRoots(session, projectId)) {
          const { paths, pages } = await coreSearchPaths(
            session,
            projectId,
            fileRootId,
            { limit: 1 },
          );
          expect(paths).toEqual(index.get(fileRootId));
          expect(pages).toBeGreaterThan(1);
        }
      });
    },
  );

  it('refuses content and symbol search and a preview, before dispatch', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      for (const extra of [
        { mode: 'content' },
        { mode: 'symbol' },
        { maxBytesPerMatch: 100 },
      ])
        expect(
          await core(session, SEARCH, {
            ...searchParams(WORKSPACE_ID, fileRootId, extra),
            query: 'export',
          }),
        ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
      expect(queriedOperations()).toEqual([]);
    });
  });

  // A page stops at 1 MiB; its cursor carries the browser through the rest.
  it('continues past a page over 1 MiB by cursor', async () => {
    const big = join(worktreePath, 'big');
    const names = Array.from(
      { length: 2_400 },
      (_, index) => `${String(index).padStart(5, '0')}-${'x'.repeat(190)}.txt`,
    );
    mkdirSync(big);
    for (const name of names) writeFileSync(join(big, name), '');
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const params = searchParams(WORKSPACE_ID, fileRootId, {
          query: 'big/',
          limit: WORKER_FILESYSTEM_SEARCH_MAX_LIMIT,
        });
        const first = okResult(await core(session, SEARCH, params));
        expect(first.truncated).toBe(true);
        expect(typeof first.nextCursor).toBe('string');
        const { paths, pages } = await coreSearchPaths(
          session,
          WORKSPACE_ID,
          fileRootId,
          { query: 'big/', limit: WORKER_FILESYSTEM_SEARCH_MAX_LIMIT },
        );
        expect(pages).toBeGreaterThan(1);
        expect(paths).toEqual(names.map((name) => `big/${name}`).sort());
      });
    } finally {
      rmSync(big, { recursive: true, force: true });
    }
  });

  // Every page runs the root resolver again, so a root that is gone ends
  // its search; the walk is dropped.
  it('refuses a continuation once its root is removed', async () => {
    const { getWorktreeAttachmentsDir } = await import('../../lib/paths');
    const attachments = getWorktreeAttachmentsDir(WORKSPACE_ID, WORKTREE_ID);
    writeFile(join(attachments, 'one.txt'), '1\n');
    writeFile(join(attachments, 'two.txt'), '2\n');
    try {
      await withBrowser(async (session) => {
        const attached = (await coreRoots(session, WORKSPACE_ID)).find(
          (entry) => entry.kind === 'attachments',
        );
        expect(attached).toBeDefined();
        const params = searchParams(WORKSPACE_ID, attached?.fileRootId, {
          limit: 1,
        });
        const first = okResult(await core(session, SEARCH, params));
        expect(typeof first.nextCursor).toBe('string');
        rmSync(attachments, { recursive: true, force: true });
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({
          ok: false,
          error: { code: 'worker.filesystem.search.notFound' },
        });
      });
    } finally {
      rmSync(attachments, { recursive: true, force: true });
    }
  });

  // The Bot entry guard decides every page, not only the first.
  it('refuses a continuation the Bot entry guard refuses', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, APP_ADVISOR_PROJECT_ID);
      const params = searchParams(APP_ADVISOR_PROJECT_ID, fileRootId, {
        limit: 1,
      });
      const first = okResult(await core(session, SEARCH, params));
      expect(typeof first.nextCursor).toBe('string');
      mockRefusedBotProject = APP_ADVISOR_PROJECT_ID;
      try {
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({ ok: false });
      } finally {
        mockRefusedBotProject = null;
      }
    });
  });

  it('binds a cursor to the controller that opened it', async () => {
    await withBrowser(async (owner) => {
      const [{ fileRootId }] = await coreRoots(owner, WORKSPACE_ID);
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const { nextCursor: cursor } = okResult(
        await core(owner, SEARCH, params),
      );
      expect(typeof cursor).toBe('string');
      await withBrowser(async (other) => {
        expect(await core(other, SEARCH, { ...params, cursor })).toMatchObject({
          ok: false,
          error: { code: 'worker.filesystem.search.cursorMismatch' },
        });
      });
      await expect(
        rendererSearch({
          scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
          fileRootId: String(fileRootId),
          query: '',
          mode: 'name',
          purpose: 'file-explorer',
          limit: 1,
          cursor: String(cursor),
        }),
      ).rejects.toMatchObject({
        payload: { code: 'worker.filesystem.search.cursorMismatch' },
      });
      // A refused attempt leaves the owner's walk where it was.
      okResult(await core(owner, SEARCH, { ...params, cursor }));
    });
  });

  // The renderer's paging is unchanged: its walk outlives a browser that
  // opens more walks than it may keep, and its pages join up as before.
  it("keeps a renderer cursor's pages while a browser passes its walk cap", async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const rendererParams: WorkerFilesystemSearchParams = {
        scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
        fileRootId: String(fileRootId),
        query: '',
        mode: 'name',
        purpose: 'file-explorer',
        limit: 1,
      };
      const whole = await rendererPaths(rendererParams);
      const first = await rendererSearch(rendererParams);
      expect(first.nextCursor).not.toBeNull();
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const cursors: unknown[] = [];
      for (let opened = 0; opened <= REMOTE_DEVICE_MAX_SEARCH_WALKS; opened++)
        cursors.push(okResult(await core(session, SEARCH, params)).nextCursor);
      expect(
        await core(session, SEARCH, { ...params, cursor: cursors[0] }),
      ).toMatchObject({
        ok: false,
        error: { code: 'worker.filesystem.search.cursorExpired' },
      });
      // Its other walks, as many as the cap, all still resume.
      for (const cursor of cursors.slice(1))
        okResult(await core(session, SEARCH, { ...params, cursor }));
      const rest = await rendererPaths({
        ...rendererParams,
        ...(first.nextCursor !== null && { cursor: first.nextCursor }),
      });
      expect([...first.matches.map((match) => match.path), ...rest]).toEqual(
        whole,
      );
    });
  });

  // The count lives in the search handler, which holds its place until its
  // walk stops: a refused search resolves no root and reads no directory.
  it('refuses a search over its in-flight cap with a retry, before any root resolve or directory read', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const [{ fileRootId: home }] = await coreRoots(
        session,
        APP_ADVISOR_PROJECT_ID,
      );
      const params = searchParams(WORKSPACE_ID, fileRootId);
      let release = noop;
      let entered = 0;
      let allIn = noop;
      const inside = new Promise<void>((resolve) => {
        allIn = resolve;
      });
      mockListGate = {
        entered: (): void => {
          entered += 1;
          if (entered === REMOTE_SEARCHES_IN_FLIGHT) allIn();
        },
        wait: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
      querySpy.mockClear();
      try {
        const running = Array.from({ length: REMOTE_SEARCHES_IN_FLIGHT }, () =>
          core(session, SEARCH, params),
        );
        await Promise.race([inside, Promise.all(running)]);
        mockGuardProjects.length = 0;
        mockReaddirPaths.length = 0;
        expect(
          await core(
            session,
            SEARCH,
            searchParams(APP_ADVISOR_PROJECT_ID, home),
          ),
        ).toMatchObject({
          ok: false,
          error: {
            kind: 'resource_exhausted',
            retry: { kind: 'same_request' },
          },
        });
        expect(mockGuardProjects).toEqual([]);
        expect(mockReaddirPaths).toEqual([]);
        mockListGate = null;
        release();
        for (const result of await Promise.all(running))
          expect(result.ok).toBe(true);
      } finally {
        mockListGate = null;
        release();
      }
    });
  });

  // A walk checks the request's signal at each directory, so a search that
  // times out mid-walk reads no further directory once it resumes, and its
  // page keeps no cursor: the owner's earlier walks all survive the cap.
  it('stops a search that times out mid-walk at its next directory, keeping no cursor', async () => {
    const slow = join(worktreePath, 'slow');
    for (const dir of ['a', 'b', 'c'])
      for (const name of ['1.txt', '2.txt'])
        writeFile(join(slow, dir, name), `${name}\n`);
    const inSlow = (path: string): boolean => path.includes(`${sep}slow${sep}`);
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const workspace = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
        const earlier: unknown[] = [];
        for (let opened = 1; opened < REMOTE_DEVICE_MAX_SEARCH_WALKS; opened++)
          earlier.push(
            okResult(await core(session, SEARCH, workspace)).nextCursor,
          );
        const reached = deferred();
        mockReaddirGate = {
          matches: inSlow,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockReaddirPaths.length = 0;
        mockSearchHandlers.length = 0;
        const timedOut = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, {
            query: 'slow/',
            limit: 1,
          }),
          1_000,
        );
        await within(reached.promise);
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded' },
        });
        const readWhileHeld = mockReaddirPaths.filter(inSlow);
        mockLstatPaths.length = 0;
        held.resolve();
        await within(Promise.all(mockSearchHandlers));
        expect(mockReaddirPaths.filter(inSlow)).toEqual(readWhileHeld);
        // Nor does it classify the entries of the directory it was reading.
        expect(mockLstatPaths.filter(inSlow)).toEqual([]);
        okResult(await core(session, SEARCH, workspace));
        for (const cursor of earlier)
          okResult(await core(session, SEARCH, { ...workspace, cursor }));
      });
    } finally {
      mockReaddirGate = null;
      held.resolve();
      rmSync(slow, { recursive: true, force: true });
    }
  });

  // A continuation that times out while its root resolves keeps no cursor:
  // the browser never receives it, and it would take one of the owner's
  // paused-walk places.
  it('keeps no cursor for a continuation that timed out while its root resolved', async () => {
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId: home }] = await coreRoots(
          session,
          APP_ADVISOR_PROJECT_ID,
        );
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const orchestrator = searchParams(APP_ADVISOR_PROJECT_ID, home, {
          limit: 1,
        });
        const workspace = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
        const { nextCursor: cursor } = okResult(
          await core(session, SEARCH, orchestrator),
        );
        expect(typeof cursor).toBe('string');
        const earlier: unknown[] = [];
        for (let opened = 1; opened < REMOTE_DEVICE_MAX_SEARCH_WALKS; opened++)
          earlier.push(
            okResult(await core(session, SEARCH, workspace)).nextCursor,
          );
        const reached = deferred();
        mockGuardGate = {
          project: APP_ADVISOR_PROJECT_ID,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockSearchHandlers.length = 0;
        const timedOut = core(
          session,
          SEARCH,
          { ...orchestrator, cursor },
          1_000,
        );
        await within(reached.promise);
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          // Its cursor is spent, so it can only start again.
          error: { kind: 'deadline_exceeded', retry: { kind: 'never' } },
        });
        held.resolve();
        await within(Promise.all(mockSearchHandlers));
        // One more walk fits beside the three without evicting any of them.
        okResult(await core(session, SEARCH, workspace));
        for (const kept of earlier)
          okResult(await core(session, SEARCH, { ...workspace, cursor: kept }));
      });
    } finally {
      mockGuardGate = null;
      held.resolve();
    }
  });

  // The forwarded deadline ends the Git ignore listing a search starts too.
  it("gives a search's Git ignore listing the request's abort signal", async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      mockListSignals.length = 0;
      await coreSearchPaths(session, WORKSPACE_ID, fileRootId, {
        limit: WORKER_FILESYSTEM_SEARCH_MAX_LIMIT,
      });
      expect(mockListSignals).toHaveLength(1);
      expect(mockListSignals[0]).toBeInstanceOf(AbortSignal);
    });
  });
  // A search keeps its in-flight place until its handler settles, not only
  // until its request ends: a timed-out walk still reading a directory counts.
  it("holds a timed-out search's in-flight place until its walk stops", async () => {
    const slow = join(worktreePath, 'slow');
    for (const name of ['1.txt', '2.txt'])
      writeFile(join(slow, 'a', name), `${name}\n`);
    const inSlow = (path: string): boolean => path.includes(`${sep}slow${sep}`);
    const held = deferred();
    const listing = deferred();
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const [{ fileRootId: home }] = await coreRoots(
          session,
          APP_ADVISOR_PROJECT_ID,
        );
        const orchestrator = searchParams(APP_ADVISOR_PROJECT_ID, home);
        const reached = deferred();
        mockReaddirGate = {
          matches: inSlow,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockSearchHandlers.length = 0;
        const timedOut = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, {
            query: 'slow/',
            limit: 1,
          }),
          1_000,
        );
        await within(reached.promise);
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded' },
        });
        // A second search holds the other place in its Git ignore listing.
        const listed = deferred();
        mockListGate = { entered: listed.resolve, wait: listing.promise };
        const second = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId),
        );
        await within(listed.promise);
        expect(await core(session, SEARCH, orchestrator)).toMatchObject({
          ok: false,
          error: { kind: 'resource_exhausted' },
        });
        held.resolve();
        await within(Promise.all(mockSearchHandlers.slice(0, 1)));
        okResult(await core(session, SEARCH, orchestrator));
        mockListGate = null;
        listing.resolve();
        okResult(await within(second));
      });
    } finally {
      mockReaddirGate = null;
      mockListGate = null;
      held.resolve();
      listing.resolve();
      rmSync(slow, { recursive: true, force: true });
    }
  });

  // A page that ends after its deadline but before the deadline timer fires
  // is refused by the dispatcher, so it keeps no cursor and evicts no walk.
  it('keeps no cursor and evicts no walk for a page that ends past its deadline', async () => {
    const slow = join(worktreePath, 'slow');
    for (const name of ['1.txt', '2.txt'])
      writeFile(join(slow, 'a', name), `${name}\n`);
    const inSlow = (path: string): boolean => path.includes(`${sep}slow${sep}`);
    const held = deferred();
    let clockSpy: jest.SpyInstance | undefined;
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const workspace = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
        const earlier: unknown[] = [];
        for (let opened = 0; opened < REMOTE_DEVICE_MAX_SEARCH_WALKS; opened++)
          earlier.push(
            okResult(await core(session, SEARCH, workspace)).nextCursor,
          );
        const reached = deferred();
        mockReaddirGate = {
          matches: inSlow,
          entered: reached.resolve,
          wait: held.promise,
        };
        const late = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, {
            query: 'slow/',
            limit: 1,
          }),
        );
        await within(reached.promise);
        // Past the forwarded deadline on the wall clock; its timer has not run.
        const realNow = Date.now.bind(Date);
        clockSpy = jest
          .spyOn(Date, 'now')
          .mockImplementation(() => realNow() + DEFAULT_DEADLINE_MS + 1_000);
        held.resolve();
        expect(await within(late)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded' },
        });
        clockSpy.mockRestore();
        clockSpy = undefined;
        for (const cursor of earlier)
          okResult(await core(session, SEARCH, { ...workspace, cursor }));
      });
    } finally {
      clockSpy?.mockRestore();
      mockReaddirGate = null;
      held.resolve();
      rmSync(slow, { recursive: true, force: true });
    }
  });

  // A checkout root comes from its path, so a continuation checks that the
  // root is still there before it returns anything its walk buffered.
  it('refuses a continuation once its checkout is gone', async () => {
    const moved = `${worktreePath}-moved`;
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const first = okResult(await core(session, SEARCH, params));
      expect(typeof first.nextCursor).toBe('string');
      renameSync(worktreePath, moved);
      try {
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({
          ok: false,
          error: { code: 'worker.filesystem.search.notFound' },
        });
      } finally {
        renameSync(moved, worktreePath);
      }
    });
  });

  // A walk enters only directories still inside its root, so a directory
  // swapped for a symlink while the walk is paused lists nothing outside.
  it('lists nothing outside the root through a directory swapped for a symlink mid-search', async () => {
    const swap = join(worktreePath, 'swap');
    const outside = join(root, 'outside-dir');
    writeFile(join(swap, 'd1', 'one.txt'), '1\n');
    writeFile(join(swap, 'd2', 'two.txt'), '2\n');
    writeFile(join(outside, 'secret.txt'), 'secret\n');
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const params = searchParams(WORKSPACE_ID, fileRootId, {
          query: 'swap/',
          limit: 1,
        });
        const first = okResult(await core(session, SEARCH, params));
        expect(records(first.matches).map((match) => match.path)).toEqual([
          'swap/d1/one.txt',
        ]);
        rmSync(join(swap, 'd2'), { recursive: true, force: true });
        symlinkSync(outside, join(swap, 'd2'));
        const names: unknown[] = [];
        let cursor = first.nextCursor;
        while (typeof cursor === 'string') {
          const page = okResult(
            await core(session, SEARCH, { ...params, cursor }),
          );
          names.push(...records(page.matches).map((match) => match.name));
          cursor = page.nextCursor;
        }
        expect(names).not.toContain('secret.txt');
      });
    } finally {
      rmSync(swap, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // Patterns compile to regexes that run synchronously in main, so a browser
  // searches by name only until a bounded matcher lands (CAN-8946).
  it('refuses include and exclude patterns before dispatch', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      const patterns = [
        { include: ['**/(a+)+b'] },
        { exclude: ['*.log'] },
        { include: ['../**'] },
        { include: ['src/**'], exclude: ['**/node_modules/**'] },
      ];
      const answers: string[] = [];
      for (const extra of patterns) {
        const result = await core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, extra),
        );
        answers.push(result.ok ? 'ok' : result.error.kind);
      }
      expect(answers).toEqual(patterns.map(() => 'invalid_argument'));
      expect(queriedOperations()).toEqual([]);
    });
  });

  it('serves a search with no patterns or empty ones', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const listed = (await bridgeIndexPaths(session, WORKSPACE_ID)).get(
        fileRootId,
      );
      for (const extra of [{}, { include: [], exclude: [] }]) {
        const { paths } = await coreSearchPaths(
          session,
          WORKSPACE_ID,
          fileRootId,
          { ...extra, limit: WORKER_FILESYSTEM_SEARCH_MAX_LIMIT },
        );
        expect(paths).toEqual(listed);
      }
    });
  });

  // A root that is no longer a directory ends its continuation too.
  // A checkout removed and created again at the same path is another
  // directory: the paused walk's buffered names belong to the old one.
  it('refuses a continuation once its checkout is recreated at the same path', async () => {
    const moved = `${worktreePath}-moved`;
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const first = okResult(await core(session, SEARCH, params));
      expect(typeof first.nextCursor).toBe('string');
      renameSync(worktreePath, moved);
      writeFile(join(worktreePath, 'fresh.txt'), 'fresh\n');
      try {
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({
          ok: false,
          error: {
            code: 'worker.filesystem.search.notFound',
            retry: { kind: 'never' },
          },
        });
      } finally {
        rmSync(worktreePath, { recursive: true, force: true });
        renameSync(moved, worktreePath);
      }
    });
  });

  it('refuses a continuation once its checkout is replaced by a file', async () => {
    const moved = `${worktreePath}-moved`;
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const first = okResult(await core(session, SEARCH, params));
      expect(typeof first.nextCursor).toBe('string');
      renameSync(worktreePath, moved);
      writeFileSync(worktreePath, 'not a directory\n');
      try {
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({
          ok: false,
          error: { code: 'worker.filesystem.search.notFound' },
        });
      } finally {
        rmSync(worktreePath, { force: true });
        renameSync(moved, worktreePath);
      }
    });
  });

  // A directory read that fails waits for every entry it started classifying,
  // so the search keeps its in-flight place until none is pending.
  it('keeps a failed search in flight until its directory read has settled', async () => {
    const failing = join(worktreePath, 'failing');
    writeFile(join(failing, 'a.txt'), 'a\n');
    writeFile(join(failing, 'b.txt'), 'b\n');
    const listing = deferred();
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const [{ fileRootId: home }] = await coreRoots(
          session,
          APP_ADVISOR_PROJECT_ID,
        );
        const orchestrator = searchParams(APP_ADVISOR_PROJECT_ID, home);
        // One search holds a place in its Git ignore listing.
        const listed = deferred();
        mockListGate = { entered: listed.resolve, wait: listing.promise };
        const holding = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId),
        );
        // A failed expectation closes the session under it; that is no error.
        holding.catch(noop);
        await within(listed.promise);
        mockListGate = null;
        // The other fails on one entry while a sibling's lstat is pending.
        const reached = deferred();
        mockLstatFails = (path): boolean =>
          path.endsWith(`${sep}failing${sep}a.txt`);
        mockLstatGate = {
          matches: (path): boolean => path.endsWith(`${sep}failing${sep}b.txt`),
          entered: reached.resolve,
          wait: held.promise,
        };
        const failed = core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, { query: 'failing/' }),
        );
        failed.catch(noop);
        await within(reached.promise);
        expect(await core(session, SEARCH, orchestrator)).toMatchObject({
          ok: false,
          error: { kind: 'resource_exhausted' },
        });
        held.resolve();
        expect((await within(failed)).ok).toBe(false);
        okResult(await core(session, SEARCH, orchestrator));
        mockLstatFails = null;
        listing.resolve();
        okResult(await within(holding));
      });
    } finally {
      mockListGate = null;
      mockLstatFails = null;
      mockLstatGate = null;
      listing.resolve();
      held.resolve();
      rmSync(failing, { recursive: true, force: true });
    }
  });
  // A walk never enters a symlinked directory, even one swapped in while it
  // was paused for a link to somewhere inside the root, such as `.git`.
  it('lists nothing through a directory swapped for a symlink inside the root', async () => {
    const swap = join(worktreePath, 'swap');
    writeFile(join(swap, 'd1', 'one.txt'), '1\n');
    writeFile(join(swap, 'd2', 'two.txt'), '2\n');
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const params = searchParams(WORKSPACE_ID, fileRootId, {
          query: 'swap/',
          limit: 1,
        });
        const first = okResult(await core(session, SEARCH, params));
        expect(records(first.matches).map((match) => match.path)).toEqual([
          'swap/d1/one.txt',
        ]);
        rmSync(join(swap, 'd2'), { recursive: true, force: true });
        symlinkSync(join(worktreePath, '.git'), join(swap, 'd2'));
        const paths: unknown[] = [];
        let cursor = first.nextCursor;
        while (typeof cursor === 'string') {
          const page = okResult(
            await core(session, SEARCH, { ...params, cursor }),
          );
          paths.push(...records(page.matches).map((match) => match.path));
          cursor = page.nextCursor;
        }
        expect(
          paths.filter(
            (path) => typeof path === 'string' && path.startsWith('swap/d2/'),
          ),
        ).toEqual([]);
      });
    } finally {
      rmSync(swap, { recursive: true, force: true });
    }
  });

  // A link anywhere above a queued directory counts too: the walk checks the
  // directory's real path against the path it was queued under.
  it('lists nothing through a directory whose ancestor was swapped for a symlink', async () => {
    const swap = join(worktreePath, 'swap');
    writeFile(join(swap, 'x', 'refs', 'aaa', 'one.txt'), '1\n');
    writeFile(join(swap, 'x', 'refs', 'heads', 'two.txt'), '2\n');
    try {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
        const params = searchParams(WORKSPACE_ID, fileRootId, {
          query: 'swap/',
          limit: 1,
        });
        const first = okResult(await core(session, SEARCH, params));
        expect(records(first.matches).map((match) => match.path)).toEqual([
          'swap/x/refs/aaa/one.txt',
        ]);
        // `swap/x/refs/heads` is still queued; its ancestor becomes `.git`.
        rmSync(join(swap, 'x'), { recursive: true, force: true });
        symlinkSync(join(worktreePath, '.git'), join(swap, 'x'));
        const paths: unknown[] = [];
        let cursor = first.nextCursor;
        while (typeof cursor === 'string') {
          const page = okResult(
            await core(session, SEARCH, { ...params, cursor }),
          );
          paths.push(...records(page.matches).map((match) => match.path));
          cursor = page.nextCursor;
        }
        expect(
          paths.filter(
            (path) => typeof path === 'string' && path.startsWith('swap/x/'),
          ),
        ).toEqual([]);
      });
    } finally {
      rmSync(swap, { recursive: true, force: true });
    }
  });

  // A paired controller makes room in a full walk pool only among its own
  // walks: it is refused rather than costing another caller its cursor, and
  // a refused continuation, whose cursor is already spent, is told to start
  // again rather than to retry.
  it("never evicts another caller's walk when the walk pool is full", async () => {
    const { createDesktopRuntime } =
      await import('../../canopy-runtime/desktop-runtime');
    const small = createDesktopRuntime({
      shutdownTimeoutMs: 25,
      fileSearchMaxOpenWalks: 2,
    });
    const caller = deriveDesktopIpcCaller(RENDERER_EVENT, CALLER_OPTIONS);
    const held = deferred();
    try {
      await withController(
        'browser',
        COMPATIBLE,
        async (session) => {
          const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
          const [{ fileRootId: home }] = await coreRoots(
            session,
            APP_ADVISOR_PROJECT_ID,
          );
          const rendererParams: WorkerFilesystemSearchParams = {
            scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
            fileRootId: String(fileRootId),
            query: '',
            mode: 'name',
            purpose: 'file-explorer',
            limit: 1,
          };
          const rendererCursor = async (): Promise<string> => {
            const page = await small.query(SEARCH, rendererParams, {
              caller,
            });
            if (page.nextCursor === null) throw new Error('no cursor');
            return page.nextCursor;
          };
          const workspace = searchParams(WORKSPACE_ID, fileRootId, {
            limit: 1,
          });
          // The renderer fills the pool: a new browser walk is refused.
          const filled = [await rendererCursor(), await rendererCursor()];
          expect(await core(session, SEARCH, workspace)).toMatchObject({
            ok: false,
            error: {
              kind: 'resource_exhausted',
              retry: { kind: 'same_request' },
            },
          });
          // Both renderer walks resume to their end, which empties the pool.
          for (let cursor of filled) {
            for (;;) {
              const page = await small.query(
                SEARCH,
                { ...rendererParams, cursor },
                { caller },
              );
              if (page.nextCursor === null) break;
              cursor = page.nextCursor;
            }
          }
          // A browser walk and a renderer walk fill it again. The browser's
          // continuation is held in its root check while the renderer takes
          // the place it freed, so it can't keep its next cursor.
          const orchestrator = searchParams(APP_ADVISOR_PROJECT_ID, home, {
            limit: 1,
          });
          const { nextCursor: own } = okResult(
            await core(session, SEARCH, orchestrator),
          );
          await rendererCursor();
          const reached = deferred();
          mockGuardGate = {
            project: APP_ADVISOR_PROJECT_ID,
            entered: reached.resolve,
            wait: held.promise,
          };
          const continued = core(session, SEARCH, {
            ...orchestrator,
            cursor: own,
          });
          continued.catch(noop);
          await within(reached.promise);
          await rendererCursor();
          held.resolve();
          expect(await within(continued)).toMatchObject({
            ok: false,
            error: { kind: 'resource_exhausted', retry: { kind: 'never' } },
          });
        },
        createRemoteCoreAccess(() => small),
      );
    } finally {
      mockGuardGate = null;
      held.resolve();
      await small.shutdown();
    }
  });

  // Walks belong to the controller, so they stay while any of its sessions
  // is live, and go when the last one closes.
  it("keeps a controller's walks while another of its sessions is live", async () => {
    const hub = new InMemoryRelayHub();
    const controllerDevice = createTestDevice(hub, 'Controller');
    const hostDevice = createTestDevice(hub, 'Host');
    const access = createRemoteCoreAccess(() => dispatcher);
    try {
      const older = await openSession(
        controllerDevice,
        hostDevice,
        'browser',
        COMPATIBLE,
        access,
      );
      const newer = await openSession(
        controllerDevice,
        hostDevice,
        'browser',
        COMPATIBLE,
        access,
      );
      try {
        const [{ fileRootId }] = await coreRoots(newer, WORKSPACE_ID);
        const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
        const { nextCursor } = okResult(await core(newer, SEARCH, params));
        const closed = deferred();
        older.host.onClosed(closed.resolve);
        older.close();
        await within(closed.promise);
        okResult(await core(newer, SEARCH, { ...params, cursor: nextCursor }));
      } finally {
        older.close();
        newer.close();
      }
    } finally {
      bridgeController = null;
      for (const device of [controllerDevice, hostDevice]) {
        device.manager.dispose();
        device.endpoint.stop();
      }
    }
  });

  // Releasing walks at close finds no runtime once the app is quitting; the
  // rest of the session's close still runs.
  it('finishes closing a session once the desktop runtime is gone', async () => {
    const gone = createRemoteCoreAccess(
      () => {
        throw new Error('The desktop runtime is not running.');
      },
      () => null,
    );
    await withController(
      'browser',
      COMPATIBLE,
      async (session) => {
        const closed = deferred();
        session.host.onClosed(closed.resolve);
        session.host.close('closed');
        await within(closed.promise);
      },
      gone,
    );
  });

  // A root whose parent became a file is gone too: notFound, not internal.
  it('refuses a continuation once a parent of its checkout is replaced by a file', async () => {
    const parent = join(worktreePath, '..');
    const moved = `${parent}-moved`;
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      const params = searchParams(WORKSPACE_ID, fileRootId, { limit: 1 });
      const first = okResult(await core(session, SEARCH, params));
      expect(typeof first.nextCursor).toBe('string');
      renameSync(parent, moved);
      writeFileSync(parent, 'not a directory\n');
      try {
        expect(
          await core(session, SEARCH, { ...params, cursor: first.nextCursor }),
        ).toMatchObject({
          ok: false,
          error: { code: 'worker.filesystem.search.notFound' },
        });
      } finally {
        rmSync(parent, { force: true });
        renameSync(moved, parent);
      }
    });
  });

  // A session that closes for good drops the walks its controller paused,
  // without waiting for some later cursor to prune them.
  it("drops a controller's paused walks when its session closes", async () => {
    let cursor: unknown;
    let fileRootId: unknown;
    await withBrowser(async (session) => {
      [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      cursor = okResult(
        await core(
          session,
          SEARCH,
          searchParams(WORKSPACE_ID, fileRootId, { limit: 1 }),
        ),
      ).nextCursor;
      expect(typeof cursor).toBe('string');
      const closed = deferred();
      session.host.onClosed(closed.resolve);
      session.host.close('closed');
      await within(closed.promise);
    });
    // The walk is gone, not merely someone else's.
    await expect(
      rendererSearch({
        scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
        fileRootId: String(fileRootId),
        query: '',
        mode: 'name',
        purpose: 'file-explorer',
        limit: 1,
        cursor: String(cursor),
      }),
    ).rejects.toMatchObject({
      payload: { code: 'worker.filesystem.search.cursorExpired' },
    });
  });
});

describe('Link resolution over a browser controller core.call (CAN-8398)', () => {
  const LINK = 'worker.filesystem.link.resolve';
  // Paths spelled outside every root carry this token, so a probe of any of
  // them shows in the recorded filesystem calls.
  const PROBE = 'golden-probe';
  let into: string;
  let attachments: string;

  const linkParams = (projectId: string, href: string): Json => ({
    scope: scopeOf(projectId),
    mode: 'transcript',
    href,
  });
  const resolveLink = (
    session: ControllerSession,
    href: string,
    projectId = WORKSPACE_ID,
  ): ReturnType<typeof core> =>
    core(session, LINK, linkParams(projectId, href));
  /** The bridge's transcript answer, as the canonical link the web keeps. */
  const bridgeLink = async (
    session: ControllerSession,
    href: string,
  ): Promise<Json | null> => {
    const reply = await remoteInvoke(
      session,
      IPC_CHANNELS.fileReferenceResolve,
      {
        projectId: WORKSPACE_ID,
        worktreeId: WORKTREE_ID,
        baseFilePath: '',
        href,
        mode: 'transcript',
      },
    );
    return isRecord(reply) && isRecord(reply.canonical)
      ? reply.canonical
      : null;
  };
  const probed = (): string[] => [
    ...mockProbedPaths,
    ...mockLstatPaths,
    ...mockReaddirPaths,
  ];
  const clearProbes = (): void => {
    mockProbedPaths.length = 0;
    mockLstatPaths.length = 0;
    mockReaddirPaths.length = 0;
  };

  beforeAll(async () => {
    const { registerFilePreviewHandlers } =
      await import('../../ipc/file-preview');
    registerFilePreviewHandlers(dispatcher, (event) =>
      deriveDesktopIpcCaller(event, CALLER_OPTIONS),
    );
    const { getWorktreeAttachmentsDir } = await import('../../lib/paths');
    attachments = getWorktreeAttachmentsDir(WORKSPACE_ID, WORKTREE_ID);
    symlinkSync(
      join(worktreePath, 'README.md'),
      join(worktreePath, 'alias.md'),
    );
    symlinkSync(
      join(worktreePath, '..', 'outside.txt'),
      join(worktreePath, 'link-out'),
    );
    symlinkSync(
      join(worktreePath, '..', 'missing.txt'),
      join(worktreePath, 'link-missing'),
    );
    symlinkSync(join(worktreePath, 'nope.txt'), join(worktreePath, 'dangling'));
    symlinkSync('loop', join(worktreePath, 'loop'));
    // Spelled outside every root, resolving into the checkout.
    into = join(root, `${PROBE}-into`);
    symlinkSync(worktreePath, into);
  });

  afterAll(() => {
    for (const name of [
      'alias.md',
      'link-out',
      'link-missing',
      'dangling',
      'loop',
    ])
      rmSync(join(worktreePath, name), { force: true });
    rmSync(into, { force: true });
  });

  afterEach(() => {
    rmSync(attachments, { recursive: true, force: true });
  });

  it.each([
    ['a workspace', WORKSPACE_ID, 'src/a.ts', 'a.ts'],
    [
      'the Orchestrator project',
      APP_ADVISOR_PROJECT_ID,
      'notes.md',
      'notes.md',
    ],
  ])(
    'resolves a transcript link to a root and a relative path, with no host path, for %s',
    async (_label, projectId, href, name) => {
      await withBrowser(async (session) => {
        const [{ fileRootId }] = await coreRoots(session, projectId);
        const result = okResult(await resolveLink(session, href, projectId));
        expect(result).toEqual({
          fileRootId,
          relativePath: href,
          name,
          kind: 'file',
        });
        expect(JSON.stringify(result)).not.toContain(root);
      });
    },
  );

  // Every call reads the roots again, so the Bot entry guard decides each.
  it('refuses a link the Bot entry guard refuses, after resolving one', async () => {
    await withBrowser(async (session) => {
      okResult(await resolveLink(session, 'notes.md', APP_ADVISOR_PROJECT_ID));
      mockRefusedBotProject = APP_ADVISOR_PROJECT_ID;
      try {
        expect(
          await resolveLink(session, 'notes.md', APP_ADVISOR_PROJECT_ID),
        ).toMatchObject({ ok: false });
      } finally {
        mockRefusedBotProject = null;
      }
    });
  });

  it('refuses a link once its root is removed', async () => {
    writeFile(join(attachments, 'one.txt'), '1\n');
    await withBrowser(async (session) => {
      okResult(await resolveLink(session, 'one.txt'));
      rmSync(attachments, { recursive: true, force: true });
      expect(await resolveLink(session, 'one.txt')).toMatchObject({
        ok: false,
        error: { code: 'worker.filesystem.link.notFound' },
      });
    });
  });

  it.each([
    ['a `..` link', '../outside.txt', 'outsideRoots'],
    ['a directory', 'src', 'unsupported'],
    ['a missing file', 'missing.md', 'notFound'],
    ['a dangling symlink', 'dangling', 'symlinkEscape'],
    ['a symlink loop', 'loop', 'symlinkEscape'],
  ])('refuses %s', async (_label, href, reason) => {
    await withBrowser(async (session) => {
      expect(await resolveLink(session, href)).toMatchObject({
        ok: false,
        error: {
          code: `worker.filesystem.link.${reason}`,
          retry: { kind: 'never' },
        },
      });
    });
  });

  // Present and missing targets past a link that leaves the root fail alike,
  // and the outside target is never read.
  it('refuses a symlink out of the root the same way whether its target exists', async () => {
    await withBrowser(async (session) => {
      clearProbes();
      const present = await resolveLink(session, 'link-out');
      const missing = await resolveLink(session, 'link-missing');
      expect(present).toMatchObject({
        ok: false,
        error: { code: 'worker.filesystem.link.symlinkEscape' },
      });
      expect(missing).toEqual(present);
      expect(
        probed().filter(
          (path) =>
            path.endsWith('outside.txt') || path.endsWith('missing.txt'),
        ),
      ).toEqual([]);
    });
  });

  it('refuses a relative link two roots hold as ambiguous', async () => {
    writeFile(join(attachments, 'README.md'), '# copy\n');
    await withBrowser(async (session) => {
      expect(await resolveLink(session, 'README.md')).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'worker.filesystem.link.ambiguous',
        },
      });
    });
  });

  it('answers a supplied catalog revision with revisionConflict, before dispatch', async () => {
    await withBrowser(async (session) => {
      querySpy.mockClear();
      expect(
        await core(session, LINK, {
          ...linkParams(WORKSPACE_ID, 'README.md'),
          catalogRevision: 'stale-revision',
        }),
      ).toMatchObject({
        ok: false,
        error: {
          kind: 'conflict',
          code: 'worker.filesystem.link.revisionConflict',
          retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
        },
      });
      expect(queriedOperations()).toEqual([]);
    });
  });

  it('refuses the shared-container viewer, which reads through its own reader', async () => {
    await withBrowser(async (session) => {
      expect(
        await resolveLink(
          session,
          'README.md',
          SHARED_CONTAINER_VIEWER_PROJECT_ID,
        ),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    });
  });

  // Resolution keeps nothing, so a call past its deadline can simply be sent
  // again, and it starts no filesystem call once nobody can receive it.
  it('answers a link held past its deadline with deadline_exceeded, and starts no resolution after it', async () => {
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const reached = deferred();
        mockGuardGate = {
          project: APP_ADVISOR_PROJECT_ID,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockLinkHandlers.length = 0;
        const timedOut = core(
          session,
          LINK,
          linkParams(APP_ADVISOR_PROJECT_ID, 'golden-late.md'),
          1_000,
        );
        await within(reached.promise);
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded', retry: { kind: 'same_request' } },
        });
        clearProbes();
        held.resolve();
        await within(Promise.all(mockLinkHandlers));
        expect(probed().filter((path) => path.includes('golden-late'))).toEqual(
          [],
        );
      });
    } finally {
      mockGuardGate = null;
      held.resolve();
    }
  });

  // The resolver's own root lookup can outlast the call too.
  it('starts no target probe once the call ends during the root lookup', async () => {
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const reached = deferred();
        // The workspace roots read resolves no path; the resolver's own
        // lookup of the checkout root is the first realpath of it.
        mockRealpathGate = {
          matches: (path): boolean => path === worktreePath,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockLinkHandlers.length = 0;
        const timedOut = core(
          session,
          LINK,
          linkParams(WORKSPACE_ID, 'golden-late-root.md'),
          1_000,
        );
        await within(reached.promise);
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded' },
        });
        clearProbes();
        held.resolve();
        await within(Promise.all(mockLinkHandlers));
        expect(
          probed().filter((path) => path.includes('golden-late-root')),
        ).toEqual([]);
      });
    } finally {
      mockRealpathGate = null;
      held.resolve();
    }
  });

  // A late call stops between its own target probes too.
  it('probes no ancestor of a missing target once the call ends during its lookup', async () => {
    const held = deferred();
    try {
      await withBrowser(async (session) => {
        const reached = deferred();
        const target = join(worktreePath, 'golden-late-target.md');
        mockRealpathGate = {
          matches: (path): boolean => path === target,
          entered: reached.resolve,
          wait: held.promise,
        };
        mockLinkHandlers.length = 0;
        const timedOut = core(
          session,
          LINK,
          linkParams(WORKSPACE_ID, 'golden-late-target.md'),
          1_000,
        );
        await within(reached.promise);
        // The call ends as a deadline, never as a missing target.
        expect(await within(timedOut)).toMatchObject({
          ok: false,
          error: { kind: 'deadline_exceeded' },
        });
        clearProbes();
        held.resolve();
        await within(Promise.all(mockLinkHandlers));
        // The held lookup fails (the file is missing); nothing follows it:
        // not the target, nor any ancestor its search would resolve.
        expect(probed().filter((path) => target.startsWith(path))).toEqual([]);
      });
    } finally {
      mockRealpathGate = null;
      held.resolve();
    }
  });

  // Browsers send transcript links only; a markdown base is never theirs.
  it('refuses markdown mode and a base, before dispatch', async () => {
    await withBrowser(async (session) => {
      const [{ fileRootId }] = await coreRoots(session, WORKSPACE_ID);
      querySpy.mockClear();
      for (const params of [
        { ...linkParams(WORKSPACE_ID, 'README.md'), mode: 'markdown' },
        {
          ...linkParams(WORKSPACE_ID, 'a.ts'),
          mode: 'markdown',
          base: { fileRootId, relativePath: 'src/b.ts' },
        },
        {
          ...linkParams(WORKSPACE_ID, 'a.ts'),
          base: { fileRootId, relativePath: 'src/b.ts' },
        },
      ])
        expect(await core(session, LINK, params)).toMatchObject({
          ok: false,
          error: { kind: 'invalid_argument' },
        });
      expect(queriedOperations()).toEqual([]);
    });
  });

  // A browser's link text never makes this computer touch a path spelled
  // outside its roots: not a network mount, not one that leads back in.
  it('answers an absolute link spelled outside the roots with outsideRoots and no filesystem call on it', async () => {
    await withBrowser(async (session) => {
      for (const href of [
        // Refused either way: only the recorded calls tell the gate apart.
        pathToFileURL(join(root, `${PROBE}-elsewhere.md`)).href,
        join(into, 'README.md'),
        `${worktreePath}/../${PROBE}.txt`,
        `${worktreePath}/src/../../${PROBE}-into/README.md`,
        // A file: URL's `..` counts, though URL parsing would remove it.
        `file://${worktreePath}/src/../${PROBE}-fu1.md`,
        `file://${worktreePath}/src/%2e%2E/${PROBE}-fu2.md`,
        // A slashless file: URL climbs before its first slash.
        `file:..${worktreePath}/${PROBE}-fu3.md`,
        `file:%2e%2e${worktreePath}/${PROBE}-fu4.md`,
        `C:\\${PROBE}\\x.md`,
      ]) {
        clearProbes();
        expect(await resolveLink(session, href)).toMatchObject({
          ok: false,
          error: {
            code: 'worker.filesystem.link.outsideRoots',
            retry: { kind: 'never' },
          },
        });
        expect(probed().filter((path) => path.includes(PROBE))).toEqual([]);
        // The bridge's transcript route for a paired controller, likewise.
        clearProbes();
        expect(await bridgeLink(session, href)).toBeNull();
        expect(probed().filter((path) => path.includes(PROBE))).toEqual([]);
      }
    });
  });

  // The bridge still takes a browser's markdown links (its default mode),
  // with any host base: they meet the same gate.
  it("answers a browser's markdown link spelled outside the roots on the bridge with null and no filesystem call on it", async () => {
    await withBrowser(async (session) => {
      for (const [baseFilePath, href] of [
        // An absolute link, with a host base no root spells.
        [
          join(root, `${PROBE}-base`, 'doc.md'),
          join(root, `${PROBE}-elsewhere.md`),
        ],
        // A relative link climbing out of a base inside the checkout.
        [join(worktreePath, 'src', 'a.ts'), `../../${PROBE}-up.md`],
        // A relative link against a host base no root spells.
        [join(root, `${PROBE}-base`, 'doc.md'), 'README.md'],
        // An outside spelling that leads back into the checkout.
        [join(worktreePath, 'README.md'), join(into, 'README.md')],
        // Encoded slashes, which URL resolution leaves in one segment.
        [join(worktreePath, 'src', 'a.ts'), `..%2F..%2F..%2F${PROBE}-enc.md`],
        [
          join(worktreePath, 'src', 'a.ts'),
          `%2e%2e%2F%2e%2e%2F%2e%2e%2F${PROBE}-dot.md`,
        ],
      ]) {
        clearProbes();
        expect(
          await remoteInvoke(session, IPC_CHANNELS.fileReferenceResolve, {
            projectId: WORKSPACE_ID,
            worktreeId: WORKTREE_ID,
            baseFilePath,
            href,
          }),
        ).toBeNull();
        expect(probed().filter((path) => path.includes(PROBE))).toEqual([]);
      }
      // A markdown link spelled inside a root still resolves.
      expect(
        await remoteInvoke(session, IPC_CHANNELS.fileReferenceResolve, {
          projectId: WORKSPACE_ID,
          worktreeId: WORKTREE_ID,
          baseFilePath: join(worktreePath, 'src', 'a.ts'),
          href: 'b.ts',
        }),
      ).toMatchObject({ filename: 'b.ts', kind: 'file' });
    });
  });

  it('answers each link as the bridge channel does', async () => {
    await withBrowser(async (session) => {
      for (const href of [
        'README.md',
        'src/a.ts',
        'alias.md',
        join(worktreePath, 'src', 'a.ts'),
        pathToFileURL(join(worktreePath, 'src', 'b.ts')).href,
        '../outside.txt',
        join(root, 'elsewhere.md'),
        'missing.md',
        'link-out',
        join(into, 'README.md'),
      ]) {
        const result = await resolveLink(session, href);
        expect(result.ok ? result.result : null).toEqual(
          await bridgeLink(session, href),
        );
      }
    });
  });

  // The desktop's own renderer still resolves an outside spelling that leads
  // back into a root; a paired controller does not.
  it('differs from the desktop renderer only for a path spelled outside the roots', async () => {
    const href = join(into, 'README.md');
    const renderer = await dispatcher.query(
      LINK,
      {
        scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
        mode: 'transcript',
        href,
      },
      { caller: deriveDesktopIpcCaller(RENDERER_EVENT, CALLER_OPTIONS) },
    );
    expect(renderer).toMatchObject({ relativePath: 'README.md', kind: 'file' });
    await withBrowser(async (session) => {
      expect(await resolveLink(session, href)).toMatchObject({
        ok: false,
        error: { code: 'worker.filesystem.link.outsideRoots' },
      });
      expect(await bridgeLink(session, href)).toBeNull();
    });
  });
});
