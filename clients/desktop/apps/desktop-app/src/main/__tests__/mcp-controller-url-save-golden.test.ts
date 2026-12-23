/**
 * CAN-7082: a saved MCP server's URL and OAuth endpoints a remote-control
 * controller sends back. Drives the real host session over an encrypted
 * session pair into the real registered load and save handlers, on this
 * test's isolated data directory. The controller gets each URL without its
 * credential parts; one it saves back unchanged keeps the stored value, byte
 * for byte, and a changed one is refused while the stored one held a
 * credential. A local window's save is unchanged.
 */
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
import type * as UiAppCapability from '@canopy/ui-app/capability';
import type * as McpRemovalProtocol from '@canopy/protocol/mcp-removal';
import type * as McpServersTab from '../../renderer/src/components/pages/McpServersTab';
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
/** The bridge window a controller's calls reach main from. */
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
/** Server ids whose harness install records a completed removal forgot. */
const mockForgottenHarnessInstalls: string[] = [];
jest.mock('../canopy-runtime/mcp-removal-dispatch', () => ({
  mcpHarnessInstallRecordsThroughCore: {
    forget: (serverId: string): Promise<boolean> => {
      mockForgottenHarnessInstalls.push(serverId);
      return Promise.resolve(false);
    },
  },
}));
// Registering the handlers hands account lists to the "All projects" fill
// (CAN-7661); this golden reads none.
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
  readMcpAccountIndexEntry: jest.fn(
    (): Promise<undefined> => Promise.resolve(undefined),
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
  // Installed Items' selection bookkeeping after a toggle; nothing reads it.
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
jest.mock('../mcp/oauth-token-store', () => ({
  setMcpOAuthTokensChangedListener: jest.fn(),
  getMcpOAuthAuthStatusForDefinition: jest.fn().mockResolvedValue({
    status: 'not_connected',
    hasStoredToken: false,
  }),
  getMcpOAuthTokenRevision: jest.fn().mockResolvedValue(0),
  getMcpOAuthCredentialRevision: jest.fn().mockResolvedValue(0),
  clearMcpOAuthToken: jest.fn().mockResolvedValue(true),
  clearMcpOAuthTokensForServer: jest.fn().mockResolvedValue(undefined),
  takeMcpOAuthToken: jest.fn().mockResolvedValue({
    restore: () => Promise.resolve(),
    discard: () => undefined,
  }),
}));
jest.mock('../lib/window-send', () => ({}));
// Installed Items lists device MCP configs past an empty plugin catalog; an
// uninstall's selection pruning has no selections to prune.
jest.mock('../plugins/plugin-service', () => ({
  loadMarketplacesCacheOnly: (): Promise<unknown> =>
    Promise.resolve({ success: true, data: { marketplaces: [] } }),
  pruneSelectionRefsForInstalledItem: (): Promise<void> => Promise.resolve(),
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
}));
jest.mock('../mcp/connection-status', () => ({
  getMcpServerHealth: jest.fn(),
  getMcpServerHealthGeneration: (): number => 0,
  recordMcpServerHealth: jest.fn((): boolean => false),
  listMcpServerStatuses: jest.fn().mockResolvedValue([]),
  clearMcpServerAuthHealthCache: jest.fn(),
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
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
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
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
} from '@canopy/protocol/mcp-servers';
import * as corePlatform from '@canopy/core-platform';
import type { McpServerFile } from '@canopy/execution-engine/types/mcp-servers';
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

/** `value[key]` when `value` is an object holding an object there. */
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

/** A controller whose calls reach the real handlers from its bridge window. */
async function harness(): Promise<Harness> {
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    // As the bridge window relays a handler's failure: its message, as text
    // the controller reads.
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

/** One call a paired controller sends across the tunnel to its bridge window. */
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

/**
 * CAN-10242 W2b: device MCP config writes run only on the daemon, for a
 * paired controller too. With the background service down, a save, delete or
 * reference retire sent across the Remote Control tunnel refuses with the
 * service's outage, and nothing is written or run in main. Its toggle,
 * uninstall and leftover-row reconcile cross the tunnel in the Installed
 * Items rows below. The daemon-served controller saves, URL merge included,
 * are the next describe (CAN-7082).
 */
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
    // The read keeps Remote Control's in-process fallback (CAN-10733).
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
    expect(jest.mocked(clearMcpOAuthTokensForServer)).not.toHaveBeenCalled();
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

/**
 * CAN-10242: a paired controller's CAN-7082 saves, served by core-daemon,
 * the only place a save runs (W2b). Main forwards the controller's save with `sender: 'controller'`
 * to the daemon's real handler and repository on this test's data root, whose
 * merge (`mergeMcpControllerServerUrls`) keeps what the controller echoes and
 * refuses a changed URL that held a credential.
 */
describe("a saved MCP server's URLs a paired controller sends back, saved on the daemon (CAN-7082, CAN-10242)", () => {
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = {
    requestId: 'mcp-controller-url-save-golden',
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
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  /** A handler's refusal as it crosses the daemon socket: its payload only. */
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

  /** Who main named as the sender of each save it sent the daemon. */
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

  /** The server as the controller loads it, with `change` applied to its definition. */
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

  /** The credential a controller types into a save; the stored ones are `SECRETS`. */
  const SUBMITTED = 'n3w';

  /**
   * Every file in the MCP servers directory, by name, as bytes: the server
   * file, the index, the publication journal and any staged temporary file.
   */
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

  /** The names of the files `after` added, changed or removed since `before`. */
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
    /** Every piece of a URL an error could quote: whole, host, path, query values. */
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
    // Each change's outcome, collected so every change must pin the merge on
    // its own rather than the first refusal standing in for the rest.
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
      // A missing file would make its byte check vacuous.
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
        // Server file, index, publication journal and temporary files, byte
        // for byte.
        changedFiles: changedFiles(before, await savedFiles()),
      });
      // A change that slipped through must not decide the next one's outcome.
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
    // Every refusal is the daemon's: main sent each save and ran none itself.
    expect(savesSentBy()).toEqual(changes.map(() => 'controller'));
    expect(everythingLogged()).not.toMatch(SECRETS);
  });

  it('stores on the daemon a URL whose credential the controller typed exactly as sent', async () => {
    const url = `https://other.example.invalid/mcp?token=${SUBMITTED}`;
    // A new destination takes its header secret re-entered too (CAN-4411).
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
    // A name:port authority with an @ after it fails closed to '' for
    // controllers, but stays a valid endpoint on this computer.
    const failClosed = {
      ...STORED,
      authorizationUrl: 'https://auth.example.invalid:8443/authorize@v2',
      tokenUrl: 'https://auth.example.invalid:8443/token@v2',
    };
    // No saved header, whose own destination check would refuse the save.
    const file = storedFile(failClosed);
    await writeStored({
      ...file,
      server: {
        ...file.server,
        // The JSON written drops the key.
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

describe("a failed MCP reference rewrite in the MCP server dialog's move to this device (CAN-8603)", () => {
  const SHOWN =
    "Error invoking remote method 'mcp-servers:rewrite-refs': Couldn't move every project and chat to the new MCP server.";
  const TITLE = "Couldn't move every project and chat to the new MCP server.";
  const now = '2026-12-04T00:00:00.000Z';

  type Stub = (...args: unknown[]) => unknown;

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let instrumentation: typeof DesktopInstrumentationClient;
  let uiLib: typeof UiSharedLib;
  let tab: typeof McpServersTab;
  let ipcAppError: typeof IpcAppError;
  let dom: JSDOM | undefined;
  const domGlobals: string[] = [];

  // The dialog needs a DOM, but the host's rows run in node; install one only
  // for this block, before React DOM reads it at import.
  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (key in globalThis) continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    react = await import('react');
    reactDom = await import('react-dom/client');
    instrumentation = await import('@canopy/desktop-instrumentation/client');
    uiLib = await import('@canopy/ui-shared/lib');
    tab = await import('../../renderer/src/components/pages/McpServersTab');
    ipcAppError = await import('../../renderer/src/lib/ipc-app-error');
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    for (const key of domGlobals.splice(0))
      Reflect.deleteProperty(globalThis, key);
    dom?.window.close();
    dom = undefined;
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
  const failingRewrite = jest.fn(
    (): Promise<unknown> => Promise.reject(new Error(SHOWN)),
  );

  let host: HTMLDivElement;
  let root: ReactDomClient.Root;
  let serverId: string | null;
  let saved: number;
  let records: AppErrorRecord[];
  let disposeResolver: () => void = () => undefined;
  let disposeRecording: () => void = () => undefined;

  function bytes(length: number): Uint8Array {
    return new Uint8Array(length).fill(7);
  }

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

  function install(typed: boolean): void {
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
          typed && message === SHOWN ? recorded : undefined,
        resolveOperationFailure: (message: string): unknown =>
          typed && message === SHOWN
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
        // Account connections show wherever the cloud account does, so the
        // dialog lists them; this account has none.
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

  function moveFailureText(): string {
    return (
      document.querySelector('[data-testid="mcp-server-move-failure"]')
        ?.textContent ?? ''
    );
  }

  function buttonLabels(): (string | null)[] {
    return [...document.querySelectorAll('button')].map(
      (button) => button.textContent,
    );
  }

  function render(): void {
    root.render(
      react.createElement(tab.McpServerDialog, {
        serverId,
        accountConnection: connection,
        entryAction: 'move-to-device',
        onClose: (): void => undefined,
        onSaved: (): Promise<void> => {
          saved += 1;
          serverId = 'dev-1';
          react.act(() => {
            render();
          });
          return Promise.resolve();
        },
      }),
    );
  }

  async function confirmMove(): Promise<void> {
    react.act(() => {
      render();
    });
    await settle();
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="mcp-move-to-device-confirm"]',
    );
    expect(confirm?.disabled).toBe(false);
    react.act(() => {
      confirm?.click();
    });
    await settle();
  }

  beforeEach(() => {
    failingRewrite.mockClear();
    disposeResolver = instrumentation.setClientAppErrorResolver(
      ipcAppError.resolveIpcAppError,
    );
    records = [];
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
    disposeRecording = (): void => {
      disposeRecorder();
      recorder.dispose();
      handler.dispose();
    };
    host = document.createElement('div');
    document.body.append(host);
    root = reactDom.createRoot(host);
    serverId = null;
    saved = 0;
  });
  afterEach(() => {
    react.act(() => root.unmount());
    host.remove();
    disposeRecording();
    disposeResolver();
  });

  it("shows main's recorded failure without recording it again, and keeps it when the reload remounts the dialog", async () => {
    install(true);
    await confirmMove();
    expect(saved).toBe(1);
    expect(serverId).toBe('dev-1');
    expect(moveFailureText()).toContain(TITLE);
    expect(buttonLabels()).not.toContain('Try again');
    expect(records).toHaveLength(0);
    expect(failingRewrite).toHaveBeenCalledTimes(1);
  });

  it('keeps the earlier text on a lookup miss: no reload, no typed failure and no other move', async () => {
    install(false);
    await confirmMove();
    expect(saved).toBe(0);
    expect(serverId).toBeNull();
    expect(moveFailureText()).toBe('');
    expect(document.body.textContent).toContain(TITLE);
    expect(buttonLabels()).not.toContain('Try again');
    expect(
      document.querySelector('[data-testid="mcp-move-to-device-confirm"]'),
    ).toBeNull();
    expect(failingRewrite).toHaveBeenCalledTimes(1);
  });

  it('clears the held failure when the dialog closes', async () => {
    install(true);
    await confirmMove();
    expect(moveFailureText()).toContain(TITLE);
    const cancel = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Cancel',
    );
    react.act(() => {
      cancel?.click();
    });
    await settle();
    expect(moveFailureText()).toBe('');
  });
});

describe('the MCP repair screen after a removal refused because settings are not saved yet (CAN-9911)', () => {
  const TOKEN = '11111111-1111-4111-8111-111111111111';
  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let capability: typeof UiAppCapability;
  let windowResult: typeof McpRemovalProtocol.ForceMcpRemovalWindowResultSchema;
  let dom: JSDOM | undefined;
  let nodeCustomEvent: typeof CustomEvent | undefined;
  const domGlobals: string[] = [];

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (key in globalThis) continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
    // Node has its own CustomEvent, which a jsdom window refuses to dispatch.
    nodeCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = dom.window.CustomEvent;
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    react = await import('react');
    reactDom = await import('react-dom/client');
    capability = await import('@canopy/ui-app/capability');
    windowResult = (await import('@canopy/protocol/mcp-removal'))
      .ForceMcpRemovalWindowResultSchema;
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    if (nodeCustomEvent !== undefined) globalThis.CustomEvent = nodeCustomEvent;
    for (const key of domGlobals.splice(0))
      Reflect.deleteProperty(globalThis, key);
    dom?.window.close();
    dom = undefined;
  });

  it.each([
    [
      'starting',
      "Nothing changed. The app isn't ready to save changes yet. Wait a moment, then check the server again.",
    ],
    [
      'olderApp',
      "Nothing changed. An older version of the app is using the same data, so this one can't save changes. Quit the older version, then check the server again.",
    ],
    [
      'ownerUnreadable',
      "Nothing changed. The app couldn't read which version saves changes on this computer. Restart the computer, then check the server again.",
    ],
    [
      'otherOwner',
      'Nothing changed. Another version of the app saves changes on this computer. Remove the server in that version, or update this one.',
    ],
  ])('says why and what to do: %s', async (savesHeld, text) => {
    const client = {
      capabilities: { mcpRemoval: true, mcpRemovalForce: true },
      mcpRemoval: {
        candidates: () =>
          Promise.resolve({
            candidates: [{ serverId: 'a1', pendingUninstall: true }],
            incomplete: false,
          }),
        inspect: () =>
          Promise.resolve({
            serverId: 'a1',
            target: 'malformed',
            index: 'valid',
            scope: 'preserve-evidence',
            inspectedState: TOKEN,
            recoveries: [],
          }),
        force: () =>
          Promise.resolve(
            windowResult.parse({
              serverId: 'a1',
              status: 'refused',
              custody: false,
              credentials: false,
              index: 'pending',
              savesHeld,
            }),
          ),
      },
    } as unknown as Parameters<
      typeof UiAppCapability.McpRemovalRepair
    >[0]['client'];
    const host = document.createElement('div');
    document.body.append(host);
    const root = reactDom.createRoot(host);
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 15; i++)
        await react.act(async () => {
          await Promise.resolve();
        });
    };
    const click = async (testId: string): Promise<void> => {
      const button = document.querySelector<HTMLButtonElement>(
        `[data-testid="${testId}"]`,
      );
      if (!button) throw new Error(`no ${testId}`);
      expect(button.disabled).toBe(false);
      react.act(() => {
        button.click();
      });
      await settle();
    };
    try {
      react.act(() => {
        root.render(
          react.createElement(capability.McpRemovalRepair, { client }),
        );
      });
      react.act(() => {
        expect(capability.requestMcpRemovalRepair('a1')).toBe(true);
      });
      await settle();
      await click('mcp-removal-inspect');
      await click('mcp-removal-force');
      await click('confirm-dialog-confirm');
      const shown = document.querySelector(
        '[data-testid="mcp-removal-outcome"]',
      )?.textContent;
      expect(shown).toContain("Couldn't remove");
      expect(shown).toContain(text);
      expect(document.body.textContent).not.toContain(
        "Couldn't confirm the removal",
      );
    } finally {
      react.act(() => root.unmount());
      host.remove();
    }
  });
});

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

  function filesContext(): jest.SpyInstance {
    return jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'local-desktop',
        canonicalDataRoot: '/data/root',
      });
  }

  /** Asserts a single daemon call with an `AbortSignal` options object. */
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
    // Every call also carries main's absolute call deadline (CAN-9911 S12).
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

  /** A daemon session whose sends are `query` / `instruction`. */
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
    // Daemon-served: main refreshes its own cache once, as develop did.
    expect(cloud.listAccountMcpConnections).toHaveBeenCalledTimes(1);
    await expect(list({ sender: { id: CONTROLLER_SENDER } })).resolves.toEqual(
      [],
    );
    // In process: the list itself is main's one fetch.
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
    // Stable desktop: the window reads the catalog copy, not raw text.
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    const cloud = jest.requireMock<{ getAccountMcpConnection: jest.Mock }>(
      '../canopy-cloud/mcp-connections',
    );
    registerMcpServerHandlers(() => null);
    // Census targets: GET_ACCOUNT, LIST_ACCOUNT_CONNECTIONS,
    // LIST_ACCOUNT_UPSTREAM_TOOLS and SET_ACCOUNT_TOOLS map to
    // core.catalog.snapshot.get; REMOVE_ACCOUNT to
    // core.integration.mcpAccount.remove; DISCONNECT_ACCOUNT to
    // core.integration.mcpAccount.disconnect.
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
      // As registerIpcHandler rejects it, and the window decodes Electron's
      // rejection text.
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
    // Refused before any setup: no host context, no session, no cloud call.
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
    // Stable desktop: the window reads the copy main chose, not raw text.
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
      // The change may have completed: refresh first, never a defect's copy.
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

  it('runs a read in process on a bare capability_unavailable decline', async () => {
    filesContext();
    const query = jest.fn().mockRejectedValue(
      new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'Declined.',
        retry: { kind: 'never' },
      }),
    );
    session({ query });
    const inProcess = jest.fn().mockResolvedValue(CONNECTION);
    await expect(
      getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, inProcess),
    ).resolves.toBe(CONNECTION);
    expect(query).toHaveBeenCalledTimes(1);
    expect(inProcess).toHaveBeenCalledTimes(1);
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
      // A read has no effect: it may still be answered in process.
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

  it("surfaces the cloud's missing connections API on a write but reads it in process", async () => {
    filesContext();
    const declined = new CanopyClientError({
      kind: 'capability_unavailable',
      code: 'core.catalog.mcpAccount.capabilityUnavailable',
      message: 'This cloud does not offer account MCP connections.',
      retry: { kind: 'never' },
    });
    session({
      query: jest.fn().mockRejectedValue(declined),
      instruction: jest.fn().mockRejectedValue(declined),
    });
    // A write is not replayed: main's cached capability could still send it.
    const write = jest.fn();
    await expect(
      removeAccountMcpConnectionOnRoute('conn-1', {}, WINDOW_SENDER, write),
    ).rejects.toMatchObject({
      payload: { code: 'core.catalog.mcpAccount.capabilityUnavailable' },
    });
    expect(write).not.toHaveBeenCalled();
    const read = jest.fn().mockResolvedValue(CONNECTION);
    await expect(
      getAccountMcpConnectionOnRoute('conn-1', WINDOW_SENDER, read),
    ).resolves.toBe(CONNECTION);
    expect(read).toHaveBeenCalledTimes(1);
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
        // The user switches accounts while the daemon refuses the old one.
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
      // The write was sent: a changed account makes the outcome uncertain.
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
    const rejection = (answer: Promise<unknown>): Promise<unknown> =>
      answer.then(
        () => {
          throw new Error('expected a rejection');
        },
        (error: unknown) => error,
      );
    const declined = (): CanopyClientError =>
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.catalog.mcpAccount.accountMismatch',
        message: 'Another account.',
        retry: { kind: 'never' },
      });

    it('sends a main read to the daemon without a window sender', async () => {
      filesContext();
      const query = jest
        .fn<
          Promise<unknown>,
          [string, unknown, { readonly signal?: AbortSignal }?]
        >()
        .mockResolvedValue({ connections: [] });
      session({ query });
      const inProcess = jest.fn();
      await expect(
        mainRouteRead(LIST, listAccountMcpConnectionsSend(), inProcess),
      ).resolves.toEqual([]);
      expectDaemonCall(query, LIST, {
        _meta: { expectedCloudAccountId: 'account-1' },
      });
      expect(inProcess).not.toHaveBeenCalled();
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
        const error = await rejection(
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
        const error = await rejection(removeOnMain(inProcess));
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
      const uncertain = await rejection(removeOnMain(inProcess));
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

  describe("main's MCP account callers on the route (CAN-9911 S12-G)", () => {
    const LIST = 'core.catalog.mcpAccount.list';
    const REMOVE = 'core.catalog.mcpAccount.remove';
    // A connection's summary fields; main's readers ask for full rows.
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
    const inProcessList = (): jest.MockedFunction<
      typeof mcpConnections.listAccountMcpConnections
    > => jest.mocked(mcpConnections.listAccountMcpConnections);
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
      // Full rows from the daemon's list cache (CAN-9911 S2).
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
      // Main's cache did not change since: the daemon's cache answers.
      query.mockClear();
      await actualCatalog().loadAccountMcpRefConnections();
      expect(query.mock.calls[0]?.[1]).not.toHaveProperty('fresh');
      // A change main made drops the daemon's cache on the next read.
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

    it('refreshes before any further mutation when the removal outcome is unknown', async () => {
      // The removal took effect: nothing left to sign out.
      let run = cleanupSteps([{ id: 'other' }]);
      await expect(
        cleanUpAfterFailedCancelledRemoval('conn-1', unknownRemoval, run.steps),
      ).resolves.toBe('settled');
      expect(run.calls).toEqual(['list']);
      // Still listed after the refresh: only then sign it out.
      run = cleanupSteps([{ id: 'conn-1' }]);
      await expect(
        cleanUpAfterFailedCancelledRemoval('conn-1', unknownRemoval, run.steps),
      ).resolves.toBe('settled');
      expect(run.calls).toEqual(['list', 'disconnect']);
      // No refresh: no mutation, and the cleanup stays open for a retry.
      run = cleanupSteps(new Error('offline'));
      await expect(
        cleanUpAfterFailedCancelledRemoval('conn-1', unknownRemoval, run.steps),
      ).resolves.toBe('unresolved');
      expect(run.calls).toEqual(['list']);
      // A failure preload could not attribute proves nothing either.
      run = cleanupSteps([]);
      await expect(
        cleanUpAfterFailedCancelledRemoval('conn-1', undefined, run.steps),
      ).resolves.toBe('settled');
      expect(run.calls).toEqual(['list']);
      // A definite answer that admits unknown effects is still unknown.
      run = cleanupSteps([]);
      await expect(
        cleanUpAfterFailedCancelledRemoval(
          'conn-1',
          { status: 'failed_precondition', effects: 'unknown' },
          run.steps,
        ),
      ).resolves.toBe('settled');
      expect(run.calls).toEqual(['list']);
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

    it('refreshes after a lease-ending not_found or failed_precondition before settling', async () => {
      // The control plane answers an in-flight call whose lease expired with
      // a bare not_found, and one whose lease moved with failed_precondition,
      // whatever the removal did: the row may still be there.
      for (const status of ['not_found', 'failed_precondition']) {
        let run = cleanupSteps([{ id: 'conn-1' }]);
        await expect(
          cleanUpAfterFailedCancelledRemoval('conn-1', { status }, run.steps),
        ).resolves.toBe('settled');
        expect(run.calls).toEqual(['list', 'disconnect']);
        run = cleanupSteps([]);
        await expect(
          cleanUpAfterFailedCancelledRemoval('conn-1', { status }, run.steps),
        ).resolves.toBe('settled');
        expect(run.calls).toEqual(['list']);
        run = cleanupSteps(new Error('offline'));
        await expect(
          cleanUpAfterFailedCancelledRemoval('conn-1', { status }, run.steps),
        ).resolves.toBe('unresolved');
        expect(run.calls).toEqual(['list']);
      }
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
      // First cleanup (Cancel): the removal's outcome is unknown and the
      // refresh fails, so nothing settles.
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('unresolved');
      expect(calls).toEqual(['remove', 'list']);
      // Second cleanup (the sign-in poll's rollback): still no refresh, so
      // still no mutation, and above all no second removal.
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('unresolved');
      expect(calls).toEqual(['remove', 'list', 'list']);
      // Third cleanup: the refresh still lists the row, so it is signed out.
      listed = [{ id: 'conn-1' }];
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove', 'list', 'list', 'list', 'disconnect']);
      // A different row is a fresh removal, not a resumed one.
      calls.length = 0;
      await expect(
        removeCancelledConnection('conn-2', state, steps),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove', 'list']);
    });

    it('settles a cancelled removal that succeeds without a refresh', async () => {
      const calls: string[] = [];
      await expect(
        removeCancelledConnection(
          'conn-1',
          {},
          {
            remove: () => {
              calls.push('remove');
              return Promise.resolve();
            },
            failure: () => undefined,
            list: () => {
              calls.push('list');
              return Promise.resolve([]);
            },
            disconnect: () => {
              calls.push('disconnect');
              return Promise.resolve();
            },
          },
        ),
      ).resolves.toBe('settled');
      expect(calls).toEqual(['remove']);
    });

    it('keeps a removal unresolved when its fallback sign-out fails, and never sends it again', async () => {
      const calls: string[] = [];
      let signOutFails = true;
      const state: CancelledRemovalState = {};
      const steps = {
        remove: (): Promise<void> => {
          calls.push('remove');
          return Promise.reject(new Error('outcome unknown'));
        },
        failure: (): undefined => undefined,
        list: (): Promise<readonly { id: string }[]> => {
          calls.push('list');
          return Promise.resolve([{ id: 'conn-1' }]);
        },
        disconnect: (): Promise<void> => {
          calls.push('disconnect');
          return signOutFails
            ? Promise.reject(new Error('Could not disconnect.'))
            : Promise.resolve();
        },
      };
      // Cancel: the removal's outcome is unknown, the refresh still lists the
      // row, and signing it out fails, so nothing is settled.
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('unresolved');
      expect(calls).toEqual(['remove', 'list', 'disconnect']);
      expect(state.uncertainRemovalId).toBe('conn-1');
      // The next cleanup refreshes and signs out; it never removes again.
      signOutFails = false;
      await expect(
        removeCancelledConnection('conn-1', state, steps),
      ).resolves.toBe('settled');
      expect(calls).toEqual([
        'remove',
        'list',
        'disconnect',
        'list',
        'disconnect',
      ]);
      expect(state.uncertainRemovalId).toBeUndefined();
    });

    describe("through the account MCP hook's sign-in lifecycle", () => {
      let react: typeof ReactModule;
      let reactDom: typeof ReactDomClient;
      let hooks: typeof UseAccountMcpActions;
      let dom: JSDOM | undefined;
      const domGlobals: string[] = [];

      beforeAll(async () => {
        dom = new JSDOM('<!doctype html><html><body></body></html>', {
          url: 'http://localhost/',
        });
        for (const key of Object.getOwnPropertyNames(dom.window)) {
          if (key in globalThis) continue;
          Object.defineProperty(globalThis, key, {
            configurable: true,
            writable: true,
            value: Reflect.get(dom.window, key),
          });
          domGlobals.push(key);
        }
        Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
        react = await import('react');
        reactDom = await import('react-dom/client');
        hooks = await import('../../renderer/src/hooks/useAccountMcpActions');
      });
      afterAll(() => {
        Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
        for (const key of domGlobals.splice(0))
          Reflect.deleteProperty(globalThis, key);
        dom?.window.close();
        dom = undefined;
      });

      type Deferred<T> = {
        promise: Promise<T>;
        resolve: (value: T) => void;
        reject: (error: unknown) => void;
      };
      function deferred<T>(): Deferred<T> {
        let resolve: (value: T) => void = () => undefined;
        let reject: (error: unknown) => void = () => undefined;
        const promise = new Promise<T>((done, fail) => {
          resolve = done;
          reject = fail;
        });
        return { promise, resolve, reject };
      }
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
        poll: Deferred<unknown>;
        abandon: Deferred<void>;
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
      const lifecycle = (overrides: Partial<Lifecycle> = {}): Lifecycle => ({
        calls: [],
        poll: deferred<unknown>(),
        abandon: deferred<void>(),
        rows: [{ id: 'conn-1' }],
        removeFails: false,
        disconnectFailures: 0,
        ...overrides,
      });
      const KEY = 'pending-added-account';

      it('Cancel then the poll rollback after a failed sign-out refreshes and never resends the removal', async () => {
        const life = lifecycle({ removeFails: true, disconnectFailures: 1 });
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
          expect(life.calls).toEqual(['start']);
          // Cancel: removal outcome unknown, row still listed, sign-out fails.
          await react.act(async () => {
            await probe.actions().cancel(KEY);
          });
          expect(life.calls).toEqual(['start', 'remove', 'list', 'disconnect']);
          // The sign-in poll settles and its rollback cleans up again: it
          // refreshes and signs out, and the removal is never sent twice.
          life.poll.resolve(summary('PENDING'));
          await react.act(async () => {
            await connecting;
          });
          await settle();
          expect(life.calls).toEqual([
            'start',
            'remove',
            'list',
            'disconnect',
            'list',
            'disconnect',
          ]);
        } finally {
          probe.unmount();
        }
      });

      async function cancelDuringAbandon(
        life: Lifecycle,
        outcome: 'fails' | 'succeeds',
      ): Promise<void> {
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
          // The sign-in ends without connecting: the added account's row is
          // abandoned (kept only if it connected meanwhile).
          life.poll.resolve(summary('NEEDS_ATTENTION'));
          await settle();
          expect(life.calls).toEqual(['start', 'abandon']);
          // Cancel while the abandon is still in flight shares its cleanup.
          let cancelling: Promise<unknown> = Promise.resolve();
          react.act(() => {
            cancelling = probe.actions().cancel(KEY);
          });
          await settle();
          if (outcome === 'fails')
            life.abandon.reject(new Error('outcome unknown'));
          else life.abandon.resolve();
          await react.act(async () => {
            await cancelling;
            await connecting;
          });
          await settle();
        } finally {
          probe.unmount();
        }
      }

      it('Cancel during a pending abandon that fails still refreshes, then signs the listed row out', async () => {
        const life = lifecycle();
        await cancelDuringAbandon(life, 'fails');
        // The abandon may have taken effect: refresh first, never remove again.
        expect(life.calls).toEqual(['start', 'abandon', 'list', 'disconnect']);
      });

      it('Cancel during a pending abandon that fails settles on the refresh when the row is gone', async () => {
        const life = lifecycle({ rows: [] });
        await cancelDuringAbandon(life, 'fails');
        expect(life.calls).toEqual(['start', 'abandon', 'list']);
      });

      it('Cancel during a pending abandon that succeeds sends nothing more', async () => {
        const life = lifecycle();
        await cancelDuringAbandon(life, 'succeeds');
        expect(life.calls).toEqual(['start', 'abandon']);
      });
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

describe("the MCP server dialog's account binding banner on an account read outage (CAN-9913 7.11ap)", () => {
  const WINDOW_SENDER = 42;
  const CHANNEL = MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS;

  type Stub = (...args: unknown[]) => unknown;
  type DialogProps = Parameters<typeof McpServersTab.McpServerDialog>[0];

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let instrumentation: typeof DesktopInstrumentationClient;
  let tab: typeof McpServersTab;
  let ipcAppError: typeof IpcAppError;
  let dom: JSDOM | undefined;
  const domGlobals: string[] = [];

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (key in globalThis) continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    react = await import('react');
    reactDom = await import('react-dom/client');
    instrumentation = await import('@canopy/desktop-instrumentation/client');
    tab = await import('../../renderer/src/components/pages/McpServersTab');
    ipcAppError = await import('../../renderer/src/lib/ipc-app-error');
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    for (const key of domGlobals.splice(0))
      Reflect.deleteProperty(globalThis, key);
    dom?.window.close();
    dom = undefined;
  });

  const curated: NonNullable<DialogProps['initialCurated']> = {
    key: 'outage-probe',
    name: 'Outage probe',
    shortDescription: 'A catalog server.',
    url: 'https://example.com/mcp',
    transport: 'http',
    categories: [],
    popular: false,
    sortOrder: 0,
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
  const connection: NonNullable<DialogProps['accountConnection']> = {
    id: 'conn-1',
    serverKey: 'outage-probe',
    configId: 'default',
    displayName: 'Outage probe',
    status: 'CONNECTED',
    routeId: 'route-1',
    enabledTools: null,
    kind: 'CURATED',
  };

  let host: HTMLDivElement;
  let root: ReactDomClient.Root;
  let disposeResolver: () => void = () => undefined;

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

  /** Main's real rejection of the list read while the daemon is latched. */
  async function latchedListRejection(): Promise<string> {
    jest
      .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
      .mockReturnValue({ admissionIdentity: jest.fn() });
    jest
      .spyOn(corePlatform, 'hostPlatformOperatingSystem')
      .mockReturnValue('darwin');
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => true,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    jest
      .spyOn(
        jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
          '../mcp/account-catalog',
        ),
        'accountMcpConnectionsAvailable',
      )
      .mockReturnValue(true);
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    registerMcpServerHandlers(() => null);
    const thrown = await Promise.resolve(
      handler(CHANNEL)({ sender: { id: WINDOW_SENDER } }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    const rejection = toIpcRejection(CHANNEL, thrown);
    return formatIpcLegacyError(
      CHANNEL,
      `${rejection.name}: ${rejection.message}`,
    );
  }

  /** The window, its account listing rejected with `shown`. */
  function install(shown: string, typed: boolean): void {
    const decoded = decodeIpcAppError(shown);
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
          typed && message === shown ? decoded?.appError : undefined,
        resolveOperationFailure: (message: string): unknown =>
          typed && message === shown ? decoded?.operationFailure : undefined,
      },
    });
    Object.defineProperty(window, 'mcpServers', {
      configurable: true,
      value: stubApi({
        listAccountConnections: () => Promise.reject(new Error(shown)),
        loadIndex: () => Promise.resolve({ servers: [] }),
      }),
    });
  }

  async function bindingText(): Promise<string> {
    react.act(() => {
      root.render(
        react.createElement(tab.McpServerDialog, {
          serverId: null,
          accountConnection: connection,
          initialCurated: curated,
          onClose: (): void => undefined,
          onSaved: (): Promise<void> => Promise.resolve(),
        }),
      );
    });
    for (let i = 0; i < 15; i++)
      await react.act(async () => {
        await Promise.resolve();
      });
    return (
      document.querySelector('[data-testid="mcp-account-binding"]')
        ?.textContent ?? ''
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    disposeResolver = instrumentation.setClientAppErrorResolver(
      ipcAppError.resolveIpcAppError,
    );
    host = document.createElement('div');
    document.body.append(host);
    root = reactDom.createRoot(host);
  });
  afterEach(() => {
    react.act(() => root.unmount());
    host.remove();
    disposeResolver();
    jest.restoreAllMocks();
  });

  it("shows the service's outage copy, not a cloud login problem", async () => {
    const shown = await latchedListRejection();
    expect(decodeIpcAppError(shown)?.appError).toMatchObject({
      code: 'external.service_unavailable',
    });
    install(shown, true);
    const text = await bindingText();
    expect(text).toContain("The service didn't respond.");
    expect(text).not.toContain('cloud login');
  });

  it('keeps the account listing failure copy for a failure main did not classify', async () => {
    install(
      formatIpcLegacyError(CHANNEL, 'Error: cloud request failed'),
      false,
    );
    const text = await bindingText();
    expect(text).toContain('Could not load account connections.');
    expect(text).toContain('Check your cloud login');
  });
});

describe('a custom URL account connection whose discovery loses the daemon after its OAuth start (CAN-9913 7.11ap)', () => {
  const WINDOW_SENDER = 42;
  const CHANNEL = MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS;
  const CUSTOM_URL = 'https://custom.example.com/mcp';

  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let hooks: typeof UseAccountMcpActions;
  let dom: JSDOM | undefined;
  const domGlobals: string[] = [];

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    for (const key of Object.getOwnPropertyNames(dom.window)) {
      if (key in globalThis) continue;
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: Reflect.get(dom.window, key),
      });
      domGlobals.push(key);
    }
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    react = await import('react');
    reactDom = await import('react-dom/client');
    hooks = await import('../../renderer/src/hooks/useAccountMcpActions');
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    for (const key of domGlobals.splice(0))
      Reflect.deleteProperty(globalThis, key);
    dom?.window.close();
    dom = undefined;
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

  /**
   * The account's cloud rows, read through main's real registered list
   * handler and MCP account route on a daemon session the test drops.
   */
  type World = {
    rows: Row[];
    starts: number;
    /** Daemon list queries still to be dropped mid-request. */
    drops: number;
    latched: boolean;
    awaited: string[];
    /** Daemon list answers; each is followed by one cache renewal. */
    answers: number;
    noteFallback: jest.Mock;
    /** Main's own cloud list, run only to renew its cache after an answer. */
    cloudList: jest.Mock;
  };

  function world(platform: 'darwin' | 'linux' | 'win32'): World {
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
      .mockReturnValue(platform);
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
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'local-desktop',
        canonicalDataRoot: '/data/root',
      });
    jest
      .spyOn(
        jest.requireMock<{ accountMcpConnectionsAvailable: () => boolean }>(
          '../mcp/account-catalog',
        ),
        'accountMcpConnectionsAvailable',
      )
      .mockReturnValue(true);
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

  /** The window's list: main's real handler, its rejection as IPC shows it. */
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
      // A custom OAuth start: the cloud mints the row, the answer is a URL.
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

  /** The custom URL dialog's Save: binds the device row in `onStarted`. */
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

  it.each(['darwin', 'linux', 'win32'] as const)(
    'on %s, a retry finishes and binds the original connection with no second start',
    async (platform) => {
      const w = world(platform);
      const probe = mount(w);
      try {
        const bound: string[] = [];
        // The session drops under the first list after the start succeeds.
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
        // The drop was the daemon's outage, refused with nothing in process.
        expect(w.noteFallback).toHaveBeenCalledWith(
          'mcp_account_route',
          'connection_lost',
        );
        expect(w.cloudList).toHaveBeenCalledTimes(w.answers);
        expect(startedRefusals).toHaveLength(1);
        const [refused] = startedRefusals;
        expect(
          decodeIpcAppError(refused instanceof Error ? refused.message : '')
            ?.appError,
        ).toMatchObject({ code: 'external.service_unavailable' });

        // Recovered: Save again finishes the first attempt.
        const second = await save(probe, bound);
        expect(second.outcome).toBe('connected');
        expect(w.starts).toBe(1);
        expect(w.rows.map((candidate) => candidate.id)).toEqual(['custom-1']);
        expect(bound).toEqual(['custom-1']);
        expect(w.awaited).toEqual(['custom-1']);
        expect(startedRefusals).toHaveLength(1);
        expect(w.cloudList).toHaveBeenCalledTimes(w.answers);
      } finally {
        probe.unmount();
      }
    },
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'on %s, an outage before the OAuth start fails closed, starts nothing and runs nothing in process',
    async (platform) => {
      const w = world(platform);
      const probe = mount(w);
      try {
        const bound: string[] = [];
        w.latched = true;
        const first = await save(probe, bound);
        expect(first.outcome).toBe('failed');
        expect(w.starts).toBe(0);
        expect(w.rows).toEqual([]);
        expect(bound).toEqual([]);
        expect(w.answers).toBe(0);
        expect(w.cloudList).not.toHaveBeenCalled();
        // A dropped session before the start is the same refusal.
        w.latched = false;
        w.drops = 1;
        const dropped = await save(probe, bound);
        expect(dropped.outcome).toBe('failed');
        expect(w.starts).toBe(0);
        expect(w.noteFallback).toHaveBeenCalledWith(
          'mcp_account_route',
          'connection_lost',
        );
        expect(w.answers).toBe(0);
        expect(w.cloudList).not.toHaveBeenCalled();
        // Recovered: one start, its row bound.
        const recovered = await save(probe, bound);
        expect(recovered.outcome).toBe('connected');
        expect(w.starts).toBe(1);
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
    // Earlier describes clear the registry mock; register the real handlers again.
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
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    context = jest.spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext');
    // Stable desktop: the window reads the catalog copy, not raw text.
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
    listMcpServerStatusesMock().mockClear();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function listMcpServerStatusesMock(): jest.Mock {
    return jest.requireMock<{ listMcpServerStatuses: jest.Mock }>(
      '../mcp/connection-status',
    ).listMcpServerStatuses;
  }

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
        // As registerIpcHandler rejects it, and the window decodes Electron's
        // rejection text.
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
      // Refused before any setup, and nothing read or written in process.
      expect(context).not.toHaveBeenCalled();
      expect(listMcpServerStatusesMock()).not.toHaveBeenCalled();
      expect(await readStored()).toMatchObject({ url: STORED.url });
    },
  );

  it.each([
    ['a Remote Control bridge window', CONTROLLER],
    ['main (no sender)', {}],
  ] as const)(
    '%s keeps the in-process fallback for the server reads while latched',
    async (_caller, event) => {
      for (const [channel, args] of READS) {
        const thrown = await settle(() => handler(channel)(event, ...args));
        // Never the outage refusal. This harness mocks the harness-install
        // records the in-process index read joins, so only the status list
        // and the server load are checked for a clean answer.
        const rejection = toIpcRejection(channel, thrown ?? new Error('none'));
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            channel,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        expect([channel, decoded?.appError]).not.toMatchObject([
          channel,
          { code: 'external.service_unavailable' },
        ]);
        if (
          channel === MCP_SERVER_CHANNELS.LIST_STATUS ||
          channel === MCP_SERVER_CHANNELS.LOAD_SERVER
        ) {
          expect([channel, thrown]).toEqual([channel, undefined]);
        }
      }
      expect(listMcpServerStatusesMock()).toHaveBeenCalledTimes(1);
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
      // The index lists the same config, so the strict removal plan holds it.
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
      const tokens = jest.requireMock<{
        clearMcpOAuthToken: jest.Mock;
        clearMcpOAuthTokensForServer: jest.Mock;
        takeMcpOAuthToken: jest.Mock;
      }>('../mcp/oauth-token-store');
      tokens.clearMcpOAuthToken.mockClear();
      tokens.clearMcpOAuthTokensForServer.mockClear();
      tokens.takeMcpOAuthToken.mockClear();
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
      // Refused before the daemon confirmed anything: the stored sign-in and
      // the server file are untouched.
      expect(tokens.clearMcpOAuthToken).not.toHaveBeenCalled();
      expect(tokens.clearMcpOAuthTokensForServer).not.toHaveBeenCalled();
      expect(tokens.takeMcpOAuthToken).not.toHaveBeenCalled();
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
      const tokens = jest.requireMock<{ getMcpOAuthTokenRevision: jest.Mock }>(
        '../mcp/oauth-token-store',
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
        // Sent only to the daemon: latched, it refuses where another
        // probe from this caller would run in process.
        routing.mockReset();
        routing.mockResolvedValue(account);
        tokens.getMcpOAuthTokenRevision.mockClear();
        for (const channel of probes) {
          expectOutage(
            channel,
            await settle(() => handler(channel)(event, TOOLS_ID)),
          );
        }
        // An account route never reads the local token (D2).
        expect(tokens.getMcpOAuthTokenRevision).not.toHaveBeenCalled();

        // The route's own index read refuses (CAN-10371): that refusal, as
        // is, after one read; main's body never reads again.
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

        // The binding turned to account between the route's read and main's
        // in-process body: the body refuses as the outage, never probing.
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

  it.each([
    ['main lists every account row itself', true],
    ['a local-only daemon holds no account custody', false],
  ] as const)(
    "the status list never names main's account, so the daemon sends no Cloud read: %s (CAN-10372)",
    async (_case, hosted) => {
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
      const query = jest.fn(() => Promise.resolve({ statuses: [] }));
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: new AbortController().signal,
              manifest: { has: (): boolean => true },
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
      // Only what was sent is checked: this file mocks main's status module.
      await settle(() => handler(MCP_SERVER_CHANNELS.LIST_STATUS)(WINDOW));
      expect(query.mock.calls).toEqual([
        ['core.catalog.mcpServer.status.list', {}],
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
      // A leftover local OAuth token from before the account binding: the
      // probe still goes to the daemon, and its route never reads the token
      // (CAN-10372 D2). Only main's tools-cache fingerprint reads it, after
      // the daemon's reply.
      const tokenRevision = jest.requireMock<{
        getMcpOAuthTokenRevision: jest.Mock;
      }>('../mcp/oauth-token-store').getMcpOAuthTokenRevision;
      tokenRevision.mockClear();
      tokenRevision.mockResolvedValue('rev-123');
      try {
        routing.mockReset();
        routing.mockResolvedValue({ scope: 'account', authHandler: 'account' });
        const reply: unknown = await handler(
          MCP_SERVER_CHANNELS.TEST_CONNECTION,
        )(WINDOW, TOOLS_ID);
        expect(reply).toMatchObject({ success: true, tools });
        // The probed connection stays between the daemon and main.
        expect(reply).not.toHaveProperty('accountConnectionId');
        expect(reply).not.toHaveProperty('accountConnectionRevision');
      } finally {
        routing.mockReset();
        routing.mockResolvedValue(undefined);
        tokenRevision.mockResolvedValue(0);
      }
      expect(instruction.mock.calls).toEqual([
        [
          'core.catalog.mcpServer.connection.test',
          expect.objectContaining({ serverId: TOOLS_ID }),
        ],
      ]);
      expect(tokenRevision.mock.calls).toEqual([[TOOLS_ID, 'cfg-1']]);
      expect(tokenRevision.mock.invocationCallOrder[0]).toBeGreaterThan(
        instruction.mock.invocationCallOrder[0] ?? Infinity,
      );
      if (!written) {
        // Another connection's tools, or another read's, never take it.
        expect(write).not.toHaveBeenCalled();
        return;
      }
      // The config main resolved, as develop's in-process test wrote it.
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
      // The renderer gets the probe's result either way, never the flag.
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
        // Signed out, the Cloud lookup refuses before any daemon binding, as
        // production's credential check does.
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
        // Fixed login copy, keyed on the code: never the catalog's
        // expired-session copy (CAN-10372).
        expect(decoded?.appError).toHaveProperty('copy', {
          title: ACCOUNT_MCP_SIGN_IN_MESSAGE,
        });
        expect([channel, decoded?.legacy]).toEqual([
          channel,
          `Error: ${ACCOUNT_MCP_SIGN_IN_MESSAGE}`,
        ]);
      };
      // Stable desktop: the window reads the fixed copy, not raw text.
      jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      // An older daemon's refusal text never reaches the copy.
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
        // The registered handler resolves the account row's connection and
        // sends that id, bound to main's account.
        const tools = await settle(() =>
          handler(MCP_SERVER_CHANNELS.GET_TOOLS)(WINDOW, 'account:conn-7'),
        );
        if (outcome === 'unsent') {
          // The Cloud's missing-credential refusal carries no classification,
          // so stable IPC presents it generically; no daemon call is made.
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
          // `settle` drops a value, so ask again for the reply itself.
          await expect(
            handler(MCP_SERVER_CHANNELS.GET_TOOLS)(WINDOW, 'account:conn-7'),
          ).resolves.toEqual(discovered);
          return;
        }
        // An account server's probes: D1's refusal (the daemon's, or main's
        // own while signed out, when nothing is sent) presents as login.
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

/**
 * CAN-10242: the device MCP config toggle runs on core-daemon in one locked
 * turn, through the daemon's real handler and repository on this test's data
 * root, and the device index listing's URL backfill is the daemon's write.
 * The Orchestrator's read host lists that index too; where the daemon can't
 * answer it lists read-only, never with main's backfill write.
 */
describe('device MCP config toggle and index listing on the daemon (CAN-10242)', () => {
  /** A UUID, as device server ids are. */
  const SERVER_ID = 'd8607000-0000-4000-8000-000000000000';
  const CONFIG_IDS = ['c1', 'c2'];
  const created = '2026-12-07T00:00:00.000Z';
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  /**
   * How the fake daemon's index listing fails, or `served` to answer it
   * through the daemon's real handler on this test's data root.
   */
  let daemonIndexList:
    | 'invalidResult'
    | 'connectionLost'
    | 'declined'
    | 'served' = 'invalidResult';
  let daemonReachable = true;
  /** Closes main's daemon session, as a disconnect does. */
  let sessionClosure = new AbortController();
  /** The daemon's real toggle and index-list handlers on this test's data root. */
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = {
    requestId: 'mcp-toggle-golden',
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
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  const serverPath = (): string => getMcpServerFilePath(SERVER_ID);

  async function seedServer(): Promise<void> {
    await mkdir(dirname(serverPath()), { recursive: true });
    await writeFile(
      serverPath(),
      JSON.stringify({
        version: 1,
        server: {
          definition: {
            id: SERVER_ID,
            name: 'Toggle fixture',
            description: '',
            type: 'http',
            url: 'https://example.test/mcp',
            createdAt: created,
            updatedAt: created,
          },
          configs: CONFIG_IDS.map((id) => ({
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
            id: SERVER_ID,
            name: 'Toggle fixture',
            description: '',
            type: 'http',
            updatedAt: created,
            configs: CONFIG_IDS.map((id) => ({ id, name: id, enabled: true })),
          },
        ],
      }),
    );
  }

  async function serverExists(): Promise<boolean> {
    return readFile(serverPath(), 'utf8').then(
      () => true,
      () => false,
    );
  }

  /** The daemon's index listing (failing) and toggle, on this test's data root. */
  const daemon = {
    query: jest.fn(
      (op: string, params: Record<string, unknown>): Promise<unknown> => {
        sent.push({ op, params });
        if (op !== 'core.catalog.mcpServer.index.list')
          return Promise.reject(new Error(`unexpected ${op}`));
        // The reply's shape follows the requested revision, as the daemon's
        // dispatcher validates it.
        if (daemonIndexList === 'served')
          return (async (): Promise<unknown> =>
            CatalogMcpServerIndexListResultSchema.parse(
              await handlers().queries[op](
                CatalogMcpServerIndexListParamsSchema.parse(params),
                handlerContext,
              ),
            ))();
        // A listing the dispatcher refused to send (a reply stricter than the
        // stored index), code-free as it answers, one whose reply is lost, or
        // one the daemon declines.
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
        // A closed client refuses before anything reaches the wire.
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
      // As core-daemon composes it (apps/core-daemon/src/mcp-servers.ts).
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
    });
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
      .mockImplementation(() =>
        daemonReachable
          ? Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: dataRoot,
            })
          : Promise.reject(new Error('daemon socket dir missing')),
      );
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
    // As the daemon advertises: the seam asks for index.list revision 2.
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
    // The seeded row lacks the URL fields, so a backfill would write them.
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
    // The backfill is on disk, not only in the reply.
    const reread: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const rows =
      isRecord(reread) && Array.isArray(reread.servers) ? reread.servers : [];
    expect(
      rows.find((row: unknown) => isRecord(row) && row.id === SERVER_ID),
    ).toMatchObject({ urlHost: 'example.test', urlScheme: 'https' });
  });

  /** The seeded server's stored definition and configs, and its index row. */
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

    // A stale row for a config already in that state: only the row is
    // republished, and the definition keeps its timestamps.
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

    // With its row gone, a no-op toggle puts the row back, as main's did.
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

    // Any stored config id toggles, as main's did: a save accepts ids that
    // removal and the probes refuse.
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

    // A scope revoked after the first check is checked again right before
    // the send, so nothing is sent.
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

    // A failed check after the reply cannot undo the toggle.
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

    // A damaged index names the index, as main's own read did.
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
    const closeInQueue = (): jest.Mock<Promise<void>, []> =>
      jest
        .fn<Promise<void>, []>()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => {
          sessionClosure.abort();
          return Promise.resolve();
        })
        .mockResolvedValue(undefined);

    // Any caller (this computer's window, Remote Control or main): the
    // service's outage (nothing changed), never written in process or
    // reported unconfirmed.
    const queued = closeInQueue();
    const refused: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      false,
      queued,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ payload: daemonOutageError().payload });
    expect(readErrorClassification(refused)?.code).toBe(
      'external.service_unavailable',
    );
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual({
      c1: true,
      c2: true,
    });

    // W5 recovery closes the session while a Remote Control toggle waits:
    // recovery owns the data root, so nothing runs in process either.
    const ordinaryHealth = electronDaemonHealth.getElectronDaemonHealth();
    const recoveringHealth = electronDaemonHealth.createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    const healthSpy = jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue(recoveringHealth);
    sessionClosure = new AbortController();
    const recoveryQueued = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        recoveringHealth.beginRecovery();
        sessionClosure.abort();
        return Promise.resolve();
      })
      .mockResolvedValue(undefined);
    const held: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      true,
      recoveryQueued,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(recoveringHealth.getHold()).toBe('recovery');
    expect(held).toMatchObject({ payload: daemonOutageError().payload });
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual({
      c1: true,
      c2: true,
    });
    // Recovery that begins while the toggle reaches for the daemon, likewise.
    const acquiringHealth = electronDaemonHealth.createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    healthSpy.mockReturnValue(acquiringHealth);
    jest
      .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
      .mockImplementationOnce(() => {
        acquiringHealth.beginRecovery();
        return Promise.reject(new Error('daemon socket dir missing'));
      });
    const heldAtAcquire: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      true,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(acquiringHealth.getHold()).toBe('recovery');
    expect(heldAtAcquire).toMatchObject({
      payload: daemonOutageError().payload,
    });
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual({
      c1: true,
      c2: true,
    });
    // A read keeps its in-process fallback under recovery, as before.
    const readingHealth = electronDaemonHealth.createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    healthSpy.mockReturnValue(readingHealth);
    sessionClosure = new AbortController();
    const readInProcess = jest.fn(() =>
      Promise.resolve({
        index: { version: 1 as const, servers: [] },
        backfilled: false,
      }),
    );
    await expect(
      loadMcpServerIndexInDaemon(readInProcess, {
        serializeDaemonCall: (fn) => {
          readingHealth.beginRecovery();
          sessionClosure.abort();
          return fn();
        },
      }),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(readInProcess).toHaveBeenCalledTimes(1);
    healthSpy.mockReturnValue(ordinaryHealth);

    // Lost after the send: the write may have run, so it is never replayed,
    // and every caller is told to refresh first (CAN-10242 W2b).
    const dropAfterSend = (
      op: string,
      params: Record<string, unknown>,
    ): Promise<never> => {
      sent.push({ op, params });
      sessionClosure.abort();
      return Promise.reject(new Error('socket closed'));
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      sessionClosure = new AbortController();
      daemon.instruction.mockImplementationOnce(dropAfterSend);
      const unconfirmed: unknown = await setInstalledMcpConfigEnabled(
        SERVER_ID,
        'c1',
        false,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(unconfirmed).toMatchObject({
        payload: daemonUnconfirmedWriteError().payload,
      });
    }
    expect(toggles()).toHaveLength(2);
    expect((await storedToggleState()).enabled).toEqual({
      c1: true,
      c2: true,
    });
  });
  it('matches every lease-fenced refusal the control plane sends', async () => {
    // The fence's refusals are code-free, so the route matches their exact text.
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
    const outcome = (attempt: Promise<unknown>): Promise<unknown> =>
      attempt.then(
        () => 'resolved',
        (error: unknown) => error,
      );
    const outagePayload = { payload: daemonOutageError().payload };
    const connections = electronDaemonAccess.getElectronDaemonConnections();
    const filesContext = jest.mocked(
      electronDaemonAccess.getElectronDaemonFilesContext,
    );
    const dataRoot = paths.getDataDir();
    const window = { windowCall: true };
    const unchanged = { c1: true, c2: true };

    /** A fresh health, as the route and the session pool read it. */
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
    /** A fresh health whose W5 recovery `begin` starts. */
    const recovery = (): (() => void) => {
      const health = freshHealth();
      return () => health.beginRecovery();
    };
    /**
     * The real session pool and its proxy, held as production holds it, over
     * a socket to this test's daemon. `duringAttach` runs inside the attach.
     */
    const realPool = (
      health: ReturnType<
        typeof electronDaemonHealth.createElectronDaemonHealth
      >,
      duringAttach?: (dispose: () => void) => void,
    ): { readonly dispose: () => Promise<void> } => {
      const pool =
        electronDaemonConnection.createElectronDaemonConnectionService({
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
            let closed = (): void => undefined;
            const transportClosed = new Promise<void>((resolve) => {
              closed = resolve;
            });
            const hangUp = (): void => {
              if (!closing.signal.aborted) closing.abort();
              if (!transport.signal.aborted) transport.abort();
              closed();
            };
            const client = {
              identity: { authorityId: 'local-desktop', profile: 'core' },
              signal: closing.signal,
              manifest: { has: (): boolean => true },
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
                if (op === 'core.client.lease.release')
                  return Promise.resolve({});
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

    // Outside recovery, the pool closing while the toggle attaches refuses it
    // unforwarded, and the service may refuse the attach (a busy budget or
    // backoff): each stays the caller's own refusal for every caller, as
    // before, and nothing runs in process.
    const attachPool = realPool(freshHealth(), (dispose) => dispose());
    const closedAtAttach = await outcome(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false),
    );
    await attachPool.dispose();
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue(connections);
    jest
      .spyOn(connections, 'get')
      .mockRejectedValueOnce(electronDaemonConnection.electronDaemonRefusal());
    const refusedAtAttach = await outcome(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false),
    );
    expect([
      electronDaemonConnection.isElectronDaemonPreForwardRefusal(
        closedAtAttach,
      ),
      closedAtAttach,
      electronDaemonConnection.isElectronDaemonRefusal(refusedAtAttach),
    ]).toEqual([
      true,
      expect.objectContaining({
        payload: {
          kind: 'cancelled',
          message: 'Desktop connection owner is closed.',
          retry: { kind: 'never' },
        },
      }),
      true,
    ]);
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual(unchanged);

    type Row = readonly [
      string,
      /**
       * Arranges the row; returns its scope check, if any, and the real pool
       * to close after it, if any.
       */
      () => {
        readonly check?: () => void;
        readonly pool?: { readonly dispose: () => Promise<void> };
      },
    ];
    const recoveryRows: readonly Row[] = [
      // Recovery begins in the toggle's last check, after the attach: the real
      // session proxy refuses the send unforwarded with the session open.
      [
        'refused unforwarded by the session proxy',
        () => {
          const health = freshHealth();
          const pool = realPool(health);
          let checks = 0;
          return {
            pool,
            check: () => {
              checks += 1;
              if (checks === 2) health.beginRecovery();
            },
          };
        },
      ],
      // Recovery begins while the toggle attaches, and the pool closes the
      // attach: refused unforwarded at acquire.
      [
        'closed unforwarded at acquire',
        () => {
          const health = freshHealth();
          const pool = realPool(health, (dispose) => {
            dispose();
            health.beginRecovery();
          });
          return { pool };
        },
      ],
      // Recovery begins while the toggle reaches for the daemon, which
      // refuses the attach.
      [
        'refused at acquire',
        () => {
          const begin = recovery();
          filesContext.mockImplementationOnce(() => {
            begin();
            return Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: dataRoot,
            });
          });
          jest
            .spyOn(connections, 'get')
            .mockRejectedValueOnce(
              electronDaemonConnection.electronDaemonRefusal(),
            );
          return {};
        },
      ],
      // Likewise with the data root spelled differently.
      [
        'another data root spelling',
        () => {
          const begin = recovery();
          filesContext.mockImplementationOnce(() => {
            begin();
            return Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: `${dataRoot}-elsewhere`,
            });
          });
          return {};
        },
      ],
      // A daemon that declines the toggle as recovery begins.
      [
        'declined',
        () => {
          const begin = recovery();
          daemon.instruction.mockImplementationOnce(() => {
            begin();
            return Promise.reject(
              new CanopyClientError({
                kind: 'capability_unavailable',
                message: 'Not served here.',
                retry: { kind: 'never' },
              }),
            );
          });
          return {};
        },
      ],
      // A toggle that starts once recovery has latched the service.
      [
        'latched',
        () => {
          recovery()();
          return {};
        },
      ],
    ];
    for (const [row, arrange] of recoveryRows) {
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue(connections);
      const { check, pool } = arrange();
      const result = await outcome(
        setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, () => {
          check?.();
          return Promise.resolve();
        }),
      );
      await pool?.dispose();
      expect([row, result]).toEqual([
        row,
        expect.objectContaining(outagePayload),
      ]);
      expect([row, toggles()]).toEqual([row, []]);
      expect([row, (await storedToggleState()).enabled]).toEqual([
        row,
        unchanged,
      ]);
    }

    // Outside recovery, another data root spelling no longer runs in process
    // (CAN-10242 W2b): a toggle and a Remote Control window's save each
    // refuse as the outage and write neither file.
    const before = await Promise.all([
      readFile(serverPath(), 'utf8'),
      readFile(getMcpServersIndexFilePath(), 'utf8'),
    ]);
    const stored: unknown = JSON.parse(before[0]);
    const server = record(stored, 'server');
    freshHealth();
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue(connections);
    filesContext.mockResolvedValue({
      authorityId: 'local-desktop',
      canonicalDataRoot: `${dataRoot}-elsewhere`,
    });
    expect(
      await outcome(setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false)),
    ).toEqual(expect.objectContaining(outagePayload));
    expect(
      await outcome(
        Promise.resolve(
          handler(MCP_SERVER_CHANNELS.SAVE_SERVER)(
            { sender: { id: CONTROLLER_SENDER } },
            {
              ...server,
              definition: {
                ...record(server, 'definition'),
                name: 'Saved from another data root',
              },
            },
          ),
        ),
      ),
    ).toEqual(expect.objectContaining(outagePayload));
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

    // A read keeps its answers under recovery, from this computer's window
    // too: refused unforwarded by the session proxy, the refusal; once
    // latched, in process outside a window.
    const readInProcess = jest.fn(() =>
      Promise.resolve({
        index: { version: 1 as const, servers: [] },
        backfilled: false,
      }),
    );
    for (const options of [undefined, window]) {
      const readHealth = freshHealth();
      const readPool = realPool(readHealth);
      const read = await outcome(
        loadMcpServerIndexInDaemon(readInProcess, {
          ...options,
          serializeDaemonCall: (fn) => {
            readHealth.beginRecovery();
            return fn();
          },
        }),
      );
      await readPool.dispose();
      expect([options, read]).toEqual([
        options,
        new Error('Desktop daemon is not accepting this call now.'),
      ]);
    }
    expect(readInProcess).not.toHaveBeenCalled();
    expect(ops()).not.toContain('core.catalog.mcpServer.index.list');
    await expect(
      loadMcpServerIndexInDaemon(readInProcess),
    ).resolves.toMatchObject({ servedByDaemon: false });
    expect(readInProcess).toHaveBeenCalledTimes(1);
  });
  it("Installed Items: a toggle from this computer's window, or a paired controller's across the tunnel, whose session closes before the send is refused as the service's outage in the item's status and writes nothing (CAN-10242 W2b)", async () => {
    // Both windows need a plugin mutation ticket. Its peer has a separate
    // session from the MCP client that closes just before the toggle.
    const { pluginMutationPeer } =
      await import('../plugins/__tests__/plugin-mutation-peer');
    const mutation = jest
      .spyOn(
        await import('../lib/daemon-plugin-mutation-route'),
        'runDaemonPluginMutation',
      )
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
    // The session closes in the toggle's last check, just before the send.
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
    // Installed Items lists the device index through the daemon (CAN-10371),
    // and the pool opens a fresh session once the last one closed.
    daemonIndexList = 'served';
    acquire.mockImplementation(() => {
      if (sessionClosure.signal.aborted) sessionClosure = new AbortController();
      const closure = sessionClosure.signal;
      return Promise.resolve({
        client: {
          get signal(): AbortSignal {
            return closure;
          },
          // As the daemon advertises: the seam asks for index.list revision 2.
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
        mutation.mockClear();
        sent.length = 0;
        const request = { target, status: 'disabled' };
        // A paired controller's toggle crosses the tunnel to its bridge window.
        const result: unknown =
          sender === CONTROLLER_SENDER
            ? await viaTunnel(INSTALLED_ITEM_CHANNELS.SET_STATUS, [request])
            : await handler(INSTALLED_ITEM_CHANNELS.SET_STATUS)(
                { sender: { id: sender } },
                request,
              );
        expect(mutation).toHaveBeenCalledTimes(1);
        const errors = isRecord(result) ? result.errors : undefined;
        expect([sender, errors]).toEqual([
          sender,
          [
            {
              target,
              code: 'transition_failed',
              message: daemonOutageError().message,
              retryable: true,
            },
          ],
        ]);
        expect([sender, toggles()]).toEqual([sender, []]);
        expect([sender, (await storedToggleState()).enabled]).toEqual([
          sender,
          { c1: true, c2: true },
        ]);
      }
    } finally {
      stop();
    }
    // 30 s: the first call loads the Installed Items graph cold.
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
  deleteMcpServerOutcome,
  readServer,
  reconcileInstalledDeviceMcpServerAbsent,
  rewriteMcpServerRefsOutcome,
  uninstallInstalledDeviceMcpServer,
} from '../ipc/mcp-servers';
import { rewriteMcpServerRefs } from '../mcp/server-ref-rewrite';
import { projectMcpServerData } from '../mcp/server-secret-view';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { McpRefRewriteOutcome as RefRewriteOutcome } from '../mcp/server-ref-rewrite-outcome';
import { rewriteMcpRefsInDaemon } from '../lib/daemon-mcp-server-route';
import { mcpConfigDisk } from '../mcp/config-repository';
import {
  clearMcpOAuthToken,
  clearMcpOAuthTokensForServer,
  takeMcpOAuthToken,
} from '../mcp/oauth-token-store';
import type * as OAuthTokenStore from '../mcp/oauth-token-store';
import type * as AccountRouting from '../mcp/account-routing';
import type { McpServerDeleteOutcome } from '../mcp/server-ref-rewrite-outcome';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import * as pluginMutationRoute from '../lib/daemon-plugin-mutation-route';
import { pluginMutationPeer } from '../plugins/__tests__/plugin-mutation-peer';

/**
 * CAN-10242: the window's device MCP delete, and Installed Items' uninstall
 * and legacy reconcile deletes, run on core-daemon. An uninstall plans
 * (`delete.plan`), records its recovery receipt, takes the planned
 * definition's sign-ins (its index row's once that definition is gone), then
 * deletes only that definition or its leftover row (delete revision
 * 2's precondition), fenced to the core's workspace context when its caller
 * checks a scope. A delete that changed nothing stores the sign-ins again.
 *
 * CAN-8607, absorbed by CAN-10242: the window's device MCP server delete
 * reports a typed outcome around the same steps, run once. Core-daemon
 * deletes the definition and its index row; main then clears the server's
 * sign-ins, which only main holds. An installed plugin's sign-in server id is
 * 32 hex digits, so for such an id main clears exactly the config ids of the
 * device definition it read before the send, and for any other id every
 * sign-in the token store records for the server. Deleted means every step
 * completed. Because the daemon removes first, `signInNotCleared` means
 * "removed; sign-in not cleared". Where the daemon can't serve the delete it
 * refuses, nothing taken, cleared or removed (W2b). The legacy IPC handler
 * still resolves nothing and rejects unmarked.
 */
describe("device MCP server deletes and uninstalls on the daemon, and the window delete's typed outcome (CAN-8607, CAN-10242)", () => {
  /** A UUID, as product device server ids are. */
  const DELETE_ID = 'd8607000-0000-4000-8000-000000000000';
  const CONFIG_IDS = ['c1', 'c2'];
  const created = '2026-12-07T00:00:00.000Z';
  /** The server-wide sign-in clear. */
  const clear = jest.mocked(clearMcpOAuthTokensForServer);
  /** The per-config sign-in clear. */
  const clearConfig = jest.mocked(clearMcpOAuthToken);
  /** A removal's per-config take before its delete, which keeps what it took. */
  const take = jest.mocked(takeMcpOAuthToken);
  const restorable = {
    restore: (): Promise<void> => Promise.resolve(),
    discard: (): void => undefined,
  };
  /**
   * Mocked takes that note, per config id, the ops sent before the take and
   * whether it was stored again or discarded.
   */
  const trackTakes = (): {
    readonly takenAfter: string[][];
    readonly restored: string[];
    readonly discarded: string[];
  } => {
    const takenAfter: string[][] = [];
    const restored: string[] = [];
    const discarded: string[] = [];
    take.mockImplementation((_serverId, configId) => {
      takenAfter.push(ops());
      return Promise.resolve({
        restore: (): Promise<void> => {
          restored.push(configId);
          return Promise.resolve();
        },
        discard: (): void => {
          discarded.push(configId);
        },
      });
    });
    return { takenAfter, restored, discarded };
  };
  /** A server whose sign-ins share no id with the one an uninstall removes. */
  const OTHER_SIGN_IN_ID = 'd8607000-0000-4000-8000-0000000000ff';
  /**
   * The real token store, seeded with a sign-in for each of `id`'s configs
   * and one for another server, with real takes.
   */
  async function realSignIns(
    id = DELETE_ID,
    configIds: readonly string[] = CONFIG_IDS,
  ): Promise<{
    readonly seeded: Record<string, unknown>;
    readonly stored: () => Promise<unknown>;
    readonly dispose: () => Promise<void>;
  }> {
    const tokenStorePath = paths.getMcpOAuthTokenStorePath();
    const actual = jest.requireActual<typeof OAuthTokenStore>(
      '../mcp/oauth-token-store',
    );
    take.mockImplementation(actual.takeMcpOAuthToken);
    clear.mockImplementation(actual.clearMcpOAuthTokensForServer);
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
  /** `seeded` without `id`'s sign-ins. */
  const signedOut = (
    seeded: Record<string, unknown>,
    id = DELETE_ID,
  ): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(seeded).filter(([key]) => !key.startsWith(`${id}:`)),
    );
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  /**
   * What the fake daemon does next with a delete: run it, refuse it, fail a
   * step, or run it and lose the reply (the lease fence's code-free answer,
   * the connection, or the dispatcher's deadline).
   */
  let daemonDelete:
    | 'run'
    | 'refuse'
    | 'indexWriteFailed'
    | 'unlinkFailed'
    | 'leaseExpired'
    | 'connectionLost'
    | 'deadlineExceeded' = 'run';
  let daemonReachable = true;
  /** The delete revision the fake daemon advertises: 1 is an older daemon. */
  let deleteRevision = 2;
  /** Closes main's daemon session, as a disconnect does. */
  let sessionClosure = new AbortController();
  /**
   * Closes the next MCP write session main acquires (reads, such as Installed
   * Items' index listing, keep theirs), so its first send is refused unsent.
   */
  let closeNextMcpSession = false;
  const writesCatalog = (caller: unknown): boolean =>
    typeof caller === 'object' &&
    caller !== null &&
    'grants' in caller &&
    Array.isArray(caller.grants) &&
    caller.grants.includes(CATALOG_GRANTS.write);
  /** A closed client refuses before anything reaches the wire. */
  const refuseIfClosed = (): void => {
    if (sessionClosure.signal.aborted)
      throw new CanopyClientError({
        kind: 'cancelled',
        message: 'The client was closed.',
        retry: { kind: 'never' },
      });
  };
  /**
   * What the fake daemon's plan answers: the plan, the plan with its reply
   * lost (the connection, or the session closing after it), or a decline.
   */
  let daemonPlan: 'run' | 'connectionLost' | 'sessionClosed' | 'declined' =
    'run';
  /** What the fake core's workspace context read answers. */
  let daemonContext: 'run' | 'connectionLost' = 'run';
  /** The fake core's workspace context, as a revision 2 read answers it. */
  const CORE_CONTEXT = {
    context: { kind: 'personal' },
    revision: 4,
    organizations: [],
    accountEpoch: 7,
    instanceId: 'core-context-1',
  } as const;
  /** The revision the fake core's context holds (main's, once synced). */
  let coreContextRevision: number = CORE_CONTEXT.revision;
  /** Runs once, right after the next index listing reads, as a save would. */
  let afterIndexListing: (() => Promise<void>) | null = null;
  /** Whether the fake core's workspace context still holds a sent fence. */
  let scopeHoldsAtCommit: (
    fence: CatalogMcpServerDeleteScopeFence,
  ) => boolean = (): boolean => true;
  /**
   * An uninstall or reconcile sends a precondition, and a fence when its
   * caller checks a scope; the window's delete never sends either.
   */
  let removalFlow = false;
  /** The daemon's repository on this test's data root, for index listings. */
  let daemonRepository: McpServerDiskRepository | null = null;
  /** The daemon's real plan and delete handlers on this test's data root. */
  let daemonHandlers: ReturnType<typeof createCoreMcpServerHandlers> | null =
    null;
  const handlerContext = {
    requestId: 'mcp-delete-golden',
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
  const handlers = (): ReturnType<typeof createCoreMcpServerHandlers> => {
    if (daemonHandlers === null) throw new Error('no daemon handlers');
    return daemonHandlers;
  };

  const serverPath = (id = DELETE_ID): string => getMcpServerFilePath(id);

  async function seedServer(
    id = DELETE_ID,
    configIds: readonly string[] = CONFIG_IDS,
  ): Promise<void> {
    await mkdir(dirname(serverPath(id)), { recursive: true });
    await writeFile(
      serverPath(id),
      JSON.stringify({
        version: 1,
        server: {
          definition: {
            id,
            name: 'Delete fixture',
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
            name: 'Delete fixture',
            description: '',
            type: 'http',
            updatedAt: created,
            configs: configIds.map((id) => ({ id, name: id, enabled: true })),
          },
        ],
      }),
    );
  }

  /** The definition's `lstat` identity, as a delete precondition names it. */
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

  /**
   * The daemon's delete (both revisions) and plan, on this test's data root,
   * and the core's workspace context read.
   */
  const daemon = {
    query: jest.fn(
      async (
        op: string,
        params: Record<string, unknown>,
        /** Sent on a read session acquired after the shared one closed. */
        reconnected = false,
      ) => {
        if (!reconnected) refuseIfClosed();
        // A retire's guard reads the view its caller fingerprinted, a lock-free
        // read (CAN-10797); like the index listing, it is not a removal step.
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
        // Installed Items lists the device index through the daemon
        // (CAN-10371); its reads are not the removal's steps.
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
          // The unlink landed; the index write did not.
          await unlinkFile(serverPath());
          throw new CanopyClientError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.indexWriteFailed',
            message: 'Index write failed.',
            retry: { kind: 'never' },
          });
        }
        // Revision 1 doesn't declare `unlinkFailed`; it reads as its index
        // failure, as the daemon answers it.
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
        // The dispatcher's deadline abort while the handler ran.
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
  /** The core daemon's Installed Items uninstall, in process (CAN-9911 L5). */
  let installedItems: InstalledItemDaemonLoop | undefined;
  /** Whether that session is reachable, apart from the MCP session's. */
  let installedItemsReachable: boolean | undefined;
  const ops = (): string[] => sent.map(({ op }) => op);
  /**
   * An Installed Items result's errors past its state re-reads, which a
   * listing the daemon can't answer refuses (CAN-10371). Only that exact
   * refusal is dropped; a reachable daemon's result is read whole.
   */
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

  /**
   * A window delete the daemon doesn't offer (an older daemon without delete
   * revision 2): refused, classified as the service being unavailable, with
   * nothing sent, cleared or removed (CAN-10242 W2b).
   */
  const expectDeleteNotOffered = (outcome: McpServerDeleteOutcome): void => {
    if (outcome.ok || !('legacyError' in outcome))
      throw new Error('expected a refused delete');
    expect(outcome.error.code).toBeUndefined();
    expect(outcome.legacyError).toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    expect(readErrorClassification(outcome.legacyError)?.code).toBe(
      'external.background_service_unavailable',
    );
  };

  /** `signInNotCleared`: the server is removed, a sign-in may remain. */
  const signInNotCleared = {
    ok: false,
    error: {
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.signInNotCleared',
      details: {
        phase: 'tokenClear',
        phases: ['tokenClear'],
        effects: 'unknown',
      },
      retry: { kind: 'never' },
    },
  };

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
    clear.mockReset();
    clear.mockResolvedValue({ cleared: CONFIG_IDS.length });
    clearConfig.mockReset();
    clearConfig.mockResolvedValue(true);
    take.mockReset();
    take.mockResolvedValue(restorable);
    daemon.query.mockClear();
    daemon.instruction.mockClear();
    mockForgottenHarnessInstalls.length = 0;
    // CAN-9911 L5: Installed Items uninstalls run on the core daemon, here in
    // process, on main's own uninstall session, which the MCP session's
    // closures leave alone; its host requests run main's real handlers.
    installedItems?.close();
    installedItemsReachable = undefined;
    installedItems = installedItemDaemonLoop({
      dataRoot: () => paths.getDataDir(),
      reachable: () => installedItemsReachable ?? daemonReachable,
    });
    // Installed Items holds the plugin mutation ticket (CAN-9911) around each
    // uninstall, on its own session, which the MCP session's closures leave
    // alone. A daemon down before the first send refuses at that ticket, as
    // the real route does.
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
    // The core's own check of a fence's project owner, as its gate runs it.
    const checkProjectOwner = createMcpDeleteProjectOwnerCheck(dataRoot);
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      loadIndex: jest.fn(),
      loadServer: (serverId) => repository.loadServerView(serverId),
      saveServer: jest.fn(),
      deleteServer: (serverId, signal, precondition, scopeFence) => {
        // The window's delete sends neither.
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
        );
      },
      planDelete: (serverId, signal) => repository.planDelete(serverId, signal),
      setConfigEnabled: jest.fn(),
      checkHealth: jest.fn(),
      testConnection: jest.fn(),
      getTools: jest.fn(),
      listDetected: jest.fn(),
    });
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
      .mockImplementation(() =>
        daemonReachable
          ? Promise.resolve({
              authorityId: 'local-desktop',
              canonicalDataRoot: dataRoot,
            })
          : Promise.reject(new Error('daemon socket dir missing')),
      );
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
          // Sessions are per grant set: a read acquired after the write
          // session closed gets a session of its own (CAN-10797).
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
            // As the daemon advertises, with this test's delete revision.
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
    // As the window does: the server in the daemon's `get` reply it saw.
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
    // A plan that finds no live leaf answers changed before any move
    // (CAN-10575 retires through delete.plan under the server lease). Keyed
    // by op: the guard's `get` reads the view first (CAN-10797).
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
    // The plan precedes the move; no delete follows the uncertain write.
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
    expect(take).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
  });

  it("a full delete runs on the daemon's revision 2, with no precondition, and then clears the server's sign-ins once, server-wide", async () => {
    await seedServer();
    await expect(deleteMcpServerOutcome(DELETE_ID)).resolves.toEqual({
      ok: true,
      value: { deleted: true },
    });
    expect(deletes().map(({ params }) => params)).toEqual([
      { serverId: DELETE_ID, revision: 2 },
    ]);
    expect(clear.mock.calls.map(([server]) => server)).toEqual([DELETE_ID]);
    expect(clearConfig).not.toHaveBeenCalled();
    expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
    expect(await serverExists()).toBe(false);
  });

  it('a clear that rejects after the daemon removed the server is signInNotCleared: removed, sign-in not cleared', async () => {
    await seedServer();
    clear.mockRejectedValueOnce(new Error('Invalid MCP OAuth token identity'));
    const outcome = await deleteMcpServerOutcome(DELETE_ID);
    expect(outcome).toMatchObject(signInNotCleared);
    // The removal itself already committed, and is still published.
    expect(clear).toHaveBeenCalledTimes(1);
    expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
    expect(await serverExists()).toBe(false);
  });

  it('a delete the daemon refuses changes nothing, clears nothing and says so; an older daemon without delete revision 2 is not offered, nothing sent (CAN-10242 W2b)', async () => {
    await seedServer();
    daemonDelete = 'refuse';
    await expect(deleteMcpServerOutcome(DELETE_ID)).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.catalog.mcpServer.removalRefused',
        details: { phase: 'removalPreflight', effects: 'none' },
      },
    });
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // An older daemon's delete (revision 1 only) skips the strict checks
    // and can't say an unlink failed, so it is not offered: nothing is sent
    // and nothing runs in process.
    daemonDelete = 'run';
    deleteRevision = 1;
    sent.length = 0;
    expectDeleteNotOffered(await deleteMcpServerOutcome(DELETE_ID));
    expect(sent).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(clearConfig).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
  });

  it("an index write that fails after the daemon's unlink, or an unlink that fails, is deleteIncomplete, with no clears", async () => {
    await seedServer();
    daemonDelete = 'indexWriteFailed';
    const outcome = await deleteMcpServerOutcome(DELETE_ID);
    expect(outcome).toMatchObject({
      ok: false,
      error: {
        code: 'core.catalog.mcpServer.deleteIncomplete',
        details: { phase: 'indexUpdate', effects: 'unknown' },
        retry: { kind: 'never' },
      },
    });
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(false);

    // A definition the daemon could not unlink is still there, and is not
    // reported as removed.
    await seedServer();
    daemonDelete = 'unlinkFailed';
    await expect(deleteMcpServerOutcome(DELETE_ID)).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'core.catalog.mcpServer.deleteIncomplete',
        details: { phase: 'serverUnlink', effects: 'unknown' },
      },
    });
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // An older daemon's revision 1 would say only that the index failed:
    // it is not offered, so nothing is sent (CAN-10242 W2b).
    deleteRevision = 1;
    sent.length = 0;
    expectDeleteNotOffered(await deleteMcpServerOutcome(DELETE_ID));
    expect(deletes()).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
  });

  it('a window delete whose reply is lost after it ran reports unknown effects and is never replayed; its retry clears the sign-ins', async () => {
    for (const lost of [
      'leaseExpired',
      'connectionLost',
      'deadlineExceeded',
    ] as const) {
      // The route's refresh-first refusal, recorded as deleteIncomplete with
      // unknown effects. Nothing replays in process.
      await seedServer();
      sent.length = 0;
      daemonDelete = lost;
      const outcome = await deleteMcpServerOutcome(DELETE_ID);
      expect([lost, outcome]).toMatchObject([
        lost,
        {
          ok: false,
          error: {
            code: 'core.catalog.mcpServer.deleteIncomplete',
            details: { phase: 'serverUnlink', effects: 'unknown' },
          },
        },
      ]);
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a rejected delete');
      expect([
        lost,
        readErrorClassification(outcome.legacyError)?.code,
      ]).toEqual([lost, 'external.state_changed']);
      expect([lost, deletes().length, clear.mock.calls]).toEqual([lost, 1, []]);
      expect([lost, clearConfig.mock.calls]).toEqual([lost, []]);
      // The delete had run: a retry finds the definition gone, the daemon
      // confirms that delete, and the sign-ins are cleared server-wide.
      daemonDelete = 'run';
      await expect(deleteMcpServerOutcome(DELETE_ID)).resolves.toEqual({
        ok: true,
        value: { deleted: true },
      });
      expect([lost, clear.mock.calls.map(([id]) => id)]).toEqual([
        lost,
        [DELETE_ID],
      ]);
      clear.mockClear();
    }
  });

  it("a 32-hex id, which an installed plugin's sign-in can share, clears exactly the config ids of the device definition read before the send; with none to read it clears nothing and reports signInNotCleared", async () => {
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const pluginConfigId = 'feedface0123456789abcdef01234567';
    // A device config id may be 32 hex digits itself; it is still cleared.
    const deviceConfigIds = ['c1', 'abcdef0123456789abcdef0123456789'];
    const tokenStorePath = paths.getMcpOAuthTokenStorePath();
    const { clearMcpOAuthToken: realClearConfig } = jest.requireActual<
      typeof OAuthTokenStore
    >('../mcp/oauth-token-store');
    clearConfig.mockImplementation(realClearConfig);
    const signIn = (configId: string): Record<string, string> => ({
      serverId: sharedId,
      configId,
      encryptedAccessTokenBase64: 'c2lnbmVkLWlu',
      tokenType: 'Bearer',
      updatedAt: created,
    });
    const seedSignIns = async (configIds: string[]): Promise<void> => {
      await mkdir(dirname(tokenStorePath), { recursive: true });
      await writeFile(
        tokenStorePath,
        JSON.stringify({
          version: 1,
          records: Object.fromEntries(
            configIds.map((id) => [`${sharedId}:${id}`, signIn(id)]),
          ),
        }),
      );
    };
    const storedSignIns = async (): Promise<string[]> => {
      const store: unknown = JSON.parse(await readFile(tokenStorePath, 'utf8'));
      return isRecord(store) && isRecord(store.records)
        ? Object.keys(store.records).sort()
        : [];
    };
    try {
      await seedSignIns([pluginConfigId, ...deviceConfigIds]);
      await seedServer(sharedId, deviceConfigIds);
      await expect(deleteMcpServerOutcome(sharedId)).resolves.toEqual({
        ok: true,
        value: { deleted: true },
      });
      expect(await serverExists(sharedId)).toBe(false);
      expect(await storedSignIns()).toEqual([`${sharedId}:${pluginConfigId}`]);
      expect(clear).not.toHaveBeenCalled();

      // A retry after a lost reply finds no definition: the daemon confirms
      // its delete, the removal is published, and no sign-in is guessed.
      await seedSignIns([pluginConfigId, ...deviceConfigIds]);
      await seedServer(sharedId, deviceConfigIds);
      daemonDelete = 'connectionLost';
      expect((await deleteMcpServerOutcome(sharedId)).ok).toBe(false);
      expect(await serverExists(sharedId)).toBe(false);
      daemonDelete = 'run';
      mockForgottenHarnessInstalls.length = 0;
      clearConfig.mockClear();
      await expect(deleteMcpServerOutcome(sharedId)).resolves.toMatchObject(
        signInNotCleared,
      );
      expect(mockForgottenHarnessInstalls).toEqual([sharedId]);
      expect(clearConfig).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect((await storedSignIns()).length).toBe(3);

      // So does an installed plugin's sign-in id with no device definition.
      const pluginId = '0123456789abcdef0123456789abcdef';
      await expect(deleteMcpServerOutcome(pluginId)).resolves.toMatchObject(
        signInNotCleared,
      );
      expect(deletes().at(-1)?.params).toEqual({
        serverId: pluginId,
        revision: 2,
      });
      expect(clearConfig).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    } finally {
      await rm(tokenStorePath, { force: true });
    }
  });

  (process.platform === 'win32' ? it.skip : it)(
    "a 32-hex delete whose definition is a FIFO is refused without opening it, so MCP's disk queue never stalls",
    async () => {
      const hexId = 'fedcba9876543210fedcba9876543210';
      const fifo = serverPath(hexId);
      await mkdir(dirname(fifo), { recursive: true });
      execFileSync('mkfifo', [fifo]);
      // A blocked open of the FIFO is released by a writer's open and close.
      const release = (): void => {
        try {
          closeSync(
            openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK),
          );
        } catch {
          // ENXIO: nothing is reading it.
        }
      };
      const settledSoon = <T>(work: Promise<T>): Promise<T | 'stalled'> =>
        Promise.race([
          work,
          new Promise<'stalled'>((resolve) => {
            setTimeout(() => resolve('stalled'), 5_000).unref();
          }),
        ]);
      try {
        // The daemon refuses it; main's read of its sign-ins before the
        // send never opens it either.
        const outcome = await settledSoon(deleteMcpServerOutcome(hexId));
        release();
        expect(outcome).toMatchObject({
          ok: false,
          error: {
            code: 'core.catalog.mcpServer.removalRefused',
            details: { phase: 'removalPreflight', effects: 'none' },
          },
        });
        // Another MCP disk operation still gets its turn.
        expect(
          await settledSoon(mcpConfigRepository.readIndexForPresentation()),
        ).not.toBe('stalled');
        expect((await lstatFile(fifo)).isFIFO()).toBe(true);
        expect(clear).not.toHaveBeenCalled();
        expect(clearConfig).not.toHaveBeenCalled();
        expect(take).not.toHaveBeenCalled();
      } finally {
        release();
        await unlinkFile(fifo);
      }
    },
  );

  it('where the daemon is down, a delete refuses as the outage and never runs in process: nothing is taken, cleared or removed (CAN-10242 W2b)', async () => {
    daemonReachable = false;
    await seedServer();
    const outcome = await deleteMcpServerOutcome(DELETE_ID);
    if (outcome.ok || !('legacyError' in outcome))
      throw new Error('expected a refused delete');
    expect(outcome.error.code).toBeUndefined();
    expect(readErrorClassification(outcome.legacyError)?.code).toBe(
      'external.service_unavailable',
    );
    expect(await serverExists()).toBe(true);
    expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
    expect(sent).toEqual([]);
    expect(take).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(clearConfig).not.toHaveBeenCalled();
  });

  it('the legacy IPC delete still resolves nothing, and rejects with the unmarked original error', async () => {
    await seedServer();
    await expect(
      handler(MCP_SERVER_CHANNELS.DELETE_SERVER)({}, DELETE_ID),
    ).resolves.toBeUndefined();
    expect(await serverExists()).toBe(false);

    await seedServer();
    clear.mockRejectedValueOnce(new Error('locked'));
    const rejection: unknown = await Promise.resolve(
      handler(MCP_SERVER_CHANNELS.DELETE_SERVER)({}, DELETE_ID),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(readIpcOperationFailure(rejection)).toBeUndefined();
    // A failed clear after the removal: the server is gone all the same.
    expect(await serverExists()).toBe(false);
  });

  it('a delete whose session closes before its send sent nothing: the outage for every caller, never in process or an unconfirmed delete; an older daemon is not offered (CAN-10242 W2b)', async () => {
    // The service's outage (nothing changed), never deleteIncomplete.
    const expectOutage = (outcome: McpServerDeleteOutcome): void => {
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a refused delete');
      expect(outcome.error.code).toBeUndefined();
      expect(readErrorClassification(outcome.legacyError)?.code).toBe(
        'external.service_unavailable',
      );
    };

    await seedServer();
    closeNextMcpSession = true;
    expectOutage(await deleteMcpServerOutcome(DELETE_ID));
    // An older daemon has no preflight in main any more: not offered.
    sessionClosure = new AbortController();
    deleteRevision = 1;
    expectDeleteNotOffered(await deleteMcpServerOutcome(DELETE_ID));
    // The legacy IPC handler, as Remote Control reaches it, likewise.
    sessionClosure = new AbortController();
    deleteRevision = 2;
    closeNextMcpSession = true;
    const legacy: unknown = await Promise.resolve(
      handler(MCP_SERVER_CHANNELS.DELETE_SERVER)(
        { sender: { id: CONTROLLER_SENDER } },
        DELETE_ID,
      ),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(readErrorClassification(legacy)?.code).toBe(
      'external.service_unavailable',
    );
    expect(sent).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(clearConfig).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
  });

  it("an installed server's uninstall plans, records its recovery, takes its definition's sign-ins before the delete, deletes only that definition, then clears server-wide; a failed clear reports the server removed", async () => {
    removalFlow = true;
    await seedServer();
    const recorded: unknown[] = [];
    const takes = trackTakes();
    clear.mockRejectedValueOnce(new Error('locked'));
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        recordRecovery: (source) => {
          recorded.push(source);
          return Promise.resolve();
        },
      }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'tokenClear',
      code: 'credentials_failed',
      serverUnlinked: true,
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
    // Each planned config's sign-in, taken after the plan, before the send,
    // and kept cleared once the delete committed.
    expect(take.mock.calls.map(([server, config]) => [server, config])).toEqual(
      CONFIG_IDS.map((configId) => [DELETE_ID, configId]),
    );
    expect(takes.takenAfter).toEqual(
      CONFIG_IDS.map(() => ['core.catalog.mcpServer.delete.plan']),
    );
    expect([takes.restored, takes.discarded]).toEqual([[], CONFIG_IDS]);
    expect(clear.mock.calls.map(([server]) => server)).toEqual([DELETE_ID]);
    expect(clearConfig).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(false);
  });

  it("an uninstall checks the scope right before each send and fences its delete to the core's workspace context read right after: a scope that changed while the delete waited, or a core context not at main's checked revision, sends nothing, and one the core's fence refuses at its commit is main's scope check", async () => {
    removalFlow = true;
    await seedServer();
    /** The next scope check this holds for fails, once. */
    let failWhen: (() => boolean) | null = null;
    const validateCurrent = (): Promise<void> => {
      if (failWhen?.() !== true) return Promise.resolve();
      failWhen = null;
      return Promise.reject(new Error('scope changed in the queue'));
    };
    const recordRecovery = (): Promise<void> => Promise.resolve();
    const scope = {
      accountId: 'acct-a',
      revision: CORE_CONTEXT.revision,
      context: { kind: 'personal' as const },
    };
    const takes = trackTakes();
    /** Each refusal below changed nothing, so it stores its takes again. */
    const expectRestored = (label: string): void => {
      expect([label, takes.restored, takes.discarded]).toEqual([
        label,
        CONFIG_IDS,
        [],
      ]);
      takes.restored.length = 0;
    };
    await uninstallInstalledDeviceMcpServer(DELETE_ID, {
      validateCurrent,
      recordRecovery,
      deleteScope: () => scope,
    });
    const plan = ['core.catalog.mcpServer.delete.plan'];
    // The context is read after the delete's check in its turn, on the same
    // session, and names the core's instance, account epoch and revision.
    expect(ops()).toEqual([
      ...plan,
      'core.workspace.context.get',
      'core.catalog.mcpServer.delete',
    ]);
    expect(sent[1]?.params).toEqual({ revision: 2 });
    const fence: CatalogMcpServerDeleteScopeFence = {
      ...scope,
      instanceId: CORE_CONTEXT.instanceId,
      accountEpoch: CORE_CONTEXT.accountEpoch,
    };
    expect(deletes().map(({ params }) => params.scopeFence)).toEqual([fence]);
    // The post-commit sign-in clear checks the scope itself.
    expect(clear.mock.calls).toEqual([[DELETE_ID, validateCurrent]]);
    expect(await serverExists()).toBe(false);
    expect([takes.restored, takes.discarded]).toEqual([[], CONFIG_IDS]);
    takes.discarded.length = 0;

    // A scope that changes after the delete's sign-ins were taken: the
    // check right before its send refuses it.
    await seedServer();
    sent.length = 0;
    clear.mockClear();
    const takesBefore = takes.takenAfter.length;
    failWhen = (): boolean =>
      takes.takenAfter.length === takesBefore + CONFIG_IDS.length;
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent,
        recordRecovery,
        deleteScope: () => scope,
      }),
    ).rejects.toThrow('scope changed in the queue');
    expect(ops()).toEqual(plan);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
    expectRestored('scope changed in the delete turn');

    // A change after the send, while the delete waits for the core's disk
    // lock: the core's scope fence refuses it before any write (CAN-10242),
    // and main fails it as its own scope check, not as unknown effects.
    expect(failWhen).toBeNull();
    sent.length = 0;
    const checked: CatalogMcpServerDeleteScopeFence[] = [];
    scopeHoldsAtCommit = (sentFence): boolean => {
      checked.push(sentFence);
      return false;
    };
    const refused: unknown = await uninstallInstalledDeviceMcpServer(
      DELETE_ID,
      { validateCurrent, recordRecovery, deleteScope: () => scope },
    ).then(
      () => 'removed',
      (error: unknown) => error,
    );
    expect(readErrorClassification(refused)?.code).toBe(
      'external.state_changed',
    );
    expect(refused).toMatchObject({
      message:
        'The account or workspace changed before the MCP server was deleted.',
    });
    expect(deletes().map(({ params }) => params.scopeFence)).toEqual([fence]);
    expect(checked).toEqual([fence]);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
    expectRestored('fence refused at commit');

    // The context read only reads: its lost reply after the plan sends no
    // delete and changes nothing.
    sent.length = 0;
    scopeHoldsAtCommit = (): boolean => true;
    daemonContext = 'connectionLost';
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent,
        recordRecovery,
        deleteScope: () => scope,
      }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'preflight',
      effects: 'none',
      code: 'daemon_unreachable',
      serverUnlinked: false,
    });
    expect(ops()).toEqual([...plan, 'core.workspace.context.get']);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
    expectRestored('context reply lost');

    // A core whose context is not at the revision main just checked (a
    // switch that reached it since, or a sync still on its way) refuses as
    // main's scope check, with no delete sent.
    daemonContext = 'run';
    for (const revision of [scope.revision + 1, scope.revision - 1]) {
      sent.length = 0;
      coreContextRevision = revision;
      const moved: unknown = await uninstallInstalledDeviceMcpServer(
        DELETE_ID,
        { validateCurrent, recordRecovery, deleteScope: () => scope },
      ).then(
        () => 'removed',
        (error: unknown) => error,
      );
      expect([revision, readErrorClassification(moved)?.code]).toEqual([
        revision,
        'external.state_changed',
      ]);
      expect([revision, ops()]).toEqual([
        revision,
        [...plan, 'core.workspace.context.get'],
      ]);
      expect(clear).not.toHaveBeenCalled();
      expect(await serverExists()).toBe(true);
      expectRestored(`core context at ${revision}`);
    }

    // A scope that moves while the context read is in flight, before the
    // core syncs to it: the check after the read refuses as the scope
    // refusal, with no delete sent.
    sent.length = 0;
    coreContextRevision = scope.revision;
    failWhen = (): boolean => ops().includes('core.workspace.context.get');
    const movedInRead: unknown = await uninstallInstalledDeviceMcpServer(
      DELETE_ID,
      { validateCurrent, recordRecovery, deleteScope: () => scope },
    ).then(
      () => 'removed',
      (error: unknown) => error,
    );
    expect(movedInRead).toMatchObject({
      name: 'McpDeleteScopeChangedError',
      effects: 'none',
    });
    expect(readErrorClassification(movedInRead)?.code).toBe(
      'external.state_changed',
    );
    expect(ops()).toEqual([...plan, 'core.workspace.context.get']);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
    expectRestored('scope moved during the context read');

    // Such a refusal where c1 is stored again but c2 can't be (the token
    // store can't be read) reports the clear's unknown failure, and settles
    // c2's take, so no later sign-out finds it waiting.
    sent.length = 0;
    const tracked = take.getMockImplementation();
    take.mockImplementation(async (serverId, configId, check) => {
      const taken = await (tracked?.(serverId, configId, check) ??
        Promise.reject(new Error('no take')));
      if (configId !== 'c2') return taken;
      return {
        restore: (): Promise<void> =>
          Promise.reject(new Error('token store unreadable')),
        discard: taken.discard,
      };
    });
    failWhen = (): boolean => ops().includes('core.workspace.context.get');
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent,
        recordRecovery,
        deleteScope: () => scope,
      }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'tokenClear',
      effects: 'unknown',
      code: 'credentials_failed',
    });
    expect(ops()).toEqual([...plan, 'core.workspace.context.get']);
    expect(await serverExists()).toBe(true);
    expect([takes.restored, takes.discarded]).toEqual([['c1'], ['c2']]);
  });

  it('an uninstall whose delete fails, or loses its reply after it ran, reports unknown effects and never the server removed while it may remain, keeping the sign-ins it took before the send cleared', async () => {
    removalFlow = true;
    const recordRecovery = (): Promise<void> => Promise.resolve();
    const takes = trackTakes();
    // A definition the daemon could not unlink is still there.
    await seedServer();
    daemonDelete = 'unlinkFailed';
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, { recordRecovery }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'serverUnlink',
      serverUnlinked: false,
    });
    expect(await serverExists()).toBe(true);
    // As the in-process unlink failure does: the server stays, signed out.
    expect([takes.restored, takes.discarded]).toEqual([[], CONFIG_IDS]);
    for (const lost of [
      'leaseExpired',
      'connectionLost',
      'deadlineExceeded',
    ] as const) {
      // Planned and recorded: unknown, so the caller keeps the recovery for
      // a resume; the sign-ins taken before the send stay cleared.
      await seedServer();
      sent.length = 0;
      takes.discarded.length = 0;
      daemonDelete = lost;
      await expect(
        uninstallInstalledDeviceMcpServer(DELETE_ID, { recordRecovery }),
      ).rejects.toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'serverUnlink',
        effects: 'unknown',
        serverUnlinked: false,
      });
      expect([lost, ops()]).toEqual([
        lost,
        ['core.catalog.mcpServer.delete.plan', 'core.catalog.mcpServer.delete'],
      ]);
      expect([lost, takes.restored, takes.discarded]).toEqual([
        lost,
        [],
        CONFIG_IDS,
      ]);
    }
    expect(clear).not.toHaveBeenCalled();
  });

  it('an uninstall whose delete reply is lost leaves none of its sign-ins stored, so no proxy route resolves one while the receipt waits for its resume', async () => {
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
          recordRecovery: () => Promise.resolve(),
        }),
      ).rejects.toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'serverUnlink',
        effects: 'unknown',
      });
      expect(await serverExists()).toBe(false);
      // Taken before the send, and kept cleared after the lost reply; another
      // server's sign-in stays.
      expect(whileDeleting).toEqual(signedOut(tokens.seeded));
      expect(await tokens.stored()).toEqual(signedOut(tokens.seeded));
      const { getMcpOAuthToken } = jest.requireActual<typeof OAuthTokenStore>(
        '../mcp/oauth-token-store',
      );
      for (const configId of CONFIG_IDS)
        await expect(getMcpOAuthToken(DELETE_ID, configId)).resolves.toBeNull();
    } finally {
      await tokens.dispose();
    }
  });

  it('an uninstall or resume whose token store fails a take refuses with nothing sent, the server kept and every take stored again, so a retry still clears the sign-in; a scope check that fails inside a take refuses the same way', async () => {
    removalFlow = true;
    const recordRecovery = (): Promise<void> => Promise.resolve();
    const takes = trackTakes();
    const tracked = take.getMockImplementation();
    const refusedNothingSent = {
      name: 'McpOrdinaryRemovalError',
      phase: 'preflight',
      effects: 'none',
      serverUnlinked: false,
    };
    await seedServer();
    // The store can't be written for c2 (secure storage unavailable).
    take.mockImplementation((serverId, configId, check) =>
      configId === 'c2'
        ? Promise.reject(new Error('secure storage unavailable'))
        : (tracked?.(serverId, configId, check) ??
          Promise.reject(new Error('no take'))),
    );
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent: () => Promise.resolve(),
        recordRecovery,
      }),
    ).rejects.toMatchObject(refusedNothingSent);
    expect(ops()).toEqual(['core.catalog.mcpServer.delete.plan']);
    expect(await serverExists()).toBe(true);
    expect([takes.restored, takes.discarded]).toEqual([['c1'], []]);
    expect(clear).not.toHaveBeenCalled();

    // A resume whose take fails also sends nothing and keeps the recorded
    // definition, so the next resume still finds it and takes every sign-in.
    const source = await leaf();
    if (source === null) throw new Error('expected a seeded server');
    sent.length = 0;
    takes.restored.length = 0;
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, { expectedSource: source }),
    ).rejects.toMatchObject(refusedNothingSent);
    expect([ops(), await serverExists(), takes.restored]).toEqual([
      [],
      true,
      ['c1'],
    ]);
    if (tracked) take.mockImplementation(tracked);
    takes.restored.length = 0;
    await uninstallInstalledDeviceMcpServer(DELETE_ID, {
      expectedSource: source,
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.delete']);
    expect([await serverExists(), takes.restored, takes.discarded]).toEqual([
      false,
      [],
      CONFIG_IDS,
    ]);

    // The caller's scope changes while c2's take checks it in the store's
    // turn: refused before the delete, with c1 stored again.
    await seedServer();
    sent.length = 0;
    takes.discarded.length = 0;
    clear.mockClear();
    let scopeHolds = true;
    take.mockImplementation(async (serverId, configId, check) => {
      if (configId === 'c2') {
        scopeHolds = false;
        await check?.();
      }
      return (
        tracked?.(serverId, configId, check) ??
        Promise.reject(new Error('no take'))
      );
    });
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent: () =>
          scopeHolds
            ? Promise.resolve()
            : Promise.reject(new Error('scope changed in the take')),
        recordRecovery,
      }),
    ).rejects.toThrow('scope changed in the take');
    expect(ops()).toEqual(['core.catalog.mcpServer.delete.plan']);
    expect(await serverExists()).toBe(true);
    expect([takes.restored, takes.discarded]).toEqual([['c1'], []]);
    expect(clear).not.toHaveBeenCalled();

    // c2's take fails and c1 can't be stored again (the token store can't
    // be read): the clear's unknown failure, nothing sent, and c1's take
    // settled, so no later sign-out finds it waiting.
    sent.length = 0;
    takes.restored.length = 0;
    take.mockImplementation(async (serverId, configId, check) => {
      if (configId === 'c2') throw new Error('secure storage unavailable');
      const taken = await (tracked?.(serverId, configId, check) ??
        Promise.reject(new Error('no take')));
      return {
        restore: (): Promise<void> =>
          Promise.reject(new Error('token store unreadable')),
        discard: taken.discard,
      };
    });
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, { recordRecovery }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'tokenClear',
      effects: 'unknown',
      code: 'credentials_failed',
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.delete.plan']);
    expect(await serverExists()).toBe(true);
    expect([takes.restored, takes.discarded]).toEqual([[], ['c1']]);
  });

  it("a resumed uninstall whose earlier delete reply was lost clears the server's sign-ins from the token store", async () => {
    removalFlow = true;
    await seedServer();
    const source = await leaf();
    if (source === null) throw new Error('expected a seeded server');
    // The first delete committed on the daemon; its reply never arrived.
    await handlers().instructions['core.catalog.mcpServer.delete'](
      CatalogMcpServerDeleteParamsSchema.parse({
        serverId: DELETE_ID,
        revision: 2,
        precondition: { source },
      }),
      handlerContext,
    );
    expect(await serverExists()).toBe(false);
    expect(await indexedConfigIds()).toEqual([]);
    // A failed clear keeps the removal failure, so the caller keeps its
    // receipt; the next resume clears.
    clear.mockRejectedValueOnce(new Error('locked'));
    for (const cleared of [false, true]) {
      const resume = uninstallInstalledDeviceMcpServer(DELETE_ID, {
        expectedSource: source,
      });
      if (cleared) await expect(resume).resolves.toBeUndefined();
      else
        await expect(resume).rejects.toMatchObject({
          name: 'McpOrdinaryRemovalError',
          phase: 'tokenClear',
          serverUnlinked: true,
        });
    }
    expect(deletes().map(({ params }) => params.precondition)).toEqual([
      { source },
      { source },
    ]);
    expect(clear.mock.calls.map(([server]) => server)).toEqual([
      DELETE_ID,
      DELETE_ID,
    ]);
    expect(clearConfig).not.toHaveBeenCalled();
  });

  it("a 32-hex id's uninstall takes exactly its definition's config ids before its delete, never clearing server-wide; its resume after the definition is gone takes and clears nothing more", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const deviceConfigIds = ['c1', 'abcdef0123456789abcdef0123456789'];
    const takenIds = (): unknown[] =>
      take.mock.calls.map(([server, config]) => [server, config]);
    await seedServer(sharedId, deviceConfigIds);
    await uninstallInstalledDeviceMcpServer(sharedId, {
      recordRecovery: () => Promise.resolve(),
    });
    expect(await serverExists(sharedId)).toBe(false);
    expect([clear.mock.calls, clearConfig.mock.calls]).toEqual([[], []]);
    expect(takenIds()).toEqual(
      deviceConfigIds.map((configId) => [sharedId, configId]),
    );

    // The first delete committed with its reply lost; its takes came first.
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
    take.mockClear();
    sent.length = 0;
    await uninstallInstalledDeviceMcpServer(sharedId, {
      expectedSource: source,
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.delete']);
    expect([take.mock.calls, clear.mock.calls, clearConfig.mock.calls]).toEqual(
      [[], [], []],
    );
  });

  it("a fresh 32-hex uninstall whose planned definition is gone before its takes takes its index row's sign-ins, then its planned delete drops the leftover row; another server's sign-in stays", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    await seedServer(sharedId);
    const tokens = await realSignIns(sharedId);
    try {
      await uninstallInstalledDeviceMcpServer(sharedId, {
        // Another writer removes the definition right after the plan.
        recordRecovery: () => unlinkFile(serverPath(sharedId)),
      });
      expect(ops()).toEqual([
        'core.catalog.mcpServer.delete.plan',
        'core.catalog.mcpServer.delete',
      ]);
      expect(await tokens.stored()).toEqual(signedOut(tokens.seeded, sharedId));
      expect([clear.mock.calls, clearConfig.mock.calls]).toEqual([[], []]);
      expect(
        (await mcpConfigRepository.readIndex()).servers.map(({ id }) => id),
      ).not.toContain(sharedId);
    } finally {
      await tokens.dispose();
    }
  });

  it('a fresh uninstall whose planned definition is gone and whose leftover row names a legacy config id refuses identity_mismatch before any take, as the in-process removal does: nothing is taken or deleted', async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    await seedServer(sharedId);
    const tokens = await realSignIns(sharedId, ['Default']);
    try {
      const refused: unknown = await uninstallInstalledDeviceMcpServer(
        sharedId,
        {
          // Another writer removes the definition right after the plan and
          // leaves a legacy row behind.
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
        code: 'identity_mismatch',
        serverUnlinked: false,
      });
      expect([ops(), take.mock.calls]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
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

  it('a recorded uninstall resumes only its own definition; a replaced one refuses with nothing taken, sent or changed', async () => {
    removalFlow = true;
    await seedServer();
    const recorded = await leaf();
    if (recorded === null) throw new Error('expected a seeded server');
    // Replaced at the same id: another file, so another identity.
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
    // Another file there: nothing is taken or sent.
    expect(ops()).toEqual([]);
    expect([take.mock.calls, clear.mock.calls]).toEqual([[], []]);
    expect(await serverExists()).toBe(true);
  });

  it("a resume whose recorded definition can't be read takes nothing and sends nothing; once it can, the resume takes its sign-ins and deletes it", async () => {
    removalFlow = true;
    await seedServer();
    const recorded = await leaf();
    if (recorded === null) throw new Error('expected a seeded server');
    const takes = trackTakes();
    // Still the recorded file, but opening it fails as a mode-bit refusal
    // does: injected at the disk read, so it holds for root and on Windows.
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
      await expect(
        uninstallInstalledDeviceMcpServer(DELETE_ID, {
          expectedSource: recorded,
        }),
      ).rejects.toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'preflight',
        effects: 'none',
        serverUnlinked: false,
      });
      expect(unreadable.mock.calls.map(([path]) => path)).toContain(
        serverPath(),
      );
    } finally {
      unreadable.mockRestore();
    }
    expect([ops(), take.mock.calls, clear.mock.calls]).toEqual([[], [], []]);
    expect(await serverExists()).toBe(true);
    expect(await leaf()).toEqual(recorded);

    await uninstallInstalledDeviceMcpServer(DELETE_ID, {
      expectedSource: recorded,
    });
    expect(ops()).toEqual(['core.catalog.mcpServer.delete']);
    expect(takes.discarded).toEqual(CONFIG_IDS);
    expect(await serverExists()).toBe(false);
  });

  it('a legacy reconcile drops only a leftover row and takes no sign-in: false for a live server, true once it is gone', async () => {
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
    expect([take.mock.calls, clear.mock.calls, clearConfig.mock.calls]).toEqual(
      [[], [], []],
    );

    // A leftover row with a legacy config id goes too, as main's reconcile
    // dropped it; it clears no sign-in.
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
    expect(clear).not.toHaveBeenCalled();

    // A scope that changed while the reconcile waited sends nothing.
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
    expect(take).not.toHaveBeenCalled();
  });

  it('an uninstall or reconcile whose session closes before a send, or whose step the session proxy refuses unforwarded, sent nothing: the outage, never in process (CAN-10242 W2b) or an unconfirmed delete, and a resume closed after its takes stores them again', async () => {
    removalFlow = true;
    // An uninstall closed in its first step's turn refuses as the outage;
    // closed in a later step's turn, that step refuses unsent and the server
    // stays.
    const closeAtCheck = (at: number): (() => Promise<void>) => {
      let checks = 0;
      return () => {
        checks += 1;
        if (checks === at) sessionClosure.abort();
        return Promise.resolve();
      };
    };
    const recordRecovery = (): Promise<void> => Promise.resolve();
    await seedServer();
    sessionClosure = new AbortController();
    // Checks: before the plan, in its turn, after it, before the delete, in
    // its turn.
    const closedFirst: unknown = await uninstallInstalledDeviceMcpServer(
      DELETE_ID,
      { validateCurrent: closeAtCheck(2), recordRecovery },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(readErrorClassification(closedFirst)?.code).toBe(
      'external.service_unavailable',
    );
    expect(sent).toEqual([]);
    expect(take).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);
    sessionClosure = new AbortController();
    await expect(
      uninstallInstalledDeviceMcpServer(DELETE_ID, {
        validateCurrent: closeAtCheck(5),
        recordRecovery,
      }),
    ).rejects.toMatchObject({
      name: 'McpOrdinaryRemovalError',
      phase: 'preflight',
      effects: 'none',
      code: 'daemon_unreachable',
      serverUnlinked: false,
    });
    expect(sent.map(({ op }) => op)).toEqual([
      'core.catalog.mcpServer.delete.plan',
    ]);
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // A resume, whose delete is its first step, closed in that step's turn
    // after its takes: the outage, with the real sign-ins stored again.
    const recorded = await leaf();
    if (recorded === null) throw new Error('expected a seeded server');
    const mockedTake = take.getMockImplementation();
    const tokens = await realSignIns();
    try {
      const realTake = take.getMockImplementation();
      let takesDone = 0;
      take.mockImplementation(async (...args) => {
        if (!realTake) throw new Error('no take');
        const taken = await realTake(...args);
        takesDone += 1;
        return taken;
      });
      sent.length = 0;
      sessionClosure = new AbortController();
      const resumed: unknown = await uninstallInstalledDeviceMcpServer(
        DELETE_ID,
        {
          expectedSource: recorded,
          validateCurrent: () => {
            if (takesDone === CONFIG_IDS.length) sessionClosure.abort();
            return Promise.resolve();
          },
        },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(readErrorClassification(resumed)?.code).toBe(
        'external.service_unavailable',
      );
      expect(sent).toEqual([]);
      expect(await serverExists()).toBe(true);
      expect([takesDone, await tokens.stored()]).toEqual([
        CONFIG_IDS.length,
        tokens.seeded,
      ]);
    } finally {
      take.mockImplementation(mockedTake);
      await tokens.dispose();
    }

    // A reconcile, whose delete is its first step, refuses as the outage
    // and leaves the leftover row.
    await unlinkFile(serverPath());
    sent.length = 0;
    sessionClosure = new AbortController();
    const reconciledClosed: unknown =
      await reconcileInstalledDeviceMcpServerAbsent(
        DELETE_ID,
        closeAtCheck(2),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(readErrorClassification(reconciledClosed)?.code).toBe(
      'external.service_unavailable',
    );
    expect(sent).toEqual([]);
    expect(await indexedConfigIds()).toEqual(CONFIG_IDS);

    // Over the real session pool and proxy, once W5 recovery begins in a
    // step's last check the proxy refuses that step unforwarded: sent nothing,
    // never an unconfirmed delete.
    const realPool = (): {
      readonly health: ReturnType<
        typeof electronDaemonHealth.createElectronDaemonHealth
      >;
      readonly pool: { readonly dispose: () => Promise<void> };
    } => {
      const health = electronDaemonHealth.createElectronDaemonHealth({
        warn: () => undefined,
        info: () => undefined,
      });
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue(health);
      const pool =
        electronDaemonConnection.createElectronDaemonConnectionService({
          enabled: true,
          authorityId: 'local-desktop',
          hold: () => health.getHold(),
          recovery: health.recovery,
          cleanupTimeoutMs: 1_000,
          attach: (signal) => {
            signal.throwIfAborted();
            const closing = new AbortController();
            const hangUp = (): Promise<void> => {
              closing.abort();
              return Promise.resolve();
            };
            const client = {
              identity: { authorityId: 'local-desktop', profile: 'core' },
              signal: closing.signal,
              manifest: {
                has: (): boolean => true,
                schemaRevisions: new Map([
                  ['core.catalog.mcpServer.delete', 2],
                ]),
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
                if (op === 'core.client.lease.release')
                  return Promise.resolve({});
                return daemon.instruction(op, params);
              },
              query: daemon.query,
              connection: {
                transportClosed: new Promise<void>((resolve) =>
                  closing.signal.addEventListener('abort', () => resolve()),
                ),
                signal: closing.signal,
              },
              close: hangUp,
              drop: hangUp,
            };
            return Promise.resolve(client as never);
          },
        });
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue(pool);
      return { health, pool };
    };
    const recoverAtCheck = (
      health: ReturnType<
        typeof electronDaemonHealth.createElectronDaemonHealth
      >,
      at: number,
    ): (() => Promise<void>) => {
      let checks = 0;
      return () => {
        checks += 1;
        if (checks === at) health.beginRecovery();
        return Promise.resolve();
      };
    };
    sessionClosure = new AbortController();
    // An uninstall refused at its delete, after the plan: the step refuses
    // unsent and the server stays.
    await seedServer();
    sent.length = 0;
    const { health, pool } = realPool();
    const refused = await uninstallInstalledDeviceMcpServer(DELETE_ID, {
      validateCurrent: recoverAtCheck(health, 5),
      recordRecovery,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await pool.dispose();
    expect(refused).toEqual(
      expect.objectContaining({
        name: 'McpOrdinaryRemovalError',
        phase: 'preflight',
        effects: 'none',
        code: 'daemon_unreachable',
      }),
    );
    expect(ops()).toEqual(['core.catalog.mcpServer.delete.plan']);
    expect(await serverExists()).toBe(true);
    // A reconcile refused at its delete, its first step: the outage.
    await unlinkFile(serverPath());
    sent.length = 0;
    const reconciling = realPool();
    const reconcile: unknown = await reconcileInstalledDeviceMcpServerAbsent(
      DELETE_ID,
      recoverAtCheck(reconciling.health, 2),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await reconciling.pool.dispose();
    expect(readErrorClassification(reconcile)?.code).toBe(
      'external.service_unavailable',
    );
    expect(sent).toEqual([]);
  });

  it('a removal whose plan reply is lost wrote nothing: the outage for every caller and while recovery holds writes, never in process (CAN-10242 W2b) or an unconfirmed delete', async () => {
    removalFlow = true;
    const recorded: unknown[] = [];
    const recordRecovery = (source: unknown): Promise<void> => {
      recorded.push(source);
      return Promise.resolve();
    };
    for (const lost of ['connectionLost', 'sessionClosed'] as const) {
      // Any caller's uninstall refuses as the outage: no receipt, no delete.
      await seedServer();
      sent.length = 0;
      recorded.length = 0;
      sessionClosure = new AbortController();
      daemonPlan = lost;
      const refusal: unknown = await uninstallInstalledDeviceMcpServer(
        DELETE_ID,
        { recordRecovery },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([lost, readErrorClassification(refusal)?.code]).toEqual([
        lost,
        'external.service_unavailable',
      ]);
      expect([lost, ops(), recorded]).toEqual([
        lost,
        ['core.catalog.mcpServer.delete.plan'],
        [],
      ]);
      expect([lost, await serverExists()]).toEqual([lost, true]);
      expect([lost, take.mock.calls]).toEqual([lost, []]);

      // Any caller's uninstall refuses as the outage while W5 recovery holds.
      const health = jest.spyOn(
        electronDaemonHealth,
        'getElectronDaemonHealth',
      );
      const unheld = health.getMockImplementation();
      health.mockReturnValue({
        isLatched: () => false,
        getHold: () => 'recovery',
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
      sent.length = 0;
      sessionClosure = new AbortController();
      const held: unknown = await uninstallInstalledDeviceMcpServer(DELETE_ID, {
        recordRecovery,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (unheld) health.mockImplementation(unheld);
      expect([lost, readErrorClassification(held)?.code]).toEqual([
        lost,
        'external.service_unavailable',
      ]);
      expect([lost, ops(), recorded, await serverExists()]).toEqual([
        lost,
        ['core.catalog.mcpServer.delete.plan'],
        [],
        true,
      ]);
    }
    expect(deletes()).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });

  it("Installed Items: an uninstall from this computer's window, or a paired controller's across the tunnel, whose session closes before the first send, or whose plan reply is lost, is refused as the service's outage and removes nothing (CAN-9911 L5, CAN-10242 W2b: no in-process path)", async () => {
    removalFlow = true;
    const { registerInstalledItemHandlers } =
      await import('../ipc/installed-items');
    const collections = await import('../collections/collection-store');
    jest
      .spyOn(collections, 'readCollectionIndexForContext')
      .mockResolvedValue({ version: 2, collections: [] });
    jest
      .spyOn(collections, 'readCollectionIndex')
      .mockResolvedValue({ version: 2, collections: [] });
    // Keeps the uninstall's recovery receipt between its preference writes.
    // The service holds these mocks themselves, so they change in place.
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
      // Under Jest, structuredClone's copies come from another realm, which
      // isDeepStrictEqual tells apart: an unchanged receipt list keeps its own.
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
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    try {
      for (const [closes, sender] of [
        ['beforeSend', 1],
        ['beforeSend', CONTROLLER_SENDER],
        ['planReplyLost', 1],
        ['planReplyLost', CONTROLLER_SENDER],
      ] as const) {
        await seedServer();
        sent.length = 0;
        take.mockClear();
        sessionClosure = new AbortController();
        daemonPlan = closes === 'planReplyLost' ? 'sessionClosed' : 'run';
        // The session closes once acquired, before the plan's send.
        closeNextMcpSession = closes === 'beforeSend';
        // A paired controller's uninstall crosses the tunnel to its bridge
        // window (CAN-10242 W2b).
        const result: unknown =
          sender === CONTROLLER_SENDER
            ? await viaTunnel(INSTALLED_ITEM_CHANNELS.UNINSTALL, [{ target }])
            : await handler(INSTALLED_ITEM_CHANNELS.UNINSTALL)(
                { sender: { id: sender } },
                { target },
              );
        const errors = ownErrors(result);
        // CAN-9911 L5 (R4): the core daemon runs every uninstall, so a
        // Remote Control window refuses the outage too.
        const local = true;
        const step = [closes, sender];
        expect([step, errors]).toEqual([
          step,
          local
            ? [
                {
                  target,
                  code: 'uninstall_incomplete',
                  message: daemonOutageError().message,
                  retryable: true,
                },
              ]
            : [],
        ]);
        expect([step, ops()]).toEqual([
          step,
          closes === 'beforeSend' ? [] : ['core.catalog.mcpServer.delete.plan'],
        ]);
        expect([step, await serverExists()]).toEqual([step, local]);
        expect([step, take.mock.calls.length]).toEqual([
          step,
          local ? 0 : CONFIG_IDS.length,
        ]);
        expect([step, stored.pendingInstalledItemUninstalls ?? []]).toEqual([
          step,
          [],
        ]);
      }
      // A paired controller's uninstall of a server whose definition is gone
      // reconciles its leftover row; closed before that delete's send, it
      // refuses as the outage and the row stays.
      await seedServer();
      await unlinkFile(serverPath());
      sent.length = 0;
      sessionClosure = new AbortController();
      daemonPlan = 'run';
      closeNextMcpSession = true;
      const reconcile = jest.spyOn(
        await import('../ipc/mcp-servers'),
        'reconcileInstalledDeviceMcpServerAbsent',
      );
      const reconciled: unknown = await viaTunnel(
        INSTALLED_ITEM_CHANNELS.UNINSTALL,
        [{ target }],
      );
      const reconcileCalls = reconcile.mock.calls.length;
      reconcile.mockRestore();
      expect(reconcileCalls).toBe(1);
      expect(ownErrors(reconciled)).toEqual([
        {
          target,
          code: 'uninstall_incomplete',
          message: daemonOutageError().message,
          retryable: true,
        },
      ]);
      expect(ops()).toEqual([]);
      expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
      expect(stored.pendingInstalledItemUninstalls ?? []).toEqual([]);
    } finally {
      stop();
      if (readDefault) read.mockImplementation(readDefault);
      if (updateDefault) update.mockImplementation(updateDefault);
    }
    // 30 s: the first call loads the Installed Items graph cold.
  }, 30_000);

  it("Installed Items: a resumed uninstall whose delete committed with its reply lost refuses as the service's outage while the daemon is down, for any window, keeping its receipt; once the daemon is back the resume clears the sign-ins and retires the receipt", async () => {
    removalFlow = true;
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
    // A core synced with main holds main's context revision.
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    const mainRevision = getWorkspaceContextService().getState().revision;
    coreContextRevision = mainRevision;
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    const receipts = (): unknown[] =>
      (stored.pendingInstalledItemUninstalls ?? []).map(
        (entry) => entry.mcpRemoval,
      );
    try {
      for (const sender of [CONTROLLER_SENDER, 1]) {
        await seedServer();
        sent.length = 0;
        clear.mockClear();
        take.mockClear();
        const uninstall = async (whole = false): Promise<unknown> => {
          const result: unknown = await handler(
            INSTALLED_ITEM_CHANNELS.UNINSTALL,
          )({ sender: { id: sender } }, { target });
          if (!whole) return ownErrors(result);
          return isRecord(result) ? result.errors : result;
        };
        // The delete commits on the daemon; its reply is lost.
        daemonDelete = 'connectionLost';
        const first = await uninstall();
        expect([sender, first]).toEqual([
          sender,
          [expect.objectContaining({ code: 'uninstall_incomplete' })],
        ]);
        expect([sender, await serverExists(), clear.mock.calls]).toEqual([
          sender,
          false,
          [],
        ]);
        // Its sign-ins were taken before the send.
        expect([sender, take.mock.calls.map(([, config]) => config)]).toEqual([
          sender,
          CONFIG_IDS,
        ]);
        take.mockClear();
        expect([sender, receipts()]).toEqual([
          sender,
          [expect.objectContaining({ version: 2 })],
        ]);
        const pending = stored.pendingInstalledItemUninstalls;

        // Down: the core daemon runs the uninstall (CAN-9911 L5), so it
        // refuses as the service's outage before the resume reads or sends
        // anything, and the receipt that still owes the sign-in clear stays.
        daemonDelete = 'run';
        daemonReachable = false;
        sent.length = 0;
        expect(await uninstall()).toEqual([
          {
            target,
            code: 'uninstall_incomplete',
            message:
              "Couldn't reach the app's background service, so nothing was uninstalled. Try again.",
            retryable: true,
          },
        ]);
        expect([sender, ops(), clear.mock.calls, take.mock.calls]).toEqual([
          sender,
          [],
          [],
          [],
        ]);
        expect([sender, stored.pendingInstalledItemUninstalls]).toEqual([
          sender,
          pending,
        ]);

        // The uninstall's daemon up, the MCP route down: the resume refuses
        // as the MCP outage, never in process, and the receipt stays.
        installedItemsReachable = true;
        jest
          .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
          .mockResolvedValueOnce({
            authorityId: 'local-desktop',
            canonicalDataRoot: paths.getDataDir(),
          });
        daemonReachable = false;
        const down = await uninstall();
        installedItemsReachable = undefined;
        expect([sender, down]).toEqual([
          sender,
          [
            {
              target,
              code: 'uninstall_incomplete',
              message: daemonOutageError().message,
              retryable: true,
              serverRemoved: true,
            },
          ],
        ]);
        expect([sender, ops(), clear.mock.calls, take.mock.calls]).toEqual([
          sender,
          [],
          [],
          [],
        ]);
        expect([sender, stored.pendingInstalledItemUninstalls]).toEqual([
          sender,
          pending,
        ]);

        // Back: the resume finds the definition gone, so it takes nothing,
        // deletes against the recorded definition, clears the server's
        // sign-ins server-wide and retires the receipt.
        daemonReachable = true;
        // Reachable again: every error the result carries counts.
        const back = await uninstall(true);
        expect([sender, back ?? []]).toEqual([sender, []]);
        // The handler's admission scope, with the core's context read
        // right before the delete, rides on the delete as its fence.
        expect([sender, ops()]).toEqual([
          sender,
          ['core.workspace.context.get', 'core.catalog.mcpServer.delete'],
        ]);
        expect([
          sender,
          deletes().map(({ params }) => params.scopeFence),
        ]).toEqual([
          sender,
          [
            {
              accountId: null,
              instanceId: CORE_CONTEXT.instanceId,
              accountEpoch: CORE_CONTEXT.accountEpoch,
              revision: mainRevision,
              context: { kind: 'personal' },
            },
          ],
        ]);
        expect([sender, clear.mock.calls.map(([id]) => id)]).toEqual([
          sender,
          [DELETE_ID],
        ]);
        expect([sender, clearConfig.mock.calls, take.mock.calls]).toEqual([
          sender,
          [],
          [],
        ]);
        expect([sender, receipts()]).toEqual([sender, []]);
      }
    } finally {
      stop();
      if (readDefault) read.mockImplementation(readDefault);
      if (updateDefault) update.mockImplementation(updateDefault);
    }
    // 30 s: the first call loads the Installed Items graph cold.
  }, 30_000);

  /**
   * The Installed Items uninstall handler over this file's daemon, as this
   * computer's window (or `sender`) calls it, with preferences kept in memory
   * so a recovery receipt lasts between its writes. `whole` reads every
   * error, for a reachable daemon.
   */
  async function installedItemsUninstall(sender: number = 1): Promise<{
    readonly uninstall: (target: unknown, whole?: boolean) => Promise<unknown>;
    /** Each pending receipt's config refs, as its inventory read named them. */
    readonly receiptConfigIds: () => unknown[];
    /** The saved global selection's device config refs. */
    readonly savedConfigRefs: () => unknown;
    readonly saveConfigRefs: (
      refs: readonly { serverId: string; configId: string }[],
    ) => void;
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
      // As above: an unchanged receipt list keeps its own copy.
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
    // A core synced with main holds main's context revision.
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    coreContextRevision = getWorkspaceContextService().getState().revision;
    return {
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
      saveConfigRefs: (refs) => {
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
          // A delete whose reply is lost leaves a saved recovery receipt.
          daemonDelete = 'connectionLost';
          expect([sender, await items.uninstall(target)]).toEqual([
            sender,
            [expect.objectContaining({ code: 'uninstall_incomplete' })],
          ]);
          const receipts = items.receiptConfigIds();
          expect([sender, receipts]).toEqual([sender, [CONFIG_IDS]]);
          daemonDelete = 'run';
          daemonReachable = false;
          take.mockClear();
          clear.mockClear();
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
          ).rejects.toThrow("Couldn't reach the app's background service");
          // No second, ordinary delete, and nothing about the sign-ins moved.
          expect([sender, deleteServer.mock.calls]).toEqual([sender, []]);
          expect([sender, take.mock.calls, clear.mock.calls]).toEqual([
            sender,
            [],
            [],
          ]);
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

  it("Installed Items: an uninstall the core's scope fence refuses at its commit changes nothing: the sign-ins it took before the send are stored again and it keeps no receipt, so once the server is edited a retry removes it", async () => {
    removalFlow = true;
    const items = await installedItemsUninstall();
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    const tokens = await realSignIns();
    try {
      await seedServer();
      // A switch lands while the delete waits for the core's disk lock.
      let whileDeleting: unknown;
      const run = daemon.instruction.getMockImplementation();
      daemon.instruction.mockImplementationOnce(async (op, params) => {
        whileDeleting = await tokens.stored();
        if (!run) throw new Error('no daemon');
        return run(op, params);
      });
      scopeHoldsAtCommit = (): boolean => false;
      expect(await items.uninstall(target)).toEqual([
        {
          target,
          code: 'uninstall_incomplete',
          message:
            'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.',
          retryable: true,
        },
      ]);
      expect(ops()).toEqual([
        'core.catalog.mcpServer.delete.plan',
        'core.workspace.context.get',
        'core.catalog.mcpServer.delete',
      ]);
      expect([await serverExists(), clear.mock.calls]).toEqual([true, []]);
      // Taken while the delete was in flight, then stored again.
      expect(whileDeleting).toEqual(signedOut(tokens.seeded));
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([]);

      // The person edits the server, so its definition is another file; the
      // scope holds again. A kept receipt would pin the old definition.
      await seedServer(DELETE_ID, [...CONFIG_IDS, 'c3']);
      scopeHoldsAtCommit = (): boolean => true;
      sent.length = 0;
      expect(await items.uninstall(target, true)).toEqual([]);
      expect(ops()).toEqual([
        'core.catalog.mcpServer.delete.plan',
        'core.workspace.context.get',
        'core.catalog.mcpServer.delete',
      ]);
      expect(await serverExists()).toBe(false);
      expect(clear.mock.calls.map(([id]) => id)).toEqual([DELETE_ID]);
      expect(await tokens.stored()).toEqual(signedOut(tokens.seeded));
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
      await tokens.dispose();
    }
    // 30 s: the first call loads the Installed Items graph cold.
  }, 30_000);

  it("Installed Items: an agent's uninstall whose calling project moves to an organization while its delete waits for the core's disk lock changes nothing: the core's owner fence refuses, the sign-ins it took are stored again and its receipt stays for a retry; a revision-2 core can't fence the owner, so it refuses an agent's fresh uninstall or resume as the outage, sending nothing and keeping the server, its sign-ins and any receipt", async () => {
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
    // An agent in the project, its uninstall approved by its host.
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
      // A core that serves only revision 2 can't check the owner at its
      // commit, so the agent's uninstall refuses as the outage, unsent.
      deleteRevision = 2;
      take.mockClear();
      const outage = [
        {
          target,
          code: 'uninstall_incomplete',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          retryable: true,
        },
      ];
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual(outage);
      expect(ops()).toEqual([]);
      expect([await serverExists(), take.mock.calls]).toEqual([true, []]);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([]);

      // The sidebar moves the project while the delete waits for the lock.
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
      // Main's own checks after the refusal see the move too, so the
      // uninstall's refresh refuses as well.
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
      expect([await serverExists(), clear.mock.calls]).toEqual([true, []]);
      // Taken while the delete was in flight, then stored again.
      expect(whileDeleting).toEqual(signedOut(tokens.seeded));
      expect(await tokens.stored()).toEqual(tokens.seeded);
      // Its receipt stays: the caller lost its authority with the move, and
      // only a caller whose authority still holds drops a fresh receipt.
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      // Back in Personal, the retry resumes that receipt. A revision-2 core
      // refuses it unsent too, and the receipt stays.
      await recordOwner();
      deleteRevision = 2;
      sent.length = 0;
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual(outage);
      expect(ops()).toEqual([]);
      expect(await serverExists()).toBe(true);
      expect(await tokens.stored()).toEqual(tokens.seeded);
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      // An updated core finishes the resume.
      deleteRevision = 3;
      expect(ownErrors(await port.uninstall({ target }, call))).toEqual([]);
      expect(deletes().map(({ params }) => params.revision)).toEqual([3]);
      expect(fenceProjects()).toEqual([
        { projectId, owner: { kind: 'personal' } },
      ]);
      expect(await serverExists()).toBe(false);
      expect(await tokens.stored()).toEqual(signedOut(tokens.seeded));
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
      await tokens.dispose();
      await rm(dirname(manifestPath), { recursive: true, force: true });
    }
    // 30 s: the first call loads the Installed Items graph cold.
  }, 30_000);

  it.each([
    ['a sign-in take', 'take'],
    ["its delete's last check before the send", 'delete'],
  ] as const)(
    'Installed Items: an uninstall whose scope check fails once in %s, after it recorded its receipt, sends no delete, stores its sign-ins again and keeps no receipt, so once the server is edited a retry removes it',
    async (_where, trigger) => {
      removalFlow = true;
      const items = await installedItemsUninstall();
      const target = { kind: 'mcp-server', serverId: DELETE_ID };
      const tokens = await realSignIns();
      const { getWorkspaceContextService } =
        await import('../lib/workspace-context-service');
      const workspace = getWorkspaceContextService();
      const whenIdle = workspace.whenIdle.bind(workspace);
      let armed = false;
      if (trigger === 'take') {
        // The takes start once the planned definition's configs are read.
        const readConfigIds =
          mcpConfigRepository.readPlannedDefinitionConfigIds.bind(
            mcpConfigRepository,
          );
        jest
          .spyOn(mcpConfigRepository, 'readPlannedDefinitionConfigIds')
          .mockImplementation(async (...args) => {
            const read = await readConfigIds(...args);
            armed = true;
            return read;
          });
      }
      // A transient failure, such as the project owner's lookup, once.
      let failures = 0;
      jest.spyOn(workspace, 'whenIdle').mockImplementation(() => {
        // The delete's last check runs once its context read was sent.
        if (trigger === 'delete') armed = ops().length === 2;
        if (!armed || failures > 0) return whenIdle();
        failures += 1;
        return Promise.reject(new Error('project owner lookup failed'));
      });
      try {
        await seedServer();
        expect(await items.uninstall(target)).toEqual([
          expect.objectContaining({ target, retryable: true }),
        ]);
        expect([failures, ops()]).toEqual([
          1,
          trigger === 'take'
            ? ['core.catalog.mcpServer.delete.plan']
            : [
                'core.catalog.mcpServer.delete.plan',
                'core.workspace.context.get',
              ],
        ]);
        expect([await serverExists(), clear.mock.calls]).toEqual([true, []]);
        expect(await tokens.stored()).toEqual(tokens.seeded);
        expect(items.receiptConfigIds()).toEqual([]);

        // The person edits the server, so its definition is another file. A
        // kept receipt would pin the old definition and refuse the retry.
        await seedServer(DELETE_ID, [...CONFIG_IDS, 'c3']);
        sent.length = 0;
        expect(await items.uninstall(target, true)).toEqual([]);
        expect(ops()).toEqual([
          'core.catalog.mcpServer.delete.plan',
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ]);
        expect(await serverExists()).toBe(false);
        expect(await tokens.stored()).toEqual(signedOut(tokens.seeded));
        expect(items.receiptConfigIds()).toEqual([]);
      } finally {
        items.stop();
        await tokens.dispose();
      }
    },
    // 30 s: the first call loads the Installed Items graph cold.
    30_000,
  );

  it("Installed Items: a 32-hex server's uninstall takes, before its delete, the sign-ins of the definition it removes, a config saved after the inventory read included, so a lost delete reply leaves none, and its resume takes nothing more", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const target = { kind: 'mcp-server', serverId: sharedId };
    const items = await installedItemsUninstall();
    const takes = trackTakes();
    try {
      await seedServer(sharedId);
      // A save adds c3 after the uninstall reads its inventory, before it
      // takes the server lease and plans.
      afterIndexListing = (): Promise<void> =>
        seedServer(sharedId, [...CONFIG_IDS, 'c3']);
      // The delete commits on the daemon; its reply is lost.
      daemonDelete = 'connectionLost';
      expect(await items.uninstall(target)).toEqual([
        expect.objectContaining({ code: 'uninstall_incomplete' }),
      ]);
      expect(afterIndexListing).toBeNull();
      expect(await serverExists(sharedId)).toBe(false);
      expect(
        take.mock.calls.map(([server, config]) => [server, config]),
      ).toEqual([...CONFIG_IDS, 'c3'].map((configId) => [sharedId, configId]));
      expect(takes.takenAfter).toEqual(
        [...CONFIG_IDS, 'c3'].map(() => ['core.catalog.mcpServer.delete.plan']),
      );
      expect([takes.restored, takes.discarded]).toEqual([
        [],
        [...CONFIG_IDS, 'c3'],
      ]);
      expect(items.receiptConfigIds()).toEqual([CONFIG_IDS]);

      // The resume finds the definition gone: nothing more to take or clear,
      // and the receipt retires.
      daemonDelete = 'run';
      sent.length = 0;
      take.mockClear();
      expect(await items.uninstall(target, true)).toEqual([]);
      expect([
        take.mock.calls,
        clear.mock.calls,
        clearConfig.mock.calls,
      ]).toEqual([[], [], []]);
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
    }
  }, 30_000);

  it("Installed Items: an uninstall that can't read the planned definition's config ids or finds another definition there takes nothing, sends no delete and keeps no receipt, and a retry takes exactly the ids its delete removes; one that finds it gone takes its index row's sign-ins and deletes, pruning its receipt's saved selections, unless that index can't be read", async () => {
    removalFlow = true;
    const sharedId = '5ca1ab1e0123456789abcdef01234567';
    const target = { kind: 'mcp-server', serverId: sharedId };
    const items = await installedItemsUninstall();
    const readIds =
      mcpConfigRepository.readPlannedDefinitionConfigIds.bind(
        mcpConfigRepository,
      );
    try {
      for (const read of ['unreadable', 'changed'] as const) {
        await seedServer(sharedId);
        sent.length = 0;
        take.mockClear();
        const ids = read === 'changed' ? [...CONFIG_IDS, 'c3'] : CONFIG_IDS;
        jest
          .spyOn(mcpConfigRepository, 'readPlannedDefinitionConfigIds')
          .mockImplementationOnce(async (id, expected) => {
            if (read === 'unreadable') return { kind: 'unknown' };
            // A write lands between the plan and the read.
            await seedServer(sharedId, ids);
            return readIds(id, expected);
          });
        expect([read, await items.uninstall(target)]).toEqual([
          read,
          [expect.objectContaining({ code: 'uninstall_incomplete' })],
        ]);
        expect([read, ops(), items.receiptConfigIds()]).toEqual([
          read,
          ['core.catalog.mcpServer.delete.plan'],
          [],
        ]);
        expect([read, await serverExists(sharedId), take.mock.calls]).toEqual([
          read,
          true,
          [],
        ]);

        // A retry plans the current definition and takes its configs.
        sent.length = 0;
        expect([read, await items.uninstall(target, true)]).toEqual([read, []]);
        expect([read, ops()]).toEqual([
          read,
          [
            'core.catalog.mcpServer.delete.plan',
            'core.workspace.context.get',
            'core.catalog.mcpServer.delete',
          ],
        ]);
        expect([
          read,
          take.mock.calls.map(([server, config]) => [server, config]),
        ]).toEqual([read, ids.map((configId) => [sharedId, configId])]);
        expect([
          read,
          await serverExists(sharedId),
          items.receiptConfigIds(),
        ]).toEqual([read, false, []]);
      }

      // A definition removed between the plan and the take whose index can't
      // be read: its row's config ids are unknown, so nothing is taken or
      // sent and the fresh receipt goes.
      await seedServer(sharedId);
      sent.length = 0;
      take.mockClear();
      const readDisk = mcpConfigDisk.readFile.bind(mcpConfigDisk);
      let failIndexRead = false;
      const indexRead = jest
        .spyOn(mcpConfigDisk, 'readFile')
        .mockImplementation((path, encoding) => {
          if (!failIndexRead || path !== getMcpServersIndexFilePath())
            return readDisk(path, encoding);
          failIndexRead = false;
          return Promise.reject(
            Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            }),
          );
        });
      const vanishAfterPlan = (indexUnreadable: boolean): void => {
        jest
          .spyOn(mcpConfigRepository, 'readPlannedDefinitionConfigIds')
          .mockImplementationOnce(async (id, expected) => {
            await unlinkFile(serverPath(sharedId));
            const read = await readIds(id, expected);
            // The uninstall's next read is the index row's.
            failIndexRead = indexUnreadable;
            return read;
          });
      };
      vanishAfterPlan(true);
      try {
        expect(await items.uninstall(target)).toEqual([
          expect.objectContaining({ code: 'uninstall_incomplete' }),
        ]);
      } finally {
        indexRead.mockRestore();
      }
      expect([
        failIndexRead,
        ops(),
        take.mock.calls,
        items.receiptConfigIds(),
      ]).toEqual([false, ['core.catalog.mcpServer.delete.plan'], [], []]);
      expect(
        (await mcpConfigRepository.readIndex()).servers.map(({ id }) => id),
      ).toContain(sharedId);

      // Readable, the index row names the configs the in-process removal
      // clears, so the uninstall takes their sign-ins and its planned delete
      // drops the leftover row. The receipt saved before the plan prunes its
      // configs' saved selections, keeping another server's.
      const otherRef = { serverId: OTHER_SIGN_IN_ID, configId: 'c1' };
      await seedServer(sharedId);
      items.saveConfigRefs([
        ...CONFIG_IDS.map((configId) => ({ serverId: sharedId, configId })),
        otherRef,
      ]);
      sent.length = 0;
      take.mockClear();
      vanishAfterPlan(false);
      expect(await items.uninstall(target, true)).toEqual([]);
      expect([
        ops(),
        take.mock.calls.map(([server, config]) => [server, config]),
        items.receiptConfigIds(),
        items.savedConfigRefs(),
      ]).toEqual([
        [
          'core.catalog.mcpServer.delete.plan',
          'core.workspace.context.get',
          'core.catalog.mcpServer.delete',
        ],
        CONFIG_IDS.map((configId) => [sharedId, configId]),
        [],
        [otherRef],
      ]);
      expect(
        (await mcpConfigRepository.readIndex()).servers.map(({ id }) => id),
      ).not.toContain(sharedId);
    } finally {
      items.stop();
    }
  }, 30_000);

  it('Installed Items: a Remote Control uninstall on a daemon without delete revision 2 is not offered under its held plugin mutation ticket: nothing is taken, sent or removed and no receipt is kept (CAN-10242 W2b)', async () => {
    removalFlow = true;
    // The harness grants the plugin mutation ticket: a real revision-1
    // daemon predates that operation (CAN-9911), so its ticket refuses first.
    deleteRevision = 1;
    const target = { kind: 'mcp-server', serverId: DELETE_ID };
    const items = await installedItemsUninstall(CONTROLLER_SENDER);
    try {
      await seedServer();
      // The not-offered refusal crosses to the core with its repair step.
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
      expect(take).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(items.receiptConfigIds()).toEqual([]);
    } finally {
      items.stop();
    }
  }, 30_000);

  /**
   * CAN-10575: a reference retire (`mcp-servers:rewrite-refs` with `retire`)
   * removes the device server on core-daemon through the uninstall flow.
   * Under the server lease it plans, moves the references, checks the
   * fingerprint again, records an unscoped cleanup entry with no refs and the
   * planned leaf, takes that definition's sign-ins, deletes only that
   * definition, clears server-wide (never for a 32-hex id) and drops the
   * entry. With the definition gone and only that entry left, a re-send
   * resumes. Once the references moved, any failure is `retirementFailed`.
   */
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
    /** Preferences, kept in memory between the retire's saves. */
    let stored: PreferencesData;
    /** Each saved list of pending uninstalls, in order. */
    const saves: unknown[] = [];
    /** How many of the next preference saves reject. */
    let refuseSaves = 0;
    /**
     * The next save first runs its updater against no pending uninstalls, as
     * the store may run an updater again on the latest preferences.
     */
    let rerunNextUpdater = false;
    let restorePreferences = (): void => undefined;
    /** Each retire step, labelled with the daemon steps sent before it. */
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
      take.mockImplementation((_serverId, configId) => {
        mark(`take ${configId}`);
        return Promise.resolve(restorable);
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
        // As above: an unchanged receipt list keeps its own copy.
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

    /** As the window does: the server in the daemon's `get` reply it saw. */
    const fingerprintOf = async (id: string): Promise<string> =>
      stableStringify(
        (
          await handlers().queries['core.catalog.mcpServer.get'](
            { serverId: id },
            handlerContext,
          )
        ).server,
      );
    /** A retire of `id`, fingerprinting the definition as it is now. */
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
    /** A re-send after the definition is gone: its fingerprint is stale. */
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
    /** A refusal that names no outcome code: the service's outage. */
    const expectOutage = (outcome: RefRewriteOutcome): void => {
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a refused retire');
      expect(outcome.error.code).toBeUndefined();
      expect(readErrorClassification(outcome.legacyError)?.code).toBe(
        'external.service_unavailable',
      );
    };
    /**
     * A daemon that doesn't offer the removal (no delete revision 2 or
     * `delete.plan`, or a declined plan): refused before any reference
     * moves, never in process (CAN-10242 W2b).
     */
    const expectNotOffered = (outcome: RefRewriteOutcome): void => {
      if (outcome.ok || !('legacyError' in outcome))
        throw new Error('expected a refused retire');
      expect(outcome.error.code).toBeUndefined();
      expect(readErrorClassification(outcome.legacyError)?.code).toBe(
        'external.background_service_unavailable',
      );
    };
    /** A retire whose delete committed with its reply lost: the entry stays. */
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

    it('plans, moves the references, checks the fingerprint, records an unscoped entry with no refs, takes the planned sign-ins, deletes only that definition, clears server-wide and drops the entry', async () => {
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
        'take c1 after plan',
        'take c2 after plan',
        'save 0 after plan,delete',
      ]);
      const entry = retireEntry(source);
      expect(saves).toEqual([[entry], []]);
      // Installed Items compares targets as JSON.
      expect(JSON.stringify(saves[0])).toBe(JSON.stringify([entry]));
      expect(deletes().map(({ params }) => params)).toEqual([
        { serverId: DELETE_ID, revision: 2, precondition: { source } },
      ]);
      expect(clear.mock.calls.map(([id]) => id)).toEqual([DELETE_ID]);
      expect(clearConfig).not.toHaveBeenCalled();
      expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
      expect([await serverExists(), pending()]).toEqual([false, []]);
    });

    it('a recheck the daemon refuses after the references moved is retirementFailed, not changed, and records, takes or deletes nothing (CAN-10797)', async () => {
      await seedServer();
      const request = await retireRequest();
      const plan = daemon.query.getMockImplementation();
      let gets = 0;
      daemon.query.mockImplementation(async (op, params, reconnected) => {
        if (!plan) throw new Error('no daemon');
        // The guard's read is the first `get`, the recheck the second.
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
      expect(clear).not.toHaveBeenCalled();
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

    it('a plan the daemon refuses moves no reference and records, takes or deletes nothing; a plan that finds the definition gone answers changed', async () => {
      await seedServer();
      const request = await retireRequest();
      // A definition with no index: the daemon's plan refuses it.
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
      expect([ops(), rewrite.mock.calls, take.mock.calls, saves]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
        [],
        [],
        [],
      ]);
      expect(await serverExists()).toBe(true);

      // Gone between the fingerprint check and the plan.
      await seedServer();
      sent.length = 0;
      const plan = daemon.query.getMockImplementation();
      // The guard's own `get` reads first; the definition goes at the plan.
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
      expect([ops(), rewrite.mock.calls, take.mock.calls, saves]).toEqual([
        ['core.catalog.mcpServer.delete.plan'],
        [],
        [],
        [],
      ]);
    });

    it('a definition that changed while the references moved answers changed with the moved references: nothing is recorded, taken or deleted', async () => {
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
      expect([ops(), take.mock.calls, saves]).toEqual([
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
      expect(clear.mock.calls.map(([id]) => id)).toEqual([DELETE_ID]);
    });

    it('a delete that changed nothing after the entry was recorded (a failed take, a replaced definition) is retirementFailed: its takes are stored again and its entry dropped, and a re-send retires the server', async () => {
      await seedServer();
      const takes = trackTakes();
      const tracked = take.getMockImplementation();
      if (!tracked) throw new Error('no take');
      take
        .mockImplementationOnce(tracked)
        .mockRejectedValueOnce(new Error('token store locked'));
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toMatchObject(retirementFailed);
      expect([deletes(), takes.restored, saves.length, pending()]).toEqual([
        [],
        ['c1'],
        2,
        [],
      ]);

      // The definition is saved again, unchanged, while the delete waits:
      // the daemon refuses the planned leaf (source_changed).
      sent.length = 0;
      saves.length = 0;
      takes.restored.length = 0;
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
      expect([
        deletes().length,
        takes.restored,
        saves.length,
        pending(),
      ]).toEqual([1, CONFIG_IDS, 2, []]);
      expect(clear).not.toHaveBeenCalled();
      expect(await serverExists()).toBe(true);

      // Same fingerprint, another leaf: the re-send retires it fresh.
      await expect(rewriteMcpServerRefsOutcome(request)).resolves.toEqual(
        removed,
      );
      expect([await serverExists(), pending()]).toEqual([false, []]);
    });

    it('a session that closes during the rewrite refuses the delete unsent: retirementFailed, never removalRefused, with its takes stored again and no entry left', async () => {
      await seedServer();
      const takes = trackTakes();
      rewrite.mockImplementationOnce(() => {
        sessionClosure.abort();
        return Promise.resolve(MOVED);
      });
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toMatchObject(retirementFailed);
      expect([deletes(), takes.restored, pending()]).toEqual([
        [],
        CONFIG_IDS,
        [],
      ]);
      expect(await serverExists()).toBe(true);
    });

    it('a delete whose reply is lost after it committed keeps the entry with no sign-in left usable; a re-send resumes for a UUID, a non-UUID hex and a 32-hex id: it moves the references again, deletes the recorded leaf, clears server-wide except for a 32-hex id, whose plugin sign-in survives, and drops the entry', async () => {
      for (const id of [
        DELETE_ID,
        'c0ffee',
        'c0ffee00c0ffee00c0ffee00c0ffee00',
      ]) {
        sent.length = 0;
        clear.mockClear();
        rewrite.mockClear();
        await seedServer(id);
        // `p1` stands for an installed plugin's sign-in under a 32-hex id.
        const tokens = await realSignIns(id, [...CONFIG_IDS, 'p1']);
        try {
          const source = await leaveRetireEntry(id);
          const left = Object.fromEntries(
            Object.entries(tokens.seeded).filter(
              ([key]) =>
                !CONFIG_IDS.some((configId) => key === `${id}:${configId}`),
            ),
          );
          expect([id, await tokens.stored(), clear.mock.calls]).toEqual([
            id,
            left,
            [],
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
          expect([id, clear.mock.calls.map(([server]) => server)]).toEqual([
            id,
            id.length === 32 ? [] : [id],
          ]);
          // Only a 32-hex id keeps `p1`; the other server's sign-in stays.
          expect([id, await tokens.stored(), pending()]).toEqual([
            id,
            id.length === 32 ? left : signedOut(tokens.seeded, id),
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
      // Adopted, never recorded twice; dropped once the delete confirmed.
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
      clear.mockClear();
      sent.length = 0;
      // Saved again once the resume's take found the recorded one gone.
      const readPlanned =
        mcpConfigRepository.readPlannedDefinitionConfigIds.bind(
          mcpConfigRepository,
        );
      jest
        .spyOn(mcpConfigRepository, 'readPlannedDefinitionConfigIds')
        .mockImplementationOnce(async (...args) => {
          const read = await readPlanned(...args);
          await seedServer();
          return read;
        });
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual({ ok: true, value: { ...MOVED, retired: 'changed' } });
      expect([deletes().length, clear.mock.calls, pending()]).toEqual([
        1,
        [],
        [],
      ]);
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
        // Only the updater's last run, which finds the other entry, counts.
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
        expect([sent, rewrite.mock.calls, take.mock.calls, pending()]).toEqual([
          [],
          [],
          [],
          [],
        ]);
        expect(await serverExists()).toBe(true);

        // The daemon goes down right after the check's index read.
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
            take.mock.calls,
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
      take.mockClear();
      deleteRevision = 1;
      expectNotOffered(await rewriteMcpServerRefsOutcome(resendRequest()));
      expect([
        sent,
        rewrite.mock.calls,
        take.mock.calls,
        saves,
        pending(),
      ]).toEqual([[], [], [], [], [entry]]);

      // Other servers, so the resume's entry stays out of their way.
      for (const [fresh, declines] of [
        ['c0ffee', false],
        ['decaf', true],
      ] as const) {
        deleteRevision = declines ? 2 : 1;
        daemonPlan = declines ? 'declined' : 'run';
        await seedServer(fresh);
        sent.length = 0;
        rewrite.mockClear();
        take.mockClear();
        expectNotOffered(
          await rewriteMcpServerRefsOutcome(await retireRequest(fresh)),
        );
        expect([
          sent.map(({ op }) => op),
          rewrite.mock.calls.length,
          take.mock.calls,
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
        expect([attempt, sent, clear.mock.calls, pending()]).toEqual([
          attempt,
          [],
          [],
          [entry],
        ]);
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
      // The record saves; the drop after the delete does not.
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
      clear.mockClear();
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual(removed);
      expect([clear.mock.calls.map(([id]) => id), pending()]).toEqual([
        [DELETE_ID],
        [],
      ]);
    });

    it('a server-wide clear that fails after the confirmed delete, or an unlink the daemon fails, is retirementFailed with the entry kept; a re-send finishes it', async () => {
      await seedServer();
      const source = await sourceOf();
      clear.mockRejectedValueOnce(new Error('token store locked'));
      await expect(
        rewriteMcpServerRefsOutcome(await retireRequest()),
      ).resolves.toMatchObject(retirementFailed);
      expect([await serverExists(), pending()]).toEqual([
        false,
        [retireEntry(source)],
      ]);
      await expect(
        rewriteMcpServerRefsOutcome(resendRequest()),
      ).resolves.toEqual(removed);
      expect(pending()).toEqual([]);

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

    /** Installed Items' uninstall handler, over this describe's preferences. */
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
      // A core synced with main holds main's context revision.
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
        expect([
          clear.mock.calls.map(([id]) => id),
          rewrite.mock.calls,
          pending(),
        ]).toEqual([[DELETE_ID], [], []]);
      } finally {
        items.stop();
      }
      // 30 s: the first call loads the Installed Items graph cold.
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
