import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFakeSecretProtection } from '../../../../platform/testing/fake-secret-protection';
import type {
  VaultFamilyWriter,
  VaultRepository,
} from '../../../../vault/contracts';
import {
  openVaultReadRepository,
  type LegacyDeletionJournal,
  type VaultReadRepository,
} from '../read-repository';
import {
  VAULT_STORE_FILE,
  type VaultMigrationUpdate,
  type VaultStore,
  type VaultStoreFaults,
} from '../store';
import {
  putIntent,
  storeFixtureClock,
  storeFolder,
  writeTestHeader,
  type StoreFolder,
} from './store-fixtures';
import { createDaemonVault } from '../../daemon-vault';
import { runVaultRepositoryConformance } from '../../../../vault/testing';
import { createDurableVaultSubject } from './durable-subject';
import {
  daemonVaultFamilyRowForKind,
  GITHUB_PAT_OWNED_FAMILY_ROW,
  LINEAR_TOKEN_FAMILY_ROW,
  LINEAR_TOKEN_OWNED_FAMILY_ROW,
  servedVaultFamilySeed,
  vaultFamilyJournalSlot,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
  USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
  WORKFLOW_VAULT_KEYS_FAMILY_ROW,
  type DaemonVaultFamilyRow,
} from '../../families';
import { encodeWorkflowRecordKeyDocument } from '../../../workflow/sealed-records';
import { randomBytes } from 'node:crypto';
import {
  createVaultFamilyAuthority,
  type VaultFamilyAuthority,
  type VaultFamilyPresenceSource,
} from '../../github-credential-authority';
import {
  VAULT_FAMILY_CLEARED,
  VAULT_FAMILY_OWNED_PUT_GENERATION,
  type VaultFamilyJournal,
} from '../family-custody';
import {
  createDefaultEnvironmentConfig,
  defaultEnvironmentNames,
} from '../../../../user-environment';
import {
  createUserEnvironmentVault,
  UserEnvironmentNotReadyError,
} from '../../user-environment-copy';
import { encodeUserEnvironmentDocument } from '../../user-environment-document';
import { vaultFamilySeedServed } from '../../family-seed-module';
import type { McpServerSecretsDocument } from '../../mcp-server-secrets-document';
import {
  createMcpServerSecretsVault,
  McpServerSecretsOverflowError,
} from '../../mcp-server-secrets-store';
import { registerModelGatewayCustodySuite } from './model-gateway-custody-suite';
import { registerMcpOAuthTokenFamilySuite } from './mcp-oauth-token-family-suite';
import { registerGatewayBrokerSuite } from '../../../model-broker/__tests__/gateway-broker-suite';
import { registerGatewayRouteAuthoritySuite } from '../../../model-broker/__tests__/gateway-route-authority-suite';
import {
  createLegacyCredentialDeletion,
  decodeLegacyDeletionRecord,
} from '../../legacy-credential-deletion';

// The shared V0 kit, unchanged, on the durable store (CAN-5448).
runVaultRepositoryConformance({ describe, it }, createDurableVaultSubject);

// Startup refuses incompatible stores before any slot admission, without reset.
describe('native startup durable refusal', () => {
  it.each(['older', 'newer', 'same-version-modified'] as const)(
    'preserves schema and header semantics after %s schema refusal',
    async (damage) => {
      const dir = storeFolder();
      const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
      try {
        const store = await dir.opened();
        const opened = await openVaultReadRepository({
          store,
          slots: kit.port,
          signal: new AbortController().signal,
          clock: storeFixtureClock,
        });
        if (opened.kind !== 'opened') throw new Error('Initialization refused');
        opened.vault.dispose();
        store.close();
        const path = join(dir.folder, VAULT_STORE_FILE);
        const db = new DatabaseSync(path);
        if (damage === 'same-version-modified')
          db.exec('ALTER TABLE vault_entries ADD COLUMN foreign_column TEXT');
        else
          db.prepare(
            "UPDATE vault_meta SET value = ? WHERE key = 'schema_version'",
          ).run(damage === 'older' ? '0' : '2');
        const before = {
          schema: db
            .prepare(
              'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
            )
            .all(),
          meta: db.prepare('SELECT * FROM vault_meta ORDER BY key').all(),
          header: db.prepare('SELECT * FROM vault_header').all(),
        };
        db.close();
        const write = jest.spyOn(kit.port, 'writeKeySlot');
        expect(await dir.open()).toEqual({
          kind: 'store_unavailable',
          step: 'schema',
        });
        const status = jest.spyOn(kit.port, 'status');
        const vault = createDaemonVault({
          secureDataRoot: dir.root,
          platform: { os: 'darwin', secureFiles: dir.secureFiles },
          slots: kit.port,
        });
        await vault.service.start?.(new AbortController().signal);
        expect(vault.status().protection.state).toBe('unavailable');
        expect(write).not.toHaveBeenCalled();
        expect(status).not.toHaveBeenCalled();
        await vault.dispose();
        const after = new DatabaseSync(path);
        try {
          expect({
            schema: after
              .prepare(
                'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
              )
              .all(),
            meta: after.prepare('SELECT * FROM vault_meta ORDER BY key').all(),
            header: after.prepare('SELECT * FROM vault_header').all(),
          }).toEqual(before);
        } finally {
          after.close();
        }
      } finally {
        dir.remove();
      }
    },
  );

  // CAN-9055 B3: a key slot write that outlasts the read budget refuses the
  // migration slot, so the daemon declines the copy instead of stalling it.
  it('refuses the migration slot when its key write outlasts the read budget', async () => {
    const dir = storeFolder();
    const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
    const write = jest.spyOn(kit.port, 'writeKeySlot');
    kit.inject({ kind: 'abort' });
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: kit.port,
      migrationSlots: ['remote-control-device-key'],
      readTimeoutMs: 50,
    });
    try {
      await expect(
        vault.migrationSlot('remote-control-device-key'),
      ).rejects.toThrow();
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[2].signal.aborted).toBe(true);
    } finally {
      await vault.dispose();
      dir.remove();
    }
  });

  it('a copied foreign vault refuses key use without creating a replacement slot', async () => {
    const source = storeFolder();
    const target = storeFolder();
    const sourceKit = createFakeSecretProtection({ backend: 'macos_keychain' });
    const targetKit = createFakeSecretProtection({ backend: 'macos_keychain' });
    try {
      const store = await source.opened();
      const opened = await openVaultReadRepository({
        store,
        slots: sourceKit.port,
        signal: new AbortController().signal,
        clock: storeFixtureClock,
      });
      if (opened.kind !== 'opened') throw new Error('Initialization refused');
      const header = store.header;
      opened.vault.dispose();
      store.close();
      mkdirSync(target.folder, { mode: 0o700 });
      copyFileSync(
        join(source.folder, VAULT_STORE_FILE),
        join(target.folder, VAULT_STORE_FILE),
      );
      const copied = await target.opened();
      const write = jest.spyOn(targetKit.port, 'writeKeySlot');
      try {
        const read = await openVaultReadRepository({
          store: copied,
          slots: targetKit.port,
          signal: new AbortController().signal,
          clock: storeFixtureClock,
        });
        if (read.kind !== 'opened') throw new Error('Metadata open refused');
        expect(read.vault.repository.status().protection.state).toBe(
          'key_missing',
        );
        expect(copied.header).toEqual(header);
        expect(write).not.toHaveBeenCalled();
        read.vault.dispose();
      } finally {
        copied.close();
      }
    } finally {
      source.remove();
      target.remove();
    }
  });
});

