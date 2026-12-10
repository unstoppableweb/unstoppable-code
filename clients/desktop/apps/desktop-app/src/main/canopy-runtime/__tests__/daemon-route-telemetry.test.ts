const startDesktopOperation = jest.fn();
const succeedDesktopOperation = jest.fn();

jest.mock('@canopy/desktop-instrumentation/electron/main', () => ({
  startDesktopOperation: (...args: unknown[]): unknown =>
    startDesktopOperation(...args),
  succeedDesktopOperation: (...args: unknown[]): unknown =>
    succeedDesktopOperation(...args),
}));

const mockUnreachable = new Error('daemon unreachable');

jest.mock('../../code-graph/daemon-code-graph-route', () => ({
  noteDaemonCodeGraphFallback: (error: unknown): boolean =>
    error === mockUnreachable,
}));

import { DESKTOP_OPERATIONS } from '@canopy/desktop-instrumentation/operations';
import type * as CoreRuntimeTerminal from '@canopy/core-runtime/node/terminal';
import {
  onDaemonCodeGraphRoute,
  withDaemonCodeGraphRoute,
  type DaemonCodeGraphRouteOutcome,
} from '../../code-graph/daemon-code-graph-route-context';
import {
  DAEMON_ROUTE_REASONS,
  daemonRouteLabels,
  recordDaemonRoute,
  recordDaemonRouteDecision,
} from '../daemon-route-telemetry';
import type * as MemoryReadsAccessModule from '../electron-daemon-access';
import type * as MemoryReadsAdapterModule from '../core-memory-maintenance-adapter';
import type * as MemoryReadsClientModule from '@canopy/core-client';
import type * as MemoryReadsConnectionModule from '../electron-daemon-connection';
import type * as MemoryReadsDaemonModule from '../../../../../core-daemon/src/memory-maintenance-reads';
import type * as MemoryReadsFsModule from 'node:fs';
import type * as MemoryReadsHealthModule from '../electron-daemon-health';
import type * as MemoryReadsIdentityModule from '../desktop-runtime-identity';
import type * as MemoryReadsIpcCallerModule from '../desktop-ipc-caller';
import type * as MemoryReadsPathModule from 'node:path';
import type * as MemoryReadsPlatformModule from '@canopy/core-platform';
import type * as MemoryReadsProtocolModule from '@canopy/protocol/canopy-core';
import type * as MemoryReadsRouteModule from '../../lib/daemon-memory-maintenance-read-route';
import type * as MemoryReadsRuntimeModule from '@canopy/core-runtime';
import type * as MemoryReadsScopeModule from '../../memory/local/scope-resolver';
import type * as MemoryReadsSidebarModule from '../../lib/sidebar-items';

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function contexts(): unknown[] {
  return succeedDesktopOperation.mock.calls.map(
    ([, options]: [unknown, { context: unknown }]) => options.context,
  );
}

beforeEach(() => {
  startDesktopOperation.mockClear();
  succeedDesktopOperation.mockClear();
});

import type * as HookSourceDesktopEnvironmentPort from '../../agent-actions/desktop-environment-port';
import type * as HookSourceDaemonHookSourceRoute from '../../lib/daemon-hook-source-route';
import type * as HookSourceDesktopIpcCaller from '../desktop-ipc-caller';
import type * as HookSourceDesktopRuntimeIdentity from '../desktop-runtime-identity';
import type * as HookSourceElectronDaemonConnection from '../electron-daemon-connection';
import type * as HookSourceElectronDaemonHealth from '../electron-daemon-health';
import type * as HookSourceMainProcessLogging from '../../lib/main-process-logging';
import type * as HookSourceHookSourceDispatch from '../hook-source-dispatch';
import type * as HookSourceCoreClient from '@canopy/core-client';
import type * as HookSourceCorePlatform from '@canopy/core-platform';
import type * as HookSourceCoreRuntime from '@canopy/core-runtime';
import type * as HookSourceHookSources from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type * as HookSourceProtocol from '@canopy/protocol/canopy-core';

/**
 * Electron main reads a target's hook source layers on its daemon session on
 * macOS and Linux (CAN-9076). A host that isn't listed (Windows), a daemon
 * latched unreachable, a daemon host that can't be set up, an unreachable
 * daemon, a session that closes under the read, a read refused for a lapsed
 * lease, a read the daemon failed without a typed refusal and an answer with
 * an action main can't read back all read in process, and each such fallback
 * logs one line with its reason and code only. A refused target is the
 * answer and reads nothing in process. Only main's own windows are routed:
 * a remote device's bridge, an agent action, main's own readers and a missing
 * caller read in process (CAN-8983). The list is never routed.
 */
describe('daemon hook source get route (CAN-9076)', () => {
  type CoreInitiatedWorkSourceGetParams =
    HookSourceProtocol.CoreInitiatedWorkSourceGetParams;
  type CoreInitiatedWorkSourceGetResult =
    HookSourceProtocol.CoreInitiatedWorkSourceGetResult;
  type CanopyHandlerContext = HookSourceCoreRuntime.CanopyHandlerContext;
  type CoreInitiatedWorkSourceHandlers =
    HookSourceHookSources.CoreInitiatedWorkSourceHandlers;
  type RouteModule = typeof HookSourceDaemonHookSourceRoute;

  // Not mocked, and read while the cases are collected.
  // They load in their own registry, so the file's other suites find none of
  // these modules, or what they import, already cached.
  let agentActionCaller!: typeof HookSourceDesktopEnvironmentPort.agentActionCaller;
  let remoteBridgeCaller!: typeof HookSourceDesktopIpcCaller.remoteBridgeCaller;
  let LOCAL_DESKTOP_AUTHORITY_ID!: typeof HookSourceDesktopRuntimeIdentity.LOCAL_DESKTOP_AUTHORITY_ID;
  let HOOK_SOURCE_HOST_CALLER!: typeof HookSourceHookSourceDispatch.HOOK_SOURCE_HOST_CALLER;
  jest.isolateModules(() => {
    ({ agentActionCaller } = jest.requireActual<
      typeof HookSourceDesktopEnvironmentPort
    >('../../agent-actions/desktop-environment-port'));
    ({ remoteBridgeCaller } = jest.requireActual<
      typeof HookSourceDesktopIpcCaller
    >('../desktop-ipc-caller'));
    ({ LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
      typeof HookSourceDesktopRuntimeIdentity
    >('../desktop-runtime-identity'));
    ({ HOOK_SOURCE_HOST_CALLER } = jest.requireActual<
      typeof HookSourceHookSourceDispatch
    >('../hook-source-dispatch'));
  });

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  const mockLogWarn = jest.fn();
  let mockPlatform = 'darwin';

  // The route and the classes it checks come from one registry with these
  // doubles, so nothing outside this describe sees them.
  let CanopyClientError: typeof HookSourceCoreClient.CanopyClientError;
  let markUnreachable: typeof HookSourceElectronDaemonConnection.markUnreachable;
  let DAEMON_HOOK_SOURCE_READ_PLATFORMS: RouteModule['DAEMON_HOOK_SOURCE_READ_PLATFORMS'];
  let getHookSourceInDaemon: RouteModule['getHookSourceInDaemon'];
  let withDaemonHookSourceRead: RouteModule['withDaemonHookSourceRead'];
  // A cast-free double of the full daemon connection service isn't written,
  // so daemon access is doubled with jest.doMock for this registry only.
  const MOCKED = ['../electron-daemon-access'] as const;
  let health: typeof HookSourceElectronDaemonHealth;
  let logging: typeof HookSourceMainProcessLogging;
  let platform: typeof HookSourceCorePlatform;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    await jest.isolateModulesAsync(async () => {
      health = await import('../electron-daemon-health');
      logging = await import('../../lib/main-process-logging');
      platform = await import('@canopy/core-platform');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({
        DAEMON_HOOK_SOURCE_READ_PLATFORMS,
        getHookSourceInDaemon,
        withDaemonHookSourceRead,
      } = await import('../../lib/daemon-hook-source-route'));
    });
  });

  beforeEach(() => {
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => mockLatched,
        noteFallback: (...args: unknown[]): void => {
          mockNoteFallback(...args);
        },
      } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(
          () =>
            mockPlatform as ReturnType<
              typeof platform.hostPlatformOperatingSystem
            >,
        ),
      jest
        .spyOn(logging, 'logMainProcessWarn')
        .mockImplementation((...args: unknown[]): void => {
          mockLogWarn(...args);
        }),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  const PARAMS: CoreInitiatedWorkSourceGetParams = {
    sourceKind: 'hook',
    target: { kind: 'workspace-root', workspaceId: 'golden-ws' },
    triggerName: 'onWorktreeCreated',
  };

  function answer(command: string): CoreInitiatedWorkSourceGetResult {
    return {
      sourceKind: 'hook',
      triggerName: 'onWorktreeCreated',
      effectiveActions: [{ type: 'command', command }],
      layers: [
        { sourceKey: 'local-override', status: 'absent', actions: null },
        {
          sourceKey: 'workspace-hook',
          status: 'active',
          actions: [{ type: 'command', command }],
        },
      ],
    };
  }
  const IN_PROCESS = answer('echo in-process');
  const ON_DAEMON = answer('echo daemon');

  const mockReadInProcess = jest.fn<
    Promise<CoreInitiatedWorkSourceGetResult>,
    []
  >();
  const read = (): Promise<CoreInitiatedWorkSourceGetResult> =>
    getHookSourceInDaemon(PARAMS, () => mockReadInProcess());

  /** A daemon session double; `query` answers with `answer`. */
  function session(
    answerWith: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): { client: unknown; query: jest.Mock } {
    const query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
      answerWith(),
    );
    return { client: { query, signal }, query };
  }

  function refusedWith(kind: string, code?: string): () => Promise<never> {
    return () =>
      Promise.reject(
        new CanopyClientError({
          kind,
          ...(code === undefined ? {} : { code }),
          message: `refused: ${kind}`,
          retry: { kind: 'never' },
        } as ConstructorParameters<typeof CanopyClientError>[0]),
      );
  }

  const FALLBACK_LOG = '[hook-source-reads] read in process';

  /** The one fallback log line: its reason and code, never a message. */
  function expectFallbackLog(fields: Record<string, string>): void {
    expect(mockLogWarn.mock.calls).toEqual([[FALLBACK_LOG, fields]]);
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockNoteFallback.mockReset();
    mockLogWarn.mockReset();
    mockReadInProcess.mockReset().mockResolvedValue(IN_PROCESS);
    mockLatched = false;
    mockPlatform = 'darwin';
  });

  it('selects macOS and Linux, and keeps Windows in process', () => {
    expect(DAEMON_HOOK_SOURCE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: false,
    });
  });

  it.each(['darwin', 'linux'])(
    'reads on the daemon session on %s, with only the hook source read grant',
    async (platform) => {
      mockPlatform = platform;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(read()).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.initiatedWork.source.get',
        PARAMS,
      );
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:hook-source-reads',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.initiatedWork.read'],
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();
    },
  );

  it('reads in process on Windows, where the route is not selected, without asking the daemon', async () => {
    mockPlatform = 'win32';
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads in process while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'connection_lost',
    );
    expectFallbackLog({ reason: 'connection_lost' });
  });

  it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'host_unavailable',
    );
    expectFallbackLog({ reason: 'host_unavailable' });
  });

  it('reads in process when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'connection_lost',
    );
    expectFallbackLog({ reason: 'connection_lost' });
  });

  it.each<[string, string, string | undefined, string, string]>([
    ['a lapsed lease', 'not_found', undefined, 'lease_lapsed', 'not_found'],
    [
      'a failure with no typed refusal',
      'internal',
      undefined,
      'untyped_failure',
      'internal',
    ],
    [
      'a coded failure with no typed refusal',
      'internal',
      'core.runtime.internal',
      'untyped_failure',
      'core.runtime.internal',
    ],
  ])(
    'reads in process when the daemon refuses the read for %s, and logs it',
    async (_label, kind, code, reason, logged) => {
      const daemon = session(refusedWith(kind, code));
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(read()).resolves.toEqual(IN_PROCESS);
      expect(daemon.query).toHaveBeenCalledTimes(1);
      expect(mockReadInProcess).toHaveBeenCalledTimes(1);
      expect(mockNoteFallback).not.toHaveBeenCalled();
      expectFallbackLog({ reason, code: logged });
      expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain('refused:');
    },
  );

  it('answers a refused target and reads nothing in process', async () => {
    const daemon = session(
      refusedWith(
        'invalid_argument',
        'core.initiatedWork.source.invalidTarget',
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(read()).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.initiatedWork.source.invalidTarget',
      },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it('reads in process when the daemon answers an action main cannot read back as stored, and logs it as a normalizer mismatch', async () => {
    const unreadable: CoreInitiatedWorkSourceGetResult = {
      ...ON_DAEMON,
      layers: [
        {
          sourceKey: 'workspace-hook',
          status: 'active',
          actions: [{ type: 'command' }],
        },
      ],
    };
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(unreadable)).client,
    });
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockReadInProcess).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls).toEqual([
      [
        '[hook-source-reads] daemon and main normalizers disagree; read in process',
        { reason: 'normalizer_mismatch' },
      ],
    ]);
  });

  const LOCAL_WINDOW = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.initiatedWork.read'],
  } as const;
  /** The renderer relay's caller for the main window, as the relay dispatches it. */
  const RELAY_MAIN = {
    ...LOCAL_WINDOW,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
  } as const;

  function routedHandlers(
    get: jest.Mock,
    list: jest.Mock = jest.fn(),
  ): CoreInitiatedWorkSourceHandlers {
    return withDaemonHookSourceRead({
      queries: {
        'core.initiatedWork.source.get': get,
        'core.initiatedWork.source.list': list,
      },
    });
  }

  it.each([
    [
      "a remote device's bridge",
      {
        caller: remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 7 },
          ['core.initiatedWork.read'],
        ),
      },
    ],
    [
      'an agent action',
      {
        caller: agentActionCaller(
          { scope: { chatId: 'chat-1' } } as Parameters<
            typeof agentActionCaller
          >[0],
          ['core.initiatedWork.read'],
        ),
      },
    ],
    ["main's own hook source readers", { caller: HOOK_SOURCE_HOST_CALLER }],
    [
      'the local principal on another authority',
      { caller: { ...LOCAL_WINDOW, authorityId: 'another-authority' } },
    ],
    [
      'a relay surface of no main window',
      {
        caller: { ...RELAY_MAIN, principalId: 'local-desktop-renderer:other' },
      },
    ],
    ['a context without a caller', {}],
  ])(
    'reads the layers of %s in process, never opening a daemon session',
    async (_label, context) => {
      const get = jest.fn(() => Promise.resolve(IN_PROCESS));
      const routed = routedHandlers(get);
      mockGet.mockResolvedValue({
        client: session(() => Promise.resolve(ON_DAEMON)).client,
      });
      const handlerContext = context as CanopyHandlerContext;

      await expect(
        routed.queries['core.initiatedWork.source.get'](PARAMS, handlerContext),
      ).resolves.toEqual(IN_PROCESS);
      expect(get).toHaveBeenCalledWith(PARAMS, handlerContext);
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a main window', LOCAL_WINDOW],
    ["the main window's relay", RELAY_MAIN],
    [
      "the App Advisor window's relay",
      { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
    ],
  ])('reads the layers of %s on the daemon', async (_label, caller) => {
    const get = jest.fn(() => Promise.resolve(IN_PROCESS));
    const routed = routedHandlers(get);
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });

    await expect(
      routed.queries['core.initiatedWork.source.get'](PARAMS, {
        caller,
      } as unknown as CanopyHandlerContext),
    ).resolves.toEqual(ON_DAEMON);
    expect(get).not.toHaveBeenCalled();
  });

  it("routes only a window's get: the list runs in process unchanged", () => {
    const get = jest.fn();
    const list = jest.fn();
    const routed = routedHandlers(get, list);
    expect(routed.queries['core.initiatedWork.source.list']).toBe(list);
    expect(routed.queries['core.initiatedWork.source.get']).not.toBe(get);
  });
});

