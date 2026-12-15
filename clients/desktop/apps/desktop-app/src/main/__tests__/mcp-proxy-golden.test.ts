/**
 * CAN-9911 S14b: `core.catalog.mcpServer.proxy.getState` and `applyPort`,
 * served in process by Electron main through the canopy dispatcher. Covers
 * schema validation at the boundary, the handler error contract, and the
 * desktop host's port rollback.
 */

jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: jest.fn().mockResolvedValue({ mcpProxyPort: 4321 }),
  writePreferencesFile: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../mcp/http-proxy-service', () => ({
  getMcpHttpProxyService: jest.fn(),
}));

import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type McpProxyState,
} from '@canopy/protocol/canopy-core';
import {
  readPreferencesFile,
  writePreferencesFile,
} from '../lib/preferences-store';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import {
  createDesktopMcpProxyHandlers,
  createDesktopMcpProxyHost,
  type DesktopMcpProxyHost,
} from '../canopy-runtime/core-mcp-proxy-host';

import type * as S14CoreClient from '@canopy/core-client';
import type * as S14CoreRuntime from '@canopy/core-runtime';
import type * as S14ConfigPaths from '@canopy/execution-engine/pipelines/config-paths';
import type * as S14McpTypes from '@canopy/execution-engine/types/mcp-servers';
import type * as S14Protocol from '@canopy/protocol/canopy-core';
import type * as S14Plugins from '@canopy/protocol/plugins';
import type * as S14Connection from '../canopy-runtime/electron-daemon-connection';
import type * as S14DaemonModule from '../../../../core-daemon/src/mcp-harness-installs';
import type * as T14DaemonMcpServers from '../../../../core-daemon/src/mcp-servers';
import type * as T14StagingPort from '../../../../core-daemon/src/mcp-harness-staging-port';
import type * as S14Route from '../lib/daemon-mcp-harness-install-route';
import type * as S14CuratedRoute from '../lib/daemon-mcp-curated-route';
import type * as S711apAccountRoute from '../lib/daemon-mcp-account-route';
import type * as S711apServerRoute from '../lib/daemon-mcp-server-route';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { SHARED_WORKSPACE_TEMPLATE_API_VERSION } from '@canopy/protocol';
import type { CatalogBlueprintEntry } from '@canopy/protocol/canopy-core';
import type * as BlueprintRouteModule from '../lib/daemon-blueprint-catalog-route';
import type * as BlueprintSeedModule from '../lib/curated-blueprint-seed';
import type * as S14CatalogSourceRoute from '../lib/daemon-catalog-source-route';
import type * as S14Paths from '../lib/paths';
import type * as S14HarnessInstalls from '../mcp/harness-installs';
import type * as S14McpRemovalDispatch from '../canopy-runtime/mcp-removal-dispatch';
import type * as S14ProviderConnectors from '../mcp/provider-connectors';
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
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  McpHarnessStagingFactsSchema,
} from '@canopy/protocol/canopy-core';
import { relayAllows } from '../canopy-runtime/renderer-relay/surface-allowlist';
import { createPortableMcpHarnessStagers as t14CreatePortableMcpHarnessStagers } from '@canopy/desktop-shared/node/mcp/harness-stagers';
import {
  buildOpenCodeMcpServers as t14BuildOpenCodeMcpServers,
  getOpenCodeMcpBaseEnv as t14GetOpenCodeMcpBaseEnv,
} from '@canopy/desktop-shared/node/opencode/mcp-servers';
import { resolveBundledBinary as t14ResolveBundledBinary } from '@canopy/execution-engine/pipelines/config-paths';

const PROXY_STATE: McpProxyState = { port: 4321, status: 'stopped' };

const caller: CanopyCallerDescriptor = {
  principalId: 'test-user',
  clientInstanceId: 'test-instance',
  authorityId: 'test-authority',
  interfaceKind: 'desktop',
  grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
};

function makeDispatcher(
  host: DesktopMcpProxyHost,
): CanopyDispatcher<
  typeof CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  typeof CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  Record<never, never>
> {
  const handlers = createDesktopMcpProxyHandlers(host);
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}

