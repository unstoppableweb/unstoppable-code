import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  mapMcpServerStoredSecretValues,
  McpServerDiskRepository,
  McpServerProbeService,
  McpServerSecretsUnavailableError,
  mcpServerStoredSecretSlots,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { standaloneMcpTransportDigest } from '@canopy/core-runtime/node/catalog/mcp-transport-digest';
import {
  environmentSecretSlot,
  ExecutionSecretGrants,
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR as PROBE_REPAIR,
  type ExecutionSecretReader,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  buildMcpServerSecretsDocument,
  createDaemonExecutionSecretReader,
  createUserEnvironmentVault,
  createVaultExecutionReadModule,
  decodeMcpServerSecretsDocument,
  encodeMcpServerSecretsDocument,
  encodeUserEnvironmentDocument,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  McpServerSecretsOverflowError,
  mcpServerSecretsEntry,
  type McpServerSecretsDocument,
  type McpServerSecretsStore,
} from '@canopy/core-runtime/node/vault';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import { CanopyOperationError } from '@canopy/core-runtime';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import {
  createDefaultEnvironmentConfig,
  normalizeEnvironmentConfig,
  resolveEnvironmentForRuntime,
  resolveEnvironmentSecretSlots,
} from '@canopy/desktop-shared/lib/user-environment';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import { resolvePlugins as resolveEnginePlugins } from '@canopy/execution-engine/node/plugins/plugin-resolver';
import {
  normalizeMcpServerFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import type { EnvironmentConfigData } from '@canopy/execution-engine/types/user-environment';
import {
  VaultExecutionSecretReadParamsSchema,
  type CatalogMcpServerSaveParams,
  type ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import {
  MCP_SERVER_VAULT_GENERATION_KEY,
  MCP_SERVER_VAULT_SLOTS_KEY as MARKER,
  readMcpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';

jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));
jest.mock('../../canopy-runtime/daemon-linear-token-route', () => ({
  readIssueTrackerCredentialForExecutionOnDaemon: jest.fn(),
  readIssueTrackerCredentialPresenceOnDaemon: jest.fn(),
}));
const mockTracker = jest.fn<Promise<unknown>, [string, unknown]>();
jest.mock(
  '../../canopy-runtime/daemon-linear-issue-search-route',
  (): unknown => {
    const run = (
      _operation: string,
      _deadlineMs: number,
      send: (client: object, options: object) => Promise<unknown>,
    ): Promise<unknown> =>
      send({ query: mockTracker, instruction: mockTracker }, { metadata: {} });
    return {
      ...jest.requireActual<object>(
        '../../canopy-runtime/daemon-linear-issue-search-route',
      ),
      runIssueTrackerPeerOperation: run,
      runIssueTrackerCredentialOperation: run,
    };
  },
);
let mockJiraOffered = true;
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): object => ({
    isEnabled: (): boolean => mockJiraOffered,
  }),
}));
let mockGuarded = false;
jest.mock('../../local-only/egress-policy', (): unknown => ({
  ...jest.requireActual<object>('../../local-only/egress-policy'),
  isDesktopEgressGuarded: (): boolean => mockGuarded,
}));
const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => void mockHandlers.set(channel, handler),
}));

import { createJiraConnectionsStore } from '@canopy/core-runtime/node/jira';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { encodeJiraConnections } from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import type { LinearIssueSearchClient } from '../../canopy-runtime/daemon-linear-issue-search-route';
import type * as TokenRoute from '../../canopy-runtime/daemon-linear-token-route';
import {
  readIssueTrackerCredentialForExecutionOnDaemon,
  readIssueTrackerCredentialPresenceOnDaemon,
} from '../../canopy-runtime/daemon-linear-token-route';
import {
  readDeviceMcpServerSecretsOnDaemon,
  type DeviceMcpServerSecretsRoute,
} from '../../canopy-runtime/daemon-mcp-server-secrets-route';
import {
  daemonNotOfferedError,
  daemonOutageError,
} from '../../lib/daemon-mcp-curated-route';
import type * as DaemonMcpServerRouteModule from '../../lib/daemon-mcp-server-route';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import { getMcpServerFilePath } from '../../lib/paths';
import { registerIssueTrackerConnectionHandlers } from '../../ipc/issue-tracker-connections';
import * as safeStorageModule from '../../lib/safe-storage';
import { getEnvironmentValueWritePolicy } from '../../lib/secure-storage-policy';
import { storedSecretRef } from '../../lib/stored-secrets';
import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { McpConfigRepository } from '../../mcp/config-repository';
import {
  DEVICE_MCP_SETTINGS_DAMAGED,
  DEVICE_MCP_VALUE_TOO_LONG,
  deviceMcpAccountMoveServer,
  deviceMcpExecutionFile,
  fillDeviceMcpExecutionValues,
  type DeviceMcpServerSecretsReader,
} from '../../mcp/device-mcp-execution-values';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT as CLIENT_SECRET,
  projectMcpServerFile,
  requireMcpServerFileValues,
} from '../../mcp/server-secret-view';
import type * as PluginResolverModule from '../../plugins/plugin-resolver';
import {
  buildPipelineSecretBindings,
  buildScriptSecretBindings,
} from '../bindings';
import { desktopExecutionSecretReader } from '../reader';
import { registerWindowsClaudeLoginSuite } from '../../auth/__tests__/windows-claude-login-suite';

type Save = CatalogMcpServerSaveParams;
type SaveConfig = Save['configs'][number];

const NOW = '2026-12-18T00:00:00.000Z';
const HTTP = 'abc-123';
const COMMAND = 'def-456';
const AUTHORIZATION = 'definition/headers/Authorization';
const EMPTY = 'definition/headers/X-Empty';
const EXTRA = 'config/c1/extraHeaders/X-Extra';
const TOKEN = 'config/c1/authToken';
const API_KEY = 'config/c1/envVars/API_KEY';
const HELD = {
  [AUTHORIZATION]: 'Bearer header',
  [EXTRA]: 'extra-value ü\uD800😀',
  [TOKEN]: 'token-value',
};
const SECRETS = /Bearer|-value|client-secret/;
const MOVED = { code: 'stored_secret_destination_changed' };
const audience = { operation: 'worker.script.execute' as const, key: 'run' };
const signal = new AbortController().signal;
const stamps = { description: '', createdAt: NOW, updatedAt: NOW };

const config = (id: string, fields: Partial<SaveConfig> = {}): SaveConfig => ({
  id,
  name: id,
  enabled: true,
  envVars: {},
  extraArgs: [],
  extraHeaders: {},
  ...stamps,
  ...fields,
});
const httpServer = (
  headers: Save['definition']['headers'] = {
    Authorization: 'Bearer header',
    'X-Empty': '',
  },
  configs = [
    config('c1', {
      extraHeaders: { 'X-Extra': HELD[EXTRA] },
      authToken: 'token-value',
    }),
  ],
  fields: Partial<Save['definition']> = {},
): Save => ({
  definition: {
    id: HTTP,
    name: 'HTTP',
    type: 'http',
    url: 'https://mcp.example.test/',
    headers,
    oauth: { clientId: 'client', clientSecret: '' },
    ...stamps,
    ...fields,
  },
  configs,
});
const authorized = (Authorization: string): Save =>
  httpServer({ Authorization, 'X-Empty': '' });
const commandServer = (
  configs = [config('c1', { envVars: { API_KEY: 'env-value', UNSET: '' } })],
  args = ['server.js'],
): Save => ({
  definition: {
    id: COMMAND,
    name: 'Command',
    type: 'command',
    command: 'node',
    args,
    ...stamps,
  },
  configs,
});
const colliding = (first: string): Save =>
  commandServer([
    config('a', { envVars: { 'b/envVars/c': first, OTHER: 'other-value' } }),
    config('a/envVars/b', {
      envVars: { c: 'second-value' },
      extraArgs: ['--second'],
    }),
  ]);

const secret = (
  record: string,
  slot: string,
  name = 'SECRET',
  of = record,
): ExecutionSecretBinding => ({
  name,
  source: {
    kind: 'stored-secret',
    family: 'mcp.server',
    record,
    ref: storedSecretRef('mcp.server', of, slot),
  },
});
const keptRef = (
  id: string,
  slot: string,
): { kind: 'stored-secret'; ref: string } => ({
  kind: 'stored-secret',
  ref: storedSecretRef('mcp.server', id, slot),
});
async function statuses(
  reader: ExecutionSecretReader,
  bindings: readonly ExecutionSecretBinding[],
): Promise<string[]> {
  const reads = await reader.read(bindings, signal);
  return reads.map((read) =>
    read.status === 'ok' ? `=${read.value}` : read.status,
  );
}

let root: string;
let previousDataDir: string | undefined;
let vault: ReturnType<typeof memoryVault>;
let repository: McpServerDiskRepository;
const warnings: string[] = [];

