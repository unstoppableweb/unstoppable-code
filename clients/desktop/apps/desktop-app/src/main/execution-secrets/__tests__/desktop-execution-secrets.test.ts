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
  mcpServerStoredSecretSlots as daemonMcpServerSlots,
  normalizePersistedMcpServerFile,
  projectMcpServerDataView,
  projectMcpServerFileView,
  resolveMcpServerSecretInputs,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { standaloneMcpTransportDigest } from '@canopy/core-runtime/node/catalog/mcp-transport-digest';
import {
  environmentSecretSlot,
  ExecutionSecretGrants,
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
  type ExecutionSecretRead,
  type ExecutionSecretReader,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  buildMcpServerSecretsDocument,
  createDaemonExecutionSecretReader,
  createVaultExecutionReadModule,
  createUserEnvironmentVault,
  decodeMcpServerSecretsDocument,
  encodeMcpServerSecretsDocument,
  encodeUserEnvironmentDocument,
  MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  mcpServerSecretsDocumentValues,
  mcpServerSecretsEntry,
  McpServerSecretsOverflowError,
  VAULT_EXECUTION_READ_TABLE,
  type McpServerSecretsDocument,
  type McpServerSecretsStore,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type {
  GitHubCredentialResolution,
  GitHubCredentialUse,
} from '@canopy/core-runtime/node/git/github-credential-lease';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { CanopyOperationError } from '@canopy/core-runtime';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import {
  normalizeMcpServerFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  VaultExecutionSecretReadParamsSchema,
  type CatalogMcpServerSaveParams,
  type ExecutionSecretBinding,
  type VaultExecutionSecretReadParams,
} from '@canopy/protocol/canopy-core';
import {
  MCP_SERVER_VAULT_GENERATION_KEY,
  MCP_SERVER_VAULT_SLOTS_KEY,
  readMcpServerVaultSlots,
  type McpServerData,
} from '@canopy/protocol/mcp-servers';
import {
  createDefaultEnvironmentConfig,
  normalizeEnvironmentConfig,
  resolveEnvironmentForRuntime,
  resolveEnvironmentSecretSlots,
} from '@canopy/desktop-shared/lib/user-environment';
import type { EnvironmentConfigData } from '@canopy/execution-engine/types/user-environment';

jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));

import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import * as safeStorageModule from '../../lib/safe-storage';
import { SafeStorageWriteError } from '../../lib/safe-storage';
import { getEnvironmentValueWritePolicy } from '../../lib/secure-storage-policy';
import { storedSecretRef } from '../../lib/stored-secrets';
import { getMcpServerFilePath } from '../../lib/paths';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mcpServerStoredSecretSlots,
  projectMcpServerFile,
  requireMcpServerFileValues,
} from '../../mcp/server-secret-view';
import { McpConfigRepository } from '../../mcp/config-repository';
import type { LinearIssueSearchClient } from '../../canopy-runtime/daemon-linear-issue-search-route';
import {
  readDeviceMcpServerSecretsOnDaemon,
  type DeviceMcpServerSecretsRoute,
} from '../../canopy-runtime/daemon-mcp-server-secrets-route';
import {
  DEVICE_MCP_SETTINGS_DAMAGED,
  DEVICE_MCP_VALUE_TOO_LONG,
  deviceMcpAccountMoveServer,
  deviceMcpExecutionFile,
  fillDeviceMcpExecutionValues,
  type DeviceMcpExecutionFill,
  type DeviceMcpExecutionTarget,
  type DeviceMcpServerSecretsReader,
} from '../../mcp/device-mcp-execution-values';
import { serverConfigRevision } from '../../mcp/cloud-reach-back/http-forwarder';
import { standaloneMcpConfigRevision } from '@canopy/execution-engine/node/plugins/standalone-mcp-values';
import {
  daemonNotOfferedError,
  daemonOutageError,
} from '../../lib/daemon-mcp-curated-route';
import { createJiraConnectionsStore } from '@canopy/core-runtime/node/jira';
import { encodeJiraConnections } from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import { desktopExecutionSecretReader } from '../reader';
import type * as ReaderModule from '../reader';
import {
  buildScriptSecretBindings,
  type buildPipelineSecretBindings,
} from '../bindings';
import type * as BindingsModule from '../bindings';
import type * as ConnectionsIpcModule from '../../ipc/issue-tracker-connections';
import type * as ConnectionsRouteModule from '../../canopy-runtime/daemon-issue-tracker-connections-route';
import type * as DaemonMcpServerRouteModule from '../../lib/daemon-mcp-server-route';
import type { McpServerIndexRead } from '../../lib/daemon-mcp-server-route';
import type * as PluginResolverModule from '../../plugins/plugin-resolver';
import { registerWindowsClaudeLoginSuite } from '../../auth/__tests__/windows-claude-login-suite';

let config: EnvironmentConfigData;
beforeEach(() => {
  jest.clearAllMocks();
  const now = '2026-11-05T00:00:00.000Z';
  config = createDefaultEnvironmentConfig(now);
  const parent = {
    id: 'parent',
    name: 'Parent',
    parentId: null,
    isDefault: false,
    uiMode: 'key-value' as const,
    createdAt: now,
    updatedAt: now,
    variables: [
      { key: 'SECRET', value: 'parent', secret: true },
      { key: 'HIDDEN', value: 'secret', secret: true },
      { key: 'GH_TOKEN', value: 'env-pat', secret: true },
      { key: '__proto__', value: 'ignored-by-existing-resolver', secret: true },
    ],
  };
  const leaf = {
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
  };
  config.environments.push(parent, leaf);
  config.globalRuntimes.canopy = 'parent';
  config.workspaceAssignments.push({
    workspaceId: 'workspace',
    runtimes: { canopy: 'leaf', agent: null, pipeline: null },
    updatedAt: now,
  });
  jest
    .mocked(readEnvironmentConfig)
    .mockImplementation(() =>
      Promise.resolve({ data: config, encryptionAvailable: true }),
    );
  jest.mocked(readGitHubPatForExecution).mockReturnValue(null);
});

it('binds exactly the secret entries the canopy runtime applies', () => {
  for (const request of [
    { runtime: 'canopy' as const },
    { runtime: 'canopy' as const, workspaceId: 'workspace' },
  ]) {
    const slots = resolveEnvironmentSecretSlots(config, request);
    expect(slots.map((slot) => slot.key).sort()).toEqual(
      Object.keys(
        resolveEnvironmentForRuntime(config, request).secretApplied,
      ).sort(),
    );
    expect(slots.find((slot) => slot.key === 'SECRET')?.environmentId).toBe(
      request.workspaceId ? 'leaf' : 'parent',
    );
    expect(slots.some((slot) => slot.key === 'PATH')).toBe(false);
  }
});
it('reads empty secrets as empty strings', async () => {
  const bindings = await buildScriptSecretBindings({
    context: { kind: 'project' },
    workspaceId: 'workspace',
    worktreeId: 'worktree',
  });
  const grants = new ExecutionSecretGrants({
    reader: desktopExecutionSecretReader,
  });
  const audience = { operation: 'worker.script.execute' as const, key: 'run' };
  grants.stage(audience, bindings);
  expect(
    (await grants.redeem({ audience, bindings }, new AbortController().signal))
      .env.EMPTY,
  ).toBe('');
});
it('a renamed key or deleted environment reads as missing', async () => {
  const binding: ExecutionSecretBinding = {
    name: 'SECRET',
    source: {
      kind: 'stored-secret',
      family: 'environment',
      record: 'config',
      ref: storedSecretRef(
        'environment',
        'config',
        environmentSecretSlot('leaf', 'SECRET'),
      ),
    },
  };
  const leaf = config.environments.find(
    (environment) => environment.id === 'leaf',
  );
  if (!leaf) throw new Error('Missing fixture');
  leaf.variables = leaf.variables.map((entry) => ({
    ...entry,
    key: entry.key === 'SECRET' ? 'RENAMED' : entry.key,
  }));
  expect(
    await desktopExecutionSecretReader.read(
      [binding],
      new AbortController().signal,
    ),
  ).toEqual([{ status: 'missing' }]);
  config.environments = config.environments.filter(
    (environment) => environment.id !== 'leaf',
  );
  expect(
    await desktopExecutionSecretReader.read(
      [binding],
      new AbortController().signal,
    ),
  ).toEqual([{ status: 'missing' }]);
});
it('the PAT binding wins over an environment GH_TOKEN for scripts', async () => {
  jest.mocked(readGitHubPatForExecution).mockReturnValue('pat');
  const bindings = await buildScriptSecretBindings({
    context: { kind: 'project' },
    workspaceId: 'workspace',
    worktreeId: 'worktree',
  });
  expect(bindings.filter((binding) => binding.name === 'GH_TOKEN')).toEqual([
    {
      name: 'GH_TOKEN',
      source: { kind: 'integration-token', provider: 'github-pat' },
    },
  ]);
});
it('reads no GitHub token for an issue tracker integration the desktop does not serve (CAN-11054)', async () => {
  jest.mocked(readGitHubPatForExecution).mockReturnValue('pat');
  const signal = new AbortController().signal;
  expect(
    await desktopExecutionSecretReader.read(
      [
        {
          name: 'ACME_API_KEY',
          source: { kind: 'integration-token', provider: 'acme-tracker' },
        },
        {
          name: 'GH_TOKEN',
          source: { kind: 'integration-token', provider: 'github-pat' },
        },
        {
          name: 'GITHUB_KEY',
          source: { kind: 'integration-token', provider: 'github' },
        },
      ],
      signal,
    ),
  ).toEqual([
    { status: 'notGranted' },
    { status: 'ok', value: 'pat' },
    { status: 'notGranted' },
  ]);
});
it('refuses a run an issue tracker integration the desktop does not serve as not granted, as the daemon read does (CAN-11093)', async () => {
  jest.mocked(readGitHubPatForExecution).mockReturnValue('pat');
  const bindings: ExecutionSecretBinding[] = [
    {
      name: 'GH_TOKEN',
      source: { kind: 'integration-token', provider: 'github-pat' },
    },
    {
      name: 'ACME_TRACKER_API_KEY',
      source: { kind: 'integration-token', provider: 'acme-tracker' },
    },
  ];
  const audience = {
    operation: 'worker.pipeline.execution.start' as const,
    key: 'run-11093',
  };
  for (const reader of [
    desktopExecutionSecretReader,
    createDaemonExecutionSecretReader({}),
  ]) {
    const grants = new ExecutionSecretGrants({ reader });
    grants.stage(audience, bindings);
    await expect(
      grants.redeem({ audience, bindings }, new AbortController().signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
  }
});

it('refuses the default plaintext environment-value exception when no Electron safeStorage context exists', () => {
  const spy = jest
    .spyOn(safeStorageModule, 'getReadableSafeStorage')
    .mockReturnValue(null);
  try {
    const envPolicy = getEnvironmentValueWritePolicy();
    expect(envPolicy.encryptionAvailable).toBe(false);
    let caught: unknown;
    try {
      envPolicy.encode('SHOULD_NOT_FALLBACK_TO_PLAINTEXT');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SafeStorageWriteError);
    if (caught instanceof SafeStorageWriteError) {
      expect(caught.state).toBe('unavailable');
      expect(caught.backend).toBeNull();
    }
  } finally {
    spy.mockRestore();
  }
});

it('keeps the historical plaintext exception only while a provider exists and says encryption is unavailable', () => {
  const spy = jest
    .spyOn(safeStorageModule, 'getReadableSafeStorage')
    .mockReturnValue({
      isEncryptionAvailable: (): boolean => false,
      decryptString: (): string => '',
    });
  try {
    const envPolicy = getEnvironmentValueWritePolicy();
    expect(envPolicy.encryptionAvailable).toBe(false);
    expect(envPolicy.encode('PLAIN_EXCEPTION=value')).toEqual({
      kind: 'plain-text',
      value: 'PLAIN_EXCEPTION=value',
    });
  } finally {
    spy.mockRestore();
  }
});

describe('mcp.server execution reads in main and the daemon (CAN-10294)', () => {
  const ID = 'abc-123';
  const now = '2026-12-16T00:00:00.000Z';
  const config = (
    id: string,
    secrets: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    name: id,
    description: '',
    enabled: true,
    envVars: {},
    extraArgs: [],
    extraHeaders: {},
    createdAt: now,
    updatedAt: now,
    ...secrets,
  });
  const fixture = (id = ID): unknown => ({
    version: 1,
    server: {
      definition: {
        id,
        name: 'Fixture',
        description: '',
        type: 'http',
        url: 'https://mcp.example.test/',
        headers: { Authorization: 'Bearer header', 'X-Empty': '' },
        oauth: { clientId: 'client', clientSecret: 'client-secret' },
        createdAt: now,
        updatedAt: now,
      },
      configs: [
        config('c1', {
          envVars: { API_KEY: 'env-value' },
          extraHeaders: { 'X-Extra': 'extra-value' },
          authToken: 'token-value',
        }),
        config('c2', { envVars: { API_KEY: 'other-env' } }),
      ],
    },
  });
  const binding = (
    record: string,
    slot: string,
    name = 'SECRET',
  ): ExecutionSecretBinding => ({
    name,
    source: {
      kind: 'stored-secret',
      family: 'mcp.server',
      record,
      ref: storedSecretRef('mcp.server', record, slot),
    },
  });
  const refsOf = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(refsOf);
    if (typeof value !== 'object' || value === null) return [];
    if ('kind' in value && value.kind === 'stored-secret' && 'ref' in value)
      return typeof value.ref === 'string' ? [value.ref] : [];
    return Object.values(value).flatMap(refsOf);
  };
  let root: string;
  let previousDataDir: string | undefined;
  let repository: McpServerDiskRepository;
  const write = (text: string): void => {
    const path = getMcpServerFilePath(ID);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const mainView = (
    bindings: readonly ExecutionSecretBinding[],
  ): { reads: ExecutionSecretRead[] } | 'unavailable' => {
    const values = new Map<string, string>();
    for (const { source } of bindings) {
      if (source.kind !== 'stored-secret') continue;
      let raw: string;
      try {
        raw = readFileSync(getMcpServerFilePath(source.record), 'utf8');
      } catch {
        continue;
      }
      let file: ReturnType<typeof normalizeMcpServerFile>;
      try {
        file = normalizeMcpServerFile(JSON.parse(raw), source.record);
      } catch {
        return 'unavailable';
      }
      const configIds = file.server.configs.map(({ id }) => id);
      if (
        file.server.definition.id !== source.record ||
        new Set(configIds).size !== configIds.length
      )
        return 'unavailable';
      for (const { slot, value } of mcpServerStoredSecretSlots(file.server))
        if (slot !== 'definition/oauth/clientSecret')
          values.set(storedSecretRef('mcp.server', source.record, slot), value);
    }
    return {
      reads: bindings.map(({ source }): ExecutionSecretRead => {
        const value =
          source.kind === 'stored-secret' ? values.get(source.ref) : undefined;
        return value === undefined
          ? { status: 'missing' }
          : { status: 'ok', value };
      }),
    };
  };
  const daemonFilesReader = (): ExecutionSecretReader =>
    createDaemonExecutionSecretReader({ mcpServers: repository });
  const readBoth = async (
    bindings: readonly ExecutionSecretBinding[],
  ): Promise<unknown[]> => [
    mainView(bindings),
    await daemonFilesReader()
      .read(bindings, new AbortController().signal)
      .then(
        (reads) => ({ reads }),
        () => 'unavailable',
      ),
  ];
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'can-10294-mcp-reads-'));
    process.env.CANOPY_DATA_DIR = root;
    resetResolvedCanopyDataDirForTests();
    repository = new McpServerDiskRepository(root);
  });
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    rmSync(root, { recursive: true, force: true });
  });

  it('maps one server file to identical references and values, never the OAuth client secret', async () => {
    expect(repository.serverPath(ID)).toBe(getMcpServerFilePath(ID));
    expect(storedSecretRef('mcp.server', ID, 'config/c1/authToken')).toBe(
      'ssr1_j8sHNqB752euB-B-pcV1CG9rzoewbdQ-_MKWUetEP54',
    );
    write(JSON.stringify(fixture()));
    const mainFile = normalizeMcpServerFile(fixture(), ID);
    const daemonFile = normalizePersistedMcpServerFile(fixture(), ID);
    const projected = refsOf(projectMcpServerFile(mainFile));
    expect(projected).toHaveLength(6);
    expect(refsOf(projectMcpServerFileView(daemonFile)).sort()).toEqual(
      [...projected].sort(),
    );
    const slots = mcpServerStoredSecretSlots(mainFile.server).map(
      ({ slot, value }) => ({ slot, value }),
    );
    expect(
      daemonMcpServerSlots(daemonFile.server).map(({ slot, value }) => ({
        slot,
        value,
      })),
    ).toEqual(slots);
    expect(slots).toHaveLength(7);

    const bindings = [
      ...slots.map(({ slot }) => binding(ID, slot)),
      binding(ID, 'config/c3/authToken'),
      binding('def-456', 'config/c1/authToken'),
      {
        ...binding(ID, 'config/c1/authToken'),
        source: {
          kind: 'stored-secret' as const,
          family: 'mcp.server' as const,
          record: ID,
          ref: storedSecretRef('mcp.server', 'def-456', 'config/c1/authToken'),
        },
      },
    ];
    const [main, daemon] = await readBoth(bindings);
    expect(daemon).toEqual(main);
    expect(main).toEqual({
      reads: [
        { status: 'ok', value: 'Bearer header' },
        { status: 'ok', value: '' },
        { status: 'missing' },
        { status: 'ok', value: 'env-value' },
        { status: 'ok', value: 'extra-value' },
        { status: 'ok', value: 'token-value' },
        { status: 'ok', value: 'other-env' },
        { status: 'missing' },
        { status: 'missing' },
        { status: 'missing' },
      ],
    });
    expect(slots[2]).toEqual({
      slot: 'definition/oauth/clientSecret',
      value: 'client-secret',
    });

    const token = [binding(ID, 'config/c1/authToken')];
    const signal = new AbortController().signal;
    const daemonReader = createDaemonExecutionSecretReader({
      mcpServers: repository,
    });
    expect(await daemonReader.read(token, signal)).toEqual([
      { status: 'ok', value: 'token-value' },
    ]);
    write(JSON.stringify(fixture()).replace('token-value', 'rotated-value'));
    expect(await daemonReader.read(token, signal)).toEqual([
      { status: 'ok', value: 'rotated-value' },
    ]);
    expect(
      await createDaemonExecutionSecretReader({}).read(token, signal),
    ).toEqual([{ status: 'unsupported' }]);
    expect(await desktopExecutionSecretReader.read(bindings, signal)).toEqual(
      bindings.map(() => ({ status: 'unsupported' })),
    );
  });

  it('reads an absent server as missing and a damaged or misnamed one as unavailable', async () => {
    const one = [binding(ID, 'config/c1/authToken')];
    const missing = { reads: [{ status: 'missing' }] };
    expect(await readBoth(one)).toEqual([missing, missing]);
    for (const text of [
      '{"version":1,',
      JSON.stringify({ version: 2 }),
      JSON.stringify(fixture('fff-000')),
    ]) {
      write(text);
      expect(await readBoth(one)).toEqual(['unavailable', 'unavailable']);
    }
    const unsafe = [binding('Not-Hex', 'config/c1/authToken')];
    expect(await readBoth(unsafe)).toEqual([missing, missing]);
    const audience = {
      operation: 'worker.script.execute' as const,
      key: 'run',
    };
    for (const [reader, code] of [
      [desktopExecutionSecretReader, 'worker.executionSecret.unsupported'],
      [daemonFilesReader(), 'worker.executionSecret.unavailable'],
    ] as const) {
      const grants = new ExecutionSecretGrants({ reader });
      grants.stage(audience, unsafe);
      await expect(
        grants.redeem(
          { audience, bindings: unsafe },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ payload: { code } });
    }
  });
});

