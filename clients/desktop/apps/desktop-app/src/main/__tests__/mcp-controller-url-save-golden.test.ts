import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as McpRefRewriteOutcome from '../mcp/server-ref-rewrite-outcome';
import type * as ToolDiscovery from '../mcp/tool-discovery';
import type * as BridgeWindow from '../remote-control/host/bridge-window';
import type * as WindowSend from '../lib/window-send';
import { JSDOM } from 'jsdom';
import type * as ReactModule from 'react';
import type * as ReactDomClient from 'react-dom/client';
import {
  createAppError,
  createAppErrorHandler,
  createSurfacedErrorRecorder,
  type AppError,
  type AppErrorRecord,
} from '@canopy/protocol/app-errors';
import type * as DesktopInstrumentationClient from '@canopy/desktop-instrumentation/client';
import type * as UiSharedLib from '@canopy/ui-shared/lib';
import type * as McpServersTab from '../../renderer/src/components/pages/McpServersTab';
import type * as McpManagementOperations from '../../renderer/src/components/mcp/mcpManagementOperations';
import type * as ActionFailureStore from '../../renderer/src/stores/actionFailureStore';
import type * as IpcAppError from '../../renderer/src/lib/ipc-app-error';
import type * as UseAccountMcpActions from '../../renderer/src/hooks/useAccountMcpActions';

const logged: unknown[][] = [];
jest.mock('../observability', () => ({
  getObservabilityService: (): {
    recordAppDiagnostic: (entry: unknown) => void;
  } => ({
    recordAppDiagnostic: (entry: unknown): void => {
      logged.push(['diagnostic', entry]);
    },
  }),
}));
jest.mock('../lib/main-process-logging', () => ({
  logMainProcessWarn: (...args: unknown[]): void => {
    logged.push(['warn', ...args]);
  },
  logMainProcessError: (...args: unknown[]): void => {
    logged.push(['error', ...args]);
  },
  logMainProcessInfo: (...args: unknown[]): void => {
    logged.push(['info', ...args]);
  },
}));
import {
  installedItemDaemonLoop,
  isInstalledItemUninstallCaller,
  type InstalledItemDaemonLoop,
} from './installed-item-daemon-loop';

const CONTROLLER_SENDER = 7;
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../remote-control/host/bridge-window',
  ),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === CONTROLLER_SENDER ? 'controller-device' : null,
}));
const mockForgottenHarnessInstalls: string[] = [];
jest.mock('../canopy-runtime/mcp-removal-dispatch', () => ({
  mcpHarnessInstallRecordsThroughCore: {
    forget: (serverId: string): Promise<boolean> => {
      mockForgottenHarnessInstalls.push(serverId);
      return Promise.resolve(false);
    },
  },
}));
jest.mock('../canopy-cloud/mcp-connections', () => ({
  accountMcpConnectionsChanged: jest.fn(),
  getAccountMcpConnection: jest.fn(),
  invalidateAccountMcpConnections: jest.fn(),
  listAccountMcpConnections: jest.fn(),
  removeAccountMcpConnection: jest.fn(),
  subscribeMcpScopeAccounts: (): void => undefined,
  accountMcpConnectionsGeneration: jest.fn((): number => 0),
  acceptDaemonAccountMcpList: jest.fn(),
}));
jest.mock('../mcp/account-catalog', () => ({
  accountMcpConnectionsAvailable: (): boolean => false,
  withAccountMcpInventory: (index: unknown): Promise<unknown> =>
    Promise.resolve(index),
  normalizeAccountMcpSelections: (selections: unknown): Promise<unknown> =>
    Promise.resolve(selections),
  mergeAccountMcpInventory: (): [] => [],
}));
jest.mock('../mcp/account-routing', () => ({
  readMcpAccountIndexEntry: jest.fn((): Promise<undefined> =>
    Promise.resolve(undefined),
  ),
}));
jest.mock('../lib/canopy-cloud-account-store', () => ({
  peekCanopyCloudAccountIdentity: (): null => null,
  peekCanopyCloudAccountId: jest.fn((): string | null => 'account-1'),
  subscribeCanopyCloudAccountChanges: jest.fn(),
}));
jest.mock('../mcp/server-ref-rewrite', () => ({
  rewriteMcpServerRefs: jest.fn(),
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: jest.fn().mockResolvedValue({
    mcpHttpAuthDefaultHandler: 'canopy',
    mcpProxyPort: 4321,
  }),
  updatePreferencesFile: jest.fn(
    (updater: (stored: object) => Promise<object>): Promise<object> =>
      updater({}),
  ),
}));
jest.mock('../mcp/http-proxy-service', () => ({
  getMcpHttpProxyService: jest.fn(() => ({
    setWindowAccessor: jest.fn(),
    setBroadcastHandlers: jest.fn(),
    refreshPreferredPortStatus: jest.fn(),
  })),
}));
jest.mock('../lib/auth-failure-resume', () => ({}));
jest.mock('../mcp/oauth-client', () => ({
  setMcpOAuthSettledListener: jest.fn(),
}));
jest.mock('../mcp/oauth-facts-cache', () => ({
  ...jest.requireActual<object>('../mcp/oauth-facts-cache'),
  setMcpOAuthFactsChangedListener: jest.fn(),
  readMcpOAuthAuthStatusForDefinition: jest.fn().mockResolvedValue({
    status: 'not_connected',
    hasStoredToken: false,
  }),
  readMcpOAuthTokenRevision: jest.fn().mockResolvedValue('0'),
  readMcpOAuthToolsCacheRevision: jest.fn().mockResolvedValue('0'),
}));
const mockPruneSavedPicks = jest.fn<Promise<void>, unknown[]>();
jest.mock('../plugins/plugin-service', () => ({
  loadMarketplacesCacheOnly: (): Promise<unknown> =>
    Promise.resolve({ success: true, data: { marketplaces: [] } }),
  pruneSelectionRefsForInstalledItem: (...call: unknown[]): Promise<void> =>
    mockPruneSavedPicks(...call),
}));
jest.mock('../plugins/plugin-resolver', () => ({}));
jest.mock('../lib/open-external', () => ({}));
jest.mock('../mcp/provider-connectors', () => ({}));
jest.mock('../services/desktop-inventory-sync-signals', () => ({
  notifyDesktopInventoryChanged: jest.fn(),
  subscribeDesktopInventoryChanges: (): (() => void) => (): void => undefined,
}));
jest.mock('../installed-items/installed-item-events', () => ({
  notifyInstalledItemsChanged: jest.fn(),
  notifyInstalledItemSnapshotChanged: jest.fn(),
}));
jest.mock('../mcp/curated-catalog', () => ({}));
jest.mock('../mcp/curated-plugin-binding', () => ({}));
jest.mock('../mcp/tool-discovery', () => ({
  mergeConfigIntoDefinition: jest.requireActual<typeof ToolDiscovery>(
    '../mcp/tool-discovery',
  ).mergeConfigIntoDefinition,
  mcpToolsSourceFingerprint: jest.fn().mockResolvedValue('fixture'),
  mcpToolsSource: jest.fn().mockResolvedValue({
    fingerprint: 'fixture',
    accountConnectionId: 'conn-1',
    accountConnectionRevision: 'conn-1-rev',
  }),
  writeMcpToolsCacheEntry: jest.fn().mockResolvedValue(undefined),
  setMcpConnectionTestRoute: jest.fn(),
}));
jest.mock('../mcp/connection-status', () => ({
  getMcpServerHealth: jest.fn(),
  getMcpServerHealthGeneration: (): number => 0,
  recordMcpServerHealth: jest.fn((): boolean => false),
  clearMcpServerAuthHealthCache: jest.fn(),
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  refreshCodexSessionsAfterMcpOAuth: jest.fn(),
}));
jest.mock('../mcp/server-ref-rewrite-outcome', () => ({
  ...jest.requireActual<typeof McpRefRewriteOutcome>(
    '../mcp/server-ref-rewrite-outcome',
  ),
  inMcpRefRewritePhase: <T>(
    _phase: string,
    run: () => Promise<T>,
  ): Promise<T> => run(),
}));
jest.mock('../auth/provider-auth-state', () => ({
  getCachedClaudeAuthStatusObserved: (): Promise<{ authenticated: boolean }> =>
    Promise.resolve({ authenticated: false }),
  getCachedCodexAuthStatusObserved: (): Promise<{ authenticated: boolean }> =>
    Promise.resolve({ authenticated: false }),
}));
jest.mock('../agents/user-supplied-credential', () => ({
  hasUserSuppliedProviderCredential: (): boolean => false,
}));
jest.mock('../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
jest.mock('../lib/window-send', () => ({
  ...jest.requireActual<typeof WindowSend>('../lib/window-send'),
  sendToAllWindows: jest.fn(),
}));

import { CanopyClientError } from '@canopy/core-client';
import {
  DAEMON_LEASE_FENCED_MESSAGES,
  CanopyOperationError,
  type CanopyHandlerContext,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  MCP_ACCOUNT_REPLY_LIMITS,
} from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_MCP_SIGN_IN_MESSAGE,
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  MCP_SERVER_VAULT_SLOTS_KEY,
  readMcpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import { MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR } from '@canopy/core-runtime/node/execution-secrets';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';
import * as corePlatform from '@canopy/core-platform';
import {
  normalizeMcpServerFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import {
  cleanUpAfterFailedCancelledRemoval,
  removeCancelledConnection,
  type CancelledRemovalState,
  type CancelledRemovalSteps,
} from '../../shared/account-mcp-cancel-cleanup';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import * as daemonRuntimeClient from '../canopy-runtime/electron-daemon-runtime-client';
import * as mcpConnections from '../canopy-cloud/mcp-connections';
import type * as AccountCatalog from '../mcp/account-catalog';
import { accountMcpConnectionsChanged } from '../canopy-cloud/mcp-connections';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import {
  listInstalledAccountMcpConnections,
  removeAccountMcpConnectionOnMain,
} from '../mcp/account-mcp-main-route';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { createBackgroundCapabilityResolver } from '../services/background-capability-context';
import {
  DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS,
  disconnectAccountMcpConnectionOnRoute,
  getAccountMcpConnectionOnRoute,
  isMcpAccountRouteUnavailable,
  listAccountMcpConnectionsOnRoute,
  listAccountMcpConnectionsSend,
  listAccountMcpUpstreamToolsOnRoute,
  mainRouteRead,
  mainRouteWrite,
  removeAccountMcpConnectionOnRoute,
  removeAccountMcpConnectionSend,
  setAccountMcpConnectionToolsOnRoute,
} from '../lib/daemon-mcp-account-route';
import { registerIpcHandler } from '../ipc/register';
import { registerMcpServerHandlers } from '../ipc/mcp-servers';
import {
  isMcpServerReadRefusal,
  loadMcpServerIndexInDaemon,
  readMcpServerIndexFromDaemon,
} from '../lib/daemon-mcp-server-route';
import * as appErrorPolicy from '../ipc/app-error-policy';
import { toIpcRejection } from '../ipc/app-error-rejection';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import * as paths from '../lib/paths';
import { getMcpServerFilePath } from '../lib/paths';
import { noteMcpOAuthSeedAttempted } from '../mcp/oauth-seed-attempt';
import {
  dropAccountMcpReauthMarks,
  resendAccountMcpReauthMarks,
  unconfirmedAccountMcpReauthReport,
} from '../mcp/account-reauth-reports';
import {
  isAccountMcpReauthRequired,
  registerAccountMcpRouteStatus,
  removeAccountMcpRouteStatus,
  setAccountMcpRouteReauthRequired,
} from '../mcp/account-route-status';
import { CONTROLLER_SERVER_URL_CHANGED } from '@canopy/core-runtime/node/catalog/mcp-servers';
import type { HostBridge } from '../remote-control/host/bridge-window';
import { RemoteHostSession } from '../remote-control/host/host-session';
import { RemoteUploadStore } from '../remote-control/host/uploads';
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-control/remote-protocol';
import { RpcPeer, RpcPublicError } from '../remote-control/transport/rpc-peer';
import {
  flushRelay,
  InMemoryRelayHub,
} from '../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../remote-control/__tests__/session-pair';

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};
const SERVER_ID = 'c7082a';
const STORED = {
  url: 'https://svc:pa55word@mcp.example.invalid:8443/mcp?ref=main&token=t0k3n',
  authorizationUrl: 'https://auth.example.invalid/authorize?access_token=t0k3n',
  tokenUrl: 'https://tok3nuser:pa55word@auth.example.invalid/token',
};
const SECRETS = /pa55word|t0k3n|tok3nuser|h3ader/;
const TIMESTAMP = '2026-01-01T00:00:00.000Z';

function storedFile(urls: typeof STORED): McpServerFile {
  return {
    version: 1,
    server: {
      definition: {
        id: SERVER_ID,
        name: 'Fixture',
        description: '',
        type: 'http',
        url: urls.url,
        headers: { Authorization: 'Bearer h3ader' },
        oauth: {
          clientId: 'client',
          authorizationUrl: urls.authorizationUrl,
          tokenUrl: urls.tokenUrl,
        },
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      configs: [],
    },
  };
}

async function writeStored(file: McpServerFile): Promise<void> {
  const filename = getMcpServerFilePath(SERVER_ID);
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(file));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, key: string): Record<string, unknown> {
  const found = isRecord(value) ? value[key] : undefined;
  if (!isRecord(found)) throw new Error(`no ${key}`);
  return found;
}

async function readStored(): Promise<Record<string, unknown>> {
  const file: unknown = JSON.parse(
    await readFile(getMcpServerFilePath(SERVER_ID), 'utf8'),
  );
  return record(record(file, 'server'), 'definition');
}

const rejectionOf = (answer: Promise<unknown>): Promise<unknown> =>
  answer.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = jest
    .mocked(registerIpcHandler)
    .mock.calls.find(([name]) => name === channel)?.[1];
  if (!registered) throw new Error(`Missing ${channel} handler`);
  return (...args: unknown[]): unknown =>
    Reflect.apply(registered, undefined, args);
}

interface Harness {
  controller: RpcPeer;
  close: () => void;
}

async function harness(): Promise<Harness> {
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: async (channel: string, args: unknown[]): Promise<unknown> => {
      try {
        return await handler(channel)(
          { sender: { id: CONTROLLER_SENDER } },
          ...args,
        );
      } catch (error) {
        throw new RpcPublicError(
          error instanceof Error ? error.message : 'Remote call failed.',
        );
      }
    },
    post: (): void => undefined,
    onPush: (): (() => void) => (): void => undefined,
    onClosed: (): (() => void) => (): void => undefined,
    destroy: (): void => undefined,
  };
  const session = new RemoteHostSession({
    session: responder,
    kind: 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: { subscribe: (): (() => void) => (): void => undefined },
    uploads: new RemoteUploadStore(
      join(tmpdir(), 'mcp-controller-url-uploads'),
    ),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): boolean => true,
    version: VERSION,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
  });
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (): void => undefined,
  });
  await controller.request(REMOTE_METHODS.hello, { version: VERSION });
  await session.start();
  return {
    controller,
    close: (): void => {
      controller.close('closed');
      session.rpc.close('closed');
    },
  };
}

async function viaTunnel(channel: string, args: unknown[]): Promise<unknown> {
  const tunnel = await harness();
  try {
    return await tunnel.controller.request(REMOTE_METHODS.invoke, {
      channel,
      args,
    });
  } finally {
    tunnel.close();
  }
}

beforeAll(() => {
  registerMcpServerHandlers(() => null);
});

describe('device MCP config writes a paired controller sends while the background service is down (CAN-10242 W2b)', () => {
  let current: Harness | null = null;
  beforeEach(async () => {
    await writeStored(storedFile(STORED));
    current = await harness();
  });
  afterEach(() => {
    current?.close();
    current = null;
  });

  const invoke = (channel: string, args: unknown[]): Promise<unknown> => {
    if (!current) throw new Error('no harness');
    return current.controller.request(REMOTE_METHODS.invoke, { channel, args });
  };
  const refusal = (channel: string, args: unknown[]): Promise<string> =>
    invoke(channel, args).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
    );
  const storedBytes = (): Promise<string> =>
    readFile(getMcpServerFilePath(SERVER_ID), 'utf8');

  it('a save refuses with the outage across the tunnel and writes nothing', async () => {
    const before = await storedBytes();
    const view = await invoke(MCP_SERVER_CHANNELS.LOAD_SERVER, [SERVER_ID]);
    const server = record(view, 'server');
    await expect(
      refusal(MCP_SERVER_CHANNELS.SAVE_SERVER, [
        {
          ...server,
          definition: { ...record(server, 'definition'), name: 'Renamed' },
        },
      ]),
    ).resolves.toBe(daemonOutageError().message);
    expect(await storedBytes()).toBe(before);
  });

  it('a delete refuses with the outage across the tunnel and removes nothing', async () => {
    const before = await storedBytes();
    await expect(
      refusal(MCP_SERVER_CHANNELS.DELETE_SERVER, [SERVER_ID]),
    ).resolves.toBe(daemonOutageError().message);
    expect(await storedBytes()).toBe(before);
  });

  it('a reference retire refuses with the outage across the tunnel before any reference moves', async () => {
    const before = await storedBytes();
    const rewrite = jest.mocked(rewriteMcpServerRefs);
    rewrite.mockClear();
    const fingerprint = stableStringify(
      projectMcpServerData((await readServer(SERVER_ID)).server),
    );
    await expect(
      refusal(MCP_SERVER_CHANNELS.REWRITE_REFS, [
        {
          from: [{ serverId: SERVER_ID }],
          to: { serverId: 'c7082b', configId: 'c1' },
          retire: { serverId: SERVER_ID, fingerprint },
        },
      ]),
    ).resolves.toBe(daemonOutageError().message);
    expect(rewrite).not.toHaveBeenCalled();
    expect(await storedBytes()).toBe(before);
  });
});

import {
  CatalogMcpServerGetParamsSchema,
  CatalogMcpServerIndexListParamsSchema,
  CatalogMcpServerSaveParamsSchema,
  CatalogMcpServerSaveResultSchema,
} from '@canopy/protocol/canopy-core';
import { readdir } from 'node:fs/promises';
import { basename } from 'node:path';

function serverHandlerContext(requestId: string): CanopyHandlerContext {
  return {
    requestId,
    metadata: {},
    signal: new AbortController().signal,
    caller: {
      authorityId: 'local-desktop',
      interfaceKind: 'desktop' as const,
      clientInstanceId: 'electron-main:mcp-servers',
      principalId: 'local-desktop-user',
      grants: ['core.catalog.read' as const, 'core.catalog.write' as const],
    },
  };
}

describe("a saved MCP server's URLs a paired controller sends back, saved on the daemon (CAN-7082, CAN-10242)", () => {
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = serverHandlerContext('mcp-controller-url-save-golden');
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  async function overTheSocket<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? new CanopyClientError(error.payload)
        : error;
    }
  }

  const daemon = {
    query: jest.fn(
      (op: string, params: Record<string, unknown>): Promise<unknown> => {
        sent.push({ op, params });
        if (op === 'core.catalog.mcpServer.get')
          return overTheSocket(() =>
            handlers().queries[op](
              CatalogMcpServerGetParamsSchema.parse(params),
              handlerContext,
            ),
          );
        if (op === 'core.catalog.mcpServer.index.list')
          return overTheSocket(() =>
            handlers().queries[op](
              CatalogMcpServerIndexListParamsSchema.parse(params),
              handlerContext,
            ),
          );
        return Promise.reject(new Error(`unexpected ${op}`));
      },
    ),
    instruction: jest.fn(
      async (op: string, params: Record<string, unknown>): Promise<unknown> => {
        sent.push({ op, params });
        if (op !== 'core.catalog.mcpServer.save')
          throw new Error(`unexpected ${op}`);
        return CatalogMcpServerSaveResultSchema.parse(
          await overTheSocket(() =>
            handlers().instructions[op](
              CatalogMcpServerSaveParamsSchema.parse(params),
              handlerContext,
            ),
          ),
        );
      },
    ),
  };

  const savesSentBy = (): unknown[] =>
    sent
      .filter(({ op }) => op === 'core.catalog.mcpServer.save')
      .map(({ params }) => params.sender);

  let current: Harness | null = null;
  let spies: jest.SpyInstance[] = [];
  beforeEach(async () => {
    logged.length = 0;
    sent.length = 0;
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      jest.spyOn(console, name).mockImplementation(() => undefined),
    );
    const dataRoot = paths.getDataDir();
    const repository = new McpServerDiskRepository(dataRoot);
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      listStatusesForAccount: jest.fn(),
      recordReportedHealth: jest.fn(),
      loadIndex: () => repository.loadIndexWithUrlBackfill(),
      loadServer: (serverId) => repository.loadServerView(serverId),
      saveServer: (params, signal) => repository.saveServer(params, signal),
      deleteServer: jest.fn(),
      planDelete: jest.fn(),
      setConfigEnabled: jest.fn(),
      checkHealth: jest.fn(),
      testConnection: jest.fn(),
      getTools: jest.fn(),
      listDetected: jest.fn(),
      transportDigest: jest.fn(),
    });
    const daemonSpies: jest.SpyInstance[] = [
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin'),
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          getHold: () => 'none',
          noteFallback: jest.fn(),
          setConsumerEnabled: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local-desktop',
          canonicalDataRoot: dataRoot,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: { has: (): boolean => true },
              query: daemon.query,
              instruction: daemon.instruction,
            },
          }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    ];
    spies.push(...daemonSpies);
    await writeStored(storedFile(STORED));
    current = await harness();
  });
  afterEach(() => {
    current?.close();
    current = null;
    for (const spy of spies) spy.mockRestore();
    daemonHandlers = null;
  });

  const invoke = (channel: string, args: unknown[]): Promise<unknown> => {
    if (!current) throw new Error('no harness');
    return current.controller.request(REMOTE_METHODS.invoke, { channel, args });
  };

  async function loaded(
    change: (definition: Record<string, unknown>) => Record<string, unknown> = (
      definition,
    ) => definition,
  ): Promise<unknown> {
    const view = await invoke(MCP_SERVER_CHANNELS.LOAD_SERVER, [SERVER_ID]);
    expect(JSON.stringify(view)).not.toMatch(SECRETS);
    const server = record(view, 'server');
    return { ...server, definition: change(record(server, 'definition')) };
  }

  function everythingLogged(): string {
    const calls: unknown[] = spies.map((spy): unknown => spy.mock.calls);
    return JSON.stringify([...logged, ...calls]);
  }

  const SUBMITTED = 'n3w';

  async function savedFiles(): Promise<Map<string, string>> {
    const dir = dirname(getMcpServerFilePath(SERVER_ID));
    expect(dirname(paths.getMcpServersIndexFilePath())).toBe(dir);
    const names = (await readdir(dir)).sort();
    return new Map(
      await Promise.all(
        names.map(
          async (name) =>
            [name, await readFile(join(dir, name), 'utf8')] as const,
        ),
      ),
    );
  }

  const changedFiles = (
    before: Map<string, string>,
    after: Map<string, string>,
  ): string[] =>
    [...new Set([...before.keys(), ...after.keys()])].filter(
      (name) => before.get(name) !== after.get(name),
    );

  it('keeps every stored URL byte for byte when the daemon saves the server the controller sent back unchanged', async () => {
    const view = await loaded();
    expect(record(view, 'definition')).toMatchObject({
      url: 'https://mcp.example.invalid:8443/mcp?ref=main',
      oauth: {
        authorizationUrl: 'https://auth.example.invalid/authorize',
        tokenUrl: 'https://auth.example.invalid/token',
      },
    });
    const saved = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [view]);
    expect(savesSentBy()).toEqual(['controller']);
    expect(JSON.stringify(saved)).not.toMatch(SECRETS);
    expect(await readStored()).toMatchObject({
      url: STORED.url,
      headers: { Authorization: 'Bearer h3ader' },
      oauth: {
        authorizationUrl: STORED.authorizationUrl,
        tokenUrl: STORED.tokenUrl,
      },
    });
    expect(everythingLogged()).not.toMatch(SECRETS);
  });

  it('refuses on the daemon a changed URL or endpoint, leaving the stored server as it was, with no credential in the error or logs', async () => {
    const changes: ReadonlyArray<readonly [string, string]> = [
      ...[
        'https://other.example.invalid:8443/mcp?ref=main',
        'https://MCP.example.invalid:8443/mcp?ref=main',
        'https://mcp.example.invalid/mcp?ref=main',
        'https://mcp.example.invalid:443/mcp?ref=main',
        'http://mcp.example.invalid:8443/mcp?ref=main',
        'https://mcp.example.invalid:8443/mcp/?ref=main',
        'https://mcp.example.invalid:8443/other?ref=main',
        'https://mcp.example.invalid:8443/mcp?ref=dev',
      ].map((url): readonly [string, string] => ['url', url]),
      ['authorizationUrl', 'https://other.example.invalid/authorize'],
      ['tokenUrl', 'https://auth.example.invalid/token2'],
    ];
    const pieces = (url: string): string[] => {
      const parsed = new URL(url);
      return [
        url,
        parsed.host,
        parsed.pathname,
        ...[...parsed.searchParams.values()],
      ].filter((piece) => piece.length > 1);
    };
    const storedPieces = Object.values(STORED).flatMap(pieces);
    const outcomes: unknown[] = [];
    for (const [field, sent] of changes) {
      const server = await loaded((definition) =>
        field === 'url'
          ? { ...definition, url: sent }
          : {
              ...definition,
              oauth: { ...record(definition, 'oauth'), [field]: sent },
            },
      );
      const before = await savedFiles();
      expect([...before.keys()]).toEqual(
        expect.arrayContaining([
          basename(getMcpServerFilePath(SERVER_ID)),
          basename(paths.getMcpServersIndexFilePath()),
        ]),
      );
      const error = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
        server,
      ]).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      const texts =
        error instanceof Error
          ? [error.message, String(error), JSON.stringify(error)]
          : [];
      outcomes.push({
        field,
        sent,
        refusal: error instanceof Error ? error.message : 'saved',
        quoted: [...pieces(sent), ...storedPieces].filter((piece) =>
          texts.some((text) => text.includes(piece)),
        ),
        secretQuoted: texts.some((text) => SECRETS.test(text)),
        stored: await readStored(),
        changedFiles: changedFiles(before, await savedFiles()),
      });
      await writeStored(storedFile(STORED));
    }
    expect(outcomes).toEqual(
      changes.map(([field, sent]) => ({
        field,
        sent,
        refusal: CONTROLLER_SERVER_URL_CHANGED,
        quoted: [],
        secretQuoted: false,
        stored: storedFile(STORED).server.definition,
        changedFiles: [],
      })),
    );
    expect(savesSentBy()).toEqual(changes.map(() => 'controller'));
    expect(everythingLogged()).not.toMatch(SECRETS);
  });

  it('stores on the daemon a URL whose credential the controller typed exactly as sent', async () => {
    const url = `https://other.example.invalid/mcp?token=${SUBMITTED}`;
    const saved = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
      await loaded((definition) => ({
        ...definition,
        url,
        headers: { Authorization: `Bearer ${SUBMITTED}` },
      })),
    ]);
    expect(savesSentBy()).toEqual(['controller']);
    expect(JSON.stringify(saved)).not.toMatch(SECRETS);
    expect(JSON.stringify(saved)).not.toContain(SUBMITTED);
    const stored = await readStored();
    expect(stored.url).toBe(url);
    expect(JSON.stringify(stored.url)).not.toMatch(SECRETS);
    expect(everythingLogged()).not.toMatch(SECRETS);
    expect(everythingLogged()).not.toContain(SUBMITTED);
  });

  it('keeps on the daemon a stored endpoint the controller got as empty and its form left out', async () => {
    const failClosed = {
      ...STORED,
      authorizationUrl: 'https://auth.example.invalid:8443/authorize@v2',
      tokenUrl: 'https://auth.example.invalid:8443/token@v2',
    };
    const file = storedFile(failClosed);
    await writeStored({
      ...file,
      server: {
        ...file.server,
        definition: { ...file.server.definition, headers: undefined },
      },
    });
    const saved = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
      await loaded((definition) => {
        const oauth = record(definition, 'oauth');
        expect(oauth).toMatchObject({ authorizationUrl: '', tokenUrl: '' });
        return {
          ...definition,
          description: 'An unrelated edit',
          oauth: Object.fromEntries(
            Object.entries(oauth).filter(
              ([key]) => key !== 'authorizationUrl' && key !== 'tokenUrl',
            ),
          ),
        };
      }),
    ]);
    expect(savesSentBy()).toEqual(['controller']);
    expect(JSON.stringify(saved)).not.toMatch(SECRETS);
    const stored = await readStored();
    expect(stored.description).toBe('An unrelated edit');
    expect(stored.url).toBe(STORED.url);
    expect(stored.oauth).toEqual(
      storedFile(failClosed).server.definition.oauth,
    );
    expect(everythingLogged()).not.toMatch(SECRETS);
  });

  it('stores on the daemon plain edits to a URL that held no credential as sent', async () => {
    await writeStored(
      storedFile({
        ...STORED,
        url: 'https://mcp.example.invalid/mcp',
      }),
    );
    const saved = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
      await loaded((definition) => ({
        ...definition,
        url: 'https://moved.example.invalid/mcp',
        headers: { Authorization: `Bearer ${SUBMITTED}` },
      })),
    ]);
    expect(savesSentBy()).toEqual(['controller']);
    expect(JSON.stringify(saved)).not.toMatch(SECRETS);
    expect(JSON.stringify(saved)).not.toContain(SUBMITTED);
    expect((await readStored()).url).toBe('https://moved.example.invalid/mcp');
    expect(everythingLogged()).not.toMatch(SECRETS);
    expect(everythingLogged()).not.toContain(SUBMITTED);
  });

  it("sends a local window's save to the daemon as local, which stores it as sent, including removing a credential", async () => {
    const load = handler(MCP_SERVER_CHANNELS.LOAD_SERVER);
    const save = handler(MCP_SERVER_CHANNELS.SAVE_SERVER);
    const local = { sender: { id: 1 } };
    const view = await load(local, SERVER_ID);
    const server = record(view, 'server');
    expect(record(server, 'definition')).toMatchObject({
      url: STORED.url,
      oauth: {
        authorizationUrl: STORED.authorizationUrl,
        tokenUrl: STORED.tokenUrl,
      },
    });
    await save(local, server);
    expect(await readStored()).toMatchObject({
      url: STORED.url,
      oauth: {
        authorizationUrl: STORED.authorizationUrl,
        tokenUrl: STORED.tokenUrl,
      },
    });
    await save(local, {
      ...server,
      definition: {
        ...record(server, 'definition'),
        url: 'https://mcp.example.invalid:8443/mcp',
      },
    });
    expect(savesSentBy()).toEqual(['local', 'local']);
    expect((await readStored()).url).toBe(
      'https://mcp.example.invalid:8443/mcp',
    );
  });
});

function installDialogDom(): void {
  let dom: JSDOM | undefined;
  const domGlobals: string[] = [];
  beforeAll(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (
        key in globalThis &&
        (key !== 'window' || Reflect.get(globalThis, key) !== undefined)
      )
        continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    for (const key of domGlobals.splice(0))
      Reflect.deleteProperty(globalThis, key);
    dom?.window.close();
    dom = undefined;
  });
}

type Stub = (...args: unknown[]) => unknown;
function stubApi(overrides: Record<string, Stub>): unknown {
  return new Proxy(
    {},
    {
      get: (_target, prop: string | symbol): unknown => {
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        return overrides[prop] ?? ((): Promise<unknown> => Promise.resolve());
      },
    },
  );
}

