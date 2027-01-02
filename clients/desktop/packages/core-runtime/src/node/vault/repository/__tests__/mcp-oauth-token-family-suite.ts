import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  CATALOG_GRANTS,
  CORE_INTEGRATION_MCP_OAUTH_GRANT,
  VAULT_SEED_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { createFakeSecretProtection } from '../../../../platform/testing/fake-secret-protection';
import {
  McpServerDiskRepository,
  McpServerProbeService,
  McpServerSecretsUnavailableError,
} from '../../../catalog/mcp-servers';
import { MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR } from '../../../execution-secrets/errors';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import { CanopyOperationError } from '../../../../runtime/errors';
import type {
  VaultFamilyRecoveryWriter,
  VaultPutOutcome,
  VaultPutRequest,
  VaultRepository,
} from '../../../../vault/contracts';
import {
  McpOAuthAttachUnavailableError,
  McpOAuthStatusUnavailableError,
  createMcpOAuthDaemonCustody,
  McpOAuthPluginServerRefusedError,
  createMcpOAuthIntegrationModule,
  type McpOAuthPluginServerResolution,
  type McpOAuthDaemonEvent,
  type McpOAuthDaemonProbes,
  type McpOAuthDeviceVerifyOutcome,
  type McpOAuthIntegrationDevices,
  McpOAuthTokenAuthority,
  McpOAuthTokenClient,
  McpOAuthTokenDocumentTooLargeError,
  McpOAuthTokenStoreUnavailableError,
  McpOAuthUpstreamMismatchError,
  createMcpOAuthTokenLegacyGeneration,
  createMcpOAuthTokenVaultFamily,
  mcpOAuthAttachReadsStore,
  mcpOAuthTokenLegacyPaths,
  type McpOAuthTokenDocument,
  type McpOAuthTokenRecord,
  type McpOAuthTokenVaultFamily,
} from '../../../mcp-oauth';
import { mcpHttpOAuthProbeCacheKey } from '../../../mcp-oauth/oauth-probe';
import type { IntegrationCredentialFamily } from '../../credential-module';
import { vaultFamilyExecutionReadServed } from '../../execution-read-module';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE,
  MCP_OAUTH_TOKENS_FAMILY_ROW,
  servedVaultFamilySeed,
  vaultFamilyJournalSlot,
  type DaemonVaultFamilyRow,
} from '../../families';
import { createVaultFamilySeedModule } from '../../family-seed-module';
import { openVaultReadRepository } from '../read-repository';
import {
  storeFixtureClock,
  storeFolder,
  type StoreFolder,
} from './store-fixtures';
import type { McpOAuthStatusFacts } from '../../../mcp-oauth';

const identity = { brandId: 'canopy', build: 'development' };
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const SERVER = '11111111-2222-4333-8444-555555555555';
const PLUGIN = '0123456789abcdef0123456789abcdef';
const UPSTREAM = 'https://mcp.example.test/mcp';
const [T1, T2, T3] = [1, 2, 3].map((day) => `2026-12-0${day}T00:00:00.000Z`);
const LATER = '2999-01-01T00:00:00.000Z';
const OTHER_REVISION = 'f'.repeat(64);
const caller: CanopyCallerDescriptor = {
  principalId: 'local-user',
  clientInstanceId: 'desktop-peer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [
    VAULT_SEED_GRANT,
    CORE_INTEGRATION_MCP_OAUTH_GRANT,
    CATALOG_GRANTS.write,
  ],
};
const key = (configId: string, serverId = SERVER): string =>
  `${serverId}:${configId}`;

function record(
  configId: string,
  accessToken: string,
  updatedAt = T1,
  serverId = SERVER,
): McpOAuthTokenRecord {
  return {
    serverId,
    configId,
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    upstreamUrl: UPSTREAM,
    tokenType: 'Bearer',
    updatedAt: updatedAt ?? '',
  };
}
const signedOut = (at = T1): object => ({ tombstone: true, at });
const file = (records: Record<string, unknown>): string =>
  JSON.stringify({ version: 1, records });
const one = (configId: string, accessToken = `tok-${configId}`): string =>
  file({ [key(configId)]: record(configId, accessToken) });

async function answer(
  call: Promise<unknown>,
  errors?: CanopyOperationError[],
): Promise<unknown> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    errors?.push(error);
    const { code, details, message } = error.payload;
    return code?.split('.').at(-1) ?? details ?? message;
  }
}

interface Vault {
  readonly options: Parameters<typeof createMcpOAuthTokenVaultFamily>[0] & {
    readonly row: DaemonVaultFamilyRow;
  };
  readonly repository: VaultRepository;
  readonly root: string;
  readonly kit: ReturnType<typeof createFakeSecretProtection>;
  readonly hooks: {
    legacyFile: string | null | Error;
    put?: (request: VaultPutRequest) => Promise<VaultPutOutcome> | undefined;
    onPut?: () => void;
    hold?: () => Promise<void>;
    generation?: () => unknown;
    lastCommitted?: VaultFamilyRecoveryWriter['readLastCommitted'];
  };
  refresh(): Promise<void>;
  reopen(): Promise<Vault>;
  dispose(): void;
}

async function openVault(
  state: DaemonVaultFamilyRow['state'] = 'active',
  dir: StoreFolder = storeFolder(),
  kit = createFakeSecretProtection({ backend: 'macos_keychain' }),
): Promise<Vault> {
  const store = await dir.opened();
  const hooks: Vault['hooks'] = { legacyFile: null };
  const opened = await openVaultReadRepository({
    store,
    slots: kit.port,
    signal: new AbortController().signal,
    clock: storeFixtureClock,
    holdPut: () => hooks.hold?.() ?? Promise.resolve(),
  });
  if (opened.kind !== 'opened') throw new Error('Initialization refused');
  const { vault } = opened;
  const row = { ...MCP_OAUTH_TOKENS_FAMILY_ROW, state };
  const journal = vault.openFamilyJournal(row.family);
  if (!journal) throw new Error('No custody journal');
  const inner = vault.writer(row.family);
  const writer: VaultFamilyRecoveryWriter = {
    family: inner.family,
    put: (request) => {
      hooks.onPut?.();
      return hooks.put?.(request) ?? inner.put(request);
    },
    delete: (request) => inner.delete(request),
    readLastCommitted: (ref) =>
      hooks.lastCommitted?.(ref) ?? inner.readLastCommitted(ref),
  };
  const close = (): void => {
    vault.dispose();
    store.close();
  };
  return {
    options: {
      row,
      identity,
      repository: () => Promise.resolve(vault.repository),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      writer: () => Promise.resolve(writer),
      journal: () => Promise.resolve(journal),
      legacyGeneration: async () => {
        await hooks.generation?.();
        const { legacyFile } = hooks;
        if (legacyFile instanceof Error) throw legacyFile;
        return legacyFile === null ? null : sha256(legacyFile);
      },
    },
    repository: vault.repository,
    root: dir.root,
    kit,
    hooks,
    refresh: () => vault.refresh(),
    reopen: () => {
      close();
      return openVault(state, dir, kit);
    },
    dispose: () => {
      close();
      dir.remove();
    },
  };
}

