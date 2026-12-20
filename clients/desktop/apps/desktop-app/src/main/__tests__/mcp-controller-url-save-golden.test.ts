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
  readMcpAccountIndexEntry: (): Promise<undefined> =>
    Promise.resolve(undefined),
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
  updatePreferencesFile: (
    updater: (stored: object) => Promise<object>,
  ): Promise<object> => updater({}),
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
// Installed Items lists device MCP configs past an empty plugin catalog.
jest.mock('../plugins/plugin-service', () => ({
  loadMarketplacesCacheOnly: (): Promise<unknown> =>
    Promise.resolve({ success: true, data: { marketplaces: [] } }),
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
  writeMcpToolsCacheEntry: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../mcp/connection-status', () => ({
  getMcpServerHealth: jest.fn(),
  getMcpServerHealthGeneration: (): number => 0,
  recordMcpServerHealth: (): boolean => false,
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
import { ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED } from '@canopy/protocol/mcp-servers';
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
import { loadMcpServerIndexInDaemon } from '../lib/daemon-mcp-server-route';
import * as appErrorPolicy from '../ipc/app-error-policy';
import { toIpcRejection } from '../ipc/app-error-rejection';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import * as paths from '../lib/paths';
import { getMcpServerFilePath } from '../lib/paths';
import { CONTROLLER_SERVER_URL_CHANGED } from '../mcp/server-secret-view';
import { controllerCredentialFreeUrl } from '../remote-control/host/controller-remote-urls';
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

beforeAll(() => {
  registerMcpServerHandlers(() => null);
});

import type * as AtomicNodeFs from 'node:fs';
import type * as AtomicConfigRepository from '../mcp/config-repository';
import type * as AtomicRenameWithRetry from '@canopy/desktop-shared/node/lib/rename-with-retry';

/**
 * CAN-4486: the MCP server definitions and the index are replaced by renaming
 * a finished temporary file over them. A crash after a file is written but
 * before it is published leaves the previous file intact, and nothing ever
 * writes the target path itself. The temporary file is dot-prefixed beside
 * its target, so a leftover is no server definition to the orphan check.
 * Production publishes through renameWithRetry, so a Windows sharing
 * violation on the target is retried instead of failing the save. A file is
 * published only while its writer's admission still holds: the check runs
 * again after staging and before every retry of the rename.
 */
describe('MCP config publication by rename (CAN-4486)', () => {
  const { promises: fs } = jest.requireActual<typeof AtomicNodeFs>('node:fs');
  const { McpConfigRepository, mcpConfigDisk } = jest.requireActual<
    typeof AtomicConfigRepository
  >('../mcp/config-repository');
  const { renameWithRetry } = jest.requireActual<typeof AtomicRenameWithRetry>(
    '@canopy/desktop-shared/node/lib/rename-with-retry',
  );
  type McpConfigRepository = AtomicConfigRepository.McpConfigRepository;
  type Disk = ConstructorParameters<typeof McpConfigRepository>[1];
  type Prepared = ReturnType<Parameters<McpConfigRepository['save']>[1]>;
  type McpServerData = Prepared['server'];
  type McpServerIndexEntry = Prepared['entry'];

  const serverId = 'a1';
  const otherId = 'b2';
  const timestamp = '2026-12-04T00:00:00.000Z';
  const server = (name: string, id = serverId): McpServerData => ({
    definition: {
      id,
      name,
      description: '',
      type: 'http',
      url: 'https://example.test/mcp',
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    configs: [
      {
        id: 'c1',
        name: 'Default',
        description: '',
        enabled: true,
        envVars: {},
        extraArgs: [],
        extraHeaders: {},
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
  });
  const entry = (name: string, id = serverId): McpServerIndexEntry => ({
    id,
    name,
    description: '',
    type: 'http',
    updatedAt: timestamp,
    configs: [{ id: 'c1', name: 'Default', enabled: true }],
  });

  let root: string;
  let servers: string;
  let indexPath: string;
  const serverPath = (id: string): string => join(servers, `server-${id}.json`);

  function repositoryWith(disk: Partial<Disk> = {}): McpConfigRepository {
    return new McpConfigRepository(
      { index: (): string => indexPath, server: serverPath },
      { ...fs, ...disk },
    );
  }

  async function seed(): Promise<{ server: string; index: string }> {
    const files = {
      server: JSON.stringify({ version: 1, server: server('Before') }),
      index: JSON.stringify({ version: 1, servers: [entry('Before')] }),
    };
    await fs.writeFile(serverPath(serverId), files.server);
    await fs.writeFile(indexPath, files.index);
    return files;
  }

  async function leftovers(): Promise<string[]> {
    return (await fs.readdir(servers)).filter((name) => name.startsWith('.'));
  }

  const save = (repository: McpConfigRepository): Promise<unknown> =>
    repository.save(serverId, () => ({
      server: server('After'),
      entry: entry('After'),
    }));

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'can-4486-atomic-'));
    servers = join(root, 'mcp-servers');
    indexPath = join(servers, 'index.json');
    await fs.mkdir(servers);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('a crash before the index is published leaves the previous index', async () => {
    const before = await seed();
    const crash = new Error('crashed before the index rename');
    const repository = repositoryWith({
      rename: (...args: Parameters<typeof fs.rename>): Promise<void> =>
        args[1] === indexPath ? Promise.reject(crash) : fs.rename(...args),
    });

    await expect(save(repository)).rejects.toBe(crash);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(before.index);
    expect(await leftovers()).toEqual([]);
  });

  it('a crash before the definition is published leaves both previous files', async () => {
    const before = await seed();
    const crash = new Error('crashed before the definition rename');
    const repository = repositoryWith({
      rename: (...args: Parameters<typeof fs.rename>): Promise<void> =>
        args[1] === serverPath(serverId)
          ? Promise.reject(crash)
          : fs.rename(...args),
    });

    await expect(save(repository)).rejects.toBe(crash);
    expect(await fs.readFile(serverPath(serverId), 'utf8')).toBe(before.server);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(before.index);
    expect(await leftovers()).toEqual([]);
  });

  it('a save publishes each file by rename and never writes a target path', async () => {
    await seed();
    const written: string[] = [];
    const renamed: string[] = [];
    const repository = repositoryWith({
      writeFile: (...args: Parameters<typeof fs.writeFile>): Promise<void> => {
        if (typeof args[0] === 'string') written.push(args[0]);
        return fs.writeFile(...args);
      },
      rename: (...args: Parameters<typeof fs.rename>): Promise<void> => {
        renamed.push(String(args[1]));
        return fs.rename(...args);
      },
    });

    await save(repository);
    expect(written).not.toContain(serverPath(serverId));
    expect(written).not.toContain(indexPath);
    expect(renamed).toEqual([serverPath(serverId), indexPath]);
    expect(
      JSON.parse(await fs.readFile(indexPath, 'utf8')) as unknown,
    ).toMatchObject({ servers: [{ id: serverId, name: 'After' }] });
    expect(await leftovers()).toEqual([]);
  });

  it('a temporary file a crash left behind is no server definition', async () => {
    await fs.writeFile(
      join(servers, `.server-${otherId}.json.4242.tmp`),
      JSON.stringify({ version: 1, server: server('Torn', otherId) }),
    );

    await save(repositoryWith());
    expect(
      JSON.parse(await fs.readFile(indexPath, 'utf8')) as unknown,
    ).toMatchObject({ servers: [{ id: serverId }] });
  });

  it('production publishes by renameWithRetry, never a bare rename', () => {
    expect(mcpConfigDisk.rename).toBe(renameWithRetry);
  });

  class StaleAdmissionError extends Error {}

  /** Passes `freshCalls` checks, then refuses every later one as stale. */
  function admissionGoingStaleAfter(freshCalls: number): () => Promise<void> {
    let calls = 0;
    return () => {
      calls += 1;
      return calls > freshCalls
        ? Promise.reject(new StaleAdmissionError('admission went stale'))
        : Promise.resolve();
    };
  }

  it('admission that goes stale while the definition is staged publishes nothing', async () => {
    const before = await seed();
    const renamed: string[] = [];
    const repository = repositoryWith({
      rename: (...args: Parameters<typeof fs.rename>): Promise<void> => {
        renamed.push(String(args[1]));
        return fs.rename(...args);
      },
    });

    await expect(
      repository.save(
        serverId,
        () => ({ server: server('After'), entry: entry('After') }),
        admissionGoingStaleAfter(1),
      ),
    ).rejects.toBeInstanceOf(StaleAdmissionError);
    expect(renamed).toEqual([]);
    expect(await fs.readFile(serverPath(serverId), 'utf8')).toBe(before.server);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(before.index);
    expect(await leftovers()).toEqual([]);
  });

  it('admission that goes stale before a rename retry publishes nothing', async () => {
    const before = await seed();
    const repository = repositoryWith({
      // One sharing violation, then the retry: its fence runs before the attempt.
      rename: async (
        source: string,
        target: string,
        options?: { beforeRetry?: () => void | Promise<void> },
      ): Promise<void> => {
        await options?.beforeRetry?.();
        await fs.rename(source, target);
      },
    });

    await expect(
      repository.save(
        serverId,
        () => ({ server: server('After'), entry: entry('After') }),
        admissionGoingStaleAfter(2),
      ),
    ).rejects.toBeInstanceOf(StaleAdmissionError);
    expect(await fs.readFile(serverPath(serverId), 'utf8')).toBe(before.server);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(before.index);
    expect(await leftovers()).toEqual([]);
  });
});

describe("a saved MCP server's URLs a paired controller sends back (CAN-7082)", () => {
  let current: Harness | null = null;
  let spies: jest.SpyInstance[] = [];
  beforeEach(async () => {
    logged.length = 0;
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      jest.spyOn(console, name).mockImplementation(() => undefined),
    );
    await writeStored(storedFile(STORED));
    current = await harness();
  });
  afterEach(() => {
    current?.close();
    current = null;
    for (const spy of spies) spy.mockRestore();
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

  it('keeps every stored URL byte for byte when the controller saves the server back unchanged', async () => {
    const view = await loaded();
    expect(record(view, 'definition')).toMatchObject({
      url: 'https://mcp.example.invalid:8443/mcp?ref=main',
      oauth: {
        authorizationUrl: 'https://auth.example.invalid/authorize',
        tokenUrl: 'https://auth.example.invalid/token',
      },
    });
    const saved = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [view]);
    expect(JSON.stringify(saved)).not.toMatch(SECRETS);
    expect(await readStored()).toMatchObject({
      url: STORED.url,
      headers: { Authorization: 'Bearer h3ader' },
      oauth: {
        authorizationUrl: STORED.authorizationUrl,
        tokenUrl: STORED.tokenUrl,
      },
    });
  });

  it('refuses a changed URL or endpoint, leaving the stored server as it was, with no credential in the error or logs', async () => {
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
    for (const [field, sent] of changes) {
      const error = await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
        await loaded((definition) =>
          field === 'url'
            ? { ...definition, url: sent }
            : {
                ...definition,
                oauth: { ...record(definition, 'oauth'), [field]: sent },
              },
        ),
      ]).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe(CONTROLLER_SERVER_URL_CHANGED);
      for (const text of [message, String(error), JSON.stringify(error)]) {
        expect(text).not.toMatch(SECRETS);
        for (const piece of [...pieces(sent), ...storedPieces])
          expect(text).not.toContain(piece);
      }
      expect(await readStored()).toEqual(storedFile(STORED).server.definition);
    }
    expect(everythingLogged()).not.toMatch(SECRETS);
  });

  it('stores a URL whose credential the controller typed exactly as sent', async () => {
    const url = 'https://other.example.invalid/mcp?token=n3w';
    // A new destination takes its header secret re-entered too (CAN-4411).
    await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
      await loaded((definition) => ({
        ...definition,
        url,
        headers: { Authorization: 'Bearer n3w' },
      })),
    ]);
    const stored = await readStored();
    expect(stored.url).toBe(url);
    expect(JSON.stringify(stored.url)).not.toMatch(SECRETS);
  });

  it('keeps a stored endpoint the controller got as empty and its form left out', async () => {
    // A name:port authority with an @ after it fails closed to '' for
    // controllers, but stays a valid endpoint on this computer.
    const failClosed = {
      ...STORED,
      authorizationUrl: 'https://auth.example.invalid:8443/authorize@v2',
      tokenUrl: 'https://auth.example.invalid:8443/token@v2',
    };
    expect(controllerCredentialFreeUrl(failClosed.authorizationUrl)).toBe('');
    expect(controllerCredentialFreeUrl(failClosed.tokenUrl)).toBe('');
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
    await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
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
    const stored = await readStored();
    expect(stored.description).toBe('An unrelated edit');
    expect(stored.oauth).toEqual(
      storedFile(failClosed).server.definition.oauth,
    );
  });

  it('stores plain edits to a URL that held no credential as sent', async () => {
    await writeStored(
      storedFile({
        ...STORED,
        url: 'https://mcp.example.invalid/mcp',
      }),
    );
    await invoke(MCP_SERVER_CHANNELS.SAVE_SERVER, [
      await loaded((definition) => ({
        ...definition,
        url: 'https://moved.example.invalid/mcp',
        headers: { Authorization: 'Bearer n3w' },
      })),
    ]);
    expect((await readStored()).url).toBe('https://moved.example.invalid/mcp');
  });

  it("leaves a local window's load and save unchanged, including removing a credential", async () => {
    const load = handler(MCP_SERVER_CHANNELS.LOAD_SERVER);
    const save = handler(MCP_SERVER_CHANNELS.SAVE_SERVER);
    const local = { sender: { id: 1 } };
    // CAN-9913 7.11ap: a host the MCP route does not select keeps it in process.
    const host = jest.spyOn(corePlatform, 'hostPlatformOperatingSystem');
    spies.push(host.mockReturnValue('unselected' as never));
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
});

import {
  createCoreMcpServerHandlers,
  McpServerDiskRepository,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  CatalogMcpServerConfigSetEnabledParamsSchema,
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
import { mcpConfigDisk as storeDisk } from '../mcp/config-repository';
import { getMcpServersIndexFilePath } from '../lib/paths';
import * as electronDaemonConnection from '../canopy-runtime/electron-daemon-connection';
import {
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
   * How the fake daemon's index listing fails, or `served` to answer it from
   * this test's data root as the daemon does.
   */
  let daemonIndexList:
    | 'invalidResult'
    | 'connectionLost'
    | 'declined'
    | 'served' = 'invalidResult';
  let daemonRepository: McpServerDiskRepository | null = null;
  let daemonReachable = true;
  /** Closes main's daemon session, as a disconnect does. */
  let sessionClosure = new AbortController();
  /** The daemon's real toggle handler on this test's data root. */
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
        if (daemonIndexList === 'served') {
          if (daemonRepository === null)
            return Promise.reject(new Error('no daemon repository'));
          return daemonRepository.loadIndexWithUrlBackfill();
        }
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
    daemonRepository = repository;
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      loadIndex: jest.fn(),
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

  it("the Orchestrator's read host, which listed in process before, lists read-only when the daemon's listing fails, its reply is lost, the daemon declines or is down", async () => {
    // The seeded row lacks the URL fields, so a backfill would write them.
    for (const failure of [
      'invalidResult',
      'connectionLost',
      'declined',
      'unreachable',
    ] as const) {
      await seedServer();
      const stored = await readFile(getMcpServersIndexFilePath(), 'utf8');
      sent.length = 0;
      daemonIndexList = failure === 'unreachable' ? 'invalidResult' : failure;
      daemonReachable = failure !== 'unreachable';
      const index = await readMcpServersIndexForPresentation();
      expect([failure, ops()]).toEqual([
        failure,
        failure === 'unreachable' ? [] : ['core.catalog.mcpServer.index.list'],
      ]);
      expect(index.servers.map((row) => row.id)).toEqual([SERVER_ID]);
      expect([
        failure,
        await readFile(getMcpServersIndexFilePath(), 'utf8'),
      ]).toEqual([failure, stored]);
      expect(await serverExists()).toBe(true);
    }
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
  it('a toggle runs on the daemon in one turn, checked before the send, in its disk turn and after the reply; a no-op republishes only the index row', async () => {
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

    // A scope revoked while the toggle waits for its disk turn, behind
    // another writer, refuses in that turn, so nothing is sent.
    let release = (): void => undefined;
    const ahead = mcpConfigRepository.withExternalDiskMutation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let queued = (): void => undefined;
    const toggleQueued = new Promise<void>((resolve) => {
      queued = resolve;
    });
    const enqueue =
      mcpConfigRepository.withExternalDiskMutation.bind(mcpConfigRepository);
    const enqueued = jest
      .spyOn(mcpConfigRepository, 'withExternalDiskMutation')
      .mockImplementationOnce((mutation) => {
        const next = enqueue(mutation);
        queued();
        return next;
      });
    let scopeHeld = true;
    const waiting = jest.fn(
      (): Promise<void> =>
        scopeHeld
          ? Promise.resolve()
          : Promise.reject(new Error('scope changed in the queue')),
    );
    let queuedToggle: Promise<unknown> = Promise.resolve();
    let notQueued: ReturnType<typeof setTimeout> | undefined;
    // A failed assertion must not leave the shared disk queue held; the
    // timer covers a toggle stuck behind the writer without the spy firing.
    try {
      queuedToggle = setInstalledMcpConfigEnabled(
        SERVER_ID,
        'c1',
        false,
        waiting,
      ).then(
        () => 'resolved',
        (error: unknown) => error,
      );
      expect(
        await Promise.race([
          toggleQueued.then(() => 'queued'),
          queuedToggle.then(() => 'settled before queueing'),
          new Promise<string>((resolve) => {
            notQueued = setTimeout(() => resolve('not queued in time'), 2000);
          }),
        ]),
      ).toBe('queued');
      expect(waiting).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeout(notQueued);
      enqueued.mockRestore();
      scopeHeld = false;
      release();
      await ahead;
      await queuedToggle;
    }
    expect(await queuedToggle).toEqual(
      expect.objectContaining({ message: 'scope changed in the queue' }),
    );
    expect(waiting).toHaveBeenCalledTimes(2);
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

  it('a session that closes while a toggle waits for its turn sent nothing: it runs in process outside a window and refuses as the outage in one or, for a write, under W5 recovery; a session lost after the send is never replayed', async () => {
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

    // Outside a window it runs in process, as before any send, and rechecks
    // the scope there.
    const queued = closeInQueue();
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, queued),
    ).resolves.toBeUndefined();
    expect(toggles()).toEqual([]);
    expect(queued.mock.calls.length).toBeGreaterThan(2);
    expect((await storedToggleState()).enabled).toEqual({
      c1: false,
      c2: true,
    });

    // This computer's window, as Installed Items asks: the service's outage
    // (nothing changed), never written in process or reported unconfirmed.
    sessionClosure = new AbortController();
    const windowQueued = closeInQueue();
    const refused: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      true,
      windowQueued,
      { windowCall: true },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ payload: daemonOutageError().payload });
    expect(toggles()).toEqual([]);
    expect((await storedToggleState()).enabled).toEqual({
      c1: false,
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
      c1: false,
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
      c1: false,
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

    // Lost after the send: the write may have run, so it is never replayed.
    const dropAfterSend = (
      op: string,
      params: Record<string, unknown>,
    ): Promise<never> => {
      sent.push({ op, params });
      sessionClosure.abort();
      return Promise.reject(new Error('socket closed'));
    };
    sessionClosure = new AbortController();
    daemon.instruction.mockImplementationOnce(dropAfterSend);
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', true),
    ).rejects.toThrow(
      'Core daemon connection dropped before confirming core.catalog.mcpServer.config.setEnabled',
    );
    sessionClosure = new AbortController();
    daemon.instruction.mockImplementationOnce(dropAfterSend);
    const unconfirmed: unknown = await setInstalledMcpConfigEnabled(
      SERVER_ID,
      'c1',
      true,
      undefined,
      { windowCall: true },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(unconfirmed).toMatchObject({
      payload: daemonUnconfirmedWriteError().payload,
    });
    expect(toggles()).toHaveLength(2);
    expect((await storedToggleState()).enabled).toEqual({
      c1: false,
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
  it('a toggle the session proxy refused unforwarded sent nothing, and under W5 recovery a toggle refuses as the outage wherever it would have run in process or the service refused it; reads answer as before', async () => {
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
    for (const options of [window, undefined]) {
      const pool = realPool(freshHealth(), (dispose) => dispose());
      const closedAtAttach = await outcome(
        setInstalledMcpConfigEnabled(
          SERVER_ID,
          'c1',
          false,
          undefined,
          options,
        ),
      );
      await pool.dispose();
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue(connections);
      jest
        .spyOn(connections, 'get')
        .mockRejectedValueOnce(
          electronDaemonConnection.electronDaemonRefusal(),
        );
      const refusedAtAttach = await outcome(
        setInstalledMcpConfigEnabled(
          SERVER_ID,
          'c1',
          false,
          undefined,
          options,
        ),
      );
      expect([
        options,
        electronDaemonConnection.isElectronDaemonPreForwardRefusal(
          closedAtAttach,
        ),
        closedAtAttach,
        electronDaemonConnection.isElectronDaemonRefusal(refusedAtAttach),
      ]).toEqual([
        options,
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
      expect([options, toggles()]).toEqual([options, []]);
    }
    expect((await storedToggleState()).enabled).toEqual(unchanged);

    type Row = readonly [
      string,
      typeof window | undefined,
      /**
       * Arranges the row; returns its scope check, if any, and the real pool
       * to close after it, if any.
       */
      () => {
        readonly check?: () => void;
        readonly pool?: { readonly dispose: () => Promise<void> };
      },
    ];
    /** Another writer ahead in main's disk queue, which begins recovery. */
    const queueRecoveryBehindWriter = (begin: () => void): void =>
      void mcpConfigRepository.withExternalDiskMutation(
        () =>
          new Promise<void>((resolve) =>
            setImmediate(() => {
              begin();
              resolve();
            }),
          ),
      );
    /**
     * Outside recovery a write falls back in process (another data root
     * spelling); recovery begins while it waits for its disk turn, queued
     * once it reads the stored server.
     */
    const queueInProcess = (): void => {
      const begin = recovery();
      filesContext.mockResolvedValueOnce({
        authorityId: 'local-desktop',
        canonicalDataRoot: `${dataRoot}-elsewhere`,
      });
      const read =
        mcpConfigRepository.readServerForMutation.bind(mcpConfigRepository);
      jest
        .spyOn(mcpConfigRepository, 'readServerForMutation')
        .mockImplementationOnce((id) => {
          queueRecoveryBehindWriter(begin);
          return read(id);
        });
    };
    const recoveryRows: readonly Row[] = [
      // Recovery begins in the toggle's disk turn, after the attach: the real
      // session proxy refuses the send unforwarded with the session open.
      ...[undefined, window].map(
        (options): Row => [
          'refused unforwarded by the session proxy',
          options,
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
      ),
      // Recovery begins while the toggle attaches, and the pool closes the
      // attach: refused unforwarded at acquire.
      [
        'closed unforwarded at acquire',
        undefined,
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
        undefined,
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
      // Likewise with the data root spelled differently, which runs in
      // process outside recovery.
      [
        'another data root spelling',
        undefined,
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
      // Outside recovery the toggle falls back in process (another data root
      // spelling), then recovery begins while it waits for its disk turn
      // behind another writer: refused in that turn, before it publishes.
      [
        'queued in process for its disk turn',
        undefined,
        () => {
          const begin = recovery();
          filesContext.mockResolvedValueOnce({
            authorityId: 'local-desktop',
            canonicalDataRoot: `${dataRoot}-elsewhere`,
          });
          let checks = 0;
          return {
            check: () => {
              checks += 1;
              if (checks === 2) queueRecoveryBehindWriter(begin);
            },
          };
        },
      ],
      // A daemon that declines the toggle as recovery begins, which runs in
      // process outside recovery.
      [
        'declined',
        undefined,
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
        undefined,
        () => {
          recovery()();
          return {};
        },
      ],
    ];
    for (const [row, options, arrange] of recoveryRows) {
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue(connections);
      const { check, pool } = arrange();
      const result = await outcome(
        setInstalledMcpConfigEnabled(
          SERVER_ID,
          'c1',
          false,
          () => {
            check?.();
            return Promise.resolve();
          },
          options,
        ),
      );
      await pool?.dispose();
      expect([row, options, result]).toEqual([
        row,
        options,
        expect.objectContaining(outagePayload),
      ]);
      expect([row, toggles()]).toEqual([row, []]);
      expect([row, (await storedToggleState()).enabled]).toEqual([
        row,
        unchanged,
      ]);
    }

    // A no-op toggle for a stale row, queued in process as recovery begins,
    // leaves the row stale.
    const index: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    const staleRow: unknown =
      isRecord(index) && Array.isArray(index.servers)
        ? index.servers[0]
        : undefined;
    if (isRecord(staleRow) && Array.isArray(staleRow.configs))
      for (const config of staleRow.configs)
        if (isRecord(config) && config.id === 'c1') config.enabled = false;
    await writeFile(getMcpServersIndexFilePath(), JSON.stringify(index));
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue(connections);
    queueInProcess();
    expect(
      await outcome(setInstalledMcpConfigEnabled(SERVER_ID, 'c1', true)),
    ).toEqual(expect.objectContaining(outagePayload));
    expect(toggles()).toEqual([]);
    expect(await storedToggleState()).toMatchObject({
      enabled: unchanged,
      indexed: { c1: false, c2: true },
    });

    // So does a Remote Control window's save, which writes neither file.
    const before = await Promise.all([
      readFile(serverPath(), 'utf8'),
      readFile(getMcpServersIndexFilePath(), 'utf8'),
    ]);
    const stored: unknown = JSON.parse(before[0]);
    const server = record(stored, 'server');
    queueInProcess();
    expect(
      await outcome(
        Promise.resolve(
          handler(MCP_SERVER_CHANNELS.SAVE_SERVER)(
            { sender: { id: CONTROLLER_SENDER } },
            {
              ...server,
              definition: {
                ...record(server, 'definition'),
                name: 'Saved under recovery',
              },
            },
          ),
        ),
      ),
    ).toEqual(expect.objectContaining(outagePayload));
    expect(ops()).not.toContain('core.catalog.mcpServer.save');
    expect(
      await Promise.all([
        readFile(serverPath(), 'utf8'),
        readFile(getMcpServersIndexFilePath(), 'utf8'),
      ]),
    ).toEqual(before);

    // Recovery that begins once a write has published its first file lets
    // it finish, so the definition and the index agree: a toggle and a save,
    // each queued in process (another data root spelling).
    const published: string[] = [];
    const rename = storeDisk.rename;
    const renames = jest.spyOn(storeDisk, 'rename');
    const recoveryAfterFirstPublication = (): void => {
      const begin = recovery();
      filesContext.mockResolvedValueOnce({
        authorityId: 'local-desktop',
        canonicalDataRoot: `${dataRoot}-elsewhere`,
      });
      renames.mockImplementationOnce(async (from, to, options) => {
        await rename(from, to, options);
        published.push(to);
        begin();
      });
    };
    recoveryAfterFirstPublication();
    expect(
      await outcome(setInstalledMcpConfigEnabled(SERVER_ID, 'c2', false)),
    ).toBe('resolved');
    expect(published).toEqual([serverPath()]);
    expect(toggles()).toEqual([]);
    expect(await storedToggleState()).toMatchObject({
      enabled: { c1: true, c2: false },
      indexed: { c1: true, c2: false },
    });
    recoveryAfterFirstPublication();
    const toggled: unknown = JSON.parse(await readFile(serverPath(), 'utf8'));
    expect(
      await outcome(
        Promise.resolve(
          handler(MCP_SERVER_CHANNELS.SAVE_SERVER)(
            { sender: { id: CONTROLLER_SENDER } },
            {
              ...record(toggled, 'server'),
              definition: {
                ...record(record(toggled, 'server'), 'definition'),
                name: 'Saved as recovery begins',
              },
            },
          ),
        ),
      ),
    ).toBe('resolved');
    renames.mockRestore();
    expect(published).toEqual([serverPath(), serverPath()]);
    expect(ops()).not.toContain('core.catalog.mcpServer.save');
    const savedIndex: unknown = JSON.parse(
      await readFile(getMcpServersIndexFilePath(), 'utf8'),
    );
    expect([
      record(
        record(JSON.parse(await readFile(serverPath(), 'utf8')), 'server'),
        'definition',
      ).name,
      isRecord(savedIndex) && Array.isArray(savedIndex.servers)
        ? savedIndex.servers.map((row: unknown) =>
            isRecord(row) ? row.name : undefined,
          )
        : [],
    ]).toEqual(['Saved as recovery begins', ['Saved as recovery begins']]);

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
  it("Installed Items: a toggle from this computer's window whose session closes before the send is refused as the service's outage in the item's status and writes nothing; one from a Remote Control window runs in process", async () => {
    const { registerInstalledItemHandlers } =
      await import('../ipc/installed-items');
    const { getWorkspaceContextService } =
      await import('../lib/workspace-context-service');
    const collections = await import('../collections/collection-store');
    jest
      .spyOn(collections, 'readCollectionIndexForContext')
      .mockResolvedValue({ version: 2, collections: [] });
    const stop = registerInstalledItemHandlers();
    // The session closes in the toggle's disk turn, just before the send.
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
      for (const [sender, enabled] of [
        [1, { c1: true, c2: true }],
        [CONTROLLER_SENDER, { c1: false, c2: true }],
      ] as const) {
        await seedServer();
        sessionClosure = new AbortController();
        acquire.mockClear();
        sent.length = 0;
        const result: unknown = await handler(
          INSTALLED_ITEM_CHANNELS.SET_STATUS,
        )({ sender: { id: sender } }, { target, status: 'disabled' });
        const errors = isRecord(result) ? result.errors : undefined;
        expect([sender, errors]).toEqual([
          sender,
          sender === CONTROLLER_SENDER
            ? []
            : [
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
          enabled,
        ]);
      }
    } finally {
      stop();
    }
    // 30 s: the first call loads the Installed Items graph cold.
  }, 30_000);
});

import {
  link as linkFile,
  lstat as lstatFile,
  rm,
  unlink as unlinkFile,
} from 'node:fs/promises';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { CatalogMcpServerDeleteParamsSchema } from '@canopy/protocol/canopy-core';
import { deleteMcpServerOutcome } from '../ipc/mcp-servers';
import { mcpConfigDisk } from '../mcp/config-repository';
import {
  clearMcpOAuthToken,
  clearMcpOAuthTokensForServer,
  takeMcpOAuthToken,
} from '../mcp/oauth-token-store';
import type * as OAuthTokenStore from '../mcp/oauth-token-store';
import type { McpServerDeleteOutcome } from '../mcp/server-ref-rewrite-outcome';

/**
 * CAN-8607, absorbed by CAN-10242: the window's device MCP server delete
 * reports a typed outcome around the same steps, run once. Core-daemon
 * deletes the definition and its index row; main then clears the server's
 * sign-ins, which only main holds. An installed plugin's sign-in server id is
 * 32 hex digits, so for such an id main clears exactly the config ids of the
 * device definition it read before the send, and for any other id every
 * sign-in the token store records for the server. Deleted means every step
 * completed. Because the daemon removes first, `signInNotCleared` means
 * "removed; sign-in not cleared". Where the daemon can't serve the delete
 * (until W2b retires that path) main clears each planned config first, so a
 * failed clear there removes nothing and reports `deleteIncomplete`. The
 * legacy IPC handler still resolves nothing and rejects unmarked.
 */
describe("the window's device MCP server delete on the daemon, and its typed outcome (CAN-8607, CAN-10242)", () => {
  /** A UUID, as product device server ids are. */
  const DELETE_ID = 'd8607000-0000-4000-8000-000000000000';
  const CONFIG_IDS = ['c1', 'c2'];
  const created = '2026-12-07T00:00:00.000Z';
  /** The server-wide sign-in clear. */
  const clear = jest.mocked(clearMcpOAuthTokensForServer);
  /** The per-config sign-in clear. */
  const clearConfig = jest.mocked(clearMcpOAuthToken);
  /** The in-process removal's per-config clear, which keeps what it cleared. */
  const take = jest.mocked(takeMcpOAuthToken);
  const restorable = {
    restore: (): Promise<void> => Promise.resolve(),
    discard: (): void => undefined,
  };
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
  /** A closed client refuses before anything reaches the wire. */
  const refuseIfClosed = (): void => {
    if (sessionClosure.signal.aborted)
      throw new CanopyClientError({
        kind: 'cancelled',
        message: 'The client was closed.',
        retry: { kind: 'never' },
      });
  };
  /** The daemon's real delete handler on this test's data root. */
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

  /** The daemon's delete (both revisions), on this test's data root. */
  const daemon = {
    query: jest.fn((op: string): Promise<never> => {
      refuseIfClosed();
      return Promise.reject(new Error(`unexpected ${op}`));
    }),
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
    daemonReachable = true;
    deleteRevision = 2;
    sessionClosure = new AbortController();
    clear.mockReset();
    clear.mockResolvedValue({ cleared: CONFIG_IDS.length });
    clearConfig.mockReset();
    clearConfig.mockResolvedValue(true);
    take.mockReset();
    take.mockResolvedValue(restorable);
    daemon.query.mockClear();
    daemon.instruction.mockClear();
    mockForgottenHarnessInstalls.length = 0;
    const dataRoot = paths.getDataDir();
    const repository = new McpServerDiskRepository(dataRoot);
    daemonHandlers = createCoreMcpServerHandlers({
      listStatuses: jest.fn(),
      loadIndex: jest.fn(),
      loadServer: jest.fn(),
      saveServer: jest.fn(),
      deleteServer: (serverId, signal, precondition, scopeFence) => {
        // The window's delete sends neither.
        if (precondition || scopeFence)
          return Promise.reject(new Error('unexpected delete precondition'));
        return repository.deleteServer(serverId, signal);
      },
      planDelete: jest.fn(),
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
        get: jest.fn().mockResolvedValue({
          client: {
            get signal(): AbortSignal {
              return sessionClosure.signal;
            },
            manifest: {
              has: (): boolean => true,
              get schemaRevisions(): Map<string, number> {
                return new Map([
                  ['core.catalog.mcpServer.delete', deleteRevision],
                ]);
              },
            },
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

  it("a full delete runs on the daemon's revision 2, with no precondition, and then clears the server's sign-ins once, server-wide", async () => {
    await seedServer();
    await expect(deleteMcpServerOutcome(DELETE_ID, true)).resolves.toEqual({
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
    const outcome = await deleteMcpServerOutcome(DELETE_ID, true);
    expect(outcome).toMatchObject(signInNotCleared);
    // The removal itself already committed, and is still published.
    expect(clear).toHaveBeenCalledTimes(1);
    expect(mockForgottenHarnessInstalls).toEqual([DELETE_ID]);
    expect(await serverExists()).toBe(false);
  });

  it('a delete the daemon refuses changes nothing, clears nothing and says so; an older daemon gets main strict checks first', async () => {
    await seedServer();
    daemonDelete = 'refuse';
    await expect(
      deleteMcpServerOutcome(DELETE_ID, true),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.catalog.mcpServer.removalRefused',
        details: { phase: 'removalPreflight', effects: 'none' },
      },
    });
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // An older daemon's delete (revision 1 only) skips the strict checks, so
    // main runs its own first: a definition linked from two places sends
    // nothing.
    daemonDelete = 'run';
    deleteRevision = 1;
    sent.length = 0;
    const linked = `${serverPath()}.link`;
    await linkFile(serverPath(), linked);
    try {
      await expect(
        deleteMcpServerOutcome(DELETE_ID, true),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          code: 'core.catalog.mcpServer.removalRefused',
          details: { phase: 'removalPreflight', effects: 'none' },
        },
      });
    } finally {
      await unlinkFile(linked);
    }
    expect(deletes()).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    await expect(deleteMcpServerOutcome(DELETE_ID, true)).resolves.toEqual({
      ok: true,
      value: { deleted: true },
    });
    expect(deletes().map(({ params }) => params)).toEqual([
      { serverId: DELETE_ID },
    ]);
    expect(clear.mock.calls.map(([id]) => id)).toEqual([DELETE_ID]);
  });

  it("an index write that fails after the daemon's unlink, or an unlink that fails, is deleteIncomplete, with no clears", async () => {
    await seedServer();
    daemonDelete = 'indexWriteFailed';
    const outcome = await deleteMcpServerOutcome(DELETE_ID, true);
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
    await expect(
      deleteMcpServerOutcome(DELETE_ID, true),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'core.catalog.mcpServer.deleteIncomplete',
        details: { phase: 'serverUnlink', effects: 'unknown' },
      },
    });
    expect(clear).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // An older daemon's revision 1 says only that the index failed, which
    // main reads as unknown effects, as before.
    deleteRevision = 1;
    sent.length = 0;
    await expect(
      deleteMcpServerOutcome(DELETE_ID, true),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'core.catalog.mcpServer.deleteIncomplete',
        details: { phase: 'indexUpdate', effects: 'unknown' },
      },
    });
    expect(deletes().map(({ params }) => params)).toEqual([
      { serverId: DELETE_ID },
    ]);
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
      const outcome = await deleteMcpServerOutcome(DELETE_ID, true);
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
      await expect(deleteMcpServerOutcome(DELETE_ID, true)).resolves.toEqual({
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
      await expect(deleteMcpServerOutcome(sharedId, true)).resolves.toEqual({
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
      expect((await deleteMcpServerOutcome(sharedId, true)).ok).toBe(false);
      expect(await serverExists(sharedId)).toBe(false);
      daemonDelete = 'run';
      mockForgottenHarnessInstalls.length = 0;
      clearConfig.mockClear();
      await expect(
        deleteMcpServerOutcome(sharedId, true),
      ).resolves.toMatchObject(signInNotCleared);
      expect(mockForgottenHarnessInstalls).toEqual([sharedId]);
      expect(clearConfig).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect((await storedSignIns()).length).toBe(3);

      // So does an installed plugin's sign-in id with no device definition.
      const pluginId = '0123456789abcdef0123456789abcdef';
      await expect(
        deleteMcpServerOutcome(pluginId, true),
      ).resolves.toMatchObject(signInNotCleared);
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
        for (const daemonServes of [true, false]) {
          daemonReachable = daemonServes;
          const outcome = await settledSoon(
            deleteMcpServerOutcome(hexId, daemonServes),
          );
          release();
          expect([daemonServes, outcome]).toMatchObject([
            daemonServes,
            {
              ok: false,
              error: {
                code: 'core.catalog.mcpServer.removalRefused',
                details: { phase: 'removalPreflight', effects: 'none' },
              },
            },
          ]);
          // Another MCP disk operation still gets its turn.
          expect(
            await settledSoon(mcpConfigRepository.readIndexForPresentation()),
          ).not.toBe('stalled');
          expect((await lstatFile(fifo)).isFIFO()).toBe(true);
        }
        expect(clear).not.toHaveBeenCalled();
        expect(clearConfig).not.toHaveBeenCalled();
        expect(take).not.toHaveBeenCalled();
      } finally {
        release();
        await unlinkFile(fifo);
      }
    },
  );

  it('in process, where the daemon cannot serve it, a failed clear stops before the unlink as deleteIncomplete', async () => {
    daemonReachable = false;
    await seedServer();
    take.mockResolvedValueOnce(restorable);
    take.mockRejectedValueOnce(new Error('x'));
    await expect(
      deleteMcpServerOutcome(DELETE_ID, false),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'core.catalog.mcpServer.deleteIncomplete',
        details: { phase: 'tokenClear', effects: 'unknown' },
      },
    });
    expect(await serverExists()).toBe(true);
    expect(sent).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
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

  it("a window delete whose session closes while it waits for its disk turn or an older daemon's preflight sent nothing: the outage for this computer's window, in process otherwise, never an unconfirmed delete", async () => {
    const queueDiskTurn =
      mcpConfigRepository.withExternalDiskMutation.bind(mcpConfigRepository);
    const closeInDiskTurn = (): void => {
      jest
        .spyOn(mcpConfigRepository, 'withExternalDiskMutation')
        .mockImplementationOnce((mutation) =>
          queueDiskTurn(() => {
            sessionClosure.abort();
            return mutation();
          }),
        );
    };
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
    closeInDiskTurn();
    expectOutage(await deleteMcpServerOutcome(DELETE_ID, true));
    sessionClosure = new AbortController();
    deleteRevision = 1;
    const prepareRemoval =
      mcpConfigRepository.prepareRemoval.bind(mcpConfigRepository);
    jest
      .spyOn(mcpConfigRepository, 'prepareRemoval')
      .mockImplementationOnce((id) => {
        sessionClosure.abort();
        return prepareRemoval(id);
      });
    expectOutage(await deleteMcpServerOutcome(DELETE_ID, true));
    expect(sent).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(clearConfig).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(await serverExists()).toBe(true);

    // Outside a window the delete runs in process.
    sessionClosure = new AbortController();
    deleteRevision = 2;
    closeInDiskTurn();
    await expect(deleteMcpServerOutcome(DELETE_ID, false)).resolves.toEqual({
      ok: true,
      value: { deleted: true },
    });
    expect(sent).toEqual([]);
    expect(take).toHaveBeenCalledTimes(CONFIG_IDS.length);
    expect(await serverExists()).toBe(false);
  });

  it('an in-process delete still queued for its disk turn when W5 recovery begins refuses as the outage in that turn, before its first publication, with the sign-ins it cleared stored again; one whose unlink has landed finishes', async () => {
    // The real token store: the in-process delete clears each planned
    // sign-in before its unlink turn, so a refusal there must put them back.
    const tokenStorePath = paths.getMcpOAuthTokenStorePath();
    const { takeMcpOAuthToken: realTake } = jest.requireActual<
      typeof OAuthTokenStore
    >('../mcp/oauth-token-store');
    take.mockImplementation(realTake);
    const OTHER_ID = 'd8607000-0000-4000-8000-0000000000ff';
    const signIn = (
      serverId: string,
      configId: string,
      token = 'c2lnbmVkLWlu',
    ): Record<string, string> => ({
      serverId,
      configId,
      encryptedAccessTokenBase64: token,
      tokenType: 'Bearer',
      updatedAt: created,
    });
    const seededSignIns = Object.fromEntries(
      [
        ...CONFIG_IDS.map((configId) => signIn(DELETE_ID, configId)),
        signIn(OTHER_ID, 'c1'),
      ].map((record) => [`${record.serverId}:${record.configId}`, record]),
    );
    const writeSignIns = async (
      records: Record<string, Record<string, string>>,
    ): Promise<void> => {
      await mkdir(dirname(tokenStorePath), { recursive: true });
      await writeFile(tokenStorePath, JSON.stringify({ version: 1, records }));
    };
    const storedSignIns = async (): Promise<unknown> => {
      const store: unknown = JSON.parse(await readFile(tokenStorePath, 'utf8'));
      return isRecord(store) ? store.records : undefined;
    };
    let hold: 'none' | 'recovery' = 'none';
    jest
      .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
      .mockReturnValue({
        isLatched: () => false,
        getHold: () => hold,
        noteFallback: jest.fn(),
        setConsumerEnabled: jest.fn(),
      } as unknown as ReturnType<
        typeof electronDaemonHealth.getElectronDaemonHealth
      >);
    // Outside recovery the daemon is down, so each delete runs in process.
    daemonReachable = false;
    /** Another writer ahead in main's disk queue, which begins recovery. */
    const queueRecoveryBehindWriter = (): void =>
      void mcpConfigRepository.withExternalDiskMutation(
        () =>
          new Promise<void>((resolve) =>
            setImmediate(() => {
              hold = 'recovery';
              resolve();
            }),
          ),
      );
    const prepareRemoval =
      mcpConfigRepository.prepareRemoval.bind(mcpConfigRepository);
    const removePrepared =
      mcpConfigRepository.removePrepared.bind(mcpConfigRepository);
    /**
     * Recovery begins while the delete waits for its preflight or unlink
     * turn. `meanwhile` runs once the sign-ins are cleared, before that turn.
     */
    const queueAt = (
      turn: 'preflight' | 'unlink',
      meanwhile?: () => Promise<void>,
    ): void => {
      if (turn === 'preflight')
        jest
          .spyOn(mcpConfigRepository, 'prepareRemoval')
          .mockImplementationOnce((id) => {
            queueRecoveryBehindWriter();
            return prepareRemoval(id);
          });
      else
        jest
          .spyOn(mcpConfigRepository, 'removePrepared')
          .mockImplementationOnce(async (...args) => {
            await meanwhile?.();
            queueRecoveryBehindWriter();
            return removePrepared(...args);
          });
    };
    const outageCode = (error: unknown): string | undefined =>
      readErrorClassification(error)?.code;
    const reset = async (): Promise<void> => {
      hold = 'none';
      await seedServer();
      await writeSignIns(seededSignIns);
      sent.length = 0;
      take.mockClear();
    };
    /** A Remote Control or other unflagged delete, refused as the outage. */
    const expectOutage = async (label: string): Promise<void> => {
      const deleted = await deleteMcpServerOutcome(DELETE_ID, false);
      if (deleted.ok || !('legacyError' in deleted))
        throw new Error('expected a refused delete');
      expect([label, deleted.error.code]).toEqual([label, undefined]);
      expect([label, outageCode(deleted.legacyError)]).toEqual([
        label,
        'external.service_unavailable',
      ]);
    };

    try {
      for (const turn of ['preflight', 'unlink'] as const) {
        await reset();
        queueAt(turn);
        await expectOutage(turn);
        expect([turn, await serverExists(), await indexedConfigIds()]).toEqual([
          turn,
          true,
          CONFIG_IDS,
        ]);
        // Sign-ins clear before the unlink turn, so before recovery began;
        // the refusal there stores each again as it was.
        expect([turn, take.mock.calls.length]).toEqual([
          turn,
          turn === 'unlink' ? CONFIG_IDS.length : 0,
        ]);
        expect([turn, await storedSignIns()]).toEqual([turn, seededSignIns]);
      }

      // A sign-in made again while the refused delete waited is the one kept.
      await reset();
      const renewed = signIn(DELETE_ID, 'c1', 'cmVuZXdlZA==');
      const untouched = { [`${OTHER_ID}:c1`]: seededSignIns[`${OTHER_ID}:c1`] };
      let whileWaiting: unknown;
      queueAt('unlink', async () => {
        whileWaiting = await storedSignIns();
        await writeSignIns({ ...untouched, [`${DELETE_ID}:c1`]: renewed });
      });
      await expectOutage('renewed');
      // Both were cleared before the unlink turn; c1 was signed in again.
      expect(whileWaiting).toEqual(untouched);
      expect(await storedSignIns()).toEqual({
        ...seededSignIns,
        [`${DELETE_ID}:c1`]: renewed,
      });

      // One the person signed out of meanwhile (a sign-out, or a forced
      // sign-in's clear) stays signed out.
      await reset();
      const { clearMcpOAuthToken: realClear } = jest.requireActual<
        typeof OAuthTokenStore
      >('../mcp/oauth-token-store');
      const signedOut = `${DELETE_ID}:${CONFIG_IDS[0]}`;
      queueAt('unlink', async () => {
        await realClear(DELETE_ID, CONFIG_IDS[0]);
      });
      await expectOutage('signed out');
      expect(await storedSignIns()).toEqual(
        Object.fromEntries(
          Object.entries(seededSignIns).filter(([key]) => key !== signedOut),
        ),
      );

      // A cleared sign-in that can't be stored again is reported: the delete
      // stopped after its token clear, with the server kept.
      await reset();
      take.mockImplementation(async (...args) => {
        const taken = await realTake(...args);
        return {
          restore: (): Promise<void> =>
            Promise.reject(new Error('token store locked')),
          discard: taken.discard,
        };
      });
      queueAt('unlink');
      await expect(
        deleteMcpServerOutcome(DELETE_ID, false),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          code: 'core.catalog.mcpServer.deleteIncomplete',
          details: { phase: 'tokenClear', effects: 'unknown' },
        },
      });
      expect([await serverExists(), await indexedConfigIds()]).toEqual([
        true,
        CONFIG_IDS,
      ]);
      take.mockImplementation(realTake);

      // Recovery begins once the unlink, the first publication, has landed:
      // the delete finishes, so the definition and its row agree, and the
      // server's sign-ins stay cleared.
      const unlink = mcpConfigDisk.unlink.bind(mcpConfigDisk);
      await reset();
      jest
        .spyOn(mcpConfigDisk, 'unlink')
        .mockImplementationOnce(async (path) => {
          await unlink(path);
          hold = 'recovery';
        });
      await expect(deleteMcpServerOutcome(DELETE_ID, false)).resolves.toEqual({
        ok: true,
        value: { deleted: true },
      });
      expect([await serverExists(), await indexedConfigIds()]).toEqual([
        false,
        [],
      ]);
      expect(await storedSignIns()).toEqual(untouched);

      // A delete retried after a failed index write finds the definition
      // gone, so its unlink publishes nothing and the index write is the
      // first: refused there, its sign-ins are stored again too.
      await reset();
      await unlinkFile(serverPath());
      jest
        .spyOn(mcpConfigDisk, 'unlink')
        .mockImplementationOnce(async (path) => {
          try {
            await unlink(path);
          } finally {
            hold = 'recovery';
          }
        });
      await expectOutage('retry');
      expect(await indexedConfigIds()).toEqual(CONFIG_IDS);
      expect(take).toHaveBeenCalledTimes(CONFIG_IDS.length);
      expect(await storedSignIns()).toEqual(seededSignIns);
      expect(sent).toEqual([]);
      expect(clear).not.toHaveBeenCalled();
    } finally {
      await rm(tokenStorePath, { force: true });
    }
  });
});
