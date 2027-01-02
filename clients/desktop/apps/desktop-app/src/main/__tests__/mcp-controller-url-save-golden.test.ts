import { standIn } from '@canopy/core-runtime/platform/testing';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import type * as ReactModule from 'react';
import type * as ReactDomClient from 'react-dom/client';
import { CanopyClientError } from '@canopy/core-client';
import * as corePlatform from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
import { refreshCodexSessionsAfterMcpOAuth } from '@canopy/core-runtime/node/agent/session';
import {
  CONTROLLER_SERVER_URL_CHANGED,
  McpRemovalRefusedError,
  McpServerDiskRepository,
  createCoreMcpServerHandlers,
  createMcpDeleteProjectOwnerCheck,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR } from '@canopy/core-runtime/node/execution-secrets';
import {
  McpOAuthTokenAuthority,
  McpOAuthTokenStoreUnavailableError,
  type McpOAuthTokenDocumentRead,
} from '@canopy/core-runtime/node/mcp-oauth';
import { DAEMON_LEASE_FENCED_MESSAGES } from '@canopy/core-runtime/runtime/errors';
import type * as DesktopInstrumentationClient from '@canopy/desktop-instrumentation/client';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import {
  normalizeMcpServerFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  createAppError,
  createAppErrorHandler,
  createSurfacedErrorRecorder,
  type AppErrorRecord,
} from '@canopy/protocol/app-errors';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
  CatalogMcpServerRefsRewriteParamsSchema,
  MCP_ACCOUNT_REPLY_LIMITS,
  type CanopyCallerDescriptor,
  type CatalogMcpServerLeafIdentity,
} from '@canopy/protocol/canopy-core';
import type * as McpRemovalProtocol from '@canopy/protocol/mcp-removal';
import {
  ACCOUNT_MCP_SIGN_IN_MESSAGE,
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  MCP_SERVER_VAULT_SLOTS_KEY,
  readMcpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import type * as UiAppCapability from '@canopy/ui-app/capability';
import type * as UiSharedLib from '@canopy/ui-shared/lib';
import type * as McpManagementOperations from '../../renderer/src/components/mcp/mcpManagementOperations';
import type * as McpServersTab from '../../renderer/src/components/pages/McpServersTab';
import type * as UseAccountMcpActions from '../../renderer/src/hooks/useAccountMcpActions';
import type * as IpcAppError from '../../renderer/src/lib/ipc-app-error';
import type * as ActionFailureStore from '../../renderer/src/stores/actionFailureStore';
import { removeCancelledConnection } from '../../shared/account-mcp-cancel-cleanup';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import * as cloud from '../canopy-cloud/mcp-connections';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonConnectionService,
  electronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import * as daemonRuntimeClient from '../canopy-runtime/electron-daemon-runtime-client';
import * as itemEvents from '../installed-items/installed-item-events';
import * as appErrorPolicy from '../ipc/app-error-policy';
import { toIpcRejection } from '../ipc/app-error-rejection';
import {
  readMcpServersIndexForPresentation,
  readServer,
  reconcileInstalledDeviceMcpServerAbsent,
  registerMcpServerHandlers,
  rewriteMcpServerRefsOutcome,
  setInstalledMcpConfigEnabled,
  uninstallInstalledDeviceMcpServer,
} from '../ipc/mcp-servers';
import {
  daemonNotOfferedError,
  daemonOutageError,
  daemonUnconfirmedWriteError,
} from '../lib/daemon-mcp-curated-route';
import {
  isMcpServerReadRefusal,
  readMcpServerIndexFromDaemon,
  rewriteMcpRefsInDaemon,
} from '../lib/daemon-mcp-server-route';
import * as pluginMutationRoute from '../lib/daemon-plugin-mutation-route';
import { subscribeCanopyCloudAccountChanges } from '../lib/canopy-cloud-account-store';
import * as paths from '../lib/paths';
import type * as WindowSend from '../lib/window-send';
import type * as AccountCatalog from '../mcp/account-catalog';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';
import {
  listInstalledAccountMcpConnections,
  removeAccountMcpConnectionOnMain,
} from '../mcp/account-mcp-main-route';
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
import * as accountRouting from '../mcp/account-routing';
import { mcpConfigDisk } from '../mcp/config-repository';
import { mcpConfigRepository } from '../mcp/config-store';
import { recordMcpServerHealth } from '../mcp/connection-status';
import { readMcpOAuthTokenRevision } from '../mcp/oauth-facts-cache';
import { noteMcpOAuthSeedAttempted } from '../mcp/oauth-seed-attempt';
import { rewriteMcpServerRefs } from '../mcp/server-ref-rewrite';
import type * as McpRefRewriteOutcome from '../mcp/server-ref-rewrite-outcome';
import {
  projectMcpServerData,
  projectMcpServerFile,
} from '../mcp/server-secret-view';
import type * as ToolDiscovery from '../mcp/tool-discovery';
import {
  setMcpConnectionTestRoute,
  writeMcpToolsCacheEntry,
} from '../mcp/tool-discovery';
import { pluginMutationPeer } from '../plugins/__tests__/plugin-mutation-peer';
import {
  flushRelay,
  InMemoryRelayHub,
} from '../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../remote-control/__tests__/session-pair';
import type * as BridgeWindow from '../remote-control/host/bridge-window';
import type { HostBridge } from '../remote-control/host/bridge-window';
import { RemoteHostSession } from '../remote-control/host/host-session';
import { RemoteUploadStore } from '../remote-control/host/uploads';
import {
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-control/remote-protocol';
import { RpcPeer, RpcPublicError } from '../remote-control/transport/rpc-peer';
import { createBackgroundCapabilityResolver } from '../services/background-capability-context';
import {
  installedItemDaemonLoop,
  isInstalledItemUninstallCaller,
  type InstalledItemDaemonLoop,
} from './installed-item-daemon-loop';

type Args = readonly unknown[];
type Params = Record<string, unknown>;
type Pending = NonNullable<
  PreferencesData['pendingInstalledItemUninstalls']
>[number];

const CONTROLLER_ID = 7;
const mockHandlers = new Map<string, (...args: unknown[]) => unknown>();
const mockLogged: unknown[][] = [];
const mockForgottenInstalls: string[] = [];
const mockPrunedPicks: unknown[] = [];
const mockAccount: { id: string | null; available: boolean } = {
  id: 'account-1',
  available: false,
};
type MockStored = Partial<PreferencesData>;
let mockPreferences: MockStored;
const mockSavedEntries: unknown[] = [];
const mockSaving: { before: () => unknown } = { before: () => undefined };

jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, run: () => unknown): void => {
    mockHandlers.set(channel, run);
  },
}));
jest.mock('../observability', () => ({
  getObservabilityService: (): unknown => ({
    recordAppDiagnostic: (entry: unknown): void => {
      mockLogged.push(['diagnostic', entry]);
    },
  }),
}));
jest.mock('../lib/main-process-logging', () => {
  const log =
    (level: string) =>
    (...args: unknown[]): void => {
      mockLogged.push([level, ...args]);
    };
  return {
    logMainProcessWarn: log('warn'),
    logMainProcessError: log('error'),
    logMainProcessInfo: log('info'),
  };
});
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../remote-control/host/bridge-window',
  ),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === CONTROLLER_ID ? 'controller-device' : null,
}));
jest.mock('../canopy-runtime/mcp-removal-dispatch', () => ({
  mcpHarnessInstallRecordsThroughCore: {
    forget: (serverId: string): Promise<boolean> => {
      mockForgottenInstalls.push(serverId);
      return Promise.resolve(false);
    },
  },
}));
jest.mock('../canopy-cloud/mcp-connections', () => ({
  accountMcpConnectionsChanged: jest.fn(),
  accountMcpConnectionsGeneration: jest.fn((): number => 0),
  acceptDaemonAccountMcpList: jest.fn(),
  disconnectAccountMcpConnection: jest.fn(),
  getAccountMcpConnection: jest.fn(),
  invalidateAccountMcpConnections: jest.fn(),
  listAccountMcpConnections: jest.fn(),
  listAccountMcpUpstreamTools: jest.fn(),
  removeAccountMcpConnection: jest.fn(),
  setAccountMcpConnectionTools: jest.fn(),
  subscribeMcpScopeAccounts: (): void => undefined,
}));
jest.mock('../mcp/account-catalog', () => ({
  accountMcpConnectionsAvailable: (): boolean => mockAccount.available,
  withAccountMcpInventory: (index: unknown): Promise<unknown> =>
    Promise.resolve(index),
  normalizeAccountMcpSelections: (selections: unknown): Promise<unknown> =>
    Promise.resolve(selections),
  mergeAccountMcpInventory: (): [] => [],
}));
jest.mock('../mcp/account-routing', () => ({
  readMcpAccountIndexEntry: jest.fn(),
}));
jest.mock('../lib/canopy-cloud-account-store', () => ({
  peekCanopyCloudAccountIdentity: (): null => null,
  peekCanopyCloudAccountId: (): string | null => mockAccount.id,
  subscribeCanopyCloudAccountChanges: jest.fn(),
}));
jest.mock('../mcp/server-ref-rewrite', () => ({
  rewriteMcpServerRefs: jest.fn(),
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<MockStored> =>
    Promise.resolve(mockPreferences),
  updatePreferencesFile: async (
    updater: (
      stored: MockStored,
    ) => MockStored | null | Promise<MockStored | null>,
  ): Promise<MockStored> => {
    const patch = await updater(mockPreferences);
    if (!patch) return mockPreferences;
    await mockSaving.before();
    const { pendingInstalledItemUninstalls: pending, ...rest } = patch;
    const changed =
      pending !== undefined &&
      JSON.stringify(pending) !==
        JSON.stringify(mockPreferences.pendingInstalledItemUninstalls);
    if (changed) mockSavedEntries.push(pending);
    mockPreferences = {
      ...mockPreferences,
      ...rest,
      ...(changed && { pendingInstalledItemUninstalls: pending }),
    };
    return mockPreferences;
  },
}));
jest.mock('../mcp/http-proxy-service', () => ({
  getMcpHttpProxyService: jest.fn(() => ({
    setWindowAccessor: jest.fn(),
    setBroadcastHandlers: jest.fn(),
    refreshPreferredPortStatus: jest.fn(),
    ensureStarted: (): Promise<void> => Promise.resolve(),
    getPort: (): number => 4100,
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
jest.mock('../lib/window-send', () => ({
  ...jest.requireActual<typeof WindowSend>('../lib/window-send'),
  sendToAllWindows: jest.fn(),
}));
jest.mock('../plugins/plugin-service', () => ({
  loadMarketplacesCacheOnly: (): Promise<unknown> =>
    Promise.resolve({ success: true, data: { marketplaces: [] } }),
  pruneSelectionRefsForInstalledItem: (ref: unknown): Promise<void> => {
    mockPrunedPicks.push(ref);
    return Promise.resolve();
  },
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

const WINDOW = { sender: { id: 1 } };
const CONTROLLER = { sender: { id: CONTROLLER_ID } };
const OUTAGE = 'external.service_unavailable';
const NOT_OFFERED = 'external.background_service_unavailable';
const CHANGED = 'external.state_changed';
const NOW = '2026-12-07T00:00:00.000Z';
const HEX_ID = '5ca1ab1e0123456789abcdef01234567';
const SERVER_ID = 'd8607000-0000-4000-8000-000000000000';
const OTHER_ID = 'd8607000-0000-4000-8000-0000000000ff';
const CONFIGS = ['c1', 'c2'];
const SERVER = 'core.catalog.mcpServer.';
const ACCOUNT = 'core.catalog.mcpAccount.';
const SIGN_IN = 'core.integration.mcpOAuth.';
const SIGN_IN_START = `${SIGN_IN}signIn.start`;

const isRecord = (value: unknown): value is Params =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function record(value: unknown, key: string): Params {
  const found = isRecord(value) ? value[key] : undefined;
  if (!isRecord(found)) throw new Error(`no ${key}`);
  return found;
}
const readJson = async (path: string): Promise<unknown> => {
  const saved: unknown = JSON.parse(await readFile(path, 'utf8'));
  return saved;
};
const writeJson = (path: string, value: unknown): Promise<void> =>
  writeFile(path, JSON.stringify(value));
const outcome = (run: () => unknown): Promise<unknown> =>
  Promise.resolve()
    .then(run)
    .then(
      (value) => value,
      (error: unknown) => error,
    );
const codeOf = (error: unknown): string | undefined =>
  readErrorClassification(error)?.code;
const handler = (channel: string): ((...args: unknown[]) => unknown) => {
  const run = mockHandlers.get(channel);
  if (!run) throw new Error(`Missing ${channel} handler`);
  return run;
};
const rejectionText = (channel: string, error: unknown): string => {
  const { name, message } = toIpcRejection(channel, error);
  return formatIpcLegacyError(channel, `${name}: ${message}`);
};
const shownFor = async (
  channel: string,
  args: Args,
  event: unknown = WINDOW,
): Promise<ReturnType<typeof decodeIpcAppError>> =>
  decodeIpcAppError(
    rejectionText(
      channel,
      await outcome(() => handler(channel)(event, ...args)),
    ),
  );

type Hook = (run: () => Promise<unknown>, params: Params) => unknown;
const on = new Map<string, Hook>();
const sent: {
  op: string;
  params: Params;
  grants: unknown;
  metadata?: unknown;
  signal?: AbortSignal;
}[] = [];
const clears: [string, string[]][] = [];
const FRESH: {
  latched: boolean;
  recovering: boolean;
  reachable: boolean;
  refusing: Error | undefined;
  itemsReachable: boolean | undefined;
  elsewhere: boolean;
  closeAtWrite: boolean;
  custody: boolean;
  identity: string | undefined;
  admissionRefused: boolean;
  platform: 'darwin' | 'linux' | 'win32';
  lacks: string;
  deleteRevision: number;
  contextRevision: number;
  scopeHolds: () => boolean;
  clearFails: boolean;
  onConnect: () => void;
} = {
  latched: false,
  recovering: false,
  reachable: true,
  refusing: undefined,
  itemsReachable: undefined,
  elsewhere: false,
  closeAtWrite: false,
  custody: false,
  identity: 'generation-1',
  admissionRefused: true,
  platform: 'darwin',
  lacks: '',
  deleteRevision: 2,
  contextRevision: 4,
  scopeHolds: () => true,
  clearFails: false,
  onConnect: () => undefined,
};
let link: typeof FRESH & {
  closing: AbortController;
  session?: Promise<unknown>;
};
let accountListeners: Parameters<
  typeof subscribeCanopyCloudAccountChanges
>[0][];
const noteFallback = jest.fn();
let handlers: ReturnType<typeof createCoreMcpServerHandlers>;

const refused = (
  kind: CanopyClientError['payload']['kind'],
  code?: CanopyClientError['payload']['code'],
  message = 'Refused.',
): CanopyClientError =>
  new CanopyClientError({
    kind,
    ...(code && { code }),
    message,
    retry: { kind: 'never' },
  });
const refuse =
  (...args: Parameters<typeof refused>): Hook =>
  () =>
    Promise.reject(refused(...args));
const lost = (): unknown =>
  markUnreachable(new Error('socket closed'), 'connection_lost');
const neverRan: Hook = () => {
  throw lost();
};
const replyLost: Hook = async (run) => {
  await run();
  throw lost();
};
const closes: Hook = () => {
  link.closing.abort();
  throw new Error('socket closed');
};
const once = (op: string, hook: Hook): void => {
  on.set(op, (...args) => {
    on.delete(op);
    return hook(...args);
  });
};
async function unforwarded(): Promise<Error> {
  const pool = createElectronDaemonConnectionService({
    enabled: true,
    authorityId: 'local-desktop',
    attach: () => Promise.reject(new Error('unused')),
  });
  await pool.dispose();
  const refusal = await outcome(() =>
    pool.get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:mcp-servers',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: [],
      },
      new AbortController().signal,
    ),
  );
  if (!(refusal instanceof Error)) throw new Error('expected a refusal');
  return refusal;
}
const ops = (): string[] =>
  sent
    .map(({ op }) => op.replace(SERVER, ''))
    .filter((op) => op !== 'get' && op !== 'index.list')
    .map((op) => op.replace('core.workspace.', ''));
const sentTo = (op: string): Params[] =>
  sent.filter((call) => call.op === SERVER + op).map(({ params }) => params);

async function serve(op: string, params: Params): Promise<unknown> {
  if (op === 'core.workspace.context.get')
    return {
      context: { kind: 'personal' },
      revision: link.contextRevision,
      organizations: [],
      accountEpoch: 7,
      instanceId: 'core-context-1',
    };
  const definitions: Record<
    string,
    { params: { parse(value: unknown): unknown } } | undefined
  > = {
    ...CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  };
  const run: unknown =
    Reflect.get(handlers.queries, op) ?? Reflect.get(handlers.instructions, op);
  const definition = definitions[op];
  if (typeof run !== 'function' || !definition)
    throw new Error(`unexpected ${op}`);
  try {
    const answer: unknown = await Reflect.apply(run, undefined, [
      definition.params.parse(params),
      {
        requestId: 'mcp-golden',
        metadata: {},
        signal: new AbortController().signal,
        caller: {
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          clientInstanceId: 'electron-main:mcp-servers',
          principalId: 'local-desktop-user',
          grants: ['core.catalog.read', 'core.catalog.write'],
        },
      },
    ]);
    return answer;
  } catch (error) {
    throw error instanceof CanopyOperationError
      ? new CanopyClientError(error.payload)
      : error;
  }
}

let itemLoop: InstalledItemDaemonLoop | undefined;
async function connect(caller: unknown): Promise<unknown> {
  if (isInstalledItemUninstallCaller(caller) && itemLoop)
    return itemLoop.connection();
  if (link.session) return link.session;
  link.onConnect();
  if (link.refusing) throw link.refusing;
  const grants =
    isRecord(caller) && Array.isArray(caller.grants) ? caller.grants : [];
  const writes = grants.includes(CATALOG_GRANTS.write);
  if (link.closeAtWrite && writes) {
    link.closeAtWrite = false;
    link.closing.abort();
  }
  const { signal } =
    link.closing.signal.aborted && !writes
      ? new AbortController()
      : link.closing;
  const send = async (
    op: string,
    params: Params,
    options?: { signal?: AbortSignal; metadata?: unknown },
  ): Promise<unknown> => {
    if (signal.aborted) throw refused('cancelled', undefined, 'Closed.');
    sent.push({
      op,
      params,
      grants,
      signal: options?.signal,
      metadata: options?.metadata,
    });
    const run = (): Promise<unknown> => serve(op, params);
    const hook = on.get(op);
    return await (hook ? hook(run, params) : run());
  };
  return {
    client: {
      signal,
      manifest: {
        has: (_kind: string, op: string): boolean =>
          !link.lacks || !op.startsWith(link.lacks),
        schemaRevisions: new Map([
          ...Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
          [`${SERVER}delete`, link.deleteRevision],
          ['core.workspace.context.get', 2],
          [SIGN_IN_START, 3],
        ]),
      },
      query: send,
      instruction: send,
    },
  };
}

const serverPath = (id = SERVER_ID): string => paths.getMcpServerFilePath(id);
const indexPath = (): string => paths.getMcpServersIndexFilePath();
const config = (id: string): McpServerFile['server']['configs'][number] => ({
  id,
  name: id,
  description: '',
  enabled: true,
  envVars: {},
  extraArgs: [],
  extraHeaders: {},
  createdAt: NOW,
  updatedAt: NOW,
});
async function seed(
  id = SERVER_ID,
  configIds: readonly string[] = CONFIGS,
  files = { server: serverPath(id), index: indexPath() },
): Promise<void> {
  const about = { id, name: 'Fixture', description: '', type: 'http' };
  await mkdir(dirname(files.server), { recursive: true });
  await writeJson(files.server, {
    version: 1,
    server: {
      definition: {
        ...about,
        url: 'https://example.test/mcp',
        createdAt: NOW,
        updatedAt: NOW,
      },
      configs: configIds.map(config),
    },
  });
  await writeJson(files.index, {
    version: 1,
    servers: [
      {
        ...about,
        updatedAt: NOW,
        configs: configIds.map((name) => ({ id: name, name, enabled: true })),
      },
    ],
  });
}
const exists = (path = serverPath()): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (error: unknown): boolean => {
      if (Reflect.get(Object(error), 'code') === 'ENOENT') return false;
      throw error;
    },
  );
async function leaf(id = SERVER_ID): Promise<CatalogMcpServerLeafIdentity> {
  const stats = await lstat(serverPath(id), { bigint: true });
  return {
    device: String(stats.dev),
    inode: String(stats.ino),
    birth: String(stats.birthtimeNs),
    modified: String(stats.mtimeNs),
    size: String(stats.size),
  };
}
async function indexed(
  id = SERVER_ID,
): Promise<Record<string, unknown> | undefined> {
  const index = await readJson(indexPath());
  const rows: unknown[] =
    isRecord(index) && Array.isArray(index.servers) ? index.servers : [];
  const row = rows.find((entry) => isRecord(entry) && entry.id === id);
  return row === undefined ? undefined : enabledIn(row);
}
const enabledIn = (holder: unknown): Record<string, unknown> =>
  Object.fromEntries(
    (isRecord(holder) && Array.isArray(holder.configs)
      ? holder.configs
      : []
    ).flatMap((item: unknown) =>
      isRecord(item) && typeof item.id === 'string'
        ? [[item.id, item.enabled]]
        : [],
    ),
  );
const editJson = async (
  path: string,
  edit: (value: unknown) => void,
): Promise<void> => {
  const value = await readJson(path);
  edit(value);
  await writeJson(path, value);
};

let refreshTools: Parameters<typeof setMcpConnectionTestRoute>[0] | undefined;

const sharedDataDir = process.env.CANOPY_DATA_DIR;
let ownRoot = '';
beforeAll(async () => {
  ownRoot = await mkdtemp(join(await realpath(tmpdir()), 'canopy-mcp-'));
  process.env.CANOPY_DATA_DIR = join(ownRoot, 'data');
});
afterAll(async () => {
  if (sharedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = sharedDataDir;
  await rm(ownRoot, { recursive: true, force: true });
});
beforeAll(() => {
  registerMcpServerHandlers(() => null);
  refreshTools = jest.mocked(setMcpConnectionTestRoute).mock.calls.at(-1)?.[0];
  accountListeners = jest
    .mocked(subscribeCanopyCloudAccountChanges)
    .mock.calls.map(([listener]) => listener);
});
beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  link = { ...FRESH, closing: new AbortController() };
  on.clear();
  sent.length = 0;
  clears.length = 0;
  mockLogged.length = 0;
  mockForgottenInstalls.length = 0;
  mockPrunedPicks.length = 0;
  mockSavedEntries.length = 0;
  mockSaving.before = (): void => undefined;
  mockPreferences = {
    mcpHttpAuthDefaultHandler: 'canopy',
    mcpProxyPort: 4321,
  };
  Object.assign(mockAccount, { id: 'account-1', available: false });
  jest
    .mocked(accountRouting.readMcpAccountIndexEntry)
    .mockReset()
    .mockResolvedValue(undefined);
  jest
    .mocked(cloud.listAccountMcpConnections)
    .mockReset()
    .mockResolvedValue([]);
  jest.mocked(rewriteMcpServerRefs).mockReset();
  const dataRoot = paths.getDataDir();
  const repository = new McpServerDiskRepository(dataRoot);
  const checkOwner = createMcpDeleteProjectOwnerCheck(dataRoot);
  handlers = createCoreMcpServerHandlers({
    listStatuses: jest.fn(),
    listStatusesForAccount: jest.fn(),
    recordReportedHealth: jest.fn(),
    loadIndex: () => repository.loadIndexWithUrlBackfill(),
    loadServer: (id) => repository.loadServerView(id),
    saveServer: (params, signal) => repository.saveServer(params, signal),
    deleteServer: (id, signal, precondition, fence) =>
      repository.deleteServer(
        id,
        signal,
        precondition,
        fence &&
          (async (commit): Promise<void> => {
            if (!link.scopeHolds())
              throw new McpRemovalRefusedError('scope_changed');
            const { project } = fence;
            await commit(
              project &&
                (async (write): Promise<void> => {
                  await checkOwner(project);
                  await write();
                }),
            );
          }),
        (configIds): Promise<void> => {
          clears.push([id, [...configIds]]);
          return link.clearFails
            ? Promise.reject(new Error('The vault is locked.'))
            : Promise.resolve();
        },
      ),
    planDelete: (id, signal) => repository.planDelete(id, signal),
    setConfigEnabled: (...args) => repository.setConfigEnabled(...args),
    checkHealth: jest.fn(),
    testConnection: jest.fn(),
    getTools: jest.fn(),
    listDetected: jest.fn(),
    transportDigest: jest.fn(),
  });
  jest
    .spyOn(corePlatform, 'hostPlatformOperatingSystem')
    .mockImplementation(() => link.platform);
  jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
  jest.spyOn(electronDaemonHealth, 'getElectronDaemonHealth').mockReturnValue(
    standIn<ReturnType<typeof electronDaemonHealth.getElectronDaemonHealth>>({
      isLatched: () => link.latched || link.recovering,
      getHold: () => (link.recovering ? 'recovery' : 'none'),
      noteFallback,
      setConsumerEnabled: jest.fn(),
    }),
  );
  jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
    .mockImplementation(() =>
      link.reachable
        ? Promise.resolve({
            authorityId: 'local-desktop',
            canonicalDataRoot: link.elsewhere ? `${dataRoot}-else` : dataRoot,
          })
        : Promise.reject(new Error('daemon socket dir missing')),
    );
  jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue(
      standIn<
        ReturnType<typeof electronDaemonAccess.getElectronDaemonConnections>
      >({ get: connect }),
    );
  jest
    .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
    .mockImplementation(() =>
      link.custody
        ? {
            admissionIdentity: (): Promise<string | undefined> =>
              Promise.resolve(link.identity),
            admissionRefused: (): boolean => link.admissionRefused,
          }
        : null,
    );
});
afterAll(() => {
  jest.restoreAllMocks();
});

async function pairedComputer(): Promise<{
  invoke: (channel: string, args: Args) => Promise<unknown>;
  close: () => void;
}> {
  const version = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    appVersion: '1.4.0',
  };
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const nothing = (): void => undefined;
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: async (channel: string, args: unknown[]): Promise<unknown> => {
      try {
        return await handler(channel)(CONTROLLER, ...args);
      } catch (error) {
        throw new RpcPublicError(
          error instanceof Error ? error.message : 'Remote call failed.',
        );
      }
    },
    post: nothing,
    onPush: () => nothing,
    onClosed: () => nothing,
    destroy: nothing,
  };
  const session = new RemoteHostSession({
    session: responder,
    kind: 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<BridgeWindow.HostBridge> =>
      Promise.resolve(bridge),
    mainWindowPushes: { subscribe: (): (() => void) => nothing },
    uploads: new RemoteUploadStore(join(tmpdir(), 'mcp-controller-uploads')),
    readFile: (): Promise<{
      fileName: string;
      sizeBytes: number;
      modifiedAtMs: number;
      bytes: Uint8Array<ArrayBuffer>;
    }> => Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): true => true,
    version,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: nothing,
  });
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<unknown> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: nothing,
  });
  await controller.request(REMOTE_METHODS.hello, { version });
  await session.start();
  return {
    invoke: (channel, args) =>
      controller.request(REMOTE_METHODS.invoke, { channel, args: [...args] }),
    close: (): void => {
      controller.close('closed');
      session.rpc.close('closed');
    },
  };
}
async function overTunnel(channel: string, args: Args): Promise<unknown> {
  const paired = await pairedComputer();
  try {
    return await paired.invoke(channel, args);
  } finally {
    paired.close();
  }
}