describe("a failed MCP reference rewrite in the MCP server dialog's move to this device (CAN-8603)", () => {
  const SHOWN =
    "Error invoking remote method 'mcp-servers:rewrite-refs': Couldn't move every project and chat to the new MCP server.";
  const now = '2026-12-04T00:00:00.000Z';

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let instrumentation: typeof DesktopInstrumentationClient;
  let uiLib: typeof UiSharedLib;
  let tab: typeof McpServersTab;
  let ipcAppError: typeof IpcAppError;
  installDialogDom();
  beforeAll(async () => {
    react = await import('react');
    reactDom = await import('react-dom/client');
    instrumentation = await import('@canopy/desktop-instrumentation/client');
    uiLib = await import('@canopy/ui-shared/lib');
    tab = await import('../../renderer/src/components/pages/McpServersTab');
    ipcAppError = await import('../../renderer/src/lib/ipc-app-error');
  });

  const connection: NonNullable<
    Parameters<typeof McpServersTab.McpServerDialog>[0]['accountConnection']
  > = {
    id: 'conn-1',
    serverKey: 'custom-abc',
    configId: 'default',
    displayName: 'Move probe',
    status: 'CONNECTED',
    routeId: 'route-1',
    enabledTools: null,
    kind: 'CUSTOM',
    upstreamHost: 'example.com',
    hasExtraHeaders: false,
  };
  const deviceServer = {
    definition: {
      id: 'dev-1',
      name: 'Move probe',
      type: 'http',
      url: 'https://example.com/mcp',
      headers: {},
    },
    configs: [
      {
        id: 'default',
        name: 'Default',
        description: '',
        enabled: true,
        envVars: {},
        extraArgs: [],
        extraHeaders: {},
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
  const failingRewrite = jest.fn((): Promise<unknown> =>
    Promise.reject(new Error(SHOWN)),
  );

  function bytes(length: number): Uint8Array {
    return new Uint8Array(length).fill(7);
  }

  function install(): void {
    const recorded: AppError = {
      ...createAppError('external.mcp_refs_move_incomplete', {
        source: 'ipc:mcp-servers:rewrite-refs',
        randomBytes: bytes,
      }),
      recordedBy: 'desktop-main',
    };
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: stubApi({
        loadCanopyCloudAccount: () =>
          Promise.resolve({
            read: 'ok',
            hasApiKey: true,
            authMode: 'oauth',
            credentialSource: 'oauth',
            capabilities: [],
            account: { id: 'acct-1', email: 'a@example.com', name: 'A' },
          }),
        loadPreferences: () => Promise.resolve({}),
      }),
    });
    Object.defineProperty(window, 'appErrors', {
      configurable: true,
      value: {
        resolve: (message: string): unknown =>
          message === SHOWN ? recorded : undefined,
        resolveOperationFailure: (message: string): unknown =>
          message === SHOWN
            ? {
                status: 'unavailable',
                code: 'core.catalog.mcpServer.rewriteIncomplete',
                retry: { kind: 'never' },
                effects: 'unknown',
              }
            : undefined,
      },
    });
    Object.defineProperty(window, 'mcpServers', {
      configurable: true,
      value: stubApi({
        rewriteServerRefs: failingRewrite,
        saveServer: () => Promise.resolve({ server: deviceServer }),
        loadServer: () => Promise.resolve({ server: deviceServer }),
        loadIndex: () => Promise.resolve({ servers: [] }),
        listAccountConnections: () => Promise.resolve([]),
      }),
    });
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 15; i++)
      await react.act(async () => {
        await Promise.resolve();
      });
  }

  it('a failed move sends one rewrite and never reports the recorded error twice', async () => {
    install();
    const host = document.createElement('div');
    document.body.append(host);
    const root = reactDom.createRoot(host);
    const disposeResolver = instrumentation.setClientAppErrorResolver(
      ipcAppError.resolveIpcAppError,
    );
    const records: AppErrorRecord[] = [];
    const handler = createAppErrorHandler({
      sinks: [(record): void => void records.push(record)],
      host: 'desktop-renderer',
      appVersion: '1.0.0',
      randomBytes: bytes,
    });
    const recorder = createSurfacedErrorRecorder({
      report: (value, options) => handler.report(value, options),
      recordsMessageText: false,
    });
    const disposeRecorder = uiLib.setSurfacedErrorRecorder((input) =>
      recorder.record(input),
    );

    try {
      react.act(() =>
        root.render(
          react.createElement(tab.McpServerDialog, {
            serverId: null,
            accountConnection: connection,
            entryAction: 'move-to-device',
            onClose: () => undefined,
            onSaved: () => Promise.resolve(),
          }),
        ),
      );
      await settle();
      const confirm = document.querySelector<HTMLButtonElement>(
        '[data-testid="mcp-move-to-device-confirm"]',
      );
      react.act(() => confirm?.click());
      await settle();
      expect(failingRewrite).toHaveBeenCalledTimes(1);
      expect(records).toHaveLength(0);
    } finally {
      react.act(() => root.unmount());
      host.remove();
      disposeRecorder();
      recorder.dispose();
      handler.dispose();
      disposeResolver();
    }
  });

  describe('outside the dialog (CAN-9911)', () => {
    let operations: typeof McpManagementOperations;
    let failures: typeof ActionFailureStore;
    let rewrite: jest.Mock<Promise<unknown>, [unknown]>;
    let stored: { definition: { id: string; httpAuthHandler?: string } };

    beforeEach(async () => {
      operations =
        await import('../../renderer/src/components/mcp/mcpManagementOperations');
      failures = await import('../../renderer/src/stores/actionFailureStore');
      failures.resetActionFailures();
      install();
      stored = deviceServer;
      rewrite = jest
        .fn<Promise<unknown>, [unknown]>()
        .mockRejectedValue(new Error(SHOWN));
      Object.defineProperty(window, 'mcpServers', {
        configurable: true,
        value: stubApi({
          rewriteServerRefs: rewrite,
          saveServer: (data) => {
            stored = data as typeof stored;
            return Promise.resolve({ server: data });
          },
          loadServer: () => Promise.resolve({ server: stored }),
        }),
      });
    });
    afterEach(() => failures.resetActionFailures());

    const shown = (): ReturnType<
      (typeof ActionFailureStore)['useActionFailureStore']['getState']
    >['failures'][string] =>
      failures.useActionFailureStore.getState().failures['page:customize'];
    const retry = async (): Promise<void> => {
      const failure = shown();
      if (!failure?.retry) throw new Error('No retry is offered');
      await failures.retryActionFailure('page:customize', failure.seq);
    };
    const moveToAccount = (cancels: boolean): Promise<void> =>
      operations.promoteCustomMcpServer(
        { id: 'dev-1', name: 'Move probe' } as never,
        { expectedAccountId: 'acct-1' },
        {
          connect: async (
            _key: unknown,
            _config: unknown,
            options: Record<
              'onStarted' | 'onCancelled',
              (started: unknown) => Promise<void>
            >,
          ): Promise<void> => {
            await options.onStarted(connection);
            if (cancels) await options.onCancelled(connection);
          },
        } as never,
        () => undefined,
      );

    it.each([
      [false, 'custom-abc'],
      [true, 'dev-1'],
    ])(
      'shows chats left on the other server (cancelled: %s) and a retry moves them',
      async (cancels, serverId) => {
        await moveToAccount(cancels);
        const [failed] = rewrite.mock.calls.at(-1) ?? [];
        expect(failed).toMatchObject({ to: { serverId } });

        rewrite.mockResolvedValue({});
        await retry();
        expect(rewrite.mock.calls.at(-1)).toEqual([failed]);
        expect(shown()).toBeUndefined();
      },
    );

    it('does not retry a move after the server went back to this device', async () => {
      await moveToAccount(false);
      stored = deviceServer;
      const sent = rewrite.mock.calls.length;
      await retry();
      expect(rewrite).toHaveBeenCalledTimes(sent);
      expect(shown()?.retry).toBeUndefined();
    });

    describe('a marketplace whose removal left saved choices behind', () => {
      const ID = 'acme/plugins';
      const removal = {
        marketplace: null,
        removedProviders: ['claude'],
        providerOutcomes: {
          claude: { removed: true, alreadyAbsent: false },
          codex: { removed: false, alreadyAbsent: true },
        },
      };
      let listed: string[];
      let choices: string[];
      let listReads: jest.Mock;
      let removeMarketplace: jest.Mock;

      beforeEach(async () => {
        listed = [ID];
        choices = [ID, 'other/plugins'];
        listReads = jest.fn(() =>
          Promise.resolve({
            success: true,
            data: { marketplaces: listed.map((id) => ({ id })) },
          }),
        );
        removeMarketplace = jest.fn((id: string) => {
          listed = listed.filter((entry) => entry !== id);
          choices = choices.filter((entry) => entry !== id);
          return Promise.resolve({ success: true, data: removal });
        });
        removeMarketplace.mockImplementationOnce((id: string) => {
          listed = listed.filter((entry) => entry !== id);
          return Promise.resolve({
            success: true,
            data: { ...removal, selectionsIncomplete: true },
          });
        });
        const { createIpcMarketplaceSourcesClient } =
          await import('../../renderer/src/client/ipc-marketplace-sources-client');
        const client = createIpcMarketplaceSourcesClient(
          { removeMarketplace, loadMarketplaces: listReads } as never,
          { remove: () => undefined } as never,
        );
        await expect(client.remove(ID)).resolves.toEqual({ removed: true });
      });

      it('is shown, and a retry finishes the cleanup', async () => {
        await retry();
        expect(removeMarketplace.mock.calls).toEqual([[ID], [ID]]);
        expect(choices).toEqual(['other/plugins']);
        expect(shown()).toBeUndefined();
      });

      it('stays with its saved choices when it was added back before the retry, and the notice says so', async () => {
        listed = [ID];
        await retry();
        expect(removeMarketplace).toHaveBeenCalledTimes(1);
        expect(listed).toEqual([ID]);
        expect(choices).toEqual([ID, 'other/plugins']);
        expect(shown()?.retry).toBeUndefined();
      });

      it('is left alone, with the retry still offered, while the current marketplaces cannot be read', async () => {
        listReads.mockResolvedValueOnce({ success: false, error: 'offline' });
        await retry();
        expect(removeMarketplace).toHaveBeenCalledTimes(1);
        await retry();
        expect(choices).toEqual(['other/plugins']);
        expect(shown()).toBeUndefined();
      });
    });
  });
});