function memoryVault(maxBytes = MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes): {
  readonly store: McpServerSecretsStore;
  readonly faults: { read: boolean; write: boolean };
  document(): McpServerSecretsDocument | null;
  put(document: McpServerSecretsDocument): void;
  corrupt(): void;
} {
  let stored: Buffer | null = null;
  const faults = { read: false, write: false };
  const locked = (): Promise<never> =>
    Promise.reject(new Error('The vault is locked.'));
  const document = (): McpServerSecretsDocument | null =>
    stored === null ? null : decodeMcpServerSecretsDocument(stored);
  return {
    faults,
    document,
    put: (next) => {
      stored = encodeMcpServerSecretsDocument(next, Infinity) ?? null;
    },
    corrupt: () => {
      stored = Buffer.from('{"version":1,"servers":');
    },
    store: {
      maxBytes,
      read: () =>
        faults.read ? locked() : Promise.resolve().then(() => document()),
      write: (next) => {
        if (faults.write) return locked();
        const encoded = encodeMcpServerSecretsDocument(next, maxBytes);
        if (encoded === undefined)
          return Promise.reject(new McpServerSecretsOverflowError());
        stored = encoded;
        return Promise.resolve();
      },
    },
  };
}
const repositoryWith = (
  options: Partial<
    NonNullable<ConstructorParameters<typeof McpServerDiskRepository>[1]>
  > = {},
): McpServerDiskRepository =>
  new McpServerDiskRepository(root, {
    secrets: vault.store,
    warn: (message): void => {
      warnings.push(message);
    },
    ...options,
  });
const ownedReader = (mcpServers = repository): ExecutionSecretReader =>
  createDaemonExecutionSecretReader({ mcpServers });
const text = (id: string): string =>
  readFileSync(getMcpServerFilePath(id), 'utf8');
function rawFile(id: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text(id));
  if (typeof parsed !== 'object' || parsed === null)
    throw new Error(`${id} is not a file`);
  return { ...parsed };
}
const inFile = (id: string): McpServerFile =>
  normalizeMcpServerFile(rawFile(id), id);
function store(
  id: string,
  { definition, configs }: McpServerFile['server'] | Save,
  extra: object = {},
): void {
  mkdirSync(dirname(getMcpServerFilePath(id)), { recursive: true });
  writeFileSync(
    getMcpServerFilePath(id),
    JSON.stringify({
      version: 1,
      ...extra,
      server: { definition: { ...definition, id }, configs },
    }),
  );
}
async function serves(
  id: string,
  reader = ownedReader(),
): Promise<Record<string, string>> {
  const slots = mcpServerStoredSecretSlots(inFile(id).server);
  const reads = await statuses(
    reader,
    slots.map(({ slot }) => secret(id, slot)),
  );
  return Object.fromEntries(
    slots.map(({ slot }, index) => [slot, reads[index] ?? 'none']),
  );
}
const served = (values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values).map(([slot, value]) => [slot, `=${value}`]),
  );
function held(id: string): Record<string, string> {
  const generation = rawFile(id)[MCP_SERVER_VAULT_GENERATION_KEY];
  const prefix = typeof generation === 'string' ? `${generation}:` : '';
  return Object.fromEntries(
    Object.entries(vault.document()?.servers[id] ?? {}).map(
      ([key, { value }]) => [
        key.startsWith(prefix) ? key.slice(prefix.length) : `stale ${key}`,
        value,
      ],
    ),
  );
}
function strip(id: string, marker?: unknown): void {
  const { server } = inFile(id);
  const slots = mcpServerStoredSecretSlots(server)
    .filter(({ value }) => value.length > 0)
    .map(({ slot }) => slot);
  store(
    id,
    mapMcpServerStoredSecretValues(server, () => ''),
    { ...rawFile(id), [MARKER]: marker ?? slots },
  );
}
async function saveStripped(...servers: Save[]): Promise<void> {
  for (const server of servers) await repository.saveServer(server);
  const document = vault.document();
  if (!document) throw new Error('nothing saved');
  vault.put({ ...document, version: 2 });
  for (const { definition } of servers) strip(definition.id);
}
const mainRepository = (): McpConfigRepository =>
  new McpConfigRepository(
    {
      index: () => join(root, 'mcp-servers', 'index.json'),
      server: getMcpServerFilePath,
    },
    {
      readFile: (path) => Promise.resolve(readFileSync(path, 'utf8')),
      readdir: jest.fn(),
    },
  );

type Asked = ReturnType<typeof VaultExecutionSecretReadParamsSchema.parse>;
function daemon(
  options: {
    offered?: boolean;
    answer?: (call: number) => Promise<unknown> | undefined;
    route?: Partial<DeviceMcpServerSecretsRoute>;
  } = {},
): {
  readonly calls: Asked[];
  readonly route: DeviceMcpServerSecretsRoute;
  readonly read: DeviceMcpServerSecretsReader;
  sessions(): number;
} {
  const READ = 'core.vault.executionSecret.read';
  const calls: Asked[] = [];
  let sessions = 0;
  const handler: unknown = createVaultExecutionReadModule({
    readers: [{ row: MCP_SERVER_SECRETS_FAMILY_ROW, reader: ownedReader() }],
  }).handlers.queries[READ];
  if (typeof handler !== 'function') throw new Error('not served');
  const client: LinearIssueSearchClient = {
    manifest: {
      has: (_kind, name) => (options.offered ?? true) && name === READ,
    },
    query: standIn<LinearIssueSearchClient['query']>(
      (_name: string, raw: unknown): Promise<unknown> => {
        const params = VaultExecutionSecretReadParamsSchema.parse(raw);
        calls.push(params);
        return (
          options.answer?.(calls.length) ??
          Promise.resolve().then((): unknown =>
            Reflect.apply(handler, undefined, [params, { signal }]),
          )
        );
      },
    ),
  };
  const route: DeviceMcpServerSecretsRoute = {
    platform: () => 'darwin',
    isLatched: () => false,
    adoptOwner: () => Promise.resolve(false),
    sameDataRoot: () => Promise.resolve(true),
    client: () => {
      sessions += 1;
      return Promise.resolve(client);
    },
    ...options.route,
  };
  return {
    calls,
    route,
    sessions: () => sessions,
    read: (requests, purpose) =>
      readDeviceMcpServerSecretsOnDaemon(requests, purpose, route),
  };
}
const refused = (code: `core.${string}.${string}`): Promise<never> =>
  Promise.reject(
    new CanopyOperationError({
      kind: 'unavailable',
      code,
      message: 'refused',
      retry: { kind: 'never' },
    }),
  );
const UNAVAILABLE = 'core.vault.executionSecret.unavailable';

type Sent = [string, string][] | Record<string, string> | string;
function sent({ server }: McpServerFile, configId: string): Sent {
  const { definition } = server;
  const chosen = server.configs.find(({ id }) => id === configId);
  if (!chosen) throw new Error('no config');
  if (definition.type === 'command') return sanitizeEnvVars(chosen.envVars);
  const headers = { ...definition.headers, ...chosen.extraHeaders };
  if (chosen.authToken) headers.Authorization = `Bearer ${chosen.authToken}`;
  return Object.entries(headers);
}
async function launch(
  targets: readonly string[],
  read = daemon().read,
): Promise<Sent[]> {
  const files = targets
    .map((target) => target.split(' ', 2))
    .map(([serverId = '', configId = '']) => ({
      serverId,
      configId,
      file: inFile(serverId),
      vaultSlots: readMcpServerVaultSlots(rawFile(serverId)),
    }));
  const fills = await fillDeviceMcpExecutionValues(
    files,
    files[0]?.file.server.definition.type === 'command'
      ? 'harness.spawnEnv'
      : 'mcp.upstream.forward',
    read,
  );
  return fills.map((fill, index) => {
    if (fill.kind === 'changed') return 'changed';
    if (fill.kind === 'skipped') return fill.message;
    expect(fill.file.server.definition.oauth).toEqual(
      files[index]?.file.server.definition.oauth,
    );
    return sent(fill.file, files[index]?.configId ?? '');
  });
}

let environment: EnvironmentConfigData;
beforeEach(() => {
  jest.clearAllMocks();
  mockJiraOffered = true;
  mockGuarded = false;
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'execution-secrets-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  vault = memoryVault();
  warnings.length = 0;
  repository = repositoryWith();
  environment = createDefaultEnvironmentConfig(NOW);
  const parent = {
    id: 'parent',
    name: 'Parent',
    parentId: null,
    isDefault: false,
    uiMode: 'key-value' as const,
    createdAt: NOW,
    updatedAt: NOW,
    variables: [
      { key: 'SECRET', value: 'parent', secret: true },
      { key: 'HIDDEN', value: 'secret', secret: true },
      { key: 'GH_TOKEN', value: 'env-pat', secret: true },
      { key: '__proto__', value: 'ignored', secret: true },
    ],
  };
  environment.environments.push(parent, {
    ...parent,
    id: 'leaf',
    name: 'Leaf',
    parentId: 'parent',
    variables: [
      { key: 'SECRET', value: 'child', secret: true },
      { key: 'HIDDEN', value: 'public', secret: false },
      { key: 'EMPTY', value: '', secret: true },
      { key: 'PATH', value: 'reserved', secret: true },
    ],
  });
  environment.globalRuntimes.canopy = 'parent';
  environment.workspaceAssignments.push({
    workspaceId: 'workspace',
    runtimes: { canopy: 'leaf', agent: null, pipeline: null },
    updatedAt: NOW,
  });
  jest
    .mocked(readEnvironmentConfig)
    .mockImplementation(() =>
      Promise.resolve({ data: environment, encryptionAvailable: true }),
    );
  jest.mocked(readGitHubPatForExecution).mockReturnValue('pat');
});
afterEach(() => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  rmSync(root, { recursive: true, force: true });
  expect(warnings.join()).not.toMatch(SECRETS);
});

