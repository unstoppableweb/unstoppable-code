const startDesktopOperation = jest.fn();
const succeedDesktopOperation = jest.fn();

jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<object>('@canopy/desktop-instrumentation/node'),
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
import type * as McpServerStoredSecretsModule from '../../lib/stored-secrets';
import type * as McpServerConfigFormatModule from '../../mcp/config-repository-format';
import type * as McpServerConnectionStatusModule from '../../mcp/connection-status';
import type * as McpServerToolDiscoveryModule from '../../mcp/tool-discovery';
import type * as McpConnectionsModule from '../../canopy-cloud/mcp-connections';
import type * as McpServerDaemonRouteModule from '../../lib/daemon-mcp-server-route';
import type * as WorktreeReadsRouteModule from '../daemon-worktree-read-route';
import type * as WorktreeReadsW5GateModule from '../../lib/w5-flip-gate';
import type * as PluginCatalogStoreModule from '../../plugins/plugin-catalog-store';
import type * as PluginWriteRouteForTokenModule from '../../lib/daemon-plugin-write-route';
import type { CanopyOperationError as CanopyOperationErrorForToken } from '@canopy/core-runtime/runtime/errors';
import type * as ConfigUpdateRouteModule from '../daemon-config-update-route';
import type * as InvocableInventoryServiceModule from '../../plugins/invocable-inventory-service';
import type * as InvocableInventoryRouteModule from '../../lib/daemon-invocable-inventory-route';
import type * as PluginReadServiceModule from '../../plugins/plugin-service';
import type * as PluginReadRowsModule from '../../services/catalog-account-mcp-rows';
import type * as PluginReadProtocolModule from '@canopy/protocol/canopy-core';
import type * as AgentProvidersRouteModule from '../../agent-providers/daemon-agent-providers-route';
import type * as TelemetrySharingRouteModule from '../../lib/daemon-telemetry-sharing-route';
import type * as UiDataSharingFeaturesModule from '@canopy/ui-shared/lib/data-sharing-features';

// Every isolated route uses the real, immutable protocol definitions. Share
// that schema graph across registries: retaining a copy per route exhausts
// the Jest worker heap before this golden can finish. No schema is stubbed.
const protocol = jest.requireActual<typeof MemoryReadsProtocolModule>(
  '@canopy/protocol/canopy-core',
);
jest.doMock('@canopy/protocol/canopy-core', () => protocol);
// Main-process modules also import the core subpath directly; share it too so
// each isolated route does not rebuild the whole core schema graph.
const protocolCore = jest.requireActual<object>(
  '@canopy/protocol/canopy-core/core',
);
jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

const emptyModule = (): object => ({});

/**
 * Unmocks a path given to `jest.doMock`. Jest (jest-runtime 30) keeps a
 * path's factory until the path is mocked again: `jest.dontMock()` and
 * `jest.resetModules()` leave it. A factory made beside an isolated load
 * closes over that scope, pinning the loaded module graph until the worker
 * runs out of heap. Swapping in a factory that holds nothing lets it go.
 */
function forgetDoMock(modulePath: string): void {
  jest.doMock(modulePath, emptyModule);
  jest.dontMock(modulePath);
}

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
    for (const name of MOCKED) forgetDoMock(name);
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
  const UNAVAILABLE_LOG = '[hook-source-reads] unavailable';

  /** The one fallback log line: its reason and code, never a message. */
  function expectFallbackLog(fields: Record<string, string>): void {
    expect(mockLogWarn.mock.calls).toEqual([[FALLBACK_LOG, fields]]);
  }

  /** The one fail-closed log line: its reason and code, never a message. */
  function expectUnavailableLog(fields: Record<string, string>): void {
    expect(mockLogWarn.mock.calls).toEqual([[UNAVAILABLE_LOG, fields]]);
  }

  /** A selected read that fails closed reads nothing in process (CAN-9913 PR 7.11d). */
  async function expectUnavailable(): Promise<void> {
    await expect(read()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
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

  it('selects all platforms', () => {
    expect(DAEMON_HOOK_SOURCE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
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

  it('reads in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('throws unavailable while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expectUnavailable();
    expect(mockGet).not.toHaveBeenCalled();
    expectUnavailableLog({ reason: 'latched' });
  });

  it('throws unavailable when the daemon is unreachable, and notes the fallback', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expectUnavailable();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'connection_lost',
    );
    expectUnavailableLog({ reason: 'connection_lost' });
  });

  it('throws unavailable when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expectUnavailable();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'host_unavailable',
    );
    expectUnavailableLog({ reason: 'host_unavailable' });
  });

  it('throws unavailable when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expectUnavailable();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'hook_source_reads',
      'connection_lost',
    );
    expectUnavailableLog({ reason: 'connection_lost' });
  });

  it('throws unavailable when the daemon refuses the read for a lapsed lease, and logs it', async () => {
    const daemon = session(refusedWith('not_found'));
    mockGet.mockResolvedValue({ client: daemon.client });
    await expectUnavailable();
    expect(daemon.query).toHaveBeenCalledTimes(1);
    expect(mockNoteFallback).not.toHaveBeenCalled();
    expectUnavailableLog({ reason: 'lease_lapsed', code: 'not_found' });
    expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain('refused:');
  });

  it.each<[string, string, string | undefined, string, string]>([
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

import type * as DetectedPlanRouteModule from '../../lib/daemon-plan-detected-route';
import type * as DetectedPlanCoreClient from '@canopy/core-client';
import type * as DetectedPlanCorePlatform from '@canopy/core-platform';
import type * as DetectedPlanCoreRuntime from '@canopy/core-runtime';
import type * as DetectedPlanElectronDaemonConnection from '../electron-daemon-connection';
import type * as DetectedPlanElectronDaemonHealth from '../electron-daemon-health';
import type * as DetectedPlanPersistence from '../../lib/detected-plan-persistence';
import type { DetectedPlanEntry as DetectedPlanEntryShape } from '@canopy/desktop-shared/types';

/**
 * Electron main lists a scope's detected plans on its daemon plan read
 * session on macOS, Linux and Windows. A host the table doesn't list reads in
 * process. On a selected host a daemon latched or found unreachable (its host
 * setup included), a session that closes under the read and a read refused
 * for a lapsed lease fail closed as `unavailable` / `same_request` and read
 * nothing in process (CAN-9913 PR 7.9o); any other refusal is the answer.
 */
describe('daemon detected-plan list route fails closed (CAN-9913 PR 7.9o)', () => {
  type RouteModule = typeof DetectedPlanRouteModule;

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockReadInProcess = jest.fn<
    Promise<DetectedPlanEntryShape[]>,
    [string, string]
  >();
  let mockLatched = false;
  let mockPlatform = 'darwin';

  let CanopyClientError: typeof DetectedPlanCoreClient.CanopyClientError;
  let coreRuntime: typeof DetectedPlanCoreRuntime;
  let markUnreachable: typeof DetectedPlanElectronDaemonConnection.markUnreachable;
  let DAEMON_PLAN_DETECTED_READ_PLATFORMS: RouteModule['DAEMON_PLAN_DETECTED_READ_PLATFORMS'];
  let readDetectedPlansInDaemon: RouteModule['readDetectedPlansInDaemon'];
  const MOCKED = [
    '../electron-daemon-access',
    '../../lib/detected-plan-persistence',
  ] as const;
  let health: typeof DetectedPlanElectronDaemonHealth;
  let platform: typeof DetectedPlanCorePlatform;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock(
      '../../lib/detected-plan-persistence',
      (): Pick<typeof DetectedPlanPersistence, 'readDetectedPlans'> => ({
        readDetectedPlans: (projectId: string, worktreeId: string) =>
          mockReadInProcess(projectId, worktreeId),
      }),
    );
    await jest.isolateModulesAsync(async () => {
      health = await import('../electron-daemon-health');
      platform = await import('@canopy/core-platform');
      coreRuntime = await import('@canopy/core-runtime');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({ DAEMON_PLAN_DETECTED_READ_PLATFORMS, readDetectedPlansInDaemon } =
        await import('../../lib/daemon-plan-detected-route'));
    });
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockNoteFallback.mockReset();
    mockReadInProcess.mockReset().mockResolvedValue([IN_PROCESS_ENTRY]);
    mockLatched = false;
    mockPlatform = 'darwin';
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
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  function entry(id: string): DetectedPlanEntryShape {
    return {
      id,
      sourceRepoId: 'repo-1',
      sourceFilePath: `plans/${id}.md`,
      status: 'detected',
      bannerSeen: false,
      detectedInChatId: 'chat-1',
      detectedAt: '2026-12-11T00:00:00.000Z',
    };
  }
  const IN_PROCESS_ENTRY = entry('in-process');
  const ON_DAEMON_ENTRY = entry('on-daemon');

  const read = (): Promise<DetectedPlanEntryShape[]> =>
    readDetectedPlansInDaemon('proj-1', 'wt-1');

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

  /** A selected read that fails closed reads nothing in process. */
  async function expectUnavailable(): Promise<void> {
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
  }

  /**
   * A plan read session as the connections cache hands it out: its client
   * getter throws once the session closes, like the real one, so a read that
   * touches a closed session's getters fails.
   */
  function closable(
    client: unknown,
    onClose: () => void = (): void => undefined,
  ): { lease: () => unknown; close: jest.Mock } {
    let closed = false;
    const close = jest.fn(() => {
      closed = true;
      onClose();
      return Promise.resolve();
    });
    const lease = (): unknown => ({
      get client(): unknown {
        if (closed) throw new Error('plan read session closed');
        return client;
      },
      close,
    });
    return { lease, close };
  }

  it('selects all platforms', () => {
    expect(DAEMON_PLAN_DETECTED_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
    'lists on the daemon session on %s, with only the plan read grant',
    async (host) => {
      mockPlatform = host;
      const daemon = session(() =>
        Promise.resolve({ detected: [ON_DAEMON_ENTRY] }),
      );
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(read()).resolves.toEqual([ON_DAEMON_ENTRY]);
      expect(daemon.query).toHaveBeenCalledWith('core.plan.detected.list', {
        scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
      });
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:plan-detected-reads',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.plan.read'],
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
    },
  );

  it("releases the pending list request once the caller's signal aborts, without a lease recovery", async () => {
    // As the client does: an aborted call's request is dropped and refused.
    const query = jest.fn(
      (
        _operation: string,
        _params: unknown,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(
              new CanopyClientError({
                kind: 'cancelled',
                message: 'The request was cancelled.',
                retry: { kind: 'never' },
              }),
            );
          });
        }),
    );
    const close = jest.fn(() => Promise.resolve());
    mockGet.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
      close,
    } as never);
    const reconcile = new AbortController();
    const reading = readDetectedPlansInDaemon(
      'proj-1',
      'wt-1',
      reconcile.signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(query).toHaveBeenCalledWith(
      'core.plan.detected.list',
      { scope: { projectId: 'proj-1', worktreeId: 'wt-1' } },
      { signal: reconcile.signal },
    );
    reconcile.abort();
    await expect(reading).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockReadInProcess).not.toHaveBeenCalled();
  });

  it('reads in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(read()).resolves.toEqual([IN_PROCESS_ENTRY]);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockReadInProcess).toHaveBeenCalledWith('proj-1', 'wt-1');
  });

  it('throws unavailable while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expectUnavailable();
    expect(mockFilesContext).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('throws unavailable when the daemon is unreachable, and notes the outage', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expectUnavailable();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'plan_reads',
      'connection_lost',
    );
  });

  it('throws unavailable when the daemon host cannot be set up, and notes the outage', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expectUnavailable();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'plan_reads',
      'host_unavailable',
    );
  });

  it('throws unavailable when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expectUnavailable();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'plan_reads',
      'connection_lost',
    );
  });

  it('throws unavailable when the daemon refuses the list for a lapsed lease', async () => {
    const daemon = session(refusedWith('not_found'));
    const close = jest.fn(() => Promise.resolve());
    mockGet.mockResolvedValue({ client: daemon.client, close } as never);
    await expectUnavailable();
    // Once on the session, once on a fresh one: never more.
    expect(daemon.query).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  it('lists the detected plans on a fresh session once a lapsed lease refused the first read', async () => {
    const lapsed = session(refusedWith('not_found'));
    const recovered = session(() =>
      Promise.resolve({ detected: [ON_DAEMON_ENTRY] }),
    );
    const order: string[] = [];
    const lapsedLease = closable(lapsed.client, () => order.push('close'));
    mockGet
      .mockImplementationOnce(() => {
        order.push('get');
        return Promise.resolve(lapsedLease.lease() as never);
      })
      .mockImplementationOnce(() => {
        order.push('get');
        return Promise.resolve({
          client: recovered.client,
          close: jest.fn(),
        } as never);
      });

    await expect(read()).resolves.toEqual([ON_DAEMON_ENTRY]);
    expect(order).toEqual(['get', 'close', 'get']);
    expect(lapsedLease.close).toHaveBeenCalledTimes(1);
    expect(recovered.query).toHaveBeenCalledWith('core.plan.detected.list', {
      scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  it('lists the detected plans for a concurrent read cut off when a lapsed lease closes the shared session', async () => {
    // Both reads share the cached session; the daemon answers the second
    // query not_found once both are in flight, and closing the session
    // cancels the first one still waiting on it.
    const lapsedOwner = new AbortController();
    const waiting: Array<() => void> = [];
    const lapsed = session(() => {
      if (waiting.length === 0) {
        return new Promise((_, reject) => {
          const cancel = (): void =>
            reject(
              new CanopyClientError({
                kind: 'cancelled',
                message: 'session closed',
                retry: { kind: 'never' },
              }),
            );
          waiting.push(cancel);
          lapsedOwner.signal.addEventListener('abort', cancel);
        });
      }
      return refusedWith('not_found')();
    }, lapsedOwner.signal);
    const recovered = session(() =>
      Promise.resolve({ detected: [ON_DAEMON_ENTRY] }),
    );
    // Both reads hold the same cached session; once it closes, neither may
    // touch its getters again.
    const { lease, close } = closable(lapsed.client, () => lapsedOwner.abort());
    mockGet.mockImplementation(() =>
      Promise.resolve(
        lapsedOwner.signal.aborted
          ? ({ client: recovered.client, close: jest.fn() } as never)
          : (lease() as never),
      ),
    );

    await expect(Promise.all([read(), read()])).resolves.toEqual([
      [ON_DAEMON_ENTRY],
      [ON_DAEMON_ENTRY],
    ]);
    // One recovery: the shared session closed once, one fresh session.
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(lapsed.query).toHaveBeenCalledTimes(2);
    expect(recovered.query).toHaveBeenCalledTimes(2);
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  it('throws unavailable when the daemon is unreachable on the retry after a lapsed lease', async () => {
    const lapsed = session(refusedWith('not_found'));
    mockGet
      .mockResolvedValueOnce({
        client: lapsed.client,
        close: () => Promise.resolve(),
      } as never)
      .mockRejectedValueOnce(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
    await expectUnavailable();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'plan_reads',
      'connection_lost',
    );
  });

  it('answers any other refusal and reads nothing in process', async () => {
    const daemon = session(
      refusedWith('invalid_argument', 'core.plan.unsupportedScope'),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(read()).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.plan.unsupportedScope',
      },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  it('passes the outage through createCanopyDispatcher as retryable unavailable for a window caller', async () => {
    const dispatcher = coreRuntime.createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: { ...protocol.CORE_PLAN_QUERY_DEFINITIONS },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'core.plan.list': () => Promise.resolve({ plans: [] }),
          'core.plan.get': () => Promise.resolve({ plan: null }),
          // The portable record, as the desktop plan adapter answers it.
          'core.plan.detected.list': async ({ scope }) => ({
            detected: (
              await readDetectedPlansInDaemon(scope.projectId, scope.worktreeId)
            ).map((stored) => protocol.DetectedPlanSchema.parse(stored)),
          }),
        },
        instructions: {},
        streams: {},
      },
    });
    const caller = {
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
      authorityId: 'local',
      interfaceKind: 'desktop' as const,
      grants: [protocol.PLAN_GRANTS.read],
    };
    const list = (): Promise<unknown> =>
      dispatcher.query(
        'core.plan.detected.list',
        { scope: { projectId: 'proj-1', worktreeId: 'wt-1' } },
        { caller },
      );

    // A latched daemon, then an unreachable one: both stay schema-valid
    // unavailable rather than being downgraded to internal / never.
    for (const latched of [true, false]) {
      mockLatched = latched;
      mockGet
        .mockReset()
        .mockRejectedValue(
          markUnreachable(new Error('down'), 'connection_lost'),
        );
      await expect(list()).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    }
    expect(mockReadInProcess).not.toHaveBeenCalled();

    // The daemon's answer goes through the same dispatcher unchanged.
    mockLatched = false;
    mockGet.mockReset().mockResolvedValue({
      client: session(() => Promise.resolve({ detected: [ON_DAEMON_ENTRY] }))
        .client,
    });
    await expect(list()).resolves.toEqual({ detected: [ON_DAEMON_ENTRY] });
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
   * process, without asking the daemon. A host that isn't listed and a read
   * refused by a daemon that doesn't serve it read in process. A daemon
   * latched unreachable, a daemon host that can't be set up, an unreachable
   * daemon, a session that closes under the read and a read refused for a
   * lapsed lease fail closed as `unavailable` and read nothing in process
   * (CAN-9913 PR 7.11u); any other refusal is the answer and reads nothing in
   * process.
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

    it('selects macOS, Linux and Windows (CAN-9905)', () => {
      expect(DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it.each([
      ['darwin', USER],
      ['linux', USER],
      ['win32', USER],
      ['darwin', WORKSPACE],
      ['linux', WORKSPACE],
      ['win32', WORKSPACE],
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

    it('reads in process on Windows when attached but not spawned: the client refuses the unoffered read before the send', async () => {
      mockPlatform = 'win32';
      // A desktop that only attached is no proven peer, so the daemon offers
      // it no snapshot list and the client refuses it locally.
      const daemon = session(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message:
              'core.memory.snapshot.list is not available on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockListInProcess).toHaveBeenCalledTimes(1);
      expect(mockNoteFallback).not.toHaveBeenCalled();
    });

    it('reads in process on a host the table does not list', async () => {
      mockPlatform = 'freebsd';
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
    });

    /** The fail-closed refusal: retry the same read, nothing read in process. */
    const UNAVAILABLE = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };

    it('refuses as unavailable while the daemon is latched unreachable, without asking it or reading in process', async () => {
      mockLatched = true;
      await expect(list()).rejects.toMatchObject(UNAVAILABLE);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockListInProcess).not.toHaveBeenCalled();
    });

    it('refuses as unavailable when the daemon is unreachable, notes the fallback and reads nothing in process', async () => {
      mockGet.mockRejectedValue(
        markUnreachable(new Error('down'), 'connection_lost'),
      );
      await expect(list()).rejects.toMatchObject(UNAVAILABLE);
      expect(mockListInProcess).not.toHaveBeenCalled();
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'connection_lost',
      );
    });

    it('refuses as unavailable when the daemon host cannot be set up, notes the fallback and reads nothing in process', async () => {
      mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
      await expect(list()).rejects.toMatchObject(UNAVAILABLE);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockListInProcess).not.toHaveBeenCalled();
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'host_unavailable',
      );
    });

    it('refuses as unavailable when the session closes under the read, and reads nothing in process', async () => {
      const closed = new AbortController();
      const daemon = session(() => {
        closed.abort();
        return Promise.reject(new Error('session closed'));
      }, closed.signal);
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).rejects.toMatchObject(UNAVAILABLE);
      expect(mockListInProcess).not.toHaveBeenCalled();
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_reads',
        'connection_lost',
      );
    });

    it('refuses as unavailable when the daemon refuses for a lapsed lease, and reads nothing in process', async () => {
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
      await expect(list(WORKSPACE)).rejects.toMatchObject(UNAVAILABLE);
      expect(daemon.query).toHaveBeenCalledTimes(1);
      expect(mockListInProcess).not.toHaveBeenCalled();
    });

    it("answers the daemon's refusal of an unknown project, not unavailable, and reads nothing in process", async () => {
      const daemon = session(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'Project ws was not found.',
            code: 'core.memory.workspace.notFound',
            retry: { kind: 'never' },
          }),
        ),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list(WORKSPACE)).rejects.toMatchObject({
        payload: { kind: 'not_found', code: 'core.memory.workspace.notFound' },
      });
      expect(mockListInProcess).not.toHaveBeenCalled();
      expect(mockNoteFallback).not.toHaveBeenCalled();
    });

    it('reads in process when the daemon refuses as one that does not read project memory', async () => {
      const payload: CanopyErrorPayload = {
        kind: 'capability_unavailable',
        message: 'This service does not read project memory.',
        retry: { kind: 'never' },
      };
      const daemon = session(() =>
        Promise.reject(new CanopyClientError(payload)),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list(WORKSPACE)).resolves.toEqual(IN_PROCESS);
      expect(daemon.query).toHaveBeenCalledTimes(1);
      expect(mockListInProcess).toHaveBeenCalledTimes(1);
    });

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
      const BRIDGE_CALLER = {
        principalId: 'remote-device:controller-1',
        clientInstanceId: 'remote-bridge:7',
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
          importSources: () => Promise.reject(new Error('unused')),
          reserve: () => Promise.reject(new Error('unused')),
        });
        return { queries, listSnapshots };
      }

      // CAN-9910 PR1: an account replica is core-daemon's, for a window and
      // a Remote Control bridge alike; main never lists it in process.
      it.each([
        [USER, WINDOW_CALLER],
        [WORKSPACE, WINDOW_CALLER],
        [USER, BRIDGE_CALLER],
        [WORKSPACE, BRIDGE_CALLER],
      ])(
        'asks the daemon for %o when an account replica holds it (caller %o), never listing it in process',
        async (target, caller) => {
          setLocalMemoryReplicaLocator({
            signedInAccountId: () => 'account-1',
            replicaDir: () => '/replicas/account-1/scope',
          });
          const daemon = session(() => Promise.resolve(ON_DAEMON));
          mockGet.mockResolvedValue({ client: daemon.client });
          const { queries, listSnapshots } = adapter();

          await expect(
            queries?.['core.memory.snapshot.list']?.({ target }, {
              caller,
            } as unknown as CanopyHandlerContext),
          ).resolves.toEqual(ON_DAEMON);

          expect(daemon.query).toHaveBeenCalledWith(
            'core.memory.snapshot.list',
            { target },
          );
          expect(listSnapshots).not.toHaveBeenCalled();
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
          importSources: () => Promise.reject(new Error('unused')),
          reserve: () => Promise.reject(new Error('unused')),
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
        // Keep the route in in-process mode so main's read stays local.
        mockPlatform = 'freebsd';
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
  let createCanopyDispatcher: typeof ArchiveListCoreRuntime.createCanopyDispatcher;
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
      ({ canopyPermissionDeniedError, createCanopyDispatcher } =
        await import('@canopy/core-runtime'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({
        DAEMON_ARCHIVE_LIST_READ_PLATFORMS,
        listArchivedContainersInDaemon,
        withDaemonArchiveListRead,
      } = await import('../../lib/daemon-archive-list-route'));
    });
  });
  afterEach(() => {
    forgetDoMock('../electron-daemon-access');
    forgetDoMock('../electron-daemon-health');
    forgetDoMock('@canopy/core-platform');
    forgetDoMock('../../lib/archived-containers');
    forgetDoMock('../../lib/paths');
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

  it('selects macOS, Linux and Windows (CAN-9905)', () => {
    expect(DAEMON_ARCHIVE_LIST_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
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

  it('lists in process on Windows when attached but not spawned, before anything is sent', async () => {
    mockPlatform = 'win32';
    // A desktop that only attached is no proven peer: the daemon advertises
    // no archive list to it.
    const daemon = session(() => Promise.resolve(ON_DAEMON), undefined, false);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).not.toHaveBeenCalled();
    expect(mockListInProcess).toHaveBeenCalledTimes(1);
  });

  it('lists in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('throws unavailable while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockListInProcess).not.toHaveBeenCalled();
  });

  it('throws unavailable when the daemon is unreachable, and notes the outage', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockListInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'connection_lost',
    );
  });

  it('throws unavailable when the daemon host cannot be set up, and notes the outage', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockListInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'host_unavailable',
    );
  });

  it('throws unavailable when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockListInProcess).not.toHaveBeenCalled();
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

  it('throws unavailable when the daemon refuses the list for a lapsed lease', async () => {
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
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(daemon.query).toHaveBeenCalledTimes(1);
    expect(mockListInProcess).not.toHaveBeenCalled();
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

  it.each([
    ['latched unreachable', (): void => void (mockLatched = true)],
    [
      'unreachable',
      (): void =>
        void mockGet.mockRejectedValue(
          markUnreachable(new Error('down'), 'connection_lost'),
        ),
    ],
  ])(
    'answers a window caller unavailable through the dispatcher when the daemon is %s',
    async (_label, arrange) => {
      arrange();
      const { list: inProcess, routed } = routedAdapter();
      // The dispatcher shares the route's module registry, so it knows the
      // route's CanopyOperationError.
      const { CORE_ARCHIVE_QUERY_DEFINITIONS } =
        await import('@canopy/protocol/canopy-core');
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          'core.archive.container.list':
            CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
        },
        handlers: {
          'core.archive.container.list':
            routed.queries?.['core.archive.container.list'],
        },
      } as unknown as Parameters<typeof createCanopyDispatcher>[0]);

      const refused = await dispatcher
        .query(
          'core.archive.container.list',
          { workspaceId: WORKSPACE },
          { caller: WINDOW_CALLER },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      // The outage passes the operation's error schema, so the client gets
      // the retryable refusal rather than an internal error.
      expect(refused).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(
        (refused as { payload: { code?: unknown } }).payload.code,
      ).toBeUndefined();
      expect(inProcess).not.toHaveBeenCalled();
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
    for (const name of MOCKED) forgetDoMock(name);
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

  it('selects all platforms', () => {
    expect(DAEMON_CATALOG_SOURCE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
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

  it('throws unavailable on a host the table does not list, without asking the daemon', async () => {
    mockPlatform = 'freebsd';
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockReadInProcess).not.toHaveBeenCalled();
  });

  it('throws unavailable while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockReadInProcess).not.toHaveBeenCalled();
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

  it('throws unavailable for a data root mismatch', async () => {
    mockDataDir = '/other-spelling/data';
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      { code: 'data_root_mismatch', reason: 'another data root spelling' },
    ]);
  });

  it('reads on the daemon when the data roots differ only by a symlink or a trailing separator', async () => {
    const fs = jest.requireActual<typeof CatalogFsModule>('node:fs');
    const os = jest.requireActual<typeof CatalogOsModule>('node:os');
    const path = jest.requireActual<typeof CatalogPathModule>('node:path');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-data-root-'));
    try {
      const real = path.join(base, 'data');
      const link = path.join(base, 'link');
      fs.mkdirSync(real);
      fs.symlinkSync(real, link, 'dir');
      for (const [daemonRoot, dataDir] of [
        [real, link],
        [`${real}${path.sep}`, real],
      ]) {
        mockWarn.mockReset();
        mockFilesContext.mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: daemonRoot,
        });
        mockDataDir = dataDir ?? '';
        const daemon = session(() => Promise.resolve(ON_DAEMON));
        mockGet.mockResolvedValue({ client: daemon.client });
        await expect(read()).resolves.toEqual(ON_DAEMON);
        expect(logged()).toEqual([]);
      }
      // A different folder is still another data root: fail closed.
      const other = path.join(base, 'other');
      fs.mkdirSync(other);
      mockGet.mockClear();
      mockDataDir = other;
      await expect(read()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(mockGet).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('throws unavailable when the daemon host cannot be set up, and notes the health fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no trusted host'));
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'host_unavailable',
    );
    expect(logged()).toEqual([
      { code: 'daemon_unreachable', reason: 'host_unavailable' },
    ]);
  });

  it('throws unavailable when the daemon is found unreachable', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('refused'), 'connect_timeout'),
    );
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'connect_timeout',
    );
  });

  it('throws unavailable when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('socket closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_source_list',
      'connection_lost',
    );
  });

  it.each([
    ['not_found', 'unavailable', { kind: 'same_request' }],
    // A daemon without the read (version skew): a retry can't succeed.
    ['capability_unavailable', 'capability_unavailable', { kind: 'never' }],
  ] as const)(
    'on a %s refusal throws %s with that retry advice, and logs it',
    async (kind, thrown, retry) => {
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
      await expect(read()).rejects.toMatchObject({
        payload: { kind: thrown, retry },
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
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

  it('logs unavailable with its code and reason only, never the request or a path', async () => {
    mockDataDir = '/secret/data';
    await read().catch(() => undefined);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [message, detail] = mockWarn.mock.calls[0] ?? [];
    expect(message).toBe('Catalog source list unavailable');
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
    for (const name of MOCKED) forgetDoMock(name);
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
      forgetDoMock('../electron-daemon-access');
      forgetDoMock('../electron-daemon-health');
      forgetDoMock('@canopy/core-runtime/node/terminal');
    }
  });
});

import type * as PrWriteAccessModule from '../electron-daemon-pull-request-write-access';
import type * as PrWriteAgentPortModule from '../../agent-actions/desktop-environment-port';
import type * as PrWriteClientModule from '@canopy/core-client';
import type * as PrWriteDispatchModule from '../github-pull-request-write-dispatch';
import type * as PrWriteFsModule from 'node:fs';
import type * as PrWritePathModule from 'node:path';
import type * as PrWriteGitHubModule from '@canopy/core-runtime/node/github';
import type * as PrWriteHealthModule from '../electron-daemon-health';
import type * as PrWriteIdentityModule from '../desktop-runtime-identity';
import type * as PrWriteIpcCallerModule from '../desktop-ipc-caller';
import type * as PrWriteProtocolModule from '@canopy/protocol/canopy-core';
import type * as PrWriteReadModelModule from '@canopy/desktop-shared/node/github/github-pr-read-model';
import type * as PrWriteRouteAdapterModule from '../core-pull-request-route-adapter';
import type * as PrWriteRouteModule from '../../lib/daemon-pull-request-write-route';
import type * as PrWriteRuntimeModule from '@canopy/core-runtime';

/**
 * CAN-9827: on macOS and Linux a window's pull request create and base
 * update go to the daemon on main's own write session, which asks for the
 * lifecycle write only. Merge is not routed. The route answers "not sent"
 * only when nothing was sent: Windows, a caller that is not a window's, a
 * latched or unreachable daemon, a daemon that doesn't offer the write, and
 * the daemon's core.pullRequest.noCredential refusal, which it answers before
 * any GitHub request; those write in process. Once a write is sent, every
 * other failure is the answer and no direct writer runs. Each write sends
 * one idempotency key once. Results come from the daemon's pull request,
 * never a projection capture: created is the daemon's own created flag, and
 * absent reads as adopted, created: false. Main drops its own cached read of
 * the pull request after any sent write.
 */
describe('pull request writes on the daemon route (CAN-9827)', () => {
  // The IPC channels whose projections these drive: github:create-pr runs
  // core.pullRequest.create, github:update-pr-base-branch runs
  // core.pullRequest.update, and github:merge-pr runs core.pullRequest.merge
  // (CAN-9912).
  type CorePullRequest = PrWriteProtocolModule.CorePullRequest;
  type CanopyCallerDescriptor = PrWriteProtocolModule.CanopyCallerDescriptor;
  type Dispatcher = Parameters<
    typeof PrWriteDispatchModule.dispatchedPullRequestCreate
  >[0];

  const mockCreateDirect = jest.fn();
  const mockUpdateDirect = jest.fn();
  const mockMergeDirect = jest.fn();
  const mockCloseDirect = jest.fn();
  const mockPostCommentDirect = jest.fn();
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const MOCKED = [
    '../../lib/github-pr',
    '../../lib/git',
    '../../lib/workspace-registry',
    '../core-pull-request-adapter',
    '../electron-daemon-access',
  ] as const;

  let dispatch: typeof PrWriteDispatchModule;
  let route: typeof PrWriteRouteModule;
  let routeAdapter: typeof PrWriteRouteAdapterModule;
  let access: typeof PrWriteAccessModule;
  let health: typeof PrWriteHealthModule;
  let github: typeof PrWriteGitHubModule;
  let readModel: typeof PrWriteReadModelModule;
  let CanopyClientError: typeof PrWriteClientModule.CanopyClientError;
  let CanopyOperationError: typeof PrWriteRuntimeModule.CanopyOperationError;
  let CORE_PULL_REQUEST_GRANTS: typeof PrWriteProtocolModule.CORE_PULL_REQUEST_GRANTS;
  let LOCAL_DESKTOP_AUTHORITY_ID: typeof PrWriteIdentityModule.LOCAL_DESKTOP_AUTHORITY_ID;
  let remoteBridgeCaller: typeof PrWriteIpcCallerModule.remoteBridgeCaller;
  let agentActionCaller: typeof PrWriteAgentPortModule.agentActionCaller;

  const HEAD = 'a'.repeat(40);
  const OWNER = 'acme';
  const REPO = 'widgets';
  const URL_42 = `https://github.com/${OWNER}/${REPO}/pull/42`;

  beforeAll(async () => {
    jest.doMock('../../lib/github-pr', () => ({
      createPrForRepo: (...args: unknown[]): unknown =>
        mockCreateDirect(...args),
      updatePrBaseBranchForRepo: (...args: unknown[]): unknown =>
        mockUpdateDirect(...args),
      mergePrForRepo: (...args: unknown[]): unknown => mockMergeDirect(...args),
      closePrForRepo: (...args: unknown[]): unknown => mockCloseDirect(...args),
      postPrCommentForRepo: (...args: unknown[]): unknown =>
        mockPostCommentDirect(...args),
      parseGitHubRemote: (): unknown => ({ owner: OWNER, repo: REPO }),
    }));
    jest.doMock('../../lib/git', () => ({
      getRemoteUrl: (): Promise<string> =>
        Promise.resolve(`git@github.com:${OWNER}/${REPO}.git`),
      resolveRefSha: (): Promise<string> => Promise.resolve(HEAD),
    }));
    jest.doMock('../../lib/workspace-registry', () => ({
      isMultiRepoWorkspace: (): boolean => false,
    }));
    jest.doMock('../core-pull-request-adapter', () => ({
      desktopCorePullRequestHost: {
        resolveRepository: (): Promise<unknown> =>
          Promise.resolve({ owner: OWNER, repo: REPO }),
      },
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    await jest.isolateModulesAsync(async () => {
      dispatch = await import('../github-pull-request-write-dispatch');
      route = await import('../../lib/daemon-pull-request-write-route');
      routeAdapter = await import('../core-pull-request-route-adapter');
      access = await import('../electron-daemon-pull-request-write-access');
      health = await import('../electron-daemon-health');
      github = await import('@canopy/core-runtime/node/github');
      readModel =
        await import('@canopy/desktop-shared/node/github/github-pr-read-model');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      ({ CORE_PULL_REQUEST_GRANTS } =
        await import('@canopy/protocol/canopy-core'));
      ({ LOCAL_DESKTOP_AUTHORITY_ID } =
        await import('../desktop-runtime-identity'));
      ({ remoteBridgeCaller } = await import('../desktop-ipc-caller'));
      ({ agentActionCaller } =
        await import('../../agent-actions/desktop-environment-port'));
    });
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  let unregister: (() => void) | undefined;
  beforeEach(() => {
    mockCreateDirect.mockReset();
    mockUpdateDirect.mockReset();
    mockMergeDirect.mockReset();
    mockCloseDirect.mockReset();
    mockPostCommentDirect.mockReset();
    // Each golden counts its own session opens (W7 expects exactly one).
    mockGet.mockClear();
    mockCreateDirect.mockResolvedValue({
      prNumber: 7,
      prUrl: 'in-process-create',
      created: true,
    });
    mockUpdateDirect.mockResolvedValue({ prUrl: 'in-process-update' });
    mockMergeDirect.mockResolvedValue({
      outcome: 'merged',
      newlyMerged: true,
      mergeMethod: 'squash',
      mergeCommitSha: 'b'.repeat(40),
    });
    mockCloseDirect.mockResolvedValue(undefined);
    mockPostCommentDirect.mockResolvedValue(undefined);
  });
  afterEach(() => {
    unregister?.();
    unregister = undefined;
  });

  const windowCaller = (): CanopyCallerDescriptor => ({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  });

  const pullRequestId = (): string => {
    const id = github.mintPullRequestId({
      repository: { workspaceId: 'golden-ws' },
      github: { owner: OWNER, repo: REPO },
      number: 42,
    });
    if (id === null) throw new Error('golden pull request id');
    return id;
  };

  function pullRequest(created?: boolean): CorePullRequest {
    return {
      pullRequestId: pullRequestId(),
      integrationId: 'github',
      repositoryId: 'golden-repository',
      number: 42,
      title: 'Golden title',
      body: '',
      url: URL_42,
      state: 'open',
      draft: false,
      baseBranch: 'main',
      baseSha: null,
      headBranch: 'feature',
      headSha: HEAD,
      mergeable: 'mergeable',
      reviewDecision: 'none',
      checks: [],
      reviewThreadCount: 0,
      unresolvedReviewThreadCount: 0,
      commentCount: 0,
      updatedAt: '2026-12-08T00:00:00.000Z',
      revision: 3,
      ...(created === undefined ? {} : { created }),
    };
  }

  /**
   * The in-process dispatcher. Its revision read answers revision 3, and
   * each in-process write is refused before any send (the record changed),
   * so the in-process projection ends in its direct write, as today.
   */
  function inProcess(): {
    dispatcher: Dispatcher;
    query: jest.Mock;
    instruction: jest.Mock;
  } {
    const query = jest.fn(() => Promise.resolve(pullRequest()));
    const instruction = jest.fn(() =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.pullRequest.repositoryUnavailable',
          message: 'golden: the record changed before the send',
          retry: { kind: 'never' },
        }),
      ),
    );
    return {
      dispatcher: { query, instruction } as unknown as Dispatcher,
      query,
      instruction,
    };
  }

  type InstructionMock = jest.Mock<
    Promise<unknown>,
    [string, unknown, unknown]
  >;

  interface Daemon {
    readonly instruction: InstructionMock;
    readonly session: jest.Mock;
    readonly onFallback: jest.Mock;
    readonly closed: AbortController;
  }

  function daemon(
    options: {
      write?: (closed: AbortController) => Promise<unknown>;
      offered?: readonly string[];
      platform?: 'darwin' | 'linux' | 'win32';
      reachable?: boolean;
      session?: () => Promise<unknown>;
    } = {},
  ): Daemon {
    const closed = new AbortController();
    const instruction: InstructionMock = jest.fn<
      Promise<unknown>,
      [string, unknown, unknown]
    >(() =>
      (
        options.write ??
        ((): Promise<unknown> => Promise.resolve(pullRequest(true)))
      )(closed),
    );
    const offered = new Set(
      options.offered ?? ['core.pullRequest.create', 'core.pullRequest.update'],
    );
    const client = {
      instruction,
      signal: closed.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && offered.has(name),
      },
    };
    const session = jest.fn(
      options.session ?? ((): Promise<unknown> => Promise.resolve(client)),
    );
    const onFallback = jest.fn();
    let keys = 0;
    unregister = route.registerDaemonPullRequestWriteRoute(
      route.createDaemonPullRequestWriteRoute({
        platform: options.platform ?? 'darwin',
        reachable: () => options.reachable !== false,
        session: () =>
          session() as Promise<PrWriteRouteModule.DaemonPullRequestWriteClient>,
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'golden unreachable'
            ? 'connection_lost'
            : null,
        onFallback,
        idempotencyKey: () => `golden-key-${(keys += 1)}`,
      }),
    );
    return { instruction, session, onFallback, closed };
  }

  type Op = 'create' | 'update';
  const OPS: readonly Op[] = ['create', 'update'];

  /** One user action through the real dispatch function for `op`. */
  function run(
    op: Op | 'merge',
    caller: CanopyCallerDescriptor = windowCaller(),
    dispatcher: Dispatcher = inProcess().dispatcher,
  ): Promise<unknown> {
    const resolveCaller = (): CanopyCallerDescriptor => caller;
    if (op === 'create')
      return dispatch.dispatchedPullRequestCreate(
        dispatcher,
        resolveCaller,
      )({
        projectId: 'golden-ws',
        worktreeId: 'golden-wt',
        repoId: undefined,
        repoPath: '/golden/checkout',
        headBranch: 'feature',
        title: 'Golden title',
        body: 'Golden body',
        baseBranch: 'main',
      });
    if (op === 'update')
      return dispatch.updatePullRequestBaseForIpc(dispatcher, resolveCaller, {
        projectId: 'golden-ws',
        repoId: undefined,
        repoPath: '/golden/checkout',
        prNumber: 42,
        newBaseBranch: 'release',
      });
    return dispatch.dispatchedPullRequestMerge(
      dispatcher,
      resolveCaller,
    )({
      projectId: 'golden-ws',
      repoId: undefined,
      repoPath: '/golden/checkout',
      prNumber: 42,
      expectedHeadSha: HEAD,
    });
  }

  const directCalls = (): number =>
    mockCreateDirect.mock.calls.length +
    mockUpdateDirect.mock.calls.length +
    mockMergeDirect.mock.calls.length +
    mockCloseDirect.mock.calls.length;

  const clearDirect = (): void => {
    mockCreateDirect.mockClear();
    mockUpdateDirect.mockClear();
    mockMergeDirect.mockClear();
    mockCloseDirect.mockClear();
    mockPostCommentDirect.mockClear();
  };

  /** C1: once a write reached the daemon, no direct writer ran. */
  function expectNoWriteAfterSend(instruction: jest.Mock): void {
    if (instruction.mock.calls.length > 0 && directCalls() > 0)
      throw new Error(
        `a direct write ran after ${String(instruction.mock.calls.length)} daemon write(s)`,
      );
  }

  const refusal = (
    kind: string,
    code: string | undefined,
    retry: unknown = { kind: 'never' },
  ): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        kind,
        ...(code === undefined ? {} : { code }),
        message: 'golden refusal',
        retry,
      } as ConstructorParameters<typeof CanopyClientError>[0]),
    );

  it('W1 sends a window create or update once on macOS, Linux and Windows, with one key, and maps the answer', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const created = daemon({ platform });
      const local = inProcess();
      await expect(
        run('create', windowCaller(), local.dispatcher),
      ).resolves.toEqual({ prNumber: 42, prUrl: URL_42, created: true });
      expect(created.instruction).toHaveBeenCalledTimes(1);
      expect(created.instruction.mock.calls[0]?.[0]).toBe(
        'core.pullRequest.create',
      );
      expect(created.instruction.mock.calls[0]?.[2]).toEqual({
        signal: created.closed.signal,
        metadata: { idempotencyKey: 'golden-key-1' },
      });
      expect(local.query).not.toHaveBeenCalled();
      expect(local.instruction).not.toHaveBeenCalled();
      unregister?.();

      // No created flag: the daemon adopted the open pull request.
      daemon({ platform, write: () => Promise.resolve(pullRequest()) });
      await expect(run('create')).resolves.toEqual({
        prNumber: 42,
        prUrl: URL_42,
        created: false,
      });
      unregister?.();

      const update = daemon({
        platform,
        write: () => Promise.resolve(pullRequest()),
      });
      const reads = inProcess();
      await expect(
        run('update', windowCaller(), reads.dispatcher),
      ).resolves.toEqual({ prUrl: URL_42 });
      expect(update.instruction).toHaveBeenCalledTimes(1);
      expect(update.instruction.mock.calls[0]?.[1]).toEqual({
        pullRequestId: pullRequestId(),
        expectedRevision: 3,
        patch: { title: null, body: null, baseBranch: 'release', draft: null },
      });
      // The revision comes from the projection's own read; the write is the daemon's.
      expect(reads.query).toHaveBeenCalledTimes(1);
      expect(reads.instruction).not.toHaveBeenCalled();
      unregister?.();
    }
    expect(directCalls()).toBe(0);
  });

  it.each(OPS)(
    'W2 %s: a refusal, a timeout or a dropped session after the send is the answer, and no direct writer runs',
    async (op) => {
      const failures: ReadonlyArray<
        [
          (closed: AbortController) => Promise<never>,
          (answer: Promise<unknown>) => Promise<void>,
        ]
      > = [
        [
          () =>
            refusal('failed_precondition', 'core.pullRequest.notAuthenticated'),
          (answer) =>
            expect(answer).rejects.toMatchObject({
              payload: { code: 'core.pullRequest.notAuthenticated' },
            }),
        ],
        [
          () => refusal('deadline_exceeded', undefined),
          (answer) => expect(answer).rejects.toThrow(/may have completed/),
        ],
        [
          (closed) => {
            closed.abort();
            return Promise.reject(new Error('golden session closed'));
          },
          (answer) => expect(answer).rejects.toThrow(/may have completed/),
        ],
        [
          () =>
            refusal('unavailable', 'core.pullRequest.projectionUnavailable', {
              kind: 'same_idempotency_key',
            }),
          (answer) => expect(answer).rejects.toThrow(/may have completed/),
        ],
      ];
      for (const [write, expectAnswer] of failures) {
        const d = daemon({ write });
        await expectAnswer(run(op));
        expect(d.instruction).toHaveBeenCalledTimes(1);
        expect(directCalls()).toBe(0);
        expectNoWriteAfterSend(d.instruction);
        unregister?.();
      }
    },
  );

  it('W2 the check catches a route that answers "not sent" after it sent the write', async () => {
    const instruction = jest.fn();
    unregister = route.registerDaemonPullRequestWriteRoute({
      create: () => {
        instruction('core.pullRequest.create');
        return Promise.resolve(null);
      },
      update: () => Promise.resolve(null),
      merge: () => Promise.resolve(null),
    });
    await run('create');
    expect(() => expectNoWriteAfterSend(instruction)).toThrow(
      /a direct write ran after 1 daemon write/,
    );
  });

  it.each(OPS)(
    'W3 %s writes in process when nothing was sent: Windows attached but not spawned, latched, unreachable, not offered',
    async (op) => {
      const cases: Array<[string, Parameters<typeof daemon>[0]]> = [
        // CAN-9905: a Windows desktop that only attached is no proven peer,
        // so the daemon offers it no write.
        ['Windows attached', { platform: 'win32', offered: [] }],
        ['latched', { reachable: false }],
        [
          'unreachable',
          { session: () => Promise.reject(new Error('golden unreachable')) },
        ],
        ['not offered', { offered: [] }],
      ];
      for (const [name, options] of cases) {
        const d = daemon(options);
        await expect(run(op)).resolves.toBeDefined();
        expect(d.instruction).not.toHaveBeenCalled();
        expect(directCalls()).toBe(1);
        if (name === 'latched') expect(d.session).not.toHaveBeenCalled();
        if (name === 'unreachable')
          expect(d.onFallback.mock.calls).toEqual([['connection_lost']]);
        clearDirect();
        unregister?.();
      }
    },
  );

  it.each(OPS)(
    'W3 %s writes in process once after the daemon refuses it as noCredential, which it answers before sending anything',
    async (op) => {
      const d = daemon({
        write: () =>
          refusal('failed_precondition', 'core.pullRequest.noCredential', {
            kind: 'after_refresh',
            resource: 'github-credential',
          }),
      });
      const local = inProcess();
      await expect(
        run(op, windowCaller(), local.dispatcher),
      ).resolves.toBeDefined();
      expect(d.instruction).toHaveBeenCalledTimes(1);
      // The in-process projection runs once, with its own key; the daemon
      // write is never sent again.
      expect(local.instruction).toHaveBeenCalledTimes(1);
      expect(directCalls()).toBe(1);
    },
  );

  it.each(OPS)(
    'W4 %s: a remote device, an agent action, a relay surface or another authority never reaches the session',
    async (op) => {
      const callers: CanopyCallerDescriptor[] = [
        remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, []),
        agentActionCaller(
          { scope: { chatId: 'chat-1' } } as Parameters<
            typeof agentActionCaller
          >[0],
          [],
        ),
        {
          ...windowCaller(),
          principalId: 'local-desktop-renderer:main',
          clientInstanceId:
            'renderer-relay:00000000-0000-4000-8000-000000000003',
        },
        { ...windowCaller(), authorityId: 'another-authority' },
      ];
      for (const caller of callers) {
        const d = daemon();
        await expect(run(op, caller)).resolves.toBeDefined();
        expect(d.session).not.toHaveBeenCalled();
        expect(d.instruction).not.toHaveBeenCalled();
        unregister?.();
      }
    },
  );

  const MERGE_OFFERED = [
    'core.pullRequest.create',
    'core.pullRequest.update',
    'core.pullRequest.merge',
  ] as const;
  const merged = (): Promise<CorePullRequest> =>
    Promise.resolve({ ...pullRequest(), state: 'merged' });
  /** The legacy IPC result of a merge the daemon answered. */
  const DAEMON_MERGED = {
    outcome: 'merged',
    newlyMerged: true,
    mergeMethod: 'merge',
    mergeCommitSha: null,
  };
  /**
   * The daemon's own revision read on main's pull request read session: a
   * merge reads only the daemon before it sends, never in process.
   */
  const daemonReads = (
    answer: () => Promise<unknown> = (): Promise<unknown> =>
      Promise.resolve(pullRequest()),
  ): jest.Mock<Promise<unknown>, unknown[]> => {
    const query = jest.fn<Promise<unknown>, unknown[]>(answer);
    mockFilesContext.mockResolvedValue({ authorityId: 'golden-authority' });
    mockGet.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    return query;
  };

  it('W5 sends a ready window merge once on macOS, Linux and Windows: the revision from the get, one key, no in-process or direct write (CAN-9912)', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const d = daemon({ platform, offered: MERGE_OFFERED, write: merged });
      const reads = daemonReads();
      const local = inProcess();
      await expect(
        run('merge', windowCaller(), local.dispatcher),
      ).resolves.toEqual(DAEMON_MERGED);
      // The revision is the daemon's own read, on main's read session.
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0]).toEqual([
        'core.pullRequest.get',
        { pullRequestId: pullRequestId(), refresh: true, forMerge: true },
      ]);
      expect(mockGet.mock.calls.at(-1)?.[0]).toMatchObject({
        clientInstanceId: 'electron-main:pull-request-reads',
        grants: [CORE_PULL_REQUEST_GRANTS.read],
      });
      expect(local.query).not.toHaveBeenCalled();
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(d.instruction.mock.calls[0]).toEqual([
        'core.pullRequest.merge',
        {
          pullRequestId: pullRequestId(),
          expectedRevision: 3,
          expectedHeadSha: HEAD,
        },
        {
          signal: d.closed.signal,
          metadata: { idempotencyKey: 'golden-key-1' },
        },
      ]);
      expect(local.instruction).not.toHaveBeenCalled();
      unregister?.();
    }
    expect(directCalls()).toBe(0);

    // An exact head GitHub already merged: the daemon replays it, and the
    // telemetry flag says this click did not merge it.
    const replay = daemon({ offered: MERGE_OFFERED, write: merged });
    daemonReads(merged);
    const local = inProcess();
    await expect(
      run('merge', windowCaller(), local.dispatcher),
    ).resolves.toEqual({ ...DAEMON_MERGED, newlyMerged: false });
    expect(replay.instruction).toHaveBeenCalledTimes(1);
    expect(directCalls()).toBe(0);
  });

  it('W5 merge: a refusal, a timeout or a dropped session after the send is the answer; only a typed queue-required refusal reaches the legacy enqueue', async () => {
    const failures: ReadonlyArray<
      [
        (closed: AbortController) => Promise<never>,
        (answer: Promise<unknown>) => Promise<void>,
      ]
    > = [
      [
        () => refusal('conflict', 'core.pullRequest.merge.headMismatch'),
        (answer) => expect(answer).rejects.toThrow(/PR head commit changed/),
      ],
      [
        () => refusal('conflict', 'core.pullRequest.merge.revisionConflict'),
        (answer) => expect(answer).rejects.toThrow(/PR state changed/),
      ],
      [
        () =>
          refusal(
            'failed_precondition',
            'core.pullRequest.repositoryUnavailable',
          ),
        (answer) => expect(answer).rejects.toThrow(/PR state changed/),
      ],
      [
        () =>
          refusal('failed_precondition', 'core.pullRequest.merge.notMergeable'),
        (answer) =>
          expect(answer).rejects.toMatchObject({
            payload: { code: 'core.pullRequest.merge.notMergeable' },
          }),
      ],
      [
        () => refusal('permission_denied', undefined),
        (answer) =>
          expect(answer).rejects.toMatchObject({
            payload: { kind: 'permission_denied' },
          }),
      ],
      [
        // The daemon read the pull request, so it holds a credential: a
        // refusal now may follow a merge that landed, and is final.
        () =>
          refusal('failed_precondition', 'core.pullRequest.notAuthenticated', {
            kind: 'after_refresh',
            resource: 'github-credential',
          }),
        (answer) =>
          expect(answer).rejects.toMatchObject({
            payload: { code: 'core.pullRequest.notAuthenticated' },
          }),
      ],
      [
        () => refusal('deadline_exceeded', undefined),
        (answer) => expect(answer).rejects.toThrow(/may have completed/),
      ],
      [
        (closed) => {
          closed.abort();
          return Promise.reject(new Error('golden session closed'));
        },
        (answer) => expect(answer).rejects.toThrow(/may have completed/),
      ],
      [
        () =>
          refusal('unavailable', 'core.pullRequest.projectionUnavailable', {
            kind: 'same_idempotency_key',
          }),
        (answer) => expect(answer).rejects.toThrow(/may have completed/),
      ],
    ];
    for (const [write, expectAnswer] of failures) {
      const d = daemon({ offered: MERGE_OFFERED, write });
      daemonReads();
      const local = inProcess();
      await expectAnswer(run('merge', windowCaller(), local.dispatcher));
      // Sent once and never again: no retry, no in-process or direct merge.
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(local.instruction).not.toHaveBeenCalled();
      expect(directCalls()).toBe(0);
      expectNoWriteAfterSend(d.instruction);
      unregister?.();
    }

    // The daemon refuses a queue-required base before it sends any merge,
    // as the in-process projection does: the legacy writer enqueues (CAN-5886).
    const queued = daemon({
      offered: MERGE_OFFERED,
      write: () =>
        refusal(
          'failed_precondition',
          'core.pullRequest.merge.mergeQueueRequired',
          {
            kind: 'after_refresh',
            resource: 'pull-request',
          },
        ),
    });
    daemonReads();
    const local = inProcess();
    await expect(
      run('merge', windowCaller(), local.dispatcher),
    ).resolves.toMatchObject({ outcome: 'merged', mergeMethod: 'squash' });
    expect(queued.instruction).toHaveBeenCalledTimes(1);
    expect(local.instruction).not.toHaveBeenCalled();
    expect(mockMergeDirect).toHaveBeenCalledTimes(1);
    expect(mockMergeDirect).toHaveBeenCalledWith('/golden/checkout', 42, HEAD, {
      verifiedRepository: { owner: OWNER, repo: REPO },
    });
  });

  it('W5 merge runs in process when nothing was sent: not offered, Windows attached, latched, unreachable, noCredential, a daemon that cannot read the pull request (no credential in its vault, any failure), a not-ready pull request, or a non-window caller', async () => {
    const notReady: ReadonlyArray<Partial<CorePullRequest>> = [
      { draft: true },
      { state: 'closed' },
      { mergeable: 'unknown' },
      { reviewDecision: 'review_required' },
      { reviewDecision: 'changes_requested' },
      {
        checks: [
          {
            checkId: 'golden-check',
            name: 'ci',
            status: 'in_progress',
            conclusion: null,
            url: null,
            completedAt: null,
          },
        ],
      },
      {
        checks: [
          {
            checkId: 'golden-check',
            name: 'ci',
            status: 'completed',
            conclusion: 'failure',
            url: null,
            completedAt: '2026-12-08T00:00:00.000Z',
          },
        ],
      },
    ];
    const cases: Array<[string, Parameters<typeof daemon>[0], () => void]> = [
      ['not offered', {}, () => undefined],
      ['Windows attached', { platform: 'win32', offered: [] }, () => undefined],
      [
        'latched',
        { offered: MERGE_OFFERED, reachable: false },
        () => undefined,
      ],
      [
        'unreachable',
        {
          offered: MERGE_OFFERED,
          session: () => Promise.reject(new Error('golden unreachable')),
        },
        () => undefined,
      ],
      [
        'noCredential',
        {
          offered: MERGE_OFFERED,
          write: () =>
            refusal('failed_precondition', 'core.pullRequest.noCredential', {
              kind: 'after_refresh',
              resource: 'github-credential',
            }),
        },
        () => undefined,
      ],
      [
        // An empty daemon vault: its read refuses, so no merge is sent even
        // though main could read the pull request itself.
        'daemon read notAuthenticated',
        { offered: MERGE_OFFERED },
        () => {
          daemonReads(() =>
            refusal(
              'failed_precondition',
              'core.pullRequest.notAuthenticated',
              {
                kind: 'after_refresh',
                resource: 'github-credential',
              },
            ),
          );
        },
      ],
      [
        'daemon read failed',
        { offered: MERGE_OFFERED },
        () => {
          daemonReads(() => Promise.reject(new Error('golden read failed')));
        },
      ],
      ...notReady.map(
        (patch): [string, Parameters<typeof daemon>[0], () => void] => [
          `not ready ${JSON.stringify(patch).slice(0, 40)}`,
          { offered: MERGE_OFFERED },
          () => {
            daemonReads(() => Promise.resolve({ ...pullRequest(), ...patch }));
          },
        ],
      ),
    ];
    for (const [name, options, prepare] of cases) {
      const d = daemon(options);
      daemonReads();
      prepare();
      const local = inProcess();
      // The golden in-process projection ends in its direct writer, as today.
      await expect(
        run('merge', windowCaller(), local.dispatcher),
      ).resolves.toMatchObject({ outcome: 'merged', mergeMethod: 'squash' });
      expect([name, mockMergeDirect.mock.calls.length]).toEqual([name, 1]);
      if (name === 'noCredential')
        expect([name, d.instruction.mock.calls.length]).toEqual([name, 1]);
      else expect([name, d.instruction.mock.calls.length]).toEqual([name, 0]);
      if (name === 'latched') expect(d.session).not.toHaveBeenCalled();
      if (name === 'unreachable')
        expect(d.onFallback.mock.calls).toEqual([['connection_lost']]);
      clearDirect();
      unregister?.();
    }

    // A refused caller is never answered by the direct writer.
    const refused = daemon({ offered: MERGE_OFFERED });
    daemonReads(() => Promise.reject(new Error('golden read failed')));
    const local = inProcess();
    local.query.mockImplementationOnce(() =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'permission_denied',
          message: 'golden: untracked sender',
          retry: { kind: 'never' },
        }),
      ),
    );
    await expect(
      run('merge', windowCaller(), local.dispatcher),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(refused.instruction).not.toHaveBeenCalled();
    expect(directCalls()).toBe(0);
    unregister?.();

    const callers: CanopyCallerDescriptor[] = [
      remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, []),
      agentActionCaller(
        { scope: { chatId: 'chat-1' } } as Parameters<
          typeof agentActionCaller
        >[0],
        [],
      ),
      { ...windowCaller(), authorityId: 'another-authority' },
    ];
    for (const caller of callers) {
      const d = daemon({ offered: MERGE_OFFERED });
      await expect(run('merge', caller)).resolves.toBeDefined();
      expect(d.session).not.toHaveBeenCalled();
      expect(d.instruction).not.toHaveBeenCalled();
      unregister?.();
    }
  });

  it("W6 drops main's cached read of the pull request after a sent write, answered or not", async () => {
    const dropped: string[] = [];
    const stop = readModel.onGitHubPullRequestInvalidated((ref) => {
      dropped.push(`${ref.owner}/${ref.repo}#${String(ref.number)}`);
    });
    try {
      for (const op of OPS) {
        daemon();
        await run(op);
        unregister?.();
      }
      daemon({
        write: () =>
          refusal('unavailable', undefined, { kind: 'same_idempotency_key' }),
      });
      await expect(run('update')).rejects.toThrow(/may have completed/);
      unregister?.();
      // Nothing was sent: nothing to drop.
      daemon({
        write: () =>
          refusal('failed_precondition', 'core.pullRequest.noCredential'),
      });
      await run('update');
      expect(dropped).toEqual([
        `${OWNER}/${REPO}#42`,
        `${OWNER}/${REPO}#42`,
        `${OWNER}/${REPO}#42`,
      ]);
    } finally {
      stop();
    }
  });

  it('S1 main registers the route once at startup', () => {
    const fs = jest.requireActual<typeof PrWriteFsModule>('node:fs');
    const path = jest.requireActual<typeof PrWritePathModule>('node:path');
    const index = fs.readFileSync(
      path.join(__dirname, '../../index.ts'),
      'utf8',
    );
    expect(
      index.match(/registerDesktopDaemonPullRequestWriteRoute\(\);/g),
    ).toHaveLength(1);
  });

  it("W7 the production session is main's own peer, asking for lifecycle and metadata writes only", async () => {
    const healthDouble = {
      setConsumerEnabled: jest.fn(),
      isLatched: (): boolean => false,
      noteFallback: jest.fn(),
    };
    const spy = jest
      .spyOn(health, 'getElectronDaemonHealth')
      .mockReturnValue(
        healthDouble as unknown as ReturnType<
          typeof health.getElectronDaemonHealth
        >,
      );
    try {
      mockFilesContext.mockResolvedValue({ authorityId: 'golden-authority' });
      const instruction: InstructionMock = jest.fn<
        Promise<unknown>,
        [string, unknown, unknown]
      >(() => Promise.resolve(pullRequest(true)));
      const signal = new AbortController().signal;
      mockGet.mockResolvedValue({
        client: {
          instruction,
          signal,
          manifest: { has: (): boolean => true },
        },
      });
      unregister = access.registerDesktopDaemonPullRequestWriteRoute({
        platform: 'linux',
      });
      await expect(run('create')).resolves.toEqual({
        prNumber: 42,
        prUrl: URL_42,
        created: true,
      });
      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pull-request-writes',
        authorityId: 'golden-authority',
        interfaceKind: 'desktop',
        grants: [
          CORE_PULL_REQUEST_GRANTS.lifecycleWrite,
          CORE_PULL_REQUEST_GRANTS.write,
        ],
      });
      expect(healthDouble.setConsumerEnabled).toHaveBeenCalledWith(
        'pull_request_writes',
        true,
      );
      // Nothing rides beside the params but the signal and one key: no
      // credential, lease or token crosses from main.
      const options = instruction.mock.calls[0]?.[2];
      const metadata: unknown =
        typeof options === 'object' && options !== null
          ? Reflect.get(options, 'metadata')
          : undefined;
      expect(options).toEqual({ signal, metadata });
      expect(
        typeof metadata === 'object' && metadata !== null
          ? Object.keys(metadata)
          : [],
      ).toEqual(['idempotencyKey']);
      expect(directCalls()).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * CAN-9912: wires the real `routePullRequestLifecycleWritesToDaemon` adapter
   * behind a dispatcher so `dispatchedPullRequestClose` drives the exact
   * production lifecycle route to `core-daemon`.
   */
  function lifecycleDispatcher(
    options: {
      responses?: readonly (
        | { state?: 'open' | 'closed' | 'merged'; revision: number }
        | { error: Error }
      )[];
      localClose?: jest.Mock<Promise<CorePullRequest>>;
      onQuery?: () => void;
    } = {},
  ): {
    dispatcher: Dispatcher;
    query: jest.Mock<
      Promise<CorePullRequest>,
      [string, unknown, { caller?: CanopyCallerDescriptor }]
    >;
    localClose: jest.Mock<Promise<CorePullRequest>>;
  } {
    let queryIndex = 0;
    const responses = options.responses ?? [{ revision: 3 }];
    const query = jest.fn<
      Promise<CorePullRequest>,
      [string, unknown, { caller?: CanopyCallerDescriptor }]
    >(() => {
      options.onQuery?.();
      const entry = responses[Math.min(queryIndex, responses.length - 1)] ?? {
        revision: 3,
      };
      queryIndex += 1;
      if ('error' in entry) return Promise.reject(entry.error);
      return Promise.resolve({
        ...pullRequest(),
        state: entry.state ?? 'open',
        revision: entry.revision,
      });
    });
    const localClose: jest.Mock<Promise<CorePullRequest>> =
      options.localClose ??
      jest.fn(() =>
        Promise.resolve({ ...pullRequest(), state: 'closed' as const }),
      );
    const unused = jest.fn(() => Promise.resolve(pullRequest()));
    const routed = routeAdapter.routePullRequestLifecycleWritesToDaemon({
      instructions: {
        'core.pullRequest.create': unused,
        'core.pullRequest.update': unused,
        'core.pullRequest.merge': unused,
        'core.pullRequest.close': localClose,
        'core.pullRequest.reopen': unused,
        'core.pullRequest.labels.replace': unused,
        'core.pullRequest.reviewers.request': unused,
      },
    });
    const instruction = jest.fn(
      (
        name: string,
        params: unknown,
        callOptions: {
          caller: CanopyCallerDescriptor;
          metadata?: { idempotencyKey?: string };
        },
      ): Promise<unknown> => {
        if (name !== 'core.pullRequest.close')
          return Promise.reject(new Error(`unexpected op ${name}`));
        return Promise.resolve(
          routed.instructions['core.pullRequest.close'](
            params as PrWriteProtocolModule.CorePullRequestCloseParams,
            {
              requestId: 'req-close',
              caller: callOptions.caller,
              metadata: callOptions.metadata ?? {},
              signal: new AbortController().signal,
            },
          ),
        );
      },
    );
    return {
      dispatcher: { query, instruction } as unknown as Dispatcher,
      query,
      localClose,
    };
  }

  function lifecycleDaemon(
    options: {
      write?: (closed: AbortController) => Promise<unknown>;
      offered?: readonly string[];
      platform?: 'darwin' | 'linux' | 'win32';
      reachable?: boolean;
      session?: () => Promise<unknown>;
      onSend?: () => void;
    } = {},
  ): { instruction: InstructionMock } {
    const closed = new AbortController();
    const instruction: InstructionMock = jest.fn<
      Promise<unknown>,
      [string, unknown, unknown]
    >(() => {
      options.onSend?.();
      return (
        options.write ??
        ((): Promise<unknown> =>
          Promise.resolve({ ...pullRequest(), state: 'closed' }))
      )(closed);
    });
    const offered = new Set(options.offered ?? ['core.pullRequest.close']);
    const client = {
      instruction,
      signal: closed.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && offered.has(name),
      },
    };
    const session = jest.fn(
      options.session ?? ((): Promise<unknown> => Promise.resolve(client)),
    );
    unregister = route.registerDaemonPullRequestLifecycleWriteRoute(
      route.createDaemonPullRequestLifecycleWriteRoute({
        platform: options.platform ?? 'darwin',
        reachable: () => options.reachable !== false,
        session: () =>
          session() as Promise<PrWriteRouteModule.DaemonPullRequestWriteClient>,
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'golden unreachable'
            ? 'connection_lost'
            : null,
      }),
    );
    return { instruction };
  }

  it('W12a dispatchedPullRequestClose routes github:split-workflow-approve and github:split-workflow-start PR closes to core-daemon on darwin, linux and win32 (CAN-9912)', async () => {
    const fs = jest.requireActual<typeof PrWriteFsModule>('node:fs');
    const path = jest.requireActual<typeof PrWritePathModule>('node:path');
    const githubIpc = fs.readFileSync(
      path.join(__dirname, '../../ipc/github.ts'),
      'utf8',
    );
    expect(githubIpc).toContain('IPC_CHANNELS.githubSplitWorkflowStart');
    expect(githubIpc).toContain('IPC_CHANNELS.githubSplitWorkflowApprove');
    expect(githubIpc).toContain('closePr: dispatchedPullRequestClose(');

    const splitterSource = fs.readFileSync(
      path.join(__dirname, '../../lib/github-pr-splitter.ts'),
      'utf8',
    );
    expect(splitterSource).toContain('options.closePr');

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      clearDirect();
      const events: string[] = [];
      const invalidated: Array<{
        owner: string;
        repo: string;
        number: number;
      }> = [];
      const unsub = readModel.onGitHubPullRequestInvalidated((ref) => {
        invalidated.push(ref);
      });
      try {
        mockPostCommentDirect.mockImplementation(() => {
          events.push('comment');
          return Promise.resolve(undefined);
        });
        const d = lifecycleDaemon({
          platform,
          onSend: () => {
            events.push('daemon-close');
          },
        });
        const { dispatcher, query, localClose } = lifecycleDispatcher({
          responses: [{ revision: 3 }, { revision: 4 }],
          onQuery: () => {
            events.push('get');
          },
        });
        const closePr = dispatch.dispatchedPullRequestClose(
          dispatcher,
          () => windowCaller(),
          'golden-ws',
        );
        await closePr('/golden/checkout', 42, 'Split into #99.');
        expect(events).toEqual(['get', 'comment', 'get', 'daemon-close']);
        expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
        expect(mockPostCommentDirect).toHaveBeenCalledWith(
          '/golden/checkout',
          42,
          'Split into #99.',
          { owner: OWNER, repo: REPO },
        );
        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[0]?.[0]).toBe('core.pullRequest.get');
        expect(query.mock.calls[0]?.[1]).toEqual({
          pullRequestId: pullRequestId(),
          refresh: true,
        });
        expect(query.mock.calls[0]?.[2]?.caller?.grants).toEqual([
          CORE_PULL_REQUEST_GRANTS.read,
        ]);
        expect(d.instruction).toHaveBeenCalledTimes(1);
        expect(d.instruction.mock.calls[0]?.[0]).toBe('core.pullRequest.close');
        expect(d.instruction.mock.calls[0]?.[1]).toEqual({
          pullRequestId: pullRequestId(),
          expectedRevision: 4,
        });
        const closeOpts = d.instruction.mock.calls[0]?.[2] as
          | { metadata?: { idempotencyKey?: unknown } }
          | undefined;
        expect(typeof closeOpts?.metadata?.idempotencyKey).toBe('string');
        expect(closeOpts?.metadata?.idempotencyKey).not.toBe('');
        expect(invalidated).toContainEqual({
          owner: OWNER,
          repo: REPO,
          number: 42,
        });
        expect(localClose).not.toHaveBeenCalled();
        expect(mockCloseDirect).not.toHaveBeenCalled();

        // Without a comment, only one get runs before daemon close and no comment is posted.
        events.length = 0;
        await closePr('/golden/checkout', 42);
        expect(events).toEqual(['get', 'daemon-close']);
        expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
        expect(d.instruction).toHaveBeenCalledTimes(2);
        expect(mockCloseDirect).not.toHaveBeenCalled();
      } finally {
        unsub();
        unregister?.();
        unregister = undefined;
      }
    }
  });

  it('W12b dispatchedPullRequestClose refreshes once on revisionConflict with a fresh idempotencyKey and preserves non-conflict refresh errors', async () => {
    let attempts = 0;
    const d = lifecycleDaemon({
      write: () => {
        attempts += 1;
        if (attempts === 1)
          return refusal(
            'conflict',
            'core.pullRequest.close.revisionConflict',
            { kind: 'after_refresh', resource: 'pull-request' },
          );
        return Promise.resolve({ ...pullRequest(), state: 'closed' });
      },
    });
    const { dispatcher, query, localClose } = lifecycleDispatcher({
      responses: [{ revision: 3 }, { revision: 4 }, { revision: 5 }],
    });
    const closePr = dispatch.dispatchedPullRequestClose(
      dispatcher,
      () => windowCaller(),
      'golden-ws',
    );
    await closePr('/golden/checkout', 42, 'Split into #99.');
    expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(3);
    expect(d.instruction).toHaveBeenCalledTimes(2);
    expect(d.instruction.mock.calls[0]?.[1]).toEqual({
      pullRequestId: pullRequestId(),
      expectedRevision: 4,
    });
    expect(d.instruction.mock.calls[1]?.[1]).toEqual({
      pullRequestId: pullRequestId(),
      expectedRevision: 5,
    });
    const key1 = (
      d.instruction.mock.calls[0]?.[2] as
        | { metadata?: { idempotencyKey?: string } }
        | undefined
    )?.metadata?.idempotencyKey;
    const key2 = (
      d.instruction.mock.calls[1]?.[2] as
        | { metadata?: { idempotencyKey?: string } }
        | undefined
    )?.metadata?.idempotencyKey;
    expect(typeof key1).toBe('string');
    expect(typeof key2).toBe('string');
    expect(key1).not.toBe(key2);
    expect(localClose).not.toHaveBeenCalled();
    expect(mockCloseDirect).not.toHaveBeenCalled();

    // A second consecutive conflict throws STATE_CHANGED without falling back.
    unregister?.();
    lifecycleDaemon({
      write: () =>
        refusal('conflict', 'core.pullRequest.close.revisionConflict', {
          kind: 'after_refresh',
          resource: 'pull-request',
        }),
    });
    const conflictRun = lifecycleDispatcher({
      responses: [{ revision: 5 }, { revision: 6 }],
    });
    await expect(
      dispatch.dispatchedPullRequestClose(
        conflictRun.dispatcher,
        () => windowCaller(),
        'golden-ws',
      )('/golden/checkout', 42),
    ).rejects.toThrow('PR state changed. Refresh and try again.');
    expect(mockCloseDirect).not.toHaveBeenCalled();

    // A non-conflict error during the post-conflict refresh propagates instead of masking as STATE_CHANGED.
    unregister?.();
    lifecycleDaemon({
      write: () =>
        refusal('conflict', 'core.pullRequest.close.revisionConflict', {
          kind: 'after_refresh',
          resource: 'pull-request',
        }),
    });
    const refreshFailureRun = lifecycleDispatcher({
      responses: [
        { revision: 5 },
        {
          error: new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.pullRequest.notAuthenticated',
            message: 'GitHub token expired',
            retry: { kind: 'never' },
          }),
        },
      ],
    });
    await expect(
      dispatch.dispatchedPullRequestClose(
        refreshFailureRun.dispatcher,
        () => windowCaller(),
        'golden-ws',
      )('/golden/checkout', 42),
    ).rejects.toMatchObject({
      payload: { code: 'core.pullRequest.notAuthenticated' },
    });
    expect(mockCloseDirect).not.toHaveBeenCalled();
  });

  it('W12c already-closed PR short-circuits on resume without duplicate comment; post-send daemon refusal or lost response invalidates cache and never falls back', async () => {
    // Resume case: PR is already closed -> skip both comment and close.
    const resumeDaemon = lifecycleDaemon();
    const resumeRun = lifecycleDispatcher({
      responses: [{ state: 'closed', revision: 7 }],
    });
    await dispatch.dispatchedPullRequestClose(
      resumeRun.dispatcher,
      () => windowCaller(),
      'golden-ws',
    )('/golden/checkout', 42, 'Split into #99.');
    expect(mockPostCommentDirect).not.toHaveBeenCalled();
    expect(resumeDaemon.instruction).not.toHaveBeenCalled();
    expect(resumeRun.localClose).not.toHaveBeenCalled();
    expect(mockCloseDirect).not.toHaveBeenCalled();

    // Post-send lost response & definitive refusal: invalidate cache, no fallback.
    const cases: ReadonlyArray<{
      label: string;
      err: () => Promise<never>;
      expected: Record<string, unknown>;
    }> = [
      {
        label: 'lost response',
        err: (): Promise<never> => refusal('unavailable', undefined),
        expected: { payload: { kind: 'unavailable' } },
      },
      {
        label: 'notAuthenticated',
        err: (): Promise<never> =>
          refusal('unauthenticated', 'core.pullRequest.notAuthenticated'),
        expected: {
          payload: { code: 'core.pullRequest.notAuthenticated' },
        },
      },
    ];
    for (const c of cases) {
      clearDirect();
      unregister?.();
      const invalidated: Array<{
        owner: string;
        repo: string;
        number: number;
      }> = [];
      const unsub = readModel.onGitHubPullRequestInvalidated((ref) => {
        invalidated.push(ref);
      });
      try {
        lifecycleDaemon({ write: c.err });
        const { dispatcher, localClose } = lifecycleDispatcher({
          responses: [{ revision: 3 }, { revision: 4 }],
        });
        await expect(
          dispatch.dispatchedPullRequestClose(
            dispatcher,
            () => windowCaller(),
            'golden-ws',
          )('/golden/checkout', 42, 'Split into #99.'),
        ).rejects.toMatchObject(c.expected);
        expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
        expect(invalidated).toContainEqual({
          owner: OWNER,
          repo: REPO,
          number: 42,
        });
        expect(localClose).not.toHaveBeenCalled();
        expect(mockCloseDirect).not.toHaveBeenCalled();
      } finally {
        unsub();
      }
    }
  });

  it('W12d non-window callers and pre-send daemon unavailability fall back to in-process core.pullRequest.close once', async () => {
    const d = lifecycleDaemon();
    const { dispatcher, localClose } = lifecycleDispatcher();
    for (const nonWindow of [
      remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, []),
      agentActionCaller(
        { scope: { chatId: 'chat-1' } } as Parameters<
          typeof agentActionCaller
        >[0],
        [],
      ),
      {
        ...windowCaller(),
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
      },
    ]) {
      await dispatch.dispatchedPullRequestClose(
        dispatcher,
        () => nonWindow,
        'golden-ws',
      )('/golden/checkout', 42);
    }
    expect(d.instruction).not.toHaveBeenCalled();
    expect(localClose).toHaveBeenCalledTimes(3);
    expect(mockCloseDirect).not.toHaveBeenCalled();

    const unavailableCases: ReadonlyArray<
      Parameters<typeof lifecycleDaemon>[0]
    > = [
      { reachable: false },
      {
        session: () => Promise.reject(new Error('golden unreachable')),
      },
      { platform: 'win32', offered: [] },
      {
        write: () =>
          refusal('failed_precondition', 'core.pullRequest.noCredential'),
      },
      {
        write: () =>
          refusal('failed_precondition', 'core.client.lease.notFound'),
      },
      {
        write: () => refusal('cancelled', 'core.pullRequest.notSent'),
      },
    ];
    for (const daemonOptions of unavailableCases) {
      clearDirect();
      unregister?.();
      lifecycleDaemon(daemonOptions);
      const fallbackRun = lifecycleDispatcher({
        responses: [{ revision: 3 }, { revision: 4 }],
      });
      await dispatch.dispatchedPullRequestClose(
        fallbackRun.dispatcher,
        () => windowCaller(),
        'golden-ws',
      )('/golden/checkout', 42, 'Split into #99.');
      expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
      expect(fallbackRun.localClose).toHaveBeenCalledTimes(1);
      expect(mockCloseDirect).not.toHaveBeenCalled();
    }
  });

  it('W12e pre-send get failure falls back to closePrForRepo with comment once; post-comment get failure falls back without repeating comment; caller refusals never comment', async () => {
    // 1. Pre-comment get fails -> direct closePrForRepo receives comment once.
    const preCommentFail = lifecycleDispatcher({
      responses: [
        {
          error: new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.pullRequest.projectionUnavailable',
            message: 'projection read failed',
            retry: { kind: 'never' },
          }),
        },
      ],
    });
    await dispatch.dispatchedPullRequestClose(
      preCommentFail.dispatcher,
      () => windowCaller(),
      'golden-ws',
    )('/golden/checkout', 42, 'Split into #99.');
    expect(mockPostCommentDirect).not.toHaveBeenCalled();
    expect(mockCloseDirect).toHaveBeenCalledTimes(1);
    expect(mockCloseDirect).toHaveBeenCalledWith(
      '/golden/checkout',
      42,
      'Split into #99.',
      { owner: OWNER, repo: REPO },
    );

    // 2. Post-comment refresh get fails -> direct closePrForRepo runs WITHOUT repeating comment.
    clearDirect();
    const postCommentFail = lifecycleDispatcher({
      responses: [
        { revision: 3 },
        {
          error: new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.pullRequest.projectionUnavailable',
            message: 'post-comment read failed',
            retry: { kind: 'never' },
          }),
        },
      ],
    });
    await dispatch.dispatchedPullRequestClose(
      postCommentFail.dispatcher,
      () => windowCaller(),
      'golden-ws',
    )('/golden/checkout', 42, 'Split into #99.');
    expect(mockPostCommentDirect).toHaveBeenCalledTimes(1);
    expect(mockCloseDirect).toHaveBeenCalledTimes(1);
    expect(mockCloseDirect).toHaveBeenCalledWith(
      '/golden/checkout',
      42,
      undefined,
      { owner: OWNER, repo: REPO },
    );

    // 3. Caller refusal on pre-comment get rethrows BEFORE commenting or closing.
    clearDirect();
    const refusedRun = lifecycleDispatcher({
      responses: [
        {
          error: new CanopyOperationError({
            kind: 'permission_denied',
            message: 'untrusted caller',
            retry: { kind: 'never' },
          }),
        },
      ],
    });
    await expect(
      dispatch.dispatchedPullRequestClose(
        refusedRun.dispatcher,
        () => windowCaller(),
        'golden-ws',
      )('/golden/checkout', 42, 'Split into #99.'),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(mockPostCommentDirect).not.toHaveBeenCalled();
    expect(mockCloseDirect).not.toHaveBeenCalled();

    // 4. resolveCaller throwing refuses BEFORE commenting or closing.
    clearDirect();
    const anyRun = lifecycleDispatcher();
    await expect(
      dispatch.dispatchedPullRequestClose(
        anyRun.dispatcher,
        () => {
          throw new Error('untracked sender');
        },
        'golden-ws',
      )('/golden/checkout', 42, 'Split into #99.'),
    ).rejects.toThrow('untracked sender');
    expect(mockPostCommentDirect).not.toHaveBeenCalled();
    expect(mockCloseDirect).not.toHaveBeenCalled();
  });
});

import type * as PrAuthFailureModule from '../../lib/github-push-auth-failure';
import type * as PrAuthBrokerErrorsModule from '../../lib/github-broker/errors';

// CAN-9827: github:create-pr's sign-in tag also covers a routed write's
// typed core.pullRequest.notAuthenticated; no other pull request code.
describe('the GitHub sign-in tag for a routed pull request write (CAN-9827)', () => {
  const auth = jest.requireActual<typeof PrAuthFailureModule>(
    '../../lib/github-push-auth-failure',
  );
  const { GitHubBrokerError } = jest.requireActual<
    typeof PrAuthBrokerErrorsModule
  >('../../lib/github-broker/errors');
  const { CanopyOperationError } = jest.requireActual<
    typeof PrWriteRuntimeModule
  >('@canopy/core-runtime');
  type Code = PrWriteProtocolModule.CanopyOperationCode;
  const routed = (code: Code): unknown =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      code,
      message: 'No GitHub credential is configured, or GitHub rejected it.',
      retry: { kind: 'after_refresh', resource: 'github-credential' },
    });

  it.each<[string, unknown, string | undefined]>([
    [
      'the push auth failure',
      new auth.GitHubAuthFailureError(new Error('no')),
      'github_not_authenticated',
    ],
    [
      'the host broker refusal',
      new GitHubBrokerError('not_authenticated', 'no'),
      'github_not_authenticated',
    ],
    [
      'a routed notAuthenticated',
      routed('core.pullRequest.notAuthenticated'),
      'github_not_authenticated',
    ],
    [
      'another routed pull request code',
      routed('core.pullRequest.create.baseRejected'),
      undefined,
    ],
  ])('tags %s as %s', (_name, error, tag) => {
    expect(auth.githubAuthFailureCode(error)).toBe(tag);
  });
});

import type * as CaptureElectronMainModule from '@canopy/desktop-instrumentation/electron/main';
import type * as CaptureNodeEntryModule from '@canopy/desktop-instrumentation/node';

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

  // The test file mocks the node entry for the other suites, so these cases
  // load the real one, then electron/main (or not) in the same fresh registry.
  function loadNodeEntry(): typeof CaptureNodeEntryModule {
    return jest.requireActual<typeof CaptureNodeEntryModule>(
      '@canopy/desktop-instrumentation/node',
    );
  }

  it('routes the node entry to the live PostHog client and app-error handler once electron/main is loaded (CAN-9872)', async () => {
    const node = loadNodeEntry();
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    node.setDesktopPostHogCapturePolicy(ALL_ON);
    expect(node.isDesktopPostHogOperationCaptureEnabled()).toBe(true);

    node.startDesktopOperation('canopy.git_commit');
    node.succeedDesktopOperation('canopy.git_commit');
    expect(events(recorded)).toContain('git:commit_create');

    const report = node.reportMainAppError(new Error('delegate-routed'));
    expect(report?.error.recordedBy).toBe('main');
    // The handler buckets reports; flush delivers them to the SDK mock.
    main.getMainAppErrorHandler().flush();
    expect(recorded.exceptions.length).toBeGreaterThan(0);

    mockCapture.mockClear();
    node.failDesktopOperation('canopy.git_commit', 'error');
    expect(events(recorded)).toContain('git:commit_create');
    const exceptionsBefore = recorded.exceptions.length;
    node.captureDesktopInstrumentationError(new Error('direct-error'));
    main.getMainAppErrorHandler().flush();
    expect(recorded.exceptions.length).toBeGreaterThan(exceptionsBefore);

    expect(node.getDesktopPostHogSession()).toEqual(
      main.getDesktopPostHogSession(),
    );
    const winner = main.getDesktopPostHogSession();
    const stamp = Date.now().toString(16).padStart(12, '0');
    const adopted = node.adoptDesktopPostHogSession({
      sessionId: `${stamp.slice(0, 8)}-${stamp.slice(8)}-7abc-8def-0000000000aa`,
      revision: winner.revision,
    });
    expect(adopted.revision).toBe(winner.revision + 1);
    expect(main.getDesktopPostHogSession()).toEqual(adopted);
  });

  it('routes the email domain through the node entry to electron/main (CAN-9872)', async () => {
    const node = loadNodeEntry();
    const { main } = await load();
    await main.initializePostHogMain(
      () => Promise.resolve(ANON),
      accountSource('Example.COM'),
    );
    expect(await node.getDesktopPostHogEmailDomain()).toBe('example.com');
  });

  function fakeDelegate(session = { sessionId: 'unset', revision: 0 }): {
    delegate: CaptureNodeEntryModule.NodeInstrumentationDelegate;
    mocks: Record<
      keyof CaptureNodeEntryModule.NodeInstrumentationDelegate,
      jest.Mock
    >;
  } {
    const mocks = {
      startDesktopOperation: jest.fn(),
      succeedDesktopOperation: jest.fn(),
      failDesktopOperation: jest.fn(),
      captureDesktopInstrumentationError: jest.fn(),
      setDesktopPostHogCapturePolicy: jest.fn(),
      isDesktopPostHogOperationCaptureEnabled: jest.fn(() => true),
      getDesktopPostHogEmailDomain: jest.fn(() => Promise.resolve('x.test')),
      getDesktopPostHogSession: jest.fn(() => session),
      carryDesktopPostHogSession: jest.fn(
        (state: { sessionId: string; revision: number }) => state,
      ),
      adoptDesktopPostHogSession: jest.fn(
        (proposal: { sessionId: string; revision: number }) => proposal,
      ),
      captureDesktopPostHogEvent: jest.fn(),
      reportMainAppError: jest.fn(() => undefined),
    };
    return { delegate: mocks, mocks };
  }

  it('hands every argument, options included, to the registered delegate unchanged (CAN-9872)', () => {
    const node = loadNodeEntry();
    const { delegate, mocks } = fakeDelegate();
    node.registerNodeInstrumentationDelegate(delegate);
    const opOptions = { operationKey: 'k', context: { a: 'b' } };
    const err = new Error('boom');
    const errOptions = { context: { c: 'd' } };
    const reportOptions = { source: 'src' };
    const context = { e: 'f' };

    node.startDesktopOperation('canopy.git_commit', opOptions);
    node.succeedDesktopOperation('canopy.git_commit', opOptions);
    node.failDesktopOperation('canopy.git_commit', 'abandoned', opOptions);
    node.captureDesktopInstrumentationError(err, errOptions);
    node.captureDesktopPostHogEvent('desktop:evt', context);
    node.reportMainAppError(err, reportOptions);
    node.setDesktopPostHogCapturePolicy(ALL_OFF);

    expect(mocks.startDesktopOperation).toHaveBeenCalledWith(
      'canopy.git_commit',
      opOptions,
    );
    expect(mocks.succeedDesktopOperation).toHaveBeenCalledWith(
      'canopy.git_commit',
      opOptions,
    );
    expect(mocks.failDesktopOperation).toHaveBeenCalledWith(
      'canopy.git_commit',
      'abandoned',
      opOptions,
    );
    expect(mocks.captureDesktopInstrumentationError).toHaveBeenCalledWith(
      err,
      errOptions,
    );
    expect(mocks.captureDesktopPostHogEvent).toHaveBeenCalledWith(
      'desktop:evt',
      context,
    );
    expect(mocks.reportMainAppError).toHaveBeenCalledWith(err, reportOptions);
    expect(mocks.setDesktopPostHogCapturePolicy).toHaveBeenCalledWith(ALL_OFF);
    expect(node.isDesktopPostHogOperationCaptureEnabled()).toBe(true);
  });

  it('replays the latest pre-registration policy and keeps the session id on late registration (CAN-9872)', () => {
    const node = loadNodeEntry();
    node.setDesktopPostHogCapturePolicy(ALL_OFF);
    node.setDesktopPostHogCapturePolicy(ALL_ON);
    const early = node.getDesktopPostHogSession();

    const { delegate, mocks } = fakeDelegate({
      sessionId: 'delegate',
      revision: 4,
    });
    node.registerNodeInstrumentationDelegate(delegate);

    expect(mocks.setDesktopPostHogCapturePolicy).toHaveBeenCalledTimes(1);
    expect(mocks.setDesktopPostHogCapturePolicy).toHaveBeenCalledWith(ALL_ON);
    expect(mocks.carryDesktopPostHogSession).toHaveBeenCalledWith(early);
  });

  it('does not re-carry a session or policy on re-registration (CAN-9872)', () => {
    const node = loadNodeEntry();
    node.setDesktopPostHogCapturePolicy(ALL_ON);
    const early = node.getDesktopPostHogSession();
    const first = fakeDelegate();
    node.registerNodeInstrumentationDelegate(first.delegate);
    expect(first.mocks.carryDesktopPostHogSession).toHaveBeenCalledWith(early);

    // Dev reload: unregister, then a newer delegate registers.
    node.registerNodeInstrumentationDelegate(undefined);
    const second = fakeDelegate();
    node.registerNodeInstrumentationDelegate(second.delegate);
    expect(second.mocks.carryDesktopPostHogSession).not.toHaveBeenCalled();
    expect(second.mocks.setDesktopPostHogCapturePolicy).not.toHaveBeenCalled();
  });

  it('still registers, warns, and keeps state for a retry when the replay throws (CAN-9872)', () => {
    const emit = jest
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    const node = loadNodeEntry();
    node.setDesktopPostHogCapturePolicy(ALL_ON);
    const early = node.getDesktopPostHogSession();
    const broken = fakeDelegate();
    broken.mocks.carryDesktopPostHogSession.mockImplementation(() => {
      throw new Error('carry failed');
    });
    broken.mocks.setDesktopPostHogCapturePolicy.mockImplementation(() => {
      throw new Error('policy failed');
    });

    expect(() =>
      node.registerNodeInstrumentationDelegate(broken.delegate),
    ).not.toThrow();
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(
      expect.stringContaining('carry failed'),
      'DesktopInstrumentationDelegateWarning',
    );
    // The delegate is live despite the failed carry-over.
    node.startDesktopOperation('canopy.git_commit');
    expect(broken.mocks.startDesktopOperation).toHaveBeenCalledTimes(1);

    // Nothing was cleared, so the next registration retries both steps.
    const healthy = fakeDelegate();
    node.registerNodeInstrumentationDelegate(healthy.delegate);
    expect(healthy.mocks.carryDesktopPostHogSession).toHaveBeenCalledWith(
      early,
    );
    expect(healthy.mocks.setDesktopPostHogCapturePolicy).toHaveBeenCalledWith(
      ALL_ON,
    );
  });

  it('drops state kept for retry once a live policy or session supersedes it (CAN-9872)', () => {
    jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const node = loadNodeEntry();
    node.setDesktopPostHogCapturePolicy(ALL_ON);
    node.getDesktopPostHogSession();
    const broken = fakeDelegate();
    broken.mocks.carryDesktopPostHogSession.mockImplementation(() => {
      throw new Error('carry failed');
    });
    broken.mocks.setDesktopPostHogCapturePolicy.mockImplementationOnce(() => {
      throw new Error('policy failed');
    });
    node.registerNodeInstrumentationDelegate(broken.delegate);

    // Newer live state goes straight to the delegate.
    node.setDesktopPostHogCapturePolicy(ALL_OFF);
    const stamp = Date.now().toString(16).padStart(12, '0');
    node.adoptDesktopPostHogSession({
      sessionId: `${stamp.slice(0, 8)}-${stamp.slice(8)}-7abc-8def-0000000000cc`,
      revision: 0,
    });

    node.registerNodeInstrumentationDelegate(undefined);
    const next = fakeDelegate();
    node.registerNodeInstrumentationDelegate(next.delegate);
    expect(next.mocks.setDesktopPostHogCapturePolicy).not.toHaveBeenCalled();
    expect(next.mocks.carryDesktopPostHogSession).not.toHaveBeenCalled();
  });

  it('carries a session into electron/main keeping its id and never lowering the revision (CAN-9872)', async () => {
    const node = loadNodeEntry();
    const stamp = Date.now().toString(16).padStart(12, '0');
    const sessionId = `${stamp.slice(0, 8)}-${stamp.slice(8)}-7abc-8def-0000000000bb`;
    node.adoptDesktopPostHogSession({
      sessionId,
      revision: node.getDesktopPostHogSession().revision,
    });
    const early = node.getDesktopPostHogSession();
    expect(early.revision).toBe(1);

    // electron/main is loaded after the node entry already served a session.
    const { main } = await load();
    expect(main.getDesktopPostHogSession().sessionId).toBe(sessionId);
    expect(main.getDesktopPostHogSession().revision).toBeGreaterThan(
      early.revision,
    );
  });

  it('registers without adopting or replaying when nothing happened before (CAN-9872)', () => {
    const node = loadNodeEntry();
    const { delegate, mocks } = fakeDelegate();
    node.registerNodeInstrumentationDelegate(delegate);
    expect(mocks.carryDesktopPostHogSession).not.toHaveBeenCalled();
    expect(mocks.setDesktopPostHogCapturePolicy).not.toHaveBeenCalled();
  });

  it('warns once, only in Electron main, when the headless path is taken before registration (CAN-9872)', () => {
    const emit = jest
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    const proc = process as { type?: string };
    const hadType = 'type' in proc;
    const priorType = proc.type;
    try {
      // Plain Node host: headless by design, no warning.
      loadNodeEntry().startDesktopOperation('canopy.git_commit');
      expect(emit).not.toHaveBeenCalled();

      Object.defineProperty(process.versions, 'electron', {
        value: '1.0.0',
        configurable: true,
      });
      proc.type = 'browser';
      jest.resetModules();
      const node = loadNodeEntry();
      node.captureDesktopPostHogEvent('desktop:evt');
      node.startDesktopOperation('canopy.git_commit');
      node.reportMainAppError(new Error('early'));
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(
        expect.stringContaining('dropped a PostHog event'),
        'DesktopInstrumentationDelegateWarning',
      );
    } finally {
      Reflect.deleteProperty(process.versions, 'electron');
      if (hadType) proc.type = priorType;
      else Reflect.deleteProperty(proc, 'type');
    }
  });

  it('falls back to inert headless defaults when electron/main is not loaded (CAN-9872)', () => {
    const node = loadNodeEntry();

    node.setDesktopPostHogCapturePolicy(ALL_ON);
    node.startDesktopOperation('canopy.git_commit');
    node.succeedDesktopOperation('canopy.git_commit');
    node.captureDesktopPostHogEvent('desktop:sentinel_event');
    expect(node.isDesktopPostHogOperationCaptureEnabled()).toBe(false);

    const report = node.reportMainAppError(new Error('headless'));
    expect(report?.disposition).toBe('none');
    // Nothing recorded it, so a downstream handler may still capture it.
    expect(report?.error.recordedBy).toBeUndefined();
    expect(mockConstructor).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();

    const first = node.getDesktopPostHogSession();
    expect(first.revision).toBe(0);
    const stamp = Date.now().toString(16).padStart(12, '0');
    const proposal = (
      tail: string,
    ): { sessionId: string; revision: number } => ({
      sessionId: `${stamp.slice(0, 8)}-${stamp.slice(8)}-7abc-8def-${tail}`,
      revision: 0,
    });
    const winner = node.adoptDesktopPostHogSession(proposal('000000000001'));
    expect(winner).toEqual({
      sessionId: proposal('000000000001').sessionId,
      revision: 1,
    });
    // A delayed proposal against the old revision cannot resurrect a session.
    expect(node.adoptDesktopPostHogSession(proposal('000000000002'))).toEqual(
      winner,
    );
    expect(() =>
      node.adoptDesktopPostHogSession({ sessionId: 'nope', revision: 0 }),
    ).toThrow('Invalid PostHog session proposal');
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

describe('desktop-instrumentation-lifecycle (CAN-9873)', () => {
  const originalGetSystemVersionDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'getSystemVersion',
  );

  beforeEach(() => {
    Object.defineProperty(process, 'getSystemVersion', {
      configurable: true,
      writable: true,
      value: () => '15.2.0',
    });
  });

  afterAll(() => {
    if (originalGetSystemVersionDescriptor) {
      Object.defineProperty(
        process,
        'getSystemVersion',
        originalGetSystemVersionDescriptor,
      );
    } else {
      Reflect.deleteProperty(process, 'getSystemVersion');
    }
  });

  it('filters null, guest, and missing emails and wires startDesktopInstrumentationWithDeps', async () => {
    let capturedArgs:
      | {
          keyFn: unknown;
          accountSource: {
            getSnapshot: () => Promise<string | null>;
            onSnapshotChanged: (
              listener: (domain: string | null) => void,
            ) => () => void;
          };
          installLaunchFn: unknown;
          platformFn: () => { osVersion: string; cpuArchitecture: string };
        }
      | undefined;
    const initResults: Array<{ enabled: boolean; reason?: string }> = [
      { enabled: false, reason: 'network_error' },
      { enabled: false, reason: 'disabled' },
      { enabled: true },
    ];
    const mockInitPostHogMain = jest.fn(
      (
        keyFn: unknown,
        accountSource: {
          getSnapshot: () => Promise<string | null>;
          onSnapshotChanged: (
            listener: (domain: string | null) => void,
          ) => () => void;
        },
        installLaunchFn: unknown,
        platformFn: () => { osVersion: string; cpuArchitecture: string },
      ) => {
        capturedArgs = { keyFn, accountSource, installLaunchFn, platformFn };
        return Promise.resolve(initResults.shift() ?? { enabled: true });
      },
    );
    const mockSuspendPostHogMain = jest.fn();
    const mockGetEmailDomain = jest.fn((email?: string) =>
      email ? (email.split('@')[1] ?? null) : null,
    );
    const mockRecordAppDiagnostic = jest.fn();
    const mockGetInstallLaunch = jest.fn();
    const mockGetAnonymousKey = jest.fn();
    const mockLoadCloudAccount = jest.fn();
    const mockUnsubscribeCloudAccount = jest.fn();
    type TestAccount = {
      apiKey: string;
      authMode?: 'guest' | 'user';
      capabilities: string[];
      createdAt: string;
      updatedAt: string;
      account?: {
        id: string;
        email?: string;
        name: string;
        role?: 'ADMIN' | 'DEVELOPER' | 'VIEWER';
      };
    };
    type AccountListener = (account: TestAccount | null) => void;
    let accountListener: AccountListener | undefined;
    const mockSubscribeCloudAccount = jest.fn((cb: AccountListener) => {
      accountListener = cb;
      return mockUnsubscribeCloudAccount;
    });
    const fakePolicy = {
      whenSettled: jest.fn(),
      getEffectiveUsageDataPolicy: jest.fn(),
      subscribe: jest.fn(),
    };
    let lifecycleStart: (() => void) | undefined;
    const mockInstallLifecycle = jest.fn(
      (_policy: unknown, _suspend: unknown, start: () => void) => {
        lifecycleStart = start;
      },
    );

    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@canopy/desktop-instrumentation/electron/main', () => ({
          initializePostHogMain: mockInitPostHogMain,
          suspendPostHogMain: mockSuspendPostHogMain,
        }));
        jest.doMock('@canopy/desktop-instrumentation/posthog-account', () => ({
          getPostHogEmailDomain: mockGetEmailDomain,
        }));
        jest.doMock('../../observability', () => ({
          getObservabilityService: (): { recordAppDiagnostic: jest.Mock } => ({
            recordAppDiagnostic: mockRecordAppDiagnostic,
          }),
        }));
        jest.doMock('../../lib/anonymous-id', () => ({
          getPostHogInstallLaunch: mockGetInstallLaunch,
          getStablePostHogAnonymousKey: mockGetAnonymousKey,
        }));
        jest.doMock('../../lib/canopy-cloud-account-store', () => ({
          loadCanopyCloudAccount: mockLoadCloudAccount,
          subscribeCanopyCloudAccountChanges: mockSubscribeCloudAccount,
        }));
        jest.doMock('../../lib/usage-data-policy', () => ({
          getUsageDataPolicy: (): typeof fakePolicy => fakePolicy,
        }));
        jest.doMock('../../lib/usage-data-policy-host', () => ({
          installPostHogMainLifecycle: mockInstallLifecycle,
        }));

        const {
          getInstrumentationAccountEmail,
          startDesktopInstrumentation: startDesktopInstrumentationWithDeps,
        } = await import('../../lib/desktop-instrumentation-lifecycle');

        expect(getInstrumentationAccountEmail(null)).toBeUndefined();
        expect(
          getInstrumentationAccountEmail({
            apiKey: 'k',
            authMode: 'guest',
            capabilities: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            account: {
              id: 'g1',
              email: 'guest@example.com',
              name: 'Guest',
              role: 'DEVELOPER',
            },
          }),
        ).toBeUndefined();
        expect(
          getInstrumentationAccountEmail({
            apiKey: 'k',
            capabilities: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            account: {
              id: 'u1',
              email: 'alice@canopy.dev',
              name: 'Alice',
              role: 'DEVELOPER',
            },
          }),
        ).toBe('alice@canopy.dev');
        expect(
          getInstrumentationAccountEmail({
            apiKey: 'k',
            capabilities: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }),
        ).toBeUndefined();

        mockLoadCloudAccount.mockResolvedValue({
          apiKey: 'k',
          capabilities: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          account: { id: 'u1', email: 'dev@canopy.dev', name: 'Dev' },
        });

        let underArm64 = true;
        const broadcastEmailDomain = jest.fn();
        startDesktopInstrumentationWithDeps({
          isRunningUnderArm64Translation: () => underArm64,
          broadcastEmailDomain,
        });

        expect(mockInstallLifecycle).toHaveBeenCalledWith(
          fakePolicy,
          mockSuspendPostHogMain,
          expect.any(Function),
        );
        lifecycleStart?.();

        expect(mockInitPostHogMain).toHaveBeenCalledTimes(1);
        if (!capturedArgs) throw new Error('initializePostHogMain not called');
        expect(capturedArgs.keyFn).toBe(mockGetAnonymousKey);
        expect(capturedArgs.installLaunchFn).toBe(mockGetInstallLaunch);

        await expect(capturedArgs.accountSource.getSnapshot()).resolves.toBe(
          'canopy.dev',
        );
        const onDomain = jest.fn();
        expect(capturedArgs.accountSource.onSnapshotChanged(onDomain)).toBe(
          mockUnsubscribeCloudAccount,
        );

        accountListener?.({
          apiKey: 'k',
          capabilities: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          account: { id: 'u2', email: 'team@acme.org', name: 'Team' },
        });
        expect(onDomain).toHaveBeenCalledWith('acme.org');
        expect(broadcastEmailDomain).toHaveBeenCalledWith('acme.org');

        accountListener?.({
          apiKey: 'k',
          authMode: 'guest',
          capabilities: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          account: { id: 'g2', email: 'guest@acme.org', name: 'Guest' },
        });
        expect(onDomain).toHaveBeenCalledWith(null);
        expect(broadcastEmailDomain).toHaveBeenCalledWith(null);

        expect(capturedArgs.platformFn()).toEqual({
          osVersion: '15.2.0',
          cpuArchitecture: 'arm64',
        });
        underArm64 = false;
        expect(capturedArgs.platformFn()).toEqual({
          osVersion: '15.2.0',
          cpuArchitecture: process.arch,
        });

        await Promise.resolve();
        expect(mockRecordAppDiagnostic).toHaveBeenCalledWith(
          expect.objectContaining({
            version: 1,
            kind: 'desktop_instrumentation_init_failed',
            reason: 'posthog: network_error',
          }),
        );

        mockRecordAppDiagnostic.mockClear();
        lifecycleStart?.();
        await Promise.resolve();

        lifecycleStart?.();
        await Promise.resolve();
        expect(mockRecordAppDiagnostic).not.toHaveBeenCalled();
      });
    } finally {
      forgetDoMock('@canopy/desktop-instrumentation/electron/main');
      forgetDoMock('@canopy/desktop-instrumentation/posthog-account');
      forgetDoMock('../../observability');
      forgetDoMock('../../lib/anonymous-id');
      forgetDoMock('../../lib/canopy-cloud-account-store');
      forgetDoMock('../../lib/usage-data-policy');
      forgetDoMock('../../lib/usage-data-policy-host');
    }
  });
});

import type * as HygieneOsModule from 'node:os';

/**
 * Local memory consolidation stale-alert hygiene and explorer overflow dedupe
 * (CAN-9870): pins shared failure-episode anchoring across
 * `core.memory.consolidation.run` / `consolidation-scheduler.ts` (`setTimeout`)
 * and `local-memory:list` overflow warning deduplication in `explorer.ts`.
 */
describe('local memory consolidation stale-alert hygiene (CAN-9870)', () => {
  const fsModule = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
  const osModule = jest.requireActual<typeof HygieneOsModule>('node:os');
  const pathModule =
    jest.requireActual<typeof MemoryReadsPathModule>('node:path');
  const createdDirs: string[] = [];

  const createScopeDir = (): string => {
    const dir = fsModule.realpathSync(
      fsModule.mkdtempSync(
        pathModule.join(osModule.tmpdir(), 'canopy-mem-hygiene-'),
      ),
    );
    createdDirs.push(dir);
    return dir;
  };

  beforeAll(async () => {
    // Earlier describe blocks call jest.resetModules(), which clears the
    // canopy data-root resolver registration needed by memory-store containment.
    await import('../../lib/paths');
  });

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      fsModule.rmSync(dir, { recursive: true, force: true });
    }
  });

  const ZERO_METRICS = {
    indexBytes: 0,
    topicCount: 0,
    topicBytes: 0,
    inputBytes: 0,
    growthBytes: 0,
    growthRatio: null,
    brokenLinkCount: 0,
    orphanTopicCount: 0,
    repairedLinkCount: 0,
  };

  it('does not alert on first evaluation of legacy failure state, seeds from oldest retained failure, and keeps preflight and post-run checks on one anchor', async () => {
    const { ConsolidationHygieneTracker } =
      await import('../../memory/local/consolidation-hygiene');
    const {
      readConsolidationState,
      recordConsolidationRun,
      seedLegacyFailureEpisode,
    } = await import('../../memory/local/consolidation-state');

    const scopeDir = createScopeDir();
    const lastConsolidatedAt = '2026-01-01T00:00:00.000Z';
    const oldestFailedAt = '2026-01-05T00:00:00.000Z';
    const history = Array.from({ length: 30 }, (_, index) => ({
      at: new Date(
        Date.parse(oldestFailedAt) + index * 3_600_000,
      ).toISOString(),
      result: 'failed' as const,
      metrics: null,
    }));
    fsModule.writeFileSync(
      pathModule.join(scopeDir, 'consolidation-state.json'),
      JSON.stringify({
        version: 1,
        lastConsolidatedAt,
        lastInputHash: 'a'.repeat(64),
        lastRunAt: history[history.length - 1]?.at,
        lastResult: 'failed',
        lastReason: 'timeout',
        history,
      }),
    );

    const tracker = new ConsolidationHygieneTracker();
    const alerts: Array<{ daysFailing: number; daysSinceSuccess: number }> = [];
    const nowIso = '2026-01-10T00:00:00.000Z';
    const nowMs = Date.parse(nowIso);

    // First evaluation of legacy state without failureEpisodeStartedAt must
    // not alert; instead the episode start is seeded and saved first.
    const initialState = await readConsolidationState(scopeDir);
    expect(initialState?.failureEpisodeStartedAt).toBeUndefined();
    expect(
      tracker.evaluateStaleAlert(scopeDir, initialState, {
        nowMs,
        onAlert: (alert) =>
          alerts.push({
            daysFailing: alert.daysFailing,
            daysSinceSuccess: alert.daysSinceSuccess,
          }),
      }),
    ).toBeNull();
    expect(alerts).toHaveLength(0);

    // Seed from the oldest failed run in retained history (not lastConsolidatedAt).
    const seededState = await seedLegacyFailureEpisode(scopeDir, {
      now: nowIso,
    });
    expect(seededState?.failureEpisodeStartedAt).toBe(oldestFailedAt);
    const persistedSeeded = await readConsolidationState(scopeDir);
    expect(persistedSeeded?.failureEpisodeStartedAt).toBe(oldestFailedAt);

    // Preflight evaluation reads the saved anchor and alerts once.
    const first = tracker.evaluateStaleAlert(scopeDir, persistedSeeded, {
      nowMs,
      onAlert: (alert) =>
        alerts.push({
          daysFailing: alert.daysFailing,
          daysSinceSuccess: alert.daysSinceSuccess,
        }),
    });
    expect(first).not.toBeNull();
    expect(alerts).toEqual([{ daysFailing: 5, daysSinceSuccess: 9 }]);

    // Recording another failure keeps that exact same saved anchor so the
    // post-run stale check agrees with preflight and cannot alert twice.
    await recordConsolidationRun(scopeDir, {
      result: 'failed',
      reason: 'timeout',
      at: nowIso,
      metrics: ZERO_METRICS,
    });
    const updatedState = await readConsolidationState(scopeDir);
    expect(updatedState?.failureEpisodeStartedAt).toBe(oldestFailedAt);

    const second = tracker.evaluateStaleAlert(scopeDir, updatedState, {
      nowMs,
      onAlert: (alert) =>
        alerts.push({
          daysFailing: alert.daysFailing,
          daysSinceSuccess: alert.daysSinceSuccess,
        }),
    });
    expect(second).toBeNull();
    expect(alerts).toHaveLength(1);

    // A verified success clears failureEpisodeStartedAt and re-arms the tracker.
    await recordConsolidationRun(scopeDir, {
      result: 'success',
      inputHash: 'b'.repeat(64),
      at: '2026-01-10T01:00:00.000Z',
      metrics: ZERO_METRICS,
    });
    const recoveredState = await readConsolidationState(scopeDir);
    expect(recoveredState?.failureEpisodeStartedAt).toBeUndefined();
    expect(
      tracker.evaluateStaleAlert(scopeDir, recoveredState, {
        nowMs: Date.parse('2026-01-10T01:00:00.000Z'),
        onAlert: () => alerts.push({ daysFailing: 0, daysSinceSuccess: 0 }),
      }),
    ).toBeNull();
  });

  it('seeds legacy failure state from now when no failed run is retained and never blames lastConsolidatedAt for a quiet stretch', async () => {
    const { ConsolidationHygieneTracker } =
      await import('../../memory/local/consolidation-hygiene');
    const {
      readConsolidationState,
      recordConsolidationRun,
      seedLegacyFailureEpisode,
    } = await import('../../memory/local/consolidation-state');

    // Legacy failing state with no failed run in retained history seeds from now.
    const emptyHistoryScope = createScopeDir();
    fsModule.writeFileSync(
      pathModule.join(emptyHistoryScope, 'consolidation-state.json'),
      JSON.stringify({
        version: 1,
        lastConsolidatedAt: '2026-01-01T00:00:00.000Z',
        lastInputHash: 'a'.repeat(64),
        lastRunAt: '2026-01-02T00:00:00.000Z',
        lastResult: 'failed',
        lastReason: 'timeout',
        history: [],
      }),
    );

    const tracker = new ConsolidationHygieneTracker();
    const onAlert = jest.fn();
    const seedNowIso = '2026-01-10T00:00:00.000Z';
    const initialEmpty = await readConsolidationState(emptyHistoryScope);
    expect(
      tracker.evaluateStaleAlert(emptyHistoryScope, initialEmpty, {
        nowMs: Date.parse(seedNowIso),
        onAlert,
      }),
    ).toBeNull();
    expect(onAlert).not.toHaveBeenCalled();

    const seededFromNow = await seedLegacyFailureEpisode(emptyHistoryScope, {
      now: seedNowIso,
    });
    expect(seededFromNow?.failureEpisodeStartedAt).toBe(seedNowIso);
    expect(
      tracker.evaluateStaleAlert(emptyHistoryScope, seededFromNow, {
        nowMs: Date.parse(seedNowIso),
        onAlert,
      }),
    ).toBeNull();
    expect(onAlert).not.toHaveBeenCalled();

    // Three days later, preflight alerts once and a subsequent failure keeps
    // the same saved anchor so the post-run check does not alert twice.
    const threeDaysLaterIso = '2026-01-13T00:00:00.000Z';
    const threeDaysLaterMs = Date.parse(threeDaysLaterIso);
    const alert = tracker.evaluateStaleAlert(emptyHistoryScope, seededFromNow, {
      nowMs: threeDaysLaterMs,
      onAlert,
    });
    expect(alert?.daysFailing).toBe(3);
    expect(alert?.daysSinceSuccess).toBe(12);
    expect(onAlert).toHaveBeenCalledTimes(1);

    await recordConsolidationRun(emptyHistoryScope, {
      result: 'failed',
      reason: 'timeout',
      at: threeDaysLaterIso,
      metrics: ZERO_METRICS,
    });
    const afterFollowupFailure =
      await readConsolidationState(emptyHistoryScope);
    expect(afterFollowupFailure?.failureEpisodeStartedAt).toBe(seedNowIso);
    expect(
      tracker.evaluateStaleAlert(emptyHistoryScope, afterFollowupFailure, {
        nowMs: threeDaysLaterMs,
        onAlert,
      }),
    ).toBeNull();
    expect(onAlert).toHaveBeenCalledTimes(1);

    // Legacy quiet stretch of 29 skipped runs plus one recent failure seeds
    // from that recent failure rather than lastConsolidatedAt.
    const quietStretchScope = createScopeDir();
    const recentFailureAt = '2026-01-09T23:00:00.000Z';
    const quietHistory = [
      ...Array.from({ length: 29 }, (_, index) => ({
        at: new Date(
          Date.parse('2026-01-05T00:00:00.000Z') + index * 3_600_000,
        ).toISOString(),
        result: 'skipped' as const,
        metrics: null,
      })),
      { at: recentFailureAt, result: 'failed' as const, metrics: null },
    ];
    fsModule.writeFileSync(
      pathModule.join(quietStretchScope, 'consolidation-state.json'),
      JSON.stringify({
        version: 1,
        lastConsolidatedAt: '2026-01-01T00:00:00.000Z',
        lastInputHash: 'a'.repeat(64),
        lastRunAt: recentFailureAt,
        lastResult: 'failed',
        lastReason: 'network',
        history: quietHistory,
      }),
    );

    const seededQuiet = await seedLegacyFailureEpisode(quietStretchScope, {
      now: seedNowIso,
    });
    expect(seededQuiet?.failureEpisodeStartedAt).toBe(recentFailureAt);
    expect(
      tracker.evaluateStaleAlert(quietStretchScope, seededQuiet, {
        nowMs: Date.parse(seedNowIso),
        onAlert,
      }),
    ).toBeNull();
    expect(onAlert).toHaveBeenCalledTimes(1);
  });

  it('preserves earliest failure after a retained success in legacy history and keeps preflight and stale check in agreement', async () => {
    const { ConsolidationHygieneTracker } =
      await import('../../memory/local/consolidation-hygiene');
    const {
      readConsolidationState,
      recordConsolidationRun,
      seedLegacyFailureEpisode,
    } = await import('../../memory/local/consolidation-state');

    const scopeDir = createScopeDir();
    const firstFailureAt = '2026-01-05T00:00:00.000Z';
    fsModule.writeFileSync(
      pathModule.join(scopeDir, 'consolidation-state.json'),
      JSON.stringify({
        version: 1,
        lastConsolidatedAt: '2026-01-01T00:00:00.000Z',
        lastInputHash: 'a'.repeat(64),
        lastRunAt: firstFailureAt,
        lastResult: 'failed',
        lastReason: 'timeout',
        history: [
          { at: '2025-12-20T00:00:00.000Z', result: 'failed', metrics: null },
          { at: '2026-01-01T00:00:00.000Z', result: 'success', metrics: null },
          { at: firstFailureAt, result: 'failed', metrics: null },
        ],
      }),
    );

    const tracker = new ConsolidationHygieneTracker();
    const onAlert = jest.fn();
    const nowIso = '2026-01-10T00:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const initial = await readConsolidationState(scopeDir);
    expect(
      tracker.evaluateStaleAlert(scopeDir, initial, { nowMs, onAlert }),
    ).toBeNull();
    expect(onAlert).not.toHaveBeenCalled();

    const seeded = await seedLegacyFailureEpisode(scopeDir, { now: nowIso });
    expect(seeded?.failureEpisodeStartedAt).toBe(firstFailureAt);

    const first = tracker.evaluateStaleAlert(scopeDir, seeded, {
      nowMs,
      onAlert,
    });
    expect(first?.daysFailing).toBe(5);
    expect(first?.daysSinceSuccess).toBe(9);
    expect(onAlert).toHaveBeenCalledTimes(1);

    await recordConsolidationRun(scopeDir, {
      result: 'failed',
      reason: 'timeout',
      at: nowIso,
      metrics: ZERO_METRICS,
    });
    const updated = await readConsolidationState(scopeDir);
    expect(updated?.failureEpisodeStartedAt).toBe(firstFailureAt);
    expect(
      tracker.evaluateStaleAlert(scopeDir, updated, { nowMs, onAlert }),
    ).toBeNull();
    expect(onAlert).toHaveBeenCalledTimes(1);
  });

  it('keeps TOO_MANY_FILES error on every local-memory:list overflow while deduplicating the warning state until count drops', async () => {
    const { listLocalMemoryFiles, localMemoryExplorerTestExports } =
      await import('../../memory/local/explorer');

    localMemoryExplorerTestExports.reset();
    const scopeDir = createScopeDir();
    // Initialize the v2 scope manifest on an empty scope so backfill is a no-op
    // before seeding the 2,001 inbox notes.
    expect(await listLocalMemoryFiles(scopeDir)).toEqual([]);

    const inboxDir = pathModule.join(scopeDir, 'inbox');
    fsModule.mkdirSync(inboxDir, { recursive: true });
    for (let i = 0; i < 2_001; i += 1) {
      fsModule.writeFileSync(
        pathModule.join(inboxDir, `note-${i}.md`),
        'note\n',
      );
    }

    await expect(listLocalMemoryFiles(scopeDir)).rejects.toThrow(
      'There are too many memory files to browse.',
    );
    expect(
      localMemoryExplorerTestExports.isRootInTooManyFilesState(scopeDir),
    ).toBe(true);
    await expect(listLocalMemoryFiles(scopeDir)).rejects.toThrow(
      'There are too many memory files to browse.',
    );

    fsModule.rmSync(inboxDir, { recursive: true, force: true });
    const files = await listLocalMemoryFiles(scopeDir);
    expect(files).toEqual([]);
    expect(
      localMemoryExplorerTestExports.isRootInTooManyFilesState(scopeDir),
    ).toBe(false);
  });
});

describe('approval rules daemon route equivalence and remote-bridge guard (CAN-3166)', () => {
  // These cases drive main's own preferences writer (its write fences and
  // updatePreferencesFile). The compiled rows make the daemon that writer
  // (CAN-8422), and main's store would then wait on a daemon session this
  // file never opens, so load this block under legacy rows, as a build
  // before the flip has them.
  const OWNERSHIP = '@canopy/core-runtime/storage/storage-ownership.generated';
  beforeAll(() => {
    jest.doMock(OWNERSHIP, () => {
      const actual = jest.requireActual<{
        STORAGE_OWNERSHIP: ReadonlyArray<{ id: string }>;
      }>(OWNERSHIP);
      return {
        ...actual,
        STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
          row.id === 'preferences'
            ? {
                ...row,
                transitionOwner: 'legacy' as const,
                currentWriters: ['electron_main' as const],
              }
            : row,
        ),
      };
    });
    jest.resetModules();
  });
  afterAll(() => {
    forgetDoMock(OWNERSHIP);
    jest.resetModules();
  });

  const localSender = { id: 42 };
  const rule = {
    id: 'rule-equiv-1',
    behavior: 'allow' as const,
    target: { kind: 'command' as const, pattern: 'pnpm test *' },
    createdAt: '2026-12-10T00:00:00.000Z',
    origin: 'settings' as const,
  };

  function makeSession(overrides: {
    query?: jest.Mock;
    instruction?: jest.Mock;
    has?: (section: string, name: string) => boolean;
    controller?: AbortController;
  }): {
    query: jest.Mock;
    instruction: jest.Mock;
    signal: AbortSignal;
    manifest: {
      has: (section: string, name: string) => boolean;
    };
  } {
    const controller = overrides.controller ?? new AbortController();
    return {
      query: overrides.query ?? jest.fn(),
      instruction: overrides.instruction ?? jest.fn(),
      signal: controller.signal,
      manifest: {
        has: overrides.has ?? ((): boolean => true),
      },
    };
  }

  it('routes list, resolveDefault, add, remove and modeSet to the daemon with identical IPC results', async () => {
    const {
      addApprovalRuleInDaemon,
      listApprovalRulesInDaemon,
      removeApprovalRuleInDaemon,
      resolveApprovalDefaultInDaemon,
      setApprovalModeInDaemon,
      DAEMON_APPROVAL_RULES_PLATFORMS,
    } = await import('../daemon-approvals-route');
    // Windows keeps the retained callback until the live enforcement cutover.
    expect(DAEMON_APPROVAL_RULES_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: false,
    });
    const {
      getGlobalApprovalRulesRevision,
      getWorkspaceApprovalRulesRevision,
    } = await import('../../approvals/rule-revisions');

    const query = jest.fn((name: string) => {
      if (name === 'core.approval.rules.list') {
        return Promise.resolve({ project: [rule], global: [] });
      }
      if (name === 'core.approval.defaultMode.resolve') {
        return Promise.resolve({
          mode: 'auto',
          resolvedProjectId: 'ws-1',
          surface: 'worktree',
        });
      }
      return Promise.reject(new Error(`Unexpected query: ${name}`));
    });
    const instruction = jest.fn((name: string) => {
      if (name === 'core.approval.mode.set') {
        return Promise.resolve({
          projectId: 'ws-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          mode: 'auto',
          isDowngrade: false,
          revokesFullAccess: false,
          policyRevision: 1,
        });
      }
      return Promise.resolve({
        scope: 'project',
        workspaceId: 'ws-1',
        ruleId: rule.id,
        policyRevision: 1,
      });
    });
    const session = makeSession({ query, instruction });
    const inProcess = jest.fn(() =>
      Promise.resolve({ project: [], global: [] }),
    );

    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    expect([
      IPC_CHANNELS.approvalRulesList,
      IPC_CHANNELS.approvalResolvedDefault,
      IPC_CHANNELS.approvalRuleAdd,
      IPC_CHANNELS.approvalRuleRemove,
      IPC_CHANNELS.approvalModeSet,
    ]).toEqual([
      'approval:rules-list',
      'approval:resolved-default',
      'approval:rule-add',
      'approval:rule-remove',
      'approval:mode-set',
    ]);

    const listed = await listApprovalRulesInDaemon(
      { workspaceId: 'ws-1' },
      localSender,
      inProcess,
      () => Promise.resolve(session),
    );
    expect(listed).toEqual({ project: [rule], global: [] });
    expect(query).toHaveBeenCalledWith(
      'core.approval.rules.list',
      { workspaceId: 'ws-1' },
      expect.any(Object),
    );
    expect(inProcess).not.toHaveBeenCalled();

    const modeInProcess = jest.fn(() => Promise.resolve('ask' as const));
    const resolvedMode = await resolveApprovalDefaultInDaemon(
      { projectId: 'ws-1' },
      localSender,
      modeInProcess,
      () => Promise.resolve(session),
    );
    expect(resolvedMode).toBe('auto');
    expect(query).toHaveBeenCalledWith(
      'core.approval.defaultMode.resolve',
      { projectId: 'ws-1' },
      expect.any(Object),
    );
    expect(modeInProcess).not.toHaveBeenCalled();

    const wsRevBefore = getWorkspaceApprovalRulesRevision('ws-1');
    const addInProcess = jest.fn(() => Promise.resolve(undefined));
    await addApprovalRuleInDaemon(
      { scope: 'project', workspaceId: 'ws-1', rule },
      localSender,
      addInProcess,
      () => Promise.resolve(session),
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.approval.rule.add',
      expect.objectContaining({
        scope: 'project',
        workspaceId: 'ws-1',
        rule,
      }),
      expect.any(Object),
    );
    expect(addInProcess).not.toHaveBeenCalled();
    expect(getWorkspaceApprovalRulesRevision('ws-1')).toBeGreaterThan(
      wsRevBefore,
    );

    const globRevBefore = getGlobalApprovalRulesRevision();
    const removeInProcess = jest.fn(() => Promise.resolve(undefined));
    await removeApprovalRuleInDaemon(
      { scope: 'global', ruleId: rule.id },
      localSender,
      removeInProcess,
      () => Promise.resolve(session),
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.approval.rule.remove',
      expect.objectContaining({
        scope: 'global',
        ruleId: rule.id,
      }),
      expect.any(Object),
    );
    expect(removeInProcess).not.toHaveBeenCalled();
    expect(getGlobalApprovalRulesRevision()).toBeGreaterThan(globRevBefore);

    const applyLocalMode = jest.fn(() => Promise.resolve(undefined));
    await setApprovalModeInDaemon(
      {
        projectId: 'ws-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        mode: 'auto',
      },
      localSender,
      applyLocalMode,
      () => Promise.resolve(session),
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.approval.mode.set',
      expect.objectContaining({
        projectId: 'ws-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        mode: 'auto',
      }),
      expect.any(Object),
    );
    expect(applyLocalMode).toHaveBeenCalledTimes(1);
  });

  it('keeps a removed global allow out of enforcement until a re-read succeeds when the committed removal is not adopted (CAN-9909)', async () => {
    const preferencesStore = await import('../../lib/preferences-store');
    const { removeApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { readGlobalApprovalRuleTier } =
      await import('../../approvals/approval-rule-sources');
    // Main's cached copy holds the allow the daemon is about to remove.
    await preferencesStore.updatePreferencesFile(() => ({
      globalApprovalRules: [rule],
    }));
    const run = preferencesStore.runSerializedWithPreferencesWrites;
    const adoptFails = jest
      .spyOn(preferencesStore, 'runSerializedWithPreferencesWrites')
      .mockImplementationOnce((operation) =>
        run((helpers) =>
          operation({
            ...helpers,
            adoptCommittedDirect: () =>
              Promise.reject(new Error('The re-read failed.')),
          }),
        ),
      );
    const { readPreferencesApprovalAuthority } =
      await import('../../approvals/rule-revisions');
    // The daemon commits the removal on disk before it answers, so the
    // document the retry re-reads no longer holds the allow.
    const instruction = jest.fn(async () => {
      const fsPromises = await import('node:fs/promises');
      const pathModule = await import('node:path');
      const prefsPath = pathModule.join(
        (await import('../../lib/paths')).getDataDir(),
        'preferences.json',
      );
      const raw: unknown = JSON.parse(
        await fsPromises.readFile(prefsPath, 'utf8'),
      );
      if (typeof raw !== 'object' || raw === null)
        throw new Error('preferences.json is not a record');
      const generation: unknown = Reflect.get(raw, 'generation');
      const stored: unknown = Reflect.get(raw, 'preferences');
      await fsPromises.writeFile(
        prefsPath,
        JSON.stringify({
          ...raw,
          generation: (typeof generation === 'number' ? generation : 1) + 1,
          preferences: {
            ...(typeof stored === 'object' && stored !== null ? stored : {}),
            globalApprovalRules: [],
          },
        }),
      );
      return { scope: 'global', ruleId: rule.id, policyRevision: 2 };
    });
    const confirmedRules = async (): Promise<unknown> =>
      (await readPreferencesApprovalAuthority(() => Promise.resolve('ok')))
        .confirmed?.globalApprovalRules;
    try {
      // The daemon committed the removal: the save succeeds.
      await removeApprovalRuleInDaemon(
        { scope: 'global', ruleId: rule.id },
        localSender,
        jest.fn(() => Promise.resolve(undefined)),
        () => Promise.resolve(makeSession({ instruction })),
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      // Unadopted, authority stays unconfirmed and its snapshot lacks the
      // allow, so the allow is not enforced whatever the cache serves.
      expect(await confirmedRules()).toEqual([]);
      expect((await readGlobalApprovalRuleTier()).rules).toEqual([]);
      // The bounded retry re-reads after its first backoff and confirms the
      // document the daemon committed, which no longer holds the allow.
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(await confirmedRules()).toBeUndefined();
      expect((await readGlobalApprovalRuleTier()).rules).toEqual([]);
    } finally {
      adoptFails.mockRestore();
      await preferencesStore.updatePreferencesFile(() => ({
        globalApprovalRules: [],
      }));
    }
  });

  it('preserves remoteBridgeCommitGuard semantics: revoked bridge commits nothing and never calls daemon', async () => {
    const bridgeWindow =
      await import('../../remote-control/host/bridge-window');
    const {
      addApprovalRuleInDaemon,
      removeApprovalRuleInDaemon,
      setApprovalModeInDaemon,
    } = await import('../daemon-approvals-route');

    const guardSpy = jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(() => false);
    const sessionProvider = jest.fn(() => Promise.resolve(makeSession({})));
    const inProcess = jest.fn(() => Promise.resolve(undefined));

    try {
      await addApprovalRuleInDaemon(
        { scope: 'project', workspaceId: 'ws-1', rule },
        { id: 777 },
        inProcess,
        sessionProvider,
      );
      await removeApprovalRuleInDaemon(
        { scope: 'project', workspaceId: 'ws-1', ruleId: rule.id },
        { id: 777 },
        inProcess,
        sessionProvider,
      );
      await setApprovalModeInDaemon(
        {
          projectId: 'ws-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          mode: 'full-access',
        },
        { id: 777 },
        inProcess,
        sessionProvider,
      );
      expect(inProcess).not.toHaveBeenCalled();
      expect(sessionProvider).not.toHaveBeenCalled();
    } finally {
      guardSpy.mockRestore();
    }
  });

  it('never falls back to in-process after sending a mutation and fails closed with same_idempotency_key', async () => {
    const { addApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { getWorkspaceApprovalRulesRevision } =
      await import('../../approvals/rule-revisions');

    const controller = new AbortController();
    const session = makeSession({
      controller,
      instruction: jest.fn(() => {
        controller.abort();
        return Promise.reject(new Error('socket closed'));
      }),
    });
    const inProcess = jest.fn(() => Promise.resolve(undefined));
    const revBefore = getWorkspaceApprovalRulesRevision('ws-abort');

    await expect(
      addApprovalRuleInDaemon(
        { scope: 'project', workspaceId: 'ws-abort', rule },
        localSender,
        inProcess,
        () => Promise.resolve(session),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(inProcess).not.toHaveBeenCalled();
    expect(getWorkspaceApprovalRulesRevision('ws-abort')).toBeGreaterThan(
      revBefore,
    );
    const { clearUnconfirmedWorkspaceSave, readWorkspaceApprovalsResult } =
      await import('../../lib/approvals-persistence');
    const uncertainRead = await readWorkspaceApprovalsResult('ws-abort');
    expect(uncertainRead.status).toBe('unreadable');
    expect(uncertainRead.file.defaultMode).toBe('ask');
    clearUnconfirmedWorkspaceSave('ws-abort');
  });

  it('registers local pending-save and file-write narrowing barriers while daemon rule removal is in flight', async () => {
    const { removeApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { isFileWriteNarrowingInFlight, isWorkspaceApprovalRulesSettled } =
      await import('../../approvals/rule-revisions');

    let resolveDaemon!: (value: unknown) => void;
    const daemonPromise = new Promise<unknown>((resolve) => {
      resolveDaemon = resolve;
    });
    const session = makeSession({
      instruction: jest.fn(() => daemonPromise),
    });
    const inProcess = jest.fn(() => Promise.resolve(undefined));

    const pending = removeApprovalRuleInDaemon(
      { scope: 'project', workspaceId: 'ws-narrow', ruleId: 'rule-allow-fw' },
      localSender,
      inProcess,
      () => Promise.resolve(session),
    );
    expect(isWorkspaceApprovalRulesSettled('ws-narrow')).toBe(false);
    expect(isFileWriteNarrowingInFlight('ws-narrow')).toBe(true);

    resolveDaemon({
      scope: 'project',
      workspaceId: 'ws-narrow',
      ruleId: 'rule-allow-fw',
      policyRevision: 10,
    });
    await pending;
    expect(isWorkspaceApprovalRulesSettled('ws-narrow')).toBe(true);
    expect(isFileWriteNarrowingInFlight('ws-narrow')).toBe(false);
  });

  it('fences mode escalations before awaiting the daemon so an intervening downgrade supersedes them', async () => {
    const { setApprovalModeInDaemon } =
      await import('../daemon-approvals-route');
    const {
      beginApprovalModeTransition,
      clearLiveApprovalMode,
      setLiveApprovalMode,
    } = await import('../../approvals/live-approval-modes');

    setLiveApprovalMode('ws-fence', 'wt-1', 'chat-1', 'ask');
    try {
      let resolveEscalation!: (value: unknown) => void;
      const escalationGate = new Promise<unknown>((resolve) => {
        resolveEscalation = resolve;
      });
      const sentModes: string[] = [];
      const session = makeSession({
        instruction: jest.fn((_name: string, params: { mode: string }) => {
          sentModes.push(params.mode);
          if (params.mode === 'full-access') {
            return escalationGate;
          }
          return Promise.resolve({
            projectId: 'ws-fence',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: params.mode,
            isDowngrade: true,
            revokesFullAccess: true,
            policyRevision: 9,
          });
        }),
      });
      const applyEscalation = jest.fn(() => Promise.resolve());
      const escalationPromise = setApprovalModeInDaemon(
        {
          projectId: 'ws-fence',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          mode: 'full-access',
          previousMode: 'ask',
        },
        localSender,
        applyEscalation,
        () => Promise.resolve(session),
      );

      // Wait a microtask so the escalation instruction is already in flight on the daemon.
      await Promise.resolve();

      // Intervening downgrade supersedes the in-flight escalation before daemon replies.
      beginApprovalModeTransition('ws-fence', 'wt-1', 'chat-1', 'ask');
      setLiveApprovalMode('ws-fence', 'wt-1', 'chat-1', 'ask');

      resolveEscalation({
        projectId: 'ws-fence',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        mode: 'full-access',
        isDowngrade: false,
        revokesFullAccess: false,
        policyRevision: 8,
      });
      await escalationPromise;

      expect(applyEscalation).not.toHaveBeenCalled();
      expect(sentModes).toEqual(['full-access', 'ask']);
    } finally {
      clearLiveApprovalMode('ws-fence', 'wt-1', 'chat-1');
    }
  });

  it('restricts local live sessions before awaiting daemon on downgrade, and rolls back daemon if escalation fails locally', async () => {
    const { setApprovalModeInDaemon } =
      await import('../daemon-approvals-route');
    const { clearLiveApprovalMode, setLiveApprovalMode } =
      await import('../../approvals/live-approval-modes');

    const order: string[] = [];
    setLiveApprovalMode('ws-order', 'wt-1', 'chat-1', 'full-access');
    try {
      const downgradeSession = makeSession({
        instruction: jest.fn(() => {
          order.push('daemon');
          return Promise.resolve({
            projectId: 'ws-order',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: 'ask',
            isDowngrade: true,
            revokesFullAccess: true,
            policyRevision: 2,
          });
        }),
      });
      await setApprovalModeInDaemon(
        {
          projectId: 'ws-order',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          mode: 'ask',
        },
        localSender,
        () => {
          order.push('local');
          return Promise.resolve();
        },
        () => Promise.resolve(downgradeSession),
      );
      expect(order[0]).toBe('local');
      expect(order).toContain('daemon');

      // Escalation: daemon first, then rollback if local commit throws.
      setLiveApprovalMode('ws-order', 'wt-1', 'chat-1', 'ask');
      const sentModes: string[] = [];
      const escalateSession = makeSession({
        instruction: jest.fn((_name: string, params: { mode: string }) => {
          sentModes.push(params.mode);
          return Promise.resolve({
            projectId: 'ws-order',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: params.mode,
            isDowngrade: false,
            revokesFullAccess: false,
            policyRevision: 3,
          });
        }),
      });
      await expect(
        setApprovalModeInDaemon(
          {
            projectId: 'ws-order',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: 'full-access',
          },
          localSender,
          () => Promise.reject(new Error('canonical chat commit failed')),
          () => Promise.resolve(escalateSession),
        ),
      ).rejects.toThrow('canonical chat commit failed');
      expect(sentModes).toEqual(['full-access', 'ask']);
    } finally {
      clearLiveApprovalMode('ws-order', 'wt-1', 'chat-1');
    }
  });

  it('clamps daemon default-mode resolution against unconfirmed preferences authority until confirmed', async () => {
    const { resolveApprovalDefaultInDaemon } =
      await import('../daemon-approvals-route');
    const {
      markPreferencesAuthorityConfirmed,
      markPreferencesAuthorityUnconfirmed,
    } = await import('../../approvals/rule-revisions');

    const session = makeSession({
      query: jest.fn(() =>
        Promise.resolve({
          mode: 'full-access',
          resolvedProjectId: 'ws-unconfirmed-default',
          surface: 'worktree',
        }),
      ),
    });
    const inProcess = jest.fn(() => Promise.resolve('ask' as const));

    markPreferencesAuthorityUnconfirmed({
      globalApprovalRules: [],
      approvalDefaults: {
        worktree: 'ask',
        cowork: 'ask',
        appAdvisor: 'ask',
      },
    });
    try {
      await expect(
        resolveApprovalDefaultInDaemon(
          { projectId: 'ws-unconfirmed-default' },
          localSender,
          inProcess,
          () => Promise.resolve(session),
        ),
      ).resolves.toBe('ask');

      markPreferencesAuthorityConfirmed();
      await expect(
        resolveApprovalDefaultInDaemon(
          { projectId: 'ws-unconfirmed-default' },
          localSender,
          inProcess,
          () => Promise.resolve(session),
        ),
      ).resolves.toBe('full-access');
      expect(inProcess).not.toHaveBeenCalled();

      // Even when confirmed is undefined, a latched unreadable local
      // preferences recovery must fail closed to 'ask' instead of trusting the
      // daemon's parsed primary.
      const preferencesStore = await import('../../lib/preferences-store');
      const basePrefs = await preferencesStore.readPreferencesFile();
      const unreadableSpy = jest
        .spyOn(preferencesStore, 'readPreferencesFileDetailed')
        .mockResolvedValue({
          authority: 'unreadable',
          preferences: basePrefs,
        });
      try {
        await expect(
          resolveApprovalDefaultInDaemon(
            { projectId: 'ws-unconfirmed-default' },
            localSender,
            inProcess,
            () => Promise.resolve(session),
          ),
        ).resolves.toBe('ask');
      } finally {
        unreadableSpy.mockRestore();
      }
    } finally {
      markPreferencesAuthorityConfirmed();
    }
  });

  it('retains global file-write narrowing barrier when a non-narrowing add queues behind a narrowing removal', async () => {
    const { addApprovalRuleInDaemon, removeApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { isFileWriteNarrowingInFlight, isGlobalApprovalRulesSettled } =
      await import('../../approvals/rule-revisions');

    let resolveRemove!: (value: unknown) => void;
    const removeGate = new Promise<unknown>((resolve) => {
      resolveRemove = resolve;
    });
    let resolveAdd!: (value: unknown) => void;
    const addGate = new Promise<unknown>((resolve) => {
      resolveAdd = resolve;
    });

    const session = makeSession({
      instruction: jest.fn((name: string) => {
        if (name === 'core.approval.rule.remove') return removeGate;
        return addGate;
      }),
    });
    const inProcess = jest.fn(() => Promise.resolve(undefined));

    const removePromise = removeApprovalRuleInDaemon(
      { scope: 'global', ruleId: 'rule-fw-allow' },
      localSender,
      inProcess,
      () => Promise.resolve(session),
    );
    expect(isFileWriteNarrowingInFlight('ws-overlap')).toBe(true);
    expect(isGlobalApprovalRulesSettled()).toBe(false);

    // Queue a non-narrowing command allow add behind the narrowing removal.
    const addPromise = addApprovalRuleInDaemon(
      { scope: 'global', rule },
      localSender,
      inProcess,
      () => Promise.resolve(session),
    );
    // Narrowing guard must remain active until the removal settles.
    expect(isFileWriteNarrowingInFlight('ws-overlap')).toBe(true);
    expect(isGlobalApprovalRulesSettled()).toBe(false);

    resolveRemove({
      scope: 'global',
      workspaceId: null,
      ruleId: 'rule-fw-allow',
      policyRevision: 20,
    });
    await removePromise;
    expect(isFileWriteNarrowingInFlight('ws-overlap')).toBe(false);
    expect(isGlobalApprovalRulesSettled()).toBe(false);

    resolveAdd({
      scope: 'global',
      workspaceId: null,
      ruleId: rule.id,
      policyRevision: 21,
    });
    await addPromise;
    expect(isGlobalApprovalRulesSettled()).toBe(true);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('blocks readWorkspaceApprovalsResult until an in-flight daemon workspace mutation settles', async () => {
    const { removeApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { clearUnconfirmedWorkspaceSave, readWorkspaceApprovalsResult } =
      await import('../../lib/approvals-persistence');

    let rejectDaemon!: (error: unknown) => void;
    const daemonGate = new Promise<unknown>((_resolve, reject) => {
      rejectDaemon = reject;
    });
    const session = makeSession({
      instruction: jest.fn(() => daemonGate),
    });
    const inProcess = jest.fn(() => Promise.resolve(undefined));

    const removePromise = removeApprovalRuleInDaemon(
      { scope: 'project', workspaceId: 'ws-barrier', ruleId: 'rule-1' },
      localSender,
      inProcess,
      () => Promise.resolve(session),
    );

    let readCompleted = false;
    const readPromise = readWorkspaceApprovalsResult('ws-barrier').then(
      (result) => {
        readCompleted = true;
        return result;
      },
    );
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
    expect(readCompleted).toBe(false);

    rejectDaemon(new Error('transport dropped after rename'));
    await expect(removePromise).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    const readResult = await readPromise;
    expect(readCompleted).toBe(true);
    expect(readResult.status).toBe('unreadable');
    expect(readResult.file.defaultMode).toBe('ask');
    clearUnconfirmedWorkspaceSave('ws-barrier');
  });

  it('fails closed with typed unavailable error on selected hosts without calling inProcess or deadlocking preferences', async () => {
    const {
      addApprovalRuleInDaemon,
      listApprovalRulesInDaemon,
      removeApprovalRuleInDaemon,
      resolveApprovalDefaultInDaemon,
      setApprovalModeInDaemon,
    } = await import('../daemon-approvals-route');
    const { clearLiveApprovalMode, setLiveApprovalMode } =
      await import('../../approvals/live-approval-modes');

    const noSession = (): Promise<null> => Promise.resolve(null);
    const inProcess = jest.fn(() => Promise.resolve(undefined));
    const listInProcess = jest.fn(() =>
      Promise.resolve({ project: [], global: [] }),
    );
    const defaultInProcess = jest.fn(() => Promise.resolve('ask' as const));

    await expect(
      addApprovalRuleInDaemon(
        { scope: 'project', workspaceId: 'ws-no-daemon', rule },
        localSender,
        inProcess,
        noSession,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      addApprovalRuleInDaemon(
        { scope: 'global', rule },
        localSender,
        inProcess,
        noSession,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      removeApprovalRuleInDaemon(
        { scope: 'global', ruleId: rule.id },
        localSender,
        inProcess,
        noSession,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      listApprovalRulesInDaemon(
        { workspaceId: 'ws-no-daemon' },
        localSender,
        listInProcess,
        noSession,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      resolveApprovalDefaultInDaemon(
        { projectId: 'ws-no-daemon' },
        localSender,
        defaultInProcess,
        noSession,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

    expect(inProcess).not.toHaveBeenCalled();
    expect(listInProcess).not.toHaveBeenCalled();
    expect(defaultInProcess).not.toHaveBeenCalled();

    // Escalation must not apply locally when daemon is unavailable; downgrade
    // must restrict locally first and still report daemon unavailability.
    setLiveApprovalMode('ws-no-daemon', 'wt-1', 'chat-1', 'ask');
    try {
      const escalateLocal = jest.fn(() => Promise.resolve());
      await expect(
        setApprovalModeInDaemon(
          {
            projectId: 'ws-no-daemon',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: 'full-access',
          },
          localSender,
          escalateLocal,
          noSession,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(escalateLocal).not.toHaveBeenCalled();

      setLiveApprovalMode('ws-no-daemon', 'wt-1', 'chat-1', 'full-access');
      const downgradeLocal = jest.fn(() => Promise.resolve());
      await expect(
        setApprovalModeInDaemon(
          {
            projectId: 'ws-no-daemon',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            mode: 'ask',
          },
          localSender,
          downgradeLocal,
          noSession,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(downgradeLocal).toHaveBeenCalledTimes(1);
    } finally {
      clearLiveApprovalMode('ws-no-daemon', 'wt-1', 'chat-1');
    }
  });

  it('fences local preferences writes until an uncertain daemon global rule removal settles', async () => {
    const { removeApprovalRuleInDaemon } =
      await import('../daemon-approvals-route');
    const { readPreferencesApprovalAuthority } =
      await import('../../approvals/rule-revisions');
    const {
      hasUnsettledDaemonPreferencesWrite,
      readPreferencesFile,
      resetPreferencesLoadErrorForTests,
      stampPreferencesGeneration,
      updatePreferencesFile,
    } = await import('../../lib/preferences-store');

    const seededRule = {
      ...rule,
      id: 'rule-fence-global-allow',
    };
    resetPreferencesLoadErrorForTests();
    await updatePreferencesFile(() => ({
      localMemoryEnabled: false,
      globalApprovalRules: [seededRule],
    }));

    const seenKeys: string[] = [];
    let allowReconnect = false;
    const dropController = new AbortController();
    const droppingSession = makeSession({
      controller: dropController,
      instruction: jest.fn((_name: string, params: unknown) => {
        const meta = (params as { _meta?: { idempotencyKey?: string } })._meta;
        if (meta?.idempotencyKey) seenKeys.push(meta.idempotencyKey);
        dropController.abort();
        return Promise.reject(new Error('socket closed mid-write'));
      }),
    });
    const reconnectedSession = makeSession({
      instruction: jest.fn(async (_name: string, params: unknown) => {
        const meta = (params as { _meta?: { idempotencyKey?: string } })._meta;
        if (meta?.idempotencyKey) seenKeys.push(meta.idempotencyKey);
        // Simulate the daemon committing the removal on disk before answering.
        const fsPromises = await import('node:fs/promises');
        const pathModule = await import('node:path');
        const prefsPath = pathModule.join(
          (await import('../../lib/paths')).getDataDir(),
          'preferences.json',
        );
        const raw = JSON.parse(
          await fsPromises.readFile(prefsPath, 'utf8'),
        ) as {
          generation?: number;
          preferences: Record<string, unknown>;
        };
        raw.generation = (raw.generation ?? 1) + 1;
        raw.preferences = {
          ...raw.preferences,
          globalApprovalRules: [],
        };
        await fsPromises.writeFile(prefsPath, JSON.stringify(raw));
        return {
          scope: 'global',
          workspaceId: null,
          ruleId: seededRule.id,
          policyRevision: 1,
        };
      }),
    });

    let firstCall = true;
    const sessionProvider = (): Promise<typeof droppingSession | null> => {
      if (firstCall) {
        firstCall = false;
        return Promise.resolve(droppingSession);
      }
      return Promise.resolve(allowReconnect ? reconnectedSession : null);
    };

    try {
      await expect(
        removeApprovalRuleInDaemon(
          { scope: 'global', ruleId: seededRule.id },
          localSender,
          () => Promise.resolve(),
          sessionProvider,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(seenKeys).toHaveLength(1);
      expect(hasUnsettledDaemonPreferencesWrite()).toBe(true);

      // While daemon settlement is still unavailable, local saves and
      // background generation stamping must stay fenced and never clear
      // the unconfirmed-authority latch or overwrite preferences.json.
      await expect(
        updatePreferencesFile(() => ({ localMemoryEnabled: true })),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(await stampPreferencesGeneration()).toBe('degraded');
      expect(hasUnsettledDaemonPreferencesWrite()).toBe(true);
      const authorityWhileFenced = await readPreferencesApprovalAuthority(() =>
        Promise.resolve('ok'),
      );
      expect(authorityWhileFenced.confirmed).toBeDefined();
      // The allow under removal is already revoked for enforcement while the
      // outcome is uncertain: readers honor only allows in this snapshot.
      expect(
        authorityWhileFenced.confirmed?.globalApprovalRules.some(
          (item) => item.id === seededRule.id,
        ),
      ).toBe(false);

      // Once the daemon reconnects, the next local preferences write replays
      // the exact retained idempotencyKey, waits for the removal to settle,
      // confirms authority, and merges onto the post-removal document without
      // resurrecting the removed allow rule.
      allowReconnect = true;
      await updatePreferencesFile(() => ({ localMemoryEnabled: true }));
      expect(seenKeys).toEqual([seenKeys[0], seenKeys[0]]);
      expect(hasUnsettledDaemonPreferencesWrite()).toBe(false);
      const authorityAfterSettle = await readPreferencesApprovalAuthority(() =>
        Promise.resolve('ok'),
      );
      expect(authorityAfterSettle.confirmed).toBeUndefined();
      const persisted = await readPreferencesFile();
      expect(persisted.localMemoryEnabled).toBe(true);
      expect(persisted.globalApprovalRules).toEqual([]);
    } finally {
      resetPreferencesLoadErrorForTests();
    }
  });
});

import type * as ReviewRouteModule from '../../lib/daemon-review-route';
import type * as ReviewRouteCoreClient from '@canopy/core-client';
import type * as ReviewRouteConnection from '../electron-daemon-connection';
import type * as ReviewRouteHealth from '../electron-daemon-health';
import type * as ReviewRouteLogging from '../../lib/main-process-logging';
import type * as ReviewRoutePlatform from '@canopy/core-platform';
import type * as ReviewRouteIpcCaller from '../desktop-ipc-caller';
import type * as ReviewRouteAgentPort from '../../agent-actions/desktop-environment-port';
import type * as ReviewRouteIdentity from '../desktop-runtime-identity';
import type * as ReviewRouteProtocol from '@canopy/protocol/canopy-core';

/**
 * A window's code review read, the code-review:get IPC, on the daemon
 * (CAN-8939). Only this exact
 * window's trusted caller, on macOS or Linux, for a registered worktree whose
 * every base branch is tracked, asks the daemon, with main's repository read
 * environment; every other caller and scope reads in process and the daemon
 * is never asked. Fallback is an exact allowlist: an unreachable daemon (its
 * host setup included), a session that closes under the read, a lapsed lease
 * and the daemon's own untracked-base refusal. Every other refusal, the
 * fingerprint's among them, is the answer.
 */
describe('daemon code review get route (CAN-8939)', () => {
  type ReviewGetResult = ReviewRouteModule.DaemonReviewGetResult;
  type Caller = ReviewRouteProtocol.CanopyCallerDescriptor;

  const { remoteBridgeCaller } = jest.requireActual<
    typeof ReviewRouteIpcCaller
  >('../desktop-ipc-caller');
  const { agentActionCaller } = jest.requireActual<typeof ReviewRouteAgentPort>(
    '../../agent-actions/desktop-environment-port',
  );
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof ReviewRouteIdentity
  >('../desktop-runtime-identity');

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockOwner = new AbortController();
  const mockOwnerFor = jest.fn<AbortSignal, [unknown]>(() => mockOwner.signal);
  const mockRows = jest.fn<Promise<unknown[]>, [string]>();
  const mockEntries = jest.fn<
    Promise<{ repoId: string }[]>,
    [string, string]
  >();
  let mockMultiRepo = false;
  const mockNoteFallback = jest.fn();
  const mockLogWarn = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';

  let CanopyClientError: typeof ReviewRouteCoreClient.CanopyClientError;
  let markUnreachable: typeof ReviewRouteConnection.markUnreachable;
  let route: typeof ReviewRouteModule;
  let health: typeof ReviewRouteHealth;
  let logging: typeof ReviewRouteLogging;
  let platform: typeof ReviewRoutePlatform;
  const MOCKED = [
    '../electron-daemon-access',
    '../../lib/workspace-persistence',
    '../../lib/workspace-registry',
    '../../lib/resolve-worktree',
    '../../lib/worktree-repo-entries',
  ] as const;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown): Promise<{ client: unknown }> =>
          mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
      getElectronDaemonCallerLifetime: (): unknown => ({
        ownerFor: (sender: unknown): AbortSignal => mockOwnerFor(sender),
      }),
    }));
    jest.doMock('../../lib/workspace-persistence', () => ({
      readWorkspaceWorktrees: (workspaceId: string): Promise<unknown[]> =>
        mockRows(workspaceId),
    }));
    jest.doMock('../../lib/workspace-registry', () => ({
      getWorkspaceType: (id: string): string | null =>
        id === 'cowork-ws'
          ? 'cowork'
          : id === 'unknown-ws'
            ? null
            : mockMultiRepo
              ? 'multi-repo'
              : 'single-repo',
      isMultiRepoWorkspace: (): boolean => mockMultiRepo,
    }));
    jest.doMock('../../lib/resolve-worktree', () => ({
      resolveWorktreeTargetIds: (
        projectId: string,
        worktreeId: string,
      ): { projectId: string; worktreeId: string } => ({
        projectId,
        worktreeId,
      }),
    }));
    jest.doMock('../../lib/worktree-repo-entries', () => ({
      listWorkspaceWorktreeRepoEntries: (
        id: string,
        path: string,
      ): Promise<{ repoId: string }[]> => mockEntries(id, path),
    }));
    await jest.isolateModulesAsync(async () => {
      health = await import('../electron-daemon-health');
      logging = await import('../../lib/main-process-logging');
      platform = await import('@canopy/core-platform');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-review-route');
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
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockOwnerFor.mockClear();
    mockRows
      .mockReset()
      .mockResolvedValue([{ uuid: 'wt-1', trackedBaseBranch: 'main' }]);
    mockEntries.mockReset().mockResolvedValue([]);
    mockMultiRepo = false;
    mockNoteFallback.mockReset();
    mockLogWarn.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockReadInProcess.mockReset().mockResolvedValue(IN_PROCESS);
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  const SCOPE = { projectId: 'golden-ws', worktreeId: 'wt-1' };
  const SENDER = {
    id: 7,
    isDestroyed: (): boolean => false,
    on: (): unknown => undefined,
    removeListener: (): unknown => undefined,
  };
  const windowCaller = (): Caller => ({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.review.read'],
  });
  function answer(fingerprint: string): ReviewGetResult {
    return {
      review: { version: 1, armed: false, commentThreads: [], diagrams: {} },
      fingerprint,
    };
  }
  const IN_PROCESS = answer('in-process');
  const ON_DAEMON = answer('daemon');
  const mockReadInProcess = jest.fn<Promise<ReviewGetResult>, []>();
  const read = (caller: Caller = windowCaller()): Promise<ReviewGetResult> =>
    route.getReviewInDaemon(SCOPE, caller, SENDER, () => mockReadInProcess());

  function session(
    answerWith: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): {
    client: unknown;
    query: jest.Mock<Promise<unknown>, [string, unknown, unknown]>;
  } {
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      answerWith(),
    );
    return {
      client: { query, signal, manifest: { has: (): boolean => true } },
      query,
    };
  }
  function refusedWith(payload: Record<string, unknown>): () => Promise<never> {
    return () =>
      Promise.reject(
        new CanopyClientError({
          message: 'refused',
          retry: { kind: 'never' },
          ...payload,
        } as ConstructorParameters<typeof CanopyClientError>[0]),
      );
  }
  const UNTRACKED = {
    kind: 'unavailable',
    code: 'core.review.untrackedBase',
    details: { reason: 'UNTRACKED_BASE' },
  };
  const FALLBACK_LOG = '[review-reads] read in process';

  it('selects macOS, Linux and Windows (CAN-9905); the read guard still keeps Windows in process until CAN-4732', () => {
    expect(route.DAEMON_REVIEW_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux'])(
    "reads a window's review on its own daemon session on %s, with main's Git environment",
    async (host) => {
      mockPlatform = host;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(read()).resolves.toEqual(ON_DAEMON);
      expect(mockGet).toHaveBeenCalledWith(
        { ...windowCaller(), authorityId: 'local' },
        mockOwner.signal,
      );
      expect(mockOwnerFor).toHaveBeenCalledWith(SENDER);
      const call: unknown[] = daemon.query.mock.calls[0] ?? [];
      expect(call.slice(0, 2)).toEqual(['core.review.get', { scope: SCOPE }]);
      expect(call[2]).toMatchObject({
        execution: {
          childEnvironment: {
            GIT_TERMINAL_PROMPT: '0',
            GCM_INTERACTIVE: 'never',
          },
        },
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();
    },
  );

  it.each<[string, () => Caller]>([
    [
      "a remote device's bridge",
      (): Caller =>
        remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, [
          'core.review.read',
        ]),
    ],
    [
      'an agent action',
      (): Caller =>
        agentActionCaller(
          { scope: { chatId: 'chat-1' } } as Parameters<
            typeof agentActionCaller
          >[0],
          ['core.review.read'],
        ),
    ],
    [
      "another window's caller",
      (): Caller => ({
        ...windowCaller(),
        clientInstanceId: 'electron-web-contents:8',
      }),
    ],
    [
      "the main window's relay",
      (): Caller => ({
        ...windowCaller(),
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
      }),
    ],
    [
      'another principal',
      (): Caller => ({ ...windowCaller(), principalId: 'someone-else' }),
    ],
    [
      'the local principal on another authority',
      (): Caller => ({ ...windowCaller(), authorityId: 'another-authority' }),
    ],
  ])(
    'reads the review of %s in process, never asking the daemon',
    async (_label, caller) => {
      mockGet.mockResolvedValue({
        client: session(() => Promise.resolve(ON_DAEMON)).client,
      });
      await expect(read(caller())).resolves.toEqual(IN_PROCESS);
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockRows).not.toHaveBeenCalled();
    },
  );

  it.each<[string, () => void]>([
    // The platform selects Windows, but READ_ROUTE_TABLE blocks
    // core.review.get there until its CAN-4732 read qualification.
    ['on Windows', (): void => void (mockPlatform = 'win32')],
  ])('reads in process %s, never asking the daemon', async (_label, set) => {
    set();
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("refuses a window's read as unavailable while the daemon is latched unreachable, reading nothing in process (CAN-9913 7.11aa); a remote bridge still reads in process", async () => {
    mockLatched = true;
    await expect(read()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockReadInProcess).not.toHaveBeenCalled();

    const bridge = remoteBridgeCaller(
      { controllerDeviceId: 'phone-1', bridgeId: 7 },
      ['core.review.read'],
    );
    await expect(read(bridge)).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      'a single-repo worktree with no tracked base',
      (): void => {
        mockRows.mockResolvedValue([{ uuid: 'wt-1' }]);
      },
    ],
    [
      'a single-repo worktree with an empty tracked base',
      (): unknown =>
        mockRows.mockResolvedValue([{ uuid: 'wt-1', trackedBaseBranch: '' }]),
    ],
    [
      'a multi-repo worktree with one repository untracked',
      (): void => {
        mockMultiRepo = true;
        mockRows.mockResolvedValue([
          { uuid: 'wt-1', trackedRepoBaseBranches: { api: 'main' } },
        ]);
        mockEntries.mockResolvedValue([
          { repoId: '__workspace_root__' },
          { repoId: 'api' },
        ]);
      },
    ],
    [
      'an unlisted worktree',
      (): void => {
        mockRows.mockResolvedValue([]);
      },
    ],
  ])('reads %s in process, never asking the daemon', async (_label, set) => {
    set();
    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('routes a multi-repo worktree whose every repository is tracked', async () => {
    mockMultiRepo = true;
    mockRows.mockResolvedValue([
      {
        uuid: 'wt-1',
        trackedRepoBaseBranches: { __workspace_root__: 'main', api: 'dev' },
      },
    ]);
    mockEntries.mockResolvedValue([
      { repoId: '__workspace_root__' },
      { repoId: 'api' },
    ]);
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });
    await expect(read()).resolves.toEqual(ON_DAEMON);
  });

  it.each<[string, () => void, string | null]>([
    [
      'a daemon host that cannot be set up',
      (): unknown => mockFilesContext.mockRejectedValue(new Error('no host')),
      'host_unavailable',
    ],
    [
      'an unreachable daemon',
      (): unknown =>
        mockGet.mockRejectedValue(
          markUnreachable(new Error('spawn failed'), 'start_failed'),
        ),
      'start_failed',
    ],
    [
      'a session that closes under the read',
      (): void => {
        const closed = new AbortController();
        closed.abort();
        mockGet.mockResolvedValue({
          client: session(refusedWith({ kind: 'cancelled' }), closed.signal)
            .client,
        });
      },
      'connection_lost',
    ],
    [
      'a lapsed lease',
      (): unknown =>
        mockGet.mockResolvedValue({
          client: session(refusedWith({ kind: 'not_found' })).client,
        }),
      null,
    ],
  ])(
    'refuses the read as unavailable after %s, reading nothing in process (CAN-9913 7.11aa)',
    async (_label, set, reason) => {
      set();
      await expect(read()).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();
      expect(mockNoteFallback.mock.calls).toEqual(
        reason === null ? [] : [['review_reads', reason]],
      );
    },
  );

  it.each<[string, () => void, string, string | undefined]>([
    [
      "the daemon's untracked-base refusal",
      (): unknown =>
        mockGet.mockResolvedValue({
          client: session(refusedWith(UNTRACKED)).client,
        }),
      'untracked_base',
      'core.review.untrackedBase',
    ],
  ])(
    'reads in process after %s, logging its reason and code only',
    async (_label, set, reason, code) => {
      set();
      await expect(read()).resolves.toEqual(IN_PROCESS);
      expect(mockLogWarn.mock.calls).toEqual([
        [FALLBACK_LOG, code === undefined ? { reason } : { reason, code }],
      ]);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    [
      'a fingerprint Git could not produce completely',
      {
        kind: 'unavailable',
        message: "Couldn't read this worktree's changes completely.",
        retry: { kind: 'same_request' },
      },
    ],
    ['a permission refusal', { kind: 'permission_denied' }],
    [
      'an unavailable refusal with an unknown reason',
      { ...UNTRACKED, details: { reason: 'SOMETHING_ELSE' } },
    ],
    [
      'the untracked-base code with no reason',
      { kind: 'unavailable', code: 'core.review.untrackedBase' },
    ],
    [
      'the untracked-base reason under another kind',
      { ...UNTRACKED, kind: 'failed_precondition' },
    ],
    ['an untyped daemon failure', { kind: 'internal' }],
    ['a records refusal', { kind: 'failed_precondition' }],
  ])(
    'answers %s as the daemon refused it, never reading in process',
    async (_label, payload) => {
      mockGet.mockResolvedValue({
        client: session(refusedWith(payload)).client,
      });
      await expect(read()).rejects.toMatchObject({
        payload: { kind: payload.kind },
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();
    },
  );

  it('answers a malformed daemon answer as its failure, never reading in process', async () => {
    const malformed = new Error('The daemon answered an invalid result.');
    mockGet.mockResolvedValue({
      client: session(() => Promise.reject(malformed)).client,
    });
    await expect(read()).rejects.toBe(malformed);
    expect(mockReadInProcess).not.toHaveBeenCalled();
  });

  it('reads in process, never asking, when the daemon advertises no core.review.get', async () => {
    const has = jest.fn<boolean, [string, string]>(() => false);
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
      Promise.resolve(ON_DAEMON),
    );
    mockGet.mockResolvedValue({
      client: {
        query,
        signal: new AbortController().signal,
        manifest: { has },
      },
    });

    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(has.mock.calls).toEqual([['operations', 'core.review.get']]);
    expect(query).not.toHaveBeenCalled();
    expect(mockReadInProcess).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls).toEqual([
      [
        FALLBACK_LOG,
        { reason: 'capability_unavailable', code: 'capability_unavailable' },
      ],
    ]);
  });

  it("reads in process after the daemon's capability_unavailable refusal, logging its reason and code only", async () => {
    mockGet.mockResolvedValue({
      client: session(
        refusedWith({
          kind: 'capability_unavailable',
          message: 'The operation is not available on this host.',
        }),
      ).client,
    });

    await expect(read()).resolves.toEqual(IN_PROCESS);
    expect(mockReadInProcess).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls).toEqual([
      [
        FALLBACK_LOG,
        { reason: 'capability_unavailable', code: 'capability_unavailable' },
      ],
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      'an internal failure with no code (no usable Git, a stopped host)',
      { kind: 'internal' },
    ],
    ['a failed precondition', { kind: 'failed_precondition' }],
    ['a permission refusal', { kind: 'permission_denied' }],
    ['an invalid argument', { kind: 'invalid_argument' }],
    [
      'an unavailable fingerprint, retried as the same request',
      {
        kind: 'unavailable',
        message: "Couldn't read this worktree's changes completely.",
        retry: { kind: 'same_request' },
      },
    ],
  ])(
    'rethrows %s beside the capability_unavailable fallback, never reading in process',
    async (_label, payload) => {
      mockGet.mockResolvedValue({
        client: session(refusedWith(payload)).client,
      });

      await expect(read()).rejects.toMatchObject({
        payload: { kind: payload.kind },
      });
      expect(mockReadInProcess).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();
    },
  );
});

import type * as ImportSourcesAdapterModule from '../core-memory-maintenance-adapter';
import type * as ImportSourcesCanopyJsonModule from '../../../../../core-daemon/src/canopy-json-source';
import type * as ImportSourcesChildProcessModule from 'node:child_process';
import type * as ImportSourcesClaudePathsModule from '@canopy/execution-engine/node/claude/claude-project-paths';
import type * as ImportSourcesClientModule from '@canopy/core-client';
import type * as ImportSourcesCodexHomeModule from '@canopy/core-runtime/node/agent/providers/codex';
import type * as ImportSourcesCodexRuntimeModule from '@canopy/execution-engine/node/codex-runtime';
import type * as ImportSourcesConnectionModule from '../electron-daemon-connection';
import type * as ImportSourcesDaemonModule from '../../../../../core-daemon/src/memory-maintenance-reads';
import type * as ImportSourcesFallbackReadModule from '../../lib/w5-fallback-read';
import type * as ImportSourcesFsModule from 'node:fs';
import type * as ImportSourcesHealthModule from '../electron-daemon-health';
import type * as ImportSourcesIdentityModule from '../desktop-runtime-identity';
import type * as ImportSourcesImportJobModule from '../../memory/local/import/import-job';
import type * as ImportSourcesInstructionsModule from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import type * as ImportSourcesOsModule from 'node:os';
import type * as ImportSourcesPackageModule from '@canopy/memory-store/import/sources';
import type * as ImportSourcesPathModule from 'node:path';
import type * as ImportSourcesPlatformModule from '@canopy/core-platform';
import type * as ImportSourcesProtocolModule from '@canopy/protocol/canopy-core';
import type * as ImportSourcesRouteModule from '../../lib/daemon-memory-maintenance-read-route';
import type * as ImportSourcesRuntimeModule from '@canopy/core-runtime';
import type * as ImportSourcesSidebarModule from '../../lib/sidebar-items';

/**
 * CAN-9123: the daemon's import source list matches Electron main's over
 * one data root, one Claude config folder and one Codex home. Main runs its
 * own list (the sidebar read with its source overlay, outside a projection
 * view, and the raw settings for one project) and the daemon module runs its
 * own; the digest is equal exactly and the sources as a set, since each side
 * sorts by its own locale. Where the daemon cannot prove the same answer it
 * refuses as unavailable, and main answers in process.
 */
describe('memory import source parity with Electron main (CAN-9123)', () => {
  type Adapter = ReturnType<
    typeof ImportSourcesAdapterModule.createCoreMemoryMaintenanceAdapter
  >;
  type ListResult = ImportSourcesProtocolModule.MemoryImportSourcesListResult;
  type CanopyHandlerContext = ImportSourcesRuntimeModule.CanopyHandlerContext;

  const fs = jest.requireActual<typeof ImportSourcesFsModule>('node:fs');
  const os = jest.requireActual<typeof ImportSourcesOsModule>('node:os');
  const path = jest.requireActual<typeof ImportSourcesPathModule>('node:path');
  const { execFileSync, execFile } =
    jest.requireActual<typeof ImportSourcesChildProcessModule>(
      'node:child_process',
    );

  let createCoreMemoryMaintenanceAdapter: typeof ImportSourcesAdapterModule.createCoreMemoryMaintenanceAdapter;
  let createDaemonMemoryMaintenanceReadModule: typeof ImportSourcesDaemonModule.createDaemonMemoryMaintenanceReadModule;
  let canopyJson: typeof ImportSourcesCanopyJsonModule;
  let listManualLocalMemoryImportSources: typeof ImportSourcesImportJobModule.listManualLocalMemoryImportSources;
  let readAllSidebarItems: typeof ImportSourcesSidebarModule.readAllSidebarItems;
  let isW5ProjectionOnlyView: typeof ImportSourcesFallbackReadModule.isW5ProjectionOnlyView;
  let gitReferenceRepoRoot: typeof ImportSourcesInstructionsModule.gitReferenceRepoRoot;
  let claudePaths: typeof ImportSourcesClaudePathsModule;
  let resolveCodexHomeWithoutSpawn: typeof ImportSourcesCodexHomeModule.resolveCodexHomeWithoutSpawn;
  let getObservedCanonicalCodexHome: typeof ImportSourcesCodexRuntimeModule.getObservedCanonicalCodexHome;
  let pkg: typeof ImportSourcesPackageModule;

  beforeAll(async () => {
    // Main's modules load in their own registry. A sidebar read sends the
    // baseline shadow hint, this daemon-less process's first attach, which
    // lets the preferences session attach and track daemon health; resolving
    // the real Git executable then reads preferences, whose fallback latches
    // that health. The latch must not leak into later describes' modules.
    await jest.isolateModulesAsync(async () => {
      ({ createCoreMemoryMaintenanceAdapter } =
        await import('../core-memory-maintenance-adapter'));
      ({ createDaemonMemoryMaintenanceReadModule } =
        await import('../../../../../core-daemon/src/memory-maintenance-reads'));
      canopyJson =
        await import('../../../../../core-daemon/src/canopy-json-source');
      ({ listManualLocalMemoryImportSources } =
        await import('../../memory/local/import/import-job'));
      ({ readAllSidebarItems } = await import('../../lib/sidebar-items'));
      ({ isW5ProjectionOnlyView } = await import('../../lib/w5-fallback-read'));
      ({ gitReferenceRepoRoot } =
        await import('@canopy/core-runtime/node/workspace/daemon-workspace-instructions'));
      claudePaths =
        await import('@canopy/execution-engine/node/claude/claude-project-paths');
      ({ resolveCodexHomeWithoutSpawn } =
        await import('@canopy/core-runtime/node/agent/providers/codex'));
      ({ getObservedCanonicalCodexHome } =
        await import('@canopy/execution-engine/node/codex-runtime'));
      pkg = await import('@canopy/memory-store/import/sources');
      ({ createChildServices, hostPlatformOperatingSystem } =
        await import('@canopy/core-platform'));
    });
  }, 60_000);

  let createChildServices: typeof ImportSourcesPlatformModule.createChildServices;
  let hostPlatformOperatingSystem: typeof ImportSourcesPlatformModule.hostPlatformOperatingSystem;

  /** The environment production starts the daemon with, from main's. */
  function daemonEnvironment(): Readonly<Record<string, string | undefined>> {
    return createChildServices(hostPlatformOperatingSystem()).childEnvironment({
      source: process.env,
    });
  }

  let root: string;
  let home: string;
  let dataDir: string;
  let claudeDir: string;
  let codexHome: string;
  const saved: Record<string, string | undefined> = {};
  // CANOPY_GIT_EXECUTABLE: main's Linux Git discovery publishes it to the
  // shared process.env, while its record of that stays in this registry.
  const ENV = [
    'CANOPY_DATA_DIR',
    'CANOPY_GIT_EXECUTABLE',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'HOME',
  ];
  let homedirSpy: jest.SpyInstance | undefined;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'import-sources-')),
    );
    dataDir = path.join(root, 'data');
    // Default homes only: the daemon is never given either variable.
    home = path.join(root, 'home');
    claudeDir = path.join(home, '.claude');
    codexHome = path.join(home, '.codex');
    fs.mkdirSync(path.join(dataDir, 'workspaces'), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
    for (const name of ENV) saved[name] = process.env[name];
    process.env.CANOPY_DATA_DIR = dataDir;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    process.env.HOME = home;
    // One home for both sides. Jest's process.env is a copy that never
    // reaches the real environment os.homedir() reads, so main's Claude
    // folder (homedir()) would be the host's real home while the daemon's
    // (its HOME) and both Codex homes are this one. In a real process the
    // two agree.
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(home);
  });

  afterEach(() => {
    homedirSpy?.mockRestore();
    homedirSpy = undefined;
    for (const name of ENV)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  const CONTEXT = {
    requestId: 'import-sources-parity',
    metadata: {},
    signal: new AbortController().signal,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'import-sources-parity',
      authorityId: 'authority',
      interfaceKind: 'desktop',
      grants: ['core.memory.read'],
    },
  } as unknown as CanopyHandlerContext;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
      { cwd, encoding: 'utf8' },
    ).trim();
  }

  function repo(name: string): string {
    const dir = path.join(root, 'repos', name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Claude memory for `cwd` under its current slug. */
  async function claudeMemory(
    cwd: string,
    files: readonly string[] = ['MEMORY.md'],
  ): Promise<void> {
    const [slug] = await claudePaths.claudeProjectDirCandidates(cwd);
    for (const file of files) {
      const target = path.join(claudeDir, 'projects', slug, 'memory', file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `# ${file}\n`);
    }
  }

  function codexMemory(): void {
    fs.mkdirSync(path.join(codexHome, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'memories', 'MEMORY.md'), 'c');
    fs.writeFileSync(
      path.join(codexHome, 'memories', 'memory_summary.md'),
      's',
    );
  }

  function index(
    entries: Array<{ id: string; type: string }>,
    extra: unknown[] = [],
  ): void {
    fs.writeFileSync(
      path.join(dataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          ...entries.map((entry, order) => ({
            name: entry.id,
            color: '#000000',
            order,
            ...entry,
          })),
          ...extra,
        ],
      }),
    );
  }

  function manifest(id: string, document: unknown): void {
    fs.mkdirSync(path.join(dataDir, 'workspaces', id), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'workspaces', id, 'workspace.json'),
      typeof document === 'string' ? document : JSON.stringify(document),
    );
  }

  /** The common-dir read the daemon's Git reader makes, on real Git. */
  const commonDir = {
    read: (
      _request: unknown,
      cwd: string,
      options: { signal?: AbortSignal },
    ): Promise<string> =>
      new Promise((resolve, reject) => {
        execFile(
          'git',
          ['rev-parse', '--git-common-dir'],
          { cwd, signal: options.signal, encoding: 'utf8' },
          (error, stdout) => {
            if (error) reject(new Error(error.message));
            else resolve(stdout);
          },
        );
      }),
  };

  async function listedIds(): Promise<string[]> {
    return (await readAllSidebarItems()).items.map((item) => item.id);
  }

  function appAdapter(): Adapter {
    return createCoreMemoryMaintenanceAdapter({
      workspaceExists: async (workspaceId) =>
        (await listedIds()).includes(workspaceId),
      importSources: (workspaceId) =>
        listManualLocalMemoryImportSources(workspaceId),
    } as Parameters<typeof createCoreMemoryMaintenanceAdapter>[0]);
  }

  async function daemonModule(
    environment: Readonly<
      Record<string, string | undefined>
    > = daemonEnvironment(),
  ): Promise<ReturnType<typeof createDaemonMemoryMaintenanceReadModule>> {
    // The daemon's own workspace list is the sidebar projection (CAN-8809).
    const listed = await listedIds();
    return createDaemonMemoryMaintenanceReadModule({
      dataRoot: dataDir,
      workspaceKnown: (workspaceId) =>
        Promise.resolve(listed.includes(workspaceId)),
      importSources: {
        normalizer: canopyJson.desktopSharedWorkspaceConfigNormalizer,
        checkout: {
          dataRoot: dataDir,
          canopyJson: canopyJson.desktopSharedCanopyJsonSource,
          repoRoot: gitReferenceRepoRoot(commonDir, 10_000),
        },
        workspaceIds: () => Promise.resolve(listed),
        environment,
      },
    });
  }

  async function answer(
    run: () => unknown,
  ): Promise<{ result?: ListResult; refused?: unknown }> {
    return Promise.resolve()
      .then(run)
      .then(
        (result) => ({ result: result as ListResult }),
        (error: unknown) => ({
          refused: Reflect.get(Object(error), 'payload') as unknown,
        }),
      );
  }

  async function both(workspaceId?: string): Promise<{
    app: { result?: ListResult; refused?: unknown };
    daemon: { result?: ListResult; refused?: unknown };
  }> {
    expect(isW5ProjectionOnlyView()).toBe(false);
    const params = workspaceId === undefined ? {} : { workspaceId };
    const appQueries = appAdapter().queries;
    expect(appQueries).toBeDefined();
    if (!appQueries) throw new Error('The adapter serves no queries.');
    const app = await answer(() =>
      appQueries['core.memory.import.sources.list']?.(
        params,
        undefined as never,
      ),
    );
    const module = await daemonModule();
    const daemon = await answer(() =>
      module.handlers.queries['core.memory.import.sources.list']?.(
        params,
        CONTEXT,
      ),
    );
    return { app, daemon };
  }

  const asSet = (result: ListResult | undefined): string[] =>
    (result?.sources ?? []).map((source) => JSON.stringify(source)).sort();

  /** The same digest exactly, the same sources in any order. */
  async function expectSame(workspaceId?: string): Promise<ListResult> {
    const { app, daemon } = await both(workspaceId);
    expect(app.refused).toBeUndefined();
    expect(daemon.refused).toBeUndefined();
    expect(daemon.result?.digest).toBe(app.result?.digest);
    expect(asSet(daemon.result)).toEqual(asSet(app.result));
    return app.result as ListResult;
  }

  async function expectDaemonRefuses(workspaceId?: string): Promise<void> {
    const { app, daemon } = await both(workspaceId);
    expect(app.refused).toBeUndefined();
    expect(daemon.refused).toMatchObject({ kind: 'capability_unavailable' });
  }

  const labels = (result: ListResult): string[] =>
    result.sources.map((source) => source.label).sort();

  describe('the same paths and digest on both', () => {
    it('lists only Codex memory with no projects, and nothing at all with no memory', async () => {
      await expect(expectSame()).resolves.toEqual({
        digest: pkg.localMemoryImportSourcesDigest([]),
        sources: [],
      });
      codexMemory();
      expect(labels(await expectSame())).toEqual([
        'Codex: MEMORY.md',
        'Codex: memory_summary.md',
      ]);
    });

    it('lists a single-repo project, by itself and with every project', async () => {
      const alpha = repo('alpha');
      await claudeMemory(alpha, ['MEMORY.md', 'topics/a.md']);
      codexMemory();
      index([{ id: 'a', type: 'single-repo' }]);
      manifest('a', { version: 1, type: 'single-repo', repoPath: alpha });
      expect(labels(await expectSame('a'))).toEqual([
        'Codex: MEMORY.md',
        'Codex: memory_summary.md',
        'alpha: MEMORY.md',
        'alpha: topics/a.md',
      ]);
      await expectSame();
    });

    it.each([
      ['its managed home', false],
      ['an attached folder', true],
    ])('lists a cowork project in %s', async (_name, attached) => {
      const folder = attached
        ? repo('attached')
        : path.join(dataDir, 'workspaces', 'c', 'home');
      fs.mkdirSync(folder, { recursive: true });
      await claudeMemory(folder);
      index([{ id: 'c', type: 'cowork' }]);
      manifest('c', {
        version: 1,
        type: 'cowork',
        ...(attached && { externalPath: folder }),
      });
      expect(labels(await expectSame('c'))).toEqual([
        `${path.basename(folder)}: MEMORY.md`,
      ]);
      expect(labels(await expectSame())).toEqual([
        `${path.basename(folder)}: MEMORY.md`,
      ]);
    });

    it("lists a multi-repo project's source overlay with every project and its own repositories by itself, dropping a suppressed manifest repository only with the overlay", async () => {
      const source = repo('source');
      const kept = repo('kept');
      const local = repo('local');
      const hidden = repo('hidden');
      git(source, 'init', '-q');
      fs.writeFileSync(
        path.join(source, 'canopy.json'),
        JSON.stringify({
          version: 1,
          repos: [
            { id: 'hidden', name: 'hidden', url: 'https://example.invalid/h' },
            { id: 'kept', name: 'kept', url: 'https://example.invalid/k' },
          ],
        }),
      );
      for (const dir of [source, kept, local, hidden]) await claudeMemory(dir);
      index([{ id: 'm', type: 'multi-repo' }]);
      manifest('m', {
        version: 1,
        type: 'multi-repo',
        sourceRepoPath: source,
        suppressedRepoIds: ['hidden'],
        repos: [
          { id: 'local', name: 'local', repoPath: local },
          { id: 'hidden', name: 'hidden', repoPath: hidden },
          { id: 'kept', name: 'kept', repoPath: kept },
        ],
      });
      expect(labels(await expectSame('m'))).toEqual([
        'hidden: MEMORY.md',
        'kept: MEMORY.md',
        'local: MEMORY.md',
        'source: MEMORY.md',
      ]);
      expect(labels(await expectSame())).toEqual([
        'kept: MEMORY.md',
        'local: MEMORY.md',
        'source: MEMORY.md',
      ]);
    });

    it("reads a source checkout that is a worktree of another repository from that repository's root on both", async () => {
      const mainRepo = repo('main-repo');
      git(mainRepo, 'init', '-q');
      fs.writeFileSync(path.join(mainRepo, 'README.md'), 'r');
      git(mainRepo, 'add', '.');
      git(mainRepo, 'commit', '-q', '-m', 'init');
      const worktree = path.join(root, 'repos', 'source-worktree');
      git(mainRepo, 'worktree', 'add', '-q', worktree, '-b', 'side');
      // Only the main checkout declares the repositories, so a side that read
      // the worktree itself would keep the suppressed one.
      fs.writeFileSync(
        path.join(mainRepo, 'canopy.json'),
        JSON.stringify({
          version: 1,
          repos: [
            { id: 'hidden', name: 'hidden', url: 'https://example.invalid/h' },
          ],
        }),
      );
      const hidden = repo('hidden');
      await claudeMemory(hidden);
      await claudeMemory(worktree);
      index([{ id: 'm', type: 'multi-repo' }]);
      manifest('m', {
        version: 1,
        type: 'multi-repo',
        sourceRepoPath: worktree,
        suppressedRepoIds: ['hidden'],
        repos: [{ id: 'hidden', name: 'hidden', repoPath: hidden }],
      });
      expect(labels(await expectSame())).toEqual([
        'source-worktree: MEMORY.md',
      ]);
    });

    it('labels a folder two projects share by the first project in the sidebar', async () => {
      const real = repo('shared-real');
      const link = path.join(root, 'repos', 'shared-link');
      fs.symlinkSync(real, link);
      await claudeMemory(real);
      index([
        { id: 'first', type: 'single-repo' },
        { id: 'second', type: 'single-repo' },
      ]);
      manifest('first', { version: 1, type: 'single-repo', repoPath: link });
      manifest('second', { version: 1, type: 'single-repo', repoPath: real });
      expect(labels(await expectSame())).toEqual(['shared-link: MEMORY.md']);
    });

    it('leaves out a single-repo project whose path is not absolute with every project', async () => {
      const alpha = repo('alpha');
      await claudeMemory(alpha);
      index([
        { id: 'a', type: 'single-repo' },
        { id: 'r', type: 'single-repo' },
      ]);
      manifest('a', { version: 1, type: 'single-repo', repoPath: alpha });
      manifest('r', {
        version: 1,
        type: 'single-repo',
        repoPath: 'relative/repo',
      });
      expect(labels(await expectSame())).toEqual(['alpha: MEMORY.md']);
    });

    it('refuses one listed project whose settings cannot be read, where main lists only Codex memory', async () => {
      codexMemory();
      index([{ id: 'a', type: 'multi-repo' }]);
      manifest('a', { version: 1, type: 'multi-repo', repos: [] });
      const listed = await listedIds();
      expect(listed).toContain('a');
      manifest('a', '{"version": 1, "type": ');
      // The project stays listed on both sides while its settings break.
      const params = { workspaceId: 'a' };
      const module = createDaemonMemoryMaintenanceReadModule({
        dataRoot: dataDir,
        workspaceKnown: () => Promise.resolve(true),
        importSources: {
          normalizer: canopyJson.desktopSharedWorkspaceConfigNormalizer,
          workspaceIds: () => Promise.resolve(listed),
        },
      });
      // Typed as the CAN-9056 adapter's host above: the import methods this
      // case reads, and every other method refusing.
      const host: Pick<
        ImportSourcesAdapterModule.CoreMemoryMaintenanceHost,
        'workspaceExists' | 'importSources'
      > = {
        workspaceExists: () => Promise.resolve(true),
        importSources: (workspaceId) =>
          listManualLocalMemoryImportSources(workspaceId),
      };
      const { queries: appQueries } = createCoreMemoryMaintenanceAdapter({
        ...host,
        isDeviceLocal: () => Promise.reject(new Error('unused')),
        replaceableFiles: () => Promise.reject(new Error('unused')),
        listSnapshots: () => Promise.reject(new Error('unused')),
        reserve: () => Promise.reject(new Error('unused')),
      });
      expect(appQueries).toBeDefined();
      if (!appQueries) throw new Error('The adapter serves no queries.');
      const app = await answer(() =>
        appQueries['core.memory.import.sources.list']?.(
          params,
          undefined as never,
        ),
      );
      const daemon = await answer(() =>
        module.handlers.queries['core.memory.import.sources.list']?.(
          params,
          CONTEXT,
        ),
      );
      // Main lists only Codex memory; the daemon refuses and main answers.
      expect(app.refused).toBeUndefined();
      expect(labels(app.result as ListResult)).toEqual([
        'Codex: MEMORY.md',
        'Codex: memory_summary.md',
      ]);
      expect(daemon.refused).toMatchObject({ kind: 'capability_unavailable' });
    });

    it('refuses a project neither side lists as not found', async () => {
      const { app, daemon } = await both('missing');
      expect(app.refused).toMatchObject({
        kind: 'not_found',
        code: 'core.memory.workspace.notFound',
      });
      expect(daemon.refused).toEqual(app.refused);
    });
  });

  describe('where the daemon cannot prove the same list, main answers', () => {
    // Main honors these; the daemon, started with the filtered child
    // environment, never sees them and lists the default homes instead.
    it.each<[string, (alt: { claude: string; codex: string }) => void]>([
      [
        'an absolute Claude config folder',
        ({ claude }): void => {
          process.env.CLAUDE_CONFIG_DIR = claude;
        },
      ],
      [
        'an empty Claude config folder',
        (): void => {
          process.env.CLAUDE_CONFIG_DIR = '';
        },
      ],
      [
        'a Codex home',
        ({ codex }): void => {
          process.env.CODEX_HOME = codex;
        },
      ],
      [
        'both',
        ({ claude, codex }): void => {
          process.env.CLAUDE_CONFIG_DIR = claude;
          process.env.CODEX_HOME = codex;
        },
      ],
    ])(
      'would list other folders on the daemon when main sets %s, and the daemon refuses that environment',
      async (_name, set) => {
        const alpha = repo('alpha');
        await claudeMemory(alpha);
        codexMemory();
        const alt = {
          claude: path.join(root, 'other-claude'),
          codex: path.join(root, 'other-codex'),
        };
        const [slug] = await claudePaths.claudeProjectDirCandidates(alpha);
        const otherMemory = path.join(alt.claude, 'projects', slug, 'memory');
        fs.mkdirSync(otherMemory, { recursive: true });
        fs.writeFileSync(path.join(otherMemory, 'MEMORY.md'), 'o');
        fs.writeFileSync(path.join(otherMemory, 'other.md'), 'o');
        fs.mkdirSync(path.join(alt.codex, 'memories'), { recursive: true });
        fs.writeFileSync(path.join(alt.codex, 'memories', 'MEMORY.md'), 'o');
        index([{ id: 'a', type: 'single-repo' }]);
        manifest('a', { version: 1, type: 'single-repo', repoPath: alpha });
        const defaults = await both();
        set(alt);
        const { app, daemon } = await both();
        expect(app.refused).toBeUndefined();
        expect(app.result?.digest).not.toBe(defaults.app.result?.digest);
        // The daemon's own answer is still the default homes' list.
        expect(daemon.result?.digest).toBe(defaults.daemon.result?.digest);
        expect(daemon.result?.digest).not.toBe(app.result?.digest);
        const unfiltered = await daemonModule(process.env);
        await expect(
          Promise.resolve(
            unfiltered.handlers.queries['core.memory.import.sources.list']?.(
              {},
              CONTEXT,
            ),
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      },
    );

    it('refuses every project for a partly unreadable index', async () => {
      const alpha = repo('alpha');
      await claudeMemory(alpha);
      index([{ id: 'a', type: 'single-repo' }], [{ id: 'broken' }]);
      manifest('a', { version: 1, type: 'single-repo', repoPath: alpha });
      await expectDaemonRefuses();
    });

    it("refuses every project when one project's settings cannot be read", async () => {
      index([{ id: 'a', type: 'multi-repo' }]);
      manifest('a', '{"version": 1, "type": ');
      await expectDaemonRefuses();
    });

    it('refuses every project for an invalid source config', async () => {
      const source = repo('source');
      git(source, 'init', '-q');
      fs.writeFileSync(path.join(source, 'canopy.json'), '{"repos": 7}');
      index([{ id: 'm', type: 'multi-repo' }]);
      manifest('m', {
        version: 1,
        type: 'multi-repo',
        sourceRepoPath: source,
        repos: [],
      });
      await expectDaemonRefuses();
    });

    it("refuses one project's list when one of its repository paths is not absolute", async () => {
      index([{ id: 'r', type: 'single-repo' }]);
      manifest('r', {
        version: 1,
        type: 'single-repo',
        repoPath: 'relative/repo',
      });
      manifest('r2', { version: 1, type: 'single-repo', repoPath: 'rel' });
      const module = createDaemonMemoryMaintenanceReadModule({
        dataRoot: dataDir,
        workspaceKnown: () => Promise.resolve(true),
        importSources: {
          normalizer: canopyJson.desktopSharedWorkspaceConfigNormalizer,
          workspaceIds: () => Promise.resolve(['r2']),
        },
      });
      await expect(
        module.handlers.queries['core.memory.import.sources.list']?.(
          { workspaceId: 'r2' },
          CONTEXT,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    });
  });

  describe('the copied path rules', () => {
    it.each([
      '/plain/path',
      '/with spaces/and_under-score.dots',
      `/${'x'.repeat(150)}/${'y'.repeat(150)}`,
      '/café/repo',
    ])(
      'derives the Claude project folder names of %s as main does',
      async (cwd) => {
        for (const platform of ['linux', 'darwin'] as const)
          expect(await pkg.claudeProjectDirCandidates(cwd, platform)).toEqual(
            await claudePaths.claudeProjectDirCandidates(cwd, platform),
          );
      },
    );

    it.each<[Record<string, string | undefined>]>([
      [{ CLAUDE_CONFIG_DIR: '/abs' }],
      [{ CLAUDE_CONFIG_DIR: 'rel' }],
      [{ CLAUDE_CONFIG_DIR: '' }],
      [{}],
    ])('resolves the Claude projects folder of %o as main does', (env) => {
      const previous = process.env.CLAUDE_CONFIG_DIR;
      try {
        if (env.CLAUDE_CONFIG_DIR === undefined)
          delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
        expect(pkg.claudeCodeProjectsDirFor(env, '/cwd', os.homedir())).toBe(
          claudePaths.getClaudeCodeProjectsDir(undefined, '/cwd'),
        );
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
      }
    });

    it.each([
      [{ CODEX_HOME: '/c', HOME: '/h' }],
      [{ CODEX_HOME: ' ', HOME: '/h' }],
      [{ HOME: '/h' }],
    ])(
      'resolves the Codex home of %o as main does while nothing is observed',
      async (env) => {
        expect(getObservedCanonicalCodexHome()).toBeNull();
        expect(pkg.codexHomeFor(env)).toBe(
          await resolveCodexHomeWithoutSpawn(env),
        );
      },
    );

    it("computes the digest as main's import check does", async () => {
      const alpha = repo('alpha');
      await claudeMemory(alpha, ['MEMORY.md', 'topics/b.md', 'topics/a.md']);
      codexMemory();
      index([{ id: 'a', type: 'single-repo' }]);
      manifest('a', { version: 1, type: 'single-repo', repoPath: alpha });
      const sources = await listManualLocalMemoryImportSources('a');
      const appQueries = appAdapter().queries;
      expect(appQueries).toBeDefined();
      if (!appQueries) throw new Error('The adapter serves no queries.');
      const expected = (
        await appQueries['core.memory.import.sources.list']?.(
          { workspaceId: 'a' },
          undefined as never,
        )
      )?.digest;
      expect(
        pkg.localMemoryImportSourcesDigest(sources.map((s) => s.sourcePath)),
      ).toBe(expected);
    });
  });
});

/**
 * Electron main lists a manual import's files on its daemon session on macOS
 * and Linux (CAN-9123), for its own windows. Windows, a Codex home main has
 * observed elsewhere than the daemon would resolve, a Claude config folder
 * named relative to a working folder and a list the daemon cannot prove read
 * in process, each counted with its own reason. A latched or unreachable
 * daemon, a session that closes under the read and a refusal for a lapsed
 * lease fail closed as `unavailable` and read nothing in process (CAN-9913 PR
 * 7.11u). An import refused as
 * changed right after a daemon list keeps the list in process for the rest of
 * the session.
 */
describe('memory import source list route (CAN-9123)', () => {
  type ListResult = ImportSourcesProtocolModule.MemoryImportSourcesListResult;
  type CoreMemoryMaintenanceHost =
    ImportSourcesAdapterModule.CoreMemoryMaintenanceHost;

  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof ImportSourcesIdentityModule
  >('../desktop-runtime-identity');
  const fs = jest.requireActual<typeof ImportSourcesFsModule>('node:fs');
  const os = jest.requireActual<typeof ImportSourcesOsModule>('node:os');
  const path = jest.requireActual<typeof ImportSourcesPathModule>('node:path');

  let access: typeof MemoryReadsAccessModule;
  let health: typeof ImportSourcesHealthModule;
  let platform: typeof ImportSourcesPlatformModule;
  let codexRuntime: typeof ImportSourcesCodexRuntimeModule;
  let route: typeof ImportSourcesRouteModule;
  let logging: typeof HookSourceMainProcessLogging;
  let createCoreMemoryMaintenanceAdapter: typeof ImportSourcesAdapterModule.createCoreMemoryMaintenanceAdapter;
  let CanopyClientError: typeof ImportSourcesClientModule.CanopyClientError;
  let markUnreachable: typeof ImportSourcesConnectionModule.markUnreachable;
  let pkg: typeof ImportSourcesPackageModule;

  beforeAll(async () => {
    access = await import('../electron-daemon-access');
    health = await import('../electron-daemon-health');
    platform = await import('@canopy/core-platform');
    codexRuntime = await import('@canopy/execution-engine/node/codex-runtime');
    route = await import('../../lib/daemon-memory-maintenance-read-route');
    logging = await import('../../lib/main-process-logging');
    ({ createCoreMemoryMaintenanceAdapter } =
      await import('../core-memory-maintenance-adapter'));
    ({ CanopyClientError } = await import('@canopy/core-client'));
    ({ markUnreachable } = await import('../electron-daemon-connection'));
    pkg = await import('@canopy/memory-store/import/sources');
  });

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';
  let mockObserved: string | null = null;
  const spies: jest.SpyInstance[] = [];
  const saved: Record<string, string | undefined> = {};
  const ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HOME', 'USERPROFILE'];

  beforeEach(async () => {
    // A decision is recorded after its task; the last case's lands here.
    await settle();
    succeedDesktopOperation.mockClear();
    route.resetMemoryImportSourcesRouteForTests();
    for (const name of ENV) saved[name] = process.env[name];
    // Default homes: the only environment the daemon is asked under.
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    delete process.env.USERPROFILE;
    process.env.HOME = '/home/test';
    mockGet.mockReset();
    mockNoteFallback.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockObserved = null;
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({ authorityId: 'local' } as Awaited<
          ReturnType<typeof access.getElectronDaemonFilesContext>
        >),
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
        .spyOn(codexRuntime, 'getObservedCanonicalCodexHome')
        .mockImplementation(() => mockObserved),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    for (const name of ENV)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  });

  const IN_PROCESS: ListResult = { digest: '0'.repeat(32), sources: [] };
  const ON_DAEMON: ListResult = {
    digest: '1'.repeat(32),
    sources: [{ tool: 'codex', label: 'Codex: MEMORY.md' }],
  };
  const mockInProcess = jest.fn<Promise<ListResult>, []>();
  beforeEach(() => {
    mockInProcess.mockReset().mockResolvedValue(IN_PROCESS);
  });

  function session(
    answer: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): {
    client: unknown;
    query: jest.Mock;
  } {
    const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
    return { client: { query, signal }, query };
  }

  const list = (workspaceId?: string): Promise<ListResult> =>
    route.listMemoryImportSourcesInDaemon(workspaceId, () => mockInProcess());

  /** The reasons the route recorded, after the current task. */
  async function reasons(): Promise<string[]> {
    await settle();
    return contexts()
      .map(
        (context) => context as { route_family: string; route_reason: string },
      )
      .filter((context) => context.route_family === 'memory_import_sources')
      .map((context) => context.route_reason);
  }

  it.each(['darwin', 'linux'])(
    'lists on the daemon session on %s, with only the memory read grant',
    async (host) => {
      mockPlatform = host;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list('ws')).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.memory.import.sources.list',
        { workspaceId: 'ws' },
      );
      expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
        grants: ['core.memory.read'],
      });
      expect(mockInProcess).not.toHaveBeenCalled();
      await expect(reasons()).resolves.toEqual(['served']);
    },
  );

  it('asks the daemon for every project without a project id', async () => {
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });
    await list();
    expect(daemon.query).toHaveBeenCalledWith(
      'core.memory.import.sources.list',
      {},
    );
  });

  it.each<[string, () => void, string]>([
    [
      // CAN-9905: Windows is selected, but only a home proven to be the
      // daemon's (USERPROFILE) is asked; here there is none to prove.
      'on Windows without a USERPROFILE to prove HOME by',
      (): void => {
        mockPlatform = 'win32';
      },
      'home_differs',
    ],
    [
      'when main observed a Codex home other than $HOME/.codex',
      (): void => {
        mockObserved = '/elsewhere/.codex';
      },
      'codex_home_differs',
    ],
    [
      'when main observed a Codex home and HOME is unset',
      (): void => {
        delete process.env.HOME;
        // Even the platform home's own .codex: without HOME it isn't proven.
        mockObserved = path.join(os.homedir(), '.codex');
      },
      'codex_home_differs',
    ],
    [
      'when main observed a Codex home and HOME is empty',
      (): void => {
        process.env.HOME = '';
        mockObserved = '.codex';
      },
      'codex_home_differs',
    ],
    [
      'for a Codex home',
      (): void => {
        process.env.CODEX_HOME = '/codex';
      },
      'codex_home_differs',
    ],
    [
      'for an absolute Claude config folder',
      (): void => {
        process.env.CLAUDE_CONFIG_DIR = '/claude';
      },
      'claude_config_dir',
    ],
    [
      'for both',
      (): void => {
        process.env.CLAUDE_CONFIG_DIR = '/claude';
        process.env.CODEX_HOME = '/codex';
      },
      'claude_config_dir',
    ],
    [
      'for a relative Claude config folder',
      (): void => {
        process.env.CLAUDE_CONFIG_DIR = 'relative/claude';
      },
      'claude_config_dir',
    ],
    [
      'for an empty Claude config folder, which names the working folder',
      (): void => {
        process.env.CLAUDE_CONFIG_DIR = '';
      },
      'claude_config_dir',
    ],
  ])(
    'reads in process %s, without asking the daemon',
    async (_name, set, reason) => {
      set();
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
      await expect(reasons()).resolves.toEqual([reason]);
    },
  );

  it.each<[string, () => void]>([
    ['with nothing observed', (): void => undefined],
    [
      'with the default Codex home observed',
      (): void => {
        mockObserved = '/home/test/.codex';
      },
    ],
    [
      'with a blank CODEX_HOME, which is the default home',
      (): void => {
        process.env.CODEX_HOME = '  ';
        mockObserved = pkg.codexHomeFor(process.env);
      },
    ],
  ])('asks the daemon under default homes %s', async (_name, set) => {
    set();
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });
    await expect(list()).resolves.toEqual(ON_DAEMON);
  });

  it('keeps the list in process when ~/.codex is a symlink, as main observes its real path', async () => {
    const tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'codex-link-')),
    );
    try {
      const real = path.join(tmp, 'real-codex');
      fs.mkdirSync(real);
      fs.mkdirSync(path.join(tmp, 'home'));
      fs.symlinkSync(real, path.join(tmp, 'home', '.codex'));
      process.env.HOME = path.join(tmp, 'home');
      // As observeCanonicalCodexHome records it.
      mockObserved = fs.realpathSync(path.join(tmp, 'home', '.codex'));
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(mockGet).not.toHaveBeenCalled();
      await expect(reasons()).resolves.toEqual(['codex_home_differs']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /** The fail-closed refusal: retry the same read, nothing read in process. */
  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };

  it('refuses as unavailable while the daemon is latched, without asking it or reading in process', async () => {
    mockLatched = true;
    await expect(list()).rejects.toMatchObject(UNAVAILABLE);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockInProcess).not.toHaveBeenCalled();
    await expect(reasons()).resolves.toEqual(['latched']);
  });

  it('keeps a list the daemon would not answer in process while it is latched', async () => {
    mockLatched = true;
    process.env.CLAUDE_CONFIG_DIR = '/claude';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    await expect(reasons()).resolves.toEqual(['claude_config_dir']);
  });

  it('refuses as unavailable when the daemon is unreachable, notes the fallback and reads nothing in process', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(list()).rejects.toMatchObject(UNAVAILABLE);
    expect(mockInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'memory_reads',
      'connection_lost',
    );
    await expect(reasons()).resolves.toEqual(['unreachable']);
  });

  it('refuses as unavailable when the daemon host cannot be set up, notes the fallback and reads nothing in process', async () => {
    jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockRejectedValueOnce(new Error('no prepared data root'));
    await expect(list()).rejects.toMatchObject(UNAVAILABLE);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'memory_reads',
      'host_unavailable',
    );
    await expect(reasons()).resolves.toEqual(['host_unavailable']);
  });

  it('refuses as unavailable when the session closes under the read, and reads nothing in process', async () => {
    // A plain close: the error is untagged, only the session's signal aborts.
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list('ws')).rejects.toMatchObject(UNAVAILABLE);
    expect(daemon.query).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'memory_reads',
      'connection_lost',
    );
    await expect(reasons()).resolves.toEqual(['unreachable']);
  });

  it('reads in process, counted, when the daemon cannot prove the list', async () => {
    mockGet.mockResolvedValue({
      client: session(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'This service could not list the memory files to import.',
            retry: { kind: 'never' },
          }),
        ),
      ).client,
    });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    await expect(reasons()).resolves.toEqual(['sources_unavailable']);
  });

  it("answers in process for one project whose settings the daemon can't read, without an error and without the session latch", async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'This service could not list the memory files to import.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list('ws')).resolves.toEqual(IN_PROCESS);
    // An import refused against main's own list keeps the daemon route.
    route.noteMemoryImportSourcesChanged(IN_PROCESS.digest);
    await expect(list('ws')).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).toHaveBeenCalledTimes(2);
    await expect(reasons()).resolves.toEqual([
      'sources_unavailable',
      'sources_unavailable',
    ]);
  });

  it('refuses as unavailable for a lapsed lease, and reads nothing in process', async () => {
    mockGet.mockResolvedValue({
      client: session(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      ).client,
    });
    await expect(list('ws')).rejects.toMatchObject(UNAVAILABLE);
    expect(mockInProcess).not.toHaveBeenCalled();
    await expect(reasons()).resolves.toEqual(['refused']);
  });

  describe('an import refused as changed right after a daemon list', () => {
    const WINDOW_CALLER = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.memory.read', 'core.memory.write'],
    } as const;

    function adapter(): ReturnType<typeof createCoreMemoryMaintenanceAdapter> {
      const host: Pick<
        CoreMemoryMaintenanceHost,
        'workspaceExists' | 'importSources'
      > = {
        workspaceExists: () => Promise.resolve(true),
        importSources: () =>
          Promise.resolve([
            { tool: 'codex', label: 'Codex: MEMORY.md', sourcePath: '/c/m' },
          ]),
      };
      return createCoreMemoryMaintenanceAdapter(
        host as CoreMemoryMaintenanceHost,
      );
    }

    const importWith = (digest: string): Promise<unknown> => {
      const instructions = adapter().instructions;
      expect(instructions).toBeDefined();
      if (!instructions) throw new Error('The adapter serves no instructions.');
      return Promise.resolve(
        instructions['core.memory.import.external']?.(
          { expectedSourcesDigest: digest, _meta: { idempotencyKey: digest } },
          {
            requestId: 'import',
            metadata: {},
            signal: new AbortController().signal,
            caller: WINDOW_CALLER,
          } as never,
        ),
      );
    };

    /** The daemon's answer to an import whose files changed (CAN-9905). */
    function refusingImport(): { client: unknown; query: jest.Mock } {
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      return {
        query: daemon.query,
        client: {
          ...(daemon.client as object),
          instruction: (): Promise<never> =>
            Promise.reject(
              new CanopyClientError({
                kind: 'conflict',
                message:
                  'The memory files to import changed since they were listed. List them again first.',
                code: 'core.memory.import.sourcesChanged',
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.memory.import.sources.list',
                },
              }),
            ),
        },
      };
    }

    it('keeps the list in process for the session, counted', async () => {
      const daemon = refusingImport();
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).resolves.toEqual(ON_DAEMON);
      await expect(importWith(ON_DAEMON.digest)).rejects.toMatchObject({
        payload: { code: 'core.memory.import.sourcesChanged' },
      });
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(daemon.query).toHaveBeenCalledTimes(1);
      await expect(reasons()).resolves.toEqual([
        'served',
        'sources_changed',
        'sources_changed',
      ]);
    });

    it('keeps using the daemon after a change refused for a list main answered', async () => {
      const daemon = refusingImport();
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(importWith(IN_PROCESS.digest)).rejects.toMatchObject({
        payload: { code: 'core.memory.import.sourcesChanged' },
      });
      await expect(list()).resolves.toEqual(ON_DAEMON);
    });
  });

  describe('the callers the adapter routes', () => {
    function adapterWith(
      importSources: jest.Mock,
    ): ReturnType<typeof createCoreMemoryMaintenanceAdapter> {
      return createCoreMemoryMaintenanceAdapter({
        workspaceExists: () => Promise.resolve(true),
        importSources,
      } as unknown as CoreMemoryMaintenanceHost);
    }

    it("routes main's own window, and keeps a remote device's bridge and a missing caller in process", async () => {
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });
      const importSources = jest.fn(() => Promise.resolve([]));
      const queries = adapterWith(importSources).queries;
      expect(queries).toBeDefined();
      if (!queries) throw new Error('The adapter serves no queries.');
      const call = (caller: unknown): Promise<unknown> =>
        Promise.resolve(
          queries['core.memory.import.sources.list']?.({}, {
            requestId: 'r',
            metadata: {},
            signal: new AbortController().signal,
            caller,
          } as never),
        );
      await expect(
        call({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.memory.read'],
        }),
      ).resolves.toEqual(ON_DAEMON);
      expect(importSources).not.toHaveBeenCalled();
      await expect(call(undefined)).resolves.toEqual({
        digest: pkg.localMemoryImportSourcesDigest([]),
        sources: [],
      });
      expect(importSources).toHaveBeenCalledTimes(1);
      expect(daemon.query).toHaveBeenCalledTimes(1);
    });
  });

  /*
   * CAN-9905 (Ruling 18:20 Dec 12), red first. Windows: the daemon's child
   * environment carries USERPROFILE and no HOME, so the list goes to the
   * daemon only where main's default homes are proven to be the daemon's
   * (HOME absent or equal to USERPROFILE, no Codex or Claude override);
   * any other home stays in process. The import has one writer, the
   * daemon: a window's or the Advisor's authorized import is one keyed
   * daemon call, and Electron main lists and stages nothing for it, even
   * when the call fails. A home that differs can therefore never import a
   * set other than the one the daemon lists: its digest is refused.
   */
  describe('the win32 home and the one import writer (CAN-9905)', () => {
    let savedProfile: string | undefined;
    beforeEach(() => {
      savedProfile = process.env.USERPROFILE;
    });
    afterEach(() => {
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
    });

    function sessionWithImport(
      answer: () => Promise<unknown>,
      importAnswer: () => Promise<unknown>,
    ): {
      client: unknown;
      query: jest.Mock<Promise<unknown>, [string, unknown]>;
      instruction: jest.Mock<Promise<unknown>, [string, unknown]>;
    } {
      const query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        answer(),
      );
      const instruction = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        importAnswer(),
      );
      return {
        client: {
          query,
          instruction,
          signal: new AbortController().signal,
        },
        query,
        instruction,
      };
    }

    const IMPORTED = {
      disabled: false,
      staged: 1,
      skipped: 0,
      deferred: 0,
      errors: [],
    };

    /*
     * The daemon's home spelled another way: Windows folder names ignore
     * case and take / or \ alike, with or without a trailing separator, so
     * each of these is USERPROFILE's own folder (Ruling 02:17 must-fix).
     */
    const WIN32_SAME_HOME_SPELLINGS: readonly (readonly [
      string,
      () => void,
    ])[] = [
      [
        'HOME in another case than USERPROFILE',
        (): void => {
          process.env.HOME = 'c:\\users\\nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
        },
      ],
      [
        'HOME spelled with forward slashes',
        (): void => {
          process.env.HOME = 'C:/Users/Nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
        },
      ],
      [
        'HOME with a trailing separator',
        (): void => {
          process.env.HOME = 'C:\\Users\\Nick\\';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
        },
      ],
      [
        'HOME in another case, with slashes and a trailing slash',
        (): void => {
          process.env.HOME = 'c:/users/nick/';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
        },
      ],
      [
        'HOME in another case and the Codex home observed as Windows spells it',
        (): void => {
          process.env.HOME = 'c:/users/nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          mockObserved = 'C:\\Users\\Nick\\.codex';
        },
      ],
      [
        'no HOME and the Codex home observed in another case than USERPROFILE',
        (): void => {
          delete process.env.HOME;
          process.env.USERPROFILE = 'c:\\users\\nick';
          mockObserved = 'C:\\Users\\Nick\\.codex';
        },
      ],
    ];

    it.each<[string, () => void]>([
      [
        'HOME equal to USERPROFILE',
        (): void => {
          process.env.HOME = '/home/test';
          process.env.USERPROFILE = '/home/test';
        },
      ],
      [
        'no HOME, so both read USERPROFILE',
        (): void => {
          delete process.env.HOME;
          process.env.USERPROFILE = '/home/test';
        },
      ],
      [
        'the default Codex home observed under USERPROFILE',
        (): void => {
          delete process.env.HOME;
          process.env.USERPROFILE = '/home/test';
          mockObserved = path.join('/home/test', '.codex');
        },
      ],
      // Windows folders are case-insensitive and take either separator:
      // the same folder spelled differently is still the daemon's home.
      ...WIN32_SAME_HOME_SPELLINGS.map(([name, set]): [string, () => void] => [
        name,
        set,
      ]),
    ])('lists on the daemon on Windows with %s', async (_name, set) => {
      mockPlatform = 'win32';
      set();
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(list()).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.memory.import.sources.list',
        {},
      );
      expect(mockInProcess).not.toHaveBeenCalled();
      await expect(reasons()).resolves.toEqual(['served']);
    });

    it.each<[string, () => void, string]>([
      [
        'a HOME override other than USERPROFILE',
        (): void => {
          process.env.HOME = '/home/override';
          process.env.USERPROFILE = '/home/test';
        },
        'home_differs',
      ],
      [
        'a HOME naming another Windows folder, in any case',
        (): void => {
          process.env.HOME = 'c:/users/other';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
        },
        'home_differs',
      ],
      [
        'a Codex home observed in another Windows folder',
        (): void => {
          process.env.HOME = 'C:\\Users\\Nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          mockObserved = 'D:\\Users\\Nick\\.codex';
        },
        'codex_home_differs',
      ],
      [
        // Still kept in process, so with the reason it had before HOME's
        // spelling was matched: HOME, which it checked first.
        'a HOME in another case and a Codex home observed in another folder',
        (): void => {
          process.env.HOME = 'c:/users/nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          mockObserved = 'D:\\Users\\Nick\\.codex';
        },
        'home_differs',
      ],
      [
        'no USERPROFILE to prove',
        (): void => {
          process.env.HOME = '/home/test';
          delete process.env.USERPROFILE;
        },
        'home_differs',
      ],
      [
        'a Codex home override',
        (): void => {
          process.env.USERPROFILE = '/home/test';
          process.env.CODEX_HOME = '/codex';
        },
        'codex_home_differs',
      ],
      [
        'a Claude config override',
        (): void => {
          process.env.USERPROFILE = '/home/test';
          process.env.CLAUDE_CONFIG_DIR = '/claude';
        },
        'claude_config_dir',
      ],
    ])(
      'keeps the Windows list in process for %s, without asking the daemon',
      async (_name, set, reason) => {
        mockPlatform = 'win32';
        set();
        await expect(list()).resolves.toEqual(IN_PROCESS);
        expect(mockGet).not.toHaveBeenCalled();
        await expect(reasons()).resolves.toEqual([reason]);
      },
    );

    const WINDOW = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.memory.read', 'core.memory.write'],
    } as const;
    // As mainAdvisorMemoryActionHost calls it: an agent action, not a window.
    const ADVISOR = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:advisor-chat',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: ['core.memory.write'],
    } as const;

    /** The typed refusal a call rejects with. */
    async function refusal(
      call: Promise<unknown>,
    ): Promise<{ kind: string; message: string }> {
      const error: unknown = await call.then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(Error);
      return (error as { payload: { kind: string; message: string } }).payload;
    }

    function importAdapter(): {
      importExternal: (digest: string, caller: unknown) => Promise<unknown>;
      importSources: jest.Mock;
      settled: jest.Mock;
    } {
      const importSources = jest.fn(() =>
        Promise.resolve([
          { tool: 'codex', label: 'Codex: MEMORY.md', sourcePath: '/c/m' },
        ]),
      );
      // Main's only part after the daemon's import: announce and re-arm.
      const settled = jest.fn(() => Promise.resolve());
      const instructions = createCoreMemoryMaintenanceAdapter({
        workspaceExists: () => Promise.resolve(true),
        importSources,
        importSettled: settled,
      } as unknown as CoreMemoryMaintenanceHost).instructions;
      if (!instructions) throw new Error('The adapter serves no instructions.');
      return {
        importSources,
        settled,
        importExternal: (digest, caller) =>
          Promise.resolve(
            instructions['core.memory.import.external']?.(
              {
                expectedSourcesDigest: digest,
                _meta: { idempotencyKey: `import:${digest}` },
              },
              {
                requestId: 'import',
                metadata: { idempotencyKey: `import:${digest}` },
                signal: new AbortController().signal,
                caller,
              } as never,
            ),
          ),
      };
    }

    it('cannot import a different set under a mismatched Windows home: refused before any daemon call, nothing staged anywhere', async () => {
      mockPlatform = 'win32';
      process.env.HOME = '/home/override';
      process.env.USERPROFILE = '/home/test';
      const daemon = sessionWithImport(
        () => Promise.resolve(ON_DAEMON),
        () => Promise.resolve(IMPORTED),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      // The list main answered in process under its own home.
      await expect(list()).resolves.toEqual(IN_PROCESS);
      const adapter = importAdapter();
      // Its digest names main's files, which the daemon never reads: the
      // import is refused plainly, not as changed files a new list can't fix.
      const refused = await refusal(
        adapter.importExternal(IN_PROCESS.digest, WINDOW),
      );
      expect(refused.kind).toBe('capability_unavailable');
      // The person is told why, and what to change.
      expect(refused.message).toMatch(
        /default Claude Code and Codex folders.*HOME match your user folder/,
      );
      expect(daemon.instruction).not.toHaveBeenCalled();
      expect(adapter.importSources).not.toHaveBeenCalled();
      expect(adapter.settled).not.toHaveBeenCalled();
      // The list stays in process; the daemon is never asked for it.
      await expect(list()).resolves.toEqual(IN_PROCESS);
      expect(daemon.query).not.toHaveBeenCalled();
    });

    it.each<[string, () => void, string, string]>([
      [
        'a Codex home set to the default folder, which the daemon refuses',
        (): void => {
          process.env.CODEX_HOME = '/home/test/.codex';
        },
        'CODEX_HOME',
        '/home/test/.codex',
      ],
      [
        'a Claude config folder',
        (): void => {
          process.env.CLAUDE_CONFIG_DIR = '/claude';
        },
        'CLAUDE_CONFIG_DIR',
        '/claude',
      ],
      [
        'a Windows HOME other than USERPROFILE',
        (): void => {
          mockPlatform = 'win32';
          process.env.HOME = '/home/override';
          process.env.USERPROFILE = '/home/test';
        },
        'HOME (USERPROFILE is /home/test)',
        '/home/override',
      ],
      [
        // A set Codex home is compared as spelled, as before: the log
        // names it, not the Codex home observed elsewhere.
        'a Windows Codex home spelling the default folder otherwise',
        (): void => {
          mockPlatform = 'win32';
          process.env.HOME = 'C:\\Users\\Nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          process.env.CODEX_HOME = 'c:/users/nick/.codex/';
          mockObserved = 'D:\\Other\\.codex';
        },
        'CODEX_HOME',
        'c:/users/nick/.codex/',
      ],
      [
        // Refused before the Windows spelling fix too: the reason and the
        // logged setting and path stay the ones it logged then.
        'a Windows Codex home set to the default, observed in another case',
        (): void => {
          mockPlatform = 'win32';
          process.env.HOME = 'C:\\Users\\Nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          process.env.CODEX_HOME = path.join('C:\\Users\\Nick', '.codex');
          mockObserved = 'c:\\users\\nick\\.codex';
        },
        'the Codex home in use',
        'c:\\users\\nick\\.codex',
      ],
      [
        'a Windows Codex home set to the default, observed with slashes',
        (): void => {
          mockPlatform = 'win32';
          process.env.HOME = 'C:\\Users\\Nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          process.env.CODEX_HOME = path.join('C:\\Users\\Nick', '.codex');
          mockObserved = 'C:/Users/Nick/.codex';
        },
        'the Codex home in use',
        'C:/Users/Nick/.codex',
      ],
      [
        'a Windows HOME in another case than USERPROFILE and a Codex home set',
        (): void => {
          mockPlatform = 'win32';
          process.env.HOME = 'c:\\users\\nick';
          process.env.USERPROFILE = 'C:\\Users\\Nick';
          process.env.CODEX_HOME = path.join('c:\\users\\nick', '.codex');
        },
        'HOME (USERPROFILE is C:\\Users\\Nick)',
        'c:\\users\\nick',
      ],
    ])(
      'refuses an import under %s with the reason, before any daemon call',
      async (_name, set, setting, refusedPath) => {
        set();
        const daemon = sessionWithImport(
          () => Promise.resolve(ON_DAEMON),
          () => Promise.resolve(IMPORTED),
        );
        mockGet.mockResolvedValue({ client: daemon.client });
        const warn = jest
          .spyOn(logging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        spies.push(warn);
        const adapter = importAdapter();
        const refused = await refusal(
          adapter.importExternal(ON_DAEMON.digest, ADVISOR),
        );
        expect(refused.kind).toBe('capability_unavailable');
        expect(refused.message).toContain(
          'Unset CLAUDE_CONFIG_DIR and CODEX_HOME',
        );
        // A person's own import shows the reason; nothing is logged for it.
        expect(warn).not.toHaveBeenCalled();
        // Ruling 20:22: startup and project-opening runs have no one to
        // answer, so their refusal is logged once per session, naming the
        // setting and the refused path with the reason. The person-facing
        // message stays the same.
        const automatic = await Promise.all(
          (['startup', 'workspace'] as const).map((trigger) =>
            refusal(
              route.importMemoryAutomaticInDaemon(
                trigger === 'startup'
                  ? { trigger, _meta: { idempotencyKey: 'startup' } }
                  : {
                      trigger,
                      workspaceId: 'a',
                      _meta: { idempotencyKey: 'workspace' },
                    },
              ),
            ),
          ),
        );
        for (const answer of automatic) expect(answer).toEqual(refused);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          `[local-memory] automatic memory import skipped: ${setting} is ${refusedPath}. ${refused.message}`,
          { setting, path: refusedPath },
        );
        expect(daemon.instruction).not.toHaveBeenCalled();
        expect(adapter.settled).not.toHaveBeenCalled();
      },
    );

    it("makes the Advisor's authorized import one daemon call, with no staging in Electron main", async () => {
      const daemon = sessionWithImport(
        () => Promise.resolve(ON_DAEMON),
        () => Promise.resolve(IMPORTED),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      const adapter = importAdapter();
      await expect(
        adapter.importExternal(ON_DAEMON.digest, ADVISOR),
      ).resolves.toEqual(IMPORTED);
      expect(daemon.instruction).toHaveBeenCalledTimes(1);
      expect(daemon.instruction.mock.calls[0]?.[0]).toBe(
        'core.memory.import.external',
      );
      expect(daemon.instruction.mock.calls[0]?.[1]).toMatchObject({
        expectedSourcesDigest: ON_DAEMON.digest,
        _meta: { idempotencyKey: `import:${ON_DAEMON.digest}` },
      });
      // The write session holds the write grant; no raw path is sent.
      expect(
        (mockGet.mock.calls[0]?.[0] as { grants?: string[] } | undefined)
          ?.grants,
      ).toContain('core.memory.write');
      expect(JSON.stringify(daemon.instruction.mock.calls)).not.toContain(
        '/c/m',
      );
      expect(adapter.importSources).not.toHaveBeenCalled();
      expect(adapter.settled).toHaveBeenCalledTimes(1);
      expect(adapter.settled).toHaveBeenCalledWith(undefined, IMPORTED);
    });

    /*
     * Main lists in process for the Advisor, and for a window once a list
     * was refused as changed; the daemon imports under USERPROFILE. On
     * Windows both hash the same files alike in any spelling of the home,
     * so a list from either confirms the daemon's import.
     */
    it("hashes the same Windows files alike in any spelling, POSIX paths only as spelled, and main's in-process list with that digest", async () => {
      const daemonSpelling = [
        'C:\\Users\\Nick\\.codex\\memories\\MEMORY.md',
        'C:\\Users\\Nick\\.claude\\projects\\a\\memory\\MEMORY.md',
      ];
      const mainSpelling = [
        'c:/users/nick/.claude/projects/a/memory/MEMORY.md',
        'c:/users/nick/.codex/memories/MEMORY.md',
      ];
      expect(pkg.localMemoryImportSourcesDigest(mainSpelling, 'win32')).toBe(
        pkg.localMemoryImportSourcesDigest(daemonSpelling, 'win32'),
      );
      // Another folder still hashes apart on Windows.
      expect(
        pkg.localMemoryImportSourcesDigest(
          ['c:/users/other/.codex/memories/MEMORY.md'],
          'win32',
        ),
      ).not.toBe(
        pkg.localMemoryImportSourcesDigest(
          ['C:\\Users\\Nick\\.codex\\memories\\MEMORY.md'],
          'win32',
        ),
      );
      // POSIX paths are case-sensitive: hashed exactly as spelled.
      expect(
        pkg.localMemoryImportSourcesDigest(['/home/Nick/.codex/m'], 'linux'),
      ).not.toBe(
        pkg.localMemoryImportSourcesDigest(['/home/nick/.codex/m'], 'linux'),
      );
      // Main's in-process list (the Advisor's) hashes with that function.
      const sources = [
        { tool: 'codex', label: 'Codex: MEMORY.md', sourcePath: '/c/m' },
        { tool: 'codex', label: 'Codex: B.md', sourcePath: '/c/b' },
      ];
      const queries = createCoreMemoryMaintenanceAdapter({
        workspaceExists: () => Promise.resolve(true),
        importSources: () => Promise.resolve(sources),
      } as unknown as CoreMemoryMaintenanceHost).queries;
      const listed = (await queries?.['core.memory.import.sources.list']?.({}, {
        requestId: 'list',
        metadata: {},
        signal: new AbortController().signal,
        caller: ADVISOR,
      } as never)) as { digest: string };
      expect(listed.digest).toBe(
        pkg.localMemoryImportSourcesDigest(['/c/m', '/c/b']),
      );
    });

    it.each(WIN32_SAME_HOME_SPELLINGS)(
      'imports on Windows with %s: one daemon call each for confirmed and automatic, nothing refused or logged',
      async (_name, set) => {
        mockPlatform = 'win32';
        set();
        const daemon = sessionWithImport(
          () => Promise.resolve(ON_DAEMON),
          () => Promise.resolve(IMPORTED),
        );
        mockGet.mockResolvedValue({ client: daemon.client });
        const warn = jest
          .spyOn(logging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        spies.push(warn);
        const adapter = importAdapter();
        await expect(
          adapter.importExternal(ON_DAEMON.digest, WINDOW),
        ).resolves.toEqual(IMPORTED);
        await expect(
          route.importMemoryAutomaticInDaemon({
            trigger: 'startup',
            _meta: { idempotencyKey: 'startup' },
          }),
        ).resolves.toEqual(IMPORTED);
        expect(daemon.instruction.mock.calls.map(([name]) => name)).toEqual([
          'core.memory.import.external',
          'core.memory.import.automatic',
        ]);
        expect(adapter.importSources).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      },
    );

    it.each<[string, () => Error]>([
      [
        'the daemon is unreachable',
        (): Error => markUnreachable(new Error('down'), 'connection_lost'),
      ],
      [
        'the daemon refuses the import',
        (): Error =>
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'This service could not import memory.',
            retry: { kind: 'never' },
          }),
      ],
    ])(
      "keeps the Advisor's import at one daemon call with no staging in Electron main when %s",
      async (_name, failure) => {
        const daemon = sessionWithImport(
          () => Promise.resolve(ON_DAEMON),
          () => Promise.reject(failure()),
        );
        mockGet.mockResolvedValue({ client: daemon.client });
        const adapter = importAdapter();
        await expect(
          adapter.importExternal(ON_DAEMON.digest, ADVISOR),
        ).rejects.toBeDefined();
        expect(daemon.instruction).toHaveBeenCalledTimes(1);
        expect(adapter.importSources).not.toHaveBeenCalled();
        expect(adapter.settled).not.toHaveBeenCalled();
      },
    );

    /*
     * The handoff after the daemon's import (import-job.ts): an automatic
     * run announces each memory the daemon names as changed and re-arms
     * consolidation for each it names to re-arm, as core-daemon answers them
     * (daemon.test.ts "the one import writer"); a disabled run re-arms
     * nothing. A confirmed import, through the desktop adapter's own host,
     * re-arms the memory it staged into, or one it deferred into.
     */
    it('hands the daemon import targets to the consolidation re-arm, after automatic and confirmed imports', async () => {
      const scheduler =
        await import('../../memory/local/consolidation-scheduler');
      const changeEvents = await import('../../memory/local/change-events');
      const importJob = await import('../../memory/local/import/import-job');
      const rearmed = jest
        .spyOn(scheduler, 'requestLocalMemoryConsolidation')
        .mockResolvedValue(undefined);
      const announced = jest
        .spyOn(changeEvents, 'broadcastLocalMemoryChanged')
        .mockImplementation(() => undefined);
      spies.push(rearmed, announced);
      const answers: unknown[] = [];
      const daemon = sessionWithImport(
        () => Promise.resolve(ON_DAEMON),
        () => Promise.resolve(answers.shift()),
      );
      mockGet.mockResolvedValue({ client: daemon.client });
      const settled = (staged: number, deferred: number): typeof IMPORTED => ({
        ...IMPORTED,
        staged,
        deferred,
      });

      // Only Codex files staged: the user memory changed and is re-armed.
      answers.push({
        ...settled(2, 0),
        changed: [{ scope: 'user' }],
        rearm: [{ scope: 'user' }],
      });
      await expect(
        importJob.enqueueStartupLocalMemoryImportBatch(),
      ).resolves.toEqual(settled(2, 0));
      expect(daemon.instruction.mock.calls[0]?.[0]).toBe(
        'core.memory.import.automatic',
      );
      expect(announced.mock.calls).toEqual([[{ scope: 'user' }]]);
      expect(rearmed.mock.calls).toEqual([[{ scope: 'user' }]]);

      // A project opening that staged nothing, into a project memory still
      // holding staged imports: re-armed, not announced.
      announced.mockClear();
      rearmed.mockClear();
      answers.push({
        ...settled(0, 0),
        changed: [],
        rearm: [{ scope: 'workspace', workspaceId: 'a' }],
      });
      await importJob.enqueueWorkspaceLocalMemoryImportBatch('a');
      expect(announced).not.toHaveBeenCalled();
      expect(rearmed.mock.calls).toEqual([
        [{ scope: 'workspace', workspaceId: 'a' }],
      ]);

      // Local memory off: nothing is re-armed.
      rearmed.mockClear();
      answers.push({
        ...settled(0, 0),
        disabled: true,
        changed: [],
        rearm: [{ scope: 'user' }],
      });
      await importJob.enqueueStartupLocalMemoryImportBatch();
      expect(rearmed).not.toHaveBeenCalled();

      // A confirmed import, settled by the adapter's own desktop host.
      const instructions = createCoreMemoryMaintenanceAdapter().instructions;
      const confirmed = (key: string, workspaceId?: string): Promise<unknown> =>
        Promise.resolve(
          instructions?.['core.memory.import.external']?.(
            {
              ...(workspaceId === undefined ? {} : { workspaceId }),
              expectedSourcesDigest: ON_DAEMON.digest,
              _meta: { idempotencyKey: key },
            },
            {
              requestId: key,
              metadata: { idempotencyKey: key },
              signal: new AbortController().signal,
              caller: WINDOW,
            } as never,
          ),
        );
      announced.mockClear();
      answers.push(settled(2, 0));
      await expect(confirmed('confirmed-staged')).resolves.toEqual(
        settled(2, 0),
      );
      expect(announced.mock.calls).toEqual([[{ scope: 'user' }]]);
      expect(rearmed.mock.calls).toEqual([[{ scope: 'user' }]]);

      // Only deferred: re-armed for the deferred import, not announced.
      announced.mockClear();
      rearmed.mockClear();
      answers.push(settled(0, 1));
      await confirmed('confirmed-deferred');
      expect(announced).not.toHaveBeenCalled();
      expect(rearmed.mock.calls).toEqual([[{ scope: 'user' }]]);

      // A confirmed project import that staged and deferred nothing, while
      // only that project's memory still holds staged imports: the daemon
      // is asked for that project, and only that project is re-armed (from
      // its pending staged files), with nothing announced.
      const memoryRoot = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'import-settle-')),
      );
      try {
        const userDir = path.join(memoryRoot, 'user');
        const projectDir = path.join(memoryRoot, 'workspace-a');
        fs.mkdirSync(userDir, { recursive: true });
        fs.mkdirSync(path.join(projectDir, 'imported'), { recursive: true });
        fs.writeFileSync(
          path.join(projectDir, 'imported', 'codex-memory.md'),
          '# Imported\n',
        );
        const scopes = await import('../../memory/local/scope-resolver');
        const scopeDirs = jest
          .spyOn(scopes, 'replicaAwareLocalMemoryScopeDir')
          .mockImplementation((scope) =>
            scope.scope === 'workspace' && scope.workspaceId === 'a'
              ? projectDir
              : userDir,
          );
        spies.push(scopeDirs);
        announced.mockClear();
        rearmed.mockClear();
        daemon.instruction.mockClear();
        answers.push(settled(0, 0));
        await expect(confirmed('confirmed-pending', 'a')).resolves.toEqual(
          settled(0, 0),
        );
        expect(daemon.instruction.mock.calls).toEqual([
          [
            'core.memory.import.external',
            {
              workspaceId: 'a',
              expectedSourcesDigest: ON_DAEMON.digest,
              _meta: { idempotencyKey: 'confirmed-pending' },
            },
          ],
        ]);
        expect(scopeDirs.mock.calls).toEqual(
          expect.arrayContaining([
            [{ scope: 'user' }],
            [{ scope: 'workspace', workspaceId: 'a' }],
          ]),
        );
        expect(announced).not.toHaveBeenCalled();
        expect(rearmed.mock.calls).toEqual([
          [{ scope: 'workspace', workspaceId: 'a' }],
        ]);
      } finally {
        fs.rmSync(memoryRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('core.catalog.mcpServer.* daemon route (CAN-3166 S11a)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockWarn = jest.fn<void, [string, unknown]>();
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const SHARED_MODULES = [
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/protocol/canopy-core',
    '../electron-daemon-connection',
    '../../lib/paths',
    '../../lib/main-process-logging',
    '../../lib/stored-secrets',
    '../../mcp/config-repository-format',
    '../../mcp/connection-status',
    '../../mcp/tool-discovery',
    '../../canopy-cloud/mcp-connections',
    '../../lib/preferences-store',
  ];
  const MOCKED = [
    ...SHARED_MODULES,
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-platform',
  ];
  const spies: jest.SpyInstance[] = [];
  let paths: typeof CatalogPathsModule;
  let logging: typeof CatalogLoggingModule;
  let CanopyClientError: typeof CatalogClientModule.CanopyClientError;
  let markUnreachable: typeof CatalogConnectionModule.markUnreachable;
  let StoredSecretError: typeof McpServerStoredSecretsModule.StoredSecretError;
  let McpConfigNotFoundError: typeof McpServerConfigFormatModule.McpConfigNotFoundError;
  let connectionStatus: typeof McpServerConnectionStatusModule;
  let toolDiscovery: typeof McpServerToolDiscoveryModule;
  let mcpConnections: typeof McpConnectionsModule;
  let preferencesStore: typeof CatalogPreferencesModule;
  let route: typeof McpServerDaemonRouteModule;

  beforeAll(async () => {
    // Reuse the loaded runtime graph: another isolated copy exceeds CI's
    // 4 GiB heap before this shared route golden can run its assertions.
    for (const name of SHARED_MODULES) {
      const loaded = jest.requireActual<object>(name);
      jest.doMock(name, () => loaded);
    }
    const platform = jest.requireActual<typeof CatalogPlatformModule>(
      '@canopy/core-platform',
    );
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
      return {
        ...platform,
        hostPlatformOperatingSystem: (): string =>
          mockPlatform ?? platform.hostPlatformOperatingSystem(),
      };
    });
    await jest.isolateModulesAsync(async () => {
      paths = await import('../../lib/paths');
      logging = await import('../../lib/main-process-logging');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({ StoredSecretError } = await import('../../lib/stored-secrets'));
      ({ McpConfigNotFoundError } =
        await import('../../mcp/config-repository-format'));
      connectionStatus = await import('../../mcp/connection-status');
      toolDiscovery = await import('../../mcp/tool-discovery');
      mcpConnections = await import('../../canopy-cloud/mcp-connections');
      preferencesStore = await import('../../lib/preferences-store');
      route = await import('../../lib/daemon-mcp-server-route');
    });
  });

  afterAll(() => {
    for (const name of MOCKED) {
      if (name === '@canopy/protocol/canopy-core') {
        jest.doMock(name, () => protocol);
      } else {
        jest.dontMock(name);
      }
    }
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    mockNoteFallback.mockReset();
    mockWarn.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockDataDir = '/data';
    spies.push(
      jest
        .spyOn(paths, 'getDataDir')
        .mockImplementation((): string => mockDataDir),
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
  });

  it('routes reads, writes and probes on Windows (CAN-9911), falls back on attached non-peer and post-send permission_denied on Windows, routes probes on macOS, and falls back on latched health', async () => {
    expect(route.DAEMON_MCP_SERVER_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.DAEMON_MCP_SERVER_WRITE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.DAEMON_MCP_SERVER_PROBE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    // Windows routes reads to the daemon.
    mockPlatform = 'win32';
    const mockQuery = jest.fn().mockResolvedValue({ statuses: [] });
    const mockManifest = { has: jest.fn(() => true) };
    mockGet.mockResolvedValueOnce({
      client: {
        query: mockQuery,
        manifest: mockManifest,
        signal: new AbortController().signal,
      },
    });
    const inProcess = jest.fn(() => Promise.resolve([]));
    await expect(
      route.listMcpServerStatusesInDaemon(inProcess),
    ).resolves.toEqual({ value: [], servedByDaemon: true });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();

    // CAN-9911: Windows main is the spawned daemon's proven peer (CAN-5771
    // D19), so save and delete route to the daemon with the catalog write grant
    // and never run in process. Since #13652 (CAN-5920 q-27) the daemon reads
    // the user's registry PATH, so health checks and connection tests route to
    // the daemon on Windows too (CAN-9911).
    const winServerId = '11111111-1111-4111-8111-111111111111';
    const winFile = {
      version: 1 as const,
      server: {
        definition: {
          id: winServerId,
          name: 'Win Server',
          description: '',
          type: 'command' as const,
          command: 'node',
          args: [],
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        configs: [],
      },
    };
    const winSaveParams = {
      definition: { ...winFile.server.definition },
      configs: [],
    };
    const winHealth = {
      serverId: winServerId,
      status: 'healthy' as const,
      message: 'ok',
      checkedAt: '2026-12-10T00:00:00.000Z',
    };
    const winTest = { serverId: winServerId, success: true, message: 'ok' };
    const peerInstruction = jest.fn((operation: string) => {
      switch (operation) {
        case 'core.catalog.mcpServer.save':
          return Promise.resolve(winFile);
        case 'core.catalog.mcpServer.delete':
          return Promise.resolve({});
        case 'core.catalog.mcpServer.health.check':
          return Promise.resolve(winHealth);
        case 'core.catalog.mcpServer.connection.test':
          return Promise.resolve(winTest);
        default:
          return Promise.reject(new Error(`unexpected ${operation}`));
      }
    });
    mockGet.mockReset();
    mockGet.mockResolvedValue({
      client: {
        instruction: peerInstruction,
        manifest: { has: jest.fn(() => true) },
        signal: new AbortController().signal,
      },
    });
    const saveFallback = jest.fn(() => Promise.resolve(winFile));
    const deleteFallback = jest.fn(() => Promise.resolve());
    const healthFallback = jest.fn(() => Promise.resolve(winHealth));
    const testFallback = jest.fn(() => Promise.resolve(winTest));
    await expect(
      route.saveMcpServerInDaemon(winSaveParams, saveFallback),
    ).resolves.toEqual({ value: winFile, servedByDaemon: true });
    await expect(
      route.deleteMcpServerInDaemon(winServerId, deleteFallback),
    ).resolves.toEqual({ value: undefined, servedByDaemon: true });
    await expect(
      route.checkMcpServerHealthInDaemon(
        winServerId,
        undefined,
        healthFallback,
      ),
    ).resolves.toEqual({ value: winHealth, servedByDaemon: true });
    await expect(
      route.testMcpServerConnectionInDaemon(
        winServerId,
        undefined,
        testFallback,
      ),
    ).resolves.toEqual({ value: winTest, servedByDaemon: true });
    expect(peerInstruction.mock.calls.map(([operation]) => operation)).toEqual([
      'core.catalog.mcpServer.save',
      'core.catalog.mcpServer.delete',
      'core.catalog.mcpServer.health.check',
      'core.catalog.mcpServer.connection.test',
    ]);
    expect(mockGet).toHaveBeenCalledTimes(4);
    for (const [caller] of mockGet.mock.calls) {
      expect(caller).toMatchObject({
        grants: ['core.catalog.read', 'core.catalog.write'],
      });
    }
    expect(saveFallback).not.toHaveBeenCalled();
    expect(deleteFallback).not.toHaveBeenCalled();
    expect(healthFallback).not.toHaveBeenCalled();
    expect(testFallback).not.toHaveBeenCalled();

    // On macOS, health checks and connection tests still route to the daemon.
    mockPlatform = 'darwin';
    peerInstruction.mockClear();
    mockGet.mockClear();
    healthFallback.mockClear();
    testFallback.mockClear();
    await expect(
      route.checkMcpServerHealthInDaemon(
        winServerId,
        undefined,
        healthFallback,
      ),
    ).resolves.toEqual({ value: winHealth, servedByDaemon: true });
    await expect(
      route.testMcpServerConnectionInDaemon(
        winServerId,
        undefined,
        testFallback,
      ),
    ).resolves.toEqual({ value: winTest, servedByDaemon: true });
    expect(peerInstruction.mock.calls.map(([operation]) => operation)).toEqual([
      'core.catalog.mcpServer.health.check',
      'core.catalog.mcpServer.connection.test',
    ]);
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(healthFallback).not.toHaveBeenCalled();
    expect(testFallback).not.toHaveBeenCalled();

    // An attached Windows desktop that is not the proven peer is not offered
    // the write operations, so save and delete stay in process before the send.
    mockPlatform = 'win32';
    const attachedInstruction = jest.fn();
    mockGet.mockReset();
    mockGet.mockResolvedValue({
      client: {
        instruction: attachedInstruction,
        manifest: { has: jest.fn(() => false) },
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.saveMcpServerInDaemon(winSaveParams, saveFallback),
    ).resolves.toMatchObject({ servedByDaemon: false });
    await expect(
      route.deleteMcpServerInDaemon(winServerId, deleteFallback),
    ).resolves.toEqual({ value: undefined, servedByDaemon: false });
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(attachedInstruction).not.toHaveBeenCalled();
    expect(saveFallback).toHaveBeenCalledTimes(1);
    expect(deleteFallback).toHaveBeenCalledTimes(1);

    // On Windows, if the daemon refuses permission after the request is sent
    // (for example if peer proof lapses after manifest caching), save and
    // delete each fall back in process exactly once.
    const permissionInstruction = jest.fn((operation: string) =>
      Promise.reject(
        new CanopyClientError({
          kind: 'permission_denied',
          message: `Catalog write grant required for ${operation}.`,
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockReset();
    mockGet.mockResolvedValue({
      client: {
        instruction: permissionInstruction,
        manifest: { has: jest.fn(() => true) },
        signal: new AbortController().signal,
      },
    });
    saveFallback.mockClear();
    deleteFallback.mockClear();
    mockWarn.mockClear();
    await expect(
      route.saveMcpServerInDaemon(winSaveParams, saveFallback),
    ).resolves.toEqual({ value: winFile, servedByDaemon: false });
    await expect(
      route.deleteMcpServerInDaemon(winServerId, deleteFallback),
    ).resolves.toEqual({ value: undefined, servedByDaemon: false });
    expect(
      permissionInstruction.mock.calls.map(([operation]) => operation),
    ).toEqual(['core.catalog.mcpServer.save', 'core.catalog.mcpServer.delete']);
    expect(saveFallback).toHaveBeenCalledTimes(1);
    expect(deleteFallback).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      'MCP server operation ran in process',
      {
        operation: 'core.catalog.mcpServer.save',
        code: 'daemon_declined',
        reason: 'permission_denied',
      },
    );
    expect(mockWarn).toHaveBeenCalledWith(
      'MCP server operation ran in process',
      {
        operation: 'core.catalog.mcpServer.delete',
        code: 'daemon_declined',
        reason: 'permission_denied',
      },
    );

    // Latched health still falls back without asking the daemon.
    mockGet.mockReset();
    mockPlatform = 'darwin';
    mockLatched = true;
    await expect(
      route.listMcpServerStatusesInDaemon(inProcess),
    ).resolves.toEqual({ value: [], servedByDaemon: false });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('on Windows the daemon answers probe failures without a main PATH re-check, and an unreachable or older daemon falls back once (CAN-9911)', async () => {
    mockPlatform = 'win32';
    const serverId = '33333333-3333-4333-8333-333333333333';
    const notFound = {
      serverId,
      status: 'unhealthy' as const,
      message: "Command 'npx' not found in PATH",
      checkedAt: '2026-12-14T00:00:00.000Z',
    };
    // Both sides spawn with shell:false, so a .cmd the daemon cannot start
    // fails with the same message main's failConnection uses.
    const failedStart = {
      serverId,
      success: false,
      message: 'Failed to start server',
      error: 'spawn npx EINVAL',
    };
    const instruction = jest.fn((operation: string) =>
      Promise.resolve(
        operation === 'core.catalog.mcpServer.health.check'
          ? notFound
          : failedStart,
      ),
    );
    mockGet.mockResolvedValue({
      client: {
        instruction,
        manifest: { has: jest.fn(() => true) },
        signal: new AbortController().signal,
      },
    });
    const healthFallback = jest.fn(() =>
      Promise.resolve({ ...notFound, status: 'healthy' as const }),
    );
    const testFallback = jest.fn(() =>
      Promise.resolve({ serverId, success: true, message: 'ok' }),
    );
    await expect(
      route.checkMcpServerHealthInDaemon(serverId, undefined, healthFallback),
    ).resolves.toEqual({ value: notFound, servedByDaemon: true });
    await expect(
      route.testMcpServerConnectionInDaemon(serverId, undefined, testFallback),
    ).resolves.toEqual({ value: failedStart, servedByDaemon: true });
    expect(healthFallback).not.toHaveBeenCalled();
    expect(testFallback).not.toHaveBeenCalled();
    expect(mockGet).toHaveBeenCalledTimes(2);
    for (const [caller] of mockGet.mock.calls) {
      expect(caller).toMatchObject({
        clientInstanceId: 'electron-main:mcp-servers',
        grants: ['core.catalog.read', 'core.catalog.write'],
      });
    }

    // Daemon down before the send: each probe runs in process exactly once.
    mockGet.mockReset();
    mockWarn.mockClear();
    mockFilesContext.mockRejectedValue(new Error('daemon is not running'));
    await expect(
      route.checkMcpServerHealthInDaemon(serverId, undefined, healthFallback),
    ).resolves.toMatchObject({ servedByDaemon: false });
    await expect(
      route.testMcpServerConnectionInDaemon(serverId, undefined, testFallback),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(mockGet).not.toHaveBeenCalled();
    expect(healthFallback).toHaveBeenCalledTimes(1);
    expect(testFallback).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      'MCP server operation ran in process',
      expect.objectContaining({
        operation: 'core.catalog.mcpServer.health.check',
        code: 'daemon_unreachable',
      }),
    );

    // An older daemon that does not advertise the probe is never sent it.
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    const olderInstruction = jest.fn();
    mockGet.mockResolvedValue({
      client: {
        instruction: olderInstruction,
        manifest: { has: jest.fn(() => false) },
        signal: new AbortController().signal,
      },
    });
    healthFallback.mockClear();
    testFallback.mockClear();
    await expect(
      route.checkMcpServerHealthInDaemon(serverId, undefined, healthFallback),
    ).resolves.toMatchObject({ servedByDaemon: false });
    await expect(
      route.testMcpServerConnectionInDaemon(serverId, undefined, testFallback),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(olderInstruction).not.toHaveBeenCalled();
    expect(healthFallback).toHaveBeenCalledTimes(1);
    expect(testFallback).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      'MCP server operation ran in process',
      {
        operation: 'core.catalog.mcpServer.connection.test',
        code: 'daemon_declined',
        reason: 'operation_not_advertised',
      },
    );
  });

  it('routes queries and instructions to the daemon and translates domain errors without falling back', async () => {
    const query = jest.fn();
    const instruction = jest.fn();
    const manifest = { has: jest.fn(() => true) };
    mockGet.mockResolvedValue({
      client: {
        query,
        instruction,
        manifest,
        signal: new AbortController().signal,
      },
    });
    query.mockResolvedValueOnce({ version: 1, servers: [], backfilled: false });
    const inProcess = jest.fn();
    await expect(route.loadMcpServerIndexInDaemon(inProcess)).resolves.toEqual({
      value: { index: { version: 1, servers: [] }, backfilled: false },
      servedByDaemon: true,
    });
    expect(inProcess).not.toHaveBeenCalled();

    // Coded notFound translates to McpConfigNotFoundError without falling back.
    query.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.catalog.mcpServer.notFound',
        message: 'MCP server was not found.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      route.loadMcpServerInDaemon(
        '11111111-1111-4111-8111-111111111111',
        inProcess,
      ),
    ).rejects.toBeInstanceOf(McpConfigNotFoundError);
    expect(inProcess).not.toHaveBeenCalled();

    // Destination-changed secret error translates to StoredSecretError without falling back.
    instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.mcpServer.storedSecretDestinationChanged',
        message: 'Re-enter saved secrets.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      route.saveMcpServerInDaemon(
        {
          definition: {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Srv',
            description: '',
            type: 'command',
            command: 'node',
            args: [],
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
          configs: [],
        },
        inProcess,
      ),
    ).rejects.toBeInstanceOf(StoredSecretError);
    expect(inProcess).not.toHaveBeenCalled();

    // Unreachable daemon falls back cleanly and notes fallback.
    mockFilesContext.mockRejectedValueOnce(
      markUnreachable(new Error('offline'), 'host_unavailable'),
    );
    const fallback = jest.fn(() =>
      Promise.resolve({ servers: [], warnings: [] }),
    );
    await expect(
      route.listDetectedMcpServersInDaemon(
        { collectionIds: [], pluginRefs: [] },
        fallback,
      ),
    ).resolves.toEqual({
      value: { servers: [], warnings: [] },
      servedByDaemon: false,
    });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'mcp_servers',
      'host_unavailable',
    );
  });

  it('rejects in-process save fallback for data exceeding daemon read schema limits', async () => {
    const inProcess = jest.fn(() =>
      Promise.resolve({
        version: 1 as const,
        server: {
          definition: {
            id: 'x',
            name: 'x',
            description: '',
            type: 'command' as const,
            createdAt: '',
            updatedAt: '',
          },
          configs: [],
        },
      }),
    );

    // description beyond LongTextSchema.maxLength (16 384) must be rejected
    // before in-process fallback: the daemon cannot serve such a record via get
    // or index (dispatcher result validation fails), and there is no fallback.
    await expect(
      route.saveMcpServerInDaemon(
        {
          definition: {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Srv',
            description: 'x'.repeat(16_385),
            type: 'command',
            command: 'node',
            args: [],
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
          configs: [],
        },
        inProcess,
      ),
    ).rejects.toThrow(/daemon cannot serve/);
    expect(inProcess).not.toHaveBeenCalled();

    // description at the limit (16 384) passes the read schema check and is
    // allowed through the in-process fallback path.
    mockFilesContext.mockRejectedValueOnce(
      markUnreachable(new Error('offline'), 'host_unavailable'),
    );
    await expect(
      route.saveMcpServerInDaemon(
        {
          definition: {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Srv2',
            description: 'x'.repeat(16_384),
            type: 'command',
            command: 'node',
            args: [],
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
          configs: [],
        },
        inProcess,
      ),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it('serializes daemon saves and preserves stable create IDs after connection loss', async () => {
    const instruction = jest.fn();
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        query: jest.fn(),
        instruction,
      },
    });

    const createPayload = {
      definition: {
        id: '',
        name: 'New Server',
        description: '',
        type: 'command' as const,
        command: 'node',
        args: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      configs: [],
    };

    // When a create's reply is lost and reconciliation finds it on disk, return
    // the persisted record without replaying inProcess, releasing serialization
    // before reconciliation runs.
    const events: string[] = [];
    let sentId = '';
    instruction.mockImplementationOnce(
      (_op: string, params: { definition: { id: string } }) => {
        sentId = params.definition.id;
        events.push('daemon:send');
        const disconnectError = new Error('socket closed');
        markUnreachable(disconnectError, 'connection_lost');
        return Promise.reject(disconnectError);
      },
    );
    const inProcess = jest.fn();
    const reconciled = await route.saveMcpServerInDaemon(
      createPayload,
      inProcess,
      {
        serializeDaemonCall: async (assignedId, fn) => {
          events.push(`lock:enter:${assignedId}`);
          try {
            return await fn();
          } finally {
            events.push(`lock:exit:${assignedId}`);
          }
        },
        reconcileAfterSendFailure: (assignedId) => {
          events.push(`reconcile:${assignedId}`);
          return Promise.resolve({
            version: 1 as const,
            server: {
              definition: { ...createPayload.definition, id: assignedId },
              configs: [],
            },
          });
        },
      },
    );
    expect(sentId).toMatch(/^[a-f0-9-]+$/);
    expect(reconciled).toEqual({
      value: {
        version: 1,
        server: {
          definition: { ...createPayload.definition, id: sentId },
          configs: [],
        },
      },
      servedByDaemon: true,
    });
    expect(inProcess).not.toHaveBeenCalled();
    expect(events).toEqual([
      `lock:enter:${sentId}`,
      'daemon:send',
      `lock:exit:${sentId}`,
      `reconcile:${sentId}`,
    ]);

    // When reconciliation finds nothing on disk after a post-send disconnect,
    // save and delete must NOT blindly replay inProcess (the daemon may still
    // be writing a stale index snapshot).
    instruction.mockImplementationOnce(() => {
      const disconnectError = new Error('socket closed');
      markUnreachable(disconnectError, 'connection_lost');
      return Promise.reject(disconnectError);
    });
    const unreconciledFallback = jest.fn();
    await expect(
      route.saveMcpServerInDaemon(createPayload, unreconciledFallback, {
        reconcileAfterSendFailure: () => Promise.resolve(undefined),
      }),
    ).rejects.toThrow(/Core daemon connection dropped before confirming/);
    expect(unreconciledFallback).not.toHaveBeenCalled();

    instruction.mockImplementationOnce(() => {
      const disconnectError = new Error('socket closed');
      markUnreachable(disconnectError, 'connection_lost');
      return Promise.reject(disconnectError);
    });
    const deleteFallback = jest.fn();
    await expect(
      route.deleteMcpServerInDaemon(
        '11111111-1111-4111-8111-111111111111',
        deleteFallback,
      ),
    ).rejects.toThrow(/Core daemon connection dropped before confirming/);
    expect(deleteFallback).not.toHaveBeenCalled();

    // Pre-send refusal (operation not advertised / daemon declined before
    // handler ran) still falls back cleanly with the pre-assigned UUID.
    let preSendFallbackId = '';
    mockFilesContext.mockRejectedValueOnce(
      markUnreachable(new Error('offline'), 'host_unavailable'),
    );
    const fallbackSave = jest.fn((assignedId?: string) => {
      preSendFallbackId = assignedId ?? '';
      return Promise.resolve({
        version: 1 as const,
        server: {
          definition: {
            ...createPayload.definition,
            id: preSendFallbackId,
          },
          configs: [],
        },
      });
    });
    const fellBack = await route.saveMcpServerInDaemon(
      createPayload,
      fallbackSave,
    );
    expect(preSendFallbackId).toMatch(/^[a-f0-9-]+$/);
    expect(fallbackSave).toHaveBeenCalledWith(preSendFallbackId);
    expect(fellBack.servedByDaemon).toBe(false);
    expect(fellBack.value.server.definition.id).toBe(preSendFallbackId);
  });

  it('excludes OAuth-invalidated health from hydration and keeps OAuth-credentialed probes in Electron', () => {
    const serverId = '88888888-8888-4888-8888-888888888888';
    connectionStatus.clearMcpServerHealthCache();

    // auth_required from the daemon is never hydrated into Electron's health cache.
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth({
        serverId,
        connectionStatus: 'auth_required',
        lastCheckedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBe(false);

    // After OAuth token invalidation, pre-invalidation daemon health is rejected.
    const beforeClear = new Date(Date.now() - 1_000).toISOString();
    connectionStatus.clearMcpServerAuthHealthCache([serverId]);
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth({
        serverId,
        connectionStatus: 'connected',
        lastCheckedAt: beforeClear,
      }),
    ).toBe(false);

    // A probe admitted before invalidation but completing after it must also be
    // rejected: its probeStartedAt predates the OAuth token change.
    connectionStatus.clearMcpServerAuthHealthCache([serverId]);
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth({
        serverId,
        connectionStatus: 'connected',
        lastCheckedAt: new Date(Date.now() + 500).toISOString(),
        probeStartedAt: new Date(Date.now() - 500).toISOString(),
      }),
    ).toBe(false);

    // A fresh post-invalidation non-auth_required check may hydrate.
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth({
        serverId,
        connectionStatus: 'connected',
        lastCheckedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBe(true);
    connectionStatus.clearMcpServerHealthCache();

    // Probe eligibility keeps account servers and ANY config holding a stored
    // OAuth credential (even under provider handler) on Electron so tools-cache
    // fingerprints match GET_TOOLS.
    expect(
      route.isMcpServerDaemonProbeEligible({
        type: 'http',
        handler: 'account',
        hasConfig: true,
        oauthRevision: 'missing',
      }),
    ).toBe(false);
    expect(
      route.isMcpServerDaemonProbeEligible({
        type: 'http',
        handler: 'provider',
        hasConfig: true,
        oauthRevision: 'rev-123',
      }),
    ).toBe(false);
    expect(
      route.isMcpServerDaemonProbeEligible({
        type: 'http',
        handler: 'canopy',
        hasConfig: true,
        oauthRevision: 'rev-123',
      }),
    ).toBe(false);
    expect(
      route.isMcpServerDaemonProbeEligible({
        type: 'http',
        handler: 'provider',
        hasConfig: true,
        oauthRevision: 'missing',
      }),
    ).toBe(true);
    expect(
      route.isMcpServerDaemonProbeEligible({
        type: 'command',
        handler: undefined,
        hasConfig: true,
        oauthRevision: 'missing',
      }),
    ).toBe(true);
  });

  it('reconciles Electron-owned probe health in local-only status responses when daemon status is unknown or stale', () => {
    const serverId = '99999999-9999-4999-8999-999999999999';
    const configId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    connectionStatus.clearMcpServerHealthCache();

    // Provider-managed HTTP server tested in Electron (e.g. retained OAuth
    // credential excludes daemon probing) while daemon reports unknown health.
    const checkedAtNew = new Date(Date.now() + 10_000).toISOString();
    const checkedAtOld = new Date(Date.now() - 10_000).toISOString();
    connectionStatus.recordMcpServerHealth({
      serverId,
      configId,
      status: 'healthy',
      message: 'Connected',
      checkedAt: checkedAtNew,
    });
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution({
        serverId,
        transport: 'http',
        handler: 'provider',
        handlerSource: 'server',
        connectionStatus: 'unknown',
        reachability: 'unknown',
        configs: [{ configId, authStatus: 'not_configured' }],
      }),
    ).toBe(true);

    // Daemon holding an older stale probe must neither overwrite Electron's
    // newer health nor bypass local reconciliation.
    const staleDaemonEntry = {
      serverId,
      transport: 'http' as const,
      handler: 'provider' as const,
      handlerSource: 'server' as const,
      connectionStatus: 'unreachable' as const,
      reachability: 'unreachable' as const,
      configs: [{ configId, authStatus: 'not_configured' as const }],
      lastCheckedAt: checkedAtOld,
    };
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth(staleDaemonEntry),
    ).toBe(false);
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution(
        staleDaemonEntry,
      ),
    ).toBe(true);

    // After OAuth invalidation clears Electron health, a pre-invalidation
    // daemon status must trigger local resolution rather than leaking stale
    // reachability.
    connectionStatus.clearMcpServerAuthHealthCache([serverId]);
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth(staleDaemonEntry),
    ).toBe(false);
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution(
        staleDaemonEntry,
      ),
    ).toBe(true);

    // Matching post-invalidation hydrated daemon status keeps the direct
    // daemon fast path without re-reading disk locally.
    const freshDaemonEntry = {
      serverId,
      transport: 'http' as const,
      handler: 'provider' as const,
      handlerSource: 'server' as const,
      connectionStatus: 'connected' as const,
      reachability: 'reachable' as const,
      configs: [{ configId, authStatus: 'not_configured' as const }],
      lastCheckedAt: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(
      connectionStatus.shouldHydrateDaemonMcpServerHealth(freshDaemonEntry),
    ).toBe(true);
    connectionStatus.recordMcpServerHealth({
      serverId,
      status: 'healthy',
      message: 'Server is responding',
      checkedAt: freshDaemonEntry.lastCheckedAt,
    });
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution(
        freshDaemonEntry,
      ),
    ).toBe(false);
    connectionStatus.clearMcpServerHealthCache();
  });

  it('forwards probeStartedAt through status.list and fences both hydration and local-only fast path on admission time', async () => {
    const serverId = '77777777-7777-4777-8777-777777777777';
    const configId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    connectionStatus.clearMcpServerHealthCache();

    const probeStartedAt = new Date(Date.now() - 1_000).toISOString();
    connectionStatus.clearMcpServerAuthHealthCache([serverId]);
    const lastCheckedAt = new Date(Date.now() + 1_000).toISOString();

    const query = jest.fn().mockResolvedValueOnce({
      statuses: [
        {
          serverId,
          transport: 'http',
          handler: 'provider',
          handlerSource: 'server',
          connectionStatus: 'connected',
          reachability: 'reachable',
          configs: [{ configId, authStatus: 'not_configured' }],
          lastCheckedAt,
          probeStartedAt,
        },
      ],
    });
    mockGet.mockResolvedValueOnce({
      client: {
        query,
        instruction: jest.fn(),
        manifest: { has: jest.fn(() => true) },
        signal: new AbortController().signal,
      },
    });
    const inProcess = jest.fn(() => Promise.resolve([]));
    const { value: projectedStatuses, servedByDaemon } =
      await route.listMcpServerStatusesInDaemon(inProcess);
    expect(servedByDaemon).toBe(true);
    expect(inProcess).not.toHaveBeenCalled();
    expect(projectedStatuses).toHaveLength(1);
    const projected = projectedStatuses[0];
    expect(projected).toBeDefined();
    if (!projected) return;
    expect(projected.probeStartedAt).toBe(probeStartedAt);

    // An in-flight probe admitted before OAuth invalidation that finishes
    // afterward must neither hydrate nor take the local-only direct return.
    expect(connectionStatus.shouldHydrateDaemonMcpServerHealth(projected)).toBe(
      false,
    );
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution(projected),
    ).toBe(true);

    // Even when Electron holds a newer local health entry with matching
    // reachability, the pre-invalidation daemon probe must still trigger local
    // resolution rather than returning stale completion metadata.
    connectionStatus.recordMcpServerHealth({
      serverId,
      status: 'healthy',
      message: 'Connected',
      checkedAt: new Date(Date.now() + 500).toISOString(),
    });
    expect(
      connectionStatus.daemonMcpServerStatusNeedsLocalResolution(projected),
    ).toBe(true);

    connectionStatus.clearMcpServerHealthCache();
  });

  it('dispatches all nine S11a MCP server IPC channels to their daemon operations', async () => {
    const { MCP_SERVER_CHANNELS } =
      await import('@canopy/desktop-shared/constants/mcp-server-channels');
    const serverId = '11111111-1111-4111-8111-111111111111';
    const configId = '22222222-2222-4222-8222-222222222222';
    const query = jest.fn();
    const instruction = jest.fn();
    mockGet.mockResolvedValue({
      client: {
        query,
        instruction,
        manifest: { has: jest.fn(() => true) },
        signal: new AbortController().signal,
      },
    });
    const inProcess = jest.fn();
    const sampleFile = {
      version: 1 as const,
      server: {
        definition: {
          id: serverId,
          name: 'Srv',
          description: '',
          type: 'command' as const,
          command: 'node',
          args: [],
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        configs: [],
      },
    };

    const cases: Array<{
      channel: string;
      operation: string;
      kind: 'query' | 'instruction';
      run: () => Promise<{ readonly servedByDaemon: boolean }>;
    }> = [
      {
        channel: MCP_SERVER_CHANNELS.LIST_STATUS,
        operation: 'core.catalog.mcpServer.status.list',
        kind: 'query',
        run: () => {
          query.mockResolvedValueOnce({ statuses: [] });
          return route.listMcpServerStatusesInDaemon(inProcess);
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.LOAD_INDEX,
        operation: 'core.catalog.mcpServer.index.list',
        kind: 'query',
        run: () => {
          query.mockResolvedValueOnce({
            version: 1,
            servers: [],
            backfilled: false,
          });
          return route.loadMcpServerIndexInDaemon(inProcess);
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.LOAD_SERVER,
        operation: 'core.catalog.mcpServer.get',
        kind: 'query',
        run: () => {
          query.mockResolvedValueOnce(sampleFile);
          return route.loadMcpServerInDaemon(serverId, inProcess);
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.SAVE_SERVER,
        operation: 'core.catalog.mcpServer.save',
        kind: 'instruction',
        run: () => {
          instruction.mockResolvedValueOnce(sampleFile);
          return route.saveMcpServerInDaemon(
            {
              definition: sampleFile.server.definition,
              configs: sampleFile.server.configs,
            },
            inProcess,
          );
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.DELETE_SERVER,
        operation: 'core.catalog.mcpServer.delete',
        kind: 'instruction',
        run: () => {
          instruction.mockResolvedValueOnce({});
          return route.deleteMcpServerInDaemon(serverId, inProcess);
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.CHECK_HEALTH,
        operation: 'core.catalog.mcpServer.health.check',
        kind: 'instruction',
        run: () => {
          instruction.mockResolvedValueOnce({
            serverId,
            configId,
            status: 'healthy',
            message: 'ok',
            checkedAt: '2026-12-10T00:00:00.000Z',
          });
          return route.checkMcpServerHealthInDaemon(
            serverId,
            configId,
            inProcess,
          );
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.TEST_CONNECTION,
        operation: 'core.catalog.mcpServer.connection.test',
        kind: 'instruction',
        run: () => {
          instruction.mockResolvedValueOnce({
            serverId,
            configId,
            success: true,
            message: 'ok',
          });
          return route.testMcpServerConnectionInDaemon(
            serverId,
            configId,
            inProcess,
          );
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.GET_TOOLS,
        operation: 'core.catalog.mcpServer.tools.get',
        kind: 'query',
        run: () => {
          query.mockResolvedValueOnce({ entry: null });
          return route.getMcpServerToolsInDaemon(
            serverId,
            configId,
            'missing',
            inProcess,
          );
        },
      },
      {
        channel: MCP_SERVER_CHANNELS.LIST_DETECTED,
        operation: 'core.catalog.mcpServer.detected.list',
        kind: 'query',
        run: () => {
          query.mockResolvedValueOnce({ servers: [], warnings: [] });
          return route.listDetectedMcpServersInDaemon(
            { collectionIds: [], pluginRefs: [] },
            inProcess,
          );
        },
      },
    ];

    for (const testCase of cases) {
      expect(testCase.channel).toMatch(/^mcp-servers:/);
      const outcome = await testCase.run();
      expect(outcome.servedByDaemon).toBe(true);
      const spy = testCase.kind === 'query' ? query : instruction;
      expect(spy).toHaveBeenLastCalledWith(
        testCase.operation,
        expect.anything(),
      );
    }
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('hits Electron GET_TOOLS cache for a daemon-tested command server when global MCP auth default is account', async () => {
    const fsPromises = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { McpServerDiskRepository, McpServerProbeService } =
      await import('@canopy/core-runtime/node/catalog/mcp-servers');

    const tempDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'canopy-s11a-account-fp-'),
    );
    mockDataDir = tempDir;
    const toolsCachePathSpy = jest
      .spyOn(paths, 'getMcpServerToolsCacheFilePath')
      .mockReturnValue(path.join(tempDir, 'mcp-servers', 'tools-cache.json'));
    const indexPathSpy = jest
      .spyOn(paths, 'getMcpServersIndexFilePath')
      .mockReturnValue(path.join(tempDir, 'mcp-servers', 'index.json'));
    const readPrefsSpy = jest
      .spyOn(preferencesStore, 'readPreferencesFile')
      .mockResolvedValue({
        mcpHttpAuthDefaultHandler: 'account',
      } as Awaited<ReturnType<typeof preferencesStore.readPreferencesFile>>);

    try {
      await fsPromises.writeFile(
        path.join(tempDir, 'preferences.json'),
        JSON.stringify({
          version: 1,
          generation: 1,
          preferences: { mcpHttpAuthDefaultHandler: 'account' },
        }),
      );

      const scriptPath = path.join(tempDir, 'cmd-mcp-account-default.mjs');
      await fsPromises.writeFile(
        scriptPath,
        [
          "import { createInterface } from 'node:readline';",
          'const rl = createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cmd", version: "1.0.0" } } }) + "\\n");',
          '  } else if (msg.method === "tools/list") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "electron_cache_hit_tool" }] } }) + "\\n");',
          '  }',
          '});',
        ].join('\n'),
      );

      const serverId = '11111111-2222-4333-8444-555555555555';
      const configId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
      const now = '2026-12-10T00:00:00.000Z';
      const definition = {
        id: serverId,
        name: 'Command Account Default',
        description: '',
        type: 'command' as const,
        command: 'node',
        args: [scriptPath],
        createdAt: now,
        updatedAt: now,
      };
      const config = {
        id: configId,
        name: 'Default',
        description: '',
        enabled: true,
        envVars: {},
        extraArgs: [],
        extraHeaders: {},
        createdAt: now,
        updatedAt: now,
      };

      const repo = new McpServerDiskRepository(tempDir);
      await repo.saveServer({ definition, configs: [config] });
      const probe = new McpServerProbeService(repo);

      const testResult = await probe.testConnection(serverId, configId);
      expect(testResult.success).toBe(true);
      expect(testResult.tools).toEqual(['electron_cache_hit_tool']);

      const electronFingerprint = await toolDiscovery.mcpToolsSourceFingerprint(
        definition,
        config,
        'missing',
      );
      const cached = await toolDiscovery.getMcpToolsCacheEntry(
        serverId,
        configId,
        electronFingerprint,
      );
      expect(cached).not.toBeNull();
      expect(cached?.tools).toEqual(['electron_cache_hit_tool']);

      // Account-handler HTTP server with a live account connection must get
      // the exact same tools-cache fingerprint from both Electron and daemon.
      const { createCloudAccountMcpConnectionReader } =
        await import('@canopy/core-runtime/node/cloud-account/daemon');
      const liveConnection = {
        id: 'conn-gh-live',
        serverKey: 'github',
        configId: 'default',
        displayName: 'GitHub',
        status: 'CONNECTED' as const,
        routeId: 'route-gh-live',
        enabledTools: ['list_issues', 'search_code'],
        kind: 'CURATED' as const,
        enabled: true,
        isDefault: true,
      };
      const findConnSpy = jest
        .spyOn(mcpConnections, 'findAccountMcpConnection')
        .mockResolvedValue(liveConnection);
      try {
        const accountServerId = '22222222-3333-4444-8555-666666666666';
        const accountDef = {
          id: accountServerId,
          name: 'GitHub Curated',
          description: '',
          type: 'http' as const,
          url: 'https://api.githubcopilot.com/mcp/',
          httpAuthHandler: 'account' as const,
          curated: { key: 'github' },
          createdAt: now,
          updatedAt: now,
        };
        const accountConfig = {
          id: '77777777-8888-4999-8aaa-bbbbbbbbbbbb',
          name: 'Default',
          description: '',
          enabled: true,
          envVars: {},
          extraArgs: [],
          extraHeaders: {},
          createdAt: now,
          updatedAt: now,
        };
        await repo.saveServer({
          definition: accountDef,
          configs: [accountConfig],
        });

        const daemonConnReader = createCloudAccountMcpConnectionReader({
          enabled: true,
          authority: {
            read: () =>
              Promise.resolve({
                kind: 'ok' as const,
                credentialGeneration: 1,
                sessionExpired: false,
                record: {
                  entry: { capabilities: ['mcp-connections-v1'] },
                  apiKey: 'csk-synthetic-parity',
                  authMode: 'oauth' as const,
                  credentialSource: 'oauth_desktop' as const,
                  serverApiKeyId: null,
                  accountId: 'acct-parity',
                  organizationAccessLossState: null,
                  personalOrganizationId: null,
                  organizationIds: [],
                  enforcedSettings: [],
                  modelPolicyEnforcementUnavailable: false,
                  modelGatewayEnforcementUnavailable: false,
                  orgBillingStates: [],
                  createdAt: now,
                  updatedAt: now,
                },
              }),
          },
          request: () =>
            Promise.resolve({
              status: 200,
              body: { connections: [liveConnection] },
            }),
        });
        const daemonProbeWithAccount = new McpServerProbeService(repo, {
          findAccountConnection: daemonConnReader.find,
        });

        const electronAccountFingerprint =
          await toolDiscovery.mcpToolsSourceFingerprint(
            accountDef,
            accountConfig,
            'missing',
          );
        await toolDiscovery.writeMcpToolsCacheEntry(
          accountServerId,
          accountConfig.id,
          {
            tools: ['list_issues', 'search_code'],
            discoveredAt: now,
            sourceFingerprint: electronAccountFingerprint,
          },
        );

        const daemonHit = await daemonProbeWithAccount.getTools(
          accountServerId,
          accountConfig.id,
          'missing',
        );
        expect(daemonHit).not.toBeNull();
        expect(daemonHit?.tools).toEqual(['list_issues', 'search_code']);
        expect(daemonHit?.sourceFingerprint).toBe(electronAccountFingerprint);
      } finally {
        findConnSpy.mockRestore();
      }
    } finally {
      toolsCachePathSpy.mockRestore();
      indexPathSpy.mockRestore();
      readPrefsSpy.mockRestore();
      await fsPromises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

import type * as PrLifecycleRouteModule from '../../lib/daemon-pull-request-lifecycle-route';
import type * as PrLifecycleRouteAdapterModule from '../core-pull-request-route-adapter';
import type * as PrLifecycleClientModule from '@canopy/core-client';
import type * as PrLifecycleRuntimeModule from '@canopy/core-runtime';
import type * as PrLifecycleProtocolModule from '@canopy/protocol/canopy-core';
import type * as PrLifecycleSharedTypesModule from '@canopy/desktop-shared/types';

/**
 * CAN-9912: on every selected platform a window's close and reopen go to the
 * daemon on main's own write session (backing github:close-pr and
 * github:reopen-pr). The route answers "not sent" only when nothing was sent:
 * an unselected platform, a latched or unreachable daemon, a daemon that
 * doesn't offer the write, and the in-process refusals (noCredential,
 * lease.notFound, and notSent for a daemon-side cancel before the PATCH, which
 * reruns the write in process under the caller's context). Once a write is sent,
 * every other failure is the answer and no direct writer runs. Main drops its
 * own cached read of the pull request after any sent write. Metadata writes
 * use the same proven-peer session on all three platforms, preserve the key,
 * and never fall back after dispatch.
 */
describe('pull request lifecycle writes on the daemon route (CAN-9912)', () => {
  let lRoute: typeof PrLifecycleRouteModule;
  let lRouteAdapter: typeof PrLifecycleRouteAdapterModule;
  let CanopyClientError: typeof PrLifecycleClientModule.CanopyClientError;
  let CanopyOperationError: typeof PrLifecycleRuntimeModule.CanopyOperationError;
  let IPC_CHANNELS: typeof PrLifecycleSharedTypesModule.IPC_CHANNELS;

  const LIFECYCLE_PR_ID = 'pr-id:golden-lifecycle';

  function lifecyclePullRequest(): object {
    return {
      pullRequestId: LIFECYCLE_PR_ID,
      integrationId: 'github',
      state: 'closed',
      revision: 4,
    };
  }

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      lRoute = await import('../../lib/daemon-pull-request-lifecycle-route');
      lRouteAdapter = await import('../core-pull-request-route-adapter');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      ({ IPC_CHANNELS } = await import('@canopy/desktop-shared/types'));
    });
  });

  let lUnregister: (() => void) | undefined;
  afterEach(() => {
    lUnregister?.();
    lUnregister = undefined;
  });

  const lRefusal = (
    kind: string,
    code: string | undefined,
    retry: unknown = { kind: 'never' },
  ): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        kind,
        ...(code === undefined ? {} : { code }),
        message: 'golden lifecycle refusal',
        retry,
      } as ConstructorParameters<typeof CanopyClientError>[0]),
    );

  type LInstructionMock = jest.Mock<
    Promise<unknown>,
    [string, unknown, unknown]
  >;

  interface LifecycleDaemon {
    readonly instruction: LInstructionMock;
    readonly onFallback: jest.Mock;
    readonly dropCached: jest.Mock;
    readonly closed: AbortController;
  }

  function lDaemon(
    options: {
      write?: (closed: AbortController) => Promise<unknown>;
      offered?: readonly string[];
      platform?: 'darwin' | 'linux' | 'win32';
      reachable?: boolean;
      session?: () => Promise<unknown>;
    } = {},
  ): LifecycleDaemon {
    const closed = new AbortController();
    const instruction: LInstructionMock = jest.fn<
      Promise<unknown>,
      [string, unknown, unknown]
    >(() =>
      (
        options.write ??
        ((): Promise<unknown> => Promise.resolve(lifecyclePullRequest()))
      )(closed),
    );
    const offered = new Set(
      options.offered ?? [
        'core.pullRequest.close',
        'core.pullRequest.reopen',
        'core.pullRequest.labels.replace',
        'core.pullRequest.reviewers.request',
      ],
    );
    const client = {
      instruction,
      signal: closed.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && offered.has(name),
      },
    };
    const mockSession = jest.fn(
      options.session ?? ((): Promise<unknown> => Promise.resolve(client)),
    );
    const onFallback = jest.fn();
    const dropCached = jest.fn();
    lUnregister = lRoute.registerDaemonPullRequestLifecycleWriteRoute(
      lRoute.createDaemonPullRequestLifecycleWriteRoute({
        platform: options.platform ?? 'darwin',
        reachable:
          options.reachable === false ? (): boolean => false : undefined,
        session:
          (): Promise<PrLifecycleRouteModule.DaemonPullRequestWriteClient> =>
            mockSession() as Promise<PrLifecycleRouteModule.DaemonPullRequestWriteClient>,
        unreachableReason: (error): 'connection_lost' | null =>
          error instanceof Error && error.message === 'golden unreachable'
            ? 'connection_lost'
            : null,
        onFallback,
        dropCached,
      }),
    );
    return { instruction, onFallback, dropCached, closed };
  }

  function lRun(
    op: 'close' | 'reopen',
    inProcess: () => Promise<unknown> = (): Promise<object> =>
      Promise.resolve({ fallback: true }),
  ): Promise<unknown> {
    const operation =
      op === 'close' ? 'core.pullRequest.close' : 'core.pullRequest.reopen';
    return lRoute.writePullRequestLifecycleOnDaemon(
      operation,
      LIFECYCLE_PR_ID,
      (client) =>
        client.instruction(
          operation,
          { pullRequestId: LIFECYCLE_PR_ID, expectedRevision: 1 },
          {},
        ),
      inProcess,
    );
  }

  it('L1 routes close and reopen to the daemon on macOS, Linux and Windows, drops the cache', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const d = lDaemon({ platform });
      await expect(lRun('close')).resolves.toEqual(lifecyclePullRequest());
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(d.instruction.mock.calls[0]?.[0]).toBe('core.pullRequest.close');
      expect(d.dropCached).toHaveBeenCalledWith(LIFECYCLE_PR_ID);
      lUnregister?.();

      const d2 = lDaemon({ platform });
      await expect(lRun('reopen')).resolves.toEqual(lifecyclePullRequest());
      expect(d2.instruction.mock.calls[0]?.[0]).toBe('core.pullRequest.reopen');
      lUnregister?.();
    }
  });

  it('L2 falls back in process when no route is registered', async () => {
    // active is null here: no lDaemon() called, afterEach cleared any prior route
    const inProcess = jest.fn(
      (): Promise<object> => Promise.resolve({ fallback: true }),
    );
    await expect(lRun('close', inProcess)).resolves.toEqual({ fallback: true });
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it('L3 falls back in process when nothing was sent: Windows attached but not spawned, latched, unreachable, not offered', async () => {
    const cases: ReadonlyArray<[string, Parameters<typeof lDaemon>[0]]> = [
      ['Windows attached', { platform: 'win32', offered: [] }],
      ['latched', { reachable: false }],
      [
        'unreachable',
        {
          session: (): Promise<never> =>
            Promise.reject(new Error('golden unreachable')),
        },
      ],
      ['not offered', { offered: [] }],
    ];
    for (const [, options] of cases) {
      const d = lDaemon(options);
      const inProcess = jest.fn(
        (): Promise<object> => Promise.resolve({ fallback: true }),
      );
      await expect(lRun('close', inProcess)).resolves.toEqual({
        fallback: true,
      });
      expect(d.instruction).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(1);
      lUnregister?.();
    }
  });

  it('Lw on win32 a desktop attached to a daemon it did not spawn runs close and reopen in process, before anything is sent (CAN-9905)', async () => {
    // Windows main is the proven peer only of the daemon it spawned
    // (CAN-5771 D19). An attached desktop gets no lifecycle-write grant, so
    // the daemon advertises neither write and the route never sends.
    const d = lDaemon({ platform: 'win32', offered: [] });
    for (const op of ['close', 'reopen'] as const) {
      const inProcess = jest.fn(
        (): Promise<object> => Promise.resolve({ win32: true }),
      );
      await expect(lRun(op, inProcess)).resolves.toEqual({ win32: true });
      expect(inProcess).toHaveBeenCalledTimes(1);
    }
    expect(d.instruction).not.toHaveBeenCalled();
    expect(d.dropCached).not.toHaveBeenCalled();
  });

  it('L3 noCredential and lease.notFound fall back in process, cache stays warm', async () => {
    for (const code of [
      'core.pullRequest.noCredential',
      'core.client.lease.notFound',
    ]) {
      const d = lDaemon({
        write: (): Promise<never> => lRefusal('failed_precondition', code),
      });
      const inProcess = jest.fn(
        (): Promise<object> => Promise.resolve({ fallback: true }),
      );
      await expect(lRun('close', inProcess)).resolves.toEqual({
        fallback: true,
      });
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(d.dropCached).not.toHaveBeenCalled();
      lUnregister?.();
    }
  });

  it('L3b noCredential and lease.notFound fall back in process even when the session signal is simultaneously aborted', async () => {
    for (const code of [
      'core.pullRequest.noCredential',
      'core.client.lease.notFound',
    ]) {
      const d = lDaemon({
        write: (closed): Promise<never> => {
          closed.abort();
          return lRefusal('failed_precondition', code);
        },
      });
      const inProcess = jest.fn(
        (): Promise<object> => Promise.resolve({ fallback: true }),
      );
      await expect(lRun('close', inProcess)).resolves.toEqual({
        fallback: true,
      });
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(d.dropCached).not.toHaveBeenCalled();
      lUnregister?.();
    }
  });

  it('L3c notSent falls back in process even when the session signal is aborted (daemon confirmed nothing was sent)', async () => {
    const d = lDaemon({
      write: (closed): Promise<never> => {
        closed.abort();
        return lRefusal('cancelled', 'core.pullRequest.notSent', {
          kind: 'never',
        });
      },
    });
    const inProcess = jest.fn(
      (): Promise<object> => Promise.resolve({ fallback: true }),
    );
    await expect(lRun('close', inProcess)).resolves.toEqual({ fallback: true });
    expect(d.instruction).toHaveBeenCalledTimes(1);
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(d.dropCached).not.toHaveBeenCalled();
  });

  it('L4 a timeout, an unknown outcome, or a dropped session after the send is the answer', async () => {
    const failures: ReadonlyArray<
      [
        (closed: AbortController) => Promise<never>,
        (answer: Promise<unknown>) => Promise<void>,
      ]
    > = [
      [
        (): Promise<never> => lRefusal('deadline_exceeded', undefined),
        (answer): Promise<void> =>
          expect(answer).rejects.toThrow(/may have completed/),
      ],
      [
        (): Promise<never> =>
          lRefusal('unavailable', 'core.pullRequest.projectionUnavailable', {
            kind: 'same_idempotency_key',
          }),
        (answer): Promise<void> =>
          expect(answer).rejects.toThrow(/may have completed/),
      ],
      [
        (closed): Promise<never> => {
          closed.abort();
          return Promise.reject(new Error('golden session closed'));
        },
        (answer): Promise<void> =>
          expect(answer).rejects.toThrow(/may have completed/),
      ],
    ];
    for (const [write, expectAnswer] of failures) {
      const d = lDaemon({ write });
      await expectAnswer(lRun('close'));
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(d.dropCached).toHaveBeenCalledWith(LIFECYCLE_PR_ID);
      lUnregister?.();
    }
  });

  it('L4b a pre-write GET failure (non-keyed same_request) surfaces as a typed error, not writeMayHaveCompleted', async () => {
    for (const kind of ['deadline_exceeded', 'unavailable'] as const) {
      const d = lDaemon({
        write: (): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind,
              message: 'golden pre-write GET failure',
              retry: { kind: 'same_request' },
            }),
          ),
      });
      await expect(lRun('close')).rejects.toMatchObject({
        payload: { kind, retry: { kind: 'same_request' } },
      });
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(d.dropCached).toHaveBeenCalledWith(LIFECYCLE_PR_ID);
      lUnregister?.();
    }
  });

  it('L4c a revisionConflict racing a signal abort surfaces as a typed error, not writeMayHaveCompleted', async () => {
    // failure('conflict', …, 'pull-request') → retry: after_refresh, not same_request.
    // Even with a concurrent session-signal abort the deterministic pre-write
    // answer must win over the signal-aborted heuristic.
    lDaemon({
      write: (closed): Promise<never> => {
        closed.abort();
        return Promise.reject(
          new CanopyOperationError({
            kind: 'conflict',
            code: 'core.pullRequest.close.revisionConflict',
            message: 'The pull request changed since the expected revision.',
            retry: { kind: 'after_refresh', resource: 'pull-request' },
          }),
        );
      },
    });
    await expect(lRun('close')).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: 'core.pullRequest.close.revisionConflict',
        retry: { kind: 'after_refresh', resource: 'pull-request' },
      },
    });
  });

  it('L4 a typed refusal is the answer; the daemon can answer after any sent write', async () => {
    lDaemon({
      write: (): Promise<never> =>
        lRefusal('failed_precondition', 'core.pullRequest.notAuthenticated'),
    });
    await expect(lRun('close')).rejects.toMatchObject({
      payload: { code: 'core.pullRequest.notAuthenticated' },
    });
    await expect(lRun('close')).rejects.toBeInstanceOf(CanopyOperationError);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'L5 routes window lifecycle and metadata writes on %s and keeps non-window writes in process',
    async (platform) => {
      expect(IPC_CHANNELS.githubClosePr).toBe('github:close-pr');
      expect(IPC_CHANNELS.githubReopenPr).toBe('github:reopen-pr');
      expect(IPC_CHANNELS.githubReplacePrLabels).toBe(
        'github:replace-pr-labels',
      );
      expect(IPC_CHANNELS.githubRequestPrReviewers).toBe(
        'github:request-pr-reviewers',
      );

      const localResult = (
        state: 'open' | 'closed' | 'merged',
      ): PrLifecycleProtocolModule.CorePullRequest => ({
        pullRequestId: LIFECYCLE_PR_ID,
        integrationId: 'github',
        repositoryId: 'owner/repo',
        number: 42,
        title: 'Local PR',
        body: '',
        url: 'https://github.com/owner/repo/pull/42',
        state,
        draft: false,
        headBranch: 'feat/test',
        headSha: '0000000000000000000000000000000000000001',
        baseBranch: 'develop',
        baseSha: null,
        mergeable: 'unknown',
        reviewDecision: 'none',
        checks: [],
        reviewThreadCount: 0,
        unresolvedReviewThreadCount: 0,
        commentCount: 0,
        revision: 1,
        updatedAt: '2026-12-10T00:00:00.000Z',
      });

      const localClose = jest.fn(() => Promise.resolve(localResult('closed')));
      const localReopen = jest.fn(() => Promise.resolve(localResult('open')));
      const localLabelsReplace = jest.fn(() =>
        Promise.resolve(localResult('open')),
      );
      const localReviewersRequest = jest.fn(() =>
        Promise.resolve(localResult('open')),
      );
      const localCreate = jest.fn(() => Promise.resolve(localResult('open')));
      const localUpdate = jest.fn(() => Promise.resolve(localResult('open')));
      const localMerge = jest.fn(() => Promise.resolve(localResult('merged')));

      const routed = lRouteAdapter.routePullRequestLifecycleWritesToDaemon({
        instructions: {
          'core.pullRequest.create': localCreate,
          'core.pullRequest.update': localUpdate,
          'core.pullRequest.merge': localMerge,
          'core.pullRequest.close': localClose,
          'core.pullRequest.reopen': localReopen,
          'core.pullRequest.labels.replace': localLabelsReplace,
          'core.pullRequest.reviewers.request': localReviewersRequest,
        },
      });

      const windowContext: PrLifecycleRuntimeModule.CanopyHandlerContext = {
        requestId: 'req-window',
        caller: {
          interfaceKind: 'desktop',
          authorityId: 'local-desktop',
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          grants: [],
        },
        metadata: { idempotencyKey: 'key-window' },
        signal: new AbortController().signal,
      };
      const relayContext: PrLifecycleRuntimeModule.CanopyHandlerContext = {
        requestId: 'req-relay',
        caller: {
          interfaceKind: 'desktop',
          authorityId: 'local-desktop',
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'renderer-relay:main',
          grants: [],
        },
        metadata: { idempotencyKey: 'key-relay' },
        signal: new AbortController().signal,
      };

      const d = lDaemon({ platform });

      await expect(
        routed.instructions['core.pullRequest.close'](
          { pullRequestId: LIFECYCLE_PR_ID, expectedRevision: 1 },
          windowContext,
        ),
      ).resolves.toEqual(lifecyclePullRequest());
      await expect(
        routed.instructions['core.pullRequest.reopen'](
          { pullRequestId: LIFECYCLE_PR_ID, expectedRevision: 1 },
          windowContext,
        ),
      ).resolves.toEqual(lifecyclePullRequest());
      expect(d.instruction).toHaveBeenCalledTimes(2);
      expect(localClose).not.toHaveBeenCalled();
      expect(localReopen).not.toHaveBeenCalled();

      // Non-window callers never hit the daemon route.
      await routed.instructions['core.pullRequest.close'](
        { pullRequestId: LIFECYCLE_PR_ID, expectedRevision: 1 },
        relayContext,
      );
      await routed.instructions['core.pullRequest.reopen'](
        { pullRequestId: LIFECYCLE_PR_ID, expectedRevision: 1 },
        relayContext,
      );
      expect(localClose).toHaveBeenCalledTimes(1);
      expect(localReopen).toHaveBeenCalledTimes(1);
      expect(d.instruction).toHaveBeenCalledTimes(2);

      // Metadata writes use the same proven-peer session for window callers.
      await routed.instructions['core.pullRequest.labels.replace'](
        { pullRequestId: LIFECYCLE_PR_ID, labels: ['bug'] },
        windowContext,
      );
      await routed.instructions['core.pullRequest.reviewers.request'](
        { pullRequestId: LIFECYCLE_PR_ID, reviewers: ['octocat'] },
        windowContext,
      );
      expect(localLabelsReplace).not.toHaveBeenCalled();
      expect(localReviewersRequest).not.toHaveBeenCalled();
      expect(d.instruction).toHaveBeenCalledTimes(4);
      expect(d.instruction).toHaveBeenLastCalledWith(
        'core.pullRequest.reviewers.request',
        { pullRequestId: LIFECYCLE_PR_ID, reviewers: ['octocat'] },
        expect.objectContaining({ metadata: { idempotencyKey: 'key-window' } }),
      );
      await routed.instructions['core.pullRequest.labels.replace'](
        { pullRequestId: LIFECYCLE_PR_ID, labels: ['bug'] },
        relayContext,
      );
      await routed.instructions['core.pullRequest.reviewers.request'](
        { pullRequestId: LIFECYCLE_PR_ID, reviewers: ['octocat'] },
        relayContext,
      );
      expect(localLabelsReplace).toHaveBeenCalledTimes(1);
      expect(localReviewersRequest).toHaveBeenCalledTimes(1);
      expect(d.instruction).toHaveBeenCalledTimes(4);
    },
  );
  it.each([
    'core.pullRequest.labels.replace',
    'core.pullRequest.reviewers.request',
  ] as const)(
    'L6 %s retains the original key on a lost response and never falls back',
    async (operation) => {
      const fallback = jest.fn(
        (): Promise<unknown> => Promise.resolve({ fallback: true }),
      );
      const d = lDaemon({ write: () => lRefusal('unavailable', undefined) });
      await expect(
        lRoute.writePullRequestLifecycleOnDaemon(
          operation,
          LIFECYCLE_PR_ID,
          (client) =>
            client.instruction(
              operation,
              operation === 'core.pullRequest.labels.replace'
                ? { pullRequestId: LIFECYCLE_PR_ID, labels: ['bug'] }
                : { pullRequestId: LIFECYCLE_PR_ID, reviewers: ['octocat'] },
              { metadata: { idempotencyKey: 'metadata-key' } },
            ),
          fallback,
          'metadata-key',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: 'metadata-key' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(d.instruction).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(d.dropCached).toHaveBeenCalledWith(LIFECYCLE_PR_ID);
    },
  );

  it.each([
    'core.pullRequest.noCredential',
    'core.client.lease.notFound',
    'core.pullRequest.notSent',
  ])(
    'L7 metadata refusal %s never invokes the in-process writer',
    async (code) => {
      lDaemon({ write: () => lRefusal('failed_precondition', code) });
      const fallback = jest.fn(
        (): Promise<unknown> => Promise.resolve({ fallback: true }),
      );
      await expect(
        lRoute.writePullRequestLifecycleOnDaemon(
          'core.pullRequest.labels.replace',
          LIFECYCLE_PR_ID,
          (client) =>
            client.instruction(
              'core.pullRequest.labels.replace',
              { pullRequestId: LIFECYCLE_PR_ID, labels: [] },
              { metadata: { idempotencyKey: 'metadata-key' } },
            ),
          fallback,
          'metadata-key',
        ),
      ).rejects.toMatchObject({ payload: { code } });
      expect(fallback).not.toHaveBeenCalled();
    },
  );
});

/** CAN-9911 S3: a daemon-served update keeps main's post-update steps. */
describe('CAN-9911 S3: plugins:updateMarketplace routed to the daemon', () => {
  const MODULES = [
    '../../ipc/register',
    '../../lib/daemon-plugin-write-route',
    '../../plugins/plugin-service',
    '../../plugins/harness-install-runtime',
  ];
  afterAll(() => {
    for (const name of MODULES) forgetDoMock(name);
  });

  it.each([
    [true, 1],
    [false, 0],
  ])(
    'rebuilds harness copies after a daemon update that succeeded: %s',
    async (success, resyncs) => {
      let handler!: (event: unknown, id: string) => Promise<unknown>;
      const resync = jest.fn(() => Promise.resolve());
      const inProcess = jest.fn();
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../ipc/register', () => ({
          registerIpcHandler: (channel: string, fn: typeof handler): void => {
            if (channel === 'plugins:updateMarketplace') handler = fn;
          },
        }));
        jest.doMock('../../lib/daemon-plugin-write-route', () => ({
          daemonPluginWriteRoute: {
            updateMarketplace: (): Promise<unknown> =>
              Promise.resolve({
                routed: true,
                result: success
                  ? { success: true, data: { id: 'acme-tools' } }
                  : { success: false, error: 'No plugins.' },
              }),
          },
        }));
        jest.doMock('../../plugins/plugin-service', () => ({
          updateMarketplace: inProcess,
          codexPinnedMarketplaceNames: (): Promise<ReadonlySet<string>> =>
            Promise.resolve(new Set()),
          codexMarketplaceName: (): string => 'acme-tools',
        }));
        jest.doMock('../../plugins/harness-install-runtime', () => ({
          resyncHarnessInstallsAfterUpdate: resync,
        }));
        (
          await import('../../plugins/plugin-handlers')
        ).registerPluginHandlers();
      });
      await handler({ sender: { id: 1 } }, 'acme-tools');
      expect(inProcess).not.toHaveBeenCalled();
      expect(resync.mock.calls).toEqual(
        resyncs ? [[{ plugins: { marketplaceId: 'acme-tools' } }]] : [],
      );
    },
  );
});

describe('CAN-9911 B1: plugins:set-codex-compat-disabled routed to the daemon', () => {
  const MODULES = [
    '../../ipc/register',
    '../../lib/daemon-plugin-write-route',
    '../../plugins/plugin-service',
    '../../plugins/invocable-inventory-service',
    '../../lib/preferences-store',
  ];
  afterAll(() => {
    for (const name of MODULES) forgetDoMock(name);
  });

  type Routed = { routed: true; result: unknown } | Error;

  async function register(reply: (authority: string[]) => Routed): Promise<{
    readonly handler: (...args: unknown[]) => Promise<unknown>;
    readonly events: string[];
    readonly inProcess: jest.Mock;
    readonly readPreferencesFile: () => Promise<{
      codexCompatDisabledPlugins: string[];
    }>;
  }> {
    let handler!: (...args: unknown[]) => Promise<unknown>;
    // The daemon's document, and Electron main's cached view of it, which
    // only main's own sync with the daemon authority updates.
    const authority: string[] = [];
    let cached: string[] = [];
    const events: string[] = [];
    const inProcess = jest.fn();
    const readPreferencesFile = (): Promise<{
      codexCompatDisabledPlugins: string[];
    }> => Promise.resolve({ codexCompatDisabledPlugins: [...cached] });
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, fn: typeof handler): void => {
          if (channel === 'plugins:set-codex-compat-disabled') handler = fn;
        },
      }));
      jest.doMock('../../lib/daemon-plugin-write-route', () => ({
        daemonPluginWriteRoute: {
          setCodexCompatDisabled: (): Promise<unknown> => {
            const outcome = reply(authority);
            return outcome instanceof Error
              ? Promise.reject(outcome)
              : Promise.resolve(outcome);
          },
        },
      }));
      jest.doMock('../../plugins/plugin-service', () => ({
        setCodexCompatDisabled: inProcess,
      }));
      jest.doMock('../../plugins/invocable-inventory-service', () => ({
        ...jest.requireActual<object>(
          '../../plugins/invocable-inventory-service',
        ),
        refreshInvocableInventoryAfterMutation: (reason: string): void => {
          events.push(`refresh:${reason}:${cached.join(',')}`);
        },
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        ...jest.requireActual<object>('../../lib/preferences-store'),
        readPreferencesFile,
        syncPreferencesFromAuthority: (): Promise<void> => {
          events.push('sync');
          cached = [...authority];
          return Promise.resolve();
        },
      }));
      (await import('../../plugins/plugin-handlers')).registerPluginHandlers();
    });
    return { handler, events, inProcess, readPreferencesFile };
  }

  it("main's cached preferences, which the Codex projection reads, see the daemon's save before the inventory refresh", async () => {
    const { handler, events, inProcess, readPreferencesFile } = await register(
      (authority) => {
        authority.push('acme/plugins/alpha');
        return {
          routed: true,
          result: {
            success: true,
            data: {
              name: 'Alpha',
              marketplaceId: 'acme/plugins',
              sourcePath: 'plugins/alpha',
              providerSupport: { claude: 'native', codex: 'compat' },
              facets: {
                claude: {
                  provider: 'claude',
                  mode: 'native',
                  name: 'Alpha',
                  installLocation: '/acme',
                  sourcePath: 'plugins/alpha',
                },
              },
              codexCompatDisabled: true,
            },
          },
        };
      },
    );
    const result = await handler(
      { sender: { id: 1 } },
      'acme/plugins',
      'ALPHA',
      true,
    );
    expect(result).toMatchObject({
      success: true,
      data: { name: 'Alpha', codexCompatDisabled: true },
    });
    expect(inProcess).not.toHaveBeenCalled();
    // (a) main's projection input holds the daemon's key once the IPC returns.
    expect((await readPreferencesFile()).codexCompatDisabledPlugins).toEqual([
      'acme/plugins/alpha',
    ]);
    // (b) refreshAfterSuccess's effect, once, after main's view is synced.
    expect(events).toEqual([
      'sync',
      'refresh:plugins:set-codex-compat-disabled:acme/plugins/alpha',
    ]);
  });

  it('refreshes nothing after a routed failure, and syncs main after a lost reply', async () => {
    const failed = await register(() => ({
      routed: true,
      result: { success: false, error: 'Plugin not found.' },
    }));
    expect(
      await failed.handler({ sender: { id: 1 } }, 'acme/plugins', 'gone', true),
    ).toEqual({ success: false, error: 'Plugin not found.' });
    expect(failed.events.filter((e) => e.startsWith('refresh'))).toEqual([]);
    expect(failed.inProcess).not.toHaveBeenCalled();

    const lost = await register((authority) => {
      authority.push('acme/plugins/alpha');
      return new Error('The plugin change may have completed.');
    });
    await expect(
      lost.handler({ sender: { id: 1 } }, 'acme/plugins', 'Alpha', true),
    ).rejects.toThrow('may have completed');
    expect(lost.events).toEqual(['sync']);
    expect(
      (await lost.readPreferencesFile()).codexCompatDisabledPlugins,
    ).toEqual(['acme/plugins/alpha']);
    expect(lost.inProcess).not.toHaveBeenCalled();
  });
});

/**
 * CAN-9911: a write the daemon runs for main (S1 add, S3 update, S4 remove,
 * P1 prepare) publishes through the daemon's own catalog store and advances
 * its token. Main reads that token after the write, so its next publication
 * is not refused as stale, and an observation taken before the write is.
 */
describe('CAN-9911: main learns the daemon catalog token after a routed write', () => {
  const MODULES = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-platform',
  ];
  const fs = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
  const nodePath =
    jest.requireActual<typeof MemoryReadsPathModule>('node:path');
  let root = '';
  let previousDataDir: string | undefined;
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(
        nodePath.join(
          fs.realpathSync(
            jest.requireActual<{ tmpdir(): string }>('node:os').tmpdir(),
          ),
          'cat-token-',
        ),
      ),
    );
    previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
  });
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  /** The daemon sessions the mocked connections hand main, per test. */
  let mockTokenClients: { cache: unknown; writer: unknown } | null = null;
  beforeAll(() => {
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<typeof MemoryReadsPlatformModule>(
        '@canopy/core-platform',
      ),
      hostPlatformOperatingSystem: (): string => 'linux',
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => false,
        noteFallback: (): void => undefined,
      }),
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<unknown> =>
        Promise.resolve({
          authorityId: 'local-authority',
          canonicalDataRoot: root,
        }),
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: { clientInstanceId: string }): Promise<unknown> =>
          Promise.resolve({
            client:
              caller.clientInstanceId === 'electron-main:catalog-cache'
                ? mockTokenClients?.cache
                : mockTokenClients?.writer,
          }),
      }),
    }));
  });
  afterAll(() => {
    mockTokenClients = null;
    for (const name of MODULES) forgetDoMock(name);
  });

  const catalog = (stamp: string): PluginsCacheForToken => ({
    version: 2,
    lastRefreshed: stamp,
    marketplaces: [],
  });
  type PluginsCacheForToken = Parameters<
    typeof PluginCatalogStoreModule.publishPluginCatalog
  >[0];

  /**
   * Main's real catalog store and plugin write route, over one in-process
   * daemon catalog store. `answer` is what the daemon's write host does
   * before it replies: publish through that store, as S1/S3/S4/P1 do.
   */
  async function world(
    answer: (
      publishOnDaemon: () => Promise<void>,
      OperationError: typeof CanopyOperationErrorForToken,
    ) => Promise<unknown> = async (publishOnDaemon) => {
      await publishOnDaemon();
      return { success: true };
    },
  ): Promise<{
    store: typeof PluginCatalogStoreModule;
    writes: typeof PluginWriteRouteForTokenModule;
    sent: string[];
  }> {
    const sent: string[] = [];
    let store!: typeof PluginCatalogStoreModule;
    let writes!: typeof PluginWriteRouteForTokenModule;
    await jest.isolateModulesAsync(async () => {
      const harness =
        await import('../../__tests__/helpers/catalog-cache-daemon');
      const { pluginCacheRootDigest } =
        await import('@canopy/core-runtime/node/catalog/plugin-cache-paths');
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      const cache = await harness.inProcessCatalogCacheSession()();
      let foreign = 0;
      const publishOnDaemon = async (): Promise<void> => {
        foreign += 1;
        await cache.instruction(
          'worker.catalog.cache.publish',
          {
            catalog: {
              version: 2,
              lastRefreshed: `daemon-${foreign}`,
              marketplaces: [],
            },
            expected: null,
            roots: { data: pluginCacheRootDigest(root) },
            _meta: { idempotencyKey: `daemon-write-${foreign}` },
          },
          { signal: cache.signal },
        );
      };
      mockTokenClients = {
        cache,
        writer: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true, schemaRevisions: new Map() },
          instruction: async (operation: string): Promise<unknown> => {
            sent.push(operation);
            return answer(publishOnDaemon, CanopyOperationError);
          },
        },
      };
      store = await import('../../plugins/plugin-catalog-store');
      writes = await import('../../lib/daemon-plugin-write-route');
    });
    return { store, writes, sent };
  }

  const inProcess = (): Promise<never> =>
    Promise.reject(new Error('ran in process'));

  it.each([
    [
      'S1 add',
      'core.catalog.pluginMarketplace.add',
      (
        route: PluginWriteRouteForTokenModule.DaemonPluginWriteRoute,
      ): Promise<unknown> =>
        route.addMarketplace({ repo: 'acme/tools' }, inProcess),
    ],
    [
      'S3 update',
      'core.catalog.pluginMarketplace.update',
      (
        route: PluginWriteRouteForTokenModule.DaemonPluginWriteRoute,
      ): Promise<unknown> =>
        route.updateMarketplace({ id: 'acme-tools' }, inProcess),
    ],
    [
      'S4 remove',
      'core.catalog.pluginMarketplace.remove',
      (
        route: PluginWriteRouteForTokenModule.DaemonPluginWriteRoute,
      ): Promise<unknown> =>
        route.removeMarketplace({ id: 'acme-tools' }, inProcess),
    ],
    [
      'P1 prepare',
      'core.catalog.plugin.codexCompat.prepare',
      (
        route: PluginWriteRouteForTokenModule.DaemonPluginWriteRoute,
      ): Promise<unknown> =>
        route.prepareCodexCompatibility(
          { marketplaceId: 'acme-tools', pluginName: 'alpha' },
          inProcess,
        ),
    ],
  ])(
    'after a routed %s, main publishes without a stale refusal and voids older observations',
    async (_name, operation, write) => {
      const { store, writes, sent } = await world();
      await store.publishPluginCatalog(catalog('main-1'));
      const before = store.observePluginCatalog();

      await write(writes.daemonPluginWriteRoute);

      expect(sent).toEqual([operation]);
      expect(store.isPluginCatalogObservationCurrent(before)).toBe(false);
      await expect(
        store.publishPluginCatalog(catalog('main-2')),
      ).resolves.toMatchObject({ lastRefreshed: 'main-2' });
    },
    30_000,
  );

  it.each([
    [
      'refused once it ran',
      'failed_precondition',
      'core.catalog.pluginWrite.failed',
      { routed: true, result: { success: false } },
    ],
    [
      'whose reply was lost',
      'unavailable',
      undefined,
      new Error('The plugin change may have completed.'),
    ],
  ] as const)(
    'learns the token after a routed write the daemon %s',
    async (_name, kind, code, settles) => {
      const { store, writes } = await world(
        async (publishOnDaemon, Failure) => {
          await publishOnDaemon();
          throw new Failure({
            kind,
            ...(code ? { code } : {}),
            message: 'Provider failed after the catalog landed.',
            retry: { kind: 'never' },
          });
        },
      );
      await store.publishPluginCatalog(catalog('main-1'));
      const written = writes.daemonPluginWriteRoute.addMarketplace(
        { repo: 'acme/tools' },
        inProcess,
      );
      if (settles instanceof Error)
        await expect(written).rejects.toThrow(settles.message);
      else await expect(written).resolves.toMatchObject(settles);
      await expect(
        store.publishPluginCatalog(catalog('main-2')),
      ).resolves.toMatchObject({ lastRefreshed: 'main-2' });
    },
    30_000,
  );

  it('a write the daemon declined before any effect runs in process and keeps observations', async () => {
    const { CORE_CATALOG_PLUGIN_WRITE_CODES } =
      await import('@canopy/protocol/canopy-core');
    const { store, writes } = await world((_publish, Failure) =>
      Promise.reject(
        new Failure({
          kind: 'capability_unavailable',
          code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
          message: 'Declined.',
          retry: { kind: 'never' },
        }),
      ),
    );
    await store.publishPluginCatalog(catalog('main-1'));
    const before = store.observePluginCatalog();
    await expect(
      writes.daemonPluginWriteRoute.addMarketplace({ repo: 'acme/tools' }, () =>
        Promise.resolve('in process'),
      ),
    ).resolves.toEqual({ routed: false, result: 'in process' });
    expect(store.isPluginCatalogObservationCurrent(before)).toBe(true);
  }, 30_000);
});

describe('core.catalog.* plugin and marketplace write daemon route (CAN-3166 S9)', () => {
  it.each(['darwin', 'linux', 'win32'] as const)(
    'selects macOS, Linux, and Windows and routes all 11 operations on %s to the daemon session',
    async (platform) => {
      const { DAEMON_PLUGIN_WRITE_PLATFORMS, createDaemonPluginWriteRoute } =
        await import('../../lib/daemon-plugin-write-route');
      const { CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS } =
        await import('@canopy/protocol/canopy-core');
      expect(DAEMON_PLUGIN_WRITE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const sent: string[] = [];
      const origins = new Map<string, unknown>();
      const revisions = new Map<string, unknown>();
      const client = {
        signal: new AbortController().signal,
        // CAN-9911: what the daemon's plugin write module advertises.
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map(
            Object.entries(CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS),
          ),
        },
        instruction: jest.fn(
          (op: string, params: unknown): Promise<unknown> => {
            sent.push(op);
            const origin = (params as { origin?: unknown }).origin;
            if (origin !== undefined) origins.set(op, origin);
            revisions.set(op, (params as { revision?: unknown }).revision);
            if (op === 'core.catalog.plugin.installForHarnesses') {
              return Promise.resolve({ record: { version: 1, harnesses: {} } });
            }
            if (op === 'core.catalog.plugin.retryHarnessInstall') {
              return Promise.resolve({ record: { version: 1, harnesses: {} } });
            }
            if (op === 'core.catalog.recommendedPlugins.apply') {
              return Promise.resolve({
                workspaceId: 'ws-1',
                results: [],
                defaultPluginSelections: {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: [],
                },
                recommendedPluginOptOutKeys: [],
              });
            }
            return Promise.resolve({ success: true });
          },
        ),
      };
      const route = createDaemonPluginWriteRoute({
        platform,
        reachable: (): boolean => true,
        session: () =>
          Promise.resolve(
            client as unknown as Parameters<
              typeof createDaemonPluginWriteRoute
            >[0] extends { session?: () => Promise<infer S> }
              ? S
              : never,
          ),
        unreachableReason: (): null => null,
      });
      const inProcess = jest.fn(() =>
        Promise.resolve({ success: true, fallback: true }),
      );

      const outcomes = [
        await route.addMarketplace({ repo: 'acme/plugins' }, inProcess),
        await route.removeMarketplace({ id: 'acme/plugins' }, inProcess),
        await route.updateMarketplace({ id: 'acme/plugins' }, inProcess),
        await route.refreshMarketplaces(
          { providerUpdates: 'always' },
          inProcess,
        ),
        await route.installExternal(
          {
            marketplaceId: 'acme/plugins',
            pluginName: 'alpha',
            sourceUrl: 'https://github.com/acme/alpha.git',
            remote: false,
            origin: {
              kind: 'window',
              clientInstanceId: 'electron-web-contents:4',
            },
          },
          inProcess,
        ),
        await route.installBuiltIn(
          {
            marketplaceId: 'builtin/app',
            pluginName: 'starter',
            providers: ['claude'],
          },
          inProcess,
        ),
        await route.installForHarnesses(
          {
            item: {
              kind: 'plugin',
              marketplaceId: 'acme/plugins',
              pluginName: 'alpha',
            },
            harnesses: ['claude'],
            remote: false,
            origin: {
              kind: 'window',
              clientInstanceId: 'electron-web-contents:4',
            },
          },
          inProcess,
        ),
        await route.retryHarnessInstall(
          {
            item: {
              kind: 'plugin',
              marketplaceId: 'acme/plugins',
              pluginName: 'alpha',
            },
            harness: 'claude',
            remote: true,
            origin: {
              kind: 'remoteDevice',
              deviceId: 'phone-1',
              clientInstanceId: 'remote-bridge:5',
            },
          },
          inProcess,
        ),
        await route.setCodexCompatDisabled(
          {
            marketplaceId: 'acme/plugins',
            pluginName: 'alpha',
            disabled: true,
          },
          inProcess,
        ),
        await route.prepareCodexCompatibility(
          { marketplaceId: 'acme/plugins', pluginName: 'alpha' },
          inProcess,
        ),
        await route.applyRecommendedPlugins(
          {
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
            selectedKeys: [],
            origin: {
              kind: 'window',
              clientInstanceId: 'electron-web-contents:4',
            },
          },
          inProcess,
        ),
      ];

      expect(outcomes.every((outcome) => outcome.routed)).toBe(true);
      expect(inProcess).not.toHaveBeenCalled();
      // CAN-9911: exactly the caller-dependent ops carry the origin, as given.
      expect([...origins.keys()].sort()).toEqual([
        'core.catalog.plugin.installExternal',
        'core.catalog.plugin.installForHarnesses',
        'core.catalog.plugin.retryHarnessInstall',
        'core.catalog.recommendedPlugins.apply',
      ]);
      expect(origins.get('core.catalog.plugin.retryHarnessInstall')).toEqual({
        kind: 'remoteDevice',
        deviceId: 'phone-1',
        clientInstanceId: 'remote-bridge:5',
      });
      // CAN-9911 T07: the marketplace writes ask for revision 2 rows from a
      // daemon that advertises them, and only those.
      expect(
        [...revisions].filter(([, revision]) => revision !== undefined),
      ).toEqual([
        ['core.catalog.pluginMarketplace.add', 2],
        ['core.catalog.pluginMarketplace.remove', 2],
        ['core.catalog.pluginMarketplace.update', 2],
        ['core.catalog.pluginMarketplace.refresh', 2],
      ]);
      // A daemon at schema revision 1 would refuse `origin`: those ops stay
      // in process, the rest still route.
      const earlier = createDaemonPluginWriteRoute({
        platform,
        reachable: (): boolean => true,
        session: () =>
          Promise.resolve({
            ...client,
            manifest: { has: (): boolean => true, schemaRevisions: new Map() },
          } as unknown as Parameters<
            typeof createDaemonPluginWriteRoute
          >[0] extends { session?: () => Promise<infer S> }
            ? S
            : never),
        unreachableReason: (): null => null,
        onFallback: (): void => undefined,
      });
      const before = sent.length;
      expect(
        (
          await earlier.applyRecommendedPlugins(
            {
              workspaceId: 'ws-1',
              worktreeId: 'wt-1',
              selectedKeys: [],
              origin: {
                kind: 'window',
                clientInstanceId: 'electron-web-contents:4',
              },
            },
            inProcess,
          )
        ).routed,
      ).toBe(false);
      expect(
        (await earlier.updateMarketplace({ id: 'acme/plugins' }, inProcess))
          .routed,
      ).toBe(true);
      expect(sent.splice(before)).toEqual([
        'core.catalog.pluginMarketplace.update',
      ]);
      // An earlier daemon gets the version-1 request, without `revision`.
      expect(
        revisions.has('core.catalog.pluginMarketplace.update') &&
          revisions.get('core.catalog.pluginMarketplace.update'),
      ).toBeUndefined();
      inProcess.mockClear();
      const channelToOperation: ReadonlyArray<readonly [string, string]> = [
        ['plugins:addMarketplace', 'core.catalog.pluginMarketplace.add'],
        ['plugins:removeMarketplace', 'core.catalog.pluginMarketplace.remove'],
        ['plugins:updateMarketplace', 'core.catalog.pluginMarketplace.update'],
        [
          'plugins:refreshMarketplaces',
          'core.catalog.pluginMarketplace.refresh',
        ],
        ['plugins:install-plugin', 'core.catalog.plugin.installExternal'],
        [
          'plugins:install-built-in-plugin',
          'core.catalog.plugin.installBuiltIn',
        ],
        [
          'plugins:install-for-harnesses',
          'core.catalog.plugin.installForHarnesses',
        ],
        [
          'plugins:retry-harness-install',
          'core.catalog.plugin.retryHarnessInstall',
        ],
        [
          'plugins:set-codex-compat-disabled',
          'core.catalog.plugin.codexCompat.setDisabled',
        ],
        [
          'plugins:prepare-codex-compatibility',
          'core.catalog.plugin.codexCompat.prepare',
        ],
        ['recommended-plugins:apply', 'core.catalog.recommendedPlugins.apply'],
      ];
      expect(sent).toEqual(channelToOperation.map(([, op]) => op));
    },
  );

  it('keeps latched hosts and attached non-proven Windows peers in process, falls back on hostUnattached, never bypasses security refusals, and throws mayHaveCompleted on post-send abort', async () => {
    const { createDaemonPluginWriteRoute } =
      await import('../../lib/daemon-plugin-write-route');
    const { CanopyClientError } = await import('@canopy/core-client');
    const { CORE_CATALOG_PLUGIN_WRITE_CODES } =
      await import('@canopy/protocol/canopy-core');

    // Latched unreachable host stays in process without opening a session.
    const latchedSession = jest.fn();
    const latchedRoute = createDaemonPluginWriteRoute({
      platform: 'win32',
      reachable: (): boolean => false,
      session: latchedSession,
    });
    const latchedResult = await latchedRoute.addMarketplace(
      { repo: 'acme/plugins' },
      () => Promise.resolve({ success: true, source: 'local' }),
    );
    expect(latchedResult).toEqual({
      routed: false,
      result: { success: true, source: 'local' },
    });
    expect(latchedSession).not.toHaveBeenCalled();

    // Attached non-proven Windows peer: daemon omits write ops from manifest,
    // so the route falls back cleanly before sending.
    const nonPeerFallbacks: Array<{ code: string; reason: string }> = [];
    const nonPeerInstruction = jest.fn();
    const nonPeerRoute = createDaemonPluginWriteRoute({
      platform: 'win32',
      reachable: (): boolean => true,
      session: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          manifest: { has: (): boolean => false },
          instruction: nonPeerInstruction,
        }),
      onFallback: (code, reason) => nonPeerFallbacks.push({ code, reason }),
    });
    const nonPeerResult = await nonPeerRoute.addMarketplace(
      { repo: 'acme/plugins' },
      () => Promise.resolve({ success: true, source: 'local-non-peer' }),
    );
    expect(nonPeerResult).toEqual({
      routed: false,
      result: { success: true, source: 'local-non-peer' },
    });
    expect(nonPeerInstruction).not.toHaveBeenCalled();
    expect(nonPeerFallbacks).toEqual([
      { code: 'daemon_declined', reason: 'not_advertised' },
    ]);

    // hostUnattached falls back to in-process single writer.
    const fallbacks: Array<{ code: string; reason: string }> = [];
    const unattachedRoute = createDaemonPluginWriteRoute({
      platform: 'darwin',
      reachable: (): boolean => true,
      session: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction: (): Promise<never> =>
            Promise.reject(
              new CanopyClientError({
                kind: 'capability_unavailable',
                code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
                message: 'Host unattached',
                retry: { kind: 'never' },
              }),
            ),
        }),
      onFallback: (code, reason) => fallbacks.push({ code, reason }),
    });
    const fallbackResult = await unattachedRoute.addMarketplace(
      { repo: 'acme/plugins' },
      () => Promise.resolve({ success: true, source: 'in-process' }),
    );
    expect(fallbackResult).toEqual({
      routed: false,
      result: { success: true, source: 'in-process' },
    });
    expect(fallbacks).toEqual([
      {
        code: 'daemon_declined',
        reason: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
      },
    ]);

    // Validation / security refusal MUST NOT fall back to inProcess.
    const inProcessShouldNotRun = jest.fn();
    const refusalRoute = createDaemonPluginWriteRoute({
      platform: 'linux',
      reachable: (): boolean => true,
      session: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction: (): Promise<never> =>
            Promise.reject(
              new CanopyClientError({
                kind: 'failed_precondition',
                code: CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceProtected,
                message: 'The built-in marketplace cannot be removed.',
                retry: { kind: 'never' },
              }),
            ),
        }),
    });
    const refused = await refusalRoute.removeMarketplace(
      { id: 'builtin/app' },
      inProcessShouldNotRun,
    );
    expect(refused).toEqual({
      routed: true,
      result: {
        success: false,
        error: 'The built-in marketplace cannot be removed.',
      },
    });
    expect(inProcessShouldNotRun).not.toHaveBeenCalled();

    // Post-send session abort throws same_idempotency_key instead of double-executing.
    const abortController = new AbortController();
    const abortRoute = createDaemonPluginWriteRoute({
      platform: 'linux',
      reachable: (): boolean => true,
      session: () =>
        Promise.resolve({
          signal: abortController.signal,
          manifest: { has: (): boolean => true },
          instruction: (): Promise<never> => {
            abortController.abort(new Error('socket dropped'));
            return Promise.reject(new Error('socket dropped'));
          },
        }),
    });
    await expect(
      abortRoute.updateMarketplace(
        { id: 'acme/plugins', idempotencyKey: 'k-abort' },
        inProcessShouldNotRun,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(inProcessShouldNotRun).not.toHaveBeenCalled();

    // A session whose daemon already declined hostUnattached cannot have
    // written, so a later lost reply on it falls back instead of throwing.
    const hostlessController = new AbortController();
    let hostlessCalls = 0;
    const hostlessClient = {
      signal: hostlessController.signal,
      manifest: { has: (): boolean => true },
      instruction: (): Promise<never> => {
        hostlessCalls += 1;
        if (hostlessCalls === 1) {
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
              message: 'Host unattached',
              retry: { kind: 'never' },
            }),
          );
        }
        hostlessController.abort(new Error('socket dropped'));
        return Promise.reject(new Error('socket dropped'));
      },
    };
    const hostlessFallbacks: string[] = [];
    const hostlessRoute = createDaemonPluginWriteRoute({
      platform: 'linux',
      reachable: (): boolean => true,
      session: () => Promise.resolve(hostlessClient),
      onFallback: (_code, reason) => hostlessFallbacks.push(reason),
    });
    await hostlessRoute.updateMarketplace({ id: 'acme/plugins' }, () =>
      Promise.resolve({ success: true }),
    );
    await expect(
      hostlessRoute.updateMarketplace({ id: 'acme/plugins' }, () =>
        Promise.resolve({ success: true, source: 'in-process' }),
      ),
    ).resolves.toEqual({
      routed: false,
      result: { success: true, source: 'in-process' },
    });
    expect(hostlessFallbacks).toEqual([
      CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
      'hostless_session_lost',
    ]);

    // CAN-9911 S1: a per-request decline (hostDeclined) falls back once but
    // leaves the session attached, so a later lost add reply must not run
    // main's add a second time.
    const declinedController = new AbortController();
    let declinedCalls = 0;
    const declinedFallbacks: string[] = [];
    // One client for both adds: the hostless ledger is keyed by client.
    const declinedClient = {
      signal: declinedController.signal,
      manifest: { has: (): boolean => true },
      instruction: (): Promise<never> => {
        declinedCalls += 1;
        if (declinedCalls === 1)
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
              message: 'Added by the desktop app.',
              retry: { kind: 'never' },
            }),
          );
        declinedController.abort(new Error('socket dropped'));
        return Promise.reject(new Error('socket dropped'));
      },
    };
    const declinedRoute = createDaemonPluginWriteRoute({
      platform: 'linux',
      reachable: (): boolean => true,
      session: () => Promise.resolve(declinedClient),
      onFallback: (_code, reason) => declinedFallbacks.push(reason),
    });
    await expect(
      declinedRoute.addMarketplace({ repo: 'acme/shared' }, () =>
        Promise.resolve({ success: true, source: 'in-process' }),
      ),
    ).resolves.toEqual({
      routed: false,
      result: { success: true, source: 'in-process' },
    });
    const secondAdd = jest.fn();
    await expect(
      declinedRoute.addMarketplace(
        { repo: 'acme/tools', idempotencyKey: 'k-lost' },
        secondAdd,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(secondAdd).not.toHaveBeenCalled();
    expect(declinedFallbacks).toEqual([
      CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
    ]);
  });
});

describe('daemon hooks config route (CAN-9909)', () => {
  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes all 7 core.hookConfig.* operations on %s and maps errors cleanly',
    async (platform) => {
      const {
        DAEMON_HOOK_CONFIG_PLATFORMS,
        createDaemonHooksConfigRoute,
        registerDaemonHooksConfigRoute,
        unwrapHookConfigError,
      } = await import('../daemon-hooks-config-route');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { RemoteControlServiceError } =
        await import('../../services/remote-control-service-error');
      const {
        changeListedHookPause,
        getWorktreePausedHookKeys,
        listHooks,
        saveProjectHooksFromService,
        saveWorkspaceHooksFromService,
        saveWorkspaceRepoHooksFromService,
        setWorktreePausedHookKeys,
      } = await import('../../services/hooks-service');
      const { listHookSourcesThroughCore, HOOK_SOURCE_HOST_CALLER } =
        await import('../hook-source-dispatch');

      expect(DAEMON_HOOK_CONFIG_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });

      const query = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.hookConfig.list') {
          return Promise.resolve({
            hooks: [
              {
                workspaceLocalId: 'proj-1',
                worktreeLocalId: 'wt-1',
                hookId: 'project:pr:create',
                hookKey: 'project:pr:create',
                name: 'PR Created',
                triggerName: 'pr:create',
                target: 'project',
                source: 'project',
                paused: false,
              },
            ],
          });
        }
        if (op === 'core.hookConfig.paused.get') {
          return Promise.resolve({ pausedHookKeys: ['project:pr:create'] });
        }
        if (op === 'core.hookConfig.sources.list') {
          return Promise.resolve({
            sources: [
              {
                sourceKind: 'hook',
                triggerName: 'pr:create',
                origin: 'local-override',
                actions: [{ type: 'command', command: 'echo ok' }],
              },
            ],
          });
        }
        return Promise.reject(new Error(`Unexpected query: ${op}`));
      });
      const instruction = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.hookConfig.save')
          return Promise.resolve({ saved: true });
        if (op === 'core.hookConfig.delete') {
          return Promise.resolve({ deleted: true });
        }
        if (
          op === 'core.hookConfig.pause.change' ||
          op === 'core.hookConfig.pause.set'
        ) {
          return Promise.resolve({
            pausedHookKeys: ['project:pr:create'],
            changed: false,
          });
        }
        return Promise.reject(new Error(`Unexpected instruction: ${op}`));
      });

      const controller = new AbortController();
      const route = createDaemonHooksConfigRoute({
        platform: () => platform,
        connect: () =>
          Promise.resolve({
            query: query as never,
            instruction: instruction as never,
            signal: controller.signal,
          }),
      });
      const unregister = registerDaemonHooksConfigRoute(route);
      try {
        const hooks = await listHooks({
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
        });
        expect(hooks).toHaveLength(1);
        expect(hooks[0]?.hookKey).toBe('project:pr:create');

        const paused = await getWorktreePausedHookKeys({
          projectId: 'proj-1',
          worktreeId: 'wt-1',
        });
        expect(paused).toEqual(['project:pr:create']);

        const resolvedSources = await listHookSourcesThroughCore(
          { query: jest.fn() as never },
          HOOK_SOURCE_HOST_CALLER,
          { kind: 'project', workspaceId: 'proj-1', worktreeId: 'wt-1' },
        );
        expect(resolvedSources['pr:create']).toEqual({
          source: 'local-override',
          actions: [{ type: 'command', command: 'echo ok' }],
        });

        // Empty hooks map routes to core.hookConfig.delete (no execution context).
        await saveProjectHooksFromService({ projectId: 'proj-1', hooks: {} });
        expect(instruction).toHaveBeenCalledWith(
          'core.hookConfig.delete',
          expect.objectContaining({
            workspaceId: 'proj-1',
            target: { kind: 'project' },
          }),
          expect.anything(),
        );

        // Repo-clear routes to core.hookConfig.delete for workspace-repo.
        await saveWorkspaceRepoHooksFromService({
          workspaceId: 'ws-1',
          repos: [{ repoId: 'repo-a', hooks: {} }],
        });
        expect(instruction).toHaveBeenCalledWith(
          'core.hookConfig.delete',
          expect.objectContaining({
            workspaceId: 'ws-1',
            target: { kind: 'workspace-repo', repoIds: ['repo-a'] },
          }),
          expect.anything(),
        );

        // Workspace-root empty map routes to core.hookConfig.delete.
        await saveWorkspaceHooksFromService({ workspaceId: 'ws-1', hooks: {} });
        expect(instruction).toHaveBeenCalledWith(
          'core.hookConfig.delete',
          expect.objectContaining({
            workspaceId: 'ws-1',
            target: { kind: 'workspace-root' },
          }),
          expect.anything(),
        );

        // Direct service pause.change & pause.set round-trips, covering the IPC
        // channel wiring for project:save-hooks, workspace:save-hooks,
        // workspace:save-repo-hooks, hook:change-pause, and
        // worktree:set-paused-hooks (projectSaveHooks, workspaceSaveHooks,
        // workspaceSaveRepoHooks, hookChangePause, worktreeSetPausedHooks).
        await expect(
          changeListedHookPause({
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            kind: 'pause',
            selection: { hookKey: 'project:pr:create' },
            source: 'desktop',
          }),
        ).resolves.toEqual({ pausedHookKeys: ['project:pr:create'] });
        await expect(
          setWorktreePausedHookKeys({
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            pausedHookKeys: ['project:pr:create'],
          }),
        ).resolves.toBeUndefined();

        // Error unwrapping preserves typed payloads, retry directives, and
        // legacy classes for readIpcOperationFailure.
        const { readIpcOperationFailure } =
          await import('@canopy/desktop-shared/ipc/operation-failure');
        const notFound = new CanopyClientError({
          kind: 'not_found',
          code: 'core.hookConfig.notFound',
          message: 'Hook project:missing was not found.',
          retry: { kind: 'never' },
        });
        let caughtNotFound: unknown;
        try {
          unwrapHookConfigError(notFound, { mapNotFoundToRemoteControl: true });
        } catch (thrown) {
          caughtNotFound = thrown;
        }
        expect(caughtNotFound).toBeInstanceOf(RemoteControlServiceError);
        expect(readIpcOperationFailure(caughtNotFound)).toEqual({
          status: 'not_found',
          code: 'core.hookConfig.notFound',
          retry: { kind: 'never' },
        });

        const revisionConflict = new CanopyClientError({
          kind: 'conflict',
          code: 'core.hookConfig.revisionConflict',
          message: 'Workspace hooks changed since your last read.',
          retry: { kind: 'after_refresh', resource: 'workspace' },
        });
        let caughtConflict: unknown;
        try {
          unwrapHookConfigError(revisionConflict);
        } catch (thrown) {
          caughtConflict = thrown;
        }
        expect(caughtConflict).toBe(revisionConflict);
        expect(readIpcOperationFailure(caughtConflict)).toEqual({
          status: 'conflict',
          code: 'core.hookConfig.revisionConflict',
          retry: { kind: 'after_refresh', resource: 'workspace' },
        });

        const uncertain = new CanopyClientError({
          kind: 'unavailable',
          message: 'Daemon commit log temporarily unavailable.',
          retry: { kind: 'same_idempotency_key' },
        });
        let caughtUncertain: unknown;
        try {
          unwrapHookConfigError(uncertain);
        } catch (thrown) {
          caughtUncertain = thrown;
        }
        expect(caughtUncertain).toBe(uncertain);
        expect(readIpcOperationFailure(caughtUncertain)).toEqual({
          status: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        });
      } finally {
        unregister();
      }
    },
  );

  it('refuses an unselected platform before acquiring a daemon connection', async () => {
    const { createDaemonHooksConfigRoute } =
      await import('../daemon-hooks-config-route');
    const connect = jest.fn();
    const route = createDaemonHooksConfigRoute({
      platform: () => null,
      connect,
    });
    await expect(
      route.getPaused({ workspaceId: 'proj-1', worktreeId: 'wt-1' }),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it('routes all 7 core.hookConfig.* operations to the proven-owner daemon on win32', async () => {
    const {
      DAEMON_HOOK_CONFIG_PLATFORMS,
      createDaemonHooksConfigRoute,
      isDaemonHooksConfigPlatformSelected,
      registerDaemonHooksConfigRoute,
      unwrapHookConfigError,
    } = await import('../daemon-hooks-config-route');
    const { ScriptHookSettingsRefusedError } =
      await import('../../lib/workspace-script-hook-settings');
    const { RemoteControlServiceError } =
      await import('../../services/remote-control-service-error');
    const {
      changeListedHookPause,
      getWorktreePausedHookKeys,
      listHooks,
      saveProjectHooksFromService,
      saveWorkspaceHooksFromService,
      saveWorkspaceRepoHooksFromService,
      setWorktreePausedHookKeys,
    } = await import('../../services/hooks-service');
    const { listHookSourcesThroughCore, HOOK_SOURCE_HOST_CALLER } =
      await import('../hook-source-dispatch');

    expect(DAEMON_HOOK_CONFIG_PLATFORMS.win32).toBe(true);
    expect(isDaemonHooksConfigPlatformSelected('darwin')).toBe(true);
    expect(isDaemonHooksConfigPlatformSelected('linux')).toBe(true);
    expect(isDaemonHooksConfigPlatformSelected('win32')).toBe(true);
    expect(isDaemonHooksConfigPlatformSelected(null)).toBe(false);

    const handlers = {
      listSources: jest.fn(() =>
        Promise.resolve({
          sources: [
            {
              sourceKind: 'hook' as const,
              triggerName: 'pr:create',
              origin: 'local-override' as const,
              actions: [{ type: 'command' as const, command: 'echo win' }],
            },
          ],
        }),
      ),
      list: jest.fn(() =>
        Promise.resolve({
          hooks: [
            {
              workspaceLocalId: 'proj-1',
              worktreeLocalId: 'wt-1',
              hookId: 'project:pr:create',
              hookKey: 'project:pr:create',
              name: 'PR Created',
              triggerName: 'pr:create',
              target: 'project' as const,
              source: 'project',
              paused: false,
            },
          ],
        }),
      ),
      getPaused: jest.fn(() =>
        Promise.resolve({ pausedHookKeys: ['project:pr:create'] }),
      ),
      save: jest.fn(() => Promise.resolve({ saved: true as const })),
      delete: jest.fn(() => Promise.resolve({ deleted: true as const })),
      changePause: jest.fn(() =>
        Promise.resolve({
          pausedHookKeys: ['project:pr:create'],
          changed: true,
        }),
      ),
      setPaused: jest.fn(() =>
        Promise.resolve({
          pausedHookKeys: ['project:pr:create'],
          changed: true,
        }),
      ),
    };

    const connect = jest.fn(() =>
      Promise.resolve({
        query: jest.fn((op: string) => {
          if (op === 'core.hookConfig.sources.list')
            return handlers.listSources();
          if (op === 'core.hookConfig.list') return handlers.list();
          if (op === 'core.hookConfig.paused.get') return handlers.getPaused();
          throw new Error(`Unexpected query: ${op}`);
        }) as never,
        instruction: jest.fn((op: string) => {
          if (op === 'core.hookConfig.save') return handlers.save();
          if (op === 'core.hookConfig.delete') return handlers.delete();
          if (op === 'core.hookConfig.pause.change')
            return handlers.changePause();
          if (op === 'core.hookConfig.pause.set') return handlers.setPaused();
          throw new Error(`Unexpected instruction: ${op}`);
        }) as never,
        signal: new AbortController().signal,
      }),
    );
    const route = createDaemonHooksConfigRoute({
      platform: () => 'win32',
      connect,
    });
    // The non-empty save captures the background execution context. Left
    // real, that starts the shared workspace context service, whose
    // workspace-items connection fails with no daemon in Jest and latches the
    // process-wide Electron daemon health for every later test in this file.
    const backgroundContext =
      await import('../../services/background-execution-context');
    const captureContext = jest
      .spyOn(backgroundContext, 'captureBackgroundExecutionContext')
      .mockResolvedValue(undefined);
    const unregister = registerDaemonHooksConfigRoute(route);
    try {
      // 1. core.hookConfig.sources.list
      const sources = await listHookSourcesThroughCore(
        { query: jest.fn() as never },
        HOOK_SOURCE_HOST_CALLER,
        { kind: 'project', workspaceId: 'proj-1', worktreeId: 'wt-1' },
      );
      expect(sources['pr:create']).toEqual({
        source: 'local-override',
        actions: [{ type: 'command', command: 'echo win' }],
      });

      // 2. core.hookConfig.list
      const hooks = await listHooks({
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
      });
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.hookKey).toBe('project:pr:create');

      // 3. core.hookConfig.paused.get
      await expect(
        getWorktreePausedHookKeys({
          projectId: 'proj-1',
          worktreeId: 'wt-1',
        }),
      ).resolves.toEqual(['project:pr:create']);

      // 4. core.hookConfig.save
      await saveProjectHooksFromService({
        projectId: 'proj-1',
        hooks: { 'pr:create': [{ type: 'command', command: 'echo win' }] },
      });

      // 5. core.hookConfig.delete
      await saveWorkspaceHooksFromService({ workspaceId: 'ws-1', hooks: {} });
      await saveWorkspaceRepoHooksFromService({
        workspaceId: 'ws-1',
        repos: [{ repoId: 'repo-a', hooks: {} }],
      });

      // 6. core.hookConfig.pause.change
      await expect(
        changeListedHookPause({
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          kind: 'pause',
          selection: { hookKey: 'project:pr:create' },
          source: 'desktop',
        }),
      ).resolves.toEqual({ pausedHookKeys: ['project:pr:create'] });

      // 7. core.hookConfig.pause.set
      await expect(
        setWorktreePausedHookKeys({
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          pausedHookKeys: ['project:pr:create'],
        }),
      ).resolves.toBeUndefined();

      expect(connect).toHaveBeenCalledTimes(8);
      expect(handlers.listSources).toHaveBeenCalledTimes(1);
      expect(handlers.list).toHaveBeenCalledTimes(1);
      expect(handlers.getPaused).toHaveBeenCalledTimes(1);
      expect(handlers.save).toHaveBeenCalledTimes(1);
      expect(handlers.delete).toHaveBeenCalledTimes(2);
      expect(handlers.changePause).toHaveBeenCalledTimes(1);
      expect(handlers.setPaused).toHaveBeenCalledTimes(1);

      // In-process ScriptHookSettingsRefusedError('not-found') still maps to
      // RemoteControlServiceError('not_found') for callers that require it.
      expect(() =>
        unwrapHookConfigError(
          new ScriptHookSettingsRefusedError(
            'not-found',
            'Worktree wt-missing not found',
          ),
          { mapNotFoundToRemoteControl: true },
        ),
      ).toThrow(RemoteControlServiceError);
    } finally {
      unregister();
      captureContext.mockRestore();
    }
  });
});

describe('worktree reads on the daemon route (CAN-9912)', () => {
  let access: typeof MemoryReadsAccessModule;
  let health: typeof MemoryReadsHealthModule;
  let platform: typeof MemoryReadsPlatformModule;
  let w5Gate: typeof WorktreeReadsW5GateModule;
  let route: typeof WorktreeReadsRouteModule;
  let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;
  let CanopyClientError: typeof MemoryReadsClientModule.CanopyClientError;
  let LOCAL_DESKTOP_AUTHORITY_ID: string;

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<{ authorityId: string }>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
  let mockW5Compiled = true;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    // These tests restore every spy and reset the route state, so they can use
    // the loaded modules without retaining another isolated backend graph.
    access = await import('../electron-daemon-access');
    health = await import('../electron-daemon-health');
    platform = await import('@canopy/core-platform');
    w5Gate = await import('../../lib/w5-flip-gate');
    route = await import('../daemon-worktree-read-route');
    ({ markUnreachable } = await import('../electron-daemon-connection'));
    ({ CanopyClientError } = await import('@canopy/core-client'));
    ({ LOCAL_DESKTOP_AUTHORITY_ID } =
      await import('../desktop-runtime-identity'));
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({ authorityId: 'daemon-auth' });
    mockNoteFallback.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockW5Compiled = true;
    route.resetDaemonWorktreeReadsForTests();
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => mockFilesContext() as never),
      jest.spyOn(health, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => mockLatched,
            setConsumerEnabled: jest.fn(),
            noteFallback: mockNoteFallback,
          }) as unknown as ReturnType<typeof health.getElectronDaemonHealth>,
      ),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => mockPlatform),
      jest
        .spyOn(w5Gate, 'isW5DaemonFlipCompiled')
        .mockImplementation(() => mockW5Compiled),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    route.resetDaemonWorktreeReadsForTests();
  });

  function makeSession(
    queryImpl: jest.Mock,
    advertised: readonly string[] = [
      'core.worktree.list',
      'core.worktree.get',
      'core.summary.get',
      'core.worktree.summary.get',
      'core.worktree.summary.batchGet',
      'core.worktree.baseBranch.get',
    ],
  ): {
    client: {
      signal: AbortSignal;
      manifest: { has: (_section: string, name: string) => boolean };
      query: jest.Mock;
    };
  } {
    const ops = new Set(advertised);
    return {
      client: {
        signal: new AbortController().signal,
        manifest: {
          has: (_section: string, name: string): boolean => ops.has(name),
        },
        query: queryImpl,
      },
    };
  }

  const windowCaller =
    (): MemoryReadsProtocolModule.CanopyCallerDescriptor => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.worktree.read', 'core.summary.read'],
    });

  it('routes worktree-summary:load, worktree-summary:load-batch, worktree:diff-stats base branch, canonical summary, and worktree list/get on darwin, linux, and win32, and keeps attached win32 peer-only reads in process', async () => {
    expect(route.DAEMON_WORKTREE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    const summary = {
      title: 'Daemon summary',
      description: 'Read over daemon',
      highlights: ['One'],
      generatedAt: '2026-12-10T00:00:00.000Z',
      turnCountAtGeneration: 2,
      lastFullRefreshAt: '2026-12-10T00:00:00.000Z',
      lastFullRefreshTurnCount: 2,
    };
    const query = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.worktree.summary.get')
        return Promise.resolve({ summary });
      if (op === 'core.worktree.summary.batchGet')
        return Promise.resolve({ summaries: { 'proj-1/wt-1': summary } });
      if (op === 'core.worktree.baseBranch.get')
        return Promise.resolve({
          isMultiRepo: false,
          trackedBaseBranch: 'develop',
          trackedRepoBaseBranches: {},
          resolvedTrackedBranch: 'develop',
        });
      if (op === 'core.worktree.list')
        return Promise.resolve({ items: [], nextCursor: 'cur-1' });
      if (op === 'core.worktree.get')
        return Promise.resolve({
          worktreeId: 'wt-1',
          workspaceId: 'proj-1',
          name: 'wt-1',
          state: 'ready',
          baseBranch: 'develop',
          branch: 'feat/x',
          createdAt: '2026-12-01T00:00:00.000Z',
        });
      if (op === 'core.summary.get')
        return Promise.resolve({
          summaryId: 'snap-1',
          scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
          sourceRevision: 'turns:2',
          content: '{}',
          state: 'ready',
          revision: 1,
          generatedAt: '2026-12-10T00:00:00.000Z',
        });
      return Promise.reject(new Error(`unexpected op ${op}`));
    });
    mockGet.mockResolvedValue(makeSession(query));

    const inProcess = jest.fn(() => Promise.resolve(null));
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toEqual(summary);
    expect(inProcess).not.toHaveBeenCalled();

    const batchInProcess = jest.fn(() => Promise.resolve({}));
    await expect(
      route.readWorktreeSummaryBatchInDaemon(
        [{ projectId: 'proj-1', worktreeId: 'wt-1' }],
        batchInProcess,
      ),
    ).resolves.toEqual({ 'proj-1/wt-1': summary });
    expect(batchInProcess).not.toHaveBeenCalled();

    await expect(
      route.readWorktreeBaseBranchInDaemon({
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
      }),
    ).resolves.toMatchObject({ resolvedTrackedBranch: 'develop' });

    const wrappedWorktrees = route.daemonWorktreeReads(
      {
        'core.worktree.list': jest.fn(() =>
          Promise.resolve({
            items: [],
            nextCursor: null,
          }),
        ),
        'core.worktree.get': jest.fn(),
      },
      () => false,
    );
    await expect(
      wrappedWorktrees['core.worktree.list'](
        {
          scope: {
            workspaceId: 'proj-1',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          },
        },
        { caller: windowCaller() },
      ),
    ).resolves.toEqual({ items: [], nextCursor: 'cur-1' });
    await expect(
      wrappedWorktrees['core.worktree.get'](
        { worktreeId: 'wt-1', scope: { workspaceId: 'proj-1' } },
        { caller: windowCaller() },
      ),
    ).resolves.toMatchObject({ worktreeId: 'wt-1' });

    const summaryInProcess = jest.fn(() =>
      Promise.resolve({
        summaryId: 'none',
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        sourceRevision: 'none',
        content: '',
        state: 'missing' as const,
        revision: 0,
        generatedAt: null,
      }),
    );
    const wrappedSummary = route.withDaemonWorktreeSummaryRead(
      { queries: { 'core.summary.get': summaryInProcess } },
      { isPending: () => false, inLegacyProjection: () => false },
    );
    await expect(
      wrappedSummary.queries?.['core.summary.get']?.(
        { scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' } },
        { caller: windowCaller() } as never,
      ),
    ).resolves.toMatchObject({ summaryId: 'snap-1', state: 'ready' });
    expect(summaryInProcess).not.toHaveBeenCalled();

    // Per-caller sessions with different grant sets (core.worktree.read vs
    // core.summary.read) get distinct clientInstanceIds so leases never collide.
    const callerDescriptors = mockGet.mock.calls.map(
      ([caller]) =>
        caller as { clientInstanceId: string; grants: readonly string[] },
    );
    const worktreeListCaller = callerDescriptors.find(
      (c) => c.grants.length === 1 && c.grants[0] === 'core.worktree.read',
    );
    const summaryReadCaller = callerDescriptors.find(
      (c) => c.grants.length === 1 && c.grants[0] === 'core.summary.read',
    );
    expect(worktreeListCaller?.clientInstanceId).toBeDefined();
    expect(summaryReadCaller?.clientInstanceId).toBeDefined();
    expect(worktreeListCaller?.clientInstanceId).not.toBe(
      summaryReadCaller?.clientInstanceId,
    );

    // win32 (CAN-9905): since CAN-5771 D19 Windows main is the proven peer of
    // the daemon it spawned, so the daemon grants it the worktree reads and
    // the route sends them there too.
    mockPlatform = 'win32';
    route.resetDaemonWorktreeReadsForTests();
    mockGet.mockClear();
    query.mockClear();
    inProcess.mockClear();
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toEqual(summary);
    expect(inProcess).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith('core.worktree.summary.get', {
      workspaceId: 'proj-1',
      worktreeId: 'wt-1',
    });

    // Attached, not spawned: a Windows desktop that did not spawn the daemon
    // sends no peer proof, so the peer-only reads are not advertised (only the
    // W5 list and get, which any same-user peer gets). Every peer-only read
    // stays in process before the send; nothing reaches the daemon.
    route.resetDaemonWorktreeReadsForTests();
    mockGet.mockClear();
    query.mockClear();
    inProcess.mockClear();
    batchInProcess.mockClear();
    summaryInProcess.mockClear();
    mockGet.mockResolvedValue(
      makeSession(query, ['core.worktree.list', 'core.worktree.get']),
    );
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toBeNull();
    expect(inProcess).toHaveBeenCalledTimes(1);
    await expect(
      route.readWorktreeSummaryBatchInDaemon(
        [{ projectId: 'proj-1', worktreeId: 'wt-1' }],
        batchInProcess,
      ),
    ).resolves.toEqual({});
    expect(batchInProcess).toHaveBeenCalledTimes(1);
    await expect(
      route.readWorktreeBaseBranchInDaemon({
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
      }),
    ).resolves.toBeNull();
    await expect(
      wrappedSummary.queries?.['core.summary.get']?.(
        { scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' } },
        { caller: windowCaller() } as never,
      ),
    ).resolves.toMatchObject({ state: 'missing' });
    expect(summaryInProcess).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  it('falls back to in-process on unreachable daemon, lapsed lease, and capability_unavailable, and keeps non-fallback refusals', async () => {
    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('dial failed'), 'connect_timeout'),
    );
    const inProcess = jest.fn(() => Promise.resolve(null));
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toBeNull();
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'connect_timeout',
    );

    // Lapsed lease falls back to in-process.
    const leaseError = new CanopyClientError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
    mockGet.mockResolvedValueOnce(
      makeSession(jest.fn().mockRejectedValueOnce(leaseError)),
    );
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toBeNull();
    expect(inProcess).toHaveBeenCalledTimes(2);

    // Manifest missing the operation falls back without sending.
    const unadvertisedQuery = jest.fn();
    mockGet.mockResolvedValueOnce(makeSession(unadvertisedQuery, []));
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).resolves.toBeNull();
    expect(unadvertisedQuery).not.toHaveBeenCalled();
    expect(inProcess).toHaveBeenCalledTimes(3);

    // capability_unavailable falls back cleanly without marking unreachable.
    const capError = new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'Summary exceeds daemon protocol limits.',
      retry: { kind: 'never' },
    });
    mockGet.mockResolvedValueOnce(
      makeSession(jest.fn().mockRejectedValueOnce(capError)),
    );
    const batchInProcess = jest.fn(() =>
      Promise.resolve({ 'proj-1/wt-1': null }),
    );
    await expect(
      route.readWorktreeSummaryBatchInDaemon(
        [{ projectId: 'proj-1', worktreeId: 'wt-1' }],
        batchInProcess,
      ),
    ).resolves.toEqual({ 'proj-1/wt-1': null });
    expect(batchInProcess).toHaveBeenCalledTimes(1);
    expect(mockNoteFallback).toHaveBeenCalledTimes(1);

    // Oversized batch (>500) falls back to in-process without contacting daemon.
    mockGet.mockClear();
    const oversizedBatch = Array.from({ length: 501 }, (_, i) => ({
      projectId: 'proj-1',
      worktreeId: `wt-${i}`,
    }));
    await expect(
      route.readWorktreeSummaryBatchInDaemon(oversizedBatch, batchInProcess),
    ).resolves.toEqual({ 'proj-1/wt-1': null });
    expect(batchInProcess).toHaveBeenCalledTimes(2);
    expect(mockGet).not.toHaveBeenCalled();

    // Non-fallback refusal is propagated as CanopyOperationError by default,
    // and falls back when onUnexpectedError is supplied (without catching
    // errors thrown by inProcess itself).
    const permError = new CanopyClientError({
      kind: 'permission_denied',
      message: 'Denied',
      retry: { kind: 'never' },
    });
    mockGet.mockResolvedValueOnce(
      makeSession(jest.fn().mockRejectedValueOnce(permError)),
    );
    await expect(
      route.readWorktreeSummaryInDaemon('proj-1', 'wt-1', inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });

    const onUnexpected = jest.fn();
    mockGet.mockResolvedValueOnce(
      makeSession(jest.fn().mockRejectedValueOnce(permError)),
    );
    await expect(
      route.readWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        inProcess,
        onUnexpected,
      ),
    ).resolves.toBeNull();
    expect(onUnexpected).toHaveBeenCalledTimes(1);

    mockPlatform = 'win32';
    const failingInProcess = jest.fn(() =>
      Promise.reject(new Error('local-disk-failure')),
    );
    await expect(
      route.readWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        failingInProcess,
        onUnexpected,
      ),
    ).rejects.toThrow('local-disk-failure');
    expect(failingInProcess).toHaveBeenCalledTimes(1);
    expect(onUnexpected).toHaveBeenCalledTimes(1);
  });

  // CAN-9913 PR 7.9n: worktree:diff-stats reads its tracked base branch
  // (IPC_CHANNELS.worktreeDiffStats -> core.worktree.baseBranch.get) with no
  // in-process outage fallback. A latched or unreachable daemon, a lost
  // session or a lapsed lease refuses as unavailable; only a daemon that does
  // not serve the read to this peer answers null (read in process).
  it('fails worktree:diff-stats base-branch reads closed on a latched or unreachable daemon or lapsed lease, keeps unadvertised, capability_unavailable and permission_denied in process, and propagates typed refusals', async () => {
    const params = { workspaceId: 'proj-1', worktreeId: 'wt-1' };
    const unavailable = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };

    for (const os of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform = os;
      route.resetDaemonWorktreeReadsForTests();
      mockGet.mockReset();
      mockNoteFallback.mockReset();

      // Latched: refused before any send.
      mockLatched = true;
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).rejects.toMatchObject(unavailable);
      expect(mockGet).not.toHaveBeenCalled();
      mockLatched = false;

      // Unreachable on connect: refused, and the outage is still noted.
      mockGet.mockRejectedValueOnce(
        markUnreachable(new Error('dial failed'), 'connect_timeout'),
      );
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).rejects.toMatchObject(unavailable);
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'worktree_reads',
        'connect_timeout',
      );

      // Host setup failure: refused.
      mockFilesContext.mockRejectedValueOnce(new Error('no data root'));
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).rejects.toMatchObject(unavailable);
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'worktree_reads',
        'host_unavailable',
      );

      // Lapsed lease: refused.
      mockGet.mockResolvedValueOnce(
        makeSession(
          jest.fn().mockRejectedValueOnce(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).rejects.toMatchObject(unavailable);

      // Unadvertised (older daemon / attached peer): null, nothing sent.
      const unadvertised = jest.fn();
      mockGet.mockResolvedValueOnce(
        makeSession(unadvertised, ['core.worktree.list']),
      );
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).resolves.toBeNull();
      expect(unadvertised).not.toHaveBeenCalled();

      // capability_unavailable and permission_denied: null (read in process).
      for (const kind of [
        'capability_unavailable',
        'permission_denied',
      ] as const) {
        mockGet.mockResolvedValueOnce(
          makeSession(
            jest.fn().mockRejectedValueOnce(
              new CanopyClientError({
                kind,
                message: kind,
                retry: { kind: 'never' },
              }),
            ),
          ),
        );
        await expect(
          route.readWorktreeBaseBranchInDaemon(params),
        ).resolves.toBeNull();
      }

      // A typed daemon answer propagates unchanged as a CanopyOperationError.
      mockGet.mockResolvedValueOnce(
        makeSession(
          jest.fn().mockRejectedValueOnce(
            new CanopyClientError({
              kind: 'not_found',
              code: 'core.worktree.notFound',
              message: 'Worktree not found.',
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      await expect(
        route.readWorktreeBaseBranchInDaemon(params),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', code: 'core.worktree.notFound' },
      });
    }

    // An id the daemon cannot hold never reaches it, even when it is latched.
    mockLatched = true;
    mockGet.mockReset();
    await expect(
      route.readWorktreeBaseBranchInDaemon({
        workspaceId: '../not-an-id',
        worktreeId: 'wt-1',
      }),
    ).resolves.toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

import type * as WorktreeActivityRouteModule from '../../lib/daemon-worktree-activity-route';

describe('daemon worktree activity route (CAN-9912)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  let mockLatched = false;
  let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';

  let route: typeof WorktreeActivityRouteModule;
  let access: typeof MemoryReadsAccessModule;
  let health: typeof MemoryReadsHealthModule;
  let platform: typeof MemoryReadsPlatformModule;
  let CanopyClientError: typeof MemoryReadsClientModule.CanopyClientError;
  let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      access = await import('../electron-daemon-access');
      health = await import('../electron-daemon-health');
      platform = await import('@canopy/core-platform');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-worktree-activity-route');
    });
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({ authorityId: 'daemon-auth' });
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    route.resetDaemonWorktreeActivitySessionForTests();
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => mockFilesContext() as never),
      jest.spyOn(health, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => mockLatched,
            setConsumerEnabled: mockSetConsumerEnabled,
            noteFallback: mockNoteFallback,
          }) as unknown as ReturnType<typeof health.getElectronDaemonHealth>,
      ),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => mockPlatform),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    route.resetDaemonWorktreeActivitySessionForTests();
  });

  function makeSession(
    queryImpl: jest.Mock,
    advertised: readonly string[] = ['core.worktree.activityEntities.list'],
  ): {
    client: {
      signal: AbortSignal;
      manifest: { has: (_section: string, name: string) => boolean };
      query: jest.Mock;
    };
  } {
    const ops = new Set(advertised);
    return {
      client: {
        signal: new AbortController().signal,
        manifest: {
          has: (_section: string, name: string): boolean => ops.has(name),
        },
        query: queryImpl,
      },
    };
  }

  it('routes worktree:activity-entities (IPC_CHANNELS.worktreeActivityEntities) to core.worktree.activityEntities.list on darwin, linux, and win32 and keeps sentinel/viewer scopes in process', async () => {
    expect(route.DAEMON_WORKTREE_ACTIVITY_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    const daemonEntities = [
      {
        entityType: 'plan' as const,
        localId: 'plan-1',
        parentLocalId: 'proj-1:wt-1',
        payload: { planId: 'plan-1', title: 'From daemon' },
      },
    ];
    const query = jest.fn().mockResolvedValue({ entities: daemonEntities });
    const inProcess = jest.fn(() => Promise.resolve([]));

    for (const os of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform = os;
      mockGet.mockResolvedValueOnce(makeSession(query));
      await expect(
        route.readWorktreeActivityEntitiesInDaemon(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            summaryGenerating: true,
          },
          inProcess,
        ),
      ).resolves.toEqual(daemonEntities);
    }
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(
      'core.worktree.activityEntities.list',
      {
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
        summaryGenerating: true,
      },
    );
    expect(inProcess).not.toHaveBeenCalled();

    // Viewer and sentinel workspaces stay in process without contacting daemon.
    mockGet.mockClear();
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'shared-container-viewer', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).resolves.toEqual([]);
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'plan-explore-chat', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).resolves.toEqual([]);
    expect(inProcess).toHaveBeenCalledTimes(2);
    expect(mockGet).not.toHaveBeenCalled();

    // A latched daemon is refused as unavailable, without asking it or
    // reading in process.
    mockLatched = true;
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(inProcess).toHaveBeenCalledTimes(2);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('throws unavailable on an unreachable daemon or lapsed lease, falls back on unadvertised manifest, capability_unavailable, and permission_denied, and propagates invalid_argument', async () => {
    const fallbackEntities = [
      {
        entityType: 'worktree_summary' as const,
        localId: 'wt-1',
        parentLocalId: 'proj-1:wt-1',
        payload: { title: 'Fallback' },
      },
    ];
    const inProcess = jest.fn(() => Promise.resolve(fallbackEntities));

    // Unreachable daemon notes the outage and runs nothing in process.
    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('dial failed'), 'connect_timeout'),
    );
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'worktree_activity',
      'connect_timeout',
    );
    expect(inProcess).not.toHaveBeenCalled();

    // Lapsed lease is refused as unavailable.
    mockGet.mockResolvedValueOnce(
      makeSession(
        jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      ),
    );
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(inProcess).not.toHaveBeenCalled();

    // Unadvertised manifest falls back without sending.
    const unadvertisedQuery = jest.fn();
    mockGet.mockResolvedValueOnce(makeSession(unadvertisedQuery, []));
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).resolves.toEqual(fallbackEntities);
    expect(unadvertisedQuery).not.toHaveBeenCalled();

    // Non-proven attached peer (permission_denied) and capability_unavailable fall back cleanly.
    for (const kind of [
      'permission_denied',
      'capability_unavailable',
    ] as const) {
      mockGet.mockResolvedValueOnce(
        makeSession(
          jest.fn().mockRejectedValueOnce(
            new CanopyClientError({
              kind,
              message: 'Refused',
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      await expect(
        route.readWorktreeActivityEntitiesInDaemon(
          { workspaceId: 'proj-1', worktreeId: 'wt-1' },
          inProcess,
        ),
      ).resolves.toEqual(fallbackEntities);
    }
    expect(inProcess).toHaveBeenCalledTimes(3);

    // Non-fallback domain refusal (invalid_argument) propagates as CanopyOperationError.
    mockGet.mockResolvedValueOnce(
      makeSession(
        jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'invalid_argument',
            message: 'Invalid id',
            retry: { kind: 'never' },
          }),
        ),
      ),
    );
    await expect(
      route.readWorktreeActivityEntitiesInDaemon(
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(inProcess).toHaveBeenCalledTimes(3);
  });

  it('routes activity:file-diff, activity:turn-file-diff, and activity:read-workflow-run on darwin, linux, and win32 and fails closed on outages', async () => {
    const diffReply = {
      oldValue: 'old',
      newValue: 'new',
      truncated: false,
      binary: false,
    };
    const runReply = {
      run: {
        runId: 'wf_1',
        status: 'completed',
        phases: [],
        agents: [],
      },
    };
    const fallbackDiff = jest.fn(() =>
      Promise.resolve({
        oldValue: 'fallback',
        newValue: 'fallback',
        truncated: false,
        binary: false,
      }),
    );
    const fallbackRun = jest.fn(() => Promise.resolve(null));

    const ops = [
      'core.worktree.activityFileDiff.get',
      'core.worktree.activityTurnFileDiff.get',
      'core.worktree.activityWorkflowRun.read',
    ];
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform = os;
      const diffQuery = jest.fn().mockResolvedValue(diffReply);
      mockGet.mockResolvedValueOnce(makeSession(diffQuery, ops));
      await expect(
        route.readActivityFileDiffInDaemon(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            filePath: 'src/a.ts',
            source: 'uncommitted',
          },
          fallbackDiff,
        ),
      ).resolves.toEqual(diffReply);
      expect(diffQuery).toHaveBeenCalledWith(
        'core.worktree.activityFileDiff.get',
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          source: 'uncommitted',
        },
      );

      const turnQuery = jest.fn().mockResolvedValue(diffReply);
      mockGet.mockResolvedValueOnce(makeSession(turnQuery, ops));
      await expect(
        route.readActivityTurnFileDiffInDaemon(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            filePath: 'src/a.ts',
            startTree: 'a'.repeat(40),
            endTree: 'b'.repeat(40),
          },
          fallbackDiff,
        ),
      ).resolves.toEqual(diffReply);
      expect(turnQuery).toHaveBeenCalledWith(
        'core.worktree.activityTurnFileDiff.get',
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          startTree: 'a'.repeat(40),
          endTree: 'b'.repeat(40),
        },
      );

      const workflowQuery = jest.fn().mockResolvedValue(runReply);
      mockGet.mockResolvedValueOnce(makeSession(workflowQuery, ops));
      await expect(
        route.readActivityWorkflowRunInDaemon(
          {
            transcriptDir:
              '/Users/dev/.claude/projects/p/subagents/workflows/wf_1',
            runId: 'wf_1',
          },
          fallbackRun,
        ),
      ).resolves.toEqual(runReply.run);
      expect(workflowQuery).toHaveBeenCalledWith(
        'core.worktree.activityWorkflowRun.read',
        {
          transcriptDir:
            '/Users/dev/.claude/projects/p/subagents/workflows/wf_1',
          runId: 'wf_1',
        },
      );
    }
    expect(fallbackDiff).not.toHaveBeenCalled();
    expect(fallbackRun).not.toHaveBeenCalled();

    // Sentinel scopes keep file diffs in process without daemon contact.
    await expect(
      route.readActivityFileDiffInDaemon(
        {
          workspaceId: 'shared-container-viewer',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          source: 'uncommitted',
        },
        fallbackDiff,
      ),
    ).resolves.toMatchObject({ oldValue: 'fallback' });
    expect(fallbackDiff).toHaveBeenCalledTimes(1);

    // Latched daemon fails closed for all three operations with operation-specific codes.
    mockLatched = true;
    await expect(
      route.readActivityFileDiffInDaemon(
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          source: 'uncommitted',
        },
        fallbackDiff,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.worktree.activityFileDiff.daemonUnavailable',
      },
    });
    await expect(
      route.readActivityTurnFileDiffInDaemon(
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          startTree: 'a'.repeat(40),
          endTree: 'b'.repeat(40),
        },
        fallbackDiff,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.worktree.activityTurnFileDiff.daemonUnavailable',
      },
    });
    await expect(
      route.readActivityWorkflowRunInDaemon(
        {
          transcriptDir:
            '/Users/dev/.claude/projects/p/subagents/workflows/wf_1',
          runId: 'wf_1',
        },
        fallbackRun,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.worktree.activityWorkflowRun.daemonUnavailable',
      },
    });
    expect(fallbackDiff).toHaveBeenCalledTimes(1);
    expect(fallbackRun).not.toHaveBeenCalled();

    // resource_exhausted from workflow run read propagates without triggering unbounded fallback.
    mockLatched = false;
    mockGet.mockResolvedValueOnce(
      makeSession(
        jest.fn().mockRejectedValue(
          new CanopyClientError({
            kind: 'resource_exhausted',
            message: 'Workflow artifact exceeds size limit',
            retry: { kind: 'never' },
          }),
        ),
        ops,
      ),
    );
    await expect(
      route.readActivityWorkflowRunInDaemon(
        {
          transcriptDir:
            '/Users/dev/.claude/projects/p/subagents/workflows/wf_1',
          runId: 'wf_1',
        },
        fallbackRun,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
    expect(fallbackRun).not.toHaveBeenCalled();

    // capability_unavailable falls back cleanly to in-process reader.
    mockGet.mockResolvedValueOnce(
      makeSession(
        jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'Unrecorded checkout',
            retry: { kind: 'never' },
          }),
        ),
        ops,
      ),
    );
    await expect(
      route.readActivityFileDiffInDaemon(
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          filePath: 'src/a.ts',
          source: 'uncommitted',
        },
        fallbackDiff,
      ),
    ).resolves.toMatchObject({ oldValue: 'fallback' });
    expect(fallbackDiff).toHaveBeenCalledTimes(2);
  });

  it('routes activity:read-workflow-agent-transcript to core.worktree.activityWorkflowAgentTranscript.read on darwin, linux, and win32 and fails closed on an outage (CAN-9912)', async () => {
    const op = 'core.worktree.activityWorkflowAgentTranscript.read';
    const transcriptDir =
      '/Users/dev/.claude/projects/p/s/subagents/workflows/wf_1';
    const reply = {
      lines: ['{"type":"user"}', '{"type":"assistant"}'],
      truncated: true,
      initialPrompt: 'Review the diff',
    };
    const inProcess = jest.fn(() =>
      Promise.resolve({ lines: ['in-process'] as string[] }),
    );

    for (const os of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform = os;
      const query = jest.fn().mockResolvedValue(reply);
      mockGet.mockResolvedValueOnce(makeSession(query, [op]));
      await expect(
        route.readActivityWorkflowAgentTranscriptInDaemon(
          { transcriptDir, agentId: 'agent_1' },
          inProcess,
        ),
      ).resolves.toEqual(reply);
      expect(query).toHaveBeenCalledWith(op, {
        transcriptDir,
        agentId: 'agent_1',
      });
    }
    expect(inProcess).not.toHaveBeenCalled();

    // An older daemon that does not advertise the read: in process.
    mockGet.mockResolvedValueOnce(makeSession(jest.fn(), []));
    await expect(
      route.readActivityWorkflowAgentTranscriptInDaemon(
        { transcriptDir, agentId: 'agent_1' },
        inProcess,
      ),
    ).resolves.toEqual({ lines: ['in-process'] });
    expect(inProcess).toHaveBeenCalledTimes(1);

    // Unreachable: refused with this read's code, nothing in process.
    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('dial failed'), 'connect_timeout'),
    );
    await expect(
      route.readActivityWorkflowAgentTranscriptInDaemon(
        { transcriptDir, agentId: 'agent_1' },
        inProcess,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.worktree.activityWorkflowAgentTranscript.daemonUnavailable',
      },
    });

    // Latched: refused before any session.
    mockLatched = true;
    await expect(
      route.readActivityWorkflowAgentTranscriptInDaemon(
        { transcriptDir, agentId: 'agent_1' },
        inProcess,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.worktree.activityWorkflowAgentTranscript.daemonUnavailable',
      },
    });
    mockLatched = false;

    // A path refusal propagates; it never reopens the path in process.
    mockGet.mockResolvedValueOnce(
      makeSession(
        jest.fn().mockRejectedValue(
          new CanopyClientError({
            kind: 'invalid_argument',
            message: 'workflow path must be under an allowed directory',
            retry: { kind: 'never' },
          }),
        ),
        [op],
      ),
    );
    await expect(
      route.readActivityWorkflowAgentTranscriptInDaemon(
        { transcriptDir, agentId: 'agent_1' },
        inProcess,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'R5 surfaces a diff reply over the daemon wire cap and never runs the legacy in-process Git reader (%s)',
    async (host) => {
      mockPlatform = host;
      const ops = [
        'core.worktree.activityFileDiff.get',
        'core.worktree.activityTurnFileDiff.get',
      ];
      const overCap = (): InstanceType<typeof CanopyClientError> =>
        new CanopyClientError({
          kind: 'resource_exhausted',
          message: 'The activity file diff reply exceeds daemon wire limits.',
          retry: { kind: 'never' },
        });
      const legacy = jest.fn(() =>
        Promise.resolve({
          oldValue: 'legacy',
          newValue: 'legacy',
          truncated: false,
          binary: false,
        }),
      );
      mockGet.mockResolvedValueOnce(
        makeSession(jest.fn().mockRejectedValue(overCap()), ops),
      );
      await expect(
        route.readActivityFileDiffInDaemon(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            filePath: 'a.png',
            source: 'combined',
          },
          legacy,
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'resource_exhausted', retry: { kind: 'never' } },
      });
      mockGet.mockResolvedValueOnce(
        makeSession(jest.fn().mockRejectedValue(overCap()), ops),
      );
      await expect(
        route.readActivityTurnFileDiffInDaemon(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            filePath: 'a.png',
            startTree: 'a'.repeat(40),
            endTree: 'b'.repeat(40),
          },
          legacy,
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'resource_exhausted', retry: { kind: 'never' } },
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(mockNoteFallback).not.toHaveBeenCalled();
    },
  );
});

import type * as PluginReadRouteModule from '../../lib/daemon-plugin-read-route';

describe('daemon plugin read route (CAN-3166 S8)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  const mockLoadAccountMcpRefConnections = jest.fn<
    Promise<unknown[] | null>,
    [unknown]
  >();
  const mockProjectDaemonLoadedMarketplaces = jest.fn<
    ReturnType<
      typeof CatalogPluginServiceModule.projectDaemonLoadedMarketplaces
    >,
    Parameters<
      typeof CatalogPluginServiceModule.projectDaemonLoadedMarketplaces
    >
  >();
  const mockResourceContextEnabled = jest.fn<boolean, []>();
  const mockReadCollectionIndex = jest.fn<
    Promise<{ collections: { id: string }[] }>,
    []
  >();
  const mockFilterStoredSkillContexts = jest.fn<
    Promise<unknown[]>,
    [unknown[]]
  >();
  const mockManagedKeys = new Map<
    string,
    PluginReadServiceModule.ManagedPluginCatalogEntry
  >();
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const mockRefreshStates: { running: boolean; generation: number }[] = [];
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '../../mcp/account-catalog',
    '../../plugins/plugin-service',
    '../../lib/resource-context',
    '../../collections/collection-store',
    '../../skills/skill-install-context',
    '@canopy/core-platform',
  ];

  let route: typeof PluginReadRouteModule;
  let projectDaemonPluginCatalog: typeof PluginReadRowsModule.projectDaemonPluginCatalog;
  let catalogStore: typeof PluginCatalogStoreModule;
  let pluginService: typeof CatalogPluginServiceModule;
  let paths: typeof CatalogPathsModule;
  let mutationHost: typeof CatalogMutationHostModule;
  let logging: typeof CatalogLoggingModule;
  let CanopyClientError: typeof CatalogClientModule.CanopyClientError;
  let markUnreachable: typeof CatalogConnectionModule.markUnreachable;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (...args: unknown[]): void => {
          mockSetConsumerEnabled(...args);
        },
        isLatched: (): boolean => mockLatched,
        noteFallback: (...args: unknown[]): void => {
          mockNoteFallback(...args);
        },
      }),
    }));
    jest.doMock('../../mcp/account-catalog', () => ({
      ACCOUNT_MCP_REF_LOADER_WAIT: 250,
      loadAccountMcpRefConnections: (
        waitMs: unknown,
      ): Promise<unknown[] | null> => mockLoadAccountMcpRefConnections(waitMs),
    }));
    // Lazy imports run outside isolateModulesAsync. Share the actual module
    // and spy on its exports so an earlier suite's cached mock cannot bypass
    // these projections, without loading another complete backend graph.
    pluginService = jest.requireActual<typeof CatalogPluginServiceModule>(
      '../../plugins/plugin-service',
    );
    jest.doMock('../../plugins/plugin-service', () => pluginService);
    jest.doMock('../../lib/resource-context', () => ({
      resourceContextEnabled: (): boolean => mockResourceContextEnabled(),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      readCollectionIndex: (): Promise<{ collections: { id: string }[] }> =>
        mockReadCollectionIndex(),
    }));
    jest.doMock('../../skills/skill-install-context', () => ({
      filterStoredSkillContexts: (rows: unknown[]): Promise<unknown[]> =>
        mockFilterStoredSkillContexts(rows),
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
      catalogStore = await import('../../plugins/plugin-catalog-store');
      paths = await import('../../lib/paths');
      mutationHost = await import('../core-catalog-mutation-host');
      logging = await import('../../lib/main-process-logging');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-plugin-read-route');
      ({ projectDaemonPluginCatalog } =
        await import('../../services/catalog-account-mcp-rows'));
    });
    jest.dontMock('../../plugins/plugin-service');
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLoadAccountMcpRefConnections.mockReset();
    mockLoadAccountMcpRefConnections.mockResolvedValue([]);
    mockProjectDaemonLoadedMarketplaces.mockReset();
    mockProjectDaemonLoadedMarketplaces.mockImplementation((cache) =>
      Promise.resolve({ success: true, data: cache }),
    );
    mockResourceContextEnabled.mockReset();
    mockResourceContextEnabled.mockReturnValue(false);
    mockReadCollectionIndex.mockReset();
    mockReadCollectionIndex.mockResolvedValue({ collections: [] });
    mockFilterStoredSkillContexts.mockReset();
    mockFilterStoredSkillContexts.mockImplementation((rows) =>
      Promise.resolve(rows),
    );
    mockManagedKeys.clear();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockDataDir = '/data';
    mockRefreshStates.length = 0;
    mockFilesContext.mockResolvedValue({
      authorityId: 'local-authority',
      canonicalDataRoot: '/data',
    });
    spies.push(
      jest
        .spyOn(pluginService, 'projectDaemonLoadedMarketplaces')
        .mockImplementation(mockProjectDaemonLoadedMarketplaces),
      jest
        .spyOn(pluginService, 'readActiveManagedPluginEntries')
        .mockImplementation(() => Promise.resolve(mockManagedKeys)),
      jest.spyOn(paths, 'getDataDir').mockImplementation(() => mockDataDir),
      jest
        .spyOn(mutationHost, 'catalogRefreshState')
        .mockImplementation(
          () => mockRefreshStates.shift() ?? { running: false, generation: 1 },
        ),
      jest
        .spyOn(logging, 'logMainProcessWarn')
        .mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    while (spies.length > 0) spies.pop()?.mockRestore();
  });

  it('rechecks managed portable selections and enable refs before accepting stale matches', async () => {
    const controller = new AbortController();
    const staleRef = {
      type: 'claude_plugin' as const,
      marketplace: { type: 'builtin' as const, id: 'app' as const },
      plugin_name: 'removed-builtin',
    };
    const selections = {
      collectionIds: [],
      skillRefs: [],
      mcpServerRefs: [],
      pluginRefs: [
        { marketplaceId: 'builtin/app', pluginName: 'removed-builtin' },
      ],
    };
    const query = jest.fn((op: string) =>
      Promise.resolve(
        op === 'core.catalog.plugin.portableRefs.resolve'
          ? { selections, unresolved: [] }
          : { ref: staleRef },
      ),
    );
    mockGet.mockResolvedValue({ client: { signal: controller.signal, query } });
    const fallbackRefs = jest.fn(() =>
      Promise.resolve({
        success: true,
        data: { selections: { ...selections, pluginRefs: [] }, unresolved: [] },
      }),
    );
    const fallbackEnable = jest.fn(() =>
      Promise.resolve({ success: true, data: null }),
    );
    await route.resolvePortablePluginRefsInDaemon(
      { refs: [staleRef] },
      fallbackRefs,
    );
    await route.resolvePortableEnableRefInDaemon(
      {
        enableRef: {
          kind: 'plugin',
          marketplaceId: 'builtin/app',
          pluginName: 'removed-builtin',
        },
      },
      fallbackEnable,
    );
    expect(fallbackRefs).toHaveBeenCalledTimes(1);
    expect(fallbackEnable).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['new-codex', 'unavailable', true, 'builtin/app'],
    ['removed-codex', 'installed', false, 'builtin/app'],
    ['new-codex-mixed-case', 'unavailable', true, 'BUILTIN/APP'],
    ['removed-codex-mixed-case', 'installed', false, 'BUILTIN/APP'],
  ] as const)(
    'reconciles managed Codex recommendation %s',
    async (name, state, present, marketplaceId) => {
      if (present)
        mockManagedKeys.set(`builtin/app/${name}`, {
          name,
          description: '',
          marketplaceName: 'Built-in',
          claudeSupported: true,
          codexSupported: true,
        });
      const controller = new AbortController();
      const query = jest.fn(() =>
        Promise.resolve({
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          scopeLabel: 'Project worktree',
          items: [
            {
              ref: {
                type: 'codex_plugin',
                marketplace: { type: 'codex-builtin', id: marketplaceId },
                plugin_name: name,
              },
              installState: state,
            },
          ],
          promptItems: [],
        }),
      );
      mockGet.mockResolvedValue({
        client: { signal: controller.signal, query },
      });
      const fallback = jest.fn(() =>
        Promise.resolve({
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          scopeLabel: 'Project worktree',
          sourcePath: '/data/canopy.json',
          items: [],
          promptItems: [],
          requirements: [],
        }),
      );
      await route.inspectRecommendedPluginsInDaemon(
        { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        fallback,
      );
      expect(fallback).toHaveBeenCalledTimes(1);
    },
  );

  describe('a managed plugin the daemon snapshot no longer matches (CAN-9911)', () => {
    type DaemonPluginRow =
      PluginReadProtocolModule.CatalogPluginCatalogListResult['plugins'][number];
    type DaemonHarnessCompatibility = NonNullable<
      DaemonPluginRow['harnessCompatibility']
    >;
    type DaemonPluginDriftOverride = Partial<
      Pick<
        DaemonPluginRow,
        | 'claudeSupported'
        | 'codexSupported'
        | 'name'
        | 'description'
        | 'marketplaceName'
      >
    > & {
      harnessCompatibility?: DaemonHarnessCompatibility | null;
    };

    const compatibility = (
      cursor: 'full' | 'native',
    ): DaemonHarnessCompatibility => ({
      version: 1,
      rulesVersion: 1,
      harnesses: {
        claude: { level: 'native' },
        cursor: { level: cursor },
        copilot: { level: 'partial', missing: ['hooks'] },
        opencode: { level: 'unsupported', reason: 'no_conversion' },
      },
    });
    const current: PluginReadServiceModule.ManagedPluginCatalogEntry = {
      name: 'drift-plugin',
      description: 'Current description',
      marketplaceName: 'Built-in',
      claudeSupported: true,
      codexSupported: true,
      harnessCompatibility: {
        version: 1,
        rulesVersion: 1,
        harnesses: {
          claude: { level: 'native' },
          cursor: { level: 'full' },
          copilot: { level: 'partial', missing: ['hooks'] },
          opencode: { level: 'unsupported', reason: 'no_conversion' },
        },
      },
    };
    const buildDaemonRow = (
      override: DaemonPluginDriftOverride = {},
    ): DaemonPluginRow => {
      const { harnessCompatibility: compatOverride, ...rest } = override;
      const nextCompat =
        compatOverride === undefined
          ? compatibility('full')
          : compatOverride === null
            ? undefined
            : compatOverride;
      return {
        marketplaceId: 'builtin/app',
        pluginName: 'drift-plugin',
        name: rest.name ?? 'drift-plugin',
        description: rest.description ?? 'Current description',
        marketplaceName: rest.marketplaceName ?? 'Built-in',
        claudeSupported: rest.claudeSupported ?? true,
        codexSupported: rest.codexSupported ?? true,
        ...(nextCompat !== undefined
          ? { harnessCompatibility: nextCompat }
          : {}),
      };
    };
    const listResult = (
      row: DaemonPluginRow,
    ): PluginReadProtocolModule.CatalogPluginCatalogListResult => ({
      collections: [],
      skills: [],
      plugins: [row],
      mcpServers: [],
      deviceMcpServerIds: [],
    });

    beforeEach(() => {
      mockManagedKeys.set('builtin/app/drift-plugin', current);
    });

    it('serves the snapshot while every projected field matches the bundle', async () => {
      const projected = await projectDaemonPluginCatalog(
        listResult(buildDaemonRow()),
      );
      expect(projected?.plugins).toEqual([
        {
          marketplaceId: 'builtin/app',
          pluginName: 'drift-plugin',
          name: 'drift-plugin',
          description: 'Current description',
          marketplaceName: 'Built-in',
          claudeSupported: true,
          codexSupported: true,
          harnessCompatibility: current.harnessCompatibility,
        },
      ]);
    });

    it.each<[string, DaemonPluginDriftOverride]>([
      ['Claude support', { claudeSupported: false }],
      ['Codex support', { codexSupported: false }],
      ['name', { name: 'Renamed plugin' }],
      ['description', { description: 'Stale description' }],
      ['marketplace name', { marketplaceName: 'Old marketplace' }],
      [
        'harness compatibility',
        { harnessCompatibility: compatibility('native') },
      ],
      [
        'harness compatibility the bundle gained that the snapshot lacks',
        { harnessCompatibility: null },
      ],
    ])('falls back to the local reader when %s drifts', async (_, stale) => {
      await expect(
        projectDaemonPluginCatalog(listResult(buildDaemonRow(stale))),
      ).resolves.toBeNull();
    });

    it('falls back when a newer bundle removed harness compatibility the snapshot still carries', async () => {
      mockManagedKeys.set('builtin/app/drift-plugin', {
        ...current,
        harnessCompatibility: undefined,
      });
      await expect(
        projectDaemonPluginCatalog(listResult(buildDaemonRow())),
      ).resolves.toBeNull();
    });
  });

  it('captures the catalog validator before the daemon reads and invalidates it on a concurrent publication', async () => {
    const controller = new AbortController();
    const query = jest.fn(() => {
      catalogStore.notePluginCatalogEffects();
      return Promise.resolve({
        needsRefresh: false,
        cache: {
          version: 2,
          lastRefreshed: '2026-12-10T00:00:00Z',
          marketplaces: [],
        },
      });
    });
    mockGet.mockResolvedValue({ client: { signal: controller.signal, query } });
    await route.loadPluginMarketplacesInDaemon(undefined, () =>
      Promise.resolve({ success: false }),
    );
    expect(query).toHaveBeenCalledWith(
      'core.catalog.plugin.marketplaces.load',
      {},
    );
    expect(mockProjectDaemonLoadedMarketplaces).toHaveBeenCalledTimes(1);
    const isCurrent = mockProjectDaemonLoadedMarketplaces.mock.calls[0]?.[1];
    expect(typeof isCurrent).toBe('function');
    expect(isCurrent?.()).toBe(false);
  });

  it('routes selected macOS/Linux reads to the daemon, projects portable component targets, enriches hosted MCP rows, and forwards load progress', async () => {
    // Covers IPC channels: plugins:load, plugins:loadCacheOnly, plugins:read-component,
    // plugins:preview-manifest, plugins:resolve-portable-refs,
    // plugins:resolve-portable-enable-ref, plugin-catalog:list,
    // recommended-plugins:inspect, and plugins:operation-progress.
    expect(route.DAEMON_PLUGIN_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const controller = new AbortController();
    const progressSent = {
      operation: 'load' as const,
      status: 'running' as const,
      message: 'Reading cached marketplaces...',
    };
    mockLoadAccountMcpRefConnections.mockResolvedValue([
      {
        id: 'conn-1',
        kind: 'CURATED',
        serverKey: 'linear',
        configId: 'cfg-linear-1',
        displayName: 'Linear',
        accountLabel: 'Work',
        status: 'CONNECTED',
        enabled: true,
        isDefault: true,
      },
      {
        id: 'conn-2',
        kind: 'CURATED',
        serverKey: 'linear',
        configId: 'cfg-linear-2',
        displayName: 'Linear',
        accountLabel: 'Personal',
        status: 'CONNECTED',
        enabled: true,
        isDefault: false,
      },
      // Suppressed because `device-only-connector` is listed in deviceMcpServerIds.
      {
        id: 'conn-3',
        kind: 'CURATED',
        serverKey: 'device-only-connector',
        configId: 'cfg-dev-1',
        displayName: 'Device Only',
        accountLabel: 'A',
        status: 'CONNECTED',
      },
      {
        id: 'conn-4',
        kind: 'CURATED',
        serverKey: 'device-only-connector',
        configId: 'cfg-dev-2',
        displayName: 'Device Only',
        accountLabel: 'B',
        status: 'CONNECTED',
      },
    ]);
    const query = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.catalog.plugin.marketplaces.load') {
        return Promise.resolve({
          needsRefresh: false,
          cache: {
            version: 2,
            lastRefreshed: '2026-12-10T00:00:00Z',
            marketplaces: [],
          },
        });
      }
      if (op === 'core.catalog.plugin.marketplaces.loadCacheOnly') {
        return Promise.resolve({
          cache: {
            version: 2,
            lastRefreshed: '2026-12-10T00:00:00Z',
            marketplaces: [],
          },
        });
      }
      if (op === 'core.catalog.plugin.component.read') {
        return Promise.resolve({
          frontmatter: { name: 'check' },
          body: 'Body',
        });
      }
      if (op === 'core.catalog.plugin.manifest.preview') {
        return Promise.resolve({
          ok: true,
          preview: {
            skills: [],
            commands: [],
            agents: [],
            hooks: false,
            mcpServers: false,
            mcpServerNames: [],
          },
        });
      }
      if (op === 'core.catalog.plugin.portableRefs.resolve') {
        return Promise.resolve({
          selections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
          },
          unresolved: [],
        });
      }
      if (op === 'core.catalog.plugin.portableEnableRef.resolve') {
        return Promise.resolve({
          ref: {
            type: 'claude_plugin',
            marketplace: { type: 'github', repo: 'acme/tools' },
            plugin_name: 'p',
          },
        });
      }
      if (op === 'core.catalog.plugin.catalog.list') {
        return Promise.resolve({
          collections: [
            {
              id: 'col-allowed',
              name: 'Allowed',
              description: 'Visible',
              skillCount: 0,
              pluginCount: 0,
              mcpServerCount: 0,
            },
            {
              id: 'col-restricted',
              name: 'Restricted',
              description: 'Hidden for switched org',
              skillCount: 0,
              pluginCount: 0,
              mcpServerCount: 0,
            },
          ],
          skills: [
            {
              sourceId: 'github:acme:tools',
              skillName: 'allowed-skill',
              name: 'allowed-skill',
              description: 'Visible skill',
              source: 'acme/tools',
            },
            {
              sourceId: 'github:other:org',
              skillName: 'restricted-skill',
              name: 'restricted-skill',
              description: 'Hidden skill',
              source: 'other/org',
            },
          ],
          plugins: [],
          mcpServers: [
            {
              serverId: 'local-docs',
              configId: 'cfg-1',
              serverName: 'Docs',
              configName: 'Default',
              description: 'Local docs',
              transport: 'http',
            },
          ],
          deviceMcpServerIds: ['local-docs', 'device-only-connector'],
        });
      }
      if (op === 'core.catalog.plugin.recommended.inspect') {
        return Promise.resolve({
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          scopeLabel: 'Project worktree',
          sourceFileName: 'unstoppable-code.json',
          items: [],
          promptItems: [],
          requirements: [],
        });
      }
      return Promise.reject(new Error(`unexpected op ${op}`));
    });
    const closeStream = jest.fn();
    const openStream = jest.fn(() =>
      Promise.resolve({
        onFrame: (
          listener: (frame: {
            kind: 'item';
            item: { progress: typeof progressSent };
          }) => void,
        ): (() => void) => {
          listener({ kind: 'item', item: { progress: progressSent } });
          return (): void => undefined;
        },
        close: closeStream,
      }),
    );
    mockGet.mockResolvedValue({
      client: { signal: controller.signal, query, openStream },
    });

    const receivedProgress: unknown[] = [];
    const inProcess = jest.fn();
    const loaded = await route.loadPluginMarketplacesInDaemon(
      (progress) => receivedProgress.push(progress),
      inProcess,
    );
    expect(loaded).toEqual({
      success: true,
      data: {
        version: 2,
        lastRefreshed: '2026-12-10T00:00:00Z',
        marketplaces: [],
      },
    });
    expect(mockProjectDaemonLoadedMarketplaces).toHaveBeenCalledTimes(1);
    expect(receivedProgress).toEqual([progressSent]);
    expect(inProcess).not.toHaveBeenCalled();
    expect(openStream).toHaveBeenCalledWith(
      'core.catalog.plugin.operationProgress.events',
      { cursor: null, operation: 'load' },
    );
    expect(closeStream).toHaveBeenCalled();
    expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
      'catalog_plugin_reads',
      true,
    );

    await expect(
      route.loadPluginMarketplacesCacheOnlyInDaemon(inProcess),
    ).resolves.toMatchObject({ success: true });

    // Host adapter projects `/data/plugin-cache/pkg` onto a portable target
    // with no host-local `installLocation` on the wire.
    await expect(
      route.readPluginComponentInDaemon(
        {
          installLocation: '/data/plugin-cache/pkg',
          pluginSourcePath: 'sub',
          componentFile: 'c.md',
        },
        inProcess,
      ),
    ).resolves.toEqual({
      success: true,
      data: { frontmatter: { name: 'check' }, body: 'Body' },
    });
    expect(query).toHaveBeenCalledWith('core.catalog.plugin.component.read', {
      target: {
        kind: 'plugin-cache',
        relativePluginDir: 'pkg/sub',
      },
      componentFile: 'c.md',
    });

    await expect(
      route.previewPluginManifestInDaemon(
        { marketplaceId: 'm', pluginName: 'p' },
        inProcess,
      ),
    ).resolves.toMatchObject({ success: true, data: { ok: true } });
    await expect(
      route.resolvePortablePluginRefsInDaemon({ refs: [] }, inProcess),
    ).resolves.toMatchObject({ success: true });
    await expect(
      route.resolvePortableEnableRefInDaemon(
        { enableRef: { kind: 'plugin', marketplaceId: 'm', pluginName: 'p' } },
        inProcess,
      ),
    ).resolves.toEqual({
      success: true,
      data: {
        type: 'claude_plugin',
        marketplace: { type: 'github', repo: 'acme/tools' },
        plugin_name: 'p',
      },
    });

    // Resource-context authorization filters collections and skills before
    // returning the daemon catalog response.
    mockResourceContextEnabled.mockReturnValue(true);
    mockReadCollectionIndex.mockResolvedValue({
      collections: [{ id: 'col-allowed' }],
    });
    mockFilterStoredSkillContexts.mockImplementation((rows) =>
      Promise.resolve(
        rows.filter(
          (row) =>
            typeof row === 'object' &&
            row !== null &&
            Reflect.get(row, 'name') === 'allowed-skill',
        ),
      ),
    );
    const catalog = await route.listPluginCatalogInDaemon('proj-1', inProcess);
    expect(catalog.collections.map((row) => row.id)).toEqual(['col-allowed']);
    expect(catalog.skills.map((row) => row.skillName)).toEqual([
      'allowed-skill',
    ]);
    expect(catalog.mcpServers.map((row) => row.serverId)).toEqual([
      'local-docs',
      'linear',
      'linear',
    ]);
    expect(query).toHaveBeenCalledWith('core.catalog.plugin.catalog.list', {
      projectId: 'proj-1',
    });
    await expect(
      route.inspectRecommendedPluginsInDaemon(
        { workspaceId: 'ws-1', worktreeId: 'wt-1' },
        inProcess,
      ),
    ).resolves.toMatchObject({
      workspaceId: 'ws-1',
      worktreeId: 'wt-1',
      sourcePath: `${paths.getWorkspaceWorktreeRootRepoDir('ws-1', 'wt-1')}/unstoppable-code.json`,
    });
    expect(inProcess).not.toHaveBeenCalled();

    // Cross-root or unregistered install locations fall back in process rather
    // than sending a host path over the wire.
    const crossRootFallback = jest.fn(() =>
      Promise.resolve({
        success: false as const,
        error: 'Invalid plugin path.',
      }),
    );
    await expect(
      route.readPluginComponentInDaemon(
        {
          installLocation: '/data/plugin-cache/pkg',
          pluginSourcePath: '/elsewhere/other',
          componentFile: 'c.md',
          mode: 'catalog-checkout',
        },
        crossRootFallback,
      ),
    ).resolves.toEqual({ success: false, error: 'Invalid plugin path.' });
    expect(crossRootFallback).toHaveBeenCalledTimes(1);
  });

  it('routes on win32, falls back in process on active refresh, unreachable daemon, and desktop-only flags', async () => {
    const fallback = {
      success: true,
      data: { version: 2 as const, lastRefreshed: 'local', marketplaces: [] },
    };

    // Windows now routes to the daemon.
    mockPlatform = 'win32';
    const winController = new AbortController();
    mockGet.mockResolvedValueOnce({
      client: {
        signal: winController.signal,
        query: jest.fn((op: string): Promise<unknown> => {
          if (op === 'core.catalog.plugin.marketplaces.loadCacheOnly') {
            return Promise.resolve({
              cache: {
                version: 2 as const,
                lastRefreshed: '2026-12-10T00:00:00Z',
                marketplaces: [],
              },
            });
          }
          return Promise.reject(new Error(`unexpected op: ${op}`));
        }),
      },
    });
    const winResult = await route.loadPluginMarketplacesCacheOnlyInDaemon(() =>
      Promise.resolve(fallback),
    );
    expect(winResult).toMatchObject({ success: true });
    expect(mockGet).toHaveBeenCalledTimes(1);
    mockGet.mockReset();

    // Active refresh stays in process.
    mockPlatform = 'linux';
    mockRefreshStates.push({ running: true, generation: 2 });
    const refreshResult = await route.loadPluginMarketplacesCacheOnlyInDaemon(
      () => Promise.resolve(fallback),
    );
    expect(refreshResult).toEqual(fallback);
    expect(mockGet).not.toHaveBeenCalled();

    // Unreachable daemon notes fallback and runs in process.
    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('offline'), 'connection_lost'),
    );
    const offlineResult = await route.loadPluginMarketplacesCacheOnlyInDaemon(
      () => Promise.resolve(fallback),
    );
    expect(offlineResult).toEqual(fallback);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_plugin_reads',
      'connection_lost',
    );

    // Older daemon declining with capability_unavailable falls back cleanly.
    const controller = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        signal: controller.signal,
        query: jest.fn((op: string): Promise<unknown> => {
          if (op === 'core.catalog.plugin.manifest.preview') {
            return Promise.resolve({
              ok: false,
              reason: 'unavailable',
              remotePreviewRequired: true,
            });
          }
          if (op === 'core.catalog.plugin.recommended.inspect') {
            return Promise.resolve({
              workspaceId: 'ws-1',
              worktreeId: 'wt-1',
              scopeLabel: 'Project worktree',
              items: [],
              promptItems: [],
              requirements: [],
              hasEnvironmentDependencies: true,
            });
          }
          if (op === 'core.catalog.plugin.portableRefs.resolve') {
            return Promise.resolve({
              selections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [],
                mcpServerRefs: [],
              },
              unresolved: [
                {
                  ref: {
                    type: 'claude_plugin',
                    marketplace: { type: 'builtin', id: 'canopy-builtin' },
                    plugin_name: 'newly-bundled',
                  },
                  displayName: 'newly-bundled',
                  displaySource: 'canopy-builtin',
                },
              ],
            });
          }
          if (op === 'core.catalog.plugin.portableEnableRef.resolve') {
            return Promise.resolve({ ref: null });
          }
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'not served',
              retry: { kind: 'never' },
            }),
          );
        }),
      },
    });

    const declinedResult = await route.loadPluginMarketplacesCacheOnlyInDaemon(
      () => Promise.resolve(fallback),
    );
    expect(declinedResult).toEqual(fallback);

    const previewInProcess = jest.fn(() =>
      Promise.resolve({
        success: true,
        data: { ok: false as const, reason: 'unavailable' as const },
      }),
    );
    await route.previewPluginManifestInDaemon(
      { marketplaceId: 'm', pluginName: 'p' },
      previewInProcess,
    );
    expect(previewInProcess).toHaveBeenCalledTimes(1);

    const inspectInProcess = jest.fn(() =>
      Promise.resolve({
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
        scopeLabel: 'Project worktree',
        items: [],
        promptItems: [],
        requirements: [],
      }),
    );
    await route.inspectRecommendedPluginsInDaemon(
      { workspaceId: 'ws-1', worktreeId: 'wt-1' },
      inspectInProcess,
    );
    expect(inspectInProcess).toHaveBeenCalledTimes(1);

    // When a newly bundled or curated managed plugin is missing from
    // `plugins-cache.json`, the daemon returns it in `unresolved` (or `{ ref:
    // null }` for enable refs); fall back to the in-process managed-marketplace
    // loader instead of marking the portable configuration unavailable.
    const managedRef = {
      type: 'claude_plugin' as const,
      marketplace: { type: 'builtin' as const, id: 'canopy-builtin' as const },
      plugin_name: 'newly-bundled',
    };
    const resolvedManagedRefs = {
      selections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          {
            marketplaceId: 'canopy-builtin',
            pluginName: 'newly-bundled',
          },
        ],
        mcpServerRefs: [],
      },
      unresolved: [],
    };
    const refsInProcess = jest.fn(() =>
      Promise.resolve({ success: true as const, data: resolvedManagedRefs }),
    );
    await expect(
      route.resolvePortablePluginRefsInDaemon(
        { refs: [managedRef] },
        refsInProcess,
      ),
    ).resolves.toEqual({ success: true, data: resolvedManagedRefs });
    expect(refsInProcess).toHaveBeenCalledTimes(1);

    const enableRefInProcess = jest.fn(() =>
      Promise.resolve({ success: true as const, data: managedRef }),
    );
    await expect(
      route.resolvePortableEnableRefInDaemon(
        {
          enableRef: {
            kind: 'plugin',
            marketplaceId: 'canopy-builtin',
            pluginName: 'newly-bundled',
          },
        },
        enableRefInProcess,
      ),
    ).resolves.toEqual({ success: true, data: managedRef });
    expect(enableRefInProcess).toHaveBeenCalledTimes(1);
  });
});

describe('daemon hook runs route (CAN-3166)', () => {
  const WINDOW_CALLER = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: [],
  };
  const REMOTE_CALLER = {
    principalId: 'remote-bridge',
    clientInstanceId: 'remote:1',
    authorityId: 'local-desktop',
    interfaceKind: 'portal' as const,
    grants: [],
  };
  const HOOK_DESCRIPTOR = {
    hookKey: 'project:pr:create',
    triggerName: 'pr:create',
    label: 'PR Created',
    actions: [{ type: 'command' as const, command: 'echo hi' }],
    target: 'project' as const,
  };

  it('routes hook:run through core.initiatedWork.hookRun.events and core.initiatedWork.hookRun.start and returns daemon HookRunResponse', async () => {
    const { runHookInDaemon } = await import('../daemon-hooks-route');
    const order: string[] = [];
    const seenStarted: unknown[] = [];
    const seenOutput: unknown[] = [];
    const seenComplete: unknown[] = [];
    let onFrameCb:
      | ((
          frame:
            | { kind: 'item'; item: unknown }
            | { kind: 'end'; outcome: 'completed' },
        ) => void)
      | null = null;
    const close = jest.fn();

    const fakeSession = {
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'streams'
            ? name === 'core.initiatedWork.hookRun.events'
            : name !== 'core.initiatedWork.hookRun.events',
      },
      query: jest.fn(),
      openStream: jest.fn(() => {
        order.push('openStream');
        return Promise.resolve({
          onFrame: (
            cb: (
              frame:
                | { kind: 'item'; item: unknown }
                | { kind: 'end'; outcome: 'completed' },
            ) => void,
          ): (() => void) => {
            onFrameCb = cb;
            return (): void => {
              onFrameCb = null;
            };
          },
          close,
        });
      }),
      instruction: jest.fn(
        (
          op: string,
          params: { runId?: string },
          opts?: { execution?: { childEnvironment: Record<string, string> } },
        ) => {
          order.push(`instruction:${op}`);
          expect(opts?.execution?.childEnvironment.TEST_HOOK_VAR).toBe('yes');
          const runId = params.runId ?? 'run-1';
          onFrameCb?.({
            kind: 'item',
            item: {
              kind: 'started',
              runId,
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              hook: HOOK_DESCRIPTOR,
            },
          });
          onFrameCb?.({
            kind: 'item',
            item: {
              kind: 'output',
              runId,
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              hook: { ...HOOK_DESCRIPTOR, actions: [] },
              lines: ['hello from daemon'],
              activeActionIndex: 0,
            },
          });
          onFrameCb?.({
            kind: 'item',
            item: {
              kind: 'complete',
              runId,
              projectId: 'proj-1',
              worktreeId: 'wt-1',
              hook: HOOK_DESCRIPTOR,
              result: {
                success: true,
                stopped: false,
                exitCode: 0,
                output: '',
                timedOut: false,
                durationMs: 12,
              },
            },
          });
          onFrameCb?.({ kind: 'end', outcome: 'completed' });
          return Promise.resolve({
            runId,
            result: {
              success: true,
              stopped: false,
              exitCode: 0,
              output: 'hello from daemon',
              timedOut: false,
              durationMs: 12,
            },
          });
        },
      ),
    };

    const inProcess = jest.fn();
    const result = await runHookInDaemon(
      {
        target: 'project',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        triggerName: 'pr:create',
      },
      WINDOW_CALLER,
      {
        onStarted: (hook, startedRunId) => {
          expect(startedRunId).toBeTruthy();
          seenStarted.push(hook);
        },
        onOutput: (hook, lines, outputRunId, idx) => {
          expect(outputRunId).toBeTruthy();
          seenOutput.push({ hook, lines, activeActionIndex: idx });
        },
        onComplete: (hook, res, completeRunId) => {
          expect(completeRunId).toBeTruthy();
          seenComplete.push({ hook, result: res });
        },
      },
      inProcess,
      {
        select: () => true,
        session: () =>
          Promise.resolve(
            fakeSession as unknown as Parameters<
              typeof runHookInDaemon
            >[4] extends { session?: () => Promise<infer C> }
              ? C
              : never,
          ),
        readTimeoutSeconds: () => Promise.resolve(60),
        buildEnv: () => ({ TEST_HOOK_VAR: 'yes' }),
        assertGates: () => undefined,
      },
    );

    expect(order).toEqual([
      'openStream',
      'instruction:core.initiatedWork.hookRun.start',
    ]);
    expect(inProcess).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: true,
      stopped: false,
      exitCode: 0,
      output: 'hello from daemon',
      timedOut: false,
      durationMs: 12,
    });
    expect(seenStarted).toHaveLength(1);
    expect(seenOutput).toEqual([
      {
        hook: { ...HOOK_DESCRIPTOR, actions: [] },
        lines: ['hello from daemon'],
        activeActionIndex: 0,
      },
    ]);
    expect(seenComplete).toHaveLength(1);
    expect(close).toHaveBeenCalled();
  });

  it('selects Windows (CAN-9905), and on Windows a desktop attached to a daemon it did not spawn runs the hook in process before anything is sent', async () => {
    const { DAEMON_HOOK_RUNS_PLATFORMS, runHookInDaemon } =
      await import('../daemon-hooks-route');
    expect(DAEMON_HOOK_RUNS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    // An attached desktop is no proven peer: the daemon advertises neither
    // the start instruction nor the events stream to it.
    const attached = {
      signal: new AbortController().signal,
      manifest: { has: (): boolean => false },
      query: jest.fn(),
      instruction: jest.fn(),
      openStream: jest.fn(),
    };
    const inProcess = jest.fn(() =>
      Promise.resolve({
        success: true,
        stopped: false,
        exitCode: 0,
        output: 'in-process',
        timedOut: false,
        durationMs: 1,
      }),
    );
    await expect(
      runHookInDaemon(
        {
          target: 'project',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          triggerName: 'pr:create',
        },
        WINDOW_CALLER,
        {},
        inProcess,
        {
          select: () => DAEMON_HOOK_RUNS_PLATFORMS.win32,
          session: () =>
            Promise.resolve(
              attached as unknown as Parameters<
                typeof runHookInDaemon
              >[4] extends { session?: () => Promise<infer C> }
                ? C
                : never,
            ),
          assertGates: () => undefined,
        },
      ),
    ).resolves.toMatchObject({ output: 'in-process' });
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(attached.instruction).not.toHaveBeenCalled();
    expect(attached.openStream).not.toHaveBeenCalled();
  });

  it('falls back to in-process on hostActionRequired or non-window caller, and never falls back after disconnect mid-run', async () => {
    const { runHookInDaemon } = await import('../daemon-hooks-route');
    const { CanopyClientError } = await import('@canopy/core-client');

    // Non-window caller stays in process without touching daemon.
    const remoteInProcess = jest.fn(() =>
      Promise.resolve({
        success: true,
        stopped: false,
        exitCode: 0,
        output: 'in-process',
        timedOut: false,
        durationMs: 1,
      }),
    );
    const sessionFactory = jest.fn();
    await expect(
      runHookInDaemon(
        {
          target: 'project',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          triggerName: 'pr:create',
        },
        REMOTE_CALLER,
        {},
        remoteInProcess,
        { select: () => true, session: sessionFactory },
      ),
    ).resolves.toMatchObject({ output: 'in-process' });
    expect(sessionFactory).not.toHaveBeenCalled();

    // hostActionRequired falls back cleanly before any side effects.
    const hostActionFallback = jest.fn(() =>
      Promise.resolve({
        success: true,
        stopped: false,
        exitCode: 0,
        output: 'chat-fallback',
        timedOut: false,
        durationMs: 2,
      }),
    );
    const hostActionSession = {
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'streams'
            ? name === 'core.initiatedWork.hookRun.events'
            : name !== 'core.initiatedWork.hookRun.events',
      },
      query: jest.fn(),
      openStream: jest.fn(() =>
        Promise.resolve({
          onFrame: (): (() => void) => (): void => undefined,
          close: jest.fn(),
        }),
      ),
      instruction: jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.initiatedWork.hookRun.hostActionRequired',
            message: 'Needs host',
            retry: { kind: 'never' },
          }),
        ),
      ),
    };
    await expect(
      runHookInDaemon(
        {
          target: 'project',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          triggerName: 'pr:create',
        },
        WINDOW_CALLER,
        {},
        hostActionFallback,
        {
          select: () => true,
          session: () =>
            Promise.resolve(
              hostActionSession as unknown as Parameters<
                typeof runHookInDaemon
              >[4] extends { session?: () => Promise<infer C> }
                ? C
                : never,
            ),
          readTimeoutSeconds: () => Promise.resolve(60),
          buildEnv: () => ({}),
          assertGates: () => undefined,
        },
      ),
    ).resolves.toMatchObject({ output: 'chat-fallback' });
    expect(hostActionFallback).toHaveBeenCalledTimes(1);

    // Mid-run disconnect does NOT fall back (prevents double command execution).
    const disconnectedController = new AbortController();
    const midRunFallback = jest.fn();
    const midRunSession = {
      signal: disconnectedController.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'streams'
            ? name === 'core.initiatedWork.hookRun.events'
            : name !== 'core.initiatedWork.hookRun.events',
      },
      query: jest.fn(),
      openStream: jest.fn(() =>
        Promise.resolve({
          onFrame: (): (() => void) => (): void => undefined,
          close: jest.fn(),
        }),
      ),
      instruction: jest.fn(() => {
        disconnectedController.abort();
        return Promise.reject(new Error('socket closed'));
      }),
    };
    await expect(
      runHookInDaemon(
        {
          target: 'project',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          triggerName: 'pr:create',
        },
        WINDOW_CALLER,
        {},
        midRunFallback,
        {
          select: () => true,
          session: () =>
            Promise.resolve(
              midRunSession as unknown as Parameters<
                typeof runHookInDaemon
              >[4] extends { session?: () => Promise<infer C> }
                ? C
                : never,
            ),
          readTimeoutSeconds: () => Promise.resolve(60),
          buildEnv: () => ({}),
          assertGates: () => undefined,
        },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(midRunFallback).not.toHaveBeenCalled();
  });

  it('routes hook:stop, hook:load-worktree-runs, and hook:chat-plugin-dependencies-inspect via core.initiatedWork.hookRun.stop, core.initiatedWork.hookRun.list, and core.initiatedWork.hookRun.inspectChatPluginDependencies with clean fallback', async () => {
    const {
      stopHookInDaemon,
      loadWorktreeHookRunsInDaemon,
      inspectHookChatPluginDependenciesInDaemon,
    } = await import('../daemon-hooks-route');

    const fakeSession = {
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
      openStream: jest.fn(),
      instruction: jest.fn(() =>
        Promise.resolve({
          result: {
            success: false,
            stopped: true,
            exitCode: null,
            output: 'stopped',
            timedOut: false,
            durationMs: 5,
          },
        }),
      ),
      query: jest.fn((op: string) => {
        if (op === 'core.initiatedWork.hookRun.list') {
          return Promise.resolve({
            runs: [
              {
                projectId: 'proj-1',
                worktreeId: 'wt-1',
                hook: HOOK_DESCRIPTOR,
                status: 'success',
                outputLines: ['ok'],
                exitCode: 0,
                timedOut: false,
                durationMs: 10,
                startedAt: '2026-12-10T00:00:00.000Z',
              },
            ],
          });
        }
        return Promise.resolve({ items: [] });
      }),
    };
    const deps = {
      select: (): boolean => true,
      session: (): Promise<
        Parameters<typeof stopHookInDaemon>[3] extends {
          session?: () => Promise<infer C>;
        }
          ? C
          : never
      > =>
        Promise.resolve(
          fakeSession as unknown as Parameters<
            typeof stopHookInDaemon
          >[3] extends { session?: () => Promise<infer C> }
            ? C
            : never,
        ),
      loadCatalogSummary: (): Promise<{
        skills: [];
        marketplaces: [];
      }> => Promise.resolve({ skills: [], marketplaces: [] }),
    };

    const stopFallback = jest.fn();
    await expect(
      stopHookInDaemon(
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          hookKey: 'project:pr:create',
        },
        WINDOW_CALLER,
        stopFallback,
        deps,
      ),
    ).resolves.toMatchObject({ stopped: true });
    expect(stopFallback).toHaveBeenCalledTimes(1);

    const listFallback = jest.fn();
    const runs = await loadWorktreeHookRunsInDaemon(
      { projectId: 'proj-1', worktreeId: 'wt-1' },
      WINDOW_CALLER,
      listFallback,
      {
        ...deps,
        liveRunIds: (): string[] => ['electron-live-run-1'],
      },
    );
    expect(listFallback).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.hook.hookKey).toBe('project:pr:create');
    expect(fakeSession.query).toHaveBeenCalledWith(
      'core.initiatedWork.hookRun.list',
      expect.objectContaining({
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
        liveRunIds: ['electron-live-run-1'],
      }),
    );

    const depsFallback = jest.fn();
    await expect(
      inspectHookChatPluginDependenciesInDaemon(
        { projectId: 'proj-1', worktreeId: 'wt-1' },
        WINDOW_CALLER,
        depsFallback,
        deps,
      ),
    ).resolves.toEqual({ items: [] });
    expect(depsFallback).not.toHaveBeenCalled();

    const { stopWorktreeHooksInDaemon } = await import('../daemon-hooks-route');
    await stopWorktreeHooksInDaemon(
      { projectId: 'proj-1', worktreeId: 'wt-1', repoId: 'repo-a' },
      deps,
    );
    expect(fakeSession.instruction).toHaveBeenCalledWith(
      'core.initiatedWork.hookRun.stop',
      expect.objectContaining({
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
        repoId: 'repo-a',
      }),
      expect.anything(),
    );

    const { serializeHookTargetExecution } =
      await import('../../lib/hook-runner');
    const trace: string[] = [];
    let releaseFirst!: () => void;
    const first = serializeHookTargetExecution(
      { projectId: 'proj-1', worktreeId: 'wt-1', target: 'project' },
      async () => {
        trace.push('first:start');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        trace.push('first:end');
      },
    );
    const second = serializeHookTargetExecution(
      { projectId: 'proj-1', worktreeId: 'wt-1', target: 'project' },
      () => {
        trace.push('second:start');
        return Promise.resolve();
      },
    );
    await Promise.resolve();
    expect(trace).toEqual(['first:start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(trace).toEqual(['first:start', 'first:end', 'second:start']);

    // Verify daemon route telemetry invariant, universal dispatcher projection, and activity visibility.
    const { listActiveHookRunTargets, subscribeActiveHookRunsChanged } =
      await import('../../lib/hook-runner');
    const { createCoreInitiatedWorkHookRunAdapter, runHookThroughCore } =
      await import('../core-initiated-work-hook-run-adapter');
    const { createCanopyDispatcher } = await import('@canopy/core-runtime');
    const {
      CORE_HOOK_RUN_GRANTS,
      CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
      CORE_HOOK_RUN_QUERY_DEFINITIONS,
      CORE_HOOK_RUN_STREAM_DEFINITIONS,
    } = await import('@canopy/protocol/canopy-core');
    const { getElectronDaemonHealth } =
      await import('../electron-daemon-health');

    const activityNotifications = jest.fn();
    const unsubActivity = subscribeActiveHookRunsChanged(activityNotifications);
    let activeTargetsDuringRun: Array<{
      projectId: string;
      worktreeId: string;
    }> = [];
    const adapter = createCoreInitiatedWorkHookRunAdapter({
      assertGates: () => undefined,
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_HOOK_RUN_QUERY_DEFINITIONS,
        instructions: CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
        streams: CORE_HOOK_RUN_STREAM_DEFINITIONS,
      },
      handlers: adapter,
    });
    const activeSession = {
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'streams'
            ? name === 'core.initiatedWork.hookRun.events'
            : name !== 'core.initiatedWork.hookRun.events',
      },
      query: jest.fn(),
      openStream: jest.fn(() =>
        Promise.resolve({
          onFrame: (): (() => void) => (): void => undefined,
          close: jest.fn(),
        }),
      ),
      instruction: jest.fn(() => {
        activeTargetsDuringRun = listActiveHookRunTargets();
        return Promise.resolve({
          runId: 'dispatcher-run-1',
          result: {
            success: true,
            stopped: false,
            exitCode: 0,
            output: 'via-dispatcher',
            timedOut: false,
            durationMs: 3,
          },
        });
      }),
    };
    try {
      const dispatched = await runHookThroughCore(
        dispatcher,
        WINDOW_CALLER,
        {
          target: 'project',
          projectId: 'proj-disp',
          worktreeId: 'wt-disp',
          triggerName: 'pr:create',
        },
        {},
        jest.fn(),
        {
          select: () => true,
          session: () =>
            Promise.resolve(
              activeSession as unknown as Parameters<
                typeof stopHookInDaemon
              >[3] extends { session?: () => Promise<infer C> }
                ? C
                : never,
            ),
          readTimeoutSeconds: () => Promise.resolve(60),
          buildEnv: () => ({}),
          assertGates: () => undefined,
        },
      );
      expect(dispatched.output).toBe('via-dispatcher');
      expect(activeTargetsDuringRun).toContainEqual({
        projectId: 'proj-disp',
        worktreeId: 'wt-disp',
      });
      expect(activityNotifications).toHaveBeenCalled();
      expect(listActiveHookRunTargets()).not.toContainEqual({
        projectId: 'proj-disp',
        worktreeId: 'wt-disp',
      });

      // An unreachable daemon fails closed (CAN-9913 PR 7.11d): nothing runs
      // in process, and the outage is still recorded on daemon health.
      const health = getElectronDaemonHealth();
      health.setConsumerEnabled('hook_runs', true);
      const unreachableFallback = jest.fn(() =>
        Promise.resolve({
          success: true,
          stopped: false,
          exitCode: 0,
          output: 'fallback-telemetry',
          timedOut: false,
          durationMs: 1,
        }),
      );
      const { markUnreachable } = await import('../electron-daemon-connection');
      const unreachableRun = runHookThroughCore(
        dispatcher,
        WINDOW_CALLER,
        {
          target: 'project',
          projectId: 'proj-disp',
          worktreeId: 'wt-disp',
          triggerName: 'pr:create',
        },
        {},
        unreachableFallback,
        {
          select: () => true,
          session: () => {
            const downError = new Error('down');
            markUnreachable(downError, 'start_failed');
            return Promise.reject(downError);
          },
          assertGates: () => undefined,
        },
      );
      await expect(unreachableRun).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(unreachableFallback).not.toHaveBeenCalled();
      expect(health.isLatched()).toBe(true);
      expect(health.getStatus().state).toBe('unavailable');

      // Direct dispatcher calls (without preserveRuntimeCauseError) prove the
      // closed hookRun query and instruction error schemas accept the outage
      // payload instead of downgrading it to internal / retry: never.
      const grantedWindowCaller = {
        ...WINDOW_CALLER,
        grants: [CORE_HOOK_RUN_GRANTS.read, CORE_HOOK_RUN_GRANTS.execute],
      };
      await expect(
        dispatcher.instruction(
          'core.initiatedWork.hookRun.start',
          {
            target: {
              kind: 'project',
              workspaceId: 'proj-disp',
              worktreeId: 'wt-disp',
            },
            triggerName: 'pr:create',
            _meta: { idempotencyKey: 'hook-latched-direct' },
          },
          {
            caller: grantedWindowCaller,
            metadata: { idempotencyKey: 'hook-latched-direct' },
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      await expect(
        dispatcher.query(
          'core.initiatedWork.hookRun.list',
          { workspaceId: 'proj-disp', worktreeId: 'wt-disp' },
          { caller: grantedWindowCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
      await expect(
        dispatcher.query(
          'core.initiatedWork.hookRun.inspectChatPluginDependencies',
          { workspaceId: 'proj-disp', worktreeId: 'wt-disp' },
          { caller: grantedWindowCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
    } finally {
      getElectronDaemonHealth().setConsumerEnabled('hook_runs', false);
      unsubActivity();
    }
  });
});

import type * as McpCuratedRouteModule from '../../lib/daemon-mcp-curated-route';
import { registerCatalogCapabilitySetupSuite } from '../../../../../core-daemon/src/__tests__/catalog-capability-setup-suite';
import { registerCapabilitySetupRouteCases } from './capability-setup-route-suite';
import { registerCapabilitySetupSettingsCases } from './capability-setup-settings-suite';

// CAN-9911: the organization capability setup relays on the daemon module.
registerCatalogCapabilitySetupSuite();
// CAN-9911: an admin write the daemon may have sent answers uncertain.
registerCapabilitySetupSettingsCases();

describe('MCP curated and recommended connectors daemon route win32 selection (CAN-9911 / CAN-5771 D19)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-platform',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/protocol/canopy-core',
    '../electron-daemon-connection',
    '../../lib/paths',
  ];

  let route: typeof McpCuratedRouteModule;
  let paths: typeof CatalogPathsModule;
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    // Reuse the already loaded runtime graph: another isolated copy pushes this
    // shared route golden past CI's 4 GiB heap before its assertions can run.
    const client = jest.requireActual<typeof CatalogClientModule>(
      '@canopy/core-client',
    );
    const runtime = jest.requireActual<typeof MemoryReadsRuntimeModule>(
      '@canopy/core-runtime',
    );
    const protocol = jest.requireActual<typeof MemoryReadsProtocolModule>(
      '@canopy/protocol/canopy-core',
    );
    const connection = jest.requireActual<typeof CatalogConnectionModule>(
      '../electron-daemon-connection',
    );
    jest.doMock('@canopy/core-client', () => client);
    jest.doMock('@canopy/core-runtime', () => runtime);
    jest.doMock('@canopy/protocol/canopy-core', () => protocol);
    jest.doMock('../electron-daemon-connection', () => connection);
    // A previous route suite may already cache the real paths mock. Reuse
    // that object and restore the data-root spies after each test.
    paths = jest.requireActual<typeof CatalogPathsModule>('../../lib/paths');
    jest.doMock('../../lib/paths', () => paths);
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
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): string | undefined => mockPlatform,
    }));
    await jest.isolateModulesAsync(async () => {
      route = await import('../../lib/daemon-mcp-curated-route');
    });
  });

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    mockNoteFallback.mockReset();
    mockLatched = false;
    mockPlatform = 'win32';
    mockDataDir = '/data';
    spies.push(
      jest.spyOn(paths, 'getDataDir').mockImplementation(() => mockDataDir),
      // Spelling normalisation is covered with real folders in the catalog
      // source block; here a data root matches only when spelled the same.
      jest
        .spyOn(paths, 'isSameDataRoot')
        .mockImplementation((daemonRoot: string, dataDir: string) =>
          Promise.resolve(daemonRoot === dataDir),
        ),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  // CAN-9911: the organization capability setup route.
  registerCapabilitySetupRouteCases({
    route: () => route,
    mockGet,
    setLatched: (latched) => {
      mockLatched = latched;
    },
  });

  it('CAN-9911: sends the suggested-Bot Hide through the daemon bound to the listed account, and runs it in process only when the daemon declines before sending', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const ORG = '00000000-0000-4000-8000-0000000000aa';
    const BOT = '00000000-0000-4000-8000-00000000e001';
    const hideParams = {
      organizationId: ORG,
      botId: BOT,
      hidden: true,
      expectedAccountId: 'account-a',
      _meta: { idempotencyKey: 'hide-win32' },
    };
    const hidden = { organizationId: ORG, botId: BOT, hidden: true };
    const inProcess = { organizationId: ORG, botId: BOT, hidden: false };
    let advertised = true;
    const instruction = jest.fn<Promise<unknown>, [string, unknown]>(() =>
      Promise.resolve(hidden),
    );
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(),
        instruction,
        manifest: { has: (): boolean => advertised },
        signal: new AbortController().signal,
      },
    });
    const fallback = jest.fn(() => Promise.resolve(inProcess));

    // The daemon answers with the listed account's binding; main sends
    // nothing itself.
    await expect(
      route.hideSuggestedBotInDaemon(hideParams, fallback),
    ).resolves.toEqual(hidden);
    expect(instruction).toHaveBeenCalledWith(
      'core.catalog.suggestedBots.hide',
      {
        ...hideParams,
        _meta: {
          idempotencyKey: 'hide-win32',
          expectedCloudAccountId: 'account-a',
        },
      },
    );
    expect(fallback).not.toHaveBeenCalled();

    // A typed decline before any cloud call (no daemon cloud account until
    // CAN-6997 activation, or another account's credential): in process.
    for (const payload of [
      {
        kind: 'capability_unavailable' as const,
        code: 'core.catalog.suggestedBots.hostUnattached' as const,
        message: 'No cloud account.',
        retry: { kind: 'never' as const },
      },
      {
        kind: 'failed_precondition' as const,
        code: 'core.catalog.suggestedBots.accountMismatch' as const,
        message: 'Another account.',
        retry: { kind: 'never' as const },
      },
    ]) {
      instruction.mockRejectedValueOnce(new CanopyClientError(payload));
      await expect(
        route.hideSuggestedBotInDaemon(hideParams, fallback),
      ).resolves.toEqual(inProcess);
    }
    expect(fallback).toHaveBeenCalledTimes(2);

    // The web core's own answer after the daemon sent it is surfaced and
    // never sent again from main.
    instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.catalog.capabilitySetup.notFound',
        message: 'Not found.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      route.hideSuggestedBotInDaemon(hideParams, fallback),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.catalog.capabilitySetup.notFound',
      },
    });
    // A gateway 429 after the daemon sent the Hide preserves keyed retry and
    // Retry-After delay and never falls back in process.
    instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'resource_exhausted',
        message: 'The web core answered HTTP 429.',
        details: { outcome: 'unknown' },
        retry: { kind: 'same_idempotency_key', delayMs: 5_000 },
      }),
    );
    await expect(
      route.hideSuggestedBotInDaemon(hideParams, fallback),
    ).rejects.toMatchObject({
      payload: {
        kind: 'resource_exhausted',
        details: { outcome: 'unknown' },
        retry: { kind: 'same_idempotency_key', delayMs: 5_000 },
      },
    });
    expect(fallback).toHaveBeenCalledTimes(2);

    // A daemon that does not offer the Hide to this caller: in process,
    // before anything is sent.
    advertised = false;
    const sent = instruction.mock.calls.length;
    await expect(
      route.hideSuggestedBotInDaemon(hideParams, fallback),
    ).resolves.toEqual(inProcess);
    expect(instruction).toHaveBeenCalledTimes(sent);
    expect(fallback).toHaveBeenCalledTimes(3);
  });

  it('CAN-9911: the daemon relays the suggested-Bot Hide only for the proven peer with the listed account, and declines before any cloud call otherwise', async () => {
    const { CanopyOperationError, createCanopyDispatcher } = jest.requireActual<
      typeof MemoryReadsRuntimeModule
    >('@canopy/core-runtime');
    const {
      createDaemonCatalogMcpCurated,
      DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
    } = await import('../../../../../core-daemon/src/catalog-mcp-curated');
    const ORG = '00000000-0000-4000-8000-0000000000aa';
    const BOT = '00000000-0000-4000-8000-00000000e001';
    const forwarded: unknown[] = [];
    let fetches = 0;
    let replyMode: 'ok' | 'reset' | '429-with-retry-after' | '429-no-delay' =
      'ok';
    const answer = (
      input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1],
    ): Response => {
      fetches += 1;
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : input;
      const { pathname } = new URL(url);
      if (pathname === '/api/cloud/core/connections')
        return Response.json({
          connectionId: 'conn-1',
          connectionToken: 'cwc_test',
        });
      if (pathname.endsWith('/events'))
        return new Response(null, { status: 404 });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const message: unknown = JSON.parse(
        typeof init?.body === 'string' ? init.body : 'null',
      );
      if (
        typeof message !== 'object' ||
        message === null ||
        !('id' in message) ||
        !('method' in message)
      )
        return new Response(null, { status: 202 });
      const { id, method } = message;
      if (method === 'core.runtime.initialize') {
        // The hosted web core's own handshake contract
        // (apps/web/src/lib/web-core/connections.ts initialize): a hello
        // without client.protocolVersions/capabilities is refused, and the
        // operations offered are names under capabilities.
        const hello = 'params' in message ? message.params : undefined;
        if (
          !protocol.CoreRuntimeInitializeParamsSchema.safeParse(hello).success
        )
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: 'Invalid core.runtime.initialize.',
              data: {
                kind: 'invalid_argument',
                message: 'Invalid core.runtime.initialize.',
                retry: { kind: 'never' },
              },
            },
          });
        const result = {
          runtime: {
            runtimeId: 'web-core-runtime',
            hostId: 'web-core-host',
            authorityId: null,
            profile: 'core',
            daemonEpoch: 'web-core-epoch',
            protocolVersions: [1],
            state: 'ready',
            buildVersion: 'web-core-test',
          },
          selectedProtocolVersion: 1,
          capabilities: {
            operations: ['core.catalog.suggestedBots.hide'],
            events: [],
            streams: [],
            schemaRevisions: {},
          },
          limits: {},
          authentication: {
            required: true,
            methods: [{ kind: 'desktop-key' }],
            principal: { userId: 'account-a', brandId: 'canopy' },
          },
        };
        expect(
          protocol.CoreRuntimeInitializeResultSchema.safeParse(result).success,
        ).toBe(true);
        return Response.json({ jsonrpc: '2.0', id, result });
      }
      forwarded.push({
        method,
        params: 'params' in message ? message.params : undefined,
      });
      if (replyMode === 'reset')
        // The web core had the Hide; its reply is lost on the way back.
        return new Response(
          new ReadableStream({
            start(controller): void {
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200 },
        );
      if (replyMode === '429-with-retry-after')
        return new Response(null, {
          status: 429,
          headers: { 'retry-after': '5' },
        });
      if (replyMode === '429-no-delay')
        return new Response(null, { status: 429 });
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: { organizationId: ORG, botId: BOT, hidden: true },
      });
    };
    let credentials: { apiKey: string; accountId: string } | null = null;
    const curated = createDaemonCatalogMcpCurated({
      dataRoot: '/data',
      // Only removal reads use secure files; the Hide never does.
      secureFiles: {} as never,
      cloud: {
        baseUrl: 'https://cloud.example.test',
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      },
      readCloudCredentials: () => Promise.resolve(credentials),
      fetch: (input, init) => Promise.resolve(answer(input, init)),
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: curated.definitions,
      handlers: curated.handlers,
    });
    type Caller = MemoryReadsProtocolModule.CanopyCallerDescriptor;
    const callerWith = (grants: Caller['grants']): Caller => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:catalog-mcp-curated',
      authorityId: 'authority-1',
      interfaceKind: 'desktop',
      grants,
    });
    const peer = callerWith([
      'core.catalog.read',
      'core.catalog.write',
      DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
    ]);
    let n = 0;
    const hide = (
      caller: Caller,
      expectedAccountId: string | undefined,
      expectedCloudAccountId: string,
    ): Promise<unknown> => {
      n += 1;
      const _meta = { idempotencyKey: `hide-${n}`, expectedCloudAccountId };
      return dispatcher.instruction(
        'core.catalog.suggestedBots.hide',
        {
          organizationId: ORG,
          botId: BOT,
          hidden: true,
          ...(expectedAccountId !== undefined && { expectedAccountId }),
          _meta,
        },
        { caller, metadata: _meta },
      );
    };

    try {
      // No provisioned account (production until CAN-6997 activation): the
      // explicit pre-effect code main runs again in process.
      await expect(hide(peer, 'account-a', 'account-a')).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          code: 'core.catalog.suggestedBots.hostUnattached',
        },
      });
      credentials = { apiKey: 'csk-hide', accountId: 'account-a' };
      // Not the launching desktop's proven peer: refused before the cloud.
      await expect(
        hide(
          callerWith(['core.catalog.read', 'core.catalog.write']),
          'account-a',
          'account-a',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.catalog.suggestedBots.hostUnattached',
        },
      });
      // Rule A: another account in either binding, or none named: the typed
      // pre-effect decline, and nothing is sent.
      for (const [named, bound] of [
        ['account-b', 'account-a'],
        ['account-a', 'account-b'],
        [undefined, 'account-a'],
      ] as const)
        await expect(hide(peer, named, bound)).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: 'core.catalog.suggestedBots.accountMismatch',
            retry: { kind: 'never' },
          },
        });
      expect(fetches).toBe(0);

      // The listed account's credential: relayed to the web core without
      // the account name or the host-reserved binding.
      await expect(hide(peer, 'account-a', ' account-a ')).resolves.toEqual({
        organizationId: ORG,
        botId: BOT,
        hidden: true,
      });
      expect(forwarded).toEqual([
        {
          method: 'core.catalog.suggestedBots.hide',
          params: {
            organizationId: ORG,
            botId: BOT,
            hidden: true,
            _meta: { idempotencyKey: `hide-${n}` },
          },
        },
      ]);

      // The Hide reached the web core but its reply was lost: the outcome
      // is unknown, so the caller retries with the same idempotency key
      // (never a fresh one, and never in process).
      replyMode = 'reset';
      await expect(hide(peer, 'account-a', 'account-a')).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { outcome: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(forwarded).toHaveLength(2);

      // A gateway HTTP 429 on the Hide POST after initialization succeeds is
      // delivered by the HTTP binding as a synthetic lost-reply frame: keep
      // resource_exhausted, normalize retry to same_idempotency_key while
      // preserving Retry-After, and never emit a pre-effect fallback code.
      replyMode = '429-with-retry-after';
      const throttledWithDelay: unknown = await hide(
        peer,
        'account-a',
        'account-a',
      ).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(throttledWithDelay).toBeInstanceOf(CanopyOperationError);
      if (throttledWithDelay instanceof CanopyOperationError) {
        expect(throttledWithDelay.payload).toMatchObject({
          kind: 'resource_exhausted',
          details: { outcome: 'unknown' },
          retry: { kind: 'same_idempotency_key', delayMs: 5_000 },
        });
        expect(throttledWithDelay.payload.code).toBeUndefined();
      }
      expect(forwarded).toHaveLength(3);

      replyMode = '429-no-delay';
      const throttledNoDelay: unknown = await hide(
        peer,
        'account-a',
        'account-a',
      ).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(throttledNoDelay).toBeInstanceOf(CanopyOperationError);
      if (throttledNoDelay instanceof CanopyOperationError) {
        expect(throttledNoDelay.payload).toMatchObject({
          kind: 'resource_exhausted',
          details: { outcome: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        });
        expect(throttledNoDelay.payload.code).toBeUndefined();
        expect('delayMs' in throttledNoDelay.payload.retry).toBe(false);
      }
      expect(forwarded).toHaveLength(4);
    } finally {
      await dispatcher.shutdown();
    }
  });

  it('routes both plain reads and proven-peer ops to the daemon on Windows, falls back cleanly on non-proven peers, and bridges curated events', async () => {
    const advertised = { has: (): boolean => true };
    const { CanopyClientError } = await import('@canopy/core-client');

    expect(route.DAEMON_MCP_CURATED_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.DAEMON_MCP_CURATED_PEER_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.selectDaemonMcpCurated()).toBe(true);
    expect(route.selectDaemonMcpCuratedPeer()).toBe(true);

    const dismissParams = {
      scope: { kind: 'organization' as const, organizationId: 'org-1' },
      serverKey: 'linear',
      dismissed: true,
      _meta: { idempotencyKey: 'dismiss-win32' },
    };

    // Plain reads and proven-peer ops all route to the daemon on win32.
    const query = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.catalog.mcpServer.curated.list') {
        return Promise.resolve({ version: 2, servers: [] });
      }
      if (op === 'core.catalog.mcpServer.remoteImage.resolve') {
        return Promise.resolve({ dataUrl: 'data:image/png;base64,AA==' });
      }
      if (op === 'core.catalog.mcpServer.removal.candidates') {
        return Promise.resolve({ candidates: [], incomplete: false });
      }
      if (op === 'core.catalog.recommendedConnectors.list') {
        return Promise.resolve({
          items: [
            {
              scope: { kind: 'organization', organizationId: 'org-1' },
              serverKey: 'linear',
              name: 'Linear',
              desktopOnly: false,
              available: true,
              dismissed: false,
            },
          ],
        });
      }
      return Promise.reject(new Error(`unexpected op: ${op}`));
    });
    const instruction = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.catalog.mcpServer.curated.refresh') {
        return Promise.resolve({ version: 3, servers: [] });
      }
      if (op === 'core.catalog.recommendedConnectors.dismiss') {
        return Promise.resolve({
          scope: dismissParams.scope,
          serverKey: 'linear',
          dismissed: true,
        });
      }
      return Promise.reject(new Error(`unexpected op: ${op}`));
    });
    mockGet.mockResolvedValue({
      client: {
        query,
        instruction,
        manifest: advertised,
        signal: new AbortController().signal,
      },
    });

    await expect(route.listCuratedMcpServersInDaemon()).resolves.toEqual({
      version: 2,
      servers: [],
    });

    await expect(
      route.resolveRemoteImageInDaemon({ url: 'https://example.com/icon.png' }),
    ).resolves.toBe('data:image/png;base64,AA==');

    await expect(route.listRemovalCandidatesInDaemon({})).resolves.toEqual({
      candidates: [],
      incomplete: false,
    });

    const refreshFallback = jest.fn(() =>
      Promise.resolve({ version: 1, servers: [] }),
    );
    await expect(
      route.refreshCuratedMcpServersInDaemon(refreshFallback),
    ).resolves.toEqual({ version: 3, servers: [] });

    const listRecFallback = jest.fn(() => Promise.resolve({ items: [] }));
    await expect(
      route.listRecommendedConnectorsInDaemon({}, 'account-a', listRecFallback),
    ).resolves.toMatchObject({
      items: [{ serverKey: 'linear' }],
    });
    // CAN-9911: the list is bound to the account main labels it with.
    expect(query).toHaveBeenCalledWith(
      'core.catalog.recommendedConnectors.list',
      {},
      { metadata: { expectedCloudAccountId: 'account-a' } },
    );

    const dismissFallback = jest.fn(() =>
      Promise.resolve({
        scope: dismissParams.scope,
        serverKey: 'linear',
        dismissed: false,
      }),
    );
    await expect(
      route.dismissRecommendedConnectorInDaemon(
        dismissParams,
        'account-a',
        dismissFallback,
      ),
    ).resolves.toEqual({
      scope: dismissParams.scope,
      serverKey: 'linear',
      dismissed: true,
    });
    expect(instruction).toHaveBeenCalledWith(
      'core.catalog.recommendedConnectors.dismiss',
      {
        ...dismissParams,
        _meta: {
          idempotencyKey: 'dismiss-win32',
          expectedCloudAccountId: 'account-a',
        },
      },
    );

    expect(refreshFallback).not.toHaveBeenCalled();
    expect(listRecFallback).not.toHaveBeenCalled();
    expect(dismissFallback).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(4);
    expect(instruction).toHaveBeenCalledTimes(2);
    // useHere has no daemon route (CAN-9911): the daemon composes no
    // workspace plugin host for it, so main never sends it.
    expect(route).not.toHaveProperty('useRecommendedConnectorHereInDaemon');
    expect(instruction).not.toHaveBeenCalledWith(
      'core.catalog.recommendedConnectors.useHere',
      expect.anything(),
    );

    // Attached non-proven peer on win32: the session does not advertise the
    // proven-peer ops, so the route runs in process before sending anything.
    const unsentQuery = jest.fn();
    const unsentInstruction = jest.fn();
    mockGet.mockResolvedValue({
      client: {
        query: unsentQuery,
        instruction: unsentInstruction,
        manifest: { has: (): boolean => false },
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.refreshCuratedMcpServersInDaemon(refreshFallback),
    ).resolves.toEqual({ version: 1, servers: [] });
    await expect(
      route.listRecommendedConnectorsInDaemon({}, 'account-a', listRecFallback),
    ).resolves.toEqual({ items: [] });
    await expect(
      route.dismissRecommendedConnectorInDaemon(
        dismissParams,
        'account-a',
        dismissFallback,
      ),
    ).resolves.toEqual({
      scope: dismissParams.scope,
      serverKey: 'linear',
      dismissed: false,
    });
    expect(unsentQuery).not.toHaveBeenCalled();
    expect(unsentInstruction).not.toHaveBeenCalled();
    expect(refreshFallback).toHaveBeenCalledTimes(1);
    expect(listRecFallback).toHaveBeenCalledTimes(1);
    expect(dismissFallback).toHaveBeenCalledTimes(1);

    // CAN-9911: explicit pre-effect declines run in process: a
    // `hostUnattached` code (no credential, or not the proven peer), a lapsed
    // lease, and an account mismatch (the daemon's credential is not main's).
    const { DAEMON_LEASE_REQUIRED_MESSAGE } =
      await import('@canopy/core-runtime');
    const preEffect = [
      new CanopyClientError({
        kind: 'capability_unavailable',
        code: 'core.catalog.recommendedConnectors.hostUnattached',
        message: 'Cloud account credentials are not provisioned.',
        retry: { kind: 'never' },
      }),
      new CanopyClientError({
        kind: 'permission_denied',
        code: 'core.catalog.recommendedConnectors.hostUnattached',
        message: 'Recommended connectors are unavailable on this host.',
        retry: { kind: 'never' },
      }),
      new CanopyClientError({
        kind: 'not_found',
        message: DAEMON_LEASE_REQUIRED_MESSAGE,
        retry: { kind: 'never' },
      }),
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.accountMismatch',
        message: 'Another account.',
        retry: { kind: 'never' },
      }),
    ];
    for (const declined of preEffect) {
      listRecFallback.mockClear();
      dismissFallback.mockClear();
      mockGet.mockResolvedValue({
        client: {
          query: jest.fn(() => Promise.reject(declined)),
          instruction: jest.fn(() => Promise.reject(declined)),
          manifest: advertised,
          signal: new AbortController().signal,
        },
      });
      await expect(
        route.listRecommendedConnectorsInDaemon(
          {},
          'account-b',
          listRecFallback,
        ),
      ).resolves.toEqual({ items: [] });
      await expect(
        route.dismissRecommendedConnectorInDaemon(
          dismissParams,
          'account-b',
          dismissFallback,
        ),
      ).resolves.toMatchObject({ dismissed: false });
      expect(listRecFallback).toHaveBeenCalledTimes(1);
      expect(dismissFallback).toHaveBeenCalledTimes(1);
    }

    // CAN-9911: any other error may come after the daemon sent the cloud
    // call (a forwarded cloud not_found / capability_unavailable /
    // permission_denied); it is surfaced and never run again in process.
    const afterSend = [
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.catalog.recommendedConnectors.notFound',
        message: 'No such recommendation.',
        retry: { kind: 'never' },
      }),
      new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'The web core does not serve this.',
        retry: { kind: 'never' },
      }),
      new CanopyClientError({
        kind: 'permission_denied',
        message: 'Not allowed.',
        retry: { kind: 'never' },
      }),
    ];
    for (const failure of afterSend) {
      refreshFallback.mockClear();
      listRecFallback.mockClear();
      dismissFallback.mockClear();
      mockGet.mockResolvedValue({
        client: {
          query: jest.fn(() => Promise.reject(failure)),
          instruction: jest.fn(() => Promise.reject(failure)),
          manifest: advertised,
          signal: new AbortController().signal,
        },
      });
      await expect(
        route.refreshCuratedMcpServersInDaemon(refreshFallback),
      ).rejects.toMatchObject({ payload: { kind: failure.payload.kind } });
      await expect(
        route.listRecommendedConnectorsInDaemon(
          {},
          'account-a',
          listRecFallback,
        ),
      ).rejects.toMatchObject({ payload: { kind: failure.payload.kind } });
      await expect(
        route.dismissRecommendedConnectorInDaemon(
          dismissParams,
          'account-a',
          dismissFallback,
        ),
      ).rejects.toMatchObject({ payload: { kind: failure.payload.kind } });
      expect(refreshFallback).not.toHaveBeenCalled();
      expect(listRecFallback).not.toHaveBeenCalled();
      expect(dismissFallback).not.toHaveBeenCalled();
    }

    // A dismiss whose session drops after sending answers typed unavailable
    // under the same idempotency key, never an in-process replay; a read
    // still falls back.
    const dropped = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(() => {
          dropped.abort();
          return Promise.reject(new Error('socket closed'));
        }),
        instruction: jest.fn(() => {
          dropped.abort();
          return Promise.reject(new Error('socket closed'));
        }),
        manifest: advertised,
        signal: dropped.signal,
      },
    });
    dismissFallback.mockClear();
    await expect(
      route.dismissRecommendedConnectorInDaemon(
        dismissParams,
        'account-a',
        dismissFallback,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(dismissFallback).not.toHaveBeenCalled();
    listRecFallback.mockClear();
    await expect(
      route.listRecommendedConnectorsInDaemon({}, 'account-a', listRecFallback),
    ).resolves.toEqual({ items: [] });
    expect(listRecFallback).toHaveBeenCalledTimes(1);

    // Curated events stream bridge attaches to an active session and forwards
    // frames until closed.
    const received: unknown[] = [];
    let emitFrame:
      | ((frame: {
          readonly kind: 'item';
          readonly item: { readonly kind: 'curatedRefreshed' };
        }) => void)
      | undefined;
    const handleClose = jest.fn();
    const openStream = jest.fn(() =>
      Promise.resolve({
        onFrame: (
          cb: (frame: {
            readonly kind: 'item';
            readonly item: { readonly kind: 'curatedRefreshed' };
          }) => void,
        ) => {
          emitFrame = cb;
          return (): void => {
            emitFrame = undefined;
          };
        },
        close: handleClose,
      }),
    );
    const eventsSource = route.createDaemonMcpCuratedEventsSource();
    const unsub = eventsSource.subscribe((event) => received.push(event));
    eventsSource.observe({
      client: {
        signal: new AbortController().signal,
        openStream: openStream as unknown as Parameters<
          typeof eventsSource.observe
        >[0]['client']['openStream'],
      },
      lease: { state: 'active' },
    });
    await Promise.resolve();
    expect(openStream).toHaveBeenCalledWith(
      'core.catalog.mcpServer.curated.events',
      { cursor: null },
    );
    emitFrame?.({
      kind: 'item',
      item: { kind: 'curatedRefreshed' },
    });
    expect(received).toEqual([{ kind: 'curatedRefreshed' }]);
    unsub();
    eventsSource.close();
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('fails the plain reads closed with the right retry advice (CAN-9913 7.11b follow-up)', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const refusing = (
      kind: 'not_found' | 'capability_unavailable',
    ): jest.Mock<Promise<never>, []> =>
      jest.fn(
        (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind,
              message: 'declined',
              retry: { kind: 'never' },
            }),
          ),
      );

    // An empty or over-long URL is no image: null, and the daemon is never asked.
    await expect(route.resolveRemoteImageInDaemon({ url: '' })).resolves.toBe(
      null,
    );
    await expect(
      route.resolveRemoteImageInDaemon({
        url: `https://example.com/${'a'.repeat(4096)}`,
      }),
    ).resolves.toBe(null);
    expect(mockFilesContext).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();

    // A daemon that doesn't offer the read (version skew) can't succeed on a
    // retry: capability_unavailable, retry never.
    const skewed = refusing('capability_unavailable');
    mockGet.mockResolvedValue({
      client: { query: skewed, signal: new AbortController().signal },
    });
    for (const call of [
      (): Promise<unknown> => route.listCuratedMcpServersInDaemon(),
      (): Promise<unknown> =>
        route.resolveRemoteImageInDaemon({ url: 'https://example.com/a.png' }),
      async (): Promise<unknown> => route.listRemovalCandidatesInDaemon({}),
    ]) {
      await expect(call()).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          retry: { kind: 'never' },
        },
      });
    }
    expect(skewed).toHaveBeenCalledTimes(3);

    // A lapsed lease (not_found) is transient: unavailable, same request.
    mockGet.mockResolvedValue({
      client: {
        query: refusing('not_found'),
        signal: new AbortController().signal,
      },
    });
    await expect(route.listCuratedMcpServersInDaemon()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });

    // Another data root stays unavailable and asks the daemon nothing.
    mockGet.mockClear();
    mockDataDir = '/other/data';
    await expect(route.listRemovalCandidatesInDaemon({})).rejects.toMatchObject(
      { payload: { kind: 'unavailable' } },
    );
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("asks for removal candidates on main's own read-only session, whoever main's dispatcher admitted (CAN-9913 7.11b follow-up)", async () => {
    const query = jest.fn(() =>
      Promise.resolve({ candidates: [], incomplete: false }),
    );
    mockGet.mockResolvedValue({
      client: { query, signal: new AbortController().signal },
    });
    await expect(route.listRemovalCandidatesInDaemon({})).resolves.toEqual({
      candidates: [],
      incomplete: false,
    });
    // The handler takes no caller: main's dispatcher already required
    // core.catalog.read, and the daemon is asked with that grant alone.
    expect(mockGet.mock.calls[0]?.[0]).toEqual({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:catalog-mcp-curated',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.catalog.read'],
    });
    expect(query).toHaveBeenCalledWith(
      'core.catalog.mcpServer.removal.candidates',
      {},
    );
  });
});

describe('core.config.update daemon route (CAN-9905)', () => {
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '../electron-daemon-connection',
  ];

  let route: typeof ConfigUpdateRouteModule;

  beforeAll(async () => {
    // Reuse the loaded runtime graph, as the other isolated routes here do.
    const client = jest.requireActual<typeof CatalogClientModule>(
      '@canopy/core-client',
    );
    const runtime = jest.requireActual<typeof MemoryReadsRuntimeModule>(
      '@canopy/core-runtime',
    );
    const connection = jest.requireActual<typeof CatalogConnectionModule>(
      '../electron-daemon-connection',
    );
    jest.doMock('@canopy/core-client', () => client);
    jest.doMock('@canopy/core-runtime', () => runtime);
    jest.doMock('../electron-daemon-connection', () => connection);
    jest.doMock('../electron-daemon-access', emptyModule);
    jest.doMock('../electron-daemon-health', emptyModule);
    await jest.isolateModulesAsync(async () => {
      route = await import('../daemon-config-update-route');
    });
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  const params = {
    namespace: 'ledger' as const,
    expectedRevision: 1,
    patch: { agentRecordingEnabled: false },
    _meta: { idempotencyKey: 'config-update-route' },
  };
  const committed = {
    namespace: 'ledger',
    scope: {},
    revision: 2,
    value: { agentRecordingEnabled: false },
    enforcedPaths: [],
  };
  const local = { ...committed, revision: 3 };
  const context = (): never =>
    ({ signal: new AbortController().signal }) as never;

  function harness(
    options: {
      readonly platform?: 'darwin' | 'linux' | 'win32' | null;
      readonly offered?: boolean;
      readonly reachable?: boolean;
      readonly session?: () => Promise<never>;
      readonly instruction?: jest.Mock;
      readonly aborted?: boolean;
    } = {},
  ): {
    readonly run: () => Promise<unknown>;
    readonly instruction: jest.Mock;
    readonly inProcess: jest.Mock;
    readonly session: jest.Mock;
    readonly onFallback: jest.Mock;
  } {
    const instruction =
      options.instruction ?? jest.fn(() => Promise.resolve(committed));
    const controller = new AbortController();
    if (options.aborted === true) controller.abort();
    const session = jest.fn(
      options.session ??
        ((): Promise<unknown> =>
          Promise.resolve({
            instruction,
            signal: controller.signal,
            manifest: { has: (): boolean => options.offered !== false },
          })),
    );
    const inProcess = jest.fn(() => Promise.resolve(local));
    const onFallback = jest.fn();
    const created = route.createDaemonConfigUpdateRoute({
      platform: options.platform === undefined ? 'linux' : options.platform,
      reachable: () => options.reachable !== false,
      session: session as never,
      unreachableReason: (error) =>
        error === mockUnreachable ? 'host_unavailable' : null,
      onFallback,
    });
    return {
      run: () => created.update(params, context(), inProcess as never),
      instruction,
      inProcess,
      session,
      onFallback,
    };
  }

  it('selects macOS, Linux and Windows: Windows main is the proven peer of the daemon it spawned', () => {
    expect(route.DAEMON_CONFIG_UPDATE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'sends the keyed update on %s and answers with the daemon commit',
    async (platform) => {
      const h = harness({ platform });
      await expect(h.run()).resolves.toBe(committed);
      expect(h.instruction).toHaveBeenCalledTimes(1);
      const [operation, sentParams, sentOptions] = h.instruction.mock
        .calls[0] as [string, unknown, { signal: unknown; metadata: unknown }];
      expect(operation).toBe('core.config.update');
      expect(sentParams).toBe(params);
      expect(sentOptions.signal).toBeInstanceOf(AbortSignal);
      expect(sentOptions.metadata).toEqual({
        idempotencyKey: 'config-update-route',
      });
      expect(h.inProcess).not.toHaveBeenCalled();
    },
  );

  it('stays in process before the send on an unknown platform or a latched daemon, without opening a session', async () => {
    for (const h of [
      harness({ platform: null }),
      harness({ reachable: false }),
    ]) {
      await expect(h.run()).resolves.toBe(local);
      expect(h.session).not.toHaveBeenCalled();
      expect(h.instruction).not.toHaveBeenCalled();
    }
  });

  it('keeps an attached (non-peer) desktop in process: the daemon offers it no core.config.update', async () => {
    const h = harness({ platform: 'win32', offered: false });
    await expect(h.run()).resolves.toBe(local);
    expect(h.instruction).not.toHaveBeenCalled();
    expect(h.onFallback).not.toHaveBeenCalled();
  });

  it('falls back and notes the reason when the daemon is unreachable before the send; rethrows other session errors', async () => {
    const unreachable = harness({
      session: () => Promise.reject(mockUnreachable),
    });
    await expect(unreachable.run()).resolves.toBe(local);
    expect(unreachable.onFallback).toHaveBeenCalledWith('host_unavailable');

    const broken = new Error('session refused');
    const refused = harness({
      session: () => Promise.reject(broken),
    });
    await expect(refused.run()).rejects.toBe(broken);
    expect(refused.inProcess).not.toHaveBeenCalled();
  });

  it('falls back in process when the daemon write latch held the update before writes opened: nothing was written', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const held = harness({
      instruction: jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Settings are still loading.',
            details: { reason: 'core.config.writesHeld' },
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      ),
    });
    await expect(held.run()).resolves.toBe(local);
    expect(held.instruction).toHaveBeenCalledTimes(1);
    expect(held.inProcess).toHaveBeenCalledTimes(1);
    expect(held.onFallback).not.toHaveBeenCalled();
  });

  it('answers with the failure once the call was sent, never retrying in process, and notes a lost connection', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const conflict = new CanopyClientError({
      kind: 'conflict',
      code: 'core.config.revisionConflict',
      message: 'stale',
      retry: { kind: 'after_refresh', resource: 'core.config.get' },
    });
    const sent = harness({
      instruction: jest.fn(() => Promise.reject(conflict)),
    });
    const error = await sent.run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CanopyOperationError);
    expect(error).toMatchObject({
      payload: { code: 'core.config.revisionConflict' },
    });
    expect(sent.inProcess).not.toHaveBeenCalled();
    expect(sent.onFallback).not.toHaveBeenCalled();

    const lost = harness({
      aborted: true,
      instruction: jest.fn(() => Promise.reject(new Error('socket closed'))),
    });
    await expect(lost.run()).rejects.toThrow('socket closed');
    expect(lost.inProcess).not.toHaveBeenCalled();
    expect(lost.onFallback).toHaveBeenCalledWith('connection_lost');
  });
});

describe('invocable inventory daemon route (CAN-9911)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const MOCKED = [
    '../electron-daemon-access',
    '../electron-daemon-health',
    '@canopy/core-platform',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/protocol/canopy-core',
    '../electron-daemon-connection',
    '../../lib/paths',
  ];

  let route: typeof InvocableInventoryRouteModule;
  let CanopyClientErrorClass: typeof MemoryReadsClientModule.CanopyClientError;

  beforeAll(async () => {
    const client = jest.requireActual<typeof MemoryReadsClientModule>(
      '@canopy/core-client',
    );
    CanopyClientErrorClass = client.CanopyClientError;
    const runtime = jest.requireActual<typeof MemoryReadsRuntimeModule>(
      '@canopy/core-runtime',
    );
    const connection = jest.requireActual<typeof MemoryReadsConnectionModule>(
      '../electron-daemon-connection',
    );
    // Earlier describes leave these paths cached in the outer registry,
    // which the isolated load below would reuse ahead of these factories.
    jest.resetModules();
    jest.doMock('@canopy/core-client', () => client);
    jest.doMock('@canopy/core-runtime', () => runtime);
    jest.doMock('@canopy/protocol/canopy-core', () => protocol);
    jest.doMock('../electron-daemon-connection', () => connection);
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => mockDataDir,
      isSameDataRoot: (daemonRoot: string, dataDir: string): Promise<boolean> =>
        Promise.resolve(daemonRoot === dataDir),
    }));
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (...args: unknown[]): void => {
          mockSetConsumerEnabled(...args);
        },
        isLatched: (): boolean => mockLatched,
        noteFallback: (...args: unknown[]): void => {
          mockNoteFallback(...args);
        },
      }),
    }));
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): string | undefined => mockPlatform,
    }));
    await jest.isolateModulesAsync(async () => {
      route = await import('../../lib/daemon-invocable-inventory-route');
    });
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
    jest.doMock('@canopy/protocol/canopy-core', () => protocol);
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'win32';
    mockDataDir = '/data';
  });

  it('routes invocable-inventory:load, invocable-inventory:refresh, and invocable-inventory:resolve on darwin, linux, and win32 with proven-peer grant and fails closed on outages', async () => {
    expect(route.DAEMON_INVOCABLE_INVENTORY_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform = os;
      expect(route.selectDaemonInvocableInventory()).toBe(true);
    }

    const query = jest.fn((op: string) => {
      if (op === 'core.catalog.invocableInventory.resolve') {
        return Promise.resolve({
          insertText: '/review ',
          invocationKey: '/review',
        });
      }
      return Promise.resolve({ entries: [], stale: false, rebuilding: false });
    });
    const instruction = jest.fn(() =>
      Promise.resolve({
        entries: [],
        stale: false,
        rebuilding: false,
        builtAt: '2026-12-11T00:00:00.000Z',
      }),
    );
    const manifest = { has: (): boolean => true };
    mockGet.mockResolvedValue({
      client: {
        query,
        instruction,
        manifest,
        signal: new AbortController().signal,
      },
    });

    // invocable-inventory:load -> core.catalog.invocableInventory.load
    await expect(
      route.loadInvocableInventoryInDaemon({ providerType: 'claude' }),
    ).resolves.toEqual({ entries: [], stale: false, rebuilding: false });
    expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
      'catalog_invocable_inventory',
      true,
    );
    expect(mockGet.mock.calls[0]?.[0]).toEqual({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:invocable-inventory',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.catalog.invocableInventory.manage'],
    });
    expect(query).toHaveBeenCalledWith('core.catalog.invocableInventory.load', {
      providerType: 'claude',
    });

    // invocable-inventory:refresh -> core.catalog.invocableInventory.refresh
    await expect(
      route.refreshInvocableInventoryInDaemon({
        reason: 'manual',
        force: true,
      }),
    ).resolves.toMatchObject({ stale: false, rebuilding: false });
    expect(instruction).toHaveBeenCalledWith(
      'core.catalog.invocableInventory.refresh',
      { reason: 'manual', force: true },
    );

    // invocable-inventory:resolve -> core.catalog.invocableInventory.resolve
    const sampleResolveParams = {
      providerType: 'claude' as const,
      entry: {
        id: 'claude:skill:local:review',
        provider: 'claude' as const,
        kind: 'skill' as const,
        name: 'review',
        displayName: '/review',
        description: 'Review skill',
        insertText: '/review ',
        invocationKey: '/review',
        enableRef: {
          kind: 'skill' as const,
          sourceId: 'local',
          skillName: 'review',
        },
      },
      selections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      },
    };
    await expect(
      route.resolveInvocableSelectionInDaemon(sampleResolveParams),
    ).resolves.toEqual({
      insertText: '/review ',
      invocationKey: '/review',
    });
    expect(query).toHaveBeenCalledWith(
      'core.catalog.invocableInventory.resolve',
      sampleResolveParams,
    );

    // Unadvertised operation refuses with capability_unavailable.
    mockGet.mockResolvedValue({
      client: {
        query,
        instruction,
        manifest: { has: (): boolean => false },
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.loadInvocableInventoryInDaemon({ providerType: null }),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    });

    // Data-root mismatch fails closed without contacting the daemon.
    mockGet.mockClear();
    mockDataDir = '/other/data';
    await expect(
      route.refreshInvocableInventoryInDaemon({ force: true }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockGet).not.toHaveBeenCalled();

    // Latched unreachable daemon fails closed immediately.
    mockDataDir = '/data';
    mockLatched = true;
    await expect(
      route.loadInvocableInventoryInDaemon({ providerType: 'claude' }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });

    // Lapsed lease (`not_found`) maps to retryable `unavailable` + `lease_lapsed`.
    mockLatched = false;
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(() =>
          Promise.reject(
            new CanopyClientErrorClass({
              kind: 'not_found',
              message: 'lease expired',
              retry: { kind: 'never' },
            }),
          ),
        ),
        instruction,
        manifest,
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.loadInvocableInventoryInDaemon({ providerType: 'claude' }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_invocable_inventory',
      'connection_lost',
    );

    // Unreachable daemon host records telemetry on catalog_invocable_inventory.
    mockFilesContext.mockRejectedValue(new Error('host down'));
    await expect(
      route.loadInvocableInventoryInDaemon({ providerType: 'claude' }),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_invocable_inventory',
      'host_unavailable',
    );
  });

  it('invocable-inventory facade rejects forged entry kinds, skips disabled collections, preserves selection collision ordering, and enforces org skill auth', async () => {
    let mockScopedContext = true;
    const mockLoadDaemon = jest.fn(() =>
      Promise.resolve({
        entries: [
          {
            id: 'cursor:allowed',
            provider: 'cursor' as const,
            kind: 'skill' as const,
            name: 'allowed',
            displayName: '/allowed',
            description: '',
            insertText: '/allowed ',
            invocationKey: '/allowed',
            enableRef: {
              kind: 'skill' as const,
              sourceId: 'custom:app',
              skillName: 'allowed',
            },
          },
          {
            id: 'cursor:denied-org',
            provider: 'cursor' as const,
            kind: 'skill' as const,
            name: 'secret',
            displayName: '/secret',
            description: '',
            insertText: '/secret ',
            invocationKey: '/secret',
            enableRef: {
              kind: 'skill' as const,
              sourceId: 'org:denied',
              skillName: 'secret',
            },
          },
        ],
        stale: false,
        rebuilding: false,
        builtAt: '2026-12-11T00:00:00.000Z',
        inheritedRecheckPending: false,
      }),
    );
    const mockResolveDaemon = jest.fn<
      Promise<{ insertText: string; invocationKey: string }>,
      [unknown]
    >(() =>
      Promise.resolve({
        insertText: '/duplicate ',
        invocationKey: '/duplicate',
      }),
    );
    const mockReadCollection = jest.fn(
      (
        collectionId: string,
      ): Promise<{
        collection: {
          skills: Array<{ sourceId: string; skillName: string }>;
          plugins: Array<{ marketplaceId: string; pluginName: string }>;
        };
      }> => {
        if (collectionId === 'col-enabled') {
          return Promise.resolve({
            collection: {
              skills: [
                { sourceId: 'source-a', skillName: 'duplicate' },
                { sourceId: 'org:denied', skillName: 'secret' },
              ],
              plugins: [],
            },
          });
        }
        return Promise.resolve({
          collection: {
            skills: [
              { sourceId: 'custom:app', skillName: 'from-disabled-col' },
            ],
            plugins: [],
          },
        });
      },
    );
    const mockOrgAllowed = jest.fn(
      (_account: unknown, ref: { sourceId: string }): Promise<boolean> =>
        Promise.resolve(ref.sourceId !== 'org:denied'),
    );

    const facadeMocked = [
      '../../lib/daemon-invocable-inventory-route',
      '../../installed-items/installed-item-policy',
      '../../collections/collection-store',
      '../../skills/resource-lanes',
      '../../skills/skill-install-context',
      '../../organization-capabilities/service',
      '../../skills/paths',
      '../../plugins/plugin-service',
      'electron',
    ];
    // Earlier describes leave these paths cached in the outer registry,
    // which an isolated load would reuse ahead of this test's factories.
    jest.resetModules();
    try {
      jest.doMock('electron', () => ({
        BrowserWindow: { getAllWindows: (): readonly [] => [] },
      }));
      jest.doMock('../../lib/daemon-invocable-inventory-route', () => ({
        loadInvocableInventoryInDaemon: (): ReturnType<typeof mockLoadDaemon> =>
          mockLoadDaemon(),
        refreshInvocableInventoryInDaemon: jest.fn(),
        resolveInvocableSelectionInDaemon: (
          params: unknown,
        ): Promise<{ insertText: string; invocationKey: string }> =>
          mockResolveDaemon(params),
      }));
      jest.doMock('../../installed-items/installed-item-policy', () => ({
        readInstalledItemPolicy: (): Promise<{
          disabledPluginRefs: readonly [];
          isDisabled: (ref: { kind: string; collectionId?: string }) => boolean;
        }> =>
          Promise.resolve({
            disabledPluginRefs: [],
            isDisabled: (ref: {
              kind: string;
              collectionId?: string;
            }): boolean =>
              ref.kind === 'collection' && ref.collectionId === 'col-disabled',
          }),
      }));
      jest.doMock('../../collections/collection-store', () => ({
        readCollectionConfig: (
          id: string,
        ): ReturnType<typeof mockReadCollection> => mockReadCollection(id),
      }));
      jest.doMock('../../skills/resource-lanes', () => ({
        skillResourceContextEnabled: (): boolean => mockScopedContext,
        skillContextSnapshot: (): Promise<string> => Promise.resolve('snap-1'),
        assertSkillContextSnapshot: (): Promise<void> =>
          Promise.resolve(undefined),
      }));
      jest.doMock('../../skills/skill-install-context', () => ({
        assertStoredSkillContext: (): Promise<void> =>
          Promise.resolve(undefined),
      }));
      jest.doMock('../../organization-capabilities/service', () => ({
        organizationSkillAllowed: (
          account: unknown,
          ref: { sourceId: string },
        ): Promise<boolean> => mockOrgAllowed(account, ref),
      }));
      jest.doMock('../../skills/paths', () => ({
        getSkillDir: (): string => '/skills/stub',
        isBuiltinSourceId: (): boolean => false,
      }));
      jest.doMock('../../plugins/plugin-service', () => ({
        loadMarketplacesCacheOnly: (): Promise<{
          success: true;
          data: { marketplaces: readonly [] };
        }> =>
          Promise.resolve({
            success: true,
            data: { marketplaces: [] },
          }),
      }));

      let service!: typeof InvocableInventoryServiceModule;
      await jest.isolateModulesAsync(async () => {
        service = await import('../../plugins/invocable-inventory-service');
      });

      // 1. Forged kind + skill enableRef is rejected before daemon call.
      const forgedResult = await service.resolveInvocableSelection({
        providerType: 'cursor',
        entry: {
          id: 'cursor:forged',
          provider: 'cursor',
          kind: 'plugin_skill',
          name: 'secret',
          displayName: '/secret',
          description: '',
          insertText: '/secret ',
          invocationKey: '/secret',
          enableRef: {
            kind: 'skill',
            sourceId: 'org:denied',
            skillName: 'secret',
          },
        },
        selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      });
      expect(forgedResult.success).toBe(false);
      expect(mockResolveDaemon).not.toHaveBeenCalled();

      // 2. Denied org skill entry is rejected via organizationSkillAllowed.
      const deniedResult = await service.resolveInvocableSelection({
        providerType: 'cursor',
        entry: {
          id: 'cursor:denied',
          provider: 'cursor',
          kind: 'skill',
          name: 'secret',
          displayName: '/secret',
          description: '',
          insertText: '/secret ',
          invocationKey: '/secret',
          enableRef: {
            kind: 'skill',
            sourceId: 'org:denied',
            skillName: 'secret',
          },
        },
        selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      });
      expect(deniedResult.success).toBe(false);
      expect(mockResolveDaemon).not.toHaveBeenCalled();

      // 3. Disabled collection is skipped; clicked entry precedes enabled collection members;
      // denied org skill inside collection is excluded.
      const okResult = await service.resolveInvocableSelection({
        providerType: 'cursor',
        entry: {
          id: 'cursor:dup',
          provider: 'cursor',
          kind: 'skill',
          name: 'duplicate',
          displayName: '/duplicate',
          description: '',
          insertText: '/duplicate ',
          invocationKey: '/duplicate',
          enableRef: {
            kind: 'skill',
            sourceId: 'source-b',
            skillName: 'duplicate',
          },
        },
        selections: {
          collectionIds: ['col-disabled', 'col-enabled'],
          skillRefs: [],
          pluginRefs: [],
        },
      });
      expect(okResult).toEqual({
        success: true,
        data: { insertText: '/duplicate ', invocationKey: '/duplicate' },
      });
      expect(mockReadCollection).not.toHaveBeenCalledWith('col-disabled');
      expect(mockResolveDaemon).toHaveBeenCalledTimes(1);
      expect(mockResolveDaemon.mock.calls[0]?.[0]).toMatchObject({
        selections: {
          collectionIds: [],
          skillRefs: [
            { sourceId: 'source-b', skillName: 'duplicate' },
            { sourceId: 'source-a', skillName: 'duplicate' },
          ],
        },
        excludedSkillKeys: ['org:denied/secret'],
      });

      // 4. Even when skillResourceContextEnabled() is false (local-only mode),
      // organizationSkillAllowed still blocks org:denied skills on list & resolve.
      mockScopedContext = false;
      mockResolveDaemon.mockClear();
      const unscopedList = await service.listInvocableInventory({
        providerType: 'cursor',
      });
      expect(unscopedList.success).toBe(true);
      if (unscopedList.success && unscopedList.data) {
        expect(unscopedList.data.entries.map((entry) => entry.name)).toEqual([
          'allowed',
        ]);
      }
      const unscopedDenied = await service.resolveInvocableSelection({
        providerType: 'cursor',
        entry: {
          id: 'cursor:denied-local',
          provider: 'cursor',
          kind: 'skill',
          name: 'secret',
          displayName: '/secret',
          description: '',
          insertText: '/secret ',
          invocationKey: '/secret',
          enableRef: {
            kind: 'skill',
            sourceId: 'org:denied',
            skillName: 'secret',
          },
        },
        selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      });
      expect(unscopedDenied.success).toBe(false);
      expect(mockResolveDaemon).not.toHaveBeenCalled();

      const unscopedColResult = await service.resolveInvocableSelection({
        providerType: 'cursor',
        entry: {
          id: 'cursor:dup-local',
          provider: 'cursor',
          kind: 'skill',
          name: 'duplicate',
          displayName: '/duplicate',
          description: '',
          insertText: '/duplicate ',
          invocationKey: '/duplicate',
          enableRef: {
            kind: 'skill',
            sourceId: 'source-b',
            skillName: 'duplicate',
          },
        },
        selections: {
          collectionIds: ['col-enabled'],
          skillRefs: [],
          pluginRefs: [],
        },
      });
      expect(unscopedColResult.success).toBe(true);
      expect(mockResolveDaemon).toHaveBeenCalledTimes(1);
      expect(mockResolveDaemon.mock.calls[0]?.[0]).toMatchObject({
        excludedSkillKeys: ['org:denied/secret'],
      });
    } finally {
      for (const name of facadeMocked) forgetDoMock(name);
    }
  });
});

// CAN-9911 T08: desktop daemon route and client-definition contract for plugin
// installation (`installBuiltIn`, `installExternal`) with `win32: true`.
// Production registration of the catalog install alias
// (`core.catalog.plugin.install`) on `ELECTRON_DAEMON_DEFINITIONS` awaits T08
// host attachment (`CAN-7798` / `#10752`).
describe('CAN-9911 T08 plugin installation and catalog install alias daemon routes', () => {
  it('routes installBuiltIn and installExternal on win32 with v2 provenance and same-key replay, and exposes them on the desktop daemon client', async () => {
    const { DAEMON_PLUGIN_WRITE_PLATFORMS, createDaemonPluginWriteRoute } =
      await import('../../lib/daemon-plugin-write-route');
    const { ELECTRON_DAEMON_DEFINITIONS } =
      await import('../electron-daemon-host');
    const {
      CORE_CATALOG_PLUGIN_WRITE_CODES,
      CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS,
    } = await import('@canopy/protocol/canopy-core');
    const { CanopyClientError } = await import('@canopy/core-client');

    // All T08 plugin write routes must remain enabled on Windows (`win32: true`).
    expect(DAEMON_PLUGIN_WRITE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    const sent: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      signal: new AbortController().signal,
      manifest: {
        has: (): boolean => true,
        schemaRevisions: new Map(
          Object.entries(CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS),
        ),
      },
      instruction: jest.fn(
        (op: string, params: Record<string, unknown>): Promise<unknown> => {
          sent.push({ op, params });
          if (
            op === 'core.catalog.plugin.installExternal' &&
            params.remote === true &&
            (params.origin as { kind?: string } | undefined)?.kind === 'window'
          ) {
            return Promise.reject(
              new CanopyClientError({
                kind: 'permission_denied',
                code: CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
                message: 'Origin does not match remote flag.',
                retry: { kind: 'never' },
              }),
            );
          }
          const marketplaceId =
            typeof params.marketplaceId === 'string'
              ? params.marketplaceId
              : '';
          const pluginName =
            typeof params.pluginName === 'string' ? params.pluginName : '';
          if (op === 'core.catalog.plugin.installBuiltIn') {
            return Promise.resolve({
              success: true,
              data: {
                plugin: {
                  marketplaceId,
                  name: pluginName,
                },
                providerOutcomes: {
                  claude: { installed: true },
                  codex: { installed: false, error: 'unsupported' },
                },
              },
            });
          }
          return Promise.resolve({
            success: true,
            data: {
              marketplaceId,
              name: pluginName,
            },
          });
        },
      ),
    };
    type RouteSession = Parameters<
      typeof createDaemonPluginWriteRoute
    >[0] extends {
      session?: () => Promise<infer S>;
    }
      ? S
      : never;
    const route = createDaemonPluginWriteRoute({
      platform: 'win32',
      reachable: (): boolean => true,
      session: () => Promise.resolve(client as unknown as RouteSession),
      unreachableReason: (): null => null,
    });
    const inProcess = jest.fn(() =>
      Promise.resolve({ success: true, fallback: true }),
    );

    // Accepted/rejected providers & same-key replay forwarding on win32.
    const builtInOutcome = await route.installBuiltIn(
      {
        marketplaceId: 'builtin/app',
        pluginName: 'starter',
        providers: ['claude', 'codex'],
        idempotencyKey: 't08-win32-builtin-key',
      },
      inProcess,
    );
    expect(builtInOutcome.routed).toBe(true);
    expect(sent[0]).toMatchObject({
      op: 'core.catalog.plugin.installBuiltIn',
      params: {
        marketplaceId: 'builtin/app',
        pluginName: 'starter',
        providers: ['claude', 'codex'],
        _meta: { idempotencyKey: 't08-win32-builtin-key' },
      },
    });

    // Window & remoteDevice provenance shape on win32, plus same-key replay.
    const remoteOutcome = await route.installExternal(
      {
        marketplaceId: 'acme/plugins',
        pluginName: 'alpha',
        sourceUrl: '',
        remote: true,
        origin: {
          kind: 'remoteDevice',
          deviceId: 'phone-1',
          clientInstanceId: 'remote-bridge:9',
        },
        idempotencyKey: 't08-win32-ext-key',
      },
      inProcess,
    );
    expect(remoteOutcome.routed).toBe(true);
    expect(sent[1]).toMatchObject({
      op: 'core.catalog.plugin.installExternal',
      params: {
        remote: true,
        origin: {
          kind: 'remoteDevice',
          deviceId: 'phone-1',
          clientInstanceId: 'remote-bridge:9',
        },
        _meta: { idempotencyKey: 't08-win32-ext-key' },
      },
    });

    // Forged origin refusal must not fall back to inProcess.
    const forgedOutcome = await route.installExternal(
      {
        marketplaceId: 'acme/plugins',
        pluginName: 'alpha',
        sourceUrl: '',
        remote: true,
        origin: {
          kind: 'window',
          clientInstanceId: 'electron-web-contents:7',
        },
      },
      inProcess,
    );
    expect(forgedOutcome).toEqual({
      routed: true,
      result: { success: false, error: 'Origin does not match remote flag.' },
    });
    expect(inProcess).not.toHaveBeenCalled();

    const registeredInstructions = Object.keys(
      ELECTRON_DAEMON_DEFINITIONS.instructions,
    );
    expect(registeredInstructions).toEqual(
      expect.arrayContaining([
        'core.catalog.plugin.installBuiltIn',
        'core.catalog.plugin.installExternal',
      ]),
    );
  });

  // Pending T08 production attachment (`CAN-7798` / `#10752`): do not register
  // a dormant `core.catalog.plugin.install` definition on the desktop daemon
  // client until core-daemon composes its production install host.
  it.skip('exposes core.catalog.plugin.install on ELECTRON_DAEMON_DEFINITIONS [pending T08 production attachment, CAN-7798 #10752]', () => {
    expect(true).toBe(false);
  });
});

import type * as PlanWriteRouteModule from '../../lib/daemon-plan-detected-write-route';
import type * as PlanWriteHealthModule from '../electron-daemon-health';
import type * as PlanWriteConnectionModule from '../electron-daemon-connection';
import type * as PlanWritePlatformModule from '@canopy/core-platform';
import type * as PlanWriteClientModule from '@canopy/core-client';
import type * as PlanWriteRuntimeModule from '@canopy/core-runtime';

/**
 * Every detected-plan scan and update is sent to the daemon, the file's only
 * writer, on every platform (CAN-9910). Nothing runs in process: a daemon
 * latched or unreachable, or one that doesn't offer the write, refuses it as
 * `unavailable` before the send; a reply lost after the send is "may have
 * completed" under the same key; a typed refusal is the answer. The caller's
 * key is sent bound to its principal.
 */
describe('daemon detected-plan write route (CAN-9910)', () => {
  type RouteModule = typeof PlanWriteRouteModule;
  const mockGet = jest.fn<Promise<unknown>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let route: RouteModule;
  let health: typeof PlanWriteHealthModule;
  let platform: typeof PlanWritePlatformModule;
  let markUnreachable: typeof PlanWriteConnectionModule.markUnreachable;
  let CanopyClientError: typeof PlanWriteClientModule.CanopyClientError;
  let CanopyOperationError: typeof PlanWriteRuntimeModule.CanopyOperationError;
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
      platform = await import('@canopy/core-platform');
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      route = await import('../../lib/daemon-plan-detected-write-route');
    });
  });

  beforeEach(() => {
    mockLatched = false;
    mockGet.mockReset();
    mockNoteFallback.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({ authorityId: 'golden-authority' });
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
        .mockImplementation(() => 'win32'),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    forgetDoMock('../electron-daemon-access');
  });

  const SCAN = {
    scope: { projectId: 'golden-ws', worktreeId: 'golden-wt' },
    chatId: 'golden-chat',
    candidatePaths: ['plan.md'],
  };
  const CALLER = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'renderer',
    authorityId: 'local',
    interfaceKind: 'desktop' as const,
    grants: ['core.plan.write' as const],
  };

  function session(options: {
    offers?: boolean;
    instruction: (...args: unknown[]) => Promise<unknown>;
    aborted?: boolean;
    closesOnSend?: boolean;
    close?: () => Promise<void>;
  }): {
    client: unknown;
    signal: AbortSignal;
    lease: { state: string };
    close: () => Promise<void>;
  } {
    const controller = new AbortController();
    if (options.aborted) controller.abort();
    return {
      signal: controller.signal,
      lease: { state: 'active' },
      // As the connection cache does: a close ends the session at once.
      close: (): Promise<void> => {
        controller.abort();
        return options.close?.() ?? Promise.resolve();
      },
      client: {
        signal: controller.signal,
        manifest: { has: (): boolean => options.offers ?? true },
        instruction: (...args: unknown[]): Promise<unknown> => {
          if (options.closesOnSend) controller.abort();
          return options.instruction(...args);
        },
      },
    };
  }

  it('selects every platform, Windows included', () => {
    expect(route.DAEMON_PLAN_DETECTED_WRITE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it("sends the scan with the caller's key bound to its principal and answers the daemon's result", async () => {
    const answer = { detected: [], newlyDetected: [] };
    const instruction = jest.fn().mockResolvedValue(answer);
    mockGet.mockResolvedValue(session({ instruction }));
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-1'),
    ).resolves.toBe(answer);
    const [operation, params, options] = instruction.mock.calls[0] as [
      unknown,
      unknown,
      {
        metadata: { idempotencyKey: string; deadlineAt: string };
        signal: AbortSignal;
      },
    ];
    expect([operation, params]).toEqual(['core.plan.detected.scan', SCAN]);
    expect(options.metadata.idempotencyKey).toBe(
      route.forwardedDetectedPlanKey(
        'core.plan.detected.scan',
        'local-desktop-user',
        'key-1',
      ),
    );
    // The reply deadline, sent to the daemon too.
    expect(Date.parse(options.metadata.deadlineAt)).toBeGreaterThan(Date.now());
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      principalId: 'local-desktop-user',
      grants: ['core.plan.write'],
    });
  });

  it('refuses as unavailable, sending nothing, while the daemon is latched', async () => {
    mockLatched = true;
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-2'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('refuses as unavailable and shows an unreachable daemon, sending nothing', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('no daemon'), 'connection_lost'),
    );
    await expect(
      route.updateDetectedPlanOnDaemon(
        { scope: SCAN.scope, entryId: 'entry-1', status: 'dismissed' },
        CALLER,
        'key-3',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'plan_reads',
      'connection_lost',
    );
  });

  it('refuses as unavailable when the daemon does not offer the write', async () => {
    const instruction = jest.fn();
    mockGet.mockResolvedValue(session({ offers: false, instruction }));
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-4'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(instruction).not.toHaveBeenCalled();
  });

  it('answers a reply lost after the send as may-have-completed under the same key', async () => {
    mockGet.mockResolvedValue(
      session({
        closesOnSend: true,
        instruction: () => Promise.reject(new Error('closed')),
      }),
    );
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-5'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('answers a reply that misses its deadline after the send as may-have-completed under the same key', async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'nextTick'] });
    try {
      const instruction = jest.fn(
        (): Promise<unknown> => new Promise<unknown>(() => undefined),
      );
      mockGet.mockResolvedValue(session({ instruction }));
      const outcome = route
        .scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-deadline')
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(
        route.DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS,
      );
      await expect(outcome).resolves.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
      // The daemon is given the same deadline, so it stops the write too.
      const [, , options] = instruction.mock.calls[0] as unknown as [
        unknown,
        unknown,
        { metadata: { deadlineAt: string }; signal: AbortSignal },
      ];
      expect(Date.parse(options.metadata.deadlineAt)).toBeLessThanOrEqual(
        Date.now(),
      );
      expect(options.signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("sends the caller's own earlier deadline to the daemon and gives up at it as may-have-completed under the same key", async () => {
    jest.useFakeTimers({ doNotFake: ['performance', 'nextTick'] });
    try {
      const instruction = jest.fn(
        (): Promise<unknown> => new Promise<unknown>(() => undefined),
      );
      mockGet.mockResolvedValue(session({ instruction }));
      const callerDeadline = new Date(Date.now() + 5_000).toISOString();
      const outcome = route
        .updateDetectedPlanOnDaemon(
          { scope: SCAN.scope, entryId: 'entry-1', status: 'dismissed' },
          CALLER,
          'key-caller-deadline',
          undefined,
          callerDeadline,
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      expect(instruction).toHaveBeenCalledTimes(1);
      const [, , options] = instruction.mock.calls[0] as unknown as [
        unknown,
        unknown,
        { metadata: { deadlineAt: string }; signal: AbortSignal },
      ];
      // The daemon ends the write at the caller's deadline, not the route's
      // later one, so nothing it hasn't saved by then is saved.
      expect(options.metadata.deadlineAt).toBe(callerDeadline);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(options.signal.aborted).toBe(true);
      await expect(outcome).resolves.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      // A caller deadline later than the route's own is not waited for.
      const later = route
        .scanDetectedPlansOnDaemon(
          SCAN,
          CALLER,
          'key-caller-later',
          undefined,
          new Date(Date.now() + 120_000).toISOString(),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(0);
      const [, , laterOptions] = instruction.mock.calls[1] as unknown as [
        unknown,
        unknown,
        { metadata: { deadlineAt: string } },
      ];
      expect(Date.parse(laterOptions.metadata.deadlineAt)).toBe(
        Date.now() + route.DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS,
      );
      await jest.advanceTimersByTimeAsync(
        route.DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS,
      );
      await expect(later).resolves.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("answers a caller's cancel after the send as may-have-completed under the same key; the daemon, which hears no cancel, keeps the write's deadline", async () => {
    const instruction = jest.fn(
      (): Promise<unknown> => new Promise<unknown>(() => undefined),
    );
    mockGet.mockResolvedValue(session({ instruction }));
    const caller = new AbortController();
    const callerDeadline = new Date(Date.now() + 10_000).toISOString();
    const outcome = route
      .updateDetectedPlanOnDaemon(
        { scope: SCAN.scope, entryId: 'entry-1', status: 'dismissed' },
        CALLER,
        'key-caller-cancel',
        caller.signal,
        callerDeadline,
      )
      .catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));
    expect(instruction).toHaveBeenCalledTimes(1);
    const [, , options] = instruction.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { metadata: { deadlineAt: string }; signal: AbortSignal },
    ];
    expect(options.metadata.deadlineAt).toBe(callerDeadline);
    expect(options.signal.aborted).toBe(false);
    caller.abort();
    // Only the local wait ends: the wire has no cancel, so the daemon may
    // still save until the deadline it was sent, and the answer stays
    // uncertain.
    expect(options.signal.aborted).toBe(true);
    await expect(outcome).resolves.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('refuses as unavailable, sending nothing, on a session already closed', async () => {
    const instruction = jest.fn();
    mockGet.mockResolvedValue(session({ aborted: true, instruction }));
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-closed'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(instruction).not.toHaveBeenCalled();
  });

  it('answers a lease fenced after dispatch as may-have-completed, and a lease missing at dispatch as unavailable', async () => {
    const refusedWith = async (
      payload: ConstructorParameters<typeof CanopyClientError>[0],
    ): Promise<unknown> => {
      mockGet.mockResolvedValue(
        session({
          instruction: () => Promise.reject(new CanopyClientError(payload)),
        }),
      );
      return route
        .scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-lease')
        .catch((error: unknown) => error);
    };
    await expect(
      refusedWith({
        kind: 'not_found',
        message: 'The client lease expired.',
        retry: { kind: 'same_idempotency_key' },
      }),
    ).resolves.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    await expect(
      refusedWith({
        kind: 'not_found',
        message: 'A client lease is required.',
        retry: { kind: 'never' },
      }),
    ).resolves.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
  });

  it('sends nothing for a call that ended while the session was opening', async () => {
    const instruction = jest.fn();
    mockGet.mockResolvedValue(session({ instruction }));
    const ended = new AbortController();
    ended.abort();
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-ended', ended.signal),
    ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
    expect(instruction).not.toHaveBeenCalled();
  });

  it("answers the daemon's typed refusal as it is", async () => {
    const payload = {
      kind: 'failed_precondition' as const,
      code: 'core.plan.damagedState' as const,
      message:
        "This worktree's detected plans could not be read, so they were left unchanged.",
      details: { reason: 'DAMAGED_STATE' },
      retry: { kind: 'never' as const },
    };
    mockGet.mockResolvedValue(
      session({
        instruction: () => Promise.reject(new CanopyClientError(payload)),
      }),
    );
    const refusal = await route
      .scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-6')
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CanopyOperationError);
    expect(refusal).toMatchObject({ payload });
  });

  it('replaces a session opened before ownership was reclaimed once, and sends on the new one', async () => {
    let now = 1_000_000;
    spies.push(jest.spyOn(performance, 'now').mockImplementation(() => now));
    const stale = jest.fn();
    const close = jest.fn(() => Promise.resolve());
    const answer = { detected: [], newlyDetected: [] };
    const fresh = jest.fn().mockResolvedValue(answer);
    mockGet
      .mockResolvedValueOnce(
        session({ offers: false, instruction: stale, close }),
      )
      .mockResolvedValueOnce(session({ instruction: fresh }));
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-reclaim'),
    ).resolves.toBe(answer);
    expect(close).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledTimes(1);

    // A daemon that still hasn't reclaimed ownership is not reopened on
    // every write: within the interval the refusal is immediate.
    now += 10_000;
    const lacking = jest.fn(() => Promise.resolve());
    mockGet.mockReset();
    mockGet.mockImplementation(() =>
      Promise.resolve(
        session({ offers: false, instruction: stale, close: lacking }),
      ),
    );
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-still-1'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    now += 500;
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-still-2'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(lacking).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(stale).not.toHaveBeenCalled();
  });

  it('closes nothing while the session acquires its lease, even with a client lacking the write', async () => {
    const close = jest.fn(() => Promise.resolve());
    const acquiring = session({ offers: false, instruction: jest.fn(), close });
    acquiring.lease.state = 'acquiring';
    mockGet.mockResolvedValue(acquiring);
    spies.push(jest.spyOn(performance, 'now').mockReturnValue(9_000_000));
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-acquiring'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(close).not.toHaveBeenCalled();
  });

  it('refuses as unavailable, closing nothing, while the session recovers its lease', async () => {
    const close = jest.fn(() => Promise.resolve());
    const controller = new AbortController();
    mockGet.mockResolvedValue({
      signal: controller.signal,
      close,
      get client(): never {
        throw new Error('The lease is reconnecting.');
      },
    });
    await expect(
      route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-recovering'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(close).not.toHaveBeenCalled();
  });

  it('shares one reopen between writes that find the same pre-reclaim session', async () => {
    spies.push(jest.spyOn(performance, 'now').mockReturnValue(5_000_000));
    let finishClose!: () => void;
    const close = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    );
    const stale = jest.fn();
    const answer = { detected: [], newlyDetected: [] };
    const fresh = jest.fn().mockResolvedValue(answer);
    const lacking = session({ offers: false, instruction: stale, close });
    const offering = session({ instruction: fresh });
    mockGet.mockReset();
    mockGet
      .mockResolvedValueOnce(lacking)
      .mockResolvedValueOnce(lacking)
      .mockResolvedValue(offering);
    const first = route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-a');
    const second = route.scanDetectedPlansOnDaemon(SCAN, CALLER, 'key-b');
    await new Promise((resolve) => setImmediate(resolve));
    finishClose();
    await expect(first).resolves.toBe(answer);
    await expect(second).resolves.toBe(answer);
    expect(close).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledTimes(2);
  });
});

describe('daemon agent providers route (CAN-9909)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';

  let route: typeof AgentProvidersRouteModule;
  let CanopyClientError: typeof MemoryReadsClientModule.CanopyClientError;
  let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;
  let health: typeof MemoryReadsHealthModule;
  let platform: typeof MemoryReadsPlatformModule;
  const spies: jest.SpyInstance[] = [];
  const MOCKED = ['../electron-daemon-access'] as const;

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    await jest.isolateModulesAsync(async () => {
      health = await import('../electron-daemon-health');
      platform = await import('@canopy/core-platform');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route =
        await import('../../agent-providers/daemon-agent-providers-route');
    });
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset().mockResolvedValue({
      authorityId: 'local-auth',
      canonicalDataRoot: '/d',
    });
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (...args: unknown[]): void => {
          mockSetConsumerEnabled(...args);
        },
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
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  const PLATFORM_ON_DAEMON = {
    authorityId: 'local-auth',
    targetId: 'local:in-process',
    providerIds: ['claude', 'codex'] as ('claude' | 'codex')[],
  };
  const PLATFORM_IN_PROCESS = {
    authorityId: 'local',
    targetId: 'local:in-process',
    providerIds: ['claude'] as 'claude'[],
  };

  it('selects darwin, linux and win32', () => {
    expect(route.DAEMON_AGENT_PROVIDERS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
    'routes antigravity-runtime:host-support (worker.agent.provider.platform.get) on %s with exact worker.agent.read grant',
    async (os) => {
      mockPlatform = os;
      const query = jest.fn(() => Promise.resolve(PLATFORM_ON_DAEMON));
      mockGet.mockResolvedValue({
        client: { query, signal: new AbortController().signal },
      });

      const platformFallback = jest.fn(() =>
        Promise.resolve(PLATFORM_IN_PROCESS),
      );
      await expect(
        route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
      ).resolves.toEqual(PLATFORM_ON_DAEMON);
      expect(platformFallback).not.toHaveBeenCalled();
      expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
        'model_harness_overrides',
        true,
      );
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:agent-providers',
        authorityId: 'local-auth',
        interfaceKind: 'desktop',
        grants: ['worker.agent.read'],
      });
      expect(query).toHaveBeenCalledWith('worker.agent.provider.platform.get', {
        scope: {},
      });
    },
  );

  it('falls back in process when latched, unreachable, unsupported or lease lapsed, and rethrows real domain refusals', async () => {
    const platformFallback = jest.fn(() =>
      Promise.resolve(PLATFORM_IN_PROCESS),
    );

    mockLatched = true;
    await expect(
      route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
    ).resolves.toEqual(PLATFORM_IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();

    mockLatched = false;
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(
      route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
    ).resolves.toEqual(PLATFORM_IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'model_harness_overrides',
      'connection_lost',
    );

    platformFallback.mockClear();
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(() =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'not served',
              retry: { kind: 'never' },
            }),
          ),
        ),
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
    ).resolves.toEqual(PLATFORM_IN_PROCESS);
    expect(platformFallback).toHaveBeenCalledTimes(1);

    platformFallback.mockClear();
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(() =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          ),
        ),
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
    ).resolves.toEqual(PLATFORM_IN_PROCESS);
    expect(platformFallback).toHaveBeenCalledTimes(1);

    // Real domain refusals are NOT swallowed by fallback.
    platformFallback.mockClear();
    mockGet.mockResolvedValue({
      client: {
        query: jest.fn(() =>
          Promise.reject(
            new CanopyClientError({
              kind: 'internal',
              message: 'The agent provider platform support could not be read.',
              retry: { kind: 'never' },
            }),
          ),
        ),
        signal: new AbortController().signal,
      },
    });
    await expect(
      route.getProviderPlatformInDaemon({ scope: {} }, platformFallback),
    ).rejects.toMatchObject({
      payload: {
        kind: 'internal',
        message: 'The agent provider platform support could not be read.',
      },
    });
    expect(platformFallback).not.toHaveBeenCalled();
  });
});

describe('daemon telemetry-sharing enable route (CAN-9905 / CAN-6997)', () => {
  const mockGet = jest.fn();
  const mockFilesContext = jest.fn();
  const mockPeekHost = jest.fn();
  const mockClaimOwner = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  const mockNoteFallback = jest.fn();
  const mockSyncPreferencesFromAuthority = jest.fn();
  const mockRunAfterPendingPreferenceSaves = jest.fn();
  let mockTelemetrySharingChoiceRevision = 0;
  const mockReadAccountWithStatus = jest.fn();
  const mockIsSessionExpired = jest.fn();
  const mockIsSameDataRoot = jest.fn();
  let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
  let mockLatched = false;
  let route: typeof TelemetrySharingRouteModule;
  let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;

  const ACTIVE_ACCOUNT_ID = 'acct-main-9905';
  const ACTIVE_ACCOUNT_READ = {
    status: 'ok' as const,
    entry: {
      apiKey: 'canopy_live_main_token',
      account: {
        id: ACTIVE_ACCOUNT_ID,
        name: 'Test User',
        email: 'user@example.com',
        role: 'DEVELOPER' as const,
      },
    },
  };

  const mockPaths = [
    '@canopy/core-platform',
    '../electron-daemon-access',
    '../electron-daemon-owner',
    '../electron-daemon-health',
    '../../lib/paths',
    '../../lib/preferences-store',
    '../../lib/canopy-cloud-account-store',
    '../../canopy-cloud/session-status',
    '../../lib/main-process-logging',
  ];

  function makeSession(options: {
    hasOp: boolean;
    instruction?: jest.Mock;
    close?: jest.Mock;
    runtimeId?: string;
    daemonEpoch?: number;
  }): {
    client: {
      instruction: jest.Mock;
      manifest: { has: (kind: string, op: string) => boolean };
      signal: AbortSignal;
      identity: { runtimeId: string; daemonEpoch: number };
    };
    close: jest.Mock;
  } {
    const close = options.close ?? jest.fn(() => Promise.resolve());
    return {
      client: {
        instruction: options.instruction ?? jest.fn(),
        manifest: {
          has: (kind: string, op: string): boolean =>
            options.hasOp &&
            kind === 'operations' &&
            op === 'core.config.telemetrySharing.enable',
        },
        signal: new AbortController().signal,
        identity: {
          runtimeId: options.runtimeId ?? 'runtime-telemetry-1',
          daemonEpoch: options.daemonEpoch ?? 1,
        },
      },
      close,
    };
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockGet.mockReset();
    mockClaimOwner.mockReset();
    mockReadAccountWithStatus.mockReset();
    mockIsSessionExpired.mockReset();
    mockRunAfterPendingPreferenceSaves.mockReset();
    mockTelemetrySharingChoiceRevision = 0;
    mockPlatform = 'darwin';
    mockLatched = false;
    mockFilesContext.mockResolvedValue({
      authorityId: 'authority-local',
      canonicalDataRoot: '/tmp/canopy-data',
    });
    mockPeekHost.mockReturnValue({
      owner: { hasSpawned: (): boolean => true },
    });
    mockClaimOwner.mockResolvedValue({});
    mockIsSameDataRoot.mockResolvedValue(true);
    mockSyncPreferencesFromAuthority.mockResolvedValue(undefined);
    mockRunAfterPendingPreferenceSaves.mockImplementation(
      async <T>(op: () => Promise<T>) => ({
        status: 'ran' as const,
        result: await op(),
      }),
    );
    mockReadAccountWithStatus.mockResolvedValue(ACTIVE_ACCOUNT_READ);
    mockIsSessionExpired.mockReturnValue(false);

    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-platform', () => ({
        hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' =>
          mockPlatform,
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): { get: typeof mockGet } => ({
          get: mockGet,
        }),
        getElectronDaemonFilesContext: (): unknown => mockFilesContext(),
        peekElectronDaemonHost: (): unknown => mockPeekHost(),
      }));
      jest.doMock('../electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: (): unknown => mockClaimOwner(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: (...args: unknown[]) => void;
          noteFallback: (...args: unknown[]) => void;
        } => ({
          isLatched: (): boolean => mockLatched,
          setConsumerEnabled: (...args: unknown[]): void => {
            mockSetConsumerEnabled(...args);
          },
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      jest.doMock('../../lib/paths', () => ({
        getDataDir: (): string => '/tmp/canopy-data',
        isSameDataRoot: (...args: unknown[]): unknown =>
          mockIsSameDataRoot(...args),
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        syncPreferencesFromAuthority: (): unknown =>
          mockSyncPreferencesFromAuthority(),
        runAfterPendingPreferenceSaves: (op: () => Promise<unknown>): unknown =>
          mockRunAfterPendingPreferenceSaves(op),
        readTelemetrySharingChoiceRevision: (): number =>
          mockTelemetrySharingChoiceRevision,
      }));
      jest.doMock('../../lib/canopy-cloud-account-store', () => ({
        readCanopyCloudAccountWithStatus: (...args: unknown[]): unknown =>
          mockReadAccountWithStatus(...args),
      }));
      jest.doMock('../../canopy-cloud/session-status', () => ({
        isCanopyCloudSessionExpired: (...args: unknown[]): unknown =>
          mockIsSessionExpired(...args),
      }));
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessWarn: jest.fn(),
      }));

      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../lib/daemon-telemetry-sharing-route');
    });
  });

  afterEach(() => {
    route?.resetDaemonTelemetrySharingSessionForTests();
    for (const target of mockPaths) {
      forgetDoMock(target);
    }
  });

  it('selects darwin, linux, and win32 and keeps protocol scope map in lockstep with ui-shared', () => {
    expect(route.DAEMON_TELEMETRY_SHARING_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const uiFeatures = jest.requireActual<typeof UiDataSharingFeaturesModule>(
      '@canopy/ui-shared/lib/data-sharing-features',
    );
    expect(protocol.CORE_CONFIG_TELEMETRY_SHARING_OPT_IN_SCOPES).toEqual(
      uiFeatures.DATA_SHARING_OPT_IN_SCOPES,
    );
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes core.config.telemetrySharing.enable over the proven desktop peer on %s with main active expectedAccountId and syncs preferences on save',
    async (platform) => {
      mockPlatform = platform;
      const recorded: Array<{
        op: string;
        params: unknown;
        options?: { signal?: AbortSignal };
      }> = [];
      const instruction = jest.fn(
        (
          op: string,
          params: unknown,
          options?: { signal?: AbortSignal },
        ): Promise<{
          status: 'saved';
          changedScopes: ['metadata'];
          skippedScopes: [];
        }> => {
          recorded.push({ op, params, options });
          return Promise.resolve({
            status: 'saved',
            changedScopes: ['metadata'],
            skippedScopes: [],
          });
        },
      );
      mockGet.mockResolvedValue(makeSession({ hasOp: true, instruction }));

      const result = await route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      });

      expect(result).toEqual({
        status: 'saved',
        changedScopes: ['metadata'],
        skippedScopes: [],
      });
      expect(mockReadAccountWithStatus).toHaveBeenCalledWith({ cache: false });
      expect(mockGet).toHaveBeenCalledWith(
        expect.objectContaining({
          principalId: 'local-desktop-user',
          interfaceKind: 'desktop',
          grants: [protocol.CORE_CONFIG_TELEMETRY_SHARING_GRANTS.write],
        }),
        expect.any(AbortSignal),
      );
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.op).toBe('core.config.telemetrySharing.enable');
      expect(recorded[0]?.params).toEqual({
        feature: 'shared-projects',
        organizationId: null,
        expectedAccountId: ACTIVE_ACCOUNT_ID,
      });
      expect(recorded[0]?.options?.signal).toBeInstanceOf(AbortSignal);
      expect(mockSyncPreferencesFromAuthority).toHaveBeenCalledTimes(1);
    },
  );

  it('fails closed on absent, unknown, unreadable, or expired main cloud account without calling daemon', async () => {
    const cases: Array<{
      name: string;
      readResult: unknown;
      expired?: boolean;
    }> = [
      {
        name: 'signed out (null entry)',
        readResult: { status: 'ok', entry: null },
      },
      {
        name: 'missing account info',
        readResult: {
          status: 'ok',
          entry: { apiKey: 'canopy_live_main_token' },
        },
      },
      {
        name: 'blank account id',
        readResult: {
          status: 'ok',
          entry: {
            apiKey: 'canopy_live_main_token',
            account: {
              id: '   ',
              name: 'Test',
              email: 'u@example.com',
              role: 'DEVELOPER',
            },
          },
        },
      },
      {
        name: 'blank apiKey',
        readResult: {
          status: 'ok',
          entry: {
            apiKey: '  ',
            account: {
              id: ACTIVE_ACCOUNT_ID,
              name: 'Test',
              email: 'u@example.com',
              role: 'DEVELOPER',
            },
          },
        },
      },
      {
        name: 'unreadable account store',
        readResult: {
          status: 'unavailable',
          error: new Error('keychain locked'),
        },
      },
      {
        name: 'expired main session',
        readResult: ACTIVE_ACCOUNT_READ,
        expired: true,
      },
    ];

    for (const testCase of cases) {
      mockGet.mockClear();
      mockRunAfterPendingPreferenceSaves.mockClear();
      mockReadAccountWithStatus.mockResolvedValueOnce(testCase.readResult);
      mockIsSessionExpired.mockReturnValue(testCase.expired === true);

      const reply = await route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      });
      expect(reply).toEqual({
        status: 'refused',
        reason: 'account-unavailable',
      });
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockRunAfterPendingPreferenceSaves).not.toHaveBeenCalled();
    }
    mockIsSessionExpired.mockReturnValue(false);
  });

  it('serializes opt-in after earlier pending preference saves and refuses when outbox saves remain held', async () => {
    const order: string[] = [];
    const instruction = jest.fn(() => {
      order.push('opt-in-instruction');
      return Promise.resolve({
        status: 'saved',
        changedScopes: ['metadata'],
        skippedScopes: [],
      });
    });
    mockGet.mockResolvedValue(makeSession({ hasOp: true, instruction }));

    // Held outbox entry refuses without invoking the daemon instruction or syncing.
    mockRunAfterPendingPreferenceSaves.mockResolvedValueOnce({
      status: 'pending-outbox',
    });
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(instruction).not.toHaveBeenCalled();
    expect(mockSyncPreferencesFromAuthority).not.toHaveBeenCalled();

    // When an earlier save settles/drains first, opt-in dispatches strictly afterwards.
    mockRunAfterPendingPreferenceSaves.mockImplementationOnce(
      async (op: () => Promise<unknown>) => {
        order.push('earlier-outbox-drained');
        const result = await op();
        order.push('serialized-complete');
        return { status: 'ran', result };
      },
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({
      status: 'saved',
      changedScopes: ['metadata'],
      skippedScopes: [],
    });
    expect(order).toEqual([
      'earlier-outbox-drained',
      'opt-in-instruction',
      'serialized-complete',
    ]);
  });

  it('refreshes a stale pre-handover session once after verified owner handover, fails closed when unverified, and does not loop on unsupported daemons', async () => {
    // 1. Handover not yet verified: claimOwnership fails, hasSpawned stays false -> fails closed without closing session.
    let spawned = false;
    mockPeekHost.mockImplementation(() => ({
      owner: { hasSpawned: (): boolean => spawned },
    }));
    mockClaimOwner.mockRejectedValueOnce(new Error('not owner yet'));
    const preHandoverClose = jest.fn(() => Promise.resolve());
    const staleSession = makeSession({
      hasOp: false,
      close: preHandoverClose,
      runtimeId: 'rt-handover',
      daemonEpoch: 7,
    });
    mockGet.mockResolvedValueOnce(staleSession);

    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(preHandoverClose).not.toHaveBeenCalled();

    // 2. Handover then succeeds on retry: claimOwnership flips hasSpawned -> closes stale session, reopens once, succeeds!
    mockClaimOwner.mockImplementationOnce(() => {
      spawned = true;
      return Promise.resolve({});
    });
    const postHandoverInstruction = jest.fn(() =>
      Promise.resolve({
        status: 'saved',
        changedScopes: ['metadata'],
        skippedScopes: [],
      }),
    );
    const provenSession = makeSession({
      hasOp: true,
      instruction: postHandoverInstruction,
      runtimeId: 'rt-handover',
      daemonEpoch: 7,
    });
    mockGet
      .mockResolvedValueOnce(staleSession)
      .mockResolvedValueOnce(provenSession);

    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({
      status: 'saved',
      changedScopes: ['metadata'],
      skippedScopes: [],
    });
    expect(preHandoverClose).toHaveBeenCalledTimes(1);
    expect(postHandoverInstruction).toHaveBeenCalledTimes(1);

    // 3. Genuinely unsupported daemon on a verified peer: reopens once, fails closed, and subsequent retry does not reopen again.
    route.resetDaemonTelemetrySharingSessionForTests();
    spawned = true;
    const unsupportedClose1 = jest.fn(() => Promise.resolve());
    const unsupportedClose2 = jest.fn(() => Promise.resolve());
    const unsupportedSession1 = makeSession({
      hasOp: false,
      close: unsupportedClose1,
      runtimeId: 'rt-old-build',
      daemonEpoch: 2,
    });
    const unsupportedSession2 = makeSession({
      hasOp: false,
      close: unsupportedClose2,
      runtimeId: 'rt-old-build',
      daemonEpoch: 2,
    });
    mockGet
      .mockResolvedValueOnce(unsupportedSession1)
      .mockResolvedValueOnce(unsupportedSession2)
      .mockResolvedValueOnce(unsupportedSession2);

    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(unsupportedClose1).toHaveBeenCalledTimes(1);

    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(unsupportedClose2).not.toHaveBeenCalled();
  });

  it('fails closed on daemon outage, missing manifest op, data-root mismatch, or refusal without touching main preferences', async () => {
    // Latched daemon fails closed
    mockLatched = true;
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(mockGet).not.toHaveBeenCalled();

    // Unreachable daemon fails closed and records fallback health
    mockLatched = false;
    mockGet.mockRejectedValue(
      markUnreachable(new Error('daemon down'), 'connection_lost'),
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'preferences',
      'connection_lost',
    );
    expect(mockSyncPreferencesFromAuthority).not.toHaveBeenCalled();

    // Data root mismatch fails closed
    mockIsSameDataRoot.mockResolvedValueOnce(false);
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });

    // Missing operation in manifest fails closed (even after one post-handover reopen)
    mockGet
      .mockResolvedValueOnce(
        makeSession({ hasOp: false, runtimeId: 'rt-missing', daemonEpoch: 3 }),
      )
      .mockResolvedValueOnce(
        makeSession({ hasOp: false, runtimeId: 'rt-missing', daemonEpoch: 3 }),
      );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });

    // Refused reply from daemon does not sync preferences
    mockGet.mockResolvedValueOnce(
      makeSession({
        hasOp: true,
        instruction: jest.fn(() =>
          Promise.resolve({ status: 'refused', reason: 'account-unavailable' }),
        ),
      }),
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'account-unavailable' });
    expect(mockSyncPreferencesFromAuthority).not.toHaveBeenCalled();
  });

  it('proves Electron main telemetry-sharing:enable-for-feature handler has no local write path (Rule 4)', () => {
    const fs = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
    const nodePath =
      jest.requireActual<typeof MemoryReadsPathModule>('node:path');
    const preferencesIpcPath = nodePath.resolve(
      __dirname,
      '../../ipc/preferences.ts',
    );
    const source = fs.readFileSync(preferencesIpcPath, 'utf8');
    const start = source.indexOf(
      'IPC_CHANNELS.telemetrySharingEnableForFeature',
    );
    const end = source.indexOf('IPC_CHANNELS.telemetrySharingDismissOptInHint');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handlerBlock = source.slice(start, end);
    expect(handlerBlock).toContain('enableTelemetrySharingForFeatureInDaemon');
    expect(handlerBlock).not.toContain('updatePreferencesFile');
    expect(handlerBlock).not.toContain('requireDataSharingOptInAuthority');
    expect(handlerBlock).not.toContain(
      'requireDataSharingPersonalOptInAuthority',
    );
  });

  it('real preferences-store runAfterPendingPreferenceSaves refuses while outbox holds a sharing save and runs strictly after drain', async () => {
    const fs = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
    const nodePath =
      jest.requireActual<typeof MemoryReadsPathModule>('node:path');
    const os = jest.requireActual<typeof CatalogOsModule>('node:os');
    const tempDir = fs.mkdtempSync(
      nodePath.join(os.tmpdir(), 'canopy-ts-outbox-'),
    );
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = tempDir;

    // Seed a persisted preference-outbox.json holding an earlier telemetrySharing save.
    fs.writeFileSync(
      nodePath.join(tempDir, 'preference-outbox.json'),
      JSON.stringify({
        version: 1,
        producer: 'electron_main',
        revocations: [],
        entries: [
          {
            route: 'caller',
            patch: {
              telemetrySharing: {
                metadata: 'off',
                plans: 'off',
                summaries: 'off',
                transcripts: 'off',
              },
            },
          },
        ],
      }),
      'utf8',
    );

    const events: string[] = [];
    let daemonOnline = false;
    let storedDoc: Record<string, unknown> = {
      telemetrySharing: {
        metadata: 'organization',
        plans: 'off',
        summaries: 'off',
        transcripts: 'off',
      },
    };
    const REV_1 = `sha256:${'a'.repeat(64)}`;
    const REV_2 = `sha256:${'b'.repeat(64)}`;
    const daemonClient = {
      signal: new AbortController().signal,
      identity: {
        runtimeId: 'rt-outbox',
        authorityId: 'authority-local',
        daemonEpoch: 1,
      },
      manifest: { has: (): boolean => true },
      query: jest.fn(() =>
        Promise.resolve({
          revision: REV_1,
          value: storedDoc,
          stored: storedDoc,
          enforcedPaths: [],
          loadError: null,
          legacyClientLocal: { kind: 'missing' as const },
        }),
      ),
      instruction: jest.fn(
        (op: string, params: { patch?: Record<string, unknown> }) => {
          if (op === 'core.config.document.update') {
            events.push('outbox-drain-update');
            storedDoc = { ...storedDoc, ...(params.patch ?? {}) };
            return Promise.resolve({
              revision: REV_2,
              value: storedDoc,
              stored: storedDoc,
              enforcedPaths: [],
              loadError: null,
            });
          }
          return Promise.resolve({});
        },
      ),
      stream: jest.fn(() => {
        throw new Error('stream unused in test');
      }),
    };

    try {
      let realPreferencesStore!: typeof CatalogPreferencesModule;
      await jest.isolateModulesAsync(async () => {
        // Restore real preferences-store & paths for this isolated test.
        forgetDoMock('../../lib/preferences-store');
        forgetDoMock('../../lib/paths');
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonPreferenceSessions: (): {
            client: () => typeof daemonClient | null;
            ownerClient: () => Promise<never>;
            isAnotherBuild: () => boolean;
            attempted: Promise<void>;
            onReached: () => () => void;
          } => ({
            client: (): typeof daemonClient | null =>
              daemonOnline ? daemonClient : null,
            ownerClient: (): Promise<never> =>
              Promise.reject(new Error('not owner')),
            isAnotherBuild: (): boolean => false,
            attempted: Promise.resolve(),
            onReached: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            noteFallback: jest.Mock;
            noteSettingsHeld: jest.Mock;
            setConsumerEnabled: jest.Mock;
          } => ({
            noteFallback: jest.fn(),
            noteSettingsHeld: jest.fn(),
            setConsumerEnabled: jest.fn(),
          }),
        }));
        realPreferencesStore = await import('../../lib/preferences-store');
      });

      // Let async session binding settle.
      await settle();
      await settle();

      // While daemon is offline, the outbox save cannot drain -> refuses without running callback.
      const blocked = await realPreferencesStore.runAfterPendingPreferenceSaves(
        () => {
          events.push('opt-in-ran');
          return Promise.resolve('ok');
        },
      );
      expect(blocked).toEqual({ status: 'pending-outbox' });
      expect(events).toEqual([]);

      // Once daemon is online, drain commits the earlier save first, then runs callback.
      daemonOnline = true;
      const ran = await realPreferencesStore.runAfterPendingPreferenceSaves(
        () => {
          events.push('opt-in-ran');
          return Promise.resolve('ok');
        },
      );
      expect(ran).toEqual({ status: 'ran', result: 'ok' });
      expect(events).toEqual(['outbox-drain-update', 'opt-in-ran']);
    } finally {
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not block unrelated preference saves while ownership recovery waits for handover, while still ordering opt-in behind outbox saves', async () => {
    const fs = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
    const nodePath =
      jest.requireActual<typeof MemoryReadsPathModule>('node:path');
    const os = jest.requireActual<typeof CatalogOsModule>('node:os');
    const tempDir = fs.mkdtempSync(
      nodePath.join(os.tmpdir(), 'canopy-ts-handover-queue-'),
    );
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = tempDir;

    const events: string[] = [];
    let spawned = false;
    let resolveClaimStarted: (() => void) | null = null;
    const claimStarted = new Promise<void>((resolve) => {
      resolveClaimStarted = resolve;
    });
    let releaseClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    // The claim gate is only released by releaseClaim() below, so a save that
    // queued behind ownership recovery would never settle while it is held.
    // The bound only turns that hang into a clear failure; it is far above
    // any real save time on a loaded runner, and well below the 30 s takeover.
    const SAVE_SETTLE_BOUND_MS = 10_000;
    const settlesWhileClaimHeld = async <T>(
      save: Promise<T>,
    ): Promise<{ kind: 'completed'; value: T } | { kind: 'blocked' }> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          save.then((value) => ({ kind: 'completed' as const, value })),
          new Promise<{ kind: 'blocked' }>((resolve) => {
            timer = setTimeout(
              () => resolve({ kind: 'blocked' }),
              SAVE_SETTLE_BOUND_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    const preHandoverClose = jest.fn(() => Promise.resolve());
    const optInInstruction = jest.fn(() => {
      events.push('opt-in-instruction');
      return Promise.resolve({
        status: 'saved' as const,
        changedScopes: ['metadata'] as const,
        skippedScopes: [] as const,
      });
    });

    const staleSession = makeSession({
      hasOp: false,
      close: preHandoverClose,
      runtimeId: 'rt-queue-isolation',
      daemonEpoch: 11,
    });
    const provenSession = makeSession({
      hasOp: true,
      instruction: optInInstruction,
      runtimeId: 'rt-queue-isolation',
      daemonEpoch: 11,
    });

    const REV_1 = `sha256:${'c'.repeat(64)}`;
    const REV_2 = `sha256:${'d'.repeat(64)}`;
    let storedDoc: Record<string, unknown> = {
      telemetrySharing: {
        metadata: 'organization',
        plans: 'off',
        summaries: 'off',
        transcripts: 'off',
      },
    };
    const prefDaemonClient = {
      signal: new AbortController().signal,
      identity: {
        runtimeId: 'rt-queue-isolation',
        authorityId: 'authority-local',
        daemonEpoch: 11,
      },
      manifest: { has: (): boolean => true },
      query: jest.fn(() =>
        Promise.resolve({
          revision: REV_1,
          value: storedDoc,
          stored: storedDoc,
          enforcedPaths: [],
          loadError: null,
          legacyClientLocal: { kind: 'missing' as const },
        }),
      ),
      instruction: jest.fn(
        (op: string, params: { patch?: Record<string, unknown> }) => {
          if (op === 'core.config.document.update') {
            events.push('unrelated-domain-save-update');
            storedDoc = { ...storedDoc, ...(params.patch ?? {}) };
          }
          return Promise.resolve({
            revision: REV_2,
            value: storedDoc,
            stored: storedDoc,
            enforcedPaths: [],
            loadError: null,
          });
        },
      ),
      stream: jest.fn(() => {
        throw new Error('stream unused in test');
      }),
    };

    const isolatedGet = jest
      .fn()
      .mockResolvedValueOnce(staleSession)
      .mockResolvedValueOnce(provenSession)
      .mockResolvedValueOnce(provenSession);
    mockClaimOwner.mockImplementationOnce(async () => {
      events.push('claim-started');
      resolveClaimStarted?.();
      await claimGate;
      spawned = true;
      events.push('claim-resolved');
      return {};
    });

    let realPreferencesStore!: typeof CatalogPreferencesModule;
    let realRoute: typeof TelemetrySharingRouteModule | undefined;
    let optInPromise: Promise<unknown> | undefined;
    let unrelatedClientSave: Promise<unknown> | undefined;
    let unrelatedDomainSave: Promise<unknown> | undefined;

    try {
      await jest.isolateModulesAsync(async () => {
        forgetDoMock('../../lib/preferences-store');
        forgetDoMock('../../lib/paths');
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): { get: typeof isolatedGet } => ({
            get: isolatedGet,
          }),
          getElectronDaemonFilesContext: (): Promise<{
            authorityId: string;
            canonicalDataRoot: string;
          }> =>
            Promise.resolve({
              authorityId: 'authority-local',
              canonicalDataRoot: tempDir,
            }),
          peekElectronDaemonHost: (): {
            owner: { hasSpawned: () => boolean };
          } => ({
            owner: { hasSpawned: (): boolean => spawned },
          }),
          getElectronDaemonPreferenceSessions: (): {
            client: () => typeof prefDaemonClient;
            ownerClient: () => Promise<never>;
            isAnotherBuild: () => boolean;
            attempted: Promise<void>;
            onReached: () => () => void;
          } => ({
            client: (): typeof prefDaemonClient => prefDaemonClient,
            ownerClient: (): Promise<never> =>
              Promise.reject(new Error('not owner')),
            isAnotherBuild: (): boolean => false,
            attempted: Promise.resolve(),
            onReached: (): (() => void) => (): void => undefined,
          }),
        }));
        jest.doMock('../electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            isLatched: () => boolean;
            noteFallback: jest.Mock;
            noteSettingsHeld: jest.Mock;
            setConsumerEnabled: jest.Mock;
          } => ({
            isLatched: (): boolean => false,
            noteFallback: jest.fn(),
            noteSettingsHeld: jest.fn(),
            setConsumerEnabled: jest.fn(),
          }),
        }));

        realPreferencesStore = await import('../../lib/preferences-store');
        realRoute = await import('../../lib/daemon-telemetry-sharing-route');
      });

      await settle();
      await settle();

      if (!realRoute) {
        throw new Error('expected isolated telemetry-sharing route');
      }
      optInPromise = realRoute.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      });

      await claimStarted;

      // While ownership recovery is blocked waiting for handover, unrelated
      // preference saves (both client-local and domain) must complete promptly
      // without queuing behind the 30s ownership takeover path.
      const clientSavePromise = realPreferencesStore
        .updatePreferencesFile(() => ({
          sidebarCollapsed: true,
        }))
        .then((saved) => {
          events.push('unrelated-client-save-completed');
          return saved;
        });
      unrelatedClientSave = clientSavePromise;

      const clientOutcome = await settlesWhileClaimHeld(clientSavePromise);
      expect(clientOutcome.kind).toBe('completed');
      if (clientOutcome.kind === 'completed') {
        expect(clientOutcome.value.sidebarCollapsed).toBe(true);
      }

      const domainSavePromise = realPreferencesStore
        .updatePreferencesFile(() => ({
          telemetrySharing: {
            metadata: 'off',
            plans: 'off',
            summaries: 'off',
            transcripts: 'off',
          },
        }))
        .then((saved) => {
          events.push('unrelated-domain-save-completed');
          return saved;
        });
      unrelatedDomainSave = domainSavePromise;

      const domainOutcome = await settlesWhileClaimHeld(domainSavePromise);
      expect(domainOutcome.kind).toBe('completed');
      expect(optInInstruction).not.toHaveBeenCalled();
      // Both saves settled while the claim gate was still held: the claim has
      // not resolved and the opt-in has not dispatched yet.
      expect(spawned).toBe(false);
      expect(events).toEqual([
        'claim-started',
        'unrelated-client-save-completed',
        'unrelated-domain-save-update',
        'unrelated-domain-save-completed',
      ]);

      releaseClaim();
      // The newer same-scope Privacy choice (metadata 'off') saved while the
      // opt-in waited on ownership recovery wins: the pending opt-in is dropped
      // and the persisted sharing value stays the user's newer choice.
      await expect(optInPromise).resolves.toEqual({
        status: 'refused',
        reason: 'save-failed',
      });
      expect(optInInstruction).not.toHaveBeenCalled();
      expect(storedDoc.telemetrySharing).toEqual({
        metadata: 'off',
        plans: 'off',
        summaries: 'off',
        transcripts: 'off',
      });
      expect(
        (await realPreferencesStore.readPreferencesFile()).telemetrySharing
          .metadata,
      ).toBe('off');

      // A fresh opt-in after that choice (no newer save) still dispatches,
      // ordered after the earlier saves.
      await expect(
        realRoute.enableTelemetrySharingForFeatureInDaemon({
          feature: 'shared-projects',
          organizationId: null,
        }),
      ).resolves.toEqual({
        status: 'saved',
        changedScopes: ['metadata'],
        skippedScopes: [],
      });
      expect(optInInstruction).toHaveBeenCalledTimes(1);
      expect(preHandoverClose).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'claim-started',
        'unrelated-client-save-completed',
        'unrelated-domain-save-update',
        'unrelated-domain-save-completed',
        'claim-resolved',
        'opt-in-instruction',
      ]);
    } finally {
      releaseClaim();
      await optInPromise?.catch(() => undefined);
      await unrelatedClientSave?.catch(() => undefined);
      await unrelatedDomainSave?.catch(() => undefined);
      realRoute?.resetDaemonTelemetrySharingSessionForTests();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('re-verifies main active account after delayed ownership recovery and coalesces concurrent handover acquisitions', async () => {
    // 1. Account signs out while ownership recovery is pending -> fails closed without entering the preference queue.
    let spawned = false;
    mockPeekHost.mockImplementation(() => ({
      owner: { hasSpawned: (): boolean => spawned },
    }));
    const staleClose1 = jest.fn(() => Promise.resolve());
    const instruction1 = jest.fn(() =>
      Promise.resolve({
        status: 'saved' as const,
        changedScopes: ['metadata'] as const,
        skippedScopes: [] as const,
      }),
    );
    mockGet
      .mockResolvedValueOnce(
        makeSession({
          hasOp: false,
          close: staleClose1,
          runtimeId: 'rt-acct-drift',
          daemonEpoch: 1,
        }),
      )
      .mockResolvedValueOnce(
        makeSession({
          hasOp: true,
          instruction: instruction1,
          runtimeId: 'rt-acct-drift',
          daemonEpoch: 1,
        }),
      );
    mockReadAccountWithStatus
      .mockResolvedValueOnce(ACTIVE_ACCOUNT_READ)
      .mockResolvedValueOnce({ status: 'ok', entry: null });
    mockClaimOwner.mockImplementationOnce(() => {
      spawned = true;
      return Promise.resolve({});
    });

    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'account-unavailable' });
    expect(instruction1).not.toHaveBeenCalled();
    expect(mockRunAfterPendingPreferenceSaves).not.toHaveBeenCalled();

    // 2. Concurrent callers during handover coalesce onto one ownership claim and one reopen.
    route.resetDaemonTelemetrySharingSessionForTests();
    spawned = false;
    mockClaimOwner.mockReset();
    mockReadAccountWithStatus.mockResolvedValue(ACTIVE_ACCOUNT_READ);

    let releaseClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    let resolveClaimStarted: (() => void) | null = null;
    const claimStarted = new Promise<void>((resolve) => {
      resolveClaimStarted = resolve;
    });
    mockClaimOwner.mockImplementation(async () => {
      resolveClaimStarted?.();
      await claimGate;
      spawned = true;
      return {};
    });

    const staleClose2 = jest.fn(() => Promise.resolve());
    const instruction2 = jest.fn(() =>
      Promise.resolve({
        status: 'saved',
        changedScopes: ['metadata'],
        skippedScopes: [],
      }),
    );
    mockGet
      .mockResolvedValueOnce(
        makeSession({
          hasOp: false,
          close: staleClose2,
          runtimeId: 'rt-coalesce',
          daemonEpoch: 2,
        }),
      )
      .mockResolvedValueOnce(
        makeSession({
          hasOp: true,
          instruction: instruction2,
          runtimeId: 'rt-coalesce',
          daemonEpoch: 2,
        }),
      );

    const first = route.enableTelemetrySharingForFeatureInDaemon({
      feature: 'shared-projects',
      organizationId: null,
    });
    await claimStarted;
    const second = route.enableTelemetrySharingForFeatureInDaemon({
      feature: 'shared-projects',
      organizationId: null,
    });

    releaseClaim();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'saved', changedScopes: ['metadata'], skippedScopes: [] },
      { status: 'saved', changedScopes: ['metadata'], skippedScopes: [] },
    ]);
    expect(mockClaimOwner).toHaveBeenCalledTimes(1);
    expect(staleClose2).toHaveBeenCalledTimes(1);
    expect(instruction2).toHaveBeenCalledTimes(2);
  });

  it('drops a pending opt-in when a newer Privacy choice touches telemetrySharing during the final queue/outbox wait', async () => {
    const instruction = jest.fn(() =>
      Promise.resolve({
        status: 'saved' as const,
        changedScopes: ['metadata'] as const,
        skippedScopes: [] as const,
      }),
    );
    mockGet.mockResolvedValue(makeSession({ hasOp: true, instruction }));

    // A Privacy save touching telemetrySharing lands while the opt-in waits
    // behind earlier saves: the pending opt-in must lose to it.
    mockRunAfterPendingPreferenceSaves.mockImplementationOnce(
      async <T>(op: () => Promise<T>) => {
        mockTelemetrySharingChoiceRevision += 1;
        return { status: 'ran' as const, result: await op() };
      },
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'save-failed' });
    expect(instruction).not.toHaveBeenCalled();
    expect(mockSyncPreferencesFromAuthority).not.toHaveBeenCalled();

    // With no newer choice, the opt-in still dispatches once.
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({
      status: 'saved',
      changedScopes: ['metadata'],
      skippedScopes: [],
    });
    expect(instruction).toHaveBeenCalledTimes(1);
  });

  it('re-checks the active main account right before dispatch, after the final queue/outbox wait, even without ownership recovery', async () => {
    const instruction = jest.fn(() =>
      Promise.resolve({
        status: 'saved' as const,
        changedScopes: ['metadata'] as const,
        skippedScopes: [] as const,
      }),
    );
    mockGet.mockResolvedValue(makeSession({ hasOp: true, instruction }));

    // Signed out during the final wait.
    mockRunAfterPendingPreferenceSaves.mockImplementationOnce(
      async <T>(op: () => Promise<T>) => {
        mockReadAccountWithStatus.mockResolvedValue({
          status: 'ok',
          entry: null,
        });
        return { status: 'ran' as const, result: await op() };
      },
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'account-unavailable' });
    expect(instruction).not.toHaveBeenCalled();

    // Switched to another account during the final wait.
    mockReadAccountWithStatus.mockResolvedValue(ACTIVE_ACCOUNT_READ);
    mockRunAfterPendingPreferenceSaves.mockImplementationOnce(
      async <T>(op: () => Promise<T>) => {
        mockReadAccountWithStatus.mockResolvedValue({
          status: 'ok',
          entry: {
            ...ACTIVE_ACCOUNT_READ.entry,
            account: { ...ACTIVE_ACCOUNT_READ.entry.account, id: 'acct-other' },
          },
        });
        return { status: 'ran' as const, result: await op() };
      },
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'account-unavailable' });
    expect(instruction).not.toHaveBeenCalled();

    // Unreadable account store during the final wait.
    mockRunAfterPendingPreferenceSaves.mockImplementationOnce(
      async <T>(op: () => Promise<T>) => {
        mockReadAccountWithStatus.mockRejectedValue(new Error('unreadable'));
        return { status: 'ran' as const, result: await op() };
      },
    );
    await expect(
      route.enableTelemetrySharingForFeatureInDaemon({
        feature: 'shared-projects',
        organizationId: null,
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'account-unavailable' });
    expect(instruction).not.toHaveBeenCalled();
  });
});

import type * as PanelLayoutRouteModule from '../../panels/daemon-panel-layout-route';
import type * as PanelLayoutModePersistenceModule from '../../panels/layout-mode-persistence';
import type * as PanelLayoutSurfaceAllowlistModule from '../renderer-relay/surface-allowlist';
import type * as PanelLayoutRelayModule from '../../ipc/canopy-core-relay';

describe('panel layout daemon route (CAN-9905)', () => {
  const mockGet = jest.fn<
    Promise<{ client: unknown; close: () => Promise<void> }>,
    [unknown, unknown, unknown?]
  >();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockGetDaemonOwnerSession = jest.fn<Promise<unknown>, [unknown?]>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  const leaseActiveListeners = new Set<() => void>();
  const fenceReadyListeners = new Set<() => void>();
  const disposedListeners = new Set<() => void>();
  let fenceReadyGeneration = 0;
  let mockLatched = false;
  let mockPlatform: string | undefined;
  let mockDataDir = '/data';
  const MOCKED = [
    '../electron-daemon-access',
    '../daemon-split-lock-fences',
    '../electron-daemon-health',
    '../electron-daemon-owner',
    '../../lib/paths',
    '@canopy/core-platform',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/protocol/canopy-core',
    '../electron-daemon-connection',
    '../../ipc/register',
    '../../lib/workspace-registry',
    '../../panels/persistence',
    '../../panels/aux-window-service',
  ];

  const registeredHandlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();

  let route: typeof PanelLayoutRouteModule;
  let modePersistence: typeof PanelLayoutModePersistenceModule;
  let surfaceAllowlist: typeof PanelLayoutSurfaceAllowlistModule;
  let relayModule: typeof PanelLayoutRelayModule;
  let CanopyClientError: typeof CatalogClientModule.CanopyClientError;
  let registerPanelLayoutHandlersFn: (
    mode: typeof PanelLayoutModePersistenceModule.panelLayoutModePersistenceStore,
  ) => void;

  const ANY_SIGNAL: unknown = expect.any(AbortSignal);
  const ANY_DEADLINE: unknown = expect.any(String);
  const SAMPLE_LAYOUT = {
    version: 1 as const,
    grid: {
      orientation: 1 as const,
      width: 1200,
      height: 800,
      root: {
        type: 'leaf' as const,
        groupId: 'group-1',
        panels: [{ panelId: 'p-1', kind: 'chat' as const }],
        activePanelId: 'p-1',
        size: 1200,
      },
    },
    activeGroupId: 'group-1',
    mostRecentActiveGroupIds: ['group-1'],
  };

  function makeSession(
    handlers: {
      query?: jest.Mock;
      instruction?: jest.Mock;
      offered?: readonly string[];
      close?: jest.Mock<Promise<void>, []>;
      identity?: {
        runtimeId: string;
        daemonEpoch: string;
        buildVersion?: string;
      };
    } = {},
  ): { client: unknown; close: jest.Mock<Promise<void>, []> } {
    const offered = new Set(
      handlers.offered ?? [
        'core.panelLayout.default.get',
        'core.panelLayout.default.save',
        'core.panelLayout.mode.get',
        'core.panelLayout.mode.initialize',
        'core.panelLayout.mode.save',
      ],
    );
    return {
      close: handlers.close ?? jest.fn(() => Promise.resolve()),
      client: {
        ...(handlers.identity !== undefined && {
          identity: handlers.identity,
        }),
        manifest: {
          has: (_kind: string, op: string): boolean => offered.has(op),
        },
        signal: new AbortController().signal,
        query: handlers.query ?? jest.fn(),
        instruction: handlers.instruction ?? jest.fn(),
      },
    };
  }

  beforeAll(async () => {
    surfaceAllowlist = await import('../renderer-relay/surface-allowlist');
    relayModule = await import('../../ipc/canopy-core-relay');
    const actualAccess = jest.requireActual<Record<string, unknown>>(
      '../electron-daemon-access',
    );
    const client = jest.requireActual<typeof CatalogClientModule>(
      '@canopy/core-client',
    );
    const runtime = jest.requireActual<typeof MemoryReadsRuntimeModule>(
      '@canopy/core-runtime',
    );
    const protocol = jest.requireActual<typeof MemoryReadsProtocolModule>(
      '@canopy/protocol/canopy-core',
    );
    const connection = jest.requireActual<typeof CatalogConnectionModule>(
      '../electron-daemon-connection',
    );
    // Clear any outer mockRegistry entries cached by earlier suites (e.g.
    // ../../lib/paths from core.catalog.mcpServer) so Jest 30's
    // isolateModulesAsync invokes this suite's doMock factories instead of
    // returning a stale outer mockRegistry instance.
    jest.resetModules();
    jest.doMock('@canopy/core-client', () => client);
    jest.doMock('@canopy/core-runtime', () => runtime);
    jest.doMock('@canopy/protocol/canopy-core', () => protocol);
    jest.doMock('../electron-daemon-connection', () => connection);
    jest.doMock('../electron-daemon-access', () => ({
      ...actualAccess,
      getElectronDaemonConnections: (): { get: typeof mockGet } => ({
        get: mockGet,
      }),
      getElectronDaemonFilesContext: mockFilesContext,
      onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
        leaseActiveListeners.add(listener);
        return () => {
          leaseActiveListeners.delete(listener);
        };
      },
      onElectronDaemonConnectionsDisposed: (
        listener: () => void,
      ): (() => void) => {
        disposedListeners.add(listener);
        return () => {
          disposedListeners.delete(listener);
        };
      },
    }));
    jest.doMock('../daemon-split-lock-fences', () => ({
      getDaemonMutationFenceReadyGeneration: (): number => fenceReadyGeneration,
      onDaemonMutationFenceReady: (listener: () => void): (() => void) => {
        fenceReadyListeners.add(listener);
        return () => {
          fenceReadyListeners.delete(listener);
        };
      },
    }));
    jest.doMock('../electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        isLatched: () => boolean;
        noteFallback: typeof mockNoteFallback;
        setConsumerEnabled: typeof mockSetConsumerEnabled;
      } => ({
        isLatched: (): boolean => mockLatched,
        noteFallback: mockNoteFallback,
        setConsumerEnabled: mockSetConsumerEnabled,
      }),
    }));
    jest.doMock('../electron-daemon-owner', () => ({
      getDaemonOwnerSession: mockGetDaemonOwnerSession,
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => mockDataDir,
      isSameDataRoot: async (a: string, b: string): Promise<boolean> => {
        if (a === b) return true;
        try {
          const { realpath } = await import('node:fs/promises');
          return (await realpath(a)) === (await realpath(b));
        } catch {
          return false;
        }
      },
    }));
    jest.doMock('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): string => {
        if (!mockPlatform) throw new Error('no platform');
        return mockPlatform;
      },
    }));
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (event: unknown, ...args: unknown[]) => unknown,
      ): void => {
        registeredHandlers.set(channel, handler);
      },
    }));
    jest.doMock('../../lib/workspace-registry', () => ({
      isWorkEntryWorkspace: (): boolean => false,
    }));
    jest.doMock('../../panels/persistence', () => ({
      panelLayoutPersistenceStore: {
        loadWorktreeLayout: (): null => null,
        saveWorktreeLayout: (): void => undefined,
        deleteWorktreeLayout: (): void => undefined,
      },
    }));
    jest.doMock('../../panels/aux-window-service', () => ({
      canonicalizePanelAuxWindowBounds: <T>(layout: T): T => layout,
    }));

    ({ CanopyClientError } = client);
    await jest.isolateModulesAsync(async () => {
      route = await import('../../panels/daemon-panel-layout-route');
      modePersistence = await import('../../panels/layout-mode-persistence');
      ({ registerPanelLayoutHandlers: registerPanelLayoutHandlersFn } =
        await import('../../ipc/panel-layout'));
    });
  });

  afterAll(() => {
    modePersistence.panelLayoutModePersistenceStore.resetForTests();
    route.resetDaemonPanelLayoutSessionForTests();
    for (const mod of MOCKED) {
      if (mod === '@canopy/protocol/canopy-core') {
        jest.doMock(mod, () => protocol);
      } else {
        forgetDoMock(mod);
      }
    }
    jest.resetModules();
  });

  beforeEach(() => {
    registeredHandlers.clear();
    leaseActiveListeners.clear();
    disposedListeners.clear();
    modePersistence.panelLayoutModePersistenceStore.resetForTests();
    route.resetDaemonPanelLayoutSessionForTests();
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockGetDaemonOwnerSession.mockReset();
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    mockDataDir = '/data';

    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    mockGetDaemonOwnerSession.mockResolvedValue({});
  });

  it('routes all five default-layout and layout-mode ops on darwin, linux, and win32 (panel-layout:load-default, panel-layout:save-default, panel-layout:load-mode, panel-layout:initialize-mode, panel-layout:save-mode)', async () => {
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    registerPanelLayoutHandlersFn(
      modePersistence.panelLayoutModePersistenceStore,
    );

    expect(route.DAEMON_PANEL_LAYOUT_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    for (const platform of ['darwin', 'linux', 'win32']) {
      mockPlatform = platform;
      expect(route.selectDaemonPanelLayout()).toBe(true);
    }

    const query = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.panelLayout.default.get') {
        return Promise.resolve({ layout: SAMPLE_LAYOUT });
      }
      if (op === 'core.panelLayout.mode.get') {
        return Promise.resolve({ mode: 'minimal' });
      }
      return Promise.reject(new Error(`unexpected query ${op}`));
    });
    const instruction = jest.fn((op: string): Promise<unknown> => {
      if (op === 'core.panelLayout.default.save') {
        return Promise.resolve({ saved: true });
      }
      if (op === 'core.panelLayout.mode.initialize') {
        return Promise.resolve({ mode: 'advanced' });
      }
      if (op === 'core.panelLayout.mode.save') return Promise.resolve({});
      return Promise.reject(new Error(`unexpected instruction ${op}`));
    });
    mockGet.mockResolvedValue(makeSession({ query, instruction }));

    await expect(
      registeredHandlers.get(IPC_CHANNELS.panelLayoutLoadDefault)?.(
        {},
        { surface: 'code' },
      ),
    ).resolves.toEqual({ layout: SAMPLE_LAYOUT });
    await expect(
      registeredHandlers.get(IPC_CHANNELS.panelLayoutSaveDefault)?.(
        {},
        { surface: 'cowork', layout: SAMPLE_LAYOUT },
      ),
    ).resolves.toBeUndefined();
    await expect(
      registeredHandlers.get(IPC_CHANNELS.panelLayoutLoadMode)?.(
        {},
        { projectId: 'proj-1', worktreeId: 'wt-1' },
      ),
    ).resolves.toEqual({ mode: 'minimal' });
    await expect(
      registeredHandlers.get(IPC_CHANNELS.panelLayoutInitializeMode)?.(
        {},
        { projectId: 'proj-1', worktreeId: 'wt-1', mode: 'advanced' },
      ),
    ).resolves.toEqual({ mode: 'advanced' });
    await expect(
      registeredHandlers.get(IPC_CHANNELS.panelLayoutSaveMode)?.(
        {},
        { projectId: 'proj-1', worktreeId: 'wt-1', mode: 'minimal' },
      ),
    ).resolves.toBeUndefined();

    expect(query).toHaveBeenCalledWith(
      'core.panelLayout.default.get',
      { surface: 'code' },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.panelLayout.default.save',
      { surface: 'cowork', layout: SAMPLE_LAYOUT },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    expect(query).toHaveBeenCalledWith(
      'core.panelLayout.mode.get',
      { workspaceId: 'proj-1', worktreeId: 'wt-1' },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      { workspaceId: 'proj-1', worktreeId: 'wt-1', mode: 'advanced' },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    expect(instruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.save',
      { workspaceId: 'proj-1', worktreeId: 'wt-1', mode: 'minimal' },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
      'worktree_settings',
      true,
    );
  });

  it('rejects invalid, over-limit, or daemon-refused default layouts with invalid_argument', async () => {
    const invalidLayout = {
      ...SAMPLE_LAYOUT,
      version: 99,
    } as unknown as typeof SAMPLE_LAYOUT;
    await expect(
      route.saveDefaultPanelLayoutInDaemon('code', invalidLayout),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.panelLayout.invalidLayout',
        retry: { kind: 'never' },
      },
    });
    expect(mockFilesContext).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();

    // Depth-17 template (within depth 18 bound) saves cleanly.
    let depth17Root: Record<string, unknown> = {
      type: 'leaf',
      groupId: 'group-17',
      panels: [{ panelId: 'p-1', kind: 'chat' }],
      activePanelId: 'p-1',
      size: 100,
    };
    for (let depth = 0; depth < 16; depth += 1) {
      depth17Root = { type: 'branch', size: 100, children: [depth17Root] };
    }
    const depth17Layout = {
      ...SAMPLE_LAYOUT,
      grid: { ...SAMPLE_LAYOUT.grid, root: depth17Root },
      activeGroupId: 'group-17',
      mostRecentActiveGroupIds: ['group-17'],
    } as unknown as typeof SAMPLE_LAYOUT;
    const depth17Instruction = jest.fn(() => Promise.resolve({ saved: true }));
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: depth17Instruction }),
    );
    await expect(
      route.saveDefaultPanelLayoutInDaemon('code', depth17Layout),
    ).resolves.toBeUndefined();
    expect(depth17Instruction).toHaveBeenCalledTimes(1);
    mockGet.mockClear();

    // Over-limit nesting depth (>18) rejects locally without contacting daemon.
    let deepRoot: Record<string, unknown> = {
      type: 'leaf',
      groupId: 'group-deep',
      panels: [{ panelId: 'p-1', kind: 'chat' }],
      activePanelId: 'p-1',
      size: 100,
    };
    for (let depth = 0; depth < 20; depth += 1) {
      deepRoot = { type: 'branch', size: 100, children: [deepRoot] };
    }
    const overLimitLayout = {
      ...SAMPLE_LAYOUT,
      grid: { ...SAMPLE_LAYOUT.grid, root: deepRoot },
    } as unknown as typeof SAMPLE_LAYOUT;
    await expect(
      route.saveDefaultPanelLayoutInDaemon('code', overLimitLayout),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.panelLayout.invalidLayout',
        retry: { kind: 'never' },
      },
    });
    expect(mockGet).not.toHaveBeenCalled();

    // Oversized poppedOut array (>64) rejects locally without contacting daemon.
    const oversizedPoppedOut = {
      ...SAMPLE_LAYOUT,
      poppedOut: Array.from({ length: 65 }, (_, idx) => ({
        windowId: `win-${String(idx)}`,
        grid: SAMPLE_LAYOUT.grid,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        sourceGroupId: 'group-1',
      })),
    } as unknown as typeof SAMPLE_LAYOUT;
    await expect(
      route.saveDefaultPanelLayoutInDaemon('code', oversizedPoppedOut),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.panelLayout.invalidLayout',
        retry: { kind: 'never' },
      },
    });
    expect(mockGet).not.toHaveBeenCalled();

    // Daemon returning { saved: false } is surfaced as a failed save.
    mockGet.mockResolvedValueOnce(
      makeSession({
        instruction: jest.fn(() => Promise.resolve({ saved: false })),
      }),
    );
    await expect(
      route.saveDefaultPanelLayoutInDaemon('code', SAMPLE_LAYOUT),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.panelLayout.invalidLayout',
        retry: { kind: 'never' },
      },
    });
  });

  it('fails closed when latched, data-root mismatched, unreachable, or unoffered', async () => {
    // Latched daemon fails closed without opening a session.
    mockLatched = true;
    await expect(
      route.loadDefaultPanelLayoutInDaemon('code'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockGetDaemonOwnerSession).not.toHaveBeenCalled();

    // Data root mismatch fails closed without opening a session.
    mockLatched = false;
    mockDataDir = '/other/data';
    await expect(
      modePersistence.panelLayoutModePersistenceStore.save(
        'proj-1',
        'wt-1',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockGetDaemonOwnerSession).not.toHaveBeenCalled();

    // Unreachable daemon fails closed WITHOUT invoking owner handover.
    mockDataDir = '/data';
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'proj-1',
        'wt-unreachable',
        'advanced',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    expect(mockGetDaemonOwnerSession).not.toHaveBeenCalled();
    modePersistence.panelLayoutModePersistenceStore.resetForTests();

    // Pending handover that outlives the bounded wait returns retryable
    // unavailable (never capability_unavailable), and succeeds once handover
    // adopts the credential.
    route.setDaemonPanelLayoutHandoverBoundMsForTests(15);
    let resolveSlowHandover: (() => void) | undefined;
    let slowHandoverAdopted = false;
    const slowStaleClose = jest.fn(() => Promise.resolve());
    mockGetDaemonOwnerSession.mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          resolveSlowHandover = (): void => {
            slowHandoverAdopted = true;
            resolve({});
          };
        }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ offered: [], close: slowStaleClose }),
    );
    await expect(
      route.loadDefaultPanelLayoutInDaemon('code'),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      },
    });
    expect(slowStaleClose).toHaveBeenCalledTimes(1);
    resolveSlowHandover?.();
    await Promise.resolve();
    const afterHandoverQuery = jest.fn(() =>
      Promise.resolve({ layout: SAMPLE_LAYOUT }),
    );
    mockGet.mockImplementationOnce(() =>
      Promise.resolve(
        slowHandoverAdopted
          ? makeSession({ query: afterHandoverQuery })
          : makeSession({ offered: [] }),
      ),
    );
    await expect(route.loadDefaultPanelLayoutInDaemon('code')).resolves.toEqual(
      SAMPLE_LAYOUT,
    );
    route.setDaemonPanelLayoutHandoverBoundMsForTests(5_000);
    mockGetDaemonOwnerSession.mockClear();

    // Reopened desktop handover: a stale unprivileged session is closed,
    // bounded owner-credential adoption runs before the single reprobe, and
    // once handover adopts the credential the reprobe advertises the op.
    let ownerAdopted = false;
    const staleClose = jest.fn(() => Promise.resolve());
    const recoveredQuery = jest.fn(() =>
      Promise.resolve({ layout: SAMPLE_LAYOUT }),
    );
    mockGetDaemonOwnerSession.mockImplementationOnce(() => {
      ownerAdopted = true;
      return Promise.resolve({});
    });
    const staleSession = makeSession({ offered: [], close: staleClose });
    mockGet
      .mockImplementationOnce(() => Promise.resolve(staleSession))
      .mockImplementationOnce(() =>
        Promise.resolve(
          ownerAdopted
            ? makeSession({ query: recoveredQuery })
            : makeSession({ offered: [] }),
        ),
      );
    await expect(route.loadDefaultPanelLayoutInDaemon('code')).resolves.toEqual(
      SAMPLE_LAYOUT,
    );
    expect(staleClose).toHaveBeenCalledTimes(1);
    expect(mockGetDaemonOwnerSession).toHaveBeenCalledTimes(1);
    expect(mockGetDaemonOwnerSession).toHaveBeenCalledWith({ reprobe: true });
    // The reprobe names the stale session: on the shared lane its close only
    // detached the route, so the service must replace its handshake.
    expect(mockGet).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientInstanceId: 'electron-main:panel-layout',
      }),
      expect.anything(),
      { reprobe: true, replacing: [staleSession] },
    );

    // Transient owner-claim rejection followed by an unprivileged reprobe
    // returns retryable unavailable (NOT capability_unavailable) so creation-
    // time mode initialization is queued for replay once ownership is adopted.
    const transientClose1 = jest.fn(() => Promise.resolve());
    const transientClose2 = jest.fn(() => Promise.resolve());
    mockGetDaemonOwnerSession.mockRejectedValueOnce(
      new Error('owner still running'),
    );
    mockGet
      .mockResolvedValueOnce(
        makeSession({ offered: [], close: transientClose1 }),
      )
      .mockResolvedValueOnce(
        makeSession({ offered: [], close: transientClose2 }),
      );
    modePersistence.setTargetCreatedAtReaderForTests(() =>
      Promise.resolve({
        status: 'present',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-transient-handover',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      },
    });
    expect(transientClose1).toHaveBeenCalledTimes(1);
    expect(transientClose2).toHaveBeenCalledTimes(1);
    const afterClaimInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: afterClaimInstruction }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.load(
        'cowork-default',
        'entry-transient-handover',
      ),
    ).resolves.toBe('minimal');
    expect(afterClaimInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-transient-handover',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // Confirmed unoffered operation (owner adoption succeeded, yet the reprobe
    // still lacks the op) closes both sessions and refuses with
    // capability_unavailable (retry never).
    const firstClose = jest.fn(() => Promise.resolve());
    const secondClose = jest.fn(() => Promise.resolve());
    mockGetDaemonOwnerSession.mockResolvedValueOnce({});
    mockGet
      .mockResolvedValueOnce(makeSession({ offered: [], close: firstClose }))
      .mockResolvedValueOnce(makeSession({ offered: [], close: secondClose }));
    await expect(
      route.loadDefaultPanelLayoutInDaemon('code'),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    });
    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(secondClose).toHaveBeenCalledTimes(1);

    // Lapsed lease refuses with unavailable (retry same_request).
    mockGet.mockResolvedValueOnce(
      makeSession({
        query: jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.load('proj-1', 'wt-1'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
  });

  it('replays outage-failed mode initializations on recovery or load without overriding explicit saves', async () => {
    modePersistence.setTargetCreatedAtReaderForTests(() =>
      Promise.resolve({
        status: 'present',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    // 1. Outage during initialize queues the requested mode and replays via
    // initialize-if-absent when load() runs after daemon recovery.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-load-replay',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    const loadReplayInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: loadReplayInstruction }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.load(
        'cowork-default',
        'entry-load-replay',
      ),
    ).resolves.toBe('minimal');
    expect(loadReplayInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-load-replay',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // 2. Lease recovery drains queued initializations in the background.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-lease-replay',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    const leaseReplayInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: leaseReplayInstruction }),
    );
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(leaseReplayInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-lease-replay',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // 3. Explicit save clears any queued initialization so the saved mode wins.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-save-wins',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    const saveInstruction = jest.fn(() => Promise.resolve({}));
    const afterSaveQuery = jest.fn(() => Promise.resolve({ mode: 'advanced' }));
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: saveInstruction }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.save(
        'cowork-default',
        'entry-save-wins',
        'advanced',
      ),
    ).resolves.toBeUndefined();
    mockGet.mockResolvedValueOnce(makeSession({ query: afterSaveQuery }));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.load(
        'cowork-default',
        'entry-save-wins',
      ),
    ).resolves.toBe('advanced');
    expect(saveInstruction).toHaveBeenCalledTimes(1);
    expect(afterSaveQuery).toHaveBeenCalledWith(
      'core.panelLayout.mode.get',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-save-wins',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // 4. Late owner adoption after a timed-out handover wait automatically
    // drains the queued seed without a subsequent load or synthetic lease event.
    route.setDaemonPanelLayoutHandoverBoundMsForTests(15);
    let resolveLateAdoption: (() => void) | undefined;
    mockGetDaemonOwnerSession.mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          resolveLateAdoption = (): void => resolve({});
        }),
    );
    mockGet.mockResolvedValueOnce(makeSession({ offered: [] }));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-late-adoption',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      },
    });
    const lateAdoptionInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    const lateSession = makeSession({ instruction: lateAdoptionInstruction });
    mockGet.mockResolvedValueOnce(lateSession);
    mockGet.mockResolvedValueOnce(lateSession);
    resolveLateAdoption?.();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(lateAdoptionInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-late-adoption',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );
    route.setDaemonPanelLayoutHandoverBoundMsForTests(5_000);

    // 5. Worktree/entry cleanup cancels queued seeds and fences in-flight
    // replay so deleted entries never get their metadata recreated on recovery.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-deleted-before-recovery',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    await modePersistence.panelLayoutModePersistenceStore.cancelPendingInitialization(
      'cowork-default',
      'entry-deleted-before-recovery',
    );
    const shouldNeverRunInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: shouldNeverRunInstruction }),
    );
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(shouldNeverRunInstruction).not.toHaveBeenCalled();
    // Reset unused mock session since no replay ran for the cancelled entry.
    mockGet.mockReset();

    // Also verify cancelPendingInitialization awaits an in-flight replay RPC
    // before resolving so directory purge runs strictly afterward.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-inflight-fence',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    let releaseInFlightReplay: (() => void) | undefined;
    let replayFinished = false;
    const inFlightInstruction = jest.fn(
      () =>
        new Promise<{ mode: 'minimal' }>((resolve) => {
          releaseInFlightReplay = (): void => {
            replayFinished = true;
            resolve({ mode: 'minimal' });
          };
        }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: inFlightInstruction }),
    );
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(inFlightInstruction).toHaveBeenCalledTimes(1);
    let cancelResolved = false;
    const cancelPromise = modePersistence.panelLayoutModePersistenceStore
      .cancelPendingInitialization('cowork-default', 'entry-inflight-fence')
      .then(() => {
        cancelResolved = true;
      });
    await Promise.resolve();
    expect(cancelResolved).toBe(false);
    releaseInFlightReplay?.();
    await cancelPromise;
    expect(replayFinished).toBe(true);
    expect(cancelResolved).toBe(true);

    // 6. load() shares an active background replay promise instead of launching
    // a duplicate RPC, and cleanup awaits initial in-flight initialize() writes.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-shared-replay',
        'minimal',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    let releaseSharedReplay: (() => void) | undefined;
    const sharedReplayInstruction = jest.fn(
      () =>
        new Promise<{ mode: 'minimal' }>((resolve) => {
          releaseSharedReplay = (): void => resolve({ mode: 'minimal' });
        }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: sharedReplayInstruction }),
    );
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const loadDuringReplay =
      modePersistence.panelLayoutModePersistenceStore.load(
        'cowork-default',
        'entry-shared-replay',
      );
    expect(sharedReplayInstruction).toHaveBeenCalledTimes(1);
    let sharedCancelDone = false;
    const sharedCancel = modePersistence.panelLayoutModePersistenceStore
      .cancelPendingInitialization('cowork-default', 'entry-shared-replay')
      .then(() => {
        sharedCancelDone = true;
      });
    await Promise.resolve();
    expect(sharedCancelDone).toBe(false);
    releaseSharedReplay?.();
    await expect(loadDuringReplay).resolves.toBe('minimal');
    await sharedCancel;
    expect(sharedCancelDone).toBe(true);

    // Cleanup also awaits an initial in-flight initialize() RPC before purge.
    let releaseInitialInit: (() => void) | undefined;
    let initialInitFinished = false;
    const initialInitInstruction = jest.fn(
      () =>
        new Promise<{ mode: 'minimal' }>((resolve) => {
          releaseInitialInit = (): void => {
            initialInitFinished = true;
            resolve({ mode: 'minimal' });
          };
        }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: initialInitInstruction }),
    );
    const initialInitPromise =
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-initial-inflight',
        'minimal',
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
    let initialCancelDone = false;
    const initialCancel = modePersistence.panelLayoutModePersistenceStore
      .cancelPendingInitialization('cowork-default', 'entry-initial-inflight')
      .then(() => {
        initialCancelDone = true;
      });
    await Promise.resolve();
    expect(initialCancelDone).toBe(false);
    releaseInitialInit?.();
    await expect(initialInitPromise).resolves.toBe('minimal');
    await initialCancel;
    expect(initialInitFinished).toBe(true);
    expect(initialCancelDone).toBe(true);

    // 7. Re-entrant lease events during drain and confirmed non-retryable
    // capability_unavailable refusals drop the seed without looping.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-nonretryable-drop',
        'minimal',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    mockGet.mockClear();
    mockGetDaemonOwnerSession.mockResolvedValueOnce({});
    mockGet.mockImplementation(() => {
      for (const listener of leaseActiveListeners) listener();
      return Promise.resolve(makeSession({ offered: [] }));
    });
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Exactly 2 calls (initial unprivileged attach + single reprobe), never a loop.
    expect(mockGet).toHaveBeenCalledTimes(2);
    mockGet.mockReset();

    // 8. When the daemon refuses an initialize with retryable daemonUnavailable
    // (for example awaitingOwner before the mutation-fence snapshot/activity
    // stream finishes), fence readiness triggers an automatic replay drain.
    const awaitingOwnerInstruction = jest.fn(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Mutation fence is awaiting owner snapshot.',
          retry: { kind: 'same_request' },
        }),
      ),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: awaitingOwnerInstruction }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-fence-ready',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    const afterFenceInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: afterFenceInstruction }),
    );
    for (const listener of fenceReadyListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(afterFenceInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-fence-ready',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // 9. When fence readiness completes WHILE the first initialize() RPC is
    // still in flight (before its awaitingOwner refusal arrives and before the
    // store subscribes), the readiness-generation check triggers an automatic
    // replay drain as soon as the refusal queues the seed.
    modePersistence.panelLayoutModePersistenceStore.resetForTests();
    modePersistence.setTargetCreatedAtReaderForTests(() =>
      Promise.resolve({
        status: 'present',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    let rejectInFlightAwaitingOwner: ((error: unknown) => void) | undefined;
    const racingAwaitingOwnerInstruction = jest.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectInFlightAwaitingOwner = reject;
        }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: racingAwaitingOwnerInstruction }),
    );
    const racingInitPromise =
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-ready-before-refusal',
        'minimal',
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(racingAwaitingOwnerInstruction).toHaveBeenCalledTimes(1);
    // Readiness advances BEFORE the refusal arrives (no listener subscribed yet).
    fenceReadyGeneration += 1;
    for (const listener of fenceReadyListeners) listener();
    const afterRaceInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: afterRaceInstruction }),
    );
    rejectInFlightAwaitingOwner?.(
      new CanopyClientError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message: 'Mutation fence is awaiting owner snapshot.',
        retry: { kind: 'same_request' },
      }),
    );
    await expect(racingInitPromise).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(afterRaceInstruction).toHaveBeenCalledWith(
      'core.panelLayout.mode.initialize',
      {
        workspaceId: 'cowork-default',
        worktreeId: 'entry-ready-before-refusal',
        mode: 'minimal',
      },
      { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
    );

    // 10. holdForCleanup excludes concurrent save() and initialize() locally
    // with failed_precondition until released, without touching the daemon.
    const releaseHold =
      await modePersistence.panelLayoutModePersistenceStore.holdForCleanup(
        'cowork-default',
        'entry-held-locally',
      );
    mockGet.mockClear();
    try {
      await expect(
        modePersistence.panelLayoutModePersistenceStore.save(
          'cowork-default',
          'entry-held-locally',
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          retry: { kind: 'never' },
        },
      });
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          'cowork-default',
          'entry-held-locally',
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          retry: { kind: 'never' },
        },
      });
      expect(mockGet).not.toHaveBeenCalled();
    } finally {
      releaseHold();
    }

    // 11. Hung daemon mode RPCs carry a wire deadlineAt, time out with
    // retryable unavailable strictly once Date.now() >= deadlineAt, and
    // holdForCleanup waits until that wire deadline expires so core-daemon
    // refuses publishing any paused write before cleanup proceeds.
    route.setDaemonPanelLayoutRpcTimeoutMsForTests(25);
    let timedOutSignal: AbortSignal | undefined;
    let timedOutDeadlineAt: string | undefined;
    const hungTimeoutInstruction = jest.fn(
      (
        _op: string,
        _params: unknown,
        options?: {
          metadata?: { deadlineAt?: string };
          signal?: AbortSignal;
        },
      ): Promise<never> => {
        timedOutSignal = options?.signal;
        timedOutDeadlineAt = options?.metadata?.deadlineAt;
        return new Promise<never>(() => undefined);
      },
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: hungTimeoutInstruction }),
    );
    await expect(
      modePersistence.panelLayoutModePersistenceStore.save(
        'cowork-default',
        'entry-rpc-timeout',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      },
    });
    expect(timedOutSignal?.aborted).toBe(true);
    expect(timedOutDeadlineAt).toBeDefined();
    expect(Date.now()).toBeGreaterThanOrEqual(
      Date.parse(timedOutDeadlineAt ?? ''),
    );

    route.setDaemonPanelLayoutRpcTimeoutMsForTests(40);
    let cleanupDeadlineAt: string | undefined;
    const hungCleanupInstruction = jest.fn(
      (
        _op: string,
        _params: unknown,
        options?: {
          metadata?: { deadlineAt?: string };
          signal?: AbortSignal;
        },
      ): Promise<never> => {
        cleanupDeadlineAt = options?.metadata?.deadlineAt;
        return new Promise<never>(() => undefined);
      },
    );
    mockGet.mockResolvedValueOnce(
      makeSession({ instruction: hungCleanupInstruction }),
    );
    const hungSave = modePersistence.panelLayoutModePersistenceStore.save(
      'cowork-default',
      'entry-hung-during-cleanup',
      'minimal',
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cleanupDeadlineAt).toBeDefined();
    let holdSettled = false;
    const holdPromise = modePersistence.panelLayoutModePersistenceStore
      .holdForCleanup('cowork-default', 'entry-hung-during-cleanup')
      .then((release) => {
        holdSettled = true;
        return release;
      });
    // Must not abandon the live daemon write before its wire deadline expires.
    await Promise.resolve();
    expect(holdSettled).toBe(false);
    const releaseHungHold = await holdPromise;
    try {
      expect(Date.now()).toBeGreaterThanOrEqual(
        Date.parse(cleanupDeadlineAt ?? ''),
      );
      await expect(hungSave).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });
    } finally {
      releaseHungHold();
    }

    // App Advisor (default Bot) has a fixed Advanced layout and no persisted
    // mode file; load, initialize, and save must succeed locally without
    // contacting the daemon even during an outage.
    mockGet.mockClear();
    mockGet.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.load(
        'app-advisor',
        'home',
      ),
    ).resolves.toBeNull();
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'app-advisor',
        'home',
        'minimal',
      ),
    ).resolves.toBe('advanced');
    await expect(
      modePersistence.panelLayoutModePersistenceStore.save(
        'app-advisor',
        'home',
        'minimal',
      ),
    ).resolves.toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();

    // A stalled pre-RPC host context lookup must time out within the bounded
    // RPC window without sending a late RPC, so cleanup holds never hang.
    route.setDaemonPanelLayoutRpcTimeoutMsForTests(40);
    let resolveStalledFilesContext:
      | ((value: { authorityId: string; canonicalDataRoot: string }) => void)
      | undefined;
    mockFilesContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStalledFilesContext = resolve;
        }),
    );
    const stalledContextSave =
      modePersistence.panelLayoutModePersistenceStore.save(
        'cowork-default',
        'entry-stalled-files-context',
        'minimal',
      );
    // Let the queued save enter pre-RPC host context acquisition before cleanup
    // starts waiting on in-flight writes.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const releaseStalledHold =
      await modePersistence.panelLayoutModePersistenceStore.holdForCleanup(
        'cowork-default',
        'entry-stalled-files-context',
      );
    try {
      await expect(stalledContextSave).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });
      resolveStalledFilesContext?.({
        authorityId: 'local',
        canonicalDataRoot: '/tmp/canopy-data',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mockGet).not.toHaveBeenCalled();
    } finally {
      releaseStalledHold();
    }

    // Overlapping panel layout requests must pass the same stable route-lifetime
    // owner signal to connections.get() so the connection service reuses one
    // session instead of closing an in-flight sibling request's connection.
    route.setDaemonPanelLayoutRpcTimeoutMsForTests(500);
    mockGet.mockReset();
    const sharedQuery = jest.fn(() => Promise.resolve({ mode: 'minimal' }));
    const sharedInstruction = jest.fn(() => Promise.resolve({}));
    const sharedSession = makeSession({
      query: sharedQuery,
      instruction: sharedInstruction,
    });
    mockGet.mockResolvedValue(sharedSession);
    await Promise.all([
      modePersistence.panelLayoutModePersistenceStore.load(
        'cowork-default',
        'entry-overlap-a',
      ),
      modePersistence.panelLayoutModePersistenceStore.save(
        'cowork-default',
        'entry-overlap-b',
        'minimal',
      ),
    ]);
    expect(mockGet).toHaveBeenCalledTimes(2);
    const firstOwnerSignal: unknown = mockGet.mock.calls[0]?.[1];
    const secondOwnerSignal: unknown = mockGet.mock.calls[1]?.[1];
    expect(firstOwnerSignal).toBeInstanceOf(AbortSignal);
    expect(secondOwnerSignal).toBe(firstOwnerSignal);

    // Overlapping layout read + mode initialization during owner handover must
    // share one handover + reattach without cancelling the seed with retry:never.
    route.setDaemonPanelLayoutHandoverBoundMsForTests(5_000);
    mockGet.mockReset();
    mockGetDaemonOwnerSession.mockReset();
    let resolveSharedHandover: (() => void) | undefined;
    let sharedHandoverAdopted = false;
    const sharedStaleClose = jest.fn(() => Promise.resolve());
    const postHandoverQuery = jest.fn(() =>
      Promise.resolve({ layout: SAMPLE_LAYOUT }),
    );
    const postHandoverInstruction = jest.fn(() =>
      Promise.resolve({ mode: 'minimal' }),
    );
    mockGetDaemonOwnerSession.mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          resolveSharedHandover = (): void => {
            sharedHandoverAdopted = true;
            resolve({});
          };
        }),
    );
    mockGet.mockImplementation(() =>
      Promise.resolve(
        sharedHandoverAdopted
          ? makeSession({
              query: postHandoverQuery,
              instruction: postHandoverInstruction,
            })
          : makeSession({ offered: [], close: sharedStaleClose }),
      ),
    );
    const overlapRead = route.loadDefaultPanelLayoutInDaemon('code');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const overlapInit =
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-handover-overlap',
        'minimal',
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveSharedHandover?.();
    await expect(overlapRead).resolves.toEqual(SAMPLE_LAYOUT);
    await expect(overlapInit).resolves.toBe('minimal');
    expect(mockGetDaemonOwnerSession).toHaveBeenCalledTimes(1);
    expect(sharedStaleClose).toHaveBeenCalledTimes(1);
  });

  it('queues load behind an explicit save waiting on an active replay and hydrates/unlinks the mode outbox through a symlinked data root', async () => {
    modePersistence.setTargetCreatedAtReaderForTests(() =>
      Promise.resolve({
        status: 'present',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    // 1. Replay -> explicit save -> load with a controlled barrier on replay.
    mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(
      modePersistence.panelLayoutModePersistenceStore.initialize(
        'cowork-default',
        'entry-replay-save-load',
        'minimal',
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });

    const callOrder: string[] = [];
    let releaseReplay: (() => void) | undefined;
    let persistedMode: 'minimal' | 'advanced' | null = null;
    const orderedInstruction = jest.fn(
      (op: string, params: { mode: 'minimal' | 'advanced' }) => {
        if (op === 'core.panelLayout.mode.initialize') {
          callOrder.push(`initialize:${params.mode}`);
          return new Promise<{ mode: 'minimal' | 'advanced' }>((resolve) => {
            releaseReplay = (): void => {
              persistedMode ??= params.mode;
              resolve({ mode: persistedMode });
            };
          });
        }
        if (op === 'core.panelLayout.mode.save') {
          callOrder.push(`save:${params.mode}`);
          persistedMode = params.mode;
          return Promise.resolve({});
        }
        return Promise.reject(new Error(`unexpected op ${op}`));
      },
    );
    const orderedQuery = jest.fn((op: string) => {
      if (op === 'core.panelLayout.mode.get') {
        callOrder.push(`get:${String(persistedMode)}`);
        return Promise.resolve({ mode: persistedMode });
      }
      return Promise.reject(new Error(`unexpected query ${op}`));
    });
    mockGet.mockResolvedValue(
      makeSession({ instruction: orderedInstruction, query: orderedQuery }),
    );

    // Trigger background replay and pause it at the RPC barrier.
    for (const listener of leaseActiveListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(callOrder).toEqual(['initialize:minimal']);

    // Queue an explicit Advanced save behind the paused replay, then issue load().
    const savePromise = modePersistence.panelLayoutModePersistenceStore.save(
      'cowork-default',
      'entry-replay-save-load',
      'advanced',
    );
    const loadPromise = modePersistence.panelLayoutModePersistenceStore.load(
      'cowork-default',
      'entry-replay-save-load',
    );
    releaseReplay?.();

    await expect(savePromise).resolves.toBeUndefined();
    await expect(loadPromise).resolves.toBe('advanced');
    expect(callOrder).toEqual([
      'initialize:minimal',
      'save:advanced',
      'get:advanced',
    ]);

    // 2. Symlinked configured data root: persist, tear down, hydrate, replay,
    // and unlink empty outbox while still rejecting symlinked outbox files.
    const {
      existsSync,
      mkdirSync,
      mkdtempSync,
      rmSync,
      symlinkSync,
      writeFileSync,
    } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const scratch = mkdtempSync(
      path.join(tmpdir(), 'canopy-mode-outbox-link-'),
    );
    const realRoot = path.join(scratch, 'real-data');
    const linkRoot = path.join(scratch, 'link-data');
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, linkRoot, 'dir');
    try {
      mockDataDir = linkRoot;
      mockFilesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: realRoot,
      });
      mockGet.mockReset();
      mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          'cowork-default',
          'entry-symlink-root',
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      const outboxFile = path.join(realRoot, 'panel-layout-mode-outbox.json');
      expect(existsSync(outboxFile)).toBe(true);

      // Simulate daemon disconnect/restart clearing in-memory seeds.
      for (const listener of disposedListeners) listener();
      const hydratedInstruction = jest.fn(() =>
        Promise.resolve({ mode: 'minimal' }),
      );
      mockGet.mockResolvedValueOnce(
        makeSession({ instruction: hydratedInstruction }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-symlink-root',
        ),
      ).resolves.toBe('minimal');
      expect(hydratedInstruction).toHaveBeenCalledWith(
        'core.panelLayout.mode.initialize',
        {
          workspaceId: 'cowork-default',
          worktreeId: 'entry-symlink-root',
          mode: 'minimal',
        },
        { metadata: { deadlineAt: ANY_DEADLINE }, signal: ANY_SIGNAL },
      );
      expect(existsSync(outboxFile)).toBe(false);

      // A symlinked outbox file below the canonical root must still be refused.
      const outsideFile = path.join(scratch, 'outside-outbox.json');
      writeFileSync(
        outsideFile,
        JSON.stringify({
          version: 1,
          pending: [
            {
              projectId: 'cowork-default',
              worktreeId: 'entry-symlink-file',
              mode: 'minimal',
            },
          ],
        }),
        'utf8',
      );
      symlinkSync(outsideFile, outboxFile);
      for (const listener of disposedListeners) listener();
      const symlinkFileQuery = jest.fn(() => Promise.resolve({ mode: null }));
      const symlinkFileInstruction = jest.fn(() =>
        Promise.resolve({ mode: 'minimal' }),
      );
      mockGet.mockResolvedValueOnce(
        makeSession({
          query: symlinkFileQuery,
          instruction: symlinkFileInstruction,
        }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-symlink-file',
        ),
      ).resolves.toBeNull();
      expect(symlinkFileInstruction).not.toHaveBeenCalled();

      // 3. Disposal while a second initialize() RPC is still in flight must
      // preserve previously persisted seeds on disk when the late initialize()
      // fails with retryable unavailable.
      rmSync(outboxFile, { force: true });
      for (const listener of disposedListeners) listener();
      mockGet.mockReset();
      mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          'cowork-default',
          'entry-disposal-seed-a',
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(existsSync(outboxFile)).toBe(true);

      let rejectLateInit: ((err: Error) => void) | undefined;
      const inFlightInit = jest.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectLateInit = reject;
          }),
      );
      mockGet.mockResolvedValueOnce(makeSession({ instruction: inFlightInit }));
      const secondInitPromise =
        modePersistence.panelLayoutModePersistenceStore.initialize(
          'cowork-default',
          'entry-disposal-seed-b',
          'minimal',
        );
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(inFlightInit).toHaveBeenCalledTimes(1);

      // Tear down daemon connections while seed B's initialize() is in flight.
      for (const listener of disposedListeners) listener();
      rejectLateInit?.(
        new CanopyClientError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Daemon disconnected during shutdown.',
          retry: { kind: 'same_request' },
        }),
      );
      await expect(secondInitPromise).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      // Simulate restart: both seed A and seed B must remain in the durable
      // outbox and replay via core.panelLayout.mode.initialize.
      for (const listener of disposedListeners) listener();
      const replayedWorktrees: string[] = [];
      const restartReplayInstruction = jest.fn(
        (_op: string, params: { worktreeId: string; mode: string }) => {
          replayedWorktrees.push(params.worktreeId);
          return Promise.resolve({ mode: params.mode });
        },
      );
      mockGet.mockResolvedValue(
        makeSession({ instruction: restartReplayInstruction }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-disposal-seed-a',
        ),
      ).resolves.toBe('minimal');
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-disposal-seed-b',
        ),
      ).resolves.toBe('minimal');
      expect(replayedWorktrees).toEqual([
        'entry-disposal-seed-a',
        'entry-disposal-seed-b',
      ]);
      expect(existsSync(outboxFile)).toBe(false);

      // 4. A transient outbox read failure (EIO) must NOT cache an empty
      // outbox or overwrite previously persisted seeds on disk; once disk
      // recovers, both earlier disk seeds and new in-memory seeds merge and
      // replay cleanly.
      mockGet.mockReset();
      mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          'cowork-default',
          'entry-eio-seed-a',
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(existsSync(outboxFile)).toBe(true);
      // Clear in-memory state so next op must hydrate from disk.
      for (const listener of disposedListeners) listener();

      const eioError = Object.assign(new Error('i/o error'), { code: 'EIO' });
      modePersistence.setModeOutboxRawReaderForTests(() =>
        Promise.reject(eioError),
      );
      try {
        mockGet.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        await expect(
          modePersistence.panelLayoutModePersistenceStore.initialize(
            'cowork-default',
            'entry-eio-seed-b',
            'minimal',
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });

        // Disk still contains seed A (never overwritten during EIO), and memory
        // holds seed B. While EIO persists, load(seed A) must fail retryably
        // with unavailable when daemon returns null (so the renderer does not
        // cache Advanced and skip recovery), yet still return a concrete daemon
        // mode when one exists.
        const { readFileSync } = await import('node:fs');
        expect(readFileSync(outboxFile, 'utf8')).toContain('entry-eio-seed-a');

        mockGet.mockResolvedValueOnce(
          makeSession({
            query: jest.fn(() => Promise.resolve({ mode: null })),
          }),
        );
        await expect(
          modePersistence.panelLayoutModePersistenceStore.load(
            'cowork-default',
            'entry-eio-seed-a',
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
            retry: { kind: 'same_request' },
          },
        });
        mockGet.mockResolvedValueOnce(
          makeSession({
            query: jest.fn(() => Promise.resolve({ mode: 'advanced' })),
          }),
        );
        await expect(
          modePersistence.panelLayoutModePersistenceStore.load(
            'cowork-default',
            'entry-eio-seed-a',
          ),
        ).resolves.toBe('advanced');

        // 5. Concurrent rehydration (triggered by another worktree's load)
        // overlapping an initialize() failure must NOT let the queued
        // persistOutbox overwrite the file with a stale pre-hydration snapshot.
        let releasePausedRead: (() => void) | undefined;
        const { readFileSync: readSync } = await import('node:fs');
        let rejectSeedCInit: ((err: Error) => void) | undefined;
        mockGet.mockResolvedValueOnce(
          makeSession({
            instruction: jest.fn(
              () =>
                new Promise<never>((_resolve, reject) => {
                  rejectSeedCInit = reject;
                }),
            ),
          }),
        );
        const seedCInitPromise =
          modePersistence.panelLayoutModePersistenceStore.initialize(
            'cowork-default',
            'entry-eio-seed-c',
            'minimal',
          );
        await new Promise((resolve) => setTimeout(resolve, 15));
        // Now switch reader to a paused successful read and trigger hydration
        // from an unrelated worktree's load().
        modePersistence.setModeOutboxRawReaderForTests(
          () =>
            new Promise<string>((resolve) => {
              releasePausedRead = (): void =>
                resolve(readSync(outboxFile, 'utf8'));
            }),
        );
        mockGet.mockResolvedValueOnce(
          makeSession({
            query: jest.fn(() => Promise.resolve({ mode: null })),
          }),
        );
        const unrelatedLoad =
          modePersistence.panelLayoutModePersistenceStore.load(
            'cowork-other-project',
            'entry-unrelated',
          );
        await new Promise((resolve) => setTimeout(resolve, 15));
        // While hydration is paused mid-read, fail seed C's initialize() so it
        // queues persistOutbox() behind the active hydration.
        rejectSeedCInit?.(
          new CanopyClientError({
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
            message: 'transient failure during rehydration',
            retry: { kind: 'same_request' },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
        releasePausedRead?.();
        await expect(unrelatedLoad).resolves.toBeNull();
        await expect(seedCInitPromise).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        const mergedDisk = readSync(outboxFile, 'utf8');
        expect(mergedDisk).toContain('entry-eio-seed-a');
        expect(mergedDisk).toContain('entry-eio-seed-b');
        expect(mergedDisk).toContain('entry-eio-seed-c');
      } finally {
        modePersistence.setModeOutboxRawReaderForTests(null);
      }

      // Once disk is readable again, all three seeds replay and clear outbox.
      const eioReplayed: string[] = [];
      const eioReplayInstruction = jest.fn(
        (_op: string, params: { worktreeId: string; mode: string }) => {
          eioReplayed.push(params.worktreeId);
          return Promise.resolve({ mode: params.mode });
        },
      );
      mockGet.mockResolvedValue(
        makeSession({ instruction: eioReplayInstruction }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-eio-seed-a',
        ),
      ).resolves.toBe('minimal');
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-eio-seed-b',
        ),
      ).resolves.toBe('minimal');
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          'cowork-default',
          'entry-eio-seed-c',
        ),
      ).resolves.toBe('minimal');
      expect(eioReplayed).toEqual([
        'entry-eio-seed-a',
        'entry-eio-seed-b',
        'entry-eio-seed-c',
      ]);
      expect(existsSync(outboxFile)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('blocks renderer relay access to core.panelLayout.* and withholds its grants', () => {
    for (const surface of ['main', 'app-advisor'] as const) {
      expect(
        surfaceAllowlist.relayAllows(
          surface,
          'query',
          'core.panelLayout.default.get',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlist.relayAllows(
          surface,
          'instruction',
          'core.panelLayout.default.save',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlist.relayAllows(
          surface,
          'query',
          'core.panelLayout.mode.get',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlist.relayAllows(
          surface,
          'instruction',
          'core.panelLayout.mode.initialize',
        ),
      ).toBe(false);
      expect(
        surfaceAllowlist.relayAllows(
          surface,
          'instruction',
          'core.panelLayout.mode.save',
        ),
      ).toBe(false);
    }
    expect(relayModule.RENDERER_RELAY_GRANTS).not.toContain(
      'core.panelLayout.read',
    );
    expect(relayModule.RENDERER_RELAY_GRANTS).not.toContain(
      'core.panelLayout.write',
    );
  });

  it('preserves typed IPC operation failure metadata under stable error redaction for panel-layout reads', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const appErrorPolicy = await import('../../ipc/app-error-policy');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const preloadAppErrors = await import('../../../preload/ipc-app-errors');
    const { resolveIpcOperationFailure } =
      await import('../../../renderer/src/lib/ipc-operation-failure');

    const rawDetailSpy = jest
      .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
      .mockReturnValue(false);
    const previousWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      'window',
    );
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        appErrors: {
          resolve: preloadAppErrors.resolveIpcAppError,
          resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
        },
      },
    });

    const roundTrip = (channel: string, thrown: unknown): Error => {
      const rejected = toIpcRejection(channel, thrown);
      try {
        preloadAppErrors.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(rejected)}`,
          ),
        );
      } catch (restored) {
        return restored instanceof Error
          ? restored
          : new Error(String(restored));
      }
      throw new Error('Expected restoreIpcAppError to throw');
    };

    try {
      // Permanent unsupported-daemon refusal on load-mode keeps typed metadata
      // even though stable redaction removes the raw message text.
      const unsupportedModeErr = roundTrip(
        IPC_CHANNELS.panelLayoutLoadMode,
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            "The app's background service does not support panel layout storage.",
          retry: { kind: 'never' },
        }),
      );
      expect(unsupportedModeErr.message).not.toContain(
        'does not support panel layout storage',
      );
      expect(resolveIpcOperationFailure(unsupportedModeErr)).toEqual({
        status: 'capability_unavailable',
        retry: { kind: 'never' },
      });

      // Permanent unsupported-daemon refusal followed by a retryable outage on
      // the SAME load-mode channel must not collide under stable redaction:
      // permanent refusals keep `app.unexpected` copy while retryable daemon
      // outages present as `external.background_service_unavailable`.
      const subsequentModeOutageErr = roundTrip(
        IPC_CHANNELS.panelLayoutLoadMode,
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          retry: { kind: 'same_request' },
        }),
      );
      expect(subsequentModeOutageErr.message).not.toBe(
        unsupportedModeErr.message,
      );
      expect(resolveIpcOperationFailure(subsequentModeOutageErr)).toEqual({
        status: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      });

      // Permanent over-bound/incompatible template refusal on load-default keeps
      // typed failed_precondition + retry: never under stable redaction, and a
      // following retryable outage on load-default keeps its retryable metadata.
      const incompatibleDefaultErr = roundTrip(
        IPC_CHANNELS.panelLayoutLoadDefault,
        new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'The saved default panel layout exceeds the supported size limit and cannot be transferred.',
          retry: { kind: 'never' },
        }),
      );
      expect(incompatibleDefaultErr.message).not.toContain(
        'exceeds the supported',
      );
      expect(resolveIpcOperationFailure(incompatibleDefaultErr)).toEqual({
        status: 'failed_precondition',
        retry: { kind: 'never' },
      });
      const subsequentDefaultOutageErr = roundTrip(
        IPC_CHANNELS.panelLayoutLoadDefault,
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          retry: { kind: 'same_request' },
        }),
      );
      expect(subsequentDefaultOutageErr.message).not.toBe(
        incompatibleDefaultErr.message,
      );
      expect(resolveIpcOperationFailure(subsequentDefaultOutageErr)).toEqual({
        status: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      });

      // Retryable outage followed by a permanent refusal on the same channel
      // also stays collision-free under stable redaction.
      const unavailableSaveErr = roundTrip(
        IPC_CHANNELS.panelLayoutSaveDefault,
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          retry: { kind: 'same_request' },
        }),
      );
      expect(resolveIpcOperationFailure(unavailableSaveErr)).toEqual({
        status: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        retry: { kind: 'same_request' },
      });
      const subsequentPermanentErr = roundTrip(
        IPC_CHANNELS.panelLayoutSaveDefault,
        new CanopyOperationError({
          kind: 'invalid_argument',
          code: 'core.panelLayout.invalidLayout',
          message: 'Invalid panel layout.',
          retry: { kind: 'never' },
        }),
      );
      expect(resolveIpcOperationFailure(subsequentPermanentErr)).toEqual({
        status: 'invalid_argument',
        code: 'core.panelLayout.invalidLayout',
        retry: { kind: 'never' },
      });
    } finally {
      rawDetailSpy.mockRestore();
      if (previousWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', previousWindow);
      }
    }
  });

  it('notifies panel-layout recovery listeners when a reused session reacquires its lease after a lease refusal', async () => {
    const notifications: number[] = [];
    const unsubscribe = route.onDaemonPanelLayoutOwnerAdopted(() => {
      notifications.push(route.getDaemonPanelLayoutOwnerAdoptedGeneration());
    });
    try {
      const sessionController = new AbortController();
      const firstLease = { leaseId: 'lease-1' };
      const recoveredLease = { leaseId: 'lease-2' };
      const leaseState: { state: string; lease: unknown } = {
        state: 'active',
        lease: firstLease,
      };
      const query = jest
        .fn()
        .mockResolvedValueOnce({ mode: 'minimal' })
        .mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'same_request' },
          }),
        )
        .mockResolvedValueOnce({ mode: 'minimal' });
      const reusedSession = {
        ...makeSession({ query }),
        signal: sessionController.signal,
        lease: leaseState,
      };
      mockGet.mockResolvedValue(reusedSession);

      // Initial healthy load records the offered session and active lease.
      await expect(
        route.loadWorktreeModeInDaemon('proj-lease-recov', 'wt-1'),
      ).resolves.toBe('minimal');

      // An unrelated lease-active signal while our lease is unchanged and no
      // failure happened does not emit spurious recovery notifications.
      for (const listener of leaseActiveListeners) listener();
      expect(notifications).toEqual([]);

      // Lease expires and enters reconnecting on the same session; reads fail
      // retryably with unavailable.
      leaseState.state = 'reconnecting';
      await expect(
        route.loadWorktreeModeInDaemon('proj-lease-recov', 'wt-1'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });

      // Unrelated lease-active events while our session is still reconnecting
      // must not fire prematurely.
      for (const listener of leaseActiveListeners) listener();
      expect(notifications).toEqual([]);

      // Once the same session finishes reacquiring its lease, recovery fires so
      // mounted renderers retry even if their timed retries expired while
      // background-service health stayed 'ok'.
      leaseState.state = 'active';
      leaseState.lease = recoveredLease;
      for (const listener of leaseActiveListeners) listener();
      expect(notifications).toHaveLength(1);

      await expect(
        route.loadWorktreeModeInDaemon('proj-lease-recov', 'wt-1'),
      ).resolves.toBe('minimal');

      // A successful owner handover must keep tracking the replacement session
      // (never overwriting it with the closed pre-handover session), so lease
      // reacquisition on the replacement fires recovery without an intervening
      // route call.
      route.resetDaemonPanelLayoutSessionForTests();
      notifications.length = 0;
      const unsubscribeHandover = route.onDaemonPanelLayoutOwnerAdopted(() => {
        notifications.push(route.getDaemonPanelLayoutOwnerAdoptedGeneration());
      });
      try {
        const preHandoverController = new AbortController();
        const preHandoverSession = {
          ...makeSession({
            offered: [],
            close: jest.fn(() => {
              preHandoverController.abort();
              return Promise.resolve();
            }),
          }),
          signal: preHandoverController.signal,
          lease: { state: 'active', lease: { leaseId: 'pre-handover' } },
        };
        const replacementController = new AbortController();
        const replacementLease: { state: string; lease: unknown } = {
          state: 'active',
          lease: { leaseId: 'replacement-1' },
        };
        const replacementSession = {
          ...makeSession({
            query: jest.fn().mockResolvedValueOnce({ mode: 'minimal' }),
          }),
          signal: replacementController.signal,
          lease: replacementLease,
        };
        mockGet
          .mockResolvedValueOnce(preHandoverSession)
          .mockResolvedValueOnce(replacementSession);
        mockGetDaemonOwnerSession.mockResolvedValueOnce(undefined);

        await expect(
          route.loadWorktreeModeInDaemon('proj-handover-recov', 'wt-1'),
        ).resolves.toBe('minimal');
        expect(preHandoverController.signal.aborted).toBe(true);

        // Replacement lease drops and reacquires with NO intervening route call.
        replacementLease.state = 'reconnecting';
        for (const listener of leaseActiveListeners) listener();
        expect(notifications).toEqual([]);

        replacementLease.state = 'active';
        replacementLease.lease = { leaseId: 'replacement-2' };
        for (const listener of leaseActiveListeners) listener();
        expect(notifications).toHaveLength(1);
      } finally {
        unsubscribeHandover();
      }
    } finally {
      unsubscribe();
    }
  });

  it('binds durable outbox seeds to row createdAt and rejects stale seeds after cleanup EIO, restart, and same-UUID restore', async () => {
    const {
      existsSync,
      mkdirSync,
      mkdtempSync,
      readFileSync,
      rmSync,
      writeFileSync,
    } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const scratch = mkdtempSync(
      path.join(tmpdir(), 'canopy-outbox-createdat-'),
    );
    const projectId = 'proj-restore-createdat';
    const worktreeId = '11111111-1111-4111-8111-111111111111';
    const wsDir = path.join(scratch, 'workspaces', projectId);
    const worktreesFile = path.join(wsDir, 'worktrees.json');
    const outboxFile = path.join(scratch, 'panel-layout-mode-outbox.json');
    const previousDataDir = mockDataDir;
    mockDataDir = scratch;
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: scratch,
    });
    try {
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-incarnation-1',
              storageKey: 'wt-incarnation-1',
              branchName: 'feat/old',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );

      // 1. Outage-failed initialize persists a seed bound to incarnation 1's createdAt.
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(existsSync(outboxFile)).toBe(true);
      const savedOutbox: unknown = JSON.parse(readFileSync(outboxFile, 'utf8'));
      expect(savedOutbox).toMatchObject({
        version: 1,
        pending: [
          {
            projectId,
            worktreeId,
            mode: 'minimal',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });

      // 2. Simulate process restart before cleanup (preserving disk outbox),
      // then inject EIO on outbox read during cleanup:
      // cancelPendingInitialization must fail closed instead of silently
      // leaving an unpruned disk-only seed behind.
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      modePersistence.setModeOutboxRawReaderForTests(() =>
        Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.cancelPendingInitialization(
          projectId,
          worktreeId,
        ),
      ).rejects.toThrow(/outbox/i);
      expect(existsSync(outboxFile)).toBe(true);

      // 3. Simulate another restart after same-UUID archive restore (new
      // createdAt), keeping the durable outbox file intact across restart.
      modePersistence.setModeOutboxRawReaderForTests(null);
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-incarnation-2',
              storageKey: 'wt-incarnation-2',
              branchName: 'feat/restored',
              createdAt: '2026-01-02T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );

      mockLatched = false;
      const initMock = jest.fn();
      const loadMock = jest.fn().mockResolvedValue({ mode: null });
      mockGet.mockResolvedValue(
        makeSession({ query: loadMock, instruction: initMock }),
      );

      // Loading the restored worktree must hydrate createdAt from the disk
      // outbox, prune the stale seed from disk, and never replay the deleted
      // incarnation's 'minimal' preference.
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).resolves.toBeNull();
      expect(initMock).not.toHaveBeenCalled();
      expect(existsSync(outboxFile)).toBe(false);

      // 4. Transiently unreadable registry during outage-failed initialize:
      // NEVER writes an identity-free seed to disk (so restart + same-UUID
      // restore never inherits it), keeps an ephemeral in-memory seed that
      // replays once the original pre-queue row becomes readable again, and
      // refuses any newer post-queue incarnation even within the same session.
      writeFileSync(worktreesFile, '{corrupt json', 'utf8');
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(existsSync(outboxFile)).toBe(false);

      // Same-session recovery with the original row's createdAt (<= queuedAt):
      // replays 'minimal' instead of losing the creation-time layout seed.
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-incarnation-2',
              storageKey: 'wt-incarnation-2',
              branchName: 'feat/restored',
              createdAt: '2026-01-02T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );
      mockLatched = false;
      const ephemeralReplayMock = jest
        .fn()
        .mockResolvedValue({ mode: 'minimal' });
      const ephemeralLoadMock = jest.fn().mockResolvedValue({ mode: null });
      mockGet.mockResolvedValue(
        makeSession({
          query: ephemeralLoadMock,
          instruction: ephemeralReplayMock,
        }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).resolves.toBe('minimal');
      expect(ephemeralReplayMock).toHaveBeenCalledTimes(1);

      // Queue again while registry is unreadable, then simulate a newer
      // post-queue same-UUID restore in the SAME session: must NOT replay.
      writeFileSync(worktreesFile, '{corrupt json', 'utf8');
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(existsSync(outboxFile)).toBe(false);
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-incarnation-future',
              storageKey: 'wt-incarnation-future',
              branchName: 'feat/restored-future',
              createdAt: new Date(Date.now() + 1_000).toISOString(),
            },
          ],
        }),
        'utf8',
      );
      mockLatched = false;
      const initMockFuture = jest.fn();
      const loadMockFuture = jest.fn().mockResolvedValue({ mode: null });
      mockGet.mockResolvedValue(
        makeSession({ query: loadMockFuture, instruction: initMockFuture }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).resolves.toBeNull();
      expect(initMockFuture).not.toHaveBeenCalled();

      // Queue again while registry is unreadable, then simulate process
      // restart + same-UUID restore: no disk seed exists, so load() never replays.
      writeFileSync(worktreesFile, '{corrupt json', 'utf8');
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      expect(existsSync(outboxFile)).toBe(false);
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-incarnation-3',
              storageKey: 'wt-incarnation-3',
              branchName: 'feat/restored-3',
              createdAt: '2026-01-03T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );
      mockLatched = false;
      const initMock2 = jest.fn();
      const loadMock2 = jest.fn().mockResolvedValue({ mode: null });
      mockGet.mockResolvedValue(
        makeSession({ query: loadMock2, instruction: initMock2 }),
      );
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).resolves.toBeNull();
      expect(initMock2).not.toHaveBeenCalled();
    } finally {
      modePersistence.setModeOutboxRawReaderForTests(null);
      mockLatched = false;
      mockDataDir = previousDataDir;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('tracks inline load() replay in inFlightWrites and aborts before daemon dispatch if holdForCleanup arrives during createdAt lookup', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const scratch = mkdtempSync(
      path.join(tmpdir(), 'canopy-mode-inline-replay-race-'),
    );
    const projectId = 'proj-inline-replay-race';
    const worktreeId = '22222222-2222-4222-8222-222222222222';
    const wsDir = path.join(scratch, 'workspaces', projectId);
    const worktreesFile = path.join(wsDir, 'worktrees.json');
    const previousDataDir = mockDataDir;
    mockDataDir = scratch;
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: scratch,
    });
    try {
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(
        worktreesFile,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeId,
              displayName: 'wt-race',
              storageKey: 'wt-race',
              branchName: 'feat/race',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
        'utf8',
      );

      // Persist an outage-failed creation seed with createdAt, then simulate
      // restart so load() enters withModeQueue -> ensureHydrated() ->
      // inline replayPendingInQueue().
      mockLatched = true;
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
        },
      });
      modePersistence.panelLayoutModePersistenceStore.resetForTests({
        preserveDiskOutbox: true,
      });

      mockLatched = false;
      const initMock = jest.fn().mockResolvedValue({ mode: 'minimal' });
      const loadMock = jest.fn().mockResolvedValue({ mode: null });
      mockGet.mockResolvedValue(
        makeSession({ query: loadMock, instruction: initMock }),
      );

      let releaseLookup!: () => void;
      let lookupStarted!: () => void;
      const lookupStartedPromise = new Promise<void>((resolve) => {
        lookupStarted = resolve;
      });
      modePersistence.setTargetCreatedAtReaderForTests(async () => {
        lookupStarted();
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return { status: 'present', createdAt: '2026-01-01T00:00:00.000Z' };
      });

      const loadPromise = modePersistence.panelLayoutModePersistenceStore.load(
        projectId,
        worktreeId,
      );
      await lookupStartedPromise;

      // Cleanup hold starts while inline replayPendingInQueue is paused on
      // readTargetCreatedAt: holdForCleanup MUST wait until the tracked inline
      // replay finishes, and the replay MUST abort before calling daemon init.
      let holdResolved = false;
      const holdPromise = modePersistence.panelLayoutModePersistenceStore
        .holdForCleanup(projectId, worktreeId)
        .then((release) => {
          holdResolved = true;
          return release;
        });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(holdResolved).toBe(false);

      releaseLookup();
      await expect(loadPromise).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      const releaseHold = await holdPromise;
      try {
        expect(holdResolved).toBe(true);
        expect(initMock).not.toHaveBeenCalled();
      } finally {
        releaseHold();
      }
    } finally {
      modePersistence.setTargetCreatedAtReaderForTests(null);
      mockLatched = false;
      mockDataDir = previousDataDir;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('keeps missing panel-layout ops retryable on an admitted older-build daemon and replays queued seeds once the current daemon takes over', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const access = await import('../electron-daemon-access');
    const scratch = mkdtempSync(
      path.join(tmpdir(), 'canopy-older-daemon-mode-'),
    );
    const previousDataDir = mockDataDir;
    mockDataDir = scratch;
    mockFilesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: scratch,
    });
    const projectId = 'proj-older-daemon';
    const worktreeId = '33333333-3333-4333-8333-333333333333';
    const workspaceDir = path.join(scratch, 'workspaces', projectId);
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      path.join(workspaceDir, 'worktrees.json'),
      JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid: worktreeId,
            displayName: 'wt-older-daemon',
            storageKey: 'wt-older-daemon',
            branchName: 'main',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    try {
      const olderIdentity = {
        runtimeId: 'older-runtime-id',
        daemonEpoch: 'older-epoch-1',
        buildVersion: '0.0.1-older',
      };
      access.admitElectronDaemonOfAnotherBuild(
        `${olderIdentity.runtimeId}\0${olderIdentity.daemonEpoch}`,
      );
      mockGetDaemonOwnerSession.mockResolvedValue({});
      mockGet.mockResolvedValue(
        makeSession({ offered: [], identity: olderIdentity }),
      );

      // Missing ops on an admitted surviving older-build daemon must fail
      // retryably with unavailable (not permanent capability_unavailable) so
      // creation-time Minimal seeds stay queued instead of being discarded.
      await expect(
        modePersistence.panelLayoutModePersistenceStore.initialize(
          projectId,
          worktreeId,
          'minimal',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });

      // Once the current-build daemon starts and acquires its lease, replay
      // flushes the preserved Minimal seed to disk.
      let persistedMode: 'minimal' | 'advanced' | null = null;
      const currentInit = jest.fn(
        (_op: string, params: { mode: 'minimal' | 'advanced' }) => {
          persistedMode ??= params.mode;
          return Promise.resolve({ mode: persistedMode });
        },
      );
      const currentQuery = jest.fn(() =>
        Promise.resolve({ mode: persistedMode }),
      );
      mockGet.mockResolvedValue(
        makeSession({ query: currentQuery, instruction: currentInit }),
      );
      for (const listener of leaseActiveListeners) listener();
      for (let i = 0; i < 20 && currentInit.mock.calls.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(currentInit).toHaveBeenCalledTimes(1);
      await expect(
        modePersistence.panelLayoutModePersistenceStore.load(
          projectId,
          worktreeId,
        ),
      ).resolves.toBe('minimal');

      // A current-build daemon that lacks the capability after successful
      // adoption still returns permanent capability_unavailable (retry: never).
      mockGet.mockResolvedValue(makeSession({ offered: [] }));
      await expect(
        route.loadWorktreeModeInDaemon(projectId, worktreeId),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          retry: { kind: 'never' },
        },
      });

      // A delayed owner adoption against an admitted older-build daemon lacking
      // panel-layout ops must NOT broadcast onDaemonPanelLayoutOwnerAdopted.
      route.setDaemonPanelLayoutHandoverBoundMsForTests(20);
      let resolveLateAdopt!: () => void;
      mockGetDaemonOwnerSession.mockImplementationOnce(
        () =>
          new Promise<Record<string, never>>((resolve) => {
            resolveLateAdopt = (): void => resolve({});
          }),
      );
      mockGet.mockResolvedValue(
        makeSession({ offered: [], identity: olderIdentity }),
      );
      const adoptedListener = jest.fn();
      const stopAdoptedListener =
        route.onDaemonPanelLayoutOwnerAdopted(adoptedListener);
      try {
        await expect(
          route.loadWorktreeModeInDaemon(projectId, worktreeId),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
          },
        });
        resolveLateAdopt();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(adoptedListener).not.toHaveBeenCalled();
      } finally {
        stopAdoptedListener();
      }
    } finally {
      mockDataDir = previousDataDir;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

import type * as OpenCodeRouteModule from '../../opencode/daemon-opencode-route';

// The OpenCode Settings IPC handlers — opencode-connection:status
// (IPC_CHANNELS.opencodeConnectionStatus), opencode-connection:connect
// (IPC_CHANNELS.opencodeConnectionConnect), opencode-connection:cancel
// (IPC_CHANNELS.opencodeConnectionCancel), and opencode-connection:disconnect
// (IPC_CHANNELS.opencodeConnectionDisconnect) — run over these routes.
describe('daemon OpenCode connection route (CAN-9909)', () => {
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';

  let route: typeof OpenCodeRouteModule;
  let CanopyClientError: typeof MemoryReadsClientModule.CanopyClientError;
  let markUnreachable: typeof MemoryReadsConnectionModule.markUnreachable;
  let health: typeof MemoryReadsHealthModule;
  let platform: typeof MemoryReadsPlatformModule;
  const spies: jest.SpyInstance[] = [];
  const MOCKED = ['../electron-daemon-access', '../../lib/paths'] as const;

  beforeAll(async () => {
    jest.doMock('../electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => '/d',
      isSameDataRoot: (a: string, b: string): Promise<boolean> =>
        Promise.resolve(a === b),
    }));
    await jest.isolateModulesAsync(async () => {
      health = await import('../electron-daemon-health');
      platform = await import('@canopy/core-platform');
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      route = await import('../../opencode/daemon-opencode-route');
    });
  });

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext.mockReset().mockResolvedValue({
      authorityId: 'local-auth',
      canonicalDataRoot: '/d',
    });
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'darwin';
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (...args: unknown[]): void => {
          mockSetConsumerEnabled(...args);
        },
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
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  function session(overrides: Record<string, unknown> = {}): {
    client: Record<string, unknown>;
    instruction: jest.Mock;
    query: jest.Mock;
  } {
    const instruction = jest.fn((name: string) =>
      Promise.resolve(
        name === 'core.opencode.connection.connect'
          ? { enabled: false }
          : name === 'core.opencode.connection.enable'
            ? { enabled: true }
            : name === 'core.opencode.connection.cancel'
              ? { cancelled: true }
              : { wasEnabled: true },
      ),
    );
    const query = jest.fn(() =>
      Promise.resolve({ enabled: true, setupRunning: false }),
    );
    return {
      client: {
        instruction,
        query,
        signal: new AbortController().signal,
        manifest: { has: () => true },
        ...overrides,
      },
      instruction,
      query,
    };
  }

  it('selects darwin, linux and win32', () => {
    expect(route.DAEMON_OPENCODE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'])(
    "sends a connect on %s with main's caller and bounded RPC signal",
    async (os) => {
      mockPlatform = os;
      const daemon = session();
      mockGet.mockResolvedValue({ client: daemon.client });
      await expect(
        route.connectOpenCodeOnDaemon('setup-1', new AbortController().signal),
      ).resolves.toEqual({ enabled: false });
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:opencode',
        authorityId: 'local-auth',
        interfaceKind: 'desktop',
        grants: ['core.opencode.connection'],
      });
      expect(mockSetConsumerEnabled).toHaveBeenCalledWith('opencode', true);
      expect(daemon.instruction).toHaveBeenCalledWith(
        'core.opencode.connection.connect',
        { operationId: 'setup-1' },
        expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
      );
      await expect(route.readOpenCodeStatusOnDaemon()).resolves.toEqual({
        enabled: true,
        setupRunning: false,
      });
      expect(daemon.query).toHaveBeenCalledWith(
        'core.opencode.connection.status.get',
        {},
        expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
      );
    },
  );

  it("cancels the daemon's setup by the same operation id when the caller aborts", async () => {
    const daemon = session();
    let finish: () => void = () => undefined;
    daemon.instruction.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          finish = (): void =>
            reject(
              new CanopyClientError({
                kind: 'failed_precondition',
                code: 'core.opencode.cancelled',
                message: 'OpenCode setup was cancelled.',
                retry: { kind: 'never' },
              }),
            );
        }),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    const controller = new AbortController();
    const connect = route.connectOpenCodeOnDaemon('setup-7', controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    finish();
    // The caller's own abort, never the daemon's cancelled refusal.
    await expect(connect).rejects.toMatchObject({ name: 'AbortError' });
    expect(daemon.instruction).toHaveBeenCalledWith(
      'core.opencode.connection.cancel',
      { operationId: 'setup-7' },
      expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
    );
  });

  it('sends nothing and runs nothing in process when latched, unreachable or not advertised', async () => {
    mockLatched = true;
    await expect(route.readOpenCodeStatusOnDaemon()).rejects.toBeInstanceOf(
      route.OpenCodeDaemonUnavailableError,
    );
    expect(mockGet).not.toHaveBeenCalled();

    mockLatched = false;
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(
      route.instructOpenCodeOnDaemon('core.opencode.connection.disconnect', {}),
    ).rejects.toBeInstanceOf(route.OpenCodeDaemonUnavailableError);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'opencode',
      'connection_lost',
    );

    const daemon = session({ manifest: { has: () => false } });
    mockGet.mockReset().mockResolvedValue({ client: daemon.client });
    await expect(
      route.instructOpenCodeOnDaemon('core.opencode.connection.enable', {
        operationId: 'setup-1',
      }),
    ).rejects.toBeInstanceOf(route.OpenCodeDaemonUnavailableError);
    expect(daemon.instruction).not.toHaveBeenCalled();

    // Another data root spelling is never this daemon's.
    mockFilesContext.mockResolvedValue({
      authorityId: 'local-auth',
      canonicalDataRoot: '/elsewhere',
    });
    const other = session();
    mockGet.mockReset().mockResolvedValue({ client: other.client });
    await expect(route.readOpenCodeStatusOnDaemon()).rejects.toBeInstanceOf(
      route.OpenCodeDaemonUnavailableError,
    );
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("rethrows the daemon's refusal with its code, and a lost connection after the send as unconfirmed", async () => {
    const refused = session();
    refused.instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.opencode.setupRunning',
        message: 'OpenCode setup is already running.',
        retry: { kind: 'never' },
      }),
    );
    mockGet.mockResolvedValue({ client: refused.client });
    await expect(
      route.instructOpenCodeOnDaemon('core.opencode.connection.disconnect', {}),
    ).rejects.toMatchObject({
      name: 'OpenCodeDaemonRefusal',
      refusalCode: 'core.opencode.setupRunning',
      message: 'OpenCode setup is already running.',
    });

    const lost = session();
    lost.instruction.mockRejectedValueOnce(
      markUnreachable(new Error('closed'), 'connection_lost'),
    );
    mockGet.mockResolvedValue({ client: lost.client });
    await expect(
      route.instructOpenCodeOnDaemon('core.opencode.connection.disconnect', {}),
    ).rejects.toBeInstanceOf(route.OpenCodeDaemonUnconfirmedError);
  });
});

import type * as OpenCodeConnectionModule from '../../opencode/connection';
import type * as OpenCodeGuardModule from '../../ipc/sign-in-owner-guard';
import type * as OpenCodeIpcModule from '../../ipc/opencode-connection';

describe("main's OpenCode setup over the daemon (CAN-9909)", () => {
  const mockDaemon = {
    connect: jest.fn<Promise<unknown>, [string, AbortSignal]>(),
    instruct: jest.fn<Promise<unknown>, [string, unknown]>(),
    status: jest.fn<Promise<unknown>, []>(),
  };
  const mockPublishAccounts = jest.fn();
  const mockSync = jest.fn(() => Promise.resolve());
  const mockInstall = jest.fn<
    Promise<string>,
    [AbortSignal, (phase: string, percent?: number) => void]
  >();
  const mockRuntime = { fail: false, started: 0, deleted: 0 };
  class MockOpenCodeDaemonUnavailableError extends Error {}
  class MockOpenCodeDaemonRefusal extends Error {
    constructor(
      message: string,
      public readonly refusalCode: string | undefined,
    ) {
      super(message);
    }
  }
  let mockEnabled = false;
  let connection: typeof OpenCodeConnectionModule;
  let guard: typeof OpenCodeGuardModule;
  const MOCKED = [
    '../../opencode/daemon-opencode-route',
    '../../lib/preferences-store',
    '../../lib/preferences-broadcast',
    '../../opencode/account-information',
    '../../lib/provider-connection-events',
    '../../opencode/runtime-installer',
    '../../pipelines/config-paths',
    '@canopy/desktop-shared/node/opencode/runtime',
    '@canopy/desktop-shared/node/opencode/provider-config',
  ] as const;

  beforeAll(async () => {
    jest.doMock('../../opencode/daemon-opencode-route', () => ({
      connectOpenCodeOnDaemon: (
        id: string,
        signal: AbortSignal,
      ): Promise<unknown> => mockDaemon.connect(id, signal),
      instructOpenCodeOnDaemon: (
        name: string,
        params: unknown,
      ): Promise<unknown> => mockDaemon.instruct(name, params),
      readOpenCodeStatusOnDaemon: (): Promise<unknown> => mockDaemon.status(),
      OpenCodeDaemonUnavailableError: MockOpenCodeDaemonUnavailableError,
      OpenCodeDaemonRefusal: MockOpenCodeDaemonRefusal,
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      readPreferencesFile: (): Promise<unknown> =>
        Promise.resolve({ opencodeEnabled: mockEnabled }),
      readPreferencesFileDetailed: (): Promise<unknown> =>
        Promise.resolve({
          authority: 'ok',
          preferences: { opencodeEnabled: mockEnabled },
        }),
      syncPreferencesFromAuthority: (): Promise<void> => mockSync(),
      getOpenCodeEnabledRevision: (): number => 0,
    }));
    jest.doMock('../../lib/preferences-broadcast', () => ({
      broadcastPreferencesChanged: (): void => undefined,
    }));
    jest.doMock('../../opencode/account-information', () => ({
      peekOpenCodeAccounts: (): undefined => undefined,
      publishOpenCodeAccounts: (...args: unknown[]): void => {
        mockPublishAccounts(...args);
      },
    }));
    jest.doMock('../../lib/provider-connection-events', () => ({
      observeProviderConnection: (): void => undefined,
      withProviderConnectionAttempt: (
        _provider: unknown,
        _method: unknown,
        _signal: unknown,
        run: () => Promise<unknown>,
      ): Promise<unknown> => run(),
    }));
    // Main keeps runtime install and verification until a split agent worker exists (RC-10).
    jest.doMock('../../opencode/runtime-installer', () => ({
      OpenCodeRuntimeInstaller: class {
        isInstalled(): Promise<boolean> {
          return Promise.resolve(true);
        }
        verify(): Promise<string> {
          return Promise.resolve('/runtime/opencode');
        }
        install(
          signal: AbortSignal,
          onProgress: (phase: string, percent?: number) => void,
        ): Promise<string> {
          return mockInstall(signal, onProgress);
        }
      },
    }));
    jest.doMock('../../pipelines/config-paths', () => ({
      getEnhancedEnv: (): Record<string, string> => ({ PATH: '/usr/bin' }),
    }));
    jest.doMock('@canopy/desktop-shared/node/opencode/provider-config', () => ({
      readOpenCodeProviderConfig: (): Promise<object> => Promise.resolve({}),
    }));
    // Main's discovery session: provider work core never runs.
    jest.doMock('@canopy/desktop-shared/node/opencode/runtime', () => ({
      startOpenCodeRuntime: (): Promise<unknown> => {
        mockRuntime.started++;
        if (mockRuntime.fail)
          return Promise.reject(new Error('OpenCode did not start.'));
        return Promise.resolve({
          client: {
            newSession: () =>
              Promise.resolve({
                sessionId: 'discovery',
                configOptions: [
                  {
                    id: 'model',
                    type: 'select',
                    options: [
                      { value: 'anthropic/claude-fixture', name: 'Fixture' },
                    ],
                  },
                ],
              }),
            deleteSession: () => {
              mockRuntime.deleted++;
              return Promise.resolve();
            },
          },
          assertApprovalReady: () => undefined,
          readMetadata: (path: string) =>
            Promise.resolve(path === '/accounts' ? { providers: [] } : []),
          close: () => Promise.resolve(),
        });
      },
    }));
    await jest.isolateModulesAsync(async () => {
      connection = await import('../../opencode/connection');
      guard = await import('../../ipc/sign-in-owner-guard');
    });
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  beforeEach(() => {
    mockDaemon.connect.mockReset();
    mockDaemon.instruct.mockReset();
    mockDaemon.status.mockReset();
    mockPublishAccounts.mockReset();
    mockSync.mockClear();
    mockInstall.mockReset().mockImplementation((_signal, onProgress) => {
      onProgress('downloading', 50);
      return Promise.resolve('/runtime/opencode');
    });
    mockRuntime.fail = false;
    mockRuntime.started = 0;
    mockRuntime.deleted = 0;
    mockEnabled = false;
  });

  it("admits on daemon before revoking main's runtimes, installs and discovers in main, enables that setup, and its commit echo revokes nothing", async () => {
    const before = connection.getOpenCodeConnectionGeneration();
    let generationAtAdmit = -1;
    let generationAtInstall = -1;
    let echoDuringSetup: boolean | undefined;
    mockDaemon.connect.mockImplementation(() => {
      generationAtAdmit = connection.getOpenCodeConnectionGeneration();
      return Promise.resolve({ enabled: false });
    });
    mockInstall.mockImplementation((_signal, onProgress) => {
      generationAtInstall = connection.getOpenCodeConnectionGeneration();
      onProgress('downloading', 50);
      return Promise.resolve('/runtime/opencode');
    });
    mockDaemon.instruct.mockImplementation(async (name) => {
      if (name !== 'core.opencode.connection.enable')
        throw new Error(`unexpected ${name}`);
      // The daemon's commit reaches main while the setup still runs.
      echoDuringSetup = await connection.handleOpenCodeEnabledCommitted(true);
      mockEnabled = true;
      return { enabled: true };
    });
    const progress = jest.fn();
    await expect(
      connection.connectOpenCode(new AbortController().signal, progress, {
        operationId: 'setup-1',
      }),
    ).resolves.toMatchObject({
      supported: true,
      installed: true,
      enabled: true,
      phase: 'connected',
    });
    expect(echoDuringSetup).toBe(false);
    // Daemon admission ran BEFORE main revoked its live runtimes; install ran AFTER.
    expect(generationAtAdmit).toBe(before);
    expect(generationAtInstall).toBeGreaterThan(before);
    expect(mockDaemon.connect.mock.calls[0]?.[0]).toBe('setup-1');
    expect(progress.mock.calls).toEqual([
      [expect.objectContaining({ phase: 'downloading', percent: 50 })],
      [expect.objectContaining({ installed: true, phase: 'discovering' })],
    ]);
    expect(mockRuntime).toMatchObject({ started: 1, deleted: 1 });
    expect(mockDaemon.instruct.mock.calls).toEqual([
      ['core.opencode.connection.enable', { operationId: 'setup-1' }],
    ]);
    expect(mockPublishAccounts).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'ready', providers: [] }),
    );
    expect(mockSync).toHaveBeenCalled();
    const settled = connection.getOpenCodeConnectionGeneration();
    // The echo after the setup settled revokes nothing either.
    await expect(connection.handleOpenCodeEnabledCommitted(true)).resolves.toBe(
      false,
    );
    expect(connection.getOpenCodeConnectionGeneration()).toBe(settled);
    // Another client's change still revokes.
    await expect(
      connection.handleOpenCodeEnabledCommitted(false),
    ).resolves.toBe(true);
    expect(connection.getOpenCodeConnectionGeneration()).toBe(settled + 1);
  });

  it('a connect the daemon cannot take or refuses revokes nothing, installs nothing, and sends no cancel', async () => {
    const before = connection.getOpenCodeConnectionGeneration();
    mockDaemon.connect.mockRejectedValueOnce(
      new MockOpenCodeDaemonUnavailableError('unavailable'),
    );
    await expect(
      connection.connectOpenCode(
        new AbortController().signal,
        () => undefined,
        { operationId: 'setup-unavail' },
      ),
    ).rejects.toBeInstanceOf(MockOpenCodeDaemonUnavailableError);
    expect(connection.getOpenCodeConnectionGeneration()).toBe(before);
    expect(mockInstall).not.toHaveBeenCalled();
    expect(mockDaemon.instruct).not.toHaveBeenCalled();

    mockDaemon.connect.mockRejectedValueOnce(
      new MockOpenCodeDaemonRefusal(
        "Preferences can't be saved yet.",
        'core.opencode.failed',
      ),
    );
    await expect(
      connection.connectOpenCode(
        new AbortController().signal,
        () => undefined,
        { operationId: 'setup-held' },
      ),
    ).rejects.toThrow("Preferences can't be saved yet.");
    expect(connection.getOpenCodeConnectionGeneration()).toBe(before);
    expect(mockInstall).not.toHaveBeenCalled();
    expect(mockDaemon.instruct).not.toHaveBeenCalled();
  });

  it("ends the daemon's setup with nothing enabled when main's discovery fails", async () => {
    mockRuntime.fail = true;
    mockDaemon.connect.mockResolvedValue({ enabled: false });
    mockDaemon.instruct.mockResolvedValue({ cancelled: true });
    await expect(
      connection.connectOpenCode(
        new AbortController().signal,
        () => undefined,
        { operationId: 'setup-2' },
      ),
    ).rejects.toThrow('OpenCode did not start.');
    expect(mockDaemon.instruct.mock.calls).toEqual([
      ['core.opencode.connection.cancel', { operationId: 'setup-2' }],
    ]);
  });

  it('a disconnect the daemon cannot take or refuses revokes nothing', async () => {
    const before = connection.getOpenCodeConnectionGeneration();
    mockDaemon.instruct.mockRejectedValueOnce(
      new Error("Preferences can't be saved yet."),
    );
    await expect(connection.disconnectOpenCode()).rejects.toThrow(
      "Preferences can't be saved yet.",
    );
    expect(connection.getOpenCodeConnectionGeneration()).toBe(before);
  });

  it('a Stop during discovery ends the daemon setup and reads as the caller abort', async () => {
    mockDaemon.connect.mockResolvedValue({ enabled: false });
    mockDaemon.instruct.mockResolvedValue({ cancelled: true });
    const controller = new AbortController();
    mockRuntime.fail = true;
    const connecting = connection.connectOpenCode(
      controller.signal,
      () => {
        controller.abort();
      },
      { operationId: 'setup-3' },
    );
    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockDaemon.instruct.mock.calls).toEqual([
      ['core.opencode.connection.cancel', { operationId: 'setup-3' }],
    ]);
  });

  it('abortOpenCodeSetup (app quit) stops an active setup and cancels it on the daemon', async () => {
    mockDaemon.connect.mockResolvedValue({ enabled: false });
    mockDaemon.instruct.mockResolvedValue({ cancelled: true });
    mockInstall.mockImplementation(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new Error('Aborted'),
              );
            },
            { once: true },
          );
        }),
    );
    const connecting = connection.connectOpenCode(
      new AbortController().signal,
      () => undefined,
      { operationId: 'setup-quit' },
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    connection.abortOpenCodeSetup();
    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockDaemon.instruct.mock.calls).toEqual([
      ['core.opencode.connection.cancel', { operationId: 'setup-quit' }],
    ]);
  });

  it('puts false back through the daemon when the setup ends after enable', async () => {
    const controller = new AbortController();
    mockDaemon.connect.mockResolvedValue({ enabled: false });
    mockDaemon.instruct.mockImplementation((name) => {
      if (name === 'core.opencode.connection.enable') {
        controller.abort();
        return Promise.resolve({ enabled: true });
      }
      return Promise.resolve({ wasEnabled: true });
    });
    await expect(
      connection.connectOpenCode(controller.signal, () => undefined, {
        operationId: 'setup-4',
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockDaemon.instruct.mock.calls).toEqual([
      ['core.opencode.connection.enable', { operationId: 'setup-4' }],
      ['core.opencode.connection.disconnect', {}],
    ]);
    // Its rollback's echo revokes nothing.
    await expect(
      connection.handleOpenCodeEnabledCommitted(false),
    ).resolves.toBe(false);
  });

  it('a disconnect the sign-in guard refuses sends nothing to the daemon and revokes nothing', async () => {
    const before = connection.getOpenCodeConnectionGeneration();
    await expect(
      connection.disconnectOpenCode({
        beforeRevoke: () => {
          throw new Error('A sign-in is already running.');
        },
      }),
    ).rejects.toThrow('A sign-in is already running.');
    expect(mockDaemon.instruct).not.toHaveBeenCalled();
    expect(connection.getOpenCodeConnectionGeneration()).toBe(before);
    mockDaemon.instruct.mockResolvedValue({ wasEnabled: true });
    await connection.disconnectOpenCode();
    expect(mockDaemon.instruct).toHaveBeenCalledWith(
      'core.opencode.connection.disconnect',
      {},
    );
    expect(connection.getOpenCodeConnectionGeneration()).toBe(before + 1);
    // Its own commit's echo revokes nothing.
    await expect(
      connection.handleOpenCodeEnabledCommitted(false),
    ).resolves.toBe(false);
  });

  it('keeps the Remote Control sign-in hold active even if the bridge sender is destroyed while awaiting the daemon', () => {
    let destroyed = false;
    const bridgeSender = {
      isDestroyed: (): boolean => destroyed,
    } as unknown as Electron.WebContents;
    const desktopSender = {
      isDestroyed: (): boolean => false,
    } as unknown as Electron.WebContents;
    const release = guard.holdOpenCodeSignInStarts(bridgeSender);
    try {
      expect(guard.openCodeSetupHeldByAnother(desktopSender)).toBe(true);
      // Bridge closes mid-disconnect: hold stays active until release() runs.
      destroyed = true;
      expect(guard.openCodeSetupHeldByAnother(desktopSender)).toBe(true);
    } finally {
      release();
    }
    expect(guard.openCodeSetupHeldByAnother(desktopSender)).toBe(false);
  });

  it('reads the Settings status from the daemon, not enabled while a daemon setup runs, and locally when the daemon cannot take it', async () => {
    mockDaemon.status.mockResolvedValue({ enabled: true, setupRunning: true });
    await expect(
      connection.opencodeConnectionStatus({ fromDaemon: true }),
    ).resolves.toMatchObject({ enabled: false, phase: 'idle' });
    mockDaemon.status.mockResolvedValue({
      enabled: true,
      setupRunning: false,
    });
    const status = await connection.opencodeConnectionStatus({
      fromDaemon: true,
    });
    expect(status.enabled).toBe(status.supported);
    expect(mockDaemon.status).toHaveBeenCalledTimes(2);
    // Nothing sent: main's own read-only check answers.
    mockDaemon.status.mockRejectedValue(
      new MockOpenCodeDaemonUnavailableError('unavailable'),
    );
    mockEnabled = true;
    await expect(
      connection.opencodeConnectionStatus({ fromDaemon: true }),
    ).resolves.toMatchObject({
      installed: status.supported,
      enabled: status.supported,
    });
  });
});

describe('OpenCode IPC Remote Control bridge-teardown sign-in guard (CAN-9909)', () => {
  const registered = new Map<
    string,
    (...args: unknown[]) => Promise<unknown>
  >();
  let remoteBridgeActive = true;
  let anotherOwnerSignIn = false;
  let releaseDaemonDisconnect: (() => void) | undefined;
  let bridgeDestroyed = false;
  let ipcModule: typeof OpenCodeIpcModule;
  let guardModule: typeof OpenCodeGuardModule;
  let revokeCalled = false;
  const MOCKED = [
    'electron',
    '../../ipc/register',
    '../../lib/web-contents-send',
    '../../opencode/runtime-availability',
    '../../models/model-registry',
    '../../remote-projection/agent-catalog-compatibility',
    '../../remote-control/host/bridge-window',
    '../../opencode/daemon-opencode-route',
    '../../opencode/connection',
  ] as const;

  beforeAll(async () => {
    jest.doMock('electron', () => ({
      BrowserWindow: {
        fromWebContents: (wc: { isDestroyed(): boolean }): object | null =>
          wc.isDestroyed() ? null : {},
      },
    }));
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (...args: unknown[]) => Promise<unknown>,
      ): void => {
        registered.set(channel, handler);
      },
    }));
    jest.doMock('../../lib/web-contents-send', () => ({
      sendToWebContents: (): void => undefined,
    }));
    jest.doMock('../../opencode/runtime-availability', () => ({
      peekOpenCodeRuntimeAvailability: (): boolean => false,
    }));
    jest.doMock('../../models/model-registry', () => ({
      broadcastModelRegistryUpdated: (): void => undefined,
    }));
    jest.doMock('../../remote-projection/agent-catalog-compatibility', () => ({
      notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../remote-control/host/bridge-window', () => ({
      resolveRemoteBridgeSender: (): object | null =>
        remoteBridgeActive ? { id: 'bridge' } : null,
    }));
    jest.doMock('../../opencode/daemon-opencode-route', () => ({
      instructOpenCodeOnDaemon: (): Promise<unknown> =>
        Promise.resolve({ cancelled: true }),
    }));
    jest.doMock('../../opencode/connection', () => ({
      disconnectOpenCode: async (options: {
        beforeRevoke?: () => void;
      }): Promise<void> => {
        options.beforeRevoke?.();
        await new Promise<void>((resolve) => {
          releaseDaemonDisconnect = resolve;
        });
        options.beforeRevoke?.();
        revokeCalled = true;
      },
      abortOpenCodeSetup: (): void => undefined,
      revokeOpenCodeRuntimes: (): Promise<void> => Promise.resolve(),
    }));
    await jest.isolateModulesAsync(async () => {
      guardModule = await import('../../ipc/sign-in-owner-guard');
      ipcModule = await import('../../ipc/opencode-connection');
    });
    guardModule.setOpenCodeSignInOwnerCheck(() => anotherOwnerSignIn);
    ipcModule.registerOpenCodeConnectionHandlers();
  });

  afterAll(() => {
    for (const name of MOCKED) forgetDoMock(name);
  });

  beforeEach(() => {
    remoteBridgeActive = true;
    anotherOwnerSignIn = false;
    releaseDaemonDisconnect = undefined;
    bridgeDestroyed = false;
    revokeCalled = false;
  });

  it('captures remote ownership at admission and keeps the sign-in hold active if the bridge closes mid-disconnect', async () => {
    const handler = registered.get('opencode-connection:disconnect');
    expect(handler).toBeDefined();
    const mainFrame = {};
    const bridgeSender = {
      id: 42,
      mainFrame,
      isDestroyed: (): boolean => bridgeDestroyed,
      once: (): void => undefined,
      off: (): void => undefined,
    } as unknown as Electron.WebContents;
    const desktopSender = {
      id: 7,
      isDestroyed: (): boolean => false,
    } as unknown as Electron.WebContents;
    const pending = handler?.({
      sender: bridgeSender,
      senderFrame: mainFrame,
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(guardModule.openCodeSetupHeldByAnother(desktopSender)).toBe(true);

    // Bridge closes while disconnect is awaiting the daemon: remote classification
    // disappears and the sender is marked destroyed, yet the hold stays active
    // and the final guard still blocks revocation if another sign-in is active.
    remoteBridgeActive = false;
    bridgeDestroyed = true;
    expect(guardModule.openCodeSetupHeldByAnother(desktopSender)).toBe(true);

    anotherOwnerSignIn = true;
    releaseDaemonDisconnect?.();
    await expect(pending).rejects.toThrow(
      guardModule.SIGN_IN_ALREADY_RUNNING_MESSAGE,
    );
    expect(revokeCalled).toBe(false);
    expect(guardModule.openCodeSetupHeldByAnother(desktopSender)).toBe(false);
  });
});

describe('Antigravity runtime on the daemon (CAN-9909)', () => {
  it('leaves no managed Antigravity writer in desktop main, including sign-in repair', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dir = path.resolve(__dirname, '../../antigravity');
    expect(existsSync(path.resolve(dir, 'runtime-installer.ts'))).toBe(false);
    const adapter = readFileSync(
      path.resolve(dir, '../ipc/antigravity-runtime.ts'),
      'utf8',
    );
    for (const channel of [
      'antigravityRuntimeStatus',
      'antigravityRuntimeInstall',
      'antigravityRuntimeCancel',
      'antigravityRuntimeProgress',
    ])
      expect(adapter).toContain('IPC_CHANNELS.' + channel);
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    expect([
      IPC_CHANNELS.antigravityRuntimeStatus,
      IPC_CHANNELS.antigravityRuntimeInstall,
      IPC_CHANNELS.antigravityRuntimeCancel,
      IPC_CHANNELS.antigravityRuntimeProgress,
    ]).toEqual([
      'antigravity-runtime:status',
      'antigravity-runtime:install',
      'antigravity-runtime:cancel',
      'antigravity-runtime:progress',
    ]);
    for (const file of [
      'connection.ts',
      'sign-in.ts',
      '../ipc/antigravity-runtime.ts',
    ]) {
      expect(readFileSync(path.resolve(dir, file), 'utf8')).not.toMatch(
        /ManagedRuntimeInstaller|runtime-installer|managed-runtime\/installer|\.install\(/,
      );
    }
  });

  it.each(['darwin', 'linux', 'win32'])(
    'uses only the proven peer on %s and binds cancellation to the initiating window',
    async (os) => {
      const result = {
        supported: true,
        managed: false,
        version: (
          await import('@canopy/desktop-shared/node/antigravity/runtime-metadata')
        ).ANTIGRAVITY_RUNTIME_VERSION,
        phase: 'idle',
      };
      const query = jest.fn().mockResolvedValue(result);
      const pending = Promise.withResolvers<typeof result>();
      const instruction = jest.fn<
        Promise<unknown>,
        [string, { operationId: string }]
      >((name) =>
        name.endsWith('.cancel')
          ? Promise.resolve({ cancelled: true })
          : pending.promise,
      );
      const close = jest.fn();
      const openStream = jest
        .fn()
        .mockResolvedValue({ close, onFrame: (): (() => void) => jest.fn() });
      const get = jest.fn().mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          query,
          instruction,
          openStream,
        },
      });
      let latched = false;
      const allowDownload = jest.fn().mockReturnValue(true);
      const resolveCli = jest.fn().mockRejectedValue(new Error('absent'));
      const verifyWindows = jest.fn().mockResolvedValue(undefined);
      const verifyBytes = jest.fn().mockResolvedValue(undefined);
      const modules = {
        '../../local-only/policy': (): object => ({
          allowsAutomaticCall: allowDownload,
        }),
        '@canopy/execution-engine/pipelines/config-paths': (): object => ({
          getAntigravityRuntimeRootDir: (): string => '/d/antigravity-runtime',
        }),
        '@canopy/desktop-shared/node/antigravity/runtime-integrity':
          (): object => ({ verifyAntigravityExecutable: verifyWindows }),
        '@canopy/desktop-shared/node/managed-runtime/verification':
          (): object => ({ verifyManagedExecutable: verifyBytes }),
        '../electron-daemon-access': (): object => ({
          getElectronDaemonConnections: (): object => ({ get }),
          getElectronDaemonFilesContext: (): Promise<object> =>
            Promise.resolve({
              canonicalDataRoot: '/d',
              authorityId: 'authority',
            }),
        }),
        '../electron-daemon-health': (): object => ({
          getElectronDaemonHealth: (): object => ({
            isLatched: (): boolean => latched,
            setConsumerEnabled: jest.fn(),
          }),
        }),
        '../../lib/paths': (): object => ({
          getDataDir: (): string => '/d',
          isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
        }),
        '../../lib/preferences-store': emptyModule,
        '@canopy/core-platform': (): object => ({
          ...jest.requireActual<object>('@canopy/core-platform'),
          hostPlatformOperatingSystem: (): string => os,
          hostPlatformArchitecture: (): string => 'x64',
        }),
        '@canopy/desktop-shared/node/antigravity/runtime-resolution':
          (): object => ({
            resolveAntigravityExecutable: resolveCli,
          }),
      };
      for (const [name, factory] of Object.entries(modules))
        jest.doMock(name, factory);
      try {
        await jest.isolateModulesAsync(async () => {
          const api = await import('../../antigravity/connection');
          expect(await api.antigravityRuntimeStatus()).toEqual({
            ...result,
            installed: false,
          });
          const abortSignal: unknown = expect.any(AbortSignal);
          expect(query).toHaveBeenCalledWith(
            'worker.agent.provider.antigravityRuntime.status',
            {},
            expect.objectContaining({ signal: abortSignal }),
          );
          const owner = {};
          const installing = api.installAntigravityRuntime(
            'op',
            owner,
            jest.fn(),
          );
          await settle();
          const wire = instruction.mock.calls[0]?.[1];
          expect(wire?.operationId).toMatch(/^[a-f0-9-]{36}$/);
          expect(get).toHaveBeenCalledWith(
            expect.objectContaining({
              grants: ['worker.agent.antigravityRuntime'],
            }),
            expect.any(AbortSignal),
          );
          expect(instruction).toHaveBeenCalledWith(
            'worker.agent.provider.antigravityRuntime.install',
            wire,
          );
          expect(openStream).toHaveBeenCalledWith(
            'worker.agent.provider.antigravityRuntime.progress',
            wire,
            expect.objectContaining({ signal: abortSignal }),
          );
          await api.cancelAntigravityRuntimeInstall('op', {});
          expect(instruction).toHaveBeenCalledTimes(1);
          const released = api.releaseAntigravityRuntimeInstall('op', owner);
          await settle();
          expect(instruction).toHaveBeenCalledWith(
            'worker.agent.provider.antigravityRuntime.cancel',
            wire,
          );
          pending.resolve(result);
          await released;
          await installing;
          expect(close).toHaveBeenCalledTimes(1);
          const abort = new AbortController();
          const repairing = api.prepareAntigravitySignInRuntime(
            'login',
            abort.signal,
            jest.fn(),
          );
          await expect(repairing).rejects.toThrow(
            "Couldn't install Antigravity CLI",
          );
          expect(instruction).toHaveBeenCalledTimes(3);
          if (os === 'darwin') {
            const controller = new AbortController();
            get.mockReturnValueOnce(new Promise<never>(() => {}));
            const login = api
              .prepareAntigravitySignInRuntime(
                'pending',
                controller.signal,
                jest.fn(),
              )
              .then(
                () => 'unexpected',
                () => 'aborted',
              );
            await settle();
            controller.abort();
            expect(await Promise.race([login, settle()])).toBe('aborted');
          }
          if (os === 'linux') {
            const opening = Promise.withResolvers<object>();
            openStream.mockReturnValueOnce(opening.promise);
            const pendingSetup = api.installAntigravityRuntime(
              'opening',
              owner,
              jest.fn(),
            );
            await settle();
            await api.releaseAntigravityRuntimeInstall('opening', owner);
            expect(await Promise.race([pendingSetup, settle()])).toMatchObject({
              phase: 'idle',
            });
            opening.resolve({ close, onFrame: (): (() => void) => jest.fn() });
            await settle();
            expect(close).toHaveBeenCalledTimes(3);
            expect(instruction).toHaveBeenCalledTimes(3);
          }
          if (os === 'win32') {
            resolveCli.mockResolvedValueOnce('agy.exe');
            verifyWindows.mockRejectedValueOnce(new Error('/private/data'));
            const invalid = await api.antigravityRuntimeStatus();
            expect(invalid).toMatchObject({
              installed: false,
              phase: 'failed',
            });
            expect(invalid.error).toMatch(/verify/);
            expect(invalid.error).not.toContain('/private/data');
          }
          if (os === 'linux') {
            allowDownload.mockReturnValue(false);
            const refused = await api.installAntigravityRuntime(
              'blocked',
              owner,
              jest.fn(),
            );
            expect(refused.phase).toBe('failed');
            expect(refused.error).toMatch(/download/);
            expect(allowDownload).toHaveBeenCalledWith('runtime.npm-download');
            query.mockResolvedValueOnce({
              ...result,
              managed: true,
              phase: 'installed',
            });
            await expect(
              api.installAntigravityRuntime('reuse', owner, jest.fn()),
            ).resolves.toMatchObject({ managed: true, installed: true });
            expect(instruction).toHaveBeenCalledTimes(3);
            allowDownload.mockReturnValue(true);
          }
          if (os === 'darwin') {
            instruction.mockResolvedValueOnce({
              ...result,
              managed: true,
              phase: 'installed',
            });
            await expect(
              api.installAntigravityRuntime('verified', owner, () => {
                throw new Error('Window closed');
              }),
            ).resolves.toMatchObject({
              managed: true,
              installed: true,
              phase: 'installed',
            });
          }
          latched = true;
          resolveCli.mockResolvedValueOnce('agy');
          const installingCli = jest.fn();
          await api.prepareAntigravitySignInRuntime(
            'existing',
            abort.signal,
            installingCli,
          );
          expect(verifyBytes).toHaveBeenCalledTimes(1);
          expect(installingCli).not.toHaveBeenCalled();
          verifyBytes.mockRejectedValueOnce(new Error('wrong bytes'));
          resolveCli.mockResolvedValueOnce('agy');
          await expect(
            api.prepareAntigravitySignInRuntime(
              'invalid',
              abort.signal,
              installingCli,
            ),
          ).rejects.toThrow(/background service/);
          latched = false;
          get.mockRejectedValue(new Error('/private/data'));
          await expect(
            api.installAntigravityRuntime('offline', owner, jest.fn()),
          ).rejects.toThrow(/background service/);
          expect(instruction).toHaveBeenCalledTimes(os === 'darwin' ? 4 : 3);
        });
      } finally {
        for (const name of Object.keys(modules)) forgetDoMock(name);
      }
    },
  );
});
it('confines Antigravity runtime actions to the window adapter', async () => {
  const { isAdminMethod } = await import('../renderer-relay/surface-allowlist');
  for (const key of ['install', 'status', 'progress', 'cancel']) {
    expect(
      isAdminMethod('worker.agent.provider.antigravityRuntime.' + key),
    ).toBe(true);
  }
});

import type * as EntryAdapterModule from '../core-catalog-adapter';
import type * as EntryClientModule from '@canopy/core-client';
import type * as EntryIpcCallerModule from '../desktop-ipc-caller';
import type * as EntryIdentityModule from '../desktop-runtime-identity';
import type * as EntryOsModule from 'node:os';
import type * as EntryCryptoModule from 'node:crypto';
import type * as EntryOperationsModule from '@canopy/core-runtime/node/operations';
import type * as EntryLedgerModule from '@canopy/core-runtime/node/operations/ledger';
import type * as EntryDaemonStoreModule from '../../../../../core-daemon/src/catalog-collections';
import type * as EntryDaemonModule from '../../../../../core-daemon/src/catalog-collection-entries';

/**
 * CAN-9911 S-E1: main's catalog adapter sends core.catalog.entry.delete
 * (both modes) and get read:'management' to core-daemon (here on Windows),
 * whose real module, Collection store and ledger answer behind the session
 * double. Main keeps its resource context checks before the send and its
 * subscribers after a delete; read:'entry', a Remote Control caller and a
 * daemon without the ops run in process; a call already sent never does.
 */
describe('CAN-9911 S-E1 core.catalog.entry delete and management read on core-daemon', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const entryId = `collection:${ID}`;
  const fs = jest.requireActual<typeof MemoryReadsFsModule>('node:fs');
  const nodePath =
    jest.requireActual<typeof MemoryReadsPathModule>('node:path');
  const join = (...parts: string[]): string => nodePath.join(...parts);
  const mockNotify = jest.fn();
  const mockUninstall = jest.fn();
  const mockWarn = jest.fn();
  let mockContextOn = false;
  let mockSnapshot = 's';
  let mockMoveContextOnSession = false;
  // Holds the entry route's session, or a lost delete reply, until released.
  type Hold = { reached: () => void; released: Promise<void> };
  let mockSessionHold: Hold | null = null;
  let mockReplyHold: Hold | null = null;
  // Holds the next delete on the wire, before the daemon runs it (or declines
  // it) or after its answer.
  let mockSendHold: (Hold & { decline?: boolean; after?: boolean }) | null =
    null;
  const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const mockContextRefusal = jest.fn<Promise<void>, []>();
  const mocked = [
    'electron',
    '../electron-daemon-access',
    '../electron-daemon-health',
    '../../lib/paths',
    '../../lib/resource-context',
    '../../lib/resource-install-context',
    '../../canopy-cloud/shared-item-subscriptions',
    '../../services/desktop-inventory-sync-signals',
    '../../lib/main-process-logging',
    '@canopy/core-platform',
  ];
  let root: string;
  let adapter: ReturnType<typeof EntryAdapterModule.createCoreCatalogAdapter>;
  let CanopyClientError: typeof EntryClientModule.CanopyClientError;
  let remoteBridgeCaller: typeof EntryIpcCallerModule.remoteBridgeCaller;
  const sent: string[] = [];
  const grants: unknown[] = [];
  let offered: (op: string) => boolean = () => true;
  let connect: (caller: unknown) => unknown;
  let loseReply = false;
  // A keyed delete whose deadline passes after the daemon ran it, live.
  let mockDeadline = false;
  // The daemon's own catalog (upserts resolve members against it); off: declines.
  let mockCatalog = false;
  const controller = { current: new AbortController() };
  const window = {
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: jest.requireActual<typeof EntryIdentityModule>(
        '../desktop-runtime-identity',
      ).LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.catalog.read', 'core.catalog.write'],
    },
    signal: new AbortController().signal,
  } as unknown as MemoryReadsRuntimeModule.CanopyHandlerContext;
  const config = (revision: string, extra: object = {}): string =>
    JSON.stringify({
      version: 2,
      collection: {
        revision,
        id: ID,
        name: 'Team kit',
        description: '',
        skills: [],
        plugins: [],
        mcpServers: [],
        updatedAt: '2026-12-13T10:00:00.000Z',
        ...extra,
      },
    });
  const file = (): string => join(root, 'collections', `collection-${ID}.json`);

  beforeAll(async () => {
    root = fs.mkdtempSync(
      join(
        jest.requireActual<typeof EntryOsModule>('node:os').tmpdir(),
        'se1-',
      ),
    );
    fs.mkdirSync(join(root, 'collections'));
    jest.resetModules();
    // Every registry's copy, also the host's lazy store import.
    jest.doMock('../electron-daemon-access', () => ({
      ...jest.requireActual<object>('../electron-daemon-access'),
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
      getElectronDaemonConnections: (): object => ({
        get: (caller: {
          grants: unknown;
          clientInstanceId: string;
        }): Promise<{ client: unknown }> => {
          grants.push(caller.grants);
          // The context moves while the entry route waits for its session,
          // after main's checks passed.
          if (
            mockMoveContextOnSession &&
            caller.clientInstanceId === 'electron-main:collection-entries'
          )
            mockSnapshot = 's2';
          const ready = { client: connect(caller) };
          const hold =
            caller.clientInstanceId === 'electron-main:collection-entries'
              ? mockSessionHold
              : null;
          hold?.reached();
          return (hold?.released ?? Promise.resolve()).then(() => ready);
        },
      }),
    }));
    jest.doMock('electron', () => ({
      app: { getPath: (): string => root, isPackaged: false },
      BrowserWindow: { getAllWindows: (): readonly [] => [] },
    }));
    jest.doMock('../../lib/paths', () => ({
      ...jest.requireActual<object>('../../lib/paths'),
      getDataDir: (): string => '/data',
      isSameDataRoot: (a: string, b: string): Promise<boolean> =>
        Promise.resolve(a === b),
    }));
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<object>('@canopy/core-platform'),
      hostPlatformOperatingSystem: (): string => 'win32',
    }));
    // Every health signal is a no-op; the daemon is never latched.
    jest.doMock('../electron-daemon-health', () => {
      const health = new Proxy(
        {},
        {
          get: (_target, key): (() => unknown) =>
            key === 'isLatched' ? (): boolean => false : (): void => undefined,
        },
      );
      return { getElectronDaemonHealth: (): object => health };
    });
    jest.doMock('../../lib/resource-context', () => ({
      resourceContextEnabled: (): boolean => mockContextOn,
      resourceContextSnapshot: (): Promise<string> =>
        Promise.resolve(mockSnapshot),
      assertResourceContextSnapshot: (snapshot: string): Promise<void> =>
        snapshot === mockSnapshot
          ? Promise.resolve()
          : Promise.reject(new Error('The workspace context changed.')),
      resourceAccountSnapshot: (): Promise<number> => Promise.resolve(1),
      assertResourceAccountSnapshot: (): Promise<void> => Promise.resolve(),
      assertResourceContextForContext: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../lib/resource-install-context', () => ({
      assertInstalledResourceContext: (): Promise<void> => Promise.resolve(),
      assertLocalCollectionManagementContext: (): Promise<void> =>
        mockContextRefusal(),
      classifyInstalledResourceBinding: (): Promise<string> =>
        Promise.resolve('installed'),
      classifyInstalledResourceOrigin: (): Promise<string> =>
        Promise.resolve('local'),
      recordResourceInstall: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../canopy-cloud/shared-item-subscriptions', () => ({
      recordSharedItemInstall: jest.fn(),
      recordSharedItemUninstall: (...args: unknown[]): void => {
        mockUninstall(...args);
      },
    }));
    jest.doMock('../../lib/main-process-logging', () => ({
      ...jest.requireActual<object>('../../lib/main-process-logging'),
      logMainProcessWarn: (...args: unknown[]): void => {
        mockWarn(...args);
      },
    }));
    jest.doMock('../../services/desktop-inventory-sync-signals', () => ({
      notifyDesktopInventoryChanged: (...args: unknown[]): void => {
        mockNotify(...args);
      },
    }));
    let daemonStore!: typeof EntryDaemonStoreModule;
    let daemonEntries!: typeof EntryDaemonModule;
    let runtime!: typeof MemoryReadsRuntimeModule;
    let operations!: typeof EntryOperationsModule;
    let ledger!: typeof EntryLedgerModule;
    let adapterModule!: typeof EntryAdapterModule;
    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ remoteBridgeCaller } = await import('../desktop-ipc-caller'));
      runtime = await import('@canopy/core-runtime');
      operations = await import('@canopy/core-runtime/node/operations');
      ledger = await import('@canopy/core-runtime/node/operations/ledger');
      daemonStore =
        await import('../../../../../core-daemon/src/catalog-collections');
      daemonEntries =
        await import('../../../../../core-daemon/src/catalog-collection-entries');
      adapterModule = await import('../core-catalog-adapter');
    });
    // One ledger, the daemon's, which main's catalog runs also use.
    const shared = new operations.OperationService({
      openLedger: (): EntryLedgerModule.OperationLedger =>
        ledger.OperationLedger.open(join(root, 'operations.sqlite')),
    });
    const store = daemonStore.createDaemonCollectionStore({
      dataRoot: root,
      platform: { flushDirectory: () => Promise.resolve(undefined) },
    });
    const modules = [
      daemonStore.createDaemonCatalogCollections({ dataRoot: root, store }),
      daemonEntries.createDaemonCatalogCollectionEntries({
        store,
        operations: shared,
        pluginReads: {
          handlers: {
            queries: {
              'core.catalog.plugin.catalog.list': (): Promise<object> =>
                mockCatalog
                  ? Promise.resolve({ skills: [], plugins: [], mcpServers: [] })
                  : Promise.reject(new Error('No catalog.')),
            },
          },
        } as never,
      }),
    ];
    const merge = (parts: object[]): object =>
      parts.reduce<object>((all, part) => ({ ...all, ...part }), {});
    const daemon = runtime.createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: merge(modules.map((m) => m.definitions.queries)),
        instructions: merge(modules.map((m) => m.definitions.instructions)),
        streams: {},
      },
      handlers: {
        queries: merge(modules.map((m) => m.handlers.queries)),
        instructions: merge(modules.map((m) => m.handlers.instructions)),
        streams: {},
      },
    } as never) as unknown as {
      query: (op: string, p: unknown, o: unknown) => Promise<unknown>;
      instruction: (op: string, p: unknown, o: unknown) => Promise<unknown>;
    };
    const wire =
      (kind: 'query' | 'instruction', caller: unknown) =>
      async (op: string, params: unknown): Promise<unknown> => {
        sent.push(op);
        try {
          const metadata = (params as { _meta?: object })._meta;
          const pause =
            op === 'core.catalog.entry.delete' ? mockSendHold : null;
          if (pause) mockSendHold = null;
          const wait = async (): Promise<void> => {
            pause?.reached();
            await pause?.released;
          };
          if (pause && !pause.after) await wait();
          if (pause?.decline)
            throw new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'The daemon does not serve this operation.',
              retry: { kind: 'never' },
            });
          // The daemon derives every connection's principal itself.
          const result = await daemon[kind](op, params, {
            caller: { ...(caller as object), principalId: 'local-user' },
            metadata,
          });
          if (pause?.after) await wait();
          if (mockDeadline && op === 'core.catalog.entry.delete')
            throw new CanopyClientError({
              kind: 'deadline_exceeded',
              message: 'The request deadline passed.',
              retry: { kind: 'same_idempotency_key' },
            });
          if (loseReply && op === 'core.catalog.entry.delete') {
            const hold = mockReplyHold;
            hold?.reached();
            await hold?.released;
            controller.current.abort();
            throw new Error('socket closed');
          }
          return result;
        } catch (error) {
          throw error instanceof runtime.CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      };
    connect = (caller: unknown): unknown => ({
      get signal(): AbortSignal {
        return controller.current.signal;
      },
      manifest: { has: (_kind: string, op: string): boolean => offered(op) },
      query: wire('query', caller),
      instruction: wire('instruction', caller),
    });
    adapter = adapterModule.createCoreCatalogAdapter({
      operations: shared,
      dispatchWorkspacePluginsUpdate: jest.fn(),
    });
  });

  afterAll(() => {
    for (const name of mocked) forgetDoMock(name);
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    sent.length = 0;
    grants.length = 0;
    mockNotify.mockReset();
    mockUninstall.mockReset();
    mockWarn.mockReset();
    mockContextRefusal.mockReset().mockResolvedValue(undefined);
    mockContextOn = false;
    mockSnapshot = 's';
    mockMoveContextOnSession = false;
    mockSessionHold = null;
    mockReplyHold = null;
    mockSendHold = null;
    mockDeadline = false;
    mockCatalog = false;
    offered = (): boolean => true;
    loseReply = false;
    controller.current = new AbortController();
  });

  const get = async (
    read: 'management' | 'entry',
    context = window,
  ): Promise<unknown> => {
    const handler = adapter.queries?.['core.catalog.entry.get'];
    if (!handler) throw new Error('core.catalog.entry.get is not composed');
    return handler({ kind: 'collection', read, entryId } as never, context);
  };
  const remove = async (
    expected: object,
    key: string,
    context = window,
  ): Promise<unknown> => {
    const handler = adapter.instructions?.['core.catalog.entry.delete'];
    if (!handler) throw new Error('core.catalog.entry.delete is not composed');
    return handler(
      {
        kind: 'collection',
        entryId,
        ...expected,
        _meta: { idempotencyKey: `se1-key-${key}-0000000000000000` },
      } as never,
      context,
    );
  };

  it('sends the management read and the delete from main to the daemon, then drops the deleted install', async () => {
    fs.writeFileSync(
      file(),
      config('rev-1', {
        sharedSource: {
          remoteId: 'share-1',
          fetchedAt: '2026-12-13T10:00:00.000Z',
        },
      }),
    );
    await expect(get('management')).resolves.toEqual({
      read: 'management',
      entryId,
      revision: 'rev-1',
    });
    expect(sent).toEqual(['core.catalog.entry.get']);
    expect(grants[0]).toContain('core.catalog.collection.store');
    sent.length = 0;
    await expect(remove({ expectedRevision: 'rev-1' }, 'k-1')).resolves.toEqual(
      { kind: 'collection', entryId, deleted: true },
    );
    expect(sent).toContain('core.catalog.entry.delete');
    expect(sent).not.toContain('core.catalog.collection.delete');
    expect(fs.existsSync(file())).toBe(false);
    expect(mockNotify).toHaveBeenCalledWith(['collections']);
    expect(mockUninstall).toHaveBeenCalledWith({
      kind: 'collection',
      remoteId: 'share-1',
      sourceKind: 'shared',
      localId: ID,
    });
    // read:'entry' stays in process; only its store read reaches the daemon.
    sent.length = 0;
    await expect(get('entry')).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.catalog.entryNotFound' },
    });
    expect(sent).toContain('core.catalog.entry.get');
  });

  it('deletes a share-installed config with unreadable bytes by its hash on the daemon, and logs the unrecorded uninstall', async () => {
    const bytes = config('', {
      sharedSource: {
        remoteId: 'share-2',
        fetchedAt: '2026-12-13T10:00:00.000Z',
      },
    });
    fs.writeFileSync(file(), bytes);
    const hash = jest
      .requireActual<typeof EntryCryptoModule>('node:crypto')
      .createHash('sha256')
      .update(bytes)
      .digest('hex');
    await expect(get('management')).resolves.toEqual({
      read: 'management',
      entryId,
      storedBytesHash: hash,
    });
    await expect(
      remove({ expectedStoredBytesHash: hash }, 'k-corrupt'),
    ).resolves.toEqual({ kind: 'collection', entryId, deleted: true });
    expect(sent).toContain('core.catalog.entry.delete');
    expect(fs.existsSync(file())).toBe(false);
    expect(mockNotify).toHaveBeenCalledWith(['collections']);
    // Residual (S-E1): the install source in unreadable bytes is not recorded.
    expect(mockUninstall).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledWith(
      'Collection deleted by its stored bytes hash',
      { code: 'shared_uninstall_unrecorded' },
    );
  });

  it('creates one Collection for a same-key upsert retried across the daemon and main, either way', async () => {
    mockCatalog = true;
    const handler = adapter.instructions?.['core.catalog.entry.upsert'];
    if (!handler) throw new Error('core.catalog.entry.upsert is not composed');
    const create = async (key: string): Promise<unknown> =>
      await handler(
        {
          kind: 'collection',
          entryId: null,
          expectedRevision: null,
          name: 'Retried kit',
          description: '',
          members: { skills: [], plugins: [], mcpServers: [] },
          sharedRevision: null,
          _meta: { idempotencyKey: `se2-key-${key}-0000000000000000` },
        } as never,
        window,
      );
    const stored = (): string[] =>
      fs
        .readdirSync(join(root, 'collections'))
        .filter((name) => name.startsWith('collection-'));
    const daemonOnly = (op: string): boolean => op !== '';
    const mainOnly = (op: string): boolean =>
      op !== 'core.catalog.entry.upsert';
    for (const [first, then, key] of [
      [daemonOnly, mainOnly, 'k-daemon-then-main'],
      [mainOnly, daemonOnly, 'k-main-then-daemon'],
    ] as const) {
      const before = stored().length;
      offered = first;
      const created = await create(key);
      offered = then;
      await expect(create(key)).resolves.toEqual(created);
      expect(stored()).toHaveLength(before + 1);
    }
    expect(
      sent.filter((op) => op === 'core.catalog.entry.upsert'),
    ).toHaveLength(2);
  });

  // CAN-9911 S-E2 cutover: main sends with no check of its own, so these
  // tests compose the daemon with its resource context guard (its own synced
  // workspace context, custody and the install receipts) over this store.
  const ORG_A = '6f1c2a3e-1111-4a2b-8c3d-000000000001';
  const ORG_P = '6f1c2a3e-3333-4a2b-8c3d-000000000003';
  const receipts = (): string => join(root, 'resource-install-receipts.json');
  const guardedDaemon = async (
    onCustodyRead: () => Promise<unknown> = () => Promise.resolve(),
  ): Promise<{ restore: () => void; sync: () => Promise<unknown> }> => {
    const [rt, ops, led, wc, stores, entries] = await Promise.all([
      import('@canopy/core-runtime'),
      import('@canopy/core-runtime/node/operations'),
      import('@canopy/core-runtime/node/operations/ledger'),
      import('@canopy/core-runtime/node/workspace/daemon-workspace-context'),
      import('../../../../../core-daemon/src/catalog-collections'),
      import('../../../../../core-daemon/src/catalog-collection-entries'),
    ]);
    const operations = new ops.OperationService({
      openLedger: (): EntryLedgerModule.OperationLedger =>
        led.OperationLedger.open(join(root, 'operations-guarded.sqlite')),
    });
    const store = stores.createDaemonCollectionStore({
      dataRoot: root,
      platform: { flushDirectory: () => Promise.resolve(undefined) },
    });
    const workspaceContext = wc.createCoreWorkspaceContextModule({
      dataRoot: root,
    });
    const record = {
      accountId: 'acct-1',
      personalOrganizationId: ORG_P,
      entry: {
        capabilities: ['resource-context-v1'],
        organizations: [{ id: ORG_A, name: 'A' }],
      },
    };
    const cloudAccount = {
      custody: {
        read: async (): Promise<object> => {
          await onCustodyRead();
          return { kind: 'ok', document: { record } };
        },
      },
      refresher: {
        refresh: (): Promise<object> => Promise.resolve({ outcome: 'applied' }),
      },
    } as never;
    const modules = [
      stores.createDaemonCatalogCollections({ dataRoot: root, store }),
      entries.createDaemonCatalogCollectionEntries({
        store,
        operations,
        workspaceContext,
        cloudAccount,
        dataRoot: root,
      }),
    ];
    const merge = (parts: object[]): object =>
      parts.reduce<object>((all, part) => ({ ...all, ...part }), {});
    const daemon = rt.createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: merge(modules.map((m) => m.definitions.queries)),
        instructions: merge(modules.map((m) => m.definitions.instructions)),
        streams: {},
      },
      handlers: {
        queries: merge(modules.map((m) => m.handlers.queries)),
        instructions: merge(modules.map((m) => m.handlers.instructions)),
        streams: {},
      },
    } as never) as unknown as Record<
      'query' | 'instruction',
      (op: string, p: unknown, o: unknown) => Promise<unknown>
    >;
    const context = wc.workspaceContextStoreOf(workspaceContext);
    if (!context) throw new Error('The context module has no store.');
    const sync = (): Promise<unknown> =>
      context.syncAccount({
        accountId: 'acct-1',
        personalOrganizationId: ORG_P,
        organizations: [{ id: ORG_A, name: 'A', role: 'MEMBER' as const }],
        organizationProjectsAvailable: true,
      });
    await sync();
    const call =
      (kind: 'query' | 'instruction', caller: unknown) =>
      async (op: string, params: unknown): Promise<unknown> => {
        sent.push(op);
        try {
          return await daemon[kind](op, params, {
            caller: { ...(caller as object), principalId: 'local-user' },
            metadata: (params as { _meta?: object })._meta,
          });
        } catch (error) {
          throw error instanceof rt.CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      };
    const previous = connect;
    connect = (caller: unknown): unknown => ({
      get signal(): AbortSignal {
        return controller.current.signal;
      },
      manifest: { has: (): boolean => true },
      query: call('query', caller),
      instruction: call('instruction', caller),
    });
    return {
      sync,
      restore: (): void => {
        connect = previous;
        operations.close();
        fs.rmSync(receipts(), { force: true });
      },
    };
  };

  it('sends with no check of its own; the daemon refuses the stored bytes modes and an organization install in Personal, deleting nothing', async () => {
    const guarded = await guardedDaemon();
    try {
      fs.writeFileSync(file(), config(''));
      // Main's own checks would refuse; since the cutover it never asks them.
      mockContextOn = true;
      mockContextRefusal.mockRejectedValue(new Error('another workspace'));
      await expect(
        remove({ expectedStoredBytesHash: '0'.repeat(64) }, 'k-hash'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.entryUnreadable',
        },
      });
      expect(sent).toContain('core.catalog.entry.delete');
      // The daemon withholds the stored bytes hash under enforcement.
      await expect(get('management')).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.entryUnreadable',
        },
      });
      fs.writeFileSync(file(), config('rev-1'));
      fs.writeFileSync(
        receipts(),
        JSON.stringify({
          version: 1,
          byAccount: {
            'acct-1': [
              {
                family: 'collections',
                remoteId: 'remote-1',
                shareScope: 'organization',
                ownerContext: { kind: 'organization', organizationId: ORG_A },
                hash: 'h1',
                authorizedAt: '2026-12-13T10:00:00.000Z',
                localResourceIds: [ID],
              },
            ],
          },
        }),
      );
      // The daemon's policy refuses it in Personal; main reads it as its own.
      await expect(
        remove({ expectedRevision: 'rev-1' }, 'k-ctx'),
      ).rejects.toMatchObject({
        payload: { code: 'core.catalog.entryUnreadable' },
      });
      expect(fs.existsSync(file())).toBe(true);
      expect(mockContextRefusal).not.toHaveBeenCalled();
    } finally {
      guarded.restore();
    }
  });

  it('never runs a sent delete again in process, and runs one in process only before the send', async () => {
    fs.writeFileSync(file(), config('rev-1'));
    loseReply = true;
    await expect(
      remove({ expectedRevision: 'rev-1' }, 'k-lost'),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(sent).toContain('core.catalog.entry.delete');
    expect(sent).not.toContain('core.catalog.collection.delete');
    expect(mockNotify).toHaveBeenCalledWith(['collections']);
    loseReply = false;
    controller.current = new AbortController();
    // The same key answers the daemon's stored outcome.
    await expect(
      remove({ expectedRevision: 'rev-1' }, 'k-lost'),
    ).resolves.toMatchObject({ deleted: true });
    // A daemon without the op, and a Remote Control caller: in process.
    for (const [context, key] of [
      [window, 'k-old'],
      [
        {
          ...window,
          caller: remoteBridgeCaller(
            { controllerDeviceId: 'phone', bridgeId: 1 },
            ['core.catalog.read', 'core.catalog.write'],
          ),
        },
        'k-rc',
      ],
    ] as const) {
      fs.writeFileSync(file(), config('rev-2'));
      offered = (op: string): boolean =>
        key === 'k-rc' || !op.startsWith('core.catalog.entry.');
      sent.length = 0;
      await expect(
        remove({ expectedRevision: 'rev-2' }, key, context as never),
      ).resolves.toMatchObject({ deleted: true });
      expect(sent).not.toContain('core.catalog.entry.delete');
      expect(sent).toContain('core.catalog.collection.delete');
    }
  });

  it('answers a same-key retry across a route change with the stored outcome', async () => {
    const offerEntries = (yes: boolean): void => {
      offered = (op: string): boolean =>
        yes || !op.startsWith('core.catalog.entry.');
    };
    for (const [first, key] of [
      [false, 'k-to-daemon'],
      [true, 'k-to-main'],
    ] as const) {
      fs.writeFileSync(file(), config('rev-3'));
      offerEntries(first);
      await expect(
        remove({ expectedRevision: 'rev-3' }, key),
      ).resolves.toMatchObject({ deleted: true });
      offerEntries(!first);
      sent.length = 0;
      await expect(remove({ expectedRevision: 'rev-3' }, key)).resolves.toEqual(
        { kind: 'collection', entryId, deleted: true },
      );
      expect(sent.includes('core.catalog.entry.delete')).toBe(!first);
    }
  });

  it('drops the shared install once when a retry replays a delete whose reply was lost', async () => {
    fs.writeFileSync(
      file(),
      config('rev-4', {
        sharedSource: {
          remoteId: 'share-4',
          fetchedAt: '2026-12-13T10:00:00.000Z',
        },
      }),
    );
    loseReply = true;
    await expect(
      remove({ expectedRevision: 'rev-4' }, 'k-lost-shared'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(fs.existsSync(file())).toBe(false);
    expect(mockUninstall).not.toHaveBeenCalled();
    loseReply = false;
    controller.current = new AbortController();
    for (let replay = 0; replay < 2; replay += 1)
      await expect(
        remove({ expectedRevision: 'rev-4' }, 'k-lost-shared'),
      ).resolves.toMatchObject({ deleted: true });
    expect(mockUninstall).toHaveBeenCalledTimes(1);
    expect(mockUninstall).toHaveBeenCalledWith({
      kind: 'collection',
      remoteId: 'share-4',
      sourceKind: 'shared',
      localId: ID,
    });
  });

  it('drops the shared install once when a same-key replay starts before the lost reply and acquires its session after', async () => {
    fs.writeFileSync(
      file(),
      config('rev-7', {
        sharedSource: {
          remoteId: 'share-7',
          fetchedAt: '2026-12-13T10:00:00.000Z',
        },
      }),
    );
    loseReply = true;
    const deleted = deferred();
    const lose = deferred();
    mockReplyHold = { reached: deleted.resolve, released: lose.promise };
    const first = remove({ expectedRevision: 'rev-7' }, 'k-overlap');
    await deleted.promise;
    expect(fs.existsSync(file())).toBe(false);
    mockReplyHold = null;
    // The replay passes main's checks with no stored source left and waits
    // for its session while the first call's reply is still in flight.
    const atSession = deferred();
    const acquire = deferred();
    mockSessionHold = { reached: atSession.resolve, released: acquire.promise };
    const replay = remove({ expectedRevision: 'rev-7' }, 'k-overlap');
    await atSession.promise;
    mockSessionHold = null;
    lose.resolve();
    await expect(first).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    loseReply = false;
    controller.current = new AbortController();
    acquire.resolve();
    await expect(replay).resolves.toMatchObject({ deleted: true });
    await expect(
      remove({ expectedRevision: 'rev-7' }, 'k-overlap'),
    ).resolves.toMatchObject({ deleted: true });
    expect(mockUninstall).toHaveBeenCalledTimes(1);
    expect(mockUninstall).toHaveBeenCalledWith({
      kind: 'collection',
      remoteId: 'share-7',
      sourceKind: 'shared',
      localId: ID,
    });
  });

  it('drops the shared install once when an in-process retry replays a delete whose reply was lost', async () => {
    fs.writeFileSync(
      file(),
      config('rev-6', {
        sharedSource: {
          remoteId: 'share-6',
          fetchedAt: '2026-12-13T10:00:00.000Z',
        },
      }),
    );
    loseReply = true;
    await expect(
      remove({ expectedRevision: 'rev-6' }, 'k-lost-main'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(fs.existsSync(file())).toBe(false);
    loseReply = false;
    controller.current = new AbortController();
    // The daemon no longer offers the op: main replays the stored outcome.
    offered = (op: string): boolean => !op.startsWith('core.catalog.entry.');
    for (let replay = 0; replay < 2; replay += 1)
      await expect(
        remove({ expectedRevision: 'rev-6' }, 'k-lost-main'),
      ).resolves.toEqual({ kind: 'collection', entryId, deleted: true });
    expect(mockUninstall).toHaveBeenCalledTimes(1);
    expect(mockUninstall).toHaveBeenCalledWith({
      kind: 'collection',
      remoteId: 'share-6',
      sourceKind: 'shared',
      localId: ID,
    });
  });

  const shared = (n: number): string =>
    config(`rev-${n}`, {
      sharedSource: {
        remoteId: `share-${n}`,
        fetchedAt: '2026-12-13T10:00:00.000Z',
      },
    });
  const uninstalledOnce = (n: number): void => {
    expect(mockUninstall).toHaveBeenCalledTimes(1);
    expect(mockUninstall).toHaveBeenCalledWith({
      kind: 'collection',
      remoteId: `share-${n}`,
      sourceKind: 'shared',
      localId: ID,
    });
  };
  const routes = [
    ['the daemon', 'd', (): boolean => true],
    [
      'main',
      'm',
      (op: string): boolean => !op.startsWith('core.catalog.entry.'),
    ],
  ] as const;

  it.each(routes)(
    'drops the shared install once when a same-key replay on %s confirms the delete before the lost reply fails',
    async (_route, route, replayOffered) => {
      fs.writeFileSync(file(), shared(8));
      loseReply = true;
      const deleted = deferred();
      const lose = deferred();
      mockReplyHold = { reached: deleted.resolve, released: lose.promise };
      const first = remove(
        { expectedRevision: 'rev-8' },
        `k-confirm-first-${route}`,
      );
      await deleted.promise;
      expect(fs.existsSync(file())).toBe(false);
      mockReplyHold = null;
      loseReply = false;
      offered = replayOffered;
      await expect(
        remove({ expectedRevision: 'rev-8' }, `k-confirm-first-${route}`),
      ).resolves.toEqual({ kind: 'collection', entryId, deleted: true });
      lose.resolve();
      await expect(first).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      controller.current = new AbortController();
      uninstalledOnce(8);
      await expect(
        remove({ expectedRevision: 'rev-8' }, `k-confirm-first-${route}`),
      ).resolves.toMatchObject({ deleted: true });
      uninstalledOnce(8);
    },
  );

  it.each(routes)(
    'drops the shared install once when a same-key replay on %s confirms a delete whose deadline passed on a live connection',
    async (_route, route, replayOffered) => {
      fs.writeFileSync(file(), shared(9));
      mockDeadline = true;
      await expect(
        remove({ expectedRevision: 'rev-9' }, `k-deadline-${route}`),
      ).rejects.toMatchObject({ payload: { kind: 'deadline_exceeded' } });
      expect(fs.existsSync(file())).toBe(false);
      expect(controller.current.signal.aborted).toBe(false);
      mockDeadline = false;
      offered = replayOffered;
      for (let replay = 0; replay < 2; replay += 1) {
        await expect(
          remove({ expectedRevision: 'rev-9' }, `k-deadline-${route}`),
        ).resolves.toEqual({ kind: 'collection', entryId, deleted: true });
        uninstalledOnce(9);
      }
    },
  );

  it('drops the shared install once when a same-key call is declined while another one deletes on the daemon', async () => {
    fs.writeFileSync(file(), shared(10));
    const declineAt = deferred();
    const decline = deferred();
    mockSendHold = {
      reached: declineAt.resolve,
      released: decline.promise,
      decline: true,
    };
    const first = remove({ expectedRevision: 'rev-10' }, 'k-decline');
    await declineAt.promise;
    const answerAt = deferred();
    const answer = deferred();
    mockSendHold = {
      reached: answerAt.resolve,
      released: answer.promise,
      after: true,
    };
    const second = remove({ expectedRevision: 'rev-10' }, 'k-decline');
    await answerAt.promise;
    expect(fs.existsSync(file())).toBe(false);
    // The declined call falls back in process while the other is answered.
    decline.resolve();
    answer.resolve();
    for (const call of [first, second])
      await expect(call).resolves.toEqual({
        kind: 'collection',
        entryId,
        deleted: true,
      });
    uninstalledOnce(10);
  });

  it('drops the shared install once when a same-key call read it before another call deleted it', async () => {
    fs.writeFileSync(file(), shared(11));
    const atSession = deferred();
    const acquire = deferred();
    mockSessionHold = { reached: atSession.resolve, released: acquire.promise };
    const late = remove({ expectedRevision: 'rev-11' }, 'k-stale');
    await atSession.promise;
    mockSessionHold = null;
    await expect(
      remove({ expectedRevision: 'rev-11' }, 'k-stale'),
    ).resolves.toMatchObject({ deleted: true });
    uninstalledOnce(11);
    acquire.resolve();
    await expect(late).resolves.toMatchObject({ deleted: true });
    uninstalledOnce(11);
  });

  it('drops the shared install once when an exact replay follows a refused changed-revision retry of a delete whose reply was lost', async () => {
    fs.writeFileSync(file(), shared(12));
    loseReply = true;
    await expect(
      remove({ expectedRevision: 'rev-12' }, 'k-reuse'),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(fs.existsSync(file())).toBe(false);
    loseReply = false;
    controller.current = new AbortController();
    // The ledger refuses the reused key for a changed request.
    await expect(
      remove({ expectedRevision: 'rev-13' }, 'k-reuse'),
    ).rejects.toBeInstanceOf(Error);
    expect(mockUninstall).not.toHaveBeenCalled();
    await expect(
      remove({ expectedRevision: 'rev-12' }, 'k-reuse'),
    ).resolves.toMatchObject({ deleted: true });
    uninstalledOnce(12);
  });

  it('the daemon refuses a delete and the management read once its own account epoch moves while it checks, deleting nothing', async () => {
    let onRead = (): Promise<unknown> => Promise.resolve();
    const guarded = await guardedDaemon(() => onRead());
    try {
      fs.writeFileSync(file(), config('rev-5'));
      mockContextOn = true;
      // The account changes while the daemon's guard reads custody.
      onRead = (): Promise<unknown> => guarded.sync();
      await expect(
        remove({ expectedRevision: 'rev-5' }, 'k-moved'),
      ).rejects.toMatchObject({
        payload: { code: 'core.catalog.entryUnreadable' },
      });
      expect(sent).toContain('core.catalog.entry.delete');
      expect(fs.existsSync(file())).toBe(true);
      await expect(get('management')).rejects.toMatchObject({
        payload: { code: 'core.catalog.entryUnreadable' },
      });
      expect(sent).toContain('core.catalog.entry.get');
    } finally {
      guarded.restore();
    }
  });
});

/** CAN-9911 S1: source.upsert's effect is the daemon's marketplace add. */
describe('CAN-9911 S1: core.catalog.source.upsert effect', () => {
  async function upsert(outcome: {
    routed: boolean;
    result?: unknown;
  }): Promise<{
    added: Promise<unknown>;
    portal: jest.Mock;
    inventory: jest.Mock;
  }> {
    const { createDesktopCatalogMutationHost } =
      await import('../core-catalog-mutation-host');
    const portal = jest.fn(() =>
      Promise.resolve({ marketplace: { id: 'acme-tools' } }),
    );
    const inventory = jest.fn();
    const host = createDesktopCatalogMutationHost(
      {
        listSources: () => Promise.resolve([{ sourceId: 'acme-tools' }]),
      } as never,
      {
        portal: { addRemoteControlMarketplace: portal } as never,
        refreshInventory: inventory,
        route: {
          refreshMarketplaces: jest.fn(),
          updateMarketplace: jest.fn(),
          addMarketplace: (async (_input: unknown, inProcess: () => unknown) =>
            outcome.routed
              ? outcome
              : {
                  routed: false,
                  result: await inProcess(),
                }) as never,
        },
      },
    );
    const added = host.addGitSource('acme/tools');
    added.catch(() => undefined);
    return { added, portal, inventory };
  }

  it('adds through the daemon and never runs main’s add', async () => {
    const run = await upsert({
      routed: true,
      result: { success: true, data: { marketplace: { id: 'acme-tools' } } },
    });
    await expect(run.added).resolves.toEqual({ sourceId: 'acme-tools' });
    expect(run.portal).not.toHaveBeenCalled();
    expect(run.inventory).toHaveBeenCalledWith('core.catalog.source.upsert');
  });

  it('refuses a daemon provider rejection and runs main’s add when declined', async () => {
    const rejected = await upsert({
      routed: true,
      result: { success: false, error: 'No plugins.' },
    });
    await expect(rejected.added).rejects.toMatchObject({
      refusal: 'source-provider-rejected',
    });
    const declined = await upsert({ routed: false });
    await expect(declined.added).resolves.toEqual({ sourceId: 'acme-tools' });
    expect(declined.portal).toHaveBeenCalledWith('acme/tools');
    expect(declined.inventory).not.toHaveBeenCalled();
  });

  it('carries the upsert key to the daemon add and resends it once when the outcome is unknown', async () => {
    const { createDesktopCatalogMutationHost } =
      await import('../core-catalog-mutation-host');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const inputs: unknown[] = [];
    const portal = jest.fn();
    const host = createDesktopCatalogMutationHost(
      {
        listSources: () => Promise.resolve([{ sourceId: 'acme-tools' }]),
      } as never,
      {
        portal: { addRemoteControlMarketplace: portal } as never,
        refreshInventory: jest.fn(),
        route: {
          refreshMarketplaces: jest.fn(),
          updateMarketplace: jest.fn(),
          addMarketplace: ((input: unknown) => {
            inputs.push(input);
            if (inputs.length === 1)
              return Promise.reject(
                new CanopyOperationError({
                  kind: 'unavailable',
                  message: 'The plugin change may have completed.',
                  retry: { kind: 'same_idempotency_key' },
                }),
              );
            return Promise.resolve({
              routed: true,
              result: {
                success: true,
                data: { marketplace: { id: 'acme-tools' } },
              },
            });
          }) as never,
        },
      },
    );
    await expect(
      host.addGitSource('acme/tools', { idempotencyKey: 'upsert-key' }),
    ).resolves.toEqual({ sourceId: 'acme-tools' });
    expect(inputs).toEqual([
      { repo: 'acme/tools', idempotencyKey: 'upsert-key' },
      { repo: 'acme/tools', idempotencyKey: 'upsert-key' },
    ]);
    expect(portal).not.toHaveBeenCalled();
  });

  it('never runs main’s add once the daemon may have run it, and stays retryable until the same key reconciles', async () => {
    const { createDesktopCatalogMutationHost } =
      await import('../core-catalog-mutation-host');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const portal = jest.fn(() =>
      Promise.resolve({ marketplace: { id: 'acme-tools' } }),
    );
    const lost = (): Promise<never> =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The plugin change may have completed.',
          retry: { kind: 'same_idempotency_key' },
        }),
      );
    // The lost reply, then a resend whose session cannot be reacquired (the
    // route would run main's add), then the outer retry the daemon replays.
    const steps: ((inProcess: () => Promise<unknown>) => Promise<unknown>)[] = [
      lost,
      async (inProcess) => ({ routed: false, result: await inProcess() }),
      () =>
        Promise.resolve({
          routed: true,
          result: {
            success: true,
            data: { marketplace: { id: 'acme-tools' } },
          },
        }),
    ];
    const inputs: unknown[] = [];
    const host = createDesktopCatalogMutationHost(
      {
        listSources: () => Promise.resolve([{ sourceId: 'acme-tools' }]),
      } as never,
      {
        portal: { addRemoteControlMarketplace: portal } as never,
        refreshInventory: jest.fn(),
        route: {
          refreshMarketplaces: jest.fn(),
          updateMarketplace: jest.fn(),
          addMarketplace: ((
            input: unknown,
            inProcess: () => Promise<unknown>,
          ) => {
            inputs.push(input);
            const step = steps.shift();
            if (!step) throw new Error('unexpected add');
            return step(inProcess);
          }) as never,
        },
      },
    );
    const key = 'catalog-source-upsert:abc';
    await expect(
      host.addGitSource('acme/tools', { idempotencyKey: key }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
        details: { idempotencyKey: key },
      },
    });
    expect(portal).not.toHaveBeenCalled();
    await expect(
      host.addGitSource('acme/tools', { idempotencyKey: key }),
    ).resolves.toEqual({ sourceId: 'acme-tools' });
    expect(portal).not.toHaveBeenCalled();
    expect(inputs).toEqual(
      Array.from({ length: 3 }, () => ({
        repo: 'acme/tools',
        idempotencyKey: key,
      })),
    );
    // The upsert's reconciling retry never falls back to main either: not
    // on its first send, nor on the resend after that stays unknown.
    const fallback = async (
      inProcess: () => Promise<unknown>,
    ): Promise<unknown> => ({ routed: false, result: await inProcess() });
    steps.push(fallback, fallback);
    await expect(
      host.addGitSource('acme/tools', { idempotencyKey: key, reconcile: true }),
    ).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    expect(portal).not.toHaveBeenCalled();
  });

  // Run 3: the daemon's definitive pre-effect decline on the resend (it did
  // not run the add) settles the upsert through main's add; another unknown
  // outcome keeps it open and never runs main's add.
  describe('through the route and the upsert receipt', () => {
    const source = {
      sourceId: 'acme-tools',
      displayName: 'acme/tools',
      locator: { kind: 'git', repository: 'acme/tools', ref: null },
      providers: ['claude', 'codex'],
      enabled: true,
      revision: 1,
      lastRefresh: { state: 'never' },
    } as const;

    async function harness(
      after:
        | 'hostUnattached'
        | 'lost'
        | 'leaseFenced'
        | 'leaseMoved'
        | 'admissionOnResend',
    ): Promise<{
      upsert: () => Promise<unknown>;
      portal: jest.Mock;
      sent: () => number;
      close: () => Promise<void>;
    }> {
      const fs = await import('node:fs/promises');
      const os = await import('node:os');
      const path = await import('node:path');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { CORE_CATALOG_PLUGIN_WRITE_CODES } =
        await import('@canopy/protocol/canopy-core');
      const { DAEMON_LEASE_REQUIRED_MESSAGE } =
        await import('@canopy/core-runtime/runtime/errors');
      const { CatalogMutationRuns, createCoreCatalogHandlers } =
        await import('@canopy/core-runtime/node/catalog');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { createDaemonPluginWriteRoute } =
        await import('../../lib/daemon-plugin-write-route');
      const { createDesktopCatalogMutationHost } =
        await import('../core-catalog-mutation-host');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'can9911-run3-'));
      const operations = new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(path.join(dir, 'ops.sqlite')),
      });
      let added = false;
      const portal = jest.fn(() => {
        added = true;
        return Promise.resolve({ marketplace: { id: 'acme-tools' } });
      });
      let sent = 0;
      // A fresh session per send; only the first reply is lost.
      const session = (): Promise<never> => {
        const controller = new AbortController();
        return Promise.resolve({
          signal: controller.signal,
          manifest: { has: (): boolean => true },
          instruction: (): Promise<never> => {
            sent += 1;
            if (after === 'leaseFenced') {
              // The first send's add ran; its reply was lost.
              if (sent === 1) added = true;
              // The resend's lease fence: code-less, after the handler ran.
              if (sent === 2)
                return Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: 'The client lease expired.',
                    retry: { kind: 'never' },
                  }),
                );
              // The next same-key send replays the recorded add.
              if (sent > 2)
                return Promise.resolve({
                  success: true,
                  data: { marketplace: { id: 'acme-tools' } },
                } as never);
            }
            if (after === 'leaseMoved') {
              // The add ran, then its lease moved: code-less, after the effect.
              if (sent === 1) {
                added = true;
                return Promise.reject(
                  new CanopyClientError({
                    kind: 'failed_precondition',
                    message: 'The client lease moved to another connection.',
                    retry: { kind: 'never' },
                  }),
                );
              }
              return Promise.resolve({
                success: true,
                data: { marketplace: { id: 'acme-tools' } },
              } as never);
            }
            if (after === 'admissionOnResend') {
              // The first send's add ran; its reply was lost.
              if (sent === 1) {
                added = true;
                controller.abort(new Error('socket dropped'));
                return Promise.reject(new Error('socket dropped'));
              }
              // The resend is refused at admission: it says nothing of send 1.
              if (sent === 2)
                return Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                );
              return Promise.resolve({
                success: true,
                data: { marketplace: { id: 'acme-tools' } },
              } as never);
            }
            if (sent === 1 || after === 'lost') {
              controller.abort(new Error('socket dropped'));
              return Promise.reject(new Error('socket dropped'));
            }
            return Promise.reject(
              new CanopyClientError({
                kind: 'capability_unavailable',
                code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
                message: 'Handled by the owning desktop host.',
                retry: { kind: 'never' },
              }),
            );
          },
        } as never);
      };
      const route = createDaemonPluginWriteRoute({
        platform: 'linux',
        reachable: (): boolean => true,
        session,
        unreachableReason: () => null,
        onFallback: () => undefined,
      });
      const host = createDesktopCatalogMutationHost(
        {
          listSources: () => Promise.resolve(added ? [source] : []),
        } as never,
        {
          portal: { addRemoteControlMarketplace: portal } as never,
          refreshInventory: jest.fn(),
          route,
        },
      );
      const handlers = createCoreCatalogHandlers({
        host,
        runs: new CatalogMutationRuns({ operations }),
      });
      const context = {
        requestId: 'can9911-run3',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'can9911-run3',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.catalog.write'],
        },
        metadata: {},
        signal: new AbortController().signal,
      } as never;
      const upsert = (): Promise<unknown> =>
        Promise.resolve(
          handlers.instructions['core.catalog.source.upsert'](
            {
              sourceId: null,
              displayName: 'acme/tools',
              locator: { kind: 'git', repository: 'acme/tools', ref: null },
              providers: ['claude', 'codex'],
              enabled: true,
              expectedRevision: null,
              _meta: { idempotencyKey: 'outer-run3' },
            } as never,
            context,
          ),
        );
      return {
        upsert,
        portal,
        sent: () => sent,
        close: async () => {
          operations.close();
          await fs.rm(dir, { recursive: true, force: true });
        },
      };
    }

    it('settles the upsert through main’s add once the daemon definitively declines', async () => {
      const run = await harness('hostUnattached');
      try {
        await expect(run.upsert()).resolves.toEqual(source);
        expect(run.portal).toHaveBeenCalledTimes(1);
        expect(run.sent()).toBe(2);
        // Settled: same-key retries replay it, with no further add.
        await expect(run.upsert()).resolves.toEqual(source);
        expect(run.portal).toHaveBeenCalledTimes(1);
        expect(run.sent()).toBe(2);
      } finally {
        await run.close();
      }
    });

    it('keeps the upsert retryable, without main’s add, while the outcome stays unknown', async () => {
      const run = await harness('lost');
      try {
        for (let attempt = 0; attempt < 3; attempt += 1)
          await expect(run.upsert()).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: { kind: 'same_idempotency_key' },
            },
          });
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(6);
      } finally {
        await run.close();
      }
    });

    it('keeps a lease-fenced resend unknown, then reconciles the daemon’s add without main’s', async () => {
      const run = await harness('leaseFenced');
      try {
        await expect(run.upsert()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(2);
        await expect(run.upsert()).resolves.toEqual(source);
        await expect(run.upsert()).resolves.toEqual(source);
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(3);
      } finally {
        await run.close();
      }
    });

    // Run 5: a lease that moves after the add ran is no provider rejection.
    it('keeps a lease moved after the daemon’s add unknown, and settles it from the replay', async () => {
      const run = await harness('leaseMoved');
      try {
        await expect(run.upsert()).resolves.toEqual(source);
        await expect(run.upsert()).resolves.toEqual(source);
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(2);
      } finally {
        await run.close();
      }
    });

    // Run 5: an admission refusal on the resend never unlocks main's add.
    it('never runs main’s add when the resend after an unknown outcome is refused at admission', async () => {
      const run = await harness('admissionOnResend');
      try {
        await expect(run.upsert()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(2);
        await expect(run.upsert()).resolves.toEqual(source);
        await expect(run.upsert()).resolves.toEqual(source);
        expect(run.portal).not.toHaveBeenCalled();
        expect(run.sent()).toBe(3);
      } finally {
        await run.close();
      }
    });
  });
});

describe('CAN-9911 S2: core.catalog.source.refresh effects', () => {
  it.each([true, false])(
    'routes refresh and preserves per-source sorting (all=%s)',
    async (all) => {
      const { createDesktopCatalogMutationHost } =
        await import('../core-catalog-mutation-host');
      const local = jest.fn(() => Promise.resolve({ success: false }));
      const row = { id: 'tools', validProviders: ['claude'] };
      const refreshMarketplaces = jest.fn(() =>
        Promise.resolve({
          routed: true,
          result: { success: true, data: { marketplaces: [row] } },
        }),
      );
      const updateMarketplace = jest.fn(() =>
        Promise.resolve({
          routed: true,
          result: { success: true, data: row },
        }),
      );
      const host = createDesktopCatalogMutationHost(
        {
          listSources: () => Promise.resolve([{ sourceId: 'tools' }]),
        } as never,
        {
          runSerialized: (run) => run(),
          handlers: {
            refreshAfterSuccess: (_reason, run) => Promise.resolve(run()),
          },
          service: {
            refreshMarketplaces: local,
            updateMarketplace: local,
          } as never,
          route: { refreshMarketplaces, updateMarketplace } as never,
        },
      );
      const result = await host.refreshSources({
        operationId: 'refresh',
        mode: 'update_then_scan',
        all,
        updateSourceIds: ['tools'],
        scanOnlySourceIds: ['missing'],
      });
      expect(refreshMarketplaces).toHaveBeenCalledWith(
        {
          providerUpdates: all ? 'always' : 'if-stale',
          idempotencyKey: all ? 'refresh:always' : 'refresh:if-stale',
        },
        expect.any(Function),
      );
      expect(updateMarketplace).toHaveBeenCalledTimes(all ? 0 : 1);
      expect(local).not.toHaveBeenCalled();
      expect(result).toEqual({ refreshed: ['tools'], failed: ['missing'] });
    },
  );
});

describe('CAN-9911 S2 Run 1: source refresh lost replies', () => {
  it.each([true, false])(
    'resends each leg once under a stable key and never runs main after a lost reply (all=%s)',
    async (all) => {
      const { createDesktopCatalogMutationHost } =
        await import('../core-catalog-mutation-host');
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const local = jest.fn(() => Promise.resolve({ success: false }));
      const row = { id: 'tools', validProviders: ['claude'] };
      const inputs: unknown[] = [];
      const fallbacks: unknown[] = [];
      const leg =
        (data: unknown) =>
        (
          input: unknown,
          inProcess: (fallback?: { daemonDeclined: boolean }) => unknown,
        ): Promise<unknown> => {
          inputs.push(input);
          if (inputs.length % 2 === 1)
            return Promise.reject(
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'The plugin change may have completed.',
                retry: { kind: 'same_idempotency_key' },
              }),
            );
          // The resend's fallback must refuse unless the daemon declined.
          fallbacks.push(
            Promise.resolve(inProcess({ daemonDeclined: false })).then(
              () => 'ran',
              () => 'refused',
            ),
          );
          return Promise.resolve({
            routed: true,
            result: { success: true, data },
          });
        };
      const host = createDesktopCatalogMutationHost(
        {
          listSources: () => Promise.resolve([{ sourceId: 'tools' }]),
        } as never,
        {
          runSerialized: (run) => run(),
          handlers: {
            refreshAfterSuccess: (_reason, run) => Promise.resolve(run()),
          },
          service: {
            refreshMarketplaces: local,
            updateMarketplace: local,
          } as never,
          route: {
            refreshMarketplaces: leg({ marketplaces: [row] }),
            updateMarketplace: leg(row),
          } as never,
        },
      );
      const result = await host.refreshSources({
        operationId: 'op-1',
        mode: 'update_then_scan',
        all,
        updateSourceIds: ['tools'],
        scanOnlySourceIds: ['missing'],
      });
      expect(result).toEqual({ refreshed: ['tools'], failed: ['missing'] });
      expect(inputs).toEqual(
        all
          ? [
              { providerUpdates: 'always', idempotencyKey: 'op-1:always' },
              { providerUpdates: 'always', idempotencyKey: 'op-1:always' },
            ]
          : [
              { id: 'tools', idempotencyKey: 'op-1:update:tools' },
              { id: 'tools', idempotencyKey: 'op-1:update:tools' },
              { providerUpdates: 'if-stale', idempotencyKey: 'op-1:if-stale' },
              { providerUpdates: 'if-stale', idempotencyKey: 'op-1:if-stale' },
            ],
      );
      await expect(Promise.all(fallbacks)).resolves.toEqual(
        fallbacks.map(() => 'refused'),
      );
      expect(local).not.toHaveBeenCalled();
    },
  );
});

/** CAN-9911 S4: a daemon-served removal keeps main's saved-selection prune. */
describe('CAN-9911 S4: marketplace removal routed to the daemon', () => {
  const MODULES = [
    '../../ipc/register',
    '../../lib/daemon-plugin-write-route',
    '../../plugins/plugin-service',
  ];
  afterAll(() => {
    for (const name of MODULES) forgetDoMock(name);
  });
  const removed = (marketplace: unknown): unknown => ({
    success: true,
    data: {
      marketplaceId: 'tools',
      marketplace,
      removedProviders: ['claude'],
      providerOutcomes: {
        claude: { removed: true, alreadyAbsent: false },
        codex: { removed: false, alreadyAbsent: true },
      },
    },
  });

  // One registration path whose factories read `live`: a factory jest
  // reuses from an earlier case still calls this case's fakes.
  const live: {
    route: (
      input: unknown,
      fallback: () => Promise<unknown>,
    ) => Promise<unknown>;
    inProcess: jest.Mock;
    prune: jest.Mock;
  } = {
    route: () => Promise.reject(new Error('unset')),
    inProcess: jest.fn(),
    prune: jest.fn(),
  };
  async function removeHandler(): Promise<
    (event: unknown, payload: unknown) => Promise<unknown>
  > {
    let handler!: (event: unknown, payload: unknown) => Promise<unknown>;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, fn: typeof handler): void => {
          if (channel === 'plugins:removeMarketplace') handler = fn;
        },
      }));
      jest.doMock('../../lib/daemon-plugin-write-route', () => ({
        daemonPluginWriteRoute: {
          removeMarketplace: (
            input: unknown,
            fallback: () => Promise<unknown>,
          ): Promise<unknown> => live.route(input, fallback),
        },
      }));
      jest.doMock('../../plugins/plugin-service', () => ({
        removeMarketplace: (...args: unknown[]): unknown =>
          live.inProcess(...args),
        codexPinnedRemoveRefusal: (): Promise<undefined> =>
          Promise.resolve(undefined),
        scheduleSelectionRefsPruneForMarketplace: (
          ...args: unknown[]
        ): void => {
          live.prune(...args);
        },
      }));
      (await import('../../plugins/plugin-handlers')).registerPluginHandlers();
    });
    return handler;
  }

  it.each([
    ['the daemon deleted the row', true, removed(null), 1],
    ['the daemon kept the row', true, removed({ id: 'tools' }), 0],
    ['the daemon refused', true, { success: false, error: 'No.' }, 0],
    ['main removed it in process', false, removed(null), 0],
  ])(
    'plugins:removeMarketplace prunes saved selections once only when %s',
    async (_case, routed, result, prunes) => {
      live.route = async (_input, fallback): Promise<unknown> =>
        routed ? { routed, result } : { routed, result: await fallback() };
      live.inProcess = jest.fn(() => Promise.resolve(result));
      live.prune = jest.fn();
      const handler = await removeHandler();
      await expect(
        handler({ sender: { id: 1 } }, { id: 'tools' }),
      ).resolves.toEqual(result);
      expect(live.inProcess).toHaveBeenCalledTimes(routed ? 0 : 1);
      expect(live.prune.mock.calls).toEqual(
        prunes ? [['tools', undefined]] : [],
      );
    },
  );

  async function deleteSource(
    route: (fallback: () => Promise<unknown>) => Promise<unknown>,
    pinned?: string,
  ): Promise<{
    deleted: Promise<unknown>;
    prune: jest.Mock;
    inProcess: jest.Mock;
    sent: jest.Mock<Promise<unknown>, [unknown, () => Promise<unknown>]>;
    retry: () => Promise<unknown>;
  }> {
    const { createDesktopCatalogMutationHost } =
      await import('../core-catalog-mutation-host');
    const prune = jest.fn();
    const inProcess = jest.fn(() => Promise.resolve(removed(null)));
    const sent = jest.fn(
      (_input: unknown, fallback: () => Promise<unknown>): Promise<unknown> =>
        route(fallback),
    );
    const host = createDesktopCatalogMutationHost(
      {
        listSources: () =>
          Promise.resolve([
            { sourceId: 'tools', revision: 1, locator: { kind: 'git' } },
          ]),
      } as never,
      {
        service: {
          removeMarketplace: inProcess,
          codexPinnedRemoveRefusal: () => Promise.resolve(pinned),
          scheduleSelectionRefsPruneForMarketplace: prune,
        } as never,
        handlers: {
          refreshAfterSuccess: (_reason: string, run: () => unknown) => run(),
        } as never,
        refreshInventory: jest.fn(),
        runSerialized: (run) => run(),
        removeRoute: { removeMarketplace: sent } as never,
      },
    );
    const retry = (): Promise<unknown> =>
      host.deleteSource({
        sourceId: 'tools',
        providers: ['claude', 'codex'],
        guard: () => 'proceed',
      });
    const deleted = retry();
    deleted.catch(() => undefined);
    return { deleted, prune, inProcess, sent, retry };
  }

  it('source.delete removes through the daemon, never main, and prunes once for a deleted row', async () => {
    const run = await deleteSource(() =>
      Promise.resolve({ routed: true, result: removed(null) }),
    );
    await expect(run.deleted).resolves.toEqual({
      removedProviders: ['claude'],
      alreadyAbsent: false,
    });
    expect(run.sent.mock.calls[0]?.[0]).toEqual({
      id: 'tools',
      providers: ['claude', 'codex'],
    });
    expect(run.inProcess).not.toHaveBeenCalled();
    expect(run.prune.mock.calls).toEqual([['tools', undefined]]);
  });

  it('source.delete keeps main’s removal (and its own prune) when the daemon declines', async () => {
    const run = await deleteSource(async (fallback) => ({
      routed: false,
      result: await fallback(),
    }));
    await expect(run.deleted).resolves.toMatchObject({ alreadyAbsent: false });
    expect(run.inProcess).toHaveBeenCalledTimes(1);
    expect(run.prune).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an empty diagnostic',
      { removed: false, alreadyAbsent: false, error: '' },
    ],
    ['no outcome', { removed: false, alreadyAbsent: false }],
  ])(
    'source.delete refuses a routed removal a provider did not confirm (%s)',
    async (_case, claude) => {
      const run = await deleteSource(() =>
        Promise.resolve({
          routed: true,
          result: {
            success: true,
            data: {
              marketplaceId: 'tools',
              marketplace: { id: 'tools' },
              removedProviders: [],
              providerOutcomes: {
                claude,
                codex: { removed: false, alreadyAbsent: true },
              },
            },
          },
        }),
      );
      await expect(run.deleted).rejects.toMatchObject({
        refusal: 'source-provider-failed',
      });
      expect(run.inProcess).not.toHaveBeenCalled();
      expect(run.prune).not.toHaveBeenCalled();
    },
  );

  it('source.delete refuses a Codex-pinned source before it sends anything', async () => {
    const run = await deleteSource(
      () => Promise.reject(new Error('sent')),
      'Codex has it pinned.',
    );
    await expect(run.deleted).rejects.toMatchObject({
      refusal: 'source-provider-failed',
    });
    expect(run.sent).not.toHaveBeenCalled();
    expect(run.inProcess).not.toHaveBeenCalled();
  });

  it('source.delete after a lost reply answers retry-after-refresh, with no main removal and no prune', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const run = await deleteSource(() =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The plugin change may have completed.',
          retry: { kind: 'same_idempotency_key' },
        }),
      ),
    );
    await expect(run.deleted).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
      },
    });
    expect(run.inProcess).not.toHaveBeenCalled();
    expect(run.prune).not.toHaveBeenCalled();
  });

  // Residual (1), pinned as today: a lost reply skips the prune, and the
  // retry finds the row gone (not found), so it never prunes either.
  it('residual (1): a lost reply and its retry never prune, on remove and on source.delete', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const lost = (): Promise<never> =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The plugin change may have completed.',
          retry: { kind: 'same_idempotency_key' },
        }),
      );
    const notFound = {
      routed: true,
      result: { success: false, error: 'Marketplace "tools" not found.' },
    };
    let routed = 0;
    live.route = (): Promise<unknown> =>
      (routed += 1) === 1 ? lost() : Promise.resolve(notFound);
    live.inProcess = jest.fn();
    live.prune = jest.fn();
    const handler = await removeHandler();
    await expect(
      handler({ sender: { id: 1 } }, { id: 'tools' }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      handler({ sender: { id: 1 } }, { id: 'tools' }),
    ).resolves.toEqual(notFound.result);
    expect(routed).toBe(2);
    expect(live.inProcess).not.toHaveBeenCalled();
    expect(live.prune).not.toHaveBeenCalled();

    let sends = 0;
    const run = await deleteSource(() =>
      (sends += 1) === 1 ? lost() : Promise.resolve(notFound),
    );
    await expect(run.deleted).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'after_refresh' } },
    });
    await expect(run.retry()).rejects.toMatchObject({
      refusal: 'source-not-found',
    });
    expect(run.inProcess).not.toHaveBeenCalled();
    expect(run.prune).not.toHaveBeenCalled();
  });

  // Residual (2): the prune writers stay main's; a routed deletion only
  // hands the id to main's own scheduler, never to the daemon.
  it('residual (2): a routed deletion prunes through main’s own scheduler only', async () => {
    const run = await deleteSource(() =>
      Promise.resolve({ routed: true, result: removed(null) }),
    );
    await run.deleted;
    expect(run.prune.mock.calls).toEqual([['tools', undefined]]);
    expect(run.sent).toHaveBeenCalledTimes(1);
    expect(run.sent.mock.calls[0]?.[0]).not.toHaveProperty('prune');
  });
});

// Moved from apps/desktop-app/src/__tests__/memory-explorer-daemon.test.ts
// (CAN-9910 #13724): with these two suites that file outgrew the CI Jest
// worker heap (6,144 MB), and the jest golden budget has no room for a new
// file. Same suites, same assertions. The module mocks that file registers
// for its whole file are registered here only while each suite runs.
import { join } from 'node:path';
import type * as CorePlatform from '@canopy/core-platform';
import type * as CoreMemoryMaintenanceAdapter from '../core-memory-maintenance-adapter';
import type * as RuntimeErrors from '@canopy/core-runtime/runtime/errors';
import type * as RunTracker from '../../memory/local/consolidation-run-tracker';

const MEMORY_EXPLORER_FILE_MOCKS = [
  '@canopy/core-platform',
  '../electron-daemon-access',
  '../electron-daemon-health',
  '../../memory/local/scope-resolver',
  '../../memory/local/workspace-scope',
] as const;

function mockMemoryExplorerFileModules(): void {
  const mockGet = jest.fn();
  const mockDisposeListeners: Array<() => void> = [];
  const mockNoteFallback = jest.fn();
  const mockReplicaScopes = new Set<string>();
  jest.doMock('@canopy/core-platform', () => ({
    ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
    hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' => 'linux',
  }));
  jest.doMock('../electron-daemon-access', () => ({
    getElectronDaemonHost: (): Promise<unknown> =>
      Promise.resolve({
        authorityId: 'local',
        launch: { dataRootHash: 'a'.repeat(64), ports: {} },
        owner: {
          isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(false),
          claim: jest.fn(),
          connectClaim: jest.fn(),
        },
      }),
    getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
      Promise.resolve({ authorityId: 'local' }),
    getElectronDaemonConnections: (): { get: typeof mockGet } => ({
      get: mockGet,
    }),
    onElectronDaemonConnectionsDisposed: (
      listener: () => void,
    ): (() => void) => {
      mockDisposeListeners.push(listener);
      return () => {
        const idx = mockDisposeListeners.indexOf(listener);
        if (idx >= 0) mockDisposeListeners.splice(idx, 1);
      };
    },
  }));
  jest.doMock('../electron-daemon-health', () => ({
    getElectronDaemonHealth: (): {
      getHold: () => 'none';
      isLatched: () => boolean;
      setConsumerEnabled: () => void;
      noteFallback: (...args: unknown[]) => void;
    } => ({
      getHold: () => 'none',
      isLatched: (): boolean => false,
      setConsumerEnabled: (): void => undefined,
      noteFallback: (...args: unknown[]): void => {
        mockNoteFallback(...args);
      },
    }),
  }));
  jest.doMock('../../memory/local/scope-resolver', () => ({
    ...jest.requireActual<object>('../../memory/local/scope-resolver'),
    resolveLocalMemoryScope: (scope: {
      scope: string;
      workspaceId?: string;
    }): { scope: unknown; location: 'account-replica' | 'device-local' } => ({
      scope,
      location: mockReplicaScopes.has(
        scope.scope === 'workspace'
          ? `workspace:${scope.workspaceId}`
          : scope.scope,
      )
        ? 'account-replica'
        : 'device-local',
    }),
  }));
  jest.doMock('../../memory/local/workspace-scope', () => ({
    resolveMemoryWorkspaceId: (): Promise<string> => Promise.resolve('ws-1'),
  }));
}

function forgetMemoryExplorerFileModules(): void {
  for (const path of MEMORY_EXPLORER_FILE_MOCKS) forgetDoMock(path);
}

// CAN-9910 PR2: a daemon Bot consolidation asks Electron main for its model
// and each helper call. Main admits the Bot again, proves the model is an
// on-device one, and runs the helper in the Bot's own folder (onDeviceOnly).
describe('Bot consolidation owner requests in Electron main (CAN-9910 PR2)', () => {
  beforeAll(mockMemoryExplorerFileModules);
  afterAll(forgetMemoryExplorerFileModules);
  const BOT = 'bot_01j9x5m2k8p3q7r4s6t9v0w1x2';
  const ON_DEVICE_REASON = 'Bot memory runs on an on-device model only.';
  type Answer = { result: { status: string; value?: Record<string, unknown> } };
  let handle: (envelope: unknown, signal: AbortSignal) => Promise<Answer>;
  let admitted = true;
  let model = 'ollama-llama3.2';
  const queued = jest.fn<
    Promise<{ helperModel: { model: string; thinkingLevel: string } }>,
    [unknown]
  >(() => Promise.resolve({ helperModel: { model, thinkingLevel: 'medium' } }));
  const onDevice = jest.fn((candidate: string) =>
    candidate.startsWith('ollama-')
      ? Promise.resolve()
      : Promise.reject(new Error(ON_DEVICE_REASON)),
  );
  const generate = jest.fn<Promise<{ value: unknown }>, [unknown, unknown]>(
    () => Promise.resolve({ value: { ok: true } }),
  );
  const MOCKED = [
    'electron',
    '../../pipelines/daemon-pipeline-owner',
    '../../memory/local/manual-consolidation-trigger',
    '../../memory/local/structured-helper',
    '../../memory/local/policy',
    '../../memory/local/consolidation-task',
    '../../memory/local/scope-resolver',
    '../../lib/background-helper-queue',
  ] as const;

  beforeAll(async () => {
    let ensure: () => Promise<void> = () => Promise.resolve();
    // Earlier suites leave their own scope resolver mock (user memory for
    // every scope) registered; this one resolves the Bot folder instead.
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../memory/local/scope-resolver', () => ({
        localMemoryScopeDir: (scope: {
          scope: string;
          botId?: string;
        }): string =>
          scope.scope === 'bot'
            ? join('/data', 'bots', scope.botId ?? '', 'memory')
            : join('/data', 'memory'),
      }));
      jest.doMock('electron', () => ({
        app: {
          getPath: (): string => '/tmp',
          isPackaged: false,
          on: jest.fn(),
        },
        BrowserWindow: { getAllWindows: (): [] => [] },
      }));
      jest.doMock('../../pipelines/daemon-pipeline-owner', () => ({
        setDaemonPipelineOwnerScopeHandler: (
          _scope: string,
          handler: typeof handle,
        ): void => {
          handle = handler;
        },
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
      }));
      jest.doMock('../../memory/local/manual-consolidation-trigger', () => ({
        resolveQueuedRunModel: queued,
      }));
      jest.doMock('../../memory/local/structured-helper', () => ({
        BOT_MEMORY_MODEL_UNAVAILABLE_REASON: ON_DEVICE_REASON,
        assertOnDeviceBotMemoryModel: onDevice,
      }));
      jest.doMock('../../memory/local/policy', () => ({
        assertBotMemoryAdmitted: (): Promise<void> =>
          admitted
            ? Promise.resolve()
            : Promise.reject(new Error('This Bot memory is not available.')),
      }));
      jest.doMock('../../memory/local/consolidation-task', () => ({
        generateStructuredOutput: generate,
      }));
      jest.doMock('../../lib/background-helper-queue', () => ({
        BACKGROUND_HELPER_PRIORITIES: { memoryConsolidation: 1 },
        enqueueBackgroundHelperTask: ({
          task,
        }: {
          task: () => Promise<unknown>;
        }): Promise<unknown> => task(),
      }));
      ({ ensureMemoryHelper: ensure } = jest.requireActual<{
        ensureMemoryHelper: () => Promise<void>;
      }>('../../lib/daemon-memory-consolidation-run-route'));
    });
    await ensure();
  });
  afterAll(() => {
    for (const path of MOCKED) jest.dontMock(path);
  });
  beforeEach(() => {
    admitted = true;
    model = 'ollama-llama3.2';
    queued.mockClear();
    onDevice.mockClear();
    generate.mockClear();
  });

  const bot = { scope: 'bot', botId: BOT } as const;
  const resolveModel = (): Promise<Answer> =>
    handle(
      {
        request: {
          action: 'owner.memory.consolidation.resolveModel',
          target: bot,
        },
      },
      new AbortController().signal,
    );
  const runHelper = (): Promise<Answer> =>
    handle(
      {
        request: {
          action: 'owner.memory.consolidation.runHelper',
          target: bot,
          purpose: 'consolidation',
          model,
          thinkingLevel: 'medium',
          systemPrompt: 'system',
          userMessage: 'user',
          schemaJson: '{}',
        },
      },
      new AbortController().signal,
    );

  it('G11: resolves an admitted Bot to its on-device model, never to user memory', async () => {
    await expect(resolveModel()).resolves.toMatchObject({
      result: {
        status: 'owner',
        value: { status: 'ready', model: 'ollama-llama3.2' },
      },
    });
    expect(queued).toHaveBeenCalledWith(bot);
    expect(onDevice).toHaveBeenCalledWith('ollama-llama3.2');
  });

  it('G11: refuses a Bot whose model is not on-device, and an unadmitted Bot before any model is read', async () => {
    model = 'claude-sonnet-4-6';
    await expect(resolveModel()).resolves.toMatchObject({
      result: {
        value: {
          status: 'refused',
          refusalResult: 'skipped',
          refusalReason: ON_DEVICE_REASON,
        },
      },
    });
    admitted = false;
    queued.mockClear();
    await expect(resolveModel()).resolves.toMatchObject({
      result: { value: { status: 'refused', refusalResult: 'skipped' } },
    });
    expect(queued).not.toHaveBeenCalled();
  });

  it('G11: runs an admitted Bot helper in the Bot folder only, and none for an unadmitted Bot', async () => {
    await expect(runHelper()).resolves.toMatchObject({
      result: { value: { status: 'ok' } },
    });
    expect(generate).toHaveBeenCalledTimes(1);
    const options = generate.mock.calls[0]?.[1] as {
      scopeDir: string;
      model: string;
    };
    expect(options.scopeDir.endsWith(join('bots', BOT, 'memory'))).toBe(true);
    expect(options.model).toBe('ollama-llama3.2');
    admitted = false;
    await expect(runHelper()).resolves.toMatchObject({
      result: { value: { status: 'refused', refusalResult: 'skipped' } },
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

// CAN-9910 M-1 (Ruling 06:42 OQ-2): the desktop dispatcher's consolidate,
// rebuild and snapshot restore (App Advisor's agent action, a Remote Control
// device) run on core-daemon only, like core.memory.import.external. Main
// never runs one in process; a daemon outage or an older build refuses as
// unavailable, never retried.
describe('memory dispatcher consolidate, rebuild and restore run on core-daemon only (CAN-9910 M-1)', () => {
  beforeAll(mockMemoryExplorerFileModules);
  afterAll(forgetMemoryExplorerFileModules);
  const STATUS = {
    pendingNotes: 0,
    running: false,
    lastRunAt: null,
    lastResult: null,
    lastReason: null,
    lastConsolidatedAt: null,
  };
  const REBUILT = {
    status: 'completed',
    reason: null,
    snapshotId: 'snap-1',
    restoredInboxNotes: 1,
    restoredImports: 0,
    runs: 1,
    consolidation: STATUS,
  };
  const RESTORED = {
    status: 'restored',
    reason: null,
    previousSnapshotId: 'snap-0',
  };
  const runRoute = {
    consolidateMemoryInDaemon: jest.fn(() => Promise.resolve(STATUS)),
    rebuildMemoryInDaemon: jest.fn(() => Promise.resolve(REBUILT)),
  };
  const explorerRoute = {
    restoreMemorySnapshotInDaemon: jest.fn(() => Promise.resolve(RESTORED)),
    readMemoryConsolidationStatusInDaemon: jest.fn(() =>
      Promise.resolve({ ...STATUS, rebuilding: true, metrics: null }),
    ),
  };
  const senders = { ...runRoute, ...explorerRoute };
  // Main's one per-scope run reservation, which IPC writes and the retained
  // scheduler take (Review Run 3 (2)).
  const {
    beginLocalMemoryConsolidationRun: begin,
    endLocalMemoryConsolidationRun: end,
  } = jest.requireActual<typeof RunTracker>(
    '@canopy/memory-store/sync/consolidation-run-tracker',
  );
  const scopeDirOf = (scope: { scope: string; workspaceId?: string }): string =>
    `/m1-scopes/${scope.workspaceId ?? scope.scope}`;
  let create: typeof CoreMemoryMaintenanceAdapter.createCoreMemoryMaintenanceAdapter;
  let OperationError: typeof RuntimeErrors.CanopyOperationError;
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock(
        '../../lib/daemon-memory-consolidation-run-route',
        () => runRoute,
      );
      jest.doMock(
        '../../lib/daemon-memory-explorer-route',
        () => explorerRoute,
      );
      jest.doMock('../../canopy-runtime/daemon-routable-caller', () => ({
        isDaemonRoutableCaller: (): boolean => false,
      }));
      ({ createCoreMemoryMaintenanceAdapter: create } = jest.requireActual<
        typeof CoreMemoryMaintenanceAdapter
      >('../../canopy-runtime/core-memory-maintenance-adapter'));
      ({ CanopyOperationError: OperationError } = jest.requireActual<
        typeof RuntimeErrors
      >('@canopy/core-runtime/runtime/errors'));
    });
  });
  afterAll(() => {
    jest.dontMock('../../lib/daemon-memory-consolidation-run-route');
    jest.dontMock('../../lib/daemon-memory-explorer-route');
    jest.dontMock('../../canopy-runtime/daemon-routable-caller');
  });
  beforeEach(() => {
    for (const fn of Object.values(senders)) fn.mockClear();
  });

  // Every in-process path main had; the dispatcher reaches none of them.
  function host(deviceLocal = true): Record<string, jest.Mock> {
    return {
      workspaceExists: jest.fn(() => Promise.resolve(true)),
      isDeviceLocal: jest.fn(() => Promise.resolve(deviceLocal)),
      replaceableFiles: jest.fn(() => Promise.resolve([])),
      listSnapshots: jest.fn(() => Promise.resolve([])),
      consolidateNow: jest.fn(() => Promise.resolve(STATUS)),
      rebuild: jest.fn(() => Promise.resolve('stale')),
      restoreSnapshot: jest.fn(() => Promise.resolve('stale')),
      importSources: jest.fn(() => Promise.resolve([])),
      memoryChanged: jest.fn(() => Promise.resolve()),
      reserve: jest.fn((scope: { scope: string }, kind: 'restore') => {
        const dir = scopeDirOf(scope);
        return Promise.resolve(begin(dir, kind) ? (): void => end(dir) : null);
      }),
    };
  }
  const CALLERS = [
    [
      'App Advisor',
      { principalId: 'local-desktop-user', interfaceKind: 'mcp' },
    ],
    ['a Remote Control device', { principalId: 'rc-device-1' }],
  ] as const;
  const REVISION = 'e'.repeat(64);
  type Instruction = (params: unknown, context: unknown) => Promise<unknown>;
  function instruction(
    adapter: ReturnType<typeof create>,
    operation: string,
  ): Instruction {
    const run = (adapter.instructions as Record<string, unknown> | undefined)?.[
      operation
    ];
    if (typeof run !== 'function') throw new Error(`No ${operation}`);
    return run as Instruction;
  }
  const context = (caller: unknown, key: string): unknown => ({
    requestId: key,
    metadata: { idempotencyKey: key },
    signal: new AbortController().signal,
    caller,
  });
  const inProcessUntouched = (h: Record<string, jest.Mock>): void => {
    expect(h.consolidateNow).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.restoreSnapshot).not.toHaveBeenCalled();
    expect(h.replaceableFiles).not.toHaveBeenCalled();
  };
  /** The route's fallback: never runs in process, refuses unavailable/never. */
  async function expectNoFallback(calls: unknown[][]): Promise<void> {
    expect(calls).toHaveLength(1);
    expect(calls[0]?.at(-1)).toBe(true);
    const fallback = calls[0]?.at(-2);
    if (typeof fallback !== 'function') throw new Error('No fallback');
    await expect((fallback as () => Promise<unknown>)()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
  }

  it.each(CALLERS)(
    'sends a consolidate, rebuild and restore from %s to the daemon with its key, fail closed, never in process',
    async (_who, caller) => {
      const h = host();
      const adapter = create(h as never);
      await expect(
        instruction(adapter, 'core.memory.consolidation.run')(
          {
            target: { scope: 'workspace', workspaceId: 'ws-1' },
            _meta: { idempotencyKey: 'run-1' },
          },
          context(caller, 'run-1'),
        ),
      ).resolves.toEqual(STATUS);
      const runs = runRoute.consolidateMemoryInDaemon.mock.calls as unknown[][];
      expect(runs[0]?.slice(0, 2)).toEqual([
        { scope: 'workspace', workspaceId: 'ws-1' },
        { idempotencyKey: 'run-1', replica: false },
      ]);
      await expectNoFallback(runs);

      await expect(
        instruction(adapter, 'core.memory.consolidation.rebuild')(
          {
            target: { scope: 'user' },
            expectedRevision: REVISION,
            _meta: { idempotencyKey: 'rebuild-1' },
          },
          context(caller, 'rebuild-1'),
        ),
      ).resolves.toEqual(REBUILT);
      const rebuilds = runRoute.rebuildMemoryInDaemon.mock.calls as unknown[][];
      expect(rebuilds[0]?.slice(0, 2)).toEqual([
        { scope: 'user' },
        {
          expectedRevision: REVISION,
          idempotencyKey: 'rebuild-1',
          replica: false,
        },
      ]);
      await expectNoFallback(rebuilds);

      await expect(
        instruction(adapter, 'core.memory.snapshot.restore')(
          {
            target: { scope: 'user' },
            snapshotId: 'snap-0',
            expectedRevision: REVISION,
            _meta: { idempotencyKey: 'restore-1' },
          },
          context(caller, 'restore-1'),
        ),
      ).resolves.toEqual(RESTORED);
      const restores = explorerRoute.restoreMemorySnapshotInDaemon.mock
        .calls as unknown[][];
      expect(restores[0]?.slice(0, 2)).toEqual([
        { scope: 'user' },
        {
          snapshotId: 'snap-0',
          expectedRevision: REVISION,
          idempotencyKey: 'restore-1',
        },
      ]);
      await expectNoFallback(restores);
      // The windows hear each daemon change.
      expect(h.memoryChanged).toHaveBeenCalledTimes(3);
      inProcessUntouched(h);
    },
  );

  it('binds an account replica run to the daemon as a replica', async () => {
    const h = host(false);
    await instruction(create(h as never), 'core.memory.consolidation.run')(
      { target: { scope: 'user' }, _meta: { idempotencyKey: 'replica-1' } },
      context(CALLERS[1][1], 'replica-1'),
    );
    expect(
      (runRoute.consolidateMemoryInDaemon.mock.calls as unknown[][])[0]?.[1],
    ).toEqual({ idempotencyKey: 'replica-1', replica: true });
    inProcessUntouched(h);
  });

  it.each([
    ['core.memory.consolidation.run', 'consolidateMemoryInDaemon'],
    ['core.memory.consolidation.rebuild', 'rebuildMemoryInDaemon'],
    ['core.memory.snapshot.restore', 'restoreMemorySnapshotInDaemon'],
  ] as const)(
    'outage: %s refuses as unavailable, never retried, with nothing run in process',
    async (operation, sender) => {
      const h = host();
      const adapter = create(h as never);
      senders[sender].mockRejectedValueOnce(
        new OperationError({
          kind: 'unavailable',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          retry: { kind: 'same_request' },
        }),
      );
      const refused: unknown = await instruction(adapter, operation)(
        {
          target: { scope: 'user' },
          snapshotId: 'snap-0',
          expectedRevision: REVISION,
          _meta: { idempotencyKey: `${operation}:outage` },
        },
        context(CALLERS[1][1], `${operation}:outage`),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OperationError);
      expect(
        (refused as InstanceType<typeof OperationError>).payload,
      ).toMatchObject({ kind: 'unavailable', retry: { kind: 'never' } });
      expect(senders[sender]).toHaveBeenCalledTimes(1);
      expect(h.memoryChanged).not.toHaveBeenCalled();
      inProcessUntouched(h);
    },
  );

  // Review Run 3 (2): a dispatcher write enters the reservation an IPC
  // rebuild holds, so a restore never overlaps a rebuild's drain.
  it.each([
    [
      'core.memory.snapshot.restore',
      'restoreMemorySnapshotInDaemon',
      {
        status: 'skipped',
        reason: 'already-running',
        previousSnapshotId: null,
      },
    ],
    [
      'core.memory.consolidation.rebuild',
      'rebuildMemoryInDaemon',
      {
        status: 'skipped',
        reason: 'already-running',
        snapshotId: null,
        restoredInboxNotes: 0,
        restoredImports: 0,
        runs: 0,
        consolidation: { ...STATUS, running: true },
      },
    ],
    [
      'core.memory.consolidation.run',
      'consolidateMemoryInDaemon',
      { ...STATUS, running: true },
    ],
  ] as const)(
    'mixed entry points: %s while an IPC rebuild holds the scope answers busy and sends nothing',
    async (operation, sender, busy) => {
      const h = host();
      const dir = scopeDirOf({ scope: 'user' });
      expect(begin(dir, 'rebuild')).toBe(true);
      try {
        await expect(
          instruction(create(h as never), operation)(
            {
              target: { scope: 'user' },
              snapshotId: 'snap-0',
              expectedRevision: REVISION,
              _meta: { idempotencyKey: `${operation}:busy` },
            },
            context(CALLERS[1][1], `${operation}:busy`),
          ),
        ).resolves.toEqual(busy);
        expect(senders[sender]).not.toHaveBeenCalled();
        expect(h.memoryChanged).not.toHaveBeenCalled();
        inProcessUntouched(h);
      } finally {
        end(dir);
      }
      // The IPC rebuild never lost its reservation to the refused write.
      expect(begin(dir, 'rebuild')).toBe(true);
      end(dir);
    },
  );

  it('holds the shared reservation across the daemon write and releases it after', async () => {
    const h = host();
    const dir = scopeDirOf({ scope: 'user' });
    let heldDuringSend = false;
    explorerRoute.restoreMemorySnapshotInDaemon.mockImplementationOnce(() => {
      heldDuringSend = !begin(dir, 'rebuild');
      return Promise.resolve(RESTORED);
    });
    await expect(
      instruction(create(h as never), 'core.memory.snapshot.restore')(
        {
          target: { scope: 'user' },
          snapshotId: 'snap-0',
          expectedRevision: REVISION,
          _meta: { idempotencyKey: 'restore-held' },
        },
        context(CALLERS[0][1], 'restore-held'),
      ),
    ).resolves.toEqual(RESTORED);
    expect(heldDuringSend).toBe(true);
    expect(h.reserve).toHaveBeenCalledWith({ scope: 'user' }, 'restore');
    expect(begin(dir, 'rebuild')).toBe(true);
    end(dir);
  });

  it('still refuses a Bot target before anything is sent', async () => {
    const h = host();
    await expect(
      instruction(create(h as never), 'core.memory.consolidation.run')(
        {
          target: { scope: 'bot', botId: 'bot_01j9x5m2k8p3q7r4s6t9v0w1x2' },
          _meta: { idempotencyKey: 'bot-1' },
        },
        context(CALLERS[0][1], 'bot-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    for (const fn of Object.values(senders)) expect(fn).not.toHaveBeenCalled();
    inProcessUntouched(h);
  });
});
