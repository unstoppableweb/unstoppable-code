// CAN-8398 1a golden: a browser controller reads the file tree over its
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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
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
import type * as GitModule from '../../lib/git';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { createRemoteCoreAccess } from '../host/remote-core-access';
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
  };
});

const WORKSPACE_ID = 'remote-fs-golden';
const WORKTREE_ID = 'golden-wt';
const FIXED_TIME = '2026-11-01T12:00:00.000Z';
/** An unregistered custom Bot: the Bot entry guard refuses its folder. */
const UNKNOWN_BOT_ID = 'bot--01hzzzzzzzzzzzzzzzzzzzzzzz';
const BROWSER_OPERATIONS = {
  'worker.filesystem.roots.list': 1,
  'worker.filesystem.directory.list': 1,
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

// One paired controller of `kind` on a real host session; the bridge window
// replays each call through the real IPC handler as the bridge's sender.
async function withController(
  kind: DeviceKind,
  helloParams: Json,
  run: (session: ControllerSession) => Promise<void>,
): Promise<void> {
  const hub = new InMemoryRelayHub();
  const controllerDevice = createTestDevice(hub, 'Controller');
  const hostDevice = createTestDevice(hub, 'Host');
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
    core: createRemoteCoreAccess(() => dispatcher),
  });
  bridgeController = host.controllerDeviceId;
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('Unexpected host request')),
    onEvent: noop,
  });
  try {
    const hello = HelloResultSchema.parse(
      await controller.request(REMOTE_METHODS.hello, {
        version,
        ...helloParams,
      }),
    );
    await run({ controller, host, hello });
  } finally {
    bridgeController = null;
    controller.close('closed');
    host.close('closed');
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
  it('advertises the two reads and the session clock to a compatible browser only', async () => {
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
        [
          'worker.filesystem.link.resolve',
          { scope: scopeOf(WORKSPACE_ID), mode: 'markdown', href: 'README.md' },
        ],
        ['worker.filesystem.entry.move', { scope: scopeOf(WORKSPACE_ID) }],
        // Search comes with its own cursor and admission design (1c).
        [
          'worker.filesystem.search',
          {
            scope: scopeOf(WORKSPACE_ID),
            fileRootId,
            query: '',
            mode: 'name',
          },
        ],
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