const STORED = {
  url: 'https://svc:pa55word@mcp.example.invalid:8443/mcp?ref=main&token=t0k3n',
  authorizationUrl: 'https://auth.example.invalid/authorize?access_token=t0k3n',
  tokenUrl: 'https://tok3nuser:pa55word@auth.example.invalid/token',
};
const SECRETS = /pa55word|t0k3n|tok3nuser|h3ader|n3w/;
const storedFile = (urls = STORED, id = SERVER_ID): McpServerFile => ({
  version: 1,
  server: {
    definition: {
      id,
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
      createdAt: NOW,
      updatedAt: NOW,
    },
    configs: [],
  },
});
const definitionNow = async (): Promise<Params> =>
  record(record(await readJson(serverPath()), 'server'), 'definition');

describe('saving an MCP server from a paired computer', () => {
  let paired: Awaited<ReturnType<typeof pairedComputer>>;
  let consoles: jest.SpyInstance[];
  const answers: unknown[] = [];
  const { LOAD_SERVER, SAVE_SERVER, DELETE_SERVER, REWRITE_REFS } =
    MCP_SERVER_CHANNELS;
  beforeEach(async () => {
    answers.length = 0;
    consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (name) => jest.spyOn(console, name).mockImplementation(() => undefined),
    );
    await mkdir(dirname(serverPath()), { recursive: true });
    await writeJson(serverPath(), storedFile());
    paired = await pairedComputer();
  });
  afterEach(() => {
    paired.close();
    const told = [
      ...answers.flatMap((answer) =>
        answer instanceof Error
          ? [answer.message, String(answer), JSON.stringify(answer)]
          : JSON.stringify(answer),
      ),
      JSON.stringify([
        mockLogged,
        consoles.map((spy): unknown => spy.mock.calls),
      ]),
    ].join('\n');
    expect(told).not.toMatch(SECRETS);
  });
  const ask = async (channel: string, args: Args): Promise<unknown> => {
    const answer = await outcome(() => paired.invoke(channel, args));
    answers.push(answer);
    return answer;
  };
  const edited = async (change: Params = {}): Promise<Params> => {
    const server = record(await ask(LOAD_SERVER, [SERVER_ID]), 'server');
    return {
      ...server,
      definition: { ...record(server, 'definition'), ...change },
    };
  };

  it('refuses a save, a delete and a move while the service is down, and changes nothing', async () => {
    const before = await readFile(serverPath(), 'utf8');
    const server = await edited({ name: 'Renamed' });
    const fingerprint = stableStringify(
      projectMcpServerData((await readServer(SERVER_ID)).server),
    );
    link.latched = true;
    for (const [channel, args] of [
      [SAVE_SERVER, server],
      [DELETE_SERVER, SERVER_ID],
      [
        REWRITE_REFS,
        {
          from: [{ serverId: SERVER_ID }],
          to: { serverId: 'c7082b', configId: 'c1' },
          retire: { serverId: SERVER_ID, fingerprint },
        },
      ],
    ] as const)
      expect([channel, await ask(channel, [args])]).toEqual([
        channel,
        expect.objectContaining({ message: daemonOutageError().message }),
      ]);
    expect(rewriteMcpServerRefs).not.toHaveBeenCalled();
    expect(await readFile(serverPath(), 'utf8')).toBe(before);
  });

  it('shows addresses without their credentials and keeps every stored one when the server comes back unchanged', async () => {
    const view = await edited();
    expect(record(view, 'definition')).toMatchObject({
      url: 'https://mcp.example.invalid:8443/mcp?ref=main',
      oauth: {
        authorizationUrl: 'https://auth.example.invalid/authorize',
        tokenUrl: 'https://auth.example.invalid/token',
      },
    });
    await ask(SAVE_SERVER, [view]);
    const { url, headers, oauth } = storedFile().server.definition;
    expect(await definitionNow()).toMatchObject({ url, headers, oauth });
    expect(sentTo('save')).toMatchObject([{ sender: 'controller' }]);
  });

  it.each([
    ['another host', 'url', 'https://other.example.invalid:8443/mcp?ref=main'],
    [
      'the host in capitals',
      'url',
      'https://MCP.example.invalid:8443/mcp?ref=main',
    ],
    ['no port', 'url', 'https://mcp.example.invalid/mcp?ref=main'],
    ['another port', 'url', 'https://mcp.example.invalid:443/mcp?ref=main'],
    ['plain http', 'url', 'http://mcp.example.invalid:8443/mcp?ref=main'],
    [
      'a trailing slash',
      'url',
      'https://mcp.example.invalid:8443/mcp/?ref=main',
    ],
    ['another path', 'url', 'https://mcp.example.invalid:8443/other?ref=main'],
    ['another query', 'url', 'https://mcp.example.invalid:8443/mcp?ref=dev'],
    [
      'another sign-in page',
      'authorizationUrl',
      'https://other.example.invalid/authorize',
    ],
    [
      'another token address',
      'tokenUrl',
      'https://auth.example.invalid/token2',
    ],
  ])(
    'never sends a stored credential to a changed address: refuses %s',
    async (_case, field, address) => {
      const definition = record(await edited(), 'definition');
      const server = await edited(
        field === 'url'
          ? { url: address }
          : {
              oauth: {
                ...record(definition, 'oauth'),
                [field]: address,
              },
            },
      );
      const folder = dirname(serverPath());
      const files = async (): Promise<[string, string][]> =>
        Promise.all(
          (await readdir(folder))
            .sort()
            .map(async (name): Promise<[string, string]> => [
              name,
              await readFile(join(folder, name), 'utf8'),
            ]),
        );
      const before = await files();
      expect(await ask(SAVE_SERVER, [server])).toMatchObject({
        message: CONTROLLER_SERVER_URL_CHANGED,
      });
      expect(await files()).toEqual(before);
    },
  );

  it('stores an address with the credential the person typed, and any address where none was stored', async () => {
    const headers = { Authorization: 'Bearer n3w' };
    const typed = 'https://other.example.invalid/mcp?token=n3w';
    await ask(SAVE_SERVER, [await edited({ url: typed, headers })]);
    expect((await definitionNow()).url).toBe(typed);
    const plain = { ...STORED, url: 'https://mcp.example.invalid/mcp' };
    await writeJson(serverPath(), storedFile(plain));
    const moved = 'https://moved.example.invalid/mcp';
    await ask(SAVE_SERVER, [await edited({ url: moved, headers })]);
    expect((await definitionNow()).url).toBe(moved);
  });

  it("keeps a stored sign-in address that couldn't be shown and that the form left out", async () => {
    const hidden = {
      ...STORED,
      authorizationUrl: 'https://auth.example.invalid:8443/authorize@v2',
      tokenUrl: 'https://auth.example.invalid:8443/token@v2',
    };
    const file = storedFile(hidden);
    delete file.server.definition.headers;
    await writeJson(serverPath(), file);
    const view = await edited();
    expect(record(record(view, 'definition'), 'oauth')).toMatchObject({
      authorizationUrl: '',
      tokenUrl: '',
    });
    await ask(SAVE_SERVER, [
      await edited({
        description: 'An unrelated edit',
        oauth: { clientId: 'client' },
      }),
    ]);
    expect(await definitionNow()).toMatchObject({
      description: 'An unrelated edit',
      url: STORED.url,
      oauth: file.server.definition.oauth,
    });
  });

  it("shows this computer's own window the whole address and stores what it sends, a removed credential included", async () => {
    const view = await handler(LOAD_SERVER)(WINDOW, SERVER_ID);
    const server = record(view, 'server');
    const definition = record(server, 'definition');
    const { url, oauth } = storedFile().server.definition;
    expect(definition).toMatchObject({ url, oauth });
    await handler(SAVE_SERVER)(WINDOW, server);
    expect(await definitionNow()).toMatchObject({ url, oauth });
    const bare = 'https://mcp.example.invalid:8443/mcp';
    await handler(SAVE_SERVER)(WINDOW, {
      ...server,
      definition: { ...definition, url: bare },
    });
    expect((await definitionNow()).url).toBe(bare);
    expect(sentTo('save')).toMatchObject([
      { sender: 'local' },
      { sender: 'local' },
    ]);
  });
});

const CONNECTION = {
  id: 'conn-1',
  serverKey: 'sk',
  configId: 'cfg',
  displayName: 'C1',
  status: 'CONNECTED',
  routeId: 'r1',
  enabledTools: ['search'],
  kind: 'CURATED',
} as const;
const ACCOUNT_LIST = {
  connections: [CONNECTION],
  scopeAccounts: { accountId: 'account-1', claims: [] },
  fetchedAt: 1_000,
};
const answers =
  (value: unknown): Hook =>
  () =>
    Promise.resolve(value);

