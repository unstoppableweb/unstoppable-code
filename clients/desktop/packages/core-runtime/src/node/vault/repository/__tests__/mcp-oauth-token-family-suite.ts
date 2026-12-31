import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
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
import type { CanopyDispatcher } from '../../../../runtime/types';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import type {
  VaultFamilyRecoveryWriter,
  VaultPutOutcome,
  VaultPutRequest,
  VaultRepository,
} from '../../../../vault/contracts';
import {
  McpOAuthAttachUnavailableError,
  McpOAuthSignInRefusedError,
  McpOAuthStatusUnavailableError,
  createMcpOAuthDaemonCustody,
  createMcpOAuthPendingGate,
  createMcpOAuthIntegrationModule,
  type McpOAuthDaemonEvent,
  type McpOAuthDaemonProbes,
  type McpOAuthDeviceVerifyOutcome,
  type McpOAuthIntegrationDevices,
  McpOAuthPluginServerRefusedError,
  type McpOAuthPluginServerResolution,
  McpOAuthTokenAuthority,
  McpOAuthTokenClient,
  McpOAuthTokenDocumentTooLargeError,
  McpOAuthTokenStoreUnavailableError,
  McpOAuthUpstreamMismatchError,
  createMcpOAuthTokenLegacyGeneration,
  createMcpOAuthTokenVaultFamily,
  mcpOAuthAttachReadsStore,
  mcpOAuthTokenFileHeld,
  mcpOAuthTokenLegacyPaths,
  type McpOAuthTokenDocument,
  type McpOAuthTokenDocumentPort,
  type McpOAuthTokenRecord,
  type McpOAuthTokenVaultFamily,
} from '../../../mcp-oauth';
import { mcpHttpOAuthProbeCacheKey } from '../../../mcp-oauth/oauth-probe';
import type {
  IntegrationCredentialFamily,
  VaultFamilyMergeSeedResult,
} from '../../credential-module';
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

const identity = { brandId: 'canopy', build: 'development' };
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const ACTIVE: DaemonVaultFamilyRow = {
  ...MCP_OAUTH_TOKENS_FAMILY_ROW,
  state: 'active',
};
const RESERVED: DaemonVaultFamilyRow = {
  ...MCP_OAUTH_TOKENS_FAMILY_ROW,
  state: 'reserved',
};
const SERVER = '11111111-2222-4333-8444-555555555555';
const PLUGIN = '0123456789abcdef0123456789abcdef';
const UPSTREAM = 'https://mcp.example.test/mcp';
const T1 = '2026-12-01T00:00:00.000Z';
const T2 = '2026-12-02T00:00:00.000Z';
const T3 = '2026-12-03T00:00:00.000Z';
const key = (serverId: string, configId: string): string =>
  `${serverId}:${configId}`;

function record(
  configId: string,
  updatedAt: string,
  accessToken: string,
  serverId = SERVER,
): McpOAuthTokenRecord {
  return {
    serverId,
    configId,
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    upstreamUrl: UPSTREAM,
    tokenType: 'Bearer',
    updatedAt,
  };
}
const tombstone = (at: string): { tombstone: true; at: string } => ({
  tombstone: true,
  at,
});
const seedText = (records: Record<string, unknown>): string =>
  JSON.stringify({ version: 1, records });

interface Subject {
  readonly family: McpOAuthTokenVaultFamily;
  readonly repository: VaultRepository;
  readonly root: string;
  readonly legacy: { file: string | null | Error };
  readonly events: string[];
  hooks: {
    put?: (request: VaultPutRequest) => Promise<VaultPutOutcome> | undefined;
    generation?: () => Promise<void>;
    hold?: () => Promise<void>;
    lastCommitted?: (
      ref: Parameters<VaultFamilyRecoveryWriter['readLastCommitted']>[0],
      inner: VaultFamilyRecoveryWriter['readLastCommitted'],
    ) => ReturnType<VaultFamilyRecoveryWriter['readLastCommitted']>;
  };
  readonly kit: ReturnType<typeof createFakeSecretProtection>;
  refresh(): Promise<void>;
  entries(): Promise<number>;
  reopen(): Promise<Subject>;
  dispose(): void;
}

async function subject(
  options: {
    readonly row?: DaemonVaultFamilyRow;
    readonly reopen?: {
      readonly dir: StoreFolder;
      readonly kit: Subject['kit'];
    };
  } = {},
): Promise<Subject> {
  const dir = options.reopen?.dir ?? storeFolder();
  const kit =
    options.reopen?.kit ??
    createFakeSecretProtection({ backend: 'macos_keychain' });
  const store = await dir.opened();
  const hooks: Subject['hooks'] = {};
  const opened = await openVaultReadRepository({
    store,
    slots: kit.port,
    signal: new AbortController().signal,
    clock: storeFixtureClock,
    holdPut: () => hooks.hold?.() ?? Promise.resolve(),
  });
  if (opened.kind !== 'opened') throw new Error('Initialization refused');
  const reader = opened.vault;
  const row = options.row ?? ACTIVE;
  const journal = reader.openFamilyJournal(row.family);
  if (!journal) throw new Error('No custody journal');
  const legacy: Subject['legacy'] = { file: null };
  const events: string[] = [];
  const inner = reader.writer(row.family);
  const writer: VaultFamilyRecoveryWriter = {
    family: inner.family,
    put: (request) => {
      events.push('put');
      return hooks.put?.(request) ?? inner.put(request);
    },
    delete: (request) => inner.delete(request),
    readLastCommitted: (ref) =>
      hooks.lastCommitted?.(ref, (at) => inner.readLastCommitted(at)) ??
      inner.readLastCommitted(ref),
  };
  let writers = 0;
  let journals = 0;
  const family = createMcpOAuthTokenVaultFamily({
    row,
    identity,
    repository: () => Promise.resolve(reader.repository),
    probeKeyIfDue: () => reader.probeKeyIfDue(),
    writer: () =>
      ++writers === 1
        ? Promise.resolve(writer)
        : Promise.reject(new Error('The writer is issued once.')),
    journal: () =>
      ++journals === 1
        ? Promise.resolve(journal)
        : Promise.reject(new Error('The journal is issued once.')),
    legacyGeneration: async () => {
      await hooks.generation?.();
      const file = legacy.file;
      if (file instanceof Error) throw file;
      return file === null ? null : sha256(file);
    },
  });
  return {
    family,
    repository: reader.repository,
    root: dir.root,
    legacy,
    events,
    hooks,
    kit,
    refresh: () => reader.refresh(),
    entries: async () =>
      (await reader.repository.list()).filter(
        (entry) => entry.family === row.family,
      ).length,
    reopen: () => {
      reader.dispose();
      store.close();
      return subject({ row, reopen: { dir, kit } });
    },
    dispose: () => {
      reader.dispose();
      store.close();
      dir.remove();
    },
  };
}

function mergeSeed(
  target: Subject,
  text: string,
): Promise<VaultFamilyMergeSeedResult> {
  target.legacy.file = `cipher:${text}`;
  return target.family.mergeSeed({
    source: identity,
    legacyGeneration: sha256(`cipher:${text}`),
    material: Buffer.from(text, 'utf8'),
  });
}

const caller: CanopyCallerDescriptor = {
  principalId: 'local-user',
  clientInstanceId: 'desktop-peer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [VAULT_SEED_GRANT],
};

function seedOperation(
  families: readonly IntegrationCredentialFamily[],
  params: { generation: string; material: string },
): Promise<unknown> {
  const module = createVaultFamilySeedModule({ identity, families });
  return createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  }).instruction(
    'core.vault.family.seed',
    { family: 'mcp-oauth-tokens', ifAbsent: true, ...params },
    { caller },
  );
}

function seedThroughModule(target: Subject, text: string): Promise<unknown> {
  target.legacy.file = `cipher:${text}`;
  return seedOperation([target.family], {
    generation: sha256(`cipher:${text}`),
    material: text,
  });
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => new Error('Not refused.'),
    (error: unknown) => error,
  );
}

interface Gate {
  readonly reached: Promise<void>;
  pass(): Promise<void>;
  release(): void;
}

