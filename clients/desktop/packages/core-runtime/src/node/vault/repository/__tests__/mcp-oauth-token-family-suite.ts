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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatWithOptions } from 'node:util';
import {
  VAULT_SEED_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createFakeSecretProtection } from '../../../../platform/testing/fake-secret-protection';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import type {
  VaultFamilyWriter,
  VaultPutOutcome,
  VaultPutRequest,
  VaultRepository,
} from '../../../../vault/contracts';
import {
  McpOAuthTokenAuthority,
  McpOAuthTokenDocumentTooLargeError,
  McpOAuthTokenStoreUnavailableError,
  createMcpOAuthTokenLegacyGeneration,
  createMcpOAuthTokenVaultFamily,
  mcpOAuthTokenLegacyPaths,
  type McpOAuthTokenDocument,
  type McpOAuthTokenDocumentPort,
  type McpOAuthTokenRecord,
  type McpOAuthTokenVaultFamily,
} from '../../../mcp-oauth';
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
import {
  createVaultFamilySeedModule,
  vaultFamilySeedServed,
} from '../../family-seed-module';
import {
  MIGRATION_ENABLED_SLOTS,
  MIGRATION_SLOTS_AT_PIN,
} from '../../migration-ports';
import { openVaultReadRepository } from '../read-repository';
import { storeFixtureClock, storeFolder } from './store-fixtures';

/*
 * CAN-10812 (CAN-10239 slice 2, S2-1): the `mcp-oauth-tokens` vault family
 * over a real vault store, composed active by the test as S2-3 will ship it:
 * its newest-wins seed through `core.vault.family.seed`, and the token
 * authority's document port. Registered as a fixture of the vault
 * conformance golden, which calls it.
 */

const identity = { brandId: 'canopy', build: 'development' };
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const ACTIVE: DaemonVaultFamilyRow = {
  ...MCP_OAUTH_TOKENS_FAMILY_ROW,
  state: 'active',
};
const SERVER = '11111111-2222-4333-8444-555555555555';
// Plugin server ids are 32-hex digests; no repository holds them.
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
  /** The vault store's folder root. */
  readonly root: string;
  /** Main's token file, as its ciphertext text; null when gone, an Error when unreadable. */
  readonly legacy: { file: string | null | Error };
  /** Calls to the family writer's put, and the test's markers between them. */
  readonly events: string[];
  /** Answers a put instead of the vault; the real put runs when it returns undefined. */
  hooks: {
    put?: (request: VaultPutRequest) => Promise<VaultPutOutcome> | undefined;
    generation?: () => Promise<void>;
    /** The vault's hold point, after a put's intent is recorded and before it commits. */
    hold?: () => Promise<void>;
  };
  readonly kit: ReturnType<typeof createFakeSecretProtection>;
  /** Re-probes the key slot, so the vault sees an injected lock or its clearing. */
  refresh(): Promise<void>;
  entries(): Promise<number>;
  dispose(): void;
}

async function subject(
  options: { readonly row?: DaemonVaultFamilyRow } = {},
): Promise<Subject> {
  const dir = storeFolder();
  const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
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
  const writer: VaultFamilyWriter = {
    family: inner.family,
    put: (request) => {
      events.push('put');
      return hooks.put?.(request) ?? inner.put(request);
    },
    delete: (request) => inner.delete(request),
  };
  let writers = 0;
  let journals = 0;
  const family = createMcpOAuthTokenVaultFamily({
    row,
    identity,
    repository: () => Promise.resolve(reader.repository),
    probeKeyIfDue: () => reader.probeKeyIfDue(),
    // Issued once, as the daemon vault issues them: the family shares both.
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
    dispose: () => {
      reader.dispose();
      store.close();
      dir.remove();
    },
  };
}

/** Main's file now holds `text`; the seed is fenced to it. */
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

/** `core.vault.family.seed` through the dispatcher, result schema included. */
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
  /** Resolves `reached` and waits for {@link release}. */
  pass(): Promise<void>;
  release(): void;
}

function gate(): Gate {
  let reach = (): void => undefined;
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    reached,
    pass: () => {
      reach();
      return released;
    },
    release: () => release(),
  };
}