describe('environment and integration secrets', () => {
  it('gives a script exactly the secrets its environment applies, with the GitHub sign-in over an environment GH_TOKEN', async () => {
    for (const workspaceId of [undefined, 'workspace']) {
      const request = { runtime: 'canopy' as const, workspaceId };
      expect(
        resolveEnvironmentSecretSlots(environment, request)
          .map(({ key }) => key)
          .sort(),
      ).toEqual(
        Object.keys(
          resolveEnvironmentForRuntime(environment, request).secretApplied,
        ).sort(),
      );
    }
    const bindings = await buildScriptSecretBindings({
      context: { kind: 'project' },
      workspaceId: 'workspace',
      worktreeId: 'worktree',
    });
    const grants = new ExecutionSecretGrants({
      reader: desktopExecutionSecretReader,
    });
    grants.stage(audience, bindings);
    expect((await grants.redeem({ audience, bindings }, signal)).env).toEqual({
      SECRET: 'child',
      EMPTY: '',
      GH_TOKEN: 'pat',
    });
  });

  it('reads environment secrets by id the same in the app and the daemon, and a renamed, deleted or unsaved one as missing', async () => {
    let present = true;
    const refusal = { kind: 'blocked', reason: 'denied' } as const;
    const { executionSource } = createUserEnvironmentVault({
      authority: {
        resolve: () =>
          Promise.resolve(
            present
              ? {
                  kind: 'available',
                  material: Buffer.from(
                    encodeUserEnvironmentDocument(environment),
                  ),
                  admit: <T>(
                    use: () => T,
                  ): Promise<{ kind: 'admitted'; value: T }> =>
                    Promise.resolve({ kind: 'admitted', value: use() }),
                }
              : { kind: 'absent', reason: 'absent' },
          ),
        set: () => Promise.resolve(refusal),
        clear: () => Promise.resolve(refusal),
        importIfAbsent: () => Promise.resolve(refusal),
      },
      identity: { brandId: 'canopy', build: 'development' },
      legacyGeneration: () => Promise.resolve(present ? 'a'.repeat(64) : null),
      names: defaultEnvironmentNames('Canopy'),
    });
    const bindings = [
      ['leaf', 'SECRET'],
      ['parent', 'SECRET'],
      ['leaf', 'EMPTY'],
      ['leaf', 'HIDDEN'],
      ['parent', 'HIDDEN'],
      ['leaf', 'PATH'],
      ['leaf', 'SECRET', 'not-config'],
    ].map(
      ([id = '', name = '', record = 'config']): ExecutionSecretBinding => ({
        name,
        source: {
          kind: 'stored-secret',
          family: 'environment',
          record,
          ref: storedSecretRef(
            'environment',
            'config',
            environmentSecretSlot(id, name),
          ),
        },
      }),
    );
    const read = async (): Promise<string[]> => {
      const [app, own] = await Promise.all([
        statuses(desktopExecutionSecretReader, bindings),
        statuses(
          createDaemonExecutionSecretReader({ environment: executionSource }),
          bindings,
        ),
      ]);
      expect(own).toEqual(app);
      return app;
    };
    environment = normalizeEnvironmentConfig(environment, NOW);
    const leaf = environment.environments.find(({ id }) => id === 'leaf');
    if (!leaf) throw new Error('no leaf');
    leaf.name = 'Renamed';
    const rest = ['missing', '=secret', 'missing', 'missing'];
    expect(await read()).toEqual(['=child', '=parent', '=', ...rest]);
    leaf.variables = leaf.variables.map((entry) =>
      entry.key === 'SECRET' ? { ...entry, key: 'RENAMED' } : entry,
    );
    expect(await read()).toEqual(['missing', '=parent', '=', ...rest]);
    environment.environments = environment.environments.filter(
      ({ id }) => id !== 'leaf',
    );
    expect(await read()).toEqual(['missing', '=parent', 'missing', ...rest]);
    present = false;
    environment = createDefaultEnvironmentConfig(NOW);
    expect(await read()).toEqual(bindings.map(() => 'missing'));
  });

  it('serves GitHub, Linear and Jira keys only, reads trackers from the daemon for each run, and fails the run when the daemon refuses', async () => {
    const token = (provider: string): ExecutionSecretBinding => ({
      name: 'KEY',
      source: { kind: 'integration-token', provider },
    });
    const tracker = jest.mocked(readIssueTrackerCredentialForExecutionOnDaemon);
    const read = (): Promise<string[]> =>
      statuses(
        desktopExecutionSecretReader,
        ['acme-tracker', 'github-pat', 'github', 'jira', 'linear'].map(token),
      );
    tracker.mockImplementation((provider) =>
      Promise.resolve({ status: 'ok', value: `${provider}_api` }),
    );
    expect(await read()).toEqual([
      'notGranted',
      '=pat',
      'notGranted',
      '=jira_api',
      '=linear_api',
    ]);
    tracker.mockResolvedValue({ status: 'missing' });
    expect((await read()).at(-1)).toBe('missing');
    tracker.mockRejectedValue(new Error('custodyLegacy'));
    await expect(read()).rejects.toThrow();
    const bindings = ['github-pat', 'acme-tracker'].map((provider, at) => ({
      ...token(provider),
      name: `KEY_${at}`,
    }));
    for (const reader of [
      desktopExecutionSecretReader,
      createDaemonExecutionSecretReader({}),
    ]) {
      const grants = new ExecutionSecretGrants({ reader });
      grants.stage(audience, bindings);
      await expect(
        grants.redeem({ audience, bindings }, signal),
      ).rejects.toMatchObject({
        payload: { code: 'worker.executionSecret.notGranted' },
      });
    }
  });

  it.each([
    ['stored', 'stored', true, ['GH_TOKEN', 'LINEAR', 'JIRA']],
    ['stored', 'stored', false, ['GH_TOKEN', 'LINEAR']],
    ['absent', 'stored', true, ['GH_TOKEN', 'JIRA']],
    ['unreadable', 'absent', true, ['GH_TOKEN']],
    ['absent', 'unreadable', true, ['GH_TOKEN']],
  ] as const)(
    'gives a pipeline only the tracker keys the daemon holds: Linear %s, Jira %s and offered: %s',
    async (linear, jira, offered, names) => {
      mockJiraOffered = offered;
      jest
        .mocked(readIssueTrackerCredentialPresenceOnDaemon)
        .mockImplementation((provider) =>
          Promise.resolve(provider === 'jira' ? jira : linear),
        );
      const bindings = await buildPipelineSecretBindings({
        workspaceId: undefined,
      });
      expect(
        bindings
          .filter(({ source }) => source.kind === 'integration-token')
          .map(({ name }) => name.replace(/^CANOPY_(\w+)_API_KEY$/, '$1')),
      ).toEqual(names);
      expect(
        readIssueTrackerCredentialForExecutionOnDaemon,
      ).not.toHaveBeenCalled();
    },
  );

  it('knows from the daemon whether any Jira site is connected', async () => {
    const material = Buffer.from(
      encodeJiraConnections([
        {
          site: 'acme.atlassian.net',
          email: 'ada@example.test',
          token: 'jira-token',
          linkHost: null,
        },
      ]),
    );
    let connected = true;
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const store = createJiraConnectionsStore({
      identity: { brandId: 'canopy', build: 'test' },
      authority: {
        resolve: () =>
          Promise.resolve(
            connected
              ? {
                  kind: 'available',
                  material: Uint8Array.from(material),
                  admit: <T>(
                    use: () => T,
                  ): Promise<{ kind: 'admitted'; value: T }> =>
                    Promise.resolve({ kind: 'admitted', value: use() }),
                }
              : { kind: 'absent', reason: 'absent' },
          ),
        set: unused,
        clear: unused,
      },
      transport: { send: unused },
    });
    mockTracker.mockImplementation(() => store.presence());
    const { readIssueTrackerCredentialPresenceOnDaemon: presence } =
      jest.requireActual<typeof TokenRoute>(
        '../../canopy-runtime/daemon-linear-token-route',
      );
    expect(await presence('jira')).toBe('stored');
    connected = false;
    expect(await presence('jira')).toBe('absent');
  });

  it('connects a Jira site only while Jira is offered, still disconnects one, and asks a guarded daemon in a guarded build', async () => {
    registerIssueTrackerConnectionHandlers();
    mockTracker.mockResolvedValue(null);
    const jira = { providerId: 'jira' };
    const site = { ...jira, site: 'acme.atlassian.net' };
    const token = { ...site, account: 'ada@example.test', secret: 'token' };
    const list = (): unknown =>
      mockHandlers.get(IPC_CHANNELS.issueTrackerListConnections)?.({}, jira);
    const connect = (): unknown =>
      mockHandlers.get(IPC_CHANNELS.issueTrackerConnectSite)?.(
        {},
        { ...token, requireGuardedEgress: false },
      );
    mockJiraOffered = false;
    expect(await list()).toEqual({ state: 'absent', connections: [] });
    await expect(connect()).rejects.toThrow('isn’t available yet');
    expect(mockTracker).not.toHaveBeenCalled();
    await mockHandlers.get(IPC_CHANNELS.issueTrackerDisconnectSite)?.({}, site);
    mockJiraOffered = true;
    for (mockGuarded of [false, true]) {
      await list();
      await connect();
    }
    const tracker = 'core.integration.issueTracker';
    expect(mockTracker.mock.calls.map(([name, sent]) => [name, sent])).toEqual([
      [`${tracker}.connection.disconnect`, site],
      [`${tracker}.connections.list`, jira],
      [
        `${tracker}.connection.connect`,
        { ...token, requireGuardedEgress: false },
      ],
      [`${tracker}.connections.list`, { ...jira, requireGuardedEgress: true }],
      [
        `${tracker}.connection.connect`,
        { ...token, requireGuardedEgress: true },
      ],
    ]);
  });

  it('saves an environment value unencrypted only where the system says it has no encryption', () => {
    const storage = jest
      .spyOn(safeStorageModule, 'getReadableSafeStorage')
      .mockReturnValue(null);
    try {
      let refusal: unknown;
      try {
        getEnvironmentValueWritePolicy().encode('A=b');
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ state: 'unavailable', backend: null });
      storage.mockReturnValue({
        isEncryptionAvailable: () => false,
        decryptString: () => '',
      });
      const policy = getEnvironmentValueWritePolicy();
      expect(policy.encryptionAvailable).toBe(false);
      expect(policy.encode('A=b')).toEqual({
        kind: 'plain-text',
        value: 'A=b',
      });
    } finally {
      storage.mockRestore();
    }
  });
});