describe('daemon route outcome telemetry (CAN-5093)', () => {
  it('declares only the family, host and reason keys', () => {
    expect(DESKTOP_OPERATIONS['canopy.daemon_route']).toEqual({
      kind: 'product',
      posthogEvent: 'daemon:route_select',
      contextKeys: ['route_family', 'route_host', 'route_reason'],
    });
  });

  it('sends a served route as the daemon and every other reason as in process', async () => {
    recordDaemonRoute('scripts', 'served');
    recordDaemonRoute('workflows', 'model_alias');
    recordDaemonRoute('terminals', 'capacity');
    recordDaemonRoute('code_graph', 'unreachable');
    // Never on the caller's own task.
    expect(succeedDesktopOperation).not.toHaveBeenCalled();
    await settle();
    expect(contexts()).toEqual([
      { route_family: 'scripts', route_host: 'daemon', route_reason: 'served' },
      {
        route_family: 'workflows',
        route_host: 'in_process',
        route_reason: 'model_alias',
      },
      {
        route_family: 'terminals',
        route_host: 'in_process',
        route_reason: 'capacity',
      },
      {
        route_family: 'code_graph',
        route_host: 'in_process',
        route_reason: 'unreachable',
      },
    ]);
    for (const [name] of succeedDesktopOperation.mock.calls)
      expect(name).toBe('canopy.daemon_route');
  });

  it('maps any value outside the fixed lists to the fixed code other', async () => {
    // Untyped input, as a caller outside the typed lists could send.
    const record = (family: string, reason: string): void => {
      Reflect.apply(recordDaemonRoute, undefined, [family, reason]);
    };
    record('scripts', 'capacity');
    record('terminals', '/Users/someone/project');
    record('code_graph', 'served ');
    record('workflows', 'ws-1234/worktree-5678');
    record('/Users/someone', 'served');
    await settle();
    expect(contexts()).toEqual([
      {
        route_family: 'scripts',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'terminals',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'code_graph',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'workflows',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'other',
        route_host: 'in_process',
        route_reason: 'other',
      },
    ]);
  });

  /**
   * Electron main lists a memory scope's snapshots on its daemon session on
   * macOS and Linux (CAN-9056). Memory an account replica holds stays in
   * process, without asking the daemon. A host that isn't listed (Windows), a
   * daemon latched unreachable, a daemon host that can't be set up, an
   * unreachable daemon, a session that closes under the read and a read refused
   * for a lapsed lease or by a daemon that doesn't serve it all read in process;
   * any other refusal is the answer and reads nothing in process.
   */
  // The CAN-9056 cases load the route and everything it reaches in their own
  // module registry and spy on its collaborators there, restoring the spies
  // after each case, so no module mock leaks into the other rows of this file.
  describe('memory snapshot list on the daemon route (CAN-9056)', () => {
    type CanopyErrorPayload = MemoryReadsProtocolModule.CanopyErrorPayload;
    type CanopyHandlerContext = MemoryReadsRuntimeModule.CanopyHandlerContext;
    type CoreMemoryMaintenanceHost =
      MemoryReadsAdapterModule.CoreMemoryMaintenanceHost;
    type MemorySnapshotListResult =
      MemoryReadsProtocolModule.MemorySnapshotListResult;
    type MemoryTarget = MemoryReadsProtocolModule.MemoryTarget;

    // Plain values the case tables use while the file is collected.
    const { mkdirSync, rmSync, symlinkSync, writeFileSync } =
      jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
    const nodePath =
      jest.requireActual<typeof MemoryReadsPathModule>('node:path');
    const join = (...parts: string[]): string => nodePath.join(...parts);
    const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
      typeof MemoryReadsIdentityModule
    >('../desktop-runtime-identity');
    const { remoteBridgeCaller } = jest.requireActual<
      typeof MemoryReadsIpcCallerModule
    >('../desktop-ipc-caller');

    let access: typeof MemoryReadsAccessModule;
    let health: typeof MemoryReadsHealthModule;
    let platform: typeof MemoryReadsPlatformModule;
    let sidebar: typeof MemoryReadsSidebarModule;
    // main's project check imports the sidebar when it runs, from the file's
    // own registry, so that copy is spied on too.
    let sidebarAtCall: typeof MemoryReadsSidebarModule;
    let CanopyClientError: typeof MemoryReadsClientModule.CanopyClientError;
    let canopyPermissionDeniedError: typeof MemoryReadsRuntimeModule.canopyPermissionDeniedError;
    let MemorySnapshotListResultSchema: typeof MemoryReadsProtocolModule.MemorySnapshotListResultSchema;
    let createDaemonMemoryMaintenanceReadModule: typeof MemoryReadsDaemonModule.createDaemonMemoryMaintenanceReadModule;
    let DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS: typeof MemoryReadsRouteModule.DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS;
    let listMemorySnapshotsInDaemon: typeof MemoryReadsRouteModule.listMemorySnapshotsInDaemon;
    let resolveLocalMemoryScope: typeof MemoryReadsScopeModule.resolveLocalMemoryScope;
    let setLocalMemoryReplicaLocator: typeof MemoryReadsScopeModule.setLocalMemoryReplicaLocator;
    let createCoreMemoryMaintenanceAdapter: typeof MemoryReadsAdapterModule.createCoreMemoryMaintenanceAdapter;
    let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;

    beforeAll(async () => {
      sidebarAtCall = await import('../../lib/sidebar-items');
      await jest.isolateModulesAsync(async () => {
        access = await import('../electron-daemon-access');
        health = await import('../electron-daemon-health');
        platform = await import('@canopy/core-platform');
        sidebar = await import('../../lib/sidebar-items');
        ({ CanopyClientError } = await import('@canopy/core-client'));
        ({ canopyPermissionDeniedError } =
          await import('@canopy/core-runtime'));
        ({ MemorySnapshotListResultSchema } =
          await import('@canopy/protocol/canopy-core'));
        ({ createDaemonMemoryMaintenanceReadModule } =
          await import('../../../../../core-daemon/src/memory-maintenance-reads'));
        ({
          DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS,
          listMemorySnapshotsInDaemon,
        } = await import('../../lib/daemon-memory-maintenance-read-route'));
        ({ resolveLocalMemoryScope, setLocalMemoryReplicaLocator } =
          await import('../../memory/local/scope-resolver'));
        ({ createCoreMemoryMaintenanceAdapter } =
          await import('../core-memory-maintenance-adapter'));
        ({ markUnreachable } = await import('../electron-daemon-connection'));
      });
    });

    const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const mockFilesContext = jest.fn<Promise<unknown>, []>();
    const mockNoteFallback = jest.fn();
    let mockLatched = false;
    let mockPlatform = 'darwin';
    const mockReadAllSidebarItems = jest.fn<
      Promise<{ items: Array<{ id: string }> }>,
      unknown[]
    >();
    const spies: jest.SpyInstance[] = [];

    beforeEach(() => {
      spies.push(
        jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
          () =>
            ({
              get: (caller: unknown, signal: unknown) =>
                mockGet(caller, signal),
            }) as unknown as ReturnType<
              typeof access.getElectronDaemonConnections
            >,
        ),
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockImplementation(
            () =>
              mockFilesContext() as ReturnType<
                typeof access.getElectronDaemonFilesContext
              >,
          ),
        jest.spyOn(health, 'getElectronDaemonHealth').mockImplementation(
          () =>
            ({
              setConsumerEnabled: (): void => undefined,
              isLatched: (): boolean => mockLatched,
              noteFallback: (...args: unknown[]): void => {
                mockNoteFallback(...args);
              },
            }) as unknown as ReturnType<typeof health.getElectronDaemonHealth>,
        ),
        jest
          .spyOn(platform, 'hostPlatformOperatingSystem')
          .mockImplementation(
            () =>
              mockPlatform as ReturnType<
                typeof platform.hostPlatformOperatingSystem
              >,
          ),
        jest
          .spyOn(sidebar, 'readAllSidebarItems')
          .mockImplementation(
            (...args: unknown[]) =>
              mockReadAllSidebarItems(...args) as unknown as ReturnType<
                typeof sidebar.readAllSidebarItems
              >,
          ),
        jest
          .spyOn(sidebarAtCall, 'readAllSidebarItems')
          .mockImplementation(
            (...args: unknown[]) =>
              mockReadAllSidebarItems(...args) as unknown as ReturnType<
                typeof sidebarAtCall.readAllSidebarItems
              >,
          ),
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    const USER: MemoryTarget = { scope: 'user' };
    const WORKSPACE: MemoryTarget = { scope: 'workspace', workspaceId: 'ws' };

    const IN_PROCESS: MemorySnapshotListResult = {
      revision: '0'.repeat(32),
      snapshots: [],
    };
    const ON_DAEMON: MemorySnapshotListResult = {
      revision: '1'.repeat(32),
      snapshots: [
        {
          snapshotId: '2026-12-04T10-00-00-000Z-0123abcd',
          createdAt: '2026-12-04T10:00:00.000Z',
          reason: 'rebuild',
          topicCount: 2,
        },
      ],
    };

    const mockListInProcess = jest.fn<Promise<MemorySnapshotListResult>, []>();
    const list = (target: MemoryTarget = USER): Promise<unknown> =>
      listMemorySnapshotsInDaemon(target, () => mockListInProcess());

    /** A daemon session double; `query` answers with `answer`. */
    function session(
      answer: () => Promise<unknown>,
      signal: AbortSignal = new AbortController().signal,
    ): { client: unknown; query: jest.Mock } {
      const query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        answer(),
      );
      return { client: { query, signal }, query };
    }

    beforeEach(() => {
      mockGet.mockReset();
      mockFilesContext.mockReset().mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: '/data',
      });
      mockNoteFallback.mockReset();
      mockListInProcess.mockReset().mockResolvedValue(IN_PROCESS);
      mockLatched = false;
      mockPlatform = 'darwin';
    });

    afterEach(() => {
      setLocalMemoryReplicaLocator(null);
    });

    it('selects macOS and Linux, and keeps Windows in process', () => {
      expect(DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: false,
      });
    });

    it.each([
      ['darwin', USER],
      ['linux', USER],
      ['darwin', WORKSPACE],
      ['linux', WORKSPACE],
    ])(
      'lists on the daemon session on %s for %o, with only the memory read grant',
      async (platform, target) => {
        mockPlatform = platform;
        const daemon = session(() => Promise.resolve(ON_DAEMON));
        mockGet.mockResolvedValue({ client: daemon.client });

        await expect(list(target)).resolves.toEqual(ON_DAEMON);
        expect(daemon.query).toHaveBeenCalledWith('core.memory.snapshot.list', {
          target,
        });
        expect(mockGet.mock.calls[0]?.[0]).toEqual({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:memory-reads',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.memory.read'],
        });
        expect(mockListInProcess).not.toHaveBeenCalled();
      },
    );

    it('reads in process on Windows, where the route is not selected, without asking the daemon', async () => {
      mockPlatform = 'win32';
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockListInProcess).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('reads in process on a host the table does not list', async () => {
      mockPlatform = 'freebsd';
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('reads in process while the daemon is latched unreachable, without asking it', async () => {
      mockLatched = true;
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
      mockGet.mockRejectedValue(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'connection_lost',
      );
    });

    it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
      mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'host_unavailable',
      );
    });

    it('reads in process when the session closes under the read', async () => {
      const closed = new AbortController();
      const daemon = session(() => {
        closed.abort();
        return Promise.reject(new Error('session closed'));
      }, closed.signal);
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'connection_lost',
      );
    });

    it.each<[string, CanopyErrorPayload]>([
      [
        'a lapsed lease',
        {
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        },
      ],
      [
        'a daemon that does not read project memory',
        {
          kind: 'capability_unavailable',
          message: 'This service does not read project memory.',
          retry: { kind: 'never' },
        },
      ],
    ])(
      'reads in process when the daemon refuses for %s',
      async (_label, payload) => {
        const daemon = session(() =>
          Promise.reject(new CanopyClientError(payload)),
        );
        mockGet.mockResolvedValue({ client: daemon.client });
        await expect(list(WORKSPACE)).resolves.toEqual(IN_PROCESS);
        expect(daemon.query).toHaveBeenCalledTimes(1);
        expect(mockListInProcess).toHaveBeenCalledTimes(1);
      },
    );

    it("answers the daemon's permission_denied refusal and reads nothing in process", async () => {
      const daemon = session(() =>
        Promise.reject(
          new CanopyClientError(
            canopyPermissionDeniedError('core.memory.read is required.')
              .payload,
          ),
        ),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      expect(mockListInProcess).not.toHaveBeenCalled();
      expect(mockNoteFallback).not.toHaveBeenCalled();
    });

    describe('account replicas', () => {
      const WINDOW_CALLER = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.memory.read'],
      } as const;

      /** The adapter over main's own scope resolution, with fixed answers. */
      function adapter(): {
        queries: ReturnType<
          typeof createCoreMemoryMaintenanceAdapter
        >['queries'];
        listSnapshots: jest.Mock;
      } {
        const listSnapshots = jest.fn(() => Promise.resolve([]));
        const host: Pick<
          CoreMemoryMaintenanceHost,
          | 'workspaceExists'
          | 'isDeviceLocal'
          | 'replaceableFiles'
          | 'listSnapshots'
        > = {
          workspaceExists: (workspaceId) =>
            Promise.resolve(workspaceId === 'ws'),
          isDeviceLocal: (scope) =>
            Promise.resolve(
              resolveLocalMemoryScope(scope).location === 'device-local',
            ),
          replaceableFiles: () => Promise.resolve([]),
          listSnapshots,
        };
        const { queries } = createCoreMemoryMaintenanceAdapter({
          ...host,
          consolidateNow: () => Promise.reject(new Error('unused')),
          rebuild: () => Promise.reject(new Error('unused')),
          restoreSnapshot: () => Promise.reject(new Error('unused')),
          importSources: () => Promise.reject(new Error('unused')),
          importExternal: () => Promise.reject(new Error('unused')),
        });
        return { queries, listSnapshots };
      }

      it.each([USER, WORKSPACE])(
        'reads %o in process when an account replica holds it, never asking the daemon',
        async (target) => {
          setLocalMemoryReplicaLocator({
            signedInAccountId: () => 'account-1',
            replicaDir: () => '/replicas/account-1/scope',
          });
          const daemon = session(() => Promise.resolve(ON_DAEMON));
          mockGet.mockResolvedValue({ client: daemon.client });
          const { queries, listSnapshots } = adapter();

          await queries?.['core.memory.snapshot.list']?.({ target }, {
            caller: WINDOW_CALLER,
          } as unknown as CanopyHandlerContext);

          expect(listSnapshots).toHaveBeenCalledTimes(1);
          expect(mockGet).not.toHaveBeenCalled();
          expect(daemon.query).not.toHaveBeenCalled();
        },
      );

      it.each([USER, WORKSPACE])(
        "routes %o to the daemon when it is in this device's folder",
        async (target) => {
          const daemon = session(() => Promise.resolve(ON_DAEMON));
          mockGet.mockResolvedValue({ client: daemon.client });
          const { queries, listSnapshots } = adapter();

          await expect(
            queries?.['core.memory.snapshot.list']?.({ target }, {
              caller: WINDOW_CALLER,
            } as unknown as CanopyHandlerContext),
          ).resolves.toEqual(ON_DAEMON);

          expect(daemon.query).toHaveBeenCalledWith(
            'core.memory.snapshot.list',
            {
              target,
            },
          );
          expect(listSnapshots).not.toHaveBeenCalled();
        },
      );
    });

    /**
     * Only Electron main's own windows take the daemon route for the memory
     * snapshot list (CAN-9056): the window IPC caller and the main and App
     * Advisor windows' renderer relay. A remote device's bridge, an agent action
     * (the Orchestrator's memory actions among them), any other client,
     * interface, principal or authority and a missing caller are answered in
     * process, and the daemon is never asked.
     */
    describe('only main windows take the route', () => {
      const TARGET: MemoryTarget = { scope: 'user' };

      const LOCAL_CALLER = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.memory.read'],
      } as const;
      /** The renderer relay's caller for the main window, as the relay dispatches it. */
      const RELAY_MAIN = {
        ...LOCAL_CALLER,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
      } as const;

      const listSnapshots = jest.fn(() => Promise.resolve([]));

      function snapshotList(): (
        context: CanopyHandlerContext,
      ) => Promise<unknown> | undefined {
        const { queries } = createCoreMemoryMaintenanceAdapter({
          workspaceExists: () => Promise.resolve(true),
          isDeviceLocal: () => Promise.resolve(true),
          replaceableFiles: () => Promise.resolve([]),
          listSnapshots,
          consolidateNow: () => Promise.reject(new Error('unused')),
          rebuild: () => Promise.reject(new Error('unused')),
          restoreSnapshot: () => Promise.reject(new Error('unused')),
          importSources: () => Promise.reject(new Error('unused')),
          importExternal: () => Promise.reject(new Error('unused')),
        });
        return (context) =>
          Promise.resolve(
            queries?.['core.memory.snapshot.list']?.(
              { target: TARGET },
              context,
            ),
          );
      }

      /** A daemon session that would answer, so a routed read reaches it. */
      function daemonAnswers(): jest.Mock {
        const query = jest.fn(() =>
          Promise.resolve({ revision: '0'.repeat(32), snapshots: [] }),
        );
        mockGet.mockResolvedValue({
          client: { query, signal: new AbortController().signal },
        });
        return query;
      }

      beforeEach(() => {
        mockGet.mockReset();
        mockFilesContext.mockReset().mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: '/data',
        });
        listSnapshots.mockClear();
      });

      it.each([
        [
          "a remote device's bridge",
          {
            caller: remoteBridgeCaller(
              { controllerDeviceId: 'phone-1', bridgeId: 7 },
              ['core.memory.read'],
            ),
          },
        ],
        [
          'another principal',
          { caller: { ...LOCAL_CALLER, principalId: 'another-principal' } },
        ],
        [
          'the local principal on another authority',
          { caller: { ...LOCAL_CALLER, authorityId: 'another-authority' } },
        ],
        [
          // The shape agentActionCaller presents for every agent action, the
          // Orchestrator's memory actions included.
          'an agent action',
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'agent-action:chat-1',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'mcp',
              grants: ['core.memory.read'],
            },
          },
        ],
        [
          'a non-window client of the local principal',
          {
            caller: {
              ...LOCAL_CALLER,
              clientInstanceId: 'electron-main:other',
            },
          },
        ],
        [
          'a window client on another interface',
          { caller: { ...LOCAL_CALLER, interfaceKind: 'mcp' } },
        ],
        [
          'a relay surface of no main window',
          {
            caller: {
              ...RELAY_MAIN,
              principalId: 'local-desktop-renderer:other',
            },
          },
        ],
        ['a context without a caller', {}],
      ])(
        'lists the snapshots of %s in process, never asking the daemon',
        async (_label, context) => {
          const query = daemonAnswers();

          await snapshotList()(context as CanopyHandlerContext);

          expect(listSnapshots).toHaveBeenCalledTimes(1);
          expect(mockGet).not.toHaveBeenCalled();
          expect(query).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["the main window's IPC caller", LOCAL_CALLER],
        ["the main window's relay", RELAY_MAIN],
        [
          "the App Advisor window's relay",
          { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
        ],
      ])(
        'routes the snapshot list of %s to the daemon',
        async (_label, caller) => {
          const query = daemonAnswers();

          await snapshotList()({ caller } as unknown as CanopyHandlerContext);

          expect(query).toHaveBeenCalledWith('core.memory.snapshot.list', {
            target: TARGET,
          });
          expect(listSnapshots).not.toHaveBeenCalled();
        },
      );
    });

    /**
     * CAN-9056: the daemon lists a memory scope's snapshots from the same
     * device-local folder Electron main reads, and answers what main answers.
     * Over one real data root with an index, a topic, pending and consolidated
     * inbox notes, an import, two readable snapshots and two damaged ones, main's
     * `core.memory.snapshot.list` and the daemon's read module return the same
     * revision and snapshots, newest first. Main's own project check still reads
     * the sidebar with its removal cleanup: it never asks to skip it.
     */
    describe('main and the daemon answer the same', () => {
      const dataRoot = (): string => {
        const root = process.env.CANOPY_DATA_DIR?.trim();
        if (!root) throw new Error('CANOPY_DATA_DIR is not set');
        return root;
      };

      const context = {
        requestId: 'memory-maintenance-daemon-golden',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'memory-maintenance-daemon-golden',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.memory.read'],
        },
        metadata: {},
        signal: new AbortController().signal,
      } as unknown as CanopyHandlerContext;

      const NEWER = '2026-12-04T10-00-00-000Z-0123abcd';
      const OLDER = '2026-12-03T10-00-00-000Z-4567cdef';
      const DAMAGED = '2026-12-02T10-00-00-000Z-89abcdef';
      const MISSING_TOPIC = '2026-12-01T10-00-00-000Z-fedcba98';

      function write(path: string, content: string): void {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, content);
      }

      function snapshot(
        memory: string,
        id: string,
        manifest: unknown,
        topics: string[],
      ): void {
        const dir = join(memory, '.snapshots', id);
        write(join(dir, 'MEMORY.md'), '# Memory\n');
        for (const topic of topics)
          write(join(dir, 'topics', topic), `# ${topic}\n`);
        write(join(dir, 'snapshot.json'), JSON.stringify(manifest));
      }

      function seed(memory: string): void {
        write(join(memory, 'MEMORY.md'), '# Memory\n');
        write(join(memory, 'topics', 'a.md'), '# A\n');
        write(join(memory, 'topics', '.hidden.md'), 'not a topic\n');
        write(join(memory, 'inbox', 'note.md'), 'note\n');
        write(join(memory, 'inbox', '.consolidated', 'old.md'), 'old\n');
        write(join(memory, 'imported', 'import.md'), 'import\n');
        write(join(memory, 'imported', '.consolidated', 'done.md'), 'done\n');
        const manifest = (
          createdAt: string,
          reason: string,
          topics: string[],
        ): Record<string, unknown> => ({
          version: 1,
          createdAt,
          reason,
          hasIndex: true,
          topics,
        });
        snapshot(
          memory,
          NEWER,
          manifest('2026-12-04T10:00:00.000Z', 'rebuild', ['a.md', 'b.md']),
          ['a.md', 'b.md'],
        );
        snapshot(
          memory,
          OLDER,
          manifest('2026-12-03T10:00:00.000Z', 'consolidation', ['a.md']),
          ['a.md'],
        );
        // An unreadable manifest, and one that lists a topic it lacks.
        snapshot(memory, DAMAGED, { version: 2 }, []);
        snapshot(
          memory,
          MISSING_TOPIC,
          manifest('2026-12-01T10:00:00.000Z', 'sync', ['gone.md']),
          [],
        );
        mkdirSync(join(memory, '.snapshots', 'not-a-snapshot'), {
          recursive: true,
        });
      }

      /** Both sides list the projects main's sidebar lists: here, only `ws`. */
      async function bothSides(
        target: MemoryTarget,
      ): Promise<{ main: unknown; daemon: unknown }> {
        mockReadAllSidebarItems.mockResolvedValue({ items: [{ id: 'ws' }] });
        const main = await createCoreMemoryMaintenanceAdapter().queries?.[
          'core.memory.snapshot.list'
        ]?.({ target }, context);
        const daemon = await createDaemonMemoryMaintenanceReadModule({
          dataRoot: dataRoot(),
          workspaceKnown: (workspaceId) =>
            Promise.resolve(workspaceId === 'ws'),
        }).handlers.queries['core.memory.snapshot.list']?.({ target }, context);
        return { main, daemon };
      }

      /** Both sides' refusal, as a comparable payload. */
      async function bothRefuse(
        target: MemoryTarget,
      ): Promise<{ main: unknown; daemon: unknown }> {
        const payload = (read: unknown): Promise<unknown> =>
          Promise.resolve(read).then(
            () => 'answered',
            (error: { payload?: unknown }) => error.payload,
          );
        mockReadAllSidebarItems.mockResolvedValue({ items: [{ id: 'ws' }] });
        return {
          main: await payload(
            createCoreMemoryMaintenanceAdapter().queries?.[
              'core.memory.snapshot.list'
            ]?.({ target }, context),
          ),
          daemon: await payload(
            createDaemonMemoryMaintenanceReadModule({
              dataRoot: dataRoot(),
              workspaceKnown: (workspaceId) =>
                Promise.resolve(workspaceId === 'ws'),
            }).handlers.queries['core.memory.snapshot.list']?.(
              { target },
              context,
            ),
          ),
        };
      }

      beforeEach(() => {
        // The daemon route keeps Windows in process, so main's read stays local.
        mockPlatform = 'win32';
        mockReadAllSidebarItems.mockReset().mockResolvedValue({ items: [] });
      });

      afterEach(() => {
        rmSync(join(dataRoot(), 'memory'), { recursive: true, force: true });
        rmSync(join(dataRoot(), 'workspaces', 'ws', 'memory'), {
          recursive: true,
          force: true,
        });
      });

      it("answers main's revision and readable snapshots for user memory, newest first", async () => {
        seed(join(dataRoot(), 'memory'));

        const { main, daemon } = await bothSides({ scope: 'user' });

        expect(daemon).toEqual(main);
        const answer = MemorySnapshotListResultSchema.parse(main);
        expect(answer.revision).toMatch(/^[0-9a-f]{32}$/);
        expect(answer).toMatchObject({
          snapshots: [
            {
              snapshotId: NEWER,
              createdAt: '2026-12-04T10:00:00.000Z',
              reason: 'rebuild',
              topicCount: 2,
            },
            {
              snapshotId: OLDER,
              createdAt: '2026-12-03T10:00:00.000Z',
              reason: 'consolidation',
              topicCount: 1,
            },
          ],
        });
      });

      it("answers main's empty list and revision for user memory with no folder", async () => {
        const { main, daemon } = await bothSides({ scope: 'user' });

        expect(daemon).toEqual(main);
        expect(main).toMatchObject({ snapshots: [] });
      });

      it('changes the revision on both sides when a replaceable file changes', async () => {
        const memory = join(dataRoot(), 'memory');
        seed(memory);
        const before = await bothSides({ scope: 'user' });
        write(join(memory, 'inbox', 'later.md'), 'later\n');

        const after = await bothSides({ scope: 'user' });

        expect(after.daemon).toEqual(after.main);
        expect(after.main).not.toEqual(before.main);
      });

      it("answers main's revision and snapshots for a listed project's memory", async () => {
        seed(join(dataRoot(), 'workspaces', 'ws', 'memory'));

        const { main, daemon } = await bothSides({
          scope: 'workspace',
          workspaceId: 'ws',
        });

        expect(daemon).toEqual(main);
        expect(main).toMatchObject({
          snapshots: [{ snapshotId: NEWER }, { snapshotId: OLDER }],
        });
      });

      it("refuses a project main's sidebar doesn't list exactly as main does", async () => {
        seed(join(dataRoot(), 'workspaces', 'gone', 'memory'));

        const { main, daemon } = await bothRefuse({
          scope: 'workspace',
          workspaceId: 'gone',
        });

        expect(daemon).toEqual(main);
        expect(main).toMatchObject({
          kind: 'not_found',
          code: 'core.memory.workspace.notFound',
        });
        rmSync(join(dataRoot(), 'workspaces', 'gone'), {
          recursive: true,
          force: true,
        });
      });

      it("checks a project against main's sidebar with its removal cleanup", async () => {
        mockReadAllSidebarItems.mockResolvedValue({ items: [{ id: 'ws' }] });

        await createCoreMemoryMaintenanceAdapter().queries?.[
          'core.memory.snapshot.list'
        ]?.({ target: { scope: 'workspace', workspaceId: 'ws' } }, context);

        expect(mockReadAllSidebarItems).toHaveBeenCalledTimes(1);
        expect(mockReadAllSidebarItems).toHaveBeenCalledWith();
      });

      it('refuses user memory linked into Bot storage exactly as main does', async () => {
        const botMemory = join(
          dataRoot(),
          'bots',
          'bot_0123456789abcdefghjkmnpqrs',
          'memory',
        );
        seed(botMemory);
        symlinkSync(botMemory, join(dataRoot(), 'memory'), 'dir');
        const refusal = (read: unknown): Promise<unknown> =>
          Promise.resolve(read).then(
            () => 'answered',
            (error: { name?: unknown; payload?: unknown }) => ({
              name: error.name,
              payload: error.payload,
            }),
          );
        mockReadAllSidebarItems.mockResolvedValue({ items: [{ id: 'ws' }] });
        const target: MemoryTarget = { scope: 'user' };

        const main = await refusal(
          createCoreMemoryMaintenanceAdapter().queries?.[
            'core.memory.snapshot.list'
          ]?.({ target }, context),
        );
        const daemon = await refusal(
          createDaemonMemoryMaintenanceReadModule({
            dataRoot: dataRoot(),
            workspaceKnown: (workspaceId) =>
              Promise.resolve(workspaceId === 'ws'),
          }).handlers.queries['core.memory.snapshot.list']?.(
            { target },
            context,
          ),
        );

        expect(daemon).toEqual(main);
        expect(main).toMatchObject({ name: 'MemoryPathNotContainedError' });
        rmSync(join(dataRoot(), 'bots'), { recursive: true, force: true });
      });
    });
  });

  it('sends only fixed labels for any input', () => {
    const families = new Set([...Object.keys(DAEMON_ROUTE_REASONS), 'other']);
    const reasons = new Set([
      ...Object.values(DAEMON_ROUTE_REASONS).flat(),
      'other',
    ]);
    const inputs = [
      'served',
      'scripts',
      '',
      '../etc/passwd',
      'user@example.com',
      '0f0e2b6c-6f5e-4c7d-9b7a-1f2e3d4c5b6a',
      'Model Alias',
    ];
    for (const family of inputs.concat(Object.keys(DAEMON_ROUTE_REASONS)))
      for (const reason of inputs) {
        const labels = daemonRouteLabels(family, reason);
        expect(Object.keys(labels).sort()).toEqual([
          'route_family',
          'route_host',
          'route_reason',
        ]);
        expect(families.has(labels.route_family)).toBe(true);
        expect(reasons.has(labels.route_reason)).toBe(true);
        expect(['daemon', 'in_process']).toContain(labels.route_host);
      }
  });

  it('keeps every reason a short lower-case code', () => {
    for (const reasons of Object.values(DAEMON_ROUTE_REASONS))
      for (const reason of reasons) expect(reason).toMatch(/^[a-z_]{3,24}$/);
  });
});