function mountAccountActions(
  react: typeof ReactModule,
  reactDom: typeof ReactDomClient,
  hooks: typeof UseAccountMcpActions,
): {
  actions: () => ReturnType<typeof hooks.useAccountMcpActions>;
  unmount: () => void;
} {
  let current: ReturnType<typeof hooks.useAccountMcpActions> | undefined;
  const Probe = (): null => {
    current = hooks.useAccountMcpActions(() => Promise.resolve());
    return null;
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = reactDom.createRoot(host);
  react.act(() => {
    root.render(react.createElement(Probe));
  });
  return {
    actions: () => {
      if (!current) throw new Error('hook not mounted');
      return current;
    },
    unmount: () => {
      react.act(() => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, 'mcpServers');
      Reflect.deleteProperty(window, 'api');
    },
  };
}

function accountsAvailable(): void {
  jest
    .spyOn(
      jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
        '../mcp/account-catalog',
      ),
      'accountMcpConnectionsAvailable',
    )
    .mockReturnValue(true);
}
function filesContext(): jest.SpyInstance {
  return jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: '/data/root',
    });
}
describe('CAN-3166 S12 MCP account ops on the daemon route', () => {
  const WINDOW_SENDER = 42;
  const admissionIdentity = jest.fn<Promise<string | undefined>, []>();
  const noteFallback = jest.fn();
  const setConsumerEnabled = jest.fn();
  const manifest = { has: (): boolean => true };
  const CONNECTION = {
    id: 'conn-1',
    serverKey: 'sk',
    configId: 'cfg',
    displayName: 'C1',
    status: 'CONNECTED',
    routeId: 'r1',
    enabledTools: null,
    kind: 'CURATED',
  } as const;

  function expectDaemonCall(
    fn: jest.Mock<
      Promise<unknown>,
      [string, unknown, { readonly signal?: AbortSignal }?]
    >,
    op: string,
    params: unknown,
  ): void {
    expect(fn).toHaveBeenCalledTimes(1);
    const call = fn.mock.calls[0];
    expect(call?.[0]).toBe(op);
    const sent = call?.[1];
    const meta =
      typeof sent === 'object' && sent !== null && '_meta' in sent
        ? sent._meta
        : undefined;
    const deadlineAt =
      typeof meta === 'object' && meta !== null && 'deadlineAt' in meta
        ? meta.deadlineAt
        : undefined;
    expect(typeof deadlineAt).toBe('string');
    const expected =
      typeof params === 'object' &&
      params !== null &&
      '_meta' in params &&
      typeof params._meta === 'object' &&
      params._meta !== null
        ? { ...params, _meta: { ...params._meta, deadlineAt } }
        : params;
    expect(sent).toEqual(expected);
    expect(call?.[2]?.signal).toBeInstanceOf(AbortSignal);
  }

  function session(
    sends: { query?: jest.Mock; instruction?: jest.Mock },
    signal: AbortSignal = new AbortController().signal,
    has: () => boolean = manifest.has,
  ): jest.Mock {
    const get = jest.fn().mockResolvedValue({
      client: {
        signal,
        manifest: { has },
        query: sends.query ?? jest.fn(),
        instruction: sends.instruction ?? jest.fn(),
      },
    });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({ get } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    return get;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    noteFallback.mockReset();
    setConsumerEnabled.mockReset();
    admissionIdentity.mockReset().mockResolvedValue('account-generation-1');
    jest
      .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
      .mockReturnValue({ admissionIdentity, admissionRefused: () => true });
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => false,
        noteFallback,
        setConsumerEnabled,
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data/root');
  });

  it('runs every op in process for main or a remote-bridge window without contacting the daemon', async () => {
    const context = filesContext();
    const inProcess = jest.fn().mockResolvedValue(CONNECTION);
    await expect(
      getAccountMcpConnectionOnRoute('conn-1', undefined, inProcess),
    ).resolves.toBe(CONNECTION);
    const removal = jest.fn().mockResolvedValue({ removed: true });
    await expect(
      removeAccountMcpConnectionOnRoute('conn-1', {}, undefined, removal),
    ).resolves.toEqual({ removed: true });
    expect(context).not.toHaveBeenCalled();
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(removal).toHaveBeenCalledTimes(1);
  });

  it('routes a local window IPC read to the daemon and a remote-bridge window in process', async () => {
    accountsAvailable();
    filesContext();
    const query = jest
      .fn<
        Promise<unknown>,
        [string, unknown, { readonly signal?: AbortSignal }?]
      >()
      .mockResolvedValue(CONNECTION);
    session({ query });
    const inProcess = jest.fn().mockResolvedValue({ ...CONNECTION, id: 'own' });
    jest
      .requireMock<{
        getAccountMcpConnection: jest.Mock;
      }>('../canopy-cloud/mcp-connections')
      .getAccountMcpConnection.mockImplementation(inProcess);
    registerMcpServerHandlers(() => null);
    const getAccount = handler(MCP_SERVER_CHANNELS.GET_ACCOUNT);
    await expect(
      getAccount({ sender: { id: WINDOW_SENDER } }, 'conn-1'),
    ).resolves.toMatchObject({ id: 'conn-1', status: 'CONNECTED' });
    expectDaemonCall(query, 'core.catalog.mcpAccount.get', {
      id: 'conn-1',
      _meta: { expectedCloudAccountId: 'account-1' },
    });
    expect(inProcess).not.toHaveBeenCalled();
    await expect(
      getAccount({ sender: { id: CONTROLLER_SENDER } }, 'conn-1'),
    ).resolves.toMatchObject({ id: 'own' });
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("renews main's account cache after a list on either path, without a second in-process fetch", async () => {
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    accountsAvailable();
    filesContext();
    const cloud = jest.requireMock<{
      invalidateAccountMcpConnections: jest.Mock;
      listAccountMcpConnections: jest.Mock;
    }>('../canopy-cloud/mcp-connections');
    cloud.listAccountMcpConnections.mockResolvedValue([]);
    const query = jest.fn().mockResolvedValue({ connections: [] });
    session({ query });
    registerMcpServerHandlers(() => null);
    const list = handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS);
    await expect(list({ sender: { id: WINDOW_SENDER } })).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(cloud.invalidateAccountMcpConnections).toHaveBeenCalledTimes(1);
    expect(cloud.listAccountMcpConnections).toHaveBeenCalledTimes(1);
    await expect(list({ sender: { id: CONTROLLER_SENDER } })).resolves.toEqual(
      [],
    );
    expect(cloud.invalidateAccountMcpConnections).toHaveBeenCalledTimes(2);
    expect(cloud.listAccountMcpConnections).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('refuses a daemon-served list when the account switched while main renewed its cache', async () => {
    accountsAvailable();
    filesContext();
    const store = jest.requireMock<{
      peekCanopyCloudAccountId: jest.Mock;
    }>('../lib/canopy-cloud-account-store');
    const cloud = jest.requireMock<{
      listAccountMcpConnections: jest.Mock;
    }>('../canopy-cloud/mcp-connections');
    cloud.listAccountMcpConnections.mockImplementation(() => {
      store.peekCanopyCloudAccountId.mockReturnValue('account-2');
      return Promise.reject(new Error('account-changed'));
    });
    session({ query: jest.fn().mockResolvedValue({ connections: [] }) });
    registerMcpServerHandlers(() => null);
    try {
      await expect(
        handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS)({
          sender: { id: WINDOW_SENDER },
        }),
      ).rejects.toMatchObject({ code: 'account-changed' });
    } finally {
      store.peekCanopyCloudAccountId.mockReturnValue('account-1');
      cloud.listAccountMcpConnections.mockResolvedValue([]);
    }
  });

  it('asks for least-privilege grants per op kind', async () => {
    filesContext();
    const get = session({
      query: jest.fn().mockResolvedValue({ connections: [] }),
      instruction: jest.fn().mockResolvedValue({}),
    });
    await expect(
      listAccountMcpConnectionsOnRoute(WINDOW_SENDER, jest.fn()),
    ).resolves.toEqual([]);
    await disconnectAccountMcpConnectionOnRoute(
      'conn-1',
      WINDOW_SENDER,
      jest.fn(),
    );
    const requested = get.mock.calls.map(
      (call: unknown[]) => (call[0] as { grants: readonly string[] }).grants,
    );
    expect(requested).toEqual([
      [CATALOG_GRANTS.mcpAccountRead],
      [CATALOG_GRANTS.mcpAccountWrite],
    ]);
  });

  it('restores the reauthentication sentinel from the daemon protocol outcome', async () => {
    filesContext();
    session({
      query: jest.fn().mockRejectedValue(
        new CanopyClientError({
          kind: 'invalid_argument',
          code: 'core.catalog.mcpAccount.reauthRequired',
          message: 'MCP connection requires reauthentication.',
          retry: { kind: 'never' },
        }),
      ),
    });
    await expect(
      listAccountMcpUpstreamToolsOnRoute('conn-1', WINDOW_SENDER, jest.fn()),
    ).rejects.toThrow(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
  });

  it("keeps main's own upstream-tools errors, including the sentinel, unchanged", async () => {
    const sentinel = new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
    await expect(
      listAccountMcpUpstreamToolsOnRoute('conn-1', undefined, () =>
        Promise.reject(sentinel),
      ),
    ).rejects.toBe(sentinel);
    const other = new Error('upstream-500');
    await expect(
      listAccountMcpUpstreamToolsOnRoute('conn-1', undefined, () =>
        Promise.reject(other),
      ),
    ).rejects.toBe(other);
  });

  it('refuses unavailable when daemon host context setup rejects', async () => {
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockRejectedValue(new Error('daemon socket dir missing'));
    const inProcess = jest.fn().mockResolvedValue(CONNECTION);
    await expect(
      getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(inProcess).not.toHaveBeenCalled();
    expect(noteFallback).toHaveBeenCalledWith(
      'mcp_account_route',
      'host_unavailable',
    );
    expect(setConsumerEnabled).toHaveBeenCalledWith('mcp_account_route', true);
  });

  it('presents a latched refusal of every account window op as the service outage through its registered IPC handler (CAN-9913 7.11ap)', async () => {
    accountsAvailable();
    const context = filesContext();
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => true,
        noteFallback,
        setConsumerEnabled,
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    const cloud = jest.requireMock<{ getAccountMcpConnection: jest.Mock }>(
      '../canopy-cloud/mcp-connections',
    );
    registerMcpServerHandlers(() => null);
    const calls: readonly [string, readonly unknown[]][] = [
      [MCP_SERVER_CHANNELS.GET_ACCOUNT, ['conn-1']],
      [MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS, []],
      [MCP_SERVER_CHANNELS.LIST_ACCOUNT_UPSTREAM_TOOLS, ['conn-1']],
      [MCP_SERVER_CHANNELS.REMOVE_ACCOUNT, ['conn-1', {}]],
      [MCP_SERVER_CHANNELS.DISCONNECT_ACCOUNT, ['conn-1']],
      [MCP_SERVER_CHANNELS.SET_ACCOUNT_TOOLS, ['conn-1', null]],
    ];
    for (const [channel, args] of calls) {
      const thrown = await Promise.resolve(
        handler(channel)({ sender: { id: WINDOW_SENDER } }, ...args),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([channel, thrown === undefined]).toEqual([channel, false]);
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect([channel, decoded?.appError]).toMatchObject([
        channel,
        {
          code: 'external.service_unavailable',
          kind: 'external',
          detail: { message: 'external.service_unavailable' },
        },
      ]);
      expect(decoded?.operationFailure).toMatchObject({
        status: 'unavailable',
        retry: { kind: 'never' },
      });
      expect(decoded?.operationFailure).not.toHaveProperty('code');
      expect(decoded?.legacy).not.toMatch(
        /reload|restart|something went wrong|sign in/i,
      );
    }
    expect(context).not.toHaveBeenCalled();
    expect(cloud.getAccountMcpConnection).not.toHaveBeenCalled();
  });

  it('presents a write lost after the send with its uncertain-write code and fixed refresh-first copy through its registered IPC handler (CAN-9913 7.11ap)', async () => {
    accountsAvailable();
    filesContext();
    const controller = new AbortController();
    session(
      {
        instruction: jest.fn().mockImplementation(() => {
          controller.abort();
          return Promise.reject(new Error('socket closed'));
        }),
      },
      controller.signal,
    );
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    registerMcpServerHandlers(() => null);
    const calls: readonly [string, readonly unknown[]][] = [
      [MCP_SERVER_CHANNELS.REMOVE_ACCOUNT, ['conn-1', {}]],
      [MCP_SERVER_CHANNELS.DISCONNECT_ACCOUNT, ['conn-1']],
      [MCP_SERVER_CHANNELS.SET_ACCOUNT_TOOLS, ['conn-1', null]],
    ];
    for (const [channel, args] of calls) {
      const thrown = await Promise.resolve(
        handler(channel)({ sender: { id: WINDOW_SENDER } }, ...args),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect([channel, decoded?.operationFailure]).toMatchObject([
        channel,
        {
          status: 'unavailable',
          code: 'core.catalog.mcpAccount.daemonUnavailable',
          retry: { kind: 'never' },
        },
      ]);
      expect([channel, decoded?.appError]).toMatchObject([
        channel,
        {
          copy: {
            title: 'The change may have completed.',
            description: 'Refresh to check before you try again.',
          },
        },
      ]);
      expect(decoded?.legacy).toContain('The change may have completed.');
      expect(decoded?.legacy).not.toMatch(/something went wrong|reload/i);
    }
  });

  it('refuses a write unavailable when daemon session acquisition rejects (nothing was sent)', async () => {
    filesContext();
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    const inProcess = jest.fn().mockResolvedValue({ removed: true });
    await expect(
      removeAccountMcpConnectionOnRoute('conn-1', {}, WINDOW_SENDER, inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(inProcess).not.toHaveBeenCalled();
    expect(noteFallback).toHaveBeenCalledWith(
      'mcp_account_route',
      'connection_lost',
    );
  });

  it('answers typed unavailable (never replays) when the session closes mid-instruction', async () => {
    filesContext();
    const controller = new AbortController();
    const instruction = jest.fn().mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error('socket closed'));
    });
    session({ instruction }, controller.signal);
    const inProcess = jest.fn();
    await expect(
      setAccountMcpConnectionToolsOnRoute(
        'conn-1',
        null,
        WINDOW_SENDER,
        inProcess,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.catalog.mcpAccount.daemonUnavailable',
        retry: { kind: 'never' },
      },
    });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();
    expect(noteFallback).not.toHaveBeenCalled();
  });

  it('refuses a read unavailable when the session closes mid-request', async () => {
    filesContext();
    const controller = new AbortController();
    session(
      {
        query: jest.fn().mockImplementation(() => {
          controller.abort();
          return Promise.reject(new Error('socket closed'));
        }),
      },
      controller.signal,
    );
    const inProcess = jest.fn().mockResolvedValue([]);
    await expect(
      listAccountMcpConnectionsOnRoute(WINDOW_SENDER, inProcess),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(noteFallback).toHaveBeenCalledWith(
      'mcp_account_route',
      'connection_lost',
    );
  });

  it.each(['capability_unavailable', 'not_found'] as const)(
    'surfaces a bare %s on an instruction without replaying it',
    async (kind) => {
      filesContext();
      const instruction = jest.fn().mockRejectedValue(
        new CanopyClientError({
          kind,
          message: 'Declined.',
          retry: { kind: 'never' },
        }),
      );
      session({ instruction });
      const inProcess = jest.fn();
      const answer = disconnectAccountMcpConnectionOnRoute(
        'conn-1',
        WINDOW_SENDER,
        inProcess,
      );
      await expect(answer).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(answer).rejects.toMatchObject({ payload: { kind } });
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['accountMismatch', 'core.catalog.mcpAccount.accountMismatch'],
    ['a lapsed lease', null],
  ] as const)(
    'runs an instruction in process on the explicit pre-effect decline %s',
    async (_label, code) => {
      filesContext();
      const instruction = jest.fn().mockRejectedValue(
        new CanopyClientError(
          code === null
            ? {
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }
            : {
                kind: 'failed_precondition',
                code,
                message: 'Declined before any cloud call.',
                retry: { kind: 'never' },
              },
        ),
      );
      session({ instruction });
      const inProcess = jest.fn().mockResolvedValue({ removed: true });
      await expect(
        removeAccountMcpConnectionOnRoute(
          'conn-1',
          {},
          WINDOW_SENDER,
          inProcess,
        ),
      ).resolves.toEqual({ removed: true });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'core.catalog.mcpAccount.hostUnattached',
    'core.catalog.mcpAccount.notProvisioned',
  ] as const)(
    'fails a write closed on the capability_unavailable decline %s, never running it in process',
    async (code) => {
      filesContext();
      const declined = new CanopyClientError({
        kind: 'capability_unavailable',
        code,
        message: 'Declined before any cloud call.',
        retry: { kind: 'never' },
      });
      const instruction = jest.fn().mockRejectedValue(declined);
      const query = jest.fn().mockRejectedValue(declined);
      session({ instruction, query });
      for (const write of [
        (inProcess: jest.Mock): Promise<unknown> =>
          removeAccountMcpConnectionOnRoute(
            'conn-1',
            {},
            WINDOW_SENDER,
            inProcess,
          ),
        (inProcess: jest.Mock): Promise<unknown> =>
          disconnectAccountMcpConnectionOnRoute(
            'conn-1',
            WINDOW_SENDER,
            inProcess,
          ),
        (inProcess: jest.Mock): Promise<unknown> =>
          setAccountMcpConnectionToolsOnRoute(
            'conn-1',
            ['a'],
            WINDOW_SENDER,
            inProcess,
          ),
      ]) {
        const inProcess = jest.fn().mockResolvedValue({ removed: true });
        await expect(write(inProcess)).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', code },
        });
        expect(inProcess).not.toHaveBeenCalled();
      }
      expect(instruction).toHaveBeenCalledTimes(3);
      const read = jest.fn().mockResolvedValue(CONNECTION);
      await expect(
        getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, read),
      ).resolves.toBe(CONNECTION);
      expect(read).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      'a daemon internal error with no code',
      new CanopyClientError({
        kind: 'internal',
        message: 'Internal error.',
        retry: { kind: 'never' },
      }),
    ],
    [
      'a missed call deadline',
      new CanopyClientError({
        kind: 'deadline_exceeded',
        message: 'Deadline exceeded.',
        retry: { kind: 'never' },
      }),
    ],
    [
      'a cancelled call',
      new CanopyClientError({
        kind: 'cancelled',
        message: 'Cancelled.',
        retry: { kind: 'never' },
      }),
    ],
    [
      "the daemon's unknown cloud outcome",
      new CanopyClientError({
        kind: 'unavailable',
        code: 'core.catalog.mcpAccount.outcomeUnknown',
        message: 'The change may have completed.',
        retry: { kind: 'never' },
      }),
    ],
    ['a lost reply on a live session', new Error('reply lost')],
  ] as const)(
    'reports a sent write as unknown on %s, never failed and never replayed',
    async (_label, failure) => {
      filesContext();
      const instruction = jest.fn().mockRejectedValue(failure);
      session({ instruction });
      const inProcess = jest.fn().mockResolvedValue({});
      const answer = disconnectAccountMcpConnectionOnRoute(
        'conn-1',
        WINDOW_SENDER,
        inProcess,
      );
      await expect(answer).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(answer).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.catalog.mcpAccount.daemonUnavailable',
          retry: { kind: 'never' },
        },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
      expect(noteFallback).not.toHaveBeenCalled();
    },
  );

  it("keeps the cloud's definite write answers definite", async () => {
    filesContext();
    const failed = new CanopyClientError({
      kind: 'invalid_argument',
      code: 'core.catalog.mcpAccount.connectionFailed',
      message: 'MCP connection request failed.',
      retry: { kind: 'never' },
    });
    session({ instruction: jest.fn().mockRejectedValue(failed) });
    const inProcess = jest.fn();
    await expect(
      disconnectAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, inProcess),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.mcpAccount.connectionFailed' },
    });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('bounds every daemon call with a deadline and aborts it with the session', async () => {
    filesContext();
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const query = jest
      .fn()
      .mockImplementation(
        (_op: string, _params: unknown, options?: { signal?: AbortSignal }) => {
          if (options?.signal) signals.push(options.signal);
          return Promise.resolve({ connections: [] });
        },
      );
    const instruction = jest
      .fn()
      .mockImplementation(
        (_op: string, _params: unknown, options?: { signal?: AbortSignal }) => {
          if (options?.signal) signals.push(options.signal);
          return Promise.resolve({});
        },
      );
    session({ query, instruction }, controller.signal);
    await listAccountMcpConnectionsOnRoute(WINDOW_SENDER, jest.fn());
    await disconnectAccountMcpConnectionOnRoute(
      'conn-1',
      WINDOW_SENDER,
      jest.fn(),
    );
    expect(signals).toHaveLength(2);
    expect(timeout).toHaveBeenCalledWith(DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS);
    expect(DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS).toBeGreaterThan(60_000);
    expect(signals.some((signal) => signal.aborted)).toBe(false);
    controller.abort();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('caps every MCP account reply on the wire', () => {
    const list =
      CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS['core.catalog.mcpAccount.list']
        .result;
    const upstream =
      CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS[
        'core.catalog.mcpAccount.tools.listUpstream'
      ].result;
    const get =
      CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS['core.catalog.mcpAccount.get']
        .result;
    const setTools =
      CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
        'core.catalog.mcpAccount.tools.set'
      ].result;
    const summary = {
      id: CONNECTION.id,
      serverKey: CONNECTION.serverKey,
      configId: CONNECTION.configId,
      displayName: CONNECTION.displayName,
      status: CONNECTION.status,
      kind: CONNECTION.kind,
    };
    const rows = (n: number): unknown[] =>
      Array.from({ length: n }, () => summary);
    const tools = (n: number): unknown[] =>
      Array.from({ length: n }, (_v, i) => ({ name: `t${i}` }));
    expect(
      list.safeParse({
        connections: rows(MCP_ACCOUNT_REPLY_LIMITS.connections),
      }).success,
    ).toBe(true);
    expect(
      list.safeParse({
        connections: rows(MCP_ACCOUNT_REPLY_LIMITS.connections + 1),
      }).success,
    ).toBe(false);
    expect(
      upstream.safeParse({ tools: tools(MCP_ACCOUNT_REPLY_LIMITS.tools) })
        .success,
    ).toBe(true);
    expect(
      upstream.safeParse({ tools: tools(MCP_ACCOUNT_REPLY_LIMITS.tools + 1) })
        .success,
    ).toBe(false);
    expect(
      upstream.safeParse({
        tools: [
          {
            name: 't',
            description: 'x'.repeat(MCP_ACCOUNT_REPLY_LIMITS.longTextChars + 1),
          },
        ],
      }).success,
    ).toBe(false);
    for (const schema of [get, setTools]) {
      expect(schema.safeParse(CONNECTION).success).toBe(true);
      expect(
        schema.safeParse({
          ...CONNECTION,
          displayName: 'x'.repeat(MCP_ACCOUNT_REPLY_LIMITS.textChars + 1),
        }).success,
      ).toBe(false);
      expect(
        schema.safeParse({
          ...CONNECTION,
          enabledTools: Array.from(
            { length: MCP_ACCOUNT_REPLY_LIMITS.tools + 1 },
            (_v, i) => `t${i}`,
          ),
        }).success,
      ).toBe(false);
    }
  });

  it('never falls back under an account other than the one the request started with', async () => {
    filesContext();
    const accountId = jest.requireMock<{
      peekCanopyCloudAccountId: jest.Mock;
    }>('../lib/canopy-cloud-account-store').peekCanopyCloudAccountId;
    const instruction = jest
      .fn<
        Promise<unknown>,
        [string, unknown, { readonly signal?: AbortSignal }?]
      >()
      .mockImplementation(() => {
        accountId.mockReturnValue('account-2');
        return Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.catalog.mcpAccount.accountMismatch',
            message: 'Another account.',
            retry: { kind: 'never' },
          }),
        );
      });
    session({ instruction });
    const inProcess = jest.fn();
    try {
      await expect(
        removeAccountMcpConnectionOnRoute(
          'conn-1',
          {},
          WINDOW_SENDER,
          inProcess,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpAccount.accountUnavailable' },
      });
      expectDaemonCall(instruction, 'core.catalog.mcpAccount.remove', {
        id: 'conn-1',
        _meta: { expectedCloudAccountId: 'account-1' },
      });
      expect(inProcess).not.toHaveBeenCalled();
    } finally {
      accountId.mockReturnValue('account-1');
    }
  });

  it('routes a write on win32 when custody and the write capability are admitted', async () => {
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    filesContext();
    const instruction = jest
      .fn<
        Promise<unknown>,
        [string, unknown, { readonly signal?: AbortSignal }?]
      >()
      .mockResolvedValue({ removed: true });
    session({ instruction });
    const inProcess = jest.fn();
    await expect(
      removeAccountMcpConnectionOnRoute(
        'conn-1',
        { unlessConnected: false },
        WINDOW_SENDER,
        inProcess,
      ),
    ).resolves.toEqual({ removed: true });
    expectDaemonCall(instruction, 'core.catalog.mcpAccount.remove', {
      id: 'conn-1',
      unlessConnected: false,
      _meta: { expectedCloudAccountId: 'account-1' },
    });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('sends nothing to the daemon without a signed-in account to bind', async () => {
    const accountId = jest.requireMock<{
      peekCanopyCloudAccountId: jest.Mock;
    }>('../lib/canopy-cloud-account-store').peekCanopyCloudAccountId;
    accountId.mockReturnValueOnce(null);
    filesContext();
    const instruction = jest.fn();
    session({ instruction });
    const inProcess = jest.fn().mockResolvedValue({ removed: true });
    await expect(
      removeAccountMcpConnectionOnRoute('conn-1', {}, WINDOW_SENDER, inProcess),
    ).resolves.toEqual({ removed: true });
    expect(instruction).not.toHaveBeenCalled();
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it('does not contact the daemon when cloud custody composition is unselected', async () => {
    jest
      .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
      .mockReturnValue(null);
    const context = filesContext();
    const inProcess = jest.fn().mockResolvedValue({ removed: true });
    await expect(
      removeAccountMcpConnectionOnRoute('conn-1', {}, WINDOW_SENDER, inProcess),
    ).resolves.toEqual({ removed: true });
    expect(context).not.toHaveBeenCalled();
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it.each([
    'missing custody',
    'missing Windows peer capability',
    'changed account',
  ])('does not replay a write with %s', async (scenario) => {
    filesContext();
    const instruction = jest.fn().mockImplementation(() => {
      if (scenario === 'changed account')
        admissionIdentity.mockResolvedValue('account-generation-2');
      return Promise.resolve({ removed: true });
    });
    session(
      { instruction },
      undefined,
      (): boolean => scenario !== 'missing Windows peer capability',
    );
    if (scenario === 'missing custody')
      admissionIdentity.mockResolvedValue(undefined);
    const inProcess = jest.fn().mockResolvedValue({ removed: false });
    const answer = removeAccountMcpConnectionOnRoute(
      'conn-1',
      {},
      WINDOW_SENDER,
      inProcess,
    );
    if (scenario === 'changed account') {
      await expect(answer).rejects.toMatchObject({
        payload: { code: 'core.catalog.mcpAccount.daemonUnavailable' },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    } else {
      await expect(answer).resolves.toEqual({ removed: false });
      expect(instruction).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(1);
    }
  });

  it('invalidates account state after an uncertain removal without replaying it', async () => {
    accountsAvailable();
    filesContext();
    const failure = new Error('daemon response lost');
    const instruction = jest.fn().mockRejectedValue(failure);
    const controller = new AbortController();
    controller.abort();
    session({ instruction }, controller.signal);
    registerMcpServerHandlers(() => null);
    const removeAccount = handler(MCP_SERVER_CHANNELS.REMOVE_ACCOUNT);
    await expect(
      removeAccount({ sender: { id: WINDOW_SENDER } }, 'conn-1', {}),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.mcpAccount.daemonUnavailable' },
    });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
    await expect(
      removeAccount({ sender: { id: WINDOW_SENDER } }, 'conn-1', {
        invalid: true,
      }),
    ).rejects.toThrow();
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
  });

  it('invalidates account state after an uncertain disconnect without replaying it', async () => {
    accountsAvailable();
    filesContext();
    const controller = new AbortController();
    controller.abort();
    const instruction = jest
      .fn()
      .mockRejectedValue(new Error('daemon response lost'));
    session({ instruction }, controller.signal);
    registerMcpServerHandlers(() => null);
    await expect(
      handler(MCP_SERVER_CHANNELS.DISCONNECT_ACCOUNT)(
        { sender: { id: WINDOW_SENDER } },
        'conn-1',
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.mcpAccount.daemonUnavailable' },
    });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
  });

  it('sends the call deadline to the daemon as _meta.deadlineAt', async () => {
    filesContext();
    const metas: unknown[] = [];
    const metaOf = (params: unknown): unknown =>
      typeof params === 'object' && params !== null && '_meta' in params
        ? params._meta
        : undefined;
    const query = jest
      .fn()
      .mockImplementation((_op: string, params: unknown) => {
        metas.push(metaOf(params));
        return Promise.resolve({ connections: [] });
      });
    const instruction = jest
      .fn()
      .mockImplementation((_op: string, params: unknown) => {
        metas.push(metaOf(params));
        return Promise.resolve({});
      });
    session({ query, instruction });
    const before = Date.now();
    await listAccountMcpConnectionsOnRoute(WINDOW_SENDER, jest.fn());
    await disconnectAccountMcpConnectionOnRoute(
      'conn-1',
      WINDOW_SENDER,
      jest.fn(),
    );
    const after = Date.now();
    expect(metas).toHaveLength(2);
    for (const meta of metas) {
      expect(meta).toMatchObject({ expectedCloudAccountId: 'account-1' });
      const deadlineAt =
        typeof meta === 'object' &&
        meta !== null &&
        'deadlineAt' in meta &&
        typeof meta.deadlineAt === 'string'
          ? Date.parse(meta.deadlineAt)
          : Number.NaN;
      expect(Number.isFinite(deadlineAt)).toBe(true);
      expect(deadlineAt).toBeGreaterThanOrEqual(
        before + DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS,
      );
      expect(deadlineAt).toBeLessThanOrEqual(
        after + DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS,
      );
    }
  });

  describe("main's own callers on the route (CAN-9913 S12-G)", () => {
    const LIST = 'core.catalog.mcpAccount.list';
    const REMOVE = 'core.catalog.mcpAccount.remove';
    const accountId = (): jest.Mock =>
      jest.requireMock<{ peekCanopyCloudAccountId: jest.Mock }>(
        '../lib/canopy-cloud-account-store',
      ).peekCanopyCloudAccountId;
    const removeOnMain = (
      inProcess: () => Promise<{ removed: boolean }>,
      beforeSend?: () => void,
    ): Promise<{ removed: boolean }> =>
      mainRouteWrite(
        REMOVE,
        removeAccountMcpConnectionSend('conn-1', {}),
        inProcess,
        { beforeSend },
      );
    const declined = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.mcpAccount.accountMismatch',
        message: 'Another account.',
        retry: { kind: 'never' },
      });

    it.each([
      ['a latched daemon', 'latched'],
      ['an unreachable daemon', 'unreachable'],
      ['an unsettled admission', 'unsettled'],
    ] as const)(
      'marks %s as route-unavailable with nothing sent',
      async (_label, scenario) => {
        const query = jest.fn();
        if (scenario === 'unreachable')
          jest
            .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
            .mockRejectedValue(new Error('daemon socket dir missing'));
        else filesContext();
        session({ query });
        if (scenario === 'latched')
          jest
            .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
            .mockReturnValue({
              isLatched: () => true,
              noteFallback,
              setConsumerEnabled,
            } as unknown as ReturnType<
              typeof electronDaemonHealth.getElectronDaemonHealth
            >);
        if (scenario === 'unsettled') {
          admissionIdentity.mockResolvedValue(undefined);
          jest
            .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
            .mockReturnValue({
              admissionIdentity,
              admissionRefused: () => false,
            });
        }
        const inProcess = jest.fn();
        const error = await rejectionOf(
          mainRouteRead(LIST, listAccountMcpConnectionsSend(), inProcess),
        );
        expect(error).toMatchObject({ payload: { kind: 'unavailable' } });
        expect(isMcpAccountRouteUnavailable(error)).toBe(true);
        expect(query).not.toHaveBeenCalled();
        expect(inProcess).not.toHaveBeenCalled();
      },
    );

    it('marks an account switched mid-request as route-unavailable, never an uncertain write or a look-alike', async () => {
      filesContext();
      const switched = jest.fn().mockImplementation(() => {
        accountId().mockReturnValue('account-2');
        return Promise.reject(declined());
      });
      session({ instruction: switched });
      const inProcess = jest.fn();
      try {
        const error = await rejectionOf(removeOnMain(inProcess));
        expect(error).toMatchObject({
          payload: { code: 'core.catalog.mcpAccount.accountUnavailable' },
        });
        expect(isMcpAccountRouteUnavailable(error)).toBe(true);
        expect(inProcess).not.toHaveBeenCalled();
      } finally {
        accountId().mockReturnValue('account-1');
      }
      const controller = new AbortController();
      session(
        {
          instruction: jest.fn().mockImplementation(() => {
            controller.abort();
            return Promise.reject(new Error('socket closed'));
          }),
        },
        controller.signal,
      );
      const uncertain = await rejectionOf(removeOnMain(inProcess));
      expect(uncertain).toMatchObject({
        payload: { code: 'core.catalog.mcpAccount.daemonUnavailable' },
      });
      expect(isMcpAccountRouteUnavailable(uncertain)).toBe(false);
      const lookAlike = new CanopyOperationError({
        kind: 'unavailable',
        message:
          "The app's background service is unavailable. Try again in a moment.",
        retry: { kind: 'never' },
      });
      expect(isMcpAccountRouteUnavailable(lookAlike)).toBe(false);
      expect(isMcpAccountRouteUnavailable(new Error('x'))).toBe(false);
    });

    it('runs beforeSend right before the daemon send and again before the in-process fallback after a pre-effect decline', async () => {
      filesContext();
      const steps: string[] = [];
      session({
        instruction: jest.fn().mockImplementation(() => {
          steps.push('daemon');
          return Promise.reject(declined());
        }),
      });
      await expect(
        removeOnMain(
          () => {
            steps.push('in process');
            return Promise.resolve({ removed: true });
          },
          () => {
            steps.push('beforeSend');
          },
        ),
      ).resolves.toEqual({ removed: true });
      expect(steps).toEqual([
        'beforeSend',
        'daemon',
        'beforeSend',
        'in process',
      ]);
    });

    it('runs beforeSend before a direct in-process write when the route is unselected', async () => {
      jest
        .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
        .mockReturnValue(null);
      const steps: string[] = [];
      await expect(
        removeOnMain(
          () => {
            steps.push('in process');
            return Promise.resolve({ removed: false });
          },
          () => {
            steps.push('beforeSend');
          },
        ),
      ).resolves.toEqual({ removed: false });
      expect(steps).toEqual(['beforeSend', 'in process']);
    });

    it.each(['daemon', 'in process'] as const)(
      'sends nothing on the %s path when beforeSend throws, and rethrows it unchanged',
      async (path) => {
        filesContext();
        if (path === 'in process')
          jest
            .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
            .mockReturnValue(null);
        const instruction = jest.fn();
        const get = session({ instruction });
        const changed = new Error('account-changed');
        const inProcess = jest.fn();
        await expect(
          removeOnMain(inProcess, () => {
            throw changed;
          }),
        ).rejects.toBe(changed);
        expect(get).not.toHaveBeenCalled();
        expect(instruction).not.toHaveBeenCalled();
        expect(inProcess).not.toHaveBeenCalled();
      },
    );
  });

  const inProcessList = (): jest.MockedFunction<
    typeof mcpConnections.listAccountMcpConnections
  > => jest.mocked(mcpConnections.listAccountMcpConnections);
  const latch = (): void => {
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => true,
        noteFallback,
        setConsumerEnabled,
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
  };
  const connectionFailed = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'invalid_argument',
      code: 'core.catalog.mcpAccount.connectionFailed',
      message: 'MCP connection request failed.',
      retry: { kind: 'never' },
    });
  describe("main's MCP account callers on the route (CAN-9911 S12-G)", () => {
    const LIST = 'core.catalog.mcpAccount.list';
    const REMOVE = 'core.catalog.mcpAccount.remove';
    const SUMMARY = {
      id: 'conn-1',
      serverKey: 'sk',
      configId: 'cfg',
      displayName: 'C1',
      status: 'CONNECTED',
      kind: 'CURATED',
    } as const;
    const transientRefusal = {
      allow: false,
      reason: 'unknown-provenance',
      transient: true,
    };
    const authorizeAccountServer = (): Promise<unknown> =>
      createBackgroundCapabilityResolver(() =>
        Promise.resolve({ allow: true }),
      )({
        selections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [{ serverId: 'account:conn-1', configId: 'cfg' }],
        },
      });
    const inProcessRemove = (): jest.MockedFunction<
      typeof mcpConnections.removeAccountMcpConnection
    > => jest.mocked(mcpConnections.removeAccountMcpConnection);

    beforeEach(() => {
      accountsAvailable();
      inProcessList().mockReset();
      inProcessRemove().mockReset();
    });

    it('background authorization reads the account list from the daemon', async () => {
      filesContext();
      const query = jest
        .fn<
          Promise<unknown>,
          [string, unknown, { readonly signal?: AbortSignal }?]
        >()
        .mockResolvedValue({
          connections: [{ ...SUMMARY, routeId: 'r1', enabledTools: null }],
        });
      session({ query });
      await expect(authorizeAccountServer()).resolves.toEqual({ allow: true });
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[0]).toBe(LIST);
      expect(query.mock.calls[0]?.[1]).toMatchObject({
        full: true,
        _meta: { expectedCloudAccountId: 'account-1' },
      });
      expect(inProcessList()).not.toHaveBeenCalled();
    });

    it.each(['latched', 'connection failed'] as const)(
      'background authorization refuses transiently, never missing, when the daemon list is %s',
      async (scenario) => {
        filesContext();
        const query = jest.fn().mockRejectedValue(connectionFailed());
        session({ query });
        if (scenario === 'latched') latch();
        await expect(authorizeAccountServer()).resolves.toEqual(
          transientRefusal,
        );
        expect(query).toHaveBeenCalledTimes(scenario === 'latched' ? 0 : 1);
        expect(inProcessList()).not.toHaveBeenCalled();
      },
    );

    it('removes an installed account connection through the daemon after validateCurrent, then drops main caches', async () => {
      filesContext();
      const steps: string[] = [];
      const instruction = jest
        .fn<
          Promise<unknown>,
          [string, unknown, { readonly signal?: AbortSignal }?]
        >()
        .mockImplementation(() => {
          steps.push('daemon');
          return Promise.resolve({ removed: true });
        });
      session({ instruction });
      await expect(
        removeAccountMcpConnectionOnMain('conn-1', () => {
          steps.push('validateCurrent');
          return Promise.resolve();
        }),
      ).resolves.toEqual({ removed: true });
      expect(steps).toEqual(['validateCurrent', 'daemon']);
      expectDaemonCall(instruction, REMOVE, {
        id: 'conn-1',
        _meta: { expectedCloudAccountId: 'account-1' },
      });
      expect(inProcessRemove()).not.toHaveBeenCalled();
      expect(accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
    });

    it.each([
      'a definite refusal',
      'a dropped session',
      'a latched daemon',
    ] as const)(
      'fails an installed account removal closed on %s, never retried in process',
      async (scenario) => {
        filesContext();
        const controller = new AbortController();
        const instruction = jest.fn().mockImplementation(() => {
          if (scenario === 'a dropped session') {
            controller.abort();
            return Promise.reject(new Error('socket closed'));
          }
          return Promise.reject(connectionFailed());
        });
        session({ instruction }, controller.signal);
        if (scenario === 'a latched daemon') latch();
        await expect(
          removeAccountMcpConnectionOnMain('conn-1', () => Promise.resolve()),
        ).rejects.toMatchObject({
          payload:
            scenario === 'a definite refusal'
              ? { code: 'core.catalog.mcpAccount.connectionFailed' }
              : scenario === 'a dropped session'
                ? { code: 'core.catalog.mcpAccount.daemonUnavailable' }
                : { kind: 'unavailable' },
        });
        expect(instruction).toHaveBeenCalledTimes(
          scenario === 'a latched daemon' ? 0 : 1,
        );
        expect(inProcessRemove()).not.toHaveBeenCalled();
        expect(accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
      },
    );

    it('sends nothing when validateCurrent refuses an installed account removal', async () => {
      filesContext();
      const instruction = jest.fn();
      session({ instruction });
      const changed = new Error('account-changed');
      await expect(
        removeAccountMcpConnectionOnMain('conn-1', () =>
          Promise.reject(changed),
        ),
      ).rejects.toBe(changed);
      expect(instruction).not.toHaveBeenCalled();
      expect(inProcessRemove()).not.toHaveBeenCalled();
    });
  });

  describe("main's account list readers on the daemon list cache (CAN-9911 S2)", () => {
    const LIST = 'core.catalog.mcpAccount.list';
    const FULL_ROW = {
      id: 'conn-1',
      serverKey: 'sk',
      configId: 'cfg',
      displayName: 'C1',
      status: 'CONNECTED',
      routeId: 'r1',
      enabledTools: ['search'],
      kind: 'CURATED',
    } as const;
    const ANSWER = {
      connections: [FULL_ROW],
      scopeAccounts: { accountId: 'account-1', claims: [] },
      fetchedAt: 1_000,
    };
    const actualCatalog = (): typeof AccountCatalog =>
      jest.requireActual<typeof AccountCatalog>('../mcp/account-catalog');
    const generation = (): jest.Mock<number, []> =>
      jest.requireMock<{
        accountMcpConnectionsGeneration: jest.Mock<number, []>;
      }>('../canopy-cloud/mcp-connections').accountMcpConnectionsGeneration;
    const accepted = (): jest.Mock =>
      jest.requireMock<{ acceptDaemonAccountMcpList: jest.Mock }>(
        '../canopy-cloud/mcp-connections',
      ).acceptDaemonAccountMcpList;
    const daemonList = (
      answer: unknown = ANSWER,
    ): jest.Mock<
      Promise<unknown>,
      [string, unknown, { readonly signal?: AbortSignal }?]
    > => {
      filesContext();
      const query = jest
        .fn<
          Promise<unknown>,
          [string, unknown, { readonly signal?: AbortSignal }?]
        >()
        .mockImplementation(() =>
          answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(answer),
        );
      session({ query });
      return query;
    };

    beforeEach(() => {
      inProcessList().mockReset();
      generation().mockReset().mockReturnValue(7);
      accepted().mockReset().mockResolvedValue(undefined);
    });

    it('loadAccountMcpRefConnections takes full rows from the daemon and hands them to main', async () => {
      const query = daemonList();
      await expect(
        actualCatalog().loadAccountMcpRefConnections(),
      ).resolves.toEqual([FULL_ROW]);
      expectDaemonCall(query, LIST, {
        full: true,
        fresh: true,
        _meta: { expectedCloudAccountId: 'account-1' },
      });
      expect(accepted()).toHaveBeenCalledWith(ANSWER, 7, 'account-1');
      expect(inProcessList()).not.toHaveBeenCalled();
      query.mockClear();
      await actualCatalog().loadAccountMcpRefConnections();
      expect(query.mock.calls[0]?.[1]).not.toHaveProperty('fresh');
      generation().mockReturnValue(8);
      query.mockClear();
      await actualCatalog().loadAccountMcpRefConnections();
      expect(query.mock.calls[0]?.[1]).toHaveProperty('fresh', true);
    });

    it.each(['latched', 'connection failed', 'summary-only'] as const)(
      'loadAccountMcpRefConnections answers null when the daemon list is %s',
      async (scenario) => {
        const query = daemonList(
          scenario === 'connection failed'
            ? connectionFailed()
            : scenario === 'summary-only'
              ? { connections: [{ ...FULL_ROW, routeId: undefined }] }
              : ANSWER,
        );
        if (scenario === 'latched') latch();
        await expect(
          actualCatalog().loadAccountMcpRefConnections(),
        ).resolves.toBeNull();
        expect(query).toHaveBeenCalledTimes(scenario === 'latched' ? 0 : 1);
        expect(inProcessList()).not.toHaveBeenCalled();
      },
    );

    it('loadAccountMcpRefConnections refuses rows read across an account switch', async () => {
      const peek = jest.mocked(
        jest.requireMock<{ peekCanopyCloudAccountId: jest.Mock }>(
          '../lib/canopy-cloud-account-store',
        ).peekCanopyCloudAccountId,
      );
      daemonList().mockImplementation(() => {
        peek.mockReturnValue('account-2');
        return Promise.resolve(ANSWER);
      });
      try {
        await expect(
          actualCatalog().loadAccountMcpRefConnections(),
        ).resolves.toBeNull();
        expect(accepted()).not.toHaveBeenCalled();
      } finally {
        peek.mockReturnValue('account-1');
      }
    });

    const index = { version: 1, servers: [] } as unknown as Parameters<
      typeof AccountCatalog.withAccountMcpInventory
    >[0];

    it('withAccountMcpInventory merges the daemon rows', async () => {
      daemonList();
      await expect(
        actualCatalog().withAccountMcpInventory(index),
      ).resolves.toMatchObject({
        accountConnectionsAvailable: true,
        servers: [expect.objectContaining({ accountConnectionId: 'conn-1' })],
      });
      expect(inProcessList()).not.toHaveBeenCalled();
    });

    it('withAccountMcpInventory keeps the index unchanged on a daemon outage', async () => {
      daemonList();
      latch();
      await expect(
        actualCatalog().withAccountMcpInventory(index),
      ).resolves.toBe(index);
      expect(inProcessList()).not.toHaveBeenCalled();
    });

    it('withAccountMcpInventory marks a failed daemon cloud read unavailable', async () => {
      daemonList(connectionFailed());
      await expect(
        actualCatalog().withAccountMcpInventory(index),
      ).resolves.toEqual({
        ...index,
        accountConnectionsAvailable: false,
        accountConnectionsUnavailableReason: 'unavailable',
      });
      expect(inProcessList()).not.toHaveBeenCalled();
    });

    it.each(['latched', 'connection failed'] as const)(
      'installed items fail their account rows as unavailable when the daemon list is %s',
      async (scenario) => {
        const query = daemonList(connectionFailed());
        if (scenario === 'latched') latch();
        const failure = await listInstalledAccountMcpConnections().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(readErrorClassification(failure)?.code).toBe(
          'external.service_unavailable',
        );
        expect(query).toHaveBeenCalledTimes(scenario === 'latched' ? 0 : 1);
        expect(inProcessList()).not.toHaveBeenCalled();
      },
    );

    it('installed items list full daemon rows', async () => {
      daemonList();
      await expect(listInstalledAccountMcpConnections()).resolves.toEqual([
        FULL_ROW,
      ]);
    });
  });

  describe('cancelled sign-in cleanup after a failed removal (CAN-9911 S12)', () => {
    function cleanupSteps(rows: readonly { id: string }[] | Error): {
      calls: string[];
      steps: CancelledRemovalSteps;
    } {
      const calls: string[] = [];
      return {
        calls,
        steps: {
          list: () => {
            calls.push('list');
            return rows instanceof Error
              ? Promise.reject(rows)
              : Promise.resolve(rows);
          },
          disconnect: () => {
            calls.push('disconnect');
            return Promise.resolve();
          },
        },
      };
    }
    const unknownRemoval = {
      status: 'unavailable',
      code: 'core.catalog.mcpAccount.daemonUnavailable',
    };

    it('cancelled sign-in refreshes uncertain removals and signs out only a listed connection', async () => {
      for (const reason of [
        unknownRemoval,
        { status: 'not_found' },
        { status: 'failed_precondition' },
        undefined,
        { status: 'failed_precondition', effects: 'unknown' },
      ] as const) {
        for (const row of ['other', 'conn-1', 'offline']) {
          const { calls, steps } = cleanupSteps(
            row === 'offline' ? new Error('offline') : [{ id: row }],
          );
          await expect(
            cleanUpAfterFailedCancelledRemoval('conn-1', reason, steps),
          ).resolves.toBe(row === 'offline' ? 'unresolved' : 'settled');
          expect(calls).toEqual(
            row === 'conn-1' ? ['list', 'disconnect'] : ['list'],
          );
        }
      }
    });
    it('signs out after a definite refusal without a refresh', async () => {
      const run = cleanupSteps([]);
      await expect(
        cleanUpAfterFailedCancelledRemoval(
          'conn-1',
          { status: 'permission_denied' },
          run.steps,
        ),
      ).resolves.toBe('settled');
      expect(run.calls).toEqual(['disconnect']);
    });

    it('resumes an unresolved cleanup with a refresh and never sends the removal twice', async () => {
      const calls: string[] = [];
      let listed: readonly { id: string }[] | Error = new Error('offline');
      const state: CancelledRemovalState = {};
      const steps = {
        remove: (): Promise<void> => {
          calls.push('remove');
          return Promise.reject(new Error('outcome unknown'));
        },
        failure: (): undefined => undefined,
        list: (): Promise<readonly { id: string }[]> => {
          calls.push('list');
          return listed instanceof Error
            ? Promise.reject(listed)
            : Promise.resolve(listed);
        },
        disconnect: (): Promise<void> => {
          calls.push('disconnect');
          return Promise.resolve();
        },
      };
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('unresolved');
      expect(calls).toEqual(['remove', 'list']);
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('unresolved');
      expect(calls).toEqual(['remove', 'list', 'list']);
      listed = [{ id: 'conn-1' }];
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove', 'list', 'list', 'list', 'disconnect']);
      calls.length = 0;
      await expect(
        removeCancelledConnection('conn-2', state, steps),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove', 'list']);
    });

    it('settles a cancelled removal that succeeds without a refresh', async () => {
      const { steps, calls } = cleanupSteps([]);
      await expect(
        removeCancelledConnection(
          'conn-1',
          {},
          {
            ...steps,
            remove: () => {
              calls.push('remove');
              return Promise.resolve();
            },
            failure: () => undefined,
          },
        ),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove']);
    });

    describe("through the account MCP hook's sign-in lifecycle", () => {
      let react: typeof ReactModule;
      let reactDom: typeof ReactDomClient;
      let hooks: typeof UseAccountMcpActions;
      installDialogDom();
      beforeAll(async () => {
        react = await import('react');
        reactDom = await import('react-dom/client');
        hooks = await import('../../renderer/src/hooks/useAccountMcpActions');
      });

      const summary = (status: string): Record<string, unknown> => ({
        id: 'conn-1',
        serverKey: 'srv',
        configId: 'default',
        displayName: 'Lifecycle probe',
        status,
        routeId: 'route-1',
        enabledTools: null,
        kind: 'CATALOG',
        hasExtraHeaders: false,
      });
      const settle = async (): Promise<void> => {
        for (let turn = 0; turn < 10; turn += 1)
          await react.act(async () => {
            await Promise.resolve();
          });
      };

      type Lifecycle = {
        calls: string[];
        poll: PromiseWithResolvers<unknown>;
        abandon: PromiseWithResolvers<void>;
        rows: { id: string }[];
        removeFails: boolean;
        disconnectFailures: number;
      };
      function mount(life: Lifecycle): {
        actions: () => ReturnType<typeof hooks.useAccountMcpActions>;
        unmount: () => void;
      } {
        Reflect.set(window, 'api', {
          loadCanopyCloudAccount: () =>
            Promise.resolve({ account: { id: 'acct-1' } }),
        });
        Reflect.set(window, 'mcpServers', {
          startAccountConnection: () => {
            life.calls.push('start');
            return Promise.resolve({ connection: summary('PENDING') });
          },
          awaitAccountConnection: () => life.poll.promise,
          listAccountConnections: () => {
            life.calls.push('list');
            return Promise.resolve(life.rows);
          },
          removeAccountConnection: (
            _id: string,
            options?: { unlessConnected?: boolean },
          ) => {
            if (options?.unlessConnected) {
              life.calls.push('abandon');
              return life.abandon.promise;
            }
            life.calls.push('remove');
            return life.removeFails
              ? Promise.reject(new Error('outcome unknown'))
              : Promise.resolve();
          },
          disconnectAccountConnection: () => {
            life.calls.push('disconnect');
            if (life.disconnectFailures > 0) {
              life.disconnectFailures -= 1;
              return Promise.reject(new Error('disconnect failed'));
            }
            return Promise.resolve();
          },
        });
        return mountAccountActions(react, reactDom, hooks);
      }
      const lifecycle = (overrides: Partial<Lifecycle> = {}): Lifecycle => ({
        calls: [],
        poll: Promise.withResolvers<unknown>(),
        abandon: Promise.withResolvers<void>(),
        rows: [{ id: 'conn-1' }],
        removeFails: false,
        disconnectFailures: 0,
        ...overrides,
      });
      const KEY = 'pending-added-account';

      it.each(['poll', 'listed', 'gone', 'success'])(
        'cancelling during %s never sends a second removal',
        async (stage) => {
          const life = lifecycle(
            stage === 'poll'
              ? { removeFails: true, disconnectFailures: 1 }
              : stage === 'gone'
                ? { rows: [] }
                : {},
          );
          const probe = mount(life);
          try {
            let connecting: Promise<unknown> = Promise.resolve();
            react.act(() => {
              connecting = probe.actions().connect('srv', 'default', {
                discardOnAbandon: true,
                pendingKey: KEY,
              });
            });
            await settle();

            if (stage === 'poll') {
              await react.act(async () => {
                await probe.actions().cancel(KEY);
              });
              life.poll.resolve(summary('PENDING'));
              await react.act(async () => {
                await connecting;
              });
            } else {
              life.poll.resolve(summary('NEEDS_ATTENTION'));
              await settle();
              let cancelling: Promise<unknown> = Promise.resolve();
              react.act(() => {
                cancelling = probe.actions().cancel(KEY);
              });
              await settle();
              if (stage !== 'success')
                life.abandon.reject(new Error('outcome unknown'));
              else life.abandon.resolve();
              await react.act(async () => {
                await cancelling;
                await connecting;
              });
            }
            await settle();
            const expected =
              stage === 'poll'
                ? ['remove', 'list', 'disconnect', 'list', 'disconnect']
                : stage === 'listed'
                  ? ['abandon', 'list', 'disconnect']
                  : stage === 'gone'
                    ? ['abandon', 'list']
                    : ['abandon'];
            expect(life.calls).toEqual(['start', ...expected]);
          } finally {
            probe.unmount();
          }
        },
      );
    });
  });

  describe('McpAccount*Params schema id validation (CAN-9911 S12)', () => {
    const schemasWithId = [
      {
        name: 'core.catalog.mcpAccount.get',
        schema:
          CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS[
            'core.catalog.mcpAccount.get'
          ].params,
        params: (id: string): Record<string, unknown> => ({ id }),
      },
      {
        name: 'core.catalog.mcpAccount.tools.listUpstream',
        schema:
          CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS[
            'core.catalog.mcpAccount.tools.listUpstream'
          ].params,
        params: (id: string): Record<string, unknown> => ({ id }),
      },
      {
        name: 'core.catalog.mcpAccount.remove',
        schema:
          CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpAccount.remove'
          ].params,
        params: (id: string): Record<string, unknown> => ({ id }),
      },
      {
        name: 'core.catalog.mcpAccount.disconnect',
        schema:
          CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpAccount.disconnect'
          ].params,
        params: (id: string): Record<string, unknown> => ({ id }),
      },
      {
        name: 'core.catalog.mcpAccount.tools.set',
        schema:
          CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpAccount.tools.set'
          ].params,
        params: (id: string): Record<string, unknown> => ({ id, tools: null }),
      },
    ] as const;

    it.each(schemasWithId)(
      '$name rejects path-traversal and unsafe ids and accepts normal ids',
      ({ schema, params }) => {
        for (const badId of [
          '.',
          '..',
          '../x',
          'a/b',
          '%2e%2e',
          '..%2fx',
          'a\\b',
          '',
          '-leading',
          'UPPER',
        ]) {
          expect(schema.safeParse(params(badId)).success).toBe(false);
        }
        for (const validId of [
          'conn-1',
          '550e8400-e29b-41d4-a716-446655440000',
          'a',
        ]) {
          expect(schema.safeParse(params(validId)).success).toBe(true);
        }
      },
    );
  });
});