it.each(['lib/script-execution-place.ts', 'pipelines/pipeline-worker-host.ts'])(
  'the worker host %s imports no secret store, so it runs only on secrets it is handed',
  (file) => {
    const source = readFileSync(join(__dirname, '../..', file), 'utf8');
    const imported = Array.from(
      source.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g),
      ([, specifier]) => specifier,
    );
    expect(imported).toContain('@canopy/core-runtime/node/execution-secrets');
    expect(
      imported.filter((specifier) =>
        /\/(user-environment-store|linear-token-seed|github-pat-env|run-env-store|stored-secrets)$/.test(
          specifier ?? '',
        ),
      ),
    ).toEqual([]);
  },
);

describe('saved MCP server secrets, and their copy in the vault', () => {
  it('serves a secret only by its own server and slot, the OAuth client secret never, and refuses a damaged file', async () => {
    expect(storedSecretRef('mcp.server', HTTP, TOKEN)).toBe(
      'ssr1_j8sHNqB752euB-B-pcV1CG9rzoewbdQ-_MKWUetEP54',
    );
    store(
      HTTP,
      httpServer(undefined, undefined, {
        oauth: { clientId: 'client', clientSecret: 'client-secret' },
      }),
    );
    const bindings = [
      secret(HTTP, TOKEN),
      secret(HTTP, EMPTY),
      secret(HTTP, CLIENT_SECRET),
      secret(HTTP, 'config/c3/authToken'),
      secret(HTTP, TOKEN, 'SECRET', COMMAND),
      secret(COMMAND, TOKEN),
      secret('Not-Hex', TOKEN),
    ];
    const missing = Array.from({ length: 5 }, () => 'missing');
    const filesOnly = ownedReader(new McpServerDiskRepository(root));
    for (const reader of [filesOnly, ownedReader(), ownedReader()])
      expect(await statuses(reader, bindings)).toEqual([
        '=token-value',
        '=',
        ...missing,
      ]);
    for (const reader of [
      desktopExecutionSecretReader,
      createDaemonExecutionSecretReader({}),
    ])
      expect(await statuses(reader, [secret(HTTP, TOKEN)])).toEqual([
        'unsupported',
      ]);
    for (const damaged of [
      '{"version":1,',
      '{"version":2}',
      text(HTTP).replace(`"id":"${HTTP}"`, '"id":"fff-000"'),
    ]) {
      writeFileSync(getMcpServerFilePath(HTTP), damaged);
      await expect(
        statuses(filesOnly, [secret(HTTP, TOKEN)]),
      ).rejects.toThrow();
    }
    const unsafe = [secret('Not-Hex', TOKEN)];
    const grants = new ExecutionSecretGrants({ reader: filesOnly });
    grants.stage(audience, unsafe);
    await expect(
      grants.redeem({ audience, bindings: unsafe }, signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.unavailable' },
    });
  });

  it('refuses a malformed vault document without repeating what is in it', () => {
    const entry = { value: 'leaked', destination: 'leaked' };
    const of = (servers: unknown, version = 1): string =>
      JSON.stringify({ version, servers });
    const longest = 'a'.repeat(256);
    for (const good of [
      of({}),
      of({ [longest]: { s: { value: 'v' } } }),
      of({ abc: { s: entry } }, 2),
    ])
      expect(
        JSON.stringify(decodeMcpServerSecretsDocument(Buffer.from(good))),
      ).toBe(good);
    store(HTTP, httpServer());
    const { server } = inFile(HTTP);
    const withId = (id: string): McpServerFile['server'] => ({
      ...server,
      definition: { ...server.definition, id },
    });
    expect(
      Object.keys(buildMcpServerSecretsDocument([withId(longest)]).servers),
    ).toEqual([longest]);
    for (const [id, servers] of [
      ['Not-Hex', [withId('Not-Hex')]],
      [`${longest}a`, [withId(`${longest}a`)]],
      [HTTP, [server, server]],
    ] as const) {
      let caught: unknown;
      try {
        buildMcpServerSecretsDocument(servers);
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof Error))
        throw new Error('accepted invalid servers');
      expect(caught.message).toBe('Invalid MCP server secrets document.');
      expect(caught.cause).toBeUndefined();
      expect(caught.stack).not.toContain(id);
    }
    for (const bad of [
      Buffer.concat([
        Buffer.from('{"version":1,"servers":{"abc":{"s":{"value":"leaked'),
        Buffer.from([0xc3, 0x28]),
        Buffer.from('"}}}}'),
      ]),
      `\uFEFF${of({})}`,
      '{"version":1,"servers":{"abc":{"s":{"value":"leaked"',
      'leaked',
      'null',
      '[]',
      '{"version":1}',
      of({}, 3),
      of([]),
      of({ 'Not-Hex': { s: entry } }),
      of({ [`${longest}a`]: { s: entry } }),
      of({ abc: [] }),
      of({ abc: { s: 'leaked' } }),
      of({ abc: { '': entry } }),
      of({ abc: { s: { value: '' } } }),
      of({ abc: { s: { value: 7 } } }),
      of({ abc: { s: { ...entry, destination: 7 } } }),
    ]) {
      let caught: unknown;
      try {
        decodeMcpServerSecretsDocument(Buffer.from(bad));
      } catch (error) {
        caught = error;
      }
      if (!(caught instanceof Error))
        throw new Error(`accepted ${String(bad)}`);
      expect(caught.message).toBe('Invalid MCP server secrets document.');
      expect(caught.cause).toBeUndefined();
      expect(caught.stack).not.toContain('leaked');
    }
  });

  it('imports every readable server file up to the exact size limit, forgets removed servers and keeps those it cannot read', async () => {
    store(HTTP, httpServer());
    store(COMMAND, commandServer());
    writeFileSync(getMcpServerFilePath('bad-000'), '{"version":1,');
    const old = { [AUTHORIZATION]: { value: 'kept', destination: 'd' } };
    const damaged: McpServerSecretsDocument = {
      version: 1,
      servers: { 'bad-000': old },
    };
    vault.put({ version: 1, servers: { 'fed-789': old, 'bad-000': old } });
    await repository.importSecrets();
    const imported = vault.document();
    expect(Object.keys(imported?.servers ?? {}).sort()).toEqual(
      [HTTP, COMMAND, 'bad-000'].sort(),
    );
    expect(held(HTTP)).toEqual(HELD);
    expect(held(COMMAND)).toEqual({ [API_KEY]: 'env-value' });
    expect(await serves(HTTP)).toEqual({
      ...served(HELD),
      [EMPTY]: '=',
      [CLIENT_SECRET]: 'missing',
    });
    expect(
      await statuses(ownedReader(), [secret('fed-789', AUTHORIZATION)]),
    ).toEqual(['missing']);
    if (!imported) throw new Error('nothing imported');
    const encoded = Buffer.from(JSON.stringify(imported), 'utf8');
    const size = encoded.byteLength;
    expect(encodeMcpServerSecretsDocument(imported, size)).toEqual(encoded);
    expect(encodeMcpServerSecretsDocument(imported, size - 1)).toBeUndefined();
    for (const id of [HTTP, COMMAND]) {
      const { server } = inFile(id);
      const slots = imported.servers[id];
      const bytes =
        Buffer.byteLength(JSON.stringify({ [id]: slots }), 'utf8') - 2;
      expect(mcpServerSecretsEntry(id, server, bytes)).toEqual({
        slots,
        bytes,
      });
      expect(mcpServerSecretsEntry(id, server, bytes - 1)).toBeUndefined();
    }
    for (const [bound, expected] of [
      [size, imported],
      [size - 1, damaged],
    ] as const) {
      vault = memoryVault(bound);
      vault.put(damaged);
      await repositoryWith().importSecrets();
      expect(vault.document()).toEqual(expected);
    }
  });

  it.each(['plain', 'stripped'])(
    'keeps %s servers and the vault in step through saves, a kept secret, a new address, a cleared secret and a delete',
    async (kind) => {
      const isStripped = kind === 'stripped';
      if (isStripped) await saveStripped(httpServer(), commandServer());
      else
        for (const server of [httpServer(), commandServer()])
          await repository.saveServer(server);
      const expectSaved = async (
        values: Record<string, string>,
      ): Promise<void> => {
        expect(held(HTTP)).toEqual(values);
        expect(await serves(HTTP)).toMatchObject(served(values));
        const marker = rawFile(HTTP)[MARKER];
        if (isStripped) {
          expect(marker).toEqual(Object.keys(values));
          expect(text(HTTP)).not.toMatch(SECRETS);
        } else expect(marker).toBeUndefined();
      };
      const view = async (): Promise<Save> =>
        (await repository.loadServerView(HTTP)).server;
      const first = await view();
      expect(first.definition.headers).toEqual({
        Authorization: keptRef(HTTP, AUTHORIZATION),
        'X-Empty': '',
      });
      await repository.saveServer(first);
      await expectSaved(HELD);
      await repository.saveServer(authorized('Bearer rotated'));
      const rotated = { ...HELD, [AUTHORIZATION]: 'Bearer rotated' };
      await expectSaved(rotated);
      const kept = await view();
      const before = text(HTTP);
      const url = 'https://elsewhere.example.test/';
      await expect(
        repository.saveServer({
          ...kept,
          definition: { ...kept.definition, url },
        }),
      ).rejects.toMatchObject(MOVED);
      expect(text(HTTP)).toBe(before);
      await expectSaved(rotated);
      const moved = authorized('Bearer moved');
      await repository.saveServer({
        ...moved,
        definition: { ...moved.definition, url },
      });
      await expectSaved({ ...HELD, [AUTHORIZATION]: 'Bearer moved' });
      await repository.saveServer(authorized(''));
      await repository.setConfigEnabled(HTTP, 'c1', false);
      await expectSaved({ [EXTRA]: HELD[EXTRA], [TOKEN]: HELD[TOKEN] });
      expect((await serves(HTTP))[AUTHORIZATION]).toBe('=');
      expect((await view()).definition.headers?.Authorization).toBe('');
      await repository.deleteServer(COMMAND);
      expect(Object.keys(vault.document()?.servers ?? {})).toEqual([HTTP]);
    },
  );

  it('changes nothing when the save is cancelled while the vault is read', async () => {
    await repository.saveServer(httpServer());
    const before = [text(HTTP), vault.document()];
    const cancel = new AbortController();
    const cancelling = repositoryWith({
      secrets: {
        ...vault.store,
        read: () => {
          cancel.abort();
          return vault.store.read();
        },
      },
    });
    await expect(
      cancelling.saveServer(authorized('Bearer rotated'), cancel.signal),
    ).rejects.toThrow('Operation cancelled');
    expect([text(HTTP), vault.document()]).toEqual(before);
  });

  it('follows a secret edited or cleared in the file, and refuses to keep one that was cleared', async () => {
    await repository.saveServer(httpServer());
    for (const value of ['', 'Bearer file', '']) {
      store(HTTP, authorized(value));
      expect((await serves(HTTP))[AUTHORIZATION]).toBe(`=${value}`);
      expect(held(HTTP)[AUTHORIZATION]).toBe(value || undefined);
    }
    vault.put({
      version: 1,
      servers: {
        [HTTP]: { [AUTHORIZATION]: { value: 'Bearer old', destination: 'd' } },
      },
    });
    await expect(
      repository.saveServer(
        httpServer({ Authorization: keptRef(HTTP, AUTHORIZATION) }),
      ),
    ).rejects.toMatchObject({ code: 'stored_secret_unknown' });
  });

  it('works from the files while the vault is locked or damaged, and catches up afterwards', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    const before = vault.document();
    vault.faults.read = true;
    await expect(repository.loadIndexWithUrlBackfill()).resolves.toMatchObject({
      servers: [{ id: HTTP }, { id: COMMAND }],
    });
    expect(await serves(HTTP)).toMatchObject(served(HELD));
    await repository.saveServer(authorized('Bearer offline'));
    await repository.deleteServer(COMMAND);
    await expect(repository.readServerForMutation(COMMAND)).resolves.toBe(
      undefined,
    );
    await repository.importSecrets();
    vault.faults.read = false;
    expect(vault.document()).toEqual(before);
    expect((await serves(HTTP))[AUTHORIZATION]).toBe('=Bearer offline');
    expect(held(HTTP)[AUTHORIZATION]).toBe('Bearer offline');
    vault.faults.write = true;
    await repository.saveServer(authorized('Bearer unwritten'));
    vault.faults.write = false;
    await repository.importSecrets();
    expect(held(HTTP)[AUTHORIZATION]).toBe('Bearer unwritten');
    expect(vault.document()?.servers).not.toHaveProperty(COMMAND);
    vault.corrupt();
    expect((await serves(HTTP))[AUTHORIZATION]).toBe('=Bearer unwritten');
    expect(() => vault.document()).toThrow();
  });

  it('keeps saving and serving servers whose secrets no longer fit in the vault, and still removes cleared and deleted ones', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    const saved = vault.document();
    if (!saved) throw new Error('nothing saved');
    vault = memoryVault(
      (encodeMcpServerSecretsDocument(saved, Infinity)?.byteLength ?? 0) + 8,
    );
    vault.put(saved);
    repository = repositoryWith();
    const large = { API_KEY: 'env-value', LARGE: 'x'.repeat(512) };
    await repository.saveServer(
      commandServer([config('c1', { envVars: large })]),
    );
    expect(inFile(COMMAND).server.configs[0]?.envVars).toEqual(large);
    expect(vault.document()).toEqual(saved);
    store(HTTP, authorized(''));
    expect(
      await statuses(ownedReader(), [
        secret(HTTP, AUTHORIZATION),
        secret(HTTP, TOKEN),
        secret(COMMAND, 'config/c1/envVars/LARGE'),
      ]),
    ).toEqual(['=', '=token-value', `=${large.LARGE}`]);
    expect(held(HTTP)).toEqual({ [EXTRA]: HELD[EXTRA], [TOKEN]: HELD[TOKEN] });
    expect(held(COMMAND)).toEqual({ [API_KEY]: 'env-value' });
    vault.faults.read = true;
    await repository.deleteServer(HTTP);
    vault.faults.read = false;
    await repository.saveServer(
      commandServer([config('c1', { envVars: { LARGE: 'x'.repeat(4096) } })]),
    );
    await repository.importSecrets();
    expect(vault.document()?.servers).not.toHaveProperty(HTTP);
  });
});