// CAN-10265 CF-0b (r6 §6 C′, q-15 "a"): each family's custody record lives in
// its `slot_migration_v1:<family>` row and commits in the same transaction as
// the family's put or delete intent; `owned` custody and the fenced clear.
describe('family custody journal (CF-0b)', () => {
  const SLOT = 'test.family';
  const custody = (
    expected: string | null,
    next: string,
    slot = SLOT,
  ): VaultMigrationUpdate => ({ expected, next, slot, custody: true });
  const metaRows = (store: VaultStore): unknown[] =>
    store
      .listIntents()
      .map((intent) => intent.idempotencyKey)
      .concat(store.readMigrationJournal(SLOT) ?? []);

  describe('store', () => {
    let dir: StoreFolder;
    beforeEach(() => {
      dir = storeFolder();
    });
    afterEach(() => dir.remove());

    it('writes the record and the intent in one transaction, and refuses both on a stale record', async () => {
      const store = await dir.opened();
      try {
        writeTestHeader(store);
        expect(
          store.recordIntent(putIntent('a'), custody(null, 'one')),
        ).toMatchObject({
          kind: 'written',
        });
        expect(metaRows(store)).toEqual(['a', 'one']);
        // A stale expected value refuses the intent with the record.
        expect(
          store.recordIntent(putIntent('b'), custody(null, 'two')),
        ).toEqual({
          kind: 'not_written',
          step: 'precondition',
        });
        const remove = {
          ...putIntent('c', 'entry-a'),
          kind: 'delete' as const,
          expectedRevision: 0,
        };
        expect(store.recordIntent(remove, custody('stale', 'stale'))).toEqual({
          kind: 'not_written',
          step: 'precondition',
        });
        // A delete's fence leaves the record as it was.
        expect(store.recordIntent(remove, custody('one', 'one'))).toMatchObject(
          {
            kind: 'written',
          },
        );
        expect(metaRows(store)).toEqual(['a', 'c', 'one']);
      } finally {
        store.close();
      }
    });

    it.each([
      ['another family', custody(null, 'x', 'other.family'), putIntent('k')],
      ["Copilot's rows", custody(null, 'x', 'copilot-account'), putIntent('k')],
      [
        'a copy slot',
        { ...custody(null, 'x'), copy: true as const },
        putIntent('k'),
      ],
      ['a retirement', { ...custody(null, 'x'), retire: 1 }, putIntent('k')],
      ['an import key', custody(null, 'x'), putIntent(`migration:${SLOT}:k`)],
    ])('refuses a custody record bound to %s', async (_name, update, draft) => {
      const store = await dir.opened();
      try {
        writeTestHeader(store);
        expect(store.recordIntent(draft, update)).toEqual({
          kind: 'not_written',
          step: 'precondition',
        });
        expect(store.listIntents()).toEqual([]);
        expect(store.readMigrationJournal(SLOT)).toBeNull();
        expect(store.readMigrationJournal('other.family')).toBeNull();
      } finally {
        store.close();
      }
    });

    // The crash matrix: a fault before the sync, a lost sync, and a sync that
    // landed but reported failure. Only a reopen shows the uncertain two.
    it.each([
      ['before the sync', 'beforeSync', false],
      ['in a lost sync', 'lost', false],
      ['in a sync that landed', 'landed', true],
    ] as const)(
      'lands the record with its intent or neither, faulted %s',
      async (_name, fault, lands) => {
        let armed = false;
        const faults: VaultStoreFaults = {
          beforeSync: () => {
            if (armed && fault === 'beforeSync') throw new Error('injected');
          },
          sync: (commit) => {
            if (!armed || fault === 'beforeSync') return commit();
            if (fault === 'landed') commit();
            throw new Error('injected');
          },
        };
        const store = await dir.opened(faults);
        try {
          writeTestHeader(store);
          armed = true;
          const written = store.recordIntent(
            putIntent('a'),
            custody(null, 'one'),
          );
          armed = false;
          expect(written.kind).toBe(
            fault === 'beforeSync' ? 'not_written' : 'uncertain',
          );
          if (fault !== 'beforeSync') expect(store.reopen()).toBe(true);
          expect(metaRows(store)).toEqual(lands ? ['a', 'one'] : []);
        } finally {
          store.close();
        }
      },
    );
  });

  const identity = { brandId: 'canopy', build: 'development' };
  const generation = (value: string): string =>
    createHash('sha256').update(value).digest('hex');
  interface Subject {
    readonly store: VaultStore;
    readonly reader: VaultReadRepository;
    readonly journal: VaultFamilyJournal;
    readonly writer: VaultFamilyWriter;
    readonly legacy: { current: string | null };
    readonly authority: VaultFamilyAuthority & VaultFamilyPresenceSource;
    readonly folder: string;
    readonly kit: ReturnType<typeof createFakeSecretProtection>;
    stored(): Promise<string | null>;
    /** Closes the store and keeps its files. */
    close(): void;
    /** Closes, runs `edit` on the file, and opens it again with the same key. */
    restart(edit: (db: DatabaseSync) => void): Promise<Subject>;
    /** Closes, writes through a reader without the family's journal, and reopens. */
    unbound(
      write: (writer: VaultFamilyWriter) => Promise<unknown>,
    ): Promise<Subject>;
    dispose(): void;
  }
  async function subject(
    row: DaemonVaultFamilyRow = GITHUB_PAT_OWNED_FAMILY_ROW,
    faults?: VaultStoreFaults,
    from?: {
      readonly dir: StoreFolder;
      readonly kit: ReturnType<typeof createFakeSecretProtection>;
    },
    minProbeIntervalMs?: number,
  ): Promise<Subject> {
    const dir = from?.dir ?? storeFolder();
    const kit =
      from?.kit ?? createFakeSecretProtection({ backend: 'macos_keychain' });
    const store = await dir.opened(faults);
    const opened = await openVaultReadRepository({
      store,
      slots: kit.port,
      signal: new AbortController().signal,
      clock: storeFixtureClock,
      minProbeIntervalMs,
    });
    if (opened.kind !== 'opened') throw new Error('Initialization refused');
    const reader = opened.vault;
    const journal = reader.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    const writer = reader.writer(row.family);
    const legacy = { current: 'ciphertext one' as string | null };
    const authority = createVaultFamilyAuthority({
      row,
      identity,
      repository: () => Promise.resolve(reader.repository),
      probeKeyIfDue: () => reader.probeKeyIfDue(),
      writer: () => Promise.resolve(writer),
      journal: () => Promise.resolve(journal),
      legacyGeneration: () =>
        Promise.resolve(legacy.current && generation(legacy.current)),
    });
    return {
      store,
      reader,
      journal,
      writer,
      legacy,
      authority,
      folder: dir.folder,
      kit,
      async stored(): Promise<string | null> {
        const resolved = await authority.resolve(
          row.readPurposes[0] ?? 'git-push',
        );
        if (resolved.kind !== 'available') return null;
        const value = Buffer.from(resolved.material).toString('utf8');
        resolved.material.fill(0);
        return value;
      },
      close(): void {
        reader.dispose();
        store.close();
      },
      async restart(edit): Promise<Subject> {
        reader.dispose();
        store.close();
        const db = new DatabaseSync(join(dir.folder, VAULT_STORE_FILE));
        try {
          edit(db);
        } finally {
          db.close();
        }
        return subject(row, faults, { dir, kit });
      },
      async unbound(write): Promise<Subject> {
        reader.dispose();
        store.close();
        const raw = await dir.opened();
        const opened = await openVaultReadRepository({
          store: raw,
          slots: kit.port,
          signal: new AbortController().signal,
          clock: storeFixtureClock,
        });
        if (opened.kind !== 'opened') throw new Error('Initialization refused');
        try {
          await write(opened.vault.writer(row.family));
        } finally {
          opened.vault.dispose();
          raw.close();
        }
        return subject(row, faults, { dir, kit });
      },
      dispose(): void {
        reader.dispose();
        store.close();
        dir.remove();
      },
    };
  }
  const write = (
    target: Subject,
    secret: string,
    ifAbsent = false,
  ): ReturnType<VaultFamilyAuthority['set']> => {
    const input = {
      source: identity,
      legacyGeneration: target.legacy.current
        ? generation(target.legacy.current)
        : 'gone',
      material: Buffer.from(secret),
    };
    return ifAbsent
      ? target.authority.importIfAbsent(input)
      : target.authority.set(input);
  };

  it('owns the PAT: the record commits with each put, names its pin, and outlives the legacy file', async () => {
    const target = await subject();
    try {
      await expect(write(target, 'first-pat')).resolves.toEqual({
        kind: 'committed',
      });
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'github-pat.owned',
        label: 'GitHub',
        revision: 0,
      });
      const read = target.journal.read();
      expect(read).toMatchObject({
        kind: 'read',
        record: {
          version: 1,
          family: 'github-pat.owned',
          revision: 1,
          custody: 'owned',
          fence: {
            source: identity,
            pin: { ref: entry?.ref, revision: 0 },
            legacyGeneration: generation('ciphertext one'),
          },
        },
      });
      await expect(write(target, 'second-pat')).resolves.toEqual({
        kind: 'committed',
      });
      expect(target.journal.read()).toMatchObject({
        record: { revision: 2, fence: { pin: { revision: 1 } } },
      });
      // Owned: the vault copy is authoritative, so a new legacy generation
      // or a removed legacy file never deletes it.
      target.legacy.current = 'ciphertext two';
      expect(await target.stored()).toBe('second-pat');
      target.legacy.current = null;
      expect(await target.stored()).toBe('second-pat');
      expect(await target.reader.repository.list()).toHaveLength(1);
    } finally {
      target.dispose();
    }
  });

  // Every journaled entry point classifies the family the same way (§3 rule
  // 2): custody × state × operation, each from a fresh vault. A seed writes
  // `legacy`, a set `typed`; `after` is the next resolve.
  const MIRROR_ROW: DaemonVaultFamilyRow = {
    ...GITHUB_PAT_OWNED_FAMILY_ROW,
    state: 'active',
    custody: 'mirror',
    seed: 'converge',
  };
  // CAN-10549: install-once is create-only but for a held copy, whose
  // differing bytes are a conflict (the seed writes `legacy` over `held`).
  const INSTALL_ONCE_ROW: DaemonVaultFamilyRow = {
    ...GITHUB_PAT_OWNED_FAMILY_ROW,
    state: 'active',
    seed: 'install-once',
  };
  type Mutation = Awaited<ReturnType<VaultFamilyAuthority['set']>>;
  /** A string is an available resolve of that secret. */
  type Expected = Mutation | string;
  const OPERATIONS = ['resolve', 'set', 'seed', 'clear'] as const;
  type FamilyOperation = (typeof OPERATIONS)[number];
  const committed = { kind: 'committed' } as const;
  const unchanged = { kind: 'unchanged' } as const;
  const missing = { kind: 'absent', reason: 'absent' } as const;
  const stale = { kind: 'absent', reason: 'stale' } as const;
  const unconfirmed = { kind: 'blocked', reason: 'unconfirmed' } as const;
  const unavailable = { kind: 'blocked', reason: 'unavailable' } as const;
  const unparsed = {
    ...unavailable,
    fenceReadFailure: 'parse_failed',
  } as const;
  const keyless = { kind: 'blocked', reason: 'locked' } as const;
  const conflict = { kind: 'conflict' } as const;
  interface Commits {
    readonly faults: VaultStoreFaults;
    /** Fails the entry commit (the second store write) of the next write. */
    failNext(): void;
  }
  function commits(): Commits {
    let writes = 0;
    let fail = false;
    return {
      faults: {
        beforeWrite: (): void => {
          writes += 1;
          if (fail && writes === 2) {
            fail = false;
            throw new Error('injected commit');
          }
        },
      },
      failNext(): void {
        writes = 0;
        fail = true;
      },
    };
  }
  async function failing(
    fault: Commits,
    run: () => Promise<Mutation>,
  ): Promise<void> {
    fault.failNext();
    await expect(run()).resolves.toMatchObject(unavailable);
  }
  async function outcome(
    target: Subject,
    operation: FamilyOperation,
  ): Promise<Expected> {
    if (operation === 'set') return write(target, 'typed');
    if (operation === 'seed') return write(target, 'legacy', true);
    if (operation === 'clear') return target.authority.clear();
    const resolved = await target.authority.resolve('git-push');
    if (resolved.kind !== 'available') return resolved;
    const value = Buffer.from(resolved.material).toString('utf8');
    resolved.material.fill(0);
    return value;
  }
  type Setup = (
    target: Subject,
    fault: Commits,
    row: DaemonVaultFamilyRow,
  ) => Promise<Subject>;
  const held: Setup = async (target) => {
    await expect(write(target, 'held')).resolves.toEqual(committed);
    return target;
  };
  const FAMILY_STATES: Readonly<Record<string, Setup>> = {
    unwritten: (target) => Promise.resolve(target),
    // A record and no entry.
    cleared: async (target) => {
      await write(target, 'old');
      await expect(target.authority.clear()).resolves.toEqual(committed);
      return target;
    },
    // Cleared before any write: only the marker (finding 1).
    'cleared before any write': async (target) => {
      await expect(target.authority.clear()).resolves.toEqual(committed);
      expect(target.journal.readStored()).toBe(VAULT_FAMILY_CLEARED);
      return target;
    },
    held,
    'held, legacy file moved': async (target) => {
      await held(target, commits(), GITHUB_PAT_OWNED_FAMILY_ROW);
      target.legacy.current = 'ciphertext two';
      return target;
    },
    // A seed's create whose entry commit failed (finding 2).
    'placeholder by seed': async (target, fault) => {
      await failing(fault, () => write(target, 'never committed', true));
      return target;
    },
    // Its replace of that placeholder failed too: the record names revision 1.
    'placeholder by seed, replace failed': async (target, fault) => {
      await failing(fault, () => write(target, 'never committed', true));
      await failing(fault, () => write(target, 'never committed', true));
      return target;
    },
    // A seed committed; a set's replace failed over its bytes.
    'seeded, set failed': async (target, fault) => {
      await expect(write(target, 'old', true)).resolves.toEqual(committed);
      await failing(fault, () => write(target, 'never committed'));
      return target;
    },
    // Seeded, cleared, then a set whose create failed (L5).
    'placeholder by set': async (target, fault) => {
      await write(target, 'old', true);
      await expect(target.authority.clear()).resolves.toEqual(committed);
      await failing(fault, () => write(target, 'never committed'));
      return target;
    },
    'pinned, corrupt': async (target) => {
      await held(target, commits(), GITHUB_PAT_OWNED_FAMILY_ROW);
      return target.restart((db) =>
        db.exec('UPDATE vault_entries SET tag = zeroblob(16)'),
      );
    },
    // A replace whose entry commit failed: the record names a later revision.
    unpinned: async (target, fault) => {
      await held(target, fault, GITHUB_PAT_OWNED_FAMILY_ROW);
      await failing(fault, () => write(target, 'never committed'));
      return target;
    },
    damaged: async (target) => {
      await held(target, commits(), GITHUB_PAT_OWNED_FAMILY_ROW);
      return target.unbound((writer) =>
        writer.put({
          entryId: null,
          expectedRevision: null,
          family: 'github-pat.owned',
          label: 'GitHub',
          material: Buffer.from('second'),
          expiresAt: null,
          idempotencyKey: 'second-create',
        }),
      );
    },
    unreadable: async (target) => {
      await held(target, commits(), GITHUB_PAT_OWNED_FAMILY_ROW);
      expect(
        target.store.writeMigrationJournal({
          expected: target.journal.readStored(),
          next: 'a record this build cannot read',
          slot: 'github-pat.owned',
        }).kind,
      ).toBe('written');
      return target;
    },
    // The other custody's authority wrote it (L2).
    'other custody': async (target, _fault, row) => {
      const other = createVaultFamilyAuthority({
        row: row.custody === 'owned' ? MIRROR_ROW : GITHUB_PAT_OWNED_FAMILY_ROW,
        identity,
        repository: () => Promise.resolve(target.reader.repository),
        probeKeyIfDue: () => target.reader.probeKeyIfDue(),
        writer: () => Promise.resolve(target.writer),
        journal: () => Promise.resolve(target.journal),
        legacyGeneration: () => Promise.resolve(generation('ciphertext one')),
      });
      await expect(
        other.set({
          source: identity,
          legacyGeneration: generation('ciphertext one'),
          material: Buffer.from('held'),
        }),
      ).resolves.toEqual(committed);
      return target;
    },
    locked: async (target) => {
      await held(target, commits(), GITHUB_PAT_OWNED_FAMILY_ROW);
      target.kit.inject({ kind: 'locked' });
      return target.restart(() => undefined);
    },
  };
  /** Per state: resolve, set, seed, clear. */
  const FAMILY_TABLE: Readonly<
    Record<
      'owned' | 'mirror' | 'install-once',
      Readonly<
        Record<string, readonly [Expected, Mutation, Mutation, Mutation]>
      >
    >
  > = {
    owned: {
      unwritten: [missing, committed, committed, committed],
      cleared: [missing, committed, stale, committed],
      'cleared before any write': [missing, committed, stale, committed],
      held: ['held', committed, unchanged, committed],
      'held, legacy file moved': ['held', committed, unchanged, committed],
      'placeholder by seed': [unconfirmed, committed, committed, committed],
      'placeholder by seed, replace failed': [
        unconfirmed,
        committed,
        committed,
        committed,
      ],
      // Never a seed's to replace: a set wrote after it.
      'seeded, set failed': [unconfirmed, committed, unconfirmed, committed],
      'placeholder by set': [unconfirmed, committed, unconfirmed, committed],
      // The write path refuses to replace a corrupt revision: clear, then set.
      'pinned, corrupt': [unavailable, unavailable, unavailable, committed],
      unpinned: [unconfirmed, committed, unconfirmed, committed],
      damaged: [unconfirmed, unconfirmed, unconfirmed, committed],
      unreadable: [unparsed, committed, unparsed, committed],
      'other custody': [unparsed, committed, unparsed, committed],
      locked: [keyless, keyless, keyless, committed],
    },
    mirror: {
      unwritten: [missing, committed, committed, committed],
      cleared: [missing, committed, committed, committed],
      'cleared before any write': [missing, committed, committed, committed],
      held: ['held', committed, unchanged, committed],
      'held, legacy file moved': [stale, committed, committed, committed],
      'placeholder by seed': [unconfirmed, committed, committed, committed],
      // Unpinned under converge: resolve deletes it.
      'placeholder by seed, replace failed': [
        stale,
        committed,
        committed,
        committed,
      ],
      'seeded, set failed': [stale, committed, committed, committed],
      'placeholder by set': [unconfirmed, committed, committed, committed],
      'pinned, corrupt': [unavailable, unavailable, unavailable, committed],
      unpinned: [stale, committed, committed, committed],
      damaged: [unconfirmed, unconfirmed, unconfirmed, committed],
      unreadable: [unparsed, committed, unparsed, committed],
      'other custody': [unparsed, committed, unparsed, committed],
      locked: [keyless, keyless, keyless, committed],
    },
    // Owned, with only the held rows' seed changed. A row that may be cleared
    // stays cleared; only a never-cleared one reinstalls (the recovery test).
    'install-once': {
      unwritten: [missing, committed, committed, committed],
      cleared: [missing, committed, stale, committed],
      'cleared before any write': [missing, committed, stale, committed],
      held: ['held', committed, conflict, committed],
      'held, legacy file moved': ['held', committed, conflict, committed],
      'placeholder by seed': [unconfirmed, committed, committed, committed],
      'placeholder by seed, replace failed': [
        unconfirmed,
        committed,
        committed,
        committed,
      ],
      'seeded, set failed': [unconfirmed, committed, unconfirmed, committed],
      'placeholder by set': [unconfirmed, committed, unconfirmed, committed],
      'pinned, corrupt': [unavailable, unavailable, unavailable, committed],
      unpinned: [unconfirmed, committed, unconfirmed, committed],
      damaged: [unconfirmed, unconfirmed, unconfirmed, committed],
      unreadable: [unparsed, committed, unparsed, committed],
      'other custody': [unparsed, committed, unparsed, committed],
      locked: [keyless, keyless, keyless, committed],
    },
  };
  /** The next resolve: what a commit wrote, or the state's own resolve. */
  function after(
    operation: FamilyOperation,
    result: Expected,
    before: Expected,
  ): Expected {
    if (typeof result !== 'string' && result.kind === 'committed')
      return operation === 'set'
        ? 'typed'
        : operation === 'seed'
          ? 'legacy'
          : missing;
    // A resolve that reports stale has deleted the copy.
    if (operation === 'resolve')
      return typeof result !== 'string' && result.kind === 'absent'
        ? missing
        : result;
    return before;
  }

  it.each(
    (['owned', 'mirror', 'install-once'] as const).flatMap((custody) =>
      Object.entries(FAMILY_TABLE[custody]).flatMap(([state, expected]) =>
        OPERATIONS.map(
          (operation, index) =>
            [custody, state, operation, expected[index], expected[0]] as const,
        ),
      ),
    ),
  )(
    'classifies a journaled family: %s custody, %s, %s',
    async (custody, state, operation, expected, before) => {
      const row =
        custody === 'owned'
          ? GITHUB_PAT_OWNED_FAMILY_ROW
          : custody === 'mirror'
            ? MIRROR_ROW
            : INSTALL_ONCE_ROW;
      const setup = FAMILY_STATES[state];
      if (!setup) throw new Error(`No setup for ${state}`);
      const fault = commits();
      let target = await subject(row, fault.faults);
      try {
        target = await setup(target, fault, row);
        await expect(outcome(target, operation)).resolves.toEqual(expected);
        if (expected === undefined) throw new Error('No expectation');
        await expect(outcome(target, 'resolve')).resolves.toEqual(
          after(operation, expected, before),
        );
      } finally {
        target.dispose();
      }
    },
  );

  it('resolves a pinned copy on the first try once the due probe loads the key', async () => {
    const dir = storeFolder();
    const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
    const from = { dir, kit };
    let target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, undefined, from);
    try {
      await expect(write(target, 'held')).resolves.toEqual(committed);
      target.close();
      kit.inject({ kind: 'locked' });
      // Every probe is due, so the resolve's own probe is the one that unlocks.
      target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, undefined, from, 0);
      expect(await target.reader.repository.list()).toMatchObject([
        { state: 'locked' },
      ]);
      kit.clearFaults();
      await expect(outcome(target, 'resolve')).resolves.toBe('held');
    } finally {
      target.dispose();
    }
  });

  it.each([
    ['an unwritten family', false, false],
    ['the cleared marker', false, true],
    ['a record', true, true],
    ['a copy another clear deleted first', true, false],
  ] as const)(
    'refuses a clear over %s once another authority saved after it listed the family (q-6)',
    async (_name, written, clearedFirst) => {
      let race: (() => Promise<void>) | null = null;
      const target = await subject();
      try {
        if (written) await write(target, 'old');
        if (clearedFirst)
          await expect(target.authority.clear()).resolves.toEqual(committed);
        const repository = target.reader.repository;
        const raced: VaultRepository = {
          get: (ref) => repository.get(ref),
          list: async () => {
            const rows = await repository.list();
            const run = race;
            race = null;
            await run?.();
            return rows;
          },
          admit: (pin) => repository.admit(pin),
          status: () => repository.status(),
        };
        const clearing = createVaultFamilyAuthority({
          row: GITHUB_PAT_OWNED_FAMILY_ROW,
          identity,
          repository: () => Promise.resolve(raced),
          probeKeyIfDue: () => target.reader.probeKeyIfDue(),
          writer: () => Promise.resolve(target.writer),
          journal: () => Promise.resolve(target.journal),
          legacyGeneration: () => Promise.resolve(generation('ciphertext one')),
        });
        race = async (): Promise<void> => {
          // The listed copy is gone before the clear's own delete runs.
          if (written && !clearedFirst)
            await expect(target.authority.clear()).resolves.toEqual(committed);
          await expect(write(target, 'saved')).resolves.toEqual(committed);
        };
        await expect(clearing.clear()).resolves.toEqual(unconfirmed);
        expect(race).toBeNull();
        expect(await target.stored()).toBe('saved');
        // Once nothing races it, the clear deletes the copy.
        await expect(clearing.clear()).resolves.toEqual(committed);
        expect(await target.reader.repository.list()).toEqual([]);
        await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
      } finally {
        target.dispose();
      }
    },
  );

  it('leaves the cleared marker when a clear deletes a copy no record names, so a seed stays out', async () => {
    const fault = commits();
    let target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, fault.faults);
    try {
      // A placeholder with no record: a failed create whose rows went missing.
      await failing(fault, () => write(target, 'never committed', true));
      target = await target.restart((db) =>
        db.exec(
          "DELETE FROM vault_meta WHERE key LIKE 'slot_migration_%:github-pat.owned'",
        ),
      );
      expect(target.journal.readStored()).toBeNull();
      expect(await target.reader.repository.list()).toEqual([
        expect.objectContaining({ state: 'unconfirmed' }),
      ]);
      // The marker commits with the delete intent, so a failed tombstone
      // leaves it over the copy, which still reads as one no record names.
      await failing(fault, () => target.authority.clear());
      expect(target.journal.readStored()).toBe(VAULT_FAMILY_CLEARED);
      await expect(outcome(target, 'resolve')).resolves.toEqual(unconfirmed);
      await expect(write(target, 'legacy', true)).resolves.toEqual(unconfirmed);
      await expect(target.authority.clear()).resolves.toEqual(committed);
      expect(await target.reader.repository.list()).toEqual([]);
      expect(target.journal.readStored()).toBe(VAULT_FAMILY_CLEARED);
      await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
      await expect(write(target, 'typed')).resolves.toEqual(committed);
      expect(await target.stored()).toBe('typed');
    } finally {
      target.dispose();
    }
  });

  it('commits a repeat clear without a store write, so a failing store does not refuse it', async () => {
    let fail = false;
    const target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, {
      beforeWrite: (): void => {
        if (fail) throw new Error('injected write');
      },
    });
    try {
      await write(target, 'old');
      await expect(target.authority.clear()).resolves.toEqual(committed);
      fail = true;
      await expect(target.authority.clear()).resolves.toEqual(committed);
    } finally {
      target.dispose();
    }
  });

  it('refuses every write of the family that is not bound to its record', async () => {
    const target = await subject();
    try {
      await expect(
        target.writer.put({
          entryId: null,
          expectedRevision: null,
          family: 'github-pat.owned',
          label: 'GitHub',
          material: Buffer.from('unbound'),
          expiresAt: null,
          idempotencyKey: 'unbound-put',
        }),
      ).resolves.toEqual({ kind: 'refused', reason: 'closure_unrecorded' });
      expect(await target.reader.repository.list()).toEqual([]);
      expect(target.journal.readStored()).toBeNull();
      await expect(write(target, 'bound')).resolves.toEqual({
        kind: 'committed',
      });
      const [entry] = await target.reader.repository.list();
      if (!entry) throw new Error('No entry');
      await expect(
        target.writer.delete({
          ref: entry.ref,
          expectedRevision: entry.revision,
          idempotencyKey: 'unbound-delete',
        }),
      ).resolves.toEqual({ kind: 'refused', reason: 'closure_unrecorded' });
      expect(await target.stored()).toBe('bound');
    } finally {
      target.dispose();
    }
  });

  it('fences an owned clear by its record: a write committed after the clear read it keeps the newer copy (q-6)', async () => {
    let race: (() => Promise<void>) | null = null;
    const target = await subject();
    try {
      await expect(write(target, 'older')).resolves.toEqual({
        kind: 'committed',
      });
      const before = target.journal.readStored();
      // The clear reads the record, then the entries. A write committed
      // between the two leaves the entry revision the clear deletes current,
      // so only the record CAS can refuse it.
      const repository = target.reader.repository;
      const raced: VaultRepository = {
        get: (ref) => repository.get(ref),
        list: async () => {
          const run = race;
          race = null;
          await run?.();
          return repository.list();
        },
        admit: (pin) => repository.admit(pin),
        status: () => repository.status(),
      };
      const authority = (
        over: VaultRepository,
      ): ReturnType<typeof createVaultFamilyAuthority> =>
        createVaultFamilyAuthority({
          row: GITHUB_PAT_OWNED_FAMILY_ROW,
          identity,
          repository: () => Promise.resolve(over),
          probeKeyIfDue: () => target.reader.probeKeyIfDue(),
          writer: () => Promise.resolve(target.writer),
          journal: () => Promise.resolve(target.journal),
          legacyGeneration: () =>
            Promise.resolve(
              target.legacy.current && generation(target.legacy.current),
            ),
        });
      const clearing = authority(raced);
      // Another authority over the same journal (its own queue) saves.
      const other = authority(repository);
      race = async (): Promise<void> => {
        await expect(
          other.set({
            source: identity,
            legacyGeneration: generation('ciphertext one'),
            material: Buffer.from('newer'),
          }),
        ).resolves.toEqual({ kind: 'committed' });
      };
      await expect(clearing.clear()).resolves.toEqual({
        kind: 'blocked',
        reason: 'unconfirmed',
      });
      expect(race).toBeNull();
      expect(target.journal.readStored()).not.toBe(before);
      expect(target.journal.read()).toMatchObject({
        record: { revision: 2, fence: { pin: { revision: 1 } } },
      });
      expect(await target.stored()).toBe('newer');
      // Once nothing races it, the same clear commits.
      await expect(clearing.clear()).resolves.toEqual({ kind: 'committed' });
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(write(target, 'newest')).resolves.toEqual({
        kind: 'committed',
      });
      // A record that moved without a new entry refuses the delete as well.
      const moved = target.journal.readStored();
      race = (): Promise<void> => {
        expect(
          target.store.writeMigrationJournal({
            expected: moved,
            next: 'a record a write committed meanwhile',
            slot: 'github-pat.owned',
          }).kind,
        ).toBe('written');
        return Promise.resolve();
      };
      await expect(clearing.clear()).resolves.toEqual({
        kind: 'blocked',
        reason: 'unconfirmed',
      });
      expect(race).toBeNull();
      expect(await target.reader.repository.list()).toEqual([
        expect.objectContaining({
          family: 'github-pat.owned',
          state: 'available',
        }),
      ]);
      // An unreadable record blocks reads and seeds but never a clear.
      await expect(target.authority.resolve('git-push')).resolves.toEqual({
        kind: 'blocked',
        reason: 'unavailable',
        fenceReadFailure: 'parse_failed',
      });
      await expect(write(target, 'seed', true)).resolves.toMatchObject({
        kind: 'blocked',
        reason: 'unavailable',
      });
      await expect(target.authority.clear()).resolves.toEqual({
        kind: 'committed',
      });
      expect(await target.reader.repository.list()).toEqual([]);
      // A set replaces it (a damaged record, or a newer build's codec after a
      // downgrade), so the family is never unwritable for good.
      expect(target.store.readMigrationJournal('github-pat.owned')).toBe(
        'a record a write committed meanwhile',
      );
      await expect(write(target, 'saved again')).resolves.toEqual({
        kind: 'committed',
      });
      expect(target.journal.read()).toMatchObject({
        record: { revision: 1, custody: 'owned' },
      });
      expect(await target.stored()).toBe('saved again');
    } finally {
      target.dispose();
    }
  });

  it.each([
    ['saves', false],
    ['seeds', true],
  ] as const)(
    'creates one entry when two first writes race: the later one %s under a record that moved',
    async (_name, ifAbsent) => {
      let race: (() => Promise<void>) | null = null;
      const target = await subject();
      try {
        // The race lands after a write lists the family's entries: only a
        // record read before the listing fences that stale empty snapshot.
        const repository = target.reader.repository;
        const raced: VaultRepository = {
          get: (ref) => repository.get(ref),
          list: async () => {
            const rows = await repository.list();
            const run = race;
            race = null;
            await run?.();
            return rows;
          },
          admit: (pin) => repository.admit(pin),
          status: () => repository.status(),
        };
        const authority = (
          over: VaultRepository,
        ): ReturnType<typeof createVaultFamilyAuthority> =>
          createVaultFamilyAuthority({
            row: GITHUB_PAT_OWNED_FAMILY_ROW,
            identity,
            repository: () => Promise.resolve(over),
            probeKeyIfDue: () => target.reader.probeKeyIfDue(),
            writer: () => Promise.resolve(target.writer),
            journal: () => Promise.resolve(target.journal),
            legacyGeneration: () =>
              Promise.resolve(generation('ciphertext one')),
          });
        const input = (
          secret: string,
        ): Parameters<VaultFamilyAuthority['set']>[0] => ({
          source: identity,
          legacyGeneration: generation('ciphertext one'),
          material: Buffer.from(secret),
        });
        const later = authority(raced);
        // Another authority over the same writer and journal (its own queue).
        const other = authority(repository);
        race = async (): Promise<void> => {
          await expect(other.set(input('first'))).resolves.toEqual({
            kind: 'committed',
          });
        };
        await expect(
          ifAbsent
            ? later.importIfAbsent(input('second'))
            : later.set(input('second')),
        ).resolves.toEqual({ kind: 'blocked', reason: 'unconfirmed' });
        expect(race).toBeNull();
        expect(await target.reader.repository.list()).toEqual([
          expect.objectContaining({ revision: 0, state: 'available' }),
        ]);
        expect(target.journal.read()).toMatchObject({
          record: { revision: 1, fence: { pin: { revision: 0 } } },
        });
        expect(await target.stored()).toBe('first');
        // Retried, it sees the entry: a set replaces it, a seed keeps it.
        await expect(
          ifAbsent
            ? later.importIfAbsent(input('second'))
            : later.set(input('second')),
        ).resolves.toEqual({ kind: ifAbsent ? 'unchanged' : 'committed' });
        expect(await target.stored()).toBe(ifAbsent ? 'first' : 'second');
        expect(await target.reader.repository.list()).toHaveLength(1);
      } finally {
        target.dispose();
      }
    },
  );

  it('refuses a bound create while the family has an entry, even under the current record', async () => {
    const target = await subject();
    try {
      await expect(write(target, 'first')).resolves.toEqual({
        kind: 'committed',
      });
      const stored = target.journal.readStored();
      // The intent transaction checks the family's entries, not only the CAS.
      await expect(
        target.journal.bind(
          'second-create',
          {
            kind: 'put',
            expected: stored,
            custody: 'owned',
            source: identity,
            legacyGeneration: generation('ciphertext one'),
            by: 'set',
          },
          () =>
            target.writer.put({
              entryId: null,
              expectedRevision: null,
              family: 'github-pat.owned',
              label: 'GitHub',
              material: Buffer.from('second'),
              expiresAt: null,
              idempotencyKey: 'second-create',
            }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'closure_unrecorded' });
      expect(await target.reader.repository.list()).toHaveLength(1);
      expect(target.journal.readStored()).toBe(stored);
      expect(await target.stored()).toBe('first');
      // Once a clear removes the entry, a create commits again.
      await expect(target.authority.clear()).resolves.toEqual({
        kind: 'committed',
      });
      await expect(write(target, 'after clear')).resolves.toEqual({
        kind: 'committed',
      });
      expect(await target.stored()).toBe('after clear');
    } finally {
      target.dispose();
    }
  });

  it('commits only the intent its record names: a retried older replace never lands under a newer record', async () => {
    // The record commits with the put's intent; the entry's own commit fails.
    let writes = 0;
    let failCommit = false;
    let target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, {
      beforeWrite: () => {
        writes += 1;
        if (failCommit && writes === 2) throw new Error('injected commit');
      },
    });
    try {
      await expect(write(target, 'first')).resolves.toEqual({
        kind: 'committed',
      });
      const [entry] = await target.reader.repository.list();
      if (!entry) throw new Error('No entry');
      const request = (
        key: string,
      ): Parameters<VaultFamilyWriter['put']>[0] => ({
        ref: entry.ref,
        expectedRevision: entry.revision,
        label: 'GitHub',
        material: Buffer.from(key),
        expiresAt: null,
        idempotencyKey: key,
      });
      const replace = (key: string): ReturnType<VaultFamilyWriter['put']> =>
        target.journal.bind(
          key,
          {
            kind: 'put',
            expected: target.journal.readStored(),
            custody: 'owned',
            source: identity,
            legacyGeneration: generation('ciphertext one'),
            by: 'set',
          },
          () => target.writer.put(request(key)),
        );
      // Two replaces against the same revision both fail after their
      // intents (and records) are durable: both records pin revision 1.
      for (const key of ['older', 'newer']) {
        writes = 0;
        failCommit = true;
        await expect(replace(key)).resolves.toMatchObject({
          kind: 'unavailable',
        });
        failCommit = false;
      }
      expect(target.journal.read()).toMatchObject({
        record: {
          revision: 3,
          fence: { pin: { revision: 1 } },
          intent: 'newer',
        },
      });
      // The older intent's retry reuses its durable intent, but the record
      // names the newer one, so its bytes never commit.
      await expect(target.writer.put(request('older'))).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(await target.reader.repository.list()).toEqual([
        expect.objectContaining({ revision: 0 }),
      ]);
      await expect(target.authority.resolve('git-push')).resolves.toEqual({
        kind: 'blocked',
        reason: 'unconfirmed',
      });
      // A restart rebuilds the receipt from the durable intent: still refused.
      target = await target.restart(() => undefined);
      await expect(target.writer.put(request('older'))).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(await target.reader.repository.list()).toEqual([
        expect.objectContaining({ revision: 0 }),
      ]);
      // The named intent's retry commits and is served.
      await expect(target.writer.put(request('newer'))).resolves.toMatchObject({
        kind: 'committed',
        pin: { revision: 1 },
      });
      expect(await target.stored()).toBe('newer');
      await expect(target.writer.put(request('older'))).resolves.toEqual({
        kind: 'revision_conflict',
        currentRevision: 1,
      });
      expect(await target.stored()).toBe('newer');
    } finally {
      target.dispose();
    }
  });

  it.each([
    [
      "a newer build's marker",
      "UPDATE vault_meta SET value = '2' WHERE key = 'slot_migration_format:github-pat.owned'",
    ],
    [
      'a missing marker',
      "DELETE FROM vault_meta WHERE key = 'slot_migration_format:github-pat.owned'",
    ],
    [
      'a missing record',
      "DELETE FROM vault_meta WHERE key = 'slot_migration_v1:github-pat.owned'",
    ],
  ])(
    'recovers a family whose record rows hold %s: set and clear replace them, reads and seeds refuse',
    async (_name, damage) => {
      let target = await subject();
      try {
        await expect(write(target, 'first')).resolves.toEqual({
          kind: 'committed',
        });
        target = await target.restart((db) => db.exec(damage));
        await expect(target.authority.resolve('git-push')).resolves.toEqual({
          kind: 'blocked',
          reason: 'unavailable',
          fenceReadFailure: 'parse_failed',
        });
        await expect(write(target, 'seed', true)).resolves.toEqual({
          kind: 'blocked',
          reason: 'unavailable',
          fenceReadFailure: 'parse_failed',
        });
        // An explicit set replaces the entry and writes a record of its own.
        await expect(write(target, 'saved')).resolves.toEqual({
          kind: 'committed',
        });
        expect(target.journal.read()).toMatchObject({
          record: { revision: 1, fence: { pin: { revision: 1 } } },
        });
        expect(await target.stored()).toBe('saved');
        target = await target.restart((db) => db.exec(damage));
        // A clear fences on the damaged rows as they are and leaves them.
        const damaged = target.journal.readStored();
        await expect(target.authority.clear()).resolves.toEqual({
          kind: 'committed',
        });
        expect(await target.reader.repository.list()).toEqual([]);
        expect(target.journal.readStored()).toBe(damaged);
        await expect(write(target, 'again')).resolves.toEqual({
          kind: 'committed',
        });
        expect(await target.stored()).toBe('again');
      } finally {
        target.dispose();
      }
    },
  );

  // CAN-10292: the historical Linear row, a journaled mirror (q-15 C′).
  it('converges the Linear mirror on its journal: written when absent, unchanged when fenced, refused when stale, and a fenced clear (q-6)', async () => {
    const row = LINEAR_TOKEN_FAMILY_ROW;
    expect(row).toMatchObject({
      state: 'active',
      custody: 'mirror',
      seed: 'converge',
      journalSlot: 'linear-token',
    });
    let race: (() => Promise<void>) | null = null;
    const target = await subject(row);
    try {
      await expect(write(target, 'seeded', true)).resolves.toEqual(committed);
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'linear-token',
        label: 'Linear',
        revision: 0,
      });
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'linear-token',
          revision: 1,
          custody: 'mirror',
          by: 'seed',
          fence: {
            source: identity,
            pin: { ref: entry?.ref, revision: 0 },
            legacyGeneration: generation('ciphertext one'),
          },
        },
      });
      const fenced = target.journal.readStored();
      await expect(write(target, 'other', true)).resolves.toEqual(unchanged);
      expect(await target.reader.repository.list()).toEqual([entry]);
      expect(target.journal.readStored()).toBe(fenced);
      expect(await target.stored()).toBe('seeded');
      // Bytes read before a re-save: the seed and the set are both stale.
      const late = (): Parameters<VaultFamilyAuthority['set']>[0] => ({
        source: identity,
        legacyGeneration: generation('ciphertext zero'),
        material: Buffer.from('late'),
      });
      await expect(target.authority.importIfAbsent(late())).resolves.toEqual(
        stale,
      );
      await expect(target.authority.set(late())).resolves.toEqual(stale);
      expect(target.journal.readStored()).toBe(fenced);
      expect(await target.stored()).toBe('seeded');
      // A re-save the copy missed: the seed rewrites it.
      target.legacy.current = 'ciphertext two';
      await expect(write(target, 'rotated', true)).resolves.toEqual(committed);
      expect(await target.stored()).toBe('rotated');

      // The clear reads the record, then the entries; a save committed
      // between the two moves the record, so its delete is refused.
      const repository = target.reader.repository;
      const raced: VaultRepository = {
        get: (ref) => repository.get(ref),
        list: async () => {
          const run = race;
          race = null;
          await run?.();
          return repository.list();
        },
        admit: (pin) => repository.admit(pin),
        status: () => repository.status(),
      };
      const clearing = createVaultFamilyAuthority({
        row,
        identity,
        repository: () => Promise.resolve(raced),
        probeKeyIfDue: () => target.reader.probeKeyIfDue(),
        writer: () => Promise.resolve(target.writer),
        journal: () => Promise.resolve(target.journal),
        legacyGeneration: () =>
          Promise.resolve(
            target.legacy.current && generation(target.legacy.current),
          ),
      });
      race = async (): Promise<void> => {
        await expect(write(target, 'resaved')).resolves.toEqual(committed);
      };
      await expect(clearing.clear()).resolves.toEqual(unconfirmed);
      expect(race).toBeNull();
      expect(await target.stored()).toBe('resaved');
      await expect(clearing.clear()).resolves.toEqual(committed);
      expect(await target.reader.repository.list()).toEqual([]);
      expect(target.journal.readStored()).not.toBeNull();
      await expect(
        target.authority.resolve('execution-secret'),
      ).resolves.toEqual(missing);
      // Mirror custody: the legacy file stays authoritative, so a seed of its
      // current bytes restores the copy (an owned family would stay cleared).
      await expect(write(target, 'reseeded', true)).resolves.toEqual(committed);
      expect(await target.stored()).toBe('reseeded');
    } finally {
      target.dispose();
    }
  });

  // CAN-10295: the production environments row, a journaled document mirror.
  it('converges the environments mirror on its journal: the document bound to its generation, deleted when it moves, its 900 KB bound, and no clear', async () => {
    const row = USER_ENVIRONMENT_SECRETS_FAMILY_ROW;
    expect(row).toMatchObject({
      state: 'active',
      custody: 'mirror',
      seed: 'converge',
      clear: 'never',
      codec: 'document',
      journalSlot: 'user-environment-secrets',
      maxBytes: 900_000,
    });
    const denied = { kind: 'blocked', reason: 'denied' } as const;
    const target = await subject(row);
    try {
      const document = '{"version":2,"environments":[]}';
      await expect(write(target, document, true)).resolves.toEqual(committed);
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'user-environment-secrets',
        label: 'Environments',
        revision: 0,
      });
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'user-environment-secrets',
          custody: 'mirror',
          by: 'seed',
          fence: {
            source: identity,
            pin: { ref: entry?.ref, revision: 0 },
            legacyGeneration: generation('ciphertext one'),
          },
        },
      });
      await expect(write(target, 'other', true)).resolves.toEqual(unchanged);
      expect(await target.stored()).toBe(document);
      // Every clear is refused; the legacy file stays authoritative.
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
      // Main rewrote its file: the copy bound to the old generation is
      // deleted on the next read, never served.
      target.legacy.current = 'ciphertext two';
      await expect(
        target.authority.resolve('execution-secret'),
      ).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
      // The row's bound, below the vault's 1 MB entry.
      await expect(write(target, 'x'.repeat(900_001), true)).resolves.toEqual(
        denied,
      );
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(write(target, 'y'.repeat(900_000), true)).resolves.toEqual(
        committed,
      );
      expect((await target.stored())?.length).toBe(900_000);
    } finally {
      target.dispose();
    }
  });

  // CAN-5865 q-11 route B: the production Windows device-key row, a journaled
  // secret mirror that no purpose resolves and nothing clears.
  it('converges the Windows device-key mirror on its journal: pinned to its generation, unchanged when fenced, never cleared or resolved, replaced when the key file moves', async () => {
    const row = REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW;
    const denied = { kind: 'blocked', reason: 'denied' } as const;
    const target = await subject(row);
    const stored = async (): Promise<string | null> => {
      const [entry, ...more] = await target.reader.repository.list();
      if (!entry || more.length > 0) return null;
      const read = await target.reader.repository.get(entry.ref);
      if (read.kind !== 'available') return null;
      try {
        return Buffer.from(read.material).toString('utf8');
      } finally {
        read.material.fill(0);
      }
    };
    try {
      await expect(write(target, 'pkcs8 one', true)).resolves.toEqual(
        committed,
      );
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'remote-control-device-key.mirror',
        label: 'Remote Control device key',
        revision: 0,
      });
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'remote-control-device-key.mirror',
          custody: 'mirror',
          by: 'seed',
          fence: {
            source: identity,
            pin: { ref: entry?.ref, revision: 0 },
            legacyGeneration: generation('ciphertext one'),
          },
        },
      });
      // Fenced to the same generation: a repeat seed changes nothing.
      await expect(write(target, 'pkcs8 other', true)).resolves.toEqual(
        unchanged,
      );
      expect(await stored()).toBe('pkcs8 one');
      // No purpose reads it in-daemon, and no clear removes it.
      for (const purpose of ['execution-secret', 'git-push', ''])
        await expect(target.authority.resolve(purpose)).resolves.toEqual(
          denied,
        );
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
      // The key file moved: a seed fenced to the old generation is refused,
      // and the new key's seed replaces the copy under a new record.
      target.legacy.current = 'ciphertext two';
      await expect(
        target.authority.importIfAbsent({
          source: identity,
          legacyGeneration: generation('ciphertext one'),
          material: Buffer.from('pkcs8 one'),
        }),
      ).resolves.toEqual(stale);
      await expect(write(target, 'pkcs8 two', true)).resolves.toEqual(
        committed,
      );
      expect(await stored()).toBe('pkcs8 two');
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'remote-control-device-key.mirror',
          fence: { legacyGeneration: generation('ciphertext two') },
        },
      });
    } finally {
      target.dispose();
    }
  });

  // CAN-10549 (WF-1b): the first active owned row. The key document is
  // installed once and never replaced; a differing seed is a conflict.
  it('installs the workflow data keys once: committed then unchanged, a differing document a conflict that writes nothing, never cleared, and kept when the key file moves', async () => {
    const row = WORKFLOW_VAULT_KEYS_FAMILY_ROW;
    const denied = { kind: 'blocked', reason: 'denied' } as const;
    const keyDocument = (): string =>
      encodeWorkflowRecordKeyDocument({
        transcript: randomBytes(32),
        attachment: randomBytes(32),
        metadata: randomBytes(32),
      });
    const first = keyDocument();
    const second = keyDocument();
    const target = await subject(row);
    try {
      await expect(write(target, first, true)).resolves.toEqual(committed);
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'workflow-vault-keys',
        label: 'Workflow data keys',
        revision: 0,
      });
      const record = target.journal.readStored();
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'workflow-vault-keys',
          custody: 'owned',
          by: 'seed',
          fence: { pin: { ref: entry?.ref, revision: 0 } },
        },
      });
      await expect(write(target, first, true)).resolves.toEqual(unchanged);
      // Same length, other keys: refused, and the copy and record stay.
      expect(second).toHaveLength(first.length);
      await expect(write(target, second, true)).resolves.toEqual(conflict);
      await expect(write(target, `${first} `, true)).resolves.toEqual(conflict);
      expect(await target.reader.repository.list()).toEqual([entry]);
      expect(target.journal.readStored()).toBe(record);
      expect(await target.stored()).toBe(first);
      // Only the workflow-seal purpose resolves it, and no clear removes it.
      for (const purpose of ['execution-secret', 'git-push', ''])
        await expect(target.authority.resolve(purpose)).resolves.toEqual(
          denied,
        );
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
      // Owned: a moved or removed key file deletes nothing; a seed must still
      // carry the current generation, and with no file there is none.
      target.legacy.current = 'ciphertext two';
      expect(await target.stored()).toBe(first);
      await expect(
        target.authority.importIfAbsent({
          source: identity,
          legacyGeneration: generation('ciphertext one'),
          material: Buffer.from(first),
        }),
      ).resolves.toEqual(stale);
      await expect(write(target, second, true)).resolves.toEqual(conflict);
      target.legacy.current = null;
      expect(await target.stored()).toBe(first);
      await expect(write(target, first, true)).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([entry]);
      expect(target.journal.readStored()).toBe(record);
    } finally {
      target.dispose();
    }
  });

  // The documented conflict recovery: the entry deleted out of band (the
  // custody record stays), then a restart. The never-cleared row takes the
  // next seed; a create-only row stays cleared.
  it('reinstalls the workflow data keys after their entry is deleted out of band, keeping create-only rows cleared', async () => {
    const keyDocument = (): string =>
      encodeWorkflowRecordKeyDocument({
        transcript: randomBytes(32),
        attachment: randomBytes(32),
        metadata: randomBytes(32),
      });
    const planted = keyDocument();
    const real = keyDocument();
    const deleteEntries =
      (family: string) =>
      (db: DatabaseSync): void => {
        db.prepare('DELETE FROM vault_entries WHERE family = ?').run(family);
      };
    let target = await subject(WORKFLOW_VAULT_KEYS_FAMILY_ROW);
    try {
      await expect(write(target, planted, true)).resolves.toEqual(committed);
      await expect(write(target, real, true)).resolves.toEqual(conflict);
      const [old] = await target.reader.repository.list();
      const record = target.journal.readStored();
      target = await target.restart(deleteEntries('workflow-vault-keys'));
      expect(await target.reader.repository.list()).toEqual([]);
      expect(target.journal.readStored()).toBe(record);
      expect(await target.stored()).toBeNull();
      await expect(write(target, real, true)).resolves.toEqual(committed);
      const [entry] = await target.reader.repository.list();
      expect(entry?.ref.entryId).not.toBe(old?.ref.entryId);
      expect(target.journal.read()).toMatchObject({
        record: {
          custody: 'owned',
          by: 'seed',
          fence: { pin: { ref: entry?.ref } },
        },
      });
      expect(await target.stored()).toBe(real);
      // Installed again, so it is install-once again.
      await expect(write(target, real, true)).resolves.toEqual(unchanged);
      await expect(write(target, planted, true)).resolves.toEqual(conflict);
      expect(await target.stored()).toBe(real);
      // A seed still needs the current generation.
      target = await target.restart(deleteEntries('workflow-vault-keys'));
      target.legacy.current = null;
      await expect(write(target, real, true)).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
    } finally {
      target.dispose();
    }
    let owned = await subject(GITHUB_PAT_OWNED_FAMILY_ROW);
    try {
      await expect(write(owned, 'held', true)).resolves.toEqual(committed);
      owned = await owned.restart(deleteEntries('github-pat.owned'));
      await expect(write(owned, 'legacy', true)).resolves.toEqual(stale);
      expect(await owned.reader.repository.list()).toEqual([]);
    } finally {
      owned.dispose();
    }
  });

  it.each([
    ['a locked vault', { kind: 'blocked', reason: 'locked' }, keyless],
    [
      'an unconfirmed entry',
      { kind: 'unconfirmed', state: 'unconfirmed' },
      unconfirmed,
    ],
    ['a missing entry', { kind: 'not_found', reason: 'deleted' }, unconfirmed],
    ['another revision', 'moved', unconfirmed],
  ] as const)(
    'refuses an install-once seed it cannot compare: %s writes nothing',
    async (_name, read, expected) => {
      const row = WORKFLOW_VAULT_KEYS_FAMILY_ROW;
      const target = await subject(row);
      try {
        const held = encodeWorkflowRecordKeyDocument({
          transcript: randomBytes(32),
          attachment: randomBytes(32),
          metadata: randomBytes(32),
        });
        await expect(write(target, held, true)).resolves.toEqual(committed);
        const [entry] = await target.reader.repository.list();
        if (!entry) throw new Error('No entry');
        const record = target.journal.readStored();
        const repository = target.reader.repository;
        const comparing: VaultRepository = {
          get: async (ref) => {
            if (read !== 'moved') return read;
            const outcome = await repository.get(ref);
            return outcome.kind === 'available'
              ? {
                  ...outcome,
                  pin: { ...outcome.pin, revision: outcome.pin.revision + 1 },
                }
              : outcome;
          },
          list: () => repository.list(),
          admit: (pin) => repository.admit(pin),
          status: () => repository.status(),
        };
        const seeding = createVaultFamilyAuthority({
          row,
          identity,
          repository: () => Promise.resolve(comparing),
          probeKeyIfDue: () => target.reader.probeKeyIfDue(),
          writer: () => Promise.resolve(target.writer),
          journal: () => Promise.resolve(target.journal),
          legacyGeneration: () => Promise.resolve(generation('ciphertext one')),
        });
        for (const material of [held, `${held} `])
          await expect(
            seeding.importIfAbsent({
              source: identity,
              legacyGeneration: generation('ciphertext one'),
              material: Buffer.from(material),
            }),
          ).resolves.toEqual(expected);
        expect(await repository.list()).toEqual([entry]);
        expect(target.journal.readStored()).toBe(record);
        expect(await target.stored()).toBe(held);
      } finally {
        target.dispose();
      }
    },
  );

  const environmentNames = defaultEnvironmentNames('Canopy');
  const documentWith = (value: string): string => {
    const config = createDefaultEnvironmentConfig(
      '2026-12-16T00:00:00.000Z',
      environmentNames,
    );
    const [first, ...rest] = config.environments;
    if (!first) throw new Error('No default environment');
    return encodeUserEnvironmentDocument({
      ...config,
      environments: [
        { ...first, variables: [{ key: 'K', value, secret: true }] },
        ...rest,
      ],
    });
  };
  const seedAs = (
    legacy: string,
    material: string,
  ): Parameters<VaultFamilyAuthority['importIfAbsent']>[0] => ({
    source: identity,
    legacyGeneration: generation(legacy),
    material: Buffer.from(material),
  });
  const notReadyReason = (call: () => unknown): unknown => {
    try {
      return call();
    } catch (error) {
      return error instanceof UserEnvironmentNotReadyError
        ? error.reason
        : error;
    }
  };

  // CAN-10295: the injector's copy carries the generation its authority
  // checked, so a file that goes A→B→A around a refresh serves nothing.
  it('labels the environments copy with the generation its authority checked, and admits only a document it decodes', async () => {
    const target = await subject(USER_ENVIRONMENT_SECRETS_FAMILY_ROW);
    // The file reads B only while the authority checks it.
    let during: string | null = null;
    const raced: VaultFamilyAuthority = {
      ...target.authority,
      resolve: async (purpose) => {
        const settled = target.legacy.current;
        if (during !== null) target.legacy.current = during;
        try {
          return await target.authority.resolve(purpose);
        } finally {
          target.legacy.current = settled;
        }
      },
    };
    const vault = createUserEnvironmentVault({
      authority: raced,
      identity,
      legacyGeneration: () =>
        Promise.resolve(
          target.legacy.current && generation(target.legacy.current),
        ),
      names: environmentNames,
    });
    const notReady = (): unknown =>
      notReadyReason(() => vault.injector.inject());
    try {
      target.legacy.current = 'ciphertext B';
      await expect(
        target.authority.importIfAbsent(
          seedAs('ciphertext B', documentWith('from-B')),
        ),
      ).resolves.toEqual(committed);
      // A→B→A: both of the injector's reads see A, the authority sees B and
      // serves B's copy. It is never cached as A's, with no commit to follow.
      target.legacy.current = 'ciphertext A';
      during = 'ciphertext B';
      await expect(vault.injector.prime()).rejects.toMatchObject({
        reason: 'stale',
      });
      expect(notReady()).toBe('stale');
      during = null;
      // An undecodable document never claims A's generation...
      for (const material of ['{not json', '{"version":2}', '[]'])
        await expect(
          vault.family.authority.importIfAbsent(
            seedAs('ciphertext A', material),
          ),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
      expect(target.journal.read()).toMatchObject({
        record: { fence: { legacyGeneration: generation('ciphertext B') } },
      });
      // ...so A's write-through commits rather than answering `unchanged`.
      await expect(
        vault.family.authority.importIfAbsent(
          seedAs('ciphertext A', documentWith('from-A')),
        ),
      ).resolves.toEqual(committed);
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({ K: 'from-A' });
    } finally {
      target.dispose();
    }
  });

  // CAN-10295: readings apply in the order they happen, so a prime never
  // launches with a copy older than the file it read; and a removed file
  // still lets the authority delete the copy it no longer binds.
  it('never serves an older environments copy when readings finish out of order, and deletes the copy once the file is gone', async () => {
    const target = await subject(USER_ENVIRONMENT_SECRETS_FAMILY_ROW);
    // While `holding`, each injector reading waits for the test to answer it.
    let holding = false;
    const answers: Array<(value: string | null) => void> = [];
    // Deletes the file right after the authority's check, before the
    // injector's own reading.
    let deleteAfterResolve = false;
    const raced: VaultFamilyAuthority = {
      ...target.authority,
      resolve: async (purpose) => {
        try {
          return await target.authority.resolve(purpose);
        } finally {
          if (deleteAfterResolve) target.legacy.current = null;
          deleteAfterResolve = false;
        }
      },
    };
    const vault = createUserEnvironmentVault({
      authority: raced,
      identity,
      legacyGeneration: () =>
        holding
          ? new Promise<string | null>((answer) => answers.push(answer))
          : Promise.resolve(
              target.legacy.current && generation(target.legacy.current),
            ),
      names: environmentNames,
    });
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    };
    const entries = async (): Promise<number> =>
      (await target.reader.repository.list()).length;
    const seed = async (legacy: string, value: string): Promise<void> => {
      target.legacy.current = legacy;
      await expect(
        vault.family.authority.importIfAbsent(
          seedAs(legacy, documentWith(value)),
        ),
      ).resolves.toEqual(committed);
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({ K: value });
    };
    try {
      await seed('ciphertext A', 'from-A');
      holding = true;
      const first = vault.injector.prime();
      await settle();
      const second = vault.injector.prime();
      await settle();
      holding = false;
      // Main rewrote its file and its write-through hasn't committed. The
      // newest pending reading answers A, then the oldest B; with readings
      // run one at a time they're the same, and the second prime reads B.
      target.legacy.current = 'ciphertext B';
      answers.at(-1)?.(generation('ciphertext A'));
      await settle();
      answers[0]?.(generation('ciphertext B'));
      const settled = await Promise.allSettled([first, second]);
      expect(settled.map(({ status }) => status)).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(settled[1]).toMatchObject({ reason: { reason: 'stale' } });
      expect(notReadyReason(() => vault.injector.inject())).toBe('stale');

      // The by-reference reader without a file: no reference resolves, and
      // the stale copy is deleted rather than kept at rest.
      await seed('ciphertext B', 'from-B');
      expect(await entries()).toBe(1);
      target.legacy.current = null;
      await expect(
        vault.executionSource.values(new AbortController().signal),
      ).resolves.toEqual(new Map());
      expect(await entries()).toBe(0);
      // The injector's refresh without a file: the default config, and the
      // same deletion.
      await seed('ciphertext C', 'from-C');
      expect(await entries()).toBe(1);
      target.legacy.current = null;
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({});
      expect(await entries()).toBe(0);
      // Deleted after the authority checked it, a file leaves its copy for
      // one prime; the next prime, still without a file, deletes it.
      await seed('ciphertext D', 'from-D');
      target.legacy.current = 'ciphertext E';
      await expect(
        target.authority.importIfAbsent(
          seedAs('ciphertext E', documentWith('from-E')),
        ),
      ).resolves.toEqual(committed);
      deleteAfterResolve = true;
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({});
      expect(await entries()).toBe(1);
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({});
      expect(await entries()).toBe(0);
    } finally {
      target.dispose();
    }
  });

  it("reopens a store another family's uncertain commit faulted before reading the record", async () => {
    let armed = false;
    const target = await subject(GITHUB_PAT_OWNED_FAMILY_ROW, {
      sync: (commit) => {
        if (!armed) return commit();
        armed = false;
        throw new Error('injected lost sync');
      },
    });
    const other = target.reader.writer('linear-token');
    const fault = async (key: string): Promise<void> => {
      armed = true;
      await expect(
        other.put({
          entryId: null,
          expectedRevision: null,
          family: 'linear-token',
          label: 'Linear',
          material: Buffer.from('other'),
          expiresAt: null,
          idempotencyKey: key,
        }),
      ).resolves.toMatchObject({ kind: 'outcome_unknown' });
      expect(target.store.state).toBe('faulted');
    };
    try {
      await expect(write(target, 'first')).resolves.toEqual({
        kind: 'committed',
      });
      await fault('lost-one');
      await expect(write(target, 'saved')).resolves.toEqual({
        kind: 'committed',
      });
      expect(await target.stored()).toBe('saved');
      await fault('lost-two');
      await expect(target.authority.clear()).resolves.toEqual({
        kind: 'committed',
      });
      expect(
        (await target.reader.repository.list()).filter(
          (entry) => entry.family === 'github-pat.owned',
        ),
      ).toEqual([]);
    } finally {
      target.dispose();
    }
  });

  it('binds each record to its vault, family and codec', async () => {
    const target = await subject();
    try {
      await expect(write(target, 'pat')).resolves.toEqual({
        kind: 'committed',
      });
      const stored = target.journal.readStored();
      if (stored === null) throw new Error('No record');
      // One journal per family: no second journal, and no copy slot over it.
      expect(target.reader.openFamilyJournal('github-pat.owned')).toBeNull();
      expect(target.reader.openMigrationSlot('github-pat.owned')).toBeNull();
      expect(target.reader.openFamilyJournal('copilot-account')).toBeNull();
      // Copied to another family's row, it fails that family's MAC...
      for (const slot of ['linear-token', 'remote-control-device-key']) {
        expect(
          target.store.writeMigrationJournal({
            expected: null,
            next: stored,
            slot,
          }),
        ).toEqual({ kind: 'written', value: undefined });
      }
      const linear = target.reader.openFamilyJournal('linear-token');
      expect(() => linear?.read()).toThrow(
        'Family custody metadata is unavailable.',
      );
      // ...and never authenticates as a CAN-8407 migration journal.
      const copy = target.reader.openMigrationSlot('remote-control-device-key');
      expect(() => copy?.read()).toThrow('Migration metadata is unavailable.');
      expect(
        target.reader.openFamilyJournal('remote-control-device-key'),
      ).toBeNull();
      // A record this build can't verify (a newer codec or a forged MAC)
      // reads as unavailable, never as a fence.
      const envelope = JSON.parse(stored) as { payload: string };
      const future = JSON.stringify({
        ...JSON.parse(envelope.payload),
        version: 2,
      });
      expect(
        target.store.writeMigrationJournal({
          expected: stored,
          next: JSON.stringify({ payload: future, mac: '0'.repeat(64) }),
          slot: 'github-pat.owned',
        }).kind,
      ).toBe('written');
      await expect(target.authority.resolve('git-push')).resolves.toMatchObject(
        {
          kind: 'blocked',
          reason: 'unavailable',
        },
      );
    } finally {
      target.dispose();
    }
  });

  it('keeps the vault readable by pre-slot builds: a custody row never empties hasRecords', async () => {
    let target = await subject();
    try {
      // A keyless clear on a fresh vault writes only the cleared marker.
      target.kit.inject({ kind: 'locked' });
      target = await target.restart(() => undefined);
      expect(target.reader.repository.status().protection.state).toBe('locked');
      await expect(target.authority.clear()).resolves.toEqual(committed);
      // The store holds an exclusive lock while open.
      target.close();
      const db = new DatabaseSync(join(target.folder, VAULT_STORE_FILE), {
        readOnly: true,
      });
      try {
        expect(
          db
            .prepare(
              "SELECT key, value FROM vault_meta WHERE key LIKE 'slot_migration_%' ORDER BY key",
            )
            .all(),
        ).toEqual([
          { key: 'slot_migration_format:github-pat.owned', value: '1' },
          {
            key: 'slot_migration_v1:github-pat.owned',
            value: VAULT_FAMILY_CLEARED,
          },
        ]);
        expect(
          db.prepare('SELECT COUNT(*) AS n FROM vault_intents').get(),
        ).toEqual({ n: 0 });
        // Only the compatibility insert marks the intent sequence used.
        expect(
          db
            .prepare(
              "SELECT seq FROM sqlite_sequence WHERE name = 'vault_intents'",
            )
            .all(),
        ).toEqual([{ seq: 0 }]);
      } finally {
        db.close();
      }
    } finally {
      target.dispose();
    }
  });

  it('owns the Linear key: the fenced import seed, presence, and a clear that stays cleared', async () => {
    const row = LINEAR_TOKEN_OWNED_FAMILY_ROW;
    // Only the fields this custody behaviour depends on.
    expect(row).toMatchObject({
      family: 'linear-token.owned',
      state: 'active',
      wire: { op: 'credential.set', kind: 'linear.apiToken' },
      custody: 'owned',
      seed: 'create-only',
      clear: 'allowed',
      journalSlot: 'linear-token.owned',
    });
    expect(vaultFamilyJournalSlot(row)).toBe('linear-token.owned');
    expect(servedVaultFamilySeed(row)).toBe('create-only');
    expect(daemonVaultFamilyRowForKind('linear.apiToken')).toBe(row);
    expect(
      daemonVaultFamilyRowForKind('linear.apiToken', [
        { ...row, state: 'reserved' },
        LINEAR_TOKEN_FAMILY_ROW,
      ]),
    ).toBe(LINEAR_TOKEN_FAMILY_ROW);
    const target = await subject(row);
    try {
      await expect(target.authority.presence()).resolves.toBe('absent');
      // A seed is the import of one file: never without it.
      target.legacy.current = null;
      await expect(write(target, 'imported', true)).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
      target.legacy.current = 'ciphertext one';
      await expect(write(target, 'imported', true)).resolves.toEqual(committed);
      const [entry] = await target.reader.repository.list();
      expect(entry).toMatchObject({
        family: 'linear-token.owned',
        label: 'Linear',
        revision: 0,
      });
      expect(target.journal.read()).toMatchObject({
        kind: 'read',
        record: {
          family: 'linear-token.owned',
          revision: 1,
          custody: 'owned',
          fence: {
            source: identity,
            pin: { ref: entry?.ref, revision: 0 },
            legacyGeneration: generation('ciphertext one'),
          },
        },
      });
      expect(await target.stored()).toBe('imported');
      await expect(target.authority.presence()).resolves.toBe('stored');
      // Create-only: a later legacy file never replaces the owned copy, and
      // the copy outlives the file it came from.
      target.legacy.current = 'ciphertext two';
      await expect(write(target, 'legacy', true)).resolves.toEqual(unchanged);
      expect(await target.stored()).toBe('imported');
      await expect(target.authority.presence()).resolves.toBe('stored');
      // A clear stays cleared: the file's seed is refused until a set.
      await expect(target.authority.clear()).resolves.toEqual(committed);
      await expect(target.authority.presence()).resolves.toBe('absent');
      await expect(
        target.authority.resolve('execution-secret'),
      ).resolves.toEqual(missing);
      await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(write(target, 'again')).resolves.toEqual(committed);
      expect(await target.stored()).toBe('again');
      // A record this row can't read is unreadable, never absent.
      expect(
        target.store.writeMigrationJournal({
          expected: target.journal.readStored(),
          next: 'a record this build cannot read',
          slot: 'linear-token.owned',
        }).kind,
      ).toBe('written');
      await expect(target.authority.presence()).resolves.toBe('unreadable');
    } finally {
      target.dispose();
    }
  });

  // CAN-10593: a Linear seed never overwrites a later write or clear, and
  // neither is lost to a seed. One authority queues them; a seed parked
  // between its classify and its put, outrun by another authority's write,
  // still fails the custody record's CAS.
  it('never lets the Linear import seed interleave with a write or clear', async () => {
    const row = LINEAR_TOKEN_OWNED_FAMILY_ROW;
    const parked = (
      target: Subject,
    ): {
      readonly authority: VaultFamilyAuthority;
      readonly atPut: Promise<void>;
      readonly release: () => void;
    } => {
      let reached = (): void => undefined;
      let release = (): void => undefined;
      const atPut = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const authority = createVaultFamilyAuthority({
        row,
        identity,
        repository: () => Promise.resolve(target.reader.repository),
        probeKeyIfDue: () => target.reader.probeKeyIfDue(),
        // The first write parks here: classified, its put not yet bound.
        writer: () => {
          reached();
          return held.then(() => target.writer);
        },
        journal: () => Promise.resolve(target.journal),
        legacyGeneration: () =>
          Promise.resolve(
            target.legacy.current && generation(target.legacy.current),
          ),
      });
      return { authority, atPut, release };
    };
    const seedInput = {
      source: identity,
      legacyGeneration: generation('ciphertext one'),
      material: Buffer.from('legacy'),
    };
    const saveInput = { ...seedInput, material: Buffer.from('saved') };
    const refused = { kind: 'blocked', reason: 'unconfirmed' } as const;
    // One authority: a set or clear queues behind the parked seed, then
    // replaces or clears what it imported.
    for (const after of ['set', 'clear'] as const) {
      const queued = await subject(row);
      try {
        const gate = parked(queued);
        const seeded = gate.authority.importIfAbsent(seedInput);
        await gate.atPut;
        let settled = false;
        const outcome = (
          after === 'set'
            ? gate.authority.set(saveInput)
            : gate.authority.clear()
        ).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        gate.release();
        await expect(seeded).resolves.toEqual(committed);
        await expect(outcome).resolves.toEqual(committed);
        if (after === 'set') {
          expect(await queued.stored()).toBe('saved');
          // The import's later retry keeps the write.
          await expect(write(queued, 'legacy', true)).resolves.toEqual(
            unchanged,
          );
          expect(await queued.stored()).toBe('saved');
        } else {
          expect(await queued.reader.repository.list()).toEqual([]);
          // The import's later retry stays out.
          await expect(write(queued, 'legacy', true)).resolves.toEqual(stale);
          expect(await queued.reader.repository.list()).toEqual([]);
        }
      } finally {
        queued.dispose();
      }
    }
    // Two authorities (no shared queue): the record moved under the seed.
    for (const outrun of ['set', 'clear'] as const) {
      const target = await subject(row);
      try {
        const gate = parked(target);
        const seeded = gate.authority.importIfAbsent(seedInput);
        await gate.atPut;
        await expect(
          outrun === 'set'
            ? target.authority.set(saveInput)
            : target.authority.clear(),
        ).resolves.toEqual(committed);
        gate.release();
        await expect(seeded).resolves.toEqual(refused);
        if (outrun === 'set') expect(await target.stored()).toBe('saved');
        else {
          await expect(target.authority.presence()).resolves.toBe('absent');
          expect(await target.reader.repository.list()).toEqual([]);
          // The cleared family keeps the import out until a set.
          await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
        }
      } finally {
        target.dispose();
      }
    }
  });

  // CAN-10688: the owned save is fenced to the owned-put sentinel, and only
  // a seed's copy of one exact generation may delete the file it came from.
  it('saves the owned Linear key under the owned-put sentinel alone, and counts only a seed copy of that generation as an import', async () => {
    const row = LINEAR_TOKEN_OWNED_FAMILY_ROW;
    const save = (target: Subject, secret: string): Promise<Mutation> =>
      target.authority.set({
        source: identity,
        legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
        material: Buffer.from(secret),
      });
    const importSource = (
      authority: Subject['authority'],
    ): authority is Subject['authority'] &
      Pick<ReturnType<typeof createVaultFamilyAuthority>, 'importedFrom'> =>
      'importedFrom' in authority &&
      typeof authority.importedFrom === 'function';
    const importedFrom = (
      target: Subject,
      legacyGeneration: string,
    ): Promise<boolean> => {
      const { authority } = target;
      if (!importSource(authority)) throw new Error('No import source');
      return authority.importedFrom(legacyGeneration);
    };
    // The sentinel is never a legacy file's SHA-256 generation.
    expect(VAULT_FAMILY_OWNED_PUT_GENERATION).not.toMatch(/^[0-9a-f]{64}$/);
    const saved = await subject(row);
    try {
      saved.legacy.current = null;
      await expect(save(saved, 'owned one')).resolves.toEqual(committed);
      const [entry] = await saved.reader.repository.list();
      expect(saved.journal.read()).toMatchObject({
        record: {
          custody: 'owned',
          by: 'set',
          fence: {
            pin: { ref: entry?.ref },
            legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
          },
        },
      });
      // The same key twice is harmless.
      await expect(save(saved, 'owned one')).resolves.toEqual(committed);
      expect(await saved.stored()).toBe('owned one');
      expect(await saved.reader.repository.list()).toHaveLength(1);
      // A file appearing later neither replaces the save nor is its import.
      saved.legacy.current = 'ciphertext one';
      await expect(write(saved, 'legacy', true)).resolves.toEqual(unchanged);
      expect(await saved.stored()).toBe('owned one');
      for (const fenced of [
        generation('ciphertext one'),
        VAULT_FAMILY_OWNED_PUT_GENERATION,
      ])
        await expect(importedFrom(saved, fenced)).resolves.toBe(false);
    } finally {
      saved.dispose();
    }
    const imported = await subject(row);
    try {
      // The seed never takes the sentinel, with or without a file.
      for (const file of [null, 'ciphertext one']) {
        imported.legacy.current = file;
        await expect(
          imported.authority.importIfAbsent({
            source: identity,
            legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
            material: Buffer.from('legacy'),
          }),
        ).resolves.toEqual(stale);
      }
      expect(await imported.reader.repository.list()).toEqual([]);
      const one = generation('ciphertext one');
      await expect(importedFrom(imported, one)).resolves.toBe(false);
      await expect(write(imported, 'imported', true)).resolves.toEqual(
        committed,
      );
      await expect(importedFrom(imported, one)).resolves.toBe(true);
      for (const other of [generation('ciphertext two'), ''])
        await expect(importedFrom(imported, other)).resolves.toBe(false);
      // The seed's retry over its own import still counts.
      await expect(write(imported, 'imported', true)).resolves.toEqual(
        unchanged,
      );
      await expect(importedFrom(imported, one)).resolves.toBe(true);
      // A later owned save or a clear is never an import.
      await expect(save(imported, 'owned')).resolves.toEqual(committed);
      await expect(importedFrom(imported, one)).resolves.toBe(false);
      await expect(write(imported, 'imported', true)).resolves.toEqual(
        unchanged,
      );
      await expect(importedFrom(imported, one)).resolves.toBe(false);
      await expect(imported.authority.clear()).resolves.toEqual(committed);
      await expect(importedFrom(imported, one)).resolves.toBe(false);
    } finally {
      imported.dispose();
    }
    // A clear of a seed's own copy ends its import.
    const cleared = await subject(row);
    try {
      cleared.legacy.current = 'ciphertext one';
      const one = generation('ciphertext one');
      await expect(write(cleared, 'imported', true)).resolves.toEqual(
        committed,
      );
      expect(await cleared.stored()).toBe('imported');
      await expect(importedFrom(cleared, one)).resolves.toBe(true);
      await expect(cleared.authority.clear()).resolves.toEqual(committed);
      await expect(importedFrom(cleared, one)).resolves.toBe(false);
      expect(await cleared.reader.repository.list()).toEqual([]);
      expect(await cleared.stored()).toBeNull();
    } finally {
      cleared.dispose();
    }
    // Every other journaled row keeps its legacy fence: the sentinel is no
    // generation for its set or seed.
    for (const other of [
      GITHUB_PAT_OWNED_FAMILY_ROW,
      WORKFLOW_VAULT_KEYS_FAMILY_ROW,
      LINEAR_TOKEN_FAMILY_ROW,
    ]) {
      const target = await subject(other);
      try {
        for (const file of [null, 'ciphertext one']) {
          target.legacy.current = file;
          const input = {
            source: identity,
            legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
            material: Buffer.from('typed'),
          };
          await expect(target.authority.set(input)).resolves.toEqual(stale);
          await expect(target.authority.importIfAbsent(input)).resolves.toEqual(
            stale,
          );
        }
        expect(await target.reader.repository.list()).toEqual([]);
      } finally {
        target.dispose();
      }
    }
  });

  it('reads presence without the material: a mirror copy the file outran is absent, a locked vault unreadable', async () => {
    const mirror = await subject(LINEAR_TOKEN_FAMILY_ROW);
    try {
      // The mirror's presence follows its read fence: a copy the legacy
      // file outran is deleted and reads absent.
      await expect(write(mirror, 'seeded', true)).resolves.toEqual(committed);
      await expect(mirror.authority.presence()).resolves.toBe('stored');
      mirror.legacy.current = 'ciphertext two';
      await expect(mirror.authority.presence()).resolves.toBe('absent');
      expect(await mirror.reader.repository.list()).toEqual([]);
    } finally {
      mirror.dispose();
    }
    const pat = await subject(GITHUB_PAT_OWNED_FAMILY_ROW);
    try {
      await expect(write(pat, 'pat')).resolves.toEqual(committed);
      await expect(pat.authority.presence()).resolves.toBe('stored');
      // Locked: presence is unreadable, never absent.
      pat.kit.inject({ kind: 'locked' });
      const locked = await pat.restart(() => undefined);
      try {
        await expect(locked.authority.presence()).resolves.toBe('unreadable');
      } finally {
        locked.dispose();
      }
    } catch (error) {
      pat.dispose();
      throw error;
    }
  });
});