import type * as ArchiveListCorePlatform from '@canopy/core-platform';
import type * as ArchiveListDaemonArchiveListRoute from '../../lib/daemon-archive-list-route';
import type * as ArchiveListProtocolChatTargets from '@canopy/protocol/chat-targets';
import type * as ArchiveListDesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as ArchiveListDesktopEnvironmentPort from '../../agent-actions/desktop-environment-port';
import type * as ArchiveListDesktopIpcCaller from '../desktop-ipc-caller';
import type * as ArchiveListDesktopRuntimeIdentity from '../desktop-runtime-identity';
import type * as ArchiveListCoreClient from '@canopy/core-client';
import type * as ArchiveListCoreRuntime from '@canopy/core-runtime';
import type * as ArchiveListElectronDaemonConnection from '../electron-daemon-connection';
import type * as ArchiveListProtocolCanopyCore from '@canopy/protocol/canopy-core';
import type * as ArchiveListDesktopRuntime from '../desktop-runtime';

/**
 * Electron main lists a project's archived containers on its daemon session
 * on macOS and Linux (CAN-4098). A host that isn't listed (Windows), a daemon
 * latched unreachable, a daemon host that can't be set up, an unreachable
 * daemon, a session that closes under the read and a list refused for a
 * lapsed lease all list in process; any other refusal is the answer and lists
 * nothing in process. Only a window's and the renderer relay's local desktop
 * caller is routed, and only for a project folder: an agent action, a
 * bridge, any other caller, an app-managed chat project, a revision 2 list
 * and an invalid id list in process. The routed list waits for main's own
 * archive or restore commit before it asks the daemon.
 */