describe('the reserved mcp-server vault document (CAN-10581 M-1a)', () => {
  const now = '2026-12-18T00:00:00.000Z';
  const HTTP = 'abc-123';
  const COMMAND = 'def-456';
  const config = (
    id: string,
    secrets: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    name: id,
    description: '',
    enabled: true,
    envVars: {},
    extraArgs: [],
    extraHeaders: {},
    createdAt: now,
    updatedAt: now,
    ...secrets,
  });
  const definition = (
    id: string,
    fields: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    name: id,
    description: '',
    createdAt: now,
    updatedAt: now,
    ...fields,
  });
  const httpFile = (url = 'https://mcp.example.test/'): unknown => ({
    version: 1,
    server: {
      definition: definition(HTTP, {
        type: 'http',
        url,
        headers: { Authorization: 'Bearer header', 'X-Empty': '' },
        oauth: { clientId: 'client', clientSecret: 'client-secret' },
      }),
      configs: [
        config('c1', {
          extraHeaders: { 'X-Extra': 'extra-value', 'X-Blank': '' },
          authToken: 'token-value',
        }),
        config('c2', { authToken: '' }),
      ],
    },
  });
  const commandFile = (): unknown => ({
    version: 1,
    server: {
      definition: definition(COMMAND, {
        type: 'command',
        command: 'node',
        args: ['server.js'],
      }),
      configs: [
        config('c1', {
          envVars: { API_KEY: 'env-value', UNSET: '' },
          extraArgs: ['--verbose'],
        }),
      ],
    },
  });
  let root: string;
  let previousDataDir: string | undefined;
  let repository: McpServerDiskRepository;
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'can-10581-mcp-document-'));
    process.env.CANOPY_DATA_DIR = root;
    resetResolvedCanopyDataDirForTests();
    repository = new McpServerDiskRepository(root);
    for (const [id, file] of [
      [HTTP, httpFile()],
      [COMMAND, commandFile()],
    ] as const) {
      const path = repository.serverPath(id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(file));
    }
  });
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    rmSync(root, { recursive: true, force: true });
  });

  it('holds the in-process reader values by reference, the OAuth client secret too, never an empty value', async () => {
    const http = normalizePersistedMcpServerFile(httpFile(), HTTP).server;
    const servers = [
      http,
      normalizePersistedMcpServerFile(commandFile(), COMMAND).server,
    ];
    const built = buildMcpServerSecretsDocument(servers);
    const encoded = encodeMcpServerSecretsDocument(
      built,
      MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes,
    );
    if (encoded === undefined) throw new Error('over the bound');
    const document = decodeMcpServerSecretsDocument(encoded);
    expect(document).toEqual(built);
    const odd: McpServerSecretsDocument = {
      version: 1,
      servers: {
        ...built.servers,
        '123': { 'definition/headers/é': { value: 'ü\uD800😀' } },
        abc: {},
      },
    };
    const exact = Buffer.from(JSON.stringify(odd), 'utf8');
    for (const value of [built, odd]) {
      const whole = Buffer.from(JSON.stringify(value), 'utf8');
      expect(encodeMcpServerSecretsDocument(value, whole.byteLength)).toEqual(
        whole,
      );
      expect(
        encodeMcpServerSecretsDocument(value, whole.byteLength - 1),
      ).toBeUndefined();
    }
    expect(decodeMcpServerSecretsDocument(exact)).toEqual(odd);
    for (const server of servers) {
      const { id } = server.definition;
      const entry = mcpServerSecretsEntry(id, server, Infinity);
      if (entry === undefined) throw new Error('unbounded entry refused');
      expect(entry.slots).toEqual(built.servers[id]);
      const single = Buffer.from(
        JSON.stringify({ version: 1, servers: { [id]: entry.slots } }),
        'utf8',
      );
      expect(entry.bytes).toBe(
        single.byteLength - MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES,
      );
      expect(mcpServerSecretsEntry(id, server, entry.bytes)).toEqual(entry);
      expect(
        mcpServerSecretsEntry(id, server, entry.bytes - 1),
      ).toBeUndefined();
    }

    const slots = servers.flatMap((server) =>
      daemonMcpServerSlots(server).map((entry) => ({
        record: server.definition.id,
        ...entry,
      })),
    );
    expect(slots).toHaveLength(9);
    const reads = await createDaemonExecutionSecretReader({
      mcpServers: repository,
    }).read(
      slots.map(({ record, slot }) => ({
        name: 'SECRET',
        source: {
          kind: 'stored-secret',
          family: 'mcp.server',
          record,
          ref: storedSecretRef('mcp.server', record, slot),
        },
      })),
      new AbortController().signal,
    );
    const reader = new Map<string, string>();
    slots.forEach(({ record, slot }, index) => {
      const read = reads[index];
      if (read?.status === 'ok')
        reader.set(storedSecretRef('mcp.server', record, slot), read.value);
    });
    const held = new Map(
      servers.flatMap((server) => [
        ...mcpServerSecretsDocumentValues(document, server.definition.id),
      ]),
    );
    const clientSecret = storedSecretRef(
      'mcp.server',
      HTTP,
      'definition/oauth/clientSecret',
    );
    expect(
      document.servers[HTTP]?.['definition/oauth/clientSecret']?.value,
    ).toBe('client-secret');
    expect(held.has(clientSecret)).toBe(false);
    expect(reader.has(clientSecret)).toBe(false);
    for (const record of ['0123', 'constructor', '__proto__'])
      expect(mcpServerSecretsDocumentValues(document, record).size).toBe(0);
    expect([...reader].filter(([, value]) => value.length === 0)).toHaveLength(
      4,
    );
    expect(held).toEqual(
      new Map([...reader].filter(([, value]) => value.length > 0)),
    );
    expect(held.size).toBe(4);
    expect(
      Object.values(document.servers).flatMap((slots) => Object.keys(slots)),
    ).toHaveLength(5);
    expect(document.servers[HTTP]).not.toHaveProperty(
      'definition/headers/X-Empty',
    );
    expect(document.servers[HTTP]).not.toHaveProperty('config/c2/authToken');
    expect(document.servers[COMMAND]).not.toHaveProperty(
      'config/c1/envVars/UNSET',
    );

    for (const server of servers)
      expect(
        resolveMcpServerSecretInputs(
          server.definition.id,
          projectMcpServerDataView(server),
          server,
        ),
      ).toEqual(server);
    for (const { record, slot, value, destination } of slots)
      if (value.length > 0)
        expect(document.servers[record]?.[slot]?.destination).toBe(destination);
    const moved = normalizePersistedMcpServerFile(
      httpFile('https://elsewhere.example.test/'),
      HTTP,
    ).server;
    const movedDocument = buildMcpServerSecretsDocument([moved]);
    expect(Object.keys(movedDocument.servers[HTTP] ?? {})).toEqual(
      Object.keys(document.servers[HTTP] ?? {}),
    );
    for (const [slot, entry] of Object.entries(document.servers[HTTP] ?? {}))
      expect(movedDocument.servers[HTTP]?.[slot]?.destination).not.toBe(
        entry.destination,
      );
    const view = projectMcpServerDataView(http);
    let refusal: unknown;
    try {
      resolveMcpServerSecretInputs(
        HTTP,
        {
          ...view,
          definition: { ...view.definition, url: moved.definition.url },
        },
        http,
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: 'stored_secret_destination_changed',
    });
    expect(MCP_SERVER_SECRETS_FAMILY_ROW.state).toBe('active');
    expect(
      VAULT_EXECUTION_READ_TABLE.find(
        (row) => row.source === 'stored-secret:mcp.server',
      )?.family,
    ).toBe('mcp-server');
  });

  it('refuses a malformed document with one fixed error that echoes nothing', () => {
    const entry = { value: 'leaked-value', destination: 'leaked-destination' };
    const malformedUtf8 = Buffer.concat([
      Buffer.from('{"version":1,"servers":{"abc":{"s":{"value":"leaked-'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}}}}'),
    ]);
    for (const material of [
      malformedUtf8,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ version: 1, servers: {} })),
      ]),
      ...[
        '{"version":1,"servers":{"abc":{"s":{"value":"leaked-value"',
        'leaked-value',
        JSON.stringify(null),
        JSON.stringify([]),
        JSON.stringify({ version: 3, servers: {} }),
        JSON.stringify({ version: 1 }),
        JSON.stringify({ version: 1, servers: [] }),
        JSON.stringify({ version: 1, servers: { 'Not-Hex': { s: entry } } }),
        JSON.stringify({
          version: 1,
          servers: { ['a'.repeat(257)]: { s: entry } },
        }),
        JSON.stringify({ version: 1, servers: { abc: [] } }),
        JSON.stringify({ version: 1, servers: { abc: { s: 'leaked-value' } } }),
        JSON.stringify({ version: 1, servers: { abc: { '': entry } } }),
        JSON.stringify({ version: 1, servers: { abc: { s: { value: '' } } } }),
        JSON.stringify({ version: 1, servers: { abc: { s: { value: 7 } } } }),
        JSON.stringify({
          version: 1,
          servers: { abc: { s: { value: 'leaked-value', destination: 7 } } },
        }),
      ].map((text) => Buffer.from(text)),
    ]) {
      let caught: unknown;
      try {
        decodeMcpServerSecretsDocument(material);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      if (!(caught instanceof Error)) continue;
      expect(caught.message).toBe('Invalid MCP server secrets document.');
      expect(caught.cause).toBeUndefined();
      expect(String(caught.stack)).not.toContain('leaked');
    }
    expect(
      decodeMcpServerSecretsDocument(
        Buffer.from(JSON.stringify({ version: 1, servers: {} })),
      ),
    ).toEqual({ version: 1, servers: {} });
    expect(
      decodeMcpServerSecretsDocument(
        Buffer.from(
          JSON.stringify({
            version: 1,
            servers: { abc: { s: { value: 'v' } } },
          }),
        ),
      ),
    ).toEqual({ version: 1, servers: { abc: { s: { value: 'v' } } } });
    const stripped: McpServerSecretsDocument = {
      version: 2,
      servers: { abc: { s: { value: 'v', destination: 'd' } } },
    };
    const strippedBytes = encodeMcpServerSecretsDocument(stripped, Infinity);
    expect(strippedBytes?.toString('utf8')).toBe(JSON.stringify(stripped));
    if (strippedBytes === undefined) throw new Error('not encoded');
    expect(decodeMcpServerSecretsDocument(strippedBytes)).toEqual(stripped);
    const longest = 'a'.repeat(256);
    expect(
      decodeMcpServerSecretsDocument(
        Buffer.from(
          JSON.stringify({
            version: 1,
            servers: { [longest]: { s: { value: 'v' } } },
          }),
        ),
      ),
    ).toEqual({ version: 1, servers: { [longest]: { s: { value: 'v' } } } });
    const server = normalizePersistedMcpServerFile(httpFile(), HTTP).server;
    for (const id of ['Not-Hex', 'a'.repeat(257)]) {
      let caught: unknown;
      try {
        buildMcpServerSecretsDocument([
          { ...server, definition: { ...server.definition, id } },
        ]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      if (!(caught instanceof Error)) continue;
      expect(caught.message).toBe('Invalid MCP server secrets document.');
      expect(caught.cause).toBeUndefined();
      expect(String(caught.stack)).not.toContain(id);
    }
    expect(() => buildMcpServerSecretsDocument([server, server])).toThrow(
      'Invalid MCP server secrets document.',
    );
    expect(
      Object.keys(
        buildMcpServerSecretsDocument([
          { ...server, definition: { ...server.definition, id: longest } },
        ]).servers,
      ),
    ).toEqual([longest]);
  });

  it('holds what the in-process reader serves when two slots derive one name', async () => {
    const SLOT = 'config/a/envVars/b/envVars/c';
    const ref = storedSecretRef('mcp.server', COMMAND, SLOT);
    for (const [first, second, held] of [
      ['first-value', '', undefined],
      ['', 'second-value', 'second-value'],
      ['first-value', 'second-value', 'second-value'],
    ] as const) {
      const file = {
        version: 1,
        server: {
          definition: definition(COMMAND, {
            type: 'command',
            command: 'node',
            args: [],
          }),
          configs: [
            config('a', { envVars: { 'b/envVars/c': first } }),
            config('a/envVars/b', {
              envVars: { c: second },
              extraArgs: ['--second'],
            }),
          ],
        },
      };
      writeFileSync(repository.serverPath(COMMAND), JSON.stringify(file));
      const colliding = normalizePersistedMcpServerFile(file, COMMAND).server;
      const slots = daemonMcpServerSlots(colliding);
      expect(slots.map(({ slot }) => slot)).toEqual([SLOT, SLOT]);
      expect(slots[0]?.destination).not.toBe(slots[1]?.destination);
      const [read] = await createDaemonExecutionSecretReader({
        mcpServers: repository,
      }).read(
        [
          {
            name: 'SECRET',
            source: {
              kind: 'stored-secret',
              family: 'mcp.server',
              record: COMMAND,
              ref,
            },
          },
        ],
        new AbortController().signal,
      );
      expect(read).toEqual({ status: 'ok', value: second });
      const document = buildMcpServerSecretsDocument([colliding]);
      expect(mcpServerSecretsDocumentValues(document, COMMAND)).toEqual(
        new Map(held === undefined ? [] : [[ref, held]]),
      );
      expect(document.servers[COMMAND]).toEqual(
        held === undefined
          ? {}
          : { [SLOT]: { value: held, destination: slots[1]?.destination } },
      );
      const both = buildMcpServerSecretsDocument([
        normalizePersistedMcpServerFile(httpFile(), HTTP).server,
        colliding,
      ]);
      expect(Object.keys(both.servers)).toEqual([HTTP, COMMAND]);
      expect(both.servers[HTTP]?.['config/c1/authToken']?.value).toBe(
        'token-value',
      );
    }
  });
});

