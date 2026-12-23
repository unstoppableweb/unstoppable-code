import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import {
  McpServerDiskRepository,
  mcpServerStoredSecretSlots as daemonMcpServerSlots,
  normalizePersistedMcpServerFile,
  projectMcpServerDataView,
  projectMcpServerFileView,
  resolveMcpServerSecretInputs,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  environmentSecretSlot,
  ExecutionSecretGrants,
  type ExecutionSecretRead,
  type ExecutionSecretReader,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  buildMcpServerSecretsDocument,
  createDaemonExecutionSecretReader,
  createUserEnvironmentVault,
  decodeMcpServerSecretsDocument,
  encodeMcpServerSecretsDocument,
  encodeUserEnvironmentDocument,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  mcpServerSecretsDocumentValues,
  VAULT_EXECUTION_READ_TABLE,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type {
  GitHubCredentialResolution,
  GitHubCredentialUse,
} from '@canopy/core-runtime/node/git/github-credential-lease';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';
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
jest.mock('../../lib/linear-auth', () => ({ resolveLinearToken: jest.fn() }));

import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import * as safeStorageModule from '../../lib/safe-storage';
import { SafeStorageWriteError } from '../../lib/safe-storage';
import { getEnvironmentValueWritePolicy } from '../../lib/secure-storage-policy';
import { storedSecretRef } from '../../lib/stored-secrets';
import { getMcpServerFilePath } from '../../lib/paths';
import {
  mcpServerStoredSecretSlots,
  projectMcpServerFile,
} from '../../mcp/server-secret-view';
import { desktopExecutionSecretReader } from '../reader';
import type * as ReaderModule from '../reader';
import {
  buildScriptSecretBindings,
  type buildPipelineSecretBindings,
} from '../bindings';
import type * as BindingsModule from '../bindings';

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
it('the worker host modules import no secret store', () => {
  const forbidden = [
    '/user-environment-store',
    '/linear-auth',
    '/github-pat-env',
    '/run-env-store',
    '/stored-secrets',
  ];
  for (const name of [
    'lib/script-execution-place.ts',
    'pipelines/pipeline-worker-host.ts',
  ]) {
    const path = resolve(__dirname, '../..', name);
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const imports: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        imports.push(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) imports.push(arg.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(
      imports.filter((specifier) =>
        forbidden.some((suffix) => specifier.endsWith(suffix)),
      ),
    ).toEqual([]);
  }
});

it('refuses the default plaintext environment-value exception when no Electron safeStorage context exists', () => {
  // Jest maps 'electron' to a mock, so simulate a missing Electron safeStorage context.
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
  const readers = (): ExecutionSecretReader[] => [
    desktopExecutionSecretReader,
    createDaemonExecutionSecretReader({ mcpServers: repository }),
  ];
  // Main's outcome, then the daemon's; a throw is what the grants report as unavailable.
  const readBoth = (
    bindings: readonly ExecutionSecretBinding[],
  ): Promise<unknown[]> =>
    Promise.all(
      readers().map((reader) =>
        reader.read(bindings, new AbortController().signal).then(
          (reads) => ({ reads }),
          () => 'unavailable',
        ),
      ),
    );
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
    // Both read the same file, and the reference format is pinned.
    expect(repository.serverPath(ID)).toBe(getMcpServerFilePath(ID));
    expect(storedSecretRef('mcp.server', ID, 'config/c1/authToken')).toBe(
      'ssr1_j8sHNqB752euB-B-pcV1CG9rzoewbdQ-_MKWUetEP54',
    );
    write(JSON.stringify(fixture()));
    // The references each side's replies project are the ones a binding names.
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

    // One daemon reader never keeps a value: a rewritten file reads anew.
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
    // Without the server files the daemon serves no mcp.server source.
    expect(
      await createDaemonExecutionSecretReader({}).read(token, signal),
    ).toEqual([{ status: 'unsupported' }]);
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
    // A record no saved server can have: main finds no file, the daemon's
    // repository refuses the id. Both redeem as unavailable.
    const unsafe = [binding('Not-Hex', 'config/c1/authToken')];
    expect(await readBoth(unsafe)).toEqual([missing, 'unavailable']);
    const audience = {
      operation: 'worker.script.execute' as const,
      key: 'run',
    };
    for (const reader of readers()) {
      const grants = new ExecutionSecretGrants({ reader });
      grants.stage(audience, unsafe);
      await expect(
        grants.redeem(
          { audience, bindings: unsafe },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'worker.executionSecret.unavailable' },
      });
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
    const encoded = encodeMcpServerSecretsDocument(built);
    expect(Buffer.byteLength(encoded)).toBeLessThan(
      MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes,
    );
    const document = decodeMcpServerSecretsDocument(Buffer.from(encoded));
    expect(document).toEqual(built);

    // Every slot the in-process reader maps, read from the same files.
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
    // The client secret is held but never an execution secret.
    expect(
      document.servers[HTTP]?.['definition/oauth/clientSecret']?.value,
    ).toBe('client-secret');
    expect(held.has(clientSecret)).toBe(false);
    expect(reader.has(clientSecret)).toBe(false);
    // An unknown or inherited id holds nothing.
    for (const record of ['0123', 'constructor', '__proto__'])
      expect(mcpServerSecretsDocumentValues(document, record).size).toBe(0);
    // The reader serves empty values as empty; the document drops them.
    expect([...reader].filter(([, value]) => value.length === 0)).toHaveLength(
      4,
    );
    expect(held).toEqual(
      new Map([...reader].filter(([, value]) => value.length > 0)),
    );
    expect(held.size).toBe(4);
    // Nothing else is held: four values and the client secret.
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

    // Each destination is the save resolver's: a projected view resolves back
    // to the same server, and a moved URL changes exactly the HTTP server's
    // destinations, which the resolver refuses.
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
    // Reserved: the read table still serves mcp.server from the files.
    expect(MCP_SERVER_SECRETS_FAMILY_ROW.state).toBe('reserved');
    expect(
      VAULT_EXECUTION_READ_TABLE.find(
        (row) => row.source === 'stored-secret:mcp.server',
      )?.family,
    ).toBeNull();
  });

  it('refuses a malformed document with one fixed error that echoes nothing', () => {
    const entry = { value: 'leaked-value', destination: 'leaked-destination' };
    // An invalid continuation byte inside a quoted value, which a lenient
    // decoder would replace with U+FFFD and accept.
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
        JSON.stringify({ version: 2, servers: {} }),
        JSON.stringify({ version: 1 }),
        JSON.stringify({ version: 1, servers: [] }),
        JSON.stringify({ version: 1, servers: { 'Not-Hex': { s: entry } } }),
        // Over the repository's 256-character server-id limit.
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
    // An empty document, and a slot without a destination, decode.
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
    // A 256-character id is the longest the repository allows.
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
    // The builder refuses an id no server file can have, and a repeated one.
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
    // Slot names join unescaped segments, so two inputs can derive one name.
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
      // The reader's last slot wins, empty or not.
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
      // One server's collision never blocks another server's values.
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

describe('environment execution reads in main and the daemon (CAN-10295)', () => {
  let present: boolean;
  const daemonReader = (): ExecutionSecretReader => {
    const refused = { kind: 'blocked', reason: 'denied' } as const;
    // The vault copy holds the document main seeds from the same config;
    // without a file the authority binds no copy.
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
    // Main reads its normalized config, as the store returns it.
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
    // No file: main serves its default config, the daemon an empty map.
    present = false;
    config = createDefaultEnvironmentConfig('2026-11-05T00:00:00.000Z');
    [main, daemon] = await readBoth();
    expect(daemon).toEqual(main);
    expect(main).toEqual(bindings.map(() => ({ status: 'missing' })));
  });
});

// CAN-10593 (L-3): under owned custody (LINEAR_TOKEN_OWNED_CUSTODY, compiled
// off) main's Linear read comes from core-daemon's q-10 read only, and the
// pipeline binding from its presence read, so the key crosses only for the
// run; the legacy store is never read.
describe('the Linear key under owned custody (CAN-10593)', () => {
  type DaemonRead = (signal?: AbortSignal) => Promise<ExecutionSecretRead>;
  type Presence = 'stored' | 'absent' | 'unreadable';
  // One route mock for the file's registry: main loads the route lazily, so
  // each case sets what the daemon answers instead of mocking it again.
  const reads = jest.fn<Promise<ExecutionSecretRead>, [AbortSignal?]>();
  const presences = jest.fn<Promise<Presence>, []>();
  const warn = jest.fn();
  function owned(
    read: DaemonRead,
    presence: Presence = 'stored',
  ): {
    readonly reader: ExecutionSecretReader;
    readonly pipelineBindings: typeof buildPipelineSecretBindings;
    readonly reads: jest.Mock;
  } {
    reads.mockReset();
    reads.mockImplementation(read);
    presences.mockReset();
    presences.mockResolvedValue(presence);
    warn.mockReset();
    let loaded:
      | {
          reader: ExecutionSecretReader;
          pipelineBindings: typeof buildPipelineSecretBindings;
        }
      | undefined;
    jest.doMock('../../lib/linear-token-owned-custody', () => ({
      LINEAR_TOKEN_OWNED_CUSTODY: true,
    }));
    jest.doMock('../../canopy-runtime/daemon-linear-token-route', () => ({
      readLinearTokenForExecutionOnDaemon: (
        runSignal?: AbortSignal,
      ): Promise<ExecutionSecretRead> => reads(runSignal),
      readLinearCredentialPresenceOnDaemon: (): Promise<Presence> =>
        presences(),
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
    jest.dontMock('../../lib/linear-token-owned-custody');
    jest.dontMock('../../canopy-runtime/daemon-linear-token-route');
    jest.dontMock('../../lib/main-process-logging');
  });

  it('reads the key over q-10 per run, never the legacy store, and fails the source on a refusal', async () => {
    const { resolveLinearToken } = jest.requireMock<{
      resolveLinearToken: jest.Mock;
    }>('../../lib/linear-auth');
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
    // The run's own signal: its cancellation ends the daemon read.
    expect(subject.reads).toHaveBeenCalledWith(signal);
    await subject.reader.read([linear], signal);
    expect(subject.reads).toHaveBeenCalledTimes(2);
    const missing = owned(() => Promise.resolve({ status: 'missing' }));
    await expect(missing.reader.read([linear], signal)).resolves.toEqual([
      { status: 'missing' },
    ]);
    const refused = owned(() => Promise.reject(new Error('custodyLegacy')));
    await expect(refused.reader.read([linear], signal)).rejects.toThrow();
    expect(resolveLinearToken).not.toHaveBeenCalled();
  });

  it('binds the key to a pipeline only when the daemon holds it, without reading the key', async () => {
    const { resolveLinearToken } = jest.requireMock<{
      resolveLinearToken: jest.Mock;
    }>('../../lib/linear-auth');
    const named = async (presence: Presence): Promise<string[]> => {
      const subject = owned(
        () => Promise.resolve({ status: 'ok', value: 'lin_api_owned' }),
        presence,
      );
      const names = (await subject.pipelineBindings({ workspaceId: undefined }))
        .filter((binding) => binding.source.kind === 'integration-token')
        .map((binding) => binding.name);
      // The decision never moves the key into main.
      expect(subject.reads).not.toHaveBeenCalled();
      return names;
    };
    await expect(named('stored')).resolves.toEqual(['CANOPY_LINEAR_API_KEY']);
    expect(warn).not.toHaveBeenCalled();
    await expect(named('absent')).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    await expect(named('unreadable')).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(resolveLinearToken).not.toHaveBeenCalled();
  });
});