describe('archived container list route on the daemon (CAN-9100)', () => {
  type CorePlatform = typeof ArchiveListCorePlatform;
  type CanopyHandlerContext = ArchiveListCoreRuntime.CanopyHandlerContext;
  type ArchiveContainerListResult =
    ArchiveListProtocolCanopyCore.ArchiveContainerListResult;
  type CanopyCallerDescriptor =
    ArchiveListProtocolCanopyCore.CanopyCallerDescriptor;
  type DesktopDomainAdapter = ArchiveListDesktopRuntime.DesktopDomainAdapter;
  type ArchiveListRoute = typeof ArchiveListDaemonArchiveListRoute;
  const { APP_ADVISOR_PROJECT_ID } = jest.requireActual<
    typeof ArchiveListProtocolChatTargets
  >('@canopy/protocol/chat-targets');
  const {
    CODE_REVIEW_CHAT_PROJECT_ID,
    PIPELINE_EDITOR_PROJECT_ID,
    PLAN_EXPLORE_CHAT_PROJECT_ID,
  } = jest.requireActual<typeof ArchiveListDesktopSharedTypes>(
    '@canopy/desktop-shared/types',
  );
  const { agentActionCaller } = jest.requireActual<
    typeof ArchiveListDesktopEnvironmentPort
  >('../../agent-actions/desktop-environment-port');
  const { remoteBridgeCaller } = jest.requireActual<
    typeof ArchiveListDesktopIpcCaller
  >('../desktop-ipc-caller');
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof ArchiveListDesktopRuntimeIdentity
  >('../desktop-runtime-identity');

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';
  const mockWaitForWrites = jest.fn<Promise<void>, [string]>();
  const mockAppManaged = new Set<string>();

  // The route and the modules whose identity it checks load per test from a
  // fresh registry over these mocks; both are undone after each test.
  let CanopyClientError: typeof ArchiveListCoreClient.CanopyClientError;
  let canopyPermissionDeniedError: typeof ArchiveListCoreRuntime.canopyPermissionDeniedError;
  let markUnreachable: typeof ArchiveListElectronDaemonConnection.markUnreachable;
  let DAEMON_ARCHIVE_LIST_READ_PLATFORMS: ArchiveListRoute['DAEMON_ARCHIVE_LIST_READ_PLATFORMS'];
  let listArchivedContainersInDaemon: ArchiveListRoute['listArchivedContainersInDaemon'];
  let withDaemonArchiveListRead: ArchiveListRoute['withDaemonArchiveListRead'];
  beforeEach(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<CorePlatform>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('../../lib/archived-containers', () => ({
        waitForArchivedContainerWrites: (projectId: string): Promise<void> =>
          mockWaitForWrites(projectId),
      }));
      jest.doMock('../../lib/paths', () => ({
        isAppManagedChatWorkspace: (workspaceId: string): boolean =>
          mockAppManaged.has(workspaceId),
      }));
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ canopyPermissionDeniedError } = await import('@canopy/core-runtime'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({
        DAEMON_ARCHIVE_LIST_READ_PLATFORMS,
        listArchivedContainersInDaemon,
        withDaemonArchiveListRead,
      } = await import('../../lib/daemon-archive-list-route'));
    });
  });
  afterEach(() => {
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    jest.dontMock('@canopy/core-platform');
    jest.dontMock('../../lib/archived-containers');
    jest.dontMock('../../lib/paths');
  });

  const WORKSPACE = 'golden-ws';
  const IN_PROCESS: ArchiveContainerListResult = {
    workspaceId: WORKSPACE,
    containers: [],
  };
  const ON_DAEMON: ArchiveContainerListResult = {
    workspaceId: WORKSPACE,
    containers: [
      {
        archiveId: 'container-1',
        kind: 'worktree',
        workspaceId: WORKSPACE,
        workspaceName: 'Golden',
        revision: null,
        name: 'feature',
        branchName: 'feature',
        archivedAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-31T00:00:00.000Z',
        locked: false,
        lockedAt: null,
        chatCount: 1,
        archivedChatCount: 0,
        executionCount: 0,
        partiallyRestored: false,
      },
    ],
  };
  const mockListInProcess = jest.fn<Promise<ArchiveContainerListResult>, []>();
  const list = (): Promise<ArchiveContainerListResult> =>
    listArchivedContainersInDaemon(WORKSPACE, () => mockListInProcess());

  /**
   * A daemon session double; `query` answers with `answer`. Its manifest
   * advertises the list unless `advertised` is false, as a daemon that holds no
   * archive read grant for this peer advertises none.
   */
  function session(
    answer: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
    advertised = true,
  ): { client: unknown; query: jest.Mock } {
    const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
    const manifest = {
      has: (kind: string, name: string): boolean =>
        advertised &&
        kind === 'operations' &&
        name === 'core.archive.container.list',
    };
    return { client: { query, signal, manifest }, query };
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockNoteFallback.mockReset();
    mockListInProcess.mockReset().mockResolvedValue(IN_PROCESS);
    mockWaitForWrites.mockReset().mockResolvedValue(undefined);
    mockAppManaged.clear();
    mockLatched = false;
    mockPlatform = 'darwin';
  });

  it('selects macOS and Linux, and keeps Windows in process', () => {
    expect(DAEMON_ARCHIVE_LIST_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: false,
    });
  });

  it.each(['darwin', 'linux'])(
    'lists on the daemon session on %s, with only the archive read grant',
    async (platform) => {
      mockPlatform = platform;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(list()).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith('core.archive.container.list', {
        workspaceId: WORKSPACE,
      });
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:archive-list-reads',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.archive.read'],
      });
      expect(mockListInProcess).not.toHaveBeenCalled();
    },
  );

  it("asks the daemon only after main's in-flight archive commit for the project lands", async () => {
    let land!: () => void;
    mockWaitForWrites.mockReturnValue(
      new Promise<void>((resolve) => {
        land = resolve;
      }),
    );
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    const listed = list();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWaitForWrites).toHaveBeenCalledWith(WORKSPACE);
    expect(daemon.query).not.toHaveBeenCalled();
    land();
    await expect(listed).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledTimes(1);
  });

  it('lists in process on Windows, where the route is not selected, without asking the daemon', async () => {
    mockPlatform = 'win32';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process when the daemon is unreachable, and notes the fallback', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'connection_lost',
    );
  });

  it('lists in process when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'host_unavailable',
    );
  });

  it('lists in process when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'connection_lost',
    );
  });

  it('lists in process when the daemon holds no archive read grant for this peer, without sending', async () => {
    const daemon = session(
      () => Promise.resolve(ON_DAEMON),
      new AbortController().signal,
      false,
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).not.toHaveBeenCalled();
    expect(mockListInProcess).toHaveBeenCalledTimes(1);
  });

  it('lists in process when the daemon refuses the list for a lapsed lease', async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).toHaveBeenCalledTimes(1);
    expect(mockListInProcess).toHaveBeenCalledTimes(1);
  });

  it("answers the daemon's refusal and lists nothing in process", async () => {
    const refusal = canopyPermissionDeniedError(
      'core.archive.read is required.',
    );
    const daemon = session(() =>
      Promise.reject(new CanopyClientError(refusal.payload)),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(mockListInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  const WINDOW_CALLER: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.archive.read'],
  };
  /** The renderer relay's caller for the main window, as the relay dispatches it. */
  const RELAY_MAIN: CanopyCallerDescriptor = {
    ...WINDOW_CALLER,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
  };

  type ListQuery = NonNullable<
    NonNullable<DesktopDomainAdapter['queries']>['core.archive.container.list']
  >;
  type ListParams = Parameters<ListQuery>[0];

  function routedAdapter(): {
    list: jest.Mock;
    update: jest.Mock;
    adapter: DesktopDomainAdapter;
    routed: DesktopDomainAdapter;
  } {
    const listInProcess = jest.fn(() => Promise.resolve(IN_PROCESS));
    const update = jest.fn(() => Promise.resolve({}));
    const adapter = {
      queries: { 'core.archive.container.list': listInProcess },
      instructions: { 'core.archive.container.update': update },
    } as unknown as DesktopDomainAdapter;
    return {
      list: listInProcess,
      update,
      adapter,
      routed: withDaemonArchiveListRead(adapter),
    };
  }

  function routedList(
    routed: DesktopDomainAdapter,
    params: ListParams,
    context: CanopyHandlerContext,
  ): Promise<unknown> {
    const query = routed.queries?.['core.archive.container.list'];
    if (!query) throw new Error('The list query is missing.');
    return Promise.resolve(query(params, context));
  }

  it.each([
    ['a window', WINDOW_CALLER],
    ["the main window's relay", RELAY_MAIN],
    [
      "the App Advisor window's relay",
      { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
    ],
  ])('lists the archive of %s on the daemon', async (_label, caller) => {
    const { list: inProcess, routed } = routedAdapter();
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });

    await expect(
      routedList(routed, { workspaceId: WORKSPACE }, {
        caller,
      } as unknown as CanopyHandlerContext),
    ).resolves.toEqual(ON_DAEMON);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a remote device's bridge",
      {
        caller: remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 7 },
          ['core.archive.read'],
        ),
      },
    ],
    [
      'an agent action',
      {
        caller: agentActionCaller(
          { scope: { chatId: 'chat-1' } } as Parameters<
            typeof agentActionCaller
          >[0],
          ['core.archive.read'],
        ),
      },
    ],
    [
      'another principal',
      { caller: { ...WINDOW_CALLER, principalId: 'another-principal' } },
    ],
    [
      'the local principal on another authority',
      { caller: { ...WINDOW_CALLER, authorityId: 'another-authority' } },
    ],
    [
      'a window client on another interface',
      { caller: { ...WINDOW_CALLER, interfaceKind: 'mcp' } },
    ],
    [
      'a non-window client of the local principal',
      { caller: { ...WINDOW_CALLER, clientInstanceId: 'electron-main:other' } },
    ],
    ['a context without a caller', {}],
  ])(
    'lists the archive of %s in process, never opening a daemon session',
    async (_label, context) => {
      const { list: inProcess, routed } = routedAdapter();
      mockGet.mockResolvedValue({
        client: session(() => Promise.resolve(ON_DAEMON)).client,
      });
      const handlerContext = context as CanopyHandlerContext;

      await expect(
        routedList(routed, { workspaceId: WORKSPACE }, handlerContext),
      ).resolves.toEqual(IN_PROCESS);
      expect(inProcess).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE },
        handlerContext,
      );
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a missing project id', {}],
    ['an invalid project id', { workspaceId: '../escape' }],
    ['a revision 2 list', { workspaceId: WORKSPACE, revision: 2 }],
    ['the default Bot project', { workspaceId: APP_ADVISOR_PROJECT_ID }],
    ['the plan explore project', { workspaceId: PLAN_EXPLORE_CHAT_PROJECT_ID }],
    ['the code review project', { workspaceId: CODE_REVIEW_CHAT_PROJECT_ID }],
    [
      'the pipeline editor project',
      { workspaceId: PIPELINE_EDITOR_PROJECT_ID },
    ],
  ])(
    "lists %s in process for a window caller, so main's own answer or refusal stands",
    async (_label, params) => {
      const { list: inProcess, routed } = routedAdapter();
      const context = {
        caller: WINDOW_CALLER,
      } as unknown as CanopyHandlerContext;

      await expect(
        routedList(routed, params as ListParams, context),
      ).resolves.toEqual(IN_PROCESS);
      expect(inProcess).toHaveBeenCalledWith(params, context);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockWaitForWrites).not.toHaveBeenCalled();
    },
  );

  it('lists a project main currently files under app-workspaces in process', async () => {
    mockAppManaged.add('app-managed-project');
    const { list: inProcess, routed } = routedAdapter();
    const context = {
      caller: WINDOW_CALLER,
    } as unknown as CanopyHandlerContext;

    await expect(
      routedList(routed, { workspaceId: 'app-managed-project' }, context),
    ).resolves.toEqual(IN_PROCESS);
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('routes only the list: the update stays the in-process handler', () => {
    const { adapter, routed, update } = routedAdapter();
    expect(routed.instructions).toBe(adapter.instructions);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('one route decision is recorded exactly once (CAN-5093)', () => {
  beforeEach(() => {
    succeedDesktopOperation.mockClear();
  });
  const reasons = (): unknown[] =>
    contexts().map((context): unknown =>
      typeof context === 'object' &&
      context !== null &&
      'route_reason' in context
        ? context.route_reason
        : undefined,
    );

  it('passes a result through with its first noted reason only', async () => {
    await expect(
      recordDaemonRouteDecision('workflows', (note) => {
        note('served');
        note('unreachable');
        return Promise.resolve('handle');
      }),
    ).resolves.toBe('handle');
    await settle();
    expect(reasons()).toEqual(['served']);
  });

  it('records refused once when the daemon refuses, and rethrows its error', async () => {
    const refusal = new Error('worker.pipeline.launchRefused');
    await expect(
      recordDaemonRouteDecision('workflows', () => Promise.reject(refusal)),
    ).rejects.toBe(refusal);
    await settle();
    expect(reasons()).toEqual(['refused']);
  });

  it('keeps a fallback reason when the in-process run then fails', async () => {
    const failed = new Error('script failed');
    await expect(
      recordDaemonRouteDecision('scripts', (note) => {
        note('unreachable');
        return Promise.reject(failed);
      }),
    ).rejects.toBe(failed);
    await settle();
    expect(reasons()).toEqual(['unreachable']);
  });
});

// CAN-9057: types for the catalog source list blocks below, which load their
// modules in beforeAll with their own module mocks.
import type * as CatalogClientModule from '@canopy/core-client';
import type * as CatalogConnectionModule from '../electron-daemon-connection';
import type * as CatalogDaemonModule from '../../../../../core-daemon/src/catalog-source-list';
import type * as CatalogE2eGateModule from '../../lib/e2e-gate';
import type * as CatalogFsModule from 'node:fs';
import type * as CatalogHostModule from '../core-catalog-host';
import type * as CatalogIdentityModule from '../desktop-runtime-identity';
import type * as CatalogIpcCallerModule from '../desktop-ipc-caller';
import type * as CatalogLoggingModule from '../../lib/main-process-logging';
import type * as CatalogMutationHostModule from '../core-catalog-mutation-host';
import type * as CatalogOsModule from 'node:os';
import type * as CatalogPathModule from 'node:path';
import type * as CatalogPathsModule from '../../lib/paths';
import type * as CatalogPluginServiceModule from '../../plugins/plugin-service';
import type * as CatalogPlatformModule from '@canopy/core-platform';
import type * as CatalogPreferenceDefaultsModule from '@canopy/desktop-shared/node/preferences/defaults';
import type * as CatalogPreferencesModule from '../../lib/preferences-store';
import type * as CatalogReadHealthModule from '@canopy/execution-engine/node/plugins/catalog-read-health';
import type * as CatalogRouteModule from '../../lib/daemon-catalog-source-route';
import type * as CatalogRuntimeCatalogModule from '@canopy/core-runtime/node/catalog';
import type * as CatalogRuntimeModule from '@canopy/core-runtime';

describe('core.catalog.source.list daemon route (CAN-9057)', () => {
  type CanopyHandlerContext = CatalogRuntimeModule.CanopyHandlerContext;

  // Plain values the case tables use while the file is collected.
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof CatalogIdentityModule
  >('../desktop-runtime-identity');
  const { remoteBridgeCaller } = jest.requireActual<
    typeof CatalogIpcCallerModule
  >('../desktop-ipc-caller');

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const mockRefreshStates: { running: boolean; generation: number }[] = [];
  const mockWarn = jest.fn<void, [string, unknown]>();
  // Daemon access and health have no cast-free typed double, and the
  // unlisted-host row needs a platform outside PlatformOperatingSystem, so
  // these three stay module mocks for this block.
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-platform',
  ];

  let paths: typeof CatalogPathsModule;
  let mutationHost: typeof CatalogMutationHostModule;
  let logging: typeof CatalogLoggingModule;
  const spies: jest.SpyInstance[] = [];
  let CanopyClientError: typeof CatalogClientModule.CanopyClientError;
  let CanopyOperationError: typeof CatalogRuntimeModule.CanopyOperationError;
  let markUnreachable: typeof CatalogConnectionModule.markUnreachable;
  let DAEMON_CATALOG_SOURCE_PLATFORMS: typeof CatalogRouteModule.DAEMON_CATALOG_SOURCE_PLATFORMS;
  let readCatalogSourcesInDaemon: typeof CatalogRouteModule.readCatalogSourcesInDaemon;
  let withDaemonCatalogSourceList: typeof CatalogRouteModule.withDaemonCatalogSourceList;

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => mockLatched,
        noteFallback: (...args: unknown[]): void => {
          mockNoteFallback(...args);
        },
      }),
    }));
    jest.doMock('@canopy/core-platform', () => {
      const actual = jest.requireActual<typeof CatalogPlatformModule>(
        '@canopy/core-platform',
      );
      return {
        ...actual,
        hostPlatformOperatingSystem: (): string =>
          mockPlatform ?? actual.hostPlatformOperatingSystem(),
      };
    });
    await jest.isolateModulesAsync(async () => {
      paths = await import('../../lib/paths');
      mutationHost = await import('../core-catalog-mutation-host');
      logging = await import('../../lib/main-process-logging');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({
        DAEMON_CATALOG_SOURCE_PLATFORMS,
        readCatalogSourcesInDaemon,
        withDaemonCatalogSourceList,
      } = await import('../../lib/daemon-catalog-source-route'));
    });
  });

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  const PARAMS = { includeDisabled: true };
  const IN_PROCESS = { sources: [], revision: 1 };
  const ON_DAEMON = { sources: [], revision: 2 };
  const mockReadInProcess = jest.fn<Promise<typeof IN_PROCESS>, []>();

  const read = (): Promise<unknown> =>
    readCatalogSourcesInDaemon(PARAMS, () => mockReadInProcess());

  /** A daemon session double; `query` answers with `answer`. */
  function session(
    answer: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): { client: unknown; query: jest.Mock } {
    const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
    return { client: { query, signal }, query };
  }

  function context(
    caller: CanopyHandlerContext['caller'],
  ): CanopyHandlerContext {
    return {
      requestId: 'catalog-source-route',
      metadata: {},
      signal: new AbortController().signal,
      caller,
    };
  }

  const WINDOW_CALLER = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.catalog.read'],
  } satisfies CanopyHandlerContext['caller'];

  /** The codes and reasons logged for in-process fallbacks. */
  const logged = (): unknown[] => mockWarn.mock.calls.map((call) => call[1]);

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    mockNoteFallback.mockReset();
    mockWarn.mockReset();
    mockReadInProcess.mockReset();
    mockReadInProcess.mockResolvedValue(IN_PROCESS);
    mockRefreshStates.length = 0;
    mockLatched = false;
    mockPlatform = 'darwin';
    mockDataDir = '/data';
    spies.push(
      jest
        .spyOn(paths, 'getDataDir')
        .mockImplementation((): string => mockDataDir),
      jest
        .spyOn(mutationHost, 'catalogRefreshState')
        .mockImplementation(
          (): { running: boolean; generation: number } =>
            mockRefreshStates.shift() ?? { running: false, generation: 0 },
        ),
      jest
        .spyOn(logging, 'logMainProcessWarn')
        .mockImplementation((message: string, detail?: unknown): void => {
          mockWarn(message, detail);
        }),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    mockPlatform = undefined;
    mockDataDir = '/data';
    mockRefreshStates.length = 0;
  });

  it('selects macOS and Linux only', () => {
    expect(DAEMON_CATALOG_SOURCE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: false,
    });
  });

  it.each(['darwin', 'linux'])(
    "answers with the daemon's sources on %s, on main's catalog read session",
    async (platform) => {
      mockPlatform = platform;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(read()).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.catalog.source.list',
        PARAMS,
      );
      expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:catalog-source-list',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.catalog.read'],
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockWarn).not.toHaveBeenCalled();
    },
  );

  it.each(['win32', 'freebsd'])(
    'reads in process on %s without asking the daemon',
    async (platform) => {
      mockPlatform = platform;
      await expect(read()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it('reads in process while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads in process while a refresh runs, without asking the daemon, and logs it', async () => {
    mockRefreshStates.push({ running: true, generation: 4 });
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      { code: 'refresh_running', reason: 'a catalog refresh is running' },
    ]);
  });

  it('drops an answer a refresh started or ended under and reads in process', async () => {
    mockRefreshStates.push(
      { running: false, generation: 4 },
      { running: true, generation: 5 },
    );
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).toHaveBeenCalled();
    expect(logged()).toEqual([
      { code: 'refresh_changed', reason: 'a catalog refresh started or ended' },
    ]);
  });

  it('reads in process for a data root main spells differently', async () => {
    mockDataDir = '/other-spelling/data';
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      { code: 'data_root_mismatch', reason: 'another data root spelling' },
    ]);
  });

  it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no trusted host'));
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'host_unavailable',
    );
    expect(logged()).toEqual([
      { code: 'daemon_unreachable', reason: 'host_unavailable' },
    ]);
  });

  it('reads in process when the daemon is found unreachable', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('refused'), 'connect_timeout'),
    );
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'connect_timeout',
    );
  });

  it('reads in process when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('socket closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'connection_lost',
    );
  });

  it.each(['not_found', 'capability_unavailable'] as const)(
    'reads in process on a %s refusal and logs it',
    async (kind) => {
      const daemon = session(() =>
        Promise.reject(
          new CanopyClientError({
            kind,
            message: 'declined',
            retry: { kind: 'never' },
          }),
        ),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(read()).resolves.toEqual(IN_PROCESS);
      expect(logged()).toEqual([{ code: 'daemon_declined', reason: kind }]);
    },
  );

  it('answers any other refusal without reading in process', async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.catalog.sourceUnavailable',
          message: 'The sources cannot be read right now.',
          retry: { kind: 'same_request' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    const refusal: unknown = await read().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CanopyOperationError);
    expect(refusal).toMatchObject({
      payload: { kind: 'unavailable', code: 'core.catalog.sourceUnavailable' },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
  });

  it('logs a fallback with its code and reason only, never the request or a path', async () => {
    mockDataDir = '/secret/data';
    await read();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [message, detail] = mockWarn.mock.calls[0] ?? [];
    expect(message).toBe('Catalog source list read in process');
    expect(detail).toEqual({
      code: 'data_root_mismatch',
      reason: 'another data root spelling',
    });
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('/secret');
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(
      'includeDisabled',
    );
  });

  describe('withDaemonCatalogSourceList', () => {
    const inProcess = jest.fn(
      (): Promise<typeof IN_PROCESS> => Promise.resolve(IN_PROCESS),
    );
    beforeEach(() => inProcess.mockClear());

    it("routes main's window caller to the daemon", async () => {
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(
        withDaemonCatalogSourceList(inProcess)(PARAMS, context(WINDOW_CALLER)),
      ).resolves.toEqual(ON_DAEMON);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it.each<[string, CanopyHandlerContext['caller']]>([
      [
        "a remote device's bridge",
        remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, [
          'core.catalog.read',
        ]),
      ],
      [
        "the agent tools' principal",
        {
          ...WINDOW_CALLER,
          principalId: 'desktop-file-comment-tools',
          clientInstanceId: 'desktop-main',
        },
      ],
      [
        'the local principal on another authority',
        { ...WINDOW_CALLER, authorityId: 'another-authority' },
      ],
    ])(
      'reads in process for %s, without asking the daemon',
      async (_name, caller) => {
        await expect(
          withDaemonCatalogSourceList(inProcess)(PARAMS, context(caller)),
        ).resolves.toEqual(IN_PROCESS);
        expect(mockGet).not.toHaveBeenCalled();
        expect(inProcess).toHaveBeenCalled();
      },
    );
  });
});

describe('catalog source list parity with Electron main (CAN-9057)', () => {
  type SourceListQuery = ReturnType<
    typeof CatalogRuntimeCatalogModule.createCoreCatalogSourceListQuery
  >;
  const fs = jest.requireActual<typeof CatalogFsModule>('node:fs');
  const os = jest.requireActual<typeof CatalogOsModule>('node:os');
  const path = jest.requireActual<typeof CatalogPathModule>('node:path');

  let root: string;
  let previousDataDir: string | undefined;
  // These stand in for what Electron main's plugin service reaches beyond the
  // plugin cache, while this block loads it.
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '../../ipc/register',
    '../../lib/git',
    '../../plugins/invocable-inventory-service',
    '../../agents/claude-process-host-runner',
    '../../plugins/codex-plugin-materialization-runner',
    '../../plugins/codex-marketplace-service',
    '../../plugins/plugin-service',
  ];

  let logging: typeof CatalogLoggingModule;
  let e2eGate: typeof CatalogE2eGateModule;
  let preferencesStore: typeof CatalogPreferencesModule;
  const spies: jest.SpyInstance[] = [];
  let pluginService: typeof CatalogPluginServiceModule;
  let createCoreCatalogSourceListQuery: typeof CatalogRuntimeCatalogModule.createCoreCatalogSourceListQuery;
  let createDesktopCatalogHost: typeof CatalogHostModule.createDesktopCatalogHost;
  let listDaemonCatalogSources: typeof CatalogDaemonModule.listDaemonCatalogSources;
  let readPluginCatalogAsync: typeof CatalogReadHealthModule.readPluginCatalogAsync;
  let DEFAULT_PREFERENCES: typeof CatalogPreferenceDefaultsModule.DEFAULT_PREFERENCES;

  // Electron main's host loads the plugin service lazily; load it once up front.
  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: jest.fn(),
      getElectronDaemonFilesContext: jest.fn(),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => false,
        noteFallback: (): void => undefined,
      }),
    }));
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: jest.fn(),
    }));
    jest.doMock('../../lib/git', () => ({
      cloneRepo: jest.fn(),
      getHeadCommitSha: jest.fn(),
      getRemoteHeadCommitSha: jest.fn(),
    }));
    jest.doMock('../../plugins/invocable-inventory-service', () => ({
      refreshInvocableInventoryAfterMutation: jest.fn(),
    }));
    jest.doMock('../../agents/claude-process-host-runner', () => ({
      runClaudeCliProcessOffMain: jest.fn(),
    }));
    jest.doMock('../../plugins/codex-plugin-materialization-runner', () => ({
      materializeCodexPluginsOffMain: jest.fn(),
    }));
    jest.doMock('../../plugins/codex-marketplace-service', () => ({
      isStructuralCodexMarketplaceFailure: jest.fn(),
      addCodexMarketplace: jest.fn(),
      removeCodexMarketplace: jest.fn(),
      resolveCodexPluginInstallRoots: jest.fn(),
      upgradeCodexMarketplace: jest.fn(),
      installCodexPlugin: jest.fn(),
      uninstallCodexPlugin: jest.fn(),
      readCodexMarketplaceInstallMetadata: jest.fn(),
      listCodexPlugins: jest.fn(),
      refreshCuratedCodexPlugins: jest.fn(),
    }));
    await jest.isolateModulesAsync(async () => {
      logging = await import('../../lib/main-process-logging');
      e2eGate = await import('../../lib/e2e-gate');
      preferencesStore = await import('../../lib/preferences-store');
      pluginService = await import('../../plugins/plugin-service');
      ({ createCoreCatalogSourceListQuery } =
        await import('@canopy/core-runtime/node/catalog'));
      ({ createDesktopCatalogHost } = await import('../core-catalog-host'));
      ({ listDaemonCatalogSources } =
        await import('../../../../../core-daemon/src/catalog-source-list'));
      ({ readPluginCatalogAsync } =
        await import('@canopy/execution-engine/node/plugins/catalog-read-health'));
      ({ DEFAULT_PREFERENCES } =
        await import('@canopy/desktop-shared/node/preferences/defaults'));
    });
    // The host imports the plugin service when it lists sources, after the
    // isolated load; hand it this block's copy.
    jest.doMock('../../plugins/plugin-service', () => pluginService);
  }, 60_000);

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-sources-')),
    );
    previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    spies.push(
      jest
        .spyOn(logging, 'logMainProcessWarn')
        .mockImplementation((): void => undefined),
      jest.spyOn(e2eGate, 'isE2eBuild').mockReturnValue(true),
      jest
        .spyOn(preferencesStore, 'readPreferencesFile')
        .mockResolvedValue({ ...DEFAULT_PREFERENCES }),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  const CHECKED = '2026-12-01T00:00:00.000Z';

  function status(
    provider: 'claude' | 'codex',
    accepted: boolean,
    lastCheckedAt: string,
  ): Record<string, unknown> {
    return {
      provider,
      state: accepted ? 'valid' : 'invalid',
      accepted,
      pluginCount: accepted ? 1 : 0,
      lastCheckedAt,
    };
  }

  function plugin(marketplaceId: string, version: string): unknown {
    const sourcePath = path.join(root, 'plugin-cache', marketplaceId, 'p');
    return {
      name: 'p',
      marketplaceId,
      sourcePath,
      version,
      providerSupport: { claude: 'native', codex: 'none' },
      facets: {
        claude: {
          name: 'p',
          sourcePath,
          installLocation: sourcePath,
          provider: 'claude',
          mode: 'native',
        },
      },
    };
  }

  function marketplace(
    id: string,
    fields: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id,
      name: `${id} name`,
      sourceType: 'github',
      sourceUrl: `https://github.com/owner/${id}`,
      installLocation: path.join(root, 'marketplaces', id),
      pluginCount: 1,
      validProviders: ['claude'],
      providerStatus: {
        claude: status('claude', true, CHECKED),
        codex: status('codex', false, ''),
      },
      plugins: [plugin(id, '1.0.0')],
      ...fields,
    };
  }

  const marketplaces = (): unknown[] => [
    marketplace('builtin', { builtIn: true, sourceType: 'builtin' }),
    marketplace('curated', { curated: true, sourceType: 'curated' }),
    marketplace('url'),
    marketplace('git-suffix', {
      sourceUrl: 'https://www.github.com/owner/two.git/tree/main',
    }),
    marketplace('shorthand', { sourceUrl: 'owner/three' }),
    marketplace('dot-git', { sourceUrl: 'https://github.com/owner/five.git' }),
    marketplace('http', { sourceUrl: 'http://github.com/owner/six' }),
    marketplace('trailing-path', {
      sourceUrl: 'https://github.com/owner/seven/tree/main',
    }),
    marketplace('padded', { sourceUrl: '  https://github.com/owner/eight  ' }),
    marketplace('upper-host', { sourceUrl: 'HTTPS://GitHub.com/owner/nine' }),
    marketplace('deep-shorthand', { sourceUrl: 'owner/ten/extra' }),
    marketplace('other-host', { sourceUrl: 'https://gitlab.com/owner/four' }),
    marketplace('directory', {
      sourceType: 'directory',
      sourceUrl: '/plugins',
    }),
    marketplace('canopy-chat-plugins'),
    marketplace('disabled', {
      validProviders: [],
      providerStatus: {
        claude: status('claude', false, CHECKED),
        codex: status('codex', false, '2026-12-02T00:00:00.000Z'),
      },
    }),
    marketplace('codex-only', {
      validProviders: ['codex'],
      providerStatus: {
        claude: status('claude', false, ''),
        codex: status('codex', true, ''),
      },
    }),
  ];

  function writeCache(value: unknown): void {
    fs.writeFileSync(
      path.join(root, 'plugins-cache.json'),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }

  const inProcess = (): SourceListQuery =>
    createCoreCatalogSourceListQuery(createDesktopCatalogHost());
  const daemon = (): SourceListQuery =>
    createCoreCatalogSourceListQuery({
      listSources: () => listDaemonCatalogSources(root),
    });

  type Params = Parameters<SourceListQuery>[0];
  type Context = Parameters<SourceListQuery>[1];
  const CONTEXT: Context = {
    requestId: 'catalog-source-golden',
    metadata: {},
    signal: new AbortController().signal,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'catalog-source-golden',
      authorityId: 'authority',
      interfaceKind: 'desktop',
      grants: ['core.catalog.read'],
    },
  };

  async function answer(
    query: SourceListQuery,
    params: Params,
  ): Promise<unknown> {
    return Promise.resolve(query(params, CONTEXT)).then(
      (result) => ({ result }),
      (error: unknown) => {
        const refused: unknown = Reflect.get(Object(error), 'payload');
        return { refused };
      },
    );
  }

  /** Every file under `dir` with its size and modification time. */
  function tree(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map((relative) => {
        const stat = fs.statSync(path.join(dir, relative));
        return `${relative} ${stat.isDirectory() ? 'dir' : stat.size} ${stat.mtimeMs}`;
      })
      .sort();
  }

  const settleLeaseFlush = (): Promise<void> =>
    new Promise((done) => setTimeout(done, 300));

  describe('core.catalog.source.list on the daemon matches Electron main (CAN-9057)', () => {
    it.each<[string, Params]>([
      ['no filter', {}],
      ['disabled sources too', { includeDisabled: true }],
      ['codex sources', { providers: ['codex'] }],
      [
        'claude sources with disabled',
        { providers: ['claude'], includeDisabled: true },
      ],
      ['a workspace scope', { scope: { workspaceId: 'workspace' } }],
      ['a worktree scope (refused)', { scope: { worktreeId: 'worktree' } }],
    ])('answers the same rows and revision: %s', async (_name, params) => {
      writeCache({
        version: 2,
        lastRefreshed: CHECKED,
        marketplaces: marketplaces(),
      });
      const main = await answer(inProcess(), params);
      expect(await answer(daemon(), params)).toEqual(main);
    });

    it('lists each expressible GitHub locator through the shared parser, and omits the legacy chat marketplace, unparsable and non-GitHub sources', async () => {
      writeCache({
        version: 2,
        lastRefreshed: CHECKED,
        marketplaces: marketplaces(),
      });
      const { sources } = await daemon()({ includeDisabled: true }, CONTEXT);
      expect(
        sources.map((source) => [source.sourceId, source.locator]),
      ).toEqual([
        ['builtin', { kind: 'builtin', builtinId: 'builtin' }],
        ['curated', { kind: 'curated', catalogId: 'curated' }],
        ['url', { kind: 'git', repository: 'owner/url', ref: null }],
        ['git-suffix', { kind: 'git', repository: 'owner/two', ref: null }],
        ['shorthand', { kind: 'git', repository: 'owner/three', ref: null }],
        ['dot-git', { kind: 'git', repository: 'owner/five', ref: null }],
        ['http', { kind: 'git', repository: 'owner/six', ref: null }],
        [
          'trailing-path',
          { kind: 'git', repository: 'owner/seven', ref: null },
        ],
        ['padded', { kind: 'git', repository: 'owner/eight', ref: null }],
        ['upper-host', { kind: 'git', repository: 'owner/nine', ref: null }],
        ['disabled', { kind: 'git', repository: 'owner/disabled', ref: null }],
        [
          'codex-only',
          { kind: 'git', repository: 'owner/codex-only', ref: null },
        ],
      ]);
      expect(
        sources.every((source) => source.lastRefresh.state !== 'running'),
      ).toBe(true);
    });

    it.each<[string, unknown]>([
      ['an absent cache', undefined],
      ['a damaged cache', '{"version": 2, "marketplaces": ['],
      [
        'a newer cache',
        { version: 3, lastRefreshed: CHECKED, marketplaces: [] },
      ],
    ])('answers alike for %s', async (_name, value) => {
      if (value !== undefined) writeCache(value);
      const main = await answer(inProcess(), {});
      expect(await answer(daemon(), {})).toEqual(main);
    });

    it('refuses a legacy cache alike, as unavailable, naming no path', async () => {
      writeCache({
        version: 1,
        lastRefreshed: CHECKED,
        marketplaces: [
          {
            id: 'm',
            name: 'm',
            description: '',
            sourceType: 'github',
            sourceUrl: 'https://github.com/owner/m',
            installLocation: path.join(root, 'm'),
            lastUpdated: CHECKED,
            pluginCount: 0,
            plugins: [],
          },
        ],
      });
      const main = await answer(inProcess(), {});
      expect(main).toMatchObject({
        refused: {
          kind: 'unavailable',
          code: 'core.catalog.sourceUnavailable',
        },
      });
      const refused = await answer(daemon(), {});
      expect(refused).toEqual(main);
      expect(JSON.stringify(refused)).not.toContain(root);
    });

    it('writes nothing under the data root and publishes no reader lease', async () => {
      writeCache({
        version: 2,
        lastRefreshed: CHECKED,
        marketplaces: marketplaces(),
      });
      const before = tree(root);
      for (let read = 0; read < 3; read += 1) await daemon()({}, CONTEXT);
      writeCache({
        version: 2,
        lastRefreshed: '2026-12-03T00:00:00.000Z',
        marketplaces: marketplaces(),
      });
      const rewritten = tree(root);
      await daemon()({}, CONTEXT);
      await settleLeaseFlush();
      expect(tree(root)).toEqual(rewritten);
      expect(
        before.some((entry) => entry.startsWith('plugin-copy-readers')),
      ).toBe(false);
      expect(fs.existsSync(path.join(root, 'plugin-copy-readers'))).toBe(false);
    });

    it("publishes a reader lease for the same cache through Electron main's observing read", async () => {
      writeCache({
        version: 2,
        lastRefreshed: '2026-12-04T00:00:00.000Z',
        marketplaces: marketplaces(),
      });
      await readPluginCatalogAsync(path.join(root, 'plugins-cache.json'));
      await settleLeaseFlush();
      expect(
        fs.readdirSync(path.join(root, 'plugin-copy-readers')).length,
      ).toBeGreaterThan(0);
    });
  });
});

