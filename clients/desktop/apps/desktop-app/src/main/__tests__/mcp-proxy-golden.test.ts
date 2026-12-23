/**
 * CAN-9911: `core.catalog.mcpServer.proxy.getState` and `applyPort` on
 * core-daemon, which owns the `mcpProxyPort` preference and every port
 * decision, while Electron main keeps the loopback listener and answers the
 * daemon's `core.catalog.mcpServer.proxyHost.*` requests. Covers main's real
 * route and responder against a real daemon dispatcher composed from the
 * daemon module: schema validation at the boundary, today's port order and
 * rollback, the lost-reply outcome, the proven-peer gate on the channel, and
 * the fail-closed route.
 */

jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: jest.fn().mockResolvedValue({ mcpProxyPort: 4321 }),
  writePreferencesFile: jest.fn().mockResolvedValue(undefined),
  // Main's forced-removal host refreshes its preferences after each force.
  syncPreferencesFromAuthority: jest.fn().mockResolvedValue(undefined),
  updatePreferencesFile: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../mcp/http-proxy-service', () => ({
  getMcpHttpProxyService: jest.fn(),
}));

// Loaded up front, as the suite always has: later suites' first dynamic
// imports would otherwise compile it inside their 5 s test budget.
import '@canopy/core-runtime';
import type {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CATALOG_GRANTS,
  CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  MCP_PROXY_HOST_PEER_GRANT,
  type CanopyCallerDescriptor,
  type McpProxyState,
} from '@canopy/protocol/canopy-core';
import { readPreferencesFile } from '../lib/preferences-store';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { createMcpProxyHostResponder } from '../mcp/mcp-proxy-host-responder';
import type * as McpProxyRoute from '../lib/daemon-mcp-proxy-route';
import type * as SkillWriteRoute from '../lib/daemon-skill-write-route';
import type * as McpProxyPortModule from '../../../../core-daemon/src/mcp-proxy-port';

import type * as S14CoreClient from '@canopy/core-client';
import type * as S14CoreRuntime from '@canopy/core-runtime';
import type * as S14ConfigPaths from '@canopy/execution-engine/pipelines/config-paths';
import type * as S14McpTypes from '@canopy/execution-engine/types/mcp-servers';
import type * as S14Protocol from '@canopy/protocol/canopy-core';
import type * as S14Plugins from '@canopy/protocol/plugins';
import type * as SharedTemplateIpc from '../ipc/app-error-rejection';
import type * as S14Connection from '../canopy-runtime/electron-daemon-connection';
import type * as S14DaemonModule from '../../../../core-daemon/src/mcp-harness-installs';
import type * as T14DaemonMcpServers from '../../../../core-daemon/src/mcp-servers';
import type * as T14StagingPort from '../../../../core-daemon/src/mcp-harness-staging-port';
import type * as S14Route from '../lib/daemon-mcp-harness-install-route';
import type * as S14CuratedRoute from '../lib/daemon-mcp-curated-route';
import type { createCoreMcpAccountAdapter } from '../canopy-runtime/core-mcp-account-adapter';
import type { createDaemonMcpAccountOps } from '../../../../core-daemon/src/mcp-account-ops';
import type * as S711apAccountRoute from '../lib/daemon-mcp-account-route';
import type * as McpAcctClient from '../canopy-cloud/client';
import type * as S711apServerRoute from '../lib/daemon-mcp-server-route';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { SHARED_WORKSPACE_TEMPLATE_API_VERSION } from '@canopy/protocol';
import {
  MCP_HARNESS_STAGE_LEASE_TTL_MS,
  type CatalogBlueprintEntry,
} from '@canopy/protocol/canopy-core';
import type * as BlueprintRouteModule from '../lib/daemon-blueprint-catalog-route';
import type * as BlueprintSeedModule from '../lib/curated-blueprint-seed';
import type * as S14CatalogSourceRoute from '../lib/daemon-catalog-source-route';
import type * as S14Paths from '../lib/paths';
import type * as S14HarnessInstalls from '../mcp/harness-installs';
import type * as S14McpRemovalDispatch from '../canopy-runtime/mcp-removal-dispatch';
import type * as S14ProviderConnectors from '../mcp/provider-connectors';
import type { DaemonMcpRemovalPreferences } from '@canopy/core-runtime/node/catalog/mcp-removal-core';
import type * as W1RemovalHandlers from '@canopy/core-runtime/node/catalog/mcp-removal-handlers';
import type * as Cf10239TokenStore from '../mcp/oauth-token-store';
import type * as Cf10239TokenClient from '../mcp/oauth-client';
import type * as Cf10239Daemon from '@canopy/core-runtime/node/mcp-oauth';
import type * as Fp10371ToolDiscovery from '../mcp/tool-discovery';
import type * as Fp10371AccountRouting from '../mcp/account-routing';
import type * as Fp10371McpConnections from '../canopy-cloud/mcp-connections';
import type * as Fp10371Preferences from '../lib/preferences-store';
import type * as Ov10799Resolver from '../plugins/plugin-resolver';
import type * as Ov10799Inventory from '../plugins/mcp-inventory';
import type * as Ov10799HostedFeatures from '../local-only/hosted-features';
import { spawn } from 'node:child_process';
import * as s14Fs from 'node:fs';
import * as s14FsPromises from 'node:fs/promises';
import * as s14Os from 'node:os';
import * as s14Path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MCP_SERVER_CHANNELS as S14_MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import {
  CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  McpHarnessStagingFactsSchema,
  mcpRemovalSavesHeldDetails,
} from '@canopy/protocol/canopy-core';
import { relayAllows } from '../canopy-runtime/renderer-relay/surface-allowlist';
import { createCoreMcpHarnessInstallHandlers as d2aHarnessInstallHandlers } from '@canopy/core-runtime/node/catalog/mcp-harness-install-handlers';
import { createPortableMcpHarnessStagers as t14CreatePortableMcpHarnessStagers } from '@canopy/desktop-shared/node/mcp/harness-stagers';
import {
  buildOpenCodeMcpServers as t14BuildOpenCodeMcpServers,
  getOpenCodeMcpBaseEnv as t14GetOpenCodeMcpBaseEnv,
} from '@canopy/desktop-shared/node/opencode/mcp-servers';
import { resolveBundledBinary as t14ResolveBundledBinary } from '@canopy/execution-engine/pipelines/config-paths';
import { registerPluginHarnessInstallDaemonSuite } from '../plugins/__tests__/plugin-harness-install-daemon-suite';

// Each isolated MCP registry needs its own handlers and token store. Reuse
// the real wire schemas so each forced-removal case doesn't retain another
// copy of the entire protocol graph through both import paths.
const protocol = jest.requireActual<typeof S14Protocol>(
  '@canopy/protocol/canopy-core',
);
const protocolCore = jest.requireActual<object>(
  '@canopy/protocol/canopy-core/core',
);
jest.doMock('@canopy/protocol/canopy-core', () => protocol);
jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);

const caller: CanopyCallerDescriptor = {
  principalId: 'test-user',
  clientInstanceId: 'test-instance',
  authorityId: 'test-authority',
  interfaceKind: 'desktop',
  grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
};

/** Main's proxy service, for the suites that register main's MCP handlers. */
function mockProxy(
  overrides: Partial<Record<string, jest.Mock>> = {},
): Record<string, jest.Mock> {
  const proxy = {
    setPreferredPort: jest.fn(),
    getState: jest.fn().mockReturnValue({ port: 4321, status: 'stopped' }),
    isRunning: jest.fn().mockReturnValue(false),
    assertPortAvailable: jest.fn().mockResolvedValue(undefined),
    updatePort: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  jest
    .mocked(getMcpHttpProxyService)
    .mockReturnValue(
      proxy as unknown as ReturnType<typeof getMcpHttpProxyService>,
    );
  return proxy;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(readPreferencesFile).mockResolvedValue({
    mcpProxyPort: 4321,
  } as Awaited<ReturnType<typeof readPreferencesFile>>);
});

/**
 * CAN-9911 L5: the core daemon's Installed Items uninstall, in process, on
 * main's own uninstall session for the length of `run`.
 */
async function withInstalledItemDaemon<T>(
  attach: (loop: { connection(): Promise<unknown> } | undefined) => void,
  dataDir: () => string,
  reachable: () => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const { installedItemDaemonLoop } =
    await import('./installed-item-daemon-loop');
  const loop = installedItemDaemonLoop({ dataRoot: dataDir, reachable });
  attach(loop);
  try {
    return await run();
  } finally {
    attach(undefined);
    loop.close();
  }
}

describe('core.catalog.mcpServer.proxy on core-daemon over the proxy host channel (CAN-9911)', () => {
  type Platform = 'darwin' | 'linux' | 'win32';
  const LEASE = { leaseId: 'lease-main' };
  const PEER: CanopyCallerDescriptor = {
    principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
    clientInstanceId: 'electron-main:mcp-proxy',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: [
      CATALOG_GRANTS.read,
      CATALOG_GRANTS.write,
      MCP_PROXY_HOST_PEER_GRANT,
    ],
  };
  const state: { platform: Platform; latched: boolean } = {
    platform: 'darwin',
    latched: false,
  };
  const health = {
    setConsumerEnabled: jest.fn(),
    isLatched: (): boolean => state.latched,
  };
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connectionGet = jest.fn<Promise<unknown>, [unknown, unknown]>();
  const warned = jest.fn<void, [string, unknown?]>();
  let route: typeof McpProxyRoute;
  let skillRoute: typeof SkillWriteRoute;
  let connection: typeof S14Connection;
  let portModule: typeof McpProxyPortModule;
  // The route, the daemon module and its dispatcher share one registry.
  let makeDispatcher: typeof createCanopyDispatcher;
  let ClientError: typeof S14CoreClient.CanopyClientError;
  let hostPlatformModule: { hostPlatformOperatingSystem: () => Platform };
  let hostPlatformSpy: jest.SpyInstance | undefined;
  const MOCKED = [
    '../canopy-runtime/electron-daemon-health',
    '../canopy-runtime/electron-daemon-access',
    '../lib/main-process-logging',
    '../lib/paths',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../lib/main-process-logging'),
        logMainProcessWarn: warned,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): typeof health => health,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> => filesContext(),
        getElectronDaemonConnections: (): { get: typeof connectionGet } => ({
          get: connectionGet,
        }),
      }));
      jest.doMock('../lib/paths', () => ({
        ...jest.requireActual<object>('../lib/paths'),
        getDataDir: (): string => '/data',
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }));
      route = await import('../lib/daemon-mcp-proxy-route');
      skillRoute = await import('../lib/daemon-skill-write-route');
      connection = await import('../canopy-runtime/electron-daemon-connection');
      portModule = await import('../../../../core-daemon/src/mcp-proxy-port');
      ({ createCanopyDispatcher: makeDispatcher } =
        await import('@canopy/core-runtime'));
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      hostPlatformModule = await import('@canopy/core-platform');
    });
  });
  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });
  afterEach(() => {
    hostPlatformSpy?.mockRestore();
    route.resetDaemonMcpProxyBridgeForTests();
    skillRoute.resetDaemonSkillWriteBridgeForTests();
  });

  /** Mocks as properties, so assertions never unbind a method. */
  interface FakeListener {
    preferred: number;
    current: number | null;
    getState: () => McpProxyState;
    setPreferredPort: jest.Mock<void, [number]>;
    isRunning: () => boolean;
    assertPortAvailable: jest.Mock<Promise<void>, [number]>;
    updatePort: jest.Mock<Promise<void>, [number]>;
  }

  /** Main's listener as McpHttpProxyService behaves, in memory. */
  function fakeListener(
    options: {
      running?: boolean;
      taken?: ReadonlySet<number>;
      bindFails?: string;
    } = {},
  ): FakeListener {
    const listener: FakeListener = {
      preferred: 4321,
      current: options.running ? 4321 : null,
      getState: (): McpProxyState => ({
        port: listener.current ?? listener.preferred,
        status: listener.current === null ? 'stopped' : 'running',
      }),
      setPreferredPort: jest.fn((port: number): void => {
        listener.preferred = port;
      }),
      isRunning: (): boolean => listener.current !== null,
      assertPortAvailable: jest.fn(
        (port: number): Promise<void> =>
          options.taken?.has(port)
            ? Promise.reject(
                new Error(
                  `MCP proxy port ${String(port)} is already in use. Choose another port.`,
                ),
              )
            : Promise.resolve(),
      ),
      updatePort: jest.fn((port: number): Promise<void> => {
        if (options.bindFails) {
          // The real service rebinds its previous port before throwing.
          return Promise.reject(new Error(options.bindFails));
        }
        listener.current = port;
        listener.preferred = port;
        return Promise.resolve();
      }),
    };
    return listener;
  }

  /** The daemon's preferences document, in memory, recording each save. */
  function fakePreferences(port = 4321): {
    read: jest.Mock;
    update: jest.Mock;
    saved: number[];
  } {
    const doc = { mcpProxyPort: port };
    const saved: number[] = [];
    return {
      saved,
      read: jest.fn(() => Promise.resolve({ ...doc })),
      update: jest.fn(
        async (updater: (latest: typeof doc) => Partial<typeof doc> | null) => {
          const patch = updater({ ...doc });
          if (patch?.mcpProxyPort !== undefined) {
            doc.mcpProxyPort = patch.mcpProxyPort;
            saved.push(patch.mcpProxyPort);
          }
          return Promise.resolve({ ...doc });
        },
      ),
    };
  }

  /**
   * A real daemon dispatcher over the module, and a main session whose
   * client sends to it as the proven peer under one live lease.
   */
  function compose(
    options: {
      preferences?: ReturnType<typeof fakePreferences>;
      listener?: ReturnType<typeof fakeListener>;
      timeoutMs?: number;
      dropReplies?: boolean;
    } = {},
  ): {
    preferences: ReturnType<typeof fakePreferences>;
    listener: ReturnType<typeof fakeListener>;
    daemon: ReturnType<typeof makeDispatcher>;
    port: McpProxyPortModule.DaemonMcpProxyPort;
  } {
    const preferences = options.preferences ?? fakePreferences();
    const listener = options.listener ?? fakeListener();
    const port = portModule.createDaemonMcpProxyPort({
      preferences: () => preferences,
    });
    const daemon = makeDispatcher({
      profile: 'core',
      definitions: port.module.definitions,
      handlers: port.module.handlers,
    });
    route.resetDaemonMcpProxyBridgeForTests(() =>
      createMcpProxyHostResponder({
        listener: () => Promise.resolve(listener),
      }),
    );
    if (options.timeoutMs !== undefined) {
      const send = port.channel.send.bind(port.channel);
      jest
        .spyOn(port.channel, 'send')
        .mockImplementation((method, params, sendOptions) =>
          send(method, params, {
            ...sendOptions,
            timeoutMs: options.timeoutMs,
          }),
        );
    }
    const signal = new AbortController().signal;
    // Like the socket client, a daemon refusal arrives as its payload.
    const wire = <T>(call: Promise<T>): Promise<T> =>
      call.catch((error: { payload: S14Protocol.CanopyErrorPayload }) => {
        throw new ClientError(error.payload);
      });
    connectionGet.mockResolvedValue({
      signal,
      client: {
        signal,
        manifest: { has: (): boolean => true },
        openStream: (name: string, params: unknown) =>
          daemon.openStream(name as never, params, {
            caller: PEER,
            lease: LEASE,
          }),
        query: (name: string, params: unknown) =>
          wire(
            daemon.query(name as never, params as never, {
              caller: PEER,
              lease: LEASE,
            }),
          ),
        instruction: (name: string, params: unknown) =>
          options.dropReplies &&
          name === 'core.catalog.mcpServer.proxyHost.respond'
            ? new Promise(() => undefined)
            : wire(
                daemon.instruction(name as never, params as never, {
                  caller: PEER,
                  lease: LEASE,
                }),
              ),
      },
    });
    return { preferences, listener, daemon, port };
  }

  function handlers(): ReturnType<typeof route.createDaemonMcpProxyHandlers> {
    return route.createDaemonMcpProxyHandlers();
  }

  const context = (): {
    caller: CanopyCallerDescriptor;
    signal: AbortSignal;
    metadata: Record<string, never>;
    markDispatched: jest.Mock;
  } => ({
    caller,
    signal: new AbortController().signal,
    metadata: {},
    markDispatched: jest.fn(),
  });

  async function applyPort(port: number): Promise<unknown> {
    return Promise.resolve(
      handlers().instructions['core.catalog.mcpServer.proxy.applyPort'](
        { port },
        context() as never,
      ),
    ).catch((error: unknown) => error);
  }

  beforeEach(() => {
    hostPlatformSpy = jest
      .spyOn(hostPlatformModule, 'hostPlatformOperatingSystem')
      .mockImplementation((): Platform => state.platform);
    state.platform = 'darwin';
    state.latched = false;
    health.setConsumerEnabled.mockReset();
    filesContext.mockReset().mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    connectionGet.mockReset();
  });

  it('getState prefers the daemon-owned port on main listener and returns its state', async () => {
    const { listener } = compose({ preferences: fakePreferences(5555) });
    await expect(
      handlers().queries['core.catalog.mcpServer.proxy.getState'](
        {},
        context() as never,
      ),
    ).resolves.toEqual({ port: 5555, status: 'stopped' });
    expect(listener.setPreferredPort).toHaveBeenCalledWith(5555);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'applyPort persists the port on the daemon, then prefers it on a stopped listener (%s)',
    async (platform) => {
      state.platform = platform;
      const { preferences, listener } = compose();
      await expect(applyPort(9090)).resolves.toEqual({
        port: 9090,
        status: 'stopped',
      });
      expect(preferences.saved).toEqual([9090]);
      expect(listener.setPreferredPort).toHaveBeenLastCalledWith(9090);
      // Main never writes the preference itself.
      expect(jest.mocked(readPreferencesFile)).not.toHaveBeenCalled();
    },
  );

  it('applyPort rebinds a running listener after persisting', async () => {
    const { preferences, listener } = compose({
      listener: fakeListener({ running: true }),
    });
    await expect(applyPort(9090)).resolves.toEqual({
      port: 9090,
      status: 'running',
    });
    expect(preferences.saved).toEqual([9090]);
    expect(listener.updatePort).toHaveBeenCalledWith(9090);
  });

  it('applyPort leaves preferences alone when the port is taken, keeping the listener message', async () => {
    const { preferences, listener } = compose({
      listener: fakeListener({ taken: new Set([9090]) }),
    });
    const error = await applyPort(9090);
    expect((error as CanopyOperationError).payload).toMatchObject({
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.proxy.portInUse',
      message: 'MCP proxy port 9090 is already in use. Choose another port.',
      retry: { kind: 'never' },
    });
    expect(preferences.saved).toEqual([]);
    expect(listener.setPreferredPort).toHaveBeenLastCalledWith(4321);
  });

  it('applyPort restores the persisted port when the running listener cannot move', async () => {
    const { preferences } = compose({
      listener: fakeListener({ running: true, bindFails: 'listen failed' }),
    });
    const error = await applyPort(9090);
    expect((error as CanopyOperationError).payload).toMatchObject({
      code: 'core.catalog.mcpServer.proxy.portInUse',
      message: 'listen failed',
    });
    expect(preferences.saved).toEqual([9090, 4321]);
  });

  it('applyPort rejects an out-of-range port at the daemon schema boundary', async () => {
    const { daemon, listener, preferences } = compose();
    await expect(
      daemon.instruction(
        'core.catalog.mcpServer.proxy.applyPort' as never,
        { port: 70000 } as never,
        { caller: PEER, lease: LEASE },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(listener.assertPortAvailable).not.toHaveBeenCalled();
    expect(preferences.saved).toEqual([]);
  });

  it('a lost port check reply changes nothing and may be retried', async () => {
    const { preferences, listener } = compose({
      dropReplies: true,
      timeoutMs: 50,
    });
    const error = await applyPort(9090);
    expect((error as CanopyOperationError).payload).toMatchObject({
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.proxy.unavailable',
      retry: { kind: 'same_request' },
    });
    // The check is a read: nothing was persisted or bound.
    expect(preferences.saved).toEqual([]);
    expect(listener.updatePort).not.toHaveBeenCalled();
  });

  it('a bind reply lost after the preference was saved keeps the new preference and is never retried', async () => {
    const preferences = fakePreferences();
    const listener = fakeListener();
    const { port } = compose({ preferences, listener });
    // Main stops answering only once the bind went out.
    const send = port.channel.send.bind(port.channel);
    const sent = jest
      .spyOn(port.channel, 'send')
      .mockImplementation((method, params, sendOptions) =>
        method === 'bindPort'
          ? Promise.resolve({ ok: false, reason: 'outcomeUnknown' })
          : send(method, params, sendOptions),
      );
    const error = await applyPort(9090);
    expect((error as CanopyOperationError).payload).toMatchObject({
      code: 'core.catalog.mcpServer.proxy.unavailable',
      retry: { kind: 'never' },
    });
    expect(preferences.saved).toEqual([9090]);
    expect(
      sent.mock.calls.filter(([method]) => method === 'bindPort'),
    ).toHaveLength(1);
  });

  it('only the proven peer under a live lease binds the host channel, once', async () => {
    const { daemon, port } = compose();
    /** `open` while bound; else the refusal kind, at open or as its end. */
    const opened = async (
      who: CanopyCallerDescriptor,
      lease?: typeof LEASE,
    ): Promise<{ outcome: string; close: () => void }> => {
      try {
        const handle = await daemon.openStream(
          'core.catalog.mcpServer.proxyHost.requests' as never,
          {} as never,
          { caller: who, ...(lease && { lease }) },
        );
        const outcome = await new Promise<string>((resolve) => {
          handle.onFrame(
            (frame: {
              kind: string;
              error?: { kind: string } | null;
            }): void => {
              if (frame.kind === 'end') resolve(frame.error?.kind ?? 'ended');
            },
          );
          setTimeout(() => resolve('open'), 50);
        });
        return { outcome, close: () => handle.close() };
      } catch (error) {
        return {
          outcome: (error as CanopyOperationError).payload.kind,
          close: () => undefined,
        };
      }
    };
    const window: CanopyCallerDescriptor = {
      ...PEER,
      principalId: 'window-principal',
      grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
    };
    expect((await opened(window, LEASE)).outcome).toBe('permission_denied');
    expect((await opened(PEER)).outcome).toBe('permission_denied');
    const first = await opened(PEER, LEASE);
    expect(first.outcome).toBe('open');
    expect((await opened(PEER, LEASE)).outcome).toBe('failed_precondition');
    // Its lease ends: the responder goes, and nothing waits on it.
    port.channel.leaseEnded(LEASE.leaseId);
    await expect(
      port.channel.send('checkPort', { port: 9090 }, { parentId: 1 }),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    first.close();
  });

  it('the port operations refuse a caller without the peer grant', async () => {
    const { daemon, listener } = compose();
    await expect(
      daemon.query(
        'core.catalog.mcpServer.proxy.getState' as never,
        {},
        {
          caller: { ...PEER, grants: [CATALOG_GRANTS.read] },
          lease: LEASE,
        },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(listener.setPreferredPort).not.toHaveBeenCalled();
  });

  it('fails closed before sending when the daemon is latched or on another data root', async () => {
    compose();
    state.latched = true;
    const latched = await applyPort(9090);
    expect((latched as CanopyOperationError).payload).toMatchObject({
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.proxy.unavailable',
    });
    state.latched = false;
    filesContext.mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/other',
    });
    const otherRoot = await applyPort(9090);
    expect((otherRoot as CanopyOperationError).payload).toMatchObject({
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.proxy.unavailable',
    });
    expect(connectionGet).not.toHaveBeenCalled();
  });

  it("main's registered mcp-servers:get-proxy-state and mcp-servers:apply-proxy-port handlers send core.catalog.mcpServer.proxy.getState and core.catalog.mcpServer.proxy.applyPort to the daemon", async () => {
    const { preferences, listener } = compose({
      preferences: fakePreferences(5555),
    });
    type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const registered = new Map<string, Handler>();
    const sent: string[] = [];
    const daemonOps = handlers();
    const MOCKS = [
      '../ipc/register',
      '../canopy-runtime/desktop-runtime-access',
    ];
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: Handler): unknown =>
          registered.set(channel, handler),
      }));
      // Main's dispatcher hands both operations to the catalog adapter's
      // daemon route, as core-catalog-adapter.ts composes it.
      jest.doMock('../canopy-runtime/desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): unknown => ({
          query: (name: string, params: object): unknown => {
            sent.push(name);
            return daemonOps.queries['core.catalog.mcpServer.proxy.getState'](
              params,
              context() as never,
            );
          },
          instruction: (name: string, params: { port: number }): unknown => {
            sent.push(name);
            return daemonOps.instructions[
              'core.catalog.mcpServer.proxy.applyPort'
            ](params, context() as never);
          },
        }),
      }));
      mockProxy({
        setWindowAccessor: jest.fn(),
        setBroadcastHandlers: jest.fn(),
        refreshPreferredPortStatus: jest.fn(),
      });
      const { registerMcpServerHandlers } = await import('../ipc/mcp-servers');
      registerMcpServerHandlers(() => null);
    });
    for (const name of MOCKS) jest.dontMock(name);
    const event = { sender: { id: 1 } };
    const getState = registered.get(S14_MCP_SERVER_CHANNELS.GET_PROXY_STATE);
    const applyPort = registered.get(S14_MCP_SERVER_CHANNELS.APPLY_PROXY_PORT);
    expect(S14_MCP_SERVER_CHANNELS.GET_PROXY_STATE).toBe(
      'mcp-servers:get-proxy-state',
    );
    expect(S14_MCP_SERVER_CHANNELS.APPLY_PROXY_PORT).toBe(
      'mcp-servers:apply-proxy-port',
    );
    await expect(getState?.(event)).resolves.toEqual({
      port: 5555,
      status: 'stopped',
    });
    await expect(applyPort?.(event, 9090)).resolves.toEqual({
      port: 9090,
      status: 'stopped',
    });
    // The IPC range check refuses before anything is sent.
    await expect(applyPort?.(event, 70000)).rejects.toThrow(
      'Port must be an integer between 1 and 65535.',
    );
    expect(sent).toEqual([
      'core.catalog.mcpServer.proxy.getState',
      'core.catalog.mcpServer.proxy.applyPort',
    ]);
    expect(preferences.saved).toEqual([9090]);
    expect(listener.setPreferredPort).toHaveBeenLastCalledWith(9090);
  });

  /**
   * Main's real connection service over one fake daemon socket, with the
   * clock faked: the lease renews every 15 s and waits 30 s for each reply.
   */
  async function bridged(
    open: () => unknown,
    renew: (closed: Promise<never>) => Promise<never>,
  ): Promise<{
    readonly unsubscribed: jest.Mock;
    readonly handleClosed: jest.Mock;
    readonly socket: AbortSignal;
    readonly dispose: () => Promise<void>;
  }> {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    const socket = new AbortController();
    const closed = new Promise<never>((_resolve, reject) => {
      socket.signal.addEventListener('abort', () =>
        reject(
          new ClientError({
            kind: 'cancelled',
            message: 'The connection closed.',
            retry: { kind: 'never' },
          }),
        ),
      );
    });
    closed.catch(() => undefined);
    const unsubscribed = jest.fn();
    const handleClosed = jest.fn();
    const opened = jest.fn(() =>
      Promise.resolve({
        onFrame: () => unsubscribed,
        close: handleClosed,
      }),
    );
    const client = {
      identity: { authorityId: 'local', profile: 'interface' },
      signal: socket.signal,
      manifest: { has: (): boolean => true },
      openStream: opened,
      query: (): Promise<unknown> =>
        Promise.resolve({ port: 4321, status: 'stopped' }),
      instruction: (name: string): Promise<unknown> =>
        name === 'core.client.lease.renew'
          ? renew(closed)
          : Promise.resolve({
              leaseId: 'lease-main',
              revision: 1,
              renewAfterMs: 15_000,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
      close: (): Promise<void> => {
        socket.abort();
        return Promise.resolve();
      },
    };
    const service = connection.createElectronDaemonConnectionService<never>({
      enabled: true,
      authorityId: 'local',
      attach: () => Promise.resolve(client as never),
    });
    connectionGet.mockImplementation((who, owner) =>
      service.get(who as CanopyCallerDescriptor, owner as AbortSignal),
    );
    await Promise.resolve(open()).catch(() => undefined);
    expect(opened).toHaveBeenCalledTimes(1);
    return {
      unsubscribed,
      handleClosed,
      socket: socket.signal,
      dispose: () => service.dispose(),
    };
  }

  const LEASE_LOST = 'Background service lease lost';
  const openMcpBridge = (): unknown =>
    handlers().queries['core.catalog.mcpServer.proxy.getState'](
      {},
      context() as never,
    );
  const openSkillBridge = (): unknown =>
    skillRoute
      .createDaemonSkillCatalogWriteHandlers()
      ['core.catalog.skill.updates.check']({} as never, context() as never);

  // An error thrown inside the abort surfaces as an uncaught exception, which
  // fails the test and, in the app, ends main (#15454).
  it.each([
    ['MCP proxy', openMcpBridge],
    ['skill write', openSkillBridge],
  ])(
    'a lease a stalled daemon never renews closes the open %s bridge without throwing, and logs why it was lost',
    async (_name, open) => {
      const bridge = await bridged(open, (closed) => closed);
      try {
        await jest.advanceTimersByTimeAsync(44_000);
        expect(bridge.socket.aborted).toBe(false);
        expect(bridge.unsubscribed).not.toHaveBeenCalled();
        expect(warned).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
        expect(bridge.unsubscribed).toHaveBeenCalledTimes(1);
        expect(bridge.handleClosed).toHaveBeenCalledTimes(1);
        expect(bridge.socket.aborted).toBe(true);
        expect(warned.mock.calls).toEqual([
          [
            LEASE_LOST,
            {
              kind: 'deadline_exceeded',
              socketOpen: true,
              sinceRenewedMs: 45_000,
              inFlight: 'renew',
              inFlightMs: 30_000,
              mainBlockedMs: 0,
            },
          ],
        ]);
      } finally {
        await bridge.dispose();
        jest.useRealTimers();
      }
    },
  );

  it('the lost lease line tells a blocked main process from a refused renewal', async () => {
    let blockedFor = 0;
    const blocked = await bridged(openMcpBridge, (closed) => closed);
    const now = performance.now.bind(performance);
    const clock = jest
      .spyOn(performance, 'now')
      .mockImplementation(() => now() + blockedFor);
    try {
      await jest.advanceTimersByTimeAsync(20_000);
      // The clock moves on while no timer runs, as when main is blocked.
      blockedFor = 35_000;
      await jest.advanceTimersByTimeAsync(25_000);
      expect(warned.mock.calls).toEqual([
        [
          LEASE_LOST,
          expect.objectContaining({
            inFlight: 'renew',
            inFlightMs: 65_000,
            mainBlockedMs: 35_000,
          }),
        ],
      ]);
    } finally {
      clock.mockRestore();
      await blocked.dispose();
      jest.useRealTimers();
    }

    warned.mockClear();
    route.resetDaemonMcpProxyBridgeForTests();
    const refused = await bridged(openMcpBridge, () =>
      Promise.reject(
        new ClientError({
          kind: 'conflict',
          code: 'core.client.lease.revisionConflict',
          message: 'The lease revision changed.',
          retry: { kind: 'after_refresh', resource: 'core.client.lease' },
        }),
      ),
    );
    try {
      await jest.advanceTimersByTimeAsync(15_000);
      expect(warned.mock.calls).toEqual([
        [
          LEASE_LOST,
          {
            kind: 'conflict',
            code: 'core.client.lease.revisionConflict',
            socketOpen: true,
            sinceRenewedMs: 15_000,
          },
        ],
      ]);
      expect(refused.unsubscribed).toHaveBeenCalledTimes(1);
    } finally {
      await refused.dispose();
      jest.useRealTimers();
    }
  });

  it('every host is selected, Windows included', () => {
    expect(route.DAEMON_MCP_PROXY_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('only ports, the status, the refresh time, the lock and a screened message cross to the daemon', async () => {
    const replies: unknown[] = [];
    const responder = createMcpProxyHostResponder({
      listener: () =>
        Promise.resolve({
          ...fakeListener(),
          assertPortAvailable: () =>
            Promise.reject(
              new Error(
                'Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
              ),
            ),
        }),
    });
    await responder.handle(
      {
        parentId: 1,
        requestId: 1,
        deadlineAtMs: Date.now() + 10_000,
        method: 'checkPort',
        params: { port: 9090 },
      },
      (reply) => {
        replies.push(reply);
        return Promise.resolve();
      },
    );
    expect(replies).toEqual([
      {
        parentId: 1,
        requestId: 1,
        method: 'checkPort',
        ok: false,
        reason: 'portInUse',
        message: 'Could not apply MCP proxy port.',
      },
    ]);
  });
});

describe('device MCP removal inspection on the daemon (CAN-9911 T15a)', () => {
  it('mcpServers.inspectRemoval invokes mcp-servers:inspect-removal with only the exact device id', async () => {
    const invoke = jest.fn().mockResolvedValue(undefined);
    jest.doMock('../../preload/ipc-router', () => ({
      ipcRenderer: { invoke },
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { createMcpServersAPI } =
          await import('../../preload/api/mcp-servers-api');
        const mcpServers = createMcpServersAPI();
        await mcpServers.inspectRemoval({ serverId: 'abc' });
        expect(invoke.mock.calls).toEqual([
          ['mcp-servers:inspect-removal', { serverId: 'abc' }],
        ]);
      });
    } finally {
      jest.dontMock('../../preload/ipc-router');
    }
  });

  it('pins exact bytes on the daemon, keeps the owner fence on main, and clears sign-ins only after custody (CAN-10223)', async () => {
    const { McpConfigRepository, mcpConfigDisk } =
      await import('../mcp/config-repository');
    const { runForcedRemoval } = await import('../mcp/forced-removal');
    const { createDaemonMcpRemovalHost } =
      await import('@canopy/core-runtime/node/catalog/mcp-removal-core');
    const { McpServerDiskRepository } =
      await import('@canopy/core-runtime/node/catalog/mcp-servers');
    const { createMcpRemovalEvidenceDiskHost } =
      await import('@canopy/core-runtime/node/catalog/mcp-removal-evidence-disk');
    const { MCP_REMOVAL_GRANT } = await import('@canopy/protocol/canopy-core');
    const {
      hostPlatformServices,
      createPlatformEndpointServices,
      hostPlatformOperatingSystem,
    } = await import('@canopy/core-platform');
    const secureFiles = hostPlatformServices(
      createPlatformEndpointServices(hostPlatformOperatingSystem()),
    ).secureFiles;
    const dataRoot = await s14FsPromises.realpath(
      await s14FsPromises.mkdtemp(s14Path.join(s14Os.tmpdir(), 'inspect-')),
    );
    const dir = s14Path.join(dataRoot, 'mcp-servers');
    const index = (): string => s14Path.join(dir, 'index.json');
    const server = (id: string): string =>
      s14Path.join(dir, `server-${id}.json`);
    // The daemon's repository and removal host, as core-daemon composes them.
    const daemonRepository: InstanceType<typeof McpServerDiskRepository> =
      new McpServerDiskRepository(dataRoot, {
        removalEvidence: createMcpRemovalEvidenceDiskHost({
          dataRoot,
          serverPath: (id) => daemonRepository.serverPath(id),
          secureFiles,
        }),
      });
    const host = createDaemonMcpRemovalHost({
      repository: daemonRepository,
      readPendingUninstallServerIds: () =>
        Promise.resolve({ serverIds: new Set<string>(), incomplete: false }),
    });
    const peer: CanopyCallerDescriptor = {
      ...caller,
      grants: ['core.catalog.read', MCP_REMOVAL_GRANT],
    };
    let owner = 'device-a/account-a';
    const repository = new McpConfigRepository(
      { index, server },
      mcpConfigDisk,
      undefined,
      undefined,
      {
        read: (serverId): ReturnType<typeof host.inspect> =>
          host.inspect({ serverId }, peer),
        owner: (): string => owner,
      },
    );
    const steps: string[] = [];
    const clearCredentials = jest.fn((serverId: string): Promise<void> => {
      steps.push(`clear:${serverId}`);
      return Promise.resolve();
    });
    const forced = {
      repository,
      daemon: {
        // Like main's route: `admit` runs just before the send.
        force: async (
          request: Parameters<typeof host.force>[0],
          admit?: () => Promise<boolean>,
        ): ReturnType<typeof host.force> => {
          if (admit && !(await admit()))
            return {
              serverId: request.serverId,
              status: 'refused',
              custody: false,
              credentials: false,
              index: 'pending',
              code: 'state_changed',
            };
          steps.push('force');
          return host.force(request, peer);
        },
        confirmCredentials: (request: {
          serverId: string;
          recoveryId: string;
        }): ReturnType<typeof host.force> => {
          steps.push('confirm');
          if (!host.confirmCredentials) throw new Error('no confirm step');
          return host.confirmCredentials(request, peer);
        },
      },
      clearCredentials,
      removed: jest.fn(() => Promise.resolve()),
      warn: jest.fn(),
      refreshPreferences: jest.fn(() => Promise.resolve()),
    };
    const inspect = (): ReturnType<typeof repository.inspectRemoval> =>
      repository.inspectRemoval('abc');
    const force = (
      inspectedState: string,
    ): ReturnType<typeof runForcedRemoval> =>
      runForcedRemoval(forced, {
        serverId: 'abc',
        mode: 'preserve-evidence',
        inspectedState,
      });
    const refused = {
      serverId: 'abc',
      status: 'refused',
      custody: false,
      credentials: false,
      index: 'pending',
      code: 'state_changed',
    };
    try {
      await s14FsPromises.mkdir(dir);
      await s14FsPromises.writeFile(index(), '{"version":1,"servers":[]}');
      const first = await inspect();
      expect(first).toMatchObject({
        target: 'absent',
        index: 'valid',
        scope: 'preserve-evidence',
      });
      expect(first).not.toHaveProperty('statePin');
      // Same classification, different bytes. The earlier UUID cannot authorize it.
      await s14FsPromises.appendFile(index(), ' ');
      await expect(force(first.inspectedState)).resolves.toEqual(refused);
      const second = await inspect();
      await s14FsPromises.writeFile(server('abc'), 'broken');
      await expect(force(second.inspectedState)).resolves.toEqual(refused);
      const pending = inspect();
      owner = 'device-a/account-a/changed-selection';
      await expect(pending).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpServer.inspectionUnavailable' },
      });
      steps.length = 0;
      for (const next of ['device-a/account-b', 'device-b/account-b']) {
        const { inspectedState } = await inspect();
        owner = next;
        await expect(force(inspectedState)).resolves.toEqual(refused);
      }
      // Main's owner fence refuses before the daemon is asked.
      expect(steps).toEqual([]);
      expect((await s14FsPromises.readdir(dir)).sort()).toEqual([
        'index.json',
        'server-abc.json',
      ]);
      // A force refused while preference saves are held still spends its
      // inspection: once saves resume, the same pin cannot be replayed.
      let savesHeld = true;
      const heldHost = createDaemonMcpRemovalHost({
        repository: daemonRepository,
        preferences: () => ({
          read: (): ReturnType<DaemonMcpRemovalPreferences['read']> =>
            Promise.resolve({
              authority: 'ok',
              preferences: {
                pendingInstalledItemUninstalls: [
                  { target: { kind: 'mcp-server', serverId: 'abc' }, refs: [] },
                ],
              },
            }),
          admitWrite: (): void => {
            if (savesHeld) throw new Error('Preference saves are held.');
          },
          update: (): Promise<void> => Promise.resolve(),
        }),
      });
      const heldPin = await heldHost.inspect({ serverId: 'abc' }, peer);
      const heldForce = (): ReturnType<typeof heldHost.force> =>
        heldHost.force(
          {
            serverId: 'abc',
            mode: 'preserve-evidence',
            inspectedState: heldPin.inspectedState,
          },
          peer,
        );
      await expect(heldForce()).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpServer.removalUnavailable' },
      });
      savesHeld = false;
      await expect(heldForce()).resolves.toEqual(refused);
      expect((await s14FsPromises.readdir(dir)).sort()).toEqual([
        'index.json',
        'server-abc.json',
      ]);
      // An unchanged inspection: daemon custody, one token clear, confirm.
      const current = await inspect();
      const complete = await force(current.inspectedState);
      const anyRecoveryId: unknown = expect.stringMatching(/^[0-9a-f-]{36}$/);
      expect(complete).toEqual({
        serverId: 'abc',
        status: 'complete',
        recoveryId: anyRecoveryId,
        custody: true,
        credentials: true,
        index: 'complete',
      });
      expect(steps).toEqual(['force', 'clear:abc', 'confirm']);
      expect(clearCredentials).toHaveBeenCalledTimes(1);
      expect(forced.removed).toHaveBeenCalledWith('abc');
      await expect(force(current.inspectedState)).resolves.toEqual(refused);
      expect(
        await s14FsPromises.readFile(
          s14Path.join(
            dir,
            'removal-evidence',
            complete.recoveryId ?? '',
            'evidence',
          ),
          'utf8',
        ),
      ).toBe('broken');
      expect(await s14FsPromises.readFile(index(), 'utf8')).toBe(
        '{"version":1,"servers":[]} ',
      );
    } finally {
      await s14FsPromises.rm(dataRoot, { recursive: true, force: true });
    }
  });
});

describe('device MCP removal inspection deadline (CAN-9911 T15a)', () => {
  it('a hung daemon inspection holds no writer queue and is refused and cancelled at its deadline', async () => {
    const { McpConfigRepository, mcpConfigDisk } =
      await import('../mcp/config-repository');
    const dataRoot = await s14FsPromises.mkdtemp(
      s14Path.join(s14Os.tmpdir(), 'inspect-hung-'),
    );
    const dir = s14Path.join(dataRoot, 'mcp-servers');
    let signal: AbortSignal | undefined;
    const repository = new McpConfigRepository(
      {
        index: (): string => s14Path.join(dir, 'index.json'),
        server: (id: string): string => s14Path.join(dir, `server-${id}.json`),
      },
      mcpConfigDisk,
      undefined,
      undefined,
      {
        // Never answers, like a daemon handler that stopped replying.
        read: (_serverId: string, cancel: AbortSignal): Promise<never> => {
          signal = cancel;
          return new Promise<never>(() => undefined);
        },
        owner: (): string => 'device-a/account-a',
        deadlineMs: 400,
      },
    );
    try {
      await s14FsPromises.mkdir(dir);
      // The IPC route holds only this server's lease around the inspection.
      const hung = repository.withServerMutation('abc', () =>
        repository.inspectRemoval('abc'),
      );
      const outcome = hung.then(
        () => 'answered',
        (error: unknown) => error,
      );
      const sameServer = repository.withServerMutation('abc', () =>
        Promise.resolve('saved after the deadline'),
      );
      // Reads on the shared disk queue run while it is outstanding.
      await expect(
        repository.readServerForMutation('def'),
      ).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(false);
      expect(await outcome).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.catalog.mcpServer.inspectionUnavailable',
          message:
            'Device MCP removal inspection did not answer within 400 ms. No removal was attempted.',
          retry: { kind: 'same_request' },
        },
      });
      expect(signal?.aborted).toBe(true);
      // The same server's lease is released after the deadline.
      await expect(sameServer).resolves.toBe('saved after the deadline');
      expect(await s14FsPromises.readdir(dir)).toEqual([]);
    } finally {
      await s14FsPromises.rm(dataRoot, { recursive: true, force: true });
    }
  });
});

describe('MCP harness install records and provider connectors on the core (CAN-3166 S14, CAN-9911)', () => {
  /*
   * CAN-3166 S14 golden: one Add for every harness and the provider connector
   * read on the core. Electron main stages each harness, keeps its own checks
   * and sends the core only each stage's outcome; the daemon is the one writer
   * of mcp-servers/harness-installs.json and keeps the removal marks. These
   * rows run main's real flows (install, Try again, sync after save, removal,
   * the installed index read and the provider connector read) through a real
   * desktop dispatcher whose handlers take the daemon route, and a real
   * dispatcher over the daemon's own module behind a JSON wire. They pin:
   * every op answered by the daemon on macOS, Linux and Windows with main's
   * disk untouched; unavailable, unadvertised or latched sessions fail closed
   * before send, and a post-send disconnect leaves an unconfirmed daemon write
   * without invoking an in-process writer; a removal during an Add still
   * winning; no URL, header, token or environment value on the wire; and
   * Claude's api-key-precedence answer kept when the key is set only through
   * Canopy's environment.
   */

  const mockState: {
    platform: S14CoreRuntime.PlatformOperatingSystem;
    latched: boolean;
    dataDir: string;
    localRecordFile: string;
    daemonDataRoot: string;
    advertised: Set<string>;
    schemaRevisions: Map<string, number>;
    setupFailure: 'none' | 'connect' | 'files';
    /** CAN-9911 L5: the core daemon's uninstall session, in process. */
    installedItems?: { connection(): Promise<unknown> };
    onSetup: (() => Promise<void> | void) | null;
    onSend: (() => Promise<void> | void) | null;
    daemonWriteGate: Promise<void> | null;
    daemonWriteCompletion: Promise<void> | null;
    daemonPid: number | null;
    homeDir: string | null;
    postSend: 'answer' | 'connection_lost' | 'disconnect_while_running';
    runtime: S14CoreRuntime.CanopyDispatcher | undefined;
    daemon: S14CoreRuntime.CanopyDispatcher | undefined;
    wire: { name: string; params: string }[];
    sessionsOpened: number;
    catalog: { servers: unknown[] };
  } = {
    platform: 'linux',
    latched: false,
    dataDir: '',
    localRecordFile: '',
    daemonDataRoot: '',
    advertised: new Set(),
    schemaRevisions: new Map(),
    setupFailure: 'none',
    onSetup: null,
    onSend: null,
    daemonWriteGate: null,
    daemonWriteCompletion: null,
    daemonPid: null,
    homeDir: null,
    postSend: 'answer',
    runtime: undefined,
    daemon: undefined,
    wire: [],
    sessionsOpened: 0,
    catalog: { servers: [] },
  };
  const mockHealth = {
    isLatched: (): boolean => mockState.latched,
    setConsumerEnabled: jest.fn(),
    noteFallback: jest.fn(),
  };
  const mockWarn = jest.fn();
  const mockClaudeCli = jest.fn();

  interface MockSession {
    readonly signal: AbortSignal;
    readonly manifest: {
      has(kind: string, name: string): boolean;
      readonly schemaRevisions: ReadonlyMap<string, number>;
    };
    query(name: string, params: unknown): Promise<unknown>;
    instruction(name: string, params: unknown): Promise<unknown>;
  }

  /** Main's files context for the daemon, or the setup failure a row asks for. */
  async function mockFilesContext(): Promise<{
    authorityId: string;
    canonicalDataRoot: string;
  }> {
    await mockState.onSetup?.();
    if (mockState.setupFailure === 'files')
      throw new Error('daemon host not set up');
    return {
      authorityId: 'daemon-authority',
      canonicalDataRoot: mockState.daemonDataRoot,
    };
  }

  /** One call over the JSON wire to the daemon's own dispatcher. */
  async function mockSend(
    caller: S14Protocol.CanopyCallerDescriptor,
    controller: AbortController,
    kind: 'query' | 'instruction',
    name: string,
    params: unknown,
  ): Promise<unknown> {
    const wireParams = JSON.stringify(params);
    mockState.wire.push({ name, params: wireParams });
    if (mockState.onSend) await mockState.onSend();
    if (mockState.postSend === 'connection_lost') {
      controller.abort();
      throw new Error('socket closed');
    }
    const daemon = mockState.daemon;
    if (!daemon) throw new Error('no daemon');
    const options = { caller: { ...caller, authorityId: 'daemon-authority' } };
    const wired = JSON.parse(wireParams) as never;
    if (mockState.postSend === 'disconnect_while_running') {
      const gate = mockState.daemonWriteGate;
      mockState.postSend = 'answer';
      // Fire the real daemon write behind the gate so it completes on disk
      // after the client connection has already dropped.
      mockState.daemonWriteCompletion = (async (): Promise<void> => {
        if (gate !== null) await gate;
        if (kind === 'query') await daemon.query(name as never, wired, options);
        else await daemon.instruction(name as never, wired, options);
      })();
      controller.abort();
      throw new Error('socket closed while daemon write in flight');
    }
    try {
      const result =
        kind === 'query'
          ? await daemon.query(name as never, wired, options)
          : await daemon.instruction(name as never, wired, options);
      return JSON.parse(JSON.stringify(result)) as unknown;
    } catch (error) {
      if (error instanceof CanopyOperationError)
        throw new CanopyClientError(error.payload);
      throw error;
    }
  }

  /** Main's session to the daemon, or the unreachable failure a row asks for. */
  function mockConnectionGet(
    caller: S14Protocol.CanopyCallerDescriptor,
  ): Promise<{ client: MockSession }> {
    if (
      mockState.installedItems &&
      caller.clientInstanceId === 'electron-main:installed-items'
    )
      return mockState.installedItems.connection() as Promise<{
        client: MockSession;
      }>;
    if (mockState.setupFailure === 'connect') {
      const refused = new Error('connect refused');
      markUnreachable(refused, 'start_failed');
      return Promise.reject(refused);
    }
    mockState.sessionsOpened += 1;
    const controller = new AbortController();
    return Promise.resolve({
      client: {
        signal: controller.signal,
        manifest: {
          has: (_kind: string, name: string): boolean =>
            mockState.advertised.has(name),
          schemaRevisions: mockState.schemaRevisions,
        },
        query: (name, params) =>
          mockSend(caller, controller, 'query', name, params),
        instruction: (name, params) =>
          mockSend(caller, controller, 'instruction', name, params),
      },
    });
  }

  function mockWarnLog(...args: unknown[]): void {
    mockWarn(...args);
  }
  function mockRunClaudeCli(...args: unknown[]): unknown {
    return mockClaudeCli(...args);
  }
  function mockPlatform(): S14CoreRuntime.PlatformOperatingSystem {
    return mockState.platform;
  }
  function mockDataDir(): string {
    return mockState.dataDir;
  }
  function mockLocalRecordFile(): string {
    return mockState.localRecordFile;
  }
  function mockRuntime(): S14CoreRuntime.CanopyDispatcher | undefined {
    return mockState.runtime;
  }
  function mockCatalog(): Promise<{ servers: unknown[] }> {
    return Promise.resolve(mockState.catalog);
  }

  /** The IPC channels whose flows these rows drive, and the core operations each now sends. */
  const CHANNEL_OPERATIONS: Record<string, readonly string[]> = {
    'mcp-servers:install-for-harnesses': [
      'core.catalog.mcpServer.harnessInstall.stage',
      'core.catalog.mcpServer.harnessInstall.commit',
      'core.catalog.mcpServer.harnessInstall.install',
      'core.catalog.mcpServer.harnessInstall.retry',
      'core.catalog.mcpServer.harnessInstall.resync',
      'core.catalog.mcpServer.harnessInstall.forget',
      'core.catalog.mcpServer.harnessInstall.list',
    ],
    'mcp-servers:retry-harness-install': [
      'core.catalog.mcpServer.harnessInstall.stage',
      'core.catalog.mcpServer.harnessInstall.commit',
      'core.catalog.mcpServer.harnessInstall.install',
      'core.catalog.mcpServer.harnessInstall.retry',
      'core.catalog.mcpServer.harnessInstall.resync',
      'core.catalog.mcpServer.harnessInstall.forget',
      'core.catalog.mcpServer.harnessInstall.list',
    ],
    'mcp-servers:list-provider-connectors': [
      'core.catalog.providerConnector.list',
    ],
    'mcp-servers:load-index': ['core.catalog.mcpServer.harnessInstall.list'],
  };
  /**
   * CAN-9911 T14B-2b: this computer's windows now send stage and commit, so
   * no forwarded operation is left without a channel.
   */
  const FORWARDED_WITHOUT_CHANNEL: readonly string[] = [];

  const ALL_OPERATIONS = [
    ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS),
    ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS),
  ];
  const SECRET_HEADER = 'Bearer golden-secret-token-7f3a';
  const SERVER_URL = 'https://mcp.golden.example.test/v1/sse?key=url-secret';
  const CANOPY_ONLY_KEY = 'sk-ant-canopy-env-only-91c2';
  const CLAUDE_LABEL: Record<S14Plugins.HarnessCompatibilityHarness, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    copilot: 'Copilot',
    opencode: 'OpenCode',
  };

  let root: string;
  let serverSeq = 0;

  function nextServerId(): string {
    serverSeq += 1;
    return `a0b1c2d3-0000-4000-8000-${String(serverSeq).padStart(12, '0')}`;
  }

  function serverFile(serverId: string): S14McpTypes.McpServerFile {
    return {
      version: 1,
      server: {
        definition: {
          id: serverId,
          name: 'Golden Server',
          type: 'http',
          url: SERVER_URL,
          headers: { Authorization: SECRET_HEADER },
        },
        configs: [
          {
            id: 'c0ffee00-0000-4000-8000-000000000001',
            name: 'default',
            enabled: true,
            extraArgs: [],
            authToken: SECRET_HEADER,
          },
        ],
      },
    } as unknown as S14McpTypes.McpServerFile;
  }
  const CONFIG_ID = 'c0ffee00-0000-4000-8000-000000000001';

  const accepting: S14HarnessInstalls.McpHarnessStager = () => undefined;
  const refusing: S14HarnessInstalls.McpHarnessStager = () => {
    throw new Error('Cursor refused this server.');
  };

  function deps(
    files: Map<string, S14McpTypes.McpServerFile>,
    overrides: Partial<S14HarnessInstalls.McpHarnessInstallDeps> = {},
  ): S14HarnessInstalls.McpHarnessInstallDeps {
    return {
      records: mcpHarnessInstallRecordsThroughCore,
      loadServer: (id) => Promise.resolve(files.get(id)),
      compatibility: () => Promise.resolve(undefined),
      stagers: {
        claude: accepting,
        codex: accepting,
        cursor: refusing,
        copilot: accepting,
        opencode: accepting,
      },
      now: () => new Date().toISOString(),
      confirmedSetUpHarnesses: () =>
        Promise.resolve({ confirmed: ['codex'], pending: ['opencode'] }),
      ...overrides,
    };
  }

  const CALLER: S14Protocol.CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-harness-installs',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [MCP_HARNESS_INSTALL_GRANT],
  };

  /** A fresh world: main's data root, the daemon's view of it, and both dispatchers. */
  function world(): void {
    const dir = s14Fs.mkdtempSync(s14Path.join(root, 'world-'));
    mockState.dataDir = s14Path.join(dir, 'data');
    mockState.daemonDataRoot = mockState.dataDir;
    s14Fs.mkdirSync(mockState.dataDir, { recursive: true });
    // Main's in-process writer gets its own file so a test can tell which
    // host wrote; production points both at <data>/mcp-servers.
    mockState.localRecordFile = s14Path.join(
      dir,
      'main',
      'harness-installs.json',
    );
    mockState.advertised = new Set(ALL_OPERATIONS);
    mockState.schemaRevisions = new Map();
    mockState.setupFailure = 'none';
    mockState.onSetup = null;
    mockState.onSend = null;
    mockState.daemonWriteGate = null;
    mockState.daemonWriteCompletion = null;
    mockState.daemonPid = null;
    mockState.homeDir = null;
    mockState.postSend = 'answer';
    mockState.latched = false;
    mockState.wire = [];
    mockState.sessionsOpened = 0;
    const module = createDaemonMcpHarnessInstalls({
      dataRoot: mockState.dataDir,
    });
    mockState.daemon = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
        instructions: CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: module.handlers,
    }) as unknown as S14CoreRuntime.CanopyDispatcher;
    const routed = withDaemonMcpHarnessInstalls();
    mockState.runtime = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
        instructions: CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: { ...routed, streams: {} },
    }) as unknown as S14CoreRuntime.CanopyDispatcher;
  }

  const daemonRecordFile = (): string =>
    s14Path.join(
      mockState.daemonDataRoot,
      'mcp-servers',
      'harness-installs.json',
    );

  const readJson = async (file: string): Promise<unknown> =>
    JSON.parse(await s14FsPromises.readFile(file, 'utf8')) as unknown;

  /** Times differ by run; every other byte must not. */
  const normalized = (value: unknown): string =>
    JSON.stringify(value).replace(
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
      '<time>',
    );

  /** Main's whole flow for one server: Add, Try again, sync after save, index read, removal. */
  async function flow(serverId: string): Promise<unknown[]> {
    const files = new Map([[serverId, serverFile(serverId)]]);
    const replies: unknown[] = [];
    replies.push(
      await installMcpServerForHarnesses(deps(files), {
        serverId,
        configId: CONFIG_ID,
        harnesses: ['claude', 'cursor'],
        pendingHarnesses: ['copilot'],
      }),
    );
    replies.push(
      await installMcpServerForHarnesses(deps(files), {
        serverId,
        configId: CONFIG_ID,
        harnesses: ['claude', 'copilot'],
        mode: 'catch-up',
      }),
    );
    replies.push(
      await retryMcpServerHarnessInstall(
        deps(files, {
          stagers: { ...deps(files).stagers, cursor: accepting },
        }),
        { serverId, harness: 'cursor' },
      ),
    );
    replies.push(await resyncMcpServerHarnessInstalls(deps(files), serverId));
    replies.push((await mcpHarnessInstallRecordsThroughCore.list())[serverId]);
    replies.push(
      await forgetMcpServerHarnessInstalls(
        mcpHarnessInstallRecordsThroughCore,
        serverId,
      ),
    );
    replies.push((await mcpHarnessInstallRecordsThroughCore.list())[serverId]);
    return replies;
  }

  // The route, the daemon module and everything whose identity they check
  // load per test from a fresh registry over these mocks.
  let CanopyClientError: typeof S14CoreClient.CanopyClientError;
  let CanopyOperationError: typeof S14CoreRuntime.CanopyOperationError;
  let createCanopyDispatcher: typeof S14CoreRuntime.createCanopyDispatcher;
  let registerUserEnvironmentInjector: typeof S14ConfigPaths.registerUserEnvironmentInjector;
  let markUnreachable: typeof S14Connection.markUnreachable;
  let createDaemonMcpHarnessInstalls: typeof S14DaemonModule.createDaemonMcpHarnessInstalls;
  let createDaemonMcpServersModule: typeof T14DaemonMcpServers.createDaemonMcpServersModule;
  let createDaemonMcpHarnessStagingPort: typeof T14StagingPort.createDaemonMcpHarnessStagingPort;
  let mcpHarnessInstallRecordsThroughCore: typeof S14McpRemovalDispatch.mcpHarnessInstallRecordsThroughCore;
  let listProviderConnectorsThroughCore: typeof S14McpRemovalDispatch.listProviderConnectorsThroughCore;
  let withDaemonMcpHarnessInstalls: typeof S14Route.withDaemonMcpHarnessInstalls;
  let inspectRemovalInDaemon: typeof S14CuratedRoute.inspectRemovalInDaemon;
  let listRemovalCandidatesInDaemon: typeof S14CuratedRoute.listRemovalCandidatesInDaemon;
  let createCoreMcpRemovalHandlers: typeof W1RemovalHandlers.createCoreMcpRemovalHandlers;
  let withDaemonCatalogSourceList: typeof S14CatalogSourceRoute.withDaemonCatalogSourceList;
  let isSameDataRoot: typeof S14Paths.isSameDataRoot;
  let MCP_HARNESS_STAGERS: typeof S14HarnessInstalls.MCP_HARNESS_STAGERS;
  let mainMcpHarnessStagingFacts: typeof S14HarnessInstalls.mainMcpHarnessStagingFacts;
  let forgetMcpServerHarnessInstalls: typeof S14HarnessInstalls.forgetMcpServerHarnessInstalls;
  let installMcpServerForHarnesses: typeof S14HarnessInstalls.installMcpServerForHarnesses;
  let resyncMcpServerHarnessInstalls: typeof S14HarnessInstalls.resyncMcpServerHarnessInstalls;
  let retryMcpServerHarnessInstall: typeof S14HarnessInstalls.retryMcpServerHarnessInstall;
  // CAN-9911 T14: staging on the core.
  let installMcpServerForHarnessesOnCore: typeof S14HarnessInstalls.installMcpServerForHarnessesOnCore;
  let retryMcpServerHarnessInstallOnCore: typeof S14HarnessInstalls.retryMcpServerHarnessInstallOnCore;
  let mcpHarnessStagingThroughCore: typeof S14McpRemovalDispatch.mcpHarnessStagingThroughCore;
  let listAdvertisedProviderConnectors: typeof S14ProviderConnectors.listAdvertisedProviderConnectors;
  const S14_MOCKED = [
    'node:os',
    '../canopy-runtime/electron-daemon-access',
    '../canopy-runtime/electron-daemon-health',
    '@canopy/core-platform',
    '../lib/main-process-logging',
    '../lib/paths',
    '../canopy-runtime/desktop-runtime-access',
    '../mcp/curated-catalog',
    '../agents/claude-process-host-runner',
  ];
  // Loaded once for the block: every mock reads mockState at call time.
  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('node:os', () => ({
        ...jest.requireActual<typeof s14Os>('node:os'),
        homedir: (): string => mockState.homeDir ?? s14Os.homedir(),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: mockPlatform,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): typeof mockHealth => mockHealth,
      }));
      jest.doMock('../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../lib/main-process-logging'),
        logMainProcessWarn: mockWarnLog,
      }));
      jest.doMock('../lib/paths', () => ({
        ...jest.requireActual<object>('../lib/paths'),
        getDataDir: mockDataDir,
        getMcpHarnessInstallsFilePath: mockLocalRecordFile,
        // Main's real OAuth token store, per world (its writes remove the
        // legacy path, so every path stays inside the world).
        getMcpOAuthTokenStorePath: (): string =>
          s14Path.join(mockState.dataDir, 'mcp-oauth-tokens.json'),
        getLegacyMcpOAuthTokenStorePath: (): string =>
          s14Path.join(mockState.dataDir, 'legacy-mcp-oauth-tokens.json'),
        getInternalLegacySharedMcpOAuthTokenStorePath: (): string =>
          s14Path.join(mockState.dataDir, 'shared-mcp-oauth-tokens.json'),
      }));
      jest.doMock('../canopy-runtime/desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: mockRuntime,
      }));
      jest.doMock('../mcp/curated-catalog', () => ({
        listCuratedMcpServers: mockCatalog,
      }));
      jest.doMock('../agents/claude-process-host-runner', () => ({
        runClaudeCliProcessOffMain: mockRunClaudeCli,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: mockFilesContext,
        getElectronDaemonConnections: (): {
          get: typeof mockConnectionGet;
        } => ({ get: mockConnectionGet }),
        // CAN-9911 L5: the uninstall route's same-build check.
        isAdmittedAnotherBuildDaemon: (): boolean => false,
      }));
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CanopyOperationError, createCanopyDispatcher } =
        await import('@canopy/core-runtime'));
      ({ registerUserEnvironmentInjector } =
        await import('@canopy/execution-engine/pipelines/config-paths'));
      ({ markUnreachable } =
        await import('../canopy-runtime/electron-daemon-connection'));
      ({ createDaemonMcpHarnessInstalls } =
        await import('../../../../core-daemon/src/mcp-harness-installs'));
      ({ createDaemonMcpServersModule } =
        await import('../../../../core-daemon/src/mcp-servers'));
      ({ createDaemonMcpHarnessStagingPort } =
        await import('../../../../core-daemon/src/mcp-harness-staging-port'));
      ({ withDaemonMcpHarnessInstalls } =
        await import('../lib/daemon-mcp-harness-install-route'));
      ({ inspectRemovalInDaemon, listRemovalCandidatesInDaemon } =
        await import('../lib/daemon-mcp-curated-route'));
      ({ createCoreMcpRemovalHandlers } =
        await import('@canopy/core-runtime/node/catalog/mcp-removal-handlers'));
      ({ withDaemonCatalogSourceList } =
        await import('../lib/daemon-catalog-source-route'));
      ({ isSameDataRoot } = await import('../lib/paths'));
      ({
        mcpHarnessInstallRecordsThroughCore,
        listProviderConnectorsThroughCore,
        mcpHarnessStagingThroughCore,
      } = await import('../canopy-runtime/mcp-removal-dispatch'));
      ({
        MCP_HARNESS_STAGERS,
        mainMcpHarnessStagingFacts,
        forgetMcpServerHarnessInstalls,
        installMcpServerForHarnesses,
        resyncMcpServerHarnessInstalls,
        retryMcpServerHarnessInstall,
        installMcpServerForHarnessesOnCore,
        retryMcpServerHarnessInstallOnCore,
      } = await import('../mcp/harness-installs'));
      ({ listAdvertisedProviderConnectors } =
        await import('../mcp/provider-connectors'));
    });
  });
  afterAll(() => {
    for (const name of S14_MOCKED) jest.dontMock(name);
  });

  beforeAll(() => {
    root = s14Fs.mkdtempSync(
      s14Path.join(s14Os.tmpdir(), 'mcp-harness-install-golden-'),
    );
  });
  afterAll(() => {
    s14Fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    mockState.platform = 'linux';
    mockHealth.noteFallback.mockClear();
    mockWarn.mockClear();
    mockClaudeCli.mockReset();
    world();
  });

  describe('MCP harness installs on the core (CAN-3166 S14)', () => {
    it('names the IPC channels these flows serve', () => {
      expect(Object.keys(CHANNEL_OPERATIONS)).toEqual([
        S14_MCP_SERVER_CHANNELS.INSTALL_FOR_HARNESSES,
        S14_MCP_SERVER_CHANNELS.RETRY_HARNESS_INSTALL,
        S14_MCP_SERVER_CHANNELS.LIST_PROVIDER_CONNECTORS,
        S14_MCP_SERVER_CHANNELS.LOAD_INDEX,
      ]);
      const sent = new Set(Object.values(CHANNEL_OPERATIONS).flat());
      expect(FORWARDED_WITHOUT_CHANNEL.filter((op) => sent.has(op))).toEqual(
        [],
      );
      expect(new Set([...sent, ...FORWARDED_WITHOUT_CHANNEL])).toEqual(
        new Set(ALL_OPERATIONS),
      );
    });

    it.each<S14CoreRuntime.PlatformOperatingSystem>([
      'linux',
      'darwin',
      'win32',
    ])(
      'on %s the daemon answers every op, is the one record writer, and main stays off its disk',
      async (platform) => {
        mockState.platform = platform;
        const replies = await flow(nextServerId());
        const sent = new Set(mockState.wire.map((call) => call.name));
        expect([...sent].sort()).toEqual(
          [
            'core.catalog.mcpServer.harnessInstall.forget',
            'core.catalog.mcpServer.harnessInstall.install',
            'core.catalog.mcpServer.harnessInstall.list',
            'core.catalog.mcpServer.harnessInstall.resync',
            'core.catalog.mcpServer.harnessInstall.retry',
          ].sort(),
        );
        expect(s14Fs.existsSync(daemonRecordFile())).toBe(true);
        expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
        expect(replies[5]).toBe(true);
        expect(replies[6]).toBeUndefined();
        expect(mockHealth.noteFallback).not.toHaveBeenCalled();
      },
    );

    it('throws capability_unavailable (retry never) on win32 when harness-install ops are not advertised', async () => {
      mockState.platform = 'win32';
      mockState.advertised = new Set(['core.catalog.providerConnector.list']);
      const serverId = nextServerId();
      const startedAt = new Date().toISOString();
      await expect(
        mcpHarnessInstallRecordsThroughCore.install({
          serverId,
          configId: CONFIG_ID,
          startedAt,
          targets: ['claude'],
          pending: [],
          states: { claude: { status: 'installed', updatedAt: startedAt } },
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
      });
      expect(mockState.wire).toEqual([]);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('when latched every harness-install mutation throws unavailable instead of running in process', async () => {
      mockState.latched = true;
      const serverId = nextServerId();
      const startedAt = new Date().toISOString();
      await expect(
        mcpHarnessInstallRecordsThroughCore.install({
          serverId,
          configId: CONFIG_ID,
          startedAt,
          targets: ['claude'],
          pending: [],
          states: { claude: { status: 'installed', updatedAt: startedAt } },
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(mockState.wire).toEqual([]);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('keeps an in-flight daemon write intact while latched mutations fail closed', async () => {
      let releaseDaemonWrite!: () => void;
      mockState.daemonWriteGate = new Promise<void>((resolve) => {
        releaseDaemonWrite = resolve;
      });
      mockState.postSend = 'disconnect_while_running';

      const serverA = nextServerId();
      const serverB = nextServerId();
      const serverC = nextServerId();
      const startedAt = new Date().toISOString();

      // Call A reaches the daemon, pauses before disk commit, and drops its connection.
      await expect(
        mcpHarnessInstallRecordsThroughCore.install({
          serverId: serverA,
          configId: CONFIG_ID,
          startedAt,
          targets: ['claude'],
          pending: [],
          states: { claude: { status: 'installed', updatedAt: startedAt } },
        }),
      ).rejects.toThrow(
        "The app's background service stopped before it confirmed this change.",
      );

      // Daemon health latches; serverB must fail closed while serverA's
      // already-sent daemon write is still pending.
      mockState.latched = true;
      await expect(
        mcpHarnessInstallRecordsThroughCore.install({
          serverId: serverB,
          configId: CONFIG_ID,
          startedAt,
          targets: ['codex'],
          pending: [],
          states: { codex: { status: 'installed', updatedAt: startedAt } },
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(mockState.wire).toHaveLength(1);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);

      // Release serverA's paused daemon write; it lands intact with no clobber.
      releaseDaemonWrite();
      mockState.daemonWriteGate = null;
      await mockState.daemonWriteCompletion;

      const afterA = (await readJson(daemonRecordFile())) as {
        servers: Record<string, unknown>;
      };
      expect(Object.keys(afterA.servers)).toEqual([serverA]);

      // Once the daemon reconnects and answers a write for serverC, both A and
      // C survive without any in-process writer.
      mockState.latched = false;
      mockState.postSend = 'answer';
      await mcpHarnessInstallRecordsThroughCore.install({
        serverId: serverC,
        configId: CONFIG_ID,
        startedAt,
        targets: ['cursor'],
        pending: [],
        states: { cursor: { status: 'installed', updatedAt: startedAt } },
      });
      const afterC = (await readJson(daemonRecordFile())) as {
        servers: Record<string, unknown>;
      };
      expect(Object.keys(afterC.servers).sort()).toEqual(
        [serverA, serverC].sort(),
      );
    });

    it('post-send connection loss throws McpHarnessInstallUnconfirmedError without a local write', async () => {
      mockState.postSend = 'connection_lost';
      const serverId = nextServerId();
      const startedAt = new Date().toISOString();
      await expect(
        mcpHarnessInstallRecordsThroughCore.install({
          serverId,
          configId: CONFIG_ID,
          startedAt,
          targets: ['claude'],
          pending: [],
          states: { claude: { status: 'installed', updatedAt: startedAt } },
        }),
      ).rejects.toThrow(
        "The app's background service stopped before it confirmed this change.",
      );
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('drains queued store writes even on a no-op Add so it cannot prematurely clear writer protection', async () => {
      const { createMcpHarnessInstallRecordStore, commitMcpHarnessInstall } =
        await import('@canopy/core-runtime/node/catalog/mcp-harness-install');
      let stored: string | undefined;
      let releaseWriteA!: () => void;
      let writeAPaused!: () => void;
      const writeAPausedPromise = new Promise<void>((resolve) => {
        writeAPaused = resolve;
      });
      let firstWrite = true;
      const store = createMcpHarnessInstallRecordStore(
        () => '/virtual/harness-installs.json',
        {
          readText: () => Promise.resolve(stored),
          // One process and no other writer: the fence is the queue alone.
          withWriteLock: (_path, operation) => operation(),
          writeText: async (_path, text) => {
            if (firstWrite) {
              firstWrite = false;
              writeAPaused();
              await new Promise<void>((resolve) => {
                releaseWriteA = resolve;
              });
            }
            stored = text;
          },
        },
      );
      const port = { store, now: (): string => new Date().toISOString() };
      const startedAt = new Date().toISOString();

      // Write A enters the store queue and pauses mid-disk-write.
      const writeA = commitMcpHarnessInstall(port, {
        serverId: nextServerId(),
        configId: CONFIG_ID,
        startedAt,
        targets: ['claude'],
        pending: [],
        states: { claude: { status: 'installed', updatedAt: startedAt } },
      });
      await writeAPausedPromise;

      // No-op Add B (empty targets/pending) must NOT settle while Write A is still queued.
      let noopSettled = false;
      const noopB = commitMcpHarnessInstall(port, {
        serverId: nextServerId(),
        configId: CONFIG_ID,
        startedAt,
        targets: [],
        pending: [],
        states: {},
      }).then((result) => {
        noopSettled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(noopSettled).toBe(false);

      // Releasing Write A lets both settle in order.
      releaseWriteA();
      await Promise.all([writeA, noopB]);
      expect(noopSettled).toBe(true);

      // Catch-up Add paused during its readText step must ALSO serialize ahead
      // of a later no-op Add (no pre-queue read gap).
      let releaseCatchUpRead!: () => void;
      let catchUpReadPaused!: () => void;
      const catchUpReadPausedPromise = new Promise<void>((resolve) => {
        catchUpReadPaused = resolve;
      });
      let firstRead = true;
      const catchUpStore = createMcpHarnessInstallRecordStore(
        () => '/virtual/catch-up.json',
        {
          readText: async () => {
            if (firstRead) {
              firstRead = false;
              catchUpReadPaused();
              await new Promise<void>((resolve) => {
                releaseCatchUpRead = resolve;
              });
            }
            return stored;
          },
          writeText: (_path, text) => {
            stored = text;
            return Promise.resolve();
          },
          withWriteLock: (_path, operation) => operation(),
        },
      );
      const catchUpPort = {
        store: catchUpStore,
        now: (): string => new Date().toISOString(),
      };
      const catchUpA = commitMcpHarnessInstall(catchUpPort, {
        serverId: nextServerId(),
        configId: CONFIG_ID,
        mode: 'catch-up',
        startedAt,
        targets: ['codex'],
        pending: [],
        states: { codex: { status: 'installed', updatedAt: startedAt } },
      });
      await catchUpReadPausedPromise;

      let catchUpNoopSettled = false;
      const catchUpNoop = commitMcpHarnessInstall(catchUpPort, {
        serverId: nextServerId(),
        configId: CONFIG_ID,
        startedAt,
        targets: [],
        pending: [],
        states: {},
      }).then((result) => {
        catchUpNoopSettled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(catchUpNoopSettled).toBe(false);
      releaseCatchUpRead();
      await Promise.all([catchUpA, catchUpNoop]);
      expect(catchUpNoopSettled).toBe(true);
    });

    it('redacts legacy v1 on-disk command/path reasons in harnessInstall.list replies on both daemon and in-process', async () => {
      const legacyId = nextServerId();
      const now = new Date().toISOString();
      const legacyPayload = JSON.stringify({
        version: 1,
        servers: {
          [legacyId]: {
            version: 1,
            configId: CONFIG_ID,
            harnesses: {
              cursor: {
                status: 'failed',
                reason:
                  'MCP server "safe" command "/private/project/legacy-bin" was not found and was skipped.',
                updatedAt: now,
              },
              codex: {
                status: 'failed',
                reason: 'Failed at /Users/alice/.secret/tool.sh',
                updatedAt: now,
              },
            },
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      s14Fs.mkdirSync(s14Path.dirname(daemonRecordFile()), { recursive: true });
      s14Fs.writeFileSync(daemonRecordFile(), legacyPayload, 'utf8');
      mockState.localRecordFile = daemonRecordFile();

      const daemonListed = await mcpHarnessInstallRecordsThroughCore.list();
      expect(daemonListed[legacyId]?.harnesses.cursor).toMatchObject({
        status: 'failed',
        reason: 'Cursor could not find the configured command on this machine.',
      });
      expect(daemonListed[legacyId]?.harnesses.codex).toMatchObject({
        status: 'failed',
        reason: 'This harness did not accept this server.',
      });
    });

    it('sends no URL, header, token, command or host path: only sanitized stage outcomes', async () => {
      await flow(nextServerId());
      // Exercise the real Cursor stager with a missing absolute command path and
      // a custom stager throwing a host path/URL; neither may cross the wire.
      const stdioId = nextServerId();
      const missingCmd = '/private/project/fixture-command';
      const stdioFile: S14McpTypes.McpServerFile = {
        version: 1,
        server: {
          id: stdioId,
          definition: {
            id: stdioId,
            name: 'Fixture Command Server',
            type: 'command',
            command: missingCmd,
          },
          configs: [{ id: CONFIG_ID, name: 'Default', extraArgs: [] }],
        },
      } as unknown as S14McpTypes.McpServerFile;
      const stdioFiles = new Map([[stdioId, stdioFile]]);
      const stdioRecord = await installMcpServerForHarnesses(
        {
          ...deps(stdioFiles),
          stagers: {
            ...MCP_HARNESS_STAGERS,
            codex: () => {
              throw new Error(
                'ENOENT: failed to reach https://secret.internal/api at /Users/alice/.secret/bin',
              );
            },
          },
        },
        {
          serverId: stdioId,
          configId: CONFIG_ID,
          harnesses: ['cursor', 'codex'],
        },
      );
      expect(stdioRecord?.harnesses.cursor).toMatchObject({
        status: 'failed',
        reason: 'Cursor could not find the configured command on this machine.',
      });
      expect(stdioRecord?.harnesses.codex).toMatchObject({
        status: 'failed',
        reason: 'This harness did not accept this server.',
      });
      const wire = mockState.wire.map((call) => call.params).join('\n');
      expect(wire).not.toContain('golden-secret-token');
      expect(wire).not.toContain('mcp.golden.example.test');
      expect(wire).not.toContain('url-secret');
      expect(wire).not.toContain('Authorization');
      expect(wire).not.toContain(missingCmd);
      expect(wire).not.toContain('fixture-command');
      expect(wire).not.toContain('secret.internal');
      expect(wire).not.toContain('/Users/alice/.secret');
      const install = mockState.wire.find(
        (call) => call.name === 'core.catalog.mcpServer.harnessInstall.install',
      );
      expect(
        Object.keys(JSON.parse(install?.params ?? '{}') as object).sort(),
      ).toEqual(
        [
          'configId',
          'pending',
          'serverId',
          'startedAt',
          'states',
          'targets',
        ].sort(),
      );
    });

    it('main stages Claude, Codex, Cursor and OpenCode in process through the shared portable stagers, with non-secret host facts (CAN-9911 T14)', async () => {
      const facts = mainMcpHarnessStagingFacts();
      expect(McpHarnessStagingFactsSchema.safeParse(facts).success).toBe(true);
      expect(Object.keys(facts).sort()).toEqual(
        ['bundledBinDir', 'cursor', 'path', 'version'].sort(),
      );
      expect(JSON.stringify(facts)).not.toContain('golden-secret-token');
      const shared = t14CreatePortableMcpHarnessStagers(facts, s14Os.homedir());
      const outcome = async (
        stager: S14HarnessInstalls.McpHarnessStager,
        server: S14HarnessInstalls.StagedMcpServer,
      ): Promise<string> => {
        try {
          await stager(server);
          return 'installed';
        } catch (cause) {
          return `failed: ${(cause as Error).message}`;
        }
      };
      const sse: S14HarnessInstalls.StagedMcpServer = {
        name: 'golden_sse',
        definition: { type: 'sse', url: 'x' },
      };
      const servers: S14HarnessInstalls.StagedMcpServer[] = [
        {
          name: 'golden_http',
          definition: { type: 'http', url: 'https://mcp.golden.example.test' },
        },
        {
          name: 'golden_stdio',
          definition: {
            type: 'stdio',
            command: '/private/project/fixture-command',
            args: [],
          },
        },
        sse,
      ];
      for (const harness of ['claude', 'codex', 'cursor', 'opencode'] as const)
        for (const server of servers)
          expect([
            harness,
            server.name,
            await outcome(MCP_HARNESS_STAGERS[harness], server),
          ]).toEqual([
            harness,
            server.name,
            await outcome(shared[harness], server),
          ]);
      // One label map: refusals name the harness as the plugin rows do.
      await expect(outcome(MCP_HARNESS_STAGERS.claude, sse)).resolves.toBe(
        'failed: Claude Code did not accept this server.',
      );
      // Staging writes nothing in main and sends nothing until the record.
      expect(mockState.wire).toEqual([]);
    });

    it('daemon is always used: main never touches the record file', async () => {
      mockState.platform = 'linux';
      const replies = await flow(nextServerId());
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
      expect(mockState.wire.length).toBeGreaterThan(0);
      // Sanity: the first Add recorded what main staged.
      expect(normalized(replies[0])).toBe(
        normalized({
          version: 1,
          configId: CONFIG_ID,
          harnesses: {
            claude: { status: 'installed', updatedAt: 'x' },
            codex: { status: 'installed', updatedAt: 'x' },
            cursor: {
              status: 'failed',
              reason: 'Cursor refused this server.',
              updatedAt: 'x',
            },
            copilot: {
              status: 'failed',
              reason: "Its setup check didn't finish in time.",
              updatedAt: 'x',
            },
            opencode: {
              status: 'failed',
              reason: "Its setup check didn't finish in time.",
              updatedAt: 'x',
            },
          },
          createdAt: 'x',
          updatedAt: 'x',
        }).replace(/"x"/g, '"<time>"'),
      );
    });

    it("serves on the daemon under a symlinked or trailing-separator spelling of main's data root", async () => {
      const link = s14Path.join(s14Path.dirname(mockState.dataDir), 'link');
      s14Fs.symlinkSync(mockState.dataDir, link, 'dir');
      for (const daemonRoot of [`${mockState.dataDir}${s14Path.sep}`, link]) {
        mockState.daemonDataRoot = daemonRoot;
        mockState.wire.length = 0;
        await expect(
          mcpHarnessInstallRecordsThroughCore.list(),
        ).resolves.toBeDefined();
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          'core.catalog.mcpServer.harnessInstall.list',
        ]);
      }
      expect(mockWarn).not.toHaveBeenCalled();
    });

    /*
     * Data root confinement (CAN-9913 PR 7.11b follow-up): roots compare as
     * real paths, then as one directory by device and inode. Case is never
     * folded by name, so two folders that differ only by case on a
     * case-sensitive volume (APFS case-sensitive, a Windows case-sensitive
     * folder) stay two roots on every platform, and a different root fails
     * closed with nothing sent.
     */
    describe('data root confinement', () => {
      // Whether the temp volume tells `d` from `D`. Only the case row needs
      // it; on a case-insensitive temp volume that row is skipped.
      const caseSensitiveTmp = ((): boolean => {
        const probe = s14Fs.mkdtempSync(
          s14Path.join(s14Os.tmpdir(), 'data-root-case-probe-'),
        );
        try {
          s14Fs.mkdirSync(s14Path.join(probe, 'd'));
          return !s14Fs.existsSync(s14Path.join(probe, 'D'));
        } finally {
          s14Fs.rmSync(probe, { recursive: true, force: true });
        }
      })();

      /** Runs `body` with `process.platform` reporting `platform`. */
      async function onPlatform(
        platform: NodeJS.Platform,
        body: () => Promise<void>,
      ): Promise<void> {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: platform });
        try {
          await body();
        } finally {
          if (original) Object.defineProperty(process, 'platform', original);
        }
      }

      const LIST = 'core.catalog.mcpServer.harnessInstall.list' as const;

      it('a symlink or a trailing separator names the same root', async () => {
        const link = s14Path.join(s14Path.dirname(mockState.dataDir), 'link');
        s14Fs.symlinkSync(mockState.dataDir, link, 'dir');
        await expect(isSameDataRoot(link, mockState.dataDir)).resolves.toBe(
          true,
        );
        await expect(
          isSameDataRoot(
            `${mockState.dataDir}${s14Path.sep}`,
            mockState.dataDir,
          ),
        ).resolves.toBe(true);
      });

      (caseSensitiveTmp ? it : it.skip)(
        'two folders that differ only by case are two roots on every platform, and the daemon is never asked',
        async () => {
          const upper = s14Path.join(
            s14Path.dirname(mockState.dataDir),
            s14Path.basename(mockState.dataDir).toUpperCase(),
          );
          s14Fs.mkdirSync(upper);
          mockState.daemonDataRoot = upper;
          for (const platform of ['darwin', 'win32', 'linux'] as const) {
            await onPlatform(platform, async () => {
              mockState.platform = platform;
              await expect(
                isSameDataRoot(upper, mockState.dataDir),
              ).resolves.toBe(false);
              await expect(
                mockState.runtime?.query(LIST, {}, { caller: CALLER }),
              ).rejects.toMatchObject({
                payload: {
                  kind: 'unavailable',
                  retry: { kind: 'same_request' },
                },
              });
            });
          }
          expect(mockState.wire).toEqual([]);
          expect(mockWarn).toHaveBeenCalledWith(
            'MCP harness install operation unavailable',
            expect.objectContaining({ code: 'data_root_mismatch' }),
          );
        },
      );

      it('another existing root fails closed with nothing sent', async () => {
        const other = s14Path.join(s14Path.dirname(mockState.dataDir), 'other');
        s14Fs.mkdirSync(other);
        await expect(isSameDataRoot(other, mockState.dataDir)).resolves.toBe(
          false,
        );
        await expect(
          isSameDataRoot(s14Path.join(root, 'missing'), mockState.dataDir),
        ).resolves.toBe(false);
        mockState.daemonDataRoot = other;
        await expect(
          mockState.runtime?.query(LIST, {}, { caller: CALLER }),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(mockState.wire).toEqual([]);
        expect(s14Fs.readdirSync(other)).toEqual([]);
      });
    });

    /*
     * Main's real dispatcher checks every handler error against the
     * operation's error schema and answers anything outside it as `internal`
     * (CAN-9913 PR 7.11b follow-up). The fail-closed errors of the catalog
     * source, removal candidates and harness install routes must keep their
     * kind, retry and message through it.
     */
    describe("fail-closed errors keep their classification through main's dispatcher", () => {
      const RESTART =
        'Restart the app to update its background service, then try again.';
      const TRY_AGAIN =
        "The app's background service is unavailable. Try again in a moment.";
      const WINDOW_CALLER: S14Protocol.CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.catalog.read'],
      };
      const skewed = (): never => {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Unknown operation.',
          retry: { kind: 'never' },
        });
      };
      function catalogDispatcher(): S14CoreRuntime.CanopyDispatcher {
        const refuse = (): Promise<never> =>
          Promise.reject(new Error('main must not serve this in process'));
        return createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: {
              ...CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
              ...CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
            },
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: {
              'core.catalog.source.list': withDaemonCatalogSourceList(refuse),
              'core.catalog.mcpServer.removal.candidates': (params) =>
                listRemovalCandidatesInDaemon(params),
              'core.catalog.mcpServer.removal.inspect': ({ serverId }) =>
                inspectRemovalInDaemon(serverId),
            },
            instructions: {},
            streams: {},
          },
        });
      }
      const catalogReads = (
        main: S14CoreRuntime.CanopyDispatcher,
      ): (() => Promise<unknown>)[] => [
        () =>
          main.query(
            'core.catalog.source.list',
            {},
            {
              caller: WINDOW_CALLER,
            },
          ),
        () =>
          main.query(
            'core.catalog.mcpServer.removal.candidates',
            {},
            {
              caller: WINDOW_CALLER,
            },
          ),
        () =>
          main.query(
            'core.catalog.mcpServer.removal.inspect',
            { serverId: 'abc' },
            { caller: WINDOW_CALLER },
          ),
      ];

      it('catalog source list and removal reads: a daemon without the op is capability_unavailable, retry never', async () => {
        mockState.daemon = {
          query: skewed,
          instruction: skewed,
        } as unknown as S14CoreRuntime.CanopyDispatcher;
        for (const read of catalogReads(catalogDispatcher())) {
          const refused = await read().then(
            () => null,
            (error: unknown) => error,
          );
          expect(refused).toBeInstanceOf(CanopyOperationError);
          expect(
            (refused as S14CoreRuntime.CanopyOperationError).payload,
          ).toEqual({
            kind: 'capability_unavailable',
            message: RESTART,
            retry: { kind: 'never' },
          });
        }
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          'core.catalog.source.list',
          'core.catalog.mcpServer.removal.candidates',
          'core.catalog.mcpServer.removal.inspect',
        ]);
      });

      it('catalog source list and removal reads: a latched daemon is unavailable, retry same_request', async () => {
        mockState.latched = true;
        for (const read of catalogReads(catalogDispatcher())) {
          await expect(read()).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              message: TRY_AGAIN,
              retry: { kind: 'same_request' },
            },
          });
        }
        expect(mockState.wire).toEqual([]);
      });

      it('removal inspection: the pin is revision 2, asked for only when the daemon advertises it; otherwise the exact version-1 shape', async () => {
        const { createCoreMcpRemovalHandlers } =
          await import('@canopy/core-runtime/node/catalog/mcp-removal-handlers');
        const OPERATION = 'core.catalog.mcpServer.removal.inspect';
        const statePin = 'a'.repeat(64);
        const v1 = {
          serverId: 'abc',
          target: 'absent' as const,
          index: 'valid' as const,
          inspectedState: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          scope: 'preserve-evidence' as const,
          recoveries: [],
        };
        // The daemon's real handler over a host that always computes a pin.
        const removal = createCoreMcpRemovalHandlers({
          candidates: () => Promise.reject(new Error('unused')),
          inspect: () => Promise.resolve({ ...v1, statePin }),
          force: () => Promise.reject(new Error('unused')),
        });
        mockState.daemon = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: removal.queries,
            instructions: {},
            streams: {},
          },
        });
        // A daemon that predates revision 2: no `revision`, no pin.
        await expect(inspectRemovalInDaemon('abc')).resolves.toEqual(v1);
        mockState.schemaRevisions.set(OPERATION, 2);
        await expect(inspectRemovalInDaemon('abc')).resolves.toEqual({
          ...v1,
          statePin,
        });
        expect(mockState.wire).toEqual([
          { name: OPERATION, params: '{"serverId":"abc"}' },
          { name: OPERATION, params: '{"serverId":"abc","revision":2}' },
        ]);
        // A revision-1 reader's closed schema accepts what it is sent.
        const definition =
          CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS[OPERATION];
        expect(definition.params.safeParse({ serverId: 'abc' }).success).toBe(
          true,
        );
        expect(
          definition.params.safeParse({ serverId: 'abc', revision: 3 }).success,
        ).toBe(false);
      });

      /*
       * CAN-10223: forced removal through main's dispatcher over the
       * fail-closed route. Main clears the OAuth tokens it holds only after
       * the daemon reports custody, once, and nothing runs in process.
       */
      const FORCE = 'core.catalog.mcpServer.removal.force';
      const CONFIRM = 'core.catalog.mcpServer.removal.confirmCredentials';
      const RECOVERY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const FORCE_CALLER: S14Protocol.CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main-mcp-removal',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.catalog.read', 'core.catalog.mcpServer.forceRemove'],
      };
      const stage = (
        status: string,
        credentials: boolean,
        index: 'pending' | 'complete',
      ): Record<string, unknown> => ({
        serverId: 'abc',
        status,
        recoveryId: RECOVERY_ID,
        custody: true,
        credentials,
        index,
      });
      const OTHER_SERVER = 'eeeeeeee-0000-4000-8000-000000000001';
      const signIn = (
        serverId: string,
      ): Parameters<typeof Cf10239TokenStore.saveMcpOAuthToken>[0] => ({
        serverId,
        configId: CONFIG_ID,
        accessToken: `access-${serverId}`,
        upstreamUrl: 'https://mcp.example.invalid/mcp',
        tokenType: 'Bearer',
        updatedAt: '2026-12-15T00:00:00.000Z',
      });
      interface ForceProduction {
        main: S14CoreRuntime.CanopyDispatcher;
        /** The daemon's steps, as its handlers were called. */
        steps: string[];
        /** Main's saved sign-in for abc as each daemon step saw it. */
        seen: { force: (string | null)[]; confirm: (string | null)[] };
        tokens: typeof Cf10239TokenStore;
        OperationError: typeof S14CoreRuntime.CanopyOperationError;
        classification: typeof readErrorClassification;
      }
      // 30 s per row: each loads main's catalog adapter graph into a fresh
      // registry (~2 s cold, unloaded). On a loaded runner a row can exceed the
      // 5 s default, and its abandoned isolated registry fails every later row.
      /**
       * Main's production forced removal: the catalog adapter's binding, the
       * host in ipc/mcp-servers.ts and main's real OAuth token store, all
       * from one fresh registry (the binding imports them lazily), over the
       * fail-closed route to the daemon's real removal handlers.
       */
      async function inProduction(
        run: (world: ForceProduction) => Promise<void>,
      ): Promise<void> {
        await jest.isolateModulesAsync(async () => {
          const runtime = await import('@canopy/core-runtime');
          const { OperationService } =
            await import('@canopy/core-runtime/node/operations');
          const { OperationLedger } =
            await import('@canopy/core-runtime/node/operations/ledger');
          const classification = (
            await import('@canopy/protocol/app-errors/classification')
          ).readErrorClassification;
          const tokens = await import('../mcp/oauth-token-store');
          const { createCoreCatalogAdapter } =
            await import('../canopy-runtime/core-catalog-adapter');
          const steps: string[] = [];
          const seen: ForceProduction['seen'] = { force: [], confirm: [] };
          const abcSignIn = async (): Promise<string | null> =>
            (await tokens.getMcpOAuthToken('abc', CONFIG_ID))?.accessToken ??
            null;
          // The daemon's real handlers over a host that reports each stage.
          // A later force reads the receipt back with its confirmed stages.
          let confirmed = false;
          const daemonRemoval = createCoreMcpRemovalHandlers({
            candidates: () => Promise.reject(new Error('unused')),
            inspect: () => Promise.reject(new Error('unused')),
            force: async () => {
              steps.push('force');
              seen.force.push(await abcSignIn());
              return stage(
                'pending',
                confirmed,
                confirmed ? 'complete' : 'pending',
              ) as never;
            },
            confirmCredentials: async () => {
              steps.push('confirm');
              seen.confirm.push(await abcSignIn());
              confirmed = true;
              return stage('complete', true, 'complete') as never;
            },
          });
          mockState.advertised = new Set([FORCE, CONFIRM]);
          mockState.daemon = createCanopyDispatcher({
            profile: 'core',
            definitions: {
              queries: {},
              instructions: {
                ...CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
                ...CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
              },
              streams: {},
            },
            handlers: {
              queries: {},
              instructions: {
                ...daemonRemoval.instructions,
                ...daemonRemoval.daemonInstructions,
              },
              streams: {},
            },
          }) as unknown as S14CoreRuntime.CanopyDispatcher;
          const adapter = createCoreCatalogAdapter({
            operations: new OperationService({
              openLedger: (): ReturnType<typeof OperationLedger.open> =>
                OperationLedger.open(
                  s14Path.join(mockState.dataDir, 'operations.sqlite'),
                ),
            }),
          });
          const force = adapter.instructions?.[FORCE];
          if (!force) throw new Error('main serves no forced removal');
          const main = runtime.createCanopyDispatcher({
            profile: 'core',
            definitions: {
              queries: {},
              instructions: CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
              streams: {},
            },
            handlers: {
              queries: {},
              instructions: { [FORCE]: force },
              streams: {},
            },
          } as never);
          await tokens.saveMcpOAuthToken(signIn('abc'));
          await tokens.saveMcpOAuthToken(signIn(OTHER_SERVER));
          await run({
            main,
            steps,
            seen,
            tokens,
            OperationError: runtime.CanopyOperationError,
            classification,
          });
        });
      }
      const accessToken = async (
        tokens: typeof Cf10239TokenStore,
        serverId: string,
      ): Promise<string | null> =>
        (await tokens.getMcpOAuthToken(serverId, CONFIG_ID))?.accessToken ??
        null;
      const resume = (
        main: S14CoreRuntime.CanopyDispatcher,
      ): Promise<unknown> =>
        main.instruction(
          FORCE as never,
          {
            serverId: 'abc',
            mode: 'preserve-evidence',
            recoveryId: RECOVERY_ID,
          },
          { caller: FORCE_CALLER },
        );
      const OUTAGE = {
        kind: 'unavailable',
        message: TRY_AGAIN,
        retry: { kind: 'never' },
      };

      it('forced removal: clears sign-ins once, only after the daemon reports custody, then confirms on the daemon', async () => {
        // From the renderer's preload API to the handler main registers on
        // mcp-servers:force-removal, then main's dispatcher and the daemon.
        const handlers = new Map<string, (...args: never[]) => unknown>();
        const invoke = jest.fn(
          async (channel: string, ...args: unknown[]): Promise<unknown> => {
            const registered = handlers.get(channel);
            if (!registered) throw new Error(`unregistered channel ${channel}`);
            const answer: unknown = await Reflect.apply(registered, undefined, [
              { sender: {} },
              ...args,
            ]);
            return answer;
          },
        );
        jest.doMock('../../preload/ipc-router', () => ({
          ipcRenderer: { invoke },
        }));
        // Registration wires main's proxy service, which this row never uses.
        mockProxy({
          setWindowAccessor: jest.fn(),
          refreshPreferredPortStatus: jest.fn().mockResolvedValue(undefined),
          setBroadcastHandlers: jest.fn(),
        });
        try {
          await inProduction(async ({ main, steps, seen, tokens }) => {
            mockState.runtime = main;
            const { ipcMain } = await import('electron');
            // Restored below so the spy doesn't keep this registry alive.
            const handle = jest
              .spyOn(ipcMain, 'handle')
              .mockImplementation((channel, listener) => {
                handlers.set(channel, listener);
              });
            try {
              const { registerMcpServerHandlers } =
                await import('../ipc/mcp-servers');
              registerMcpServerHandlers(() => null);
              const { createMcpServersAPI } =
                await import('../../preload/api/mcp-servers-api');
              const mcpServers = createMcpServersAPI();
              await expect(
                mcpServers.forceRemoval({
                  serverId: 'abc',
                  mode: 'preserve-evidence',
                  recoveryId: RECOVERY_ID,
                }),
              ).resolves.toEqual(stage('complete', true, 'complete'));
              expect(steps).toEqual(['force', 'confirm']);
              // Saved at custody, cleared by main before it confirms.
              expect(seen).toEqual({ force: ['access-abc'], confirm: [null] });
              await expect(accessToken(tokens, 'abc')).resolves.toBeNull();
              await expect(accessToken(tokens, OTHER_SERVER)).resolves.toBe(
                `access-${OTHER_SERVER}`,
              );
              // CAN-9911: the daemon's refusal because it holds preference
              // saves reaches the window with its cause, which IPC would drop
              // from a rejection; nothing is cleared or confirmed.
              const { CanopyClientError: WindowClientError } =
                await import('@canopy/core-client');
              mockState.onSend = (): void => {
                throw new WindowClientError({
                  kind: 'unavailable',
                  code: 'core.catalog.mcpServer.removalUnavailable',
                  message: 'Settings are not saved yet.',
                  details: mcpRemovalSavesHeldDetails('olderApp'),
                  retry: { kind: 'never' },
                });
              };
              await expect(
                mcpServers.forceRemoval({
                  serverId: OTHER_SERVER,
                  mode: 'preserve-evidence',
                  recoveryId: RECOVERY_ID,
                }),
              ).resolves.toEqual({
                serverId: OTHER_SERVER,
                status: 'refused',
                custody: false,
                credentials: false,
                index: 'pending',
                savesHeld: 'olderApp',
              });
              expect(steps).toEqual(['force', 'confirm']);
              await expect(accessToken(tokens, OTHER_SERVER)).resolves.toBe(
                `access-${OTHER_SERVER}`,
              );
            } finally {
              mockState.onSend = null;
              handle.mockRestore();
            }
          });
        } finally {
          jest.dontMock('../../preload/ipc-router');
          // dontMock keeps the factory, and through `invoke` these handlers.
          handlers.clear();
        }
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          FORCE,
          CONFIRM,
          FORCE,
        ]);
      }, 30_000);

      it('forced removal: Finish Uninstall reconciles its own force; it never forces, clears or confirms again', async () => {
        const intent = {
          target: { kind: 'mcp-server', serverId: 'abc' },
          refs: [{ kind: 'mcp-config', serverId: 'abc', configId: CONFIG_ID }],
          mcpRemoval: { version: 1, recoveryId: RECOVERY_ID },
        };
        // Reference pruning's other stores (plugin selections, collections)
        // hold nothing that names this server in this world.
        const pruneSelections = jest.fn(() => Promise.resolve());
        jest.doMock('../plugins/plugin-service', () => ({
          ...jest.requireActual<object>('../plugins/plugin-service'),
          pruneSelectionRefsForInstalledItem: pruneSelections,
        }));
        jest.doMock('../collections/collection-store', () => ({
          ...jest.requireActual<object>('../collections/collection-store'),
          readCollectionIndex: (): Promise<{ collections: [] }> =>
            Promise.resolve({ collections: [] }),
          readCollectionIndexForContext: (): Promise<{ collections: [] }> =>
            Promise.resolve({ collections: [] }),
        }));
        try {
          await inProduction(async ({ main, steps, seen, tokens }) =>
            withInstalledItemDaemon(
              (loop) => {
                mockState.installedItems = loop;
              },
              () => mockState.dataDir,
              () => true,
              async () => {
                // Main's preferences view in this registry, with the saved uninstall.
                const store = await import('../lib/preferences-store');
                let preferences: Record<string, unknown> = {
                  mcpProxyPort: 4321,
                  pendingInstalledItemUninstalls: [intent],
                };
                jest
                  .mocked(store.readPreferencesFile)
                  .mockImplementation(() =>
                    Promise.resolve(preferences as never),
                  );
                jest
                  .mocked(store.updatePreferencesFile)
                  .mockImplementation(async (update) => {
                    // Saved as JSON, as the store's document is.
                    preferences = JSON.parse(
                      JSON.stringify({
                        ...preferences,
                        ...(await update(preferences as never)),
                      }),
                    ) as Record<string, unknown>;
                    return preferences as never;
                  });
                // Restored below so the spy doesn't keep this registry alive.
                const clear = jest.spyOn(
                  tokens,
                  'clearMcpOAuthTokensForServer',
                );
                try {
                  await expect(
                    main.instruction(
                      FORCE as never,
                      {
                        serverId: 'abc',
                        mode: 'preserve-evidence',
                        recoveryId: RECOVERY_ID,
                        finishUninstall: true,
                      },
                      { caller: FORCE_CALLER },
                    ),
                  ).resolves.toEqual({
                    ...stage('complete', true, 'complete'),
                    uninstall: 'complete',
                  });
                  // Force, confirm, then only the fence's receipt read.
                  expect(steps).toEqual(['force', 'confirm', 'force']);
                  expect(seen).toEqual({
                    force: ['access-abc', null],
                    confirm: [null],
                  });
                  expect(clear).toHaveBeenCalledTimes(1);
                  expect(preferences.pendingInstalledItemUninstalls).toEqual(
                    [],
                  );
                } finally {
                  clear.mockRestore();
                }
              },
            ),
          );
        } finally {
          jest.dontMock('../plugins/plugin-service');
          jest.dontMock('../collections/collection-store');
        }
        expect(pruneSelections).toHaveBeenCalledTimes(1);
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          FORCE,
          CONFIRM,
          FORCE,
        ]);
      }, 30_000);

      it('forced removal: retrying a saved uninstall while the daemon is down refuses with its outage, stays incomplete and sends nothing', async () => {
        const intent = {
          target: { kind: 'mcp-server', serverId: 'abc' },
          refs: [{ kind: 'mcp-config', serverId: 'abc', configId: CONFIG_ID }],
          mcpRemoval: { version: 1, recoveryId: RECOVERY_ID },
        };
        const pruneSelections = jest.fn(() => Promise.resolve());
        jest.doMock('../plugins/plugin-service', () => ({
          ...jest.requireActual<object>('../plugins/plugin-service'),
          pruneSelectionRefsForInstalledItem: pruneSelections,
        }));
        try {
          await inProduction(async ({ main, steps, tokens }) =>
            withInstalledItemDaemon(
              (loop) => {
                mockState.installedItems = loop;
              },
              () => mockState.dataDir,
              () => !mockState.latched && mockState.setupFailure !== 'connect',
              async () => {
                mockState.runtime = main;
                const store = await import('../lib/preferences-store');
                const preferences = {
                  mcpProxyPort: 4321,
                  pendingInstalledItemUninstalls: [intent],
                };
                jest
                  .mocked(store.readPreferencesFile)
                  .mockImplementation(() =>
                    Promise.resolve(preferences as never),
                  );
                const update = jest.mocked(store.updatePreferencesFile);
                update.mockClear();
                const { installedItemService } =
                  await import('../installed-items/installed-item-service');
                // Latched, then unreachable while the session is set up.
                for (const down of [
                  (): void => {
                    mockState.latched = true;
                  },
                  (): void => {
                    mockState.latched = false;
                    mockState.setupFailure = 'connect';
                  },
                ]) {
                  down();
                  // CAN-9911 L5: the core daemon runs the uninstall; down, it
                  // refuses as incomplete, under the code that keeps the
                  // renderer from falling back to ordinary deletion, and
                  // nothing runs in process.
                  const result = await installedItemService.uninstall({
                    target: { kind: 'mcp-server', serverId: 'abc' },
                  });
                  expect(result.removed).toEqual([]);
                  expect(result.errors).toContainEqual({
                    target: { kind: 'mcp-server', serverId: 'abc' },
                    code: 'uninstall_incomplete',
                    message:
                      "Couldn't reach the app's background service, so nothing was uninstalled. Try again.",
                    retryable: true,
                  });
                }
                expect(steps).toEqual([]);
                expect(update).not.toHaveBeenCalled();
                expect(preferences.pendingInstalledItemUninstalls).toEqual([
                  intent,
                ]);
                await expect(accessToken(tokens, 'abc')).resolves.toBe(
                  'access-abc',
                );
              },
            ),
          );
        } finally {
          jest.dontMock('../plugins/plugin-service');
        }
        expect(pruneSelections).not.toHaveBeenCalled();
        expect(mockState.wire).toEqual([]);
      }, 30_000);

      it('forced removal: a token-clear failure is reported once as credentials_failed and never retried or confirmed', async () => {
        await inProduction(async ({ main, steps, tokens }) => {
          // A record whose key disagrees with its identity: main's token
          // store refuses to clear anything rather than guess.
          const file = s14Path.join(mockState.dataDir, 'mcp-oauth-tokens.json');
          const stored = JSON.parse(
            await s14FsPromises.readFile(file, 'utf8'),
          ) as {
            records: Record<string, Record<string, unknown>>;
          };
          stored.records['mismatched-key'] = {
            ...stored.records[`${OTHER_SERVER}:${CONFIG_ID}`],
          };
          await s14FsPromises.writeFile(file, JSON.stringify(stored));
          await expect(resume(main)).resolves.toEqual({
            ...stage('unknown', false, 'pending'),
            code: 'credentials_failed',
          });
          expect(steps).toEqual(['force']);
          await expect(accessToken(tokens, 'abc')).resolves.toBe('access-abc');
        });
        expect(mockState.wire.map((entry) => entry.name)).toEqual([FORCE]);
        expect(mockWarn).toHaveBeenCalledWith(
          'MCP forced removal could not clear saved sign-ins',
          expect.objectContaining({ phase: 'tokenClear' }),
        );
      }, 30_000);

      it('forced removal: an inspection owner change while the token clear waits in its queue keeps the sign-ins and confirms nothing', async () => {
        await inProduction(async ({ main, steps, tokens }) => {
          const { mcpConfigRepository } = await import('../mcp/config-store');
          let owner = 'device-a/account-a';
          let ownerChangesWhileQueued = true;
          // Main's real token store; the owner changes once the clear runs
          // inside its queue, after every check made before it.
          const clear = tokens.clearMcpOAuthTokensForServer;
          // Restored below so the spies don't keep this registry alive.
          const spies = [
            jest
              .spyOn(mcpConfigRepository, 'consumeInspection')
              .mockReturnValue(true),
            jest
              .spyOn(mcpConfigRepository, 'inspectionOwner')
              .mockImplementation(() => owner),
            jest
              .spyOn(tokens, 'clearMcpOAuthTokensForServer')
              .mockImplementation((serverId, validateCurrent) =>
                clear(serverId, async () => {
                  if (ownerChangesWhileQueued) owner = 'device-a/account-b';
                  await validateCurrent?.();
                }),
              ),
          ];
          try {
            const inspectedForce = (): Promise<unknown> =>
              main.instruction(
                FORCE as never,
                {
                  serverId: 'abc',
                  mode: 'preserve-evidence',
                  inspectedState: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                },
                { caller: FORCE_CALLER },
              );
            await expect(inspectedForce()).resolves.toEqual({
              ...stage('unknown', false, 'pending'),
              code: 'credentials_failed',
            });
            expect(steps).toEqual(['force']);
            await expect(accessToken(tokens, 'abc')).resolves.toBe(
              'access-abc',
            );
            expect(mockWarn).toHaveBeenCalledWith(
              'MCP forced removal could not clear saved sign-ins',
              expect.objectContaining({ phase: 'tokenClear' }),
            );
            // An unchanged owner clears once and confirms.
            ownerChangesWhileQueued = false;
            await expect(inspectedForce()).resolves.toEqual(
              stage('complete', true, 'complete'),
            );
            expect(steps).toEqual(['force', 'force', 'confirm']);
            await expect(accessToken(tokens, 'abc')).resolves.toBeNull();
            await expect(accessToken(tokens, OTHER_SERVER)).resolves.toBe(
              `access-${OTHER_SERVER}`,
            );
          } finally {
            for (const spy of spies) spy.mockRestore();
          }
        });
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          FORCE,
          FORCE,
          CONFIRM,
        ]);
      }, 30_000);

      it('forced removal: a scope switch while the confirm waits for its session sends nothing; the receipt stays pending and resumes', async () => {
        await inProduction(async ({ main, steps, tokens }) => {
          const { withMcpRemovalAdmission } =
            await import('../canopy-runtime/mcp-removal-admission');
          // The account or workspace changes once the confirm's daemon
          // session is set up (force opened the first): after any check main
          // makes before the send.
          let switched = true;
          const validateCurrent = (): Promise<void> =>
            switched && mockState.sessionsOpened >= 2
              ? Promise.reject(new Error('scope changed'))
              : Promise.resolve();
          await expect(
            withMcpRemovalAdmission(validateCurrent, () => resume(main)),
          ).resolves.toEqual({
            ...stage('unknown', false, 'pending'),
            code: 'credentials_failed',
          });
          expect(mockState.wire.map((entry) => entry.name)).toEqual([FORCE]);
          expect(steps).toEqual(['force']);
          // Back in the original scope, the receipt resumes and confirms.
          switched = false;
          await expect(
            withMcpRemovalAdmission(validateCurrent, () => resume(main)),
          ).resolves.toEqual(stage('complete', true, 'complete'));
          expect(steps).toEqual(['force', 'force', 'confirm']);
          await expect(accessToken(tokens, 'abc')).resolves.toBeNull();
        });
        expect(mockState.wire.map((entry) => entry.name)).toEqual([
          FORCE,
          FORCE,
          CONFIRM,
        ]);
      }, 30_000);

      it('forced removal: a latched or unreachable daemon refuses with the outage before anything is sent; tokens untouched', async () => {
        await inProduction(
          async ({ main, steps, tokens, OperationError, classification }) => {
            mockState.latched = true;
            const refusal = await resume(main).then(
              () => null,
              (error: unknown) => error,
            );
            expect(refusal).toBeInstanceOf(OperationError);
            expect(
              (refusal as S14CoreRuntime.CanopyOperationError).payload,
            ).toMatchObject(OUTAGE);
            expect(refusal).not.toHaveProperty('payload.code');
            expect(classification(refusal)?.code).toBe(
              'external.service_unavailable',
            );
            mockState.latched = false;
            mockState.setupFailure = 'connect';
            await expect(resume(main)).rejects.toMatchObject({
              payload: OUTAGE,
            });
            expect(steps).toEqual([]);
            await expect(accessToken(tokens, 'abc')).resolves.toBe(
              'access-abc',
            );
          },
        );
        expect(mockState.wire).toEqual([]);
      }, 30_000);

      it('forced removal: a daemon without the operation asks for a restart; nothing is sent', async () => {
        await inProduction(async ({ main, steps, tokens }) => {
          mockState.advertised = new Set();
          await expect(resume(main)).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              message: RESTART,
              retry: { kind: 'never' },
            },
          });
          expect(steps).toEqual([]);
          await expect(accessToken(tokens, 'abc')).resolves.toBe('access-abc');
        });
        expect(mockState.wire).toEqual([]);
      }, 30_000);

      it('forced removal: a reply lost after the send is unconfirmed, never replayed, and clears nothing', async () => {
        await inProduction(async ({ main, tokens }) => {
          mockState.postSend = 'connection_lost';
          await expect(resume(main)).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              message:
                'The change may have completed. Refresh to check before you try again.',
              retry: { kind: 'never' },
            },
          });
          await expect(accessToken(tokens, 'abc')).resolves.toBe('access-abc');
        });
        expect(mockState.wire.map((entry) => entry.name)).toEqual([FORCE]);
      }, 30_000);

      it('harness installs: not offered is capability_unavailable; unavailable is retry same_request for reads and never for writes', async () => {
        const main = mockState.runtime;
        if (!main) throw new Error('no runtime');
        const serverId = nextServerId();
        const startedAt = new Date().toISOString();
        const install = (): Promise<unknown> =>
          main.instruction(
            'core.catalog.mcpServer.harnessInstall.install' as never,
            {
              serverId,
              configId: CONFIG_ID,
              startedAt,
              targets: ['claude'],
              pending: [],
              states: { claude: { status: 'installed', updatedAt: startedAt } },
            },
            { caller: CALLER },
          );
        const list = (): Promise<unknown> =>
          main.query(
            'core.catalog.mcpServer.harnessInstall.list' as never,
            {},
            { caller: CALLER },
          );

        mockState.advertised.clear();
        for (const call of [install, list]) {
          await expect(call()).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              message: RESTART,
              retry: { kind: 'never' },
            },
          });
        }

        mockState.advertised = new Set(ALL_OPERATIONS);
        mockState.latched = true;
        await expect(install()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: TRY_AGAIN,
            retry: { kind: 'never' },
          },
        });
        await expect(list()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: TRY_AGAIN,
            retry: { kind: 'same_request' },
          },
        });
        expect(mockState.wire).toEqual([]);
      });
    });

    describe('throws before send for every pre-send failure condition', () => {
      const setups: [
        string,
        () => void,
        string | null,
        'unavailable' | 'capability_unavailable',
      ][] = [
        [
          'with the daemon latched',
          () => (mockState.latched = true),
          null,
          'unavailable',
        ],
        [
          'when the daemon cannot be reached',
          () => (mockState.setupFailure = 'connect'),
          'start_failed',
          'unavailable',
        ],
        [
          'when the daemon host cannot be set up',
          () => (mockState.setupFailure = 'files'),
          'host_unavailable',
          'unavailable',
        ],
        [
          'under another data root',
          () => (mockState.daemonDataRoot = s14Path.join(root, 'elsewhere')),
          null,
          'unavailable',
        ],
        [
          // Version skew: asking again in this session can't succeed.
          'when the daemon does not advertise the operation',
          () => mockState.advertised.clear(),
          null,
          'capability_unavailable',
        ],
      ];
      it.each(setups)(
        '%s, for every op',
        async (_label, arrange, noted, kind) => {
          arrange();
          const serverId = nextServerId();
          const startedAt = new Date().toISOString();
          await expect(
            mcpHarnessInstallRecordsThroughCore.install({
              serverId,
              configId: CONFIG_ID,
              startedAt,
              targets: ['claude'],
              pending: [],
              states: { claude: { status: 'installed', updatedAt: startedAt } },
            }),
          ).rejects.toMatchObject({ payload: { kind } });
          expect(mockState.wire).toEqual([]);
          expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
          if (noted === null)
            expect(mockHealth.noteFallback).not.toHaveBeenCalled();
          else
            expect(mockHealth.noteFallback).toHaveBeenCalledWith(
              'mcp_harness_installs',
              noted,
            );
        },
      );
    });

    it.each([
      'core.catalog.mcpServer.harnessInstall.install',
      'core.catalog.mcpServer.harnessInstall.retry',
      'core.catalog.mcpServer.harnessInstall.resync',
      'core.catalog.mcpServer.harnessInstall.forget',
      'core.catalog.mcpServer.harnessInstall.list',
    ])(
      'never replays %s in process after the connection drops under it',
      async (operation) => {
        const serverId = nextServerId();
        const files = new Map([[serverId, serverFile(serverId)]]);
        // Seed a record on the daemon for retry and resync to find.
        await installMcpServerForHarnesses(deps(files), {
          serverId,
          configId: CONFIG_ID,
          harnesses: ['claude', 'cursor'],
        });
        const before = await s14FsPromises.readFile(daemonRecordFile(), 'utf8');
        mockState.advertised = new Set([operation]);
        mockState.postSend = 'connection_lost';
        const run: Record<string, () => Promise<unknown>> = {
          'core.catalog.mcpServer.harnessInstall.install': () =>
            installMcpServerForHarnesses(deps(files), {
              serverId,
              configId: CONFIG_ID,
              harnesses: ['claude'],
            }),
          'core.catalog.mcpServer.harnessInstall.forget': () =>
            forgetMcpServerHarnessInstalls(
              mcpHarnessInstallRecordsThroughCore,
              serverId,
            ),
          'core.catalog.mcpServer.harnessInstall.list': () =>
            mcpHarnessInstallRecordsThroughCore.list(),
          'core.catalog.mcpServer.harnessInstall.retry': () =>
            mcpHarnessInstallRecordsThroughCore.retry({
              serverId,
              harness: 'cursor',
              configId: CONFIG_ID,
              startedAt: new Date().toISOString(),
              state: {
                status: 'installed',
                updatedAt: new Date().toISOString(),
              },
            }),
          'core.catalog.mcpServer.harnessInstall.resync': () =>
            mcpHarnessInstallRecordsThroughCore.resync({
              serverId,
              configId: CONFIG_ID,
              startedAt: new Date().toISOString(),
              states: {},
            }),
        };
        await expect(run[operation]?.()).rejects.toThrow(
          operation === 'core.catalog.mcpServer.harnessInstall.list'
            ? "The app's background service stopped before it finished this request."
            : "The app's background service stopped before it confirmed this change.",
        );
        expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
        expect(await s14FsPromises.readFile(daemonRecordFile(), 'utf8')).toBe(
          before,
        );
      },
    );

    it("keeps the daemon's refusal as the answer, in the words main always used", async () => {
      const serverId = nextServerId();
      const files = new Map([[serverId, serverFile(serverId)]]);
      await installMcpServerForHarnesses(deps(files), {
        serverId,
        configId: CONFIG_ID,
        harnesses: ['claude'],
      });
      await expect(
        retryMcpServerHarnessInstall(deps(files), {
          serverId,
          harness: 'copilot',
        }),
      ).rejects.toThrow(
        `This server was not installed for ${CLAUDE_LABEL.copilot}.`,
      );
      // A retry the daemon finds removed is refused there, not replayed here.
      const startedAt = new Date().toISOString();
      await forgetMcpServerHarnessInstalls(
        mcpHarnessInstallRecordsThroughCore,
        serverId,
      );
      await expect(
        mcpHarnessInstallRecordsThroughCore.retry({
          serverId,
          harness: 'claude',
          configId: CONFIG_ID,
          startedAt,
          state: { status: 'installed', updatedAt: startedAt },
        }),
      ).rejects.toThrow(/^This server was removed\.$/);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('a removal during an Add still wins on the daemon: the Add writes nothing', async () => {
      const serverId = nextServerId();
      const files = new Map([[serverId, serverFile(serverId)]]);
      let release!: () => void;
      const staging = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const stagingStarted = new Promise<void>(
        (resolve) => (started = resolve),
      );
      const blocking: S14HarnessInstalls.McpHarnessStager = async () => {
        started();
        await staging;
      };
      const add = installMcpServerForHarnesses(
        deps(files, {
          stagers: { ...deps(files).stagers, claude: blocking },
          confirmedSetUpHarnesses: () =>
            Promise.resolve({ confirmed: [], pending: [] }),
        }),
        { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
      );
      await stagingStarted;
      await expect(
        forgetMcpServerHarnessInstalls(
          mcpHarnessInstallRecordsThroughCore,
          serverId,
        ),
      ).resolves.toBe(true);
      release();
      await expect(add).resolves.toBeNull();
      expect(
        (await mcpHarnessInstallRecordsThroughCore.list())[serverId],
      ).toBeUndefined();
    });

    it('a removal queued behind a commit in the core discards that commit', async () => {
      const serverId = nextServerId();
      const startedAt = new Date().toISOString();
      const commit = mcpHarnessInstallRecordsThroughCore.install({
        serverId,
        configId: CONFIG_ID,
        startedAt,
        targets: ['claude'],
        pending: [],
        states: { claude: { status: 'installed', updatedAt: startedAt } },
      });
      const forget = forgetMcpServerHarnessInstalls(
        mcpHarnessInstallRecordsThroughCore,
        serverId,
      );
      const [record, removed] = await Promise.all([commit, forget]);
      expect(removed).toBe(true);
      expect(record === null || record.configId === CONFIG_ID).toBe(true);
      expect(
        (await mcpHarnessInstallRecordsThroughCore.list())[serverId],
      ).toBeUndefined();
    });

    it('refuses a caller without the harness install grant', async () => {
      await expect(
        mockState.runtime?.query(
          'core.catalog.mcpServer.harnessInstall.list',
          {},
          { caller: { ...CALLER, grants: ['core.catalog.read'] } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(mockState.wire).toEqual([]);
    });
  });

  describe('provider connectors on the core (CAN-3166 S14)', () => {
    let codexHome: string;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousKey = process.env.ANTHROPIC_API_KEY;
    const previousToken = process.env.ANTHROPIC_AUTH_TOKEN;

    beforeEach(() => {
      codexHome = s14Fs.mkdtempSync(s14Path.join(root, 'codex-'));
      process.env.CODEX_HOME = codexHome;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_AUTH_TOKEN;
      s14Fs.mkdirSync(s14Path.join(codexHome, 'cache', 'codex_app_directory'), {
        recursive: true,
      });
      s14Fs.mkdirSync(s14Path.join(codexHome, 'cache', 'codex_apps_tools'), {
        recursive: true,
      });
      s14Fs.writeFileSync(
        s14Path.join(codexHome, 'cache', 'codex_app_directory', 'a.json'),
        JSON.stringify({
          connectors: [
            {
              id: 'gdrive',
              name: 'Google Drive',
              installUrl: 'https://chatgpt.com/apps/gdrive',
            },
            { id: 'other', name: 'Not Advertised' },
            { id: 'off', name: 'Slack', isEnabled: false },
          ],
        }),
      );
      s14Fs.writeFileSync(
        s14Path.join(codexHome, 'cache', 'codex_apps_tools', 'b.json'),
        JSON.stringify({ tools: [{ connector_id: 'gdrive' }] }),
      );
      mockState.catalog = {
        servers: [
          {
            key: 'gdrive',
            name: 'Google Drive',
            providerConnector: {
              providers: ['claude', 'codex'],
              codexConnectorId: 'gdrive',
            },
          },
          {
            key: 'slack',
            name: 'Slack',
            providerConnector: { providers: ['codex'] },
          },
          { key: 'plain', name: 'Plain server' },
        ],
      };
    });
    afterEach(() => {
      registerUserEnvironmentInjector(null);
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
      if (previousToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = previousToken;
    });

    it('keeps api-key-precedence when ANTHROPIC_API_KEY is set only through Canopy env, and sends no env value', async () => {
      registerUserEnvironmentInjector(() => ({
        ANTHROPIC_API_KEY: CANOPY_ONLY_KEY,
      }));
      // Use default CODEX_HOME so the daemon handles providerConnector.list;
      // the wire assertion below verifies the key never reaches the daemon.
      delete process.env.CODEX_HOME;
      const [claude, codex] = await listAdvertisedProviderConnectors();
      expect(claude).toEqual({
        provider: 'claude',
        connectors: [],
        unavailableReason: 'api-key-precedence',
        detail:
          'ANTHROPIC_API_KEY takes precedence over your claude.ai login, so account connectors are disabled.',
      });
      expect(mockClaudeCli).not.toHaveBeenCalled();
      expect(codex?.provider).toBe('codex');
      const sent = mockState.wire.filter(
        (call) => call.name === 'core.catalog.providerConnector.list',
      );
      expect(sent).toHaveLength(1);
      const wire = sent.map((call) => call.params).join('\n');
      expect(wire).not.toContain(CANOPY_ONLY_KEY);
      expect(wire).not.toContain('ANTHROPIC');
      const parsed = JSON.parse(sent[0]?.params ?? '{}') as {
        codexHomeHash?: unknown;
      };
      expect(Object.keys(parsed).sort()).toEqual(['catalog', 'codexHomeHash']);
      expect(parsed.codexHomeHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('serves custom CODEX_HOME from the daemon without sending the host path on the wire', async () => {
      mockClaudeCli.mockResolvedValue({
        stdout: 'claude.ai Google Drive: https://x - ✔ Connected\n',
        stderr: '',
      });
      // CODEX_HOME is set to a custom path by beforeEach; the daemon shares
      // that CODEX_HOME (via spawn env passthrough) and answers directly.
      const reply = await listAdvertisedProviderConnectors();
      const sent = mockState.wire.filter(
        (call) => call.name === 'core.catalog.providerConnector.list',
      );
      expect(sent).toHaveLength(1);
      const wire = sent.map((call) => call.params).join('\n');
      expect(wire).not.toContain(codexHome);
      expect(reply[1]).toEqual({
        provider: 'codex',
        connectors: [
          {
            name: 'Google Drive',
            displayName: 'Google Drive',
            connected: true,
            status: 'Connected',
            installUrl: 'https://chatgpt.com/apps/gdrive',
          },
        ],
        snapshotAt: expect.any(String) as unknown,
      });
      expect(reply[0]).toMatchObject({
        provider: 'claude',
        connectors: [{ name: 'claude.ai Google Drive', connected: true }],
      });
      // When the daemon is latched, custom CODEX_HOME fails closed (no silent in-process read).
      mockState.latched = true;
      mockState.wire = [];
      await expect(listAdvertisedProviderConnectors()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(mockState.wire).toEqual([]);
    });

    it('routes providerConnector.list to daemon for default and custom CODEX_HOME on darwin, linux, and win32', async () => {
      mockClaudeCli.mockResolvedValue({ stdout: '', stderr: '' });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        mockState.platform = platform;
        mockState.wire = [];
        const customReply = await listAdvertisedProviderConnectors();
        expect(mockState.wire.map((call) => call.name)).toContain(
          'core.catalog.providerConnector.list',
        );
        expect(customReply[1]?.connectors).toEqual([
          expect.objectContaining({ name: 'Google Drive', connected: true }),
        ]);
      }
      delete process.env.CODEX_HOME;
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        mockState.platform = platform;
        mockState.wire = [];
        await listAdvertisedProviderConnectors();
        expect(mockState.wire.map((call) => call.name)).toContain(
          'core.catalog.providerConnector.list',
        );
      }
    });

    it('redacts host paths from unreadable Codex app directory cache details on daemon and in-process', async () => {
      const fakeHome = s14Fs.mkdtempSync(
        s14Path.join(s14Os.tmpdir(), 's14-bad-codex-home-'),
      );
      try {
        const badDir = s14Path.join(
          fakeHome,
          '.codex',
          'cache',
          'codex_app_directory',
        );
        s14Fs.mkdirSync(badDir, { recursive: true });
        // Invalid JSON triggers read/parse error path without leaking any path.
        s14Fs.writeFileSync(
          s14Path.join(badDir, 'broken.json'),
          '{bad',
          'utf8',
        );
        delete process.env.CODEX_HOME;
        mockState.homeDir = fakeHome;
        mockClaudeCli.mockResolvedValue({ stdout: '', stderr: '' });

        const daemonReply = await listAdvertisedProviderConnectors();
        expect(daemonReply[1]).toMatchObject({
          provider: 'codex',
          unavailableReason: 'no-directory-cache',
          detail: "Codex's app directory cache could not be read.",
        });
        expect(daemonReply[1]?.detail).not.toContain(fakeHome);
      } finally {
        mockState.homeDir = null;
        s14Fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });

    it('declines with codexHomeMismatch when daemon has a different CODEX_HOME, keeps Claude usable, and logs codex_home_differs', async () => {
      // Simulate a daemon launched with a different CODEX_HOME than main's
      // current CODEX_HOME (e.g. attached to a daemon from another shell).
      const otherCodexHome = s14Fs.mkdtempSync(
        s14Path.join(root, 'codex-other-'),
      );
      const otherModule = createDaemonMcpHarnessInstalls({
        dataRoot: mockState.dataDir,
        environment: { CODEX_HOME: otherCodexHome },
      });
      mockState.daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
          instructions:
            CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: otherModule.handlers,
      }) as unknown as S14CoreRuntime.CanopyDispatcher;
      mockClaudeCli.mockResolvedValue({
        stdout: 'claude.ai Google Drive: https://x - ✔ Connected\n',
        stderr: '',
      });

      // The core operation itself declines with failed_precondition / codexHomeMismatch.
      await expect(
        listProviderConnectorsThroughCore([
          {
            name: 'Google Drive',
            providerConnector: {
              providers: ['claude', 'codex'],
              codexConnectorId: 'gdrive',
            },
          },
        ]),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.providerConnector.codexHomeMismatch',
          message:
            'The background service is configured with a different Codex home.',
        },
      });
      expect(
        mockState.wire.filter(
          (call) => call.name === 'core.catalog.providerConnector.list',
        ),
      ).toHaveLength(1);
      expect(mockWarn).toHaveBeenCalledWith(
        'MCP harness install operation unavailable',
        expect.objectContaining({ code: 'codex_home_differs' }),
      );

      // The desktop aggregator preserves Claude discovery while marking Codex
      // unavailable with the redacted mismatch detail (never silently reading otherCodexHome).
      mockState.wire = [];
      const [claude, codex] = await listAdvertisedProviderConnectors();
      expect(claude).toMatchObject({
        provider: 'claude',
        connectors: [{ name: 'claude.ai Google Drive', connected: true }],
      });
      expect(codex).toEqual({
        provider: 'codex',
        connectors: [],
        unavailableReason: 'no-directory-cache',
        detail:
          'The background service is configured with a different Codex home.',
      });
      expect(codex?.detail).not.toContain(codexHome);
      expect(codex?.detail).not.toContain(otherCodexHome);
    });

    it('retries legacy daemon without codexHomeHash on default home, but declines on custom CODEX_HOME', async () => {
      // Simulate an older daemon whose strict request schema rejects codexHomeHash.
      const baseDaemon = mockState.daemon;
      const legacyDaemon = {
        ...baseDaemon,
        query: (
          name: string,
          params: Record<string, unknown>,
          opts: unknown,
        ) => {
          if (
            name === 'core.catalog.providerConnector.list' &&
            'codexHomeHash' in params
          ) {
            return Promise.reject(
              new CanopyOperationError({
                kind: 'invalid_argument',
                message: 'Invalid operation parameters.',
                retry: { kind: 'never' },
              }),
            );
          }
          return (
            baseDaemon as unknown as {
              query: (n: string, p: unknown, o: unknown) => Promise<unknown>;
            }
          ).query(name, params, opts);
        },
      } as unknown as S14CoreRuntime.CanopyDispatcher;
      mockState.daemon = legacyDaemon;
      mockClaudeCli.mockResolvedValue({
        stdout: 'claude.ai Google Drive: https://x - ✔ Connected\n',
        stderr: '',
      });

      // Custom CODEX_HOME: must NOT retry without hash; declines with codexHomeMismatch while keeping Claude usable.
      const [claudeCustom, codexCustom] =
        await listAdvertisedProviderConnectors();
      expect(
        mockState.wire.filter(
          (call) => call.name === 'core.catalog.providerConnector.list',
        ),
      ).toHaveLength(1);
      expect(claudeCustom).toMatchObject({
        provider: 'claude',
        connectors: [{ name: 'claude.ai Google Drive', connected: true }],
      });
      expect(codexCustom).toEqual({
        provider: 'codex',
        connectors: [],
        unavailableReason: 'no-directory-cache',
        detail:
          'The background service is configured with a different Codex home.',
      });

      // Default CODEX_HOME: retries without codexHomeHash and succeeds on the legacy daemon.
      const fakeHome = s14Fs.mkdtempSync(
        s14Path.join(s14Os.tmpdir(), 's14-legacy-home-'),
      );
      try {
        s14Fs.cpSync(codexHome, s14Path.join(fakeHome, '.codex'), {
          recursive: true,
        });
        delete process.env.CODEX_HOME;
        mockState.homeDir = fakeHome;
        mockState.wire = [];
        const [, codexDefault] = await listAdvertisedProviderConnectors();
        expect(
          mockState.wire.filter(
            (call) => call.name === 'core.catalog.providerConnector.list',
          ),
        ).toHaveLength(2);
        expect(codexDefault?.connectors).toEqual([
          expect.objectContaining({ name: 'Google Drive', connected: true }),
        ]);
      } finally {
        mockState.homeDir = null;
        s14Fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });

    it('throws unavailable before send, McpHarnessInstallUnconfirmedError after send', async () => {
      mockClaudeCli.mockResolvedValue({ stdout: '', stderr: '' });
      delete process.env.CODEX_HOME;
      // Pre-send: daemon unreachable → CanopyOperationError unavailable
      mockState.setupFailure = 'connect';
      await expect(listAdvertisedProviderConnectors()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(mockState.wire).toEqual([]);
      expect(mockHealth.noteFallback).toHaveBeenCalledWith(
        'mcp_harness_installs',
        'start_failed',
      );
      // Post-send: connection dropped → McpHarnessInstallUnconfirmedError
      mockState.setupFailure = 'none';
      mockState.postSend = 'connection_lost';
      await expect(listAdvertisedProviderConnectors()).rejects.toThrow(
        "The app's background service stopped before it finished this request.",
      );
    });

    it('routes providerConnector.list to the daemon over a populated default home', async () => {
      mockClaudeCli.mockResolvedValue({ stdout: '', stderr: '' });
      const fakeHome = s14Fs.mkdtempSync(
        s14Path.join(s14Os.tmpdir(), 's14-fake-home-'),
      );
      try {
        const defaultCodex = s14Path.join(fakeHome, '.codex');
        s14Fs.cpSync(codexHome, defaultCodex, { recursive: true });
        delete process.env.CODEX_HOME;
        mockState.homeDir = fakeHome;

        const daemonReply = await listAdvertisedProviderConnectors();
        expect(
          mockState.wire.filter(
            (call) => call.name === 'core.catalog.providerConnector.list',
          ),
        ).toHaveLength(1);
        expect(daemonReply[1]?.unavailableReason).toBeUndefined();
        expect(daemonReply[1]?.connectors).toEqual([
          expect.objectContaining({
            name: 'Google Drive',
            displayName: 'Google Drive',
            connected: true,
          }),
        ]);
      } finally {
        mockState.homeDir = null;
        s14Fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });

    it('skips the Claude CLI when the catalog advertises no Claude connector', async () => {
      mockState.catalog = {
        servers: [
          {
            key: 'slack',
            name: 'Slack',
            providerConnector: { providers: ['codex'] },
          },
        ],
      };
      const [claude] = await listAdvertisedProviderConnectors();
      expect(claude).toEqual({ provider: 'claude', connectors: [] });
      expect(mockClaudeCli).not.toHaveBeenCalled();
    });
  });

  // The renderer relay must never reach any of the six S14 operations.
  // RENDERER_RELAY_GRANTS withholding is pinned in plan-lifecycle-golden.test.ts.
  describe('renderer relay withholds harness install grant (CAN-9911)', () => {
    it('the relay surface refuses all six S14 operations on every surface and mode', () => {
      const checks: Array<['query' | 'instruction', string]> = [
        ['instruction', 'core.catalog.mcpServer.harnessInstall.install'],
        ['instruction', 'core.catalog.mcpServer.harnessInstall.retry'],
        ['instruction', 'core.catalog.mcpServer.harnessInstall.resync'],
        ['instruction', 'core.catalog.mcpServer.harnessInstall.forget'],
        ['query', 'core.catalog.mcpServer.harnessInstall.list'],
        ['query', 'core.catalog.providerConnector.list'],
      ];
      for (const surface of ['main', 'app-advisor'] as const) {
        for (const mode of ['authority', 'read-only'] as const) {
          for (const [kind, method] of checks) {
            expect(relayAllows(surface, kind, method, mode)).toBe(false);
          }
        }
      }
    });

    it('the relay surface refuses the main-only MCP account operations (CAN-9913)', () => {
      const ops = [
        'get',
        'list',
        'tools.listUpstream',
        'remove',
        'disconnect',
        'tools.set',
      ];
      for (const surface of ['main', 'app-advisor'] as const)
        for (const mode of ['authority', 'read-only'] as const)
          for (const kind of ['query', 'instruction'] as const)
            for (const op of ops)
              expect(
                relayAllows(
                  surface,
                  kind,
                  `core.catalog.mcpAccount.${op}`,
                  mode,
                ),
              ).toBe(false);
    });
  });

  // The daemon's side: commits land in <data>/mcp-servers/harness-installs.json
  // only and refuse callers without MCP_HARNESS_INSTALL_GRANT. Proven-peer grant
  // admission via connectionCaller is pinned in apps/core-daemon/src/__tests__/daemon.test.ts.
  describe('daemon MCP harness install records (CAN-3166 S14)', () => {
    it('commits under the data root only and refuses a caller without the grant', async () => {
      const daemonRoot = s14Fs.mkdtempSync(
        s14Path.join(s14Os.tmpdir(), 'daemon-harness-installs-'),
      );
      try {
        const module = createDaemonMcpHarnessInstalls({ dataRoot: daemonRoot });
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
            instructions:
              CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: module.handlers,
        });
        const caller: S14Protocol.CanopyCallerDescriptor = {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:mcp-harness-installs',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: [MCP_HARNESS_INSTALL_GRANT],
        };
        const startedAt = new Date().toISOString();
        const { record } = await dispatcher.instruction(
          'core.catalog.mcpServer.harnessInstall.install',
          {
            serverId: 'abc-123',
            configId: 'def-456',
            startedAt,
            targets: ['claude'],
            pending: ['codex'],
            states: { claude: { status: 'installed', updatedAt: startedAt } },
          },
          { caller },
        );
        expect(record?.harnesses).toEqual({
          claude: { status: 'installed', updatedAt: startedAt },
          codex: {
            status: 'failed',
            reason: "Its setup check didn't finish in time.",
            updatedAt: expect.any(String) as unknown,
          },
        });
        const file = s14Path.join(
          daemonRoot,
          'mcp-servers',
          'harness-installs.json',
        );
        expect(s14Fs.existsSync(file)).toBe(true);
        expect(
          Object.keys(
            (
              JSON.parse(s14Fs.readFileSync(file, 'utf8')) as {
                servers: object;
              }
            ).servers,
          ),
        ).toEqual(['abc-123']);
        // An id that could leave the folder is refused before any write.
        await expect(
          dispatcher.instruction(
            'core.catalog.mcpServer.harnessInstall.install',
            {
              serverId: '../escape',
              configId: 'def-456',
              startedAt,
              targets: [],
              pending: [],
              states: {},
            },
            { caller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.query(
            'core.catalog.mcpServer.harnessInstall.list',
            {},
            {
              caller: {
                ...caller,
                grants: [
                  'core.catalog.read',
                  MCP_PROVIDER_CONNECTOR_READ_GRANT,
                ],
              },
            },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.query(
            'core.catalog.providerConnector.list',
            { catalog: [] },
            { caller: { ...caller, grants: ['core.catalog.read'] } },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.query(
            'core.catalog.providerConnector.list',
            { catalog: [] },
            {
              caller: {
                ...caller,
                grants: [MCP_PROVIDER_CONNECTOR_READ_GRANT],
              },
            },
          ),
        ).resolves.toMatchObject({ claudeAdvertised: false });
      } finally {
        s14Fs.rmSync(daemonRoot, { recursive: true, force: true });
      }
    });

    /*
     * CAN-9911 fence: every writer of a record file holds one cross-process
     * lock around its read-modify-write. Here a real second OS process (a
     * second daemon or CLI host on the same data root) reads the file, then
     * pauses before it writes the record it read back. The daemon's removal
     * must wait for it and land after it, so the removed record stays gone.
     * The control row runs the same second process without the fence and
     * shows the resurrection the fence prevents, so this row cannot pass
     * vacuously.
     */
    const SECOND_WRITER = `
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const repo = process.env.FENCE_REPO;
const load = (file) => import(pathToFileURL(join(repo, file)).href);
const { createMcpHarnessInstallRecordStore } = await load('packages/core-runtime/src/node/catalog/mcp-harness-install.ts');
const { createHarnessInstallNodeDisk } = await load('packages/core-runtime/src/node/catalog/harness-install-node-disk.ts');
const lock = await load('packages/core-platform/src/owner-lock-file.ts');
const { flushDirectory } = await load('packages/core-platform/src/directory-flush.ts');
const shared = createHarnessInstallNodeDisk({ ...lock, flushDirectory });
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const disk = {
  ...shared,
  ...(process.env.FENCE_MODE === 'unfenced'
    ? { withWriteLock: (_path, operation) => operation() }
    : {}),
  writeText: async (path, text) => {
    process.stdout.write('holding\\n');
    await lines.next();
    await shared.writeText(path, text);
  },
};
const store = createMcpHarnessInstallRecordStore(() => process.env.FENCE_FILE, disk);
await store.update(process.env.FENCE_KEY, () => JSON.parse(process.env.FENCE_RECORD));
process.stdout.write('done\\n');
process.exit(0);
`;

    async function raceSecondWriter(
      mode: 'fenced' | 'unfenced',
    ): Promise<{ removalWaited: boolean; onDisk: string[]; listed: string[] }> {
      const daemonRoot = s14Fs.mkdtempSync(
        s14Path.join(s14Os.tmpdir(), 'daemon-harness-fence-'),
      );
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<number | null> | undefined;
      try {
        const module = createDaemonMcpHarnessInstalls({ dataRoot: daemonRoot });
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
            instructions:
              CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: module.handlers,
        });
        const context = {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:mcp-harness-installs',
            authorityId: 'local',
            interfaceKind: 'desktop',
            grants: [MCP_HARNESS_INSTALL_GRANT],
          } satisfies S14Protocol.CanopyCallerDescriptor,
        };
        const startedAt = new Date().toISOString();
        const { record } = await dispatcher.instruction(
          'core.catalog.mcpServer.harnessInstall.install',
          {
            serverId: 'aaa-111',
            configId: 'def-456',
            startedAt,
            targets: ['claude'],
            pending: [],
            states: { claude: { status: 'installed', updatedAt: startedAt } },
          },
          context,
        );
        const file = s14Path.join(
          daemonRoot,
          'mcp-servers',
          'harness-installs.json',
        );
        const script = s14Path.join(daemonRoot, 'second-writer.mjs');
        s14Fs.writeFileSync(script, SECOND_WRITER);
        const environment: NodeJS.ProcessEnv = {
          ...process.env,
          FENCE_REPO: s14Path.resolve(__dirname, '../../../../..'),
          FENCE_MODE: mode,
          FENCE_FILE: file,
          FENCE_KEY: 'bbb-222',
          FENCE_RECORD: JSON.stringify(record),
        };
        delete environment.NODE_OPTIONS;
        child = spawn(
          process.execPath,
          ['--import', pathToFileURL(require.resolve('tsx')).href, script],
          { env: environment, stdio: ['pipe', 'pipe', 'inherit'] },
        );
        const spawned = child;
        exited = new Promise<number | null>((resolve) =>
          spawned.once('exit', resolve),
        );
        const childExited = exited;
        let output = '';
        const waiters: Array<() => void> = [];
        spawned.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          for (const check of [...waiters]) check();
        });
        const saw = (marker: string): Promise<void> =>
          new Promise((resolve, reject) => {
            if (output.includes(marker)) {
              resolve();
              return;
            }
            let settled = false;
            const cleanup = (): void => {
              const index = waiters.indexOf(check);
              if (index !== -1) waiters.splice(index, 1);
            };
            const check = (): void => {
              if (!settled && output.includes(marker)) {
                settled = true;
                cleanup();
                resolve();
              }
            };
            waiters.push(check);
            void childExited.then(() => {
              if (!settled) {
                settled = true;
                cleanup();
                reject(new Error(`second writer exited before ${marker}`));
              }
            });
          });
        // The second process has read the record file (the record is in it)
        // and holds its write.
        await saw('holding');
        let removalSettled = false;
        const removal = dispatcher
          .instruction(
            'core.catalog.mcpServer.harnessInstall.forget',
            { serverId: 'aaa-111' },
            context,
          )
          .finally(() => {
            removalSettled = true;
          });
        let removalWaited: boolean;
        if (mode === 'unfenced') {
          // Without a fence, the daemon's removal finishes while the second
          // process is still paused before writing its stale snapshot back.
          await expect(removal).resolves.toEqual({ removed: true });
          removalWaited = !removalSettled;
          spawned.stdin?.write('go\n');
          await saw('done');
          expect(await childExited).toBe(0);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 750));
          removalWaited = !removalSettled;
          spawned.stdin?.write('go\n');
          await saw('done');
          expect(await childExited).toBe(0);
          await expect(removal).resolves.toEqual({ removed: true });
        }
        const onDisk = Object.keys(
          (JSON.parse(s14Fs.readFileSync(file, 'utf8')) as { servers: object })
            .servers,
        ).sort();
        const { records } = await dispatcher.query(
          'core.catalog.mcpServer.harnessInstall.list',
          {},
          context,
        );
        return { removalWaited, onDisk, listed: Object.keys(records).sort() };
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill();
          await exited;
        }
        s14Fs.rmSync(daemonRoot, { recursive: true, force: true });
      }
    }

    it('a second process writing the record file cannot resurrect a record the daemon removed', async () => {
      await expect(raceSecondWriter('fenced')).resolves.toEqual({
        removalWaited: true,
        onDisk: ['bbb-222'],
        listed: ['bbb-222'],
      });
    }, 60_000);

    it('control: without the fence the same second process resurrects the removed record', async () => {
      await expect(raceSecondWriter('unfenced')).resolves.toEqual({
        removalWaited: false,
        onDisk: ['aaa-111', 'bbb-222'],
        listed: ['aaa-111', 'bbb-222'],
      });
    }, 60_000);
  });

  // CAN-9911 T14: core-daemon stages Claude, Codex, Cursor and OpenCode in two
  // steps (stage -> lease, commit) and publishes the record under the
  // configuration fence. This computer's windows use it (T14B-2b, below).
  describe('MCP harness staging on the core (CAN-9911 T14)', () => {
    const T14_COMMAND = 'golden-t14-mcp-tool';
    const T14_SECRET = 'golden-t14-secret-6d1e';
    const OP_STAGE = 'core.catalog.mcpServer.harnessInstall.stage';
    const OP_COMMIT = 'core.catalog.mcpServer.harnessInstall.commit';
    let binDir: string;

    beforeAll(() => {
      binDir = s14Fs.mkdtempSync(s14Path.join(root, 't14-bin-'));
      const tool = s14Path.join(binDir, T14_COMMAND);
      s14Fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    });

    const facts = (path = binDir): S14Protocol.McpHarnessStagingFacts => ({
      version: 1,
      path,
      bundledBinDir: s14Path.join(root, 'bundled-bin'),
      cursor: { http: true, sse: true },
    });

    /** Writes the server file where the daemon reads it; answers main's copy. */
    function writeServer(
      serverId: string,
      args: string[] = ['--golden'],
    ): S14McpTypes.McpServerFile {
      const at = '2026-12-12T08:00:00.000Z';
      const file = {
        version: 1,
        server: {
          definition: {
            id: serverId,
            name: 'Golden Tool',
            description: '',
            type: 'command',
            command: T14_COMMAND,
            args,
            createdAt: at,
            updatedAt: at,
          },
          configs: [
            {
              id: CONFIG_ID,
              name: 'default',
              description: '',
              enabled: true,
              envVars: { GOLDEN_TOKEN: T14_SECRET },
              extraArgs: [],
              extraHeaders: {},
              authToken: T14_SECRET,
              createdAt: at,
              updatedAt: at,
            },
          ],
        },
      };
      const dir = s14Path.join(mockState.daemonDataRoot, 'mcp-servers');
      s14Fs.mkdirSync(dir, { recursive: true });
      s14Fs.writeFileSync(
        s14Path.join(dir, `server-${serverId}.json`),
        JSON.stringify(file),
      );
      return file as unknown as S14McpTypes.McpServerFile;
    }

    const notInMain = jest.fn(() => {
      throw new Error('main staged a core harness');
    });
    const copilotStaged = jest.fn();

    /** Main's deps for the on-core flow: only Copilot may stage here. */
    function coreDeps(
      files: Map<string, S14McpTypes.McpServerFile>,
    ): S14HarnessInstalls.McpHarnessInstallDeps {
      return deps(files, {
        stagers: {
          claude: notInMain,
          codex: notInMain,
          cursor: notInMain,
          copilot: (server) => {
            copilotStaged(server.name);
          },
          opencode: notInMain,
        },
        confirmedSetUpHarnesses: () =>
          Promise.resolve({ confirmed: [], pending: [] }),
      });
    }

    const wireNames = (): string[] => mockState.wire.map(({ name }) => name);
    const daemonRecords = async (): Promise<Record<string, unknown>> =>
      s14Fs.existsSync(daemonRecordFile())
        ? (((await readJson(daemonRecordFile())) as { servers: object })
            .servers as Record<string, unknown>)
        : {};

    /**
     * The daemon's stage and commit, dispatched in-process over one module
     * (its leases live there), independently of the desktop caller.
     */
    function daemonStaging(): {
      stage: (
        request: Omit<S14Protocol.CatalogMcpHarnessStageParams, '_meta'>,
      ) => Promise<{ lease: string; states: Record<string, unknown> }>;
      commit: (lease: string) => Promise<unknown>;
    } {
      const daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
          instructions:
            CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: createDaemonMcpHarnessInstalls({
          dataRoot: mockState.daemonDataRoot,
        }).handlers,
      });
      const context = { caller: CALLER };
      return {
        stage: (request) => daemon.instruction(OP_STAGE, request, context),
        commit: (lease) => daemon.instruction(OP_COMMIT, { lease }, context),
      };
    }

    beforeEach(() => {
      notInMain.mockClear();
      copilotStaged.mockClear();
    });

    afterEach(() => {
      expect(notInMain).not.toHaveBeenCalled();
    });

    it('commits the daemon lease alone and stages only Copilot in main', async () => {
      const serverId = nextServerId();
      const files = new Map([[serverId, writeServer(serverId)]]);
      let issuedLease: string | undefined;
      const record = await installMcpServerForHarnessesOnCore(
        coreDeps(files),
        {
          ...mcpHarnessStagingThroughCore,
          stage: async (request) => {
            const result = await mcpHarnessStagingThroughCore.stage(request);
            issuedLease = result.lease;
            return result;
          },
        },
        facts,
        {
          serverId,
          configId: CONFIG_ID,
          harnesses: ['claude', 'codex', 'cursor', 'copilot', 'opencode'],
        },
      );
      expect(record?.harnesses).toEqual({
        claude: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
        codex: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
        cursor: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
        copilot: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
        opencode: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
      });
      expect(copilotStaged).toHaveBeenCalledTimes(1);
      expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
      expect(issuedLease).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.parse(mockState.wire[1]?.params ?? '{}')).toEqual({
        lease: issuedLease,
      });
      expect(Object.keys(await daemonRecords())).toEqual([serverId]);
      // No record write in main.
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
      // Host PATH is allowed. The configured server environment stays local.
      const wire = mockState.wire.map(({ params }) => params).join('\n');
      expect(wire).not.toContain(T14_SECRET);
      expect(wire).not.toContain('GOLDEN_TOKEN');
      expect(wire).not.toContain(T14_COMMAND);
      const staged = JSON.parse(mockState.wire[0]?.params ?? '{}') as {
        facts: Record<string, unknown>;
        mainStates: Record<string, unknown>;
      };
      expect(Object.keys(staged.mainStates)).toEqual(['copilot']);
      expect(Object.keys(staged.facts).sort()).toEqual([
        'bundledBinDir',
        'cursor',
        'path',
        'version',
      ]);
    });

    it('a reused lease is refused and writes nothing more', async () => {
      const serverId = nextServerId();
      writeServer(serverId);
      const core = daemonStaging();
      const { lease } = await core.stage({
        kind: 'install',
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        targets: ['claude'],
        pending: [],
        mainStates: {},
      });
      await expect(core.commit(lease)).resolves.toMatchObject({
        record: { configId: CONFIG_ID },
      });
      await expect(core.commit(lease)).rejects.toThrow(
        'This change expired. Reopen this connection and try again.',
      );
    });

    it('an expired lease is refused and writes nothing', async () => {
      const serverId = nextServerId();
      writeServer(serverId);
      const core = daemonStaging();
      const { lease } = await core.stage({
        kind: 'install',
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        targets: ['claude'],
        pending: [],
        mainStates: {},
      });
      const realNow = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(realNow + 31_000);
      try {
        await expect(core.commit(lease)).rejects.toThrow(
          'This change expired. Reopen this connection and try again.',
        );
      } finally {
        clock.mockRestore();
      }
      expect(await daemonRecords()).toEqual({});
    });

    it.each(['server file changed', 'lease expired'])(
      '%s while the commit waits on the record writer lock refuses the lease and publishes nothing',
      async (reason) => {
        const serverId = nextServerId();
        writeServer(serverId);
        let release = (): void => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let arrived = (): void => undefined;
        const atLock = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        let held = false;
        const disk: NonNullable<
          Parameters<typeof createDaemonMcpHarnessInstalls>[0]['disk']
        > = {
          readText: async (path) =>
            s14Fs.existsSync(path)
              ? s14FsPromises.readFile(path, 'utf8')
              : undefined,
          writeText: async (path, text) => {
            await s14FsPromises.mkdir(s14Path.dirname(path), {
              recursive: true,
            });
            await s14FsPromises.writeFile(path, text);
          },
          // The first record write waits here, holding the commit after its
          // early digest check and before publication.
          withWriteLock: async (_path, operation) => {
            if (!held) {
              held = true;
              arrived();
              await gate;
            }
            return operation();
          },
        };
        const module = createDaemonMcpHarnessInstalls({
          dataRoot: mockState.daemonDataRoot,
          disk,
        });
        const daemon = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
            instructions:
              CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: module.handlers,
        });
        const context = { caller: CALLER };
        const { lease } = await daemon.instruction(
          OP_STAGE,
          {
            kind: 'install',
            serverId,
            configId: CONFIG_ID,
            startedAt: new Date().toISOString(),
            targets: ['claude', 'codex'],
            pending: [],
            mainStates: {},
          },
          context,
        );
        const commit = daemon.instruction(OP_COMMIT, { lease }, context);
        await atLock;
        const clock = jest.spyOn(Date, 'now');
        try {
          if (reason === 'server file changed')
            writeServer(serverId, ['--changed']);
          else clock.mockReturnValue(Date.now() + 31_000);
          release();
          await expect(commit).rejects.toMatchObject({
            payload: {
              kind: 'failed_precondition',
              code: 'core.catalog.mcpServer.harnessStageLeaseRefused',
            },
          });
        } finally {
          clock.mockRestore();
        }
        expect(await daemonRecords()).toEqual({});
      },
    );

    /**
     * A commit whose record write saves the configuration through the daemon's
     * real MCP server writer after the under-lock digest check and before the
     * record is published (CAN-9911 T14 Run 2 #1). Answers the order of the
     * record publication and the save, and how the commit settled.
     */
    async function commitRacingConfigurationSave(
      kind: 'install' | 'retry',
    ): Promise<{ order: string[]; committed: unknown }> {
      const serverId = nextServerId();
      const mcpServers = createDaemonMcpServersModule({
        dataRoot: mockState.daemonDataRoot,
      });
      const writer = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
          instructions: CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: mcpServers.handlers,
      });
      const writerContext = {
        caller: { ...CALLER, grants: [CATALOG_GRANTS.write] },
      };
      const save = (args: string[]): Promise<unknown> => {
        const at = '2026-12-12T08:00:00.000Z';
        return writer.instruction(
          'core.catalog.mcpServer.save',
          {
            definition: {
              id: serverId,
              name: 'Golden Tool',
              description: '',
              type: 'command',
              // The save accepts only a named launcher.
              command: 'node',
              args,
              createdAt: at,
              updatedAt: at,
            },
            configs: [
              {
                id: CONFIG_ID,
                name: 'default',
                description: '',
                enabled: true,
                envVars: {},
                extraArgs: [],
                extraHeaders: {},
                createdAt: at,
                updatedAt: at,
              },
            ],
          },
          writerContext,
        );
      };
      await save(['--golden']);
      const order: string[] = [];
      let armed = false;
      let saving: Promise<unknown> | undefined;
      const recordFile = daemonRecordFile();
      const disk: NonNullable<
        Parameters<typeof createDaemonMcpHarnessInstalls>[0]['disk']
      > = {
        // The commit's record read runs after its under-lock digest check;
        // a configuration save starts here and gets until publication.
        readText: async (path) => {
          if (armed && path === recordFile) {
            armed = false;
            saving = save(['--changed']).then(() => {
              order.push('saved');
            });
            await Promise.race([
              saving,
              new Promise((resolve) => setTimeout(resolve, 750)),
            ]);
          }
          return s14Fs.existsSync(path)
            ? s14FsPromises.readFile(path, 'utf8')
            : undefined;
        },
        writeText: async (path, text) => {
          await s14FsPromises.mkdir(s14Path.dirname(path), { recursive: true });
          await s14FsPromises.writeFile(path, text);
          if (path === recordFile) order.push('published');
        },
        withWriteLock: async (_path, operation) => operation(),
      };
      const daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
          instructions:
            CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: createDaemonMcpHarnessInstalls({
          dataRoot: mockState.daemonDataRoot,
          disk,
        }).handlers,
      });
      const context = { caller: CALLER };
      const stage = (
        request: Omit<S14Protocol.CatalogMcpHarnessStageParams, '_meta'>,
      ): Promise<{ lease: string }> =>
        daemon.instruction(OP_STAGE, request, context);
      const install = await stage({
        kind: 'install',
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        targets: ['claude', 'codex'],
        pending: [],
        mainStates: {},
      });
      let lease = install.lease;
      if (kind === 'retry') {
        await daemon.instruction(OP_COMMIT, { lease }, context);
        order.length = 0;
        ({ lease } = await stage({
          kind: 'retry',
          serverId,
          configId: CONFIG_ID,
          startedAt: new Date().toISOString(),
          targets: ['codex'],
          pending: [],
          mainStates: {},
        }));
      }
      armed = true;
      const committed = await daemon
        .instruction(OP_COMMIT, { lease }, context)
        .then(
          (value) => ({ ok: value }),
          (error: unknown) => ({ refused: error }),
        );
      await saving;
      return { order, committed };
    }

    it('install: a configuration save after the under-lock digest check waits for the record publication', async () => {
      const { order, committed } =
        await commitRacingConfigurationSave('install');
      expect(committed).toMatchObject({
        ok: { record: { configId: CONFIG_ID } },
      });
      // The save holds the same index fence, so it lands after publication;
      // the published states were staged from the file that was current.
      expect(order).toEqual(['published', 'saved']);
    });

    it('Try again: a configuration save after the under-lock digest check waits for the record publication', async () => {
      const { order, committed } = await commitRacingConfigurationSave('retry');
      expect(committed).toMatchObject({
        ok: { record: { configId: CONFIG_ID } },
      });
      expect(order).toEqual(['published', 'saved']);
    });

    /**
     * A daemon whose configuration fence, on the commit chosen by `kind`, does
     * not run the commit at once (CAN-9911 T14 Run 3 must-fix): `rejects`
     * fails before calling it, as directory setup or the index-lock timeout
     * does; `expires` opens it only after the lease's lifetime ran out. Every
     * other use opens the real fence. Answers both commits with the same
     * lease and the record before and after them.
     */
    async function commitThroughUnopenedFence(
      kind: 'install' | 'retry',
      fence: 'rejects' | 'expires',
    ): Promise<{
      first: unknown;
      second: unknown;
      before: unknown;
      after: unknown;
    }> {
      const serverId = nextServerId();
      writeServer(serverId);
      const real = createDaemonMcpHarnessStagingPort({
        dataRoot: mockState.daemonDataRoot,
      });
      let armed = false;
      const port: typeof real = {
        ...real,
        withConfigurationFence: async (work) => {
          if (!armed) return real.withConfigurationFence(work);
          armed = false;
          if (fence === 'rejects')
            throw new Error('golden: the configuration fence did not open');
          const clock = jest
            .spyOn(Date, 'now')
            .mockReturnValue(Date.now() + 31_000);
          try {
            return await real.withConfigurationFence(work);
          } finally {
            clock.mockRestore();
          }
        },
      };
      const daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
          instructions:
            CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: createDaemonMcpHarnessInstalls({
          dataRoot: mockState.daemonDataRoot,
          stagingPort: port,
        }).handlers,
      });
      const context = { caller: CALLER };
      const stage = (
        request: Omit<S14Protocol.CatalogMcpHarnessStageParams, '_meta'>,
      ): Promise<{ lease: string }> =>
        daemon.instruction(OP_STAGE, request, context);
      let { lease } = await stage({
        kind: 'install',
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        targets: ['claude', 'codex'],
        pending: [],
        mainStates: {},
      });
      if (kind === 'retry') {
        await daemon.instruction(OP_COMMIT, { lease }, context);
        ({ lease } = await stage({
          kind: 'retry',
          serverId,
          configId: CONFIG_ID,
          startedAt: new Date().toISOString(),
          targets: ['codex'],
          pending: [],
          mainStates: {},
        }));
      }
      const settle = (): Promise<unknown> =>
        daemon.instruction(OP_COMMIT, { lease }, context).then(
          (value) => ({ ok: value }),
          (error: unknown) => ({ refused: error }),
        );
      const before = (await daemonRecords())[serverId];
      armed = true;
      const first = await settle();
      // The fence opens normally from here on.
      const second = await settle();
      const after = (await daemonRecords())[serverId];
      return { first, second, before, after };
    }

    const leaseRefused = {
      refused: {
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.mcpServer.harnessStageLeaseRefused',
        },
      },
    };

    it.each(['install', 'retry'] as const)(
      '%s: a configuration fence that fails before running the commit still spends the lease; the same lease publishes nothing later',
      async (kind) => {
        const { first, second, before, after } =
          await commitThroughUnopenedFence(kind, 'rejects');
        expect(first).toMatchObject({ refused: expect.anything() as unknown });
        expect(second).toMatchObject(leaseRefused);
        // Zero writes: the record is what it was before both commits.
        expect(after).toEqual(before);
        if (kind === 'install') expect(after).toBeUndefined();
      },
    );

    it.each(['install', 'retry'] as const)(
      '%s: a lease that expires while the commit waits for the configuration fence is refused on admission and stays spent',
      async (kind) => {
        const { first, second, before, after } =
          await commitThroughUnopenedFence(kind, 'expires');
        expect(first).toMatchObject(leaseRefused);
        expect(second).toMatchObject(leaseRefused);
        expect(after).toEqual(before);
        if (kind === 'install') expect(after).toBeUndefined();
      },
    );

    it('a server file changed between stage and commit refuses the lease', async () => {
      const serverId = nextServerId();
      writeServer(serverId);
      const core = daemonStaging();
      const { lease } = await core.stage({
        kind: 'install',
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        targets: ['claude', 'codex'],
        pending: [],
        mainStates: {},
      });
      writeServer(serverId, ['--changed']);
      await expect(core.commit(lease)).rejects.toThrow(
        'The saved configuration changed. Reopen this connection.',
      );
      expect(await daemonRecords()).toEqual({});
      // The refused lease is spent too.
      await expect(core.commit(lease)).rejects.toThrow('This change expired.');
    });

    it('refuses missing or malformed host facts for Cursor and OpenCode; Claude and Codex need none', async () => {
      const serverId = nextServerId();
      writeServer(serverId);
      const core = daemonStaging();
      const base = {
        kind: 'install' as const,
        serverId,
        configId: CONFIG_ID,
        startedAt: new Date().toISOString(),
        pending: [],
        mainStates: {},
      };
      await expect(
        core.stage({ ...base, targets: ['cursor'] }),
      ).rejects.toThrow('Cursor and OpenCode staging need the host facts.');
      await expect(
        core.stage({ ...base, targets: ['opencode'] }),
      ).rejects.toThrow('Cursor and OpenCode staging need the host facts.');
      // Malformed facts are refused by the operation's parameter schema.
      for (const malformed of [
        { ...facts(), version: 2 },
        { ...facts(), path: 'a\0b' },
        { ...facts(), token: T14_SECRET },
        { ...facts(), cursor: { http: 'yes', sse: true } },
      ])
        await expect(
          core.stage({
            ...base,
            targets: ['cursor'],
            facts: malformed as never,
          }),
        ).rejects.toThrow();
      await expect(
        core.stage({
          ...base,
          targets: ['claude', 'codex'],
        }),
      ).resolves.toEqual({
        lease: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        states: {
          claude: {
            status: 'installed',
            updatedAt: expect.any(String) as unknown,
          },
          codex: {
            status: 'installed',
            updatedAt: expect.any(String) as unknown,
          },
        },
      });
      // Copilot is never staged on the core: main sends its state.
      await expect(
        core.stage({ ...base, targets: ['copilot'] }),
      ).rejects.toThrow('Every main-staged target needs its state.');
    });

    it.each(['stage', 'receipt read'] as const)(
      'refuses a commit when the account changes during the %s',
      async (when) => {
        const serverId = nextServerId();
        const file = writeServer(serverId);
        let accountChanged = false;
        const core: S14HarnessInstalls.McpHarnessStagingOnCore = {
          ...mcpHarnessStagingThroughCore,
          stage: async (request) => {
            const staged = await mcpHarnessStagingThroughCore.stage(request);
            accountChanged = when === 'stage';
            return staged;
          },
        };
        const revalidate = jest.fn(() => {
          accountChanged = true;
          return Promise.resolve();
        });
        await expect(
          installMcpServerForHarnessesOnCore(
            coreDeps(new Map()),
            core,
            facts,
            { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
            {
              file,
              revalidate,
              assertCurrent: () => {
                if (accountChanged)
                  throw new Error(
                    'The account changed. Reopen this connection.',
                  );
              },
            },
          ),
        ).rejects.toThrow('The account changed. Reopen this connection.');
        expect(revalidate).toHaveBeenCalledTimes(when === 'stage' ? 0 : 1);
        expect(wireNames()).toEqual([OP_STAGE]);
        expect(await daemonRecords()).toEqual({});
      },
    );

    it('a stale save receipt after the stage refuses the commit', async () => {
      const serverId = nextServerId();
      const saved = writeServer(serverId);
      const files = new Map([[serverId, saved]]);
      await expect(
        installMcpServerForHarnessesOnCore(
          coreDeps(files),
          mcpHarnessStagingThroughCore,
          () => facts(),
          { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
          {
            file: saved,
            assertCurrent: () => undefined,
            revalidate: () =>
              Promise.reject(
                new Error(
                  'The saved configuration changed. Reopen this connection.',
                ),
              ),
          },
        ),
      ).rejects.toThrow('The saved configuration changed.');
      expect(wireNames()).toEqual([OP_STAGE]);
      expect(await daemonRecords()).toEqual({});
    });

    it('retains a partial refusal and retries only that harness on the daemon', async () => {
      const serverId = nextServerId();
      const files = new Map([[serverId, writeServer(serverId)]]);
      const emptyPath = s14Fs.mkdtempSync(s14Path.join(root, 't14-empty-'));
      const record = await installMcpServerForHarnessesOnCore(
        coreDeps(files),
        mcpHarnessStagingThroughCore,
        () => facts(emptyPath),
        {
          serverId,
          configId: CONFIG_ID,
          harnesses: ['claude', 'cursor', 'opencode'],
        },
      );
      expect(record?.harnesses).toEqual({
        claude: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
        cursor: {
          status: 'failed',
          reason:
            'Cursor could not find the configured command on this machine.',
          updatedAt: expect.any(String) as unknown,
        },
        opencode: {
          status: 'installed',
          updatedAt: expect.any(String) as unknown,
        },
      });
      mockState.wire = [];
      const retried = await retryMcpServerHarnessInstallOnCore(
        coreDeps(files),
        mcpHarnessStagingThroughCore,
        () => facts(),
        { serverId, harness: 'cursor' },
      );
      expect(retried.harnesses.cursor).toEqual({
        status: 'installed',
        updatedAt: expect.any(String) as unknown,
      });
      // The list read, then the two staging steps; no record write in main.
      expect(wireNames()).toEqual([
        'core.catalog.mcpServer.harnessInstall.list',
        OP_STAGE,
        OP_COMMIT,
      ]);
      expect(JSON.parse(mockState.wire[1]?.params ?? '{}')).toEqual({
        kind: 'retry',
        serverId,
        configId: CONFIG_ID,
        startedAt: expect.any(String) as unknown,
        targets: ['cursor'],
        pending: [],
        mainStates: {},
        facts: facts(),
      });
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('fails closed when the daemon is unavailable: nothing staged or written in main', async () => {
      const serverId = nextServerId();
      const files = new Map([[serverId, writeServer(serverId)]]);
      mockState.setupFailure = 'connect';
      await expect(
        installMcpServerForHarnessesOnCore(
          coreDeps(files),
          mcpHarnessStagingThroughCore,
          () => facts(),
          { serverId, configId: CONFIG_ID, harnesses: ['claude', 'cursor'] },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(mockState.wire).toEqual([]);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it.each([OP_STAGE, OP_COMMIT])(
      'refuses an unadvertised %s without a local write',
      async (operation) => {
        const serverId = nextServerId();
        const files = new Map([[serverId, writeServer(serverId)]]);
        mockState.advertised.delete(operation);
        await expect(
          installMcpServerForHarnessesOnCore(
            coreDeps(files),
            mcpHarnessStagingThroughCore,
            facts,
            { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
        });
        expect(wireNames()).toEqual(operation === OP_STAGE ? [] : [OP_STAGE]);
        expect(await daemonRecords()).toEqual({});
        expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
      },
    );

    it('reconciles a lost commit reply by reading the record without replaying the write', async () => {
      const serverId = nextServerId();
      const file = writeServer(serverId);
      await expect(
        installMcpServerForHarnessesOnCore(
          coreDeps(new Map()),
          mcpHarnessStagingThroughCore,
          facts,
          { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
          {
            file,
            assertCurrent: () => undefined,
            revalidate: () => {
              mockState.postSend = 'disconnect_while_running';
              return Promise.resolve();
            },
          },
        ),
      ).rejects.toMatchObject({ name: 'McpHarnessInstallUnconfirmedError' });
      await mockState.daemonWriteCompletion;
      mockState.postSend = 'answer';
      expect(
        (await mcpHarnessInstallRecordsThroughCore.list())[serverId],
      ).toMatchObject({
        configId: CONFIG_ID,
        harnesses: { claude: { status: 'installed' } },
      });
      expect(wireNames()).toEqual([
        OP_STAGE,
        OP_COMMIT,
        'core.catalog.mcpServer.harnessInstall.list',
      ]);
      expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
    });

    it('a cancelled record read stops waiting for a lease still publishing (CAN-9910 D2a)', async () => {
      // Only the writer's finally settles a claimed lease, so the wait must
      // follow the caller's signal rather than the write.
      let settle: () => void = () => undefined;
      const publishing = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const reads: string[] = [];
      const { queries } = d2aHarnessInstallHandlers({
        records: {
          store: {
            read: () => {
              reads.push('read');
              return Promise.resolve({});
            },
          },
        } as unknown as Parameters<
          typeof d2aHarnessInstallHandlers
        >[0]['records'],
        staging: {
          port: {} as unknown as NonNullable<
            Parameters<typeof d2aHarnessInstallHandlers>[0]['staging']
          >['port'],
          leases: {
            issue: () => 'unused',
            take: () => {
              throw new Error('unused');
            },
            whenSettled: () => publishing,
          },
        },
      });
      const list = queries['core.catalog.mcpServer.harnessInstall.list'];
      const contextFor = (signal: AbortSignal): Parameters<typeof list>[1] =>
        ({ caller: CALLER, signal }) as unknown as Parameters<typeof list>[1];
      const cancelled = new AbortController();
      const waiting = list(
        { afterLease: 'held' },
        contextFor(cancelled.signal),
      );
      cancelled.abort();
      await expect(waiting).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      await expect(
        list({ afterLease: 'held' }, contextFor(cancelled.signal)),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(reads).toEqual([]);
      // An uncancelled read still waits for the publication, then reads.
      const patient = list(
        { afterLease: 'held' },
        contextFor(new AbortController().signal),
      );
      settle();
      await expect(patient).resolves.toEqual({ records: {} });
      expect(reads).toEqual(['read']);
    });

    it('keeps Copilot retry in main and refuses to retry a harness missing from the record', async () => {
      const serverId = nextServerId();
      const dependencies = coreDeps(
        new Map([[serverId, writeServer(serverId)]]),
      );
      await installMcpServerForHarnessesOnCore(
        dependencies,
        mcpHarnessStagingThroughCore,
        facts,
        { serverId, configId: CONFIG_ID, harnesses: ['copilot'] },
      );
      expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
      mockState.wire = [];
      copilotStaged.mockClear();
      await retryMcpServerHarnessInstallOnCore(
        dependencies,
        mcpHarnessStagingThroughCore,
        facts,
        { serverId, harness: 'copilot' },
      );
      expect(copilotStaged).toHaveBeenCalledTimes(1);
      expect(wireNames()).toEqual([
        'core.catalog.mcpServer.harnessInstall.list',
        'core.catalog.mcpServer.harnessInstall.retry',
      ]);
      mockState.wire = [];
      await expect(
        retryMcpServerHarnessInstallOnCore(
          dependencies,
          mcpHarnessStagingThroughCore,
          facts,
          { serverId, harness: 'claude' },
        ),
      ).rejects.toThrow('This server was not installed for Claude Code.');
      expect(wireNames()).toEqual([
        'core.catalog.mcpServer.harnessInstall.list',
      ]);
    });

    it('selects the daemon for desktop Add on macOS, Linux and Windows', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        mockState.platform = platform;
        mockState.wire = [];
        const serverId = nextServerId();
        const files = new Map([[serverId, writeServer(serverId)]]);
        await installMcpServerForHarnessesOnCore(
          coreDeps(files),
          mcpHarnessStagingThroughCore,
          facts,
          { serverId, configId: CONFIG_ID, harnesses: ['claude'] },
        );
        expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
      }
    });

    it('the relay surface refuses stage and commit on every surface and mode', () => {
      for (const surface of ['main', 'app-advisor'] as const)
        for (const mode of ['authority', 'read-only'] as const)
          for (const method of [OP_STAGE, OP_COMMIT])
            expect(relayAllows(surface, 'instruction', method, mode)).toBe(
              false,
            );
    });

    it("the OpenCode builder keeps a session launch's PATH and bundled binary when the host facts are absent", () => {
      const definitions = {
        tool: { type: 'stdio', command: 'claude', args: [] },
      };
      const [defaulted] = t14BuildOpenCodeMcpServers({
        definitions,
        cwd: root,
      }) as unknown as [
        { command: string; env: { name: string; value: string }[] },
      ];
      expect(defaulted.command).toBe(t14ResolveBundledBinary('claude').path);
      expect(defaulted.env).toEqual(
        t14GetOpenCodeMcpBaseEnv().PATH === undefined
          ? []
          : [{ name: 'PATH', value: t14GetOpenCodeMcpBaseEnv().PATH }],
      );
      const [given] = t14BuildOpenCodeMcpServers({
        definitions,
        cwd: root,
        hostPath: '/golden/path',
        bundledBinDir: '/golden/bin',
      }) as unknown as [
        { command: string; env: { name: string; value: string }[] },
      ];
      expect(given.command).toBe(
        s14Path.join(
          '/golden/bin',
          process.platform === 'win32' ? 'claude.exe' : 'claude',
        ),
      );
      expect(given.env).toEqual([{ name: 'PATH', value: '/golden/path' }]);
    });

    // CAN-9911 T14B-2b: the registered Add and Try again handlers send this
    // computer's windows to the core and keep Remote Control on main's path.
    describe('registered Add and Try again handlers (CAN-9911 T14B-2b)', () => {
      const LOCAL = { sender: { id: 1 } };
      const REMOTE = { sender: { id: 2 } };
      const RECEIPT_KEY = Buffer.alloc(32, 0x5a);
      const OP_INSTALL = 'core.catalog.mcpServer.harnessInstall.install';
      const OP_LIST = 'core.catalog.mcpServer.harnessInstall.list';
      const OP_RETRY = 'core.catalog.mcpServer.harnessInstall.retry';
      const files = new Map<string, S14McpTypes.McpServerFile>();
      const reads = jest.fn();
      const installedChanged = jest.fn<void, []>();
      let identity: string | null = null;
      let generation = 0;
      const accountListeners: ((entry: unknown) => void)[] = [];
      const handlers = new Map<string, Handler>();
      let receiptOf: (file: S14McpTypes.McpServerFile) => string;
      const MOCKED: string[] = [];
      const mock = (name: string, factory: () => unknown): void => {
        MOCKED.push(name);
        jest.doMock(name, factory);
      };

      type Hmac = {
        update: (data: string) => { digest: (e: 'hex') => string };
      };
      type Handler = (event: unknown, request: unknown) => Promise<unknown>;

      beforeAll(async () => {
        const outerOperationError = CanopyOperationError;
        await jest.isolateModulesAsync(async () => {
          const crypto = jest.requireActual<{
            randomBytes: (size: number) => Buffer;
            createHmac: (algorithm: string, key: Buffer) => Hmac;
          }>('node:crypto');
          // A known save receipt key, so a row can hold a valid receipt.
          mock('node:crypto', () => ({
            ...crypto,
            randomBytes: (size: number): Buffer =>
              size === 32 ? Buffer.from(RECEIPT_KEY) : crypto.randomBytes(size),
          }));
          // The route's typed refusals reach the handler as thrown.
          mock('@canopy/core-runtime', () => ({
            ...jest.requireActual<object>('@canopy/core-runtime'),
            CanopyOperationError: outerOperationError,
          }));
          // Use the same main-side lease gate as the outer dispatcher.
          mock('../canopy-runtime/mcp-removal-dispatch', () => ({
            ...jest.requireActual<object>(
              '../canopy-runtime/mcp-removal-dispatch',
            ),
            mcpHarnessStagingThroughCore,
          }));
          mock('../ipc/register', () => ({
            registerIpcHandler: (channel: string, handler: Handler): unknown =>
              handlers.set(channel, handler),
          }));
          mock('../remote-control/host/bridge-window', () => ({
            resolveRemoteBridgeSender: (sender: { id: number }): unknown =>
              sender.id === REMOTE.sender.id ? 'golden-bridge' : null,
          }));
          mock('../lib/canopy-cloud-account-store', () => ({
            ...jest.requireActual<object>('../lib/canopy-cloud-account-store'),
            peekCanopyCloudAccountIdentity: (): string | null => identity,
            subscribeCanopyCloudAccountChanges: (
              listener: (entry: unknown) => void,
            ): (() => void) => {
              accountListeners.push(listener);
              return () => undefined;
            },
          }));
          mock('../mcp/config-store', () => ({
            mcpConfigRepository: {
              readServer: (id: string): Promise<unknown> =>
                Promise.resolve(files.get(id)),
              readServerForMutation: (id: string): Promise<unknown> => {
                reads(id);
                return Promise.resolve(files.get(id));
              },
              withServerMutation: (
                _id: string,
                fn: () => Promise<unknown>,
              ): Promise<unknown> => fn(),
            },
          }));
          mock('../lib/confirm-set-up-harnesses', () => ({
            confirmSetUpHarnesses: (): Promise<unknown> =>
              Promise.resolve({ confirmed: [], pending: [] }),
          }));
          mock('../installed-items/installed-item-events', () => ({
            notifyInstalledItemsChanged: (): void => installedChanged(),
          }));
          const { stableStringify } =
            await import('@canopy/desktop-shared/lib/stable-hash');
          receiptOf = (file): string =>
            crypto
              .createHmac('sha256', RECEIPT_KEY)
              .update(
                stableStringify([
                  'desktop-harness-save',
                  identity,
                  generation,
                  file.server.definition,
                  file.server.configs[0],
                ]),
              )
              .digest('hex');
          const { registerMcpServerHandlers } =
            await import('../ipc/mcp-servers');
          mockProxy({
            setWindowAccessor: jest.fn(),
            setBroadcastHandlers: jest.fn(),
            refreshPreferredPortStatus: jest.fn(),
          });
          registerMcpServerHandlers(() => null);
        });
      });
      afterAll(() => {
        for (const name of MOCKED) jest.dontMock(name);
      });
      beforeEach(async () => {
        if (identity !== null) {
          switchAccount(null);
          await settle();
        }
        reads.mockClear();
        installedChanged.mockClear();
      });

      /** Switches the account the way the store does: peek, then notify. */
      function switchAccount(id: string | null = 'golden-other-account'): void {
        identity = id;
        generation++;
        for (const listener of accountListeners)
          listener(identity === null ? null : { account: { id: identity } });
      }
      /** Lets the route and the installed-item notice settle. */
      const settle = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));

      /** An HTTP server, the kind a keyed Add saves; main and the daemon read it. */
      function httpServer(
        serverId: string,
        url = 'https://mcp.golden.example.test/t14b',
      ): S14McpTypes.McpServerFile {
        const file = writeServer(serverId);
        Object.assign(file.server.definition, {
          type: 'http',
          url,
          command: undefined,
          args: undefined,
        });
        s14Fs.writeFileSync(
          s14Path.join(
            mockState.daemonDataRoot,
            'mcp-servers',
            `server-${serverId}.json`,
          ),
          JSON.stringify(file),
        );
        files.set(serverId, file);
        return file;
      }

      const handler = (channel: string): Handler =>
        handlers.get(channel) as Handler;
      const add = (event: unknown, request: object): Promise<unknown> =>
        handler(S14_MCP_SERVER_CHANNELS.INSTALL_FOR_HARNESSES)(event, {
          configId: CONFIG_ID,
          ...request,
        });
      const tryAgain = (event: unknown, request: object): Promise<unknown> =>
        handler(S14_MCP_SERVER_CHANNELS.RETRY_HARNESS_INSTALL)(event, request);

      /** Runs `after` once the daemon answers this operation. */
      function onAnswer(operation: string, after: () => void): void {
        const real = mockState.runtime;
        if (!real) throw new Error('no runtime');
        mockState.runtime = {
          query: real.query.bind(real),
          instruction: async (
            ...args: Parameters<typeof real.instruction>
          ): Promise<unknown> => {
            const result = await real.instruction(...args);
            if (args[0] === operation) after();
            return result;
          },
        } as unknown as S14CoreRuntime.CanopyDispatcher;
      }

      it.each<S14CoreRuntime.PlatformOperatingSystem>([
        'darwin',
        'linux',
        'win32',
      ])(
        'on %s a window Add stages and commits on the core; main writes no record',
        async (platform) => {
          mockState.platform = platform;
          const serverId = nextServerId();
          httpServer(serverId);
          const record = await add(LOCAL, { serverId, harnesses: ['claude'] });
          expect(record).toMatchObject({
            harnesses: { claude: { status: 'installed' } },
          });
          expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
          expect(Object.keys(await daemonRecords())).toEqual([serverId]);
          expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
          const wire = JSON.stringify(mockState.wire);
          expect(wire).not.toContain(T14_SECRET);
          expect(wire).not.toContain('GOLDEN_TOKEN');
          expect(wire).not.toContain('mcp.golden.example.test');
        },
      );

      it('a Remote Control Add keeps main staging and cannot use a save receipt', async () => {
        const serverId = nextServerId();
        const file = httpServer(serverId);
        await expect(
          add(REMOTE, {
            serverId,
            harnesses: ['claude'],
            harnessInstallReceipt: receiptOf(file),
          }),
        ).rejects.toThrow('Open this sign-in on the desktop.');
        expect(mockState.wire).toEqual([]);
        expect(reads).not.toHaveBeenCalled();
        await add(REMOTE, { serverId, harnesses: ['claude'] });
        expect(wireNames()).toEqual([OP_INSTALL]);
      });

      it('a keyed Add rereads the file and receipt before the commit', async () => {
        const serverId = nextServerId();
        const file = httpServer(serverId);
        await add(LOCAL, {
          serverId,
          harnesses: ['claude'],
          harnessInstallReceipt: receiptOf(file),
        });
        expect(reads).toHaveBeenCalledTimes(2);
        expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
        expect(JSON.stringify(mockState.wire)).not.toContain(receiptOf(file));
        expect(Object.keys(await daemonRecords())).toEqual([serverId]);
      });

      const SAVED = 'The saved configuration changed. Reopen this connection.';
      const SWITCHED = 'The account changed. Reopen this connection.';
      it.each([
        ['a save before the stage', SAVED, []],
        ['a save during the stage', SAVED, [OP_STAGE]],
        ['an account switch during the stage', SWITCHED, [OP_STAGE]],
      ])(
        'after %s, a keyed Add sends no commit',
        async (change, error, sent) => {
          const serverId = nextServerId();
          const receipt = receiptOf(httpServer(serverId));
          const changeIt = (): void => {
            if (change.includes('save'))
              httpServer(serverId, 'https://x.test/');
            else switchAccount();
          };
          if (change.includes('before')) changeIt();
          else onAnswer(OP_STAGE, changeIt);
          await expect(
            add(LOCAL, {
              serverId,
              harnesses: ['claude'],
              harnessInstallReceipt: receipt,
            }),
          ).rejects.toThrow(error);
          expect(wireNames()).toEqual(sent);
          expect(await daemonRecords()).toEqual({});
        },
      );

      it('an account switch while the commit session is set up sends no commit', async () => {
        const serverId = nextServerId();
        const receipt = receiptOf(httpServer(serverId));
        // The gate is awaited only while main sets up the commit's session,
        // after every account check before the commit.
        onAnswer(OP_STAGE, () => {
          mockState.onSetup = switchAccount;
        });
        await expect(
          add(LOCAL, {
            serverId,
            harnesses: ['claude'],
            harnessInstallReceipt: receipt,
          }),
        ).rejects.toThrow(SWITCHED);
        await settle();
        expect(wireNames()).toEqual([OP_STAGE]);
        expect(await daemonRecords()).toEqual({});
      });

      it.each(['unreachable', 'refusing the commit'])(
        'with the daemon %s, a window Add fails closed and main writes nothing',
        async (why) => {
          const serverId = nextServerId();
          httpServer(serverId);
          if (why === 'unreachable') mockState.setupFailure = 'connect';
          else mockState.advertised.delete(OP_COMMIT);
          await expect(
            add(LOCAL, { serverId, harnesses: ['claude'] }),
          ).rejects.toMatchObject({ payload: { retry: { kind: 'never' } } });
          expect(wireNames()).toEqual(why === 'unreachable' ? [] : [OP_STAGE]);
          expect(await daemonRecords()).toEqual({});
          expect(s14Fs.existsSync(mockState.localRecordFile)).toBe(false);
        },
      );

      it('an account switch after send keeps the keyed Add pending through publication', async () => {
        const serverId = nextServerId();
        const receipt = receiptOf(httpServer(serverId));
        const sent = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        onAnswer(OP_STAGE, () => {
          mockState.onSend = (): Promise<void> => {
            sent.resolve();
            return release.promise;
          };
        });
        const finished = jest.fn();
        const result = add(LOCAL, {
          serverId,
          harnesses: ['claude'],
          harnessInstallReceipt: receipt,
        }).finally(finished);
        const refused = expect(result).rejects.toThrow(SWITCHED);
        await sent.promise;
        switchAccount();
        await settle();
        const finishedBeforeRelease = finished.mock.calls.length;
        release.resolve();
        await refused;
        expect(finishedBeforeRelease).toBe(0);
        expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT]);
        expect(Object.keys(await daemonRecords())).toEqual([serverId]);
      });

      it.each(['invalid_argument', 'capability_unavailable'] as const)(
        'refreshes promptly and at lease expiry when an older daemon rejects afterLease (%s)',
        async (kind) => {
          const serverId = nextServerId();
          httpServer(serverId);
          const release = Promise.withResolvers<void>();
          onAnswer(OP_STAGE, () => {
            mockState.daemonWriteGate = release.promise;
            mockState.postSend = 'disconnect_while_running';
            mockState.onSend = (): void => {
              if (mockState.wire.at(-1)?.name !== OP_LIST) return;
              throw new CanopyClientError({
                kind,
                message: 'Redacted',
                retry: { kind: 'never' },
              });
            };
          });
          jest.useFakeTimers({
            doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
          });
          try {
            await expect(
              add(LOCAL, { serverId, harnesses: ['claude'] }),
            ).rejects.toMatchObject({
              name: 'McpHarnessInstallUnconfirmedError',
            });
            await settle();
            expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT, OP_LIST]);
            expect(mockState.wire[2].params).toContain('"afterLease"');
            expect(installedChanged).toHaveBeenCalledTimes(1);

            // Exercise publication on both sides of the prompt refresh.
            if (kind === 'invalid_argument') {
              release.resolve();
              await mockState.daemonWriteCompletion;
            }
            await jest.advanceTimersByTimeAsync(1000);
            expect(installedChanged).toHaveBeenCalledTimes(2);
            release.resolve();
            await mockState.daemonWriteCompletion;
            expect(Object.keys(await daemonRecords())).toEqual([serverId]);

            await jest.advanceTimersByTimeAsync(
              MCP_HARNESS_STAGE_LEASE_TTL_MS - 1001,
            );
            expect(installedChanged).toHaveBeenCalledTimes(2);
            await jest.advanceTimersByTimeAsync(1);
            expect(installedChanged).toHaveBeenCalledTimes(3);
            await jest.advanceTimersByTimeAsync(60_000);
            expect(installedChanged).toHaveBeenCalledTimes(3);
            expect(wireNames()).toEqual([OP_STAGE, OP_COMMIT, OP_LIST]);
          } finally {
            mockState.onSend = null;
            release.resolve();
            jest.useRealTimers();
            await mockState.daemonWriteCompletion;
          }
        },
      );

      it.each(['Add', 'Try again'])(
        'a lost %s reply refreshes installed items again after late publication without replay',
        async (action) => {
          const serverId = nextServerId();
          httpServer(serverId);
          if (action === 'Try again') {
            await add(LOCAL, { serverId, harnesses: ['claude'] });
            await settle();
            installedChanged.mockClear();
            mockState.wire = [];
          }
          const release = Promise.withResolvers<void>();
          onAnswer(OP_STAGE, () => {
            mockState.daemonWriteGate = release.promise;
            mockState.postSend = 'disconnect_while_running';
          });
          await expect(
            action === 'Add'
              ? add(LOCAL, { serverId, harnesses: ['claude'] })
              : tryAgain(LOCAL, { serverId, harness: 'claude' }),
          ).rejects.toMatchObject({
            name: 'McpHarnessInstallUnconfirmedError',
          });
          await settle();
          expect(installedChanged).toHaveBeenCalledTimes(1);
          const refreshed = Promise.withResolvers<void>();
          installedChanged.mockImplementationOnce(() => refreshed.resolve());
          release.resolve();
          await mockState.daemonWriteCompletion;
          expect(wireNames()).toEqual([
            ...(action === 'Try again' ? [OP_LIST] : []),
            OP_STAGE,
            OP_COMMIT,
            OP_LIST,
          ]);
          await refreshed.promise;
          expect(Object.keys(await daemonRecords())).toEqual([serverId]);
          expect(installedChanged).toHaveBeenCalledTimes(2);
        },
      );

      it('a lost Copilot retry reply refreshes after the direct daemon write without replay', async () => {
        const serverId = nextServerId();
        httpServer(serverId);
        await add(LOCAL, { serverId, harnesses: ['copilot'] });
        await settle();
        installedChanged.mockClear();
        mockState.wire = [];
        const release = Promise.withResolvers<void>();
        mockState.onSend = (): void => {
          if (mockState.wire.at(-1)?.name === OP_RETRY) {
            mockState.daemonWriteGate = release.promise;
            mockState.postSend = 'disconnect_while_running';
          }
        };
        await expect(
          tryAgain(LOCAL, { serverId, harness: 'copilot' }),
        ).rejects.toMatchObject({ name: 'McpHarnessInstallUnconfirmedError' });
        await settle();
        expect(installedChanged).toHaveBeenCalledTimes(1);
        const refreshed = Promise.withResolvers<void>();
        installedChanged.mockImplementationOnce(() => refreshed.resolve());
        release.resolve();
        await mockState.daemonWriteCompletion;
        await refreshed.promise;
        expect(wireNames().filter((op) => op !== OP_LIST)).toEqual([OP_RETRY]);
        expect(installedChanged).toHaveBeenCalledTimes(2);
      });

      it('Try again from a window stages on the core; from Remote Control it stays in main', async () => {
        const serverId = nextServerId();
        httpServer(serverId);
        await add(LOCAL, { serverId, harnesses: ['claude'] });
        mockState.wire = [];
        await tryAgain(LOCAL, { serverId, harness: 'claude' });
        expect(wireNames()).toEqual([OP_LIST, OP_STAGE, OP_COMMIT]);
        mockState.wire = [];
        await tryAgain(REMOTE, { serverId, harness: 'claude' });
        expect(wireNames()).toEqual([OP_LIST, OP_RETRY]);
        mockState.wire = [];
        await expect(
          tryAgain(LOCAL, { serverId, harness: 'codex' }),
        ).rejects.toThrow('This server was not installed for Codex.');
        expect(wireNames()).toEqual([OP_LIST]);
      });
    });
  });
});

// CAN-9199 S38: Electron main daemon blueprint catalog route
// (chat-project:blueprints-*, daemon-blueprint-catalog-route.ts,
// curated-blueprint-seed.ts), beside the S14 curated MCP catalog route.
const SAMPLE_ENTRY: CatalogBlueprintEntry = {
  externalId: '11111111-1111-4111-8111-111111111111',
  contentHash: 'a'.repeat(64),
  document: {
    version: SHARED_WORKSPACE_TEMPLATE_API_VERSION,
    name: 'Marketing',
    description: 'Campaigns and launches.',
    instructions: '# Marketing\n',
    plugins: [],
    customSkills: [],
    starterPrompts: [{ id: 'sp-1', text: 'Draft a launch post' }],
  },
};

describe('CAN-9199 S38: Electron main daemon blueprint catalog route (chat-project:blueprints-list, chat-project:blueprints-refresh)', () => {
  const mockGet = jest.fn<
    Promise<unknown>,
    [CanopyCallerDescriptor, AbortSignal]
  >();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockSetConsumerEnabled = jest.fn();
  let mockLatched = false;
  let mockPlatform: string | undefined = 'win32';
  let mockDataDir = '';
  let tempDataDir = '';
  let route: typeof BlueprintRouteModule;
  let seed: typeof BlueprintSeedModule;

  let account: string | null | undefined = 'test-account';
  const admissionIdentity = jest.fn<Promise<string | undefined>, [unknown]>();
  let refusedAdmission = false;
  let sessionExpired = false;
  type AccountEntry = { account: { id: string }; apiKey: string } | null;
  let accountChange: ((entry: AccountEntry) => void) | undefined;
  let ClientError: typeof S14CoreClient.CanopyClientError;
  let refuse: typeof S14Connection.electronDaemonRefusal;
  let ipcRejection: typeof SharedTemplateIpc.toIpcRejection;
  const MOCKED = [
    '../canopy-runtime/electron-daemon-runtime-client',
    '../lib/canopy-cloud-account-store',
    '../canopy-cloud/session-status',
    '../lib/paths',
    '../canopy-runtime/electron-daemon-access',
    '../canopy-runtime/electron-daemon-health',
    '@canopy/core-platform',
    '../lib/main-process-logging',
    '../observability',
  ];

  beforeAll(async () => {
    tempDataDir = await mkdtemp(join(tmpdir(), 'canopy-s38-route-'));
    mockDataDir = tempDataDir;
    jest.doMock('../canopy-runtime/electron-daemon-runtime-client', () => ({
      ...jest.requireActual<Record<string, unknown>>(
        '../canopy-runtime/electron-daemon-runtime-client',
      ),
      getDaemonDomainRoute: (): unknown => ({
        admissionIdentity,
        admissionRefused: (): boolean => refusedAdmission,
      }),
    }));
    jest.doMock('../canopy-cloud/session-status', () => ({
      isCanopyCloudSessionExpired: (entry: unknown): boolean =>
        sessionExpired && entry !== null,
    }));
    jest.doMock('../lib/canopy-cloud-account-store', () => ({
      peekCanopyCloudAccountId: (): string | null | undefined => account,
      peekCanopyCloudAccount: (): unknown =>
        account ? { account: { id: account } } : null,
      loadCanopyCloudAccountPublicState: (): Promise<unknown> =>
        Promise.resolve({
          read: 'ok',
          account: { id: 'test-account' },
        }),
      subscribeCanopyCloudAccountChanges: (
        listener: (entry: AccountEntry) => void,
      ): (() => void) => {
        accountChange = listener;
        return (): void => {
          accountChange = undefined;
        };
      },
    }));
    jest.doMock('../lib/paths', () => ({
      ...jest.requireActual<Record<string, unknown>>('../lib/paths'),
      getDataDir: (): string => mockDataDir,
      isSameDataRoot: (daemonRoot: string, dataDir: string): Promise<boolean> =>
        Promise.resolve(daemonRoot === dataDir),
    }));
    jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
      ...jest.requireActual<Record<string, unknown>>(
        '../canopy-runtime/electron-daemon-access',
      ),
      getElectronDaemonConnections: (): unknown => ({
        get: (caller: CanopyCallerDescriptor, signal: AbortSignal) =>
          mockGet(caller, signal),
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
    }));
    jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
      ...jest.requireActual<Record<string, unknown>>(
        '../canopy-runtime/electron-daemon-health',
      ),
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
      ...jest.requireActual<Record<string, unknown>>('@canopy/core-platform'),
      hostPlatformOperatingSystem: (): string | undefined => mockPlatform,
    }));
    jest.doMock('../lib/main-process-logging', () => ({
      ...jest.requireActual<Record<string, unknown>>(
        '../lib/main-process-logging',
      ),
      logMainProcessWarn: (): void => undefined,
    }));
    jest.doMock('../observability', () => ({
      getObservabilityService: (): { recordEvent: () => void } => ({
        recordEvent: (): void => undefined,
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ electronDaemonRefusal: refuse } =
        await import('../canopy-runtime/electron-daemon-connection'));
      ({ toIpcRejection: ipcRejection } =
        await import('../ipc/app-error-rejection'));
      route = await import('../lib/daemon-blueprint-catalog-route');
      seed = await import('../lib/curated-blueprint-seed');
    });
  });

  afterAll(async () => {
    for (const name of MOCKED) jest.dontMock(name);
    if (tempDataDir) {
      await rm(tempDataDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    admissionIdentity.mockReset().mockResolvedValue('test-account');
    mockGet.mockReset();
    mockFilesContext.mockReset();
    mockNoteFallback.mockReset();
    mockSetConsumerEnabled.mockReset();
    mockLatched = false;
    mockPlatform = 'win32';
    mockDataDir = tempDataDir;
    mockFilesContext.mockResolvedValue({
      authorityId: 'local:test-blueprints',
      canonicalDataRoot: tempDataDir,
    });
  });

  it('selects darwin, linux, and win32', () => {
    expect(route.DAEMON_BLUEPRINT_CATALOG_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(route.selectDaemonBlueprintCatalog()).toBe(true);
  });

  it('CAN-9912 shared templates bind the desktop account and refuse outages and stale answers', async () => {
    const query = jest
      .fn<Promise<unknown>, [string, unknown, unknown]>()
      .mockResolvedValue({ shares: [] });
    mockGet.mockResolvedValue({
      client: { signal: new AbortController().signal, query },
    });
    const run = (): Promise<unknown> =>
      route.listSharedTemplatesInDaemon({ createdBy: 'me' });
    account = undefined;
    const waitForCustody = async (): Promise<{
      pending: Promise<unknown>;
      release: (id: string | undefined) => void;
    }> => {
      const waiting = Promise.withResolvers<void>();
      const held = Promise.withResolvers<string | undefined>();
      admissionIdentity.mockImplementationOnce(() => {
        waiting.resolve();
        return held.promise;
      });
      const pending = run();
      await Promise.race([waiting.promise, pending]);
      return { pending, release: held.resolve };
    };
    const cold = await waitForCustody();
    expect(query).not.toHaveBeenCalled();
    cold.release('test-account');
    await expect(cold.pending).resolves.toEqual({ shares: [] });
    expect(mockGet.mock.calls[0]?.[0].grants).toEqual([
      'core.catalog.blueprint.shared.read',
    ]);
    expect(query.mock.calls[0]).toMatchObject([
      'core.catalog.blueprint.shared.list',
      { createdBy: 'me' },
      { metadata: { expectedCloudAccountId: 'test-account' } },
    ]);
    account = 'test-account';
    const unavailable = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };
    mockLatched = true;
    await expect(run()).rejects.toMatchObject(unavailable);
    mockLatched = false;
    mockDataDir += '-other';
    await expect(run()).rejects.toMatchObject(unavailable);
    mockDataDir = tempDataDir;
    mockGet.mockRejectedValueOnce(new Error('down'));
    await expect(run()).rejects.toMatchObject(unavailable);
    const rotating = await waitForCustody();
    expect(query).toHaveBeenCalledTimes(1);
    rotating.release(undefined);
    await expect(rotating.pending).rejects.toMatchObject(unavailable);
    admissionIdentity.mockResolvedValueOnce('other');
    await expect(run()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRejectedValueOnce(refuse());
    await expect(run()).rejects.toMatchObject(unavailable);
    const dropped = new AbortController();
    mockGet.mockResolvedValueOnce({
      client: { signal: dropped.signal, query },
    });
    query.mockImplementationOnce(() => {
      dropped.abort();
      return Promise.reject(
        new ClientError({
          kind: 'cancelled',
          message: 'lost',
          retry: { kind: 'never' },
        }),
      );
    });
    await expect(run()).rejects.toMatchObject(unavailable);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'catalog_mcp_curated',
      'connection_lost',
    );
    for (const [kind, code] of [
      ['unauthenticated', 'external.sign_in_required'],
      ['unavailable', 'external.service_unavailable'],
      ['resource_exhausted', 'external.rate_limited'],
    ] as const) {
      // Main retries a transient outage twice before reporting it.
      for (let i = kind === 'unavailable' ? 3 : 1; i > 0; i--)
        query.mockRejectedValueOnce(
          new ClientError({
            kind,
            message: 'refused',
            retry:
              kind === 'unauthenticated'
                ? { kind: 'never' }
                : {
                    kind: 'same_request',
                    delayMs: kind === 'unavailable' ? 1 : 17000,
                  },
          }),
        );
      const before = Date.now();
      const error = await run().catch((cause: unknown) => cause);
      if (kind === 'resource_exhausted')
        expect(readErrorClassification(error)?.retryAt).toBeGreaterThanOrEqual(
          before + 17000,
        );
      expect(
        ipcRejection('chat-project:shared-templates-list', error).message,
      ).toContain(code);
    }
    query.mockImplementationOnce(() => {
      accountChange?.(null);
      return Promise.resolve({ shares: [] });
    });
    await expect(run()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(query.mock.calls.at(-1)?.[2]).toMatchObject({
      signal: { aborted: true },
    });
    expect(accountChange).toBeUndefined();
    query.mockImplementationOnce(() => {
      account = null;
      return Promise.resolve({ shares: [] });
    });
    await expect(run()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    await expect(run()).rejects.toMatchObject({
      payload: { kind: 'unauthenticated' },
    });
    expect(query).toHaveBeenCalledTimes(10);
    account = 'test-account';
  });

  it('CAN-6997 shared templates ask for sign-in only after reconciled custody refuses an expired session', async () => {
    const query = jest
      .fn<Promise<unknown>, [string, unknown, unknown]>()
      .mockResolvedValue({ shares: [] });
    mockGet.mockResolvedValue({
      client: { signal: new AbortController().signal, query },
    });
    const listed = async (): Promise<unknown> => {
      const error = await route
        .listSharedTemplatesInDaemon()
        .catch((cause: unknown) => cause);
      return ipcRejection('chat-project:shared-templates-list', error).message;
    };
    account = 'test-account';
    admissionIdentity.mockResolvedValue(undefined);
    try {
      // Confirmed expiry: custody reconciled, the desktop still holds the account.
      refusedAdmission = true;
      sessionExpired = true;
      expect(await listed()).toContain('external.sign_in_required');
      // Unresolved or in-flight admission stays retryable without a call.
      refusedAdmission = false;
      for (const expired of [true, false]) {
        sessionExpired = expired;
        expect(await listed()).toContain('external.service_unavailable');
      }
      expect(query).not.toHaveBeenCalled();
      // Only the daemon has confirmed the expiry: its custody answer asks for
      // sign-in. Any other answer under a refused admission, even a list or a
      // rate limit, stays a retryable outage.
      refusedAdmission = true;
      sessionExpired = false;
      const daemonSays = (
        kind: 'unauthenticated' | 'unavailable' | 'resource_exhausted',
      ): InstanceType<typeof ClientError> =>
        new ClientError({
          kind,
          message: 'custody',
          retry:
            kind === 'unauthenticated'
              ? { kind: 'never' }
              : { kind: 'same_request', delayMs: 17000 },
        });
      query.mockRejectedValueOnce(daemonSays('unauthenticated'));
      expect(await listed()).toContain('external.sign_in_required');
      expect(query).toHaveBeenCalledTimes(1);
      // Custody only: the probe carries no filters and never reaches Cloud.
      expect(query.mock.calls[0]?.[1]).toEqual({ custodyOnly: true });
      expect(query.mock.calls[0]?.[2]).toMatchObject({
        metadata: { expectedCloudAccountId: 'test-account' },
      });
      query.mockRejectedValueOnce(daemonSays('unavailable'));
      expect(await listed()).toContain('external.service_unavailable');
      query.mockRejectedValueOnce(daemonSays('resource_exhausted'));
      expect(await listed()).toContain('external.service_unavailable');
      expect(await listed()).toContain('external.service_unavailable');
      expect(query).toHaveBeenCalledTimes(4);
      // A true outage after admission keeps its retry delay.
      admissionIdentity.mockResolvedValue('test-account');
      query.mockRejectedValueOnce(daemonSays('resource_exhausted'));
      const before = Date.now();
      const limited = await route
        .listSharedTemplatesInDaemon()
        .catch((cause: unknown) => cause);
      expect(readErrorClassification(limited)).toMatchObject({
        code: 'external.rate_limited',
      });
      expect(readErrorClassification(limited)?.retryAt).toBeGreaterThanOrEqual(
        before + 17000,
      );
      // A replacement credential saved mid-request, before the daemon holds
      // it: an expiry reported for the dispatched credential stays retryable,
      // after admission and under a refused one alike.
      const replacedMidRequest = (): Promise<never> => {
        accountChange?.({
          account: { id: 'test-account' },
          apiKey: 'replacement',
        });
        return Promise.reject(daemonSays('unauthenticated'));
      };
      query.mockImplementationOnce(replacedMidRequest);
      expect(await listed()).toContain('external.service_unavailable');
      query.mockRejectedValueOnce(daemonSays('unauthenticated'));
      expect(await listed()).toContain('external.sign_in_required');
      admissionIdentity.mockResolvedValue(undefined);
      query.mockImplementationOnce(replacedMidRequest);
      expect(await listed()).toContain('external.service_unavailable');
      // Main, not the daemon, retries a transient outage, admitting each
      // attempt again; a sign-out during the wait ends it with nothing sent.
      refusedAdmission = false;
      admissionIdentity.mockClear().mockResolvedValue('test-account');
      const busy = (delayMs: number): InstanceType<typeof ClientError> =>
        new ClientError({
          kind: 'unavailable',
          message: 'busy',
          retry: { kind: 'same_request', delayMs },
        });
      // A key rotated while admission waits is the key sent: its own expiry
      // still asks for sign-in.
      admissionIdentity.mockImplementationOnce(() => {
        accountChange?.({ account: { id: 'test-account' }, apiKey: 'rotated' });
        return Promise.resolve('test-account');
      });
      query.mockRejectedValueOnce(daemonSays('unauthenticated'));
      expect(await listed()).toContain('external.sign_in_required');
      admissionIdentity.mockClear();
      const sent = query.mock.calls.length;
      query.mockRejectedValueOnce(busy(1));
      await expect(route.listSharedTemplatesInDaemon()).resolves.toEqual({
        shares: [],
      });
      expect(query.mock.calls.length - sent).toBe(2);
      expect(admissionIdentity).toHaveBeenCalledTimes(3);
      query.mockImplementationOnce(() => {
        setTimeout(() => accountChange?.(null), 5);
        return Promise.reject(busy(5000));
      });
      const started = Date.now();
      await expect(route.listSharedTemplatesInDaemon()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(Date.now() - started).toBeLessThan(4000);
      expect(query.mock.calls.length - sent).toBe(3);
      // Custody confirms the expiry during the wait: the re-admission's
      // refusal runs the custody-only probe, and no second list is sent.
      admissionIdentity
        .mockClear()
        .mockResolvedValueOnce('test-account')
        .mockImplementationOnce(() => {
          refusedAdmission = true;
          return Promise.resolve(undefined);
        });
      query.mockRejectedValueOnce(busy(1));
      query.mockRejectedValueOnce(daemonSays('unauthenticated'));
      expect(await listed()).toContain('external.sign_in_required');
      expect(query.mock.calls.slice(sent + 3).map((call) => call[1])).toEqual([
        { createdBy: undefined, query: undefined },
        { custodyOnly: true },
      ]);
      refusedAdmission = false;
      // A key saved once admission began is admitted again before sending.
      admissionIdentity.mockClear().mockImplementationOnce(() => {
        const admitted = Promise.resolve('test-account');
        void admitted.then(() =>
          accountChange?.({ account: { id: 'test-account' }, apiKey: 'late' }),
        );
        return admitted;
      });
      query.mockRejectedValueOnce(daemonSays('unauthenticated'));
      expect(await listed()).toContain('external.sign_in_required');
      expect(admissionIdentity).toHaveBeenCalledTimes(2);
      expect(query.mock.calls.length - sent).toBe(6);
      // An outage the daemon marks as not automatically retryable is sent once.
      query.mockRejectedValueOnce(
        new ClientError({
          kind: 'unavailable',
          message: 'down',
          retry: { kind: 'never' },
        }),
      );
      expect(await listed()).toContain('external.service_unavailable');
      expect(query.mock.calls.length - sent).toBe(7);
    } finally {
      refusedAdmission = false;
      sessionExpired = false;
    }
  });

  it('routes list, refresh, prefetch, and seed verification to core-daemon with exact grants and never writes locally', async () => {
    const queries: Array<{
      op: string;
      params: unknown;
      grants: readonly string[];
    }> = [];
    const instructions: Array<{
      op: string;
      params: unknown;
      grants: readonly string[];
    }> = [];

    mockGet.mockImplementation((caller: CanopyCallerDescriptor) =>
      Promise.resolve({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          query: (op: string, params: unknown): Promise<unknown> => {
            queries.push({ op, params, grants: caller.grants });
            return Promise.resolve({
              blueprints: [SAMPLE_ENTRY],
              available: true,
            });
          },
          instruction: (op: string, params: unknown): Promise<unknown> => {
            instructions.push({ op, params, grants: caller.grants });
            return Promise.resolve({
              blueprints: [SAMPLE_ENTRY],
              available: true,
            });
          },
        },
      }),
    );

    await expect(route.listBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [SAMPLE_ENTRY],
      available: true,
    });
    expect(queries[0]).toEqual({
      op: 'core.catalog.blueprint.list',
      params: {},
      grants: [CATALOG_GRANTS.read],
    });

    await expect(route.refreshBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [SAMPLE_ENTRY],
      available: true,
    });
    expect(instructions[0]).toEqual({
      op: 'core.catalog.blueprint.refresh',
      params: {},
      grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
    });

    await expect(route.prefetchBlueprintsInDaemon()).resolves.toBe(true);

    await expect(route.resolveBlueprintsForSeedingInDaemon()).resolves.toEqual({
      status: 'verified',
      blueprints: [SAMPLE_ENTRY],
    });
    expect(queries[queries.length - 1]).toEqual({
      op: 'core.catalog.blueprint.list',
      params: { allowStaleCache: true },
      grants: [CATALOG_GRANTS.read],
    });

    expect(mockSetConsumerEnabled).toHaveBeenCalledWith(
      'catalog_mcp_curated',
      true,
    );
    // Electron main never writes the cache file itself.
    expect(existsSync(join(tempDataDir, 'blueprint-catalog-cache.json'))).toBe(
      false,
    );
  });

  it('treats staleFallback as a failed startup prefetch while keeping list available', async () => {
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        query: (): Promise<unknown> =>
          Promise.resolve({
            blueprints: [SAMPLE_ENTRY],
            available: true,
            staleFallback: true,
          }),
      },
    });

    const listed = await route.listBlueprintsInDaemon();
    expect(listed.available).toBe(true);
    expect(listed.blueprints).toEqual([SAMPLE_ENTRY]);
    await expect(route.prefetchBlueprintsInDaemon()).resolves.toBe(false);
  });

  it('fails closed without touching disk when daemon is unreachable, latched, on another data root, or does not advertise refresh', async () => {
    // 1. Another data root spelling
    mockFilesContext.mockResolvedValue({
      authorityId: 'local:test-blueprints',
      canonicalDataRoot: join(tempDataDir, 'other-root'),
    });
    await expect(route.listBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [],
      available: false,
    });
    await expect(route.refreshBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [],
      available: false,
    });
    await expect(route.resolveBlueprintsForSeedingInDaemon()).resolves.toEqual({
      status: 'unavailable',
    });

    // 2. Daemon does not advertise refresh (non-proven attached peer)
    mockFilesContext.mockResolvedValue({
      authorityId: 'local:test-blueprints',
      canonicalDataRoot: tempDataDir,
    });
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: {
          has: (_kind: string, name: string): boolean =>
            name === 'core.catalog.blueprint.list',
        },
        instruction: jest.fn(),
      },
    });
    await expect(route.refreshBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [],
      available: false,
    });

    // 3. Daemon declines with lapsed lease (not_found)
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        query: (): Promise<unknown> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message: 'Client lease required.',
              retry: { kind: 'never' },
            }),
          ),
      },
    });
    await expect(route.listBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [],
      available: false,
    });

    // 4. Latched daemon skips connection cleanly
    mockLatched = true;
    mockGet.mockClear();
    await expect(route.listBlueprintsInDaemon()).resolves.toEqual({
      blueprints: [],
      available: false,
    });
    expect(mockGet).not.toHaveBeenCalled();
    await expect(
      seed.resolveCuratedBlueprintSeed({
        externalId: SAMPLE_ENTRY.externalId,
        contentHash: SAMPLE_ENTRY.contentHash,
      }),
    ).rejects.toThrow(/catalog is unavailable/i);

    expect(existsSync(join(tempDataDir, 'blueprint-catalog-cache.json'))).toBe(
      false,
    );
  });

  it('rejects curated blueprint seed hash mismatches against the daemon-served catalog', async () => {
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        query: (): Promise<unknown> =>
          Promise.resolve({ blueprints: [SAMPLE_ENTRY], available: true }),
      },
    });
    await expect(
      seed.resolveCuratedBlueprintSeed({
        externalId: SAMPLE_ENTRY.externalId,
        contentHash: 'f'.repeat(64),
      }),
    ).rejects.toThrow(/changed\. Refresh and try again/i);
  });
});

describe('CAN-9913 7.11ap MCP account window ops refuse daemon outages', () => {
  /*
   * The MCP account ops the window IPC handlers in ipc/mcp-servers.ts send
   * with a local window sender. On a selected host a daemon outage (latched
   * health, an unreachable host context, a failed session acquisition, a
   * read's session lost after the send) refuses with a code-free unavailable
   * that main classifies as external.service_unavailable, and never runs
   * main's in-process cloud call. A write's session lost after the send keeps
   * core.catalog.mcpAccount.daemonUnavailable. Ownership paths stay in process, and main or a
   * Remote Control bridge window (no sender, CAN-8398) is untouched.
   */
  type Platform = S14CoreRuntime.PlatformOperatingSystem;
  const WINDOW_SENDER = 42;
  const ACCOUNT_CODE = 'core.catalog.mcpAccount.daemonUnavailable';
  const state: {
    platform: Platform;
    latched: boolean;
    account: string | null;
  } = { platform: 'darwin', latched: false, account: 'account-1' };
  const health = {
    setConsumerEnabled: jest.fn(),
    isLatched: (): boolean => state.latched,
    noteFallback: jest.fn(),
  };
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connectionGet = jest.fn<Promise<unknown>, [unknown, unknown]>();
  const admissionIdentity = jest.fn<Promise<string | undefined>, []>();
  const warn = jest.fn();
  const accountChanges = new Set<(entry: unknown) => void>();
  let accountRoute: typeof S711apAccountRoute;
  let accountRuntime: typeof S14CoreRuntime;
  let createAccountAdapter: typeof createCoreMcpAccountAdapter;
  let createAccountOps: typeof createDaemonMcpAccountOps;
  let markLost: typeof S14Connection.markUnreachable;
  let ClientError: typeof S14CoreClient.CanopyClientError;
  let hostPlatformModule: { hostPlatformOperatingSystem: () => Platform };
  let hostPlatformSpy: jest.SpyInstance | undefined;
  const MOCKED = [
    '../canopy-runtime/electron-daemon-health',
    '../canopy-runtime/electron-daemon-access',
    '../canopy-runtime/electron-daemon-runtime-client',
    '../lib/canopy-cloud-account-store',
    '../lib/main-process-logging',
    '../lib/paths',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): typeof health => health,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> => filesContext(),
        getElectronDaemonConnections: (): { get: typeof connectionGet } => ({
          get: connectionGet,
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-runtime-client', () => ({
        DAEMON_DOMAIN_IDS: { cloudAccount: 'core.integration.cloudAccount' },
        getDaemonDomainRoute: (): unknown => ({
          admissionIdentity,
          admissionRefused: () => true,
        }),
      }));
      jest.doMock('../lib/canopy-cloud-account-store', () => ({
        peekCanopyCloudAccountId: (): string | null => state.account,
        subscribeCanopyCloudAccountChanges: (
          listener: (entry: unknown) => void,
        ): (() => void) => {
          accountChanges.add(listener);
          return (): void => void accountChanges.delete(listener);
        },
      }));
      jest.doMock('../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../lib/main-process-logging'),
        logMainProcessWarn: warn,
      }));
      jest.doMock('../lib/paths', () => ({
        ...jest.requireActual<object>('../lib/paths'),
        getDataDir: (): string => '/data',
      }));
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable: markLost } =
        await import('../canopy-runtime/electron-daemon-connection'));
      accountRoute = await import('../lib/daemon-mcp-account-route');
      accountRuntime = await import('@canopy/core-runtime');
      ({ createCoreMcpAccountAdapter: createAccountAdapter } =
        await import('../canopy-runtime/core-mcp-account-adapter'));
      ({ createDaemonMcpAccountOps: createAccountOps } =
        await import('../../../../core-daemon/src/mcp-account-ops'));
      // The host is pinned with a spy on the instance the route imports.
      hostPlatformModule = await import('@canopy/core-platform');
    });
  });
  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });
  afterEach(() => {
    hostPlatformSpy?.mockRestore();
  });
  beforeEach(() => {
    hostPlatformSpy = jest
      .spyOn(hostPlatformModule, 'hostPlatformOperatingSystem')
      .mockImplementation((): Platform => state.platform);
    state.platform = 'darwin';
    state.latched = false;
    state.account = 'account-1';
    health.setConsumerEnabled.mockReset();
    health.noteFallback.mockReset();
    warn.mockReset();
    filesContext.mockReset().mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    connectionGet.mockReset();
    admissionIdentity.mockReset().mockResolvedValue('account-generation-1');
  });

  function session(
    sends: { query?: jest.Mock; instruction?: jest.Mock },
    options: {
      signal?: AbortSignal;
      has?: (kind: string, op: string) => boolean;
    } = {},
  ): void {
    connectionGet.mockResolvedValue({
      client: {
        signal: options.signal ?? new AbortController().signal,
        manifest: {
          has: options.has ?? ((): boolean => true),
          schemaRevisions: new Map([
            ['core.catalog.mcpAccount.copyDeviceServer', 2],
          ]),
        },
        query: sends.query ?? jest.fn(),
        instruction: sends.instruction ?? jest.fn(),
      },
    });
  }

  describe('MCP connect handoff (CAN-9911)', () => {
    const method = 'core.integration.mcpAccount.connect';
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-user',
      clientInstanceId: 'desktop',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.integration.write'],
    };
    const custom = {
      customUrl: 'https://mcp.example.com/mcp',
      configId: 'default',
    };
    const copy = {
      ...custom,
      fromDeviceServer: {
        serverId: 'abc-1',
        configId: 'default',
        secretSlots: [],
      },
    };
    const changed = jest.fn();
    const opened = jest.fn().mockResolvedValue(undefined);
    function freshMain(): (
      input: Omit<S14Protocol.McpAccountConnectParams, '_meta'>,
      key?: string,
      signal?: AbortSignal,
    ) => Promise<unknown> {
      const adapter = createAccountAdapter({
        accountEnabled: () => true,
        signedInAccountId: () => Promise.resolve('account-1'),
        confirmSecretsLeave: (request) =>
          Promise.resolve({
            ...request,
            accountId: 'account-1',
          }),
        connectionsChanged: changed,
        openSignIn: opened,
        connectOnDaemon: accountRoute.connectMcpAccountOnDaemon,
        copyOnDaemon: accountRoute.copyDeviceMcpServerOnDaemon,
      });
      const handler = adapter.instructions?.[method];
      if (!handler) throw new Error('Missing connect handler');
      const main = accountRuntime.createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: {},
          instructions: { [method]: handler },
          streams: {},
        },
      });
      return (
        input: Omit<S14Protocol.McpAccountConnectParams, '_meta'>,
        key = 'key',
        signal?: AbortSignal,
      ): Promise<unknown> => {
        const metadata = { idempotencyKey: key };
        return main.instruction(
          method,
          { ...input, _meta: metadata },
          { caller, metadata, signal },
        );
      };
    }
    const uuid = '82a0114d-a147-4101-91ef-a0b8d9f9e473';
    const row = {
      id: uuid,
      serverKey: 'custom:2ca7d178-e3d9-4edd-b555-0dcc635d7b6e',
      configId: 'default',
      displayName: 'Custom',
      status: 'CONNECTED',
      routeId: 'route_1',
      enabledTools: null,
      kind: 'CUSTOM',
    };
    const success = {
      connection: {
        connectionId: uuid,
        serverKey: row.serverKey,
        state: 'connected',
      },
    };
    const region = { ...custom, headers: { 'X-Region': 'us' } };
    const stored = {
      ...custom,
      fromDeviceServer: {
        ...copy.fromDeviceServer,
        secretSlots: ['definition/headers/X-Region'],
      },
    };
    const login = {
      authorizationUrl:
        'https://accounts.example.com/custom/authorize?user=business',
    };
    function serve(
      dropReply = false,
      device = region,
    ): {
      post: jest.Mock;
      discover: jest.Mock;
      instruction: jest.Mock;
    } {
      const post = jest.fn().mockResolvedValue({ connection: row });
      const discover = jest
        .fn()
        .mockResolvedValue({ capabilities: ['mcp-connections-v1'] });
      const module = createAccountOps({
        authority: {
          read: () =>
            Promise.resolve({
              kind: 'ok',
              credentialGeneration: 1,
              sessionExpired: false,
              record: {
                entry: {},
                apiKey: 'ck_test_key',
                authMode: 'oauth',
                credentialSource: 'oauth_desktop',
                serverApiKeyId: null,
                accountId: 'account-1',
                organizationAccessLossState: null,
                personalOrganizationId: null,
                organizationIds: [],
                enforcedSettings: [],
                modelPolicyEnforcementUnavailable: false,
                modelGatewayEnforcementUnavailable: false,
                orgBillingStates: [],
                createdAt: '2026-12-10T00:00:00.000Z',
                updatedAt: '2026-12-10T00:00:00.000Z',
              },
            }),
          recordCredentialRejected: () => Promise.resolve({ kind: 'recorded' }),
        },
        cloud: {
          baseUrl: 'https://cloud.example.com',
          wellKnownNamespace: 'canopy',
          apiNamespace: 'desktop-app',
        },
        readDeviceServer: () =>
          Promise.resolve({
            definition: {
              id: 'abc-1',
              name: 'Example',
              description: '',
              type: 'http',
              url: device.customUrl,
              headers: device.headers,
              createdAt: '2026-12-10T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
            },
            configs: [
              {
                id: 'default',
                name: 'Default',
                description: '',
                enabled: true,
                envVars: {},
                extraHeaders: {},
                extraArgs: [],
                createdAt: '2026-12-10T00:00:00.000Z',
                updatedAt: '2026-12-10T00:00:00.000Z',
              },
            ],
          }),
        fetch: async (_url, init) =>
          new Response(
            JSON.stringify(
              await (init?.method === 'POST' ? post() : discover()),
            ),
          ),
      });
      const daemon = accountRuntime.createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions,
        handlers: module.handlers,
      });
      const instruction = jest.fn(
        async (
          name: string,
          params: { _meta: S14Protocol.CanopyRequestMetadata },
          options: { signal: AbortSignal; markDispatched?: () => void },
        ) => {
          options.signal.throwIfAborted();
          options.markDispatched?.();
          const result = await daemon.instruction(name, params, {
            caller: { ...caller, grants: [CATALOG_GRANTS.mcpAccountWrite] },
            metadata: params._meta,
            signal: options.signal,
          });
          if (dropReply) throw new Error('Lost daemon reply');
          return result;
        },
      );
      session({ instruction });
      return { post, discover, instruction };
    }
    beforeEach(() => {
      changed.mockClear();
      opened.mockClear();
    });
    it.each([
      ['typed', region],
      ['stored', stored],
    ] as const)('accepts a short %s header once', async (_name, input) => {
      const { post } = serve();
      const start = freshMain();
      await expect(start(input)).resolves.toEqual(success);
      await expect(start(input)).resolves.toEqual(success);
      expect(post).toHaveBeenCalledTimes(1);
    });
    const regional = {
      ...custom,
      customUrl: 'https://mcp.us-east-1.example.com/mcp',
      headers: { 'X-Region': 'us-east-1' },
    };
    const authorize =
      'https://login.example.com/authorize?response_type=code&client_id=client&resource=' +
      encodeURIComponent(regional.customUrl);
    it.each([
      ['typed', regional],
      ['stored', { ...stored, customUrl: regional.customUrl }],
    ] as const)(
      'opens regional OAuth once for %s credentials',
      async (_name, input) => {
        const { post } = serve(false, regional);
        const receipt = { authorizationUrl: authorize + '&state=opaque' };
        post.mockResolvedValue(receipt);
        const start = freshMain();
        await expect(start(input)).resolves.toEqual(receipt);
        await expect(start(input)).resolves.toEqual(receipt);
        expect(opened).toHaveBeenCalledTimes(1);
        expect(opened).toHaveBeenCalledWith(receipt, 'account-1');
        expect(post).toHaveBeenCalledTimes(1);
      },
    );
    it.each([
      '&state=prefix%75s%2Deast%2D1',
      '&resource=https%3A%2F%2Fmcp.us-east-1.example.com%2Fother',
    ])(
      'still checks OAuth data outside the approved hostname (%s)',
      async (extra) => {
        const { post } = serve();
        post.mockResolvedValue({ authorizationUrl: authorize + extra });
        await expect(freshMain()(regional)).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        });
        expect(opened).not.toHaveBeenCalled();
      },
    );
    it.each([
      ['connection', uuid],
      ['custom', row.serverKey.slice('custom:'.length)],
    ])(
      'rejects a credential returned as a valid %s UUID',
      async (_name, bearerToken) => {
        const { post } = serve();
        const start = freshMain();
        for (let attempt = 0; attempt < 2; attempt++) {
          const answer = await start({ ...custom, bearerToken }).catch(
            (error: unknown) => error,
          );
          expect(answer).toMatchObject({
            payload: {
              kind: 'unavailable',
              message:
                'The MCP connection change may have completed. Refresh before trying again.',
              retry: { kind: 'never' },
            },
          });
          expect(JSON.stringify(answer)).not.toContain(bearerToken);
        }
        expect(post).toHaveBeenCalledTimes(1);
        expect(opened).not.toHaveBeenCalled();
      },
    );
    it('opens login on incidental matches but refuses an encoded header value', async () => {
      const { post } = serve();
      post.mockResolvedValueOnce(login).mockResolvedValueOnce({
        authorizationUrl: 'https://accounts.example.com/?state=%75%73',
      });
      const start = freshMain();
      await expect(start(region)).resolves.toEqual(login);
      await expect(start(region, 'two')).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(opened).toHaveBeenCalledTimes(1);
    });
    it('retains the daemon reply across fresh main and offline discovery', async () => {
      const { post, discover } = serve();
      await expect(freshMain()(custom)).resolves.toEqual(success);
      discover.mockRejectedValue(new Error('offline'));
      await expect(freshMain()(custom)).resolves.toEqual(success);
      expect(post).toHaveBeenCalledTimes(1);
      expect(discover).toHaveBeenCalledTimes(1);
    });
    it('refuses reuse after main forgets the daemon key', async () => {
      const { post } = serve();
      await expect(freshMain()(custom)).resolves.toEqual(success);
      await expect(
        freshMain()({ ...custom, customUrl: 'https://other.example.com/' }),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', retry: { kind: 'never' } },
      });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledTimes(1);
    });
    it.each(['outcomeUnknown', 'daemonUnavailable'] as const)(
      'invalidates once on a copy with %s',
      async (code) => {
        const { post, instruction } = serve(code === 'daemonUnavailable');
        if (code === 'outcomeUnknown')
          post.mockRejectedValue(new Error('dropped'));
        const start = freshMain();
        for (let n = 0; n < 2; n++)
          await expect(start(copy)).rejects.toMatchObject({
            payload: { kind: 'unavailable', retry: { kind: 'never' } },
          });
        expect(changed).toHaveBeenCalledTimes(1);
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledTimes(1);
      },
    );
    it('leaves the cache intact on a pre-send refusal', async () => {
      const { instruction } = serve();
      admissionIdentity.mockResolvedValue(undefined);
      await expect(freshMain()(copy)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    });
    // Abort the outer desktop dispatcher directly. The renderer relay's
    // independent timeout isn't a reply from either dispatcher.
    it.each([
      ['typed', custom],
      ['stored', copy],
    ] as const)(
      'marks %s dispatch only at transport handoff',
      async (_name, input) => {
        const { post } = serve();
        const start = freshMain();
        const before = new AbortController();
        admissionIdentity.mockImplementationOnce(() => {
          before.abort();
          return Promise.resolve('account-generation-1');
        });
        await expect(
          start(input, 'before', before.signal),
        ).rejects.toMatchObject({
          payload: { kind: 'cancelled', retry: { kind: 'never' } },
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(post).not.toHaveBeenCalled();
        await expect(
          start(input, 'before', new AbortController().signal),
        ).rejects.toMatchObject({
          payload: { kind: 'cancelled', retry: { kind: 'never' } },
        });
        expect(changed).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
        const after = new AbortController();
        const stalled = Promise.withResolvers<unknown>();
        post.mockImplementationOnce(() => {
          after.abort();
          return stalled.promise;
        });
        try {
          await expect(
            start(input, 'after', after.signal),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              message: 'The outcome is unknown.',
              retry: { kind: 'never' },
            },
          });
          expect(post).toHaveBeenCalledTimes(1);
        } finally {
          stalled.resolve({ connection: row });
        }
      },
    );
  });
  interface WindowOp {
    readonly op: string;
    readonly kind: 'read' | 'write';
    readonly run: (inProcess: jest.Mock) => Promise<unknown>;
  }
  const OPS: readonly WindowOp[] = [
    {
      op: 'core.catalog.mcpAccount.get',
      kind: 'read',
      run: (p) =>
        accountRoute.getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, p),
    },
    {
      op: 'core.catalog.mcpAccount.list',
      kind: 'read',
      run: (p) =>
        accountRoute.listAccountMcpConnectionsOnRoute(WINDOW_SENDER, p),
    },
    {
      op: 'core.catalog.mcpAccount.tools.listUpstream',
      kind: 'read',
      run: (p) =>
        accountRoute.listAccountMcpUpstreamToolsOnRoute(
          'conn-1',
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.remove',
      kind: 'write',
      run: (p) =>
        accountRoute.removeAccountMcpConnectionOnRoute(
          'conn-1',
          {},
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.disconnect',
      kind: 'write',
      run: (p) =>
        accountRoute.disconnectAccountMcpConnectionOnRoute(
          'conn-1',
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.tools.set',
      kind: 'write',
      run: (p) =>
        accountRoute.setAccountMcpConnectionToolsOnRoute(
          'conn-1',
          null,
          WINDOW_SENDER,
          p,
        ),
    },
  ];
  const op = (name: string): WindowOp => {
    const found = OPS.find((entry) => entry.op === name);
    if (!found) throw new Error(name);
    return found;
  };
  const ran = (): jest.Mock => jest.fn().mockResolvedValue(undefined);

  it('covers the 6 account window ops, selected on every platform', () => {
    expect(OPS).toHaveLength(6);
    expect(accountRoute.DAEMON_MCP_ACCOUNT_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(accountRoute.DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  const OUTAGES = [
    'latched health',
    'host context rejects',
    'session acquisition rejects',
  ] as const;
  describe.each<Platform>(['darwin', 'win32'])('on %s', (platform) => {
    it.each(OUTAGES)(
      'every account window op refuses typed unavailable on %s and never runs in process',
      async (outage) => {
        state.platform = platform;
        for (const entry of OPS) {
          health.noteFallback.mockReset();
          connectionGet.mockReset();
          filesContext.mockReset().mockResolvedValue({
            authorityId: 'local',
            canonicalDataRoot: '/data',
          });
          state.latched = outage === 'latched health';
          if (outage === 'host context rejects') {
            filesContext.mockRejectedValue(
              new Error('daemon socket dir missing'),
            );
          }
          if (outage === 'session acquisition rejects') {
            connectionGet.mockRejectedValue(
              markLost(new Error('connect ECONNREFUSED'), 'connection_lost'),
            );
          }
          const inProcess = ran();
          const refused = await entry.run(inProcess).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(refused).toMatchObject({
            payload: { kind: 'unavailable', retry: { kind: 'never' } },
          });
          expect(refused).not.toHaveProperty('payload.code');
          expect([entry.op, readErrorClassification(refused)?.code]).toEqual([
            entry.op,
            'external.service_unavailable',
          ]);
          expect([entry.op, inProcess.mock.calls.length]).toEqual([
            entry.op,
            0,
          ]);
          if (outage === 'latched health') {
            expect(connectionGet).not.toHaveBeenCalled();
            expect(filesContext).not.toHaveBeenCalled();
          } else {
            expect(health.noteFallback).toHaveBeenCalledWith(
              'mcp_account_route',
              outage === 'host context rejects'
                ? 'host_unavailable'
                : 'connection_lost',
            );
          }
        }
      },
    );
  });

  it('an account op whose session is lost after the send refuses unavailable with no replay', async () => {
    for (const entry of OPS) {
      const controller = new AbortController();
      const send = jest.fn().mockImplementation(() => {
        controller.abort();
        return Promise.reject(new Error('socket closed'));
      });
      session(entry.kind === 'read' ? { query: send } : { instruction: send }, {
        signal: controller.signal,
      });
      const inProcess = ran();
      const refused = await entry.run(inProcess).then(
        () => undefined,
        (error: unknown) => error,
      );
      // A read had no effect: the service outage. A write may have
      // completed: its uncertain-write code, its message the fixed copy.
      expect(refused).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      if (entry.kind === 'read')
        expect(refused).not.toHaveProperty('payload.code');
      else
        expect(refused).toMatchObject({
          payload: {
            code: ACCOUNT_CODE,
            message:
              'The change may have completed. Refresh to check before you try again.',
          },
        });
      expect(send).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    }
  });

  describe('ownership paths stay in process', () => {
    it('a data root spelled differently runs in process', async () => {
      filesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: '/elsewhere',
      });
      for (const entry of OPS) {
        const inProcess = ran();
        await entry.run(inProcess);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
      }
      expect(connectionGet).not.toHaveBeenCalled();
    });

    it('an op the connection does not offer runs in process before the send (Windows non-peer)', async () => {
      state.platform = 'win32';
      const query = jest.fn();
      const instruction = jest.fn();
      session({ query, instruction }, { has: (): boolean => false });
      for (const entry of OPS) {
        const inProcess = ran();
        await entry.run(inProcess);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
      }
      expect(query).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
    });

    it('main or a remote-bridge window (no sender) runs account ops in process even while latched', async () => {
      state.latched = true;
      const inProcess = ran();
      await accountRoute.getAccountMcpConnectionOnRoute(
        'conn-1',
        undefined,
        inProcess,
      );
      await accountRoute.removeAccountMcpConnectionOnRoute(
        'conn-1',
        {},
        undefined,
        inProcess,
      );
      expect(inProcess).toHaveBeenCalledTimes(2);
      expect(filesContext).not.toHaveBeenCalled();
    });

    it('with no signed-in account nothing is sent and the op runs in process', async () => {
      state.account = null;
      const inProcess = ran();
      await op('core.catalog.mcpAccount.remove').run(inProcess);
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(connectionGet).not.toHaveBeenCalled();
    });

    it('a pre-effect accountMismatch runs in process; a bare read capability_unavailable reads in process (Q-AP-2)', async () => {
      const mismatch = new ClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.mcpAccount.accountMismatch',
        message: 'Another account.',
        retry: { kind: 'never' },
      });
      session({
        query: jest.fn().mockRejectedValue(mismatch),
        instruction: jest.fn().mockRejectedValue(mismatch),
      });
      for (const name of [
        'core.catalog.mcpAccount.get',
        'core.catalog.mcpAccount.remove',
      ]) {
        const inProcess = ran();
        await op(name).run(inProcess);
        expect([name, inProcess.mock.calls.length]).toEqual([name, 1]);
      }
      session({
        query: jest.fn().mockRejectedValue(
          new ClientError({
            kind: 'capability_unavailable',
            message: 'Declined.',
            retry: { kind: 'never' },
          }),
        ),
      });
      const read = ran();
      await op('core.catalog.mcpAccount.list').run(read);
      expect(read).toHaveBeenCalledTimes(1);
    });
  });

  it('a read whose session ends during the final admission check refuses as the service outage; a live account change still refuses accountUnavailable', async () => {
    for (const entry of OPS.filter((candidate) => candidate.kind === 'read')) {
      const controller = new AbortController();
      session(
        {
          query: jest.fn().mockResolvedValue({ connections: [], tools: [] }),
        },
        { signal: controller.signal },
      );
      // Admitted at the send; the session ends while main re-checks it.
      admissionIdentity
        .mockReset()
        .mockResolvedValueOnce('account-generation-1')
        .mockImplementationOnce(() => {
          controller.abort();
          return Promise.resolve(undefined);
        });
      health.noteFallback.mockReset();
      const inProcess = ran();
      const refused = await entry.run(inProcess).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([entry.op, refused]).toMatchObject([
        entry.op,
        { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
      ]);
      expect(refused).not.toHaveProperty('payload.code');
      expect([entry.op, readErrorClassification(refused)?.code]).toEqual([
        entry.op,
        'external.service_unavailable',
      ]);
      expect(health.noteFallback).toHaveBeenCalledWith(
        'mcp_account_route',
        'connection_lost',
      );
      expect(inProcess).not.toHaveBeenCalled();
    }
    // A live session now admitted as another account: unchanged refusal.
    session({ query: jest.fn().mockResolvedValue({ connections: [] }) });
    admissionIdentity
      .mockReset()
      .mockResolvedValueOnce('account-generation-1')
      .mockResolvedValueOnce('account-generation-2');
    const inProcess = ran();
    await expect(
      op('core.catalog.mcpAccount.list').run(inProcess),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.catalog.mcpAccount.accountUnavailable',
      },
    });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('a write the lease fence refuses after dispatch keeps the uncertain-write code; the pre-dispatch lease refusal runs in process and the cloud not found stays definite', async () => {
    // The control plane's in-flight fence (control-plane.ts LEASE_FENCED):
    // code-free, sent after the handler may already have reached the cloud.
    const FENCED = [
      { kind: 'not_found', message: 'The client lease expired.' },
      {
        kind: 'failed_precondition',
        message: 'The client lease moved to another connection.',
      },
    ] as const;
    for (const entry of OPS.filter((candidate) => candidate.kind === 'write'))
      for (const fenced of FENCED) {
        const instruction = jest
          .fn()
          .mockRejectedValue(
            new ClientError({ ...fenced, retry: { kind: 'never' } }),
          );
        session({ instruction });
        const inProcess = ran();
        const refused = await entry.run(inProcess).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect([entry.op, fenced.kind, refused]).toMatchObject([
          entry.op,
          fenced.kind,
          {
            payload: {
              kind: 'unavailable',
              code: ACCOUNT_CODE,
              retry: { kind: 'never' },
            },
          },
        ]);
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(inProcess).not.toHaveBeenCalled();
      }
    const remove = op('core.catalog.mcpAccount.remove');
    // No lease at admission: refused before dispatch, so main's call runs.
    const { DAEMON_LEASE_REQUIRED_MESSAGE } = jest.requireActual<
      typeof S14CoreRuntime
    >('@canopy/core-runtime');
    session({
      instruction: jest.fn().mockRejectedValue(
        new ClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        }),
      ),
    });
    const beforeDispatch = ran();
    await remove.run(beforeDispatch);
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    // The cloud's own 404 (mcp-account-ops.ts notFoundError) settles the write.
    session({
      instruction: jest.fn().mockRejectedValue(
        new ClientError({
          kind: 'not_found',
          message: 'MCP account connection not found.',
          retry: { kind: 'never' },
        }),
      ),
    });
    const domain = ran();
    const notFound = await remove.run(domain).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(notFound).toMatchObject({ payload: { kind: 'not_found' } });
    expect(notFound).not.toHaveProperty('payload.code');
    expect(domain).not.toHaveBeenCalled();
  });

  describe('mcp-servers:await-account polls core.catalog.mcpAccount.get on the daemon for every caller (CAN-9913)', () => {
    const PENDING = {
      id: 'conn-1',
      serverKey: 'custom:conn-1',
      configId: 'default',
      displayName: 'Example MCP',
      status: 'PENDING',
      routeId: 'route_1',
      enabledTools: null,
      kind: 'CUSTOM',
    } as const;
    const poll = (inProcess: jest.Mock): Promise<unknown> =>
      accountRoute.pollAccountMcpConnectionOnRoute(
        'conn-1',
        { accountId: 'account-1', deadlineAt: Date.now() + 5_000 },
        new AbortController().signal,
        inProcess,
      );
    // A daemon that advertises `get` revision 2 (the sign-in code).
    const revised = (query: jest.Mock): void => {
      connectionGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (): boolean => true,
            schemaRevisions: new Map([['core.catalog.mcpAccount.get', 2]]),
          },
          query,
        },
      });
    };

    it.each<Platform>(['darwin', 'linux', 'win32'])(
      'on %s a poll asks get bound to the wait account and keeps only the sign-in code in main',
      async (platform) => {
        state.platform = platform;
        state.account = 'account-2';
        const query = jest
          .fn<Promise<unknown>, [string, unknown, unknown]>()
          .mockResolvedValue({ ...PENDING, lastError: 'access_denied' });
        revised(query);
        const inProcess = ran();
        const before = Date.now();
        await expect(poll(inProcess)).resolves.toEqual({
          connection: PENDING,
          signInError: 'access_denied',
        });
        const [op, params] = query.mock.calls[0] ?? [];
        expect([op, params]).toMatchObject([
          'core.catalog.mcpAccount.get',
          {
            id: 'conn-1',
            revision: 2,
            _meta: { expectedCloudAccountId: 'account-1' },
          },
        ]);
        // The daemon's deadline is the wait's (5 s), not the route's 75 s.
        const sent = JSON.stringify(params).match(/"deadlineAt":"([^"]+)"/);
        expect(Date.parse(sent?.[1] ?? '') - before).toBeLessThan(6_000);
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a lease fence', 'not_found', 'The client lease expired.', true],
      ['unreadable custody', 'unavailable', 'Cloud account unavailable.', true],
      ['a missing connection', 'not_found', 'Not found.', false],
    ] as const)(
      'a poll answered with %s after dispatch is never polled in process',
      async (_name, kind, message, outage) => {
        const answer = new ClientError({
          kind,
          message,
          retry: { kind: 'never' },
        });
        revised(jest.fn().mockRejectedValue(answer));
        const inProcess = ran();
        const refused = await poll(inProcess).catch((error: unknown) => error);
        expect(readErrorClassification(refused)?.code).toBe(
          outage ? 'external.service_unavailable' : undefined,
        );
        expect(refused).toMatchObject({
          payload: outage
            ? { kind: 'unavailable', retry: { kind: 'same_request' } }
            : { kind },
        });
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it('a daemon without get revision 2 is not asked; the poll runs in process', async () => {
      const query = jest.fn();
      session({ query });
      const inProcess = jest.fn().mockResolvedValue({ signInError: null });
      await expect(poll(inProcess)).resolves.toEqual({ signInError: null });
      expect(query).not.toHaveBeenCalled();
    });

    // The whole await loop, with main's credential context faked: each
    // poll goes to the daemon, and a switch ends it as account-changed.
    const credentials = jest.fn<Promise<unknown>, []>();
    let isolatedRoute: typeof S711apAccountRoute;
    let CloudError: typeof McpAcctClient.CanopyCloudClientError;
    // The error class of the route mcp-connections loaded, in this isolate.
    let IsolatedClientError: typeof S14CoreClient.CanopyClientError;
    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../canopy-cloud/client', () => ({
          ...jest.requireActual<object>('../canopy-cloud/client'),
          resolveCanopyCloudCredentialContext: (): Promise<unknown> =>
            credentials(),
        }));
        // The handler's own entry point: it hands the daemon poll to the
        // await loop of this isolate's mcp-connections.
        isolatedRoute = await import('../lib/daemon-mcp-account-route');
        ({ CanopyCloudClientError: CloudError } =
          await import('../canopy-cloud/client'));
        ({ CanopyClientError: IsolatedClientError } =
          await import('@canopy/core-client'));
      });
    });
    afterAll(() => jest.dontMock('../canopy-cloud/client'));
    const OWNER = { apiKey: 'ck_1', baseUrl: 'https://cloud.example.com' };
    // The loop runs through the handler's route helper in this block's
    // isolate, with the 7.11ap mocks.
    const SLOW = 30_000;
    const wait = (timeoutMs = 15_000): Promise<unknown> =>
      isolatedRoute.awaitAccountMcpConnectionOnRoute('conn-1', { timeoutMs });
    const CONNECTED = { ...PENDING, status: 'CONNECTED' };
    beforeEach(() => {
      credentials
        .mockReset()
        .mockResolvedValue({ ...OWNER, account: { id: 'account-1' } });
    });

    it.each([true, false])(
      'a sign-in seen by the owner read ends the wait before any poll (notified first: %s)',
      async (notified) => {
        // The wait starts under account-1; the read returns the new account.
        credentials.mockImplementationOnce(() => {
          const signedIn = { apiKey: 'ck_2', account: { id: 'account-2' } };
          if (notified)
            for (const listener of accountChanges) listener(signedIn);
          return Promise.resolve({ ...OWNER, ...signedIn });
        });
        await expect(wait()).rejects.toMatchObject({
          code: 'account-changed',
        });
        expect(connectionGet).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      'a key replaced for the same account while a stale owner read runs ends the wait',
      async () => {
        credentials.mockImplementationOnce(() => {
          for (const listener of accountChanges)
            listener({ apiKey: 'ck_new', account: { id: 'account-1' } });
          return Promise.resolve({ ...OWNER, account: { id: 'account-1' } });
        });
        await expect(wait()).rejects.toMatchObject({
          code: 'account-changed',
        });
        expect(connectionGet).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      'a switch away and back while the owner is read still ends the wait',
      async () => {
        credentials.mockImplementationOnce(() => {
          for (const id of ['account-2', 'account-1'])
            for (const listener of accountChanges)
              listener({ apiKey: 'ck_1', account: { id } });
          return Promise.resolve({ ...OWNER, account: { id: 'account-1' } });
        });
        await expect(wait()).rejects.toMatchObject({
          code: 'account-changed',
        });
        expect(connectionGet).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      'an account change during the pause between polls ends the wait account-changed, not timed out',
      async () => {
        const query = jest.fn().mockImplementation(() => {
          setTimeout((): void => {
            for (const listener of accountChanges)
              listener({ apiKey: 'ck_2', account: { id: 'account-2' } });
          }, 20);
          return Promise.resolve(PENDING);
        });
        revised(query);
        const started = Date.now();
        await expect(wait(20_000)).rejects.toMatchObject({
          code: 'account-changed',
        });
        // Sooner than the 3 s pause: the change aborts it.
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(query).toHaveBeenCalledTimes(1);
      },
      SLOW,
    );

    it(
      'an account change during an in-flight poll ends the wait at once',
      async () => {
        revised(
          jest.fn().mockImplementation(() => {
            setTimeout((): void => {
              for (const listener of accountChanges)
                listener({ apiKey: 'ck_2', account: { id: 'account-2' } });
            }, 20);
            return new Promise<never>(() => undefined);
          }),
        );
        const started = Date.now();
        await expect(wait(20_000)).rejects.toMatchObject({
          code: 'account-changed',
        });
        expect(Date.now() - started).toBeLessThan(15_000);
      },
      SLOW,
    );

    it(
      'a same-account refresh while the owner is read does not end the wait',
      async () => {
        credentials.mockImplementationOnce(() => {
          for (const listener of accountChanges)
            listener({ ...OWNER, account: { id: 'account-1' } });
          return Promise.resolve({ ...OWNER, account: { id: 'account-1' } });
        });
        revised(jest.fn().mockResolvedValue(CONNECTED));
        await expect(wait()).resolves.toEqual(CONNECTED);
      },
      SLOW,
    );

    it(
      'a stalled credential read never holds the caller past its timeout',
      async () => {
        credentials.mockReturnValue(new Promise<never>(() => undefined));
        const started = Date.now();
        await expect(wait(50)).rejects.toMatchObject({
          code: 'connection-timeout',
        });
        expect(Date.now() - started).toBeLessThan(500);
      },
      SLOW,
    );

    it(
      'a committed sign-in during a poll ends the wait even if a stale read returns the owner',
      async () => {
        const query = jest.fn().mockImplementation(() => {
          for (const listener of accountChanges)
            listener({ apiKey: 'ck_2', account: { id: 'account-2' } });
          return Promise.resolve(CONNECTED);
        });
        revised(query);
        await expect(wait()).rejects.toMatchObject({ code: 'account-changed' });
        expect(accountChanges.size).toBe(0);
      },
      SLOW,
    );

    it.each(['switch', 'same-key account', 'sign-out'] as const)(
      'a daemon answer read across an account %s ends the wait account-changed',
      async (change) => {
        const query = jest.fn().mockImplementation(() => {
          if (change === 'switch')
            credentials.mockResolvedValue({ ...OWNER, apiKey: 'ck_2' });
          else if (change === 'same-key account')
            credentials.mockResolvedValue({
              ...OWNER,
              account: { id: 'account-2' },
            });
          else
            credentials.mockRejectedValue(
              new CloudError('missing-api-key', 'Signed out.'),
            );
          return Promise.resolve(CONNECTED);
        });
        revised(query);
        await expect(wait()).rejects.toMatchObject({ code: 'account-changed' });
        expect(query).toHaveBeenCalledTimes(1);
      },
      SLOW,
    );

    it.each([
      ['a cloud 5xx polls again', 'same_request', 2],
      ['a definite refusal ends the wait', 'never', 1],
    ] as const)(
      '%s',
      async (_name, retry, polls) => {
        const query = jest.fn().mockResolvedValue(CONNECTED);
        revised(query);
        query.mockRejectedValueOnce(
          new IsolatedClientError({
            kind: retry === 'never' ? 'invalid_argument' : 'unavailable',
            code: 'core.catalog.mcpAccount.connectionFailed',
            message: 'MCP connection request failed.',
            retry: { kind: retry },
          }),
        );
        const waited = wait();
        await (polls === 2
          ? expect(waited).resolves.toEqual(CONNECTED)
          : expect(waited).rejects.toMatchObject({
              payload: { code: 'core.catalog.mcpAccount.connectionFailed' },
            }));
        expect(query).toHaveBeenCalledTimes(polls);
      },
      SLOW,
    );

    it(
      'a daemon outage ends the wait as the service outage, never polling in process',
      async () => {
        state.latched = true;
        const refused = await wait().catch((error: unknown) => error);
        expect(readErrorClassification(refused)?.code).toBe(
          'external.service_unavailable',
        );
        expect(connectionGet).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      'a wait that times out while admission is pending ends at once and sends nothing',
      async () => {
        const query = jest.fn().mockResolvedValue(CONNECTED);
        revised(query);
        admissionIdentity.mockImplementation(
          () =>
            new Promise((resolve) => setTimeout(resolve, 600, 'account-gen-1')),
        );
        const started = Date.now();
        await expect(wait(50)).rejects.toMatchObject({
          code: 'connection-timeout',
        });
        // The caller is not held by admission; the late admission sends nothing.
        expect(Date.now() - started).toBeLessThan(500);
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(query).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      'a wait with no account to bind ends account-changed without polling',
      async () => {
        credentials.mockReset().mockResolvedValue(OWNER);
        await expect(wait()).rejects.toMatchObject({ code: 'account-changed' });
        expect(connectionGet).not.toHaveBeenCalled();
      },
      SLOW,
    );

    it(
      "a daemon poll's sign-in code ends the wait connect-refused at once",
      async () => {
        const query = jest
          .fn()
          .mockResolvedValue({ ...PENDING, lastError: 'access_denied' });
        revised(query);
        await expect(wait()).rejects.toMatchObject({
          code: 'connect-refused',
          details: { serverCode: 'access_denied' },
        });
        expect(query).toHaveBeenCalledTimes(1);
      },
      SLOW,
    );

    it('a window get never hands the sign-in code past main', async () => {
      session({
        query: jest
          .fn()
          .mockResolvedValue({ ...PENDING, lastError: 'access_denied' }),
      });
      await expect(
        accountRoute.getAccountMcpConnectionOnRoute(
          'conn-1',
          WINDOW_SENDER,
          ran(),
        ),
      ).resolves.toEqual(PENDING);
    });
  });
});

describe('CAN-9913 7.11ap MCP account admission outage refuses (R-D6)', () => {
  /*
   * A session whose account admission is not established is either a
   * definite refusal (signed out, or the daemon's reconciled custody holds
   * another sign-in), which runs main's own call, or an unsettled admission
   * (custody unreadable, reconciliation failed or still pending past its
   * 10 s budget, no usable lease), which refuses with the code-free
   * background-service outage, retry never, and sends nothing. It does not
   * latch daemon health: the daemon is reachable.
   */
  type Platform = S14CoreRuntime.PlatformOperatingSystem;
  const WINDOW_SENDER = 42;
  const ACCOUNT_CODE = 'core.catalog.mcpAccount.daemonUnavailable';
  const state: { platform: Platform } = { platform: 'darwin' };
  const health = {
    setConsumerEnabled: jest.fn(),
    isLatched: (): boolean => false,
    noteFallback: jest.fn(),
  };
  const connectionGet = jest.fn<Promise<unknown>, [unknown, unknown]>();
  const admissionIdentity = jest.fn<Promise<string | undefined>, []>();
  const admissionRefused = jest.fn<boolean, []>();
  let accountRoute: typeof S711apAccountRoute;
  let hostPlatformModule: { hostPlatformOperatingSystem: () => Platform };
  let hostPlatformSpy: jest.SpyInstance | undefined;
  const MOCKED = [
    '../canopy-runtime/electron-daemon-health',
    '../canopy-runtime/electron-daemon-access',
    '../canopy-runtime/electron-daemon-runtime-client',
    '../lib/canopy-cloud-account-store',
    '../lib/main-process-logging',
    '../lib/paths',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): typeof health => health,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
        getElectronDaemonConnections: (): { get: typeof connectionGet } => ({
          get: connectionGet,
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-runtime-client', () => ({
        DAEMON_DOMAIN_IDS: { cloudAccount: 'core.integration.cloudAccount' },
        getDaemonDomainRoute: (): unknown => ({
          admissionIdentity,
          admissionRefused,
        }),
      }));
      jest.doMock('../lib/canopy-cloud-account-store', () => ({
        peekCanopyCloudAccountId: (): string => 'account-1',
      }));
      jest.doMock('../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../lib/main-process-logging'),
        logMainProcessWarn: jest.fn(),
      }));
      jest.doMock('../lib/paths', () => ({
        ...jest.requireActual<object>('../lib/paths'),
        getDataDir: (): string => '/data',
      }));
      accountRoute = await import('../lib/daemon-mcp-account-route');
      hostPlatformModule = await import('@canopy/core-platform');
    });
  });
  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });
  afterEach(() => {
    hostPlatformSpy?.mockRestore();
  });
  beforeEach(() => {
    hostPlatformSpy = jest
      .spyOn(hostPlatformModule, 'hostPlatformOperatingSystem')
      .mockImplementation((): Platform => state.platform);
    state.platform = 'darwin';
    health.setConsumerEnabled.mockReset();
    health.noteFallback.mockReset();
    connectionGet.mockReset();
    admissionIdentity.mockReset().mockResolvedValue(undefined);
    admissionRefused.mockReset().mockReturnValue(false);
  });

  interface Sends {
    readonly query: jest.Mock;
    readonly instruction: jest.Mock;
  }
  function session(
    options: {
      signal?: AbortSignal;
      has?: (kind: string, op: string) => boolean;
    } = {},
  ): Sends {
    const sends = {
      query: jest.fn().mockResolvedValue({ connections: [], tools: [] }),
      instruction: jest.fn().mockResolvedValue({ removed: true }),
    };
    connectionGet.mockResolvedValue({
      client: {
        signal: options.signal ?? new AbortController().signal,
        manifest: { has: options.has ?? ((): boolean => true) },
        ...sends,
      },
    });
    return sends;
  }

  interface WindowOp {
    readonly op: string;
    readonly kind: 'read' | 'write';
    readonly channel: string;
    readonly census: string;
    readonly run: (inProcess: jest.Mock) => Promise<unknown>;
  }
  // D6 evidence: each window channel, its census operation and route export.
  const OPS: readonly WindowOp[] = [
    {
      op: 'core.catalog.mcpAccount.get',
      kind: 'read',
      channel: 'mcp-servers:get-account',
      census: 'core.catalog.snapshot.get',
      run: (p) =>
        accountRoute.getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, p),
    },
    {
      op: 'core.catalog.mcpAccount.list',
      kind: 'read',
      channel: 'mcp-servers:list-account-connections',
      census: 'core.catalog.snapshot.get',
      run: (p) =>
        accountRoute.listAccountMcpConnectionsOnRoute(WINDOW_SENDER, p),
    },
    {
      op: 'core.catalog.mcpAccount.tools.listUpstream',
      kind: 'read',
      channel: 'mcp-servers:list-account-upstream-tools',
      census: 'core.catalog.snapshot.get',
      run: (p) =>
        accountRoute.listAccountMcpUpstreamToolsOnRoute(
          'conn-1',
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.remove',
      kind: 'write',
      channel: 'mcp-servers:remove-account',
      census: 'core.integration.mcpAccount.remove',
      run: (p) =>
        accountRoute.removeAccountMcpConnectionOnRoute(
          'conn-1',
          {},
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.disconnect',
      kind: 'write',
      channel: 'mcp-servers:disconnect-account',
      census: 'core.integration.mcpAccount.disconnect',
      run: (p) =>
        accountRoute.disconnectAccountMcpConnectionOnRoute(
          'conn-1',
          WINDOW_SENDER,
          p,
        ),
    },
    {
      op: 'core.catalog.mcpAccount.tools.set',
      kind: 'write',
      channel: 'mcp-servers:set-account-tools',
      census: 'core.catalog.snapshot.get',
      run: (p) =>
        accountRoute.setAccountMcpConnectionToolsOnRoute(
          'conn-1',
          null,
          WINDOW_SENDER,
          p,
        ),
    },
  ];
  const ran = (): jest.Mock => jest.fn().mockResolvedValue(undefined);
  const outcome = (entry: WindowOp, inProcess: jest.Mock): Promise<unknown> =>
    entry.run(inProcess).then(
      () => undefined,
      (error: unknown) => error,
    );
  function expectOutage(entry: WindowOp, refused: unknown): void {
    expect([entry.op, refused]).toMatchObject([
      entry.op,
      { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
    ]);
    expect(refused).not.toHaveProperty('payload.code');
    expect([entry.op, readErrorClassification(refused)?.code]).toEqual([
      entry.op,
      'external.service_unavailable',
    ]);
  }

  it('lists the 6 window channels, their census operations and route exports', () => {
    expect(OPS.map(({ channel, census, op }) => [channel, census, op])).toEqual(
      [
        [
          'mcp-servers:get-account',
          'core.catalog.snapshot.get',
          'core.catalog.mcpAccount.get',
        ],
        [
          'mcp-servers:list-account-connections',
          'core.catalog.snapshot.get',
          'core.catalog.mcpAccount.list',
        ],
        [
          'mcp-servers:list-account-upstream-tools',
          'core.catalog.snapshot.get',
          'core.catalog.mcpAccount.tools.listUpstream',
        ],
        [
          'mcp-servers:remove-account',
          'core.integration.mcpAccount.remove',
          'core.catalog.mcpAccount.remove',
        ],
        [
          'mcp-servers:disconnect-account',
          'core.integration.mcpAccount.disconnect',
          'core.catalog.mcpAccount.disconnect',
        ],
        [
          'mcp-servers:set-account-tools',
          'core.catalog.snapshot.get',
          'core.catalog.mcpAccount.tools.set',
        ],
      ],
    );
    for (const name of [
      'getAccountMcpConnectionOnRoute',
      'listAccountMcpConnectionsOnRoute',
      'listAccountMcpUpstreamToolsOnRoute',
      'removeAccountMcpConnectionOnRoute',
      'disconnectAccountMcpConnectionOnRoute',
      'setAccountMcpConnectionToolsOnRoute',
    ] as const)
      expect(typeof accountRoute[name]).toBe('function');
  });

  describe.each<Platform>(['darwin', 'linux', 'win32'])('on %s', (platform) => {
    it('every account window op with an unsettled admission refuses as the service outage, sends nothing and runs nothing in process (R-E2)', async () => {
      state.platform = platform;
      for (const entry of OPS) {
        const sends = session();
        const inProcess = ran();
        expectOutage(entry, await outcome(entry, inProcess));
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 0]);
        expect(sends.query).not.toHaveBeenCalled();
        expect(sends.instruction).not.toHaveBeenCalled();
      }
      // Reachable but unsettled: daemon health is not latched (R-E4).
      expect(health.noteFallback).not.toHaveBeenCalled();
    });
  });

  it('a session that ends while admission waits refuses as the outage through connection_lost', async () => {
    for (const entry of OPS) {
      const controller = new AbortController();
      const sends = session({ signal: controller.signal });
      admissionIdentity.mockImplementationOnce(() => {
        controller.abort();
        return Promise.resolve(undefined);
      });
      // Even a refusal read after the drop does not run main's call.
      admissionRefused.mockReturnValueOnce(true);
      health.noteFallback.mockReset();
      const inProcess = ran();
      expectOutage(entry, await outcome(entry, inProcess));
      expect(health.noteFallback).toHaveBeenCalledTimes(1);
      expect(health.noteFallback).toHaveBeenCalledWith(
        'mcp_account_route',
        'connection_lost',
      );
      expect(inProcess).not.toHaveBeenCalled();
      expect(sends.query).not.toHaveBeenCalled();
      expect(sends.instruction).not.toHaveBeenCalled();
    }
  });

  it('a read whose admission turns unsettled after the send refuses as the outage; a write keeps its uncertain-write code (R-E3)', async () => {
    for (const entry of OPS) {
      const sends = session();
      admissionIdentity
        .mockReset()
        .mockResolvedValueOnce('account-generation-1')
        .mockResolvedValueOnce(undefined);
      const inProcess = ran();
      const refused = await outcome(entry, inProcess);
      if (entry.kind === 'read') {
        expectOutage(entry, refused);
        expect(sends.query).toHaveBeenCalledTimes(1);
      } else {
        expect([entry.op, refused]).toMatchObject([
          entry.op,
          {
            payload: {
              kind: 'unavailable',
              code: ACCOUNT_CODE,
              message:
                'The change may have completed. Refresh to check before you try again.',
              retry: { kind: 'never' },
            },
          },
        ]);
        expect(sends.instruction).toHaveBeenCalledTimes(1);
      }
      expect(inProcess).not.toHaveBeenCalled();
    }
    expect(health.noteFallback).not.toHaveBeenCalled();
  });

  describe('definite answers keep their paths', () => {
    it('a definite refusal (signed out, or custody holds another sign-in) runs each op in process once, nothing sent', async () => {
      admissionRefused.mockReturnValue(true);
      for (const entry of OPS) {
        const sends = session();
        const inProcess = ran();
        await entry.run(inProcess);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
        expect(sends.query).not.toHaveBeenCalled();
        expect(sends.instruction).not.toHaveBeenCalled();
      }
    });

    it('an op the connection does not offer runs in process without waiting on admission, even unsettled', async () => {
      state.platform = 'win32';
      for (const entry of OPS) {
        const sends = session({ has: (): boolean => false });
        const inProcess = ran();
        await entry.run(inProcess);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
        expect(sends.query).not.toHaveBeenCalled();
        expect(sends.instruction).not.toHaveBeenCalled();
      }
      expect(admissionIdentity).not.toHaveBeenCalled();
    });

    it('an admission that changed to another account after the send keeps accountUnavailable for a read and the uncertain write', async () => {
      for (const entry of OPS) {
        session();
        admissionIdentity
          .mockReset()
          .mockResolvedValueOnce('account-generation-1')
          .mockResolvedValueOnce('account-generation-2');
        const inProcess = ran();
        const refused = await outcome(entry, inProcess);
        expect([entry.op, refused]).toMatchObject([
          entry.op,
          entry.kind === 'read'
            ? {
                payload: {
                  kind: 'invalid_argument',
                  code: 'core.catalog.mcpAccount.accountUnavailable',
                },
              }
            : { payload: { kind: 'unavailable', code: ACCOUNT_CODE } },
        ]);
        expect(inProcess).not.toHaveBeenCalled();
      }
    });

    it('a refused admission after the send keeps accountUnavailable for a read', async () => {
      session();
      admissionIdentity
        .mockReset()
        .mockResolvedValueOnce('account-generation-1')
        .mockResolvedValueOnce(undefined);
      admissionRefused.mockReturnValue(true);
      const inProcess = ran();
      await expect(
        accountRoute.listAccountMcpConnectionsOnRoute(WINDOW_SENDER, inProcess),
      ).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpAccount.accountUnavailable' },
      });
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('main or a remote-bridge window (no sender) runs in process with an unsettled admission', async () => {
      const inProcess = ran();
      await accountRoute.listAccountMcpConnectionsOnRoute(undefined, inProcess);
      await accountRoute.removeAccountMcpConnectionOnRoute(
        'conn-1',
        {},
        undefined,
        inProcess,
      );
      expect(inProcess).toHaveBeenCalledTimes(2);
      expect(connectionGet).not.toHaveBeenCalled();
    });
  });
});

describe('CAN-9913 7.11ap MCP server window ops refuse daemon outages', () => {
  /*
   * The 9 MCP server ops the window IPC handlers in ipc/mcp-servers.ts send
   * with windowCall (this computer's own window). On macOS, Linux and Windows
   * a daemon outage (latched health, an unreachable host context, a failed
   * session acquisition, a session lost after the send) refuses with a
   * code-free unavailable that main classifies as
   * external.service_unavailable, retry never, and never runs main's
   * in-process path. For reads and probes, ownership paths stay in process,
   * and Remote Control or main (no windowCall, CAN-8398) keep the in-process
   * fallback. Save and delete never run in process for any caller (CAN-10242
   * W2b): they refuse as the outage, as not offered or as unconfirmed.
   */
  type Platform = S14CoreRuntime.PlatformOperatingSystem;
  const SERVER_ID = '11111111-1111-4111-8111-111111111111';
  const FILE = {
    version: 1 as const,
    server: {
      definition: {
        id: SERVER_ID,
        name: 'Window Server',
        description: '',
        type: 'command' as const,
        command: 'node',
        args: [],
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      configs: [],
    },
  };
  const SAVE_PARAMS = {
    definition: { ...FILE.server.definition },
    configs: [],
  };
  const state: { platform: Platform; latched: boolean } = {
    platform: 'darwin',
    latched: false,
  };
  const health = {
    setConsumerEnabled: jest.fn(),
    isLatched: (): boolean => state.latched,
    getHold: (): string => 'none',
    noteFallback: jest.fn(),
  };
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connectionGet = jest.fn<Promise<unknown>, [unknown, unknown]>();
  const warn = jest.fn();
  let serverRoute: typeof S711apServerRoute;
  let markLost: typeof S14Connection.markUnreachable;
  let ClientError: typeof S14CoreClient.CanopyClientError;
  let hostPlatformModule: { hostPlatformOperatingSystem: () => Platform };
  let hostPlatformSpy: jest.SpyInstance | undefined;
  const MOCKED = [
    '../canopy-runtime/electron-daemon-health',
    '../canopy-runtime/electron-daemon-access',
    '../lib/main-process-logging',
    '../lib/paths',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): typeof health => health,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> => filesContext(),
        getElectronDaemonConnections: (): { get: typeof connectionGet } => ({
          get: connectionGet,
        }),
      }));
      jest.doMock('../lib/main-process-logging', () => ({
        ...jest.requireActual<object>('../lib/main-process-logging'),
        logMainProcessWarn: warn,
      }));
      jest.doMock('../lib/paths', () => ({
        ...jest.requireActual<object>('../lib/paths'),
        getDataDir: (): string => '/data',
      }));
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable: markLost } =
        await import('../canopy-runtime/electron-daemon-connection'));
      serverRoute = await import('../lib/daemon-mcp-server-route');
      // The host is pinned with a spy on the instance the route imports.
      hostPlatformModule = await import('@canopy/core-platform');
    });
  });
  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });
  afterEach(() => {
    hostPlatformSpy?.mockRestore();
  });
  beforeEach(() => {
    hostPlatformSpy = jest
      .spyOn(hostPlatformModule, 'hostPlatformOperatingSystem')
      .mockImplementation((): Platform => state.platform);
    state.platform = 'darwin';
    state.latched = false;
    health.setConsumerEnabled.mockReset();
    health.noteFallback.mockReset();
    warn.mockReset();
    filesContext.mockReset().mockResolvedValue({
      authorityId: 'local',
      canonicalDataRoot: '/data',
    });
    connectionGet.mockReset();
  });

  function session(
    sends: { query?: jest.Mock; instruction?: jest.Mock },
    options: {
      signal?: AbortSignal;
      has?: (kind: string, op: string) => boolean;
    } = {},
  ): void {
    connectionGet.mockResolvedValue({
      client: {
        signal: options.signal ?? new AbortController().signal,
        manifest: {
          has: options.has ?? ((): boolean => true),
          // The window delete needs delete revision 2 (CAN-10242 W2b).
          schemaRevisions: new Map([['core.catalog.mcpServer.delete', 2]]),
        },
        query: sends.query ?? jest.fn(),
        instruction: sends.instruction ?? jest.fn(),
      },
    });
  }

  type CallOptions = { readonly windowCall?: boolean };
  interface WindowOp {
    readonly channel: string;
    readonly census: string;
    readonly op: string;
    readonly kind: 'read' | 'write';
    /** A device MCP write: daemon-only for every caller (CAN-10242 W2b). */
    readonly daemonOnly?: true;
    readonly run: (
      inProcess: jest.Mock,
      options: CallOptions,
    ) => Promise<unknown>;
  }
  // D6 evidence: window IPC channel -> census operation -> daemon op.
  const OPS: readonly WindowOp[] = [
    {
      channel: 'mcp-servers:list-status',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.status.list',
      kind: 'read',
      run: (p, o) => serverRoute.listMcpServerStatusesInDaemon(p, o),
    },
    {
      channel: 'mcp-servers:load-index',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.index.list',
      kind: 'read',
      run: (p, o) => serverRoute.loadMcpServerIndexInDaemon(p, o),
    },
    {
      channel: 'mcp-servers:load-server',
      census: 'core.catalog.entry.get',
      op: 'core.catalog.mcpServer.get',
      kind: 'read',
      run: (p, o) => serverRoute.loadMcpServerInDaemon(SERVER_ID, p, o),
    },
    {
      channel: 'mcp-servers:get-tools',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.tools.get',
      kind: 'read',
      run: (p, o) =>
        serverRoute.getMcpServerToolsInDaemon(SERVER_ID, 'c1', 'missing', p, o),
    },
    {
      channel: 'mcp-servers:list-detected',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.detected.list',
      kind: 'read',
      run: (p, o) =>
        serverRoute.listDetectedMcpServersInDaemon(
          { collectionIds: [], pluginRefs: [] },
          p,
          o,
        ),
    },
    {
      channel: 'mcp-servers:save-server',
      census: 'core.catalog.entry.upsert',
      op: 'core.catalog.mcpServer.save',
      kind: 'write',
      daemonOnly: true,
      run: () => serverRoute.saveMcpServerInDaemon(SAVE_PARAMS),
    },
    {
      channel: 'mcp-servers:delete-server',
      census: 'core.catalog.mcpServer.delete',
      op: 'core.catalog.mcpServer.delete',
      kind: 'write',
      daemonOnly: true,
      run: () => serverRoute.deleteMcpServerInDaemon(SERVER_ID),
    },
    {
      channel: 'mcp-servers:check-health',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.health.check',
      kind: 'write',
      run: (p, o) =>
        serverRoute.checkMcpServerHealthInDaemon(SERVER_ID, undefined, p, o),
    },
    {
      channel: 'mcp-servers:test-connection',
      census: 'core.catalog.snapshot.get',
      op: 'core.catalog.mcpServer.connection.test',
      kind: 'write',
      run: (p, o) =>
        serverRoute.testMcpServerConnectionInDaemon(SERVER_ID, undefined, p, o),
    },
  ];
  const WINDOW: CallOptions = { windowCall: true };
  const ran = (): jest.Mock => jest.fn().mockResolvedValue(FILE);
  const FALLBACK = { servedByDaemon: false, value: FILE };
  const settle = (run: Promise<unknown>): Promise<unknown> =>
    run.then(
      () => undefined,
      (error: unknown) => error,
    );
  function expectOutage(name: string, refused: unknown): void {
    expect([name, refused]).toMatchObject([
      name,
      { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
    ]);
    expect(refused).not.toHaveProperty('payload.code');
    expect([name, readErrorClassification(refused)?.code]).toEqual([
      name,
      'external.service_unavailable',
    ]);
  }
  /** Not offered: classified so IPC presents the service as unavailable. */
  function expectNotOffered(name: string, refused: unknown): void {
    expect([name, refused]).toMatchObject([
      name,
      { payload: { kind: 'capability_unavailable', retry: { kind: 'never' } } },
    ]);
    expect([name, readErrorClassification(refused)?.code]).toEqual([
      name,
      'external.background_service_unavailable',
    ]);
  }
  /**
   * A read or probe must resolve with its in-process fallback's value (a
   * rejection fails the row); a daemon-only write refuses without running it.
   */
  async function expectFallbackOrRefusal(
    entry: WindowOp,
    options: CallOptions,
    expectRefusal: (name: string, refused: unknown) => void,
  ): Promise<void> {
    const inProcess = ran();
    const run = entry.run(inProcess, options);
    if (entry.daemonOnly) {
      expectRefusal(entry.op, await settle(run));
      expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 0]);
      return;
    }
    expect([entry.op, await run]).toEqual([entry.op, FALLBACK]);
    expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
  }
  function expectUnconfirmed(name: string, refused: unknown): void {
    expect([name, refused]).toMatchObject([
      name,
      { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
    ]);
    expect(refused).not.toHaveProperty('payload.code');
    expect([name, readErrorClassification(refused)?.code]).toEqual([
      name,
      'external.state_changed',
    ]);
  }

  it('maps the 9 window channels to their census operations, every platform selected', () => {
    expect(
      OPS.map(({ channel, census, op: sent }) => [channel, census, sent]),
    ).toEqual([
      [
        'mcp-servers:list-status',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.status.list',
      ],
      [
        'mcp-servers:load-index',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.index.list',
      ],
      [
        'mcp-servers:load-server',
        'core.catalog.entry.get',
        'core.catalog.mcpServer.get',
      ],
      [
        'mcp-servers:get-tools',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.tools.get',
      ],
      [
        'mcp-servers:list-detected',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.detected.list',
      ],
      [
        'mcp-servers:save-server',
        'core.catalog.entry.upsert',
        'core.catalog.mcpServer.save',
      ],
      [
        'mcp-servers:delete-server',
        'core.catalog.mcpServer.delete',
        'core.catalog.mcpServer.delete',
      ],
      [
        'mcp-servers:check-health',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.health.check',
      ],
      [
        'mcp-servers:test-connection',
        'core.catalog.snapshot.get',
        'core.catalog.mcpServer.connection.test',
      ],
    ]);
    for (const platforms of [
      serverRoute.DAEMON_MCP_SERVER_READ_PLATFORMS,
      serverRoute.DAEMON_MCP_SERVER_WRITE_PLATFORMS,
      serverRoute.DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    ]) {
      expect(platforms).toEqual({ darwin: true, linux: true, win32: true });
    }
  });

  const OUTAGES = [
    'latched health',
    'host context rejects',
    'session acquisition rejects',
  ] as const;
  describe.each<Platform>(['darwin', 'linux', 'win32'])('on %s', (platform) => {
    it.each(OUTAGES)(
      'every server window op refuses typed unavailable on %s and never runs in process',
      async (outage) => {
        state.platform = platform;
        for (const entry of OPS) {
          health.setConsumerEnabled.mockReset();
          health.noteFallback.mockReset();
          connectionGet.mockReset();
          filesContext.mockReset().mockResolvedValue({
            authorityId: 'local',
            canonicalDataRoot: '/data',
          });
          state.latched = outage === 'latched health';
          if (outage === 'host context rejects') {
            filesContext.mockRejectedValue(
              new Error('daemon socket dir missing'),
            );
          }
          if (outage === 'session acquisition rejects') {
            connectionGet.mockRejectedValue(
              markLost(new Error('connect ECONNREFUSED'), 'connection_lost'),
            );
          }
          const inProcess = ran();
          expectOutage(entry.op, await settle(entry.run(inProcess, WINDOW)));
          expect([entry.op, inProcess.mock.calls.length]).toEqual([
            entry.op,
            0,
          ]);
          if (outage === 'latched health') {
            // Try again stays tracked while latched.
            expect(health.setConsumerEnabled).toHaveBeenCalledWith(
              'mcp_servers',
              true,
            );
            expect(filesContext).not.toHaveBeenCalled();
          } else {
            expect(health.noteFallback).toHaveBeenCalledWith(
              'mcp_servers',
              outage === 'host context rejects'
                ? 'host_unavailable'
                : 'connection_lost',
            );
          }
        }
      },
    );
  });

  it('a window op whose session is lost after the send refuses unavailable with no replay; a write tells the window to refresh first', async () => {
    for (const entry of OPS) {
      const controller = new AbortController();
      const send = jest.fn().mockImplementation(() => {
        controller.abort();
        return Promise.reject(new Error('socket closed'));
      });
      session(entry.kind === 'read' ? { query: send } : { instruction: send }, {
        signal: controller.signal,
      });
      const inProcess = ran();
      const refused = await settle(entry.run(inProcess, WINDOW));
      if (entry.kind === 'read') {
        expectOutage(entry.op, refused);
      } else {
        // The save, delete or probe may have been applied: stable copy is
        // refresh-first ("Refresh and start this step again."), not retry.
        expectUnconfirmed(entry.op, refused);
      }
      expect([entry.op, send.mock.calls.length]).toEqual([entry.op, 1]);
      expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 0]);
    }
  });

  it('a window save the daemon persisted before its session was lost reconciles as served', async () => {
    const controller = new AbortController();
    const send = jest.fn().mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error('socket closed'));
    });
    session({ instruction: send }, { signal: controller.signal });
    await expect(
      serverRoute.saveMcpServerInDaemon(SAVE_PARAMS, {
        reconcileAfterSendFailure: () => Promise.resolve(FILE),
      }),
    ).resolves.toEqual(FILE);
    expect(send).toHaveBeenCalledTimes(1);
  });

  describe('ownership paths: window reads and probes stay in process, writes refuse (CAN-10242 W2b)', () => {
    it('a data root spelled differently runs a read or probe in process; a write refuses as the outage', async () => {
      filesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: '/elsewhere',
      });
      for (const entry of OPS) {
        await expectFallbackOrRefusal(entry, WINDOW, expectOutage);
      }
      expect(connectionGet).not.toHaveBeenCalled();
    });

    it('an op the connection does not offer runs a read or probe in process before the send; a write is not offered (Windows non-peer)', async () => {
      state.platform = 'win32';
      const query = jest.fn();
      const instruction = jest.fn();
      session({ query, instruction }, { has: (): boolean => false });
      for (const entry of OPS) {
        await expectFallbackOrRefusal(entry, WINDOW, expectNotOffered);
      }
      expect(query).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
    });

    it('a window delete on a daemon without delete revision 2 is not offered, nothing sent', async () => {
      const instruction = jest.fn();
      connectionGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          query: jest.fn(),
          instruction,
        },
      });
      expectNotOffered(
        'core.catalog.mcpServer.delete',
        await settle(serverRoute.deleteMcpServerInDaemon(SERVER_ID)),
      );
      expect(instruction).not.toHaveBeenCalled();
    });

    it.each([
      'permission_denied',
      'capability_unavailable',
      'not_found',
    ] as const)(
      'a %s decline after the send runs a read or probe in process (R-D5); a write refuses',
      async (kind) => {
        // A not_found is a decline only as the no-lease-at-admission refusal.
        const { DAEMON_LEASE_REQUIRED_MESSAGE } = jest.requireActual<
          typeof S14CoreRuntime
        >('@canopy/core-runtime');
        const declined = new ClientError({
          kind,
          message:
            kind === 'not_found' ? DAEMON_LEASE_REQUIRED_MESSAGE : 'Declined.',
          retry: { kind: 'never' },
        });
        session({
          query: jest.fn().mockRejectedValue(declined),
          instruction: jest.fn().mockRejectedValue(declined),
        });
        for (const entry of OPS) {
          // A lease refused at admission is the outage; a decline is not
          // offered.
          await expectFallbackOrRefusal(
            entry,
            WINDOW,
            kind === 'not_found' ? expectOutage : expectNotOffered,
          );
        }
      },
    );

    it('a save the daemon cannot represent refuses invalid_argument; a detected selection runs in process', async () => {
      state.latched = true;
      const refused = await settle(
        serverRoute.saveMcpServerInDaemon({
          ...SAVE_PARAMS,
          unknownField: true,
        }),
      );
      expect(refused).toMatchObject({
        payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
      });
      const detected = ran();
      await expect(
        serverRoute.listDetectedMcpServersInDaemon(
          { collectionIds: 'not-a-list' },
          detected,
          WINDOW,
        ),
      ).resolves.toEqual(FALLBACK);
      expect(detected.mock.calls.length).toBe(1);
      expect(filesContext).not.toHaveBeenCalled();
    });

    it('an unknown host runs a read or probe in process even for a window; a write is not offered', async () => {
      hostPlatformSpy?.mockImplementation(() => {
        throw new Error('unknown host');
      });
      state.latched = true;
      for (const entry of OPS) {
        await expectFallbackOrRefusal(entry, WINDOW, expectNotOffered);
      }
    });
  });

  describe('Remote Control and main (no windowCall) keep the in-process fallback for reads and probes; writes refuse (CAN-10242 W2b)', () => {
    it.each(['latched health', 'host context rejects'] as const)(
      'every read or probe runs in process on %s; a write refuses as the outage',
      async (outage) => {
        state.latched = outage === 'latched health';
        if (outage === 'host context rejects') {
          filesContext.mockRejectedValue(
            new Error('daemon socket dir missing'),
          );
        }
        for (const entry of OPS) {
          await expectFallbackOrRefusal(entry, {}, expectOutage);
        }
      },
    );

    it('a read whose session is lost after the send replays in process; a probe keeps the reload error; a write is unconfirmed', async () => {
      for (const entry of OPS) {
        const controller = new AbortController();
        const send = jest.fn().mockImplementation(() => {
          controller.abort();
          return Promise.reject(new Error('socket closed'));
        });
        session(
          entry.kind === 'read' ? { query: send } : { instruction: send },
          { signal: controller.signal },
        );
        const inProcess = ran();
        if (entry.kind === 'read') {
          expect([entry.op, await entry.run(inProcess, {})]).toEqual([
            entry.op,
            FALLBACK,
          ]);
          expect([entry.op, inProcess.mock.calls.length]).toEqual([
            entry.op,
            1,
          ]);
          continue;
        }
        const outcome = await settle(entry.run(inProcess, {}));
        if (entry.daemonOnly) {
          expectUnconfirmed(entry.op, outcome);
          expect(inProcess).not.toHaveBeenCalled();
        } else {
          expect([entry.op, String(outcome)]).toEqual([
            entry.op,
            expect.stringMatching(
              /Core daemon connection dropped before confirming/,
            ),
          ]);
          expect(inProcess).not.toHaveBeenCalled();
        }
      }
    });
  });
});

describe('MCP sign-in token custody matches Electron main (CAN-10239 slice 1)', () => {
  /*
   * The daemon's token custody (@canopy/core-runtime/node/mcp-oauth) lands
   * inert: nothing composes it. Until the cutover routes to it, it must do
   * what main does. Both status views equal main's for every stored state
   * (except that the daemon's status read never writes), a refresh sends
   * the same request and classifies the answer the same way (terminal 4xx
   * grant/client errors record lastError, anything else backs off 30 s and
   * reads unavailable), and each writer leaves the same record. A sign-in
   * (slice 1b) builds the same page, sends the same exchange and stores the
   * same record, and a cancel, a newer start, a callback error or an
   * attempt that dies ends it the same way, except where noted.
   */
  type McpDefinition = S14McpTypes.McpServerDefinitionData;
  type McpConfig = S14McpTypes.McpServerConfigData;
  type TokenRecord = Cf10239TokenStore.McpOAuthTokenRecord;
  type StoredRecord = TokenRecord & { readonly revision: string };
  type Captured = {
    via: 'fetch' | 'pinned';
    url: string;
    method?: string;
    headers: unknown;
    body: string;
    addresses?: unknown;
  };
  const MOCKED = [
    '../mcp/pinned-http-fetch',
    '@canopy/desktop-instrumentation/node',
    '../lib/open-external',
  ];
  const UPSTREAM = 'https://mcp.example.test/mcp';
  const DAY = 86_400_000;
  let store: typeof Cf10239TokenStore;
  let client: typeof Cf10239TokenClient;
  let daemon: typeof Cf10239Daemon;
  let tokenPaths: typeof S14Paths;
  let respond: () => Promise<Response> = () =>
    Promise.reject(new Error('No response configured.'));
  let captured: Captured[] = [];
  const pinned = jest.fn(
    (
      url: URL,
      addresses: unknown,
      headers: Record<string, string>,
      body: string,
    ): Promise<Response> => {
      captured.push({
        via: 'pinned',
        url: String(url),
        headers,
        body,
        addresses,
      });
      return respond();
    },
  );
  const plainFetch = (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    captured.push({
      via: 'fetch',
      url: url instanceof Request ? url.url : String(url),
      method: init?.method,
      headers: init?.headers,
      body:
        init?.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init?.body === 'string'
            ? init.body
            : '',
    });
    return respond();
  };
  let fetchSpy: jest.SpyInstance | undefined;
  // Main's real token store writes here: never an inherited profile, whose
  // legacy file the store would migrate and delete.
  const STORE_ENV = ['CANOPY_DATA_DIR', 'CANOPY_SECURE_DATA_DIR'] as const;
  const inheritedEnv = new Map<string, string | undefined>();
  let storeRoot: string | undefined;

  beforeAll(async () => {
    storeRoot = await mkdtemp(join(tmpdir(), 'cf10239-'));
    for (const name of STORE_ENV) inheritedEnv.set(name, process.env[name]);
    process.env.CANOPY_DATA_DIR = join(storeRoot, 'data');
    process.env.CANOPY_SECURE_DATA_DIR = join(storeRoot, 'secure');
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../mcp/pinned-http-fetch', () => ({
        ...jest.requireActual<object>('../mcp/pinned-http-fetch'),
        fetchPinnedHttpResponse: pinned,
      }));
      jest.doMock('@canopy/desktop-instrumentation/node', () => ({
        ...jest.requireActual<object>('@canopy/desktop-instrumentation/node'),
        reportMainAppError: jest.fn(),
      }));
      // Main's keyed sign-in opens the page itself; nothing opens here.
      jest.doMock('../lib/open-external', () => ({
        ...jest.requireActual<object>('../lib/open-external'),
        openExternalGuarded: jest.fn(() => Promise.resolve()),
      }));
      store = await import('../mcp/oauth-token-store');
      client = await import('../mcp/oauth-client');
      daemon = await import('@canopy/core-runtime/node/mcp-oauth');
      tokenPaths = await import('../lib/paths');
    });
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(plainFetch);
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    for (const name of MOCKED) jest.dontMock(name);
    for (const [name, value] of inheritedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    captured = [];
    pinned.mockClear();
  });

  /**
   * `afterAccept` runs once a put was admitted and stored; the port answers
   * when it settles. `conflictThenStall` arms one admitted put that answers
   * `revision_conflict` without writing, then holds the next read until
   * `stall` settles; `stalled` runs when that read starts.
   */
  function memoryDocument(afterAccept?: () => void | Promise<void>): {
    port: Cf10239Daemon.McpOAuthTokenDocumentPort;
    writes: () => number;
    conflictThenStall: (stall: Promise<void>, stalled: () => void) => void;
  } {
    let state: Cf10239Daemon.McpOAuthTokenDocumentRead = {
      document: null,
      revision: null,
    };
    let writes = 0;
    let conflict: { stall: Promise<void>; stalled: () => void } | undefined;
    let stallNextRead: typeof conflict;
    return {
      port: {
        read: () => {
          const held = stallNextRead;
          stallNextRead = undefined;
          if (!held) return Promise.resolve(structuredClone(state));
          held.stalled();
          return held.stall.then(() => structuredClone(state));
        },
        write: async (document, expectedRevision, admit) => {
          if (expectedRevision !== state.revision)
            return { kind: 'revision_conflict' as const };
          if (admit && !admit()) return { kind: 'refused' as const };
          if (admit && conflict) {
            stallNextRead = conflict;
            conflict = undefined;
            return { kind: 'revision_conflict' as const };
          }
          writes += 1;
          const revision = `v${String(writes)}`;
          state = { document: structuredClone(document), revision };
          await afterAccept?.();
          return { kind: 'committed' as const, revision };
        },
      },
      writes: () => writes,
      conflictThenStall: (stall, stalled): void => {
        conflict = { stall, stalled };
      },
    };
  }

  function daemonSide(): {
    authority: Cf10239Daemon.McpOAuthTokenAuthority;
    tokens: Cf10239Daemon.McpOAuthTokenClient;
    writes: () => number;
  } {
    const document = memoryDocument();
    const authority = new daemon.McpOAuthTokenAuthority({
      document: document.port,
    });
    const tokens = new daemon.McpOAuthTokenClient({
      authority,
      transport: daemonTransport,
    });
    return { authority, tokens, writes: document.writes };
  }

  const daemonTransport: Cf10239Daemon.McpOAuthTokenTransport = {
    post: (url, init): Promise<Response> => plainFetch(url, init),
    postPinned: (url, addresses, headers, body): Promise<Response> =>
      pinned(url, addresses, headers, body),
    // Main's resolver for an IP literal, without DNS.
    resolvePublicAddresses: (
      url,
    ): Promise<Cf10239Daemon.McpOAuthPinnedAddress[]> =>
      Promise.resolve([{ address: url.hostname, family: 4 }]),
  };

  function definitionFor(
    serverId: string,
    overrides: Partial<McpDefinition> = {},
  ): McpDefinition {
    return {
      id: serverId,
      name: 'Example',
      description: '',
      type: 'http',
      url: UPSTREAM,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function configFor(configId: string): McpConfig {
    return {
      id: configId,
      name: 'Default',
      description: '',
      enabled: true,
      envVars: {},
      extraArgs: [],
      extraHeaders: {},
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
  }

  function recordFor(
    serverId: string,
    configId: string,
    overrides: Partial<TokenRecord> = {},
  ): TokenRecord {
    return {
      serverId,
      configId,
      accessToken: 'access-1',
      upstreamUrl: UPSTREAM,
      tokenType: 'Bearer',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
    };
  }

  /** A stored record without the fields each side mints on its own. */
  function comparable(
    record: StoredRecord | null,
  ): Record<string, unknown> | null {
    if (!record) return null;
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (
        value === undefined ||
        ['revision', 'grantIdentity', 'updatedAt'].includes(key)
      )
        continue;
      kept[key] = value;
    }
    return kept;
  }

  async function outcome(
    run: () => Promise<string | null>,
  ): Promise<{ value?: string | null; error?: string }> {
    try {
      return { value: await run() };
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? `${error.constructor.name}: ${error.message}`
            : String(error),
      };
    }
  }

  it('reports both status views as main does, for every stored state, without writing', async () => {
    const past = new Date(Date.now() - DAY).toISOString();
    const future = new Date(Date.now() + DAY).toISOString();
    const records: Array<Partial<TokenRecord> | null> = [
      null,
      { expiresAt: future },
      {},
      { expiresAt: past, refreshToken: 'r', clientId: 'c', tokenUrl: 't' },
      { expiresAt: past, refreshToken: 'r' },
      { expiresAt: past, refreshToken: '' },
      { expiresAt: past },
      { expiresAt: past, refreshToken: 'r', clientId: '  ', tokenUrl: 't' },
      { expiresAt: 'soon', refreshToken: 'r' },
      { lastError: 'OAuth token endpoint returned HTTP 400.' },
      { lastError: '', expiresAt: past, refreshToken: 'r' },
      { upstreamUrl: 'https://other.example.test/mcp' },
      { upstreamUrl: undefined, expiresAt: future },
    ];
    const definitions: Array<Partial<McpDefinition>> = [
      {},
      {
        url: `${UPSTREAM}#fragment`,
        oauth: { clientId: 'client', tokenUrl: 'https://auth.example.test/t' },
      },
      { oauth: { clientId: '  ', tokenUrl: 'https://auth.example.test/t' } },
      { url: undefined },
      { url: 'not a url' },
    ];
    const { authority, writes } = daemonSide();
    let compared = 0;
    for (const [index, overrides] of records.entries()) {
      for (const definitionOverrides of definitions) {
        const serverId = `cf10239-status-${String(index)}`;
        const definition = definitionFor(serverId, definitionOverrides);
        const config = configFor('config');
        await store.clearMcpOAuthToken(serverId, config.id);
        await authority.clear(serverId, config.id);
        if (overrides) {
          await store.saveMcpOAuthToken(
            recordFor(serverId, config.id, overrides),
          );
          await authority.save(recordFor(serverId, config.id, overrides));
        }
        const binding = daemon.mcpOAuthStatusBindingForDefinition(definition);
        const writesBefore = writes();
        const [facts] = await authority.statusFor([
          { serverId, configId: config.id, binding },
        ]);
        expect(writes()).toBe(writesBefore);
        if (!facts) throw new Error('No status facts.');
        const preflight = await store.getMcpOAuthAuthStatus(
          serverId,
          config.id,
        );
        // Last: main clears a token stored for another upstream here.
        const settings = await store.getMcpOAuthAuthStatusForDefinition(
          definition,
          config,
        );
        expect({
          preflight: daemon.mcpOAuthAuthStatusForPreflight(facts),
          settings: daemon.mcpOAuthAuthStatusForDefinition(facts),
        }).toEqual({ preflight, settings });
        expect(
          daemon.isMcpOAuthStatusValid(settings) &&
            daemon.mcpOAuthStatusNeedsSignIn(settings),
        ).toBe(false);
        compared += 1;
      }
    }
    expect(compared).toBe(records.length * definitions.length);
  });

  type RefreshCase = {
    name: string;
    record: Partial<TokenRecord>;
    definition?: Partial<McpDefinition>;
    response: () => Promise<Response>;
  };
  const json = (status: number, body: unknown) => (): Promise<Response> =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  const expired = (): Partial<TokenRecord> => ({
    expiresAt: new Date(Date.now() - DAY).toISOString(),
    refreshToken: 'refresh-1',
    clientId: 'client-1',
    tokenUrl: 'http://127.0.0.1:9/token',
    tokenUrlRequiresPublicAddress: false,
    resource: UPSTREAM,
    scope: 'a b',
  });
  const refreshCases: RefreshCase[] = [
    {
      name: 'rotation on success',
      record: expired(),
      response: json(200, {
        access_token: 'access-2',
        refresh_token: 'refresh-2',
        token_type: 'bearer',
        scope: 'b a',
        expires_in: 3600,
      }),
    },
    {
      name: 'Basic client authentication keeps the refresh token',
      record: { ...expired(), tokenEndpointAuthMethod: 'client_secret_basic' },
      definition: { oauth: { clientSecret: 'shh' } },
      response: json(200, { access_token: 'access-2' }),
    },
    {
      name: 'a legacy record without a resource or auth method',
      record: { ...expired(), resource: undefined },
      definition: { oauth: { clientSecret: 'shh' } },
      response: json(200, { access_token: 'access-2', expires_in: 30 }),
    },
    {
      name: 'a discovered public token endpoint goes pinned',
      record: {
        ...expired(),
        tokenUrl: 'https://93.184.216.34/token',
        tokenUrlRequiresPublicAddress: true,
      },
      response: json(200, { access_token: 'access-2' }),
    },
    {
      name: 'terminal invalid_grant',
      record: expired(),
      response: json(400, { error: 'invalid_grant' }),
    },
    {
      name: 'terminal invalid_client on a 429',
      record: expired(),
      response: json(429, { error: 'invalid_client' }),
    },
    {
      name: 'transient invalid_request',
      record: expired(),
      response: json(400, { error: 'invalid_request' }),
    },
    {
      name: 'transient 503',
      record: expired(),
      response: json(503, { error: 'invalid_grant' }),
    },
    {
      name: 'transient non-JSON 400',
      record: expired(),
      response: () => Promise.resolve(new Response('nope', { status: 400 })),
    },
    {
      name: 'transient network error',
      record: expired(),
      response: () => Promise.reject(new TypeError('fetch failed')),
    },
    {
      name: 'transient success without an access token',
      record: expired(),
      response: json(200, { token_type: 'Bearer' }),
    },
    {
      name: 'a fresh token needs no request',
      record: { expiresAt: new Date(Date.now() + DAY).toISOString() },
      response: json(500, {}),
    },
    {
      name: 'a token for another upstream is cleared',
      record: { ...expired(), upstreamUrl: 'https://other.example.test/mcp' },
      response: json(500, {}),
    },
  ];

  it.each(refreshCases)(
    'refreshes as main does: $name',
    async ({ name, record, definition: definitionOverrides, response }) => {
      const serverId = `cf10239-refresh-${name.replace(/\W+/g, '-')}`;
      const definition = definitionFor(serverId, definitionOverrides);
      const config = configFor('config');
      const stored = recordFor(serverId, config.id, record);
      const { authority, tokens } = daemonSide();
      respond = response;
      const run = async (
        resolve: () => Promise<string | null>,
        read: () => Promise<StoredRecord | null>,
      ): Promise<unknown> => {
        captured = [];
        const first = await outcome(resolve);
        const requests = captured;
        captured = [];
        // A transient failure holds off the same revision: no second request.
        const second = await outcome(resolve);
        return {
          first,
          second,
          requests,
          retried: captured.length,
          stored: comparable(await read()),
        };
      };
      await store.saveMcpOAuthToken(stored);
      await authority.save(stored);
      // Each refresh dates expiry from Date.now(): one instant for both, so
      // the expiry compares exactly.
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const main = await run(
          () => client.getValidMcpAccessToken(definition, config),
          () => store.getMcpOAuthToken(serverId, config.id),
        );
        const portable = await run(
          () => tokens.getValidAccessToken(definition, config),
          () => authority.read(serverId, config.id),
        );
        expect(portable).toEqual(main);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("leaves the same record as each of main's writers", async () => {
    const serverId = 'cf10239-writers';
    const config = configFor('config');
    const { authority } = daemonSide();
    const both = async (
      onMain: () => Promise<unknown>,
      onDaemon: () => Promise<unknown>,
    ): Promise<void> => {
      await onMain();
      await onDaemon();
      expect(comparable(await authority.read(serverId, config.id))).toEqual(
        comparable(await store.getMcpOAuthToken(serverId, config.id)),
      );
    };
    // A non-keyed callback error over no record creates an errored one.
    await both(
      () =>
        store.recordMcpOAuthTokenError(serverId, config.id, 'denied', {
          upstreamUrl: UPSTREAM,
        }),
      () =>
        authority.recordError(serverId, config.id, 'denied', {
          upstreamUrl: UPSTREAM,
        }),
    );
    const signedIn = recordFor(serverId, config.id, {
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    await both(
      () => store.saveMcpOAuthToken(signedIn),
      () => authority.save(signedIn),
    );
    // An error bound to another access token changes nothing.
    await both(
      () =>
        store.recordMcpOAuthTokenError(serverId, config.id, 'x', {
          accessToken: 'other',
        }),
      () =>
        authority.recordError(serverId, config.id, 'x', {
          accessToken: 'other',
        }),
    );
    // A rejection for another upstream, or another token, changes nothing.
    await both(
      () =>
        store.invalidateMcpOAuthAccessToken(
          serverId,
          config.id,
          'access-1',
          'https://other.example.test/mcp',
        ),
      () =>
        authority.invalidateAccessToken(
          serverId,
          config.id,
          'access-1',
          'https://other.example.test/mcp',
        ),
    );
    await both(
      () =>
        store.invalidateMcpOAuthAccessToken(
          serverId,
          config.id,
          'access-0',
          UPSTREAM,
        ),
      () =>
        authority.rejectAccessToken({
          serverId,
          configId: config.id,
          upstreamUrl: UPSTREAM,
          accessTokenSha256: daemon.mcpOAuthAccessTokenSha256('access-0'),
        }),
    );
    // The stateless rejection by digest invalidates as main's does by value.
    await both(
      () =>
        store.invalidateMcpOAuthAccessToken(
          serverId,
          config.id,
          'access-1',
          `${UPSTREAM}#fragment`,
        ),
      () =>
        authority.rejectAccessToken({
          serverId,
          configId: config.id,
          upstreamUrl: `${UPSTREAM}#fragment`,
          accessTokenSha256: daemon.mcpOAuthAccessTokenSha256('access-1'),
        }),
    );
    expect((await authority.read(serverId, config.id))?.expiresAt).toBe(
      new Date(0).toISOString(),
    );
    // A terminal refresh failure bound to the stored token records lastError.
    await both(
      () =>
        store.recordMcpOAuthTokenError(serverId, config.id, 'revoked', {
          accessToken: 'access-1',
          upstreamUrl: UPSTREAM,
        }),
      () =>
        authority.recordError(serverId, config.id, 'revoked', {
          accessToken: 'access-1',
          upstreamUrl: UPSTREAM,
        }),
    );
    // A clear fenced to another revision does nothing; a plain clear removes.
    expect(
      await store.clearMcpOAuthToken(serverId, config.id, undefined, 'stale'),
    ).toBe(false);
    expect(
      await authority.clear(serverId, config.id, { expectedRevision: 'stale' }),
    ).toBe(false);
    await both(
      () => store.clearMcpOAuthToken(serverId, config.id),
      () => authority.clear(serverId, config.id),
    );
    expect(await authority.read(serverId, config.id)).toBeNull();
    // A repeated clear still reports cleared, as main's does.
    expect(await store.clearMcpOAuthToken(serverId, config.id)).toBe(true);
    expect(await authority.clear(serverId, config.id)).toBe(true);
    expect(await authority.read(serverId, config.id)).toBeNull();

    // A plugin's legacy aliases: the newest matching one moves under the
    // declared id and every matching alias goes, in one write.
    const declared = definitionFor('cf10239-plugin', {
      oauth: { clientId: 'client-1' },
    });
    const aliases = ['cf10239-alias-a', 'cf10239-alias-b'];
    for (const [index, alias] of aliases.entries()) {
      const legacy = recordFor(alias, config.id, {
        clientId: 'client-1',
        accessToken: `alias-${String(index)}`,
        updatedAt: `2026-12-0${String(index + 1)}T00:00:00.000Z`,
      });
      await store.saveMcpOAuthToken(legacy);
      await authority.save(legacy);
    }
    const sources = aliases.map((alias) => ({
      serverId: alias,
      configId: config.id,
      allowDiscoveredClient: false,
    }));
    await store.migratePluginMcpOAuthToken(declared, config, sources);
    await authority.adoptPluginAlias(declared, config, sources);
    for (const id of [declared.id, ...aliases])
      expect(comparable(await authority.read(id, config.id))).toEqual(
        comparable(await store.getMcpOAuthToken(id, config.id)),
      );
    expect((await authority.read(declared.id, config.id))?.accessToken).toBe(
      'alias-1',
    );
  });

  // Slice 1b: the sign-in flow. A configured client whose discovery finds
  // nothing (every fetch but the exchange answers 404), so main runs offline.
  const PROXY_PORT = 4321;
  const TOKEN_URL = 'https://auth.example.test/token';
  type MainAttempt = NonNullable<
    Cf10239TokenClient.StartMcpOAuthFlowInput['attempt']
  >;
  type DaemonFlows = Cf10239Daemon.McpOAuthSignInFlows;

  function signInDefinition(serverId: string): McpDefinition {
    return definitionFor(serverId, {
      oauth: {
        clientId: 'client-1',
        authorizationUrl: 'https://auth.example.test/authorize',
        tokenUrl: TOKEN_URL,
        scopes: ['read', 'write'],
      },
    });
  }

  /** Answers the exchange (after `onExchange`) and 404s every discovery fetch. */
  function answerSignIn(onExchange?: () => void): void {
    respond = (): Promise<Response> => {
      if (captured[captured.length - 1]?.url !== TOKEN_URL)
        return Promise.resolve(new Response('', { status: 404 }));
      onExchange?.();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: 'signed-in',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            scope: 'read write',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };
  }

  function daemonSignIn(
    options: {
      afterAccept?: () => void | Promise<void>;
      now?: () => number;
      verify?: () => Promise<Cf10239Daemon.McpOAuthDeviceVerification>;
      needsNoSignIn?: () => Promise<boolean>;
    } = {},
  ): {
    authority: Cf10239Daemon.McpOAuthTokenAuthority;
    flows: DaemonFlows;
    document: ReturnType<typeof memoryDocument>;
  } {
    const document = memoryDocument(options.afterAccept);
    const authority = new daemon.McpOAuthTokenAuthority({
      document: document.port,
    });
    const verify = options.verify;
    const needsNoSignIn = options.needsNoSignIn;
    const flows = new daemon.McpOAuthSignInFlows({
      authority,
      tokens: new daemon.McpOAuthTokenClient({
        authority,
        transport: daemonTransport,
      }),
      transport: daemonTransport,
      // What main's resolveMcpOAuthConfig settles for this client when
      // discovery finds nothing.
      resolveConfig: (
        definition,
      ): Promise<Cf10239Daemon.McpOAuthSignInConfig> => {
        const oauth = definition.oauth ?? {};
        return Promise.resolve({
          clientId: oauth.clientId ?? '',
          tokenEndpointAuthMethod: 'none' as const,
          authorizationUrl: oauth.authorizationUrl ?? '',
          authorizationUrlRequiresPublicAddress: false,
          tokenUrl: oauth.tokenUrl ?? '',
          tokenUrlRequiresPublicAddress: false,
          scopes: oauth.scopes ?? [],
          resource: UPSTREAM,
        });
      },
      ...(verify
        ? {
            verifyDeviceTools:
              (): Promise<Cf10239Daemon.McpOAuthDeviceVerification> => verify(),
          }
        : {}),
      ...(needsNoSignIn
        ? { connectNeedsNoSignIn: (): Promise<boolean> => needsNoSignIn() }
        : {}),
      pageCarriesCredentials: (): boolean => false,
      remoteCopy: {
        signInFailed: 'failed',
        forcedSignInRefused: 'refused',
        pageCarriesCredentials: 'refused',
      },
      ...(options.now ? { now: options.now } : {}),
    });
    return { authority, flows, document };
  }

  /**
   * A keyed receipt for main. `dieAfter(n)` makes `isLive` answer true n
   * more times, then false: the token store asks once after its read, once
   * before its write and once after it. `checksSinceArmed` counts the asks.
   */
  function mainAttempt(): {
    attempt: MainAttempt;
    kill: () => void;
    dieAfter: (checks: number) => void;
    checksSinceArmed: () => number;
  } {
    let live = true;
    let remaining: number | undefined;
    let checks = 0;
    return {
      attempt: {
        assertStarting: (): void => {
          if (!live) throw new Error('Sign-in was cancelled or expired.');
        },
        isLive: (): boolean => {
          const answer = live;
          if (remaining !== undefined) checks += 1;
          if (remaining !== undefined && (remaining -= 1) === 0) live = false;
          return answer;
        },
        presenting: (): void => undefined,
        settle: (): void => undefined,
      },
      kill: (): void => {
        live = false;
      },
      dieAfter: (count: number): void => {
        remaining = count;
      },
      checksSinceArmed: (): number => checks,
    };
  }

  function callbackUrl(flowId: string, query: Record<string, string>): URL {
    const url = new URL(
      `http://127.0.0.1:${String(PROXY_PORT)}/oauth/callback`,
    );
    url.searchParams.set('state', flowId);
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    return url;
  }

  async function startBoth(
    serverId: string,
    keyed?: MainAttempt,
    flows: DaemonFlows = daemonSignIn().flows,
  ): Promise<{ mainFlowId: string; daemonFlowId: string; urls: string[] }> {
    const definition = signInDefinition(serverId);
    const config = configFor('config');
    const onMain = await client.startMcpOAuthFlow({
      state: (await import('node:crypto'))
        .randomBytes(16)
        .toString('base64url'),
      definition,
      config,
      proxyPort: PROXY_PORT,
      ...(keyed ? { attempt: keyed } : { browser: 'embedded' as const }),
    });
    // Main's non-keyed starts have no start deadline.
    const onDaemon = await flows.start({
      definition,
      config,
      proxyPort: PROXY_PORT,
      ...(keyed ? { keyed: {}, startDeadlineMs: Date.now() + 60_000 } : {}),
    });
    if (
      onMain.status !== 'started' ||
      !onMain.flowId ||
      !onMain.authorizationUrl ||
      onDaemon.status !== 'started'
    )
      throw new Error('Both sides should start a sign-in.');
    return {
      mainFlowId: onMain.flowId,
      daemonFlowId: onDaemon.flowId,
      urls: [onMain.authorizationUrl, onDaemon.authorizationUrl],
    };
  }

  /** A page or exchange without the values each side mints on its own. */
  function withoutMinted(query: string): Record<string, string> {
    const kept = Object.fromEntries(new URLSearchParams(query));
    delete kept.state;
    delete kept.code_challenge;
    delete kept.code_verifier;
    return kept;
  }

  it.each([
    ['local', false],
    ['keyed', true],
  ])(
    'a %s sign-in builds the same page, sends the same exchange and stores the same record',
    async (_kind, keyed) => {
      const serverId = `cf10239-g1-${keyed ? 'keyed' : 'local'}`;
      const config = configFor('config');
      const { authority, flows } = daemonSignIn();
      answerSignIn();
      const started = await startBoth(
        serverId,
        keyed ? mainAttempt().attempt : undefined,
        flows,
      );
      const [mainPage, daemonPage] = started.urls.map((url) => new URL(url));
      expect(daemonPage?.origin + (daemonPage?.pathname ?? '')).toBe(
        (mainPage?.origin ?? '') + (mainPage?.pathname ?? ''),
      );
      expect(withoutMinted(daemonPage?.search ?? '')).toEqual(
        withoutMinted(mainPage?.search ?? ''),
      );
      expect(daemonPage?.searchParams.get('state')).toBe(started.daemonFlowId);

      captured = [];
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(started.mainFlowId, { code: 'the-code' }),
      );
      const onDaemon = await flows.complete(started.daemonFlowId, {
        code: 'the-code',
      });
      expect(onMain).toEqual({
        success: true,
        message: 'OAuth login completed.',
      });
      expect({ success: onDaemon.success, message: onDaemon.message }).toEqual(
        onMain,
      );
      const exchanges = captured.filter((request) => request.url === TOKEN_URL);
      expect(exchanges).toHaveLength(2);
      const [mainExchange, daemonExchange] = exchanges.map((request) => ({
        ...request,
        body: withoutMinted(request.body),
      }));
      expect(daemonExchange).toEqual(mainExchange);
      expect(comparable(await authority.read(serverId, config.id))).toEqual(
        comparable(await store.getMcpOAuthToken(serverId, config.id)),
      );
      expect((await authority.read(serverId, config.id))?.accessToken).toBe(
        'signed-in',
      );
    },
  );

  it('ends a sign-in as main does: cancel, a newer start, a callback error, an attempt that dies', async () => {
    const config = configFor('config');
    const expectSameRecord = async (
      serverId: string,
      authority: Cf10239Daemon.McpOAuthTokenAuthority,
    ): Promise<void> => {
      expect(comparable(await authority.read(serverId, config.id))).toEqual(
        comparable(await store.getMcpOAuthToken(serverId, config.id)),
      );
    };
    const same = (
      onMain: { success: boolean; message: string },
      onDaemon: Cf10239Daemon.McpOAuthSignInCompletion,
    ): void => {
      expect({ success: onDaemon.success, message: onDaemon.message }).toEqual(
        onMain,
      );
    };
    answerSignIn();

    // A cancel before the callback: the callback is refused, nothing stored.
    {
      const serverId = 'cf10239-g2-cancel';
      const { authority, flows } = daemonSignIn();
      const started = await startBoth(serverId, undefined, flows);
      await client.cancelMcpOAuthFlow(started.mainFlowId);
      expect(await flows.cancel(started.daemonFlowId)).toEqual({
        status: 'cancelled',
      });
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(started.mainFlowId, { code: 'c' }),
      );
      expect(onMain).toEqual({
        success: false,
        message: 'OAuth login state expired or invalid.',
      });
      same(onMain, await flows.complete(started.daemonFlowId, { code: 'c' }));
      await expectSameRecord(serverId, authority);
      expect(await authority.read(serverId, config.id)).toBeNull();
    }

    // A newer start supersedes: the older callback is refused, the newer completes.
    {
      const serverId = 'cf10239-g2-newer';
      const { authority, flows } = daemonSignIn();
      const older = await startBoth(serverId, undefined, flows);
      const newer = await startBoth(serverId, undefined, flows);
      same(
        await client.handleMcpOAuthCallback(
          callbackUrl(older.mainFlowId, { code: 'c' }),
        ),
        await flows.complete(older.daemonFlowId, { code: 'c' }),
      );
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(newer.mainFlowId, { code: 'c' }),
      );
      expect(onMain.success).toBe(true);
      same(onMain, await flows.complete(newer.daemonFlowId, { code: 'c' }));
      await expectSameRecord(serverId, authority);
    }

    // A keyed start that goes on to sign in replaces a local flow where
    // main's latestAttempts.set does. One whose probe finds the server ready
    // (main's IPC probe, so daemon only) leaves the local flow alone.
    {
      const serverId = 'cf10239-g2-keyed-over-local';
      const { authority, flows } = daemonSignIn();
      const local = await startBoth(serverId, undefined, flows);
      const keyed = await startBoth(serverId, mainAttempt().attempt, flows);
      same(
        await client.handleMcpOAuthCallback(
          callbackUrl(local.mainFlowId, { code: 'c' }),
        ),
        await flows.complete(local.daemonFlowId, { code: 'c' }),
      );
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(keyed.mainFlowId, { code: 'c' }),
      );
      expect(onMain.success).toBe(true);
      same(onMain, await flows.complete(keyed.daemonFlowId, { code: 'c' }));
      await expectSameRecord(serverId, authority);

      const ready = daemonSignIn({
        verify: () =>
          Promise.resolve({ status: 'ready', usedAuthorization: false }),
      });
      const definition = signInDefinition(serverId);
      const started = await ready.flows.start({
        definition,
        config,
        proxyPort: PROXY_PORT,
      });
      expect(
        await ready.flows.start({
          definition,
          config,
          proxyPort: PROXY_PORT,
          keyed: {},
          startDeadlineMs: Date.now() + 60_000,
        }),
      ).toEqual({ status: 'completed', completion: 'no_auth_required' });
      if (started.status !== 'started') throw new Error('Should start.');
      expect(
        await ready.flows.complete(started.flowId, { code: 'c' }),
      ).toMatchObject({ success: true });
    }

    // A local callback error records lastError on both sides.
    {
      const serverId = 'cf10239-g2-error';
      const { authority, flows } = daemonSignIn();
      const started = await startBoth(serverId, undefined, flows);
      const denied = { error: 'access_denied', error_description: 'no' };
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(started.mainFlowId, denied),
      );
      expect(onMain).toEqual({ success: false, message: 'access_denied: no' });
      const onDaemon = await flows.complete(started.daemonFlowId, {
        error: denied.error,
        errorDescription: denied.error_description,
      });
      same(onMain, onDaemon);
      expect(onDaemon.status).toBe('cancelled');
      await expectSameRecord(serverId, authority);
      expect((await authority.read(serverId, config.id))?.lastError).toBe(
        'access_denied: no',
      );
    }

    // A keyed attempt that dies during the exchange (cancelled, or past the
    // callback TTL on the daemon) saves nothing.
    for (const death of ['cancel', 'expiry'] as const) {
      const serverId = `cf10239-g2-dies-${death}`;
      let offset = 0;
      const { authority, flows } = daemonSignIn({
        now: () => Date.now() + offset,
      });
      const receipt = mainAttempt();
      const started = await startBoth(serverId, receipt.attempt, flows);
      answerSignIn(receipt.kill);
      const onMain = await client.handleMcpOAuthCallback(
        callbackUrl(started.mainFlowId, { code: 'c' }),
      );
      expect(onMain).toEqual({
        success: false,
        message: 'Login was canceled.',
      });
      let cancelled: Promise<unknown> | undefined;
      answerSignIn(() => {
        if (death === 'cancel') cancelled = flows.cancel(started.daemonFlowId);
        else offset += daemon.MCP_OAUTH_CALLBACK_TTL_MS;
      });
      const onDaemon = await flows.complete(started.daemonFlowId, {
        code: 'c',
      });
      same(onMain, onDaemon);
      // Main's message; the daemon's status is the attempt's end, not a failure.
      expect(onDaemon.status).toBe('cancelled');
      if (death === 'cancel')
        expect(await cancelled).toEqual({ status: 'cancelled' });
      await expectSameRecord(serverId, authority);
      expect(await authority.read(serverId, config.id)).toBeNull();
    }

    // The one divergence: an attempt that dies after the vault accepted the
    // sign-in. Main rolls the write back and reports a cancel; the daemon's
    // commit is the accepted put, so it reports completed and a late cancel
    // agrees (r2 §1).
    {
      const serverId = 'cf10239-g2-late';
      let cancelled: Promise<unknown> | undefined;
      let flowId = '';
      const { authority, flows } = daemonSignIn({
        afterAccept: () => {
          if (flowId) cancelled = flows.cancel(flowId);
        },
      });
      const receipt = mainAttempt();
      const started = await startBoth(serverId, receipt.attempt, flows);
      answerSignIn(() => receipt.dieAfter(2));
      expect(
        await client.handleMcpOAuthCallback(
          callbackUrl(started.mainFlowId, { code: 'c' }),
        ),
      ).toEqual({ success: false, message: 'Login was canceled.' });
      // Main wrote, then saw the dead attempt after the write and rolled back.
      expect(receipt.checksSinceArmed()).toBe(3);
      expect(await store.getMcpOAuthToken(serverId, config.id)).toBeNull();
      answerSignIn();
      flowId = started.daemonFlowId;
      expect(
        await flows.complete(started.daemonFlowId, { code: 'c' }),
      ).toMatchObject({ success: true, status: 'completed' });
      expect(await cancelled).toEqual({ status: 'completed' });
      expect((await authority.read(serverId, config.id))?.accessToken).toBe(
        'signed-in',
      );
    }
  });

  it('refuses a stale start in the daemon: probes and the forced clear are gated on the live attempt', async () => {
    // Main's keyed probe lives in IPC, which re-checks the receipt right
    // after it (ipc/mcp-servers.ts `attempt.assertStarting()`); the daemon
    // gates every result and write on the attempt instead.
    const config = configFor('config');
    const serverId = 'cf10239-g3';
    const definition = signInDefinition(serverId);
    let offset = 0;
    const now = (): number => Date.now() + offset;
    const refusal = async (start: Promise<unknown>): Promise<string> => {
      try {
        return `resolved: ${JSON.stringify(await start)}`;
      } catch (error) {
        return error instanceof daemon.McpOAuthSignInRefusedError
          ? error.reason
          : String(error);
      }
    };
    const start = (
      flows: DaemonFlows,
      input: Partial<Cf10239Daemon.McpOAuthSignInStart> = {},
    ): Promise<Cf10239Daemon.McpOAuthSignInStartResult> =>
      flows.start({
        definition,
        config,
        proxyPort: PROXY_PORT,
        startDeadlineMs: now() + 60_000,
        ...input,
      });
    answerSignIn();

    // The probe says ready only after the start deadline passed.
    {
      const { flows } = daemonSignIn({
        now,
        verify: () => {
          offset += 61_000;
          return Promise.resolve({ status: 'ready', usedAuthorization: true });
        },
      });
      expect(await refusal(start(flows, { keyed: {} }))).toBe('expired');
      offset = 0;
    }
    // A newer keyed start arrives while the older one's probe runs.
    {
      let newer: Promise<unknown> | undefined;
      let probed = false;
      const daemonSide = daemonSignIn({
        verify: () => {
          if (!probed) {
            probed = true;
            newer = start(daemonSide.flows, { keyed: {} });
          }
          return Promise.resolve({ status: 'ready', usedAuthorization: false });
        },
      });
      expect(await refusal(start(daemonSide.flows, { keyed: {} }))).toBe(
        'cancelled',
      );
      expect(await newer).toEqual({
        status: 'completed',
        completion: 'no_auth_required',
      });
    }
    // The configuration changes while the probe runs: main's receipt
    // rechecks it once the start returns (mcp/oauth-attempts.ts refreshReceipt).
    {
      let current = true;
      const { flows } = daemonSignIn({
        verify: () => {
          current = false;
          return Promise.resolve({ status: 'ready', usedAuthorization: true });
        },
      });
      expect(
        await refusal(
          start(flows, {
            keyed: {
              configuration: {
                isCurrent: () => Promise.resolve(current),
                withServerLock: (run) => run(),
              },
            },
          }),
        ),
      ).toBe('configuration_changed');
    }
    // The no-sign-in probe answers after the deadline.
    {
      const { flows } = daemonSignIn({
        now,
        needsNoSignIn: () => {
          offset += 61_000;
          return Promise.resolve(true);
        },
      });
      expect(await refusal(start(flows))).toBe('expired');
      offset = 0;
    }
    // A forced start whose attempt expired before its clear was accepted
    // leaves the sign-in in place.
    {
      const { authority, flows } = daemonSignIn({ now });
      const signedIn = recordFor(serverId, config.id, {
        expiresAt: new Date(Date.now() + DAY).toISOString(),
      });
      await authority.save(signedIn);
      const clear = authority.clear.bind(authority);
      jest.spyOn(authority, 'clear').mockImplementationOnce((...args) => {
        offset += 61_000;
        return clear(...args);
      });
      expect(await refusal(start(flows, { force: true, remote: false }))).toBe(
        'expired',
      );
      expect((await authority.read(serverId, config.id))?.accessToken).toBe(
        'access-1',
      );
      offset = 0;
    }
    // g3-F1: an admitted save answered with a conflict is no longer in
    // flight, so a waiting cancel and the callback both settle before the
    // stalled retry read is released, and the retry is refused.
    {
      const { authority, flows, document } = daemonSignIn();
      const started = await start(flows);
      if (started.status !== 'started') throw new Error('not started');
      let release = (): void => undefined;
      const stall = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stalled = (): void => undefined;
      const retrying = new Promise<void>((resolve) => {
        stalled = resolve;
      });
      document.conflictThenStall(stall, stalled);
      const completing = flows.complete(started.flowId, { code: 'c' });
      await retrying;
      expect(await flows.cancel(started.flowId)).toEqual({
        status: 'cancelled',
      });
      expect(await completing).toMatchObject({ status: 'cancelled' });
      release();
      expect(await authority.read(serverId, config.id)).toBeNull();
    }
    // g3-F2: a forced start whose clear was admitted waits for the clear's
    // answer before it reports the expiry.
    {
      let release = (): void => undefined;
      const reply = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = false;
      let replied = false;
      let deadline = 0;
      const { authority, flows } = daemonSignIn({
        afterAccept: async () => {
          if (!holding) return;
          holding = false;
          // Answer only once the attempt's deadline timer has fired.
          setTimeout(release, Math.max(0, deadline - Date.now()) + 100);
          await reply;
          replied = true;
        },
      });
      await authority.save(
        recordFor(serverId, config.id, {
          expiresAt: new Date(Date.now() + DAY).toISOString(),
        }),
      );
      holding = true;
      deadline = Date.now() + 250;
      const starting = refusal(
        start(flows, { force: true, startDeadlineMs: deadline }),
      );
      expect(await starting).toBe('expired');
      expect(replied).toBe(true);
    }
    // g3-F3: the configuration changes during the final grant read; the
    // configuration is read last, so the start is refused.
    {
      let current = true;
      const { authority, flows } = daemonSignIn({
        verify: () => Promise.resolve({ status: 'needs_sign_in' }),
      });
      const credentialIdentity = authority.credentialIdentity.bind(authority);
      let reads = 0;
      jest
        .spyOn(authority, 'credentialIdentity')
        .mockImplementation(async (...args) => {
          const identity = await credentialIdentity(...args);
          // The second is the final binding check, after the lookup.
          reads += 1;
          if (reads === 2) current = false;
          return identity;
        });
      expect(
        await refusal(
          start(flows, {
            keyed: {
              configuration: {
                isCurrent: () => Promise.resolve(current),
                withServerLock: (run) => run(),
              },
            },
          }),
        ),
      ).toBe('configuration_changed');
      expect(reads).toBe(2);
    }
  });

  it("fences the daemon's seed to the token file main reads, in main's order (CAN-10812 S2-1)", async () => {
    const current = tokenPaths.getMcpOAuthTokenStorePath();
    const dataRootFile = tokenPaths.getLegacyMcpOAuthTokenStorePath();
    // No build has an internal shared folder today.
    expect(tokenPaths.getInternalLegacySharedMcpOAuthTokenStorePath()).toBe(
      null,
    );
    const legacyPaths = daemon.mcpOAuthTokenLegacyPaths({
      // Main's overrides decide both folders here, as they decide main's.
      dataRoot: join(storeRoot ?? tmpdir(), 'unused-data-root'),
      environment: process.env,
    });
    expect(legacyPaths).toEqual([current, dataRootFile]);
    const identity = { brandId: 'canopy', build: 'development' };
    const generation = daemon.createMcpOAuthTokenLegacyGeneration({
      identity,
      paths: legacyPaths,
    });
    const hashOf = (path: string): string =>
      createHash('sha256').update(s14Fs.readFileSync(path)).digest('hex');
    const held = existsSync(current) ? s14Fs.readFileSync(current) : null;
    const serverId = '44444444-5555-4666-8777-888888888888';
    const shared = join(
      storeRoot ?? tmpdir(),
      'shared',
      'mcp-oauth-tokens.json',
    );
    const sharedPath = jest
      .spyOn(tokenPaths, 'getInternalLegacySharedMcpOAuthTokenStorePath')
      .mockReturnValue(shared);
    try {
      await rm(current, { force: true });
      await rm(dataRootFile, { force: true });
      await expect(generation(identity)).resolves.toBeNull();
      await expect(store.getMcpOAuthToken(serverId, 'seed')).resolves.toBe(
        null,
      );
      // Main writes its secure folder's file; the daemon hashes that file.
      await store.saveMcpOAuthToken(
        recordFor(serverId, 'seed', { accessToken: 'tok-parity' }),
      );
      // Were there an internal shared file, main would never read it (V-4):
      // with only that file, both sides see none.
      s14Fs.mkdirSync(s14Path.dirname(shared), { recursive: true });
      s14Fs.renameSync(current, shared);
      await expect(store.getMcpOAuthToken(serverId, 'seed')).resolves.toBe(
        null,
      );
      expect(sharedPath).toHaveBeenCalled();
      await expect(generation(identity)).resolves.toBeNull();
      s14Fs.renameSync(shared, current);
      expect(existsSync(dataRootFile)).toBe(false);
      await expect(generation(identity)).resolves.toBe(hashOf(current));
      // Only the data root's file: main reads it, and the daemon hashes it.
      s14Fs.mkdirSync(s14Path.dirname(dataRootFile), { recursive: true });
      s14Fs.renameSync(current, dataRootFile);
      await expect(
        store.getMcpOAuthToken(serverId, 'seed'),
      ).resolves.toMatchObject({ accessToken: 'tok-parity' });
      expect(existsSync(current)).toBe(false);
      await expect(generation(identity)).resolves.toBe(hashOf(dataRootFile));
      // Both: main reads its secure folder's file, never the data root's.
      s14Fs.copyFileSync(dataRootFile, current);
      s14Fs.writeFileSync(
        dataRootFile,
        JSON.stringify({ version: 1, records: {} }),
      );
      await expect(
        store.getMcpOAuthToken(serverId, 'seed'),
      ).resolves.toMatchObject({ accessToken: 'tok-parity' });
      await expect(generation(identity)).resolves.toBe(hashOf(current));
    } finally {
      sharedPath.mockRestore();
      await rm(shared, { force: true });
      await rm(dataRootFile, { force: true });
      if (held) s14Fs.writeFileSync(current, held);
      else await rm(current, { force: true });
    }
  });
});

/**
 * CAN-10371: main's tools-cache fingerprint takes a server's index routing
 * fields from the daemon's index.list read. A server that a presentation
 * read carries only in its routing fields must get the fingerprint Electron
 * and the daemon share for that stored row, so the daemon serves the tools
 * Electron cached. With no row anywhere the binding is unknown: no tools are
 * cached or served under a guessed binding.
 */
describe('MCP tools-cache fingerprint from a presentation index read matches the daemon (CAN-10371)', () => {
  let toolDiscovery!: typeof Fp10371ToolDiscovery;
  let accountRouting!: typeof Fp10371AccountRouting;
  let mcpConnections!: typeof Fp10371McpConnections;
  let preferences!: typeof Fp10371Preferences;
  let paths!: typeof S14Paths;
  let tempDir = '';
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      paths = await import('../lib/paths');
      preferences = await import('../lib/preferences-store');
      mcpConnections = await import('../canopy-cloud/mcp-connections');
      toolDiscovery = await import('../mcp/tool-discovery');
      accountRouting = await import('../mcp/account-routing');
    });
  });

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'canopy-10371-fp-'));
    jest.mocked(preferences.readPreferencesFile).mockResolvedValue({
      mcpHttpAuthDefaultHandler: 'account',
    } as Awaited<ReturnType<typeof preferences.readPreferencesFile>>);
    spies.push(
      jest.spyOn(paths, 'getDataDir').mockReturnValue(tempDir),
      jest
        .spyOn(paths, 'getMcpServerToolsCacheFilePath')
        .mockReturnValue(join(tempDir, 'mcp-servers', 'tools-cache.json')),
      jest
        .spyOn(paths, 'getMcpServersIndexFilePath')
        .mockReturnValue(join(tempDir, 'mcp-servers', 'index.json')),
    );
  });

  afterEach(async () => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('gives a server only the routing fields carry the fingerprint the daemon serves, and never caches an unknown binding', async () => {
    const { McpServerDiskRepository, McpServerProbeService } =
      await import('@canopy/core-runtime/node/catalog/mcp-servers');
    const { createCloudAccountMcpConnectionReader } =
      await import('@canopy/core-runtime/node/cloud-account/daemon');
    const now = '2026-12-10T00:00:00.000Z';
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
    spies.push(
      jest
        .spyOn(mcpConnections, 'findAccountMcpConnection')
        .mockResolvedValue(liveConnection),
    );
    const serverId = '22222222-3333-4444-8555-666666666666';
    const savedDefinitionInput = {
      id: serverId,
      name: 'GitHub Curated',
      description: '',
      type: 'http' as const,
      url: 'https://api.githubcopilot.com/mcp/',
      httpAuthHandler: 'account' as const,
      curated: { key: 'github' },
      createdAt: now,
      updatedAt: now,
    };
    const config = {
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
    const repo = new McpServerDiskRepository(tempDir);
    const saved = await repo.saveServer({
      definition: savedDefinitionInput,
      configs: [config],
    });
    // Main hashes the stored file, whose `updatedAt` the save stamped.
    const definition = {
      ...savedDefinitionInput,
      updatedAt: saved.server.definition.updatedAt,
    };
    const daemonConnections = createCloudAccountMcpConnectionReader({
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
    const daemonProbe = new McpServerProbeService(repo, {
      findAccountConnection: daemonConnections.find,
    });

    const stored = await repo.readAccountIndexEntry(serverId);
    const presentation = accountRouting.lookupMcpAccountIndexEntry(
      {
        index: { version: 1, servers: [] },
        state: 'presentation',
        routing: [{ id: serverId, ...stored }],
      },
      serverId,
    );
    expect(presentation).toEqual({ kind: 'row', fields: stored ?? {} });
    const electronFingerprint = await toolDiscovery.mcpToolsSourceFingerprint(
      definition,
      config,
      'missing',
      { lookup: presentation },
    );
    await expect(
      toolDiscovery.mcpToolsSourceFingerprint(definition, config, 'missing', {
        indexEntry: stored,
      }),
    ).resolves.toBe(electronFingerprint);
    await toolDiscovery.writeMcpToolsCacheEntry(serverId, config.id, {
      tools: ['list_issues', 'search_code'],
      discoveredAt: now,
      sourceFingerprint: electronFingerprint,
    });
    const daemonHit = await daemonProbe.getTools(
      serverId,
      config.id,
      'missing',
    );
    expect(daemonHit?.tools).toEqual(['list_issues', 'search_code']);
    expect(daemonHit?.sourceFingerprint).toBe(electronFingerprint);

    const unknown = accountRouting.lookupMcpAccountIndexEntry(
      {
        index: { version: 1, servers: [] },
        state: 'presentation',
        routing: undefined,
      },
      serverId,
    );
    expect(unknown).toEqual({ kind: 'unknown' });
    const unknownFingerprint = await toolDiscovery.mcpToolsSourceFingerprint(
      definition,
      config,
      'missing',
      { lookup: unknown },
    );
    expect(unknownFingerprint).not.toBe(electronFingerprint);
    // Stable, so a probe's before-and-after check still holds, but never
    // written to or served from the cache.
    await expect(
      toolDiscovery.mcpToolsSourceFingerprint(definition, config, 'missing', {
        lookup: unknown,
      }),
    ).resolves.toBe(unknownFingerprint);
    await toolDiscovery.writeMcpToolsCacheEntry(serverId, config.id, {
      tools: ['guessed'],
      discoveredAt: now,
      sourceFingerprint: unknownFingerprint,
    });
    await expect(
      toolDiscovery.getMcpToolsCacheEntry(
        serverId,
        config.id,
        unknownFingerprint,
      ),
    ).resolves.toBeNull();
    await expect(
      toolDiscovery.getMcpToolsCacheEntry(
        serverId,
        config.id,
        electronFingerprint,
      ),
    ).resolves.toMatchObject({ tools: ['list_issues', 'search_code'] });
  });

  it("main's tools-cache writer drops entries whose fingerprints hashed secret values, including a disabled config's that never refreshes (CAN-10797)", async () => {
    const now = '2026-12-10T00:00:00.000Z';
    const cachePath = join(tempDir, 'mcp-servers', 'tools-cache.json');
    await s14FsPromises.mkdir(s14Path.dirname(cachePath), { recursive: true });
    // A disabled config is skipped by the scheduled refresh, so only another
    // entry's write can clear its pre-CAN-10797 fingerprint.
    await s14FsPromises.writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: {
          'disabled-server:disabled-config': {
            tools: ['legacy_tool'],
            discoveredAt: now,
            sourceFingerprint: 'a'.repeat(64),
          },
          'current-server:config': {
            tools: ['current_tool'],
            discoveredAt: now,
            sourceFingerprint: `v2:${'b'.repeat(64)}`,
          },
          'unfingerprinted-server:config': {
            tools: ['unfingerprinted_tool'],
            discoveredAt: now,
          },
        },
      }),
      'utf8',
    );

    await toolDiscovery.writeMcpToolsCacheEntry('written-server', 'config', {
      tools: ['written_tool'],
      discoveredAt: now,
      sourceFingerprint: `v2:${'c'.repeat(64)}`,
    });

    const written: unknown = JSON.parse(
      await s14FsPromises.readFile(cachePath, 'utf8'),
    );
    expect(written).toEqual({
      version: 1,
      entries: {
        'current-server:config': {
          tools: ['current_tool'],
          discoveredAt: now,
          sourceFingerprint: `v2:${'b'.repeat(64)}`,
        },
        'unfingerprinted-server:config': {
          tools: ['unfingerprinted_tool'],
          discoveredAt: now,
        },
        'written-server:config': {
          tools: ['written_tool'],
          discoveredAt: now,
          sourceFingerprint: `v2:${'c'.repeat(64)}`,
        },
      },
    });
  });
});

/**
 * CAN-10799: main's detected inventory, for a signed-in user with account
 * connections, reads the OAuth probe a chat's proxy route wrote by a key built
 * from header names and save stamps, never header values, so it shows the
 * same row whether the file holds the values or stripped slots.
 */
describe('detected MCP inventory reads the OAuth probe without header values (CAN-10799)', () => {
  let resolver!: typeof Ov10799Resolver;
  let inventory!: typeof Ov10799Inventory;
  let hostedFeatures!: typeof Ov10799HostedFeatures;
  let serverRoute!: typeof S711apServerRoute;
  let accountRouting!: typeof Fp10371AccountRouting;
  let tokenStore!: typeof Cf10239TokenStore;
  let preferences!: typeof Fp10371Preferences;
  let paths!: typeof S14Paths;
  let tempDir = '';
  const spies: jest.SpyInstance[] = [];
  const SERVER_ID = 'c10799a';
  const CONFIG_ID = 'cfg-10799';
  const STAMP = '2026-12-22T00:00:00.000Z';

  function serverFile(
    values: 'present' | 'stripped',
    configUpdatedAt = STAMP,
  ): S14McpTypes.McpServerFile {
    const value = (secret: string): string =>
      values === 'present' ? secret : '';
    return {
      version: 1,
      server: {
        definition: {
          id: SERVER_ID,
          name: 'Header server',
          description: '',
          type: 'http',
          url: 'https://mcp.example.invalid/mcp',
          headers: { 'X-Api-Key': value('h3ader-live') },
          createdAt: STAMP,
          updatedAt: STAMP,
        },
        configs: [
          {
            id: CONFIG_ID,
            name: 'Default',
            description: '',
            enabled: true,
            envVars: {},
            extraArgs: [],
            extraHeaders: { 'X-Tenant': value('t3nant-live') },
            createdAt: STAMP,
            updatedAt: configUpdatedAt,
          },
        ],
      },
    };
  }

  async function writeServer(file: S14McpTypes.McpServerFile): Promise<void> {
    const path = paths.getMcpServerFilePath(SERVER_ID);
    await s14FsPromises.mkdir(s14Path.dirname(path), { recursive: true });
    await s14FsPromises.writeFile(path, JSON.stringify(file), 'utf8');
  }

  async function detectedRow(): Promise<unknown> {
    const selections = {
      collectionIds: [],
      pluginRefs: [],
      skillRefs: [],
      mcpServerRefs: [{ serverId: SERVER_ID, configId: CONFIG_ID }],
    };
    // The LIST_DETECTED handler's main-only branch for this user.
    await expect(
      inventory.selectionNeedsMainOnlyDetectedInventory(selections),
    ).resolves.toBe(true);
    const { servers } =
      await inventory.listDetectedMcpServersForSelections(selections);
    expect(servers).toHaveLength(1);
    return servers[0];
  }

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      paths = await import('../lib/paths');
      preferences = await import('../lib/preferences-store');
      hostedFeatures = await import('../local-only/hosted-features');
      serverRoute = await import('../lib/daemon-mcp-server-route');
      accountRouting = await import('../mcp/account-routing');
      tokenStore = await import('../mcp/oauth-token-store');
      resolver = await import('../plugins/plugin-resolver');
      inventory = await import('../plugins/mcp-inventory');
    });
  });

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'canopy-10799-'));
    jest.mocked(preferences.readPreferencesFile).mockResolvedValue({
      mcpHttpAuthDefaultHandler: 'canopy',
    } as Awaited<ReturnType<typeof preferences.readPreferencesFile>>);
    spies.push(
      jest
        .spyOn(paths, 'getMcpServerFilePath')
        .mockImplementation((id: string) =>
          join(tempDir, 'mcp-servers', `server-${id}.json`),
        ),
      jest
        .spyOn(hostedFeatures, 'accountMcpConnectionsAvailable')
        .mockReturnValue(true),
      jest.spyOn(serverRoute, 'deviceIndexOnce').mockReturnValue(() =>
        Promise.resolve({
          index: { version: 1, servers: [] },
          state: 'presentation',
          backfilled: false,
          routing: [],
        }),
      ),
      jest
        .spyOn(accountRouting, 'readMcpAccountIndexEntry')
        .mockResolvedValue(undefined),
      jest
        .spyOn(tokenStore, 'getMcpOAuthAuthStatusForDefinition')
        .mockResolvedValue({ status: 'not_connected', hasStoredToken: false }),
    );
  });

  afterEach(async () => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("shows the sign-in row the route's probe found, from header values or stripped slots alike, and a save invalidates it", async () => {
    const sentHeaders: Record<string, string>[] = [];
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((_url, init) => {
        sentHeaders.push(Object.fromEntries(new Headers(init?.headers)));
        return Promise.resolve(
          new Response(null, {
            status: 401,
            headers: {
              'WWW-Authenticate':
                'Bearer resource_metadata="https://mcp.example.invalid/.well-known/oauth-protected-resource"',
            },
          }),
        );
      });
    spies.push(fetchSpy);
    const service = {
      ensureStarted: jest.fn().mockResolvedValue(undefined),
      registerRoute: jest.fn().mockResolvedValue('route-10799'),
      unregisterRoute: jest.fn(),
      getProxyUrl: (): string => 'http://127.0.0.1:4321/route-10799',
    };

    // A chat's route probes with the merged values it injects.
    await expect(
      resolver.registerDeviceHttpMcpRoute({
        serverFile: serverFile('present'),
        configId: CONFIG_ID,
        sessionId: 'session-10799',
        service,
        port: 4321,
      }),
    ).resolves.toEqual({
      routeId: 'route-10799',
      url: 'http://127.0.0.1:4321/route-10799',
    });
    expect(sentHeaders).toEqual([
      expect.objectContaining({
        'x-api-key': 'h3ader-live',
        'x-tenant': 't3nant-live',
      }),
    ]);
    expect(service.registerRoute).toHaveBeenCalledWith(
      expect.objectContaining({ oauthEnabled: true, oauthRequired: true }),
    );

    await writeServer(serverFile('present'));
    const withValues = await detectedRow();
    expect(withValues).toMatchObject({
      serverId: SERVER_ID,
      configId: CONFIG_ID,
      authStatus: 'not_connected',
      canConnect: true,
    });
    expect(withValues).not.toMatchObject({ authStatusLabel: 'Not checked' });

    // The strip keeps each header's name with an empty value.
    await writeServer(serverFile('stripped'));
    await expect(detectedRow()).resolves.toEqual(withValues);

    // The daemon-served list's overlay reads the same entry.
    const daemonRow = {
      key: `standalone:${SERVER_ID}:${CONFIG_ID}`,
      source: 'standalone' as const,
      serverName: 'Header server',
      displayName: 'Header server',
      type: 'http' as const,
      url: 'https://mcp.example.invalid/mcp',
      serverId: SERVER_ID,
      configId: CONFIG_ID,
      configName: 'Default',
      enabled: true,
      authStatus: 'not_configured' as const,
      authStatusLabel: 'Not checked',
      canConnect: true,
      connectLabel: 'Connect' as const,
    };
    const [overlaid] = await inventory.overlayDetectedStandaloneOAuthState([
      daemonRow,
    ]);
    expect(overlaid).toMatchObject({
      authStatus: 'not_connected',
      authStatusLabel: record(withValues).authStatusLabel,
      canConnect: true,
    });

    // A save stamps the config, so the route's earlier probe no longer
    // answers for it; the inventory never probes on its own.
    await writeServer(serverFile('stripped', '2026-12-22T00:00:01.000Z'));
    await expect(detectedRow()).resolves.toMatchObject({
      authStatus: 'not_configured',
      authStatusLabel: 'Not checked',
      canConnect: true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([withValues, overlaid])).not.toMatch(
      /h3ader-live|t3nant-live/,
    );
  });
});

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error('no row');
  return Object.fromEntries(Object.entries(value));
}

// CAN-9911: One Add for every harness for plugins and skills, on the daemon.
registerPluginHarnessInstallDaemonSuite();