describe('a custom URL account connection whose discovery loses the daemon after its OAuth start (CAN-9913 7.11ap)', () => {
  const WINDOW_SENDER = 42;
  const CHANNEL = MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS;
  const CUSTOM_URL = 'https://custom.example.com/mcp';

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let hooks: typeof UseAccountMcpActions;
  installDialogDom();
  beforeAll(async () => {
    react = await import('react');
    reactDom = await import('react-dom/client');
    hooks = await import('../../renderer/src/hooks/useAccountMcpActions');
  });

  type Row = {
    id: string;
    serverKey: string;
    configId: string;
    displayName: string;
    status: string;
    routeId: string;
    enabledTools: null;
    kind: 'CUSTOM';
  };
  const row = (n: number): Row => ({
    id: `custom-${n}`,
    serverKey: `custom-key-${n}`,
    configId: 'default',
    displayName: 'Custom probe',
    status: 'PENDING',
    routeId: `route-${n}`,
    enabledTools: null,
    kind: 'CUSTOM',
  });

  type World = {
    rows: Row[];
    starts: number;
    drops: number;
    latched: boolean;
    awaited: string[];
    answers: number;
    noteFallback: jest.Mock;
    cloudList: jest.Mock;
  };

  function world(): World {
    const w: World = {
      rows: [],
      starts: 0,
      drops: 0,
      latched: false,
      awaited: [],
      answers: 0,
      noteFallback: jest.fn(),
      cloudList: jest
        .requireMock<{
          listAccountMcpConnections: jest.Mock;
        }>('../canopy-cloud/mcp-connections')
        .listAccountMcpConnections.mockReset()
        .mockResolvedValue([]),
    };
    jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute').mockReturnValue({
      admissionIdentity: jest.fn().mockResolvedValue('account-generation-1'),
    });
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('linux');
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => w.latched,
        noteFallback: w.noteFallback,
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    jest.spyOn(paths, 'getDataDir').mockReturnValue('/data/root');
    filesContext();
    accountsAvailable();
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    const get = jest.fn().mockImplementation(() => {
      const controller = new AbortController();
      return Promise.resolve({
        client: {
          signal: controller.signal,
          manifest: { has: (): boolean => true },
          instruction: jest.fn(),
          query: jest.fn().mockImplementation((op: string) => {
            if (op !== 'core.catalog.mcpAccount.list')
              return Promise.reject(new Error(`unexpected ${op}`));
            if (w.drops > 0) {
              w.drops -= 1;
              controller.abort();
              return Promise.reject(new Error('socket closed'));
            }
            w.answers += 1;
            return Promise.resolve({ connections: w.rows.slice() });
          }),
        },
      });
    });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({ get } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    registerMcpServerHandlers(() => null);
    return w;
  }

  async function windowList(): Promise<unknown> {
    try {
      return await handler(CHANNEL)({ sender: { id: WINDOW_SENDER } });
    } catch (thrown) {
      const rejection = toIpcRejection(CHANNEL, thrown);
      throw new Error(
        formatIpcLegacyError(
          CHANNEL,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
    }
  }

  function mount(w: World): {
    actions: () => ReturnType<typeof hooks.useAccountMcpActions>;
    unmount: () => void;
  } {
    Reflect.set(window, 'api', {
      loadCanopyCloudAccount: () =>
        Promise.resolve({ account: { id: 'acct-1' } }),
    });
    Reflect.set(window, 'mcpServers', {
      listAccountConnections: windowList,
      startAccountConnection: () => {
        w.starts += 1;
        w.rows.push(row(w.starts));
        return Promise.resolve({
          authorizationUrl: 'https://auth.example.com/authorize',
        });
      },
      awaitAccountConnection: (id: string) => {
        w.awaited.push(id);
        return Promise.resolve({
          ...(w.rows.find((candidate) => candidate.id === id) ?? row(0)),
          status: 'CONNECTED',
        });
      },
      loadIndex: () => Promise.resolve({ servers: [] }),
      removeAccountConnection: () => Promise.resolve(),
      disconnectAccountConnection: () => Promise.resolve(),
    });
    return mountAccountActions(react, reactDom, hooks);
  }

  async function save(
    probe: ReturnType<typeof mount>,
    bound: string[],
  ): Promise<{ outcome: string | undefined }> {
    let outcome: string | undefined;
    await react.act(async () => {
      await probe.actions().connect(undefined, 'default', {
        customUrl: CUSTOM_URL,
        displayName: 'Custom probe',
        expectedAccountId: 'acct-1',
        oauthClient: { clientId: 'client-1' },
        onStarted: (connection): Promise<void> => {
          bound.push(connection.id);
          return Promise.resolve();
        },
        onOutcome: (next): void => {
          outcome = next.kind;
        },
      });
    });
    return { outcome };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([false, true])(
    'custom URL discovery retries without duplicating OAuth (already started: %s)',
    async (started) => {
      const w = world();
      const probe = mount(w);
      try {
        const bound: string[] = [];
        if (started) {
          const startedRefusals: unknown[] = [];
          const api = Reflect.get(window, 'mcpServers') as {
            listAccountConnections: () => Promise<unknown>;
          };
          api.listAccountConnections = (): Promise<unknown> => {
            if (w.starts === 1 && startedRefusals.length === 0) w.drops = 1;
            return windowList().catch((error: unknown) => {
              startedRefusals.push(error);
              throw error;
            });
          };
          const first = await save(probe, bound);
          expect(first.outcome).toBe('failed');
          expect(w.starts).toBe(1);
          expect(bound).toEqual([]);
          expect(w.cloudList).toHaveBeenCalledTimes(w.answers);
          expect(startedRefusals).toHaveLength(1);
          const [refused] = startedRefusals;
          expect(
            decodeIpcAppError(refused instanceof Error ? refused.message : '')
              ?.appError,
          ).toMatchObject({ code: 'external.service_unavailable' });
        } else {
          w.latched = true;
          const first = await save(probe, bound);
          expect(first.outcome).toBe('failed');
          expect(w.starts).toBe(0);
          expect(w.rows).toEqual([]);
          expect(bound).toEqual([]);
          expect(w.answers).toBe(0);
          expect(w.cloudList).not.toHaveBeenCalled();
          w.latched = false;
          w.drops = 1;
          const dropped = await save(probe, bound);
          expect(dropped.outcome).toBe('failed');
          expect(w.starts).toBe(0);
          expect(w.answers).toBe(0);
          expect(w.cloudList).not.toHaveBeenCalled();
        }
        const recovered = await save(probe, bound);
        expect(recovered.outcome).toBe('connected');
        expect(w.starts).toBe(1);
        expect(w.rows.map((candidate) => candidate.id)).toEqual(['custom-1']);
        expect(bound).toEqual(['custom-1']);
        expect(w.awaited).toEqual(['custom-1']);
        expect(w.cloudList).toHaveBeenCalledTimes(w.answers);
      } finally {
        probe.unmount();
      }
    },
  );
});

describe('CAN-9913 7.11ap MCP server window IPC ops refuse daemon outages', () => {
  const WINDOW = { sender: { id: 1 } };
  const CONTROLLER = { sender: { id: CONTROLLER_SENDER } };
  const TOOLS_ID = 'c7082b';
  const SELECTIONS = { selections: { collectionIds: [], pluginRefs: [] } };
  const READS: readonly [string, readonly unknown[]][] = [
    [MCP_SERVER_CHANNELS.LIST_STATUS, []],
    [MCP_SERVER_CHANNELS.LOAD_INDEX, []],
    [MCP_SERVER_CHANNELS.LOAD_SERVER, [SERVER_ID]],
    [MCP_SERVER_CHANNELS.GET_TOOLS, [TOOLS_ID]],
    [MCP_SERVER_CHANNELS.LIST_DETECTED, [SELECTIONS]],
  ];
  let context: jest.SpyInstance;

  beforeAll(() => {
    registerMcpServerHandlers(() => null);
  });
  beforeEach(async () => {
    await writeStored(storedFile(STORED));
    const tools = storedFile(STORED);
    tools.server.definition.id = TOOLS_ID;
    tools.server.configs = [
      {
        id: 'cfg-1',
        name: 'Default',
        description: '',
        enabled: true,
        envVars: {},
        extraArgs: [],
        extraHeaders: {},
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ];
    await writeFile(getMcpServerFilePath(TOOLS_ID), JSON.stringify(tools));
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => true,
        getHold: () => 'none',
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    context = jest.spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext');
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function settle(run: () => unknown): Promise<unknown> {
    return Promise.resolve()
      .then(run)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  }

  it.each(['darwin', 'linux', 'win32'] as const)(
    "presents a latched daemon as the service outage for each of the 9 server ops from this computer's window on %s, with nothing run in process",
    async (platform) => {
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue(platform);
      const calls: readonly [string, readonly unknown[]][] = [
        ...READS,
        [MCP_SERVER_CHANNELS.SAVE_SERVER, [storedFile(STORED).server]],
        [MCP_SERVER_CHANNELS.DELETE_SERVER, [SERVER_ID]],
        [MCP_SERVER_CHANNELS.CHECK_HEALTH, [SERVER_ID]],
        [MCP_SERVER_CHANNELS.TEST_CONNECTION, [SERVER_ID]],
      ];
      expect(calls.map(([channel]) => channel)).toEqual([
        'mcp-servers:list-status',
        'mcp-servers:load-index',
        'mcp-servers:load-server',
        'mcp-servers:get-tools',
        'mcp-servers:list-detected',
        'mcp-servers:save-server',
        'mcp-servers:delete-server',
        'mcp-servers:check-health',
        'mcp-servers:test-connection',
      ]);
      for (const [channel, args] of calls) {
        const thrown = await settle(() => handler(channel)(WINDOW, ...args));
        expect([channel, thrown === undefined]).toEqual([channel, false]);
        const rejection = toIpcRejection(channel, thrown);
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        expect([channel, decoded?.appError]).toMatchObject([
          channel,
          {
            code: 'external.service_unavailable',
            kind: 'external',
            detail: { message: 'external.service_unavailable' },
          },
        ]);
        expect([channel, decoded?.operationFailure]).toMatchObject([
          channel,
          { status: 'unavailable', retry: { kind: 'never' } },
        ]);
        expect(decoded?.operationFailure).not.toHaveProperty('code');
      }
      expect(context).not.toHaveBeenCalled();
      expect(await readStored()).toMatchObject({ url: STORED.url });
    },
  );

  it.each([
    ['a Remote Control bridge window', CONTROLLER],
    ['main (no sender)', {}],
  ] as const)(
    '%s gets the outage for the status list, and keeps the in-process fallback for the other server reads, while latched',
    async (_caller, event) => {
      for (const [channel, args] of READS) {
        const thrown = await settle(() => handler(channel)(event, ...args));
        const rejection = toIpcRejection(channel, thrown ?? new Error('none'));
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        if (channel === MCP_SERVER_CHANNELS.LIST_STATUS) {
          expect(decoded?.appError).toMatchObject({
            code: 'external.service_unavailable',
          });
          continue;
        }
        expect([channel, decoded?.appError]).not.toMatchObject([
          channel,
          { code: 'external.service_unavailable' },
        ]);
        if (channel === MCP_SERVER_CHANNELS.LOAD_SERVER) {
          expect([channel, thrown]).toEqual([channel, undefined]);
        }
      }
      expect(context).not.toHaveBeenCalled();
    },
  );

  it.each(['latched health', 'host context rejects'] as const)(
    "a signed-in server's delete the daemon refuses (%s) keeps its sign-in and the server",
    async (outage) => {
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin');
      if (outage === 'host context rejects') {
        jest
          .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
          .mockReturnValue({
            isLatched: () => false,
            noteFallback: jest.fn(),
            setConsumerEnabled: jest.fn(),
          } as unknown as ReturnType<
            typeof electronDaemonHealth.getElectronDaemonHealth
          >);
        context.mockRejectedValue(new Error('daemon socket dir missing'));
      }
      const signedIn = storedFile(STORED);
      signedIn.server.configs = [
        {
          id: 'c9913',
          name: 'Default',
          description: '',
          enabled: true,
          envVars: {},
          extraArgs: [],
          extraHeaders: {},
          createdAt: TIMESTAMP,
          updatedAt: TIMESTAMP,
        },
      ];
      await writeStored(signedIn);
      const indexPath = paths.getMcpServersIndexFilePath();
      const previousIndex = await readFile(indexPath, 'utf8').catch(
        (): null => null,
      );
      await writeFile(
        indexPath,
        JSON.stringify({
          version: 1,
          servers: [
            {
              id: SERVER_ID,
              name: 'Fixture',
              description: '',
              type: 'http',
              updatedAt: TIMESTAMP,
              configs: [{ id: 'c9913', name: 'Default', enabled: true }],
            },
          ],
        }),
      );
      const channel = MCP_SERVER_CHANNELS.DELETE_SERVER;
      const thrown = await settle(() => handler(channel)(WINDOW, SERVER_ID));
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect(decoded?.appError).toMatchObject({
        code: 'external.service_unavailable',
      });
      expect(await readStored()).toMatchObject({ url: STORED.url });
      if (previousIndex !== null) await writeFile(indexPath, previousIndex);
    },
  );

  it.each([
    ['a Remote Control bridge window', CONTROLLER],
    ['main (no sender)', {}],
  ] as const)(
    "%s: an account server's probes refuse as the outage while latched and never run in main, and the route's index read refusal is passed on after one read (CAN-10372)",
    async (_caller, event) => {
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin');
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const tokens = jest.requireMock<{ readMcpOAuthTokenRevision: jest.Mock }>(
        '../mcp/oauth-facts-cache',
      );
      const account = { scope: 'account', authHandler: 'account' };
      const probes = [
        MCP_SERVER_CHANNELS.CHECK_HEALTH,
        MCP_SERVER_CHANNELS.TEST_CONNECTION,
      ] as const;
      const expectOutage = (channel: string, thrown: unknown): void => {
        const rejection = toIpcRejection(channel, thrown);
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        expect([channel, decoded?.appError]).toMatchObject([
          channel,
          { code: 'external.service_unavailable' },
        ]);
      };
      try {
        routing.mockReset();
        routing.mockResolvedValue(account);
        tokens.readMcpOAuthTokenRevision.mockClear();
        for (const channel of probes) {
          expectOutage(
            channel,
            await settle(() => handler(channel)(event, TOOLS_ID)),
          );
        }
        expect(tokens.readMcpOAuthTokenRevision).not.toHaveBeenCalled();

        const refusal = await readMcpServerIndexFromDaemon().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(isMcpServerReadRefusal(refusal)).toBe(true);
        for (const channel of probes) {
          routing.mockReset();
          routing.mockRejectedValue(refusal);
          expect(await settle(() => handler(channel)(event, TOOLS_ID))).toBe(
            refusal,
          );
          expect([channel, routing.mock.calls.length]).toEqual([channel, 1]);
        }

        for (const channel of probes) {
          routing.mockReset();
          routing.mockResolvedValueOnce(undefined).mockResolvedValue(account);
          expectOutage(
            channel,
            await settle(() => handler(channel)(event, TOOLS_ID)),
          );
          expect([channel, routing.mock.calls.length]).toEqual([channel, 2]);
        }
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
      }
      expect(context).not.toHaveBeenCalled();
    },
  );

  function connectWindow(): void {
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => false,
        getHold: () => 'none',
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    context.mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: paths.getDataDir(),
    });
  }

  it.each([
    ['a hosted build names it', true],
    ['a local-only build names none', false],
  ] as const)(
    "the status list names main's account only where account connections exist: %s (CAN-9911)",
    async (_case, hosted) => {
      connectWindow();
      const query = jest.fn(() => Promise.resolve({ statuses: [] }));
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: {
                has: (): boolean => true,
                schemaRevisions: new Map([
                  ['core.catalog.mcpServer.status.list', 2],
                ]),
              },
              query,
              instruction: jest.fn(),
            },
          }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      jest
        .spyOn(
          jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
            '../mcp/account-catalog',
          ),
          'accountMcpConnectionsAvailable',
        )
        .mockReturnValue(hosted);
      await settle(() => handler(MCP_SERVER_CHANNELS.LIST_STATUS)(WINDOW));
      expect(query.mock.calls).toEqual([
        [
          'core.catalog.mcpServer.status.list',
          hosted
            ? expect.objectContaining({
                revision: 2,
                _meta: { expectedCloudAccountId: 'account-1' },
              })
            : { revision: 2 },
        ],
      ]);
    },
  );

  it.each([
    [
      'names the connection main fingerprints, at its settings: written',
      'conn-1',
      'conn-1-rev',
      true,
    ],
    [
      'names that connection at other settings (another routeId, enabledTools or enabled): not written',
      'conn-1',
      'conn-1-other-rev',
      false,
    ],
    [
      'names that connection without its settings: not written',
      'conn-1',
      undefined,
      false,
    ],
    ['names another connection: not written', 'conn-2', 'conn-1-rev', false],
    ['names no connection: not written', undefined, undefined, false],
  ] as const)(
    "main writes an account server's tools from the daemon's connection test, as the only writer of its tools-cache entry, only for the connection read it fingerprints: the reply %s (CAN-10372)",
    async (_case, probedConnectionId, probedRevision, written) => {
      connectWindow();
      const tools = ['list_issues'];
      const instruction = jest.fn(() =>
        Promise.resolve({
          serverId: TOOLS_ID,
          configId: 'cfg-1',
          success: true,
          message: 'Connected',
          tools,
          ...(probedConnectionId !== undefined
            ? { accountConnectionId: probedConnectionId }
            : {}),
          ...(probedRevision !== undefined
            ? { accountConnectionRevision: probedRevision }
            : {}),
        }),
      );
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: { has: (): boolean => true },
              query: jest.fn(),
              instruction,
            },
          }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const write = jest.requireMock<{
        writeMcpToolsCacheEntry: jest.Mock<
          Promise<void>,
          [string, string, { readonly discoveredAt: string }]
        >;
      }>('../mcp/tool-discovery').writeMcpToolsCacheEntry;
      write.mockClear();
      const tokenRevision = jest.requireMock<{
        readMcpOAuthTokenRevision: jest.Mock;
      }>('../mcp/oauth-facts-cache').readMcpOAuthTokenRevision;
      tokenRevision.mockClear();
      tokenRevision.mockResolvedValue('rev-123');
      try {
        routing.mockReset();
        routing.mockResolvedValue({ scope: 'account', authHandler: 'account' });
        const reply: unknown = await handler(
          MCP_SERVER_CHANNELS.TEST_CONNECTION,
        )(WINDOW, TOOLS_ID);
        expect(reply).toMatchObject({ success: true, tools });
        expect(reply).not.toHaveProperty('accountConnectionId');
        expect(reply).not.toHaveProperty('accountConnectionRevision');
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
        tokenRevision.mockResolvedValue('0');
      }
      expect(instruction.mock.calls).toEqual([
        [
          'core.catalog.mcpServer.connection.test',
          expect.objectContaining({ serverId: TOOLS_ID }),
        ],
      ]);
      expect(tokenRevision).not.toHaveBeenCalled();
      if (!written) {
        expect(write).not.toHaveBeenCalled();
        return;
      }
      const discoveredAt = write.mock.calls[0]?.[2].discoveredAt ?? '';
      expect(Number.isNaN(Date.parse(discoveredAt))).toBe(false);
      expect(write.mock.calls).toEqual([
        [
          TOOLS_ID,
          'cfg-1',
          { tools, discoveredAt, sourceFingerprint: 'fixture' },
        ],
      ]);
    },
  );

  it.each([
    ['signed in', 'account-1', true],
    ['signed out', null, false],
  ] as const)(
    "the background tool refresh tests an account server in core-daemon, with core-daemon's own sign-in: %s (CAN-9911)",
    async (_case, account, sent) => {
      connectWindow();
      const refresh = jest
        .requireMock<{
          setMcpConnectionTestRoute: jest.Mock<
            void,
            [(serverId: string, configId: string) => Promise<void>]
          >;
        }>('../mcp/tool-discovery')
        .setMcpConnectionTestRoute.mock.calls.at(-1)?.[0];
      if (!refresh) throw new Error('No refresh route was installed.');
      const tools = ['list_issues'];
      const instruction = jest.fn(() =>
        Promise.resolve({
          serverId: TOOLS_ID,
          configId: 'cfg-1',
          success: true,
          message: 'Connected',
          tools,
          accountConnectionId: 'conn-1',
          accountConnectionRevision: 'conn-1-rev',
        }),
      );
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: { has: (): boolean => true },
              query: jest.fn(),
              instruction,
            },
          }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const accountId = jest.requireMock<{
        peekCanopyCloudAccountId: jest.Mock;
      }>('../lib/canopy-cloud-account-store').peekCanopyCloudAccountId;
      const write = jest.requireMock<{ writeMcpToolsCacheEntry: jest.Mock }>(
        '../mcp/tool-discovery',
      ).writeMcpToolsCacheEntry;
      write.mockClear();
      try {
        routing.mockReset();
        routing.mockResolvedValue({ scope: 'account', authHandler: 'account' });
        accountId.mockReturnValue(account);
        if (sent) await refresh(TOOLS_ID, 'cfg-1');
        else await expect(refresh(TOOLS_ID, 'cfg-1')).rejects.toThrow();
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
        accountId.mockReturnValue('account-1');
      }
      expect(instruction.mock.calls).toEqual(
        sent
          ? [
              [
                'core.catalog.mcpServer.connection.test',
                {
                  serverId: TOOLS_ID,
                  configId: 'cfg-1',
                  _meta: { expectedCloudAccountId: 'account-1' },
                },
              ],
            ]
          : [],
      );
      expect(write.mock.calls).toEqual(
        sent ? [[TOOLS_ID, 'cfg-1', expect.objectContaining({ tools })]] : [],
      );
    },
  );

  it.each([
    ['health check', 'a stale', MCP_SERVER_CHANNELS.CHECK_HEALTH, true],
    ['health check', 'a current', MCP_SERVER_CHANNELS.CHECK_HEALTH, false],
    ['connection test', 'a stale', MCP_SERVER_CHANNELS.TEST_CONNECTION, true],
    [
      'connection test',
      'a current',
      MCP_SERVER_CHANNELS.TEST_CONNECTION,
      false,
    ],
  ] as const)(
    "main keeps an account %s's health and tools only when the daemon kept its result, which a same-account re-sign-in during the probe drops: %s reply (CAN-10372)",
    async (_probe, _reply, channel, stale) => {
      connectWindow();
      const tools = ['list_issues'];
      const staleKey = stale ? { accountProbeStale: true } : {};
      const instruction = jest.fn((operation: string) =>
        Promise.resolve(
          operation === 'core.catalog.mcpServer.health.check'
            ? {
                serverId: TOOLS_ID,
                configId: 'cfg-1',
                status: 'healthy',
                message: 'Connected',
                checkedAt: '2026-12-19T00:00:00.000Z',
                ...staleKey,
              }
            : {
                serverId: TOOLS_ID,
                configId: 'cfg-1',
                success: true,
                message: 'Connected',
                tools,
                accountConnectionId: 'conn-1',
                accountConnectionRevision: 'conn-1-rev',
                ...staleKey,
              },
        ),
      );
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: { has: (): boolean => true },
              query: jest.fn(),
              instruction,
            },
          }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const write = jest.requireMock<{ writeMcpToolsCacheEntry: jest.Mock }>(
        '../mcp/tool-discovery',
      ).writeMcpToolsCacheEntry;
      const record = jest.requireMock<{ recordMcpServerHealth: jest.Mock }>(
        '../mcp/connection-status',
      ).recordMcpServerHealth;
      write.mockClear();
      record.mockClear();
      let reply: unknown;
      try {
        routing.mockReset();
        routing.mockResolvedValue({ scope: 'account', authHandler: 'account' });
        reply = await handler(channel)(WINDOW, TOOLS_ID);
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
      }
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(reply).toMatchObject(
        channel === MCP_SERVER_CHANNELS.CHECK_HEALTH
          ? { status: 'healthy' }
          : { success: true, tools },
      );
      expect(reply).not.toHaveProperty('accountProbeStale');
      expect(record.mock.calls).toEqual(
        stale ? [] : [[expect.objectContaining({ serverId: TOOLS_ID }), 0]],
      );
      expect(write).toHaveBeenCalledTimes(
        !stale && channel === MCP_SERVER_CHANNELS.TEST_CONNECTION ? 1 : 0,
      );
    },
  );

  it.each([
    ['signed in, the daemon discovers', 'account-1', 'served'],
    ['signed in, the daemon refuses D1', 'account-1', 'refused'],
    [
      'signed out, the Cloud lookup refuses and nothing is sent',
      null,
      'unsent',
    ],
    ['no account after the lookup, nothing is sent', null, 'unbound'],
  ] as const)(
    "GET_TOOLS and the probes for an account row, through the registered handlers: %s, and stable IPC presents D1's refusal with the fixed login copy (CAN-10372)",
    async (_case, mainAccount, outcome) => {
      connectWindow();
      const signIn = (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.catalog.mcpServer.accountSignInRequired',
          message: 'Log in to use account MCP connections.',
          retry: { kind: 'never' },
        });
      const discovered = {
        tools: ['list_issues'],
        discoveredAt: '2026-12-19T00:00:00.000Z',
      };
      const query = jest.fn(() =>
        outcome === 'refused'
          ? Promise.reject(signIn())
          : Promise.resolve(discovered),
      );
      const instruction = jest.fn(() => Promise.reject(signIn()));
      const get = jest.fn().mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          query,
          instruction,
        },
      });
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      jest
        .spyOn(
          jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
            '../mcp/account-catalog',
          ),
          'accountMcpConnectionsAvailable',
        )
        .mockReturnValue(true);
      const cloud = jest.requireMock<{ getAccountMcpConnection: jest.Mock }>(
        '../canopy-cloud/mcp-connections',
      );
      cloud.getAccountMcpConnection.mockReset();
      if (outcome === 'unsent')
        cloud.getAccountMcpConnection.mockRejectedValue(
          new CanopyCloudClientError(
            'missing-api-key',
            'Sign in to use account MCP connections.',
          ),
        );
      else
        cloud.getAccountMcpConnection.mockResolvedValue({
          id: 'conn-7',
          serverKey: 'github',
          configId: 'cfg-7',
          displayName: 'GitHub',
          status: 'CONNECTED',
          routeId: 'route-7',
          enabledTools: null,
          kind: 'CURATED',
        });
      const accountId = jest.requireMock<{
        peekCanopyCloudAccountId: jest.Mock;
      }>('../lib/canopy-cloud-account-store').peekCanopyCloudAccountId;
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const expectSignIn = (channel: string, thrown: unknown): void => {
        const rejection = toIpcRejection(channel, thrown);
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        expect([channel, decoded?.appError]).toMatchObject([
          channel,
          { code: 'external.sign_in_required' },
        ]);
        expect([channel, decoded?.operationFailure]).toMatchObject([
          channel,
          {
            status: 'failed_precondition',
            code: 'core.catalog.mcpServer.accountSignInRequired',
          },
        ]);
        expect(decoded?.appError).toHaveProperty('copy', {
          title: ACCOUNT_MCP_SIGN_IN_MESSAGE,
        });
        expect([channel, decoded?.legacy]).toEqual([
          channel,
          `Error: ${ACCOUNT_MCP_SIGN_IN_MESSAGE}`,
        ]);
      };
      jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      expectSignIn(
        MCP_SERVER_CHANNELS.TEST_CONNECTION,
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.catalog.mcpServer.accountSignInRequired',
          message: 'Sign in to use account MCP connections.',
          retry: { kind: 'never' },
        }),
      );
      accountId.mockReturnValue(mainAccount);
      try {
        const tools = await settle(() =>
          handler(MCP_SERVER_CHANNELS.GET_TOOLS)(WINDOW, 'account:conn-7'),
        );
        if (outcome === 'unsent') {
          expect(tools).toBeInstanceOf(CanopyCloudClientError);
          expect(tools).toHaveProperty('code', 'missing-api-key');
          const rejection = toIpcRejection(
            MCP_SERVER_CHANNELS.GET_TOOLS,
            tools,
          );
          const decoded = decodeIpcAppError(
            formatIpcLegacyError(
              MCP_SERVER_CHANNELS.GET_TOOLS,
              `${rejection.name}: ${rejection.message}`,
            ),
          );
          expect(decoded?.appError).toMatchObject({ code: 'app.unexpected' });
          expect(decoded?.operationFailure).toBeUndefined();
          expect(query).not.toHaveBeenCalled();
        } else if (outcome === 'unbound') {
          expectSignIn(MCP_SERVER_CHANNELS.GET_TOOLS, tools);
          expect(query).not.toHaveBeenCalled();
        } else {
          expect(query.mock.calls).toEqual([
            [
              'core.catalog.mcpServer.accountTools.discover',
              {
                connectionId: 'conn-7',
                _meta: { expectedCloudAccountId: 'account-1' },
              },
            ],
          ]);
          if (outcome === 'refused')
            expectSignIn(MCP_SERVER_CHANNELS.GET_TOOLS, tools);
        }
        if (outcome === 'served') {
          await expect(
            handler(MCP_SERVER_CHANNELS.GET_TOOLS)(WINDOW, 'account:conn-7'),
          ).resolves.toEqual(discovered);
          return;
        }
        routing.mockReset();
        routing.mockResolvedValue({ scope: 'account', authHandler: 'account' });
        for (const channel of [
          MCP_SERVER_CHANNELS.CHECK_HEALTH,
          MCP_SERVER_CHANNELS.TEST_CONNECTION,
        ]) {
          expectSignIn(
            channel,
            await settle(() => handler(channel)(WINDOW, TOOLS_ID)),
          );
        }
        expect(instruction).toHaveBeenCalledTimes(
          outcome === 'refused' ? 2 : 0,
        );
      } finally {
        accountId.mockReturnValue('account-1');
        routing.mockReset();
        routing.mockResolvedValue(undefined);
        cloud.getAccountMcpConnection.mockReset();
      }
    },
  );
});

import {
  createCoreMcpServerHandlers,
  McpServerDiskRepository,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  CatalogMcpServerConfigSetEnabledParamsSchema,
  CatalogMcpServerIndexListResultSchema,
  CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
} from '@canopy/protocol/canopy-core';
import {
  readMcpServersIndexForPresentation,
  setInstalledMcpConfigEnabled,
} from '../ipc/mcp-servers';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
} from '../mcp/config-repository-format';
import { mcpConfigRepository } from '../mcp/config-store';
import { getMcpServersIndexFilePath } from '../lib/paths';
import * as electronDaemonConnection from '../canopy-runtime/electron-daemon-connection';
import {
  daemonNotOfferedError,
  daemonOutageError,
  daemonUnconfirmedWriteError,
} from '../lib/daemon-mcp-curated-route';

describe('the MCP server status list comes from core-daemon alone (CAN-9911)', () => {
  const WINDOW = { sender: { id: 1 } };
  const STATUS = 'core.catalog.mcpServer.status.list';
  const REPORT = 'core.catalog.mcpAccount.reauth.report';
  const MARK = {
    serverId: 'notion',
    configId: 'default',
    routeId: 'cloud-route-1',
  };
  const entry = (serverId: string): object => ({
    serverId,
    transport: 'http',
    connectionStatus: 'connected',
    reachability: 'unknown',
    handler: 'account',
    handlerSource: 'server',
    configs: [{ configId: 'default', authStatus: 'connected' }],
  });
  const query = jest.fn();
  const instruction = jest.fn();
  let lost: AbortController;
  let accountId: string | null;
  let accountListeners: ((entry: unknown) => void)[];
  let loggedBefore: number;

  interface AccountStoreMock {
    peekCanopyCloudAccountId: jest.Mock;
    subscribeCanopyCloudAccountChanges: jest.Mock;
  }
  const accountStore = (): AccountStoreMock =>
    jest.requireMock<AccountStoreMock>('../lib/canopy-cloud-account-store');
  const delivered = async (): Promise<void> => {
    while (unconfirmedAccountMcpReauthReport('account-1'))
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
  };
  const carried = (): unknown =>
    query.mock.calls
      .map(([, params]: [string, { reauth?: unknown }]) => params.reauth)
      .at(-1);
  const reports = (): unknown[] =>
    instruction.mock.calls
      .filter(([operation]) => operation === REPORT)
      .map(([, params]: [string, { replace: boolean; marks: unknown[] }]) => {
        const { replace, marks } = params;
        return { replace, marks };
      });
  const connect = (): void => {
    lost = new AbortController();
    const client = {
      signal: lost.signal,
      manifest: {
        has: (): boolean => true,
        schemaRevisions: new Map([[STATUS, 2]]),
      },
      query,
      instruction,
    };
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn().mockResolvedValue({ client }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
  };
  const changeAccount = (next: string): void => {
    accountId = next;
    for (const listener of accountListeners)
      listener({ apiKey: `key-${next}`, account: { id: next } });
  };
  const listStatus = (): Promise<unknown> =>
    Promise.resolve(handler(MCP_SERVER_CHANNELS.LIST_STATUS)(WINDOW));

  beforeAll(() => {
    const { calls } = accountStore().subscribeCanopyCloudAccountChanges.mock;
    const earlier = calls.length;
    registerMcpServerHandlers(() => null);
    accountListeners = calls
      .slice(earlier)
      .map(([listener]: [(entry: unknown) => void]) => listener);
  });
  beforeEach(() => {
    loggedBefore = logged.length;
    accountId = 'account-1';
    accountStore().peekCanopyCloudAccountId.mockImplementation(() => accountId);
    query.mockReset().mockResolvedValue({ statuses: [] });
    instruction.mockReset().mockResolvedValue({});
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => false,
        getHold: () => 'none',
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'local-desktop',
        canonicalDataRoot: paths.getDataDir(),
      });
    jest.spyOn(daemonRuntimeClient, 'getDaemonDomainRoute').mockReturnValue({
      admissionIdentity: () => Promise.resolve('identity'),
      admissionRefused: () => false,
    });
    jest
      .spyOn(
        jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
          '../mcp/account-catalog',
        ),
        'accountMcpConnectionsAvailable',
      )
      .mockReturnValue(true);
    dropAccountMcpReauthMarks();
    connect();
  });
  afterEach(async () => {
    instruction.mockReset().mockResolvedValue({});
    if (accountId !== 'account-1') changeAccount('account-1');
    removeAccountMcpRouteStatus('route-1');
    removeAccountMcpRouteStatus('route-2');
    await delivered();
    dropAccountMcpReauthMarks();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    jest.mocked(accountMcpConnectionsChanged).mockClear();
    jest
      .requireMock<{ sendToAllWindows: jest.Mock }>('../lib/window-send')
      .sendToAllWindows.mockClear();
    jest
      .requireMock<{
        notifyInstalledItemsChanged: jest.Mock;
      }>('../installed-items/installed-item-events')
      .notifyInstalledItemsChanged.mockClear();
    logged.length = loggedBefore;
    jest.restoreAllMocks();
    accountStore().peekCanopyCloudAccountId.mockImplementation(
      () => 'account-1',
    );
  });

  it('asks again for the new account when core-daemon saw the account change', async () => {
    query
      .mockImplementationOnce(() => {
        changeAccount('account-2');
        return Promise.resolve({ statuses: [], accountChanged: true });
      })
      .mockResolvedValue({ statuses: [entry('linear')] });
    await expect(listStatus()).resolves.toEqual([entry('linear')]);
    expect(
      query.mock.calls.map(
        ([, params]: [string, { _meta: { expectedCloudAccountId: string } }]) =>
          params._meta.expectedCloudAccountId,
      ),
    ).toEqual(['account-1', 'account-2']);
  });

  it("never returns the old account's rows when the account changes just after they were read", async () => {
    query
      .mockImplementationOnce(() => {
        changeAccount('account-2');
        return Promise.resolve({ statuses: [entry('notion')] });
      })
      .mockResolvedValue({ statuses: [entry('linear')] });
    await expect(listStatus()).resolves.toEqual([entry('linear')]);
  });

  it('reports a sign-in mark set and cleared with ids and a value only, and sends it again after core-daemon restarts', async () => {
    registerAccountMcpRouteStatus(
      'route-1',
      MARK.serverId,
      MARK.configId,
      MARK.routeId,
    );
    setAccountMcpRouteReauthRequired('route-1', true);
    await delivered();
    const set = { ...MARK, reauthRequired: true };
    expect(reports()).toEqual([{ replace: true, marks: [set] }]);

    lost.abort();
    connect();
    resendAccountMcpReauthMarks();
    await delivered();
    expect(reports().slice(1)).toEqual([{ replace: true, marks: [set] }]);

    setAccountMcpRouteReauthRequired('route-1', false);
    await delivered();
    expect(reports().slice(2)).toEqual([
      { replace: false, marks: [{ ...MARK, reauthRequired: false }] },
    ]);

    setAccountMcpRouteReauthRequired('route-1', true);
    removeAccountMcpRouteStatus('route-1');
    await delivered();
    expect(reports().at(-1)).toMatchObject({
      replace: false,
      marks: [{ ...MARK, reauthRequired: false }],
    });
  });

  it('drops every mark when the account changes', async () => {
    registerAccountMcpRouteStatus(
      'route-1',
      MARK.serverId,
      MARK.configId,
      MARK.routeId,
    );
    setAccountMcpRouteReauthRequired('route-1', true);
    await delivered();
    changeAccount('account-2');
    expect(
      isAccountMcpReauthRequired(MARK.serverId, MARK.configId, MARK.routeId),
    ).toBe(false);
    setAccountMcpRouteReauthRequired('route-1', true);
    instruction.mockClear();
    await listStatus();
    expect(carried()).toEqual({ replace: true, marks: [] });
    await delivered();
    expect(reports()).toEqual([{ replace: true, marks: [] }]);
  });

  it('keeps the call that saw the mark and the whole list working while a mark cannot be delivered, and hands the mark over with the list', async () => {
    const set = { ...MARK, reauthRequired: true };
    const statuses = [entry('notion'), entry('linear')];
    query.mockResolvedValue({ statuses });
    instruction.mockRejectedValue(new Error('report lost'));
    registerAccountMcpRouteStatus(
      'route-1',
      MARK.serverId,
      MARK.configId,
      MARK.routeId,
    );
    expect(() => {
      setAccountMcpRouteReauthRequired('route-1', true);
    }).not.toThrow();
    await expect(listStatus()).resolves.toEqual(statuses);
    expect(carried()).toEqual({ replace: true, marks: [set] });

    instruction.mockResolvedValue({});
    await delivered();
    expect(reports().at(-1)).toEqual({ replace: true, marks: [set] });
    await expect(listStatus()).resolves.toEqual(statuses);
    expect(carried()).toBeUndefined();
  });

  it('leaves out a mark that can never be valid, so it holds back no other mark', async () => {
    instruction.mockRejectedValue(new Error('report lost'));
    registerAccountMcpRouteStatus('route-2', 'linear', 'default', '');
    setAccountMcpRouteReauthRequired('route-2', true);
    registerAccountMcpRouteStatus(
      'route-1',
      MARK.serverId,
      MARK.configId,
      MARK.routeId,
    );
    setAccountMcpRouteReauthRequired('route-1', true);
    await listStatus();
    const marks = [{ ...MARK, reauthRequired: true }];
    expect(carried()).toEqual({ replace: true, marks });
    instruction.mockResolvedValue({});
    await delivered();
    expect(reports().at(-1)).toEqual({ replace: true, marks });
  });

  it('names no account and reports no mark when nobody is signed in', async () => {
    accountId = null;
    query.mockResolvedValue({ statuses: [entry('linear')] });
    await expect(listStatus()).resolves.toEqual([entry('linear')]);
    expect(query.mock.calls).toEqual([[STATUS, { revision: 2 }]]);
    expect(instruction).not.toHaveBeenCalled();
  });
});