describe('code-graph build route outcomes (CAN-5093)', () => {
  async function settle(
    selected: boolean,
    inDaemon: () => Promise<string>,
    inProcess: () => Promise<string>,
  ): Promise<{ outcomes: DaemonCodeGraphRouteOutcome[]; error: unknown }> {
    const outcomes: DaemonCodeGraphRouteOutcome[] = [];
    let error: unknown;
    try {
      await withDaemonCodeGraphRoute(
        selected,
        () => onDaemonCodeGraphRoute(inDaemon, inProcess),
        (outcome) => outcomes.push(outcome),
      );
    } catch (thrown) {
      error = thrown;
    }
    return { outcomes, error };
  }
  const failed = new Error('build failed');

  it('reports a served build once', async () => {
    const run = await settle(
      true,
      () => Promise.resolve('daemon'),
      () => Promise.resolve('local'),
    );
    expect(run).toEqual({ outcomes: ['served'], error: undefined });
  });

  it('reports a build the daemon refused once, and still throws', async () => {
    const run = await settle(
      true,
      () => Promise.reject(failed),
      () => Promise.resolve('local'),
    );
    expect(run).toEqual({ outcomes: ['refused'], error: failed });
  });

  it('reports a fallback once when the in-process build then fails', async () => {
    const run = await settle(
      true,
      () => Promise.reject(mockUnreachable),
      () => Promise.reject(failed),
    );
    expect(run).toEqual({ outcomes: ['fallback'], error: failed });
  });

  it('reports a selected route nothing took, and nothing for an unselected one', async () => {
    const outcomes: DaemonCodeGraphRouteOutcome[] = [];
    await expect(
      withDaemonCodeGraphRoute(
        true,
        () => Promise.reject(failed),
        (outcome) => outcomes.push(outcome),
      ),
    ).rejects.toBe(failed);
    await withDaemonCodeGraphRoute(
      false,
      () => Promise.resolve('local'),
      (outcome) => outcomes.push(outcome),
    );
    expect(outcomes).toEqual(['not_dispatched']);
  });
});

