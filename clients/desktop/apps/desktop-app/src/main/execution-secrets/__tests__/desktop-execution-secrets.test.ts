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
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import type {
  CatalogMcpServerSaveParams,
  ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import type { McpServerData } from '@canopy/protocol/mcp-servers';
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
    '/linear-token-seed',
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
    // A record no saved server can have: neither side has a file for it (the
    // daemon's merged read, CAN-10581 M-1c-1, as its wire read did). Both
    // redeem as unavailable.
    const unsafe = [binding('Not-Hex', 'config/c1/authToken')];
    expect(await readBoth(unsafe)).toEqual([missing, missing]);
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
    const encoded = encodeMcpServerSecretsDocument(
      built,
      MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes,
    );
    if (encoded === undefined) throw new Error('over the bound');
    const document = decodeMcpServerSecretsDocument(encoded);
    expect(document).toEqual(built);
    // Encoded piece by piece, exactly as one `JSON.stringify`, and refused
    // one byte past the bound: multi-byte and lone-surrogate values too.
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
    // The bounded entry builder counts exactly the bytes its entry encodes
    // to, and stops one byte short.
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
    // M-1b: the read table serves mcp.server from the active owned family.
    expect(MCP_SERVER_SECRETS_FAMILY_ROW.state).toBe('active');
    expect(
      VAULT_EXECUTION_READ_TABLE.find(
        (row) => row.source === 'stored-secret:mcp.server',
      )?.family,
    ).toBe('mcp-server');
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
  /** An in-memory document as the daemon's vault family holds it. */
  function memoryVault(maxBytes = MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes): {
    readonly store: McpServerSecretsStore;
    document(): McpServerSecretsDocument | null;
    put(document: McpServerSecretsDocument): void;
    /** Stores bytes the document's decoder refuses. */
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
          // The vault store's bound, refused before anything is held.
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
  /** What execution reads for every slot of `id`'s file, by reference. */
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
  // CAN-10581 M-1c-1: until the strip, a document that can't be read serves
  // the files' values with this warning.
  const SERVED_FROM_FILES =
    'MCP server secrets were read from the server files: the vault document could not be read';
  async function fileOf(id: string): Promise<McpServerData> {
    const file = await repository.readServerForMutation(id);
    if (!file) throw new Error(`${id} is not saved`);
    return file.server;
  }

  it('imports every server file and reads back exactly what the files hold, never the client secret', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    // A damaged file keeps its entry; an entry with no file is dropped.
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
    // Every slot reads back as the files read today, empty ones served empty.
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
    // Unknown and impossible ids read as missing, not as a failure.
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
    // A second import changes nothing and writes nothing.
    const before = vault.writes.count;
    await repository.importSecrets();
    expect(vault.writes.count).toBe(before);
    // The import's bound is exact, commas and the kept damaged entry
    // included: the same files import under a bound of the document's
    // encoded size, and not under one byte less.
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
    // Empty values are never held.
    expect(vault.document()?.servers[HTTP]).not.toHaveProperty(
      'definition/headers/X-Empty',
    );
    // Re-saving the projection keeps every reference and changes nothing.
    const writes = vault.writes.count;
    const view = await repository.loadServerView(HTTP);
    await repository.saveServer(view.server);
    expect(vault.writes.count).toBe(writes);
    expect(entry()).toEqual({ value: 'Bearer header', destination });
    // A new value replaces the entry, in the document as in the file.
    await repository.saveServer(
      httpServer('https://mcp.example.test/', 'Bearer rotated'),
    );
    expect(entry()).toEqual({ value: 'Bearer rotated', destination });
    expect((await fileOf(HTTP)).definition.headers?.Authorization).toBe(
      'Bearer rotated',
    );
    // A kept reference to a moved server is refused; nothing changes.
    const moved = 'https://elsewhere.example.test/';
    const kept = (await repository.loadServerView(HTTP)).server;
    await expect(
      repository.saveServer({
        ...kept,
        definition: { ...kept.definition, url: moved },
      }),
    ).rejects.toMatchObject({ code: 'stored_secret_destination_changed' });
    expect(entry()).toEqual({ value: 'Bearer rotated', destination });
    // Re-entered there, the entry binds the new destination.
    await repository.saveServer(httpServer(moved, 'Bearer moved'));
    const movedDestination = daemonMcpServerSlots(await fileOf(HTTP)).find(
      ({ slot }) => slot === AUTHORIZATION,
    )?.destination;
    expect(movedDestination).not.toBe(destination);
    expect(entry()).toEqual({
      value: 'Bearer moved',
      destination: movedDestination,
    });
    // Cleared, it leaves the document.
    await repository.saveServer(httpServer(moved, ''));
    expect(entry()).toBeUndefined();
    await repository.saveServer(httpServer(moved, 'Bearer again'));
    await repository.saveServer(commandServer());
    // A delete drops the server's entry and keeps every other one.
    await repository.deleteServer(HTTP);
    expect(vault.document()?.servers[HTTP]).toBeUndefined();
    expect(vault.document()?.servers[COMMAND]).toEqual(
      buildMcpServerSecretsDocument([await fileOf(COMMAND)]).servers[COMMAND],
    );
    // A lease lost while the save reads the document stops it before its
    // first write: neither the document nor the file changes.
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
    // The file's header rewritten out of band (main's fallback writers, an
    // older build, or a save whose vault write failed), all else as saved.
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
    // Cleared in the file: every value reads back as the files hold it,
    // never the document's stale entry, and the read drops that entry.
    writeAuthorization('');
    expect(await readBack(ownedReader(), HTTP)).toEqual(
      await readBack(filesReader(), HTTP),
    );
    expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
      status: 'ok',
      value: '',
    });
    expect(entry()).toBeUndefined();
    // A non-empty file value always wins, and the read folds it in.
    writeAuthorization('Bearer file');
    expect((await readBack(ownedReader(), HTTP)).get(AUTHORIZATION)).toEqual({
      status: 'ok',
      value: 'Bearer file',
    });
    expect(entry()).toEqual({ value: 'Bearer file', destination });
    // A kept reference to the cleared value is refused as without the
    // document, never resolved to the stale entry.
    writeAuthorization('');
    await expect(
      repository.saveServer(
        httpServer('https://mcp.example.test/', {
          kind: 'stored-secret',
          ref: storedSecretRef('mcp.server', HTTP, AUTHORIZATION),
        }),
      ),
    ).rejects.toMatchObject({ code: 'stored_secret_unknown' });
    // The refused save changes nothing; the next import drops the stale entry.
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
    // Structure reads never touch the vault.
    await expect(repository.loadServerView(HTTP)).resolves.toMatchObject({
      server: { definition: { id: HTTP } },
    });
    await expect(repository.loadIndexWithUrlBackfill()).resolves.toMatchObject({
      servers: [{ id: HTTP }, { id: COMMAND }],
    });
    // Until the strip (CAN-10581 M-1c-1), value reads serve the files'
    // values, as before the vault, and warn once per read.
    await expect(repository.readServerWithSecrets(HTTP)).resolves.toEqual(
      await repository.readServerForMutation(HTTP),
    );
    expect(await readBack(ownedReader(), HTTP)).toEqual(
      await readBack(filesReader(), HTTP),
    );
    expect(warnings).toEqual([SERVED_FROM_FILES, SERVED_FROM_FILES]);
    warnings.length = 0;
    // An absent server needs no document.
    const reads = vault.reads.count;
    await expect(repository.readServerWithSecrets(ORPHAN)).resolves.toBe(
      undefined,
    );
    expect(vault.reads.count).toBe(reads);
    expect(warnings).toEqual([]);
    // A save and a delete still land on the files; the document is left
    // as it was rather than replaced unread.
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
    // Nor does the import, which skips quietly.
    await repository.importSecrets();
    vault.faults.read = false;
    expect(vault.document()).toEqual(held);
    expect(warnings).toEqual([
      'MCP server secrets were not updated: the vault document could not be read',
      'MCP server secrets were not updated: the vault document could not be read',
    ]);
    // The next value read, the vault readable again, folds the file in.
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
    // A failed write never fails the save, and the next import folds it in.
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
    // A server's warning never carries a value.
    expect(JSON.stringify(warnings)).not.toMatch(/Bearer/);
  });

  it('reads the document once per execution read, and serves the files from one it cannot decode, never the client secret', async () => {
    await repository.saveServer(httpServer());
    await repository.saveServer(commandServer());
    // A legacy file's OAuth client secret, as an older build left it: a
    // save refuses a non-empty one.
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
    // Another server's reference under this record reads as missing.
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
    // Healthy: two servers, one document read, the same values.
    const reads = vault.reads.count;
    expect(await ownedReader().read(bindings, signal)).toEqual(expected);
    expect(vault.reads.count).toBe(reads + 1);
    // A document it can't decode serves the files and is left as it is.
    vault.corrupt();
    const writes = vault.writes.count;
    expect(await ownedReader().read(bindings, signal)).toEqual(expected);
    await expect(repository.readServerWithSecrets(HTTP)).resolves.toEqual(
      await repository.readServerForMutation(HTTP),
    );
    expect(vault.writes.count).toBe(writes);
    expect(warnings).toEqual([SERVED_FROM_FILES, SERVED_FROM_FILES]);
    // A warning never carries a value.
    expect(JSON.stringify(warnings)).not.toMatch(/Bearer|token-value|legacy/);
  });

  it('keeps a document over the bound unwritten on a save and the import, the files keeping every value', async () => {
    await repository.saveServer(httpServer());
    // A damaged file keeps its entry.
    writeFileSync(repository.serverPath(DAMAGED), '{"version":1,');
    const damagedEntry = {
      [AUTHORIZATION]: { value: 'kept', destination: 'd' },
    };
    vault.put({
      version: 1,
      servers: { ...vault.document()?.servers, [DAMAGED]: damagedEntry },
    });
    // Deleted while the document can't be read, the server's entry stays.
    vault.faults.read = true;
    await repository.deleteServer(HTTP);
    vault.faults.read = false;
    const held = vault.document();
    expect(held?.servers[HTTP]).toBeDefined();
    const writes = vault.writes.count;
    // Within the save limits, but every slot's destination repeats the
    // config's 1 MiB of arguments: tens of MiB encoded.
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
    // The save lands on the file; the document is left as it was.
    expect((await fileOf(COMMAND)).configs[0]?.envVars).toEqual(envVars);
    expect(vault.document()).toEqual(held);
    expect(warnings).toEqual([
      'MCP server secrets were not updated: the vault document could not be read',
      'MCP server secrets could not be written to the vault',
    ]);
    // Stopped as it reaches the bound, the import writes nothing.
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
    // On restart the import stops at the bound and imports nothing, but the
    // deleted server's entry still leaves; the damaged file's stays.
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
    // With nothing left to drop, the next import writes nothing.
    await repository.importSecrets();
    expect(warnings.at(-1)).toBe(
      'MCP server secrets were not imported: they exceed the vault document bound',
    );
    expect(vault.writes.count).toBe(writes + 1);
    // Every value still reads back as the files hold it; the read's own
    // entry is over the bound, so it warns and writes nothing.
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
    // An entry this read never touches, so the bound is far above any one
    // server's entry.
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
    // A few bytes of room: the new value's entry fits the bound alone, but
    // the cleared header frees far less than it needs.
    const bounded = memoryVault(size + 8);
    bounded.put(saved);
    const refused: string[] = [];
    const batched = new McpServerDiskRepository(root, {
      secrets: bounded.store,
      warn: (message): void => {
        refused.push(message);
      },
    });
    // Both files rewritten out of band, as main's fallback writers do.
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
    // Every value reads back as the files hold it.
    expect(await reader.read(bindings, signal)).toEqual(
      await filesReader().read(bindings, signal),
    );
    // The cleared header leaves the document; the new value, with no room,
    // is skipped and warned about, and the command's entry is kept.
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
    // The next read has nothing it can write.
    await reader.read(bindings, signal);
    expect(bounded.writes.count).toBe(1);
    expect(JSON.stringify(refused)).not.toMatch(/Bearer|xxxx/);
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

// CAN-10593 (L-3): main's Linear read comes from core-daemon's q-10 read
// only, and the pipeline binding from its presence read, so the key crosses
// only for the run.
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
    jest.dontMock('../../canopy-runtime/daemon-linear-token-route');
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
  });
});