function setupDeviceRoute(dataRoot: string, reachable: () => boolean): void {
  jest
    .spyOn(corePlatform, 'hostPlatformOperatingSystem')
    .mockReturnValue('darwin');
  jest.spyOn(electronDaemonHealth, 'getElectronDaemonHealth').mockReturnValue({
    isLatched: () => false,
    getHold: () => 'none',
    noteFallback: jest.fn(),
    setConsumerEnabled: jest.fn(),
  } as unknown as ReturnType<
    typeof electronDaemonHealth.getElectronDaemonHealth
  >);
  jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
    .mockImplementation(() =>
      reachable()
        ? Promise.resolve({
            authorityId: 'local-desktop',
            canonicalDataRoot: dataRoot,
          })
        : Promise.reject(new Error('daemon socket dir missing')),
    );
}
async function seedDeviceServer(
  id: string,
  name: string,
  configIds: readonly string[],
  created: string,
): Promise<void> {
  await mkdir(dirname(getMcpServerFilePath(id)), { recursive: true });
  await writeFile(
    getMcpServerFilePath(id),
    JSON.stringify({
      version: 1,
      server: {
        definition: {
          id,
          name,
          description: '',
          type: 'http',
          url: 'https://example.test/mcp',
          createdAt: created,
          updatedAt: created,
        },
        configs: configIds.map((id) => ({
          id,
          name: id,
          description: '',
          enabled: true,
          envVars: {},
          extraArgs: [],
          extraHeaders: {},
          createdAt: created,
          updatedAt: created,
        })),
      },
    }),
  );
  await writeFile(
    getMcpServersIndexFilePath(),
    JSON.stringify({
      version: 1,
      servers: [
        {
          id,
          name,
          description: '',
          type: 'http',
          updatedAt: created,
          configs: configIds.map((id) => ({ id, name: id, enabled: true })),
        },
      ],
    }),
  );
}

const freshHealth = (): ReturnType<
  typeof electronDaemonHealth.createElectronDaemonHealth
> => {
  const health = electronDaemonHealth.createElectronDaemonHealth({
    warn: () => undefined,
    info: () => undefined,
  });
  jest
    .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue(health);
  return health;
};

function atCheck(at: number, run: () => void): () => Promise<void> {
  let checks = 0;
  return () => {
    if (++checks === at) run();
    return Promise.resolve();
  };
}

function itemRequest(
  sender: number,
  channel: string,
  request: unknown,
): Promise<unknown> {
  return sender === CONTROLLER_SENDER
    ? viaTunnel(channel, [request])
    : Promise.resolve(handler(channel)({ sender: { id: sender } }, request));
}

const realPool = (
  daemon: {
    query(op: string, params: Record<string, unknown>): Promise<unknown>;
    instruction(op: string, params: Record<string, unknown>): Promise<unknown>;
  },
  health: ReturnType<typeof freshHealth>,
  duringAttach?: (dispose: () => void) => void,
): { readonly dispose: () => Promise<void> } => {
  const pool = electronDaemonConnection.createElectronDaemonConnectionService({
    enabled: true,
    authorityId: 'local-desktop',
    hold: () => health.getHold(),
    recovery: health.recovery,
    cleanupTimeoutMs: 1_000,
    attach: async (signal) => {
      signal.throwIfAborted();
      if (duringAttach) {
        duringAttach(() => void pool.dispose());
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal.throwIfAborted();
      }
      const closing = new AbortController();
      const transport = new AbortController();

      const { promise: transportClosed, resolve: closed } =
        Promise.withResolvers<void>();
      const hangUp = (): void => {
        if (!closing.signal.aborted) closing.abort();
        if (!transport.signal.aborted) transport.abort();
        closed();
      };
      const client = {
        identity: { authorityId: 'local-desktop', profile: 'core' },
        signal: closing.signal,
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map(
            Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
          ),
        },
        instruction: (
          op: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => {
          if (op === 'core.client.lease.acquire') {
            const lease: Record<string, unknown> = { ...params };
            delete lease._meta;
            delete lease.previousLeaseId;
            return Promise.resolve({
              ...lease,
              leaseId: 'lease-1',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              renewAfterMs: 15_000,
              revision: 0,
            });
          }
          if (op === 'core.client.lease.release') return Promise.resolve({});
          return daemon.instruction(op, params);
        },
        query: (
          op: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => daemon.query(op, params),
        connection: { transportClosed, signal: transport.signal },
        close: (): Promise<void> => {
          hangUp();
          return Promise.resolve();
        },
        drop: hangUp,
      };
      return client as never;
    },
  });
  jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue(pool);
  return pool;
};

describe('device MCP config toggle and index listing on the daemon (CAN-10242)', () => {
  const SERVER_ID = 'd8607000-0000-4000-8000-000000000000';
  const CONFIG_IDS = ['c1', 'c2'];
  const created = '2026-12-07T00:00:00.000Z';
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  let daemonIndexList:
    | 'invalidResult'
    | 'connectionLost'
    | 'declined'
    | 'served' = 'invalidResult';
  let daemonReachable = true;
  let sessionClosure = new AbortController();
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = serverHandlerContext('mcp-toggle-golden');
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  const serverPath = (): string => getMcpServerFilePath(SERVER_ID);

  function seedServer(): Promise<void> {
    return seedDeviceServer(SERVER_ID, 'Toggle fixture', CONFIG_IDS, created);
  }

  async function serverExists(): Promise<boolean> {
    return readFile(serverPath(), 'utf8').then(
      () => true,
      () => false,
    );
  }

  const daemon = {
    query: jest.fn(
      (op: string, params: Record<string, unknown>): Promise<unknown> => {
        sent.push({ op, params });
        if (op !== 'core.catalog.mcpServer.index.list')
          return Promise.reject(new Error(`unexpected ${op}`));
        if (daemonIndexList === 'served')
          return (async (): Promise<unknown> =>
            CatalogMcpServerIndexListResultSchema.parse(
              await handlers().queries[op](
                CatalogMcpServerIndexListParamsSchema.parse(params),
                handlerContext,
              ),
            ))();
        if (daemonIndexList === 'connectionLost')
          return Promise.reject(
            electronDaemonConnection.markUnreachable(
              new Error('socket closed'),
              'connection_lost',
            ),
          );
        if (daemonIndexList === 'declined')
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Not served here.',
              retry: { kind: 'never' },
            }),
          );
        return Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'The operation returned an invalid result.',
            retry: { kind: 'never' },
          }),
        );
      },
    ),
    instruction: jest.fn(
      async (op: string, params: Record<string, unknown>) => {
        if (sessionClosure.signal.aborted)
          throw new CanopyClientError({
            kind: 'cancelled',
            message: 'The client was closed.',
            retry: { kind: 'never' },
          });
        sent.push({ op, params });
        if (op !== 'core.catalog.mcpServer.config.setEnabled')
          throw new Error(`unexpected ${op}`);
        return handlers().instructions[op](
          CatalogMcpServerConfigSetEnabledParamsSchema.parse(params),
          handlerContext,
        );
      },
    ),
  };

  const ops = (): string[] => sent.map(({ op }) => op);

  beforeEach(() => {
    jest.restoreAllMocks();
    sent.length = 0;
    daemonIndexList = 'invalidResult';
    daemonReachable = true;
    sessionClosure = new AbortController();
    daemon.query.mockClear();
    daemon.instruction.mockClear();
    const dataRoot = paths.getDataDir();
    const repository = new McpServerDiskRepository(dataRoot);
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      listStatusesForAccount: jest.fn(),
      recordReportedHealth: jest.fn(),
      loadIndex: () => repository.loadIndexWithUrlBackfill(),
      loadServer: jest.fn(),
      saveServer: jest.fn(),
      deleteServer: jest.fn(),
      planDelete: jest.fn(),
      setConfigEnabled: (serverId, configId, enabled, signal) =>
        repository.setConfigEnabled(serverId, configId, enabled, signal),
      checkHealth: jest.fn(),
      testConnection: jest.fn(),
      getTools: jest.fn(),
      listDetected: jest.fn(),
      transportDigest: jest.fn(),
    });
    setupDeviceRoute(dataRoot, () => daemonReachable);
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            get signal(): AbortSignal {
              return sessionClosure.signal;
            },
            manifest: { has: (): boolean => true },
            query: daemon.query,
            instruction: daemon.instruction,
          },
        }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it("the Orchestrator's read host lists through the daemon's read seam: a listing that fails, loses its reply, is declined or can't reach the daemon refuses and writes nothing; a served one backfills on the daemon and tells Installed Items (CAN-10242 W2b)", async () => {
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            get signal(): AbortSignal {
              return sessionClosure.signal;
            },
            manifest: {
              has: (): boolean => true,
              schemaRevisions: new Map(
                Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
              ),
            },
            query: daemon.query,
            instruction: daemon.instruction,
          },
        }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    for (const [failure, code] of [
      ['invalidResult', 'external.background_service_unavailable'],
      ['connectionLost', 'external.service_unavailable'],
      ['declined', 'external.background_service_unavailable'],
      ['unreachable', 'external.service_unavailable'],
    ] as const) {
      await seedServer();
      const stored = await readFile(getMcpServersIndexFilePath(), 'utf8');
      sent.length = 0;
      daemonIndexList = failure === 'unreachable' ? 'invalidResult' : failure;
      daemonReachable = failure !== 'unreachable';
      const refused = await readMcpServersIndexForPresentation().catch(
        (error: unknown) => error,
      );
      expect([
        failure,
        isMcpServerReadRefusal(refused),
        readErrorClassification(refused)?.code,
      ]).toEqual([failure, true, code]);
      expect([failure, ops()]).toEqual([
        failure,
        failure === 'unreachable' ? [] : ['core.catalog.mcpServer.index.list'],
      ]);
      expect([
        failure,
        await readFile(getMcpServersIndexFilePath(), 'utf8'),
      ]).toEqual([failure, stored]);
      expect(await serverExists()).toBe(true);
    }

    await seedServer();
    daemonIndexList = 'served';
    daemonReachable = true;
    sent.length = 0;
    const events = await import('../installed-items/installed-item-events');
    const notified = jest
      .spyOn(events, 'notifyInstalledItemsChanged')
      .mockImplementation(() => undefined);
    const index = await readMcpServersIndexForPresentation();
    expect(index.servers.find((row) => row.id === SERVER_ID)).toMatchObject({
      urlHost: 'example.test',
      urlScheme: 'https',
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.index.list']);
    expect(sent[0]?.params).toMatchObject({ revision: 2 });
    expect(notified).toHaveBeenCalledTimes(1);
    const reread: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const rows =
      isRecord(reread) && Array.isArray(reread.servers) ? reread.servers : [];
    expect(
      rows.find((row: unknown) => isRecord(row) && row.id === SERVER_ID),
    ).toMatchObject({ urlHost: 'example.test', urlScheme: 'https' });
  });

  async function storedToggleState(): Promise<{
    updatedAt: unknown;
    enabled: Record<string, unknown>;
    indexed: Record<string, unknown>;
  }> {
    const file: unknown = JSON.parse(await readFile(serverPath(), 'utf8'));
    const server = record(file, 'server');
    const configs = Array.isArray(server.configs) ? server.configs : [];
    const index: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const rows =
      isRecord(index) && Array.isArray(index.servers) ? index.servers : [];
    const row: unknown = rows.find(
      (entry: unknown) => isRecord(entry) && entry.id === SERVER_ID,
    );
    const rowConfigs =
      isRecord(row) && Array.isArray(row.configs) ? row.configs : [];
    const enabledById = (list: unknown[]): Record<string, unknown> =>
      Object.fromEntries(
        list.flatMap((config: unknown) =>
          isRecord(config) && typeof config.id === 'string'
            ? [[config.id, config.enabled]]
            : [],
        ),
      );
    return {
      updatedAt: record(server, 'definition').updatedAt,
      enabled: enabledById(configs),
      indexed: enabledById(rowConfigs),
    };
  }

  const toggles = (): { op: string; params: Record<string, unknown> }[] =>
    sent.filter(({ op }) => op === 'core.catalog.mcpServer.config.setEnabled');
  it('a toggle runs on the daemon in one turn, checked before the send, again right before it and after the reply; a no-op republishes only the index row', async () => {
    await seedServer();
    const checks: number[] = [];
    const validateCurrent = jest.fn((): Promise<void> => {
      checks.push(toggles().length);
      return Promise.resolve();
    });
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, validateCurrent),
    ).resolves.toBeUndefined();
    expect(checks).toEqual([0, 0, 1]);
    expect(toggles().map(({ params }) => params)).toEqual([
      { serverId: SERVER_ID, configId: 'c1', enabled: false },
    ]);
    const toggled = await storedToggleState();
    expect(toggled.enabled).toEqual({ c1: false, c2: true });
    expect(toggled.indexed).toEqual({ c1: false, c2: true });
    expect(toggled.updatedAt).not.toBe(created);

    const index: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const staleRow: unknown =
      isRecord(index) && Array.isArray(index.servers)
        ? index.servers[0]
        : undefined;
    const staleConfigs =
      isRecord(staleRow) && Array.isArray(staleRow.configs)
        ? staleRow.configs
        : [];
    for (const config of staleConfigs)
      if (isRecord(config) && config.id === 'c2') config.enabled = false;
    await writeFile(getMcpServersIndexFilePath(), JSON.stringify(index));
    await setInstalledMcpConfigEnabled(SERVER_ID, 'c2', true);
    expect(await storedToggleState()).toEqual({
      updatedAt: toggled.updatedAt,
      enabled: { c1: false, c2: true },
      indexed: { c1: false, c2: true },
    });

    await writeFile(
      getMcpServersIndexFilePath(),
      JSON.stringify({ version: 1, servers: [] }),
    );
    await setInstalledMcpConfigEnabled(SERVER_ID, 'c2', true);
    expect(await storedToggleState()).toEqual({
      updatedAt: toggled.updatedAt,
      enabled: { c1: false, c2: true },
      indexed: { c1: false, c2: true },
    });

    const named: unknown = JSON.parse(await readFile(serverPath(), 'utf8'));
    const namedConfigs = record(named, 'server').configs;
    if (Array.isArray(namedConfigs) && isRecord(namedConfigs[0]))
      namedConfigs[0].id = 'Default';
    await writeFile(serverPath(), JSON.stringify(named));
    await setInstalledMcpConfigEnabled(SERVER_ID, 'Default', true);
    expect(await storedToggleState()).toMatchObject({
      enabled: { Default: true, c2: true },
      indexed: { Default: true, c2: true },
    });
  });

  it('a toggle of a missing server, a missing config or an unusable file refuses with the errors main threw, and a failed check sends nothing', async () => {
    await seedServer();
    await expect(
      setInstalledMcpConfigEnabled('f8607', 'c1', true),
    ).rejects.toThrow(McpConfigNotFoundError);
    await expect(
      setInstalledMcpConfigEnabled('f8607', 'c1', true),
    ).rejects.toMatchObject({ target: 'server' });
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c3', true),
    ).rejects.toMatchObject({
      name: 'McpConfigNotFoundError',
      target: 'config',
    });

    sent.length = 0;
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, () =>
        Promise.reject(new Error('scope changed')),
      ),
    ).rejects.toThrow('scope changed');
    expect(toggles()).toEqual([]);

    const beforeSend = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('scope changed before the send'));
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, beforeSend),
    ).rejects.toThrow('scope changed before the send');
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual({
      c1: true,
      c2: true,
    });

    const after = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('scope changed'));
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, after),
    ).rejects.toThrow('scope changed');
    expect((await storedToggleState()).enabled).toEqual({
      c1: false,
      c2: true,
    });

    await writeFile(serverPath(), '{');
    const unusable: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      true,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(unusable).toBeInstanceOf(McpConfigStateError);
    expect(unusable).toMatchObject({ document: 'server', state: 'malformed' });
    expect(await readFile(serverPath(), 'utf8')).toBe('{');

    await seedServer();
    await writeFile(getMcpServersIndexFilePath(), '{');
    const unusableIndex: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      false,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(unusableIndex).toBeInstanceOf(McpConfigStateError);
    expect(unusableIndex).toMatchObject({
      document: 'index',
      state: 'malformed',
    });
    expect(await readFile(getMcpServersIndexFilePath(), 'utf8')).toBe('{');
  });

  it('a session that closes while a toggle waits for its turn sent nothing: it refuses as the outage for every caller and never runs in process (CAN-10242 W2b), under W5 recovery too; a session lost after the send is never replayed', async () => {
    await seedServer();

    const ordinary = electronDaemonHealth.getElectronDaemonHealth();
    const toggle = (check?: () => Promise<void>): Promise<void> =>
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, check);
    for (const stage of ['queued', 'recovery', 'acquire']) {
      sessionClosure = new AbortController();
      const health = freshHealth();
      if (stage === 'acquire') {
        jest
          .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
          .mockImplementationOnce(() => {
            health.beginRecovery();
            return Promise.reject(new Error('daemon socket dir missing'));
          });
      }
      const error = await rejectionOf(
        toggle(
          atCheck(2, () => {
            if (stage === 'recovery') health.beginRecovery();
            sessionClosure.abort();
          }),
        ),
      );
      expect(error).toMatchObject({ payload: daemonOutageError().payload });
      if (stage === 'queued')
        expect(readErrorClassification(error)?.code).toBe(
          'external.service_unavailable',
        );
      expect(toggles()).toEqual([]);
      expect((await storedToggleState()).enabled).toEqual({
        c1: true,
        c2: true,
      });
    }
    const health = freshHealth();
    sessionClosure = new AbortController();
    const read = jest.fn().mockResolvedValue({
      index: { version: 1, servers: [] },
      backfilled: false,
    });
    await expect(
      loadMcpServerIndexInDaemon(read, {
        serializeDaemonCall: (fn) => {
          health.beginRecovery();
          sessionClosure.abort();
          return fn();
        },
      }),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(read).toHaveBeenCalledTimes(1);
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue(ordinary);
    sessionClosure = new AbortController();
    daemon.instruction.mockImplementationOnce((op, params) => {
      sent.push({ op, params });
      sessionClosure.abort();
      return Promise.reject(new Error('socket closed'));
    });
    await expect(toggle()).rejects.toMatchObject({
      payload: daemonUnconfirmedWriteError().payload,
    });
    expect(toggles()).toHaveLength(1);
    expect((await storedToggleState()).enabled).toEqual({ c1: true, c2: true });
  });
  it('matches every lease-fenced refusal the control plane sends', async () => {
    const source = await readFile(
      join(
        __dirname,
        '../../../../../packages/core-runtime/src/node/daemon/control-plane.ts',
      ),
      'utf8',
    );
    for (const message of Object.values(DAEMON_LEASE_FENCED_MESSAGES))
      expect(source).toContain(`message: '${message}'`);
  });

  it('a toggle the session proxy refused unforwarded sent nothing, and under W5 recovery a toggle refuses as the outage wherever the service refused it or could not serve it, never in process (CAN-10242 W2b); reads answer as before', async () => {
    await seedServer();
    const outagePayload = { payload: daemonOutageError().payload };
    const connections = electronDaemonAccess.getElectronDaemonConnections();
    const filesContext = jest.mocked(
      electronDaemonAccess.getElectronDaemonFilesContext,
    );
    const dataRoot = paths.getDataDir();
    const window = { windowCall: true };
    const unchanged = { c1: true, c2: true };

    const toggle = (check?: () => Promise<void>): Promise<void> =>
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, check);
    const restore = (): void => {
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue(connections);
    };
    const attach = realPool(daemon, freshHealth(), (dispose) => dispose());
    const closed = await rejectionOf(toggle());
    await attach.dispose();
    restore();
    expect(
      electronDaemonConnection.isElectronDaemonPreForwardRefusal(closed),
    ).toBe(true);
    expect(closed).toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
    jest
      .spyOn(connections, 'get')
      .mockRejectedValueOnce(electronDaemonConnection.electronDaemonRefusal());
    expect(
      electronDaemonConnection.isElectronDaemonRefusal(
        await rejectionOf(toggle()),
      ),
    ).toBe(true);
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual(unchanged);
    for (const stage of [
      'proxy',
      'closed',
      'refused',
      'root',
      'declined',
      'latched',
    ]) {
      restore();
      const health = freshHealth();
      const recover = (): void => {
        health.beginRecovery();
      };
      const pool =
        stage === 'proxy'
          ? realPool(daemon, health)
          : stage === 'closed'
            ? realPool(daemon, health, (dispose) => {
                dispose();
                recover();
              })
            : undefined;
      if (stage === 'refused' || stage === 'root') {
        filesContext.mockImplementationOnce(() => {
          recover();
          return Promise.resolve({
            authorityId: 'local-desktop',
            canonicalDataRoot:
              stage === 'root' ? dataRoot + '-elsewhere' : dataRoot,
          });
        });
        if (stage === 'refused')
          jest
            .spyOn(connections, 'get')
            .mockRejectedValueOnce(
              electronDaemonConnection.electronDaemonRefusal(),
            );
      }
      if (stage === 'declined')
        daemon.instruction.mockImplementationOnce(() => {
          recover();
          return Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Not served here.',
              retry: { kind: 'never' },
            }),
          );
        });
      if (stage === 'latched') recover();
      try {
        await expect(
          toggle(stage === 'proxy' ? atCheck(2, recover) : undefined),
        ).rejects.toMatchObject(outagePayload);
      } finally {
        await pool?.dispose();
      }
      expect(toggles()).toEqual([]);
      expect((await storedToggleState()).enabled).toEqual(unchanged);
    }
    restore();
    const before = await Promise.all([
      readFile(serverPath(), 'utf8'),
      readFile(getMcpServersIndexFilePath(), 'utf8'),
    ]);
    const stored: unknown = JSON.parse(before[0]);
    const server = record(stored, 'server');
    freshHealth();
    filesContext.mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: `${dataRoot}-elsewhere`,
    });

    await expect(toggle()).rejects.toMatchObject(outagePayload);
    const edit = {
      ...server,
      definition: {
        ...record(server, 'definition'),
        name: 'Saved from another data root',
      },
    };
    await expect(
      handler(MCP_SERVER_CHANNELS.SAVE_SERVER)(
        { sender: { id: CONTROLLER_SENDER } },
        edit,
      ),
    ).rejects.toMatchObject(outagePayload);
    expect(toggles()).toEqual([]);
    expect(ops()).not.toContain('core.catalog.mcpServer.save');
    expect(
      await Promise.all([
        readFile(serverPath(), 'utf8'),
        readFile(getMcpServersIndexFilePath(), 'utf8'),
      ]),
    ).toEqual(before);
    filesContext.mockImplementation(() =>
      Promise.resolve({
        authorityId: 'local-desktop',
        canonicalDataRoot: dataRoot,
      }),
    );

    const readInProcess = jest.fn(() =>
      Promise.resolve({
        index: { version: 1 as const, servers: [] },
        backfilled: false,
      }),
    );
    for (const options of [undefined, window]) {
      const readHealth = freshHealth();
      const readPool = realPool(daemon, readHealth);
      const read = await rejectionOf(
        loadMcpServerIndexInDaemon(readInProcess, {
          ...options,
          serializeDaemonCall: (fn) => {
            readHealth.beginRecovery();
            return fn();
          },
        }),
      );
      await readPool.dispose();

      expect(read).toBeInstanceOf(Error);
    }
    expect(readInProcess).not.toHaveBeenCalled();
    expect(ops()).not.toContain('core.catalog.mcpServer.index.list');
    await expect(
      loadMcpServerIndexInDaemon(readInProcess),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(readInProcess).toHaveBeenCalledTimes(1);
  });
  it("Installed Items: a toggle from this computer's window, or a paired controller's across the tunnel, whose session closes before the send is refused as the service's outage in the item's status and writes nothing (CAN-10242 W2b)", async () => {
    jest
      .spyOn(pluginMutationRoute, 'runDaemonPluginMutation')
      .mockImplementation(pluginMutationPeer().runDaemonPluginMutation);
    const { registerInstalledItemHandlers } =
      await import('../ipc/installed-items');
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    const collections = await import('../collections/collection-store');
    jest
      .spyOn(collections, 'readCollectionIndexForContext')
      .mockResolvedValue({ version: 2, collections: [] });
    const stop = registerInstalledItemHandlers();
    const workspace = getWorkspaceContextService();
    const whenIdle = workspace.whenIdle.bind(workspace);
    const acquire = jest.spyOn(
      electronDaemonAccess.getElectronDaemonConnections(),
      'get',
    );
    jest.spyOn(workspace, 'whenIdle').mockImplementation(() => {
      if (acquire.mock.calls.length > 0) sessionClosure.abort();
      return whenIdle();
    });
    const target = { kind: 'mcp-config', serverId: SERVER_ID, configId: 'c1' };
    daemonIndexList = 'served';
    acquire.mockImplementation(() => {
      if (sessionClosure.signal.aborted) sessionClosure = new AbortController();
      const closure = sessionClosure.signal;
      return Promise.resolve({
        client: {
          get signal(): AbortSignal {
            return closure;
          },
          manifest: {
            has: (): boolean => true,
            schemaRevisions: new Map(
              Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
            ),
          },
          query: daemon.query,
          instruction: daemon.instruction,
        },
      } as unknown as Awaited<
        ReturnType<
          ReturnType<
            typeof electronDaemonAccess.getElectronDaemonConnections
          >['get']
        >
      >);
    });
    try {
      for (const sender of [1, CONTROLLER_SENDER]) {
        await seedServer();
        sessionClosure = new AbortController();
        acquire.mockClear();
        sent.length = 0;
        const request = { target, status: 'disabled' };
        const result = await itemRequest(
          sender,
          INSTALLED_ITEM_CHANNELS.SET_STATUS,
          request,
        );
        expect(isRecord(result) && result.errors).toEqual([
          {
            target,
            code: 'transition_failed',
            message: daemonOutageError().message,
            retryable: true,
          },
        ]);
        expect(toggles()).toEqual([]);
        expect((await storedToggleState()).enabled).toEqual({
          c1: true,
          c2: true,
        });
      }
    } finally {
      stop();
    }
  }, 30_000);
});

import { lstat as lstatFile, rm, unlink as unlinkFile } from 'node:fs/promises';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import {
  createMcpDeleteProjectOwnerCheck,
  McpRemovalRefusedError,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  CatalogMcpServerDeleteParamsSchema,
  CatalogMcpServerDeletePlanParamsSchema,
  CatalogMcpServerRefsRewriteParamsSchema,
  type CatalogMcpServerDeleteScopeFence,
  type CatalogMcpServerLeafIdentity,
} from '@canopy/protocol/canopy-core';
import {
  readServer,
  reconcileInstalledDeviceMcpServerAbsent,
  rewriteMcpServerRefsOutcome,
  uninstallInstalledDeviceMcpServer,
} from '../ipc/mcp-servers';
import { rewriteMcpServerRefs } from '../mcp/server-ref-rewrite';
import {
  projectMcpServerData,
  projectMcpServerFile,
} from '../mcp/server-secret-view';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { McpRefRewriteOutcome as RefRewriteOutcome } from '../mcp/server-ref-rewrite-outcome';
import { rewriteMcpRefsInDaemon } from '../lib/daemon-mcp-server-route';
import { mcpConfigDisk } from '../mcp/config-repository';
import type * as AccountRouting from '../mcp/account-routing';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import * as pluginMutationRoute from '../lib/daemon-plugin-mutation-route';
import { pluginMutationPeer } from '../plugins/__tests__/plugin-mutation-peer';