// A window's direct grant to a daemon terminal goes with a local close even
// when the daemon client can't open, as during lease recovery; a paired
// close's waits for its send-time check (CAN-9030).
describe('daemon terminal closes revoke window grants (CAN-9030)', () => {
  it('revokes the grant on a local close whose daemon client fails to open, and not on a paired one', async () => {
    const failed = new Error('lease recovery');
    let transport: CoreRuntimeTerminal.RemoteTerminalTransport | undefined;
    let revoke: jest.SpyInstance | undefined;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (): Promise<never> => Promise.reject(failed),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'golden-authority' }),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => false,
          noteFallback: (): void => undefined,
        }),
      }));
      // The route's own transport, as it hands it to the daemon terminals.
      jest.doMock('@canopy/core-runtime/node/terminal', () => ({
        ...jest.requireActual<typeof CoreRuntimeTerminal>(
          '@canopy/core-runtime/node/terminal',
        ),
        RemoteTerminals: class {
          public constructor(options: {
            transport: CoreRuntimeTerminal.RemoteTerminalTransport;
          }) {
            transport = options.transport;
          }
          public outputDemandChanged(): void {}
        },
      }));
      const route = await import('../../terminal/daemon-terminal-route');
      revoke = jest.spyOn(route.terminalWindowAdmission, 'revokeTerminal');
      route.getDaemonTerminals();
    });
    try {
      if (!transport || !revoke) throw new Error('route not composed');
      await expect(transport.kill({ terminalId: 'local-shell' })).rejects.toBe(
        failed,
      );
      expect(revoke.mock.calls).toEqual([['local-shell']]);
      revoke.mockClear();
      await expect(
        transport.kill({ terminalId: 'paired-shell' }, (): boolean => true),
      ).rejects.toBe(failed);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      revoke?.mockRestore();
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('@canopy/core-runtime/node/terminal');
    }
  });
});