function mockProxy(
  overrides: Partial<Record<string, jest.Mock>> = {},
): Record<string, jest.Mock> {
  const proxy = {
    setPreferredPort: jest.fn(),
    getState: jest.fn().mockReturnValue(PROXY_STATE),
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

describe('core.catalog.mcpServer.proxy handlers', () => {
  it('getState returns the proxy state', async () => {
    const host: DesktopMcpProxyHost = {
      getState: jest.fn().mockResolvedValue(PROXY_STATE),
      applyPort: jest.fn(),
    };
    await expect(
      makeDispatcher(host).query(
        'core.catalog.mcpServer.proxy.getState',
        {},
        { caller },
      ),
    ).resolves.toEqual(PROXY_STATE);
  });

  it('getState wraps host errors as unavailable', async () => {
    const host: DesktopMcpProxyHost = {
      getState: jest.fn().mockRejectedValue(new Error('not ready')),
      applyPort: jest.fn(),
    };
    const err = await makeDispatcher(host)
      .query('core.catalog.mcpServer.proxy.getState', {}, { caller })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CanopyOperationError);
    expect((err as CanopyOperationError).payload.code).toBe(
      'core.catalog.mcpServer.proxy.unavailable',
    );
  });

  it('applyPort returns the new proxy state', async () => {
    const newState: McpProxyState = { port: 9090, status: 'stopped' };
    const applyPort = jest.fn().mockResolvedValue(newState);
    const host: DesktopMcpProxyHost = { getState: jest.fn(), applyPort };
    await expect(
      makeDispatcher(host).instruction(
        'core.catalog.mcpServer.proxy.applyPort',
        { port: 9090 },
        { caller },
      ),
    ).resolves.toEqual(newState);
    expect(applyPort).toHaveBeenCalledWith(9090);
  });

  it('applyPort rejects an out-of-range port at the schema boundary', async () => {
    const applyPort = jest.fn();
    const host: DesktopMcpProxyHost = { getState: jest.fn(), applyPort };
    await expect(
      makeDispatcher(host).instruction(
        'core.catalog.mcpServer.proxy.applyPort',
        { port: 70000 },
        { caller },
      ),
    ).rejects.toBeInstanceOf(CanopyOperationError);
    expect(applyPort).not.toHaveBeenCalled();
  });

  it('applyPort keeps the host error message', async () => {
    const host: DesktopMcpProxyHost = {
      getState: jest.fn(),
      applyPort: jest
        .fn()
        .mockRejectedValue(new Error('Port 9090 is already in use.')),
    };
    const err = await makeDispatcher(host)
      .instruction(
        'core.catalog.mcpServer.proxy.applyPort',
        { port: 9090 },
        { caller },
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CanopyOperationError);
    expect((err as CanopyOperationError).message).toBe(
      'Port 9090 is already in use.',
    );
  });
});

describe('createDesktopMcpProxyHost', () => {
  it('applyPort persists the port and applies it to a stopped proxy', async () => {
    const proxy = mockProxy();
    await createDesktopMcpProxyHost().applyPort(9090);
    expect(jest.mocked(writePreferencesFile)).toHaveBeenCalledWith({
      mcpProxyPort: 9090,
    });
    expect(proxy.setPreferredPort).toHaveBeenCalledWith(9090);
  });

  it('applyPort leaves preferences alone when the port is taken', async () => {
    const proxy = mockProxy({
      assertPortAvailable: jest
        .fn()
        .mockRejectedValue(new Error('Port 9090 in use')),
    });
    await expect(createDesktopMcpProxyHost().applyPort(9090)).rejects.toThrow(
      'Port 9090 in use',
    );
    expect(jest.mocked(writePreferencesFile)).not.toHaveBeenCalled();
    expect(proxy.setPreferredPort).toHaveBeenCalledWith(4321);
  });

  it('applyPort restores the persisted port when the running proxy cannot move', async () => {
    mockProxy({
      isRunning: jest.fn().mockReturnValue(true),
      updatePort: jest.fn().mockRejectedValue(new Error('listen failed')),
    });
    await expect(createDesktopMcpProxyHost().applyPort(9090)).rejects.toThrow(
      'listen failed',
    );
    expect(jest.mocked(writePreferencesFile).mock.calls).toEqual([
      [{ mcpProxyPort: 9090 }],
      [{ mcpProxyPort: 4321 }],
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

  it('pins exact bytes and invalidates the inspection when the owner or account changes', async () => {
    const { McpConfigRepository, mcpConfigDisk } =
      await import('../mcp/config-repository');
    const { createMcpRemovalEvidenceHost } =
      await import('../mcp/config-removal-disk');
    const { createDaemonMcpRemovalHost } =
      await import('@canopy/core-runtime/node/catalog/mcp-removal-core');
    const {
      hostPlatformServices,
      createPlatformEndpointServices,
      hostPlatformOperatingSystem,
    } = await import('@canopy/core-platform');
    const secureFiles = hostPlatformServices(
      createPlatformEndpointServices(hostPlatformOperatingSystem()),
    ).secureFiles;
    const dataRoot = await s14FsPromises.mkdtemp(
      s14Path.join(s14Os.tmpdir(), 'inspect-'),
    );
    const dir = s14Path.join(dataRoot, 'mcp-servers');
    const index = (): string => s14Path.join(dir, 'index.json');
    const server = (id: string): string =>
      s14Path.join(dir, `server-${id}.json`);
    const host = createDaemonMcpRemovalHost({ dataRoot, secureFiles });
    let owner = 'device-a/account-a';
    const repository = new McpConfigRepository(
      { index, server },
      mcpConfigDisk,
      createMcpRemovalEvidenceHost({
        dataRoot,
        root: s14Path.join(dir, 'removal-evidence'),
        serverPath: server,
        secureFiles,
        assertAdmission: () => undefined,
      }),
      undefined,
      {
        read: (serverId): ReturnType<typeof host.inspect> =>
          host.inspect({ serverId }),
        owner: (): string => owner,
      },
    );
    const inspect = (): ReturnType<typeof repository.inspectRemoval> =>
      repository.inspectRemoval('abc');
    const prepare = (
      token: string,
    ): ReturnType<typeof repository.prepareForcedRemoval> =>
      repository.prepareForcedRemoval('abc', token);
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
      await expect(prepare(first.inspectedState)).rejects.toMatchObject({
        code: 'state_changed',
      });
      const second = await inspect();
      await s14FsPromises.writeFile(server('abc'), 'broken');
      await expect(prepare(second.inspectedState)).rejects.toMatchObject({
        code: 'state_changed',
      });
      const pending = inspect();
      owner = 'device-a/account-a/changed-selection';
      await expect(pending).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpServer.inspectionUnavailable' },
      });
      for (const next of ['device-a/account-b', 'device-b/account-b']) {
        const { inspectedState } = await inspect();
        owner = next;
        await expect(prepare(inspectedState)).rejects.toMatchObject({
          code: 'state_changed',
        });
      }
      expect((await s14FsPromises.readdir(dir)).sort()).toEqual([
        'index.json',
        'server-abc.json',
      ]);
      // Only a separate, unchanged desktop preparation may create a receipt.
      const current = await inspect();
      await expect(prepare(current.inspectedState)).resolves.toMatchObject({
        custody: false,
        credentials: false,
        index: 'pending',
      });
      await expect(prepare(current.inspectedState)).rejects.toMatchObject({
        code: 'state_changed',
      });
      expect(await s14FsPromises.readFile(server('abc'), 'utf8')).toBe(
        'broken',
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
      // Writers queued on the shared disk queue run while it is outstanding.
      await expect(
        repository.withExternalDiskMutation(() => Promise.resolve('written')),
      ).resolves.toBe('written');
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
    setupGate: Promise<void> | null;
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
    setupGate: null,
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
    if (mockState.setupGate !== null) await mockState.setupGate;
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
      'core.catalog.mcpServer.harnessInstall.install',
      'core.catalog.mcpServer.harnessInstall.retry',
      'core.catalog.mcpServer.harnessInstall.resync',
      'core.catalog.mcpServer.harnessInstall.forget',
      'core.catalog.mcpServer.harnessInstall.list',
    ],
    'mcp-servers:retry-harness-install': [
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
   * CAN-9911 T14: main forwards these to the daemon (never in process), but
   * no IPC channel sends them until this computer's windows stage on the core.
   */
  const FORWARDED_WITHOUT_CHANNEL: readonly string[] = [
    'core.catalog.mcpServer.harnessInstall.stage',
    'core.catalog.mcpServer.harnessInstall.commit',
  ];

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
    mockState.setupGate = null;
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
  // configuration fence. The IPC channels still use the S14 path above.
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

    it('a server file changed while the commit waits on the record writer lock refuses the lease and publishes nothing', async () => {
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
          await s14FsPromises.mkdir(s14Path.dirname(path), { recursive: true });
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
      // Digest A -> B while the commit waits on the record writer.
      writeServer(serverId, ['--changed']);
      release();
      await expect(commit).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.mcpServer.harnessStageLeaseRefused',
        },
      });
      expect(await daemonRecords()).toEqual({});
    });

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

  const MOCKED = [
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
  let accountRoute: typeof S711apAccountRoute;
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
        manifest: { has: options.has ?? ((): boolean => true) },
        query: sends.query ?? jest.fn(),
        instruction: sends.instruction ?? jest.fn(),
      },
    });
  }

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
   * in-process path. Ownership paths stay in process, and Remote Control or
   * main (no windowCall, CAN-8398) keep the in-process fallback.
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
        manifest: { has: options.has ?? ((): boolean => true) },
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
      run: (p, o) => serverRoute.saveMcpServerInDaemon(SAVE_PARAMS, p, o),
    },
    {
      channel: 'mcp-servers:delete-server',
      census: 'core.catalog.mcpServer.delete',
      op: 'core.catalog.mcpServer.delete',
      kind: 'write',
      run: (p, o) => serverRoute.deleteMcpServerInDaemon(SERVER_ID, p, o),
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
        expect([entry.op, refused]).toMatchObject([
          entry.op,
          { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
        ]);
        expect(refused).not.toHaveProperty('payload.code');
        expect([entry.op, readErrorClassification(refused)?.code]).toEqual([
          entry.op,
          'external.state_changed',
        ]);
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
    const inProcess = ran();
    await expect(
      serverRoute.saveMcpServerInDaemon(SAVE_PARAMS, inProcess, {
        windowCall: true,
        reconcileAfterSendFailure: () => Promise.resolve(FILE),
      }),
    ).resolves.toEqual({ value: FILE, servedByDaemon: true });
    expect(inProcess).not.toHaveBeenCalled();
  });

  describe('ownership paths stay in process for windows', () => {
    it('a data root spelled differently runs in process', async () => {
      filesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: '/elsewhere',
      });
      for (const entry of OPS) {
        const inProcess = ran();
        await entry.run(inProcess, WINDOW);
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
        await entry.run(inProcess, WINDOW);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
      }
      expect(query).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();
    });

    it.each([
      'permission_denied',
      'capability_unavailable',
      'not_found',
    ] as const)(
      'a %s decline after the send runs in process (R-D5)',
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
          const inProcess = ran();
          await entry.run(inProcess, WINDOW);
          expect([entry.op, inProcess.mock.calls.length]).toEqual([
            entry.op,
            1,
          ]);
        }
      },
    );

    it('a save or detected selection the daemon cannot represent runs in process', async () => {
      state.latched = true;
      const save = ran();
      await serverRoute.saveMcpServerInDaemon(
        { ...SAVE_PARAMS, unknownField: true },
        save,
        WINDOW,
      );
      const detected = ran();
      await serverRoute.listDetectedMcpServersInDaemon(
        { collectionIds: 'not-a-list' },
        detected,
        WINDOW,
      );
      expect([save.mock.calls.length, detected.mock.calls.length]).toEqual([
        1, 1,
      ]);
      expect(filesContext).not.toHaveBeenCalled();
    });

    it('an unknown host runs in process even for a window', async () => {
      hostPlatformSpy?.mockImplementation(() => {
        throw new Error('unknown host');
      });
      state.latched = true;
      for (const entry of OPS) {
        const inProcess = ran();
        await entry.run(inProcess, WINDOW);
        expect([entry.op, inProcess.mock.calls.length]).toEqual([entry.op, 1]);
      }
    });
  });

  describe('Remote Control and main (no windowCall) keep the in-process fallback', () => {
    it.each(['latched health', 'host context rejects'] as const)(
      'every server op runs in process on %s',
      async (outage) => {
        state.latched = outage === 'latched health';
        if (outage === 'host context rejects') {
          filesContext.mockRejectedValue(
            new Error('daemon socket dir missing'),
          );
        }
        for (const entry of OPS) {
          const inProcess = ran();
          await entry.run(inProcess, {});
          expect([entry.op, inProcess.mock.calls.length]).toEqual([
            entry.op,
            1,
          ]);
        }
      },
    );

    it('a read whose session is lost after the send replays in process; a write keeps the reload error', async () => {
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
        const outcome = await settle(entry.run(inProcess, {}));
        if (entry.kind === 'read') {
          expect([entry.op, outcome, inProcess.mock.calls.length]).toEqual([
            entry.op,
            undefined,
            1,
          ]);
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