// CAN-10581: the MCP server secrets row is owned and active (M-1b), but only
// the daemon's own selection mints its writer and journal, and no seed or
// clear serves it. Its document store writes the whole document under the
// owned-put generation, its journal committing with the put, and refuses a
// document over the row's bound before the vault is touched.
describe('MCP server secrets family (CAN-10581)', () => {
  const identity = { brandId: 'canopy', build: 'development' };
  const doc = (value: string): McpServerSecretsDocument => ({
    version: 1,
    servers: {
      abc: {
        'definition/headers/Authorization': {
          value,
          destination: '["http","https://mcp.example.test",null,null]',
        },
      },
    },
  });

  it('mints its writer and journal only when composition selects it, and serves no seed', async () => {
    const row = MCP_SERVER_SECRETS_FAMILY_ROW;
    expect(row).toMatchObject({
      family: 'mcp-server',
      state: 'active',
      wire: { op: 'none' },
      custody: 'owned',
      seed: 'none',
      clear: 'never',
      codec: 'document',
      legacy: null,
      selection: 'composition',
      executionRead: 'debt',
      maxBytes: 900_000,
      journalSlot: 'mcp-server',
    });
    expect(vaultFamilySeedServed(row)).toBe(false);
    expect(servedVaultFamilySeed(row)).toBeNull();
    const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
    const refused = { payload: { code: 'core.vault.entry.writerRefused' } };
    const unselected = storeFolder();
    const plain = createDaemonVault({
      secureDataRoot: unselected.root,
      platform: { os: 'darwin', secureFiles: unselected.secureFiles },
      slots: kit.port,
      // Another composition row's selection never selects it.
      selectedFamilies: [WORKFLOW_VAULT_KEYS_FAMILY_ROW.family],
    });
    try {
      await expect(plain.writer('mcp-server')).rejects.toMatchObject(refused);
      await expect(plain.familyJournal('mcp-server')).rejects.toMatchObject(
        refused,
      );
    } finally {
      await plain.dispose();
      unselected.remove();
    }
    const dir = storeFolder();
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      selectedFamilies: ['mcp-server'],
    });
    try {
      await expect(vault.writer('mcp-server')).resolves.toMatchObject({
        family: 'mcp-server',
      });
      await expect(vault.familyJournal('mcp-server')).resolves.toMatchObject({
        family: 'mcp-server',
      });
      // Once each, as every family.
      await expect(vault.writer('mcp-server')).rejects.toBeDefined();
      await expect(vault.familyJournal('mcp-server')).rejects.toBeDefined();
      // Owned with no legacy file: never a legacy-deletion journal.
      await expect(
        vault.legacyDeletionJournal('mcp-server'),
      ).rejects.toMatchObject(refused);
    } finally {
      await vault.dispose();
      dir.remove();
    }
  });

  it('reads and replaces its one document through the owned custody, refusing an oversized one unwritten', async () => {
    const dir = storeFolder();
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      selectedFamilies: ['mcp-server'],
    });
    let journal: VaultFamilyJournal | undefined;
    const store = createMcpServerSecretsVault({
      row: MCP_SERVER_SECRETS_FAMILY_ROW,
      identity,
      repository: () => vault.repository(),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      writer: () => vault.writer('mcp-server'),
      journal: async () => {
        journal = await vault.familyJournal('mcp-server');
        return journal;
      },
    });
    const entries = async (): Promise<readonly string[]> =>
      (await (await vault.repository()).list())
        .filter((entry) => entry.family === 'mcp-server')
        .map((entry) => entry.state);
    try {
      // Never written: no document, which is not a failure.
      await expect(store.read()).resolves.toBeNull();
      await store.write(doc('Bearer one'));
      await expect(store.read()).resolves.toEqual(doc('Bearer one'));
      await store.write(doc('Bearer two'));
      await expect(store.read()).resolves.toEqual(doc('Bearer two'));
      // One entry, replaced in place, its owned custody record bound by the
      // daemon's own save.
      expect(await entries()).toEqual(['available']);
      const record = journal?.read();
      expect(record).toMatchObject({
        kind: 'read',
        record: {
          custody: 'owned',
          by: 'set',
          fence: { legacyGeneration: 'owned-put', source: identity },
        },
      });
      // Over the row's bound: refused before any write, the copy kept.
      const oversized: McpServerSecretsDocument = {
        version: 1,
        servers: {
          abc: {
            'definition/headers/Authorization': {
              value: 'x'.repeat(MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes),
              destination: 'd',
            },
          },
        },
      };
      await expect(store.write(oversized)).rejects.toBeInstanceOf(
        McpServerSecretsOverflowError,
      );
      // Refused at the bound, never encoded whole: shared destinations hold
      // 1 MB here, yet encode past V8's longest string, which a whole
      // encoding would throw on instead.
      const destination = 'd'.repeat(1_000_000);
      const expanded: McpServerSecretsDocument = {
        version: 1,
        servers: {
          abc: Object.fromEntries(
            Array.from({ length: 1024 }, (_, index) => [
              `config/c1/envVars/KEY_${index}`,
              { value: 'v', destination },
            ]),
          ),
        },
      };
      await expect(store.write(expanded)).rejects.toBeInstanceOf(
        McpServerSecretsOverflowError,
      );
      await expect(store.read()).resolves.toEqual(doc('Bearer two'));
    } finally {
      await vault.dispose();
      dir.remove();
    }
  });

  it('fails a read and a write closed while the vault is unavailable', async () => {
    const dir = storeFolder();
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: null,
      selectedFamilies: ['mcp-server'],
    });
    const store = createMcpServerSecretsVault({
      row: MCP_SERVER_SECRETS_FAMILY_ROW,
      identity,
      repository: () => vault.repository(),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      writer: () => vault.writer('mcp-server'),
      journal: () => vault.familyJournal('mcp-server'),
    });
    try {
      const read = await store.read().then(
        () => null,
        (error: unknown) => error,
      );
      expect(read).toBeInstanceOf(Error);
      expect(String(read)).not.toContain('Bearer');
      await expect(store.write(doc('Bearer one'))).rejects.toThrow(
        'MCP server secrets could not be written.',
      );
    } finally {
      await vault.dispose();
      dir.remove();
    }
  });
});