import type * as CaptureElectronMainModule from '@canopy/desktop-instrumentation/electron/main';

// CAN-9488: restored from ba690578057^1 (packages/desktop-instrumentation/src/__tests__/electron-main-capture-golden.test.ts).
describe('Electron-main PostHog capture (CAN-4179)', () => {
  type Main = typeof CaptureElectronMainModule;

  interface Capture {
    distinctId: string;
    event: string;
    properties?: Record<string, unknown>;
  }

  const mockCapture = jest.fn<void, [Capture]>();
  const mockCaptureException = jest.fn<
    void,
    [unknown, string | undefined, Record<string, unknown>, string?]
  >();
  const mockFlush = jest.fn<Promise<void>, []>();
  const mockShutdown = jest.fn<Promise<void>, [number]>();
  const mockConstructor = jest.fn<object, [string, Record<string, unknown>]>(
    () => ({
      capture: mockCapture,
      captureException: mockCaptureException,
      flush: mockFlush,
      shutdown: mockShutdown,
      on: jest.fn(),
    }),
  );
  jest.mock('posthog-node', () => ({ PostHog: mockConstructor }), {
    virtual: true,
  });

  interface Recorded {
    readonly options: Record<string, unknown> | undefined;
    readonly captures: Capture[];
    readonly exceptions: {
      error: unknown;
      properties?: Record<string, unknown>;
    }[];
    readonly flushes: number;
    readonly shutdowns: number;
  }

  const recorded: Recorded = {
    get options() {
      return mockConstructor.mock.calls.at(-1)?.[1];
    },
    get captures() {
      return mockCapture.mock.calls.map(([message]) => message);
    },
    get exceptions() {
      return mockCaptureException.mock.calls.map(([error, , properties]) => ({
        error,
        properties,
      }));
    },
    get flushes() {
      return mockFlush.mock.calls.length;
    },
    get shutdowns() {
      return mockShutdown.mock.calls.length;
    },
  };

  const ANON = '11111111-2222-4333-8444-555555555555';
  const EPOCH_KEY = '__canopy_operation_epoch';
  const SENTINELS = [
    '/Users/sentinel-user/secret-project',
    'sentinel.person@example.com',
    'sk-sentinel0123456789abcdef0123456789',
    'Sentinel prompt: summarise my private notes',
    'https://example.com/callback?code=sentinel-code',
  ];
  const ALL_ON = { events: true, errors: true, launchEvents: true };
  const ALL_OFF = { events: false, errors: false, launchEvents: false };

  let current: Main | undefined;

  beforeEach(() => {
    jest.resetModules();
    for (const mock of [mockConstructor, mockCapture, mockCaptureException])
      mock.mockClear();
    mockFlush.mockReset().mockResolvedValue(undefined);
    mockShutdown.mockReset().mockResolvedValue(undefined);
    Object.assign(globalThis, {
      __CANOPY_MAIN_BYTECODE_CHUNK_ID__: undefined,
      __CANOPY_MAIN_FALLBACK_CHUNK_ID__: undefined,
      __CANOPY_POSTHOG_ENABLED__: true,
      __CANOPY_POSTHOG_PROJECT_KEY__: 'phc_sentinel_project',
      __CANOPY_POSTHOG_HOST__: 'http://127.0.0.1:18763',
      __CANOPY_APP_VERSION__: '1.2.3',
      __CANOPY_BRAND_ID__: 'canopy',
      __CANOPY_RELEASE_FLAVOR__: 'rc',
    });
  });

  afterEach(() => {
    current?.disposeMainAppErrorHandler();
    current = undefined;
    jest.restoreAllMocks();
    Object.assign(globalThis, {
      __CANOPY_POSTHOG_ENABLED__: false,
      __CANOPY_POSTHOG_PROJECT_KEY__: '',
      __CANOPY_POSTHOG_HOST__: 'https://us.i.posthog.com',
      __CANOPY_APP_VERSION__: undefined,
      __CANOPY_BRAND_ID__: undefined,
      __CANOPY_RELEASE_FLAVOR__: undefined,
    });
  });

  // Not async: requireActual is synchronous, and the restored rows still `await load()`.
  function load(): Promise<{ main: Main; recorded: Recorded }> {
    current = jest.requireActual<Main>(
      '@canopy/desktop-instrumentation/electron/main',
    );
    return Promise.resolve({ main: current, recorded });
  }

  function productOperation(main: Main): void {
    main.startDesktopOperation('canopy.git_commit');
    main.succeedDesktopOperation('canopy.git_commit');
  }

  function events(recorded: Recorded): string[] {
    return recorded.captures.map((capture) => capture.event);
  }

  function accountSource(domain: string | null): {
    getSnapshot(): Promise<string | null>;
    onSnapshotChanged(listener: (domain: string | null) => void): () => void;
  } {
    return {
      getSnapshot: () => Promise.resolve(domain),
      onSnapshotChanged: () => () => undefined,
    };
  }

  it('refuses an anonymous id that is not a v4 UUID and starts no client', async () => {
    const { main, recorded } = await load();
    const result = await main.initializePostHogMain(() =>
      Promise.resolve('not-a-uuid'),
    );
    expect(result).toMatchObject({
      enabled: false,
      reason: 'anonymous_id_unavailable',
    });
    expect(recorded.options).toBeUndefined();
  });

  it('builds the SDK client with the pinned batching and no exception autocapture', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(recorded.options).toMatchObject({
      flushAt: 20,
      flushInterval: 5_000,
      requestTimeout: 5_000,
      disableCompression: true,
      enableExceptionAutocapture: false,
      isServer: false,
    });
  });

  it('captures with the anonymous id as distinctId and never identifies the person', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    main.captureDesktopPostHogEvent('desktop:sentinel_event');
    const captured = recorded.captures.find(
      (c) => c.event === 'desktop:sentinel_event',
    );
    expect(captured?.distinctId).toBe(ANON);
    expect(captured?.properties).toMatchObject({
      distinct_id: ANON,
      $is_identified: false,
    });
  });

  it('carries no path, email, token or prompt sentinel from the context into any SDK call', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const secrets = SENTINELS.slice(0, 4);
    main.captureDesktopPostHogEvent('desktop:sentinel_event', {
      path: SENTINELS[0],
      email: SENTINELS[1],
      token: SENTINELS[2],
      prompt: SENTINELS[3],
    });
    main.captureDesktopInstrumentationError(new Error(secrets.join(' ')), {
      context: { path: SENTINELS[0] },
    });
    const sent = JSON.stringify([
      recorded.captures,
      recorded.exceptions.map((e) => e.properties),
    ]);
    for (const sentinel of secrets) expect(sent).not.toContain(sentinel);
  });

  it('drops queued product operations when events narrow before init', async () => {
    const { main, recorded } = await load();
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    main.setDesktopPostHogCapturePolicy({
      events: false,
      errors: true,
      launchEvents: true,
    });
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(events(recorded)).not.toContain('git:commit_create');
  });

  it('captures nothing for product operations while events are off', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_OFF);
    expect(main.isDesktopPostHogOperationCaptureEnabled()).toBe(false);
    mockCapture.mockClear();
    productOperation(main);
    expect(recorded.captures).toEqual([]);
  });

  it('drops a batch captured before events narrowed, at delivery, by its epoch', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    const stale = recorded.captures.find(
      (c) => c.event === 'git:commit_create',
    );
    expect(stale?.properties?.[EPOCH_KEY]).toEqual(expect.any(Number));
    main.setDesktopPostHogCapturePolicy({
      events: false,
      errors: true,
      launchEvents: true,
    });
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}'));
    const send = recorded.options?.fetch as (
      url: string,
      init: RequestInit & { method: 'POST' },
    ) => Promise<Response>;
    await send('http://127.0.0.1:18763/batch/', {
      method: 'POST',
      body: JSON.stringify({
        batch: [{ event: stale?.event, properties: stale?.properties }],
      }),
    });
    expect(network).not.toHaveBeenCalled();
  });

  it('drops errors and clears buffered exceptions while error reports are off', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.captureDesktopInstrumentationError(new Error('buffered'));
    main.setDesktopPostHogCapturePolicy({
      events: true,
      errors: false,
      launchEvents: true,
    });
    main.captureDesktopInstrumentationError(new Error('while-off'));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    expect(recorded.exceptions).toHaveLength(0);
  });

  it('publishes the account as an email domain only, when events are on', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(
      () => Promise.resolve(ANON),
      accountSource('Example.COM'),
    );
    expect(await main.getDesktopPostHogEmailDomain()).toBe('example.com');
    expect(events(recorded)).not.toContain('$set');
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const set = recorded.captures.find((c) => c.event === '$set');
    expect(set?.properties).toMatchObject({
      email_domain: 'example.com',
      $set: { email_domain: 'example.com' },
    });
    expect(JSON.stringify(recorded.captures)).not.toContain('@');
  });

  it('strips the query from a URL value in the capture context', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    main.captureDesktopPostHogEvent('desktop:sentinel_event', {
      callback: SENTINELS[4],
    });
    main.captureDesktopInstrumentationError(new Error('url-query'), {
      context: { callback: SENTINELS[4] },
    });
    const captured = recorded.captures.find(
      (c) => c.event === 'desktop:sentinel_event',
    );
    expect(captured?.properties?.callback).toBe('https://example.com/callback');
    expect(recorded.exceptions.at(-1)?.properties?.callback).toBe(
      'https://example.com/callback',
    );
    expect(
      JSON.stringify([mockCapture.mock.calls, mockCaptureException.mock.calls]),
    ).not.toContain('sentinel-code');
  });
});