describe('server files whose secrets live only in the vault', () => {
  const selections = {
    collectionIds: [],
    pluginRefs: [],
    mcpServerRefs: [HTTP, COMMAND].map((serverId) => ({
      serverId,
      configId: 'c1',
    })),
  };
  const LAUNCHES = [
    [
      ['Authorization', 'Bearer token-value'],
      ['X-Empty', ''],
      ['X-Extra', HELD[EXTRA]],
    ],
    { API_KEY: 'env-value', UNSET: '' },
  ];
  const launches = async (): Promise<Sent[]> => [
    ...(await launch([`${HTTP} c1`])),
    ...(await launch([`${COMMAND} c1`])),
  ];
  const digest = async (id: string): Promise<string> => {
    const read = await repository.readServerForTransportDigest(id);
    const [chosen] = read?.file.server.configs ?? [];
    if (!read || !chosen) throw new Error('not saved');
    const { definition } = read.file.server;
    return standaloneMcpTransportDigest(id, 'c1', definition, chosen, 'en');
  };
  const accountMove = (): Promise<unknown> =>
    deviceMcpAccountMoveServer(
      HTTP,
      inFile(HTTP),
      readMcpServerVaultSlots(rawFile(HTTP)),
      daemon().read,
    );

  it('moves secrets out of the files on import, with every launch, view and status unchanged', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    const probes = new McpServerProbeService(repository);
    const observe = async (): Promise<object> => {
      const { file, vaultSlots } =
        await mainRepository().readServerMarked(HTTP);
      return {
        serves: [await serves(HTTP), await serves(COMMAND)],
        views: [
          await repository.loadServerView(HTTP),
          projectMcpServerFile(file, vaultSlots),
        ],
        statuses: await probes.listStatuses(),
        detected: await probes.listDetected(selections),
        launches: await launches(),
        digests: [await digest(HTTP), await digest(COMMAND)],
        accountMove: await accountMove(),
      };
    };
    const before = await observe();
    expect(before).toMatchObject({ launches: LAUNCHES });
    const command = text(COMMAND);
    await repositoryWith({ strip: true }).importSecrets();
    expect(vault.document()?.version).toBe(2);
    expect(rawFile(HTTP)[MARKER]).toEqual(Object.keys(HELD));
    expect(text(HTTP)).not.toMatch(SECRETS);
    expect(text(COMMAND)).toBe(command);
    expect(await observe()).toEqual(before);
    strip(COMMAND);
    expect(await observe()).toEqual(before);
    vault.faults.read = true;
    expect(await launches()).toEqual([PROBE_REPAIR, PROBE_REPAIR]);
    await expect(accountMove()).rejects.toThrow(PROBE_REPAIR);
    await expect(digest(HTTP)).rejects.toBeInstanceOf(
      McpServerSecretsUnavailableError,
    );
    expect(await repository.loadServerView(HTTP)).toEqual(
      await repository.readServerViewForMutation(HTTP),
    );
    vault.faults.read = false;
    const document = vault.document();
    const slots = document?.servers[HTTP] ?? {};
    const [key, entry] =
      Object.entries(slots).find(([name]) => name.endsWith(AUTHORIZATION)) ??
      [];
    if (!document || !key || !entry) throw new Error('not held');
    vault.put({
      ...document,
      servers: {
        ...document.servers,
        [HTTP]: {
          ...slots,
          [key.replace(AUTHORIZATION, CLIENT_SECRET)]: {
            ...entry,
            value: 'legacy-client-secret',
          },
        },
      },
    });
    store(HTTP, inFile(HTTP).server, {
      ...rawFile(HTTP),
      [MARKER]: [...Object.keys(HELD), CLIENT_SECRET],
    });
    expect((await serves(HTTP))[CLIENT_SECRET]).toBe('missing');
    expect(await launches()).toEqual(LAUNCHES);
  });

  it('keeps secrets in the file when the vault cannot be written or two of them share one name', async () => {
    await saveStripped(httpServer());
    vault.faults.write = true;
    await repository.saveServer(authorized('Bearer unwritten'));
    expect(warnings.join()).toContain('saved in the server file');
    vault.faults.write = false;
    expect(rawFile(HTTP)[MARKER]).toBeUndefined();
    expect(inFile(HTTP).server.definition.headers?.Authorization).toBe(
      'Bearer unwritten',
    );
    expect((await serves(HTTP))[AUTHORIZATION]).toBe('=Bearer unwritten');
    for (const first of ['first-value', '']) {
      await repository.saveServer(colliding(first));
      expect(rawFile(COMMAND)[MARKER]).toBeUndefined();
      expect(
        inFile(COMMAND).server.configs.map(({ envVars }) => envVars),
      ).toEqual([
        { 'b/envVars/c': first, OTHER: 'other-value' },
        { c: 'second-value' },
      ]);
    }
  });

  it('says to re-enter secrets while the vault is locked, and never clears or moves them on a save', async () => {
    await saveStripped(commandServer());
    await new McpServerDiskRepository(root).saveServer(httpServer());
    vault.faults.read = true;
    const bindings = [secret(COMMAND, API_KEY, 'API_KEY')];
    const grants = new ExecutionSecretGrants({ reader: ownedReader() });
    grants.stage(audience, bindings);
    await expect(
      grants.redeem({ audience, bindings }, signal),
    ).rejects.toMatchObject({
      payload: {
        code: 'worker.executionSecret.unavailable',
        message:
          "An MCP server's saved secrets can't be read. Re-enter them in the server's settings, then start this work again.",
        details: { reason: 'source_failed' },
      },
    });
    for (const unread of [
      repository.readServerWithSecrets(COMMAND),
      new McpServerDiskRepository(root).readServerWithSecrets(COMMAND),
      new McpServerProbeService(repository).testConnection(COMMAND, 'c1'),
    ])
      await expect(unread).rejects.toBeInstanceOf(
        McpServerSecretsUnavailableError,
      );
    expect(await serves(HTTP)).toMatchObject(served(HELD));
    const { server } = await repository.loadServerView(COMMAND);
    const ref = keptRef(COMMAND, API_KEY);
    expect(server.configs[0]?.envVars.API_KEY).toEqual(ref);
    const withEnv = (envVars: SaveConfig['envVars']): Save => ({
      ...server,
      configs: [config('c1', { envVars })],
    });
    await repository.saveServer(
      withEnv({ API_KEY: ref, ADDED: 'added-value' }),
    );
    expect(rawFile(COMMAND)[MARKER]).toEqual([API_KEY]);
    const before = text(COMMAND);
    for (const other of [
      withEnv({ OTHER: ref }),
      { ...server, definition: { ...server.definition, args: ['other.js'] } },
    ])
      await expect(repository.saveServer(other)).rejects.toMatchObject(MOVED);
    expect(text(COMMAND)).toBe(before);
    vault.faults.read = false;
    expect(await serves(COMMAND)).toEqual({
      [API_KEY]: '=env-value',
      'config/c1/envVars/ADDED': '=added-value',
    });
  });

  it('treats a damaged marker as every empty secret unread until each is entered again', async () => {
    await saveStripped(httpServer());
    strip(HTTP, 'not-a-list');
    const { server } = await repository.loadServerView(HTTP);
    expect(server.definition.headers).toEqual({
      Authorization: keptRef(HTTP, AUTHORIZATION),
      'X-Empty': keptRef(HTTP, EMPTY),
    });
    await expect(serves(HTTP)).rejects.toThrow();
    await expect(
      new McpServerProbeService(repository).testConnection(HTTP, 'c1'),
    ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
    const cleared: Save = {
      ...server,
      definition: {
        ...server.definition,
        headers: { ...server.definition.headers, 'X-Empty': '' },
        oauth: { clientId: 'client', clientSecret: '' },
      },
    };
    const before = text(HTTP);
    await expect(repository.saveServer(server)).rejects.toMatchObject(MOVED);
    vault.faults.read = true;
    for (const save of [server, cleared])
      await expect(repository.saveServer(save)).rejects.toMatchObject({
        ...MOVED,
        message:
          "A saved secret couldn't be read. Re-enter it, then save again.",
      });
    expect(text(HTTP)).toBe(before);
    vault.faults.read = false;
    await repository.saveServer(cleared);
    expect(rawFile(HTTP)[MARKER]).toEqual(Object.keys(HELD));
    expect(await serves(HTTP)).toMatchObject(served(HELD));
    strip(HTTP, 'not-a-list');
    vault.faults.read = true;
    await repository.saveServer(authorized('Bearer typed'));
    expect(rawFile(HTTP)[MARKER]).toBeUndefined();
    expect(inFile(HTTP).server.definition.headers?.Authorization).toBe(
      'Bearer typed',
    );
  });

  it('leaves the vault alone from an older version that cannot read it', async () => {
    await saveStripped(commandServer());
    await new McpServerDiskRepository(root).saveServer(httpServer());
    const before = vault.document();
    const older = repositoryWith({
      secrets: {
        ...vault.store,
        read: () => Promise.reject(new Error('Invalid document.')),
      },
    });
    await older.importSecrets();
    expect(await serves(HTTP, ownedReader(older))).toMatchObject(served(HELD));
    await older.saveServer(commandServer());
    expect(vault.document()).toEqual(before);
  });

  it('keeps the old file working when a save fails at any point, and tidies the vault later', async () => {
    const renamed = httpServer({ 'X-Empty': '', 'X-Renamed': 'Bearer header' });
    const shared = (id: string, header: string, value: string): Save =>
      httpServer({}, [config(id, { extraHeaders: { [header]: value } })]);
    const failing = repositoryWith({
      rename: (source, target): Promise<void> => {
        if (target === getMcpServerFilePath(HTTP))
          return Promise.reject(new Error('The disk is full.'));
        renameSync(source, target);
        return Promise.resolve();
      },
    });
    for (const [first, ...attempts] of [
      [httpServer(), authorized(''), renamed, authorized('Bearer rotated')],
      [
        shared('a', 'b/extraHeaders/c', 'first-value'),
        shared('a/extraHeaders/b', 'c', 'second-value'),
      ],
    ]) {
      if (!first) throw new Error('no server');
      await saveStripped(first);
      const before = [text(HTTP), await serves(HTTP)];
      for (const attempt of attempts) {
        await expect(failing.saveServer(attempt)).rejects.toThrow(
          'The disk is full.',
        );
        expect([text(HTTP), await serves(HTTP)]).toEqual(before);
      }
      await repository.deleteServer(HTTP);
    }
    await saveStripped(httpServer());
    await repository.saveServer(renamed);
    const { [AUTHORIZATION]: header, ...rest } = HELD;
    expect(held(HTTP)).toEqual({
      'definition/headers/X-Renamed': header,
      ...rest,
    });
    let writes = 1;
    await repositoryWith({
      secrets: {
        ...vault.store,
        write: (document) =>
          writes-- > 0
            ? vault.store.write(document)
            : Promise.reject(new Error('The vault is locked.')),
      },
    }).saveServer(authorized(''));
    expect(held(HTTP)).toMatchObject(rest);
    expect(Object.keys(held(HTTP)).length).toBeGreaterThan(2);
    expect(await serves(HTTP)).toMatchObject(served(rest));
    expect(held(HTTP)).toEqual(rest);
  });

  it('refuses a secret the vault lacks or holds for another command', async () => {
    await saveStripped(commandServer());
    const absent = repositoryWith({
      secrets: { ...vault.store, read: () => Promise.resolve(null) },
    });
    const merge = await absent.readRawSecretsMerger();
    const raw = await absent.readServerRawMarked(COMMAND);
    expect(() => merge(COMMAND, raw)).toThrow(McpServerSecretsUnavailableError);
    await expect(
      new McpServerProbeService(absent).testConnection(COMMAND, 'c1'),
    ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
    const elsewhere: McpServerSecretsDocument['servers'] = {
      [COMMAND]: { [API_KEY]: { value: 'env-value', destination: 'other' } },
    };
    for (const servers of [{ [COMMAND]: {} }, elsewhere]) {
      vault.put({ version: 2, servers });
      await expect(
        repository.readServerWithSecrets(COMMAND),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
    }
  });

  it('tests a connection with the command and secret of one save, never a mix of two', async () => {
    const tool = (name: string): string => {
      const path = join(root, `${name}.mjs`);
      writeFileSync(
        path,
        `import { createInterface } from 'node:readline';
        createInterface({ input: process.stdin }).on('line', (line) => {
          const { id, method } = JSON.parse(line);
          const result = method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'env', version: '1.0.0' } }
            : method === 'tools/list' ? { tools: [{ name: '${name}:' + process.env.API_KEY }] } : undefined;
          if (result) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        });`,
      );
      return path;
    };
    const server = (name: string): Save =>
      commandServer(
        [config('c1', { envVars: { API_KEY: `${name}_key` } })],
        [tool(name)],
      );
    await saveStripped(server('old'));
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    let hold = true;
    const racing = repositoryWith({
      secrets: {
        ...vault.store,
        read: async () => {
          if (hold) {
            hold = false;
            reached.resolve();
            await release.promise;
          }
          return vault.store.read();
        },
      },
    });
    const rawRead = racing.readServerRawMarked.bind(racing);
    let reads = 0;
    jest.spyOn(racing, 'readServerRawMarked').mockImplementation(async (id) => {
      reads += 1;
      if (reads > 1) await saved.promise;
      return rawRead(id);
    });
    const test = (): Promise<unknown> =>
      new McpServerProbeService(racing).testConnection(COMMAND, 'c1');
    const testing = test();
    await reached.promise;
    const saving = racing.saveServer(server('new'));
    release.resolve();
    await saving;
    saved.resolve();
    await expect(testing).resolves.toMatchObject({ tools: ['old:old_key'] });
    await expect(test()).resolves.toMatchObject({ tools: ['new:new_key'] });
  }, 30_000);

  it('skips a chat server whose secrets the app cannot read, unless it runs through the account', async () => {
    await saveStripped(httpServer(), commandServer());
    const marked = await mainRepository().readServerMarked(HTTP);
    expect(() =>
      requireMcpServerFileValues(marked.file, marked.vaultSlots),
    ).toThrow(PROBE_REPAIR);
    const chosen = (
      serverId: string,
    ): Parameters<typeof resolveEnginePlugins>[0] => ({
      collectionIds: [],
      pluginRefs: [],
      skillRefs: [],
      mcpServerRefs: [{ serverId, configId: 'c1' }],
    });
    const at = ['project', 'worktree', 'chat'] as const;
    const engine = resolveEnginePlugins(chosen(COMMAND), ...at, {
      purpose: 'codex-session',
    });
    expect(engine.mcpServers).toEqual({});
    expect(engine.warnings).toContain(
      `MCP server "${COMMAND}" skipped: ${PROBE_REPAIR}`,
    );
    jest.doMock('../../lib/daemon-mcp-server-route', () => ({
      ...jest.requireActual<typeof DaemonMcpServerRouteModule>(
        '../../lib/daemon-mcp-server-route',
      ),
      deviceIndexOnce:
        () =>
        (): Promise<{
          index: { version: number; servers: never[] };
          state: string;
          backfilled: boolean;
          routing: undefined;
        }> =>
          Promise.resolve({
            index: { version: 1, servers: [] },
            state: 'valid',
            backfilled: false,
            routing: undefined,
          }),
    }));
    let resolver: typeof PluginResolverModule | undefined;
    jest.isolateModules(() => {
      resolver = jest.requireActual('../../plugins/plugin-resolver');
    });
    jest.dontMock('../../lib/daemon-mcp-server-route');
    const repair = `MCP server "${HTTP}" skipped: ${PROBE_REPAIR}`;
    for (const [httpAuthHandler, warning] of [
      [
        'account',
        'Account MCP server "HTTP" skipped: the local proxy is unavailable',
      ],
      ['canopy', repair],
    ] as const) {
      const { server } = inFile(HTTP);
      store(
        HTTP,
        {
          ...server,
          definition: { ...server.definition, httpAuthHandler },
        },
        rawFile(HTTP),
      );
      const result = await resolver?.resolvePlugins(chosen(HTTP), ...at, {
        purpose: 'claude-session',
        claudeModAdmissionContext: undefined,
      });
      expect(result?.mcpServers).toEqual({});
      expect(result?.warnings).toContain(warning);
      if (warning !== repair) expect(result?.warnings).not.toContain(repair);
    }
  }, 30_000);
});

describe('values an MCP server launch gets from the daemon', () => {
  const asSaved = (targets: readonly string[]): Sent[] =>
    targets.map((target) => {
      const [id = '', configId = ''] = target.split(' ', 2);
      return sent(inFile(id), configId);
    });
  const refs = (id: string, ...slots: string[]): string[] =>
    slots.map((slot) => storedSecretRef('mcp.server', id, slot)).sort();
  const asked = ({ calls }: { calls: Asked[] }): string[] =>
    calls
      .flatMap(({ sources }): string[] =>
        sources.flatMap((source): string[] =>
          source.kind === 'stored-secret' ? [source.ref] : [],
        ),
      )
      .sort();

  it('sends what is saved, asks only for what it sends, and logs none of it', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (method) => jest.spyOn(console, method),
    );
    const extraHeaders = {
      'X-Extra': 'extra-value',
      Authorization: 'Bearer c1',
    };
    store(
      HTTP,
      httpServer(
        undefined,
        [
          config('c1', { extraHeaders, authToken: 'token-value' }),
          config('c2', { extraHeaders: { 'X-Other': 'other' }, authToken: '' }),
          config('c3'),
        ],
        { oauth: { clientId: 'client', clientSecret: 'client-secret' } },
      ),
    );
    store(
      COMMAND,
      commandServer([
        config('c1', {
          envVars: { API_KEY: 'env-value', node_options: '--x', EMPTY: '' },
        }),
        config('blocked', { envVars: { NODE_OPTIONS: '--inspect' } }),
        config('none'),
      ]),
    );
    const http = daemon();
    const definition = [
      ['Authorization', 'Bearer header'],
      ['X-Empty', ''],
    ];
    expect(
      await launch([`${HTTP} c1`, `${HTTP} c2`, `${HTTP} c3`], http.read),
    ).toEqual([
      [
        ['Authorization', 'Bearer token-value'],
        ['X-Empty', ''],
        ['X-Extra', 'extra-value'],
      ],
      [...definition, ['X-Other', 'other']],
      definition,
    ]);
    expect(asked(http)).toEqual(
      refs(
        HTTP,
        EMPTY,
        EXTRA,
        TOKEN,
        AUTHORIZATION,
        'config/c2/extraHeaders/X-Other',
      ),
    );
    const command = daemon();
    expect(
      await launch(
        [`${COMMAND} c1`, `${COMMAND} blocked`, `${COMMAND} none`],
        command.read,
      ),
    ).toEqual([{ API_KEY: 'env-value', EMPTY: '' }, {}, {}]);
    expect(asked(command)).toEqual(
      refs(COMMAND, API_KEY, 'config/c1/envVars/EMPTY'),
    );
    const direct = daemon();
    await direct.read(
      [{ serverId: HTTP, slots: [CLIENT_SECRET, TOKEN] }],
      'mcp.upstream.forward',
    );
    expect(asked(direct)).toEqual(refs(HTTP, TOKEN));
    const requests = [...http.calls, ...command.calls, ...direct.calls];
    const keys = requests.map(({ key }): string => key);
    expect(new Set(keys).size).toBe(3);
    expect(
      requests.map(
        ({ purpose, sources }): Pick<Asked, 'purpose' | 'sources'> => ({
          purpose,
          sources,
        }),
      ),
    ).toEqual([
      {
        purpose: 'mcp.upstream.forward',
        sources: [
          EMPTY,
          EXTRA,
          TOKEN,
          AUTHORIZATION,
          'config/c2/extraHeaders/X-Other',
        ].map(
          (slot): ExecutionSecretBinding['source'] => secret(HTTP, slot).source,
        ),
      },
      {
        purpose: 'harness.spawnEnv',
        sources: [API_KEY, 'config/c1/envVars/EMPTY'].map(
          (slot): ExecutionSecretBinding['source'] =>
            secret(COMMAND, slot).source,
        ),
      },
      {
        purpose: 'mcp.upstream.forward',
        sources: [secret(HTTP, TOKEN).source],
      },
    ]);
    for (const key of keys)
      expect(key).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
      );
    store(HTTP, httpServer({}, [config('c1', { authToken: 'new-value' })]));
    expect(await launch([`${HTTP} c1`], http.read)).toEqual([
      [['Authorization', 'Bearer new-value']],
    ]);
    await launch(
      [`${HTTP} c1`],
      daemon({ answer: () => refused(UNAVAILABLE) }).read,
    );
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const spy of spies) spy.mockRestore();
    expect(logged).not.toMatch(SECRETS);
  });

  it('asks for at most 64 values at a time, and a failed request skips only its own servers', async () => {
    const sizes = { 'aaa-001': 40, 'aaa-002': 30, 'aaa-003': 70, 'aaa-004': 2 };
    const targets = Object.entries(sizes).map(([id, length]) => {
      const headers = Array.from(
        { length },
        (_, n) => [`X-${n}`, `v${n}`] as const,
      );
      store(id, httpServer(Object.fromEntries(headers), [config('c1')]));
      return `${id} c1`;
    });
    for (const [failing, skipped, batches] of [
      [0, [], [40, 30, 64, 6, 2]],
      [2, ['aaa-002'], [40, 30, 64, 6, 2]],
      [3, ['aaa-003'], [40, 30, 64, 2]],
      [4, ['aaa-003'], [40, 30, 64, 6, 2]],
    ] as const) {
      const subject = daemon({
        answer: (call) => (call === failing ? refused(UNAVAILABLE) : undefined),
      });
      expect(await launch(targets, subject.read)).toEqual(
        asSaved(targets).map((saved, index) =>
          skipped.some((id) => targets[index]?.startsWith(id))
            ? daemonOutageError().message
            : saved,
        ),
      );
      expect(subject.calls.map((call): number => call.sources.length)).toEqual(
        batches,
      );
    }
    store('aaa-005', httpServer({}, [config('c1')]));
    const idle = daemon();
    expect(await launch(['aaa-005 c1'], idle.read)).toEqual([[]]);
    expect(idle.sessions()).toBe(0);
  });

  it.each<[string, Parameters<typeof daemon>[0], () => Error, number]>([
    [
      'keeps secrets the old way',
      {
        answer: (): Promise<never> =>
          refused('core.vault.executionSecret.custodyLegacy'),
      },
      daemonNotOfferedError,
      1,
    ],
    ['is too old', { offered: false }, daemonNotOfferedError, 0],
    [
      'refuses',
      {
        answer: (): Promise<never> =>
          refused('core.vault.executionSecret.notGranted'),
      },
      daemonOutageError,
      1,
    ],
    [
      'fails',
      {
        answer: (): Promise<unknown> =>
          Promise.reject(new Error('core.vault.executionSecret.custodyLegacy')),
      },
      daemonOutageError,
      1,
    ],
    [
      'answers short',
      {
        answer: (): Promise<{ reads: never[] }> =>
          Promise.resolve({ reads: [] }),
      },
      daemonOutageError,
      1,
    ],
    [
      'is down',
      { route: { isLatched: (): true => true } },
      daemonOutageError,
      0,
    ],
    [
      'serves another data folder',
      {
        route: { sameDataRoot: (): Promise<boolean> => Promise.resolve(false) },
      },
      daemonOutageError,
      0,
    ],
  ])(
    'skips the server rather than use the file when the daemon %s',
    async (_case, options, error, calls) => {
      store(HTTP, httpServer());
      const subject = daemon(options);
      expect(await launch([`${HTTP} c1`], subject.read)).toEqual([
        error().message,
      ]);
      expect(subject.calls).toHaveLength(calls);
    },
  );

  it('skips damaged servers and too-long values, and one that shares a secret name with another configuration, without holding up the rest', async () => {
    const long = 'x'.repeat(1_000_001);
    const twice = [config('c1', { authToken: 't' }), config('c1')];
    const envVars = { K: 'theirs' };
    store(HTTP, httpServer());
    store('aaa-100', httpServer({ 'X-Long': long }, [config('c1')]));
    store('aaa-102', httpServer(undefined, twice));
    store('Not-Hex', httpServer());
    writeFileSync(
      getMcpServerFilePath('aaa-101'),
      text(HTTP).replace(HTTP, 'fff-999'),
    );
    store(
      'aaa-201',
      httpServer({}, [
        config('x', { extraHeaders: { 'k/authToken': 'mine' } }),
        config('x/extraHeaders/k', { authToken: 'theirs' }),
        config('p/q', { authToken: 'plain' }),
      ]),
    );
    const subject = daemon();
    expect(
      await launch(
        [
          `${HTTP} c1`,
          'aaa-100 c1',
          'aaa-101 c1',
          'aaa-102 c1',
          'Not-Hex c1',
          'aaa-201 x',
          'aaa-201 x/extraHeaders/k',
          'aaa-201 p/q',
        ],
        subject.read,
      ),
    ).toEqual([
      ...asSaved([`${HTTP} c1`]),
      DEVICE_MCP_VALUE_TOO_LONG,
      ...Array.from({ length: 5 }, () => DEVICE_MCP_SETTINGS_DAMAGED),
      [['Authorization', 'Bearer plain']],
    ]);
    expect(asked(subject)).not.toContain(
      refs('aaa-201', 'config/x/extraHeaders/k/authToken')[0],
    );
    store(
      COMMAND,
      commandServer([
        config('a', { envVars: { 'b/envVars/K': 'mine' } }),
        config('a/envVars/b', { envVars }),
        config('s\uD800', { envVars }),
        config('s\uDC00', { envVars }),
        config('s', { envVars }),
      ]),
    );
    const ids = ['a', 'a/envVars/b', 's\uD800', 's\uDC00', 's'];
    expect(await launch(ids.map((id) => `${COMMAND} ${id}`))).toEqual([
      ...Array.from({ length: 4 }, () => DEVICE_MCP_SETTINGS_DAMAGED),
      envVars,
    ]);
  });

  it('replaces headers in place, never reads a replaced one, and never falls back to one when the token is not served', async () => {
    const long = 'x'.repeat(1_000_001);
    store(
      HTTP,
      httpServer(
        {
          'X-First': 'first',
          'X-Shadowed': long,
          Authorization: long,
          authorization: 'lower',
          'X-Last': 'last',
        },
        [
          config('token', {
            authToken: 'token-value',
            extraHeaders: {
              Authorization: long,
              'X-Shadowed': 'extra',
              'X-Added': 'added',
            },
          }),
          config('extra', {
            extraHeaders: { Authorization: 'Bearer own', 'X-Shadowed': '' },
          }),
          config('plain'),
        ],
      ),
    );
    store(
      'aaa-302',
      httpServer({ 'X-First': 'first', authorization: 'lower' }, [
        config('token', {
          authToken: 'token-value',
          extraHeaders: { 'X-Before': 'b', Authorization: 'e', 'X-After': 'a' },
        }),
      ]),
    );
    const subject = daemon();
    expect(
      await launch(
        [`${HTTP} token`, `${HTTP} extra`, 'aaa-302 token'],
        subject.read,
      ),
    ).toEqual([
      [
        ['X-First', 'first'],
        ['X-Shadowed', 'extra'],
        ['Authorization', 'Bearer token-value'],
        ['authorization', 'lower'],
        ['X-Last', 'last'],
        ['X-Added', 'added'],
      ],
      [
        ['X-First', 'first'],
        ['X-Shadowed', ''],
        ['Authorization', 'Bearer own'],
        ['authorization', 'lower'],
        ['X-Last', 'last'],
      ],
      [
        ['X-First', 'first'],
        ['authorization', 'lower'],
        ['X-Before', 'b'],
        ['Authorization', 'Bearer token-value'],
        ['X-After', 'a'],
      ],
    ]);
    for (const ref of refs(
      HTTP,
      AUTHORIZATION,
      'definition/headers/X-Shadowed',
      'config/token/extraHeaders/Authorization',
    ))
      expect(asked(subject)).not.toContain(ref);
    expect(await launch([`${HTTP} plain`])).toEqual([
      DEVICE_MCP_VALUE_TOO_LONG,
    ]);

    store(
      HTTP,
      httpServer({ Authorization: 'of-the-server', authorization: 'lower' }, [
        config('lost', { authToken: 'token-value' }),
        config('blank', { authToken: 'token-value' }),
        config('plain'),
      ]),
    );
    expect(
      await launch(
        [`${HTTP} lost`, `${HTTP} blank`, `${HTTP} plain`],
        async (requests, purpose) => {
          const secrets = await daemon().read(requests, purpose);
          const values = new Map(secrets.values.get(HTTP));
          values.delete('config/lost/authToken');
          values.set('config/blank/authToken', '');
          return { ...secrets, values: new Map([[HTTP, values]]) };
        },
      ),
    ).toEqual([
      [['authorization', 'lower']],
      [['authorization', 'lower']],
      [
        ['Authorization', 'of-the-server'],
        ['authorization', 'lower'],
      ],
    ]);
  });

  it("starts nothing for a server saved during the read, so no secret meets another save's address", async () => {
    const OTHER = 'abc-124';
    const url = 'https://moved.example.test/';
    const mine = config('c1', { envVars: { 'b/envVars/K': 'mine' } });
    const theirs = config('c1/envVars/b', { envVars: { K: 'theirs' } });
    store(OTHER, httpServer());
    for (const [before, after] of [
      [httpServer(), httpServer(undefined, undefined, { url })],
      [commandServer([mine]), commandServer([mine, theirs])],
    ] as const) {
      store(HTTP, before);
      const racing = daemon({
        answer: () => {
          store(HTTP, after);
          return undefined;
        },
      });
      const targets = [
        `${HTTP} c1`,
        ...(before.definition.type === 'http' ? [`${OTHER} c1`] : []),
      ] as const;
      expect(await launch(targets, racing.read)).toEqual([
        'changed',
        ...asSaved(targets.slice(1)),
      ]);
    }
    store(HTTP, httpServer());
    const target = { serverId: HTTP, file: inFile(HTTP), configId: 'c1' };
    await expect(
      deviceMcpExecutionFile(target, 'mcp.upstream.forward', {
        read: daemon({
          answer: () => {
            store(HTTP, httpServer(undefined, undefined, { url }));
            return undefined;
          },
        }).read,
      }),
    ).resolves.toBe('changed');
    store(HTTP, httpServer());
    const { definition, configs } = httpServer();
    const unrelated = daemon({
      answer: () => {
        store(HTTP, { definition, configs: [...configs, config('c2')] });
        return undefined;
      },
    });
    expect(await launch([`${HTTP} c1`], unrelated.read)).toEqual(
      asSaved([`${HTTP} c1`]),
    );
  });
});

registerWindowsClaudeLoginSuite();