describe('device MCP server deletes and uninstalls through IPC and the daemon (CAN-8607, CAN-10242)', () => {
  const DELETE_ID = 'd8607000-0000-4000-8000-000000000000';
  const CONFIG_IDS = ['c1', 'c2'];
  const created = '2026-12-07T00:00:00.000Z';
  const OTHER_SIGN_IN_ID = 'd8607000-0000-4000-8000-0000000000ff';
  const daemonClears: [string, string[]][] = [];
  const cleared = (): [string, string[]][] => daemonClears;
  let daemonClearFails = false;
  async function realSignIns(
    id = DELETE_ID,
    configIds: readonly string[] = CONFIG_IDS,
  ): Promise<{
    readonly seeded: Record<string, unknown>;
    readonly stored: () => Promise<unknown>;
    readonly dispose: () => Promise<void>;
  }> {
    const tokenStorePath = paths.getMcpOAuthTokenStorePath();
    const seeded = Object.fromEntries(
      [
        ...configIds.map((configId) => [id, configId]),
        [OTHER_SIGN_IN_ID, 'c1'],
      ].map(([serverId, configId]) => [
        `${serverId}:${configId}`,
        {
          serverId,
          configId,
          encryptedAccessTokenBase64: 'c2lnbmVkLWlu',
          tokenType: 'Bearer',
          updatedAt: created,
        },
      ]),
    );
    await mkdir(dirname(tokenStorePath), { recursive: true });
    await writeFile(
      tokenStorePath,
      JSON.stringify({ version: 1, records: seeded }),
    );
    return {
      seeded,
      stored: async () => {
        const store: unknown = JSON.parse(
          await readFile(tokenStorePath, 'utf8'),
        );
        return isRecord(store) ? store.records : undefined;
      },
      dispose: () => rm(tokenStorePath, { force: true }),
    };
  }
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  let daemonDelete:
    | 'run'
    | 'refuse'
    | 'indexWriteFailed'
    | 'unlinkFailed'
    | 'leaseExpired'
    | 'connectionLost'
    | 'deadlineExceeded' = 'run';
  let daemonReachable = true;
  let deleteRevision = 2;
  let sessionClosure = new AbortController();
  let closeNextMcpSession = false;
  const writesCatalog = (caller: unknown): boolean =>
    typeof caller === 'object' &&
    caller !== null &&
    'grants' in caller &&
    Array.isArray(caller.grants) &&
    caller.grants.includes(CATALOG_GRANTS.write);
  const refuseIfClosed = (): void => {
    if (sessionClosure.signal.aborted)
      throw new CanopyClientError({
        kind: 'cancelled',
        message: 'The client was closed.',
        retry: { kind: 'never' },
      });
  };
  let daemonPlan: 'run' | 'connectionLost' | 'sessionClosed' | 'declined' =
    'run';
  let daemonContext: 'run' | 'connectionLost' = 'run';
  const CORE_CONTEXT = {
    context: { kind: 'personal' },
    revision: 4,
    organizations: [],
    accountEpoch: 7,
    instanceId: 'core-context-1',
  } as const;
  let coreContextRevision: number = CORE_CONTEXT.revision;
  let afterIndexListing: (() => Promise<void>) | null = null;
  let scopeHoldsAtCommit: (
    fence: CatalogMcpServerDeleteScopeFence,
  ) => boolean = (): boolean => true;
  let removalFlow = false;
  let daemonRepository: McpServerDiskRepository | null = null;
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = serverHandlerContext('mcp-delete-golden');
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  const serverPath = (id = DELETE_ID): string => getMcpServerFilePath(id);

  function seedServer(
    id = DELETE_ID,
    configIds: readonly string[] = CONFIG_IDS,
  ): Promise<void> {
    return seedDeviceServer(id, 'Delete fixture', configIds, created);
  }

  async function leaf(
    id = DELETE_ID,
  ): Promise<CatalogMcpServerLeafIdentity | null> {
    const stats = await lstatFile(serverPath(id), { bigint: true }).catch(
      () => null,
    );
    return stats
      ? {
          device: String(stats.dev),
          inode: String(stats.ino),
          birth: String(stats.birthtimeNs),
          modified: String(stats.mtimeNs),
          size: String(stats.size),
        }
      : null;
  }

  async function serverExists(id = DELETE_ID): Promise<boolean> {
    return readFile(serverPath(id), 'utf8').then(
      () => true,
      () => false,
    );
  }

  async function indexedConfigIds(): Promise<string[]> {
    const index: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const servers =
      isRecord(index) && Array.isArray(index.servers) ? index.servers : [];
    const row: unknown = servers.find(
      (entry: unknown) => isRecord(entry) && entry.id === DELETE_ID,
    );
    const configs =
      isRecord(row) && Array.isArray(row.configs) ? row.configs : [];
    return configs.flatMap((config: unknown) =>
      isRecord(config) && typeof config.id === 'string' ? [config.id] : [],
    );
  }

  const daemon = {
    query: jest.fn(
      async (
        op: string,
        params: Record<string, unknown>,
        reconnected = false,
      ) => {
        if (!reconnected) refuseIfClosed();
        if (op === 'core.catalog.mcpServer.get') {
          try {
            return await handlers().queries[op](
              CatalogMcpServerGetParamsSchema.parse(params),
              handlerContext,
            );
          } catch (error) {
            throw error instanceof CanopyOperationError
              ? new CanopyClientError(error.payload)
              : error;
          }
        }
        if (op === 'core.catalog.mcpServer.index.list') {
          if (daemonRepository === null)
            throw new Error('no daemon repository');
          const listed = await daemonRepository.loadIndexWithUrlBackfill();
          const after = afterIndexListing;
          afterIndexListing = null;
          await after?.();
          return listed;
        }
        sent.push({ op, params });
        if (op === 'core.workspace.context.get') {
          if (daemonContext === 'connectionLost')
            throw electronDaemonConnection.markUnreachable(
              new Error('socket closed'),
              'connection_lost',
            );
          return { ...CORE_CONTEXT, revision: coreContextRevision };
        }
        if (op !== 'core.catalog.mcpServer.delete.plan')
          throw new Error(`unexpected ${op}`);
        if (daemonPlan === 'declined')
          throw new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'Declined.',
            retry: { kind: 'never' },
          });
        const planned = await handlers().queries[op](
          CatalogMcpServerDeletePlanParamsSchema.parse(params),
          handlerContext,
        );
        if (daemonPlan === 'connectionLost')
          throw electronDaemonConnection.markUnreachable(
            new Error('socket closed'),
            'connection_lost',
          );
        if (daemonPlan === 'sessionClosed') {
          sessionClosure.abort();
          throw new CanopyClientError({
            kind: 'cancelled',
            message: 'The client was closed.',
            retry: { kind: 'never' },
          });
        }
        return planned;
      },
    ),
    instruction: jest.fn(
      async (op: string, params: Record<string, unknown>) => {
        refuseIfClosed();
        sent.push({ op, params });
        if (op !== 'core.catalog.mcpServer.delete')
          throw new Error(`unexpected ${op}`);
        if (daemonDelete === 'refuse')
          throw new CanopyClientError({
            kind: 'failed_precondition',
            message: 'Refused.',
            retry: { kind: 'never' },
          });
        if (daemonDelete === 'indexWriteFailed') {
          await unlinkFile(serverPath());
          throw new CanopyClientError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.indexWriteFailed',
            message: 'Index write failed.',
            retry: { kind: 'never' },
          });
        }
        if (daemonDelete === 'unlinkFailed')
          throw new CanopyClientError({
            kind: 'unavailable',
            code:
              params.revision === 2
                ? 'core.catalog.mcpServer.unlinkFailed'
                : 'core.catalog.mcpServer.indexWriteFailed',
            message: 'Unlink failed.',
            retry: { kind: 'same_request' },
          });
        const result = await handlers().instructions[op](
          CatalogMcpServerDeleteParamsSchema.parse(params),
          handlerContext,
        );
        if (daemonDelete === 'leaseExpired')
          throw new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'never' },
          });
        if (daemonDelete === 'connectionLost')
          throw electronDaemonConnection.markUnreachable(
            new Error('socket closed'),
            'connection_lost',
          );
        if (daemonDelete === 'deadlineExceeded')
          throw new CanopyClientError({
            kind: 'deadline_exceeded',
            message: 'The operation deadline was exceeded.',
            retry: { kind: 'same_request' },
          });
        return result;
      },
    ),
  };

  const deletes = (): { op: string; params: Record<string, unknown> }[] =>
    sent.filter(({ op }) => op === 'core.catalog.mcpServer.delete');
  let installedItems: InstalledItemDaemonLoop | undefined;
  let installedItemsReachable: boolean | undefined;
  const ops = (): string[] => sent.map(({ op }) => op);
  const ownErrors = (result: unknown): unknown => {
    const errors = isRecord(result) ? result.errors : undefined;
    return Array.isArray(errors)
      ? errors.filter(
          (error: unknown) =>
            !(
              isRecord(error) &&
              error.code === 'state_unavailable' &&
              error.message ===
                'Current installed-item state is unavailable.' &&
              error.retryable === true &&
              Object.keys(error).length === 4
            ),
        )
      : errors;
  };

  function windowDelete(id = DELETE_ID, sender = 1): Promise<unknown> {
    return Promise.resolve(
      handler(MCP_SERVER_CHANNELS.DELETE_SERVER)(
        { sender: { id: sender } },
        id,
      ),
    );
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    sent.length = 0;
    daemonDelete = 'run';
    daemonPlan = 'run';
    daemonContext = 'run';
    coreContextRevision = CORE_CONTEXT.revision;
    afterIndexListing = null;
    scopeHoldsAtCommit = (): boolean => true;
    removalFlow = false;
    daemonReachable = true;
    deleteRevision = 2;
    sessionClosure = new AbortController();
    closeNextMcpSession = false;
    daemonClears.length = 0;
    daemonClearFails = false;
    daemon.query.mockClear();
    daemon.instruction.mockClear();
    mockForgottenHarnessInstalls.length = 0;
    installedItems?.close();
    installedItemsReachable = undefined;
    installedItems = installedItemDaemonLoop({
      dataRoot: () => paths.getDataDir(),
      reachable: () => installedItemsReachable ?? daemonReachable,
    });
    const runTicketed = pluginMutationRoute.runDaemonPluginMutation;
    const ticketPeer = pluginMutationPeer();
    jest
      .spyOn(pluginMutationRoute, 'runDaemonPluginMutation')
      .mockImplementation((operation) =>
        daemonReachable
          ? ticketPeer.runDaemonPluginMutation(operation)
          : runTicketed(operation),
      );
    const dataRoot = paths.getDataDir();
    const repository = new McpServerDiskRepository(dataRoot);
    daemonRepository = repository;
    const checkProjectOwner = createMcpDeleteProjectOwnerCheck(dataRoot);
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      listStatusesForAccount: jest.fn(),
      recordReportedHealth: jest.fn(),
      loadIndex: jest.fn(),
      loadServer: (serverId) => repository.loadServerView(serverId),
      saveServer: jest.fn(),
      deleteServer: (serverId, signal, precondition, scopeFence) => {
        if (!removalFlow && (precondition || scopeFence))
          return Promise.reject(new Error('unexpected delete precondition'));
        return repository.deleteServer(
          serverId,
          signal,
          precondition,
          scopeFence &&
            (async (commit): Promise<void> => {
              if (!scopeHoldsAtCommit(scopeFence))
                throw new McpRemovalRefusedError('scope_changed');
              const { project } = scopeFence;
              return commit(
                project &&
                  (async (write): Promise<void> => {
                    await checkProjectOwner(project);
                    await write();
                  }),
              );
            }),
          (configIds): Promise<void> => {
            daemonClears.push([serverId, [...configIds]]);
            return daemonClearFails
              ? Promise.reject(new Error('The vault is locked.'))
              : Promise.resolve();
          },
        );
      },
      planDelete: (serverId, signal) => repository.planDelete(serverId, signal),
      setConfigEnabled: jest.fn(),
      checkHealth: jest.fn(),
      testConnection: jest.fn(),
      getTools: jest.fn(),
      listDetected: jest.fn(),
      transportDigest: jest.fn(),
    });
    setupDeviceRoute(dataRoot, () => daemonReachable);
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn((caller: unknown) => {
          if (isInstalledItemUninstallCaller(caller) && installedItems)
            return installedItems.connection();
          if (closeNextMcpSession && writesCatalog(caller)) {
            closeNextMcpSession = false;
            sessionClosure.abort();
          }
          if (sessionClosure.signal.aborted && !writesCatalog(caller))
            return Promise.resolve(reconnectedReadSession);
          return Promise.resolve(mcpSession);
        }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >);
    const mcpSession = {
      client: {
        get signal(): AbortSignal {
          return sessionClosure.signal;
        },
        manifest: {
          has: (): boolean => true,
          get schemaRevisions(): Map<string, number> {
            return new Map([
              ...Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
              ['core.catalog.mcpServer.delete', deleteRevision],
              ['core.workspace.context.get', 2],
            ]);
          },
        },
        query: daemon.query,
        instruction: daemon.instruction,
      },
    };
    const reconnectedReadSession = {
      client: {
        signal: new AbortController().signal,
        manifest: mcpSession.client.manifest,
        query: (
          op: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => daemon.query(op, params, true),
        instruction: daemon.instruction,
      },
    };
  });

  afterAll(() => {
    installedItems?.close();
    installedItems = undefined;
    jest.restoreAllMocks();
  });

  it('requires the planned leaf before moves and keeps credentials after an uncertain chat write (CAN-9911)', async () => {
    await seedServer();
    registerMcpServerHandlers(() => null);
    const move = handler(MCP_SERVER_CHANNELS.REWRITE_REFS);
    const fingerprint = stableStringify(
      (
        await handlers().queries['core.catalog.mcpServer.get'](
          { serverId: DELETE_ID },
          handlerContext,
        )
      ).server,
    );
    const from = [{ serverId: DELETE_ID }];
    const to = { serverId: 'custom:new', configId: 'default' };
    const request = { from, to, retire: { serverId: DELETE_ID, fingerprint } };
    const rewrite = jest.mocked(rewriteMcpServerRefs);
    rewrite.mockReset();
    const serve = daemon.query.getMockImplementation();
    let plans = 0;
    daemon.query.mockImplementation(async (op, params, reconnected) => {
      if (!serve) throw new Error('no daemon');
      if (op === 'core.catalog.mcpServer.delete.plan' && ++plans === 1)
        return { source: null };
      return serve(op, params, reconnected);
    });
    try {
      await expect(move({}, request)).resolves.toEqual({
        globalDefaults: false,
        workspaces: 0,
        chats: 0,
        retired: 'changed',
      });
    } finally {
      if (serve) daemon.query.mockImplementation(serve);
    }
    expect(plans).toBe(1);
    expect(rewrite).not.toHaveBeenCalled();
    sent.length = 0;
    const scope = { workspaceId: 'project', worktreeId: 'main' };
    rewrite.mockImplementationOnce(async ({ from, to }) => ({
      globalDefaults: false,
      workspaces: 0,
      chats: await rewriteMcpRefsInDaemon({ scope, from, to }),
    }));
    daemon.instruction.mockImplementationOnce((op, params) => {
      sent.push({ op, params });
      return Promise.reject(
        electronDaemonConnection.markUnreachable(
          new Error('socket closed'),
          'connection_lost',
        ),
      );
    });
    await expect(move({}, request)).rejects.toThrow();
    expect(
      sent.filter(({ op }) =>
        [
          'core.catalog.mcpServer.delete.plan',
          'core.catalog.mcpServer.refs.rewriteScope',
          'core.catalog.mcpServer.delete',
        ].includes(op),
      ),
    ).toEqual([
      {
        op: 'core.catalog.mcpServer.delete.plan',
        params: { serverId: DELETE_ID },
      },
      {
        op: 'core.catalog.mcpServer.refs.rewriteScope',
        params: { scope, from, to },
      },
    ]);
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(
      CatalogMcpServerRefsRewriteParamsSchema.safeParse({ ...request, scope })
        .success,
    ).toBe(false);
    expect(cleared()).toEqual([]);
    expect(await serverExists()).toBe(true);
  });

  it('window delete publishes the removal even if clearing sign-ins fails', async () => {
    await seedServer();
    daemonClearFails = true;
    await expect(windowDelete()).resolves.toBeUndefined();
    expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
    expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
    expect(await serverExists()).toBe(false);
  });

  it('window delete distinguishes refusals, unlink failure and an incomplete index write', async () => {
    for (const [failure, phase, exists] of [
      ['refuse', 'preflight', true],
      ['unlinkFailed', 'serverUnlink', true],
      ['indexWriteFailed', 'indexUpdate', false],
    ] as const) {
      await seedServer();
      daemonDelete = failure;
      sent.length = 0;
      const error = await rejectionOf(windowDelete());
      expect(error).toMatchObject({
        phase,
        effects: failure === 'refuse' ? 'none' : 'unknown',
      });
      expect(readIpcOperationFailure(error)).toBeUndefined();
      expect(deletes()).toHaveLength(1);
      expect(await serverExists()).toBe(exists);
      expect(cleared()).toEqual([]);
    }
  });

  it('window and Remote Control refuse a closed delete session without sending or clearing credentials', async () => {
    await seedServer();
    for (const [sender, reason] of [
      [1, 'closed'],
      [CONTROLLER_SENDER, 'closed'],
      [1, 'down'],
      [1, 'old'],
    ] as const) {
      sessionClosure = new AbortController();
      closeNextMcpSession = reason === 'closed';
      daemonReachable = reason !== 'down';
      deleteRevision = reason === 'old' ? 1 : 2;
      const error = await rejectionOf(windowDelete(DELETE_ID, sender));
      if (reason === 'old')
        expect(error).toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      expect(readErrorClassification(error)?.code).toBe(
        reason === 'old'
          ? 'external.background_service_unavailable'
          : 'external.service_unavailable',
      );
      expect(sent).toEqual([]);
      expect(cleared()).toEqual([]);
      expect(await serverExists()).toBe(true);
      expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
    }
  });

  it('a lost delete reply never replays the window delete or uninstall', async () => {
    for (const caller of ['window', 'uninstall']) {
      removalFlow = caller === 'uninstall';
      for (const lost of [
        'leaseExpired',
        'connectionLost',
        'deadlineExceeded',
      ] as const) {
        await seedServer();
        sent.length = 0;
        daemonClears.length = 0;
        daemonDelete = lost;
        const error = await rejectionOf(
          removalFlow
            ? uninstallInstalledDeviceMcpServer(DELETE_ID, {
                recordRecovery: (): Promise<void> => Promise.resolve(),
              })
            : windowDelete(),
        );
        if (removalFlow)
          expect(error).toMatchObject({
            phase: 'serverUnlink',
            effects: 'unknown',
            serverUnlinked: false,
          });
        else
          expect(readErrorClassification(error)?.code).toBe(
            'external.state_changed',
          );
        expect(deletes()).toHaveLength(1);
        expect(await serverExists()).toBe(false);
        expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
        if (!removalFlow) {
          daemonDelete = 'run';
          await expect(windowDelete()).resolves.toBeUndefined();
          expect(cleared()).toEqual([
            [DELETE_ID, CONFIG_IDS],
            [DELETE_ID, []],
          ]);
        }
      }
    }
  });

  it("a 32-hex id, which an installed plugin's sign-in can share: the daemon's delete clears exactly the config ids its deleted index row named, and a retry, with no row left to name any, or an id with no definition, is deleted", async () => {
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const pluginConfigId = 'feedface0123456789abcdef01234567';
    const deviceConfigIds = ['c1', 'abcdef0123456789abcdef0123456789'];
    const tokens = await realSignIns(sharedId, [
      pluginConfigId,
      ...deviceConfigIds,
    ]);
    try {
      await seedServer(sharedId, deviceConfigIds);
      await expect(windowDelete(sharedId)).resolves.toBeUndefined();
      expect(await serverExists(sharedId)).toBe(false);
      expect(cleared()).toEqual([[sharedId, deviceConfigIds]]);

      daemonClears.length = 0;
      await seedServer(sharedId, deviceConfigIds);
      daemonDelete = 'connectionLost';
      await expect(windowDelete(sharedId)).rejects.toThrow();
      expect(await serverExists(sharedId)).toBe(false);
      daemonDelete = 'run';
      mockForgottenHarnessInstalls.length = 0;
      await expect(windowDelete(sharedId)).resolves.toBeUndefined();
      expect(mockForgottenHarnessInstalls).toEqual([sharedId]);
      expect(cleared()).toEqual([
        [sharedId, deviceConfigIds],
        [sharedId, []],
      ]);
      daemonClears.length = 0;

      const pluginId = '0123456789abcdef0123456789abcdef';
      await expect(windowDelete(pluginId)).resolves.toBeUndefined();
      expect(deletes().at(-1)?.params).toEqual({
        serverId: pluginId,
        revision: 2,
      });
      expect(cleared()).toEqual([[pluginId, []]]);
      expect(await tokens.stored()).toEqual(tokens.seeded);
    } finally {
      await tokens.dispose();
    }
  });

  (process.platform === 'win32' ? it.skip : it)(
    "a 32-hex delete whose definition is a FIFO is refused without opening it, so MCP's disk queue never stalls",
    async () => {
      const hexId = 'fedcba9876543210fedcba9876543210';
      const fifo = serverPath(hexId);
      await mkdir(dirname(fifo), { recursive: true });
      execFileSync('mkfifo', [fifo]);
      const release = (): void => {
        try {
          closeSync(
            openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK),
          );
        } catch {}
      };
      const settledSoon = <T>(work: Promise<T>): Promise<T | 'stalled'> =>
        Promise.race([
          work,
          new Promise<'stalled'>((resolve) => {
            setTimeout(() => resolve('stalled'), 5_000).unref();
          }),
        ]);
      try {
        const error = await settledSoon(rejectionOf(windowDelete(hexId)));
        release();
        expect(error).toMatchObject({ phase: 'preflight', effects: 'none' });
        expect(
          await settledSoon(mcpConfigRepository.readIndexForPresentation()),
        ).not.toBe('stalled');
        expect((await lstatFile(fifo)).isFIFO()).toBe(true);
        expect(cleared()).toEqual([]);
      } finally {
        release();
        await unlinkFile(fifo);
      }
    },
  );

  it("an installed server's uninstall plans, records its recovery, deletes only that definition, and the daemon clears that definition's sign-ins inside its delete; a clear that fails there still reports the server removed", async () => {
    removalFlow = true;
    await seedServer();
    const recorded: unknown[] = [];
    daemonClearFails = true;
    await uninstallInstalledDeviceMcpServer(DELETE_ID, {
      recordRecovery: (source) => {
        recorded.push(source);
        return Promise.resolve();
      },
    });
    expect(ops()).toEqual([
      'core.catalog.mcpServer.delete.plan',
      'core.catalog.mcpServer.delete',
    ]);
    expect(deletes()[0]?.params).toMatchObject({
      revision: 2,
      precondition: { source: recorded[0] },
    });
    expect(recorded).toHaveLength(1);
    expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
    expect(await serverExists()).toBe(false);
  });

  it("an uninstall checks the scope right before each send and fences its delete to the core's workspace context read right after: a scope that changed while the delete waited, or a core context not at main's checked revision, sends nothing, and one the core's fence refuses at its commit is main's scope check", async () => {
    removalFlow = true;

    const scope = {
      accountId: 'acct-a',
      revision: CORE_CONTEXT.revision,
      context: { kind: 'personal' as const },
    };
    const fence = {
      ...scope,
      instanceId: CORE_CONTEXT.instanceId,
      accountEpoch: CORE_CONTEXT.accountEpoch,
    };
    for (const stage of [
      'queued',
      'commit',
      'lost',
      'newer',
      'older',
      'read',
      'success',
    ]) {
      await seedServer();
      sent.length = 0;
      coreContextRevision =
        scope.revision + (stage === 'newer' ? 1 : stage === 'older' ? -1 : 0);
      daemonContext = stage === 'lost' ? 'connectionLost' : 'run';
      scopeHoldsAtCommit = (): boolean => stage !== 'commit';
      let recorded = false;
      const run = uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent: () =>
          (stage === 'queued' && recorded) ||
          (stage === 'read' && ops().includes('core.workspace.context.get'))
            ? Promise.reject(new Error('scope changed in the queue'))
            : Promise.resolve(),
        recordRecovery: () => {
          recorded = true;
          return Promise.resolve();
        },
        deleteScope: () => scope,
      });
      const success = stage === 'success';
      if (success) await run;
      else {
        const error = await rejectionOf(run);
        if (stage === 'lost')
          expect(error).toMatchObject({
            phase: 'preflight',
            effects: 'none',
            code: 'daemon_unreachable',
          });
        else if (stage === 'queued') expect(error).toBeInstanceOf(Error);
        else
          expect(readErrorClassification(error)?.code).toBe(
            'external.state_changed',
          );
      }
      const expected = ['core.catalog.mcpServer.delete.plan'];
      if (stage !== 'queued') expected.push('core.workspace.context.get');
      if (success || stage === 'commit') {
        expected.push('core.catalog.mcpServer.delete');
        expect(deletes()[0]?.params.scopeFence).toEqual(fence);
      }
      expect(ops()).toEqual(expected);
      expect(await serverExists()).toBe(!success);
      expect(cleared()).toEqual(success ? [[DELETE_ID, CONFIG_IDS]] : []);
    }
  });

  it('an uninstall refusal or failed unlink keeps the server and its sign-ins', async () => {
    removalFlow = true;
    await seedServer();
    for (const failure of ['refuse', 'unlinkFailed'] as const) {
      daemonDelete = failure;
      await expect(
        uninstallInstalledDeviceMcpServer(DELETE_ID, {
          recordRecovery: (): Promise<void> => Promise.resolve(),
        }),
      ).rejects.toMatchObject(
        failure === 'refuse'
          ? { effects: 'none' }
          : { phase: 'serverUnlink', serverUnlinked: false },
      );
      expect(await serverExists()).toBe(true);
      expect(cleared()).toEqual([]);
    }
  });

  it('an uninstall whose delete reply is lost leaves none of its sign-ins on the daemon, so no proxy route resolves one while the receipt waits for its resume', async () => {
    removalFlow = true;
    const tokens = await realSignIns();
    try {
      await seedServer();
      let whileDeleting: unknown;
      const run = daemon.instruction.getMockImplementation();
      daemon.instruction.mockImplementationOnce(async (op, params) => {
        whileDeleting = await tokens.stored();
        if (!run) throw new Error('no daemon');
        return run(op, params);
      });
      daemonDelete = 'connectionLost';
      await expect(
        uninstallInstalledDeviceMcpServer(DELETE_ID, {
          recordRecovery: (): Promise<void> => Promise.resolve(),
        }),
      ).rejects.toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'serverUnlink',
        effects: 'unknown',
      });
      expect(await serverExists()).toBe(false);
      expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
      expect(whileDeleting).toEqual(tokens.seeded);
      expect(await tokens.stored()).toEqual(tokens.seeded);
    } finally {
      await tokens.dispose();
    }
  });

  it("a 32-hex id's uninstall clears exactly its definition's config ids inside the delete; its resume after the definition is gone has no config id left to clear", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const deviceConfigIds = ['c1', 'abcdef0123456789abcdef0123456789'];
    await seedServer(sharedId, deviceConfigIds);
    await uninstallInstalledDeviceMcpServer(sharedId, {
      recordRecovery: (): Promise<void> => Promise.resolve(),
    });
    expect(await serverExists(sharedId)).toBe(false);
    expect(cleared()).toEqual([[sharedId, deviceConfigIds]]);

    await seedServer(sharedId, deviceConfigIds);
    const source = await leaf(sharedId);
    if (source === null) throw new Error('expected a seeded server');
    await handlers().instructions['core.catalog.mcpServer.delete'](
      CatalogMcpServerDeleteParamsSchema.parse({
        serverId: sharedId,
        revision: 2,
        precondition: { source },
      }),
      handlerContext,
    );
    daemonClears.length = 0;
    sent.length = 0;
    await uninstallInstalledDeviceMcpServer(sharedId, {
      expectedSource: source,
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.delete']);
    expect(cleared()).toEqual([[sharedId, []]]);
  });

  it("a fresh uninstall whose planned definition is gone and whose leftover row names a legacy config id is refused by the daemon's delete, as the in-process removal refused it: nothing is cleared or deleted", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    await seedServer(sharedId);
    const tokens = await realSignIns(sharedId, ['Default']);
    try {
      const refused: unknown = await uninstallInstalledDeviceMcpServer(
        sharedId,
        {
          recordRecovery: async () => {
            await unlinkFile(serverPath(sharedId));
            const index: unknown = JSON.parse(
              await readFile(getMcpServersIndexFilePath(), 'utf8'),
            );
            const rows =
              isRecord(index) && Array.isArray(index.servers)
                ? index.servers
                : [];
            const row: unknown = rows.find(
              (entry: unknown) => isRecord(entry) && entry.id === sharedId,
            );
            if (!isRecord(row)) throw new Error('expected an index row');
            row.configs = [{ id: 'Default', name: 'Default', enabled: true }];
            await writeFile(
              getMcpServersIndexFilePath(),
              JSON.stringify(index),
            );
          },
        },
      ).then(
        () => 'removed',
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'preflight',
        effects: 'none',
        code: 'preflight_refused',
        serverUnlinked: false,
      });
      expect([ops(), cleared()]).toEqual([
        ['core.catalog.mcpServer.delete.plan', 'core.catalog.mcpServer.delete'],
        [],
      ]);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(
        (await mcpConfigRepository.readIndex()).servers.map(({ id }) => id),
      ).toContain(sharedId);
    } finally {
      await tokens.dispose();
    }
  });

  it("a recorded uninstall resumes only its own definition; the daemon's precondition refuses a replaced one, with nothing cleared or changed", async () => {
    removalFlow = true;
    await seedServer();
    const recorded = await leaf();
    if (recorded === null) throw new Error('expected a seeded server');
    await unlinkFile(serverPath());
    await seedServer();
    await writeFile(serverPath(), `${await readFile(serverPath(), 'utf8')} `);
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        expectedSource: recorded,
      }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      effects: 'none',
      serverUnlinked: false,
    });
    expect([ops(), cleared()]).toEqual([['core.catalog.mcpServer.delete'], []]);
    expect(await serverExists()).toBe(true);
  });

  it("a resume never reads its recorded definition in main: with main's read of it failing, it still sends its delete, and the daemon deletes it and clears its sign-ins", async () => {
    removalFlow = true;
    await seedServer();
    const recorded = await leaf();
    if (recorded === null) throw new Error('expected a seeded server');
    const readDisk = mcpConfigDisk.readFile.bind(mcpConfigDisk);
    const unreadable = jest
      .spyOn(mcpConfigDisk, 'readFile')
      .mockImplementation((path, encoding) =>
        path === serverPath()
          ? Promise.reject(
              Object.assign(new Error('EACCES: permission denied'), {
                code: 'EACCES',
              }),
            )
          : readDisk(path, encoding),
      );
    try {
      await uninstallInstalledDeviceMcpServer(DELETE_ID, {
        expectedSource: recorded,
      });
      expect(unreadable.mock.calls.map(([path]) => path)).not.toContain(
        serverPath(),
      );
    } finally {
      unreadable.mockRestore();
    }
    expect(ops()).toEqual(['core.catalog.mcpServer.delete']);
    expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
    expect(await serverExists()).toBe(false);
  });

  it('a legacy reconcile drops only a leftover row: false for a live server, true once it is gone', async () => {
    removalFlow = true;
    await seedServer();
    await expect(
      reconcileInstalledDeviceMcpServerAbsent(DELETE_ID),
    ).resolves.toBe(false);
    expect(await serverExists()).toBe(true);
    await unlinkFile(serverPath());
    await expect(
      reconcileInstalledDeviceMcpServerAbsent(DELETE_ID),
    ).resolves.toBe(true);
    expect(await indexedConfigIds()).toEqual([]);
    expect(deletes().map(({ params }) => params.precondition)).toEqual([
      { absentOnly: true },
      { absentOnly: true },
    ]);
    expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
    daemonClears.length = 0;

    await seedServer();
    const legacy: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const legacyRows =
      isRecord(legacy) && Array.isArray(legacy.servers) ? legacy.servers : [];
    const legacyRow: unknown = legacyRows[0];
    if (isRecord(legacyRow) && Array.isArray(legacyRow.configs))
      legacyRow.configs = [{ id: 'Default', name: 'Default', enabled: true }];
    await writeFile(getMcpServersIndexFilePath(), JSON.stringify(legacy));
    await unlinkFile(serverPath());
    await expect(
      reconcileInstalledDeviceMcpServerAbsent(DELETE_ID),
    ).resolves.toBe(true);
    expect(await indexedConfigIds()).toEqual([]);
    expect(cleared()).toEqual([[DELETE_ID, ['Default']]]);
    daemonClears.length = 0;

    await seedServer();
    await unlinkFile(serverPath());
    sent.length = 0;
    const waiting = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('scope changed in the queue'));
    await expect(
      reconcileInstalledDeviceMcpServerAbsent(DELETE_ID, waiting),
    ).rejects.toThrow('scope changed in the queue');
    expect(deletes()).toEqual([]);
    expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
    expect(cleared()).toEqual([]);
  });

  it('an uninstall or reconcile whose session closes before a send, or whose step the session proxy refuses unforwarded, sent nothing: the outage, never in process (CAN-10242 W2b) or an unconfirmed delete, and a resume closed before its send clears nothing', async () => {
    removalFlow = true;

    await seedServer();
    const recorded = await leaf();
    if (!recorded) throw new Error('expected a seeded server');
    const tokens = await realSignIns();
    const connections = electronDaemonAccess.getElectronDaemonConnections();
    try {
      for (const [step, at, recovery] of [
        ['plan', 2, false],
        ['resume', 1, false],
        ['delete', 5, false],
        ['delete', 5, true],
        ['reconcile', 2, false],
        ['reconcile', 2, true],
      ] as const) {
        const reconcile = step === 'reconcile';
        if (reconcile && (await serverExists())) await unlinkFile(serverPath());
        sent.length = 0;
        sessionClosure = new AbortController();
        const health = freshHealth();
        const pool = recovery ? realPool(daemon, health) : undefined;
        const validateCurrent = atCheck(at, () => {
          if (recovery) health.beginRecovery();
          else sessionClosure.abort();
        });
        const error = await rejectionOf(
          reconcile
            ? reconcileInstalledDeviceMcpServerAbsent(
                DELETE_ID,
                validateCurrent,
              )
            : uninstallInstalledDeviceMcpServer(
                DELETE_ID,
                step === 'resume'
                  ? { expectedSource: recorded, validateCurrent }
                  : {
                      validateCurrent,
                      recordRecovery: (): Promise<void> => Promise.resolve(),
                    },
              ),
        );
        await pool?.dispose();
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue(connections);
        if (step === 'delete')
          expect(error).toMatchObject({
            phase: 'preflight',
            effects: 'none',
            code: 'daemon_unreachable',
          });
        else
          expect(readErrorClassification(error)?.code).toBe(
            'external.service_unavailable',
          );
        expect(ops()).toEqual(
          step === 'delete' ? ['core.catalog.mcpServer.delete.plan'] : [],
        );
        expect(await serverExists()).toBe(!reconcile);
        expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
        expect(cleared()).toEqual([]);
        expect(await tokens.stored()).toEqual(tokens.seeded);
      }
    } finally {
      await tokens.dispose();
    }
  });

  it('a removal whose plan reply is lost wrote nothing: the outage for every caller and while recovery holds writes, never in process (CAN-10242 W2b) or an unconfirmed delete', async () => {
    removalFlow = true;

    await seedServer();
    const health = electronDaemonHealth.getElectronDaemonHealth();
    for (const reason of ['connectionLost', 'sessionClosed'] as const) {
      daemonPlan = reason;
      for (const held of [false, true]) {
        jest
          .spyOn(health, 'getHold')
          .mockReturnValue(held ? 'recovery' : 'none');
        sent.length = 0;
        sessionClosure = new AbortController();
        const recordRecovery = jest.fn().mockResolvedValue(undefined);
        const error = await rejectionOf(
          uninstallInstalledDeviceMcpServer(DELETE_ID, { recordRecovery }),
        );
        expect(readErrorClassification(error)?.code).toBe(
          'external.service_unavailable',
        );
        expect(ops()).toEqual(['core.catalog.mcpServer.delete.plan']);
        expect(recordRecovery).not.toHaveBeenCalled();
        expect(await serverExists()).toBe(true);
        expect(cleared()).toEqual([]);
      }
    }
  });

  async function setupInstalledItems(): Promise<{
    readonly pendingInstalledItemUninstalls: PreferencesData['pendingInstalledItemUninstalls'];
    readonly globalPluginSelections: PreferencesData['globalPluginSelections'];
    readonly stop: () => void;
    readonly setSelections: (
      refs: readonly { serverId: string; configId: string }[],
    ) => void;
  }> {
    const { registerInstalledItemHandlers } =
      await import('../ipc/installed-items');
    const collections = await import('../collections/collection-store');
    jest
      .spyOn(collections, 'readCollectionIndexForContext')
      .mockResolvedValue({ version: 2, collections: [] });
    jest
      .spyOn(collections, 'readCollectionIndex')
      .mockResolvedValue({ version: 2, collections: [] });
    const preferences = await import('../lib/preferences-store');
    const read = jest.mocked(preferences.readPreferencesFile);
    const update = jest.mocked(preferences.updatePreferencesFile);
    const readDefault = read.getMockImplementation();
    const updateDefault = update.getMockImplementation();
    let stored = await preferences.readPreferencesFile();
    read.mockImplementation(() => Promise.resolve(stored));
    update.mockImplementation(async (updater) => {
      const patch = await updater(stored);
      if (!patch) return stored;
      const { pendingInstalledItemUninstalls: pending, ...rest } = patch;
      const changed =
        JSON.stringify(pending) !==
        JSON.stringify(stored.pendingInstalledItemUninstalls);
      stored = {
        ...stored,
        ...rest,
        ...(pending !== undefined && changed
          ? { pendingInstalledItemUninstalls: pending }
          : {}),
      };
      return stored;
    });
    const stop = registerInstalledItemHandlers();
    return {
      get pendingInstalledItemUninstalls() {
        return stored.pendingInstalledItemUninstalls;
      },
      get globalPluginSelections() {
        return stored.globalPluginSelections;
      },
      setSelections: (refs) => {
        stored = {
          ...stored,
          globalPluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            ...stored.globalPluginSelections,
            mcpServerRefs: [...refs],
          },
        };
      },
      stop: () => {
        stop();
        if (readDefault) read.mockImplementation(readDefault);
        if (updateDefault) update.mockImplementation(updateDefault);
      },
    };
  }

  it("Installed Items: an uninstall from this computer's window, or a paired controller's across the tunnel, whose session closes before the first send, or whose plan reply is lost, is refused as the service's outage and removes nothing (CAN-9911 L5, CAN-10242 W2b: no in-process path)", async () => {
    removalFlow = true;
    const stored = await setupInstalledItems();
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    try {
      for (const [closes, sender] of [
        ['beforeSend', 1],
        ['beforeSend', CONTROLLER_SENDER],
        ['planReplyLost', 1],
        ['planReplyLost', CONTROLLER_SENDER],
        ['reconcile', CONTROLLER_SENDER],
      ] as const) {
        await seedServer();
        if (closes === 'reconcile') await unlinkFile(serverPath());
        sessionClosure = new AbortController();
        sent.length = 0;
        const lost = closes === 'planReplyLost';
        daemonPlan = lost ? 'sessionClosed' : 'run';
        closeNextMcpSession = !lost;
        const result = await itemRequest(
          sender,
          INSTALLED_ITEM_CHANNELS.UNINSTALL,
          { target },
        );
        expect(ownErrors(result)).toEqual([
          {
            target,
            code: 'uninstall_incomplete',
            message: daemonOutageError().message,
            retryable: true,
          },
        ]);
        expect(ops()).toEqual(
          lost ? ['core.catalog.mcpServer.delete.plan'] : [],
        );
        expect(await serverExists()).toBe(closes !== 'reconcile');
        expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
        expect(cleared()).toEqual([]);
        expect(stored.pendingInstalledItemUninstalls ?? []).toEqual([]);
      }
    } finally {
      stored.stop();
    }
  }, 30_000);

  it("Installed Items: a resumed uninstall whose delete committed with its reply lost refuses as the service's outage while the daemon is down, for any window, keeping its receipt; once the daemon is back the resume confirms the delete, which cleared the sign-ins inside it, and retires the receipt", async () => {
    removalFlow = true;

    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    for (const sender of [CONTROLLER_SENDER, 1]) {
      const items = await installedItemsUninstall(sender);
      try {
        await seedServer();
        sent.length = 0;
        daemonClears.length = 0;
        daemonDelete = 'connectionLost';
        expect(await items.uninstall(target)).toEqual([
          expect.objectContaining({ code: 'uninstall_incomplete' }),
        ]);
        expect(await serverExists()).toBe(false);
        expect(deletes()).toHaveLength(1);
        expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
        const pending = items.receipts();
        expect(pending?.map((entry) => entry.mcpRemoval)).toEqual([
          expect.objectContaining({ version: 2 }),
        ]);
        daemonDelete = 'run';
        daemonReachable = false;
        sent.length = 0;
        for (const partial of [false, true]) {
          if (partial) {
            installedItemsReachable = true;
            jest
              .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
              .mockResolvedValueOnce({
                authorityId: 'local-desktop',
                canonicalDataRoot: paths.getDataDir(),
              });
          }
          const message: unknown = partial
            ? daemonOutageError().message
            : expect.any(String);
          expect(await items.uninstall(target)).toEqual([
            {
              target,
              code: 'uninstall_incomplete',
              retryable: true,
              message,
              ...(partial && { serverRemoved: true }),
            },
          ]);
          expect(ops()).toEqual([]);
          expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
          expect(items.receipts()).toEqual(pending);
        }
        installedItemsReachable = undefined;
        daemonReachable = true;
        expect(await items.uninstall(target, true)).toEqual([]);
        expect(ops()).toEqual([
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ]);
        expect(deletes()[0]?.params.scopeFence).toEqual({
          accountId: null,
          instanceId: CORE_CONTEXT.instanceId,
          accountEpoch: CORE_CONTEXT.accountEpoch,
          revision: coreContextRevision,
          context: { kind: 'personal' },
        });
        expect(cleared()).toEqual([
          [DELETE_ID, CONFIG_IDS],
          [DELETE_ID, []],
        ]);
        expect(items.receipts() ?? []).toEqual([]);
      } finally {
        items.stop();
      }
    }
  }, 30_000);

  it.each([
    ['that recorded how it removes the server', true, true],
    ['that recorded only what to clean up', false, true],
    ['that never removed the server, which stays with its entry', true, false],
  ] as const)(
    'Installed Items: an interrupted uninstall %s is finished in the background once the server is gone, without anybody trying again',
    async (_which, recordsRemoval, serverIsGone) => {
      removalFlow = true;
      const target = { kind: 'mcp-server', serverId: DELETE_ID };
      const otherRef = { serverId: OTHER_SIGN_IN_ID, configId: 'c1' };
      const refs = CONFIG_IDS.map((configId) => ({
        serverId: DELETE_ID,
        configId,
      }));
      const items = await installedItemsUninstall();
      const { followInterruptedMcpUninstalls } =
        await import('../installed-items/interrupted-mcp-uninstalls');
      const preferences = await import('../lib/preferences-store');
      const report = jest.fn();
      const follow = async (): Promise<void> => {
        const stop = followInterruptedMcpUninstalls(report);
        for (
          let wait = 0;
          wait < 100 && (items.receipts()?.length ?? 0) > 0;
          wait += 1
        )
          await new Promise((resolve) => setTimeout(resolve, 20));
        stop();
      };
      try {
        await seedServer();
        items.saveConfigRefs([...refs, otherRef]);
        daemonDelete = 'connectionLost';
        await items.uninstall(target);
        daemonDelete = 'run';
        const [entry] = items.receipts() ?? [];
        if (!entry) throw new Error('No entry was kept.');
        const { mcpRemoval, ...older } = entry;
        expect(mcpRemoval).toBeDefined();
        if (!recordsRemoval)
          await preferences.updatePreferencesFile(() => ({
            pendingInstalledItemUninstalls: [older],
          }));
        if (!serverIsGone) await seedServer();
        expect(items.savedConfigRefs()).toEqual([...refs, otherRef]);
        mockPruneSavedPicks.mockClear();
        await follow();
        expect(await serverExists()).toBe(!serverIsGone);
        expect(items.savedConfigRefs()).toEqual(
          serverIsGone ? [otherRef] : [...refs, otherRef],
        );
        expect(items.receipts() ?? []).toHaveLength(serverIsGone ? 0 : 1);
        expect(mockPruneSavedPicks.mock.calls.map(([ref]) => ref)).toEqual(
          serverIsGone
            ? refs.map((ref) => ({ kind: 'mcp-config', ...ref }))
            : [],
        );
        expect(report).not.toHaveBeenCalled();
      } finally {
        items.stop();
      }
    },
    30_000,
  );

  async function installedItemsUninstall(sender: number = 1): Promise<{
    readonly receipts: () => PreferencesData['pendingInstalledItemUninstalls'];
    readonly uninstall: (target: unknown, whole?: boolean) => Promise<unknown>;
    readonly receiptConfigIds: () => unknown[];
    readonly savedConfigRefs: () => unknown;
    readonly saveConfigRefs: (
      refs: readonly { serverId: string; configId: string }[],
    ) => void;
    readonly stop: () => void;
  }> {
    const stored = await setupInstalledItems();
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    coreContextRevision = getWorkspaceContextService().getState().revision;
    return {
      receipts: () => stored.pendingInstalledItemUninstalls,
      uninstall: async (target, whole = false) => {
        const result: unknown = await handler(
          INSTALLED_ITEM_CHANNELS.UNINSTALL,
        )({ sender: { id: sender } }, { target });
        if (!whole) return ownErrors(result);
        return (isRecord(result) ? result.errors : result) ?? [];
      },
      receiptConfigIds: () =>
        (stored.pendingInstalledItemUninstalls ?? []).map((entry) =>
          entry.refs.map((ref) =>
            ref.kind === 'mcp-config' ? ref.configId : ref.kind,
          ),
        ),
      savedConfigRefs: () => stored.globalPluginSelections?.mcpServerRefs,
      saveConfigRefs: stored.setSelections,
      stop: stored.stop,
    };
  }

  it("Installed Items: Customize's device Delete during an outage fails closed for this computer's window and a Remote Control window: no ordinary delete, no sign-in change, its saved receipt kept (CAN-9911 L5 I2)", async () => {
    removalFlow = true;
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    const operations =
      await import('../../renderer/src/components/mcp/mcpManagementOperations');
    const previousWindow: unknown = Reflect.get(globalThis, 'window');
    try {
      for (const sender of [1, CONTROLLER_SENDER]) {
        const items = await installedItemsUninstall(sender);
        try {
          await seedServer();
          daemonDelete = 'connectionLost';
          expect([sender, await items.uninstall(target)]).toEqual([
            sender,
            [expect.objectContaining({ code: 'uninstall_incomplete' })],
          ]);
          const receipts = items.receiptConfigIds();
          expect([sender, receipts]).toEqual([sender, [CONFIG_IDS]]);
          daemonDelete = 'run';
          daemonReachable = false;
          daemonClears.length = 0;
          const deleteServer = jest.fn(() => Promise.resolve());
          Reflect.set(globalThis, 'window', {
            installedItems: {
              uninstall: (request: unknown): unknown =>
                handler(INSTALLED_ITEM_CHANNELS.UNINSTALL)(
                  { sender: { id: sender } },
                  request,
                ),
            },
            mcpServers: { deleteServer },
          });
          await expect(
            operations.deleteDesktopMcpTarget({
              serverId: DELETE_ID,
              uninstallDeviceServer: { serverName: 'Toggle fixture' },
              isCurrent: () => false,
            }),
          ).rejects.toThrow();
          expect([sender, deleteServer.mock.calls]).toEqual([sender, []]);
          expect([sender, cleared()]).toEqual([sender, []]);
          expect([sender, items.receiptConfigIds()]).toEqual([
            sender,
            receipts,
          ]);
        } finally {
          daemonReachable = true;
          items.stop();
        }
      }
    } finally {
      Reflect.set(globalThis, 'window', previousWindow);
    }
  }, 30_000);

  it("Installed Items: an agent's uninstall whose calling project moves to an organization while its delete waits for the core's disk lock changes nothing: the core's owner fence refuses, no sign-in is cleared and its receipt stays for a retry; a revision-2 core can't fence the owner, so it refuses an agent's fresh uninstall or resume as the outage, sending nothing and keeping the server, its sign-ins and any receipt", async () => {
    removalFlow = true;
    deleteRevision = 3;
    const items = await installedItemsUninstall();
    const target = { kind: 'mcp-server', serverId: DELETE_ID } as const;
    const tokens = await realSignIns();
    const projectId = 'url-save-owner-fence';
    const manifestPath = join(
      paths.getDataDir(),
      'workspaces',
      projectId,
      'workspace.json',
    );
    const ORG = '33333333-3333-4333-8333-333333333333';
    const recordOwner = async (organizationId?: string): Promise<void> => {
      await mkdir(dirname(manifestPath), { recursive: true });
      await writeFile(
        manifestPath,
        JSON.stringify({
          version: 1,
          type: 'multi-repo',
          repos: [],
          ...(organizationId && {
            owner: {
              type: 'organization',
              organizationId,
              projectId: '55555555-5555-4555-8555-555555555555',
              instanceId: '66666666-6666-4666-8666-666666666666',
              bindingGeneration: 1,
            },
          }),
        }),
      );
    };
    const { createDesktopInstalledItemsPort } =
      await import('../agent-actions/desktop-installed-items-port');
    const port = createDesktopInstalledItemsPort();
    const call = {
      host: {
        authorizeInstalledItemUninstall: (): Promise<boolean> =>
          Promise.resolve(true),
      } as unknown as CanopyInjectedToolRuntime,
      scope: { workspaceId: projectId, worktreeId: 'wt-1', chatId: 'chat-1' },
      toolUseId: 'toolu_owner_fence',
      toolUseIdStable: true,
      signal: new AbortController().signal,
    };
    const fenceProjects = (): unknown[] =>
      deletes().map(({ params }) =>
        isRecord(params.scopeFence) ? params.scopeFence.project : undefined,
      );
    try {
      await seedServer();
      await recordOwner();
      deleteRevision = 2;
      const outage = [
        {
          target,
          code: 'uninstall_incomplete',
          message: daemonOutageError().message,
          retryable: true,
        },
      ];
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual(outage);
      expect(ops()).toEqual([]);
      expect([await serverExists(), cleared()]).toEqual([true, []]);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([]);

      deleteRevision = 3;
      let whileDeleting: unknown;
      const run = daemon.instruction.getMockImplementation();
      daemon.instruction.mockImplementationOnce(async (op, params) => {
        whileDeleting = await tokens.stored();
        await recordOwner(ORG);
        if (!run) throw new Error('no daemon');
        return run(op, params);
      });
      const moved = await port.uninstall({ target }, call);
      expect(ownErrors(moved)).toEqual([
        {
          target,
          code: 'uninstall_incomplete',
          message:
            'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
          retryable: true,
        },
        expect.objectContaining({ target, code: 'refresh_failed' }),
      ]);
      expect(ops()).toEqual([
        'core.catalog.mcpServer.delete.plan',
        'core.workspace.context.get',
        'core.catalog.mcpServer.delete',
      ]);
      expect(deletes().map(({ params }) => params.revision)).toEqual([3]);
      expect(fenceProjects()).toEqual([
        { projectId, owner: { kind: 'personal' } },
      ]);
      expect([await serverExists(), cleared()]).toEqual([true, []]);
      expect(whileDeleting).toEqual(tokens.seeded);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      await recordOwner();
      deleteRevision = 2;
      sent.length = 0;
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual(outage);
      expect(ops()).toEqual([]);
      expect(await serverExists()).toBe(true);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      deleteRevision = 3;
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual([]);
      expect(deletes().map(({ params }) => params.revision)).toEqual([3]);
      expect(fenceProjects()).toEqual([
        { projectId, owner: { kind: 'personal' } },
      ]);
      expect(await serverExists()).toBe(false);
      expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
      await tokens.dispose();
      await rm(dirname(manifestPath), { recursive: true, force: true });
    }
  }, 30_000);

  it.each(['recorded', 'delete', 'commit'])(
    'Installed Items refuses a changed scope at %s and a retry removes only the edited server',
    async (trigger) => {
      removalFlow = true;
      const items = await installedItemsUninstall();
      const target = { kind: 'mcp-server', serverId: DELETE_ID };
      const tokens = await realSignIns();

      if (trigger === 'commit') scopeHoldsAtCommit = (): boolean => false;
      else {
        const { getWorkspaceContextService } =
          await import('../lib/workspace-context-service');
        const workspace = getWorkspaceContextService();
        const whenIdle = workspace.whenIdle.bind(workspace);
        let armed = false;
        let failures = 0;
        jest.spyOn(workspace, 'whenIdle').mockImplementation(() => {
          armed =
            trigger === 'recorded'
              ? items.receiptConfigIds().length > 0
              : ops().length === 2;
          if (!armed || failures > 0) return whenIdle();
          failures += 1;
          return Promise.reject(new Error('project owner lookup failed'));
        });
      }
      try {
        await seedServer();
        expect(await items.uninstall(target)).toEqual([
          expect.objectContaining({
            target,
            retryable: true,
            ...(trigger === 'commit' && { code: 'uninstall_incomplete' }),
          }),
        ]);
        const sends = [
          'core.catalog.mcpServer.delete.plan',
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ];
        expect(ops()).toEqual(
          sends.slice(
            0,
            trigger === 'recorded' ? 1 : trigger === 'delete' ? 2 : 3,
          ),
        );
        scopeHoldsAtCommit = (): boolean => true;
        expect([await serverExists(), cleared()]).toEqual([true, []]);
        expect(await tokens.stored()).toEqual(tokens.seeded);
        expect(items.receiptConfigIds()).toEqual([]);

        await seedServer(DELETE_ID, [...CONFIG_IDS, 'c3']);
        sent.length = 0;
        expect(await items.uninstall(target, true)).toEqual([]);
        expect(ops()).toEqual(sends);
        expect(await serverExists()).toBe(false);
        expect(cleared()).toEqual([[DELETE_ID, [...CONFIG_IDS, 'c3']]]);
        expect(await tokens.stored()).toEqual(tokens.seeded);
        expect(items.receiptConfigIds()).toEqual([]);
      } finally {
        items.stop();
        await tokens.dispose();
      }
    },
    30_000,
  );

  it("Installed Items: a 32-hex server's uninstall clears, inside its delete, the sign-ins of the definition it removes, a config saved after the inventory read included, so a lost delete reply leaves none, and its resume clears nothing more", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const target = { kind: 'mcp-server', serverId: sharedId };
    const items = await installedItemsUninstall();
    try {
      await seedServer(sharedId);
      afterIndexListing = (): Promise<void> =>
        seedServer(sharedId, [...CONFIG_IDS, 'c3']);
      daemonDelete = 'connectionLost';
      expect(await items.uninstall(target)).toEqual([
        expect.objectContaining({ code: 'uninstall_incomplete' }),
      ]);
      expect(afterIndexListing).toBeNull();
      expect(await serverExists(sharedId)).toBe(false);
      expect(cleared()).toEqual([[sharedId, [...CONFIG_IDS, 'c3']]]);
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      daemonDelete = 'run';
      sent.length = 0;
      daemonClears.length = 0;
      expect(await items.uninstall(target, true)).toEqual([]);
      expect(cleared()).toEqual([[sharedId, []]]);
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
    }
  }, 30_000);

  it("Installed Items: an uninstall whose definition another write replaces after its plan is refused by its delete's precondition, clears nothing and keeps no receipt, and a retry clears exactly the ids its delete removes; one that finds it gone drops its index row, clears the sign-ins that row named and prunes its receipt's saved selections", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const target = { kind: 'mcp-server', serverId: sharedId };
    const items = await installedItemsUninstall();
    const serve = daemon.query.getMockImplementation();
    if (!serve) throw new Error('no daemon');
    let afterPlan: (() => Promise<void>) | null = null;
    daemon.query.mockImplementation(async (op, params, reconnected) => {
      const answer = await serve(op, params, reconnected);
      const write = afterPlan;
      if (op === 'core.catalog.mcpServer.delete.plan' && write) {
        afterPlan = null;
        await write();
      }
      return answer;
    });
    try {
      const ids = [...CONFIG_IDS, 'c3'];
      await seedServer(sharedId);
      afterPlan = (): Promise<void> => seedServer(sharedId, ids);
      expect(await items.uninstall(target)).toEqual([
        expect.objectContaining({ code: 'uninstall_incomplete' }),
      ]);
      expect([ops(), items.receiptConfigIds()]).toEqual([
        [
          'core.catalog.mcpServer.delete.plan',
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ],
        [],
      ]);
      expect([await serverExists(sharedId), cleared()]).toEqual([true, []]);

      sent.length = 0;
      expect(await items.uninstall(target, true)).toEqual([]);
      expect(ops()).toEqual([
        'core.catalog.mcpServer.delete.plan',
        'core.workspace.context.get',
        'core.catalog.mcpServer.delete',
      ]);
      expect(cleared()).toEqual([[sharedId, ids]]);
      expect([await serverExists(sharedId), items.receiptConfigIds()]).toEqual([
        false,
        [],
      ]);

      const otherRef = { serverId: OTHER_SIGN_IN_ID, configId: 'c1' };
      await seedServer(sharedId);
      items.saveConfigRefs([
        ...CONFIG_IDS.map((configId) => ({ serverId: sharedId, configId })),
        otherRef,
      ]);
      sent.length = 0;
      daemonClears.length = 0;
      afterPlan = (): Promise<void> => unlinkFile(serverPath(sharedId));
      expect(await items.uninstall(target, true)).toEqual([]);
      expect([
        ops(),
        cleared(),
        items.receiptConfigIds(),
        items.savedConfigRefs(),
      ]).toEqual([
        [
          'core.catalog.mcpServer.delete.plan',
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ],
        [[sharedId, CONFIG_IDS]],
        [],
        [otherRef],
      ]);
      expect(
        (await mcpConfigRepository.readIndex()).servers.map(({ id }) => id),
      ).not.toContain(sharedId);
    } finally {
      daemon.query.mockImplementation(serve);
      items.stop();
    }
  }, 30_000);

  it('Installed Items: a Remote Control uninstall on a daemon without delete revision 2 is not offered under its held plugin mutation ticket: nothing is sent, cleared or removed and no receipt is kept (CAN-10242 W2b)', async () => {
    removalFlow = true;
    deleteRevision = 1;
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    const items = await installedItemsUninstall(CONTROLLER_SENDER);
    try {
      await seedServer();
      expect(await items.uninstall(target)).toEqual([
        {
          target,
          code: 'uninstall_incomplete',
          message: daemonNotOfferedError().message,
          retryable: true,
        },
      ]);
      expect([await serverExists(), await indexedConfigIds()]).toEqual([
        true,
        CONFIG_IDS,
      ]);
      expect(cleared()).toEqual([]);
      expect(sent).toEqual([]);
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
    }
  }, 30_000);

  describe("a reference retire's removal on the daemon, with its cleanup entry (CAN-10575)", () => {
    type Pending = NonNullable<
      PreferencesData['pendingInstalledItemUninstalls']
    >[number];
    const rewrite = jest.mocked(rewriteMcpServerRefs);
    const MOVED = { globalDefaults: true, workspaces: 1, chats: 2 };
    const TO = { serverId: OTHER_SIGN_IN_ID, configId: 'c1' };
    const UNCHANGED = {
      globalDefaults: false,
      workspaces: 0,
      chats: 0,
      retired: 'changed',
    };
    const removed = { ok: true, value: { ...MOVED, retired: 'removed' } };
    const retirementFailed = {
      ok: false,
      error: {
        kind: 'unavailable',
        code: 'core.catalog.mcpServer.retirementFailed',
        details: { effects: 'unknown' },
      },
    };
    const OTHER_LEAF: CatalogMcpServerLeafIdentity = {
      device: '1',
      inode: '2',
      birth: '3',
      modified: '4',
      size: '5',
    };
    let stored: PreferencesData;
    const saves: unknown[] = [];
    let refuseSaves = 0;
    let rerunNextUpdater = false;
    let restorePreferences = (): void => undefined;
    const timeline: string[] = [];
    const mark = (label: string): void => {
      timeline.push(
        `${label} after ${ops()
          .map((op) => op.split('.').pop())
          .join(',')}`,
      );
    };

    beforeEach(async () => {
      removalFlow = true;
      timeline.length = 0;
      saves.length = 0;
      refuseSaves = 0;
      rerunNextUpdater = false;
      logged.length = 0;
      rewrite.mockReset();
      rewrite.mockImplementation(() => {
        mark('rewrite');
        return Promise.resolve(MOVED);
      });
      const preferences = await import('../lib/preferences-store');
      const read = jest.mocked(preferences.readPreferencesFile);
      const update = jest.mocked(preferences.updatePreferencesFile);
      const readDefault = read.getMockImplementation();
      const updateDefault = update.getMockImplementation();
      stored = { ...(await preferences.readPreferencesFile()) };
      read.mockImplementation(() => Promise.resolve(stored));
      update.mockImplementation(async (updater) => {
        if (rerunNextUpdater) {
          rerunNextUpdater = false;
          await updater({ ...stored, pendingInstalledItemUninstalls: [] });
        }
        const patch = await updater(stored);
        if (!patch) return stored;
        if (refuseSaves > 0) {
          refuseSaves -= 1;
          throw new Error('Preferences are unavailable.');
        }
        const { pendingInstalledItemUninstalls: pending, ...rest } = patch;
        const changed =
          JSON.stringify(pending) !==
          JSON.stringify(stored.pendingInstalledItemUninstalls);
        stored = {
          ...stored,
          ...rest,
          ...(pending !== undefined && changed
            ? { pendingInstalledItemUninstalls: pending }
            : {}),
        };
        if (pending !== undefined && changed) {
          saves.push(pending);
          mark(`save ${pending.length}`);
        }
        return stored;
      });
      restorePreferences = (): void => {
        if (readDefault) read.mockImplementation(readDefault);
        if (updateDefault) update.mockImplementation(updateDefault);
      };
    });

    afterEach(() => {
      restorePreferences();
    });

    const fingerprintOf = async (id: string): Promise<string> =>
      stableStringify(
        (
          await handlers().queries['core.catalog.mcpServer.get'](
            { serverId: id },
            handlerContext,
          )
        ).server,
      );
    const retireRequest = async (
      id = DELETE_ID,
    ): Promise<{
      from: { serverId: string }[];
      to: typeof TO;
      retire: { serverId: string; fingerprint: string };
    }> => ({
      from: [{ serverId: id }],
      to: TO,
      retire: { serverId: id, fingerprint: await fingerprintOf(id) },
    });
    const resendRequest = (
      id = DELETE_ID,
    ): {
      from: { serverId: string }[];
      to: typeof TO;
      retire: { serverId: string; fingerprint: string };
    } => ({
      from: [{ serverId: id }],
      to: TO,
      retire: { serverId: id, fingerprint: 'seen before the lost reply' },
    });
    const sourceOf = async (
      id = DELETE_ID,
    ): Promise<CatalogMcpServerLeafIdentity> => {
      const found = await leaf(id);
      if (found === null) throw new Error('no definition');
      return found;
    };
    const retireEntry = (
      source: CatalogMcpServerLeafIdentity,
      id = DELETE_ID,
    ): Pending => ({
      target: { kind: 'mcp-server', serverId: id },
      refs: [],
      mcpRemoval: { version: 2, source },
    });
    const pending = (): unknown[] =>
      stored.pendingInstalledItemUninstalls ?? [];
    const warnings = (): unknown[] =>
      logged
        .filter(([level]) => level === 'warn')
        .map(([, message]) => message);
    const expectOutage = (outcome: RefRewriteOutcome): void => {
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a refused retire');
      expect(outcome.error.code).toBeUndefined();
      expect(readErrorClassification(outcome.legacyError)?.code).toBe(
        'external.service_unavailable',
      );
    };
    const expectNotOffered = (outcome: RefRewriteOutcome): void => {
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a refused retire');
      expect(outcome.error.code).toBeUndefined();
      expect(readErrorClassification(outcome.legacyError)?.code).toBe(
        'external.background_service_unavailable',
      );
    };
    async function leaveRetireEntry(
      id = DELETE_ID,
    ): Promise<CatalogMcpServerLeafIdentity> {
      const source = await sourceOf(id);
      const request = await retireRequest(id);
      daemonDelete = 'connectionLost';
      expect(await rewriteMcpServerRefsOutcome(request)).toMatchObject(
        retirementFailed,
      );
      daemonDelete = 'run';
      expect([await serverExists(id), pending()]).toEqual([
        false,
        [retireEntry(source, id)],
      ]);
      return source;
    }

    it('plans, moves the references, checks the fingerprint, records an unscoped entry with no refs, deletes only that definition, whose sign-ins the daemon clears inside it, and drops the entry', async () => {
      await seedServer();
      const source = await sourceOf();
      const request = await retireRequest();
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
        removed,
      );
      expect(rewrite.mock.calls).toEqual([[{ from: request.from, to: TO }]]);
      expect(timeline).toEqual([
        'rewrite after plan',
        'save 1 after plan',
        'save 0 after plan,delete',
      ]);
      const entry = retireEntry(source);
      expect(saves).toEqual([[entry], []]);
      expect(JSON.stringify(saves[0])).toBe(JSON.stringify([entry]));
      expect(deletes().map(({ params }) => params)).toEqual([
        { serverId: DELETE_ID, revision: 2, precondition: { source } },
      ]);
      expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
      expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
      expect([await serverExists(), pending()]).toEqual([false, []]);
    });

    it('a recheck the daemon refuses after the references moved is retirementFailed, not changed, and records, clears or deletes nothing (CAN-10797)', async () => {
      await seedServer();
      const request = await retireRequest();
      const plan = daemon.query.getMockImplementation();
      let gets = 0;
      daemon.query.mockImplementation(async (op, params, reconnected) => {
        if (!plan) throw new Error('no daemon');
        if (op === 'core.catalog.mcpServer.get' && ++gets === 2)
          throw electronDaemonConnection.markUnreachable(
            new Error('socket closed'),
            'connection_lost',
          );
        return plan(op, params, reconnected);
      });
      try {
        await expect(
          rewriteMcpServerRefsOutcome(request),
        ).resolves.toMatchObject(retirementFailed);
      } finally {
        if (plan) daemon.query.mockImplementation(plan);
      }
      expect(gets).toBe(2);
      expect(rewrite.mock.calls).toEqual([[{ from: request.from, to: TO }]]);
      expect(deletes()).toEqual([]);
      expect([await serverExists(), pending()]).toEqual([true, []]);
    });

    it("a file carrying a field the daemon's view drops still retires: the guard and its recheck compare the view the caller fingerprinted, not main's projection of the file (CAN-10797)", async () => {
      await seedServer();
      const file: unknown = JSON.parse(await readFile(serverPath(), 'utf8'));
      const configs: unknown = record(file, 'server').configs;
      const config: unknown = Array.isArray(configs) ? configs[0] : undefined;
      if (!isRecord(config)) throw new Error('no config');
      config.extensionField = 'kept by a newer save';
      await writeFile(serverPath(), JSON.stringify(file));
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual(removed);
      expect([await serverExists(), pending()]).toEqual([false, []]);
    });

    it('a plan the daemon refuses moves no reference and records, clears or deletes nothing; a plan that finds the definition gone answers changed', async () => {
      await seedServer();
      const request = await retireRequest();
      await rm(getMcpServersIndexFilePath());
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toMatchObject(
        {
          ok: false,
          error: {
            kind: 'invalid_argument',
            code: 'core.catalog.mcpServer.removalRefused',
            details: { phase: 'removalPreflight', effects: 'none' },
          },
        },
      );
      expect([ops(), rewrite.mock.calls, cleared(), saves]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
        [],
        [],
        [],
      ]);
      expect(await serverExists()).toBe(true);

      await seedServer();
      sent.length = 0;
      const plan = daemon.query.getMockImplementation();
      daemon.query
        .mockImplementationOnce(async (op, params) => {
          if (!plan) throw new Error('no daemon');
          return plan(op, params);
        })
        .mockImplementationOnce(async (op, params) => {
          await unlinkFile(serverPath());
          if (!plan) throw new Error('no daemon');
          return plan(op, params);
        });
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual({ ok: true, value: UNCHANGED });
      expect([ops(), rewrite.mock.calls, cleared(), saves]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
        [],
        [],
        [],
      ]);
    });

    it('a definition that changed while the references moved answers changed with the moved references: nothing is recorded, cleared or deleted', async () => {
      await seedServer();
      const request = await retireRequest();
      rewrite.mockImplementationOnce(async () => {
        const file: unknown = JSON.parse(await readFile(serverPath(), 'utf8'));
        record(record(file, 'server'), 'definition').name = 'Renamed meanwhile';
        await writeFile(serverPath(), JSON.stringify(file));
        return MOVED;
      });
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual({
        ok: true,
        value: { ...MOVED, retired: 'changed' },
      });
      expect([ops(), cleared(), saves]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
        [],
        [],
      ]);
      expect(await serverExists()).toBe(true);
    });

    it('an entry that cannot be saved warns, and the retire still deletes and answers removed', async () => {
      await seedServer();
      refuseSaves = 1;
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual(removed);
      expect(warnings()).toEqual([
        'MCP retire cleanup entry could not be saved',
      ]);
      expect([saves, pending(), await serverExists()]).toEqual([[], [], false]);
      expect(cleared()).toEqual([[DELETE_ID, CONFIG_IDS]]);
    });

    it('a delete that changed nothing after the entry was recorded (a replaced definition) is retirementFailed: it clears nothing and its entry is dropped, and a re-send retires the server', async () => {
      await seedServer();
      const run = daemon.instruction.getMockImplementation();
      daemon.instruction.mockImplementationOnce(async (op, params) => {
        const text = await readFile(serverPath(), 'utf8');
        await writeFile(
          serverPath(),
          JSON.stringify(JSON.parse(text), null, 2),
        );
        if (!run) throw new Error('no daemon');
        return run(op, params);
      });
      const request = await retireRequest();
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toMatchObject(
        retirementFailed,
      );
      expect([deletes().length, cleared(), saves.length, pending()]).toEqual([
        1,
        [],
        2,
        [],
      ]);
      expect(await serverExists()).toBe(true);

      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
        removed,
      );
      expect([await serverExists(), pending(), cleared()]).toEqual([
        false,
        [],
        [[DELETE_ID, CONFIG_IDS]],
      ]);
    });

    it('a session that closes during the rewrite refuses the delete unsent: retirementFailed, never removalRefused, clearing nothing and leaving no entry', async () => {
      await seedServer();
      rewrite.mockImplementationOnce(() => {
        sessionClosure.abort();
        return Promise.resolve(MOVED);
      });
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toMatchObject(retirementFailed);
      expect([deletes(), cleared(), pending()]).toEqual([[], [], []]);
      expect(await serverExists()).toBe(true);
    });

    it('a delete whose reply is lost after it committed keeps the entry, its sign-ins cleared inside that delete; a re-send resumes for a UUID, a non-UUID hex and a 32-hex id: it moves the references again, deletes the recorded leaf, which clears again with no row left to name config ids, and drops the entry', async () => {
      for (const id of [
        DELETE_ID,
        'c0ffee',
        'c0ffee00c0ffee00c0ffee00c0ffee00',
      ]) {
        sent.length = 0;
        daemonClears.length = 0;
        rewrite.mockClear();
        await seedServer(id);
        const tokens = await realSignIns(id, [...CONFIG_IDS, 'p1']);
        try {
          const source = await leaveRetireEntry(id);
          expect([id, cleared(), await tokens.stored()]).toEqual([
            id,
            [[id, CONFIG_IDS]],
            tokens.seeded,
          ]);

          sent.length = 0;
          await expect(
            rewriteMcpServerRefsOutcome(resendRequest(id)),
          ).resolves.toEqual(removed);
          expect([id, rewrite.mock.calls.length]).toEqual([id, 2]);
          expect([id, sent.map(({ op, params }) => [op, params])]).toEqual([
            id,
            [
              [
                'core.catalog.mcpServer.delete',
                { serverId: id, revision: 2, precondition: { source } },
              ],
            ],
          ]);
          expect([id, cleared(), await tokens.stored(), pending()]).toEqual([
            id,
            [
              [id, CONFIG_IDS],
              [id, []],
            ],
            tokens.seeded,
            [],
          ]);
        } finally {
          await tokens.dispose();
        }
      }
    });

    it('a delete whose reply is lost before it ran keeps the entry; a re-send with the same fingerprint adopts it, deletes and drops it', async () => {
      await seedServer();
      const source = await sourceOf();
      const request = await retireRequest();
      daemon.instruction.mockImplementationOnce((op, params) => {
        sent.push({ op, params });
        return Promise.reject(
          electronDaemonConnection.markUnreachable(
            new Error('socket closed'),
            'connection_lost',
          ),
        );
      });
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toMatchObject(
        retirementFailed,
      );
      expect([await serverExists(), pending()]).toEqual([
        true,
        [retireEntry(source)],
      ]);
      saves.length = 0;
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
        removed,
      );
      expect([saves, pending(), await serverExists()]).toEqual([
        [[]],
        [],
        false,
      ]);
    });

    it('a single retire entry left for another leaf is replaced, then dropped once the retire removed the server', async () => {
      await seedServer();
      stored = {
        ...stored,
        pendingInstalledItemUninstalls: [retireEntry(OTHER_LEAF)],
      };
      const source = await sourceOf();
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual(removed);
      expect([saves, pending()]).toEqual([[[retireEntry(source)], []], []]);
    });

    it('a resume that meets a live replacement of the recorded leaf clears nothing, drops the entry and answers changed', async () => {
      await seedServer();
      await leaveRetireEntry();
      daemonClears.length = 0;
      sent.length = 0;
      const run = daemon.instruction.getMockImplementation();
      daemon.instruction.mockImplementationOnce(async (op, params) => {
        await seedServer();
        if (!run) throw new Error('no daemon');
        return run(op, params);
      });
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual({ ok: true, value: { ...MOVED, retired: 'changed' } });
      expect([deletes().length, cleared(), pending()]).toEqual([1, [], []]);
      expect(await serverExists()).toBe(true);
    });

    it("another uninstall's entry for the server (one with refs, or a scoped one) is neither overwritten nor consumed: the retire still removes the server, and with the definition gone a re-send answers changed", async () => {
      const others: Pending[] = [
        {
          target: { kind: 'mcp-server', serverId: DELETE_ID },
          refs: [{ kind: 'mcp-config', serverId: DELETE_ID, configId: 'c1' }],
          mcpRemoval: { version: 2, source: OTHER_LEAF },
        },
        {
          target: { kind: 'mcp-server', serverId: DELETE_ID },
          refs: [],
          context: { kind: 'personal' },
          mcpRemoval: { version: 2, source: OTHER_LEAF },
        },
      ];
      for (const other of others) {
        const label = other.context ? 'scoped' : 'refs';
        await seedServer();
        stored = { ...stored, pendingInstalledItemUninstalls: [other] };
        saves.length = 0;
        logged.length = 0;
        rewrite.mockClear();
        const request = await retireRequest();
        rerunNextUpdater = true;
        await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
          removed,
        );
        expect([label, saves, pending(), warnings()]).toEqual([
          label,
          [],
          [other],
          ['MCP retire left another pending uninstall in place'],
        ]);
        await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual({
          ok: true,
          value: UNCHANGED,
        });
        expect([label, rewrite.mock.calls.length, pending()]).toEqual([
          label,
          1,
          [other],
        ]);
      }
    });

    it("a full outage refuses every caller's retire at its fingerprint check, which reads the index on the daemon, as develop's did; an outage after that read refuses this computer's window and a Remote Control retire alike, with nothing moved and nothing run in process (CAN-10242 W2b)", async () => {
      const routing = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
        '../mcp/account-routing',
      ).readMcpAccountIndexEntry;
      const { readMcpAccountIndexEntry: readRouting } = jest.requireActual<
        typeof AccountRouting
      >('../mcp/account-routing');
      routing.mockImplementation(readRouting);
      try {
        await seedServer();
        const request = await retireRequest();
        const rewriteRefs = handler(MCP_SERVER_CHANNELS.REWRITE_REFS);
        daemonReachable = false;
        for (const sender of [1, CONTROLLER_SENDER]) {
          const refused: unknown = await Promise.resolve(
            rewriteRefs({ sender: { id: sender } }, request),
          ).catch((error: unknown) => error);
          expect([sender, readErrorClassification(refused)?.code]).toEqual([
            sender,
            'external.service_unavailable',
          ]);
        }
        expect([sent, rewrite.mock.calls, cleared(), pending()]).toEqual([
          [],
          [],
          [],
          [],
        ]);
        expect(await serverExists()).toBe(true);

        const lostAfterRead = (): void => {
          daemonReachable = true;
          routing.mockImplementation(
            async (...args: Parameters<typeof readRouting>) => {
              const read = await readRouting(...args);
              daemonReachable = false;
              return read;
            },
          );
        };
        for (const sender of [1, CONTROLLER_SENDER]) {
          lostAfterRead();
          const refused: unknown = await Promise.resolve(
            rewriteRefs({ sender: { id: sender } }, request),
          ).catch((error: unknown) => error);
          expect([sender, readErrorClassification(refused)?.code]).toEqual([
            sender,
            'external.service_unavailable',
          ]);
          expect([
            sender,
            sent,
            rewrite.mock.calls,
            cleared(),
            pending(),
          ]).toEqual([sender, [], [], [], []]);
          expect([sender, await serverExists()]).toEqual([sender, true]);
        }
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
      }
    });

    it('a daemon without delete revision 2, or one that declines the plan, is not offered a fresh retire or a resume: nothing moves, nothing runs in process and a resume keeps its entry (CAN-10242 W2b)', async () => {
      await seedServer();
      const entry = retireEntry(await leaveRetireEntry());
      sent.length = 0;
      saves.length = 0;
      rewrite.mockClear();
      daemonClears.length = 0;
      deleteRevision = 1;
      expectNotOffered(await rewriteMcpServerRefsOutcome(resendRequest()));
      expect([sent, rewrite.mock.calls, cleared(), saves, pending()]).toEqual([
        [],
        [],
        [],
        [],
        [entry],
      ]);

      for (const [fresh, declines] of [
        ['c0ffee', false],
        ['decaf', true],
      ] as const) {
        deleteRevision = declines ? 2 : 1;
        daemonPlan = declines ? 'declined' : 'run';
        await seedServer(fresh);
        sent.length = 0;
        rewrite.mockClear();
        expectNotOffered(
          await rewriteMcpServerRefsOutcome(await retireRequest(fresh)),
        );
        expect([
          sent.map(({ op }) => op),
          rewrite.mock.calls.length,
          cleared(),
          saves,
          pending(),
        ]).toEqual([
          declines ? ['core.catalog.mcpServer.delete.plan'] : [],
          0,
          [],
          [],
          [entry],
        ]);
        expect(await serverExists(fresh)).toBe(true);
      }
    });

    it('a resume refuses as the outage at session acquire for any window, keeping its entry; one that loses the daemon after its rewrite is retirementFailed and keeps it too', async () => {
      await seedServer();
      const entry = retireEntry(await leaveRetireEntry());
      rewrite.mockClear();
      daemonReachable = false;
      for (const attempt of [1, 2]) {
        expectOutage(await rewriteMcpServerRefsOutcome(resendRequest()));
        expect([attempt, rewrite.mock.calls, pending()]).toEqual([
          attempt,
          [],
          [entry],
        ]);
      }
      daemonReachable = true;
      for (const attempt of [1, 2]) {
        sessionClosure = new AbortController();
        sent.length = 0;
        rewrite.mockImplementationOnce(() => {
          sessionClosure.abort();
          return Promise.resolve(MOVED);
        });
        expect([
          attempt,
          await rewriteMcpServerRefsOutcome(resendRequest()),
        ]).toMatchObject([attempt, retirementFailed]);
        expect([attempt, sent, pending()]).toEqual([attempt, [], [entry]]);
      }
      sessionClosure = new AbortController();
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual(removed);
      expect(pending()).toEqual([]);
    });

    it('an entry that cannot be dropped after the confirmed delete warns and still answers removed; a re-send finishes the leftover entry', async () => {
      await seedServer();
      const source = await sourceOf();
      const update = jest.mocked(
        (await import('../lib/preferences-store')).updatePreferencesFile,
      );
      const saving = update.getMockImplementation();
      if (!saving) throw new Error('no store');
      update
        .mockImplementationOnce(saving)
        .mockRejectedValueOnce(new Error('Preferences are unavailable.'));
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual(removed);
      expect(warnings()).toEqual([
        'MCP retire cleanup entry could not be dropped',
      ]);
      expect([await serverExists(), pending()]).toEqual([
        false,
        [retireEntry(source)],
      ]);
      daemonClears.length = 0;
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual(removed);
      expect([cleared(), pending()]).toEqual([[[DELETE_ID, []]], []]);
    });

    it('a clear that fails inside the confirmed delete still answers removed and drops the entry; an unlink the daemon fails is retirementFailed with the entry kept, and a re-send finishes it', async () => {
      await seedServer();
      daemonClearFails = true;
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toEqual(removed);
      expect([await serverExists(), pending(), cleared()]).toEqual([
        false,
        [],
        [[DELETE_ID, CONFIG_IDS]],
      ]);
      daemonClearFails = false;

      await seedServer();
      const reseeded = await sourceOf();
      const request = await retireRequest();
      daemonDelete = 'unlinkFailed';
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toMatchObject(
        retirementFailed,
      );
      daemonDelete = 'run';
      expect([await serverExists(), pending()]).toEqual([
        true,
        [retireEntry(reseeded)],
      ]);
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
        removed,
      );
      expect([await serverExists(), pending()]).toEqual([false, []]);
    });

    it('two entries for the server, or one that keeps harness companions, are left alone: nothing is recorded and, with the definition gone, a re-send answers changed', async () => {
      const others: Pending[][] = [
        [retireEntry(OTHER_LEAF), retireEntry(OTHER_LEAF)],
        [{ ...retireEntry(OTHER_LEAF), harnessKeep: 'all' }],
      ];
      for (const other of others) {
        await seedServer();
        stored = { ...stored, pendingInstalledItemUninstalls: other };
        saves.length = 0;
        const request = await retireRequest();
        await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
          removed,
        );
        expect([saves, pending()]).toEqual([[], other]);
        await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual({
          ok: true,
          value: UNCHANGED,
        });
        expect(pending()).toEqual(other);
      }
    });

    async function installedItems(): Promise<{
      readonly uninstall: (target: unknown) => Promise<unknown>;
      readonly stop: () => void;
    }> {
      const { registerInstalledItemHandlers } =
        await import('../ipc/installed-items');
      const collections = await import('../collections/collection-store');
      jest
        .spyOn(collections, 'readCollectionIndexForContext')
        .mockResolvedValue({ version: 2, collections: [] });
      jest
        .spyOn(collections, 'readCollectionIndex')
        .mockResolvedValue({ version: 2, collections: [] });
      const stop = registerInstalledItemHandlers();
      const { getWorkspaceContextService } =
        await import('../lib/workspace-context-service');
      coreContextRevision = getWorkspaceContextService().getState().revision;
      return {
        uninstall: async (target) => {
          const result: unknown = await handler(
            INSTALLED_ITEM_CHANNELS.UNINSTALL,
          )({ sender: { id: 1 } }, { target });
          return (isRecord(result) ? result.errors : result) ?? [];
        },
        stop,
      };
    }

    it("Installed Items' unscoped retry finishes a retire's entry with an empty prune", async () => {
      const items = await installedItems();
      const target = { kind: 'mcp-server', serverId: DELETE_ID };
      try {
        await seedServer();
        const source = await leaveRetireEntry();
        sent.length = 0;
        rewrite.mockClear();
        expect(await items.uninstall(target)).toEqual([]);
        expect(ops()).toEqual([
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ]);
        expect(deletes().map(({ params }) => params.precondition)).toEqual([
          { source },
        ]);
        expect([cleared(), rewrite.mock.calls, pending()]).toEqual([
          [
            [DELETE_ID, CONFIG_IDS],
            [DELETE_ID, []],
          ],
          [],
          [],
        ]);
      } finally {
        items.stop();
      }
    }, 30_000);

    it("a retire resume racing Installed Items' retry: one finishes the entry, the other finds it changed or reports a retryable incomplete uninstall, and a later re-send answers changed", async () => {
      const items = await installedItems();
      const target = { kind: 'mcp-server', serverId: DELETE_ID };
      try {
        await seedServer();
        await leaveRetireEntry();
        const [retired, errors] = await Promise.all([
          rewriteMcpServerRefsOutcome(resendRequest()),
          items.uninstall(target),
        ]);
        expect(['removed', 'changed']).toContain(
          retired.ok ? retired.value.retired : 'failed',
        );
        const incomplete =
          Array.isArray(errors) &&
          errors.length === 1 &&
          isRecord(errors[0]) &&
          errors[0].code === 'uninstall_incomplete' &&
          errors[0].retryable === true;
        expect([errors, Array.isArray(errors) && errors.length === 0]).toEqual([
          errors,
          !incomplete,
        ]);
        expect([await serverExists(), pending()]).toEqual([false, []]);
        await expect(
          rewriteMcpServerRefsOutcome(resendRequest()),
        ).resolves.toEqual({ ok: true, value: UNCHANGED });
      } finally {
        items.stop();
      }
    }, 30_000);
  });
});