describe('account MCP connections through the background service', () => {
  const READS = [
    [MCP_SERVER_CHANNELS.GET_ACCOUNT, 'get', ['conn-1'], CONNECTION],
    [MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS, 'list', [], ACCOUNT_LIST],
    [
      MCP_SERVER_CHANNELS.LIST_ACCOUNT_UPSTREAM_TOOLS,
      'tools.listUpstream',
      ['conn-1'],
      { tools: [] },
    ],
  ] as const;
  const WRITES = [
    [
      MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
      'remove',
      ['conn-1', { unlessConnected: false }],
      { removed: true },
    ],
    [MCP_SERVER_CHANNELS.DISCONNECT_ACCOUNT, 'disconnect', ['conn-1'], {}],
    [
      MCP_SERVER_CHANNELS.SET_ACCOUNT_TOOLS,
      'tools.set',
      ['conn-1', ['a']],
      CONNECTION,
    ],
  ] as const;
  const EVERY = [...READS, ...WRITES];
  const inMain = [
    cloud.getAccountMcpConnection,
    cloud.listAccountMcpUpstreamTools,
    cloud.removeAccountMcpConnection,
    cloud.disconnectAccountMcpConnection,
    cloud.setAccountMcpConnectionTools,
  ].map((call) => jest.mocked(call));
  const UNCERTAIN = `${ACCOUNT}daemonUnavailable`;
  const mismatch = refuse('failed_precondition', `${ACCOUNT}accountMismatch`);
  const failed = refuse('invalid_argument', `${ACCOUNT}connectionFailed`);
  const everyOp = (hook: Hook): void => {
    for (const [, op] of EVERY) on.set(ACCOUNT + op, hook);
  };
  beforeEach(() => {
    mockAccount.available = true;
    link.custody = true;
    for (const [, op, , answer] of EVERY) on.set(ACCOUNT + op, answers(answer));
    for (const call of inMain) call.mockReset();
    jest.mocked(cloud.getAccountMcpConnection).mockResolvedValue({
      ...CONNECTION,
      id: 'own',
      enabledTools: null,
    });
    jest
      .mocked(cloud.removeAccountMcpConnection)
      .mockResolvedValue({ removed: true });
    jest.mocked(cloud.listAccountMcpUpstreamTools).mockResolvedValue([]);
  });
  const ranInMain = (): number =>
    inMain.reduce((sum, call) => sum + call.mock.calls.length, 0);

  it.each(['darwin', 'linux', 'win32'] as const)(
    'sends every call from a window on %s with the least permission, bound to its account, with a deadline that ends with the session',
    async (platform) => {
      link.platform = platform;
      const before = Date.now();
      for (const [channel, , args] of EVERY)
        await handler(channel)(WINDOW, ...args);
      expect(
        sent.map(({ op, params, grants }) => [op, params, grants]),
      ).toMatchObject(
        EVERY.map(([, op, [id, more]], at) => [
          ACCOUNT + op,
          {
            ...(id && { id }),
            ...(op === 'remove' && more),
            ...(op === 'tools.set' && { tools: more }),
            _meta: { expectedCloudAccountId: 'account-1' },
          },
          [
            at < READS.length
              ? CATALOG_GRANTS.mcpAccountRead
              : CATALOG_GRANTS.mcpAccountWrite,
          ],
        ]),
      );
      for (const { params } of sent) {
        const { deadlineAt } = record(params, '_meta');
        const wait = Date.parse(String(deadlineAt)) - before;
        expect(wait).toBeGreaterThanOrEqual(75_000);
        expect(wait).toBeLessThan(90_000);
      }
      expect(sent.some(({ signal }) => !signal || signal.aborted)).toBe(false);
      link.closing.abort();
      expect(sent.every(({ signal }) => signal?.aborted)).toBe(true);
      expect(ranInMain()).toBe(0);
    },
  );

  it('invalidates and refreshes the account list once per window', async () => {
    const listed = (): unknown[] =>
      sent.filter(({ op }) => op === ACCOUNT + 'list');
    const list = handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS);
    on.set(ACCOUNT + 'list', answers({ ...ACCOUNT_LIST, connections: [] }));
    await expect(list(WINDOW)).resolves.toEqual([]);
    expect(listed()).toHaveLength(1);
    expect(cloud.invalidateAccountMcpConnections).toHaveBeenCalledTimes(1);
    expect(cloud.listAccountMcpConnections).toHaveBeenCalledTimes(1);
    await expect(list(CONTROLLER)).resolves.toEqual([]);
    expect(listed()).toHaveLength(1);
    expect(cloud.invalidateAccountMcpConnections).toHaveBeenCalledTimes(2);
    expect(cloud.listAccountMcpConnections).toHaveBeenCalledTimes(2);
  });

  it("runs a Remote Control window's calls in the app, and keeps the app's own errors", async () => {
    for (const [channel, , args] of EVERY)
      await handler(channel)(CONTROLLER, ...args);
    expect(sent).toEqual([]);
    expect(ranInMain()).toBe(5);
    const own = new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
    jest.mocked(cloud.listAccountMcpUpstreamTools).mockRejectedValue(own);
    await expect(
      handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_UPSTREAM_TOOLS)(
        CONTROLLER,
        'conn-1',
      ),
    ).rejects.toBe(own);
  });

  it.each([
    [
      'held back',
      (): void => {
        link.latched = true;
      },
    ],
    [
      'not installed',
      (): void => {
        link.reachable = false;
      },
    ],
    [
      'not answering',
      (): void => {
        link.refusing = new Error('connect ECONNREFUSED');
      },
    ],
    [
      'still settling who is signed in',
      (): void => {
        link.identity = undefined;
        link.admissionRefused = false;
      },
    ],
  ])(
    'shows the outage for every call, and runs none in the app, while the service is %s',
    async (_case, arrange) => {
      arrange();
      for (const [channel, , args] of EVERY) {
        const shown = await shownFor(channel, args);
        expect([channel, shown]).toMatchObject([
          channel,
          {
            appError: { code: OUTAGE, detail: { message: OUTAGE } },
            operationFailure: {
              status: 'unavailable',
              retry: { kind: 'never' },
            },
          },
        ]);
        expect(shown?.operationFailure).not.toHaveProperty('code');
        expect(shown?.legacy).not.toMatch(
          /reload|restart|something went wrong|sign in/i,
        );
      }
      expect(sent).toEqual([]);
      expect(ranInMain()).toBe(0);
    },
  );

  it.each([
    ['the session closes', closes],
    [
      'the reply is lost',
      (): Promise<never> => Promise.reject(new Error('lost')),
    ],
    ['the service fails inside', refuse('internal')],
    ['the deadline passes', refuse('deadline_exceeded')],
    ['the call is cancelled', refuse('cancelled')],
    [
      "the cloud's outcome is unknown",
      refuse('unavailable', `${ACCOUNT}outcomeUnknown`),
    ],
    [
      'the signed-in account changes',
      (): Promise<unknown> => {
        link.identity = 'generation-2';
        return Promise.resolve({ removed: true });
      },
    ],
  ] satisfies [string, Hook][])(
    'says a change may have completed, and never sends it again, when %s',
    async (_case, hook) => {
      everyOp(hook);
      for (const [channel, , args] of WRITES) {
        link.closing = new AbortController();
        link.identity = 'generation-1';
        const shown = await shownFor(channel, args);
        expect([channel, shown]).toMatchObject([
          channel,
          {
            operationFailure: {
              status: 'unavailable',
              code: UNCERTAIN,
              retry: { kind: 'never' },
            },
            appError: {
              copy: {
                title: 'The change may have completed.',
                description: 'Refresh to check before you try again.',
              },
            },
          },
        ]);
        expect(shown?.legacy).toContain('The change may have completed.');
      }
      expect(sent).toHaveLength(3);
      expect(ranInMain()).toBe(0);
      expect(cloud.accountMcpConnectionsChanged).toHaveBeenCalledTimes(3);
    },
  );

  it('reads as an outage when the session closes during a read', async () => {
    everyOp(closes);
    for (const [channel, , args] of READS) {
      link.closing = new AbortController();
      expect(await shownFor(channel, args)).toMatchObject({
        appError: { code: OUTAGE },
      });
    }
    expect(ranInMain()).toBe(0);
  });

  it.each([
    ['nothing here offers it', refuse('capability_unavailable')],
    ['it finds nothing', refuse('not_found')],
    [
      'no host is attached',
      refuse('capability_unavailable', `${ACCOUNT}hostUnattached`),
    ],
    [
      'no account is provisioned',
      refuse('capability_unavailable', `${ACCOUNT}notProvisioned`),
    ],
    [
      'the cloud lacks connections',
      refuse('capability_unavailable', `${ACCOUNT}capabilityUnavailable`),
    ],
  ] satisfies [string, Hook][])(
    'reads in the app but refuses a change when the service declines because %s',
    async (_case, hook) => {
      everyOp(hook);
      await expect(
        handler(MCP_SERVER_CHANNELS.GET_ACCOUNT)(WINDOW, 'conn-1'),
      ).resolves.toMatchObject({ id: 'own' });
      const { payload } = await Promise.resolve(
        hook(() => Promise.resolve(), {}),
      ).then(
        () => refused('internal'),
        (error: unknown) =>
          error instanceof CanopyClientError ? error : refused('internal'),
      );
      const before = ranInMain();
      for (const [channel, , args] of WRITES)
        await expect(handler(channel)(WINDOW, ...args)).rejects.toMatchObject({
          payload: {
            kind: payload.kind,
            ...(payload.code && { code: payload.code }),
          },
        });
      expect(ranInMain()).toBe(before);
    },
  );

  it.each([
    ['the service has another account', (): void => everyOp(mismatch)],
    [
      'its lease lapsed before the send',
      (): void =>
        everyOp(refuse('not_found', undefined, DAEMON_LEASE_REQUIRED_MESSAGE)),
    ],
    [
      'nobody is signed in',
      (): void => {
        mockAccount.id = null;
      },
    ],
    [
      'the service keeps no accounts',
      (): void => {
        link.custody = false;
      },
    ],
    [
      'the service refused the account',
      (): void => {
        link.identity = undefined;
      },
    ],
    [
      "the service doesn't have the operation",
      (): void => {
        link.lacks = ACCOUNT;
      },
    ],
    [
      'the service serves another data folder',
      (): void => {
        link.elsewhere = true;
      },
    ],
  ])('makes a change once, in the app, when %s', async (_case, arrange) => {
    arrange();
    for (const [channel, , args] of WRITES)
      await handler(channel)(WINDOW, ...args);
    expect(ranInMain()).toBe(3);
    if (
      !mockAccount.id ||
      !link.custody ||
      !link.identity ||
      link.lacks ||
      link.elsewhere
    )
      expect(sent).toEqual([]);
    if (!link.custody)
      expect(
        electronDaemonAccess.getElectronDaemonFilesContext,
      ).not.toHaveBeenCalled();
  });

  it('never falls back under another account, and refuses a list read across a switch', async () => {
    const switching =
      (then: Hook): Hook =>
      (...args) => {
        mockAccount.id = 'account-2';
        return then(...args);
      };
    everyOp(switching(mismatch));
    for (const [channel, , args] of WRITES) {
      mockAccount.id = 'account-1';
      await expect(handler(channel)(WINDOW, ...args)).rejects.toMatchObject({
        payload: { code: `${ACCOUNT}accountUnavailable` },
      });
    }
    expect(ranInMain()).toBe(0);
    mockAccount.id = 'account-1';
    on.set(`${ACCOUNT}list`, answers(ACCOUNT_LIST));
    jest.mocked(cloud.listAccountMcpConnections).mockImplementation(() => {
      mockAccount.id = 'account-2';
      return Promise.reject(new Error('account-changed'));
    });
    await expect(
      handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS)(WINDOW),
    ).rejects.toMatchObject({ code: 'account-changed' });
  });

  it("passes on the cloud's own answers, and sends nothing for options it doesn't know", async () => {
    everyOp(failed);
    for (const [channel, , args] of WRITES)
      await expect(handler(channel)(WINDOW, ...args)).rejects.toMatchObject({
        payload: { code: `${ACCOUNT}connectionFailed` },
      });
    everyOp(refuse('invalid_argument', `${ACCOUNT}reauthRequired`));
    await expect(
      handler(MCP_SERVER_CHANNELS.LIST_ACCOUNT_UPSTREAM_TOOLS)(
        WINDOW,
        'conn-1',
      ),
    ).rejects.toThrow(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
    sent.length = 0;
    await expect(
      handler(MCP_SERVER_CHANNELS.REMOVE_ACCOUNT)(WINDOW, 'conn-1', {
        invalid: true,
      }),
    ).rejects.toThrow();
    expect(sent).toEqual([]);
    expect(ranInMain()).toBe(0);
  });

  it("removes an installed connection only after checking it's still the one meant, right before each attempt", async () => {
    const steps: string[] = [];
    const check = (): Promise<void> => {
      steps.push('check');
      return Promise.resolve();
    };
    const remove = `${ACCOUNT}remove`;
    on.set(remove, () => {
      steps.push('service');
      return Promise.resolve({ removed: true });
    });
    await expect(
      removeAccountMcpConnectionOnMain('conn-1', check),
    ).resolves.toEqual({ removed: true });
    expect(steps.splice(0)).toEqual(['check', 'service']);
    jest.mocked(cloud.removeAccountMcpConnection).mockImplementation(() => {
      steps.push('app');
      return Promise.resolve({ removed: true });
    });
    on.set(remove, (...args) => {
      steps.push('service');
      return mismatch(...args);
    });
    await removeAccountMcpConnectionOnMain('conn-1', check);
    expect(steps.splice(0)).toEqual(['check', 'service', 'check', 'app']);
    link.custody = false;
    await removeAccountMcpConnectionOnMain('conn-1', check);
    expect(steps.splice(0)).toEqual(['check', 'app']);
    const changed = new Error('account-changed');
    for (const custody of [true, false]) {
      link.custody = custody;
      sent.length = 0;
      await expect(
        removeAccountMcpConnectionOnMain('conn-1', () =>
          Promise.reject(changed),
        ),
      ).rejects.toBe(changed);
      expect(sent).toEqual([]);
    }
    expect(steps).toEqual([]);
  });

  it.each([
    ['the cloud refuses', failed, { code: `${ACCOUNT}connectionFailed` }],
    ['the session closes', closes, { code: UNCERTAIN }],
    ['the service is down', undefined, { kind: 'unavailable' }],
  ] as const)(
    'leaves an installed connection for the person to retry when %s',
    async (_case, hook, payload) => {
      if (hook) on.set(`${ACCOUNT}remove`, hook);
      else link.latched = true;
      await expect(
        removeAccountMcpConnectionOnMain('conn-1', () => Promise.resolve()),
      ).rejects.toMatchObject({ payload });
      expect(sent).toHaveLength(hook ? 1 : 0);
      expect(ranInMain()).toBe(0);
      expect(cloud.accountMcpConnectionsChanged).toHaveBeenCalledTimes(1);
    },
  );

  const catalog = jest.requireActual<typeof AccountCatalog>(
    '../mcp/account-catalog',
  );
  const references = (): Promise<unknown> =>
    catalog.loadAccountMcpRefConnections();
  const INDEX = { version: 1 as const, servers: [] };
  const inventory = (): Promise<unknown> =>
    catalog.withAccountMcpInventory(INDEX);
  const authorize = (): Promise<unknown> =>
    createBackgroundCapabilityResolver(() => Promise.resolve({ allow: true }))({
      selections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [{ serverId: 'account:conn-1', configId: 'cfg' }],
      },
    });

  it('lists full account rows for scheduled work, the server list and Installed Items', async () => {
    const generation = jest.mocked(cloud.accountMcpConnectionsGeneration);
    generation.mockReturnValue(7);
    await expect(references()).resolves.toEqual([CONNECTION]);
    expect(cloud.acceptDaemonAccountMcpList).toHaveBeenCalledWith(
      ACCOUNT_LIST,
      7,
      'account-1',
    );
    await references();
    generation.mockReturnValue(8);
    await references();
    expect(sent.map(({ params }) => [params.full, params.fresh])).toEqual([
      [true, true],
      [true, undefined],
      [true, true],
    ]);
    await expect(authorize()).resolves.toEqual({ allow: true });
    await expect(inventory()).resolves.toMatchObject({
      accountConnectionsAvailable: true,
      servers: [expect.objectContaining({ accountConnectionId: 'conn-1' })],
    });
    await expect(listInstalledAccountMcpConnections()).resolves.toEqual([
      CONNECTION,
    ]);
    expect(cloud.listAccountMcpConnections).not.toHaveBeenCalled();
  });
  it.each(['the service is down', 'the cloud refuses'] as const)(
    'calls account servers unavailable, never missing, when %s',
    async (why) => {
      const down = why === 'the service is down';
      if (down) link.latched = true;
      else on.set(`${ACCOUNT}list`, failed);
      await expect(authorize()).resolves.toEqual({
        allow: false,
        reason: 'unknown-provenance',
        transient: true,
      });
      await expect(references()).resolves.toBeNull();
      await expect(inventory()).resolves.toEqual({
        ...INDEX,
        ...(!down && {
          accountConnectionsAvailable: false,
          accountConnectionsUnavailableReason: 'unavailable',
        }),
      });
      expect(codeOf(await outcome(listInstalledAccountMcpConnections))).toBe(
        OUTAGE,
      );
      expect(cloud.listAccountMcpConnections).not.toHaveBeenCalled();
    },
  );

  it('uses no account row that is incomplete or read across a switch', async () => {
    on.set(
      `${ACCOUNT}list`,
      answers({ connections: [{ ...CONNECTION, routeId: undefined }] }),
    );
    await expect(references()).resolves.toBeNull();
    on.set(`${ACCOUNT}list`, () => {
      mockAccount.id = 'account-2';
      return Promise.resolve(ACCOUNT_LIST);
    });
    await expect(references()).resolves.toBeNull();
    expect(cloud.acceptDaemonAccountMcpList).not.toHaveBeenCalled();
  });

  const definitions = {
    ...CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  };
  it('caps what an account reply may hold', () => {
    const { connections, tools, textChars, longTextChars } =
      MCP_ACCOUNT_REPLY_LIMITS;
    const summary = Object.fromEntries(
      Object.entries(CONNECTION).filter(
        ([key]) => key !== 'routeId' && key !== 'enabledTools',
      ),
    );
    const named = (length: number): unknown[] =>
      Array.from({ length }, (_item, at) => ({ name: `t${at}` }));
    const list = definitions['core.catalog.mcpAccount.list'].result;
    const upstream =
      definitions['core.catalog.mcpAccount.tools.listUpstream'].result;
    const rows = [
      definitions['core.catalog.mcpAccount.get'].result,
      definitions['core.catalog.mcpAccount.tools.set'].result,
    ];
    const accepts = (extra: number): boolean[] => [
      list.safeParse({
        connections: Array.from({ length: connections + extra }, () => summary),
      }).success,
      upstream.safeParse({ tools: named(tools + extra) }).success,
      upstream.safeParse({
        tools: [{ name: 't', description: 'x'.repeat(longTextChars + extra) }],
      }).success,
      ...rows.flatMap((row) => [
        row.safeParse({
          ...CONNECTION,
          displayName: 'x'.repeat(textChars + extra),
        }).success,
        row.safeParse({
          ...CONNECTION,
          enabledTools: Array.from(
            { length: tools + extra },
            (_item, at) => `t${at}`,
          ),
        }).success,
      ]),
    ];
    expect(accepts(0)).toEqual(Array(7).fill(true));
    expect(accepts(1)).toEqual(Array(7).fill(false));
  });

  it('takes only plain connection ids, so an id can never change the address called', () => {
    const accepts = (id: string): boolean[] =>
      [
        definitions['core.catalog.mcpAccount.get'].params.safeParse({ id }),
        definitions[
          'core.catalog.mcpAccount.tools.listUpstream'
        ].params.safeParse({ id }),
        definitions['core.catalog.mcpAccount.remove'].params.safeParse({ id }),
        definitions['core.catalog.mcpAccount.disconnect'].params.safeParse({
          id,
        }),
        definitions['core.catalog.mcpAccount.tools.set'].params.safeParse({
          id,
          tools: null,
        }),
      ].map(({ success }) => success);
    for (const id of [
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
    ])
      expect([id, accepts(id)]).toEqual([id, Array(5).fill(false)]);
    for (const id of ['conn-1', '550e8400-e29b-41d4-a716-446655440000', 'a'])
      expect([id, accepts(id)]).toEqual([id, Array(5).fill(true)]);
  });

  const LISTED = [{ id: 'conn-1' }];
  it.each([
    [undefined, LISTED, 'settled', ['list', 'disconnect']],
    [undefined, [], 'settled', ['list']],
    [undefined, null, 'unresolved', ['list']],
    [{ status: 'unavailable' }, [{ id: 'other' }], 'settled', ['list']],
    [
      { status: 'permission_denied', effects: 'unknown' as const },
      [],
      'settled',
      ['list'],
    ],
    [{ status: 'permission_denied' }, [], 'settled', ['disconnect']],
    [{ status: 'not_found' }, LISTED, 'settled', ['list', 'disconnect']],
    [{ status: 'failed_precondition' }, [], 'settled', ['list']],
    [{ status: 'failed_precondition' }, null, 'unresolved', ['list']],
  ])(
    'after a cancelled sign-in whose removal failed with %j and a list of %j, is %s through %j',
    async (failure, rows, result, expected) => {
      const calls: string[] = [];
      const step = (name: string): Promise<void> => {
        calls.push(name);
        return Promise.resolve();
      };
      await expect(
        removeCancelledConnection(
          'conn-1',
          {},
          {
            remove: () => Promise.reject(new Error('failed')),
            failure: () => failure,
            list: () =>
              step('list').then(() =>
                rows ? rows : Promise.reject(new Error('offline')),
              ),
            disconnect: () => step('disconnect'),
          },
        ),
      ).resolves.toBe(result);
      expect(calls).toEqual(expected);
    },
  );
});

const TOOLS_ID = 'c7082b';
const ACCOUNT_ROW = { scope: 'account', authHandler: 'account' };
const accountRow = jest.requireMock<{ readMcpAccountIndexEntry: jest.Mock }>(
  '../mcp/account-routing',
).readMcpAccountIndexEntry;