function seed(
  vault: Vault,
  family: IntegrationCredentialFamily,
  text: string,
  legacyFile: string | null | Error = `cipher:${text}`,
): Promise<unknown> {
  vault.hooks.legacyFile = legacyFile;
  const module = createVaultFamilySeedModule({ identity, families: [family] });
  return answer(
    createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    }).instruction(
      'core.vault.family.seed',
      {
        family: 'mcp-oauth-tokens',
        ifAbsent: true,
        generation: sha256(`cipher:${text}`),
        material: text,
      },
      { caller },
    ),
  );
}

const definitionOf = (
  overrides: Partial<McpServerDefinitionData> = {},
): McpServerDefinitionData => ({
  id: SERVER,
  name: 'Example',
  description: '',
  type: 'http',
  url: UPSTREAM,
  createdAt: LATER,
  updatedAt: LATER,
  ...overrides,
});
const configOf = (
  id: string,
  overrides: Partial<McpServerConfigData> = {},
): McpServerConfigData => ({
  id,
  name: id,
  description: '',
  enabled: true,
  envVars: {},
  extraArgs: [],
  extraHeaders: {},
  createdAt: LATER,
  updatedAt: LATER,
  ...overrides,
});
const statusOf = (
  configId: string,
): Parameters<
  NonNullable<ReturnType<typeof createMcpOAuthDaemonCustody>>['statusFor']
>[0][number] => ({
  serverId: SERVER,
  configId,
  binding: {
    upstreamUrl: UPSTREAM,
    clientIdConfigured: false,
    tokenUrlConfigured: false,
  },
});
const visit = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    httpRequest(
      { host: '127.0.0.1', port, path, headers, agent: false },
      (response) => {
        let body = '';
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        response.on('end', () =>
          resolve({ status: response.statusCode, body }),
        );
      },
    )
      .on('error', reject)
      .end();
  });