describe('MCP sign-in over a stripped server file (CAN-10899)', () => {
  const WINDOW = { sender: { id: 1 } };
  beforeAll(() => {
    registerMcpServerHandlers(() => null);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const START = 'core.integration.mcpOAuth.signIn.start';
  const CHECK = 'core.integration.mcpOAuth.signIn.configuration.check';
  const anyKey: unknown = expect.any(String);

  function signInDaemon(): {
    readonly instruction: jest.Mock<Promise<unknown>, unknown[]>;
    readonly query: jest.Mock<Promise<unknown>, unknown[]>;
  } {
    const instruction = jest.fn<Promise<unknown>, unknown[]>();
    const query = jest.fn<Promise<unknown>, unknown[]>();
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    jest.spyOn(electronDaemonHealth, 'getElectronDaemonHealth').mockReturnValue(
      electronDaemonHealth.createElectronDaemonHealth({
        warn: () => undefined,
        info: () => undefined,
      }),
    );
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'local-desktop',
        canonicalDataRoot: paths.getDataDir(),
      });
    const signInConnections: {
      getElectronDaemonConnections(): {
        get(...args: never[]): Promise<{ readonly client: unknown }>;
      };
    } = electronDaemonAccess;
    jest
      .spyOn(signInConnections, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              signal: new AbortController().signal,
              manifest: {
                has: (): boolean => true,
                schemaRevisions: new Map([[START, 3]]),
              },
              instruction,
              query,
            },
          }),
      });
    jest
      .spyOn(
        jest.requireMock<{ getMcpHttpProxyService: () => unknown }>(
          '../mcp/http-proxy-service',
        ),
        'getMcpHttpProxyService',
      )
      .mockReturnValue({
        ensureStarted: jest.fn().mockResolvedValue(undefined),
        getPort: () => 4100,
      });
    noteMcpOAuthSeedAttempted();
    return { instruction, query };
  }

  const refusal = (
    kind: 'failed_precondition' | 'unavailable' | 'not_found',
    code: `core.${string}.${string}`,
    message: string,
  ): CanopyClientError =>
    new CanopyClientError({ kind, code, message, retry: { kind: 'never' } });
  const start = (request: unknown, event: unknown = WINDOW): Promise<unknown> =>
    Promise.resolve().then(() =>
      handler(MCP_SERVER_CHANNELS.START_OAUTH_LOGIN)(event, request),
    );

  it('mcp-servers:start-oauth-login sends core.integration.mcpOAuth.signIn.start only the ids, reads no server file, and keeps the account, missing config and locked secrets refusals (CAN-9911)', async () => {
    await rm(getMcpServerFilePath(SERVER_ID), { force: true });
    const { instruction } = signInDaemon();
    const request = { serverId: SERVER_ID, configId: 'c0f1' };
    instruction.mockRejectedValueOnce(
      refusal(
        'failed_precondition',
        'core.integration.mcpOAuth.accountHandled',
        'This server signs in through your account.',
      ),
    );
    await expect(start(request)).rejects.toThrow(MCP_ACCOUNT_RECONNECT_DETAIL);
    instruction.mockRejectedValueOnce(
      refusal(
        'not_found',
        'core.integration.mcpOAuth.configNotFound',
        'MCP server configuration not found.',
      ),
    );
    await expect(start(request)).rejects.toThrow(
      `Config c0f1 not found on server ${SERVER_ID}`,
    );
    instruction.mockRejectedValueOnce(
      refusal(
        'unavailable',
        'core.integration.mcpOAuth.serverSecretsUnavailable',
        MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
      ),
    );
    await expect(start({ ...request, force: true })).rejects.toMatchObject({
      message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
      payload: {
        kind: 'unavailable',
        code: 'core.integration.mcpOAuth.serverSecretsUnavailable',
        retry: { kind: 'never' },
      },
    });
    const sent = {
      subject: { kind: 'device', serverId: SERVER_ID, configId: 'c0f1' },
      revision: 3,
      callbackListener: 'daemon',
      proxyPort: 4100,
    };
    expect(instruction.mock.calls).toEqual([
      [START, sent, { metadata: { idempotencyKey: anyKey } }],
      [START, sent, { metadata: { idempotencyKey: anyKey } }],
      [
        START,
        { ...sent, force: true },
        { metadata: { idempotencyKey: anyKey } },
      ],
    ]);
  });

  it('a plugin sign-in sends the plugin names, then only the variables the plugin declares, and passes its refusal on (CAN-9911)', async () => {
    const { instruction } = signInDaemon();
    const plugin = {
      marketplaceId: 'market',
      pluginName: 'plugin',
      serverName: 'server',
      provider: 'codex',
    };
    const before = process.env.CANOPY_TEST_PLUGIN_TEAM;
    process.env.CANOPY_TEST_PLUGIN_TEAM = 'blue';
    try {
      instruction
        .mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'failed_precondition',
            message: 'This plugin server needs environment variables.',
            details: {
              reason: 'environment_required',
              names: ['CANOPY_TEST_PLUGIN_TEAM', 'CANOPY_TEST_PLUGIN_ABSENT'],
            },
            retry: { kind: 'never' },
          }),
        )
        .mockResolvedValueOnce({
          status: 'completed',
          server: { serverId: 'a'.repeat(32), configId: 'b'.repeat(32) },
        });
      const refreshed = jest.requireMock<{
        refreshCodexSessionsAfterMcpOAuth: jest.Mock;
      }>(
        '@canopy/core-runtime/node/agent/session',
      ).refreshCodexSessionsAfterMcpOAuth;
      refreshed.mockClear();
      await expect(start({ plugin })).resolves.toEqual({ status: 'completed' });
      expect(refreshed.mock.calls).toEqual([
        [{ serverId: 'a'.repeat(32), configId: 'b'.repeat(32) }],
      ]);
    } finally {
      if (before === undefined) delete process.env.CANOPY_TEST_PLUGIN_TEAM;
      else process.env.CANOPY_TEST_PLUGIN_TEAM = before;
    }
    const subject = { kind: 'plugin', ...plugin };
    const sent = {
      subject,
      revision: 3,
      callbackListener: 'daemon',
      proxyPort: 4100,
    };
    expect(instruction.mock.calls).toEqual([
      [START, sent, { metadata: { idempotencyKey: anyKey } }],
      [
        START,
        {
          ...sent,
          subject: {
            ...subject,
            environment: { CANOPY_TEST_PLUGIN_TEAM: 'blue' },
          },
        },
        { metadata: { idempotencyKey: anyKey } },
      ],
    ]);
    instruction.mockRejectedValueOnce(
      refusal(
        'not_found',
        'core.integration.mcpOAuth.configNotFound',
        'Marketplace "market" not found.',
      ),
    );
    await expect(start({ plugin })).rejects.toThrow(
      'Marketplace "market" not found.',
    );
  });

  it('a sign-in attempt asks core-daemon whether its configuration is unchanged, and starts nothing once it changed (CAN-9911)', async () => {
    const { instruction, query } = signInDaemon();
    const mainFrame = {};
    const event = {
      sender: {
        id: 1,
        mainFrame,
        isDestroyed: (): boolean => false,
        on: jest.fn(),
        once: jest.fn(),
      },
      senderFrame: mainFrame,
    };
    const configurationRevision = 'c'.repeat(64);
    const attempt = (attemptId: string): unknown => ({
      serverId: SERVER_ID,
      configId: 'c0f1',
      attemptId,
      expectedAccountId: null,
      configurationRevision,
      startDeadlineMs: Date.now() + 60_000,
    });
    query.mockResolvedValue({ current: false });
    await expect(start(attempt(randomUUID()), event)).resolves.toEqual({
      status: 'failed',
    });
    expect(instruction).not.toHaveBeenCalled();
    query.mockResolvedValue({ current: true });
    instruction.mockResolvedValueOnce({
      status: 'completed',
      completion: 'already_authorized',
    });
    const attemptId = randomUUID();
    await expect(start(attempt(attemptId), event)).resolves.toEqual({
      status: 'completed',
      completion: 'already_authorized',
    });
    expect(query.mock.calls[0]?.slice(0, 2)).toEqual([
      CHECK,
      { serverId: SERVER_ID, configId: 'c0f1', configurationRevision },
    ]);
    expect(instruction.mock.calls).toEqual([
      [
        START,
        expect.objectContaining({
          subject: { kind: 'device', serverId: SERVER_ID, configId: 'c0f1' },
          keyed: { configurationRevision },
        }),
        { metadata: { idempotencyKey: attemptId } },
      ],
    ]);
  });
});