function gate(): Gate {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    pass: () => {
      reached.resolve();
      return release.promise;
    },
    release: release.resolve,
  };
}
function pauseRead(
  port: McpOAuthTokenDocumentPort,
  pause: Gate,
): McpOAuthTokenAuthority {
  let first = true;
  return new McpOAuthTokenAuthority({
    document: {
      read: async () => {
        const snapshot = await port.read();
        if (first) {
          first = false;
          await pause.pass();
        }
        return snapshot;
      },
      write: (...args) => port.write(...args),
    },
  });
}
const authorityOf = (target: Subject): McpOAuthTokenAuthority =>
  new McpOAuthTokenAuthority({ document: target.family.document });
const token = (id: string): McpOAuthTokenRecord => record(id, T1, 'tok-' + id);
const single = (id: string): string =>
  seedText({ [key(SERVER, id)]: token(id) });
const unavailableStore = (call: Promise<unknown>): Promise<void> =>
  expect(call).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);

async function document(target: Subject): Promise<McpOAuthTokenDocument> {
  const read = await target.family.document.read();
  if (!read.document) throw new Error('No document');
  return read.document;
}

function bigRecord(configId: string, size: number): McpOAuthTokenRecord {
  return { ...record(configId, T1, 'big'), lastError: 'x'.repeat(size) };
}