// CAN-10597 (G-1): the gateway key custody over its two owned families.
registerModelGatewayCustodySuite();
registerGatewayBrokerSuite();
registerGatewayRouteAuthoritySuite();
// CAN-10812 (CAN-10239 S2-1): the MCP sign-in token family, its newest-wins
// seed and the token authority's document port.
registerMcpOAuthTokenFamilySuite();
// CAN-10610: an owned family's legacy files are deleted only when every
// existing one still holds the generation its journal record names, through
// authorized, submitted and completed (ADR 7), with a terminal `abandoned`.
describe('legacy credential deletion (CAN-10610)', () => {
  const generation = (value: string): string =>
    createHash('sha256').update(value).digest('hex');
  const ioError = (): Error => Object.assign(new Error('io'), { code: 'EIO' });

  async function composed(): Promise<{
    readonly dir: StoreFolder;
    readonly vault: ReturnType<typeof createDaemonVault>;
    readonly paths: readonly [string, string];
    readonly journal: LegacyDeletionJournal;
    record(): ReturnType<typeof decodeLegacyDeletionRecord> | null;
  }> {
    const dir = storeFolder();
    // Its secure-storage file and its data-root one, in main's read order.
    const paths = [
      join(dir.root, 'linear-token.enc'),
      join(dir.root, 'data', 'secure', 'linear-token.enc'),
    ] as const;
    mkdirSync(join(dir.root, 'data', 'secure'), { recursive: true });
    const active: DaemonVaultFamilyRow = {
      ...LINEAR_TOKEN_OWNED_FAMILY_ROW,
      state: 'active',
    };
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      rows: [active],
    });
    const journal = await vault.legacyDeletionJournal('linear-token.owned');
    return {
      dir,
      vault,
      paths,
      journal,
      record() {
        const stored = journal.readStored();
        return stored === null ? null : decodeLegacyDeletionRecord(stored);
      },
    };
  }

  it('issues its journal once, only for an active owned row, in a slot no family uses', async () => {
    const dir = storeFolder();
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      rows: [
        { ...LINEAR_TOKEN_OWNED_FAMILY_ROW, state: 'reserved' },
        LINEAR_TOKEN_FAMILY_ROW,
        { ...MCP_SERVER_SECRETS_FAMILY_ROW, state: 'active' },
      ],
    });
    const refused = { payload: { code: 'core.vault.entry.writerRefused' } };
    try {
      // Reserved, active mirror, and active owned without a legacy file.
      for (const family of [
        'linear-token.owned',
        'linear-token',
        'mcp-server',
      ] as const)
        await expect(vault.legacyDeletionJournal(family)).rejects.toMatchObject(
          refused,
        );
    } finally {
      await vault.dispose();
      dir.remove();
    }
    const target = await composed();
    try {
      expect(target.journal.slot).toBe('linear-token.owned-deletion');
      await expect(
        target.vault.legacyDeletionJournal('linear-token.owned'),
      ).rejects.toMatchObject(refused);
      // The family's custody journal keeps its own slot.
      await expect(
        target.vault.familyJournal('linear-token.owned'),
      ).resolves.toMatchObject({ family: 'linear-token.owned' });
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });

  it('deletes every path only when every existing one matches, and journals each step', async () => {
    const target = await composed();
    const [first, second] = target.paths;
    try {
      const deletion = createLegacyCredentialDeletion({
        journal: () => Promise.resolve(target.journal),
        // Equal paths count once.
        paths: [first, second, join(second, '..', 'linear-token.enc')],
        syncDirectory: (directory) =>
          target.dir.secureFiles.syncDirectory(directory),
      });
      const flushedBefore = target.dir.secureFiles.synced.length;
      await expect(deletion.remove({ kind: 'supersede' })).resolves.toEqual({
        kind: 'absent',
      });
      expect(target.journal.readStored()).toBeNull();
      // An import whose first existing file moved deletes nothing.
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await expect(
        deletion.remove({ kind: 'import', generation: generation('two') }),
      ).resolves.toEqual({ kind: 'changed' });
      expect(target.journal.readStored()).toBeNull();
      // The later file is a shadow: its own hash is checked, not the import's.
      const done = await deletion.remove({
        kind: 'import',
        generation: generation('one'),
      });
      expect(done).toMatchObject({
        kind: 'completed',
        generation: generation('one'),
      });
      expect(existsSync(first) || existsSync(second)).toBe(false);
      expect(target.record()).toEqual({
        version: 1,
        id: done.kind === 'completed' ? done.operationId : null,
        trigger: 'import',
        phase: 'completed',
        completionId: done.kind === 'completed' ? done.completionId : null,
        pathsDigest: generation(JSON.stringify([first, second])),
        generations: [generation('one'), generation('two')],
      });
      // Only the deletion flushed, each affected folder once.
      expect(target.dir.secureFiles.synced.slice(flushedBefore).sort()).toEqual(
        [target.dir.root, join(target.dir.root, 'data', 'secure')],
      );
      // The second file rewritten after its hash: nothing is deleted.
      writeFileSync(first, 'three');
      writeFileSync(second, 'four');
      let reads = 0;
      const raced = createLegacyCredentialDeletion({
        journal: () => Promise.resolve(target.journal),
        paths: target.paths,
        syncDirectory: () => Promise.resolve('flushed'),
        readFile: (path) => {
          if (path === second && ++reads === 2) writeFileSync(second, 'five');
          return Promise.resolve(readFileSync(path));
        },
      });
      await expect(raced.remove({ kind: 'supersede' })).resolves.toEqual({
        kind: 'changed',
      });
      expect(readFileSync(first, 'utf8')).toBe('three');
      expect(readFileSync(second, 'utf8')).toBe('five');
      expect(target.record()?.phase).toBe('abandoned');
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });

  it('reconciles once: an interrupted deletion finishes, and a path rewritten since is kept', async () => {
    const target = await composed();
    const [first, second] = target.paths;
    try {
      const crashed = (): ReturnType<typeof createLegacyCredentialDeletion> =>
        createLegacyCredentialDeletion({
          journal: () => Promise.resolve(target.journal),
          paths: target.paths,
          syncDirectory: () => Promise.resolve('flushed'),
          unlink: () => Promise.reject(ioError()),
        });
      const reconciler = (): ReturnType<
        typeof createLegacyCredentialDeletion
      > =>
        createLegacyCredentialDeletion({
          journal: () => Promise.resolve(target.journal),
          paths: target.paths,
          syncDirectory: () => Promise.resolve('flushed'),
        });
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await expect(crashed().remove({ kind: 'supersede' })).resolves.toEqual({
        kind: 'outcome_unknown',
      });
      expect(target.record()?.phase).toBe('submitted');
      const startup = reconciler();
      const reconciled = startup.reconcile();
      expect(startup.reconcile()).toBe(reconciled);
      await expect(reconciled).resolves.toMatchObject({ kind: 'completed' });
      expect(existsSync(first) || existsSync(second)).toBe(false);
      await expect(reconciler().reconcile()).resolves.toBeNull();
      // Rewritten after submission: the matching file goes, the new one stays.
      writeFileSync(first, 'three');
      writeFileSync(second, 'four');
      await crashed().remove({ kind: 'supersede' });
      writeFileSync(first, 'saved');
      await expect(reconciler().reconcile()).resolves.toEqual({
        kind: 'changed',
      });
      expect(readFileSync(first, 'utf8')).toBe('saved');
      expect(existsSync(second)).toBe(false);
      expect(target.record()?.phase).toBe('abandoned');
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });

  it('keeps a submitted deletion through a read error, and abandons one whose paths changed', async () => {
    const target = await composed();
    const [first, second] = target.paths;
    try {
      const helper = (
        paths: readonly string[],
        seams: Pick<
          Parameters<typeof createLegacyCredentialDeletion>[0],
          'readFile' | 'unlink'
        > = {},
      ): ReturnType<typeof createLegacyCredentialDeletion> =>
        createLegacyCredentialDeletion({
          journal: () => Promise.resolve(target.journal),
          paths,
          syncDirectory: () => Promise.resolve('flushed'),
          ...seams,
        });
      // The primary goes, then the shadow's unlink fails.
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await expect(
        helper(target.paths, {
          unlink: (path) =>
            path === second ? Promise.reject(ioError()) : unlink(path),
        }).remove({ kind: 'supersede' }),
      ).resolves.toEqual({ kind: 'outcome_unknown' });
      expect(existsSync(first)).toBe(false);
      // A transient read error leaves it `submitted` for a later startup.
      await expect(
        helper(target.paths, {
          readFile: () => Promise.reject(ioError()),
        }).reconcile(),
      ).resolves.toEqual({ kind: 'outcome_unknown' });
      expect(target.record()?.phase).toBe('submitted');
      await expect(helper(target.paths).reconcile()).resolves.toMatchObject({
        kind: 'completed',
      });
      expect(existsSync(second)).toBe(false);
      // A moved data root pairs another file with the recorded hash.
      const moved = join(target.dir.root, 'moved', 'linear-token.enc');
      mkdirSync(dirname(moved), { recursive: true });
      writeFileSync(first, 'three');
      writeFileSync(second, 'four');
      writeFileSync(moved, 'four');
      await helper(target.paths, {
        unlink: () => Promise.reject(ioError()),
      }).remove({ kind: 'supersede' });
      await expect(helper([first, moved]).reconcile()).resolves.toEqual({
        kind: 'changed',
      });
      expect(target.record()?.phase).toBe('abandoned');
      for (const path of [first, second, moved])
        expect(existsSync(path)).toBe(true);
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });

  it('reports a resumed deletion as outcome_unknown when the journal turns unreadable after its unlinks', async () => {
    const target = await composed();
    const [first, second] = target.paths;
    try {
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await createLegacyCredentialDeletion({
        journal: () => Promise.resolve(target.journal),
        paths: target.paths,
        syncDirectory: () => Promise.resolve('flushed'),
        unlink: () => Promise.reject(ioError()),
      }).remove({ kind: 'supersede' });
      expect(target.record()?.phase).toBe('submitted');
      // The completion write fails, and every later read fails with it.
      let broken = false;
      const flaky: LegacyDeletionJournal = {
        slot: target.journal.slot,
        readStored: () => {
          if (broken) throw ioError();
          return target.journal.readStored();
        },
        write: () => {
          broken = true;
          throw ioError();
        },
      };
      await expect(
        createLegacyCredentialDeletion({
          journal: () => Promise.resolve(flaky),
          paths: target.paths,
          syncDirectory: () => Promise.resolve('flushed'),
        }).remove({ kind: 'supersede' }),
      ).resolves.toEqual({ kind: 'outcome_unknown' });
      expect(existsSync(first) || existsSync(second)).toBe(false);
      expect(target.record()?.phase).toBe('submitted');
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });
});