describe("the MCP server dialog's Settings save over a stripped server file (CAN-10899)", () => {
  const CONFIG_ID = 'c0f1';
  const SLOTS = [
    'definition/headers/Authorization',
    `config/${CONFIG_ID}/envVars/API_KEY`,
    `config/${CONFIG_ID}/extraHeaders/X-Team`,
    `config/${CONFIG_ID}/authToken`,
  ];

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let tab: typeof McpServersTab;
  let host: HTMLDivElement;
  let root: ReactDomClient.Root;

  installDialogDom();
  beforeAll(async () => {
    react = await import('react');
    reactDom = await import('react-dom/client');
    tab = await import('../../renderer/src/components/pages/McpServersTab');
  });
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = reactDom.createRoot(host);
  });
  afterEach(() => {
    react.act(() => root.unmount());
    host.remove();
    jest.restoreAllMocks();
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 15; i++)
      await react.act(async () => {
        await Promise.resolve();
      });
  }

  it("builds the save request with every stripped slot's reference, unchanged", async () => {
    const stripped: unknown = {
      version: 1,
      [MCP_SERVER_VAULT_SLOTS_KEY]: SLOTS,
      server: {
        definition: {
          id: SERVER_ID,
          name: 'Stripped',
          description: '',
          type: 'http',
          url: 'https://mcp.example.invalid/mcp',
          headers: { Authorization: '' },
          httpAuthHandler: 'canopy',
          createdAt: TIMESTAMP,
          updatedAt: TIMESTAMP,
        },
        configs: [
          {
            id: CONFIG_ID,
            name: 'Default',
            description: '',
            enabled: true,
            envVars: { API_KEY: '' },
            extraArgs: [],
            extraHeaders: { 'X-Team': '' },
            authToken: '',
            createdAt: TIMESTAMP,
            updatedAt: TIMESTAMP,
          },
        ],
      },
    };
    const view = projectMcpServerFile(
      normalizeMcpServerFile(stripped, SERVER_ID),
      readMcpServerVaultSlots(stripped),
    );
    const {
      definition,
      configs: [config],
    } = view.server;
    const refs = {
      headers: definition.headers,
      envVars: config.envVars,
      extraHeaders: config.extraHeaders,
      authToken: config.authToken,
    };
    for (const value of [
      refs.headers?.Authorization,
      refs.envVars.API_KEY,
      refs.extraHeaders['X-Team'],
      refs.authToken,
    ])
      expect(value).toMatchObject({ kind: 'stored-secret' });

    const saves: unknown[] = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: stubApi({
        loadCanopyCloudAccount: () =>
          Promise.resolve({ read: 'ok', hasApiKey: false, capabilities: [] }),
        loadPreferences: () => Promise.resolve({}),
      }),
    });
    Object.defineProperty(window, 'mcpServers', {
      configurable: true,
      value: stubApi({
        loadServer: () => Promise.resolve(view),
        loadIndex: () => Promise.resolve({ servers: [] }),
        listAccountConnections: () => Promise.resolve([]),
        saveServer: (request: unknown) => {
          saves.push(request);
          return Promise.resolve(view);
        },
      }),
    });
    react.act(() => {
      root.render(
        react.createElement(tab.McpServerDialog, {
          serverId: SERVER_ID,
          onClose: (): void => undefined,
          onSaved: (): Promise<void> => Promise.resolve(),
        }),
      );
    });
    await settle();
    const save = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Save',
    );
    expect(save?.disabled).toBe(false);
    react.act(() => {
      save?.click();
    });
    await settle();
    expect(saves).toHaveLength(1);
    expect(record(saves[0], 'definition').headers).toEqual(refs.headers);
    expect(saves[0]).toMatchObject({
      configs: [
        {
          id: CONFIG_ID,
          envVars: refs.envVars,
          extraHeaders: refs.extraHeaders,
          authToken: refs.authToken,
        },
      ],
    });
  });
});

import { mkdtemp } from 'node:fs/promises';
import {
  McpOAuthTokenAuthority,
  McpOAuthTokenStoreUnavailableError,
  type McpOAuthDaemonCustody,
  type McpOAuthTokenDocumentRead,
  type McpOAuthTokenDocumentWrite,
} from '@canopy/core-runtime/node/mcp-oauth';

describe("a removed MCP server's sign-ins leave the daemon's custody (CAN-10922)", () => {
  const NOW = '2026-12-10T08:00:00.000Z';
  const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
  const PLUGIN_ID = '0123456789abcdef0123456789abcdef';
  const CONFIG_IDS = [
    '44444444-4444-4444-8444-444444444444',
    '55555555-5555-4555-8555-555555555555',
  ];
  let dataRoot = '';

  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'mcp-removed-sign-ins-'));
  });
  afterEach(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });

  const OTHER_ID = '77777777-7777-4777-8777-777777777777';
  const OTHER_CONFIG = '88888888-8888-4888-8888-888888888888';

  async function signedIn(
    pairs: readonly (readonly [string, string])[],
  ): Promise<{
    readonly authority: McpOAuthTokenAuthority;
    readonly clearServer: (serverId: string) => Promise<void>;
    readonly held: () => Promise<string[]>;
  }> {
    let state: McpOAuthTokenDocumentRead = { document: null, revision: null };
    let writes = 0;
    const authority = new McpOAuthTokenAuthority({
      document: {
        read: (): Promise<McpOAuthTokenDocumentRead> =>
          Promise.resolve(structuredClone(state)),
        write: (
          document,
          expectedRevision,
          admit,
        ): Promise<McpOAuthTokenDocumentWrite> => {
          if (expectedRevision !== state.revision)
            return Promise.resolve({ kind: 'revision_conflict' });
          if (admit && !admit()) return Promise.resolve({ kind: 'refused' });
          writes += 1;
          const revision = `v${String(writes)}`;
          state = { document: structuredClone(document), revision };
          return Promise.resolve({ kind: 'committed', revision });
        },
      },
    });
    for (const [serverId, configId] of pairs)
      await authority.save({
        serverId,
        configId,
        accessToken: `access-${serverId}-${configId}`,
        tokenType: 'Bearer',
        updatedAt: NOW,
      });
    return {
      authority,
      clearServer: async (serverId) => {
        await authority.clearServer(serverId);
      },
      held: async () => {
        const live: string[] = [];
        for (const [serverId, configId] of pairs)
          if (await authority.read(serverId, configId))
            live.push(`${serverId}:${configId}`);
        return live;
      },
    };
  }

  async function seedServer(serverId: string): Promise<string> {
    const dir = join(dataRoot, 'mcp-servers');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `server-${serverId}.json`);
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        server: {
          definition: {
            id: serverId,
            name: 'Removed fixture',
            description: '',
            type: 'http',
            url: 'https://example.test/mcp',
            createdAt: NOW,
            updatedAt: NOW,
          },
          configs: CONFIG_IDS.map((id) => ({
            id,
            name: id,
            description: '',
            enabled: true,
            envVars: {},
            extraArgs: [],
            extraHeaders: {},
            createdAt: NOW,
            updatedAt: NOW,
          })),
        },
      }),
    );
    await writeFile(
      join(dir, 'index.json'),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: serverId,
            name: 'Removed fixture',
            description: '',
            type: 'http',
            updatedAt: NOW,
            configs: CONFIG_IDS.map((id) => ({ id, name: id, enabled: true })),
          },
        ],
      }),
    );
    return path;
  }

  async function daemonDelete(
    signIns: Pick<McpOAuthDaemonCustody, 'authority' | 'clearServer'>,
  ): Promise<(params: Record<string, unknown>) => Promise<unknown>> {
    const { createDaemonMcpServers, mcpOAuthDeletedSignInClears } =
      await import('../../../../core-daemon/src/mcp-servers');
    const remove = createDaemonMcpServers({
      dataRoot,
      signIns: mcpOAuthDeletedSignInClears(signIns),
    }).module.handlers.instructions['core.catalog.mcpServer.delete'];
    if (!remove) throw new Error('Expected the delete handler.');
    return (params) =>
      Promise.resolve(
        remove(params, {
          requestId: 'mcp-removed-sign-ins',
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:mcp-servers',
            authorityId: 'local',
            interfaceKind: 'desktop',
            grants: [],
          },
          metadata: {},
          signal: new AbortController().signal,
        }),
      );
  }

  it("a delete clears every sign-in of a device server, exactly the deleted configs' of a plugin-shared id, and nothing when it removes nothing", async () => {
    const device = await signedIn([
      ...CONFIG_IDS.map((configId): [string, string] => [DEVICE_ID, configId]),
      [DEVICE_ID, OTHER_CONFIG],
      [OTHER_ID, CONFIG_IDS[0] ?? ''],
    ]);
    const removeDevice = await daemonDelete(device);
    const everything = await device.held();
    expect(everything).toHaveLength(4);
    await expect(
      removeDevice({ serverId: DEVICE_ID, revision: 2 }),
    ).resolves.toStrictEqual({});
    await expect(device.held()).resolves.toEqual(everything);
    const devicePath = await seedServer(DEVICE_ID);
    await expect(
      removeDevice({
        serverId: DEVICE_ID,
        revision: 2,
        precondition: {
          source: {
            device: '1',
            inode: '2',
            birth: '3',
            modified: '4',
            size: '5',
          },
        },
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.mcpServer.sourceChanged' },
    });
    await expect(device.held()).resolves.toEqual(everything);
    await expect(
      removeDevice({ serverId: DEVICE_ID, revision: 2 }),
    ).resolves.toStrictEqual({});
    await expect(readFile(devicePath, 'utf8')).rejects.toThrow();
    await expect(device.held()).resolves.toEqual([
      `${OTHER_ID}:${CONFIG_IDS[0] ?? ''}`,
    ]);

    const plugin = await signedIn([
      ...CONFIG_IDS.map((configId): [string, string] => [PLUGIN_ID, configId]),
      [PLUGIN_ID, OTHER_CONFIG],
    ]);
    await seedServer(PLUGIN_ID);
    await expect(
      (await daemonDelete(plugin))({ serverId: PLUGIN_ID, revision: 2 }),
    ).resolves.toStrictEqual({});
    await expect(plugin.held()).resolves.toEqual([
      `${PLUGIN_ID}:${OTHER_CONFIG}`,
    ]);
  });

  it("a forced removal made while the sign-in store is closed clears the server's sign-ins once it opens; any other clear failure fails the confirm", async () => {
    const {
      createDaemonMcpRemovalHost,
      createDeferredMcpRemovalCredentialClear,
    } = await import('@canopy/core-runtime/node/catalog/mcp-removal-core');
    const { MCP_REMOVAL_GRANT } = await import('@canopy/protocol/canopy-core');
    const { createMcpRemovalEvidenceDiskHost } =
      await import('@canopy/core-runtime/node/catalog/mcp-removal-evidence-disk');
    const signIns = await signedIn([
      [DEVICE_ID, CONFIG_IDS[0] ?? ''],
      [OTHER_ID, CONFIG_IDS[0] ?? ''],
    ]);
    let storeOpen = false;
    let failure: Error | null = null;
    const deferred = createDeferredMcpRemovalCredentialClear({
      clear: (serverId) =>
        failure
          ? Promise.reject(failure)
          : storeOpen
            ? signIns.clearServer(serverId)
            : Promise.reject(new McpOAuthTokenStoreUnavailableError()),
      isUnavailable: (error) =>
        error instanceof McpOAuthTokenStoreUnavailableError,
      warn: () => undefined,
    });
    const repository: McpServerDiskRepository = new McpServerDiskRepository(
      dataRoot,
      {
        removalEvidence: createMcpRemovalEvidenceDiskHost({
          dataRoot,
          serverPath: (serverId) => repository.serverPath(serverId),
          secureFiles: corePlatform.hostPlatformServices(
            corePlatform.createPlatformEndpointServices(
              corePlatform.hostPlatformOperatingSystem(),
            ),
          ).secureFiles,
        }),
      },
    );
    const host = createDaemonMcpRemovalHost({
      repository,
      readPendingUninstallServerIds: () =>
        Promise.resolve({ serverIds: new Set<string>(), incomplete: false }),
      clearCredentials: (serverId) => deferred.clear(serverId),
    });
    const caller: Parameters<typeof host.force>[1] = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:mcp-servers',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: [MCP_REMOVAL_GRANT],
    };
    const dir = join(dataRoot, 'mcp-servers');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `server-${DEVICE_ID}.json`),
      JSON.stringify({ version: 1, server: { definition: { id: DEVICE_ID } } }),
    );
    const { inspectedState } = await host.inspect(
      { serverId: DEVICE_ID },
      caller,
    );
    const forced = await host.force(
      { serverId: DEVICE_ID, mode: 'preserve-evidence', inspectedState },
      caller,
    );
    expect(forced).toMatchObject({ status: 'pending', custody: true });
    const confirm = (): Promise<unknown> | undefined =>
      host.confirmCredentials?.(
        { serverId: DEVICE_ID, recoveryId: forced.recoveryId ?? '' },
        caller,
      );

    await expect(confirm()).resolves.toMatchObject({ status: 'complete' });
    await expect(signIns.held()).resolves.toHaveLength(2);
    await expect(deferred.replay(repository, host)).resolves.toBe(false);
    await expect(signIns.held()).resolves.toHaveLength(2);
    storeOpen = true;
    await expect(deferred.replay(repository, host)).resolves.toBe(true);
    await expect(signIns.held()).resolves.toEqual([
      `${OTHER_ID}:${CONFIG_IDS[0] ?? ''}`,
    ]);

    failure = new Error('Invalid MCP OAuth token identity');
    await expect(confirm()).resolves.toMatchObject({
      code: 'credentials_failed',
    });
  }, 30_000);
});