describe('MCP server calls from a window', () => {
  const {
    LIST_STATUS,
    LOAD_INDEX,
    LOAD_SERVER,
    GET_TOOLS,
    LIST_DETECTED,
    SAVE_SERVER,
    DELETE_SERVER,
    CHECK_HEALTH,
    TEST_CONNECTION,
  } = MCP_SERVER_CHANNELS;
  const PROBES = [CHECK_HEALTH, TEST_CONNECTION] as const;
  const READS: readonly [string, Args][] = [
    [LIST_STATUS, []],
    [LOAD_INDEX, []],
    [LOAD_SERVER, [SERVER_ID]],
    [GET_TOOLS, [TOOLS_ID]],
    [LIST_DETECTED, [{ selections: { collectionIds: [], pluginRefs: [] } }]],
  ];
  beforeEach(async () => {
    await seed(TOOLS_ID, ['cfg-1']);
    await seed();
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'shows the outage for every server call on %s while the service is held back, and keeps the server',
    async (platform) => {
      Object.assign(link, { platform, latched: true });
      const before = await readFile(serverPath(), 'utf8');
      for (const [channel, args] of [
        ...READS,
        [SAVE_SERVER, [storedFile().server]] as const,
        [DELETE_SERVER, [SERVER_ID]] as const,
        ...PROBES.map((probe) => [probe, [SERVER_ID]] as const),
      ]) {
        const shown = await shownFor(channel, args);
        expect([channel, shown]).toMatchObject([
          channel,
          {
            appError: { code: OUTAGE, detail: { message: OUTAGE } },
            operationFailure: {
              status: 'unavailable',
              retry: { kind: 'never' },
            },
          },
        ]);
        expect(shown?.operationFailure).not.toHaveProperty('code');
      }
      expect(sent).toEqual([]);
      expect(await readFile(serverPath(), 'utf8')).toBe(before);
    },
  );

  it.each([
    ['a Remote Control window', CONTROLLER],
    ['the app itself', {}],
  ])(
    'reads in the app for %s while the service is held back, but never lists states or tests an account server there',
    async (_caller, event) => {
      link.latched = true;
      for (const [channel, args] of READS) {
        const answer = await outcome(() => handler(channel)(event, ...args));
        expect([channel, codeOf(answer) === OUTAGE]).toEqual([
          channel,
          channel === LIST_STATUS,
        ]);
        if (channel === LOAD_SERVER) expect(answer).not.toBeInstanceOf(Error);
      }
      const refusal = await outcome(readMcpServerIndexFromDaemon);
      expect(isMcpServerReadRefusal(refusal)).toBe(true);
      for (const channel of PROBES) {
        const probe = (): Promise<unknown> =>
          outcome(() => handler(channel)(event, TOOLS_ID));
        accountRow.mockResolvedValue(ACCOUNT_ROW);
        expect(codeOf(await probe())).toBe(OUTAGE);
        accountRow.mockResolvedValueOnce(undefined);
        expect(codeOf(await probe())).toBe(OUTAGE);
        accountRow.mockRejectedValue(refusal);
        expect(await probe()).toBe(refusal);
      }
      expect(sent).toEqual([]);
    },
  );

  it.each([
    ['the connection it was tested on', 'conn-1', 'conn-1-rev', false, true],
    ['that connection at other settings', 'conn-1', 'other-rev', false, false],
    ['that connection without its settings', 'conn-1', undefined, false, false],
    ['another connection', 'conn-2', 'conn-1-rev', false, false],
    ['no connection', undefined, undefined, false, false],
    ['a sign-in that was since replaced', 'conn-1', 'conn-1-rev', true, false],
  ])(
    "keeps an account server's tools only when the test names %s",
    async (_case, connection, revision, stale, kept) => {
      accountRow.mockResolvedValue(ACCOUNT_ROW);
      const about = { serverId: TOOLS_ID, configId: 'cfg-1' };
      const probed = {
        message: 'Connected',
        ...(stale && { accountProbeStale: true }),
      };
      const tested = { ...about, success: true, tools: ['list_issues'] };
      on.set(
        `${SERVER}connection.test`,
        answers({
          ...tested,
          ...probed,
          ...(connection && { accountConnectionId: connection }),
          ...(revision && { accountConnectionRevision: revision }),
        }),
      );
      on.set(
        `${SERVER}health.check`,
        answers({ ...about, status: 'healthy', checkedAt: NOW, ...probed }),
      );
      expect(await handler(TEST_CONNECTION)(WINDOW, TOOLS_ID)).toEqual({
        ...tested,
        message: 'Connected',
      });
      expect(jest.mocked(writeMcpToolsCacheEntry).mock.calls).toEqual(
        kept
          ? [
              [
                TOOLS_ID,
                'cfg-1',
                expect.objectContaining({
                  tools: ['list_issues'],
                  sourceFingerprint: 'fixture',
                }),
              ],
            ]
          : [],
      );
      const records = stale
        ? []
        : [[expect.objectContaining({ serverId: TOOLS_ID }), 0]];
      expect(jest.mocked(recordMcpServerHealth).mock.calls).toEqual(records);
      jest.mocked(recordMcpServerHealth).mockClear();
      expect(await handler(CHECK_HEALTH)(WINDOW, TOOLS_ID)).toEqual({
        ...about,
        status: 'healthy',
        checkedAt: NOW,
        message: 'Connected',
      });
      expect(recordMcpServerHealth).toHaveBeenCalledTimes(stale ? 0 : 1);
      expect(jest.mocked(recordMcpServerHealth).mock.calls).toEqual(records);
      expect(readMcpOAuthTokenRevision).not.toHaveBeenCalled();
    },
  );

  it("refreshes an account server's tools for the signed-in account, and never while signed out", async () => {
    accountRow.mockResolvedValue(ACCOUNT_ROW);
    const about = { serverId: TOOLS_ID, configId: 'cfg-1' };
    on.set(
      `${SERVER}connection.test`,
      answers({
        ...about,
        success: true,
        message: 'Connected',
        tools: ['list_issues'],
        accountConnectionId: 'conn-1',
        accountConnectionRevision: 'conn-1-rev',
      }),
    );
    await refreshTools?.(TOOLS_ID, 'cfg-1');
    const asked = sent.map(({ op, params }) => [op, params]);
    expect(asked).toEqual([
      [
        `${SERVER}connection.test`,
        { ...about, _meta: { expectedCloudAccountId: 'account-1' } },
      ],
    ]);
    const tools: unknown = expect.objectContaining({ tools: ['list_issues'] });
    const written = jest.mocked(writeMcpToolsCacheEntry).mock.calls;
    expect(written).toEqual([[TOOLS_ID, 'cfg-1', tools]]);
    mockAccount.id = null;
    await expect(refreshTools?.(TOOLS_ID, 'cfg-1')).rejects.toThrow();
    expect([sent.length, written.length]).toEqual([1, 1]);
  });

  it("lists an account connection's tools for its account, and asks the person to sign in when there is none", async () => {
    mockAccount.available = true;
    accountRow.mockResolvedValue(ACCOUNT_ROW);
    const DISCOVER = `${SERVER}accountTools.discover`;
    const code = `${SERVER}accountSignInRequired`;
    const signIn = refuse('failed_precondition', code);
    const asksToSignIn = async (channel: string, id: string): Promise<void> => {
      const shown = await shownFor(channel, [id]);
      expect([channel, shown]).toMatchObject([
        channel,
        {
          appError: {
            code: 'external.sign_in_required',
            copy: { title: ACCOUNT_MCP_SIGN_IN_MESSAGE },
          },
          operationFailure: { status: 'failed_precondition', code },
          legacy: `Error: ${ACCOUNT_MCP_SIGN_IN_MESSAGE}`,
        },
      ]);
    };
    const found = jest.mocked(cloud.getAccountMcpConnection);
    found.mockResolvedValue({
      ...CONNECTION,
      id: 'conn-7',
      enabledTools: null,
    });
    const discovered = { tools: ['list_issues'], discoveredAt: NOW };
    on.set(DISCOVER, answers(discovered));
    await expect(handler(GET_TOOLS)(WINDOW, 'account:conn-7')).resolves.toEqual(
      discovered,
    );
    expect(sent.map(({ op, params }) => [op, params])).toEqual([
      [
        DISCOVER,
        {
          connectionId: 'conn-7',
          _meta: { expectedCloudAccountId: 'account-1' },
        },
      ],
    ]);
    for (const op of [
      'accountTools.discover',
      'health.check',
      'connection.test',
    ])
      on.set(SERVER + op, signIn);
    await asksToSignIn(GET_TOOLS, 'account:conn-7');
    for (const probe of PROBES) await asksToSignIn(probe, TOOLS_ID);
    sent.length = 0;
    mockAccount.id = null;
    await asksToSignIn(GET_TOOLS, 'account:conn-7');
    for (const probe of PROBES) await asksToSignIn(probe, TOOLS_ID);
    found.mockRejectedValue(
      new CanopyCloudClientError('missing-api-key', 'Sign in first.'),
    );
    await expect(
      handler(GET_TOOLS)(WINDOW, 'account:conn-7'),
    ).rejects.toMatchObject({ code: 'missing-api-key' });
    expect(sent).toEqual([]);
  });

  describe('signing in to a server', () => {
    const ids = { serverId: SERVER_ID, configId: 'c1' };
    const device = { kind: 'device', ...ids };
    const HELD_PORT = {
      revision: 3,
      proxyPort: 4100,
      callbackListener: 'daemon',
    };
    const start = (request: unknown, event: unknown = WINDOW): unknown =>
      outcome(() =>
        handler(MCP_SERVER_CHANNELS.START_OAUTH_LOGIN)(event, request),
      );
    const started = (): Params[] =>
      sent.filter(({ op }) => op === SIGN_IN_START).map(({ params }) => params);
    beforeEach(() => noteMcpOAuthSeedAttempted());

    it.each([
      [
        'the account sign-in',
        'failed_precondition',
        'accountHandled',
        MCP_ACCOUNT_RECONNECT_DETAIL,
      ],
      [
        'a setup that is still there',
        'not_found',
        'configNotFound',
        `Config c1 not found on server ${SERVER_ID}`,
      ],
      [
        'stored values that are gone',
        'unavailable',
        'serverSecretsUnavailable',
        MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
      ],
    ] as const)(
      'asks for %s when the service says so, and leaves reading the server to it',
      async (_case, kind, code, shown) => {
        await rm(serverPath());
        const secrets = code === 'serverSecretsUnavailable';
        on.set(
          SIGN_IN_START,
          refuse(kind, `${SIGN_IN}${code}`, secrets ? shown : 'Refused.'),
        );
        expect(await start({ ...ids, force: true })).toMatchObject({
          message: shown,
          ...(secrets && { payload: { code: `${SIGN_IN}${code}` } }),
        });
        expect(started()).toEqual([
          { subject: device, ...HELD_PORT, force: true },
        ]);
      },
    );

    it('sends a plugin server only the variables its plugin declares, once asked for them', async () => {
      const plugin = {
        marketplaceId: 'market',
        pluginName: 'plugin',
        serverName: 'server',
        provider: 'codex',
      };
      const server = { serverId: 'a'.repeat(32), configId: 'b'.repeat(32) };
      const missing = 'Marketplace "market" not found.';
      jest.replaceProperty(process, 'env', {
        ...process.env,
        CANOPY_TEST_PLUGIN_TEAM: 'blue',
        CANOPY_TEST_PLUGIN_OTHER: 'private',
      });
      on.set(SIGN_IN_START, () => {
        if (started().length === 2)
          return Promise.resolve({ status: 'completed', server });
        throw new CanopyClientError({
          kind: 'failed_precondition',
          message: 'This plugin server needs environment variables.',
          details: {
            reason: 'environment_required',
            names: ['CANOPY_TEST_PLUGIN_TEAM', 'CANOPY_TEST_PLUGIN_ABSENT'],
          },
          retry: { kind: 'never' },
        });
      });
      expect(await start({ plugin })).toEqual({ status: 'completed' });
      const subject = { kind: 'plugin', ...plugin };
      const environment = { CANOPY_TEST_PLUGIN_TEAM: 'blue' };
      expect(started()).toEqual([
        { subject, ...HELD_PORT },
        { subject: { ...subject, environment }, ...HELD_PORT },
      ]);
      expect(jest.mocked(refreshCodexSessionsAfterMcpOAuth).mock.calls).toEqual(
        [[server]],
      );
      on.set(
        SIGN_IN_START,
        refuse('not_found', `${SIGN_IN}configNotFound`, missing),
      );
      expect(await start({ plugin })).toMatchObject({ message: missing });
    });

    it('starts nothing once the server changed since the person was shown it', async () => {
      const mainFrame = {};
      const sender = {
        id: 1,
        mainFrame,
        isDestroyed: (): boolean => false,
        on: jest.fn(),
        once: jest.fn(),
      };
      const configurationRevision = 'c'.repeat(64);
      const attempt = (attemptId = randomUUID()): unknown =>
        start(
          {
            ...ids,
            attemptId,
            expectedAccountId: null,
            configurationRevision,
            startDeadlineMs: Date.now() + 60_000,
          },
          { sender, senderFrame: mainFrame },
        );
      const check = `${SIGN_IN}signIn.configuration.check`;
      const done = { status: 'completed', completion: 'already_authorized' };
      mockAccount.id = null;
      on.set(SIGN_IN_START, answers(done));
      on.set(check, answers({ current: false }));
      expect(await attempt()).toEqual({ status: 'failed' });
      expect(sent.map(({ op, params }) => [op, params])).toEqual([
        [check, { ...ids, configurationRevision }],
      ]);
      on.set(check, answers({ current: true }));
      const attemptId = randomUUID();
      expect(await attempt(attemptId)).toEqual(done);
      expect(sent.find(({ op }) => op === SIGN_IN_START)?.metadata).toEqual({
        idempotencyKey: attemptId,
      });
      expect(started()).toMatchObject([
        { subject: device, keyed: { configurationRevision } },
      ]);
    });
  });
});

describe('the states of all servers, from the background service', () => {
  const STATUS = `${SERVER}status.list`;
  const REPORT = `${ACCOUNT}reauth.report`;
  const MARK = {
    serverId: 'notion',
    configId: 'default',
    routeId: 'cloud-route-1',
  };
  const set = { ...MARK, reauthRequired: true };
  const cleared = { ...MARK, reauthRequired: false };
  const row = (serverId: string): object => ({
    serverId,
    transport: 'http',
    connectionStatus: 'connected',
    reachability: 'unknown',
    configs: [{ configId: 'default', authStatus: 'connected' }],
  });
  const list = (): Promise<unknown> =>
    outcome(() => handler(MCP_SERVER_CHANNELS.LIST_STATUS)(WINDOW));
  const paramsOf = (wanted: string): Params[] =>
    sent.filter(({ op }) => op === wanted).map(({ params }) => params);
  const reports = (): object[] =>
    paramsOf(REPORT).map(({ replace, marks }) => ({ replace, marks }));
  const carried = (): unknown => paramsOf(STATUS).at(-1)?.reauth;
  const switchTo = (id: string): void => {
    mockAccount.id = id;
    const at = '2026-12-01T00:00:00.000Z';
    for (const listener of accountListeners)
      listener({
        apiKey: `key-${id}`,
        capabilities: [],
        account: {
          id,
          name: id,
          email: `${id}@example.com`,
          role: 'DEVELOPER',
        },
        createdAt: at,
        updatedAt: at,
      });
  };
  const serviceStarts = (): void => {
    link.closing.abort();
    link.closing = new AbortController();
    link.session = undefined;
    link.session = connect({ grants: [CATALOG_GRANTS.write] });
  };
  const delivered = async (): Promise<void> => {
    while (unconfirmedAccountMcpReauthReport(mockAccount.id ?? ''))
      await new Promise((resolve) => setTimeout(resolve, 1));
  };
  const lapse = (route = MARK, local = 'route-1'): void => {
    registerAccountMcpRouteStatus(
      local,
      route.serverId,
      route.configId,
      route.routeId,
    );
    setAccountMcpRouteReauthRequired(local, true);
  };
  beforeEach(() => {
    link.custody = true;
    mockAccount.available = true;
    switchTo('account-1');
    dropAccountMcpReauthMarks();
    serviceStarts();
    on.set(STATUS, answers({ statuses: [row('linear')] }));
    on.set(REPORT, answers({}));
  });
  afterEach(async () => {
    switchTo('account-1');
    on.set(REPORT, answers({}));
    for (const local of ['route-1', 'route-2'])
      removeAccountMcpRouteStatus(local);
    await delivered();
    dropAccountMcpReauthMarks();
  });

  it.each([
    ['names the account signed in', true, 'account-1'],
    ['names none when nobody is signed in', true, null],
    ['names none in a build without account connections', false, 'account-1'],
  ])('are shown as they came: %s', async (_case, available, id) => {
    Object.assign(mockAccount, { available, id });
    expect(await list()).toEqual([row('linear')]);
    const named = available && id !== null;
    expect(paramsOf(STATUS)).toEqual([
      named
        ? expect.objectContaining({
            revision: 2,
            _meta: { expectedCloudAccountId: id },
          })
        : { revision: 2 },
    ]);
    if (!named) expect(reports()).toEqual([]);
  });

  it.each([
    ['the service noticed', { statuses: [], accountChanged: true }],
    ['only the app noticed', { statuses: [row('notion')] }],
  ])(
    'are read again for the new account when %s a switch during the read',
    async (_case, answer) => {
      once(STATUS, () => {
        switchTo('account-2');
        on.set(STATUS, answers({ statuses: [row('linear')] }));
        return Promise.resolve(answer);
      });
      expect(await list()).toEqual([row('linear')]);
      expect(paramsOf(STATUS).map(({ _meta }) => _meta)).toEqual([
        { expectedCloudAccountId: 'account-1' },
        { expectedCloudAccountId: 'account-2' },
      ]);
    },
  );

  it('learn at once when a connection needs a new sign-in or no longer does, again after the service restarts, and never across accounts', async () => {
    lapse();
    await delivered();
    serviceStarts();
    resendAccountMcpReauthMarks();
    await delivered();
    setAccountMcpRouteReauthRequired('route-1', false);
    await delivered();
    expect(reports()).toEqual([
      { replace: true, marks: [set] },
      { replace: true, marks: [set] },
      { replace: false, marks: [cleared] },
    ]);
    setAccountMcpRouteReauthRequired('route-1', true);
    removeAccountMcpRouteStatus('route-1');
    await delivered();
    expect(reports().length).toBeGreaterThan(3);
    expect(reports().at(-1)).toEqual({ replace: false, marks: [cleared] });

    lapse();
    await delivered();
    switchTo('account-2');
    expect(
      isAccountMcpReauthRequired(MARK.serverId, MARK.configId, MARK.routeId),
    ).toBe(false);
    setAccountMcpRouteReauthRequired('route-1', true);
    await list();
    expect(carried()).toEqual({ replace: true, marks: [] });
    await delivered();
    expect(reports().at(-1)).toEqual({ replace: true, marks: [] });
  });

  let answerHung: (answer: object) => void = () => undefined;
  let hung: Promise<unknown>;
  beforeEach(() => {
    hung = new Promise((resolve) => (answerHung = resolve));
  });
  it.each([
    ['is lost', refuse('unavailable')],
    ['hangs', (): Promise<unknown> => hung],
  ])(
    'still load while the report of a lapsed sign-in %s, and carry it themselves, without one that can never be valid',
    async (_case, hook) => {
      on.set(REPORT, hook);
      lapse({ ...MARK, serverId: 'linear', routeId: '' }, 'route-2');
      lapse();
      expect(await list()).toEqual([row('linear')]);
      expect(carried()).toEqual({ replace: true, marks: [set] });
      on.set(REPORT, answers({}));
      answerHung({});
      await delivered();
      expect(reports().at(-1)).toEqual({ replace: true, marks: [set] });
      await list();
      expect(carried()).toBeUndefined();
    },
  );
});

it('recognises a lapsed connection by the words the background service sends', async () => {
  const service = await readFile(
    join(
      __dirname,
      '../../../../../packages/core-runtime/src/node/daemon/control-plane.ts',
    ),
    'utf8',
  );
  for (const message of Object.values(DAEMON_LEASE_FENCED_MESSAGES))
    expect(service).toContain(`message: '${message}'`);
});

describe('MCP servers on screen', () => {
  type DialogProps = Parameters<typeof McpServersTab.McpServerDialog>[0];
  type Hooks = ReturnType<typeof UseAccountMcpActions.useAccountMcpActions>;
  let react: typeof ReactModule;
  let reactDom: typeof ReactDomClient;
  let instrumentation: typeof DesktopInstrumentationClient;
  let ui: typeof UiSharedLib;
  let tab: typeof McpServersTab;
  let ipcAppError: typeof IpcAppError;
  let capability: typeof UiAppCapability;
  let removal: typeof McpRemovalProtocol;
  let hooks: typeof UseAccountMcpActions;
  let dom: JSDOM;
  let nodeCustomEvent: typeof CustomEvent;
  const globals: string[] = [];
  let host: HTMLDivElement;
  let root: ReactDomClient.Root;
  let disposeResolver: () => void;

  beforeAll(async () => {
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
      globals.push(key);
    }
    nodeCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = dom.window.CustomEvent;
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    react = await import('react');
    reactDom = await import('react-dom/client');
    instrumentation = await import('@canopy/desktop-instrumentation/client');
    ui = await import('@canopy/ui-shared/lib');
    tab = await import('../../renderer/src/components/pages/McpServersTab');
    ipcAppError = await import('../../renderer/src/lib/ipc-app-error');
    capability = await import('@canopy/ui-app/capability');
    removal = await import('@canopy/protocol/mcp-removal');
    hooks = await import('../../renderer/src/hooks/useAccountMcpActions');
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    globalThis.CustomEvent = nodeCustomEvent;
    for (const key of globals) Reflect.deleteProperty(globalThis, key);
    dom.window.close();
  });
  beforeEach(() => {
    disposeResolver = instrumentation.setClientAppErrorResolver(
      ipcAppError.resolveIpcAppError,
    );
    host = document.createElement('div');
    document.body.append(host);
    root = reactDom.createRoot(host);
    give({});
  });
  afterEach(() => {
    react.act(() => root.unmount());
    host.remove();
    disposeResolver();
  });

  const stub = (overrides: object): unknown =>
    new Proxy(overrides, {
      get: (target, key): unknown =>
        key === 'then' || typeof key !== 'string'
          ? undefined
          : (Reflect.get(target, key) ??
            ((): Promise<void> => Promise.resolve())),
    });
  function give(mcpServers: object, shown = '', hasApiKey = true): void {
    const decoded = decodeIpcAppError(shown);
    const known =
      (value: unknown) =>
      (message: string): unknown =>
        message === shown ? value : undefined;
    const account = { id: 'acct-1', email: 'a@example.com', name: 'A' };
    for (const [key, value] of Object.entries({
      api: stub({
        loadCanopyCloudAccount: () =>
          Promise.resolve({
            read: 'ok',
            hasApiKey,
            capabilities: [],
            ...(hasApiKey && {
              authMode: 'oauth',
              credentialSource: 'oauth',
              account,
            }),
          }),
        loadPreferences: () => Promise.resolve({}),
      }),
      appErrors: {
        resolve: known(decoded?.appError),
        resolveOperationFailure: known(decoded?.operationFailure),
      },
      mcpServers: stub({
        loadIndex: () => Promise.resolve({ servers: [] }),
        listAccountConnections: () => Promise.resolve([]),
        ...mcpServers,
      }),
    }))
      Object.defineProperty(window, key, { configurable: true, value });
  }
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 15; turn += 1)
      await react.act(async () => {
        await Promise.resolve();
      });
  };
  const text = (testId: string): string =>
    document.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '';
  const labelled = (label: string): HTMLButtonElement | undefined =>
    [...document.querySelectorAll('button')].find(
      (button) => button.textContent === label,
    );
  async function click(
    button: HTMLButtonElement | null | undefined,
  ): Promise<void> {
    if (!button) throw new Error('no button');
    expect(button.disabled).toBe(false);
    react.act(() => button.click());
    await settle();
  }
  const clickId = (testId: string): Promise<void> =>
    click(
      document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`),
    );
  const dialog = (props: Partial<DialogProps>): void =>
    react.act(() =>
      root.render(
        react.createElement(tab.McpServerDialog, {
          serverId: null,
          onClose: (): void => undefined,
          onSaved: (): Promise<void> => Promise.resolve(),
          ...props,
        }),
      ),
    );
  const listed: NonNullable<DialogProps['accountConnection']> = {
    ...CONNECTION,
    serverKey: 'probe',
    configId: 'default',
    enabledTools: null,
  };

  it.each([
    ['a failure the app recorded', true],
    ["a failure it couldn't identify", false],
  ])(
    'after a move to this device that left some chats behind, shows %s',
    async (_case, typed) => {
      const TITLE =
        "Couldn't move every project and chat to the new MCP server.";
      const channel = MCP_SERVER_CHANNELS.REWRITE_REFS;
      const shown = typed
        ? rejectionText(
            channel,
            refused('unavailable', `${SERVER}rewriteIncomplete`, TITLE),
          )
        : formatIpcLegacyError(channel, TITLE);
      const recorded = createAppError('external.mcp_refs_move_incomplete', {
        source: `ipc:${channel}`,
        randomBytes: (length) => new Uint8Array(length).fill(7),
      });
      const rewrite = jest.fn(() => Promise.reject(new Error(shown)));
      const server = { ...storedFile().server, configs: [config('default')] };
      const saved = {
        server: {
          ...server,
          definition: { ...server.definition, id: 'dev-1' },
        },
      };
      give({
        rewriteServerRefs: rewrite,
        saveServer: () => Promise.resolve(saved),
        loadServer: () => Promise.resolve(saved),
      });
      Object.defineProperty(window, 'appErrors', {
        configurable: true,
        value: {
          resolve: (message: string): unknown =>
            typed && message === shown
              ? { ...recorded, recordedBy: 'desktop-main' }
              : undefined,
          resolveOperationFailure: (message: string): unknown =>
            typed && message === shown
              ? {
                  status: 'unavailable',
                  code: `${SERVER}rewriteIncomplete`,
                  retry: { kind: 'never' },
                  effects: 'unknown',
                }
              : undefined,
        },
      });
      const records: AppErrorRecord[] = [];
      const errors = createAppErrorHandler({
        sinks: [(entry): void => void records.push(entry)],
        host: 'desktop-renderer',
        appVersion: '1.0.0',
        randomBytes: (length) => new Uint8Array(length).fill(7),
      });
      const recorder = createSurfacedErrorRecorder({
        report: (value, options) => errors.report(value, options),
        recordsMessageText: false,
      });
      const dispose = ui.setSurfacedErrorRecorder((input) =>
        recorder.record(input),
      );
      const reloaded: string[] = [];
      const show = (serverId: string | null): void =>
        dialog({
          serverId,
          accountConnection: {
            ...listed,
            kind: 'CUSTOM',
            upstreamHost: 'example.com',
            hasExtraHeaders: false,
          },
          entryAction: 'move-to-device',
          onSaved: () => {
            reloaded.push('dev-1');
            show('dev-1');
            return Promise.resolve();
          },
        });
      try {
        show(null);
        await settle();
        await clickId('mcp-move-to-device-confirm');
        expect(reloaded).toEqual(typed ? ['dev-1'] : []);
        expect(document.body.textContent).toContain(TITLE);
        expect(text('mcp-server-move-failure').includes(TITLE)).toBe(typed);
        expect(labelled('Try again')).toBeUndefined();
        expect(rewrite).toHaveBeenCalledTimes(1);
        if (!typed) {
          expect(text('mcp-move-to-device-confirm')).toBe('');
          return;
        }
        expect(records).toEqual([]);
        await click(labelled('Cancel'));
        expect(text('mcp-server-move-failure')).toBe('');
      } finally {
        dispose();
        recorder.dispose();
        errors.dispose();
      }
    },
  );

  describe('in the notice after an action that was left unfinished', () => {
    let operations: typeof McpManagementOperations;
    let failures: typeof ActionFailureStore;
    beforeAll(async () => {
      operations =
        await import('../../renderer/src/components/mcp/mcpManagementOperations');
      failures = await import('../../renderer/src/stores/actionFailureStore');
    });
    beforeEach(() => failures.resetActionFailures());
    afterEach(() => failures.resetActionFailures());
    const notice = (): ReturnType<
      (typeof ActionFailureStore)['useActionFailureStore']['getState']
    >['failures'][string] =>
      failures.useActionFailureStore.getState().failures['page:customize'];
    const retry = async (): Promise<void> => {
      const failure = notice();
      if (!failure?.retry) throw new Error('No retry is offered');
      await failures.retryActionFailure('page:customize', failure.seq);
    };

    it.each([
      ['to the account', false, 'sk'],
      ['back to this device', true, SERVER_ID],
    ])(
      'moves chats left behind by a move %s when retried, but not once the server moved again',
      async (_case, cancels, to) => {
        const url = 'https://example.com/mcp';
        const device = {
          definition: { id: SERVER_ID, name: 'Probe', type: 'http', url },
          configs: [config('c1')],
        };
        let stored: unknown = device;
        const rewrite = jest
          .fn<Promise<unknown>, [unknown]>()
          .mockRejectedValue(new Error('busy'));
        const hook = accountActions({
          rewriteServerRefs: rewrite,
          saveServer: (data: unknown) => {
            stored = data;
            return Promise.resolve({ server: data });
          },
          loadServer: () => Promise.resolve({ server: stored }),
        });
        const connection = { ...CONNECTION, enabledTools: ['search'] };
        const connect: Hooks['connect'] = async (_key, _config, options) => {
          await options?.onStarted?.(connection);
          if (cancels) await options?.onCancelled?.(connection);
          return undefined;
        };
        const move = (): Promise<void> =>
          operations.promoteCustomMcpServer(
            {
              id: SERVER_ID,
              name: 'Probe',
              description: '',
              type: 'http',
              configs: [],
              updatedAt: '',
            },
            { expectedAccountId: 'acct-1' },
            { ...hook(), connect },
            () => undefined,
          );
        await move();
        const message = cancels
          ? operations.REFS_TO_DEVICE_INCOMPLETE
          : operations.REFS_TO_ACCOUNT_INCOMPLETE;
        expect(notice()?.message).toBe(message);
        const left = rewrite.mock.lastCall;
        expect(left).toMatchObject([{ to: { serverId: to } }]);
        await retry();
        expect(notice()).toMatchObject({ message, retrying: false });
        rewrite.mockResolvedValue({});
        await retry();
        expect(rewrite.mock.lastCall).toEqual(left);
        expect(notice()).toBeUndefined();

        rewrite.mockRejectedValue(new Error('busy'));
        stored = device;
        await move();
        stored = {
          ...device,
          definition: {
            ...device.definition,
            httpAuthHandler: cancels ? 'account' : 'canopy',
          },
        };
        const asked = rewrite.mock.calls.length;
        await retry();
        expect(rewrite).toHaveBeenCalledTimes(asked);
        expect(notice()?.message).toBe(operations.REFS_MOVE_OUTDATED);
        expect(notice()?.retry).toBeUndefined();
      },
    );

    it('finishes removing a marketplace from saved choices when retried, but never one that was added back', async () => {
      const id = 'acme/plugins';
      let listed: object[] = [];
      let incomplete = true;
      const loadMarketplaces: jest.Mock = jest.fn(() =>
        Promise.resolve({ success: true, data: { marketplaces: listed } }),
      );
      const removeMarketplace: jest.Mock = jest.fn(() =>
        Promise.resolve({
          success: true,
          data: {
            marketplace: null,
            removedProviders: ['claude'],
            providerOutcomes: { claude: {}, codex: {} },
            ...(incomplete && { selectionsIncomplete: true }),
          },
        }),
      );
      const { createIpcMarketplaceSourcesClient } =
        await import('../../renderer/src/client/ipc-marketplace-sources-client');
      const client = createIpcMarketplaceSourcesClient(
        {
          removeMarketplace,
          loadMarketplaces,
          refreshMarketplaces: jest.fn(),
          updateMarketplace: jest.fn(),
          installPlugin: jest.fn(),
          onMarketplaceOperationProgress: jest.fn(),
        },
        {
          cache: (next) => next,
          upsert: jest.fn(),
          remove: jest.fn(),
          plugin: jest.fn(),
          committedChanges: () => 0,
        },
      );
      const remove = async (): Promise<void> => {
        incomplete = true;
        expect(await client.remove(id)).toEqual({ removed: true });
        expect(notice()?.message).toContain(
          'some saved plugin choices still list its plugins',
        );
        incomplete = false;
      };
      await remove();
      loadMarketplaces.mockRejectedValueOnce(new Error('offline'));
      await retry();
      expect(removeMarketplace).toHaveBeenCalledTimes(1);
      await retry();
      expect(removeMarketplace.mock.calls).toEqual([[id], [id]]);
      expect(notice()).toBeUndefined();

      await remove();
      listed = [{ id }];
      await retry();
      expect(removeMarketplace).toHaveBeenCalledTimes(3);
      expect(notice()?.message).toContain('was added back');
      expect(notice()?.retry).toBeUndefined();
    });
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
      "Nothing changed. The app couldn't read which version saves changes on this computer. Restart the computer, then check the server again. If this comes back, the record may be damaged and restarting won't fix it. Choose Send feedback in the account menu.",
    ],
    [
      'otherOwner',
      'Nothing changed. Another version of the app saves changes on this computer. Remove the server in that version, or update this one.',
    ],
  ])(
    "says why a broken server couldn't be removed and what to do: %s",
    async (savesHeld, explained) => {
      const serverId = 'a1';
      const client = standIn<
        NonNullable<
          Parameters<typeof UiAppCapability.McpRemovalRepair>[0]['client']
        >
      >({
        capabilities: { mcpRemoval: true, mcpRemovalForce: true },
        mcpRemoval: {
          candidates: () =>
            Promise.resolve({
              candidates: [{ serverId, pendingUninstall: true }],
              incomplete: false,
            }),
          inspect: () =>
            Promise.resolve({
              serverId,
              target: 'malformed',
              index: 'valid',
              scope: 'preserve-evidence',
              inspectedState: '11111111-1111-4111-8111-111111111111',
              recoveries: [],
            }),
          force: () =>
            Promise.resolve(
              removal.ForceMcpRemovalWindowResultSchema.parse({
                serverId,
                status: 'refused',
                custody: false,
                credentials: false,
                index: 'pending',
                savesHeld,
              }),
            ),
        },
      });
      react.act(() =>
        root.render(
          react.createElement(capability.McpRemovalRepair, { client }),
        ),
      );
      react.act(() => {
        expect(capability.requestMcpRemovalRepair(serverId)).toBe(true);
      });
      await settle();
      await clickId('mcp-removal-inspect');
      await clickId('mcp-removal-force');
      await clickId('confirm-dialog-confirm');
      expect(text('mcp-removal-outcome')).toContain("Couldn't remove");
      expect(text('mcp-removal-outcome')).toContain(explained);
      expect(document.body.textContent).not.toContain(
        "Couldn't confirm the removal",
      );
    },
  );

  it.each([
    [
      'an outage as an outage',
      true,
      ["The service didn't respond."],
      'cloud login',
    ],
    [
      "a failure it can't identify as a login to check",
      false,
      ['Could not load account connections.', 'Check your cloud login'],
      "didn't respond",
    ],
  ])(
    "explains why an account server's connection can't be read: %s",
    async (_case, outage, says, never) => {
      const channel = MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS;
      Object.assign(link, { custody: true, latched: true });
      const shown = outage
        ? rejectionText(channel, await outcome(() => handler(channel)(WINDOW)))
        : formatIpcLegacyError(channel, 'Error: cloud request failed');
      give(
        { listAccountConnections: () => Promise.reject(new Error(shown)) },
        shown,
      );
      dialog({
        accountConnection: listed,
        initialCurated: {
          key: 'probe',
          name: 'Probe',
          shortDescription: 'A catalog server.',
          url: 'https://example.com/mcp',
          transport: 'http',
          categories: [],
          popular: false,
          sortOrder: 0,
          updatedAt: NOW,
        },
      });
      await settle();
      const banner = text('mcp-account-binding');
      for (const part of says) expect(banner).toContain(part);
      expect(banner).not.toContain(never);
    },
  );

  it('sends back the reference of every stored value it only knows by reference when saving Settings', async () => {
    const stored: unknown = {
      version: 1,
      [MCP_SERVER_VAULT_SLOTS_KEY]: [
        'definition/headers/Authorization',
        'config/c1/envVars/API_KEY',
        'config/c1/extraHeaders/X-Team',
        'config/c1/authToken',
      ],
      server: {
        definition: {
          ...storedFile().server.definition,
          url: 'https://mcp.example.invalid/mcp',
          headers: { Authorization: '' },
          httpAuthHandler: 'canopy',
          oauth: undefined,
        },
        configs: [
          {
            ...config('c1'),
            envVars: { API_KEY: '' },
            extraHeaders: { 'X-Team': '' },
            authToken: '',
          },
        ],
      },
    };
    const view = projectMcpServerFile(
      normalizeMcpServerFile(stored, SERVER_ID),
      readMcpServerVaultSlots(stored),
    );
    const {
      definition: { headers },
      configs: [{ envVars, extraHeaders, authToken }],
    } = view.server;
    for (const value of [
      headers?.Authorization,
      envVars.API_KEY,
      extraHeaders['X-Team'],
      authToken,
    ])
      expect(value).toMatchObject({ kind: 'stored-secret' });
    const saves: unknown[] = [];
    give(
      {
        loadServer: () => Promise.resolve(view),
        saveServer: (request: unknown) => {
          saves.push(request);
          return Promise.resolve(view);
        },
      },
      '',
      false,
    );
    dialog({ serverId: SERVER_ID });
    await settle();
    await click(labelled('Save'));
    expect(saves).toMatchObject([
      {
        definition: { headers },
        configs: [{ id: 'c1', envVars, extraHeaders, authToken }],
      },
    ]);
  });

  function accountActions(mcpServers: object): () => Hooks {
    give(mcpServers);
    let current: Hooks | undefined;
    const Probe = (): null => {
      current = hooks.useAccountMcpActions(() => Promise.resolve());
      return null;
    };
    react.act(() => root.render(react.createElement(Probe)));
    return () => {
      if (!current) throw new Error('hook not mounted');
      return current;
    };
  }

  it('finishes one custom connection across an outage before and after its sign-in starts, and never starts a second', async () => {
    const channel = MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS;
    const row = {
      ...listed,
      id: 'custom-1',
      serverKey: 'custom-key',
      kind: 'CUSTOM' as const,
      status: 'PENDING' as const,
    };
    const rows: unknown[] = [];
    const bound: string[] = [];
    let drops = 0;
    const drop = (): void => {
      link.closing = new AbortController();
      drops = 1;
    };
    Object.assign(link, { custody: true, latched: true });
    mockAccount.available = true;
    on.set(`${ACCOUNT}list`, (...args) => {
      drops -= 1;
      return drops === 0
        ? closes(...args)
        : Promise.resolve({ connections: [...rows] });
    });
    let dropAfterStart = true;
    const actions = accountActions({
      listAccountConnections: async (): Promise<unknown> => {
        const answer = await outcome(() => handler(channel)(WINDOW));
        if (answer instanceof Error)
          throw new Error(rejectionText(channel, answer));
        return answer;
      },
      startAccountConnection: () => {
        rows.push(row);
        if (dropAfterStart) drop();
        dropAfterStart = false;
        return Promise.resolve({
          authorizationUrl: 'https://auth.example.com/authorize',
        });
      },
      awaitAccountConnection: (id: string) =>
        Promise.resolve({ ...row, id, status: 'CONNECTED' }),
    });
    const save = async (): Promise<string | undefined> => {
      let ended: string | undefined;
      await react.act(async () => {
        await actions().connect(undefined, 'default', {
          customUrl: 'https://custom.example.com/mcp',
          displayName: 'Custom probe',
          expectedAccountId: 'acct-1',
          oauthClient: { clientId: 'client-1' },
          onStarted: (connection): Promise<void> => {
            bound.push(connection.id);
            return Promise.resolve();
          },
          onOutcome: ({ kind }): void => {
            ended = kind;
          },
        });
      });
      return ended;
    };
    expect(await save()).toBe('failed');
    link.latched = false;
    drop();
    expect(await save()).toBe('failed');
    expect([rows, bound]).toEqual([[], []]);
    expect(await save()).toBe('failed');
    expect([rows, bound]).toEqual([[row], []]);
    expect(await save()).toBe('connected');
    expect([rows, bound]).toEqual([[row], ['custom-1']]);
  });

  it.each([
    [
      'its sign-out fails',
      'PENDING',
      true,
      ['remove', 'list', 'disconnect', 'list', 'disconnect'],
    ],
    [
      'a removal already under way fails',
      'NEEDS_ATTENTION',
      true,
      ['abandon', 'list', 'disconnect'],
    ],
    [
      'a removal already under way fails with the row gone',
      'NEEDS_ATTENTION',
      false,
      ['abandon', 'list'],
    ],
    ['a removal already under way works', 'NEEDS_ATTENTION', null, ['abandon']],
  ] as const)(
    'cleans up a cancelled sign-in without sending its removal twice when %s',
    async (_case, status, stillListed, expected) => {
      const calls: string[] = [];
      const gate = (): { promise: Promise<void>; open: () => void } => {
        let open = (): void => undefined;
        const promise = new Promise<void>((done) => {
          open = done;
        });
        return { promise, open };
      };
      const polled = gate();
      const abandoned = gate();
      let signOutFails = status === 'PENDING';
      const row = { ...listed, kind: 'CATALOG', hasExtraHeaders: false };
      const actions = accountActions({
        startAccountConnection: () =>
          Promise.resolve({ connection: { ...row, status: 'PENDING' } }),
        awaitAccountConnection: () =>
          polled.promise.then(() => ({ ...row, status })),
        listAccountConnections: () => {
          calls.push('list');
          return Promise.resolve(stillListed ? [row] : []);
        },
        removeAccountConnection: async (
          _id: string,
          options?: { unlessConnected?: boolean },
        ): Promise<void> => {
          calls.push(options?.unlessConnected ? 'abandon' : 'remove');
          if (options?.unlessConnected) await abandoned.promise;
          if (stillListed !== null) throw new Error('outcome unknown');
        },
        disconnectAccountConnection: () => {
          calls.push('disconnect');
          const fails = signOutFails;
          signOutFails = false;
          return fails
            ? Promise.reject(new Error('failed'))
            : Promise.resolve();
        },
      });
      const pendingKey = 'pending-added-account';
      let connecting: Promise<unknown> = Promise.resolve();
      let cancelling: Promise<unknown> = Promise.resolve();
      react.act(() => {
        connecting = actions().connect('srv', 'default', {
          discardOnAbandon: true,
          pendingKey,
        });
      });
      await settle();
      const cancel = async (): Promise<void> => {
        react.act(() => {
          cancelling = actions().cancel(pendingKey);
        });
        await settle();
      };
      if (status === 'PENDING') await cancel();
      polled.open();
      await settle();
      if (status !== 'PENDING') await cancel();
      abandoned.open();
      await react.act(async () => {
        await cancelling;
        await connecting;
      });
      await settle();
      expect(calls).toEqual(expected);
    },
  );
});

describe("a removed server's sign-ins", () => {
  const THIRD = '88888888-8888-4888-8888-888888888888';
  let dataRoot = '';
  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'mcp-removed-sign-ins-'));
  });
  afterEach(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });
  const fileIn = (name: string): string => join(dataRoot, 'mcp-servers', name);
  const context = (): Params => ({
    requestId: 'mcp-removed-sign-ins',
    metadata: {},
    signal: new AbortController().signal,
    caller: callerWith([]),
  });
  const callerWith = (
    grants: CanopyCallerDescriptor['grants'],
  ): CanopyCallerDescriptor => ({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-servers',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants,
  });

  async function signedIn(pairs: readonly [string, string][]): Promise<{
    authority: McpOAuthTokenAuthority;
    clearServer: (serverId: string) => Promise<void>;
    held: () => Promise<string[]>;
  }> {
    let state: McpOAuthTokenDocumentRead = { document: null, revision: null };
    let writes = 0;
    const authority = new McpOAuthTokenAuthority({
      document: {
        read: (): Promise<McpOAuthTokenDocumentRead> =>
          Promise.resolve(structuredClone(state)),
        write: (
          document,
          expected,
          admit,
        ):
          | Promise<{ kind: 'revision_conflict' }>
          | Promise<{ kind: 'refused' }>
          | Promise<{ kind: 'committed'; revision: string }> => {
          if (expected !== state.revision)
            return Promise.resolve({ kind: 'revision_conflict' });
          if (admit && !admit()) return Promise.resolve({ kind: 'refused' });
          writes += 1;
          const revision = `v${writes}`;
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
      clearServer: async (serverId): Promise<void> => {
        await authority.clearServer(serverId);
      },
      held: async (): Promise<string[]> => {
        const held: string[] = [];
        for (const [serverId, configId] of pairs)
          if (await authority.read(serverId, configId))
            held.push(`${serverId}:${configId}`);
        return held;
      },
    };
  }

  it.each([
    ['every one of a server of your own', SERVER_ID, []],
    [
      "only the deleted setups' where a plugin shares the id",
      HEX_ID,
      [`${HEX_ID}:${THIRD}`],
    ],
  ])(
    'go with it when it is deleted, %s, and stay when nothing is removed',
    async (_case, id, left) => {
      const { createDaemonMcpServers, mcpOAuthDeletedSignInClears } =
        await import('../../../../core-daemon/src/mcp-servers');
      const signIns = await signedIn([
        [id, 'c1'],
        [id, 'c2'],
        [id, THIRD],
        [OTHER_ID, 'c1'],
      ]);
      const run = createDaemonMcpServers({
        dataRoot,
        signIns: mcpOAuthDeletedSignInClears(signIns),
      }).module.handlers.instructions['core.catalog.mcpServer.delete'];
      if (!run) throw new Error('no delete handler');
      const remove = (precondition?: object): Promise<unknown> =>
        outcome(() =>
          Reflect.apply(run, undefined, [
            {
              serverId: id,
              revision: 2,
              ...(precondition && { precondition }),
            },
            context(),
          ]),
        );
      expect(await remove()).toStrictEqual({});
      const path = fileIn(`server-${id}.json`);
      await seed(id, CONFIGS, { server: path, index: fileIn('index.json') });
      const source = {
        device: '1',
        inode: '2',
        birth: '3',
        modified: '4',
        size: '5',
      };
      expect(await remove({ source })).toMatchObject({
        payload: { code: `${SERVER}sourceChanged` },
      });
      expect(await signIns.held()).toHaveLength(4);
      expect(await exists(path)).toBe(true);
      expect(await remove()).toStrictEqual({});
      expect(await exists(path)).toBe(false);
      expect(await signIns.held()).toEqual([...left, `${OTHER_ID}:c1`]);
    },
  );

  it('go once their store opens when a broken server was removed while it was closed; any other failure is reported', async () => {
    const {
      createDaemonMcpRemovalHost,
      createDeferredMcpRemovalCredentialClear,
    } = await import('@canopy/core-runtime/node/catalog/mcp-removal-core');
    const { MCP_REMOVAL_GRANT } = await import('@canopy/protocol/canopy-core');
    const { createMcpRemovalEvidenceDiskHost } =
      await import('@canopy/core-runtime/node/catalog/mcp-removal-evidence-disk');
    const signIns = await signedIn([
      [SERVER_ID, 'c1'],
      [OTHER_ID, 'c1'],
    ]);
    let failure: Error | null = new McpOAuthTokenStoreUnavailableError();
    const deferred = createDeferredMcpRemovalCredentialClear({
      clear: (serverId) =>
        failure ? Promise.reject(failure) : signIns.clearServer(serverId),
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
    const removing = createDaemonMcpRemovalHost({
      repository,
      readPendingUninstallServerIds: () =>
        Promise.resolve({ serverIds: new Set<string>(), incomplete: false }),
      clearCredentials: (serverId) => deferred.clear(serverId),
    });
    const caller = callerWith([MCP_REMOVAL_GRANT]);
    const serverId = SERVER_ID;
    await mkdir(join(dataRoot, 'mcp-servers'), { recursive: true });
    await writeJson(fileIn(`server-${serverId}.json`), {
      version: 1,
      server: { definition: { id: serverId } },
    });
    const { inspectedState } = await removing.inspect({ serverId }, caller);
    const forced = await removing.force(
      { serverId, mode: 'preserve-evidence', inspectedState },
      caller,
    );
    expect(forced).toMatchObject({ status: 'pending', custody: true });
    const confirm = (): Promise<unknown> | undefined =>
      removing.confirmCredentials?.(
        { serverId, recoveryId: forced.recoveryId ?? '' },
        caller,
      );
    await expect(confirm()).resolves.toMatchObject({ status: 'complete' });
    await expect(deferred.replay(repository, removing)).resolves.toBe(false);
    expect(await signIns.held()).toHaveLength(2);
    failure = null;
    await expect(deferred.replay(repository, removing)).resolves.toBe(true);
    expect(await signIns.held()).toEqual([`${OTHER_ID}:c1`]);
    failure = new Error('Invalid MCP OAuth token identity');
    await expect(confirm()).resolves.toMatchObject({
      code: 'credentials_failed',
    });
  }, 30_000);
});

describe("turning a device server's setups on and off", () => {
  const BOTH_ON = { c1: true, c2: true };
  const C1_OFF = { c1: false, c2: true };
  const enabledNow = async (): Promise<Params> =>
    enabledIn(record(await readJson(serverPath()), 'server'));
  const checks = (...steps: (() => void)[]): jest.Mock<Promise<void>, []> => {
    const check = jest.fn(() => Promise.resolve());
    for (const step of steps)
      check.mockImplementationOnce(async () => {
        await Promise.resolve();
        step();
      });
    return check;
  };
  const pass = (): void => undefined;
  const changed = (): never => {
    throw new Error('scope changed');
  };
  beforeEach(() => seed());

  it.each([
    [
      'fails',
      NOT_OFFERED,
      (): void => void on.set(`${SERVER}index.list`, refuse('internal')),
    ],
    [
      'is declined',
      NOT_OFFERED,
      (): void =>
        void on.set(`${SERVER}index.list`, refuse('capability_unavailable')),
    ],
    [
      'loses its reply',
      OUTAGE,
      (): void => void on.set(`${SERVER}index.list`, neverRan),
    ],
    [
      "can't reach the service",
      OUTAGE,
      (): void => {
        link.reachable = false;
      },
    ],
  ])(
    'refuses a listing that %s, and writes nothing',
    async (_case, code, arrange) => {
      arrange();
      const before = await readFile(indexPath(), 'utf8');
      const refusal = await outcome(readMcpServersIndexForPresentation);
      expect(isMcpServerReadRefusal(refusal)).toBe(true);
      expect(codeOf(refusal)).toBe(code);
      expect(await readFile(indexPath(), 'utf8')).toBe(before);
    },
  );

  it('lists servers with their address filled in, stores that, and tells Installed Items', async () => {
    const filled = {
      id: SERVER_ID,
      urlHost: 'example.test',
      urlScheme: 'https',
    };
    const { servers } = await readMcpServersIndexForPresentation();
    expect(servers).toMatchObject([filled]);
    expect(await readJson(indexPath())).toMatchObject({ servers: [filled] });
    expect(sentTo('index.list')).toMatchObject([{ revision: 2 }]);
    expect(itemEvents.notifyInstalledItemsChanged).toHaveBeenCalledTimes(1);
  });

  it('lists no server whose own file is gone, though the list still names it', async () => {
    const listed = async (): Promise<string[]> =>
      (await readMcpServersIndexForPresentation()).servers.map(({ id }) => id);
    await seed(HEX_ID);
    await seed();
    await writeJson(indexPath(), {
      version: 1,
      servers: [HEX_ID, SERVER_ID].map((id) => ({
        id,
        name: id,
        description: '',
        type: 'http',
        updatedAt: NOW,
        configs: [],
      })),
    });
    expect(await listed()).toEqual([HEX_ID, SERVER_ID]);
    await unlink(serverPath(HEX_ID));
    expect(await listed()).toEqual([SERVER_ID]);
    await unlink(serverPath());
    expect(await listed()).toEqual([]);
  });

  it('checks the change is still wanted before it waits, right before it is sent and after the answer', async () => {
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false, checks(changed)),
    ).rejects.toThrow('scope changed');
    await expect(
      setInstalledMcpConfigEnabled(
        SERVER_ID,
        'c1',
        false,
        checks(pass, changed),
      ),
    ).rejects.toThrow('scope changed');
    expect(sent).toEqual([]);
    expect(await enabledNow()).toEqual(BOTH_ON);
    await expect(
      setInstalledMcpConfigEnabled(
        SERVER_ID,
        'c1',
        false,
        checks(pass, pass, changed),
      ),
    ).rejects.toThrow('scope changed');
    expect(sentTo('config.setEnabled')).toEqual([
      { serverId: SERVER_ID, configId: 'c1', enabled: false },
    ]);
    expect(await enabledNow()).toEqual(C1_OFF);
    expect(await indexed()).toEqual(C1_OFF);
  });

  it('puts a missing or wrong list entry right without touching an unchanged server, a setup with an old name included', async () => {
    await setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false);
    const stored = await readFile(serverPath(), 'utf8');
    expect(
      record(record(JSON.parse(stored), 'server'), 'definition'),
    ).not.toEqual(expect.objectContaining({ updatedAt: NOW }));
    for (const servers of [
      [
        {
          id: SERVER_ID,
          name: 'Fixture',
          description: '',
          type: 'http',
          updatedAt: NOW,
          configs: CONFIGS.map((id) => ({ id, name: id, enabled: false })),
        },
      ],
      [],
    ]) {
      await writeJson(indexPath(), { version: 1, servers });
      await setInstalledMcpConfigEnabled(SERVER_ID, 'c2', true);
      expect(await readFile(serverPath(), 'utf8')).toBe(stored);
      expect(await indexed()).toEqual(C1_OFF);
    }
    await writeFile(serverPath(), stored.replaceAll('"c1"', '"Default"'));
    await setInstalledMcpConfigEnabled(SERVER_ID, 'Default', true);
    expect(await indexed()).toEqual({ Default: true, c2: true });
  });

  it('says what is missing or unreadable, and leaves an unreadable file alone', async () => {
    const missing = { name: 'McpConfigNotFoundError' };
    await expect(
      setInstalledMcpConfigEnabled('f8607', 'c1', true),
    ).rejects.toMatchObject({ ...missing, target: 'server' });
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c3', true),
    ).rejects.toMatchObject({ ...missing, target: 'config' });
    for (const [document, path] of [
      ['index', indexPath()],
      ['server', serverPath()],
    ] as const) {
      await writeFile(path, '{');
      await expect(
        setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false),
      ).rejects.toMatchObject({
        name: 'McpConfigStateError',
        document,
        state: 'malformed',
      });
      expect(await readFile(path, 'utf8')).toBe('{');
    }
  });

  const recover = (then: () => void) => (): void => {
    link.recovering = true;
    then();
  };
  it.each<[string, () => unknown, (() => void)?]>([
    [
      'its session closes while it waits its turn',
      pass,
      (): void => link.closing.abort(),
    ],
    [
      'recovery starts while it waits',
      pass,
      recover(() => link.closing.abort()),
    ],
    [
      'recovery starts as it connects',
      (): void => {
        link.onConnect = recover(() => {
          link.refusing = electronDaemonRefusal();
        });
      },
    ],
    [
      'the connection closes as recovery starts',
      (): Promise<void> =>
        unforwarded().then((refusal) => {
          link.onConnect = recover(() => {
            link.refusing = refusal;
          });
        }),
    ],
    [
      'the service declines as recovery starts',
      (): void => {
        on.set(`${SERVER}config.setEnabled`, (...args) => {
          link.recovering = true;
          return refuse('capability_unavailable')(...args);
        });
      },
    ],
    ['recovery is under way', recover(pass)],
    [
      'the service is held back',
      (): void => {
        link.latched = true;
      },
    ],
    [
      "the service can't be reached",
      (): void => {
        link.reachable = false;
      },
    ],
    [
      'the service serves another data folder',
      (): void => {
        link.elsewhere = true;
      },
    ],
  ])(
    'refuses as an outage, and changes nothing, when %s',
    async (_case, arrange, whileWaiting = pass) => {
      await arrange();
      expect(
        await outcome(() =>
          setInstalledMcpConfigEnabled(
            SERVER_ID,
            'c1',
            false,
            checks(pass, whileWaiting),
          ),
        ),
      ).toMatchObject({ payload: daemonOutageError().payload });
      expect(await enabledNow()).toEqual(BOTH_ON);
      expect(await indexed()).toEqual(BOTH_ON);
    },
  );

  it('never writes a server into another data folder, never sends a toggle on a closed connection, and never repeats one whose answer was lost', async () => {
    const stored = await readFile(serverPath(), 'utf8');
    link.elsewhere = true;
    const { server } = storedFile();
    await expect(
      handler(MCP_SERVER_CHANNELS.SAVE_SERVER)(CONTROLLER, server),
    ).rejects.toMatchObject({ payload: daemonOutageError().payload });
    link.elsewhere = false;
    link.refusing = await unforwarded();
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false),
    ).rejects.toMatchObject({
      payload: {
        kind: 'cancelled',
        message: 'Desktop connection owner is closed.',
      },
    });
    link.refusing = undefined;
    expect(sent).toEqual([]);
    on.set(`${SERVER}config.setEnabled`, closes);
    await expect(
      setInstalledMcpConfigEnabled(SERVER_ID, 'c1', false),
    ).rejects.toMatchObject({ payload: daemonUnconfirmedWriteError().payload });
    expect(sentTo('config.setEnabled')).toHaveLength(1);
    expect(await readFile(serverPath(), 'utf8')).toBe(stored);
  });
});

const DELETE = `${SERVER}delete`;
const PLAN = `${SERVER}delete.plan`;
const CONTEXT = 'core.workspace.context.get';
const LOST_REPLIES: [string, Hook][] = [
  ['the connection drops', replyLost],
  [
    'the lease ends',
    async (run): Promise<never> => {
      await run();
      throw refused('not_found', undefined, 'The client lease expired.');
    },
  ],
  [
    'the deadline passes',
    async (run): Promise<never> => {
      await run();
      throw refused('deadline_exceeded');
    },
  ],
];
const legacyCode = (answer: { ok: boolean }): string | undefined =>
  'legacyError' in answer ? codeOf(answer.legacyError) : undefined;

describe('deleting a device server from its window', () => {
  const remove = (id = SERVER_ID): Promise<unknown> =>
    outcome(() => handler(MCP_SERVER_CHANNELS.DELETE_SERVER)(WINDOW, id));

  it.each([
    ['a server of your own', SERVER_ID, false],
    ["an id a plugin's sign-in can share", HEX_ID, false],
    ['a server whose sign-ins fail to clear', SERVER_ID, true],
  ])(
    'deletes %s with the sign-ins of its own setups only',
    async (_case, id, clearFails) => {
      link.clearFails = clearFails;
      await seed(id);
      expect(await remove(id)).toBeUndefined();
      expect(await exists(serverPath(id))).toBe(false);
      expect(sentTo('delete')).toEqual([{ serverId: id, revision: 2 }]);
      expect(clears).toEqual([[id, CONFIGS]]);
      expect(mockForgottenInstalls).toEqual([id]);
      expect(await remove(id)).toBeUndefined();
      expect(clears[1]).toEqual([id, []]);
    },
  );

  it.each<[string, Hook, object, boolean]>([
    [
      'the service refuses',
      refuse('failed_precondition'),
      { phase: 'preflight', effects: 'none' },
      true,
    ],
    [
      'the server went but the list was not updated',
      async (...args): Promise<unknown> => {
        await unlink(serverPath());
        return refuse('unavailable', `${SERVER}indexWriteFailed`)(...args);
      },
      { phase: 'indexUpdate', effects: 'unknown' },
      false,
    ],
    [
      "the server's file can't be removed",
      refuse('unavailable', `${SERVER}unlinkFailed`),
      { phase: 'serverUnlink', effects: 'unknown' },
      true,
    ],
  ])(
    'says what is left when %s, and clears no sign-in',
    async (_case, hook, expected, kept) => {
      await seed();
      on.set(DELETE, hook);
      const error = await remove();
      expect(error).toMatchObject(expected);
      expect(readIpcOperationFailure(error)).toBeUndefined();
      expect(await exists()).toBe(kept);
      expect(clears).toEqual([]);
    },
  );

  it.each(LOST_REPLIES)(
    "doesn't know what a delete did, and never repeats it, when %s before the answer",
    async (_case, hook) => {
      await seed();
      on.set(DELETE, hook);
      expect(codeOf(await remove())).toBe(CHANGED);
      expect([sentTo('delete').length, clears]).toEqual([
        1,
        [[SERVER_ID, CONFIGS]],
      ]);
    },
  );

  it.each([
    [
      "the service can't be reached",
      OUTAGE,
      (): void => {
        link.reachable = false;
      },
    ],
    [
      'its session closes before the send',
      OUTAGE,
      (): void => {
        link.closing = new AbortController();
        link.closeAtWrite = true;
      },
    ],
    [
      'the service is too old to clear sign-ins',
      NOT_OFFERED,
      (): void => {
        link.deleteRevision = 1;
      },
    ],
  ])('sends nothing and keeps the server when %s', async (_case, code, set) => {
    await seed();
    for (const event of [WINDOW, CONTROLLER]) {
      set();
      expect(
        codeOf(
          await outcome(() =>
            handler(MCP_SERVER_CHANNELS.DELETE_SERVER)(event, SERVER_ID),
          ),
        ),
      ).toBe(code);
    }
    expect([sent, clears]).toEqual([[], []]);
    expect(await exists()).toBe(true);
    expect(await indexed()).toEqual({ c1: true, c2: true });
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
        } catch (error) {
          if (Reflect.get(Object(error), 'code') !== 'ENXIO') throw error;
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
        const answer = await settledSoon(remove(hexId));
        release();
        expect(answer).toMatchObject({ phase: 'preflight', effects: 'none' });
        expect(
          await settledSoon(mcpConfigRepository.readIndexForPresentation()),
        ).not.toBe('stalled');
        expect((await lstat(fifo)).isFIFO()).toBe(true);
        expect(clears).toEqual([]);
      } finally {
        release();
        await unlink(fifo);
      }
    },
  );
});

describe('uninstalling a device server', () => {
  type Options = NonNullable<
    Parameters<typeof uninstallInstalledDeviceMcpServer>[1]
  >;
  const recorded: unknown[] = [];
  const recordRecovery = (source: unknown): Promise<void> => {
    recorded.push(source);
    return Promise.resolve();
  };
  const uninstall = (options: Options = {}, id = SERVER_ID): Promise<unknown> =>
    outcome(() =>
      uninstallInstalledDeviceMcpServer(id, { recordRecovery, ...options }),
    );
  const atCheck = (at: number, act: () => void): (() => Promise<void>) => {
    let checks = 0;
    return async () => {
      checks += 1;
      await Promise.resolve();
      if (checks === at) act();
    };
  };
  const close = (): void => link.closing.abort();
  const recover = (): void => {
    link.recovering = true;
  };
  const NOT_SENT = {
    name: 'McpOrdinaryRemovalError',
    phase: 'preflight',
    effects: 'none',
    code: 'daemon_unreachable',
    serverUnlinked: false,
  };
  const scope = {
    accountId: 'acct-a',
    revision: FRESH.contextRevision,
    context: { kind: 'personal' as const },
  };
  beforeEach(async () => {
    recorded.length = 0;
    await seed();
  });

  it('records the exact definition it found before deleting only that one, whatever happens to its sign-ins', async () => {
    link.clearFails = true;
    const source = await leaf();
    on.set(DELETE, (run) => {
      expect(recorded).toEqual([source]);
      return run();
    });
    expect(await uninstall({ deleteScope: () => scope })).toBeUndefined();
    expect(ops()).toEqual(['delete.plan', 'context.get', 'delete']);
    expect(sentTo('delete')).toEqual([
      {
        serverId: SERVER_ID,
        revision: 2,
        precondition: { source },
        scopeFence: { ...scope, instanceId: 'core-context-1', accountEpoch: 7 },
      },
    ]);
    expect([await exists(), clears]).toEqual([false, [[SERVER_ID, CONFIGS]]]);
  });

  it.each<[string, string[], () => Options, object, string | undefined]>([
    [
      'its own check fails after it is recorded',
      ['delete.plan'],
      (): Options => ({
        validateCurrent: () =>
          recorded.length > 0
            ? Promise.reject(new Error('scope changed in the queue'))
            : Promise.resolve(),
      }),
      { message: 'scope changed in the queue' },
      undefined,
    ],
    [
      'its own check fails once the workspace was read',
      ['delete.plan', 'context.get'],
      (): Options => ({
        validateCurrent: () =>
          ops().includes('context.get')
            ? Promise.reject(new Error('moved'))
            : Promise.resolve(),
      }),
      { name: 'McpDeleteScopeChangedError', effects: 'none' },
      CHANGED,
    ],
    [
      'the service finds another account or workspace as it deletes',
      ['delete.plan', 'context.get', 'delete'],
      (): Options => {
        link.scopeHolds = (): boolean => false;
        return {};
      },
      {
        message:
          'The account or workspace changed before the MCP server was deleted.',
      },
      CHANGED,
    ],
    [
      'the service is already in a later workspace',
      ['delete.plan', 'context.get'],
      (): Options => {
        link.contextRevision += 1;
        return {};
      },
      {},
      CHANGED,
    ],
    [
      'the service is still in an earlier workspace',
      ['delete.plan', 'context.get'],
      (): Options => {
        link.contextRevision -= 1;
        return {};
      },
      {},
      CHANGED,
    ],
    [
      "the service's workspace can't be read",
      ['delete.plan', 'context.get'],
      (): Options => {
        on.set(CONTEXT, neverRan);
        return {};
      },
      NOT_SENT,
      OUTAGE,
    ],
  ])(
    'removes nothing when %s',
    async (_case, steps, arrange, expected, code) => {
      const refusal = await uninstall({
        deleteScope: () => scope,
        ...arrange(),
      });
      expect(refusal).toBeInstanceOf(Error);
      expect(refusal).toMatchObject(expected);
      if (code === CHANGED) expect(codeOf(refusal)).toBe(code);
      expect(ops()).toEqual(steps);
      expect([await exists(), clears]).toEqual([true, []]);
    },
  );

  it.each<[string, Hook, boolean]>([
    [
      "its file can't be removed",
      refuse('unavailable', `${SERVER}unlinkFailed`),
      true,
    ],
    ...LOST_REPLIES.map(([why, hook]): [string, Hook, boolean] => [
      why,
      hook,
      false,
    ]),
  ])(
    'never calls the server removed when %s before the answer',
    async (_case, hook, kept) => {
      on.set(DELETE, hook);
      expect(await uninstall()).toMatchObject({
        name: 'McpOrdinaryRemovalError',
        phase: 'serverUnlink',
        serverUnlinked: false,
        ...(!kept && { effects: 'unknown' }),
      });
      expect(ops()).toEqual(['delete.plan', 'delete']);
      expect([await exists(), clears]).toEqual([
        kept,
        kept ? [] : [[SERVER_ID, CONFIGS]],
      ]);
    },
  );

  it.each([SERVER_ID, HEX_ID])(
    'resumes only the definition it recorded, without reading it again: %s',
    async (id) => {
      await seed(id);
      const expectedSource = await leaf(id);
      const readDisk = mcpConfigDisk.readFile.bind(mcpConfigDisk);
      const read = jest
        .spyOn(mcpConfigDisk, 'readFile')
        .mockImplementation((path, encoding) =>
          path === serverPath(id)
            ? Promise.reject(
                Object.assign(new Error('EACCES'), { code: 'EACCES' }),
              )
            : readDisk(path, encoding),
        );
      const resume = (): Promise<unknown> => uninstall({ expectedSource }, id);
      expect(await resume()).toBeUndefined();
      expect(read.mock.calls.map(([path]) => path)).not.toContain(
        serverPath(id),
      );
      expect(await exists(serverPath(id))).toBe(false);
      expect(await resume()).toBeUndefined();
      expect(clears.splice(0)).toEqual([
        [id, CONFIGS],
        [id, []],
      ]);
      await seed(id);
      await writeFile(
        serverPath(id),
        `${await readFile(serverPath(id), 'utf8')} `,
      );
      expect(await resume()).toMatchObject({
        name: 'McpOrdinaryRemovalError',
        effects: 'none',
        serverUnlinked: false,
      });
      expect(ops()).toEqual(['delete', 'delete', 'delete']);
      expect([await exists(serverPath(id)), clears]).toEqual([true, []]);
    },
  );

  const nameOnlySetup = (): Promise<void> =>
    editJson(indexPath(), (index) => {
      const rows = isRecord(index) ? index.servers : undefined;
      if (Array.isArray(rows) && isRecord(rows[0]))
        rows[0].configs = [{ id: 'Default', name: 'Default', enabled: true }];
    });
  it('drops the leftover list entry of a definition that is already gone, with the sign-ins it names, but not one that names a setup only by an old name', async () => {
    const gone = (then?: () => Promise<void>): Options => ({
      recordRecovery: async () => {
        await unlink(serverPath(HEX_ID));
        await then?.();
      },
    });
    await seed(HEX_ID);
    expect(await uninstall(gone(), HEX_ID)).toBeUndefined();
    expect([await indexed(HEX_ID), clears.splice(0)]).toEqual([
      undefined,
      [[HEX_ID, CONFIGS]],
    ]);
    await seed(HEX_ID);
    expect(await uninstall(gone(nameOnlySetup), HEX_ID)).toMatchObject({
      ...NOT_SENT,
      code: 'preflight_refused',
    });
    expect([await indexed(HEX_ID), clears]).toEqual([{ Default: true }, []]);
  });

  it('tidies the list entry of a server that is gone, never a live one', async () => {
    const tidy = (check?: () => Promise<void>): Promise<unknown> =>
      outcome(() => reconcileInstalledDeviceMcpServerAbsent(SERVER_ID, check));
    expect([await tidy(), await exists(), clears]).toEqual([false, true, []]);
    await unlink(serverPath());
    expect([await tidy(), await indexed()]).toEqual([true, undefined]);
    expect(sentTo('delete').map(({ precondition }) => precondition)).toEqual([
      { absentOnly: true },
      { absentOnly: true },
    ]);
    await seed();
    await nameOnlySetup();
    await unlink(serverPath());
    expect([await tidy(), await indexed()]).toEqual([true, undefined]);
    expect(clears).toEqual([
      [SERVER_ID, CONFIGS],
      [SERVER_ID, ['Default']],
    ]);
    await seed();
    await unlink(serverPath());
    sent.length = 0;
    const changed = (): never => {
      throw new Error('scope changed in the queue');
    };
    expect(await tidy(atCheck(2, changed))).toMatchObject({
      message: 'scope changed in the queue',
    });
    link.closing = new AbortController();
    expect(codeOf(await tidy(atCheck(2, close)))).toBe(OUTAGE);
    expect(ops()).toEqual([]);
    link.closing = new AbortController();
    const refusal = await unforwarded();
    on.set(DELETE, () => Promise.reject(refusal));
    expect(codeOf(await tidy(atCheck(2, recover)))).toBe(OUTAGE);
    expect(await indexed()).toEqual({ c1: true, c2: true });
  });

  it.each<[string, () => unknown, object | undefined, number]>([
    [
      'its session closes before the plan',
      (): Options => ({ validateCurrent: atCheck(2, close) }),
      undefined,
      0,
    ],
    [
      'its session closes before the delete',
      (): Options => ({ validateCurrent: atCheck(5, close) }),
      NOT_SENT,
      1,
    ],
    [
      'the connection refuses the delete as recovery starts',
      async (): Promise<Options> => {
        const refusal = await unforwarded();
        on.set(DELETE, () => Promise.reject(refusal));
        return { validateCurrent: atCheck(5, recover) };
      },
      NOT_SENT,
      1,
    ],
    [
      'its session closes before a resume',
      async (): Promise<Options> => ({
        expectedSource: await leaf(),
        validateCurrent: atCheck(1, close),
      }),
      undefined,
      0,
    ],
    [
      "the plan's answer is lost",
      (): void => void on.set(PLAN, replyLost),
      undefined,
      1,
    ],
    [
      'its session closes during the plan',
      (): void => void on.set(PLAN, closes),
      undefined,
      1,
    ],
    ['recovery is under way', recover, undefined, 0],
  ])(
    'refuses as an outage and removes nothing when %s',
    async (_case, arrange, expected, plans) => {
      const options = await arrange();
      const refusal = await uninstall(isRecord(options) ? options : {});
      if (expected) expect(refusal).toMatchObject(expected);
      else {
        expect(codeOf(refusal)).toBe(OUTAGE);
        expect(recorded).toEqual([]);
      }
      expect(sentTo('delete.plan')).toHaveLength(plans);
      expect([await exists(), clears]).toEqual([true, []]);
    },
  );
});

const pending = (): Pending[] =>
  mockPreferences.pendingInstalledItemUninstalls ?? [];
const receipts = (): string[][] =>
  pending().map(({ refs }) =>
    refs.map((ref) => (ref.kind === 'mcp-config' ? ref.configId : ref.kind)),
  );
async function withInstalledItems(): Promise<void> {
  const { registerInstalledItemHandlers } =
    await import('../ipc/installed-items');
  const collections = await import('../collections/collection-store');
  for (const read of [
    'readCollectionIndexForContext',
    'readCollectionIndex',
  ] as const)
    jest
      .spyOn(collections, read)
      .mockResolvedValue({ version: 2, collections: [] });
  const runTicketed = pluginMutationRoute.runDaemonPluginMutation;
  const peer = pluginMutationPeer();
  jest
    .spyOn(pluginMutationRoute, 'runDaemonPluginMutation')
    .mockImplementation((operation) =>
      link.reachable
        ? peer.runDaemonPluginMutation(operation)
        : runTicketed(operation),
    );
  itemLoop = installedItemDaemonLoop({
    dataRoot: () => paths.getDataDir(),
    reachable: () => link.itemsReachable ?? link.reachable,
  });
  stopItems = registerInstalledItemHandlers();
  const { getWorkspaceContextService } =
    await import('../lib/workspace-context-service');
  link.contextRevision = getWorkspaceContextService().getState().revision;
}
let stopItems = (): void => undefined;
function withoutInstalledItems(): void {
  stopItems();
  itemLoop?.close();
  itemLoop = undefined;
}
const errorsIn = (result: unknown): unknown[] =>
  (isRecord(result) && Array.isArray(result.errors)
    ? result.errors
    : []
  ).filter(
    (error: unknown) => !isRecord(error) || error.code !== 'state_unavailable',
  );
const uninstallItem = async (
  serverId = SERVER_ID,
  event: unknown = WINDOW,
): Promise<unknown[]> =>
  errorsIn(
    await handler(INSTALLED_ITEM_CHANNELS.UNINSTALL)(event, {
      target: { kind: 'mcp-server', serverId },
    }),
  );
const incomplete = (message: string, serverId = SERVER_ID): object => ({
  target: { kind: 'mcp-server', serverId },
  code: 'uninstall_incomplete',
  message,
  retryable: true,
});
const INCOMPLETE =
  'Uninstall is incomplete. Retry to reconcile remaining installations and saved references.';

describe('device servers in Installed Items', () => {
  const FULL = ['delete.plan', 'context.get', 'delete'];
  const other = { serverId: OTHER_ID, configId: 'c1' };
  const saveRefs = (serverId: string): (typeof other)[] => {
    const refs = CONFIGS.map((configId) => ({ serverId, configId }));
    mockPreferences = {
      ...mockPreferences,
      globalPluginSelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [...refs, other],
      },
    };
    return refs;
  };
  beforeEach(async () => {
    await withInstalledItems();
    await seed();
  });
  afterEach(withoutInstalledItems);

  it.each([
    [
      "this computer's window",
      (channel: string, request: unknown): unknown =>
        handler(channel)(WINDOW, request),
    ],
    [
      'a paired computer',
      (channel: string, request: unknown): unknown =>
        overTunnel(channel, [request]),
    ],
  ])(
    'refuse a change from %s as an outage, and change nothing, when the session closes before it is made',
    async (_from, ask) => {
      const outage = daemonOutageError().message;
      const target = {
        kind: 'mcp-config',
        serverId: SERVER_ID,
        configId: 'c1',
      };
      link.closeAtWrite = true;
      expect(
        errorsIn(
          await ask(INSTALLED_ITEM_CHANNELS.SET_STATUS, {
            target,
            status: 'disabled',
          }),
        ),
      ).toEqual([
        { target, code: 'transition_failed', message: outage, retryable: true },
      ]);
      const request = { target: { kind: 'mcp-server', serverId: SERVER_ID } };
      const uninstall = async (): Promise<unknown[]> => {
        const errors = errorsIn(
          await ask(INSTALLED_ITEM_CHANNELS.UNINSTALL, request),
        );
        link.closing = new AbortController();
        return errors;
      };
      link.closing = new AbortController();
      link.closeAtWrite = true;
      expect(await uninstall()).toEqual([incomplete(outage)]);
      expect(ops()).toEqual([]);
      once(PLAN, closes);
      expect(await uninstall()).toEqual([incomplete(outage)]);
      expect(ops()).toEqual(['delete.plan']);
      expect(await exists()).toBe(true);
      await unlink(serverPath());
      sent.length = 0;
      link.closeAtWrite = true;
      expect(await uninstall()).toEqual([incomplete(outage)]);
      expect(ops()).toEqual([]);
      expect(await indexed()).toEqual({ c1: true, c2: true });
      expect([clears, pending()]).toEqual([[], []]);
    },
    30_000,
  );

  it.each([
    ['the entry records how to remove the server', true, true],
    ['the entry records only what to clean up', false, true],
    ['the server is still present', true, false],
  ] as const)(
    'finish an interrupted uninstall in the background only if the server is gone: %s',
    async (_case, recordsRemoval, gone): Promise<void> => {
      const refs = saveRefs(SERVER_ID);
      once(DELETE, replyLost);
      expect(await uninstallItem()).toMatchObject([
        { code: 'uninstall_incomplete' },
      ]);
      expect(receipts()).toEqual([CONFIGS]);
      const [entry] = structuredClone(pending());
      const [{ mcpRemoval, ...older }] = pending();
      expect(mcpRemoval).toMatchObject({ version: 2 });
      if (!recordsRemoval)
        mockPreferences.pendingInstalledItemUninstalls = [older];
      if (!gone) await seed();
      expect(await exists()).toBe(!gone);
      expect(mockPreferences.globalPluginSelections?.mcpServerRefs).toEqual([
        ...refs,
        other,
      ]);
      mockPrunedPicks.length = 0;
      const { followInterruptedMcpUninstalls } =
        await import('../installed-items/interrupted-mcp-uninstalls');
      const { installedItemService } =
        await import('../installed-items/installed-item-service');
      const check = jest.spyOn(
        await import('../ipc/mcp-servers'),
        'confirmInstalledDeviceMcpServerAbsent',
      );
      const finish = jest.spyOn(installedItemService, 'uninstall');
      const report = jest.fn();
      const stop = followInterruptedMcpUninstalls(report);
      try {
        await setImmediate();
        await expect(check.mock.results[0]?.value).resolves.toBe(gone);
        expect(finish).toHaveBeenCalledTimes(gone ? 1 : 0);
        if (gone)
          await expect(finish.mock.results[0]?.value).resolves.toMatchObject({
            success: true,
          });
      } finally {
        stop();
      }
      expect(await exists()).toBe(!gone);
      expect(mockPreferences.globalPluginSelections?.mcpServerRefs).toEqual(
        gone ? [other] : [...refs, other],
      );
      expect(pending()).toEqual(gone ? [] : [entry]);
      expect(mockPrunedPicks).toEqual(
        gone ? refs.map((ref) => ({ kind: 'mcp-config', ...ref })) : [],
      );
      expect(report).not.toHaveBeenCalled();
    },
    30_000,
  );

  it.each([
    ["this computer's window", WINDOW],
    ['a Remote Control window', CONTROLLER],
  ])(
    'keep an uninstall from %s waiting through an outage, never as an ordinary delete, and finish it afterwards',
    async (_from, event) => {
      once(DELETE, replyLost);
      expect(await uninstallItem(SERVER_ID, event)).toMatchObject([
        { code: 'uninstall_incomplete' },
      ]);
      const waiting = pending();
      expect(waiting).toMatchObject([{ mcpRemoval: { version: 2 } }]);
      sent.length = 0;
      link.reachable = false;
      const unreachable =
        "Couldn't reach the app's background service, so nothing was uninstalled. Try again.";
      expect(await uninstallItem(SERVER_ID, event)).toEqual([
        incomplete(unreachable),
      ]);
      const { deleteDesktopMcpTarget } =
        await import('../../renderer/src/components/mcp/mcpManagementOperations');
      const deleteServer = jest.fn(() => Promise.resolve());
      const previous: unknown = Reflect.get(globalThis, 'window');
      Reflect.set(globalThis, 'window', {
        installedItems: {
          uninstall: (request: unknown): unknown =>
            handler(INSTALLED_ITEM_CHANNELS.UNINSTALL)(event, request),
        },
        mcpServers: { deleteServer },
      });
      try {
        await expect(
          deleteDesktopMcpTarget({
            serverId: SERVER_ID,
            uninstallDeviceServer: { serverName: 'Fixture' },
            isCurrent: () => false,
          }),
        ).rejects.toThrow("Couldn't reach the app's background service");
      } finally {
        Reflect.set(globalThis, 'window', previous);
      }
      expect(deleteServer).not.toHaveBeenCalled();
      link.itemsReachable = true;
      jest
        .mocked(electronDaemonAccess.getElectronDaemonFilesContext)
        .mockResolvedValueOnce({
          authorityId: 'local-desktop',
          canonicalDataRoot: paths.getDataDir(),
        });
      expect(await uninstallItem(SERVER_ID, event)).toEqual([
        { ...incomplete(daemonOutageError().message), serverRemoved: true },
      ]);
      expect([ops(), pending()]).toEqual([[], waiting]);
      Object.assign(link, { reachable: true, itemsReachable: undefined });
      expect(await uninstallItem(SERVER_ID, event)).toEqual([]);
      expect(ops()).toEqual(['context.get', 'delete']);
      expect(sentTo('delete')).toMatchObject([
        {
          scopeFence: {
            accountId: null,
            instanceId: 'core-context-1',
            accountEpoch: 7,
            revision: link.contextRevision,
            context: { kind: 'personal' },
          },
        },
      ]);
      expect([clears, pending()]).toEqual([
        [
          [SERVER_ID, CONFIGS],
          [SERVER_ID, []],
        ],
        [],
      ]);
    },
    30_000,
  );

  it.each([
    ['the service finds another account as it deletes', 3],
    ['the check after it was recorded fails', 1],
    ['the last check before the delete fails', 2],
  ])(
    'keep nothing waiting when %s, so a retry removes the server as it is then',
    async (_why, steps) => {
      const { getWorkspaceContextService } =
        await import('../lib/workspace-context-service');
      const workspace = getWorkspaceContextService();
      const whenIdle = workspace.whenIdle.bind(workspace);
      let failures = 0;
      if (steps === 3) link.scopeHolds = (): boolean => false;
      else
        jest.spyOn(workspace, 'whenIdle').mockImplementation(() => {
          const now = steps === 1 ? pending().length > 0 : ops().length === 2;
          if (!now || failures > 0) return whenIdle();
          failures += 1;
          return Promise.reject(new Error('project owner lookup failed'));
        });
      expect(await uninstallItem()).toMatchObject([
        steps === 3 ? incomplete(INCOMPLETE) : { retryable: true },
      ]);
      expect(ops()).toEqual(FULL.slice(0, steps));
      expect([await exists(), clears, pending()]).toEqual([true, [], []]);
      link.scopeHolds = (): boolean => true;
      await seed(SERVER_ID, [...CONFIGS, 'c3']);
      expect(await uninstallItem()).toEqual([]);
      expect([await exists(), clears, pending()]).toEqual([
        false,
        [[SERVER_ID, [...CONFIGS, 'c3']]],
        [],
      ]);
    },
    30_000,
  );

  it('refuse an agent whose project moves to an organization while the delete waits, and a service that cannot check that', async () => {
    const projectId = 'url-save-owner-fence';
    const manifest = join(
      paths.getDataDir(),
      'workspaces',
      projectId,
      'workspace.json',
    );
    const owned = async (organizationId?: string): Promise<void> => {
      await mkdir(dirname(manifest), { recursive: true });
      await writeJson(manifest, {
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
      });
    };
    const { createDesktopInstalledItemsPort } =
      await import('../agent-actions/desktop-installed-items-port');
    const port = createDesktopInstalledItemsPort();
    const target = { kind: 'mcp-server', serverId: SERVER_ID } as const;
    const uninstall = async (): Promise<unknown[]> =>
      errorsIn(
        await port.uninstall(
          { target },
          {
            host: standIn<CanopyInjectedToolRuntime>({
              authorizeInstalledItemUninstall: () => Promise.resolve(true),
            }),
            scope: {
              workspaceId: projectId,
              worktreeId: 'wt-1',
              chatId: 'chat-1',
            },
            toolUseId: 'toolu_owner_fence',
            toolUseIdStable: true,
            signal: new AbortController().signal,
          },
        ),
      );
    const outage = [
      incomplete(
        "The app's background service is unavailable. Try again in a moment.",
      ),
    ];
    try {
      await owned();
      expect(await uninstall()).toEqual(outage);
      expect([ops(), pending()]).toEqual([[], []]);
      link.deleteRevision = 3;
      once(DELETE, async (run) => {
        await owned('33333333-3333-4333-8333-333333333333');
        return run();
      });
      expect(await uninstall()).toEqual([
        incomplete(INCOMPLETE),
        expect.objectContaining({ target, code: 'refresh_failed' }),
      ]);
      const fenced = [
        {
          revision: 3,
          scopeFence: { project: { projectId, owner: { kind: 'personal' } } },
        },
      ];
      expect(sentTo('delete')).toMatchObject(fenced);
      expect([await exists(), clears, receipts()]).toEqual([
        true,
        [],
        [CONFIGS],
      ]);
      await owned();
      sent.length = 0;
      link.deleteRevision = 2;
      expect(await uninstall()).toEqual(outage);
      expect([ops(), await exists(), receipts()]).toEqual([
        [],
        true,
        [CONFIGS],
      ]);
      link.deleteRevision = 3;
      expect(await uninstall()).toEqual([]);
      expect(sentTo('delete')).toMatchObject(fenced);
      expect([await exists(), clears, receipts()]).toEqual([
        false,
        [[SERVER_ID, CONFIGS]],
        [],
      ]);
    } finally {
      await rm(dirname(manifest), { recursive: true, force: true });
    }
  }, 30_000);

  it('clear the sign-ins of the definition actually removed, never those of a replaced one, and forget its saved choices', async () => {
    const ids = [...CONFIGS, 'c3'];
    const after = (op: string, act: () => Promise<void>): void =>
      once(op, async (run) => {
        const answer = await run();
        await act();
        return answer;
      });
    await seed(HEX_ID);
    after(`${SERVER}index.list`, () => seed(HEX_ID, ids));
    once(DELETE, replyLost);
    expect(await uninstallItem(HEX_ID)).toMatchObject([
      { code: 'uninstall_incomplete' },
    ]);
    expect([await exists(serverPath(HEX_ID)), clears, receipts()]).toEqual([
      false,
      [[HEX_ID, ids]],
      [CONFIGS],
    ]);
    expect(await uninstallItem(HEX_ID)).toEqual([]);
    expect([clears[1], pending()]).toEqual([[HEX_ID, []], []]);

    clears.length = 0;
    await seed(HEX_ID);
    after(PLAN, () => seed(HEX_ID, ids));
    expect(await uninstallItem(HEX_ID)).toMatchObject([
      { code: 'uninstall_incomplete' },
    ]);
    expect([await exists(serverPath(HEX_ID)), clears, pending()]).toEqual([
      true,
      [],
      [],
    ]);
    expect(await uninstallItem(HEX_ID)).toEqual([]);
    expect(clears.splice(0)).toEqual([[HEX_ID, ids]]);

    await seed(HEX_ID);
    saveRefs(HEX_ID);
    after(PLAN, () => unlink(serverPath(HEX_ID)));
    expect(await uninstallItem(HEX_ID)).toEqual([]);
    expect([clears, pending(), await indexed(HEX_ID)]).toEqual([
      [[HEX_ID, CONFIGS]],
      [],
      undefined,
    ]);
    expect(mockPreferences.globalPluginSelections?.mcpServerRefs).toEqual([
      other,
    ]);
  }, 30_000);

  it('offer no uninstall from Remote Control on a service too old to clear sign-ins', async () => {
    link.deleteRevision = 1;
    expect(await uninstallItem(SERVER_ID, CONTROLLER)).toEqual([
      incomplete(daemonNotOfferedError().message),
    ]);
    expect([
      await exists(),
      sent.map(({ op }) => op),
      clears,
      pending(),
    ]).toEqual([true, expect.not.arrayContaining([PLAN, DELETE]), [], []]);
  }, 30_000);
});

describe('removing a device server whose references moved to another', () => {
  const rewrite = jest.mocked(rewriteMcpServerRefs);
  const MOVED = { globalDefaults: true, workspaces: 1, chats: 2 };
  const TO = { serverId: OTHER_ID, configId: 'c1' };
  const REMOVED = { ok: true, value: { ...MOVED, retired: 'removed' } };
  const LEFT = { ok: true, value: { ...MOVED, retired: 'changed' } };
  const UNTOUCHED = {
    ok: true,
    value: {
      globalDefaults: false,
      workspaces: 0,
      chats: 0,
      retired: 'changed',
    },
  };
  const FAILED = {
    ok: false,
    error: {
      kind: 'unavailable',
      code: `${SERVER}retirementFailed`,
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
  const steps: string[] = [];
  const GET = `${SERVER}get`;
  type Request = {
    from: { serverId: string }[];
    to: typeof TO;
    retire: { serverId: string; fingerprint: string };
  };
  const requestWith = (fingerprint: string, id = SERVER_ID): Request => ({
    from: [{ serverId: id }],
    to: TO,
    retire: { serverId: id, fingerprint },
  });
  const request = async (id = SERVER_ID): Promise<Request> => {
    const view = await serve(GET, { serverId: id });
    return requestWith(
      stableStringify(isRecord(view) ? view.server : null),
      id,
    );
  };
  const resend = (id = SERVER_ID): Request =>
    requestWith('seen before the lost reply', id);
  const retire = (
    sending: Request,
  ): ReturnType<typeof rewriteMcpServerRefsOutcome> =>
    rewriteMcpServerRefsOutcome(sending);
  const entry = (
    source: CatalogMcpServerLeafIdentity,
    id = SERVER_ID,
  ): Pending => ({
    target: { kind: 'mcp-server', serverId: id },
    refs: [],
    mcpRemoval: { version: 2, source },
  });
  const wait = (...entries: Pending[]): void => {
    mockPreferences = {
      ...mockPreferences,
      pendingInstalledItemUninstalls: entries,
    };
  };
  const leftWaiting = async (
    id = SERVER_ID,
  ): Promise<CatalogMcpServerLeafIdentity> => {
    await seed(id);
    const source = await leaf(id);
    const sending = await request(id);
    once(DELETE, replyLost);
    expect(await retire(sending)).toMatchObject(FAILED);
    expect([await exists(serverPath(id)), pending()]).toEqual([
      false,
      [entry(source, id)],
    ]);
    return source;
  };
  beforeEach(async () => {
    steps.length = 0;
    rewrite.mockImplementation(() => {
      steps.push('move');
      return Promise.resolve(MOVED);
    });
    await seed();
  });

  it('plans, moves the references, records what it will remove, removes it with its sign-ins, then forgets the record', async () => {
    const source = await leaf();
    await editJson(serverPath(), (file) => {
      const { configs } = record(file, 'server');
      if (Array.isArray(configs) && isRecord(configs[0]))
        configs[0].extensionField = 'kept by a newer save';
    });
    const edited = await leaf();
    expect(edited).not.toEqual(source);
    for (const op of [PLAN, DELETE])
      on.set(op, (run) => {
        steps.push(op);
        return run();
      });
    mockSaving.before = (): void => void steps.push('save');
    const sending = await request();
    expect(await retire(sending)).toEqual(REMOVED);
    expect(rewrite.mock.calls).toEqual([[{ from: sending.from, to: TO }]]);
    expect(steps).toEqual([PLAN, 'move', 'save', DELETE, 'save']);
    expect(mockSavedEntries).toEqual([[entry(edited)], []]);
    expect(sentTo('delete')).toEqual([
      { serverId: SERVER_ID, revision: 2, precondition: { source: edited } },
    ]);
    expect([await exists(), clears]).toEqual([false, [[SERVER_ID, CONFIGS]]]);
    expect(mockForgottenInstalls).toEqual([SERVER_ID]);
  });

  it.each<[string, () => unknown, object]>([
    [
      'the plan is refused',
      (): Promise<void> => unlink(indexPath()),
      {
        ok: false,
        error: {
          kind: 'invalid_argument',
          code: `${SERVER}removalRefused`,
          details: { phase: 'removalPreflight', effects: 'none' },
        },
      },
    ],
    [
      'the plan finds no definition',
      (): void => void on.set(PLAN, answers({ source: null })),
      UNTOUCHED,
    ],
  ])('moves and removes nothing when %s', async (_case, arrange, expected) => {
    const sending = await request();
    await arrange();
    expect(await retire(sending)).toMatchObject(expected);
    expect([ops(), steps, clears, mockSavedEntries]).toEqual([
      ['delete.plan'],
      [],
      [],
      [],
    ]);
    expect(await exists()).toBe(true);
  });

  it.each<[string, () => void, object]>([
    [
      'the service is lost before the server is checked again',
      (): void => void on.set(GET, neverRan),
      FAILED,
    ],
    ['the session closes', (): void => link.closing.abort(), FAILED],
  ])(
    'keeps the server and its sign-ins when, as the references move, %s',
    async (_case, during, expected) => {
      const sending = await request();
      rewrite.mockImplementationOnce(() => {
        during();
        return Promise.resolve(MOVED);
      });
      expect(await retire(sending)).toMatchObject(expected);
      expect([ops(), clears, pending()]).toEqual([['delete.plan'], [], []]);
      expect(await exists()).toBe(true);
    },
  );

  it('keeps a server that was edited while its references moved, or replaced before it was deleted', async () => {
    const sending = await request();
    rewrite.mockImplementationOnce(async () => {
      await editJson(serverPath(), (file) => {
        record(record(file, 'server'), 'definition').name = 'Renamed';
      });
      return MOVED;
    });
    expect(await retire(sending)).toEqual(LEFT);
    expect([ops(), mockSavedEntries]).toEqual([['delete.plan'], []]);
    once(DELETE, async (run) => {
      const text = await readFile(serverPath(), 'utf8');
      await writeFile(serverPath(), `${text} `);
      return run();
    });
    const again = await request();
    expect(await retire(again)).toMatchObject(FAILED);
    expect([await exists(), clears, pending()]).toEqual([true, [], []]);
    expect(await retire(again)).toEqual(REMOVED);
    expect([await exists(), pending()]).toEqual([false, []]);
  });

  it("moves no chat back, and keeps the server, when it can't tell whether a chat was moved", async () => {
    const scope = { workspaceId: 'project', worktreeId: 'main' };
    const REWRITE = `${SERVER}refs.rewriteScope`;
    rewrite.mockImplementationOnce(async ({ from, to }) => ({
      ...MOVED,
      chats: await rewriteMcpRefsInDaemon({ scope, from, to }),
    }));
    on.set(REWRITE, neverRan);
    const sending = await request();
    await expect(
      handler(MCP_SERVER_CHANNELS.REWRITE_REFS)({}, sending),
    ).rejects.toThrow();
    expect(sentTo('refs.rewriteScope')).toEqual([
      { scope, from: sending.from, to: TO },
    ]);
    expect([ops(), clears, await exists()]).toEqual([
      ['delete.plan', 'refs.rewriteScope'],
      [],
      true,
    ]);
    expect(
      CatalogMcpServerRefsRewriteParamsSchema.safeParse({ ...sending, scope })
        .success,
    ).toBe(false);
  });

  it.each([
    ["can't be saved", 'saved', 0],
    ["can't be forgotten", 'dropped', 1],
  ])(
    'still removes the server, with a warning, when its record %s',
    async (_case, verb, at) => {
      const waiting = entry(await leaf());
      const sending = await request();
      let saves = 0;
      mockSaving.before = (): void => {
        saves += 1;
        if (saves === at + 1) throw new Error('Preferences are unavailable.');
      };
      expect(await retire(sending)).toEqual(REMOVED);
      expect(
        mockLogged.flatMap(([level, said]) => (level === 'warn' ? [said] : [])),
      ).toEqual([`MCP retire cleanup entry could not be ${verb}`]);
      expect([await exists(), pending(), clears.splice(0)]).toEqual([
        false,
        at ? [waiting] : [],
        [[SERVER_ID, CONFIGS]],
      ]);
      mockSaving.before = (): void => undefined;
      expect(await retire(resend())).toEqual(at ? REMOVED : UNTOUCHED);
      expect(pending()).toEqual([]);
    },
  );

  it.each([SERVER_ID, 'c0ffee', 'c0ffee00c0ffee00c0ffee00c0ffee00'])(
    'finishes a removal whose answer was lost when it is sent again: %s',
    async (id) => {
      const source = await leftWaiting(id);
      sent.length = 0;
      expect(await retire(resend(id))).toEqual(REMOVED);
      expect(ops()).toEqual(['delete']);
      expect(sentTo('delete')).toEqual([
        { serverId: id, revision: 2, precondition: { source } },
      ]);
      expect(steps).toEqual(['move', 'move']);
      expect([clears, pending()]).toEqual([
        [
          [id, CONFIGS],
          [id, []],
        ],
        [],
      ]);
    },
  );

  it.each<[string, Hook]>([
    ['never arrived', neverRan],
    [
      'could not remove the file',
      refuse('unavailable', `${SERVER}unlinkFailed`),
    ],
  ])(
    'keeps its record when the delete %s, and finishes it when sent again',
    async (_case, hook) => {
      wait(entry(OTHER_LEAF));
      const waiting = entry(await leaf());
      const sending = await request();
      once(DELETE, hook);
      link.clearFails = true;
      expect(await retire(sending)).toMatchObject(FAILED);
      expect([await exists(), pending()]).toEqual([true, [waiting]]);
      expect(await retire(sending)).toEqual(REMOVED);
      expect([await exists(), pending()]).toEqual([false, []]);
    },
  );

  it('never removes a new server that took the place of the recorded one', async () => {
    await leftWaiting();
    clears.length = 0;
    once(DELETE, async (run) => {
      await seed();
      return run();
    });
    expect(await retire(resend())).toEqual(LEFT);
    expect([await exists(), clears, pending()]).toEqual([true, [], []]);
  });

  it.each<[string, Pending[]]>([
    [
      'names setups to forget',
      [
        {
          ...entry(OTHER_LEAF),
          refs: [{ kind: 'mcp-config', serverId: SERVER_ID, configId: 'c1' }],
        },
      ],
    ],
    [
      'belongs to a workspace',
      [{ ...entry(OTHER_LEAF), context: { kind: 'personal' } }],
    ],
    ['is one of two', [entry(OTHER_LEAF), entry(OTHER_LEAF)]],
    [
      "keeps other apps' copies",
      [{ ...entry(OTHER_LEAF), harnessKeep: 'all' }],
    ],
  ])(
    "leaves another uninstall's record alone when it %s",
    async (_case, others) => {
      wait(...others);
      const sending = await request();
      expect(await retire(sending)).toEqual(REMOVED);
      expect([mockSavedEntries, pending()]).toEqual([[], others]);
      expect(await retire(sending)).toEqual(UNTOUCHED);
      expect([steps, pending()]).toEqual([['move'], others]);
    },
  );

  it.each([
    [
      'is down',
      OUTAGE,
      (): void => {
        link.reachable = false;
      },
    ],
    [
      'goes down after the server was looked up',
      OUTAGE,
      (): void => {
        accountRow.mockImplementation(() => {
          link.reachable = false;
          return Promise.resolve(undefined);
        });
      },
    ],
    [
      'is too old to clear sign-ins',
      NOT_OFFERED,
      (): void => {
        link.deleteRevision = 1;
      },
    ],
    [
      'declines the plan',
      NOT_OFFERED,
      (): void => void on.set(PLAN, refuse('capability_unavailable')),
    ],
  ])(
    'moves and removes nothing, from any window, when the service %s',
    async (_case, code, arrange) => {
      const sending = await request();
      for (const event of [WINDOW, CONTROLLER]) {
        link.reachable = true;
        arrange();
        expect(
          codeOf(
            await outcome(() =>
              handler(MCP_SERVER_CHANNELS.REWRITE_REFS)(event, sending),
            ),
          ),
        ).toBe(code);
      }
      expect([steps, sentTo('delete'), clears, pending()]).toEqual([
        [],
        [],
        [],
        [],
      ]);
      expect(await exists()).toBe(true);
    },
  );

  it('keeps an unfinished removal waiting while the service is down, too old or lost as the references move', async () => {
    const waiting = entry(await leftWaiting());
    steps.length = 0;
    sent.length = 0;
    link.reachable = false;
    expect(legacyCode(await retire(resend()))).toBe(OUTAGE);
    link.reachable = true;
    link.deleteRevision = 1;
    expect(legacyCode(await retire(resend()))).toBe(NOT_OFFERED);
    link.deleteRevision = 2;
    expect([steps, ops(), pending()]).toEqual([[], [], [waiting]]);
    rewrite.mockImplementationOnce(() => {
      link.closing.abort();
      return Promise.resolve(MOVED);
    });
    expect(await retire(resend())).toMatchObject(FAILED);
    expect([ops(), pending()]).toEqual([[], [waiting]]);
    link.closing = new AbortController();
    expect(await retire(resend())).toEqual(REMOVED);
    expect(pending()).toEqual([]);
  });

  it('is finished once, by Installed Items or by sending it again', async () => {
    await withInstalledItems();
    try {
      const source = await leftWaiting();
      sent.length = 0;
      steps.length = 0;
      expect(await uninstallItem()).toEqual([]);
      expect(ops()).toEqual(['context.get', 'delete']);
      expect(sentTo('delete')).toMatchObject([{ precondition: { source } }]);
      expect([steps, pending()]).toEqual([[], []]);
      await leftWaiting();
      const [retired, errors] = await Promise.all([
        retire(resend()),
        uninstallItem(),
      ]);
      expect([REMOVED, LEFT, UNTOUCHED]).toContainEqual(retired);
      if (errors.length > 0)
        expect(errors).toEqual([
          expect.objectContaining({
            code: 'uninstall_incomplete',
            retryable: true,
          }),
        ]);
      expect([await exists(), pending()]).toEqual([false, []]);
      expect(await retire(resend())).toEqual(UNTOUCHED);
    } finally {
      withoutInstalledItems();
    }
  }, 30_000);
});