/** The port, with each write's outcome recorded and reads paused at `pause`. */
function observed(
  port: McpOAuthTokenDocumentPort,
  pause?: Gate,
): { readonly port: McpOAuthTokenDocumentPort; readonly writes: string[] } {
  const writes: string[] = [];
  let paused = false;
  return {
    writes,
    port: {
      read: async () => {
        const read = await port.read();
        if (pause && !paused) {
          paused = true;
          await pause.pass();
        }
        return read;
      },
      write: async (next, expectedRevision, admit) => {
        const written = await port.write(next, expectedRevision, admit);
        writes.push(written.kind);
        return written;
      },
    },
  };
}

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
    it('reserves an owned, journaled newest-wins row read only by the in-daemon authority, and stays inert while reserved', async () => {
      expect(MCP_OAUTH_TOKENS_FAMILY_ROW).toEqual({
        family: 'mcp-oauth-tokens',
        state: 'reserved',
        owner: 'CAN-10239',
        wire: { op: 'family' },
        custody: 'owned',
        seed: 'newest-wins',
        clear: 'allowed',
        codec: 'document',
        label: 'MCP sign-ins',
        legacy: { fileName: 'mcp-oauth-tokens.json' },
        readPurposes: [MCP_OAUTH_TOKEN_AUTHORITY_PURPOSE],
        epoch: false,
        selection: null,
        executionRead: 'debt',
        maxBytes: 900_000,
        journalSlot: 'mcp-oauth-tokens',
      });
      expect(DAEMON_VAULT_FAMILY_ROWS).toContain(MCP_OAUTH_TOKENS_FAMILY_ROW);
      expect(vaultFamilyJournalSlot(MCP_OAUTH_TOKENS_FAMILY_ROW)).toBe(
        'mcp-oauth-tokens',
      );
      expect(servedVaultFamilySeed(MCP_OAUTH_TOKENS_FAMILY_ROW)).toBe(
        'newest-wins',
      );
      // Only with owned custody: a mirror's read fence would delete the copy.
      expect(
        servedVaultFamilySeed({
          ...MCP_OAUTH_TOKENS_FAMILY_ROW,
          custody: 'mirror',
        }),
      ).toBeNull();
      expect(vaultFamilySeedServed(MCP_OAUTH_TOKENS_FAMILY_ROW)).toBe(false);
      expect(vaultFamilySeedServed(ACTIVE)).toBe(true);
      // Never an execution read, even active (CF-0r is unchanged).
      expect(vaultFamilyExecutionReadServed(ACTIVE)).toBe(false);
      // The ADR 7 slot id stays in the catalog; no module serves it.
      expect(MIGRATION_SLOTS_AT_PIN.map((slot) => slot.id)).toContain(
        'mcp-oauth-tokens',
      );
      expect(MIGRATION_ENABLED_SLOTS.map((slot) => slot.id)).not.toContain(
        'mcp-oauth-tokens',
      );

      const reserved = await subject({ row: MCP_OAUTH_TOKENS_FAMILY_ROW });
      try {
        const text = seedText({ [key(SERVER, 'a')]: record('a', T1, 'tok-a') });
        await expect(reserved.family.document.read()).rejects.toBeInstanceOf(
          McpOAuthTokenStoreUnavailableError,
        );
        await expect(
          reserved.family.document.write(
            { version: 1, records: {} },
            null,
            () => true,
          ),
        ).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);
        await expect(mergeSeed(reserved, text)).resolves.toEqual({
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

      const target = await subject();
      try {
        const text = seedText({ [key(SERVER, 'a')]: record('a', T1, 'tok-a') });
        target.legacy.file = `cipher:${text}`;
        // The generic authority's bytes are opaque: it never imports a merge.
        await expect(
          target.family.authority.importIfAbsent({
            source: identity,
            legacyGeneration: sha256(`cipher:${text}`),
            material: Buffer.from(text),
          }),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
        // Nor does the seed serve the row without the family's merge.
        const withoutMerge = { ...target.family, mergeSeed: undefined };
        expect(
          await refusal(
            seedOperation([withoutMerge], {
              generation: sha256(`cipher:${text}`),
              material: text,
            }),
          ),
        ).toMatchObject({ payload: { code: 'core.vault.family.notServed' } });
        expect(await target.entries()).toBe(0);
      } finally {
        target.dispose();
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
        // The token authority reads the plugin's sign-in over the port.
        const authority = new McpOAuthTokenAuthority({
          document: target.family.document,
        });
        await expect(authority.read(PLUGIN, 'default')).resolves.toMatchObject({
          accessToken: 'tok-plugin',
          refreshToken: 'refresh-tok-plugin',
        });
        await expect(authority.read(SERVER, 'c')).resolves.toBeNull();
        // A repeat is unchanged and writes nothing.
        const before = (await target.family.document.read()).revision;
        const puts = target.events.length;
        await expect(seedThroughModule(target, second)).resolves.toEqual({
          family: 'mcp-oauth-tokens',
          outcome: 'unchanged',
          imported: [],
          skipped: [
            { key: A, reason: 'notNewer' },
            { key: B, reason: 'notNewer' },
            { key: C, reason: 'cleared' },
            { key: D, reason: 'cleared' },
            { key: E, reason: 'notNewer' },
            { key: F, reason: 'notNewer' },
            { key: G, reason: 'notNewer' },
          ],
        });
        expect((await target.family.document.read()).revision).toBe(before);
        expect(target.events.length).toBe(puts);
        // A later clear by the authority beats an older seed of that record.
        await expect(authority.clear(PLUGIN, 'default')).resolves.toBe(true);
        const pluginCleared: unknown = expect.arrayContaining([
          { key: F, reason: 'cleared' },
        ]);
        await expect(seedThroughModule(target, second)).resolves.toMatchObject({
          outcome: 'unchanged',
          skipped: pluginCleared,
        });
        await expect(authority.read(PLUGIN, 'default')).resolves.toBeNull();
        // A seed whose material isn't a token document is refused whole.
        for (const bad of [
          'not json',
          JSON.stringify({ version: 2, records: {} }),
          seedText({ [key(SERVER, 'x')]: record('y', T3, 'tok-mismatch') }),
          // JSON's own `__proto__` key, which a literal would make the prototype.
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
        const text = seedText({ [key(SERVER, 'a')]: record('a', T1, 'tok-a') });
        const stale = (call: Promise<unknown>): Promise<void> =>
          expect(refusal(call)).resolves.toMatchObject({
            payload: {
              kind: 'failed_precondition',
              code: 'core.vault.family.staleGeneration',
            },
          });
        target.legacy.file = 'cipher:another file';
        await stale(
          seedOperation([target.family], {
            generation: sha256(`cipher:${text}`),
            material: text,
          }),
        );
        target.legacy.file = null;
        await stale(
          seedOperation([target.family], {
            generation: sha256(`cipher:${text}`),
            material: text,
          }),
        );
        // The file changes after the module's check: the merge re-reads it.
        let calls = 0;
        target.hooks.generation = (): Promise<void> => {
          calls += 1;
          if (calls === 2) target.legacy.file = 'cipher:rewritten by main';
          return Promise.resolve();
        };
        await stale(seedThroughModule(target, text));
        // Main clears the sign-in while the merge waits on the vault: the
        // check right before the put refuses it, so the token never returns.
        calls = 0;
        target.hooks.generation = (): Promise<void> => {
          calls += 1;
          if (calls === 3) target.legacy.file = 'cipher:cleared by main';
          return Promise.resolve();
        };
        await stale(seedThroughModule(target, text));
        // The module's check, the merge's and the put's: the merge's own
        // stale answer is final, with no re-read to classify it.
        expect(calls).toBe(3);
        // Main restores the file after the refusal: still stale, nothing put.
        calls = 0;
        target.hooks.generation = (): Promise<void> => {
          calls += 1;
          if (calls === 3) target.legacy.file = 'cipher:moved by main';
          if (calls === 4) target.legacy.file = `cipher:${text}`;
          return Promise.resolve();
        };
        const puts = target.events.length;
        await stale(seedThroughModule(target, text));
        expect(target.events.length).toBe(puts);
        calls = 0;
        target.hooks.generation = (): Promise<void> => {
          calls += 1;
          if (calls === 3) target.legacy.file = new Error('EACCES');
          return Promise.resolve();
        };
        expect(await refusal(seedThroughModule(target, text))).toMatchObject({
          payload: { code: 'core.vault.family.storageUnavailable' },
        });
        target.hooks.generation = undefined;
        // An unreadable file is a storage failure, never stale.
        target.legacy.file = new Error('EACCES');
        expect(
          await refusal(
            seedOperation([target.family], {
              generation: sha256(`cipher:${text}`),
              material: text,
            }),
          ),
        ).toMatchObject({
          payload: { code: 'core.vault.family.storageUnavailable' },
        });
        expect(await target.entries()).toBe(0);
        expect(target.events).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('refuses what is too large: a seed, a document the port writes, and a merge that would outgrow the row', async () => {
      const target = await subject();
      try {
        const huge = seedText({
          [key(SERVER, 'big')]: bigRecord('big', 900_000),
        });
        expect(Buffer.byteLength(huge)).toBeGreaterThan(900_000);
        let generationReads = 0;
        target.hooks.generation = (): Promise<void> => {
          generationReads += 1;
          return Promise.resolve();
        };
        expect(await refusal(seedThroughModule(target, huge))).toMatchObject({
          payload: {
            kind: 'invalid_argument',
            code: 'core.vault.family.tooLarge',
          },
        });
        expect(generationReads).toBe(0);
        target.hooks.generation = undefined;
        let admitted = 0;
        await expect(
          target.family.document.write(
            {
              version: 1,
              records: {
                [key(SERVER, 'big')]: {
                  ...bigRecord('big', 900_000),
                  revision: 'r',
                },
              },
            },
            null,
            () => {
              admitted += 1;
              return true;
            },
          ),
        ).rejects.toBeInstanceOf(McpOAuthTokenDocumentTooLargeError);
        expect(admitted).toBe(0);
        // Each seed fits, but not both together.
        await expect(
          seedThroughModule(
            target,
            seedText({ [key(SERVER, 'one')]: bigRecord('one', 500_000) }),
          ),
        ).resolves.toMatchObject({ outcome: 'committed' });
        const held = await target.family.document.read();
        expect(
          await refusal(
            seedThroughModule(
              target,
              seedText({ [key(SERVER, 'two')]: bigRecord('two', 500_000) }),
            ),
          ),
        ).toMatchObject({ payload: { code: 'core.vault.family.seedRefused' } });
        expect(await target.family.document.read()).toEqual(held);
        expect(target.events).toEqual(['put']);
      } finally {
        target.dispose();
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
        // Nothing awaits between the admission and the put: a microtask
        // queued by the admission runs only after the put was called.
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
        // Through the authority: a fence that refuses leaves the vault alone.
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

    it('writes only over the revision it read: a stale revision conflicts, and both the authority and the seed retry over the newer document', async () => {
      const target = await subject();
      try {
        const port = target.family.document;
        const one: McpOAuthTokenDocument = {
          version: 1,
          records: {
            [key(SERVER, 'a')]: { ...record('a', T1, 'tok-1'), revision: 'r1' },
          },
        };
        const two: McpOAuthTokenDocument = {
          version: 1,
          records: {
            [key(SERVER, 'a')]: { ...record('a', T2, 'tok-2'), revision: 'r2' },
          },
        };
        const first = await port.write(one, null);
        if (first.kind !== 'committed') throw new Error('Not committed');
        await expect(port.write(two, null)).resolves.toEqual({
          kind: 'revision_conflict',
        });
        await expect(port.write(two, 'not-a-revision')).resolves.toEqual({
          kind: 'revision_conflict',
        });
        const second = await port.write(two, first.revision);
        if (second.kind !== 'committed') throw new Error('Not committed');
        expect(second.revision).not.toBe(first.revision);
        await expect(port.write(one, first.revision)).resolves.toEqual({
          kind: 'revision_conflict',
        });
        expect(await document(target)).toEqual(two);

        // Two authorities over one port: the right one read before the left
        // one's write, so its write conflicts and it retries over it, and
        // neither sign-in is lost.
        const left = new McpOAuthTokenAuthority({ document: port });
        await left.open();
        const pause = gate();
        const rightPort = observed(port, pause);
        const right = new McpOAuthTokenAuthority({ document: rightPort.port });
        const rightSave = right.save(record('r', T2, 'tok-right'));
        await pause.reached;
        await left.save(record('l', T2, 'tok-left'));
        pause.release();
        await rightSave;
        expect(rightPort.writes).toEqual(['revision_conflict', 'committed']);
        await expect(left.read(SERVER, 'r')).resolves.toMatchObject({
          accessToken: 'tok-right',
        });
        await expect(right.read(SERVER, 'l')).resolves.toMatchObject({
          accessToken: 'tok-left',
        });

        // A save over the revision a seed's put is still committing waits
        // for it, conflicts and retries: never an outage.
        const hold = gate();
        target.hooks.hold = (): Promise<void> => hold.pass();
        const savePause = gate();
        const savePort = observed(port, savePause);
        const saving = new McpOAuthTokenAuthority({
          document: savePort.port,
        }).save(record('o', T3, 'tok-overlap'));
        await savePause.reached;
        const seeding = mergeSeed(
          target,
          seedText({
            [key(SERVER, 'held')]: record('held', T1, 'tok-held'),
          }),
        );
        await hold.reached;
        target.hooks.hold = undefined;
        // A read beside the held put waits for it too.
        const reading = target.family.document.read();
        savePause.release();
        // The save's write is queued behind the held put before it commits.
        await new Promise((resolve) => setImmediate(resolve));
        hold.release();
        await expect(seeding).resolves.toMatchObject({ outcome: 'committed' });
        const read = await reading;
        expect(read.document?.records[key(SERVER, 'held')]).toMatchObject({
          accessToken: 'tok-held',
        });
        const savedRevision: unknown = expect.any(String);
        await expect(saving).resolves.toEqual(savedRevision);
        expect(savePort.writes).toEqual(['revision_conflict', 'committed']);
        const overlapped = await document(target);
        expect(overlapped.records[key(SERVER, 'held')]).toMatchObject({
          accessToken: 'tok-held',
        });
        expect(overlapped.records[key(SERVER, 'o')]).toMatchObject({
          accessToken: 'tok-overlap',
        });

        // The authority writes between the seed's read and its put: the
        // seed's put conflicts, and it merges again over the newer document.
        let calls = 0;
        target.hooks.generation = async (): Promise<void> => {
          calls += 1;
          if (calls === 1) await left.save(record('raced', T3, 'tok-raced'));
        };
        const text = seedText({
          [key(SERVER, 'seeded')]: record('seeded', T1, 'tok-seeded'),
        });
        await expect(mergeSeed(target, text)).resolves.toEqual({
          kind: 'merged',
          outcome: 'committed',
          imported: [key(SERVER, 'seeded')],
          skipped: [],
        });
        // Each attempt checks the file before its merge; only the second
        // reached its put, which checks it again.
        expect(calls).toBe(3);
        const after = await document(target);
        expect(after.records[key(SERVER, 'raced')]).toMatchObject({
          accessToken: 'tok-raced',
        });
        expect(after.records[key(SERVER, 'seeded')]).toMatchObject({
          accessToken: 'tok-seeded',
        });
      } finally {
        target.dispose();
      }
    });

    it('throws on an outage instead of answering signed out, and the seed reports it by code', async () => {
      const target = await subject();
      try {
        const authority = new McpOAuthTokenAuthority({
          document: target.family.document,
        });
        await authority.save(record('a', T1, 'tok-a'));
        const text = seedText({ [key(SERVER, 'b')]: record('b', T1, 'tok-b') });
        // The vault isn't holding its key: nothing is accepted.
        target.hooks.put = (): Promise<VaultPutOutcome> =>
          Promise.resolve({ kind: 'blocked', reason: 'locked' });
        await expect(
          target.family.document.write(
            await document(target),
            (await target.family.document.read()).revision,
          ),
        ).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);
        await expect(
          authority.save(record('a', T2, 'tok-a2')),
        ).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);
        expect(await refusal(seedThroughModule(target, text))).toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.vault.family.storageUnavailable',
          },
        });
        // A put that throws may have landed: never reported as written.
        target.hooks.put = (): Promise<VaultPutOutcome> =>
          Promise.reject(new Error('storage fault'));
        await expect(
          target.family.document.write(
            await document(target),
            (await target.family.document.read()).revision,
          ),
        ).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);
        expect(await refusal(seedThroughModule(target, text))).toMatchObject({
          payload: { code: 'core.vault.family.seedRefused' },
        });
        target.hooks.put = undefined;
        await expect(authority.read(SERVER, 'a')).resolves.toMatchObject({
          accessToken: 'tok-a',
        });
        // A document of a later format, as a newer build would write it
        // through the same bound put: an outage, never an empty document,
        // and never replaced. Only its version differs from a valid document.
        const later = Buffer.from('{"version":9,"records":{}}');
        target.hooks.put = (request): undefined => {
          request.material.fill(0x20);
          request.material.set(later);
          return undefined;
        };
        const current = await target.family.document.read();
        await expect(
          target.family.document.write(
            { version: 1, records: {} },
            current.revision,
          ),
        ).resolves.toMatchObject({ kind: 'committed' });
        target.hooks.put = undefined;
        const puts = target.events.length;
        await expect(target.family.document.read()).rejects.toBeInstanceOf(
          McpOAuthTokenStoreUnavailableError,
        );
        await expect(authority.read(SERVER, 'a')).rejects.toBeInstanceOf(
          McpOAuthTokenStoreUnavailableError,
        );
        expect(await refusal(seedThroughModule(target, text))).toMatchObject({
          payload: { code: 'core.vault.family.storageUnavailable' },
        });
        expect(target.events.length).toBe(puts);
      } finally {
        target.dispose();
      }
    });

    it('reads a locked vault as an outage even with no sign-in, and leaves a put the vault never committed unavailable without losing a sign-in', async () => {
      const unavailableStore = (call: Promise<unknown>): Promise<void> =>
        expect(call).rejects.toBeInstanceOf(McpOAuthTokenStoreUnavailableError);

      let target = await subject();
      try {
        await expect(target.family.document.read()).resolves.toEqual({
          document: null,
          revision: null,
        });
        target.kit.inject({ kind: 'locked' });
        await target.refresh();
        expect(target.repository.status().protection.state).toBe('locked');
        await unavailableStore(target.family.document.read());
        await unavailableStore(
          new McpOAuthTokenAuthority({ document: target.family.document }).read(
            SERVER,
            'a',
          ),
        );
        target.kit.clearFaults();
        await target.refresh();
        await expect(target.family.document.read()).resolves.toEqual({
          document: null,
          revision: null,
        });
        // A first save that fails at the vault's hold point leaves an entry
        // its record still pins: an outage, never signed out.
        target.hooks.hold = (): Promise<void> =>
          Promise.reject(new Error('disk full'));
        await unavailableStore(
          new McpOAuthTokenAuthority({ document: target.family.document }).save(
            record('a', T1, 'tok-a'),
          ),
        );
        target.hooks.hold = undefined;
        await unavailableStore(target.family.document.read());
      } finally {
        target.dispose();
      }

      // Declined for S2-1: a replace that fails at the vault's hold point
      // leaves the entry unconfirmed until the vault settles it. Every read,
      // save and seed is an outage, never signed out, and nothing writes
      // over the entry or the sign-in it holds.
      target = await subject();
      try {
        const authority = new McpOAuthTokenAuthority({
          document: target.family.document,
        });
        await authority.save(record('a', T1, 'tok-a'));
        const { revision } = await target.family.document.read();
        target.hooks.hold = (): Promise<void> =>
          Promise.reject(new Error('disk full'));
        await unavailableStore(authority.save(record('b', T1, 'tok-b')));
        target.hooks.hold = undefined;
        const puts = target.events.length;
        await unavailableStore(target.family.document.read());
        await unavailableStore(authority.read(SERVER, 'a'));
        await unavailableStore(
          new McpOAuthTokenAuthority({ document: target.family.document }).save(
            record('c', T1, 'tok-c'),
          ),
        );
        expect(
          await refusal(
            seedThroughModule(
              target,
              seedText({ [key(SERVER, 's')]: record('s', T1, 'tok-s') }),
            ),
          ),
        ).toMatchObject({
          payload: { code: 'core.vault.family.storageUnavailable' },
        });
        expect(target.events.length).toBe(puts);
        const entries = (await target.repository.list()).filter(
          (entry) => entry.family === ACTIVE.family,
        );
        expect(
          entries.map(
            (entry) =>
              `${entry.state} ${entry.ref.entryId}@${String(entry.revision)}`,
          ),
        ).toEqual([`unconfirmed ${String(revision)}`]);
      } finally {
        target.dispose();
      }
    });

    it('never lets a token reach a log, an error, a result or the vault folder in plain text', async () => {
      const logged: string[] = [];
      // As the console prints them, but untruncated.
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
        // Every console method logs through the capture, which sees a token
        // nested deep in a logged object or past a long string's cut-off.
        for (const spy of spies)
          expect(spy.getMockImplementation()).toBe(capture);
        capture('probe', {
          at: { depth: { four: { deep: 'capture-probe-9c1e' } } },
          long: `${'x'.repeat(20_000)}capture-probe-4b7d`,
        });
        const probe = logged.join('\n');
        logged.length = 0;
        expect(probe).toContain('capture-probe-9c1e');
        expect(probe).toContain('capture-probe-4b7d');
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
        // The vault seals what it stores: no file under its folder holds it.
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
  // Main's overrides move both folders, as they move main's.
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
  // An unreadable file stops the lookup: never the next file's generation.
  rmSync(current);
  mkdirSync(current);
  await expect(generation(identity)).rejects.toThrow(
    'Legacy generation unavailable.',
  );
}