describe('the owned mcp-server vault document beside the server files (CAN-10581 M-1b)', () => {
  const now = '2026-12-21T00:00:00.000Z';
  const HTTP = 'abc-123';
  const COMMAND = 'def-456';
  const ORPHAN = 'fed-789';
  const DAMAGED = 'bad-000';
  const httpServer = (
    url = 'https://mcp.example.test/',
    authorization:
      | string
      | { kind: 'stored-secret'; ref: string } = 'Bearer header',
  ): CatalogMcpServerSaveParams => ({
    definition: {
      id: HTTP,
      name: 'HTTP',
      description: '',
      type: 'http',
      url,
      headers: { Authorization: authorization, 'X-Empty': '' },
      oauth: { clientId: 'client', clientSecret: '' },
      createdAt: now,
      updatedAt: now,
    },
    configs: [
      {
        id: 'c1',
        name: 'c1',
        description: '',
        enabled: true,
        envVars: {},
        extraArgs: [],
        extraHeaders: { 'X-Extra': 'extra-value', 'X-Blank': '' },
        authToken: 'token-value',
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  const commandServer = (): CatalogMcpServerSaveParams => ({
    definition: {
      id: COMMAND,
      name: 'Command',
      description: '',
      type: 'command',
      command: 'node',
      args: ['server.js'],
      createdAt: now,
      updatedAt: now,
    },
    configs: [
      {
        id: 'c1',
        name: 'c1',
        description: '',
        enabled: true,
        envVars: { API_KEY: 'env-value', UNSET: '' },
        extraArgs: [],
        extraHeaders: {},
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  const AUTHORIZATION = 'definition/headers/Authorization';
  function memoryVault(maxBytes = MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes): {
    readonly store: McpServerSecretsStore;
    document(): McpServerSecretsDocument | null;
    put(document: McpServerSecretsDocument): void;
    corrupt(): void;
    readonly faults: { read: boolean; write: boolean };
    readonly reads: { count: number };
    readonly writes: { count: number };
  } {
    let stored: Buffer | null = null;
    const faults = { read: false, write: false };
    const reads = { count: 0 };
    const writes = { count: 0 };
    const decode = (): McpServerSecretsDocument | null =>
      stored === null ? null : decodeMcpServerSecretsDocument(stored);
    return {
      faults,
      reads,
      writes,
      document: decode,
      put: (document) => {
        stored = encodeMcpServerSecretsDocument(document, maxBytes) ?? null;
      },
      corrupt: () => {
        stored = Buffer.from('{"version":1,"servers":', 'utf8');
      },
      store: {
        maxBytes,
        read: () => {
          reads.count += 1;
          return faults.read
            ? Promise.reject(new Error('The vault is locked.'))
            : Promise.resolve().then(decode);
        },
        write: (document) => {
          if (faults.write)
            return Promise.reject(new Error('The vault is locked.'));
          const encoded = encodeMcpServerSecretsDocument(document, maxBytes);
          if (encoded === undefined)
            return Promise.reject(new McpServerSecretsOverflowError());
          writes.count += 1;
          stored = encoded;
          return Promise.resolve();
        },
      },
    };
  }
  let root: string;
  let previousDataDir: string | undefined;
  let vault: ReturnType<typeof memoryVault>;
  let repository: McpServerDiskRepository;
  const warnings: string[] = [];
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'can-10581-mcp-owned-'));
    process.env.CANOPY_DATA_DIR = root;
    resetResolvedCanopyDataDirForTests();
    vault = memoryVault();
    warnings.length = 0;
    repository = new McpServerDiskRepository(root, {
      secrets: vault.store,
      warn: (message): void => {
        warnings.push(message);
      },
    });
  });
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    rmSync(root, { recursive: true, force: true });
  });
  async function readBack(
    reader: ExecutionSecretReader,
    id: string,
  ): Promise<Map<string, ExecutionSecretRead>> {
    const file = await new McpServerDiskRepository(root).readServerForMutation(
      id,
    );
    const slots = file ? daemonMcpServerSlots(file.server) : [];
    const reads = await reader.read(
      slots.map(({ slot }) => ({
        name: 'SECRET',
        source: {
          kind: 'stored-secret',
          family: 'mcp.server',
          record: id,
          ref: storedSecretRef('mcp.server', id, slot),
        },
      })),
      new AbortController().signal,
    );
    return new Map(
      slots.flatMap(({ slot }, index) => {
        const read = reads[index];
        return read ? [[slot, read] as const] : [];
      }),
    );
  }
  const filesReader = (): ExecutionSecretReader =>
    createDaemonExecutionSecretReader({
      mcpServers: new McpServerDiskRepository(root),
    });
  const ownedReader = (): ExecutionSecretReader =>
    createDaemonExecutionSecretReader({ mcpServers: repository });
  const SERVED_FROM_FILES =
    'MCP server secrets were read from the server files that keep them, and stripped ones are unavailable: the vault document could not be read';
  async function fileOf(id: string): Promise<McpServerData> {
    const file = await repository.readServerForMutation(id);
    if (!file) throw new Error(`${id} is not saved`);
    return file.server;
  }

  it('imports every server file and reads back exactly what the files hold, never the client secret', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    writeFileSync(repository.serverPath(DAMAGED), '{"version":1,');
    const damagedEntry = {
      [AUTHORIZATION]: { value: 'kept', destination: 'd' },
    };
    vault.put({
      version: 1,
      servers: {
        [ORPHAN]: { [AUTHORIZATION]: { value: 'gone', destination: 'd' } },
        [DAMAGED]: damagedEntry,
      },
    });
    await repository.importSecrets();
    const files = [await fileOf(HTTP), await fileOf(COMMAND)];
    expect(vault.document()).toEqual({
      version: 1,
      servers: {
        [DAMAGED]: damagedEntry,
        ...buildMcpServerSecretsDocument(files).servers,
      },
    });
    for (const id of [HTTP, COMMAND]) {
      const owned = await readBack(ownedReader(), id);
      expect(owned).toEqual(await readBack(filesReader(), id));
      expect(owned.size).toBeGreaterThan(0);
    }
    const http = await readBack(ownedReader(), HTTP);
    expect(http.get(AUTHORIZATION)).toEqual({
      status: 'ok',
      value: 'Bearer header',
    });
    expect(http.get('definition/headers/X-Empty')).toEqual({
      status: 'ok',
      value: '',
    });
    expect(http.get('definition/oauth/clientSecret')).toEqual({
      status: 'missing',
    });
    for (const record of [ORPHAN, 'Not-Hex'])
      expect(
        await ownedReader().read(
          [
            {
              name: 'SECRET',
              source: {
                kind: 'stored-secret',
                family: 'mcp.server',
                record,
                ref: storedSecretRef('mcp.server', record, AUTHORIZATION),
              },
            },
          ],
          new AbortController().signal,
        ),
      ).toEqual([{ status: 'missing' }]);
    const before = vault.writes.count;
    await repository.importSecrets();
    expect(vault.writes.count).toBe(before);
    const imported = vault.document();
    const size =
      imported === null
        ? undefined
        : encodeMcpServerSecretsDocument(imported, Infinity)?.byteLength;
    if (imported === null || size === undefined)
      throw new Error('nothing imported');
    const damagedOnly: McpServerSecretsDocument = {
      version: 1,
      servers: { [DAMAGED]: damagedEntry },
    };
    for (const [bound, fits] of [
      [size, true],
      [size - 1, false],
    ] as const) {
      const bounded = memoryVault(bound);
      bounded.put(damagedOnly);
      const refused: string[] = [];
      await new McpServerDiskRepository(root, {
        secrets: bounded.store,
        warn: (message): void => {
          refused.push(message);
        },
      }).importSecrets();
      expect(bounded.document()).toEqual(fits ? imported : damagedOnly);
      expect(refused).toEqual(
        fits
          ? []
          : [
              'MCP server secrets were not imported: they exceed the vault document bound',
            ],
      );
    }
  });

  it('keeps the document in step with saves, a kept reference, a destination change and a delete', async () => {
    await repository.saveServer(httpServer());
    const entry = (): unknown =>
      vault.document()?.servers[HTTP]?.[AUTHORIZATION];
    const destination = daemonMcpServerSlots(await fileOf(HTTP)).find(
      ({ slot }) => slot === AUTHORIZATION,
    )?.destination;
    expect(entry()).toEqual({ value: 'Bearer header', destination });
    expect(vault.document()?.servers[HTTP]).not.toHaveProperty(
      'definition/headers/X-Empty',
    );
    const writes = vault.writes.count;
    const view = await repository.loadServerView(HTTP);
    await repository.saveServer(view.server);
    expect(vault.writes.count).toBe(writes);
    expect(entry()).toEqual({ value: 'Bearer header', destination });
    await repository.saveServer(
      httpServer('https://mcp.example.test/', 'Bearer rotated'),
    );
    expect(entry()).toEqual({ value: 'Bearer rotated', destination });
    expect((await fileOf(HTTP)).definition.headers?.Authorization).toBe(
      'Bearer rotated',
    );
    const moved = 'https://elsewhere.example.test/';
    const kept = (await repository.loadServerView(HTTP)).server;
    await expect(
      repository.saveServer({
        ...kept,
        definition: { ...kept.definition, url: moved },
      }),
    ).rejects.toMatchObject({ code: 'stored_secret_destination_changed' });
    expect(entry()).toEqual({ value: 'Bearer rotated', destination });
    await repository.saveServer(httpServer(moved, 'Bearer moved'));
    const movedDestination = daemonMcpServerSlots(await fileOf(HTTP)).find(
      ({ slot }) => slot === AUTHORIZATION,
    )?.destination;
    expect(movedDestination).not.toBe(destination);
    expect(entry()).toEqual({
      value: 'Bearer moved',
      destination: movedDestination,
    });
    await repository.saveServer(httpServer(moved, ''));
    expect(entry()).toBeUndefined();
    await repository.saveServer(httpServer(moved, 'Bearer again'));
    await repository.saveServer(commandServer());
    await repository.deleteServer(HTTP);
    expect(vault.document()?.servers[HTTP]).toBeUndefined();
    expect(vault.document()?.servers[COMMAND]).toEqual(
      buildMcpServerSecretsDocument([await fileOf(COMMAND)]).servers[COMMAND],
    );
    const lost = new AbortController();
    const leased = new McpServerDiskRepository(root, {
      secrets: {
        maxBytes: vault.store.maxBytes,
        read: (): Promise<McpServerSecretsDocument | null> => {
          lost.abort();
          return vault.store.read();
        },
        write: (document): Promise<void> => vault.store.write(document),
      },
    });
    const saved = await fileOf(COMMAND);
    const held = vault.document();
    const rotated = commandServer();
    await expect(
      leased.saveServer(
        {
          ...rotated,
          configs: rotated.configs.map((config) => ({
            ...config,
            envVars: { API_KEY: 'env-rotated' },
          })),
        },
        lost.signal,
      ),
    ).rejects.toThrow('Operation cancelled');
    expect(await fileOf(COMMAND)).toEqual(saved);
    expect(vault.document()).toEqual(held);
  });

  it('reads a value cleared in the file as cleared, and the next read drops its stale entry', async () => {
    await repository.saveServer(httpServer());
    const file = await fileOf(HTTP);
    const writeAuthorization = (value: string): void =>
      writeFileSync(
        repository.serverPath(HTTP),
        JSON.stringify({
          version: 1,
          server: {
            ...file,
            definition: {
              ...file.definition,
              headers: { ...file.definition.headers, Authorization: value },
            },
          },
        }),
      );
    const entry = (): unknown =>
      vault.document()?.servers[HTTP]?.[AUTHORIZATION];
    const destination = daemonMcpServerSlots(file).find(
      ({ slot }) => slot === AUTHORIZATION,
    )?.destination;
    expect(entry()).toEqual({ value: 'Bearer header', destination });
    writeAuthorization('');
    expect(await readBack(ownedReader(), HTTP)).toEqual(
      await readBack(filesReader(), HTTP),
    );
    expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
      status: 'ok',
      value: '',
    });
    expect(entry()).toBeUndefined();
    writeAuthorization('Bearer file');
    expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
      status: 'ok',
      value: 'Bearer file',
    });
    expect(entry()).toEqual({ value: 'Bearer file', destination });
    writeAuthorization('');
    await expect(
      repository.saveServer(
        httpServer('https://mcp.example.test/', {
          kind: 'stored-secret',
          ref: storedSecretRef('mcp.server', HTTP, AUTHORIZATION),
        }),
      ),
    ).rejects.toMatchObject({ code: 'stored_secret_unknown' });
    expect(entry()).toEqual({ value: 'Bearer file', destination });
    await repository.importSecrets();
    expect(vault.document()).toEqual(
      buildMcpServerSecretsDocument([await fileOf(HTTP)]),
    );
    expect(vault.document()?.servers[HTTP]?.[AUTHORIZATION]).toBeUndefined();
  });

  it('serves structure without the document, value reads from the files until the strip, and never fails a save or delete on it', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    const held = vault.document();
    vault.faults.read = true;
    await expect(repository.loadServerView(HTTP)).resolves.toMatchObject({
      server: { definition: { id: HTTP } },
    });
    await expect(repository.loadIndexWithUrlBackfill()).resolves.toMatchObject({
      servers: [{ id: HTTP }, { id: COMMAND }],
    });
    await expect(repository.readServerWithSecrets(HTTP)).resolves.toEqual(
      await repository.readServerForMutation(HTTP),
    );
    expect(await readBack(ownedReader(), HTTP)).toEqual(
      await readBack(filesReader(), HTTP),
    );
    expect(warnings).toEqual([SERVED_FROM_FILES, SERVED_FROM_FILES]);
    warnings.length = 0;
    const reads = vault.reads.count;
    await expect(repository.readServerWithSecrets(ORPHAN)).resolves.toBe(
      undefined,
    );
    expect(vault.reads.count).toBe(reads);
    expect(warnings).toEqual([]);
    await repository.saveServer(
      httpServer('https://mcp.example.test/', 'Bearer offline'),
    );
    expect((await fileOf(HTTP)).definition.headers?.Authorization).toBe(
      'Bearer offline',
    );
    await repository.deleteServer(COMMAND);
    await expect(repository.readServerForMutation(COMMAND)).resolves.toBe(
      undefined,
    );
    await repository.importSecrets();
    vault.faults.read = false;
    expect(vault.document()).toEqual(held);
    expect(warnings).toEqual([
      'MCP server secrets were not updated: the vault document could not be read',
      'MCP server secrets were not updated: the vault document could not be read',
    ]);
    const readable = vault.writes.count;
    await repository.readServerWithSecrets(HTTP);
    expect(vault.document()?.servers[HTTP]).toEqual(
      buildMcpServerSecretsDocument([await fileOf(HTTP)]).servers[HTTP],
    );
    expect(vault.document()?.servers[HTTP]?.[AUTHORIZATION]).toMatchObject({
      value: 'Bearer offline',
    });
    expect(vault.writes.count).toBe(readable + 1);
    expect(warnings).toHaveLength(2);
    vault.faults.write = true;
    await repository.saveServer(
      httpServer('https://mcp.example.test/', 'Bearer unwritten'),
    );
    expect(warnings.at(-1)).toBe(
      'MCP server secrets could not be written to the vault',
    );
    vault.faults.write = false;
    await repository.importSecrets();
    expect(vault.document()).toEqual(
      buildMcpServerSecretsDocument([await fileOf(HTTP)]),
    );
    expect(JSON.stringify(warnings)).not.toMatch(/Bearer/);
  });

  it('reads the document once per execution read, and serves the files from one it cannot decode, never the client secret', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    const http = await fileOf(HTTP);
    writeFileSync(
      repository.serverPath(HTTP),
      JSON.stringify({
        version: 1,
        server: {
          ...http,
          definition: {
            ...http.definition,
            oauth: { clientId: 'client', clientSecret: 'legacy-client-secret' },
          },
        },
      }),
    );
    await repository.importSecrets();
    const source = (record: string, ref: string): ExecutionSecretBinding => ({
      name: 'SECRET',
      source: { kind: 'stored-secret', family: 'mcp.server', record, ref },
    });
    const bindings: ExecutionSecretBinding[] = [];
    for (const id of [HTTP, COMMAND])
      for (const { slot } of daemonMcpServerSlots(await fileOf(id)))
        bindings.push(source(id, storedSecretRef('mcp.server', id, slot)));
    bindings.push(
      source(
        HTTP,
        storedSecretRef('mcp.server', COMMAND, 'config/c1/envVars/API_KEY'),
      ),
    );
    const signal = new AbortController().signal;
    const expected = await filesReader().read(bindings, signal);
    expect(expected.at(-1)).toEqual({ status: 'missing' });
    expect(
      expected[
        bindings.findIndex(
          ({ source: bound }) =>
            bound.kind === 'stored-secret' &&
            bound.ref ===
              storedSecretRef(
                'mcp.server',
                HTTP,
                'definition/oauth/clientSecret',
              ),
        )
      ],
    ).toEqual({ status: 'missing' });
    const reads = vault.reads.count;
    expect(await ownedReader().read(bindings, signal)).toEqual(expected);
    expect(vault.reads.count).toBe(reads + 1);
    vault.corrupt();
    const writes = vault.writes.count;
    expect(await ownedReader().read(bindings, signal)).toEqual(expected);
    await expect(repository.readServerWithSecrets(HTTP)).resolves.toEqual(
      await repository.readServerForMutation(HTTP),
    );
    expect(vault.writes.count).toBe(writes);
    expect(warnings).toEqual([SERVED_FROM_FILES, SERVED_FROM_FILES]);
    expect(JSON.stringify(warnings)).not.toMatch(/Bearer|token-value|legacy/);
  });

  it('keeps a document over the bound unwritten on a save and the import, the files keeping every value', async () => {
    await repository.saveServer(httpServer());
    writeFileSync(repository.serverPath(DAMAGED), '{"version":1,');
    const damagedEntry = {
      [AUTHORIZATION]: { value: 'kept', destination: 'd' },
    };
    vault.put({
      version: 1,
      servers: { ...vault.document()?.servers, [DAMAGED]: damagedEntry },
    });
    vault.faults.read = true;
    await repository.deleteServer(HTTP);
    vault.faults.read = false;
    const held = vault.document();
    expect(held?.servers[HTTP]).toBeDefined();
    const writes = vault.writes.count;
    const args = Array.from({ length: 256 }, () => 'a'.repeat(4096));
    const envVars = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`KEY_${index}`, `v${index}`]),
    );
    const large = commandServer();
    await repository.saveServer({
      ...large,
      definition: { ...large.definition, args },
      configs: large.configs.map((config) => ({ ...config, envVars })),
    });
    expect((await fileOf(COMMAND)).configs[0]?.envVars).toEqual(envVars);
    expect(vault.document()).toEqual(held);
    expect(warnings).toEqual([
      'MCP server secrets were not updated: the vault document could not be read',
      'MCP server secrets could not be written to the vault',
    ]);
    const stop = new AbortController();
    await new McpServerDiskRepository(root, {
      secrets: vault.store,
      warn: (): void => {
        stop.abort();
      },
    }).importSecrets(stop.signal);
    expect(stop.signal.aborted).toBe(true);
    expect(vault.writes.count).toBe(writes);
    expect(vault.document()).toEqual(held);
    await new McpServerDiskRepository(root, {
      secrets: vault.store,
      warn: (message): void => {
        warnings.push(message);
      },
    }).importSecrets();
    expect(warnings.at(-1)).toBe(
      'MCP server secrets were not imported: they exceed the vault document bound',
    );
    expect(vault.writes.count).toBe(writes + 1);
    expect(vault.document()).toEqual({
      version: 1,
      servers: { [DAMAGED]: damagedEntry },
    });
    await repository.importSecrets();
    expect(warnings.at(-1)).toBe(
      'MCP server secrets were not imported: they exceed the vault document bound',
    );
    expect(vault.writes.count).toBe(writes + 1);
    const owned = await readBack(ownedReader(), COMMAND);
    expect(warnings.at(-1)).toBe(
      'MCP server secrets could not be written to the vault',
    );
    expect(vault.writes.count).toBe(writes + 1);
    expect(owned).toEqual(await readBack(filesReader(), COMMAND));
    expect(owned.get('config/c1/envVars/KEY_63')).toEqual({
      status: 'ok',
      value: 'v63',
    });
  });

  it('drops a cleared value in a batch read even when a new value of another server has no room under the bound', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    vault.put({
      version: 1,
      servers: {
        ...vault.document()?.servers,
        [ORPHAN]: {
          [AUTHORIZATION]: { value: 'o'.repeat(2048), destination: 'd' },
        },
      },
    });
    const saved = vault.document();
    const size =
      saved === null
        ? undefined
        : encodeMcpServerSecretsDocument(saved, Infinity)?.byteLength;
    if (saved === null || size === undefined) throw new Error('nothing saved');
    const bounded = memoryVault(size + 8);
    bounded.put(saved);
    const refused: string[] = [];
    const batched = new McpServerDiskRepository(root, {
      secrets: bounded.store,
      warn: (message): void => {
        refused.push(message);
      },
    });
    const http = await fileOf(HTTP);
    writeFileSync(
      repository.serverPath(HTTP),
      JSON.stringify({
        version: 1,
        server: {
          ...http,
          definition: {
            ...http.definition,
            headers: { ...http.definition.headers, Authorization: '' },
          },
        },
      }),
    );
    const command = await fileOf(COMMAND);
    writeFileSync(
      repository.serverPath(COMMAND),
      JSON.stringify({
        version: 1,
        server: {
          ...command,
          configs: command.configs.map((config) => ({
            ...config,
            envVars: { ...config.envVars, LARGE: 'x'.repeat(512) },
          })),
        },
      }),
    );
    const bindings: ExecutionSecretBinding[] = [];
    for (const id of [HTTP, COMMAND])
      for (const { slot } of daemonMcpServerSlots(await fileOf(id)))
        bindings.push({
          name: 'SECRET',
          source: {
            kind: 'stored-secret',
            family: 'mcp.server',
            record: id,
            ref: storedSecretRef('mcp.server', id, slot),
          },
        });
    const signal = new AbortController().signal;
    const reader = createDaemonExecutionSecretReader({ mcpServers: batched });
    expect(await reader.read(bindings, signal)).toEqual(
      await filesReader().read(bindings, signal),
    );
    expect(bounded.writes.count).toBe(1);
    expect(bounded.document()).toEqual({
      version: 1,
      servers: {
        ...saved.servers,
        [HTTP]: buildMcpServerSecretsDocument([await fileOf(HTTP)]).servers[
          HTTP
        ],
      },
    });
    expect(bounded.document()?.servers[HTTP]?.[AUTHORIZATION]).toBeUndefined();
    expect(refused).toEqual([
      'MCP server secrets could not be written to the vault',
    ]);
    await reader.read(bindings, signal);
    expect(bounded.writes.count).toBe(1);
    expect(JSON.stringify(refused)).not.toMatch(/Bearer|xxxx/);
  });

  describe('stripped server files under a version-2 document (CAN-10899)', () => {
    const MARKER = MCP_SERVER_VAULT_SLOTS_KEY;
    const TOKEN = 'config/c1/authToken';
    const EXTRA = 'config/c1/extraHeaders/X-Extra';
    const API_KEY = 'config/c1/envVars/API_KEY';
    const PLAINTEXT = /Bearer header|token-value|extra-value|env-value/;
    const STRIPPED_REPAIR =
      "An MCP server's saved secrets can't be read. Re-enter them in the server's settings, then start this work again.";
    const PROBE_REPAIR =
      "This server's saved secrets can't be read. Re-enter them in its settings, then try again.";
    const rawFile = (id: string): Record<string, unknown> => {
      const parsed: unknown = JSON.parse(
        readFileSync(repository.serverPath(id), 'utf8'),
      );
      if (typeof parsed !== 'object' || parsed === null)
        throw new Error(`${id} is not a file`);
      return { ...parsed };
    };
    const markerOf = (id: string): unknown => rawFile(id)[MARKER];
    const generationOf = (id: string): unknown =>
      rawFile(id)[MCP_SERVER_VAULT_GENERATION_KEY];
    const keyOf = (id: string, slot: string): string => {
      const generation = generationOf(id);
      return typeof generation === 'string' ? `${generation}:${slot}` : slot;
    };
    const heldOf = (id: string, slot: string): unknown =>
      vault.document()?.servers[id]?.[keyOf(id, slot)];
    const heldSlotsOf = (id: string): string[] => {
      const generation = generationOf(id);
      const prefix = typeof generation === 'string' ? `${generation}:` : '';
      return Object.keys(vault.document()?.servers[id] ?? {})
        .map((key) =>
          prefix === '' || key.startsWith(prefix)
            ? key.slice(prefix.length)
            : `stale ${key}`,
        )
        .sort();
    };
    function toVersion2(): void {
      const held = vault.document();
      if (held === null) throw new Error('nothing saved');
      vault.put({ version: 2, servers: held.servers });
    }
    async function stripByHand(
      id: string,
      marker?: unknown,
    ): Promise<readonly string[]> {
      const server = await fileOf(id);
      const slots = daemonMcpServerSlots(server)
        .filter(({ value }) => value.length > 0)
        .map(({ slot }) => slot);
      writeFileSync(
        repository.serverPath(id),
        JSON.stringify({
          ...rawFile(id),
          server: mapMcpServerStoredSecretValues(server, () => ''),
          [MARKER]: marker ?? slots,
        }),
      );
      return slots;
    }
    const keptRef = (
      id: string,
      slot: string,
    ): { kind: 'stored-secret'; ref: string } => ({
      kind: 'stored-secret',
      ref: storedSecretRef('mcp.server', id, slot),
    });
    const mainRepository = (): McpConfigRepository =>
      new McpConfigRepository(
        {
          index: () => join(root, 'mcp-servers', 'index.json'),
          server: (id) => repository.serverPath(id),
        },
        {
          readFile: (path) => Promise.resolve(readFileSync(path, 'utf8')),
          readdir: jest.fn(),
        },
      );
    const selections = {
      collectionIds: [],
      pluginRefs: [],
      mcpServerRefs: [
        { serverId: HTTP, configId: 'c1' },
        { serverId: COMMAND, configId: 'c1' },
      ],
    };
    function mainReadBack(): DeviceMcpServerSecretsReader {
      const READ = 'core.vault.executionSecret.read';
      const handler: unknown = createVaultExecutionReadModule({
        readers: [
          { row: MCP_SERVER_SECRETS_FAMILY_ROW, reader: ownedReader() },
        ],
      }).handlers.queries[READ];
      if (typeof handler !== 'function') throw new Error('not served');
      const client: LinearIssueSearchClient = {
        manifest: { has: (_kind, name) => name === READ },
        query: ((_name: string, params: unknown) =>
          Promise.resolve().then((): unknown =>
            Reflect.apply(handler, undefined, [
              params,
              { signal: new AbortController().signal },
            ]),
          )) as unknown as LinearIssueSearchClient['query'],
      };
      const route: DeviceMcpServerSecretsRoute = {
        platform: () => 'darwin',
        isLatched: () => false,
        adoptOwner: () => Promise.resolve(false),
        sameDataRoot: () => Promise.resolve(true),
        client: () => Promise.resolve(client),
      };
      return (requests, purpose) =>
        readDeviceMcpServerSecretsOnDaemon(requests, purpose, route);
    }
    async function mainLaunch(
      id: string,
      purpose: 'mcp.upstream.forward' | 'harness.spawnEnv',
    ): Promise<DeviceMcpExecutionFill | undefined> {
      const raw = rawFile(id);
      const [fill] = await fillDeviceMcpExecutionValues(
        [
          {
            serverId: id,
            file: normalizeMcpServerFile(raw, id),
            configId: 'c1',
            vaultSlots: readMcpServerVaultSlots(raw),
          },
        ],
        purpose,
        mainReadBack(),
        (serverId) =>
          Promise.resolve(normalizeMcpServerFile(rawFile(serverId), serverId)),
      );
      return fill;
    }
    async function transportDigestOf(
      id: string,
    ): Promise<{ digest: string; revision: string }> {
      const read = await repository.readServerForTransportDigest(id);
      const config = read?.file.server.configs.find(({ id }) => id === 'c1');
      if (!read || !config) throw new Error(`${id} not saved`);
      const { definition } = read.file.server;
      return {
        digest: standaloneMcpTransportDigest(
          id,
          'c1',
          definition,
          config,
          'en',
        ),
        revision: read.revision,
      };
    }
    const mcpBinding = (
      record: string,
      slot: string,
      name = 'SECRET',
    ): ExecutionSecretBinding => ({
      name,
      source: {
        kind: 'stored-secret',
        family: 'mcp.server',
        record,
        ref: storedSecretRef('mcp.server', record, slot),
      },
    });

    it('serves launch values, view refs and presence from marked files without reading values from them', async () => {
      await repository.saveServer(httpServer());
      await repository.saveServer(commandServer());
      const probes = new McpServerProbeService(repository);
      const before = {
        http: await readBack(filesReader(), HTTP),
        command: await readBack(filesReader(), COMMAND),
        view: await repository.loadServerView(HTTP),
        mainView: projectMcpServerFile(await mainRepository().readServer(HTTP)),
        statuses: await probes.listStatuses(),
        detected: await probes.listDetected(selections),
        launch: {
          http: await mainLaunch(HTTP, 'mcp.upstream.forward'),
          command: await mainLaunch(COMMAND, 'harness.spawnEnv'),
        },
        digests: [
          await transportDigestOf(HTTP),
          await transportDigestOf(COMMAND),
        ],
      };
      toVersion2();
      expect(await stripByHand(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN]);
      await stripByHand(COMMAND);
      for (const id of [HTTP, COMMAND])
        expect(readFileSync(repository.serverPath(id), 'utf8')).not.toMatch(
          PLAINTEXT,
        );
      expect(await readBack(ownedReader(), HTTP)).toEqual(before.http);
      expect(await readBack(ownedReader(), COMMAND)).toEqual(before.command);
      const grants = new ExecutionSecretGrants({ reader: ownedReader() });
      const audience = {
        operation: 'worker.script.execute' as const,
        key: 'stripped',
      };
      const bindings = [mcpBinding(COMMAND, API_KEY, 'API_KEY')];
      grants.stage(audience, bindings);
      expect(
        (
          await grants.redeem(
            { audience, bindings },
            new AbortController().signal,
          )
        ).env.API_KEY,
      ).toBe('env-value');
      expect(vault.document()?.version).toBe(2);
      const launched = {
        http: await mainLaunch(HTTP, 'mcp.upstream.forward'),
        command: await mainLaunch(COMMAND, 'harness.spawnEnv'),
      };
      expect(launched).toEqual(before.launch);
      if (launched.http?.kind !== 'filled') throw new Error('not filled');
      expect(launched.http.file.server.configs[0]?.authToken).toBe(
        'token-value',
      );
      vault.faults.read = true;
      for (const [id, purpose] of [
        [HTTP, 'mcp.upstream.forward'],
        [COMMAND, 'harness.spawnEnv'],
      ] as const)
        expect(await mainLaunch(id, purpose)).toEqual({
          kind: 'skipped',
          message: PROBE_REPAIR,
        });
      await expect(transportDigestOf(HTTP)).rejects.toBeInstanceOf(
        McpServerSecretsUnavailableError,
      );
      vault.faults.read = false;
      const digests = [
        await transportDigestOf(HTTP),
        await transportDigestOf(COMMAND),
      ];
      expect(digests.map(({ digest }) => digest)).toEqual(
        before.digests.map(({ digest }) => digest),
      );
      digests.forEach(({ revision }, index) =>
        expect(revision).not.toBe(before.digests[index]?.revision),
      );
      const strippedFile = normalizeMcpServerFile(rawFile(HTTP), HTTP).server;
      expect(
        standaloneMcpTransportDigest(
          HTTP,
          'c1',
          strippedFile.definition,
          strippedFile.configs[0],
          'en',
        ),
      ).not.toBe(before.digests[0]?.digest);
      vault.faults.read = true;
      const reads = vault.reads.count;
      expect(await repository.loadServerView(HTTP)).toEqual(before.view);
      expect(await repository.readServerViewForMutation(HTTP)).toEqual(
        before.view,
      );
      const marked = await mainRepository().readServerMarked(HTTP);
      expect(projectMcpServerFile(marked.file, marked.vaultSlots)).toEqual(
        before.mainView,
      );
      const forMutation =
        await mainRepository().readServerForMutationMarked(HTTP);
      if (!forMutation) throw new Error('not saved');
      expect(
        projectMcpServerFile(forMutation.file, forMutation.vaultSlots),
      ).toEqual(before.mainView);
      expect(
        projectMcpServerFile(marked.file).server.definition.headers
          ?.Authorization,
      ).toBe('');
      expect(vault.reads.count).toBe(reads);
      expect(await probes.listStatuses()).toEqual(before.statuses);
      expect(await probes.listDetected(selections)).toEqual(before.detected);
      expect(
        before.statuses.find((status) => status.serverId === HTTP)?.configs,
      ).toEqual([{ configId: 'c1', authStatus: 'connected' }]);
      for (const id of [HTTP, COMMAND]) {
        const raw = rawFile(id);
        expect(normalizeMcpServerFile(raw, id).server).toEqual(
          normalizePersistedMcpServerFile(raw, id).server,
        );
        expect(normalizePersistedMcpServerFile(raw, id).server).toEqual(
          await fileOf(id),
        );
      }
      vault.faults.read = false;
      const held = vault.document();
      const header = held?.servers[HTTP]?.[keyOf(HTTP, AUTHORIZATION)];
      if (!held || !header) throw new Error('not held');
      vault.put({
        ...held,
        servers: {
          ...held.servers,
          [HTTP]: {
            ...held.servers[HTTP],
            [keyOf(HTTP, MCP_OAUTH_CLIENT_SECRET_SLOT)]: {
              ...header,
              value: 'legacy-client-secret',
            },
          },
        },
      });
      writeFileSync(
        repository.serverPath(HTTP),
        JSON.stringify({
          ...rawFile(HTTP),
          [MARKER]: [AUTHORIZATION, EXTRA, TOKEN, MCP_OAUTH_CLIENT_SECRET_SLOT],
        }),
      );
      expect(await readBack(ownedReader(), HTTP)).toEqual(before.http);
      expect(await mainLaunch(HTTP, 'mcp.upstream.forward')).toMatchObject({
        kind: 'filled',
        file: {
          server: {
            definition: {
              headers: { Authorization: 'Bearer token-value' },
              oauth: { clientSecret: '' },
            },
            configs: [{ authToken: 'token-value' }],
          },
        },
      });
    });

    it('strips through the import turn and serves every derived value as the plaintext files did (CAN-10900)', async () => {
      await repository.saveServer(httpServer());
      await repository.saveServer(commandServer());
      const probes = new McpServerProbeService(repository);
      const fileRead = (id: string): McpServerFile =>
        normalizeMcpServerFile(rawFile(id), id);
      const observe = async (): Promise<object> => ({
        http: await readBack(ownedReader(), HTTP),
        command: await readBack(ownedReader(), COMMAND),
        view: await repository.loadServerView(HTTP),
        mainView: projectMcpServerFile(
          (await mainRepository().readServerMarked(HTTP)).file,
          (await mainRepository().readServerMarked(HTTP)).vaultSlots,
        ),
        statuses: await probes.listStatuses(),
        detected: await probes.listDetected(selections),
        launch: {
          http: await mainLaunch(HTTP, 'mcp.upstream.forward'),
          command: await mainLaunch(COMMAND, 'harness.spawnEnv'),
        },
        digests: [
          (await transportDigestOf(HTTP)).digest,
          (await transportDigestOf(COMMAND)).digest,
        ],
        revisions: [HTTP, COMMAND].map((id) => [
          serverConfigRevision(fileRead(id), 'c1'),
          standaloneMcpConfigRevision(fileRead(id), 'c1'),
        ]),
        accountMove: await deviceMcpAccountMoveServer(
          HTTP,
          fileRead(HTTP),
          readMcpServerVaultSlots(rawFile(HTTP)),
          mainReadBack(),
        ),
      });
      const before = await observe();
      const commandText = readFileSync(repository.serverPath(COMMAND), 'utf8');
      await new McpServerDiskRepository(root, {
        secrets: vault.store,
        strip: true,
        warn: (message): void => {
          warnings.push(message);
        },
      }).importSecrets();
      expect(vault.document()?.version).toBe(2);
      expect(markerOf(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN]);
      expect(readFileSync(repository.serverPath(HTTP), 'utf8')).not.toMatch(
        /Bearer header|token-value|extra-value/,
      );
      expect(readFileSync(repository.serverPath(COMMAND), 'utf8')).toBe(
        commandText,
      );
      expect(markerOf(COMMAND)).toBeUndefined();
      expect(await observe()).toEqual(before);
      expect(warnings).toEqual([]);
      vault.faults.read = true;
      await expect(
        deviceMcpAccountMoveServer(
          HTTP,
          fileRead(HTTP),
          readMcpServerVaultSlots(rawFile(HTTP)),
          mainReadBack(),
        ),
      ).rejects.toThrow(MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR);
    });

    it('saves over a version-2 document vault-first and writes the file stripped, its marker recomputed', async () => {
      await repository.saveServer(httpServer());
      await repository.saveServer(commandServer());
      toVersion2();
      await stripByHand(HTTP);
      await stripByHand(COMMAND);
      const held = vault.document();
      const entry = (): unknown => heldOf(HTTP, AUTHORIZATION);
      const destination = daemonMcpServerSlots(await fileOf(HTTP)).find(
        ({ slot }) => slot === AUTHORIZATION,
      )?.destination;
      const view = await repository.loadServerView(HTTP);
      const writes = vault.writes.count;
      const reply = await repository.saveServer(view.server);
      expect({
        ...reply.server,
        definition: { ...reply.server.definition, updatedAt: now },
      }).toEqual({
        ...view.server,
        definition: { ...view.server.definition, updatedAt: now },
      });
      expect(vault.writes.count).toBe(writes);
      expect(vault.document()).toEqual(held);
      expect(markerOf(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN]);
      expect(generationOf(HTTP)).toBeUndefined();
      expect(readFileSync(repository.serverPath(HTTP), 'utf8')).not.toMatch(
        PLAINTEXT,
      );
      expect((await readBack(ownedReader(), HTTP)).get(TOKEN)).toEqual({
        status: 'ok',
        value: 'token-value',
      });
      await repository.saveServer(
        httpServer('https://mcp.example.test/', 'Bearer rotated'),
      );
      const rotated = generationOf(HTTP);
      expect(rotated).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
      expect(entry()).toEqual({ value: 'Bearer rotated', destination });
      expect(heldSlotsOf(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN].sort());
      const raw = rawFile(HTTP);
      expect(normalizeMcpServerFile(raw, HTTP).server).toEqual(
        normalizePersistedMcpServerFile(raw, HTTP).server,
      );
      expect(normalizePersistedMcpServerFile(raw, HTTP).server).toEqual(
        await fileOf(HTTP),
      );
      expect((await fileOf(HTTP)).definition.headers?.Authorization).toBe('');
      expect(readFileSync(repository.serverPath(HTTP), 'utf8')).not.toMatch(
        /Bearer rotated/,
      );
      expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
        status: 'ok',
        value: 'Bearer rotated',
      });
      const kept = (await repository.loadServerView(HTTP)).server;
      expect(kept.definition.headers?.Authorization).toEqual(
        keptRef(HTTP, AUTHORIZATION),
      );
      const renamedWrites = vault.writes.count;
      await repository.saveServer({
        ...kept,
        definition: { ...kept.definition, description: 'Renamed' },
      });
      expect(entry()).toEqual({ value: 'Bearer rotated', destination });
      expect(generationOf(HTTP)).toBe(rotated);
      expect(vault.writes.count).toBe(renamedWrites);
      const stored = readFileSync(repository.serverPath(HTTP), 'utf8');
      const document = vault.document();
      await expect(
        repository.saveServer({
          ...kept,
          definition: {
            ...kept.definition,
            url: 'https://elsewhere.example.test/',
          },
        }),
      ).rejects.toMatchObject({ code: 'stored_secret_destination_changed' });
      expect(readFileSync(repository.serverPath(HTTP), 'utf8')).toBe(stored);
      expect(vault.document()).toEqual(document);
      await repository.saveServer(httpServer('https://mcp.example.test/', ''));
      expect(entry()).toBeUndefined();
      expect(markerOf(HTTP)).toEqual([EXTRA, TOKEN]);
      expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
        status: 'ok',
        value: '',
      });
      expect(
        (await repository.loadServerView(HTTP)).server.definition.headers
          ?.Authorization,
      ).toBe('');
      const cleared = generationOf(HTTP);
      await repository.setConfigEnabled(HTTP, 'c1', false);
      expect(markerOf(HTTP)).toEqual([EXTRA, TOKEN]);
      expect(generationOf(HTTP)).toBe(cleared);
      expect((await readBack(ownedReader(), HTTP)).get(TOKEN)).toEqual({
        status: 'ok',
        value: 'token-value',
      });
      await repository.importSecrets();
      await repository.deleteServer(COMMAND);
      expect(vault.document()?.version).toBe(2);
      expect(vault.document()?.servers[COMMAND]).toBeUndefined();
      expect(heldOf(HTTP, TOKEN)).toMatchObject({ value: 'token-value' });
      expect(heldSlotsOf(HTTP)).toEqual([EXTRA, TOKEN].sort());
    });

    it('keeps plaintext when the document write fails or two slots derive one name', async () => {
      await repository.saveServer(httpServer());
      toVersion2();
      await stripByHand(HTTP);
      vault.faults.write = true;
      await repository.saveServer(
        httpServer('https://mcp.example.test/', 'Bearer unwritten'),
      );
      vault.faults.write = false;
      expect(markerOf(HTTP)).toBeUndefined();
      expect((await fileOf(HTTP)).definition.headers?.Authorization).toBe(
        'Bearer unwritten',
      );
      expect(warnings.slice(-2)).toEqual([
        'MCP server secrets could not be written to the vault',
        'MCP server secrets were saved in the server file: the vault document could not be updated',
      ]);
      expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
        status: 'ok',
        value: 'Bearer unwritten',
      });
      const colliding: CatalogMcpServerSaveParams = {
        definition: {
          id: COMMAND,
          name: 'Command',
          description: '',
          type: 'command',
          command: 'node',
          args: [],
          createdAt: now,
          updatedAt: now,
        },
        configs: [
          {
            id: 'a',
            name: 'a',
            description: '',
            enabled: true,
            envVars: { 'b/envVars/c': 'first-value' },
            extraArgs: [],
            extraHeaders: {},
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'a/envVars/b',
            name: 'b',
            description: '',
            enabled: true,
            envVars: { c: 'second-value' },
            extraArgs: ['--second'],
            extraHeaders: {},
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      await repository.saveServer(colliding);
      expect(markerOf(COMMAND)).toBeUndefined();
      expect(
        (await fileOf(COMMAND)).configs.map((config) => config.envVars),
      ).toEqual([{ 'b/envVars/c': 'first-value' }, { c: 'second-value' }]);
      const [first, second] = colliding.configs;
      if (!first || !second) throw new Error('no configs');
      await repository.saveServer({
        ...colliding,
        configs: [{ ...first, envVars: { 'b/envVars/c': '' } }, second],
      });
      expect(markerOf(COMMAND)).toBeUndefined();
      expect(
        (await fileOf(COMMAND)).configs.map((config) => config.envVars),
      ).toEqual([{ 'b/envVars/c': '' }, { c: 'second-value' }]);
      expect(warnings.at(-1)).toBe(
        'MCP server secrets were saved in the server file: two of its values share one slot name',
      );
    });

    it('fails a stripped value read typed while the document cannot be read, and keeps a save from clearing it', async () => {
      await repository.saveServer(httpServer());
      await repository.saveServer(commandServer());
      toVersion2();
      await stripByHand(COMMAND);
      const unmarked = await readBack(filesReader(), HTTP);
      vault.faults.read = true;
      const grants = new ExecutionSecretGrants({ reader: ownedReader() });
      const audience = {
        operation: 'worker.script.execute' as const,
        key: 'locked',
      };
      const bindings = [mcpBinding(COMMAND, API_KEY, 'API_KEY')];
      grants.stage(audience, bindings);
      await expect(
        grants.redeem({ audience, bindings }, new AbortController().signal),
      ).rejects.toMatchObject({
        payload: {
          code: 'worker.executionSecret.unavailable',
          message: STRIPPED_REPAIR,
          details: { reason: 'source_failed' },
        },
      });
      await expect(
        repository.readServerWithSecrets(COMMAND),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
      await expect(
        new McpServerDiskRepository(root).readServerWithSecrets(COMMAND),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
      await expect(
        new McpServerProbeService(repository).testConnection(COMMAND, 'c1'),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
      expect(await readBack(ownedReader(), HTTP)).toEqual(unmarked);
      const view = await repository.loadServerView(COMMAND);
      expect(view.server.configs[0]?.envVars.API_KEY).toEqual(
        keptRef(COMMAND, API_KEY),
      );
      const held = vault.document();
      const [config] = view.server.configs;
      if (!config) throw new Error('no config');
      await repository.saveServer({
        ...view.server,
        configs: [
          {
            ...config,
            envVars: { ...config.envVars, ADDED: 'added-value' },
          },
        ],
      });
      expect(markerOf(COMMAND)).toEqual([API_KEY]);
      expect((await fileOf(COMMAND)).configs[0]?.envVars).toEqual({
        API_KEY: '',
        UNSET: '',
        ADDED: 'added-value',
      });
      vault.faults.read = false;
      expect(vault.document()).toEqual(held);
      expect((await readBack(ownedReader(), COMMAND)).get(API_KEY)).toEqual({
        status: 'ok',
        value: 'env-value',
      });
      vault.faults.read = true;
      const moved = (await repository.loadServerView(COMMAND)).server;
      await expect(
        repository.saveServer({
          ...moved,
          definition: { ...moved.definition, args: ['other.js'] },
        }),
      ).rejects.toMatchObject({ code: 'stored_secret_destination_changed' });
    });

    it('treats a malformed marker as corruption: every empty slot a ref, reads closed until each is filled, never saved as marked unbacked', async () => {
      await repository.saveServer(httpServer());
      toVersion2();
      await stripByHand(HTTP, 'not-a-list');
      const view = await repository.loadServerView(HTTP);
      expect(view.server.definition.headers).toEqual({
        Authorization: keptRef(HTTP, AUTHORIZATION),
        'X-Empty': keptRef(HTTP, 'definition/headers/X-Empty'),
      });
      await expect(
        repository.readServerWithSecrets(HTTP),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
      await expect(
        new McpServerProbeService(repository).testConnection(HTTP, 'c1'),
      ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
      await expect(repository.saveServer(view.server)).rejects.toMatchObject({
        code: 'stored_secret_destination_changed',
      });
      const cleared: CatalogMcpServerSaveParams = {
        ...view.server,
        definition: {
          ...view.server.definition,
          headers: { ...view.server.definition.headers, 'X-Empty': '' },
          oauth: { clientId: 'client', clientSecret: '' },
        },
        configs: view.server.configs.map((config) => ({
          ...config,
          extraHeaders: { ...config.extraHeaders, 'X-Blank': '' },
        })),
      };
      const before = readFileSync(repository.serverPath(HTTP), 'utf8');
      vault.faults.read = true;
      for (const save of [view.server, cleared])
        await expect(repository.saveServer(save)).rejects.toMatchObject({
          code: 'stored_secret_destination_changed',
          message:
            "A saved secret couldn't be read. Re-enter it, then save again.",
        });
      expect(readFileSync(repository.serverPath(HTTP), 'utf8')).toBe(before);
      vault.faults.read = false;
      await repository.saveServer(cleared);
      expect(markerOf(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN]);
      expect((await readBack(ownedReader(), HTTP)).get(TOKEN)).toEqual({
        status: 'ok',
        value: 'token-value',
      });
      await stripByHand(HTTP, 'not-a-list');
      vault.faults.read = true;
      await repository.saveServer({
        ...httpServer(),
        definition: {
          ...httpServer().definition,
          headers: { Authorization: 'Bearer typed', 'X-Empty': '' },
        },
      });
      expect(markerOf(HTTP)).toBeUndefined();
      expect((await fileOf(HTTP)).definition.headers).toEqual({
        Authorization: 'Bearer typed',
        'X-Empty': '',
      });
    });

    it('writes nothing while its vault refuses version 2, as a version-1 codec (M-1b, M-1c) does (simulated)', async () => {
      await repository.saveServer(httpServer());
      await repository.saveServer(commandServer());
      toVersion2();
      await stripByHand(COMMAND);
      const held = vault.document();
      const writes = vault.writes.count;
      const olderBuild = new McpServerDiskRepository(root, {
        secrets: {
          maxBytes: vault.store.maxBytes,
          read: async (): Promise<McpServerSecretsDocument | null> => {
            const document = await vault.store.read();
            if (document !== null && document.version !== 1)
              throw new Error('Invalid MCP server secrets document.');
            return document;
          },
          write: (document): Promise<void> => vault.store.write(document),
        },
      });
      await olderBuild.importSecrets();
      expect(
        await createDaemonExecutionSecretReader({
          mcpServers: olderBuild,
        }).read([mcpBinding(HTTP, TOKEN)], new AbortController().signal),
      ).toEqual([{ status: 'ok', value: 'token-value' }]);
      await olderBuild.saveServer(commandServer());
      expect(vault.writes.count).toBe(writes);
      expect(vault.document()).toEqual(held);
    });

    describe('pairing the files with the document (review round 2)', () => {
      function renamingRepository(
        failing: (rename: number) => boolean,
        store: McpServerSecretsStore = vault.store,
      ): McpServerDiskRepository {
        let renames = 0;
        return new McpServerDiskRepository(root, {
          secrets: store,
          warn: (message): void => {
            warnings.push(message);
          },
          rename: (source, target): Promise<void> => {
            if (target === repository.serverPath(HTTP)) {
              renames += 1;
              if (failing(renames))
                return Promise.reject(new Error('The disk is full.'));
            }
            renameSync(source, target);
            return Promise.resolve();
          },
        });
      }

      it('keeps every key the old file reads until its publication lands, then prunes', async () => {
        await repository.saveServer(httpServer());
        toVersion2();
        await stripByHand(HTTP);
        const before = await readBack(ownedReader(), HTTP);
        const stored = readFileSync(repository.serverPath(HTTP), 'utf8');
        const failing = renamingRepository(() => true);
        const renamed: CatalogMcpServerSaveParams = {
          ...httpServer(),
          definition: {
            ...httpServer().definition,
            headers: { 'X-Empty': '', 'X-Renamed': 'Bearer header' },
          },
        };
        for (const attempt of [
          httpServer('https://mcp.example.test/', ''),
          renamed,
          httpServer('https://mcp.example.test/', 'Bearer rotated'),
        ]) {
          await expect(failing.saveServer(attempt)).rejects.toThrow(
            'The disk is full.',
          );
          expect(readFileSync(repository.serverPath(HTTP), 'utf8')).toBe(
            stored,
          );
          expect(await readBack(ownedReader(), HTTP)).toEqual(before);
        }
        await repository.saveServer(renamed);
        const RENAMED = 'definition/headers/X-Renamed';
        expect(heldSlotsOf(HTTP)).toEqual([EXTRA, RENAMED, TOKEN].sort());
        expect(markerOf(HTTP)).toEqual([RENAMED, EXTRA, TOKEN]);
        expect(readFileSync(repository.serverPath(HTTP), 'utf8')).not.toMatch(
          PLAINTEXT,
        );
        expect((await readBack(ownedReader(), HTTP)).get(RENAMED)).toEqual({
          status: 'ok',
          value: 'Bearer header',
        });
        let landing = 1;
        const pruneFails = new McpServerDiskRepository(root, {
          secrets: {
            maxBytes: vault.store.maxBytes,
            read: (): Promise<McpServerSecretsDocument | null> =>
              vault.store.read(),
            write: (document): Promise<void> =>
              landing-- > 0
                ? vault.store.write(document)
                : Promise.reject(new Error('The vault is locked.')),
          },
          warn: (message): void => {
            warnings.push(message);
          },
        });
        await pruneFails.saveServer(
          httpServer('https://mcp.example.test/', ''),
        );
        expect(warnings.at(-1)).toBe(
          'MCP server secrets could not be written to the vault',
        );
        expect(markerOf(HTTP)).toEqual([EXTRA, TOKEN]);
        expect(
          heldSlotsOf(HTTP).filter((slot) => !slot.startsWith('stale ')),
        ).toEqual([EXTRA, TOKEN].sort());
        expect(
          heldSlotsOf(HTTP).filter((slot) => slot.startsWith('stale ')),
        ).toHaveLength(3);
        expect((await readBack(ownedReader(), HTTP)).get(TOKEN)).toEqual({
          status: 'ok',
          value: 'token-value',
        });
        await repository.readServerWithSecrets(HTTP);
        expect(heldSlotsOf(HTTP)).toEqual([EXTRA, TOKEN].sort());
      });

      it('never replaces a value the live file reads when another input takes its slot name and the publication fails', async () => {
        const SHARED = 'config/a/extraHeaders/b/extraHeaders/c';
        const server = (
          configs: CatalogMcpServerSaveParams['configs'],
        ): CatalogMcpServerSaveParams => ({
          definition: {
            id: HTTP,
            name: 'HTTP',
            description: '',
            type: 'http',
            url: 'https://mcp.example.test/',
            createdAt: now,
            updatedAt: now,
          },
          configs,
        });
        const config = (
          id: string,
          extraHeaders: Record<string, string>,
        ): CatalogMcpServerSaveParams['configs'][number] => ({
          id,
          name: id,
          description: '',
          enabled: true,
          envVars: {},
          extraArgs: [],
          extraHeaders,
          createdAt: now,
          updatedAt: now,
        });
        await repository.saveServer(
          server([config('a', { 'b/extraHeaders/c': 'first-value' })]),
        );
        toVersion2();
        await repository.saveServer(
          server([config('a', { 'b/extraHeaders/c': 'first-value' })]),
        );
        expect(markerOf(HTTP)).toEqual([SHARED]);
        const stored = readFileSync(repository.serverPath(HTTP), 'utf8');
        const before = await readBack(ownedReader(), HTTP);
        expect(before.get(SHARED)).toEqual({
          status: 'ok',
          value: 'first-value',
        });
        await expect(
          renamingRepository(() => true).saveServer(
            server([config('a/extraHeaders/b', { c: 'second-value' })]),
          ),
        ).rejects.toThrow('The disk is full.');
        expect(readFileSync(repository.serverPath(HTTP), 'utf8')).toBe(stored);
        expect(await readBack(ownedReader(), HTTP)).toEqual(before);
        expect(heldOf(HTTP, SHARED)).toMatchObject({ value: 'first-value' });
      });

      it('carries an unread reference only in its own slot', async () => {
        await repository.saveServer(httpServer());
        toVersion2();
        await stripByHand(HTTP);
        vault.faults.read = true;
        const view = (await repository.loadServerView(HTTP)).server;
        const stored = readFileSync(repository.serverPath(HTTP), 'utf8');
        const { Authorization, ...headers } = view.definition.headers ?? {};
        if (Authorization === undefined) throw new Error('no header');
        await expect(
          repository.saveServer({
            ...view,
            definition: {
              ...view.definition,
              headers: { ...headers, 'X-New': Authorization },
            },
          }),
        ).rejects.toMatchObject({ code: 'stored_secret_destination_changed' });
        expect(readFileSync(repository.serverPath(HTTP), 'utf8')).toBe(stored);
        await repository.saveServer(view);
        expect(markerOf(HTTP)).toEqual([AUTHORIZATION, EXTRA, TOKEN]);
        vault.faults.read = false;
        expect(
          (await readBack(ownedReader(), HTTP)).get(AUTHORIZATION),
        ).toEqual({ status: 'ok', value: 'Bearer header' });
      });

      it('refuses a stripped slot the document does not fill, an absent record included', async () => {
        await repository.saveServer(commandServer());
        toVersion2();
        await stripByHand(COMMAND);
        const stripped = rawFile(COMMAND);
        writeFileSync(
          repository.serverPath(COMMAND),
          JSON.stringify({
            ...stripped,
            server: mapMcpServerStoredSecretValues(
              await fileOf(COMMAND),
              ({ slot, value }) =>
                slot === 'config/c1/envVars/UNSET' ? 'file-only' : value,
            ),
          }),
        );
        const writes = vault.writes.count;
        const absentWrite = jest.fn((): Promise<void> =>
          Promise.reject(new Error('Not written.')),
        );
        const absent = new McpServerDiskRepository(root, {
          secrets: {
            maxBytes: vault.store.maxBytes,
            read: (): Promise<McpServerSecretsDocument | null> =>
              Promise.resolve(null),
            write: absentWrite,
          },
        });
        await expect(
          absent.readServerWithSecrets(COMMAND),
        ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
        await expect(
          new McpServerProbeService(absent).testConnection(COMMAND, 'c1'),
        ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
        const merge = await absent.readRawSecretsMerger();
        const read = await absent.readServerRawMarked(COMMAND);
        expect(() => merge(COMMAND, read)).toThrow(
          McpServerSecretsUnavailableError,
        );
        expect(absentWrite).not.toHaveBeenCalled();
        const held = vault.document();
        if (held === null) throw new Error('nothing saved');
        const entry = held.servers[COMMAND]?.[API_KEY];
        if (entry === undefined) throw new Error('no entry');
        const lacking: McpServerSecretsDocument['servers'][] = [
          {},
          { [COMMAND]: { [API_KEY]: { ...entry, destination: 'elsewhere' } } },
        ];
        for (const servers of lacking) {
          vault.put({ version: 2, servers });
          await expect(
            repository.readServerWithSecrets(COMMAND),
          ).rejects.toBeInstanceOf(McpServerSecretsUnavailableError);
        }
        expect(vault.writes.count).toBe(writes);
      });

      it('builds a probe from the file and document one disk turn read', async () => {
        const tool = (path: string, command: string): void =>
          writeFileSync(
            path,
            [
              "import { createInterface } from 'node:readline';",
              'const rl = createInterface({ input: process.stdin });',
              'rl.on("line", (line) => {',
              '  const msg = JSON.parse(line);',
              '  if (msg.method === "initialize") {',
              '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "env", version: "1.0.0" } } }) + "\\n");',
              '  } else if (msg.method === "tools/list") {',
              '    const key = process.env.API_KEY;',
              `    const name = "${command}:" + (key === "env-value" ? "old_key" : key === "moved-value" ? "moved_key" : "no_key");`,
              '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name }] } }) + "\\n");',
              '  }',
              '});',
            ].join('\n'),
          );
        const script = join(root, 'env-tool.mjs');
        const movedScript = join(root, 'env-tool-moved.mjs');
        tool(script, 'old_command');
        tool(movedScript, 'moved_command');
        const base = commandServer();
        const [baseConfig] = base.configs;
        if (!baseConfig) throw new Error('no config');
        const withArgs = (
          args: string[],
          apiKey: string,
        ): CatalogMcpServerSaveParams => ({
          definition: { ...base.definition, args },
          configs: [{ ...baseConfig, envVars: { API_KEY: apiKey, UNSET: '' } }],
        });
        await repository.saveServer(withArgs([script], 'env-value'));
        toVersion2();
        await stripByHand(COMMAND);
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let hold = true;
        const racing = new McpServerDiskRepository(root, {
          secrets: {
            maxBytes: vault.store.maxBytes,
            read: (): Promise<McpServerSecretsDocument | null> => {
              if (!hold) return vault.store.read();
              hold = false;
              reached.resolve();
              return release.promise.then(() => vault.store.read());
            },
            write: (document): Promise<void> => vault.store.write(document),
          },
        });
        const saved = Promise.withResolvers<void>();
        const rawRead = racing.readServerRawMarked.bind(racing);
        let rawReads = 0;
        jest
          .spyOn(racing, 'readServerRawMarked')
          .mockImplementation(async (id) => {
            rawReads += 1;
            if (rawReads > 1) await saved.promise;
            return rawRead(id);
          });
        const testing = new McpServerProbeService(racing).testConnection(
          COMMAND,
          'c1',
        );
        await reached.promise;
        const saving = racing.saveServer(
          withArgs([movedScript], 'moved-value'),
        );
        release.resolve();
        await saving;
        saved.resolve();
        await expect(testing).resolves.toMatchObject({
          success: true,
          tools: ['old_command:old_key'],
        });
        await expect(
          new McpServerProbeService(racing).testConnection(COMMAND, 'c1'),
        ).resolves.toMatchObject({
          success: true,
          tools: ['moved_command:moved_key'],
        });
      }, 30_000);

      it('keeps only colliding slots in plaintext, and main refuses a stripped slot it would send', async () => {
        const colliding: CatalogMcpServerSaveParams = {
          definition: {
            id: COMMAND,
            name: 'Command',
            description: '',
            type: 'command',
            command: 'node',
            args: [],
            createdAt: now,
            updatedAt: now,
          },
          configs: [
            {
              id: 'a',
              name: 'a',
              description: '',
              enabled: true,
              envVars: { 'b/envVars/c': 'first-value', OTHER: 'other-value' },
              extraArgs: [],
              extraHeaders: {},
              createdAt: now,
              updatedAt: now,
            },
            {
              id: 'a/envVars/b',
              name: 'b',
              description: '',
              enabled: true,
              envVars: { c: 'second-value' },
              extraArgs: ['--second'],
              extraHeaders: {},
              createdAt: now,
              updatedAt: now,
            },
          ],
        };
        await repository.saveServer(colliding);
        toVersion2();
        await repository.saveServer(colliding);
        expect(markerOf(COMMAND)).toBeUndefined();
        expect(
          (await fileOf(COMMAND)).configs.map((config) => config.envVars),
        ).toEqual([
          { 'b/envVars/c': 'first-value', OTHER: 'other-value' },
          { c: 'second-value' },
        ]);
        expect(warnings.at(-1)).toBe(
          'MCP server secrets were saved in the server file: two of its values share one slot name',
        );
        const saved = await fileOf(COMMAND);
        writeFileSync(
          repository.serverPath(COMMAND),
          JSON.stringify({
            ...rawFile(COMMAND),
            server: {
              ...saved,
              configs: saved.configs.map((config) =>
                config.id === 'a'
                  ? { ...config, envVars: { ...config.envVars, OTHER: '' } }
                  : config,
              ),
            },
            [MARKER]: ['config/a/envVars/OTHER'],
          }),
        );
        const main = mainRepository();
        const forValues = async (id: string): Promise<McpServerFile> => {
          const { file, vaultSlots } = await main.readServerMarked(id);
          return requireMcpServerFileValues(file, vaultSlots);
        };
        await expect(forValues(COMMAND)).rejects.toMatchObject({
          name: 'ExecutionSecretSourceUnavailableError',
          message: PROBE_REPAIR,
          repair: STRIPPED_REPAIR,
        });
        expect(
          (await main.readServer(COMMAND)).server.configs[0]?.envVars.OTHER,
        ).toBe('');
        const { resolvePlugins } =
          await import('../../plugins/plugin-resolver');
        const launch = await resolvePlugins(
          {
            collectionIds: [],
            pluginRefs: [],
            skillRefs: [],
            mcpServerRefs: [{ serverId: COMMAND, configId: 'a' }],
          },
          'project',
          'worktree',
          'chat',
          { purpose: 'claude-session', claudeModAdmissionContext: undefined },
        );
        expect(launch.mcpServers).toEqual({});
        expect(launch.warnings).toContain(
          `MCP server "${COMMAND}" skipped: ${DEVICE_MCP_SETTINGS_DAMAGED}`,
        );
        const engine = (
          await import('@canopy/execution-engine/node/plugins/plugin-resolver')
        ).resolvePlugins(
          {
            collectionIds: [],
            pluginRefs: [],
            skillRefs: [],
            mcpServerRefs: [{ serverId: COMMAND, configId: 'a' }],
          },
          'project',
          'worktree',
          'chat',
          { purpose: 'codex-session' },
        );
        expect(engine.mcpServers).toEqual({});
        expect(engine.warnings).toContain(
          `MCP server "${COMMAND}" skipped: ${PROBE_REPAIR}`,
        );
        await new McpServerDiskRepository(root).saveServer(httpServer());
        expect(
          (await forValues(HTTP)).server.definition.headers?.Authorization,
        ).toBe('Bearer header');
      }, 30_000);

      it('resolves the route before refusing a stripped slot, so an account-routed server still binds its account', async () => {
        await repository.saveServer(httpServer());
        toVersion2();
        await stripByHand(HTTP);
        const stripped = rawFile(HTTP);
        const withHandler = async (
          httpAuthHandler: 'account' | 'canopy',
        ): Promise<void> => {
          const server = await fileOf(HTTP);
          writeFileSync(
            repository.serverPath(HTTP),
            JSON.stringify({
              ...stripped,
              server: {
                ...server,
                definition: { ...server.definition, httpAuthHandler },
              },
            }),
          );
        };
        const index: McpServerIndexRead = {
          index: { version: 1, servers: [] },
          state: 'valid',
          backfilled: false,
          routing: undefined,
        };
        jest.doMock('../../lib/daemon-mcp-server-route', () => ({
          ...jest.requireActual<typeof DaemonMcpServerRouteModule>(
            '../../lib/daemon-mcp-server-route',
          ),
          deviceIndexOnce: () => (): Promise<McpServerIndexRead> =>
            Promise.resolve(index),
        }));
        let resolver: typeof PluginResolverModule | undefined;
        jest.isolateModules(() => {
          resolver = jest.requireActual('../../plugins/plugin-resolver');
        });
        jest.dontMock('../../lib/daemon-mcp-server-route');
        if (!resolver) throw new Error('not loaded');
        const { resolvePlugins } = resolver;
        const launch = (): ReturnType<typeof resolvePlugins> =>
          resolvePlugins(
            {
              collectionIds: [],
              pluginRefs: [],
              skillRefs: [],
              mcpServerRefs: [{ serverId: HTTP, configId: 'c1' }],
            },
            'project',
            'worktree',
            'chat',
            { purpose: 'claude-session', claudeModAdmissionContext: undefined },
          );
        const repair = `MCP server "${HTTP}" skipped: ${PROBE_REPAIR}`;
        await withHandler('account');
        const account = await launch();
        expect(account.warnings).not.toContain(repair);
        expect(account.warnings).toContain(
          'Account MCP server "HTTP" skipped: the local proxy is unavailable',
        );
        await withHandler('canopy');
        const local = await launch();
        expect(local.mcpServers).toEqual({});
        expect(local.warnings).toContain(repair);
      }, 30_000);
    });
  });
});

describe('environment execution reads in main and the daemon (CAN-10295)', () => {
  let present: boolean;
  const daemonReader = (): ExecutionSecretReader => {
    const refused = { kind: 'blocked', reason: 'denied' } as const;
    const authority: VaultFamilyAuthority = {
      resolve: () =>
        Promise.resolve<GitHubCredentialResolution>(
          present
            ? {
                kind: 'available',
                material: Buffer.from(encodeUserEnvironmentDocument(config)),
                admit: <T>(use: () => T): Promise<GitHubCredentialUse<T>> =>
                  Promise.resolve({ kind: 'admitted', value: use() }),
              }
            : { kind: 'absent', reason: 'absent' },
        ),
      set: () => Promise.resolve(refused),
      clear: () => Promise.resolve(refused),
      importIfAbsent: () => Promise.resolve(refused),
    };
    const { executionSource } = createUserEnvironmentVault({
      authority,
      identity: { brandId: 'canopy', build: 'development' },
      legacyGeneration: () => Promise.resolve(present ? 'a'.repeat(64) : null),
      names: defaultEnvironmentNames('Canopy'),
    });
    return createDaemonExecutionSecretReader({ environment: executionSource });
  };
  const binding = (
    environmentId: string,
    key: string,
    record = 'config',
  ): ExecutionSecretBinding => ({
    name: key,
    source: {
      kind: 'stored-secret',
      family: 'environment',
      record,
      ref: storedSecretRef(
        'environment',
        'config',
        environmentSecretSlot(environmentId, key),
      ),
    },
  });
  const bindings = [
    binding('leaf', 'SECRET'),
    binding('parent', 'SECRET'),
    binding('leaf', 'EMPTY'),
    binding('leaf', 'HIDDEN'),
    binding('parent', 'HIDDEN'),
    binding('leaf', 'PATH'),
    binding('leaf', 'SECRET', 'not-config'),
  ];
  const readBoth = (): Promise<(readonly ExecutionSecretRead[])[]> =>
    Promise.all(
      [desktopExecutionSecretReader, daemonReader()].map((reader) =>
        reader.read(bindings, new AbortController().signal),
      ),
    );
  beforeEach(() => {
    present = true;
    config = normalizeEnvironmentConfig(config, '2026-11-05T00:00:00.000Z');
  });

  it('maps one config to identical references and values', async () => {
    const [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main).toEqual([
      { status: 'ok', value: 'child' },
      { status: 'ok', value: 'parent' },
      { status: 'ok', value: '' },
      { status: 'missing' },
      { status: 'ok', value: 'secret' },
      { status: 'missing' },
      { status: 'missing' },
    ]);
  });

  it('reads a renamed environment, a renamed key, a deleted environment and no file alike', async () => {
    const leaf = config.environments.find(
      (environment) => environment.id === 'leaf',
    );
    if (!leaf) throw new Error('Missing fixture');
    leaf.name = 'Renamed';
    let [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main?.[0]).toEqual({ status: 'ok', value: 'child' });
    leaf.variables = leaf.variables.map((entry) => ({
      ...entry,
      key: entry.key === 'SECRET' ? 'RENAMED' : entry.key,
    }));
    [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main?.[0]).toEqual({ status: 'missing' });
    config.environments = config.environments.filter(
      (environment) => environment.id !== 'leaf',
    );
    [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main?.slice(0, 3)).toEqual([
      { status: 'missing' },
      { status: 'ok', value: 'parent' },
      { status: 'missing' },
    ]);
    present = false;
    config = createDefaultEnvironmentConfig('2026-11-05T00:00:00.000Z');
    [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main).toEqual(bindings.map(() => ({ status: 'missing' })));
  });
});

describe('the Linear key under owned custody (CAN-10593)', () => {
  type DaemonRead = (signal?: AbortSignal) => Promise<ExecutionSecretRead>;
  type Presence = 'stored' | 'absent' | 'unreadable';
  const reads = jest.fn<Promise<ExecutionSecretRead>, [string, AbortSignal?]>();
  const presences = jest.fn<Promise<Presence>, [string]>();
  const warn = jest.fn();
  function owned(
    read: DaemonRead,
    presence: Presence = 'stored',
    jira: { readonly offered: boolean; readonly presence: Presence } = {
      offered: false,
      presence: 'stored',
    },
  ): {
    readonly reader: ExecutionSecretReader;
    readonly pipelineBindings: typeof buildPipelineSecretBindings;
    readonly reads: jest.Mock;
  } {
    reads.mockReset();
    reads.mockImplementation((_provider, runSignal) => read(runSignal));
    presences.mockReset();
    presences.mockImplementation((provider) =>
      Promise.resolve(provider === 'jira' ? jira.presence : presence),
    );
    warn.mockReset();
    let loaded:
      | {
          reader: ExecutionSecretReader;
          pipelineBindings: typeof buildPipelineSecretBindings;
        }
      | undefined;
    jest.doMock('../../canopy-runtime/daemon-linear-token-route', () => ({
      readIssueTrackerCredentialForExecutionOnDaemon: (
        provider: string,
        runSignal?: AbortSignal,
      ): Promise<ExecutionSecretRead> => reads(provider, runSignal),
      readIssueTrackerCredentialPresenceOnDaemon: (
        provider: string,
      ): Promise<Presence> => presences(provider),
    }));
    jest.doMock('../../feature-flags', () => ({
      getFeatureFlagService: (): { isEnabled: () => boolean } => ({
        isEnabled: () => jira.offered,
      }),
    }));
    jest.doMock('../../lib/main-process-logging', () => ({
      logMainProcessWarn: (...args: unknown[]): unknown => warn(...args),
    }));
    jest.isolateModules(() => {
      const reader: typeof ReaderModule = jest.requireActual('../reader');
      const bindings: typeof BindingsModule = jest.requireActual('../bindings');
      loaded = {
        reader: reader.desktopExecutionSecretReader,
        pipelineBindings: bindings.buildPipelineSecretBindings,
      };
    });
    if (!loaded) throw new Error('not loaded');
    return { ...loaded, reads };
  }
  const linear = {
    name: 'CANOPY_LINEAR_API_KEY',
    source: { kind: 'integration-token', provider: 'linear' },
  } as const satisfies ExecutionSecretBinding;
  const signal = new AbortController().signal;
  afterEach(() => {
    jest.dontMock('../../canopy-runtime/daemon-linear-token-route');
    jest.dontMock('../../canopy-runtime/daemon-linear-issue-search-route');
    jest.dontMock('../../feature-flags');
    jest.dontMock('../../lib/main-process-logging');
  });

  it('reads the key over q-10 per run and fails the source on a refusal', async () => {
    const subject = owned(() =>
      Promise.resolve({ status: 'ok', value: 'lin_api_owned' }),
    );
    await expect(
      subject.reader.read([linear, linear], signal),
    ).resolves.toEqual([
      { status: 'ok', value: 'lin_api_owned' },
      { status: 'ok', value: 'lin_api_owned' },
    ]);
    expect(subject.reads).toHaveBeenCalledTimes(1);
    expect(subject.reads).toHaveBeenCalledWith('linear', signal);
    await subject.reader.read([linear], signal);
    expect(subject.reads).toHaveBeenCalledTimes(2);
    const missing = owned(() => Promise.resolve({ status: 'missing' }));
    await expect(missing.reader.read([linear], signal)).resolves.toEqual([
      { status: 'missing' },
    ]);
    const refused = owned(() => Promise.reject(new Error('custodyLegacy')));
    await expect(refused.reader.read([linear], signal)).rejects.toThrow();
  });

  it('binds the key to a pipeline only when the daemon holds it, without reading the key', async () => {
    const named = async (presence: Presence): Promise<string[]> => {
      const subject = owned(
        () => Promise.resolve({ status: 'ok', value: 'lin_api_owned' }),
        presence,
      );
      const names = (await subject.pipelineBindings({ workspaceId: undefined }))
        .filter((binding) => binding.source.kind === 'integration-token')
        .map((binding) => binding.name);
      expect(subject.reads).not.toHaveBeenCalled();
      return names;
    };
    await expect(named('stored')).resolves.toEqual(['CANOPY_LINEAR_API_KEY']);
    expect(warn).not.toHaveBeenCalled();
    await expect(named('absent')).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    await expect(named('unreadable')).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('hands the Jira connections to a run only while Jira is on and connected, and refuses other trackers (CAN-11062)', async () => {
    const named = async (
      offered: boolean,
      presence: Presence,
    ): Promise<string[]> => {
      const subject = owned(
        () => Promise.resolve({ status: 'missing' }),
        'absent',
        { offered, presence },
      );
      return (await subject.pipelineBindings({ workspaceId: undefined }))
        .filter((binding) => binding.source.kind === 'integration-token')
        .map((binding) => binding.name);
    };
    await expect(named(true, 'stored')).resolves.toEqual([
      'CANOPY_JIRA_API_KEY',
    ]);
    await expect(named(false, 'stored')).resolves.toEqual([]);
    expect(presences).not.toHaveBeenCalledWith('jira');
    await expect(named(true, 'absent')).resolves.toEqual([]);
    await expect(named(true, 'unreadable')).resolves.toEqual([]);
    expect(warn.mock.calls.flat().join()).toContain('Jira key unreadable');

    const subject = owned(() =>
      Promise.resolve({ status: 'ok', value: '{"version":1}' }),
    );
    const bindingOf = (provider: string): ExecutionSecretBinding => ({
      name: `CANOPY_${provider.toUpperCase()}_API_KEY`,
      source: { kind: 'integration-token', provider },
    });
    await expect(
      subject.reader.read([bindingOf('jira'), bindingOf('other')], signal),
    ).resolves.toEqual([
      { status: 'ok', value: '{"version":1}' },
      { status: 'notGranted' },
    ]);
    expect(subject.reads.mock.calls).toEqual([['jira', signal]]);
  });

  const peerRead = jest.fn<Promise<unknown>, [string]>();
  const peerWrite = jest.fn<Promise<unknown>, [string]>();
  const jiraFlag = jest.fn<boolean, []>();
  const mockPeer = (): void => {
    peerRead.mockReset();
    peerWrite.mockReset().mockResolvedValue(null);
    jiraFlag.mockReset().mockReturnValue(true);
    jest.doMock('../../feature-flags', () => ({
      getFeatureFlagService: (): { isEnabled: () => boolean } => ({
        isEnabled: () => jiraFlag(),
      }),
    }));
    jest.doMock(
      '../../canopy-runtime/daemon-linear-issue-search-route',
      () => ({
        runIssueTrackerPeerOperation: (operation: string): Promise<unknown> =>
          peerRead(operation),
        runIssueTrackerCredentialOperation: (
          operation: string,
        ): Promise<unknown> => peerWrite(operation),
        runLinearPeerOperation: (operation: string): Promise<unknown> =>
          peerRead(operation),
      }),
    );
  };

  it('starts a run with the Jira connections the daemon reports as stored (CAN-11062)', async () => {
    const document = Buffer.from(
      encodeJiraConnections([
        {
          site: 'acme.atlassian.net',
          email: 'ada@example.test',
          token: 'jira-mock-token',
          linkHost: null,
        },
      ]),
    );
    let stored = true;
    const store = createJiraConnectionsStore({
      identity: { brandId: 'canopy', build: 'test' },
      authority: {
        resolve: () =>
          Promise.resolve(
            stored
              ? {
                  kind: 'available',
                  material: Uint8Array.from(document),
                  admit: <T>(use: () => T): Promise<GitHubCredentialUse<T>> =>
                    Promise.resolve({ kind: 'admitted', value: use() }),
                }
              : { kind: 'absent', reason: 'absent' },
          ),
        set: () => Promise.reject(new Error('unused')),
        clear: () => Promise.reject(new Error('unused')),
      },
      transport: { send: () => Promise.reject(new Error('unused')) },
    });
    const logged = jest.fn();
    mockPeer();
    peerRead.mockImplementation(() => store.presence());
    jest.doMock('../../lib/main-process-logging', () => ({
      logMainProcessWarn: logged,
    }));
    let bindings: typeof BindingsModule | undefined;
    jest.isolateModules(() => {
      bindings = jest.requireActual('../bindings');
    });
    const jiraNames = async (): Promise<string[] | undefined> =>
      (await bindings?.buildPipelineSecretBindings({ workspaceId: undefined }))
        ?.map(({ name }) => name)
        .filter((name) => name.includes('JIRA'));
    await expect(jiraNames()).resolves.toEqual(['CANOPY_JIRA_API_KEY']);
    stored = false;
    await expect(jiraNames()).resolves.toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it('takes a Jira token only while Jira is on, and still disconnects a saved site while it is off (CAN-11062)', async () => {
    mockPeer();
    jiraFlag.mockReturnValue(false);
    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (event: unknown, request: unknown) => Promise<unknown>,
      ): void => {
        handlers.set(channel, handler);
      },
    }));
    let ipc: typeof ConnectionsIpcModule | undefined;
    jest.isolateModules(() => {
      ipc = jest.requireActual('../../ipc/issue-tracker-connections');
    });
    ipc?.registerIssueTrackerConnectionHandlers();
    const call = async (channel: string, request: unknown): Promise<unknown> =>
      handlers.get(channel)?.({}, request);
    const site = 'acme.atlassian.net';
    const request = {
      providerId: 'jira',
      site,
      account: 'ada@example.test',
      secret: 'jira-mock-token',
    };
    await expect(
      call('issue-tracker:connect-site', request),
    ).rejects.toMatchObject({ name: 'IssueTrackerNotOfferedError' });
    expect(peerWrite).not.toHaveBeenCalled();
    peerRead.mockClear();
    await expect(
      call('issue-tracker:list-connections', { providerId: 'jira' }),
    ).resolves.toEqual({ state: 'absent', connections: [] });
    expect(peerRead).not.toHaveBeenCalled();
    await call('issue-tracker:disconnect-site', { providerId: 'jira', site });
    jiraFlag.mockReturnValue(true);
    await call('issue-tracker:connect-site', request);
    expect(peerWrite.mock.calls.map(([operation]) => operation)).toEqual([
      'core.integration.issueTracker.connection.disconnect',
      'core.integration.issueTracker.connection.connect',
    ]);
  });

  it('asks for a guarded daemon before it lists sites or sends a token from a guarded build (CAN-11062)', async () => {
    jest.resetModules();
    let guarded = true;
    const sent = jest.fn<Promise<null>, [string, unknown]>(() =>
      Promise.resolve(null),
    );
    const run = (
      _operation: string,
      _deadlineMs: number,
      send: (client: unknown, options: unknown) => Promise<unknown>,
    ): Promise<unknown> =>
      send({ query: sent, instruction: sent }, { metadata: {} });
    jest.doMock(
      '../../canopy-runtime/daemon-linear-issue-search-route',
      () => ({
        runIssueTrackerPeerOperation: run,
        runIssueTrackerCredentialOperation: run,
      }),
    );
    jest.doMock('../../local-only/egress-policy', () => ({
      isDesktopEgressGuarded: (): boolean => guarded,
    }));
    let route: typeof ConnectionsRouteModule | undefined;
    jest.isolateModules(() => {
      route = jest.requireActual(
        '../../canopy-runtime/daemon-issue-tracker-connections-route',
      );
    });
    const list = { providerId: 'jira' };
    const connect = {
      ...list,
      site: 'acme.atlassian.net',
      account: 'ada@example.test',
      secret: 'jira-mock-token',
      requireGuardedEgress: false,
    };
    const paramsSent = async (): Promise<unknown[]> => {
      sent.mockClear();
      await route?.listIssueTrackerConnectionsOnDaemon(list, () => true);
      await route?.connectIssueTrackerSiteOnDaemon(connect, () => true);
      return sent.mock.calls.map(([, params]) => params);
    };
    await expect(paramsSent()).resolves.toEqual([
      { ...list, requireGuardedEgress: true },
      { ...connect, requireGuardedEgress: true },
    ]);
    guarded = false;
    await expect(paramsSent()).resolves.toEqual([list, connect]);
  });
});

describe("main's MCP launch values from the daemon's execution read (CAN-10796)", () => {
  const READ = 'core.vault.executionSecret.read';
  const HTTP = 'abc-123';
  const COMMAND = 'def-456';
  const now = '2026-12-22T00:00:00.000Z';
  type Launch = {
    headers?: [string, string][];
    env?: Record<string, string>;
    oauth?: unknown;
  };
  const config = (
    id: string,
    secrets: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    name: id,
    description: '',
    enabled: true,
    envVars: {},
    extraArgs: [],
    extraHeaders: {},
    createdAt: now,
    updatedAt: now,
    ...secrets,
  });
  const httpFile = (
    id = HTTP,
    headers: Record<string, string> = {
      Authorization: 'Bearer header',
      'X-Empty': '',
    },
    configs: unknown[] = [
      config('c1', {
        extraHeaders: { 'X-Extra': 'extra-value', Authorization: 'Bearer c1' },
        authToken: 'token-value',
      }),
      config('c2', { extraHeaders: { 'X-Other': 'other' }, authToken: '' }),
      config('c3'),
    ],
  ): unknown => ({
    version: 1,
    server: {
      definition: {
        id,
        name: 'HTTP',
        description: '',
        type: 'http',
        url: 'https://mcp.example.test/',
        headers,
        oauth: { clientId: 'client', clientSecret: 'client-secret' },
        createdAt: now,
        updatedAt: now,
      },
      configs,
    },
  });
  const commandFile = (id = COMMAND): unknown => ({
    version: 1,
    server: {
      definition: {
        id,
        name: 'Command',
        description: '',
        type: 'command',
        command: 'node',
        args: ['server.js'],
        headers: { 'X-Unused': 'unused' },
        createdAt: now,
        updatedAt: now,
      },
      configs: [
        config('c1', {
          envVars: { API_KEY: 'env-value', node_options: '--x', EMPTY: '' },
        }),
        config('blocked', { envVars: { NODE_OPTIONS: '--inspect' } }),
        config('none'),
      ],
    },
  });
  let root: string;
  let previousDataDir: string | undefined;
  let repository: McpServerDiskRepository;
  const save = (id: string, file: unknown): McpServerFile => {
    const path = getMcpServerFilePath(id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(file));
    return normalizeMcpServerFile(file, id);
  };
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'can-10796-mcp-launch-'));
    process.env.CANOPY_DATA_DIR = root;
    resetResolvedCanopyDataDirForTests();
    repository = new McpServerDiskRepository(root);
  });
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const launchOf = (
    file: McpServerFile,
    configId: string,
    filled: McpServerFile = file,
  ): Launch => {
    const fileConfig = file.server.configs.find(({ id }) => id === configId);
    const config = filled.server.configs.find(({ id }) => id === configId);
    if (!fileConfig || !config) throw new Error('no config');
    const { definition } = filled.server;
    if (definition.type === 'command') {
      const env =
        Object.keys(fileConfig.envVars).length > 0
          ? sanitizeEnvVars(config.envVars)
          : undefined;
      return env === undefined ? {} : { env };
    }
    const headers: Record<string, string> = {
      ...(definition.headers ?? {}),
      ...config.extraHeaders,
    };
    if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
    return { headers: Object.entries(headers), oauth: definition.oauth };
  };

  type Answer = (
    params: VaultExecutionSecretReadParams,
    call: number,
  ) => Promise<unknown> | undefined;
  function daemon(options: { offered?: boolean; answer?: Answer } = {}): {
    readonly calls: VaultExecutionSecretReadParams[];
    readonly sessions: jest.Mock;
    readonly adoptions: jest.Mock;
    readonly route: DeviceMcpServerSecretsRoute;
    readonly read: DeviceMcpServerSecretsReader;
  } {
    const calls: VaultExecutionSecretReadParams[] = [];
    const sessions = jest.fn();
    const adoptions = jest.fn(() => Promise.resolve(false));
    const handler: unknown = createVaultExecutionReadModule({
      readers: [
        {
          row: MCP_SERVER_SECRETS_FAMILY_ROW,
          reader: createDaemonExecutionSecretReader({ mcpServers: repository }),
        },
      ],
    }).handlers.queries[READ];
    if (typeof handler !== 'function') throw new Error('not served');
    const serve = (params: unknown): Promise<unknown> =>
      Promise.resolve().then((): unknown =>
        Reflect.apply(handler, undefined, [
          params,
          { signal: new AbortController().signal },
        ]),
      );
    const client: LinearIssueSearchClient = {
      manifest: {
        has: (_kind, name) => (options.offered ?? true) && name === READ,
      },
      query: ((name: string, raw: unknown) => {
        expect(name).toBe(READ);
        const params = VaultExecutionSecretReadParamsSchema.parse(raw);
        calls.push(params);
        return options.answer?.(params, calls.length) ?? serve(params);
      }) as unknown as LinearIssueSearchClient['query'],
    };
    const route: DeviceMcpServerSecretsRoute = {
      platform: () => 'darwin',
      isLatched: () => false,
      adoptOwner: adoptions,
      sameDataRoot: () => Promise.resolve(true),
      client: () => {
        sessions();
        return Promise.resolve(client);
      },
    };
    return {
      calls,
      sessions,
      adoptions,
      route,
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
  const filledFile = (
    fill: DeviceMcpExecutionFill | undefined,
  ): McpServerFile => {
    if (fill?.kind !== 'filled')
      throw new Error(`not filled: ${String(fill?.kind)}`);
    return fill.file;
  };

  it('fills the headers, token and env a launch sends as the file holds them, never asking for the client secret', async () => {
    const http = save(HTTP, httpFile());
    const command = save(COMMAND, commandFile());
    const subject = daemon();
    const httpTargets = ['c1', 'c2', 'c3'].map((configId) => ({
      serverId: HTTP,
      file: http,
      configId,
    }));
    const httpFills = await fillDeviceMcpExecutionValues(
      httpTargets,
      'mcp.upstream.forward',
      subject.read,
    );
    for (const [index, { configId }] of httpTargets.entries())
      expect(launchOf(http, configId, filledFile(httpFills[index]))).toEqual(
        launchOf(http, configId),
      );
    expect(filledFile(httpFills[0]).server.definition.oauth).toEqual(
      http.server.definition.oauth,
    );
    const stale = normalizeMcpServerFile(
      JSON.parse(
        JSON.stringify(httpFile())
          .replaceAll('value', 'stale')
          .replace('"Bearer header"', '"Bearer stale","X-Gone":"gone"'),
      ),
      HTTP,
    );
    expect(stale.server.definition.headers).toHaveProperty('X-Gone');
    const [fromDaemon] = await fillDeviceMcpExecutionValues(
      [{ serverId: HTTP, file: stale, configId: 'c1' }],
      'mcp.upstream.forward',
      subject.read,
      () => Promise.resolve(stale),
    );
    expect(launchOf(stale, 'c1', filledFile(fromDaemon))).toEqual(
      launchOf(http, 'c1'),
    );
    subject.calls.pop();
    expect(subject.calls).toHaveLength(1);
    const [forward] = subject.calls;
    expect(forward?.purpose).toBe('mcp.upstream.forward');
    expect(forward?.sources).toEqual(
      [
        'definition/headers/X-Empty',
        'config/c1/extraHeaders/X-Extra',
        'config/c1/authToken',
        'definition/headers/Authorization',
        'config/c2/extraHeaders/X-Other',
      ].map((slot) => ({
        kind: 'stored-secret',
        family: 'mcp.server',
        record: HTTP,
        ref: storedSecretRef('mcp.server', HTTP, slot),
      })),
    );
    expect(filledFile(httpFills[1]).server.configs[1]?.authToken).toBe('');
    const emptyToken = storedSecretRef(
      'mcp.server',
      HTTP,
      'config/c2/authToken',
    );
    const [unrefused] = await fillDeviceMcpExecutionValues(
      [{ serverId: HTTP, file: http, configId: 'c2' }],
      'mcp.upstream.forward',
      daemon({
        answer: ({ sources }) =>
          sources.some(
            (source) =>
              source.kind === 'stored-secret' && source.ref === emptyToken,
          )
            ? refused('core.vault.executionSecret.unavailable')
            : undefined,
      }).read,
    );
    expect(launchOf(http, 'c2', filledFile(unrefused))).toEqual(
      launchOf(http, 'c2'),
    );

    const commandTargets = ['c1', 'blocked', 'none'].map((configId) => ({
      serverId: COMMAND,
      file: command,
      configId,
    }));
    const commandFills = await fillDeviceMcpExecutionValues(
      commandTargets,
      'harness.spawnEnv',
      subject.read,
    );
    expect(
      commandTargets.map(({ configId }, index) =>
        launchOf(command, configId, filledFile(commandFills[index])),
      ),
    ).toEqual([{ env: { API_KEY: 'env-value', EMPTY: '' } }, { env: {} }, {}]);
    expect(subject.calls).toHaveLength(2);
    expect(subject.calls[1]?.purpose).toBe('harness.spawnEnv');
    expect(
      subject.calls[1]?.sources.map((source) =>
        source.kind === 'stored-secret' ? source.ref : '',
      ),
    ).toEqual(
      ['config/c1/envVars/API_KEY', 'config/c1/envVars/EMPTY'].map((slot) =>
        storedSecretRef('mcp.server', COMMAND, slot),
      ),
    );
    await readDeviceMcpServerSecretsOnDaemon(
      [
        {
          serverId: HTTP,
          slots: [MCP_OAUTH_CLIENT_SECRET_SLOT, 'config/c1/authToken'],
        },
      ],
      'mcp.upstream.forward',
      subject.route,
    );
    const keys = subject.calls.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f-]{36}$/);
    const clientSecret = storedSecretRef(
      'mcp.server',
      HTTP,
      MCP_OAUTH_CLIENT_SECRET_SLOT,
    );
    for (const { sources } of subject.calls)
      expect(sources).not.toContainEqual(
        expect.objectContaining({ ref: clientSecret }),
      );
  });

  it('connects for no launch that sends no saved value, and sends whole servers in calls of at most 64 sources', async () => {
    const plain = save('aaa-000', httpFile('aaa-000', {}, [config('c1')]));
    const subject = daemon();
    const [unchanged] = await fillDeviceMcpExecutionValues(
      [{ serverId: 'aaa-000', file: plain, configId: 'c1' }],
      'mcp.upstream.forward',
      subject.read,
    );
    expect(unchanged).toEqual({ kind: 'filled', file: plain });
    await readDeviceMcpServerSecretsOnDaemon(
      [],
      'harness.spawnEnv',
      subject.route,
    );
    expect(subject.sessions).not.toHaveBeenCalled();

    const headers = (count: number): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, n) => [
          `X-H${String(n)}`,
          `v${String(n)}`,
        ]),
      );
    const sizes = { 'aaa-001': 40, 'aaa-002': 30, 'aaa-003': 70, 'aaa-004': 2 };
    const targets = Object.entries(sizes).map(([id, count]) => ({
      serverId: id,
      file: save(id, httpFile(id, headers(count), [config('c1')])),
      configId: 'c1',
    }));
    const fills = await fillDeviceMcpExecutionValues(
      targets,
      'mcp.upstream.forward',
      subject.read,
    );
    for (const [index, target] of targets.entries())
      expect(launchOf(target.file, 'c1', filledFile(fills[index]))).toEqual(
        launchOf(target.file, 'c1'),
      );
    expect(
      subject.calls
        .map(({ sources }) =>
          sources.map((source) =>
            source.kind === 'stored-secret' ? source.record : '',
          ),
        )
        .map((records) =>
          [...new Set(records)].map((record) => [
            record,
            records.filter((r) => r === record).length,
          ]),
        ),
    ).toEqual([
      [['aaa-001', 40]],
      [['aaa-002', 30]],
      [['aaa-003', 64]],
      [['aaa-003', 6]],
      [['aaa-004', 2]],
    ]);

    for (const [failing, skipped, calls] of [
      [2, ['aaa-002'], 5],
      [3, ['aaa-003'], 4],
      [4, ['aaa-003'], 5],
    ] as const) {
      const failingDaemon = daemon({
        answer: (_params, call) =>
          call === failing
            ? refused('core.vault.executionSecret.unavailable')
            : undefined,
      });
      const outcome = await fillDeviceMcpExecutionValues(
        targets,
        'mcp.upstream.forward',
        failingDaemon.read,
      );
      expect(failingDaemon.calls).toHaveLength(calls);
      const named = failingDaemon.calls.map(({ sources }) =>
        sources.map((source) =>
          source.kind === 'stored-secret' ? source.record : '',
        ),
      );
      for (const later of named.slice(failing))
        for (const serverId of skipped) expect(later).not.toContain(serverId);
      expect(
        targets.flatMap(({ serverId }, index) =>
          outcome[index]?.kind === 'skipped' ? [serverId] : [],
        ),
      ).toEqual(skipped);
      for (const [index, fill] of outcome.entries())
        if (fill.kind === 'skipped')
          expect(fill.message).toBe(daemonOutageError().message);
        else {
          const { file } = targets[index] ?? {};
          if (!file) throw new Error('no target');
          expect(launchOf(file, 'c1', filledFile(fill))).toEqual(
            launchOf(file, 'c1'),
          );
        }
    }
  });

  it('skips a refused, damaged or too-long server with fixed copy chosen by refusal code, never falling back to the file', async () => {
    const http = save(HTTP, httpFile());
    const target = { serverId: HTTP, file: http, configId: 'c1' };
    const skipped = async (
      subject: ReturnType<typeof daemon>,
      targets: readonly DeviceMcpExecutionTarget[] = [target],
    ): Promise<(string | null)[]> =>
      (
        await fillDeviceMcpExecutionValues(
          targets,
          'mcp.upstream.forward',
          subject.read,
        )
      ).map((fill) => (fill.kind === 'skipped' ? fill.message : null));
    const notOffered = daemonNotOfferedError().message;
    const outage = daemonOutageError().message;
    await expect(
      skipped(
        daemon({
          answer: () => refused('core.vault.executionSecret.custodyLegacy'),
        }),
      ),
    ).resolves.toEqual([notOffered]);
    const lacking = daemon({ offered: false });
    await expect(skipped(lacking)).resolves.toEqual([notOffered]);
    expect(lacking.adoptions).toHaveBeenCalledTimes(1);
    expect(lacking.calls).toHaveLength(0);
    for (const code of [
      'core.vault.executionSecret.notGranted',
      'core.vault.executionSecret.unavailable',
    ] as const)
      await expect(
        skipped(daemon({ answer: () => refused(code) })),
      ).resolves.toEqual([outage]);
    await expect(
      skipped(
        daemon({
          answer: () =>
            Promise.reject(
              new Error('core.vault.executionSecret.custodyLegacy'),
            ),
        }),
      ),
    ).resolves.toEqual([outage]);
    await expect(
      skipped(daemon({ answer: () => Promise.resolve({ reads: [] }) })),
    ).resolves.toEqual([outage]);
    const latched = daemon();
    const latchedRoot = jest.fn(() => Promise.resolve(true));
    await expect(
      fillDeviceMcpExecutionValues(
        [target],
        'mcp.upstream.forward',
        (requests, purpose) =>
          readDeviceMcpServerSecretsOnDaemon(requests, purpose, {
            ...latched.route,
            isLatched: () => true,
            sameDataRoot: latchedRoot,
          }),
      ),
    ).resolves.toEqual([{ kind: 'skipped', message: outage }]);
    expect(latchedRoot).not.toHaveBeenCalled();
    const elsewhere = daemon();
    await expect(
      fillDeviceMcpExecutionValues(
        [target],
        'mcp.upstream.forward',
        (requests, purpose) =>
          readDeviceMcpServerSecretsOnDaemon(requests, purpose, {
            ...elsewhere.route,
            sameDataRoot: () => Promise.resolve(false),
          }),
      ),
    ).resolves.toEqual([{ kind: 'skipped', message: outage }]);
    expect(latched.sessions).not.toHaveBeenCalled();
    expect(elsewhere.calls).toHaveLength(0);

    const long = save(
      'aaa-100',
      httpFile('aaa-100', { 'X-Long': 'x'.repeat(1_000_001) }, [config('c1')]),
    );
    const misnamed = save('aaa-101', httpFile('fff-999'));
    const duplicated = save(
      'aaa-102',
      httpFile('aaa-102', undefined, [
        config('c1', { authToken: 't' }),
        config('c1'),
      ]),
    );
    const unreadable = save('Not-Hex', httpFile('Not-Hex'));
    const batch = daemon();
    await expect(
      skipped(batch, [
        target,
        { serverId: 'aaa-100', file: long, configId: 'c1' },
        { serverId: 'aaa-101', file: misnamed, configId: 'c1' },
        { serverId: 'aaa-102', file: duplicated, configId: 'c1' },
        { serverId: 'Not-Hex', file: unreadable, configId: 'c1' },
      ]),
    ).resolves.toEqual([
      null,
      DEVICE_MCP_VALUE_TOO_LONG,
      DEVICE_MCP_SETTINGS_DAMAGED,
      DEVICE_MCP_SETTINGS_DAMAGED,
      DEVICE_MCP_SETTINGS_DAMAGED,
    ]);
    expect(
      new Set(
        batch.calls.flatMap(({ sources }) =>
          sources.map((source) =>
            source.kind === 'stored-secret' ? source.record : '',
          ),
        ),
      ),
    ).toEqual(new Set([HTTP, 'aaa-100']));
    const quiet = save('aaa-103', httpFile('fff-998', {}, [config('c1')]));
    const none = daemon();
    await expect(
      skipped(none, [{ serverId: 'aaa-103', file: quiet, configId: 'c1' }]),
    ).resolves.toEqual([null]);
    expect(none.sessions).not.toHaveBeenCalled();
  });

  it("reads no header the launch replaces, so a too-long value it replaces can't skip the launch", async () => {
    const long = 'x'.repeat(1_000_001);
    const file = save(
      'aaa-300',
      httpFile(
        'aaa-300',
        {
          Authorization: long,
          'X-Shadowed': long,
          authorization: 'lower',
          'X-Kept': 'kept',
        },
        [
          config('token', {
            authToken: 'token-value',
            extraHeaders: { Authorization: long, 'X-Shadowed': 'extra' },
          }),
          config('extra', {
            extraHeaders: {
              Authorization: 'Bearer extra',
              'X-Shadowed': 'extra',
            },
          }),
          config('plain'),
        ],
      ),
    );
    const targets = ['token', 'extra', 'plain'].map((configId) => ({
      serverId: 'aaa-300',
      file,
      configId,
    }));
    const asked = (subject: ReturnType<typeof daemon>): string[] =>
      subject.calls.flatMap(({ sources }) =>
        sources.map((source) =>
          source.kind === 'stored-secret' ? source.ref : '',
        ),
      );
    const ref = (slot: string): string =>
      storedSecretRef('mcp.server', 'aaa-300', slot);
    const replacing = daemon();
    const [replaced] = await fillDeviceMcpExecutionValues(
      targets.slice(0, 1),
      'mcp.upstream.forward',
      replacing.read,
    );
    expect(launchOf(file, 'token', filledFile(replaced))).toEqual(
      launchOf(file, 'token'),
    );
    for (const slot of [
      'definition/headers/Authorization',
      'definition/headers/X-Shadowed',
      'config/token/extraHeaders/Authorization',
    ])
      expect(asked(replacing)).not.toContain(ref(slot));
    expect(asked(replacing)).toContain(ref('definition/headers/authorization'));
    const batch = daemon();
    const fills = await fillDeviceMcpExecutionValues(
      targets,
      'mcp.upstream.forward',
      batch.read,
    );
    expect(batch.calls).toHaveLength(1);
    expect(fills[2]).toEqual({
      kind: 'skipped',
      message: DEVICE_MCP_VALUE_TOO_LONG,
    });
    for (const [index, { configId }] of targets.slice(0, 2).entries())
      expect(launchOf(file, configId, filledFile(fills[index]))).toEqual(
        launchOf(file, configId),
      );
    const shortened: unknown = JSON.parse(
      JSON.stringify(
        httpFile('aaa-300', { Authorization: 'short' }, [config('plain')]),
      ),
    );
    const sizing = daemon();
    const [fixed] = await fillDeviceMcpExecutionValues(
      [{ serverId: 'aaa-300', file, configId: 'plain' }],
      'mcp.upstream.forward',
      async (requests, purpose) => {
        const read = await sizing.read(requests, purpose);
        save('aaa-300', shortened);
        return read;
      },
    );
    expect(fixed).toEqual({ kind: 'changed' });
    const [still] = await fillDeviceMcpExecutionValues(
      [{ serverId: 'aaa-300', file, configId: 'plain' }],
      'mcp.upstream.forward',
      (requests, purpose) => {
        save('aaa-300', file);
        return sizing.read(requests, purpose);
      },
    );
    expect(still).toEqual({
      kind: 'skipped',
      message: DEVICE_MCP_VALUE_TOO_LONG,
    });
  });

  it('sends each header at its file position, so a replaced Authorization still wins over a case-colliding one', async () => {
    const file = save(
      'aaa-301',
      httpFile(
        'aaa-301',
        {
          'X-First': 'first',
          'X-Shadowed': 'definition',
          Authorization: 'file-authorization',
          authorization: 'lower',
          'X-Last': 'last',
        },
        [
          config('token', {
            authToken: 'token-value',
            extraHeaders: { 'X-Shadowed': 'extra', 'X-Added': 'added' },
          }),
          config('extra', {
            extraHeaders: { Authorization: 'Bearer extra', 'X-New': 'new' },
          }),
          config('empty', { authToken: '' }),
        ],
      ),
    );
    const extraFile = save(
      'aaa-302',
      httpFile('aaa-302', { 'X-First': 'first', authorization: 'lower' }, [
        config('token', {
          authToken: 'token-value',
          extraHeaders: {
            'X-Before': 'before',
            Authorization: 'extra-authorization',
            'X-After': 'after',
          },
        }),
      ]),
    );
    const targets = [
      { serverId: 'aaa-301', file, configId: 'token' },
      { serverId: 'aaa-301', file, configId: 'extra' },
      { serverId: 'aaa-301', file, configId: 'empty' },
      { serverId: 'aaa-302', file: extraFile, configId: 'token' },
    ];
    const fills = await fillDeviceMcpExecutionValues(
      targets,
      'mcp.upstream.forward',
      daemon().read,
    );
    expect(
      targets.map((target, index) =>
        launchOf(target.file, target.configId, filledFile(fills[index])),
      ),
    ).toEqual(targets.map((target) => launchOf(target.file, target.configId)));
    expect(launchOf(file, 'token').headers).toEqual([
      ['X-First', 'first'],
      ['X-Shadowed', 'extra'],
      ['Authorization', 'Bearer token-value'],
      ['authorization', 'lower'],
      ['X-Last', 'last'],
      ['X-Added', 'added'],
    ]);
    expect(launchOf(extraFile, 'token').headers).toEqual([
      ['X-First', 'first'],
      ['authorization', 'lower'],
      ['X-Before', 'before'],
      ['Authorization', 'Bearer token-value'],
      ['X-After', 'after'],
    ]);
    const [filled] = fills;
    expect(filledFile(filled).server.definition.headers).toEqual({
      'X-First': 'first',
      'X-Shadowed': 'extra',
      Authorization: 'Bearer token-value',
      authorization: 'lower',
      'X-Last': 'last',
    });
  });

  it("never sends the definition's Authorization for a token config whose token isn't served, though another config's read fetched it", async () => {
    const file = save(
      'aaa-303',
      httpFile(
        'aaa-303',
        { Authorization: 'file-authorization', authorization: 'lower' },
        [
          config('token', { authToken: 'token-value' }),
          config('blank', { authToken: 'blank-token' }),
          config('plain'),
        ],
      ),
    );
    const subject = daemon();
    const served = (
      values: ReadonlyMap<string, string> | undefined,
    ): Map<string, string> =>
      new Map(
        [...(values ?? new Map<string, string>())].flatMap(
          ([slot, value]): [string, string][] =>
            slot === 'config/token/authToken'
              ? []
              : [[slot, slot === 'config/blank/authToken' ? '' : value]],
        ),
      );
    const fills = await fillDeviceMcpExecutionValues(
      ['token', 'blank', 'plain'].map((configId) => ({
        serverId: 'aaa-303',
        file,
        configId,
      })),
      'mcp.upstream.forward',
      async (requests, purpose) => {
        const secrets = await subject.read(requests, purpose);
        return {
          ...secrets,
          values: new Map(
            [...secrets.values].map(([id, values]) => [id, served(values)]),
          ),
        };
      },
    );
    expect(
      subject.calls.flatMap(({ sources }) =>
        sources.map((source) =>
          source.kind === 'stored-secret' ? source.ref : '',
        ),
      ),
    ).toContain(
      storedSecretRef(
        'mcp.server',
        'aaa-303',
        'definition/headers/Authorization',
      ),
    );
    expect(launchOf(file, 'plain', filledFile(fills[2]))).toEqual(
      launchOf(file, 'plain'),
    );
    for (const [index, configId] of ['token', 'blank'].entries())
      expect(
        launchOf(file, configId, filledFile(fills[index])).headers,
      ).toEqual([['authorization', 'lower']]);
  });

  it("skips a config whose launched slot names another config's value too, so no launch gets credentials saved for another config", async () => {
    const commandOf = (id: string, configs: readonly unknown[]): unknown => ({
      version: 1,
      server: {
        definition: {
          id,
          name: 'Command',
          description: '',
          type: 'command',
          command: 'node',
          args: ['server.js'],
          createdAt: now,
          updatedAt: now,
        },
        configs,
      },
    });
    const mine = config('a', { envVars: { 'b/envVars/K': 'mine' } });
    const theirs = config('a/envVars/b', { envVars: { K: 'theirs' } });
    const command = save(
      'aaa-200',
      commandOf('aaa-200', [
        mine,
        theirs,
        config('c', { envVars: { K: 'plain' } }),
      ]),
    );
    const http = save(
      'aaa-201',
      httpFile('aaa-201', {}, [
        config('x', { extraHeaders: { 'k/authToken': 'mine' } }),
        config('x/extraHeaders/k', { authToken: 'theirs' }),
        config('y', { authToken: 'plain' }),
      ]),
    );
    const subject = daemon();
    const outcome = async (
      file: McpServerFile,
      purpose: 'harness.spawnEnv' | 'mcp.upstream.forward',
      configIds: readonly string[],
    ): Promise<(string | Launch)[]> => {
      const fills = await fillDeviceMcpExecutionValues(
        configIds.map((configId) => ({
          serverId: file.server.definition.id,
          file,
          configId,
        })),
        purpose,
        subject.read,
      );
      return fills.map((fill, index) =>
        fill.kind === 'skipped'
          ? fill.message
          : launchOf(file, configIds[index] ?? '', filledFile(fill)),
      );
    };
    await expect(
      outcome(command, 'harness.spawnEnv', ['a', 'a/envVars/b', 'c']),
    ).resolves.toEqual([
      DEVICE_MCP_SETTINGS_DAMAGED,
      DEVICE_MCP_SETTINGS_DAMAGED,
      launchOf(command, 'c'),
    ]);
    await expect(
      outcome(http, 'mcp.upstream.forward', ['x', 'x/extraHeaders/k', 'y']),
    ).resolves.toEqual([
      DEVICE_MCP_SETTINGS_DAMAGED,
      DEVICE_MCP_SETTINGS_DAMAGED,
      launchOf(http, 'y'),
    ]);
    const asked = subject.calls.flatMap(({ sources }) =>
      sources.map((source) =>
        source.kind === 'stored-secret' ? source.ref : '',
      ),
    );
    for (const [record, slot] of [
      ['aaa-200', 'config/a/envVars/b/envVars/K'],
      ['aaa-201', 'config/x/extraHeaders/k/authToken'],
    ] as const)
      expect(asked).not.toContain(storedSecretRef('mcp.server', record, slot));
    const lone = save(
      'aaa-202',
      httpFile('aaa-202', {}, [config('p/q', { authToken: 'lone' })]),
    );
    await expect(
      outcome(lone, 'mcp.upstream.forward', ['p/q']),
    ).resolves.toEqual([launchOf(lone, 'p/q')]);
    const surrogates = save(
      'aaa-204',
      commandOf('aaa-204', [
        config('s\uD800', { envVars: { K: 'mine' } }),
        config('s\uDC00', { envVars: { K: 'theirs' } }),
        config('s', { envVars: { K: 'plain' } }),
      ]),
    );
    await expect(
      outcome(surrogates, 'harness.spawnEnv', ['s\uD800', 's\uDC00', 's']),
    ).resolves.toEqual([
      DEVICE_MCP_SETTINGS_DAMAGED,
      DEVICE_MCP_SETTINGS_DAMAGED,
      launchOf(surrogates, 's'),
    ]);
    const alone = save('aaa-203', commandOf('aaa-203', [mine]));
    const [raced] = await fillDeviceMcpExecutionValues(
      [{ serverId: 'aaa-203', file: alone, configId: 'a' }],
      'harness.spawnEnv',
      daemon({
        answer: () => {
          save('aaa-203', commandOf('aaa-203', [mine, theirs]));
          return undefined;
        },
      }).read,
    );
    expect(raced).toEqual({ kind: 'changed' });
  });

  it("fills nothing for a server saved between main's file read and the daemon's, so no value meets another revision's URL", async () => {
    const before = save(HTTP, httpFile());
    const SECOND = 'abc-124';
    const second = save(
      SECOND,
      httpFile(SECOND, { 'X-Second': 'second-header' }, [
        config('c1', { authToken: 'second-token' }),
      ]),
    );
    const moved: unknown = JSON.parse(
      JSON.stringify(httpFile())
        .replace('https://mcp.example.test/', 'https://moved.example.test/')
        .replace('token-value', 'moved-token'),
    );
    const racing = daemon({
      answer: (_params, call) => {
        if (call === 1) save(HTTP, moved);
        return undefined;
      },
    });
    const fills = await fillDeviceMcpExecutionValues(
      [
        { serverId: HTTP, file: before, configId: 'c1' },
        { serverId: SECOND, file: second, configId: 'c1' },
      ],
      'mcp.upstream.forward',
      racing.read,
    );
    expect(fills[0]).toEqual({ kind: 'changed' });
    expect(launchOf(second, 'c1', filledFile(fills[1]))).toEqual({
      headers: [
        ['X-Second', 'second-header'],
        ['Authorization', 'Bearer second-token'],
      ],
      oauth: second.server.definition.oauth,
    });
    expect(racing.calls).toHaveLength(1);
    expect(
      racing.calls[0]?.sources.map((source) =>
        source.kind === 'stored-secret' ? source.ref : '',
      ),
    ).toEqual(
      expect.arrayContaining([
        storedSecretRef('mcp.server', HTTP, 'config/c1/authToken'),
        storedSecretRef('mcp.server', SECOND, 'config/c1/authToken'),
      ]),
    );
    const other = save(
      HTTP,
      JSON.parse(
        JSON.stringify(moved).replace(
          '"X-Other":"other"',
          '"X-Other":"edited"',
        ),
      ),
    );
    expect(other.server.configs[1]).not.toEqual(
      normalizeMcpServerFile(moved, HTTP).server.configs[1],
    );
    const [unmoved] = await fillDeviceMcpExecutionValues(
      [
        {
          serverId: HTTP,
          file: normalizeMcpServerFile(moved, HTTP),
          configId: 'c1',
        },
      ],
      'mcp.upstream.forward',
      daemon().read,
    );
    expect(launchOf(other, 'c1', filledFile(unmoved))).toEqual(
      launchOf(other, 'c1'),
    );
    save(HTTP, httpFile());
    await expect(
      deviceMcpExecutionFile(
        { serverId: HTTP, file: before, configId: 'c1' },
        'mcp.upstream.forward',
        {
          read: daemon({
            answer: () => {
              save(HTTP, moved);
              return undefined;
            },
          }).read,
        },
      ),
    ).resolves.toBe('changed');
    save(HTTP, httpFile());
    await expect(
      fillDeviceMcpExecutionValues(
        [{ serverId: HTTP, file: before, configId: 'c1' }],
        'mcp.upstream.forward',
        daemon().read,
        () => Promise.resolve(undefined),
      ),
    ).resolves.toEqual([{ kind: 'changed' }]);
  });

  it('keeps no value between reads and logs none', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (method) => jest.spyOn(console, method),
    );
    try {
      const first = save(HTTP, httpFile());
      const subject = daemon();
      const target = (file: McpServerFile): DeviceMcpExecutionTarget => ({
        serverId: HTTP,
        file,
        configId: 'c1',
      });
      const [before] = await fillDeviceMcpExecutionValues(
        [target(first)],
        'mcp.upstream.forward',
        subject.read,
      );
      expect(filledFile(before).server.configs[0]?.authToken).toBe(
        'token-value',
      );
      const rotated = save(
        HTTP,
        JSON.parse(
          JSON.stringify(httpFile()).replace('token-value', 'rotated-value'),
        ),
      );
      const [after] = await fillDeviceMcpExecutionValues(
        [target(rotated)],
        'mcp.upstream.forward',
        subject.read,
      );
      expect(filledFile(after).server.configs[0]?.authToken).toBe(
        'rotated-value',
      );
      await fillDeviceMcpExecutionValues(
        [target(rotated)],
        'mcp.upstream.forward',
        daemon({
          answer: () => refused('core.vault.executionSecret.unavailable'),
        }).read,
      );
      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const value of [
        'token-value',
        'rotated-value',
        'extra-value',
        'Bearer header',
      ])
        expect(logged).not.toContain(value);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

registerWindowsClaudeLoginSuite();