async function takePort(): Promise<{ port: number; free(): Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('No port');
  return {
    port: address.port,
    free: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
const READY: McpOAuthDeviceVerifyOutcome = {
  status: 'ready',
  tools: ['t'],
  usedAuthorization: true,
};

export function registerMcpOAuthTokenFamilySuite(): void {
  describe('MCP sign-in token vault family', () => {
    let v: Vault;
    let family: McpOAuthTokenVaultFamily;
    const use = (vault: Vault): void => {
      v = vault;
      family = createMcpOAuthTokenVaultFamily(v.options);
    };
    beforeEach(async () => use(await openVault()));
    afterEach(() => v.dispose());

    const authority = (): McpOAuthTokenAuthority =>
      new McpOAuthTokenAuthority({ document: family.document });
    const tokens = async (): Promise<Record<string, string>> => {
      const { document } = await family.document.read();
      return Object.fromEntries(
        Object.entries(document?.records ?? {}).map(([name, entry]) => [
          name.split(':')[1] ?? '',
          'tombstone' in entry ? 'signed out' : entry.accessToken,
        ]),
      );
    };
    const entries = async (): Promise<string[]> =>
      (await v.repository.list())
        .filter((entry) => entry.family === MCP_OAUTH_TOKENS_FAMILY_ROW.family)
        .map((entry) => entry.state);
    const outage = (call: Promise<unknown>): Promise<void> =>
      expect(call).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);

    it("imports an older version's sign-ins one by one: the newer copy wins, a sign-out counts, and a repeat changes nothing", async () => {
      const plugin = key('p', PLUGIN);
      expect(
        await seed(
          v,
          family,
          file({
            [key('a')]: record('a', 'a-old'),
            [key('b')]: record('b', 'b-kept', T2),
            [key('c')]: signedOut(T3),
            [key('d')]: record('d', 'd-old'),
            [key('e')]: signedOut(),
            [key('g')]: record('g', 'g-kept'),
          }),
        ),
      ).toMatchObject({ outcome: 'committed', skipped: [] });
      const second = file({
        [key('a')]: record('a', 'a-new', T2),
        [key('b')]: record('b', 'b-older'),
        [key('c')]: record('c', 'c-older', T2),
        [key('d')]: signedOut(T2),
        [key('e')]: record('e', 'e-new', T2),
        [plugin]: record('p', 'p-new', T1, PLUGIN),
        [key('g')]: record('g', 'g-same-time'),
      });
      expect(await seed(v, family, second)).toEqual({
        family: 'mcp-oauth-tokens',
        outcome: 'committed',
        imported: [key('a'), key('d'), key('e'), plugin],
        skipped: [
          { key: key('b'), reason: 'notNewer' },
          { key: key('c'), reason: 'cleared' },
          { key: key('g'), reason: 'notNewer' },
        ],
      });
      const merged = {
        a: 'a-new',
        b: 'b-kept',
        c: 'signed out',
        d: 'signed out',
        e: 'e-new',
        g: 'g-kept',
        p: 'p-new',
      };
      expect(await tokens()).toEqual(merged);
      const { revision } = await family.document.read();
      expect(await seed(v, family, second)).toMatchObject({
        outcome: 'unchanged',
        imported: [],
      });
      expect((await family.document.read()).revision).toBe(revision);
      expect(await authority().clear(PLUGIN, 'p')).toBe(true);
      expect(await seed(v, family, second)).toMatchObject({
        outcome: 'unchanged',
      });
      for (const invalid of [
        'not json',
        JSON.stringify({ version: 2, records: {} }),
        file({ [key('x')]: record('y', 'mismatched', T3) }),
        `{"version":1,"records":{"__proto__":${JSON.stringify(signedOut(T3))}}}`,
        file({ [key('k'.repeat(1024))]: signedOut(T3) }),
      ])
        expect(await seed(v, family, invalid)).toBe('seedRefused');
      expect(await tokens()).toEqual({ ...merged, p: 'signed out' });
    });

    it('imports nothing from a token file that changed since it was read, or that cannot be read', async () => {
      const text = one('a');
      const unreadable = new Error('EACCES');
      for (const [found, expected] of [
        ['cipher:another file', 'staleGeneration'],
        [null, 'staleGeneration'],
        [unreadable, 'storageUnavailable'],
      ] as const)
        expect(await seed(v, family, text, found)).toBe(expected);
      for (const check of [2, 3])
        for (const [found, expected] of [
          ['cipher:rewritten', 'staleGeneration'],
          [unreadable, 'storageUnavailable'],
        ] as const) {
          let checks = 0;
          v.hooks.generation = (): void => {
            checks += 1;
            if (checks === check) v.hooks.legacyFile = found;
          };
          expect(await seed(v, family, text)).toBe(expected);
        }
      expect(await entries()).toEqual([]);
    });

    it('refuses a file, a sign-in or a merge larger than the store holds, and keeps what it has', async () => {
      const big = (configId: string, size: number): McpOAuthTokenRecord => ({
        ...record(configId, 'big'),
        lastError: 'x'.repeat(size),
      });
      const text = (configId: string, size: number): string =>
        file({ [key(configId)]: big(configId, size) });
      expect(await seed(v, family, text('huge', 900_000))).toBe('tooLarge');
      const huge = { ...big('huge', 900_000), revision: 'r' };
      await expect(
        family.document.write(
          { version: 1, records: { [key('huge')]: huge } },
          null,
        ),
      ).rejects.toBeInstanceOf(McpOAuthTokenDocumentTooLargeError);
      expect(await seed(v, family, text('one', 500_000))).toMatchObject({
        outcome: 'committed',
      });
      expect(await seed(v, family, text('two', 500_000))).toBe('seedRefused');
      expect(Object.keys(await tokens())).toEqual(['one']);
    });

    it('rotates an expired token once for concurrent readers and refuses a stale save', async (): Promise<void> => {
      const left = authority();
      await left.open();
      const expired = {
        ...record('a', 'tok-2', T2),
        expiresAt: '2000-01-01T00:00:00Z',
        clientId: 'client',
        tokenUrl: 'https://auth.example.test/token',
        tokenUrlRequiresPublicAddress: false,
      };
      await left.save(expired);
      const sent: (string | null)[] = [];
      const client = new McpOAuthTokenClient({
        authority: left,
        transport: {
          post: (_url, { body }): Promise<Response> => {
            sent.push(body.get('refresh_token'));
            return Promise.resolve(
              Response.json({
                access_token: 'rotated',
                refresh_token: 'next',
                expires_in: 3600,
              }),
            );
          },
          postPinned: (): Promise<Response> =>
            Promise.reject(new Error('Unexpected pinned request')),
          resolvePublicAddresses: (): Promise<never[]> => Promise.resolve([]),
        },
      });
      const access = (): Promise<string | null> =>
        client.getValidAccessToken(definitionOf(), configOf('a'));
      await expect(Promise.all([access(), access()])).resolves.toEqual([
        'rotated',
        'rotated',
      ]);
      await expect(
        left.save(expired, { expected: expired }),
      ).resolves.toBeUndefined();
      await expect(access()).resolves.toBe('rotated');
      expect(sent).toEqual(['refresh-tok-2']);
      await expect(left.read(SERVER, 'a')).resolves.toMatchObject({
        accessToken: 'rotated',
        refreshToken: 'next',
      });
    });

    it('keeps every sign-in when saves and an import overlap', async () => {
      const [left, right] = [authority(), authority()];
      await left.open();
      await right.open();
      await left.save(record('left', 'l'));
      await right.save(record('right', 'r'));
      expect(await tokens()).toEqual({ left: 'l', right: 'r' });
      expect(await left.read(SERVER, 'right')).toMatchObject({
        accessToken: 'r',
      });
      let saving: Promise<unknown> | undefined;
      v.hooks.hold = (): Promise<void> => {
        delete v.hooks.hold;
        saving = left.save(record('during-write', 'w'));
        return new Promise((resolve) => {
          setImmediate(resolve);
        });
      };
      v.hooks.generation = async (): Promise<void> => {
        delete v.hooks.generation;
        await right.save(record('during-import', 'i'));
      };
      expect(await seed(v, family, one('seeded', 's'))).toMatchObject({
        outcome: 'committed',
      });
      await saving;
      expect(await tokens()).toEqual({
        left: 'l',
        right: 'r',
        seeded: 's',
        'during-write': 'w',
        'during-import': 'i',
      });
    });

    it('writes only over the copy it read, and not at all once the sign-in was cancelled', async () => {
      const { document: port } = family;
      const holding = (token: string): McpOAuthTokenDocument => ({
        version: 1,
        records: { [key('a')]: { ...record('a', token), revision: token } },
      });
      expect(await port.write(holding('no'), null, () => false)).toEqual({
        kind: 'refused',
      });
      const before = await port.read();
      await expect(
        authority().save(record('a', 'no'), {
          fence: { admit: (): boolean => false },
        }),
      ).resolves.toBeUndefined();
      expect(await port.read()).toEqual(before);
      expect(await tokens()).toEqual({});
      const order: string[] = [];
      v.hooks.onPut = (): void => {
        order.push('written');
      };
      const first = await port.write(holding('first'), null, () => {
        order.push('checked');
        queueMicrotask(() => order.push('cancelled later'));
        return true;
      });
      expect(order).toEqual(['checked', 'written', 'cancelled later']);
      if (first.kind !== 'committed') throw new Error(first.kind);
      for (const stale of [null, 'not-a-revision'])
        expect(await port.write(holding('second'), stale)).toEqual({
          kind: 'revision_conflict',
        });
      expect(await port.write(holding('second'), first.revision)).toMatchObject(
        { kind: 'committed' },
      );
      expect(await port.write(holding('late'), first.revision)).toEqual({
        kind: 'revision_conflict',
      });
      expect(await tokens()).toEqual({ a: 'second' });
    });

    it('reports a storage failure instead of answering signed out', async () => {
      const held = authority();
      v.kit.inject({ kind: 'locked' });
      await v.refresh();
      await outage(family.document.read());
      v.kit.clearFaults();
      await v.refresh();
      expect(await tokens()).toEqual({});
      await held.save(record('a', 'kept'));
      for (const [put, expected] of [
        [
          (): Promise<VaultPutOutcome> =>
            Promise.resolve({ kind: 'blocked', reason: 'locked' }),
          'storageUnavailable',
        ],
        [
          (): Promise<VaultPutOutcome> =>
            Promise.reject(new Error('storage fault')),
          'seedRefused',
        ],
      ] as const) {
        v.hooks.put = put;
        await outage(held.save(record('a', 'lost', T2)));
        expect(await seed(v, family, one('b'))).toBe(expected);
      }
      delete v.hooks.put;
      expect(await tokens()).toEqual({ a: 'kept' });
      v.kit.inject({ kind: 'locked' });
      await v.refresh();
      await outage(family.document.read());
      await outage(authority().read(SERVER, 'a'));
      v.kit.clearFaults();
      await v.refresh();
      expect(await tokens()).toEqual({ a: 'kept' });
      await unreadableStore();
      await outage(authority().read(SERVER, 'a'));
      expect(await seed(v, family, one('b'))).toBe('storageUnavailable');
    });
    const unreadableStore = async (): Promise<void> => {
      v.hooks.put = (request): undefined => {
        request.material.fill(0x20);
        request.material.set(Buffer.from('{"version":9,"records":{}}'));
      };
      const { revision } = await family.document.read();
      await family.document.write({ version: 1, records: {} }, revision);
      delete v.hooks.put;
    };

    it.each([
      ['the first sign-in', 'the daemon keeps running', false, false],
      ['the first sign-in', 'the daemon restarts', false, true],
      ['a later sign-in', 'the daemon keeps running', true, false],
      ['a later sign-in', 'the daemon restarts', true, true],
    ])(
      'loses only %s when its write never finished, and works again after %s',
      async (_what, _then, later, restart) => {
        if (later) await authority().save(record('a', 'kept'));
        v.hooks.hold = (): Promise<void> =>
          Promise.reject(new Error('disk full'));
        await outage(authority().save(record('b', 'lost')));
        delete v.hooks.hold;
        if (restart) use(await v.reopen());
        const kept = later ? { a: 'kept' } : {};
        expect(await tokens()).toEqual(kept);
        await authority().save(record('c', 'next'));
        expect(await seed(v, family, one('s', 'seeded'))).toMatchObject({
          outcome: 'committed',
        });
        expect(await tokens()).toEqual({ ...kept, c: 'next', s: 'seeded' });
        expect(await entries()).toEqual(['available']);
      },
    );

    it('reports a failure while it cannot tell which copy was last saved', async () => {
      await authority().save(record('a', 'kept'));
      v.hooks.hold = (): Promise<void> =>
        Promise.reject(new Error('disk full'));
      await outage(authority().save(record('b', 'lost')));
      delete v.hooks.hold;
      const writer = await v.options.writer();
      const [entry] = (await v.repository.list()).filter(
        ({ family: name }) => name === 'mcp-oauth-tokens',
      );
      if (!entry) throw new Error('No entry');
      const last = await writer.readLastCommitted(entry.ref);
      if (last.kind !== 'available') throw new Error(last.kind);
      for (const found of [
        { kind: 'unconfirmed' },
        { kind: 'blocked', reason: 'corrupt' },
        { kind: 'open' },
        { ...last, pendingIntent: 'another write' },
      ] as const) {
        v.hooks.lastCommitted = (): Promise<typeof found> =>
          Promise.resolve(found);
        await outage(family.document.read());
        await outage(authority().save(record('c', 'lost')));
      }
      delete v.hooks.lastCommitted;
      expect(await tokens()).toEqual({ a: 'kept' });
    });

    it('never puts a token in a log, an error, a result or a file in plain text', async () => {
      const seen: unknown[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
        (method) =>
          jest
            .spyOn(console, method)
            .mockImplementation((...args: unknown[]) => seen.push(args)),
      );
      let stored: string[];
      try {
        const caught = (call: Promise<unknown>): Promise<unknown> =>
          call.catch((error: unknown) => error);
        const text = one('s', 'tok-secret-access');
        const raw = createVaultFamilySeedModule({
          identity,
          families: [family],
        });
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: raw.definitions,
          handlers: raw.handlers,
        });
        v.hooks.legacyFile = `cipher:${text}`;
        for (const [generation, material] of [
          [sha256(`cipher:${text}`), text],
          [sha256('cipher:other'), text],
          [sha256(`cipher:${text}`), `${text}trailing`],
        ] as const)
          seen.push(
            await caught(
              dispatcher.instruction(
                'core.vault.family.seed',
                {
                  family: 'mcp-oauth-tokens',
                  ifAbsent: true,
                  generation,
                  material,
                },
                { caller },
              ),
            ),
          );
        v.hooks.put = (): Promise<VaultPutOutcome> =>
          Promise.reject(new Error('storage fault'));
        seen.push(
          await caught(authority().save(record('s', 'tok-secret-access', T2))),
          await v.repository.list(),
        );
        const files = (directory: string): string[] =>
          readdirSync(directory).flatMap((name) => {
            const path = join(directory, name);
            return statSync(path).isDirectory() ? files(path) : [path];
          });
        stored = files(v.root).map((path) => readFileSync(path, 'latin1'));
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(await tokens()).toEqual({ s: 'tok-secret-access' });
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.join()).not.toContain('tok-secret-access');
      expect(
        inspect(seen, {
          depth: Infinity,
          maxArrayLength: Infinity,
          maxStringLength: Infinity,
          showHidden: true,
        }),
      ).not.toContain('tok-secret-access');
    });

    it('answers nothing while its storage is not in service, and never imports by overwriting', async () => {
      const row = MCP_OAUTH_TOKENS_FAMILY_ROW;
      expect(row).toMatchObject({
        state: 'active',
        custody: 'owned',
        readPurposes: [MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE],
      });
      expect(DAEMON_VAULT_FAMILY_ROWS).toContain(row);
      expect(vaultFamilyJournalSlot(row)).toBe('mcp-oauth-tokens');
      expect(servedVaultFamilySeed(row)).toBe('newest-wins');
      expect(servedVaultFamilySeed({ ...row, custody: 'mirror' })).toBeNull();
      expect(vaultFamilyExecutionReadServed(row)).toBe(false);
      const text = one('a');
      v.hooks.legacyFile = `cipher:${text}`;
      expect(
        await family.authority.importIfAbsent({
          source: identity,
          legacyGeneration: sha256(`cipher:${text}`),
          material: Buffer.from(text),
        }),
      ).toEqual({ kind: 'blocked', reason: 'denied' });
      expect(await seed(v, { ...family, mergeSeed: undefined }, text)).toBe(
        'notServed',
      );
      v.dispose();
      use(await openVault('reserved'));
      await outage(family.document.read());
      await outage(authority().save(record('a', 'lost')));
      expect(await seed(v, family, text)).toBe('notServed');
      expect(await entries()).toEqual([]);
      expect(custodyOf()).toBeNull();
    });

    it('finds the token file older versions wrote, in the order they read it', async () => {
      const dataRoot = join(v.root, 'legacy');
      const paths = mcpOAuthTokenLegacyPaths({ dataRoot, environment: {} });
      const [secure = '', plain = ''] = paths;
      expect(paths).toEqual([
        join(dataRoot, 'secure-storage', 'mcp-oauth-tokens.json'),
        join(dataRoot, 'mcp-oauth-tokens.json'),
      ]);
      expect(
        mcpOAuthTokenLegacyPaths({
          dataRoot,
          environment: {
            CANOPY_DATA_DIR: '/other-data',
            CANOPY_SECURE_DATA_DIR: '/other-secure',
          },
        }),
      ).toEqual([
        join('/other-secure', 'mcp-oauth-tokens.json'),
        join('/other-data', 'mcp-oauth-tokens.json'),
      ]);
      const generation = createMcpOAuthTokenLegacyGeneration({
        identity,
        paths,
      });
      mkdirSync(join(dataRoot, 'secure-storage'), { recursive: true });
      expect(await generation(identity)).toBeNull();
      writeFileSync(plain, 'plain bytes');
      expect(await generation(identity)).toBe(sha256('plain bytes'));
      writeFileSync(secure, 'secure bytes');
      expect(await generation(identity)).toBe(sha256('secure bytes'));
      await expect(
        generation({ ...identity, build: 'stable' }),
      ).rejects.toThrow();
      rmSync(secure);
      mkdirSync(secure);
      await expect(generation(identity)).rejects.toThrow(
        'Legacy generation unavailable.',
      );
    });

    type Custody = NonNullable<ReturnType<typeof createMcpOAuthDaemonCustody>>;
    interface World {
      requirement: 'none' | 'oauth' | 'unknown';
      health?: string;
      discovers: boolean;
      handler: string | undefined;
      renamed: boolean;
      onVerify?: () => void;
      readsLeft: number;
      readError: Error;
      readonly probed: (Record<string, string> | undefined)[];
      readonly verifies: McpOAuthDeviceVerifyOutcome[];
      readonly plugins: McpOAuthPluginServerResolution[];
      keptFile?: string;
      readonly stillCurrent: boolean[];
      readonly exchanged: string[];
    }
    let world: World;
    beforeEach(() => {
      world = {
        requirement: 'none',
        discovers: false,
        handler: 'canopy',
        renamed: false,
        readsLeft: Infinity,
        readError: new McpServerSecretsUnavailableError(),
        probed: [],
        verifies: [],
        plugins: [],
        stillCurrent: [],
        exchanged: [],
      };
    });
    const devices: McpOAuthIntegrationDevices = {
      read: (serverId, configId) => {
        world.readsLeft -= 1;
        if (world.readsLeft < 0) return Promise.reject(world.readError);
        if (serverId !== SERVER || configId === 'dead')
          return Promise.resolve(null);
        return Promise.resolve({
          definition: definitionOf(
            configId === 'bad0'
              ? { oauth: { usePkce: true, callbackPort: 70_000 } }
              : {},
          ),
          config: configOf(configId, {
            ...(world.renamed && { name: 'renamed' }),
          }),
        });
      },
      withServerLock: (_serverId, act) => act(),
      handler: () => Promise.resolve(world.handler),
    };
    const probes: McpOAuthDaemonProbes = {
      healthStatus: () => world.health,
      verify: async (_serverId, _configId, _signal, isCurrent) => {
        world.onVerify?.();
        world.stillCurrent.push(await isCurrent());
        return world.verifies.shift() ?? { status: 'failed' };
      },
    };
    const noRequest = (): Promise<never> =>
      Promise.reject(new Error('No token request expected.'));
    const custodyOf = (): Custody | null =>
      createMcpOAuthDaemonCustody({
        family: v.options,
        legacyFile: () =>
          Promise.resolve(
            world.keptFile === undefined ? null : Buffer.from(world.keptFile),
          ),
        transport: {
          post: (_url, init) => {
            world.exchanged.push(String(init.body));
            return Promise.resolve(
              Response.json({ access_token: 'tok-own', token_type: 'Bearer' }),
            );
          },
          postPinned: noRequest,
          resolvePublicAddresses: () => Promise.resolve([]),
        },
        discovery: {
          resolveConfig: () =>
            world.discovers
              ? Promise.resolve({
                  authorizationUrl: 'https://auth.example.test/authorize',
                  authorizationUrlRequiresPublicAddress: false,
                  scopes: [],
                  resource: UPSTREAM,
                  clientId: 'client',
                  tokenUrl: 'https://auth.example.test/token',
                  tokenEndpointAuthMethod: 'none',
                })
              : Promise.reject(new Error('starts a sign-in')),
        },
        oauthProbe: {
          probeMcpHttpOAuthRequirement: (_url, headers) => {
            world.probed.push(headers);
            const { requirement } = world;
            return Promise.resolve({
              requirement,
              requiresOAuth: requirement === 'oauth',
              challenge: {},
            });
          },
        },
        devices,
        probes,
        configurationKey: Buffer.alloc(32, 7),
      });

    interface Daemon {
      readonly errors: CanopyOperationError[];
      readonly custody: Custody;
      readonly events: McpOAuthDaemonEvent[];
      status(
        configIds: string[],
        as?: CanopyCallerDescriptor,
      ): Promise<unknown>;
      start(params: object, idempotencyKey?: string): Promise<unknown>;
      flow(
        step: 'cancel' | 'complete' | 'wait',
        flowId: string,
      ): Promise<unknown>;
      isCurrent(configurationRevision: string): Promise<unknown>;
      verify(
        configId: string,
        configurationRevision?: string,
      ): Promise<unknown>;
      clear(configId: string): Promise<unknown>;
      adopt(
        configId: string,
        sources: readonly {
          serverId: string;
          configId: string;
          allowDiscoveredClient: boolean;
        }[],
      ): Promise<unknown>;
    }
    const device = (configId: string): object => ({
      subject: { kind: 'device', serverId: SERVER, configId },
    });
    const declared = (
      definition: McpServerDefinitionData,
      config: McpServerConfigData,
    ): object => ({ subject: { kind: 'declared', definition, config } });

    async function daemon(records?: Record<string, unknown>): Promise<Daemon> {
      const custody = custodyOf();
      if (!custody) throw new Error('Not composed');
      const events: McpOAuthDaemonEvent[] = [];
      custody.onEvent((event) => events.push(event));
      const text = file(records ?? {});
      if (records) v.hooks.legacyFile = `cipher:${text}`;
      await custody.open();
      if (records) await seed(v, custody.seedFamily, text);
      const module = createMcpOAuthIntegrationModule({
        custody,
        devices,
        probes,
        callbackPageBrand: { displayName: 'Example' },
        plugins: {
          resolve: () => {
            const plugin = world.plugins.shift();
            return plugin
              ? Promise.resolve(plugin)
              : Promise.reject(
                  new McpOAuthPluginServerRefusedError('not_found', 'Gone.'),
                );
          },
        },
      });
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions,
        handlers: module.handlers,
      });
      const errors: CanopyOperationError[] = [];
      let attempts = 0;
      return {
        errors,
        custody,
        events,
        status: (configIds, as = caller) =>
          answer(
            dispatcher.query(
              'core.integration.mcpOAuth.status.read',
              { subjects: configIds.map(statusOf) },
              { caller: as },
            ),
            errors,
          ),
        start: (params, idempotencyKey = `attempt-${(attempts += 1)}`) =>
          answer(
            dispatcher.instruction(
              'core.integration.mcpOAuth.signIn.start',
              { proxyPort: 4100, ...params },
              { caller, metadata: { idempotencyKey } },
            ),
            errors,
          ),
        flow: (step, flowId) =>
          answer(
            step === 'wait'
              ? dispatcher.query(
                  'core.integration.mcpOAuth.signIn.callback.wait',
                  { flowId },
                  { caller },
                )
              : dispatcher.instruction(
                  `core.integration.mcpOAuth.signIn.${step}`,
                  {
                    flowId,
                    ...(step === 'complete' && { callback: { held: true } }),
                  },
                  { caller },
                ),
          ),
        isCurrent: (configurationRevision) =>
          answer(
            dispatcher.query(
              'core.integration.mcpOAuth.signIn.configuration.check',
              { serverId: SERVER, configId: 'a', configurationRevision },
              { caller },
            ),
          ),
        verify: (configId, configurationRevision) =>
          answer(
            dispatcher.instruction(
              'core.catalog.mcpServer.connection.verify',
              {
                serverId: SERVER,
                configId,
                ...(configurationRevision && { configurationRevision }),
              },
              { caller },
            ),
            errors,
          ),
        clear: (configId) =>
          answer(
            dispatcher.instruction(
              'core.integration.mcpOAuth.token.clear',
              { serverId: SERVER, configId },
              { caller },
            ),
          ),
        adopt: (configId, sources) =>
          answer(
            dispatcher.instruction(
              'core.integration.mcpOAuth.pluginAlias.adopt',
              {
                definition: definitionOf({ id: PLUGIN }),
                config: configOf(configId),
                sources: [...sources],
              },
              { caller },
            ),
          ),
      };
    }
    const TOKEN_A = { ...record('a', 'tok-a'), expiresAt: LATER };
    const readToken = (
      custody: Custody,
      configId = 'a',
      upstreamUrl = UPSTREAM,
    ): Promise<string | null> =>
      custody.access.read({
        subject: { kind: 'device', serverId: SERVER, configId },
        upstreamUrl,
        signal: new AbortController().signal,
      });

    it('answers no sign-in question until the older token file is imported, then all of them', async () => {
      const text = file({ [key('a')]: TOKEN_A });
      v.hooks.legacyFile = `cipher:${text}`;
      const d = await daemon();
      const { custody } = d;
      expect(custody.gate.isOpen()).toBe(false);
      expect(d.events).toEqual([{ kind: 'resync' }]);
      for (const waiting of [
        d.status(['a']),
        d.clear('a'),
        d.start(device('a')),
      ])
        expect(await waiting).toBe('tokenStoreUnavailable');
      await expect(custody.revisionOf(SERVER, 'a')).rejects.toBeInstanceOf(
        McpOAuthStatusUnavailableError,
      );
      const attached = custody.attach(definitionOf(), configOf('a'));
      await expect(attached).rejects.toBeInstanceOf(
        McpOAuthAttachUnavailableError,
      );
      await expect(attached).rejects.toThrow('(mcp-oauth-tokens)');
      expect(await custody.legacyHeld()).toBe(false);
      await outage(readToken(custody));
      expect(await seed(v, custody.seedFamily, text)).toMatchObject({
        outcome: 'committed',
      });
      expect(custody.gate.isOpen()).toBe(true);
      expect(d.events).toHaveLength(2);
      expect(await readToken(custody)).toBe('tok-a');
      await seed(v, custody.seedFamily, one('b'));
      expect(await custody.revisionOf(SERVER, 'b')).not.toBe('missing');
    });

    it('serves after a restart without the app only while it holds everything in an older token file', async () => {
      const saved = file({
        [key('a')]: record('a', 'tok-a', T2),
        [key('b')]: signedOut(T2),
      });
      await seed(v, family, saved);
      const kept = (updated: Record<string, string>): string =>
        file(
          Object.fromEntries(
            Object.entries(updated).map(([configId, updatedAt]) => [
              key(configId),
              { serverId: SERVER, configId, updatedAt },
            ]),
          ),
        );
      for (const [keptFile, held] of [
        [kept({ a: T2, b: T1 }), true],
        [kept({ a: T3 }), false],
        [kept({ a: T2, c: T1 }), false],
        [kept({ a: 'not a date' }), false],
        ['{not json', false],
        [undefined, false],
      ] as const) {
        world.keptFile = keptFile;
        const { custody } = await daemon();
        expect([
          keptFile,
          custody.gate.isOpen(),
          await custody.legacyHeld(),
        ]).toEqual([keptFile, held, held]);
      }
      world.keptFile = kept({ a: T2 });
      await unreadableStore();
      const { custody } = await daemon();
      expect(custody.gate.isOpen()).toBe(false);
      expect(await custody.legacyHeld()).toBeNull();
    });

    it('serves at once when there is no older token file', async () => {
      const { custody } = await daemon();
      expect(custody.gate.isOpen()).toBe(true);
      expect(await custody.revisionOf(SERVER, 'a')).toBe('missing');
    });

    it('tells an authorized client which servers are signed in, without splitting a long error mid-character', async () => {
      const lastError = `${'\u{1F600}'.repeat(2047)}x\u{1F600}`;
      const d = await daemon({
        [key('a')]: TOKEN_A,
        [key('e')]: { ...record('e', 'tok-e'), lastError },
      });
      const result = await d.status(['a', 'e', 'none']);
      expect(JSON.stringify(result)).not.toContain('tok-');
      expect(result).toMatchObject({
        facts: [
          {
            hasStoredToken: true,
            revision: await d.custody.revisionOf(SERVER, 'a'),
          },
          { hasStoredToken: true, lastError: lastError.slice(0, 4095) },
          { hasStoredToken: false, revision: 'missing' },
        ],
      });
      await expect(
        d.status(['a'], { ...caller, grants: [VAULT_SEED_GRANT] }),
      ).resolves.not.toHaveProperty('facts');
      expect(d.errors).toMatchObject([
        { payload: { kind: 'permission_denied' } },
      ]);
    });

    it('sends a token only to the HTTPS server it was issued for', async () => {
      const { custody } = await daemon({ [key('a')]: TOKEN_A });
      const observed: unknown[] = [];
      const https = definitionOf({
        headers: { authorization: 'Bearer stale', 'X-Keep': '1' },
      });
      expect(
        await custody.attach(https, configOf('a'), {
          observe: (...seen) => observed.push(seen.slice(0, 2)),
        }),
      ).toEqual({
        ...https,
        headers: { 'X-Keep': '1', Authorization: 'Bearer tok-a' },
      });
      expect(observed).toEqual([[await custody.revisionOf(SERVER, 'a'), true]]);
      const plain = definitionOf({ url: 'http://mcp.example.test/mcp' });
      expect(await custody.attach(plain, configOf('a'))).toBe(plain);
      expect(
        await custody.attach(https, configOf('a', { authToken: 'pat' })),
      ).toBe(https);
      expect(await readToken(custody, 'a', `${UPSTREAM}#part`)).toBe('tok-a');
      expect(await readToken(custody, 'dead')).toBeNull();
      for (const elsewhere of ['https://old.example.test/mcp', 'not a url'])
        await expect(readToken(custody, 'a', elsewhere)).rejects.toBeInstanceOf(
          McpOAuthUpstreamMismatchError,
        );
      world.readsLeft = 0;
      await expect(readToken(custody)).rejects.toThrow();
    });

    it.each<[string, string, Partial<World>, unknown]>([
      ['needs none', 'f0', {}, { status: 'completed', probe: 'none' }],
      ['needs one', 'f0', { requirement: 'oauth' }, 'starts a sign-in'],
      [
        'refused the last connection',
        'f0',
        { health: 'needs_auth' },
        'starts a sign-in',
      ],
      ['rejected the saved one', 'e', {}, 'starts a sign-in'],
      [
        'has a working one',
        'a',
        { requirement: 'oauth' },
        { status: 'completed', probe: 'oauth' },
      ],
      [
        'cannot be checked and has a working one',
        'a',
        { requirement: 'unknown' },
        { status: 'completed' },
      ],
    ])(
      'decides whether a server %s before it opens a sign-in',
      async (_case, configId, found, expected) => {
        Object.assign(world, found);
        const d = await daemon({
          [key('a')]: TOKEN_A,
          [key('e')]: { ...record('e', 'tok-e'), lastError: 'rejected' },
        });
        expect(await d.start(device(configId))).toEqual(expected);
      },
    );

    it('opens a sign-in page when one is needed, and checks a plugin server only when asked, without its private headers', async () => {
      const d = await daemon({ [key('a')]: TOKEN_A });
      const oauth = { usePkce: true };
      expect(
        await d.custody.flows.start({
          definition: definitionOf({ oauth }),
          config: configOf('a'),
          proxyPort: 4100,
        }),
      ).toEqual({ status: 'completed' });
      const plugin = declared(
        definitionOf({ id: PLUGIN, headers: { 'X-Plugin': 'p' }, oauth }),
        configOf('p', {
          authToken: 'private',
          extraHeaders: { 'X-Private': 'c' },
        }),
      );
      expect(await d.start(plugin)).toBe('starts a sign-in');
      expect(world.probed).toEqual([]);
      expect(await d.start({ ...plugin, preCheck: true })).toEqual({
        status: 'completed',
        probe: 'none',
      });
      expect(world.probed).toEqual([{ 'X-Plugin': 'p' }]);
      d.errors.length = 0;
      const verified = world.stillCurrent.length;
      expect(
        await d.start({ ...device('a'), preCheck: true }),
      ).not.toHaveProperty('status');
      expect(d.errors).toMatchObject([
        { payload: { kind: 'invalid_argument' } },
      ]);
      expect(world.stillCurrent).toHaveLength(verified);
      world.requirement = 'oauth';
      world.discovers = true;
      const started = await d.custody.flows.start({
        definition: definitionOf(),
        config: configOf('none'),
        proxyPort: 4100,
      });
      expect(started).toMatchObject({ status: 'started', probe: 'oauth' });
      if (started.status === 'started')
        await d.custody.flows.cancel(started.flowId);
    });

    it("signs in to a plugin's server as the plugin declares it, and says what it needs when it cannot", async () => {
      const d = await daemon();
      const plugin = {
        subject: {
          kind: 'plugin',
          marketplaceId: 'market',
          pluginName: 'plugin',
          serverName: 'server',
        },
        revision: 2,
      };
      const headers = { 'X-Plugin': 'p' };
      world.plugins.push(
        {
          kind: 'server',
          definition: definitionOf({ id: PLUGIN, headers }),
          config: configOf('p', { extraHeaders: { 'X-Private': 'c' } }),
          preCheck: { url: UPSTREAM, headers },
        },
        { kind: 'needs_environment', names: ['PLUGIN_TEAM'] },
      );
      expect(await d.start(plugin)).toEqual({
        status: 'completed',
        probe: 'none',
        probeCacheKey: mcpHttpOAuthProbeCacheKey(UPSTREAM, headers),
        server: { serverId: PLUGIN, configId: 'p' },
      });
      expect(world.probed).toEqual([headers]);
      expect(await d.start(plugin)).toEqual({
        reason: 'environment_required',
        names: ['PLUGIN_TEAM'],
      });
      expect(await d.start(plugin)).toBe('configNotFound');
    });

    it("starts an agent's sign-in only for the server settings, token and handler it saw", async () => {
      const d = await daemon({ [key('a')]: TOKEN_A });
      const seen = d.custody.configurationRevision(
        definitionOf(),
        configOf('a'),
      );
      const startDeadlineMs = Date.now() + 60_000;
      const keyed = (configurationRevision = seen): object => ({
        ...device('a'),
        startDeadlineMs,
        keyed: { configurationRevision },
      });
      expect(await d.start(keyed(), 'retry')).toBe('verificationFailed');
      world.verifies.push(READY);
      const done = { status: 'completed', completion: 'already_authorized' };
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(await d.start(keyed(), 'retry')).toEqual(done);
      world.verifies.push(READY);
      expect(await d.start(keyed(OTHER_REVISION))).toBe('configurationChanged');
      expect(
        await d.start({ ...keyed(), rejectedOAuthTokenRevision: 'stale' }),
      ).toBe('grantChanged');
      expect(await d.isCurrent(seen)).toEqual({ current: true });
      world.renamed = true;
      expect(await d.isCurrent(seen)).toEqual({ current: false });
      world.renamed = false;
      for (const [handler, refused] of [
        ['provider', 'accountHandled'],
        ['account', 'accountHandled'],
        [undefined, 'configNotFound'],
      ] as const) {
        world.handler = handler;
        expect(await d.start(keyed())).toBe(refused);
        expect(await d.isCurrent(seen)).toEqual({ current: false });
      }
      Object.assign(world, { handler: 'account', readsLeft: 0 });
      expect(await d.start(device('a'))).toBe('accountHandled');
      world.handler = 'canopy';
      for (const [readsLeft, readError, expected] of [
        [1, new McpServerSecretsUnavailableError(), 'serverSecretsUnavailable'],
        [1, new Error('disk'), 'configurationChanged'],
      ] as const) {
        Object.assign(world, { readsLeft, readError });
        expect(await d.start(keyed())).toBe(expected);
      }
      Object.assign(world, {
        readsLeft: 0,
        readError: new McpServerSecretsUnavailableError(),
      });
      expect(await d.isCurrent(seen)).toBe('serverSecretsUnavailable');
      expect(world.verifies).toEqual([READY]);
    });

    it('refuses a forced sign-in from a remote session over a working one, and an impossible callback port', async () => {
      const d = await daemon({ [key('a')]: TOKEN_A });
      expect(
        await d.start({
          ...device('a'),
          force: true,
          remote: { session: 'remote-session' },
        }),
      ).toBe('remoteRefused');
      expect(await d.start(device('bad0'))).toBe('invalidCallbackPort');
      expect(await d.start(device('dead'))).toBe('configNotFound');
    });

    describe("at a server's own callback port", () => {
      let d: Daemon;
      let port: number;
      beforeEach(async () => {
        world.discovers = true;
        d = await daemon();
        const taken = await takePort();
        ({ port } = taken);
        await taken.free();
      });
      const own = (configId = 'own', callbackPort = port): object => ({
        ...declared(
          definitionOf({ id: PLUGIN, oauth: { usePkce: true, callbackPort } }),
          configOf(configId),
        ),
        callbackListener: 'daemon',
      });
      const begun = async (
        params: object,
        listener: 'daemon' | null = 'daemon',
      ): Promise<string> => {
        const started = await d.start(params);
        expect(started).toMatchObject({ status: 'started' });
        if (
          typeof started !== 'object' ||
          started === null ||
          !('flowId' in started) ||
          typeof started.flowId !== 'string'
        )
          throw new Error('The sign-in did not start.');
        expect(Reflect.get(started, 'callbackListener') ?? null).toBe(listener);
        return started.flowId;
      };
      const back = (flowId: string): string =>
        `/oauth/callback?state=${flowId}&code=the-code`;
      const ENDED = { status: 'ended' };
      const RECEIVED = { status: 'received' };
      const expectClosed = (): Promise<void> =>
        expect(visit(port, '/')).rejects.toThrow('ECONNREFUSED');

      it('takes the code only from the page it opened, and spends it once the app confirms', async () => {
        const flowId = await begun(own());
        const waiting = d.flow('wait', flowId);
        for (const [status, path, headers] of [
          [400, back('x'.repeat(22)), {}],
          [421, back(flowId), { host: 'attacker.example.test' }],
          [403, back(flowId), { origin: 'https://attacker.example.test' }],
          [404, `/callback?state=${flowId}&code=the-code`, {}],
        ] as const)
          expect(await visit(port, path, headers)).toMatchObject({ status });
        expect(await d.flow('complete', flowId)).toMatchObject({
          success: false,
        });

        const page = visit(port, back(flowId));
        expect(await waiting).toEqual(RECEIVED);
        expect(world.exchanged).toEqual([]);
        const completed = await d.flow('complete', flowId);
        expect(completed).toMatchObject({ success: true, status: 'completed' });
        expect(world.exchanged).toHaveLength(1);
        const [exchanged] = world.exchanged;
        expect(new URLSearchParams(exchanged).get('code')).toBe('the-code');
        expect(await d.custody.revisionOf(PLUGIN, 'own')).not.toBe('missing');
        const { status, body } = await page;
        expect(status).toBe(200);
        expect(JSON.stringify([completed, body])).not.toContain('the-code');
        expect(await d.flow('wait', flowId)).toEqual(ENDED);
        await expectClosed();
      });

      it('spends no code after a cancel, frees the port, and gives it to a newer sign-in', async () => {
        const early = await begun(own());
        const waiting = d.flow('wait', early);
        await d.flow('cancel', early);
        expect(await waiting).toEqual(ENDED);
        await expectClosed();

        const late = await begun(own());
        const page = visit(port, back(late));
        expect(await d.flow('wait', late)).toEqual(RECEIVED);
        await d.flow('cancel', late);
        expect((await page).status).toBe(400);
        expect(await d.flow('complete', late)).toMatchObject({
          success: false,
        });
        expect(world.exchanged).toEqual([]);
        expect(await d.custody.revisionOf(PLUGIN, 'own')).toBe('missing');

        const older = d.flow('wait', await begun(own('one')));
        const newer = await begun(own('two'));
        expect(await older).toEqual(ENDED);
        const shown = visit(port, back(newer));
        expect(await d.flow('wait', newer)).toEqual(RECEIVED);
        await d.flow('complete', newer);
        expect((await shown).status).toBe(200);
      });

      it("opens no port for the app's own route, a remote sign-in or an app that listens itself, and names one that is taken", async () => {
        for (const params of [
          own('own', 4100),
          { ...own(), remote: { session: 'remote-session' } },
          { ...own(), callbackListener: undefined },
        ]) {
          const flowId = await begun(params, null);
          expect(await d.flow('wait', flowId)).toEqual(ENDED);
          await d.flow('cancel', flowId);
        }
        await expectClosed();
        const taken = await takePort();
        try {
          expect(await d.start(own('own', taken.port))).toContain(
            `Port ${taken.port} is already in use`,
          );
        } finally {
          await taken.free();
        }
      });
    });

    it('checks a connection against the settings it started with', async () => {
      const d = await daemon({ [key('a')]: TOKEN_A });
      const configurationRevision = d.custody.configurationRevision(
        definitionOf(),
        configOf('a'),
      );
      const rejectedOAuthTokenRevision = 'refused-token';
      world.verifies.push(
        { status: 'needs_auth', rejectedOAuthTokenRevision },
        READY,
        READY,
      );
      expect(await d.verify('a')).toEqual({
        status: 'needs_auth',
        configurationRevision,
        rejectedOAuthTokenRevision,
      });
      expect(await d.verify('a', configurationRevision)).toEqual({
        ...READY,
        configurationRevision,
      });
      world.onVerify = (): void => {
        world.renamed = true;
      };
      await d.verify('a');
      expect(world.stillCurrent).toEqual([true, true, false]);
      world.renamed = false;
      for (const failed of [
        d.verify('a', OTHER_REVISION),
        d.verify('dead'),
        d.verify('a'.repeat(512)),
      ])
        expect(await failed).toEqual({ status: 'failed' });
      d.errors.length = 0;
      const verified = world.stillCurrent.length;
      expect(await d.verify('a'.repeat(513))).not.toHaveProperty('status');
      expect(d.errors).toMatchObject([
        { payload: { kind: 'invalid_argument' } },
      ]);
      expect(world.stillCurrent).toHaveLength(verified);
    });

    it("says how to fix a server's unreadable secrets, and not to retry", async () => {
      const d = await daemon();
      const dispatcherErrors: unknown[] = [];
      world.readsLeft = 0;
      const module = createMcpOAuthIntegrationModule({
        custody: d.custody,
        devices,
        probes,
        callbackPageBrand: { displayName: 'Example' },
      });
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions,
        handlers: module.handlers,
      });
      const subject = { serverId: SERVER, configId: 'a' };
      for (const call of [
        dispatcher.instruction(
          'core.integration.mcpOAuth.signIn.start',
          { subject: { kind: 'device', ...subject }, proxyPort: 4100 },
          { caller, metadata: { idempotencyKey: 'secrets' } },
        ),
        dispatcher.instruction(
          'core.catalog.mcpServer.connection.verify',
          subject,
          { caller },
        ),
      ])
        dispatcherErrors.push(await call.catch((error: unknown) => error));
      expect(dispatcherErrors).toMatchObject(
        [
          'core.integration.mcpOAuth.serverSecretsUnavailable',
          'core.catalog.mcpServer.serverSecretsUnavailable',
        ].map((code) => ({
          payload: {
            code,
            message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
            retry: { kind: 'never' },
          },
        })),
      );
    });

    it("moves a plugin's sign-in from its old server entry, and signs one server out, telling clients", async () => {
      const d = await daemon({
        [key('a')]: TOKEN_A,
        [key('e')]: record('e', 'tok-e'),
      });
      d.events.length = 0;
      const from = (
        serverId: string,
        configId: string,
      ): {
        serverId: string;
        configId: string;
        allowDiscoveredClient: boolean;
      } => ({
        serverId,
        configId,
        allowDiscoveredClient: true,
      });
      expect(
        await d.adopt(
          'z',
          Array.from({ length: 65 }, (_, index) =>
            from(`${'s'.repeat(600)}${index}`, 'c'.repeat(600)),
          ),
        ),
      ).toEqual({});
      expect(d.events).toEqual([]);
      expect(await d.adopt('a', [from(SERVER, 'a')])).toEqual({});
      expect(await d.clear('e')).toEqual({ cleared: true });
      const revision = await d.custody.revisionOf(PLUGIN, 'a');
      expect(revision).not.toBe('missing');
      expect(
        d.events
          .map((event) => ({ ...event }))
          .sort((left, right) =>
            JSON.stringify(left) < JSON.stringify(right) ? 1 : -1,
          ),
      ).toEqual(
        [
          { serverId: PLUGIN, configId: 'a', reason: 'migrated', revision },
          {
            serverId: SERVER,
            configId: 'a',
            reason: 'migrated',
            revision: 'missing',
          },
          {
            serverId: SERVER,
            configId: 'e',
            reason: 'cleared',
            revision: 'missing',
          },
        ]
          .map((event) => ({ kind: 'changed', ...event }))
          .sort((left, right) =>
            JSON.stringify(left) < JSON.stringify(right) ? 1 : -1,
          ),
      );
      await d.custody.clearServer(SERVER);
      expect(await d.custody.revisionOf(PLUGIN, 'a')).toBe(revision);
    });

    it('shows a server as unknown, not signed out, when saved sign-ins cannot be read', async () => {
      await authority().save(TOKEN_A);
      await unreadableStore();
      const { custody } = await daemon();
      await expect(custody.statusFor([statusOf('a')])).rejects.toBeInstanceOf(
        McpOAuthStatusUnavailableError,
      );
      const servers = new McpServerDiskRepository(join(v.root, 'servers'));
      await servers.saveServer({
        definition: definitionOf({ oauth: { usePkce: true } }),
        configs: [configOf('a')],
      });
      for (const status of [undefined, 'healthy'] as const) {
        const probe = new McpServerProbeService(servers, {
          oauth: {
            attachReadsStore: mcpOAuthAttachReadsStore,
            revisionOf: (...input): Promise<string> =>
              custody.revisionOf(...input),
            statusFor: (items): Promise<readonly McpOAuthStatusFacts[]> =>
              custody.statusFor(items),
            attach: (...input): Promise<McpServerDefinitionData<string>> =>
              custody.attach(...input),
          },
        });
        if (status)
          probe.recordHealth({
            serverId: SERVER,
            configId: 'a',
            checkedAt: LATER,
            message: 'Recorded',
            status,
          });
        const shown = (await probe.listStatuses()).find(
          ({ serverId }) => serverId === SERVER,
        );
        expect(shown).toMatchObject({
          connectionStatus: 'unknown',
          configs: [{ configId: 'a', authStatus: 'unknown' }],
        });
        expect(shown?.configs[0]).not.toHaveProperty('secureStorageFailure');
      }
    });
  });
}