export function registerMcpOAuthTokenFamilySuite(): void {
  describe('MCP sign-in token vault family (CAN-10812 S2-1)', () => {
    it('restricts token reads to the authority and refuses reserved and unguarded imports', async () => {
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
      expect(vaultFamilyExecutionReadServed(ACTIVE)).toBe(false);
      const text = single('a');
      const reserved = await subject({ row: RESERVED });
      try {
        const port = reserved.family.document;
        await unavailableStore(port.read());
        await unavailableStore(
          port.write({ version: 1, records: {} }, null, () => true),
        );
        expect(await mergeSeed(reserved, text)).toEqual({
          kind: 'blocked',
          reason: 'denied',
        });
        expect(await refusal(seedThroughModule(reserved, text))).toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: 'core.vault.family.notServed',
          },
        });
        expect(await reserved.entries()).toBe(0);
        expect(reserved.events).toEqual([]);
      } finally {
        reserved.dispose();
      }
      const t = await subject();
      try {
        t.legacy.file = 'cipher:' + text;
        const generation = sha256(t.legacy.file);
        expect(
          await t.family.authority.importIfAbsent({
            source: identity,
            legacyGeneration: generation,
            material: Buffer.from(text),
          }),
        ).toEqual({ kind: 'blocked', reason: 'denied' });
        const unguarded = { ...t.family, mergeSeed: undefined };
        expect(
          await refusal(
            seedOperation([unguarded], { generation, material: text }),
          ),
        ).toMatchObject({ payload: { code: 'core.vault.family.notServed' } });
        expect(await t.entries()).toBe(0);
      } finally {
        t.dispose();
      }
    });

    it('merges a seed per record: the newer entry wins, tombstones count both ways, a plugin key survives, and a repeat writes nothing', async () => {
      const target = await subject();
      try {
        const A = key(SERVER, 'a');
        const B = key(SERVER, 'b');
        const C = key(SERVER, 'c');
        const D = key(SERVER, 'd');
        const E = key(SERVER, 'e');
        const F = key(PLUGIN, 'default');
        const G = key(SERVER, 'g');
        await expect(
          seedThroughModule(
            target,
            seedText({
              [A]: record('a', T1, 'tok-a-old'),
              [B]: record('b', T2, 'tok-b-vault'),
              [C]: tombstone(T3),
              [D]: record('d', T1, 'tok-d-old'),
              [E]: tombstone(T1),
              [G]: record('g', T1, 'tok-g-vault'),
            }),
          ),
        ).resolves.toEqual({
          family: 'mcp-oauth-tokens',
          outcome: 'committed',
          imported: [A, B, C, D, E, G],
          skipped: [],
        });
        const second = seedText({
          [A]: record('a', T2, 'tok-a-new'),
          [B]: record('b', T1, 'tok-b-seed'),
          [C]: record('c', T2, 'tok-c-seed'),
          [D]: tombstone(T2),
          [E]: record('e', T2, 'tok-e-new'),
          [F]: record('default', T1, 'tok-plugin', PLUGIN),
          [G]: record('g', T1, 'tok-g-seed'),
        });
        await expect(seedThroughModule(target, second)).resolves.toEqual({
          family: 'mcp-oauth-tokens',
          outcome: 'committed',
          imported: [A, D, E, F],
          skipped: [
            { key: B, reason: 'notNewer' },
            { key: C, reason: 'cleared' },
            { key: G, reason: 'notNewer' },
          ],
        });
        const merged = await document(target);
        const anyRevision: unknown = expect.any(String);
        expect(merged.records[A]).toMatchObject({
          accessToken: 'tok-a-new',
          updatedAt: T2,
          revision: anyRevision,
        });
        expect(merged.records[B]).toMatchObject({ accessToken: 'tok-b-vault' });
        expect(merged.records[C]).toEqual(tombstone(T3));
        expect(merged.records[D]).toEqual(tombstone(T2));
        expect(merged.records[E]).toMatchObject({ accessToken: 'tok-e-new' });
        expect(merged.records[G]).toMatchObject({ accessToken: 'tok-g-vault' });
        const authority = authorityOf(target);
        await expect(authority.read(PLUGIN, 'default')).resolves.toMatchObject({
          accessToken: 'tok-plugin',
          refreshToken: 'refresh-tok-plugin',
        });
        await expect(authority.read(SERVER, 'c')).resolves.toBeNull();
        const before = (await target.family.document.read()).revision;
        const puts = target.events.length;
        expect(await seedThroughModule(target, second)).toEqual({
          family: 'mcp-oauth-tokens',
          outcome: 'unchanged',
          imported: [],
          skipped: [A, B, C, D, E, F, G].map((key) => ({
            key,
            reason: key === C || key === D ? 'cleared' : 'notNewer',
          })),
        });
        expect((await target.family.document.read()).revision).toBe(before);
        expect(target.events.length).toBe(puts);
        await expect(authority.clear(PLUGIN, 'default')).resolves.toBe(true);
        const pluginCleared: unknown = expect.arrayContaining([
          { key: F, reason: 'cleared' },
        ]);
        await expect(seedThroughModule(target, second)).resolves.toMatchObject({
          outcome: 'unchanged',
          skipped: pluginCleared,
        });
        await expect(authority.read(PLUGIN, 'default')).resolves.toBeNull();
        for (const bad of [
          'not json',
          JSON.stringify({ version: 2, records: {} }),
          seedText({ [key(SERVER, 'x')]: record('y', T3, 'tok-mismatch') }),
          `{"version":1,"records":{"__proto__":${JSON.stringify(tombstone(T3))}}}`,
          seedText({ [`${SERVER}:${'k'.repeat(1024)}`]: tombstone(T3) }),
        ])
          expect(await refusal(seedThroughModule(target, bad))).toMatchObject({
            payload: { code: 'core.vault.family.seedRefused' },
          });
        expect((await document(target)).records[key(SERVER, 'x')]).toBe(
          undefined,
        );
      } finally {
        target.dispose();
      }
    });

    it('refuses a stale generation, before the merge and when the file changes during it, and writes nothing', async () => {
      const target = await subject();
      try {
        const material = single('a');
        const current = 'cipher:' + material;
        const direct = (): Promise<unknown> =>
          refusal(
            seedOperation([target.family], {
              generation: sha256(current),
              material,
            }),
          );
        const stale = {
          payload: {
            kind: 'failed_precondition',
            code: 'core.vault.family.staleGeneration',
          },
        };
        const blocked = {
          payload: { code: 'core.vault.family.storageUnavailable' },
        };
        for (const file of ['cipher:other', null, new Error('EACCES')]) {
          target.legacy.file = file;
          expect(await direct()).toMatchObject(
            file instanceof Error ? blocked : stale,
          );
        }
        for (const [at, value, restore] of [
          [2, 'changed', false],
          [3, 'changed', false],
          [3, 'changed', true],
          [3, new Error('EACCES'), false],
        ] as const) {
          let reads = 0;
          target.hooks.generation = (): Promise<void> => {
            if (++reads === at) target.legacy.file = value;
            if (restore && reads === at + 1) target.legacy.file = current;
            return Promise.resolve();
          };
          expect(
            await refusal(seedThroughModule(target, material)),
          ).toMatchObject(value instanceof Error ? blocked : stale);
        }
        expect(await target.entries()).toBe(0);
        expect(target.events).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('refuses what is too large: a seed, a document the port writes, and a merge that would outgrow the row', async () => {
      const t = await subject();
      try {
        const port = t.family.document;
        const big = (id: string, size: number): string =>
          seedText({ [key(SERVER, id)]: bigRecord(id, size) });
        const large = big('big', 900000);
        expect(await refusal(seedThroughModule(t, large))).toMatchObject({
          payload: {
            kind: 'invalid_argument',
            code: 'core.vault.family.tooLarge',
          },
        });
        const oversized = { ...bigRecord('big', 900000), revision: 'r' };
        await expect(
          port.write(
            { version: 1, records: { [key(SERVER, 'big')]: oversized } },
            null,
            () => true,
          ),
        ).rejects.toBeInstanceOf(McpOAuthTokenDocumentTooLargeError);
        expect(await seedThroughModule(t, big('one', 500000))).toMatchObject({
          outcome: 'committed',
        });
        const held = await port.read();
        expect(
          await refusal(seedThroughModule(t, big('two', 500000))),
        ).toMatchObject({ payload: { code: 'core.vault.family.seedRefused' } });
        expect(await port.read()).toEqual(held);
        expect(t.events).toEqual(['put']);
      } finally {
        t.dispose();
      }
    });

    it('admits a write at the synchronous put, and an admit that answers false writes nothing', async () => {
      const target = await subject();
      try {
        const empty: McpOAuthTokenDocument = { version: 1, records: {} };
        await expect(
          target.family.document.write(empty, null, () => false),
        ).resolves.toEqual({ kind: 'refused' });
        expect(target.events).toEqual([]);
        expect(await target.entries()).toBe(0);
        const written = await target.family.document.write(empty, null, () => {
          target.events.push('admit');
          queueMicrotask(() => target.events.push('microtask'));
          return true;
        });
        expect(target.events).toEqual(['admit', 'put', 'microtask']);
        const anyRevision: unknown = expect.any(String);
        expect(written).toEqual({ kind: 'committed', revision: anyRevision });
        expect((await target.family.document.read()).revision).toBe(
          written.kind === 'committed' ? written.revision : null,
        );
        const authority = new McpOAuthTokenAuthority({
          document: target.family.document,
        });
        const before = await target.family.document.read();
        await expect(
          authority.save(record('a', T1, 'tok-refused'), {
            fence: { admit: () => false },
          }),
        ).resolves.toBeUndefined();
        expect(await target.family.document.read()).toEqual(before);
      } finally {
        target.dispose();
      }
    });

    it('rejects stale writes, retries concurrent saves and seeds, and rotates an expired token once for concurrent readers', async () => {
      const target = await subject();
      try {
        const port = target.family.document;
        const version = (at: string, id: string): McpOAuthTokenDocument => ({
          version: 1,
          records: {
            [key(SERVER, 'a')]: {
              ...record('a', at, 'tok-' + id),
              revision: 'r' + id,
            },
          },
        });
        const one = version(T1, '1'),
          two = version(T2, '2');
        const conflict = { kind: 'revision_conflict' };
        const first = await port.write(one, null);
        if (first.kind !== 'committed') throw new Error(first.kind);
        expect(await port.write(two, null)).toEqual(conflict);
        const second = await port.write(two, first.revision);
        if (second.kind !== 'committed') throw new Error(second.kind);
        expect(second.revision).not.toBe(first.revision);
        expect(await port.write(one, first.revision)).toEqual(conflict);
        expect(await document(target)).toEqual(two);
        const left = new McpOAuthTokenAuthority({ document: port });
        await left.open();

        const expired = {
          ...record('a', T2, 'tok-2'),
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
          client.getValidAccessToken(definitionOf(UPSTREAM), configOf('a'));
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

        const pause = gate();
        const right = pauseRead(port, pause);
        const saving = right.save(token('r'));
        await pause.reached;
        await left.save(token('l'));
        pause.release();
        await saving;
        expect(await left.read(SERVER, 'r')).toMatchObject({
          accessToken: 'tok-r',
        });
        expect(await right.read(SERVER, 'l')).toMatchObject({
          accessToken: 'tok-l',
        });
        const hold = gate(),
          savePause = gate();
        target.hooks.hold = (): Promise<void> => hold.pass();
        const overlapping = pauseRead(port, savePause).save(
          record('o', T3, 'tok-o'),
        );
        await savePause.reached;
        const seeding = mergeSeed(target, single('held'));
        await hold.reached;
        target.hooks.hold = undefined;
        const reading = port.read();
        savePause.release();
        await new Promise((resolve) => setImmediate(resolve));
        hold.release();
        expect(await seeding).toMatchObject({ outcome: 'committed' });
        expect(
          (await reading).document?.records[key(SERVER, 'held')],
        ).toMatchObject({ accessToken: 'tok-held' });
        expect(await overlapping).toEqual(expect.any(String));
        target.hooks.generation = async (): Promise<void> => {
          target.hooks.generation = undefined;
          await left.save(record('raced', T3, 'tok-raced'));
        };
        expect(await mergeSeed(target, single('seeded'))).toEqual({
          kind: 'merged',
          outcome: 'committed',
          imported: [key(SERVER, 'seeded')],
          skipped: [],
        });
        const { records } = await document(target);
        for (const id of ['held', 'o', 'raced', 'seeded'])
          expect(records[key(SERVER, id)]).toMatchObject({
            accessToken: 'tok-' + id,
          });
        expect(records[key(SERVER, 'a')]).toMatchObject({
          accessToken: 'rotated',
          refreshToken: 'next',
        });
      } finally {
        target.dispose();
      }
    });

    it('throws on an outage instead of answering signed out, and the seed reports it by code', async () => {
      const target = await subject();
      try {
        const authority = authorityOf(target);
        const port = target.family.document;
        await authority.save(token('a'));
        const seed = (): Promise<unknown> =>
          refusal(seedThroughModule(target, single('b')));
        const blocked = {
          payload: { code: 'core.vault.family.storageUnavailable' },
        };
        for (const locked of [true, false]) {
          target.hooks.put = (): Promise<VaultPutOutcome> =>
            locked
              ? Promise.resolve({ kind: 'blocked', reason: 'locked' })
              : Promise.reject(new Error('storage fault'));
          const current = await port.read();
          await unavailableStore(
            port.write(await document(target), current.revision),
          );
          if (locked)
            await unavailableStore(authority.save(record('a', T2, 'tok-a2')));
          expect(await seed()).toMatchObject(
            locked
              ? { payload: { ...blocked.payload, kind: 'unavailable' } }
              : { payload: { code: 'core.vault.family.seedRefused' } },
          );
        }
        target.hooks.put = undefined;
        expect(await authority.read(SERVER, 'a')).toMatchObject({
          accessToken: 'tok-a',
        });
        const later = Buffer.from('{"version":9,"records":{}}');
        target.hooks.put = (request): undefined => {
          request.material.fill(0x20);
          request.material.set(later);
          return undefined;
        };
        const current = await target.family.document.read();

        expect(
          await port.write({ version: 1, records: {} }, current.revision),
        ).toMatchObject({ kind: 'committed' });
        target.hooks.put = undefined;
        const puts = target.events.length;
        await unavailableStore(port.read());
        await unavailableStore(authority.read(SERVER, 'a'));
        expect(await seed()).toMatchObject(blocked);
        expect(target.events.length).toBe(puts);
      } finally {
        target.dispose();
      }
    });

    it('reads a locked vault as an outage even with no sign-in, and recovers from a put the vault never committed without losing a sign-in (CAN-10868)', async () => {
      const empty = { document: null, revision: null };
      let target = await subject();
      try {
        const port = target.family.document;
        expect(await port.read()).toEqual(empty);
        target.kit.inject({ kind: 'locked' });
        await target.refresh();
        await unavailableStore(port.read());
        await unavailableStore(authorityOf(target).read(SERVER, 'a'));
        target.kit.clearFaults();
        await target.refresh();
        expect(await port.read()).toEqual(empty);
      } finally {
        target.dispose();
      }
      async function failPut(id: string): Promise<void> {
        target.hooks.hold = (): Promise<void> =>
          Promise.reject(new Error('disk full'));
        await unavailableStore(authorityOf(target).save(token(id)));
        target.hooks.hold = undefined;
      }
      for (const restart of [false, true])
        for (const existing of [false, true]) {
          target = await subject();
          try {
            if (existing) await authorityOf(target).save(token('a'));
            const before = await target.family.document.read();
            await failPut('b');
            if (restart) target = await target.reopen();
            const states = async (): Promise<string[]> =>
              (await target.repository.list())
                .filter((row) => row.family === ACTIVE.family)
                .map((row) => row.state);
            if (existing) expect(await states()).toEqual(['unconfirmed']);
            expect(await target.family.document.read()).toEqual(before);
            const reader = authorityOf(target);
            if (existing)
              expect(await reader.read(SERVER, 'a')).toMatchObject({
                accessToken: 'tok-a',
              });
            expect(await reader.read(SERVER, 'b')).toBeNull();
            await reader.save(token('c'));
            expect(await states()).toEqual(['available']);
            if (existing)
              expect(
                await seedThroughModule(target, single('s')),
              ).toMatchObject({ outcome: 'committed' });
            const { records } = await document(target);
            const ids = existing ? ['a', 'c', 's'] : ['c'];
            expect(Object.keys(records).sort()).toEqual(
              ids.map((id) => key(SERVER, id)),
            );
            expect(await target.entries()).toBe(1);
          } finally {
            target.dispose();
          }
        }
      target = await subject();
      try {
        const authority = authorityOf(target);
        await authority.save(token('a'));
        await failPut('b');
        const answers: Awaited<
          ReturnType<VaultFamilyRecoveryWriter['readLastCommitted']>
        >[] = [
          { kind: 'unconfirmed' },
          { kind: 'blocked', reason: 'corrupt' },
          { kind: 'open' },
        ];
        for (const answer of answers) {
          target.hooks.lastCommitted = (): Promise<typeof answer> =>
            Promise.resolve(answer);
          await unavailableStore(target.family.document.read());
        }
        target.hooks.lastCommitted = async (
          ref,
          inner,
        ): ReturnType<VaultFamilyRecoveryWriter['readLastCommitted']> => {
          const read = await inner(ref);
          return read.kind === 'available'
            ? { ...read, pendingIntent: 'another put' }
            : read;
        };
        await unavailableStore(target.family.document.read());
        const puts = target.events.length;
        await unavailableStore(authority.save(record('c', T1, 'tok-c')));
        expect(target.events.length).toBe(puts);
        target.hooks.lastCommitted = undefined;
        await expect(authority.read(SERVER, 'a')).resolves.toMatchObject({
          accessToken: 'tok-a',
        });
      } finally {
        target.dispose();
      }
    });

    it('never lets a token reach a log, an error, a result or the vault folder in plain text', async () => {
      const logged: string[] = [];
      const capture = (...args: unknown[]): void => {
        logged.push(
          formatWithOptions(
            {
              colors: false,
              depth: Infinity,
              maxArrayLength: Infinity,
              maxStringLength: Infinity,
            },
            ...args,
          ),
        );
      };
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
        (method) => jest.spyOn(console, method).mockImplementation(capture),
      );
      const secrets = [
        'tok-secret-access-7f3a',
        'refresh-tok-secret-access-7f3a',
      ];
      const seen: string[] = [];
      const target = await subject();
      try {
        const text = seedText({
          [key(SERVER, 's')]: record('s', T1, 'tok-secret-access-7f3a'),
        });
        seen.push(JSON.stringify(await seedThroughModule(target, text)));
        seen.push(JSON.stringify(await seedThroughModule(target, text)));
        for (const call of [
          seedOperation([target.family], {
            generation: sha256('cipher:other'),
            material: text,
          }),
          seedOperation([target.family], {
            generation: sha256(`cipher:${text}`),
            material: `${text}trailing`,
          }),
        ]) {
          const error = await refusal(call);
          seen.push(JSON.stringify(error), String(error));
          if (error instanceof Error) seen.push(error.stack ?? '');
        }
        target.hooks.put = (): Promise<VaultPutOutcome> =>
          Promise.reject(new Error('storage fault'));
        const thrown = await refusal(
          target.family.document.write(
            await document(target),
            (await target.family.document.read()).revision,
          ),
        );
        seen.push(String(thrown));
        if (thrown instanceof Error) seen.push(thrown.stack ?? '');
        seen.push(
          ...(await target.repository.list()).map((entry) =>
            JSON.stringify(entry),
          ),
        );
        const files = (directory: string): string[] =>
          readdirSync(directory).flatMap((name) => {
            const path = join(directory, name);
            return statSync(path).isDirectory() ? files(path) : [path];
          });
        const stored = files(target.root);
        expect(stored.length).toBeGreaterThan(0);
        for (const path of stored)
          for (const secret of secrets)
            expect(readFileSync(path).includes(secret)).toBe(false);
      } finally {
        target.dispose();
        for (const spy of spies) spy.mockRestore();
      }
      for (const secret of secrets) {
        expect(logged.join('\n')).not.toContain(secret);
        expect(seen.join('\n')).not.toContain(secret);
      }
    });

    describe('daemon sign-in custody', registerDaemonCustody);

    it('opens the sign-ins after a restart with no app when the vault already holds everything in the kept file, and names the slot when it does not (CAN-10760)', async () => {
      const target = await subject();
      try {
        const merged = await mergeSeed(
          target,
          seedText({
            [key(SERVER, 'a')]: record('a', T2, 'tok-a'),
            [key(SERVER, 'b')]: record('b', T2, 'tok-b'),
          }),
        );
        expect(merged).toMatchObject({ kind: 'merged', outcome: 'committed' });
        const fileOf = (records: Record<string, string>): Uint8Array =>
          Buffer.from(
            JSON.stringify({
              version: 1,
              records: Object.fromEntries(
                Object.entries(records).map(([configId, updatedAt]) => [
                  key(SERVER, configId),
                  { serverId: SERVER, configId, updatedAt },
                ]),
              ),
            }),
          );
        const gateFor = (
          file: Uint8Array,
        ): ReturnType<typeof createMcpOAuthPendingGate> =>
          createMcpOAuthPendingGate(
            () => Promise.resolve('d'.repeat(64)),
            async () =>
              mcpOAuthTokenFileHeld(
                file,
                (await target.family.document.read()).document,
              ),
          );
        for (const [file, open] of [
          [fileOf({ a: T2, b: T1 }), true],
          [fileOf({ a: T3 }), false],
          [fileOf({ a: T2, c: T1 }), false],
          [fileOf({ a: 'not a date' }), false],
          [Buffer.from('{not json'), false],
        ] as const) {
          const pending = gateFor(file);
          await pending.prime();
          expect([pending.isOpen(), pending.needsApp()]).toEqual([open, !open]);
        }
        const unreadable = createMcpOAuthPendingGate(
          () => Promise.resolve('d'.repeat(64)),
          () => Promise.reject(new McpOAuthTokenStoreUnavailableError()),
        );
        await unreadable.prime();
        expect([unreadable.isOpen(), unreadable.needsApp()]).toEqual([
          false,
          false,
        ]);
      } finally {
        target.dispose();
      }
    });

    it("reads main's token files in main's order, and fences the seed to the first that exists", async () => {
      const root = mkdtempSync(join(tmpdir(), 'mcp-oauth-legacy-'));
      try {
        await legacyFiles(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}

async function legacyFiles(root: string): Promise<void> {
  const dataRoot = join(root, 'data');
  const paths = mcpOAuthTokenLegacyPaths({ dataRoot, environment: {} });
  expect(paths).toEqual([
    join(dataRoot, 'secure-storage', 'mcp-oauth-tokens.json'),
    join(dataRoot, 'mcp-oauth-tokens.json'),
  ]);
  expect(
    mcpOAuthTokenLegacyPaths({
      dataRoot,
      environment: {
        CANOPY_DATA_DIR: join(root, 'override-data'),
        CANOPY_SECURE_DATA_DIR: join(root, 'override-secure'),
      },
    }),
  ).toEqual([
    join(root, 'override-secure', 'mcp-oauth-tokens.json'),
    join(root, 'override-data', 'mcp-oauth-tokens.json'),
  ]);
  const generation = createMcpOAuthTokenLegacyGeneration({ identity, paths });
  const [current, dataRootFile] = paths;
  if (!current || !dataRootFile) throw new Error('No token file paths');
  mkdirSync(join(dataRoot, 'secure-storage'), { recursive: true });
  await expect(generation(identity)).resolves.toBeNull();
  writeFileSync(dataRootFile, 'data root bytes');
  await expect(generation(identity)).resolves.toBe(sha256('data root bytes'));
  writeFileSync(current, 'current bytes');
  await expect(generation(identity)).resolves.toBe(sha256('current bytes'));
  await expect(
    generation({ brandId: 'canopy', build: 'stable' }),
  ).rejects.toThrow();
  rmSync(current);
  mkdirSync(current);
  await expect(generation(identity)).rejects.toThrow();
}

async function custodyVault(row: DaemonVaultFamilyRow): Promise<{
  readonly options: Parameters<typeof createMcpOAuthTokenVaultFamily>[0];
  readonly legacy: { file: string | null };
  dispose(): void;
}> {
  const dir = storeFolder();
  const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
  const store = await dir.opened();
  const opened = await openVaultReadRepository({
    store,
    slots: kit.port,
    signal: new AbortController().signal,
    clock: storeFixtureClock,
  });
  if (opened.kind !== 'opened') throw new Error('Initialization refused');
  const reader = opened.vault;
  const journal = reader.openFamilyJournal(row.family);
  if (!journal) throw new Error('No custody journal');
  const legacy: { file: string | null } = { file: null };
  return {
    legacy,
    options: {
      row,
      identity,
      repository: () => Promise.resolve(reader.repository),
      probeKeyIfDue: () => reader.probeKeyIfDue(),
      writer: () => Promise.resolve(reader.writer(row.family)),
      journal: () => Promise.resolve(journal),
      legacyGeneration: () =>
        Promise.resolve(legacy.file === null ? null : sha256(legacy.file)),
    },
    dispose: () => {
      reader.dispose();
      store.close();
      dir.remove();
    },
  };
}

const definitionOf = (url: string): McpServerDefinitionData => ({
  id: SERVER,
  name: 'Example',
  description: '',
  type: 'http',
  url,
  createdAt: T1,
  updatedAt: T1,
});
const configOf = (id: string, authToken?: string): McpServerConfigData => ({
  id,
  name: id,
  description: '',
  enabled: true,
  envVars: {},
  extraArgs: [],
  extraHeaders: {},
  ...(authToken !== undefined ? { authToken } : {}),
  createdAt: T1,
  updatedAt: T1,
});
const bindingOf = (
  url: string,
): {
  upstreamUrl: string;
  clientIdConfigured: boolean;
  tokenUrlConfigured: boolean;
} => ({
  upstreamUrl: url,
  clientIdConfigured: false,
  tokenUrlConfigured: false,
});

interface Visit {
  readonly status: number | undefined;
  readonly body: string;
}

function visit(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<Visit> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(
      { host: '127.0.0.1', port, path, headers, agent: false },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () =>
          resolve({ status: response.statusCode, body }),
        );
      },
    );
    sent.on('error', reject);
    sent.end();
  });
}

async function takePort(): Promise<{
  readonly port: number;
  release(): Promise<void>;
}> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('No port');
  return {
    port: address.port,
    release: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function freePort(): Promise<number> {
  const taken = await takePort();
  await taken.release();
  return taken.port;
}

function registerDaemonCustody(): void {
  const verifies: McpOAuthDeviceVerifyOutcome[] = [];
  let requirement: 'none' | 'oauth' = 'none';
  const probed: (readonly [string, Record<string, string> | undefined])[] = [];
  const resolved: string[] = [];
  let discoveryAnswers = false;
  let renamed = false;
  let handler: string | undefined = 'canopy';
  const exchanged: string[] = [];
  let tokenAnswers = false;
  let secretsReadsLeft = Number.POSITIVE_INFINITY;
  let secretsOutage: () => Error = () => new McpServerSecretsUnavailableError();
  const devices: McpOAuthIntegrationDevices = {
    read: (serverId, configId) => {
      if (secretsReadsLeft <= 0) return Promise.reject(secretsOutage());
      secretsReadsLeft -= 1;
      return Promise.resolve(
        serverId === SERVER && configId !== 'dead'
          ? {
              definition:
                configId === 'bad0'
                  ? {
                      ...definitionOf(UPSTREAM),
                      oauth: { usePkce: true, callbackPort: 70_000 },
                    }
                  : definitionOf(UPSTREAM),
              config: {
                ...configOf(configId),
                ...(renamed ? { name: 'renamed' } : {}),
              },
            }
          : null,
      );
    },
    withServerLock: (_serverId, run) => run(),
    handler: () => Promise.resolve(handler),
  };
  let renameDuringVerify = false;
  const currentAfterProbe: boolean[] = [];
  const probes: McpOAuthDaemonProbes = {
    healthStatus: () => undefined,
    verify: async (_serverId, _configId, _signal, isCurrent) => {
      const outcome = verifies.shift() ?? { status: 'failed' };
      renamed = renameDuringVerify;
      currentAfterProbe.push(await isCurrent());
      renamed = false;
      return outcome;
    },
  };
  const compose = (
    options: Parameters<typeof createMcpOAuthTokenVaultFamily>[0],
  ): ReturnType<typeof createMcpOAuthDaemonCustody> =>
    createMcpOAuthDaemonCustody({
      family: { ...options, row: options.row ?? ACTIVE },
      transport: {
        post: (_url, init) => {
          if (!tokenAnswers)
            return Promise.reject(new Error('No token request expected.'));
          exchanged.push(String(init.body));
          return Promise.resolve(
            Response.json({ access_token: 'tok-own', token_type: 'Bearer' }),
          );
        },
        postPinned: () =>
          Promise.reject(new Error('No token request expected.')),
        resolvePublicAddresses: () => Promise.resolve([]),
      },
      discovery: {
        resolveConfig: (definition) => {
          resolved.push(definition.id);
          return discoveryAnswers
            ? Promise.resolve({
                authorizationUrl: 'https://auth.example.test/authorize',
                authorizationUrlRequiresPublicAddress: false,
                scopes: [],
                resource: UPSTREAM,
                clientId: 'client',
                tokenUrl: 'https://auth.example.test/token',
                tokenEndpointAuthMethod: 'none',
              })
            : Promise.reject(new Error('Discovery is not under test.'));
        },
      },
      oauthProbe: {
        probeMcpHttpOAuthRequirement: (url, headers) => {
          probed.push([url, headers]);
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

  type Vault = Awaited<ReturnType<typeof custodyVault>>;
  let vault: Vault;
  let custody: NonNullable<ReturnType<typeof compose>>;
  let dispatcher: CanopyDispatcher;
  const events: McpOAuthDaemonEvent[] = [];
  const https = definitionOf(UPSTREAM);
  const base = { serverId: SERVER, configId: 'a' };
  const device = { kind: 'device', ...base } as const;
  const proxyPort = 4100;
  const oauth = { usePkce: true };
  const config = configOf('a');
  const flow = { definition: https, config, proxyPort };
  const pluginHeaders = { 'X-Plugin': 'p' };
  const pluginDefinition: McpServerDefinitionData = {
    ...https,
    id: PLUGIN,
    headers: pluginHeaders,
    oauth,
  };
  const pluginFlow = {
    definition: pluginDefinition,
    config: configOf('p'),
    proxyPort,
  };
  const subject = {
    kind: 'declared',
    definition: pluginDefinition,
    config: configOf('p'),
  };
  const pluginAnswers: McpOAuthPluginServerResolution[] = [];
  const target = { ...base, binding: bindingOf(UPSTREAM) };
  const ready: McpOAuthDeviceVerifyOutcome = {
    status: 'ready',
    tools: ['t'],
    usedAuthorization: true,
  };
  const authorized = { status: 'completed', completion: 'already_authorized' };
  const noChallenge = { status: 'completed', probe: 'none' };
  const foreign = 'f'.repeat(64);
  const prefix = 'core.integration.mcpOAuth.';
  const unavailable = 'unavailable';
  const retry = 'same_idempotency_key';
  const never = 'never';
  const longError = `${'\u{1F600}'.repeat(2047)}x\u{1F600}`;
  const text = seedText({
    [key(SERVER, 'a')]: {
      ...record('a', T1, 'tok-a'),
      expiresAt: '2999-01-01T00:00:00.000Z',
    },
    [key(SERVER, 'e')]: { ...record('e', T1, 'tok-e'), lastError: longError },
  });

  beforeEach(async () => {
    for (const list of [
      verifies,
      probed,
      resolved,
      pluginAnswers,
      events,
      currentAfterProbe,
      exchanged,
    ])
      list.length = 0;
    handler = 'canopy';
    renamed = renameDuringVerify = discoveryAnswers = tokenAnswers = false;
    requirement = 'none';
    secretsOutage = (): Error => new McpServerSecretsUnavailableError();
    secretsReadsLeft = Infinity;
    vault = await custodyVault(ACTIVE);
    const active = compose(vault.options);
    if (!active) throw new Error('No active custody');
    custody = active;
    custody.onEvent((event) => events.push(event));
    const module = createMcpOAuthIntegrationModule({
      custody,
      devices,
      probes,
      callbackPageBrand: { displayName: 'Example' },
      plugins: {
        resolve: () => {
          const answer = pluginAnswers.shift();
          return answer
            ? Promise.resolve(answer)
            : Promise.reject(
                new McpOAuthPluginServerRefusedError(
                  'not_found',
                  'Marketplace "gone" not found.',
                ),
              );
        },
      },
    });
    dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    });
  });
  afterEach(() => vault.dispose());
  async function seedDaemon(material = text): Promise<void> {
    vault.legacy.file = 'cipher:' + material;
    expect(
      await custody.seedFamily.mergeSeed?.({
        source: identity,
        legacyGeneration: sha256(vault.legacy.file),
        material: Buffer.from(material),
      }),
    ).toMatchObject({ kind: 'merged', outcome: 'committed' });
  }
  async function seeded(): Promise<void> {
    vault.legacy.file = 'cipher:' + text;
    await custody.open();
    await seedDaemon();
  }
  const peer: CanopyCallerDescriptor = {
    ...caller,
    grants: [CORE_INTEGRATION_MCP_OAUTH_GRANT, CATALOG_GRANTS.write],
  };

  const start = (params: unknown, idempotencyKey: string): Promise<unknown> =>
    dispatcher.instruction('core.integration.mcpOAuth.signIn.start', params, {
      caller: peer,
      metadata: { idempotencyKey },
    });
  const verify = (
    configId: string,
    configurationRevision?: string,
  ): Promise<unknown> =>
    dispatcher.instruction(
      'core.catalog.mcpServer.connection.verify',
      {
        serverId: SERVER,
        configId,
        ...(configurationRevision && { configurationRevision }),
      },
      { caller: peer },
    );
  const accessRead = (
    configId: string,
    upstreamUrl = UPSTREAM,
  ): Promise<string | null> =>
    custody.access.read({
      subject: { kind: 'device', serverId: SERVER, configId },
      upstreamUrl,
      signal: new AbortController().signal,
    });

  const revision = (): Promise<string> => custody.revisionOf(SERVER, 'a');
  const current = (): string => custody.configurationRevision(https, config);
  const deadline = (): number => Date.now() + 60_000;
  const keyed = (configurationRevision = current()): object => ({
    subject: device,
    proxyPort,
    startDeadlineMs: deadline(),
    keyed: { configurationRevision },
  });
  const begin = (id: string): ReturnType<typeof custody.flows.start> =>
    custody.flows.start({
      ...flow,
      startDeadlineMs: deadline(),
      keyed: { configuration: custody.keyedFence(SERVER, 'a', id) },
    });
  const clear = (configId: string): Promise<unknown> =>
    dispatcher.instruction(
      'core.integration.mcpOAuth.token.clear',
      { serverId: SERVER, configId },
      { caller: peer },
    );
  async function denied(
    call: Promise<unknown>,
    code: string,
    kind?: string,
    retryKind?: string,
  ): Promise<void> {
    const reason = await refusal(call);
    expect(reason).toMatchObject({
      payload: {
        code: code.includes('.') ? code : prefix + code,
        ...(kind && { kind }),
        ...(retryKind && { retry: { kind: retryKind } }),
      },
    });
    expect(JSON.stringify(reason)).not.toContain('tok-a');
  }
  it('opens an empty active vault and never composes a reserved one', async () => {
    const reserved = await custodyVault(RESERVED);
    try {
      expect(compose(reserved.options)).toBeNull();
    } finally {
      reserved.dispose();
    }

    await custody.open();
    expect(await revision()).toBe('missing');
  });
  it('blocks token operations until the legacy seed and reports live status after import', async () => {
    vault.legacy.file = 'cipher:' + text;
    await custody.open();
    const status = (who = peer): Promise<unknown> =>
      dispatcher.query(
        'core.integration.mcpOAuth.status.read',
        {
          subjects: ['a', 'e', 'none'].map((configId) => ({
            ...target,
            configId,
          })),
        },
        { caller: who },
      );
    expect(events).toEqual([{ kind: 'resync' }]);
    await expect(custody.statusFor([target])).rejects.toBeInstanceOf(
      McpOAuthStatusUnavailableError,
    );
    await expect(revision()).rejects.toBeInstanceOf(
      McpOAuthStatusUnavailableError,
    );
    await expect(custody.attach(https, config)).rejects.toBeInstanceOf(
      McpOAuthAttachUnavailableError,
    );
    expect(await custody.legacyHeld()).toBe(false);
    await expect(accessRead('a')).rejects.toThrow();
    const pending = 'tokenStoreUnavailable';
    await denied(status(), pending, unavailable);
    await denied(clear('a'), pending);
    await denied(
      start({ subject, proxyPort }, 'pending-start'),
      pending,
      unavailable,
      retry,
    );
    await expect(custody.flows.start(pluginFlow)).rejects.toBeInstanceOf(
      McpOAuthTokenStoreUnavailableError,
    );
    expect(resolved).toEqual([]);
    expect(await refusal(status(caller))).toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    await seedDaemon();
    expect(events.at(-1)).toEqual({ kind: 'resync' });
    const saved = await revision();
    expect(saved).not.toBe('missing');
    const result = await status();
    expect(result).toMatchObject({
      facts: [
        { hasStoredToken: true, revision: saved },
        { hasStoredToken: true, lastError: longError.slice(0, 4095) },
        { hasStoredToken: false, revision: 'missing' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('tok-');
    await seedDaemon(
      seedText({ [key(SERVER, 'b')]: record('b', T1, 'tok-b') }),
    );
    expect(await custody.revisionOf(SERVER, 'b')).not.toBe('missing');
  });
  it('attaches a bearer only to the matching upstream and refuses unreadable device secrets', async () => {
    await seeded();
    const observed: unknown[] = [];
    const attached = await custody.attach(
      { ...https, headers: { authorization: 'Bearer stale', 'X-Keep': '1' } },
      config,
      { observe: (seen, present) => observed.push([seen, present]) },
    );
    expect(attached).toMatchObject({
      headers: { 'X-Keep': '1', Authorization: 'Bearer tok-a' },
    });
    expect(observed).toEqual([[await revision(), true]]);
    const plain = definitionOf('http://mcp.example.test/mcp');
    await expect(custody.attach(plain, configOf('a'))).resolves.toBe(plain);
    await expect(custody.attach(https, configOf('a', 'pat'))).resolves.toBe(
      https,
    );
    await expect(accessRead('a')).resolves.toBe('tok-a');
    await expect(accessRead('a', `${UPSTREAM}#frag`)).resolves.toBe('tok-a');
    await expect(accessRead('dead')).resolves.toBeNull();
    await expect(
      accessRead('a', 'https://old.example.test/mcp'),
    ).rejects.toBeInstanceOf(McpOAuthUpstreamMismatchError);
    await expect(accessRead('a', 'not a url')).rejects.toBeInstanceOf(
      McpOAuthUpstreamMismatchError,
    );
    for (const outage of [
      (): Error => new Error('disk'),
      (): Error => new SyntaxError('Unexpected token'),
      (): Error => new McpServerSecretsUnavailableError(),
    ]) {
      secretsOutage = outage;
      secretsReadsLeft = 0;
      await expect(accessRead('a')).rejects.toThrow();
    }
  });
  it('probes only eligible sign-ins and keeps config credentials off plugin pre-checks', async () => {
    await seeded();
    const empty = { ...flow, config: configOf('none') };
    expect(await custody.flows.start(empty)).toEqual(noChallenge);
    probed.length = 0;
    expect(
      await custody.flows.start({ ...flow, definition: { ...https, oauth } }),
    ).toEqual({ status: 'completed' });
    expect(probed).toEqual([]);
    requirement = 'oauth';
    discoveryAnswers = true;
    const started = await custody.flows.start(empty);
    expect(started).toMatchObject({ status: 'started', probe: 'oauth' });
    if (started.status === 'started')
      await custody.flows.cancel(started.flowId);
    discoveryAnswers = false;
    requirement = 'none';
    probed.length = 0;
    await expect(custody.flows.start(pluginFlow)).rejects.toThrow();
    expect(probed).toEqual([]);
    const preCheck = {
      ...configOf('p', 'token'),
      extraHeaders: { 'X-Config': 'c' },
    };
    expect(
      await custody.flows.start({
        ...pluginFlow,
        config: preCheck,
        preCheck: true,
      }),
    ).toEqual(noChallenge);
    expect(probed).toEqual([[UPSTREAM, pluginHeaders]]);
    expect(
      await start({ subject, proxyPort, preCheck: true }, 'plugin-pre-check'),
    ).toEqual(noChallenge);
  });
  it('fences sign-in and verification to the current handler, configuration and grant', async () => {
    await seeded();
    const id = current();
    const fence = custody.keyedFence(SERVER, 'a', id);
    expect(await fence.isCurrent()).toBe(true);
    for (const other of ['provider', 'account', undefined]) {
      handler = other;
      expect(await fence.isCurrent()).toBe(false);
    }
    handler = 'canopy';
    verifies.push(ready);
    expect(await begin(id)).toEqual(authorized);
    verifies.push({ ...ready, usedAuthorization: false });
    const stale = await refusal(begin(foreign));
    expect(stale).toBeInstanceOf(McpOAuthSignInRefusedError);
    expect(stale).toMatchObject({ reason: 'configuration_changed' });
    const rejectedOAuthTokenRevision = await revision();
    const needs = { status: 'needs_auth', rejectedOAuthTokenRevision } as const;
    verifies.push(needs);
    expect(await verify('a')).toEqual({ ...needs, configurationRevision: id });
    const failed = { status: 'failed' };
    expect(await verify('dead')).toEqual(failed);
    renameDuringVerify = true;
    currentAfterProbe.length = 0;
    verifies.push(ready, ready, ready);
    await verify('a');
    await begin(id);
    renameDuringVerify = false;
    expect(await verify('a', id)).toMatchObject({
      status: 'ready',
      configurationRevision: id,
    });
    expect(currentAfterProbe).toEqual([false, false, true]);
    const params = keyed(id);
    const again = (): Promise<unknown> => start(params, 'keyed-retry');
    await denied(again(), 'verificationFailed', unavailable, retry);
    verifies.push(ready);
    expect(await again()).toEqual(authorized);
    expect(await again()).toEqual(authorized);
    verifies.push(ready);
    await denied(
      start(keyed(foreign), 'keyed-foreign'),
      'configurationChanged',
      'conflict',
      never,
    );
    await denied(
      start(
        { ...params, rejectedOAuthTokenRevision: 'stale-revision' },
        'keyed-grant',
      ),
      'grantChanged',
      'conflict',
      never,
    );
    handler = 'provider';
    await denied(start(params, 'keyed-provider'), 'accountHandled');
    handler = 'canopy';
    const none = configOf('none');
    const configuration = custody.keyedFence(
      SERVER,
      'none',
      custody.configurationRevision(https, none),
    );
    await expect(
      custody.flows.start({
        ...flow,
        definition: { ...https, oauth },
        config: none,
        startDeadlineMs: deadline(),
        keyed: { configuration },
      }),
    ).rejects.toThrow();
    expect(await verify('a', foreign)).toEqual(failed);
    expect(verifies).toEqual([ready]);
    expect(await refusal(verify('a'.repeat(513)))).toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
  });
  it('checks the plugin server and rejects forbidden sign-in subjects before verification', async () => {
    await seeded();
    const plain = { subject: device, proxyPort };
    verifies.push(ready);
    await denied(
      start(
        { ...plain, force: true, remote: { session: 'remote-session' } },
        'remote-forced',
      ),
      'remoteRefused',
      'permission_denied',
      never,
    );
    await denied(
      start({ ...plain, subject: { ...device, configId: 'bad0' } }, 'bad-port'),
      'invalidCallbackPort',
      'invalid_argument',
      never,
    );
    expect(
      await refusal(start({ ...plain, preCheck: true }, 'device-pre-check')),
    ).toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(verifies).toEqual([ready]);
    const plugin = (id: string): Promise<unknown> =>
      start(
        {
          subject: {
            kind: 'plugin',
            marketplaceId: 'market',
            pluginName: 'plugin',
            serverName: 'server',
          },
          revision: 2,
          proxyPort,
        },
        id,
      );
    pluginAnswers.push(
      {
        kind: 'server',
        definition: pluginDefinition,
        config: configOf('p'),
        preCheck: { url: UPSTREAM, headers: pluginHeaders },
      },
      { kind: 'needs_environment', names: ['PLUGIN_TEAM'] },
    );
    expect(await plugin('plugin-subject')).toEqual({
      ...noChallenge,
      probeCacheKey: mcpHttpOAuthProbeCacheKey(UPSTREAM, pluginHeaders),
      server: { serverId: PLUGIN, configId: 'p' },
    });
    expect(await refusal(plugin('plugin-environment'))).toMatchObject({
      payload: {
        kind: 'failed_precondition',
        details: { reason: 'environment_required', names: ['PLUGIN_TEAM'] },
        retry: { kind: never },
      },
    });
    await denied(plugin('plugin-gone'), 'configNotFound', 'not_found', never);
  });
  it('reports owner changes and secret outages at configuration check, start and verify', async () => {
    await seeded();
    const configurationRevision = current();
    const check = (): Promise<unknown> =>
      dispatcher.query(
        'core.integration.mcpOAuth.signIn.configuration.check',
        { ...base, configurationRevision },
        { caller: peer },
      );
    const plain = { subject: device, proxyPort };
    expect(await check()).toEqual({ current: true });
    renamed = true;
    expect(await check()).toEqual({ current: false });
    renamed = false;
    handler = 'account';
    expect(await check()).toEqual({ current: false });
    secretsReadsLeft = 0;
    await denied(
      start(plain, 'account-secrets'),
      'accountHandled',
      'failed_precondition',
    );
    handler = 'canopy';
    const outage = 'serverSecretsUnavailable';
    await denied(check(), outage, unavailable);
    await denied(start(plain, 'plain-secrets'), outage, unavailable, never);
    await denied(
      verify('a'),
      'core.catalog.mcpServer.serverSecretsUnavailable',
      unavailable,
      never,
    );
    verifies.push(ready);
    secretsReadsLeft = 1;
    await denied(start(keyed(), 'keyed-secrets'), outage, unavailable, never);
    secretsOutage = (): Error => new Error('disk');
    secretsReadsLeft = 1;
    await denied(
      start(keyed(), 'keyed-disk'),
      'configurationChanged',
      'conflict',
    );
    expect(verifies).toEqual([ready]);
    secretsOutage = (): Error => new McpServerSecretsUnavailableError();
    secretsReadsLeft = 1;
    await expect(begin(configurationRevision)).rejects.toBeInstanceOf(
      McpServerSecretsUnavailableError,
    );
  });
  describe("a server's own callback port", () => {
    const own = (port: number, configId = 'own'): object => ({
      subject: {
        kind: 'declared',
        definition: {
          ...https,
          id: PLUGIN,
          oauth: { ...oauth, callbackPort: port },
        },
        config: configOf(configId),
      },
      proxyPort,
      callbackListener: 'daemon',
    });
    const begun = async (
      params: object,
      id: string,
    ): Promise<{ flowId: string; callbackListener?: string }> => {
      const started = await start(params, id);
      expect(started).toMatchObject({ status: 'started' });
      if (
        typeof started !== 'object' ||
        started === null ||
        !('flowId' in started) ||
        typeof started.flowId !== 'string'
      )
        throw new Error('The sign-in did not start.');
      return 'callbackListener' in started &&
        typeof started.callbackListener === 'string'
        ? {
            flowId: started.flowId,
            callbackListener: started.callbackListener,
          }
        : { flowId: started.flowId };
    };
    const wait = (flowId: string): Promise<unknown> =>
      dispatcher.query(
        'core.integration.mcpOAuth.signIn.callback.wait',
        { flowId },
        { caller: peer },
      );
    const finish = (flowId: string): Promise<unknown> =>
      dispatcher.instruction(
        'core.integration.mcpOAuth.signIn.complete',
        { flowId, callback: { held: true } },
        { caller: peer },
      );
    const cancel = (flowId: string): Promise<unknown> =>
      dispatcher.instruction(
        'core.integration.mcpOAuth.signIn.cancel',
        { flowId },
        { caller: peer },
      );
    const back = (flowId: string): string =>
      `/oauth/callback?state=${flowId}&code=the-code`;
    const ended = { status: 'ended' };

    beforeEach(async () => {
      await seeded();
      discoveryAnswers = tokenAnswers = true;
    });

    it('holds the code here and spends it only after the app confirms', async () => {
      const port = await freePort();
      const { flowId, callbackListener } = await begun(own(port), 'own-port');
      expect(callbackListener).toBe('daemon');
      const waiting = wait(flowId);
      const refused = [
        visit(port, back('x'.repeat(22))),
        visit(port, back(flowId), { host: 'attacker.example.test' }),
        visit(port, back(flowId), { origin: 'https://attacker.example.test' }),
        visit(port, `/callback?state=${flowId}&code=the-code`),
      ];
      expect((await Promise.all(refused)).map(({ status }) => status)).toEqual([
        400, 421, 403, 404,
      ]);
      expect(await finish(flowId)).toMatchObject({ success: false });

      const page = visit(port, back(flowId));
      const received = await waiting;
      expect(received).toEqual({ status: 'received' });
      expect(exchanged).toEqual([]);
      const completed = await finish(flowId);
      expect(completed).toMatchObject({ success: true, status: 'completed' });
      expect(JSON.stringify([received, completed])).not.toContain('the-code');
      expect(exchanged).toHaveLength(1);
      expect(new URLSearchParams(exchanged[0]).get('code')).toBe('the-code');
      expect(await custody.revisionOf(PLUGIN, 'own')).not.toBe('missing');
      expect((await page).status).toBe(200);
      expect((await page).body).not.toContain('the-code');
      expect(await wait(flowId)).toEqual(ended);
      await expect(visit(port, '/')).rejects.toThrow('ECONNREFUSED');
    });

    it('spends no code after a cancel, and frees the port', async () => {
      const port = await freePort();
      const early = await begun(own(port), 'cancel-early');
      const waiting = wait(early.flowId);
      await cancel(early.flowId);
      expect(await waiting).toEqual(ended);
      await expect(visit(port, '/')).rejects.toThrow('ECONNREFUSED');

      const late = await begun(own(port), 'cancel-late');
      const page = visit(port, back(late.flowId));
      expect(await wait(late.flowId)).toEqual({ status: 'received' });
      await cancel(late.flowId);
      expect((await page).status).toBe(400);
      expect(await finish(late.flowId)).toMatchObject({ success: false });
      expect(exchanged).toEqual([]);
      expect(await custody.revisionOf(PLUGIN, 'own')).toBe('missing');
    });

    it('lets a newer sign-in take the port, and names a port something else holds', async () => {
      const port = await freePort();
      const first = await begun(own(port, 'one'), 'port-first');
      const waiting = wait(first.flowId);
      const second = await begun(own(port, 'two'), 'port-second');
      expect(await waiting).toEqual(ended);
      const page = visit(port, back(second.flowId));
      expect(await wait(second.flowId)).toEqual({ status: 'received' });
      await finish(second.flowId);
      expect((await page).status).toBe(200);

      const taken = await takePort();
      try {
        const refused = await refusal(start(own(taken.port), 'port-taken'));
        expect(refused).toMatchObject({
          payload: { kind: 'failed_precondition' },
        });
        expect(String(refused)).toContain(
          `Port ${String(taken.port)} is already in use`,
        );
      } finally {
        await taken.release();
      }
    });

    it("opens no port for the app's own route, a remote sign-in or an app that listens itself", async () => {
      const port = await freePort();
      for (const [id, params] of Object.entries({
        'own-route': own(proxyPort),
        remote: { ...own(port), remote: { session: 'remote-session' } },
        unasked: { ...own(port), callbackListener: undefined },
      })) {
        const started = await begun(params, id);
        expect(started.callbackListener).toBeUndefined();
        expect(await wait(started.flowId)).toEqual(ended);
        await cancel(started.flowId);
      }
      await expect(visit(port, '/')).rejects.toThrow('ECONNREFUSED');
    });
  });
  it('migrates a plugin alias and clears only the intended tokens', async () => {
    await seeded();
    await dispatcher.instruction(
      'core.integration.mcpOAuth.pluginAlias.adopt',
      {
        definition: { ...https, id: PLUGIN },
        config,
        sources: [{ ...base, allowDiscoveredClient: true }],
      },
      { caller: peer },
    );
    const migrated = { kind: 'changed', reason: 'migrated', configId: 'a' };
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...migrated, serverId: PLUGIN }),
        expect.objectContaining({
          ...migrated,
          serverId: SERVER,
          revision: 'missing',
        }),
      ]),
    );
    expect(await revision()).toBe('missing');
    expect(await clear('e')).toEqual({ cleared: true });
    expect(events.at(-1)).toEqual({
      kind: 'changed',
      serverId: SERVER,
      configId: 'e',
      reason: 'cleared',
      revision: 'missing',
    });
    await custody.clearServer(SERVER);
    expect(await custody.revisionOf(PLUGIN, 'a')).not.toBe('missing');
    expect(JSON.stringify(events)).not.toContain('tok-');
  });
  it('reports undecodable tokens as unknown even after a healthy probe', async () => {
    await seeded();
    vault.legacy.file = null;
    const dataRoot = mkdtempSync(join(tmpdir(), 'mcp-status-undecodable-'));
    try {
      const repository = await vault.options.repository();
      const corrupted = new Proxy(repository, {
        get(target, property): unknown {
          if (property === 'get')
            return async (
              ...args: Parameters<typeof target.get>
            ): ReturnType<typeof target.get> => {
              const got = await target.get(...args);
              if (got.kind !== 'available') return got;
              got.material.fill(0);
              return { ...got, material: Buffer.from('{"version":', 'utf8') };
            };
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]): unknown =>
            Reflect.apply(value, target, args);
        },
      });
      const reader = compose({
        ...vault.options,
        repository: () => Promise.resolve(corrupted),
      });
      if (!reader) throw new Error('Not composed');
      await reader.open();
      expect(reader.gate.isOpen()).toBe(true);

      await expect(reader.statusFor([target])).rejects.toBeInstanceOf(
        McpOAuthStatusUnavailableError,
      );
      const files = new McpServerDiskRepository(dataRoot);
      await files.saveServer({
        definition: { ...definitionOf(UPSTREAM), oauth: { usePkce: true } },
        configs: [configOf('a')],
      });
      for (const health of [undefined, 'healthy'] as const) {
        const probe = new McpServerProbeService(files, {
          oauth: {
            attachReadsStore: mcpOAuthAttachReadsStore,
            revisionOf: (
              serverId,
              configId,
            ): ReturnType<typeof reader.revisionOf> =>
              reader.revisionOf(serverId, configId),
            statusFor: (items): ReturnType<typeof reader.statusFor> =>
              reader.statusFor(items),
            attach: (
              definition,
              config,
              options,
            ): ReturnType<typeof reader.attach> =>
              reader.attach(definition, config, options),
          },
        });
        if (health)
          probe.recordHealth({
            serverId: SERVER,
            configId: 'a',
            checkedAt: T1,
            message: 'Recorded',
            status: health,
          });
        const [entry] = (await probe.listStatuses()).filter(
          (status) => status.serverId === SERVER,
        );
        expect(entry).toMatchObject({
          connectionStatus: 'unknown',
          configs: [{ configId: 'a', authStatus: 'unknown' }],
        });
        expect(entry?.configs[0]).not.toHaveProperty('secureStorageFailure');
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
}
