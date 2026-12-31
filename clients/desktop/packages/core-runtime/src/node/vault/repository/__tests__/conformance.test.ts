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
  VaultPutOutcome,
  VaultRepository,
  VaultSecretPin,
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
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  COPILOT_ACCOUNT_FAMILY_ROW,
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
  type VaultFamilyLegacySource,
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
import {
  createAccountProxyKeysVault,
  encodeAccountProxyKeys,
  type AccountProxyConnectionKeys,
} from '../../account-proxy-keys';
import { vaultFamilySeedServed } from '../../family-seed-module';
import {
  legacySecretNeedsApp,
  readLegacySecretReport,
  type LegacySecretSource,
} from '../../legacy-secret-report';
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

runVaultRepositoryConformance({ describe, it }, createDurableVaultSubject);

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
    readonly authority: VaultFamilyAuthority &
      VaultFamilyPresenceSource &
      VaultFamilyLegacySource;
    readonly folder: string;
    readonly kit: ReturnType<typeof createFakeSecretProtection>;
    stored(): Promise<string | null>;
    close(): void;
    restart(edit: (db: DatabaseSync) => void): Promise<Subject>;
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
      target.legacy.current = 'ciphertext two';
      expect(await target.stored()).toBe('second-pat');
      target.legacy.current = null;
      expect(await target.stored()).toBe('second-pat');
      expect(await target.reader.repository.list()).toHaveLength(1);
    } finally {
      target.dispose();
    }
  });

  const MIRROR_ROW: DaemonVaultFamilyRow = {
    ...GITHUB_PAT_OWNED_FAMILY_ROW,
    state: 'active',
    custody: 'mirror',
    seed: 'converge',
  };
  const INSTALL_ONCE_ROW: DaemonVaultFamilyRow = {
    ...GITHUB_PAT_OWNED_FAMILY_ROW,
    state: 'active',
    seed: 'install-once',
  };
  type Mutation = Awaited<ReturnType<VaultFamilyAuthority['set']>>;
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
    cleared: async (target) => {
      await write(target, 'old');
      await expect(target.authority.clear()).resolves.toEqual(committed);
      return target;
    },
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
    'placeholder by seed': async (target, fault) => {
      await failing(fault, () => write(target, 'never committed', true));
      return target;
    },
    'placeholder by seed, replace failed': async (target, fault) => {
      await failing(fault, () => write(target, 'never committed', true));
      await failing(fault, () => write(target, 'never committed', true));
      return target;
    },
    'seeded, set failed': async (target, fault) => {
      await expect(write(target, 'old', true)).resolves.toEqual(committed);
      await failing(fault, () => write(target, 'never committed'));
      return target;
    },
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
      'seeded, set failed': [unconfirmed, committed, unconfirmed, committed],
      'placeholder by set': [unconfirmed, committed, unconfirmed, committed],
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
          if (written && !clearedFirst)
            await expect(target.authority.clear()).resolves.toEqual(committed);
          await expect(write(target, 'saved')).resolves.toEqual(committed);
        };
        await expect(clearing.clear()).resolves.toEqual(unconfirmed);
        expect(race).toBeNull();
        expect(await target.stored()).toBe('saved');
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
      await expect(clearing.clear()).resolves.toEqual({ kind: 'committed' });
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(write(target, 'newest')).resolves.toEqual({
        kind: 'committed',
      });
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
      target = await target.restart(() => undefined);
      await expect(target.writer.put(request('older'))).resolves.toMatchObject({
        kind: 'unavailable',
      });
      expect(await target.reader.repository.list()).toEqual([
        expect.objectContaining({ revision: 0 }),
      ]);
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
        await expect(write(target, 'saved')).resolves.toEqual({
          kind: 'committed',
        });
        expect(target.journal.read()).toMatchObject({
          record: { revision: 1, fence: { pin: { revision: 1 } } },
        });
        expect(await target.stored()).toBe('saved');
        target = await target.restart((db) => db.exec(damage));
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
      target.legacy.current = 'ciphertext two';
      await expect(write(target, 'rotated', true)).resolves.toEqual(committed);
      expect(await target.stored()).toBe('rotated');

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
      await expect(write(target, 'reseeded', true)).resolves.toEqual(committed);
      expect(await target.stored()).toBe('reseeded');
    } finally {
      target.dispose();
    }
  });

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
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
      target.legacy.current = 'ciphertext two';
      await expect(
        target.authority.resolve('execution-secret'),
      ).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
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
      await expect(write(target, 'pkcs8 other', true)).resolves.toEqual(
        unchanged,
      );
      expect(await stored()).toBe('pkcs8 one');
      for (const purpose of ['execution-secret', 'git-push', ''])
        await expect(target.authority.resolve(purpose)).resolves.toEqual(
          denied,
        );
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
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
      expect(second).toHaveLength(first.length);
      await expect(write(target, second, true)).resolves.toEqual(conflict);
      await expect(write(target, `${first} `, true)).resolves.toEqual(conflict);
      expect(await target.reader.repository.list()).toEqual([entry]);
      expect(target.journal.readStored()).toBe(record);
      expect(await target.stored()).toBe(first);
      for (const purpose of ['execution-secret', 'git-push', ''])
        await expect(target.authority.resolve(purpose)).resolves.toEqual(
          denied,
        );
      await expect(target.authority.clear()).resolves.toEqual(denied);
      expect(await target.reader.repository.list()).toEqual([entry]);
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
      await expect(write(target, real, true)).resolves.toEqual(unchanged);
      await expect(write(target, planted, true)).resolves.toEqual(conflict);
      expect(await target.stored()).toBe(real);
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

  it('labels the environments copy with the generation its authority checked, and admits only a document it decodes', async () => {
    const target = await subject(USER_ENVIRONMENT_SECRETS_FAMILY_ROW);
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
      target.legacy.current = 'ciphertext A';
      during = 'ciphertext B';
      await expect(vault.injector.prime()).rejects.toMatchObject({
        reason: 'stale',
      });
      expect(notReady()).toBe('stale');
      during = null;
      for (const material of ['{not json', '{"version":2}', '[]'])
        await expect(
          vault.family.authority.importIfAbsent(
            seedAs('ciphertext A', material),
          ),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
      expect(target.journal.read()).toMatchObject({
        record: { fence: { legacyGeneration: generation('ciphertext B') } },
      });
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

  it('never serves an older environments copy when readings finish out of order, and deletes the copy once the file is gone', async () => {
    const target = await subject(USER_ENVIRONMENT_SECRETS_FAMILY_ROW);
    let holding = false;
    const answers: Array<(value: string | null) => void> = [];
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

      await seed('ciphertext B', 'from-B');
      expect(await entries()).toBe(1);
      target.legacy.current = null;
      await expect(
        vault.executionSource.values(new AbortController().signal),
      ).resolves.toEqual(new Map());
      expect(await entries()).toBe(0);
      await seed('ciphertext C', 'from-C');
      expect(await entries()).toBe(1);
      target.legacy.current = null;
      await vault.injector.prime();
      expect(vault.injector.inject()).toEqual({});
      expect(await entries()).toBe(0);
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

  it("holds the account proxy's keys only for the file main wrote, and names why it refuses them (CAN-10760)", async () => {
    let target = await subject(ACCOUNT_PROXY_KEYS_FAMILY_ROW);
    const vaultOf = (
      over: Subject,
    ): ReturnType<typeof createAccountProxyKeysVault> =>
      createAccountProxyKeysVault({
        authority: over.authority,
        legacyGeneration: () =>
          Promise.resolve(
            over.legacy.current && generation(over.legacy.current),
          ),
      });
    let vault = vaultOf(target);
    const refused = (reason: string): object => ({ kind: 'refused', reason });
    const keys = (name: string): AccountProxyConnectionKeys => ({
      managementKey: `management-${name}`,
      clientKey: `client-${name}`,
      keyRejection: { code: 'blocked', at: 5 },
    });
    const document = (name: string): string =>
      encodeAccountProxyKeys(new Map([['connection', keys(name)]]));
    try {
      await expect(vault.reader.read('connection')).resolves.toEqual(
        refused('not_copied'),
      );
      for (const material of [
        '{not json',
        '{"version":2,"records":{}}',
        '{"version":1,"records":{"connection":{"managementKey":""}}}',
      ])
        await expect(
          vault.family.authority.importIfAbsent(
            seedAs('ciphertext one', material),
          ),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
      expect(await target.reader.repository.list()).toEqual([]);

      await expect(
        vault.family.authority.importIfAbsent(
          seedAs('ciphertext one', document('one')),
        ),
      ).resolves.toEqual(committed);
      await expect(vault.reader.read('connection')).resolves.toEqual({
        kind: 'available',
        keys: keys('one'),
      });
      await expect(vault.reader.read('another')).resolves.toEqual(
        refused('no_keys_for_connection'),
      );
      await expect(
        vault.family.authority.set(seedAs('ciphertext one', document('set'))),
      ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
      for (const purpose of ['execution-secret', 'git-push', ''])
        await expect(target.authority.resolve(purpose)).resolves.toEqual({
          kind: 'blocked',
          reason: 'denied',
        });

      target.kit.inject({ kind: 'locked' });
      target = await target.restart(() => undefined);
      vault = vaultOf(target);
      await expect(vault.reader.read('connection')).resolves.toEqual(
        refused('vault_locked'),
      );
      target.kit.clearFaults();
      target = await target.restart(() => undefined);
      vault = vaultOf(target);
      await expect(vault.reader.read('connection')).resolves.toEqual({
        kind: 'available',
        keys: keys('one'),
      });

      target.legacy.current = 'ciphertext two';
      await expect(vault.reader.read('connection')).resolves.toEqual(
        refused('out_of_date'),
      );
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(
        vault.family.authority.importIfAbsent(
          seedAs('ciphertext one', document('one')),
        ),
      ).resolves.toEqual(stale);
      await expect(
        vault.family.authority.importIfAbsent(
          seedAs('ciphertext two', document('two')),
        ),
      ).resolves.toEqual(committed);
      await expect(vault.reader.read('connection')).resolves.toEqual({
        kind: 'available',
        keys: keys('two'),
      });
      const missingVault = createAccountProxyKeysVault({
        authority: createVaultFamilyAuthority({
          row: ACCOUNT_PROXY_KEYS_FAMILY_ROW,
          identity,
          repository: () => Promise.reject(new Error('No vault.')),
          probeKeyIfDue: () => Promise.reject(new Error('No vault.')),
          writer: () => Promise.reject(new Error('No vault.')),
          journal: () => Promise.reject(new Error('No vault.')),
          legacyGeneration: () => Promise.resolve(generation('ciphertext two')),
        }),
        legacyGeneration: () => Promise.resolve(generation('ciphertext two')),
      });
      await expect(missingVault.reader.read('connection')).resolves.toEqual(
        refused('vault_unavailable'),
      );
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
      expect(target.reader.openFamilyJournal('github-pat.owned')).toBeNull();
      expect(target.reader.openMigrationSlot('github-pat.owned')).toBeNull();
      expect(target.reader.openFamilyJournal('copilot-account')).toBeNull();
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
      const copy = target.reader.openMigrationSlot('remote-control-device-key');
      expect(() => copy?.read()).toThrow('Migration metadata is unavailable.');
      expect(
        target.reader.openFamilyJournal('remote-control-device-key'),
      ).toBeNull();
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
      target.kit.inject({ kind: 'locked' });
      target = await target.restart(() => undefined);
      expect(target.reader.repository.status().protection.state).toBe('locked');
      await expect(target.authority.clear()).resolves.toEqual(committed);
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
      target.legacy.current = 'ciphertext two';
      await expect(write(target, 'legacy', true)).resolves.toEqual(unchanged);
      expect(await target.stored()).toBe('imported');
      await expect(target.authority.presence()).resolves.toBe('stored');
      await expect(target.authority.clear()).resolves.toEqual(committed);
      await expect(target.authority.presence()).resolves.toBe('absent');
      await expect(
        target.authority.resolve('execution-secret'),
      ).resolves.toEqual(missing);
      await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
      expect(await target.reader.repository.list()).toEqual([]);
      await expect(write(target, 'again')).resolves.toEqual(committed);
      expect(await target.stored()).toBe('again');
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

  it('reports an old file as needing the app until the vault holds that copy, without writing or deleting anything (CAN-10760)', async () => {
    const linear = await subject(LINEAR_TOKEN_OWNED_FAMILY_ROW);
    const cleared = await subject(LINEAR_TOKEN_OWNED_FAMILY_ROW);
    const environments = await subject(USER_ENVIRONMENT_SECRETS_FAMILY_ROW);
    const sourceOf = (
      slot: LegacySecretSource['slot'],
      target: Subject,
    ): LegacySecretSource => ({
      slot,
      generation: () =>
        Promise.resolve(
          target.legacy.current && generation(target.legacy.current),
        ),
      held: (value) => target.authority.legacyHeld(value),
    });
    const sources = [
      sourceOf('linear-token', linear),
      sourceOf('user-environment-secrets', environments),
    ];
    try {
      await expect(readLegacySecretReport(sources, true)).resolves.toEqual({
        needsAppOnce: ['linear-token', 'user-environment-secrets'],
        unchecked: [],
      });
      await expect(readLegacySecretReport(sources, false)).resolves.toEqual({
        needsAppOnce: [],
        unchecked: ['linear-token', 'user-environment-secrets'],
      });
      await expect(write(linear, 'imported', true)).resolves.toEqual(committed);
      await expect(write(environments, 'one', true)).resolves.toEqual(
        committed,
      );
      await expect(readLegacySecretReport(sources, true)).resolves.toEqual({
        needsAppOnce: [],
        unchecked: [],
      });
      const held = await environments.reader.repository.list();
      environments.legacy.current = 'ciphertext two';
      await expect(readLegacySecretReport(sources, true)).resolves.toEqual({
        needsAppOnce: ['user-environment-secrets'],
        unchecked: [],
      });
      expect(await environments.reader.repository.list()).toEqual(held);
      environments.legacy.current = null;
      await expect(readLegacySecretReport(sources, true)).resolves.toEqual({
        needsAppOnce: [],
        unchecked: [],
      });
      const clearedSource = sourceOf('linear-token', cleared);
      await expect(legacySecretNeedsApp(clearedSource)).resolves.toBe(true);
      await expect(cleared.authority.clear()).resolves.toEqual(committed);
      await expect(legacySecretNeedsApp(clearedSource)).resolves.toBe(false);
    } finally {
      linear.dispose();
      cleared.dispose();
      environments.dispose();
    }
  });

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
          await expect(write(queued, 'legacy', true)).resolves.toEqual(
            unchanged,
          );
          expect(await queued.stored()).toBe('saved');
        } else {
          expect(await queued.reader.repository.list()).toEqual([]);
          await expect(write(queued, 'legacy', true)).resolves.toEqual(stale);
          expect(await queued.reader.repository.list()).toEqual([]);
        }
      } finally {
        queued.dispose();
      }
    }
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
          await expect(write(target, 'legacy', true)).resolves.toEqual(stale);
        }
      } finally {
        target.dispose();
      }
    }
  });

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
      await expect(save(saved, 'owned one')).resolves.toEqual(committed);
      expect(await saved.stored()).toBe('owned one');
      expect(await saved.reader.repository.list()).toHaveLength(1);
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
      await expect(write(imported, 'imported', true)).resolves.toEqual(
        unchanged,
      );
      await expect(importedFrom(imported, one)).resolves.toBe(true);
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
      await expect(vault.writer('mcp-server')).rejects.toBeDefined();
      await expect(vault.familyJournal('mcp-server')).rejects.toBeDefined();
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
      await expect(store.read()).resolves.toBeNull();
      await store.write(doc('Bearer one'));
      await expect(store.read()).resolves.toEqual(doc('Bearer one'));
      await store.write(doc('Bearer two'));
      await expect(store.read()).resolves.toEqual(doc('Bearer two'));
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

describe('family recovery read (CAN-10868)', () => {
  const FAMILY = 'test.recovery';
  interface Recovery {
    readonly dir: StoreFolder;
    store: VaultStore;
    reader: VaultReadRepository;
    writer: ReturnType<VaultReadRepository['writer']>;
    fail: 'hold' | 'sync' | null;
    park: Promise<void> | null;
    reopen(edit?: (db: DatabaseSync) => void): Promise<void>;
    dispose(): void;
  }

  async function recovery(): Promise<Recovery> {
    const dir = storeFolder();
    const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
    let lostSync = false;
    const faults: VaultStoreFaults = {
      sync: (commit) => {
        if (!lostSync) return commit();
        lostSync = false;
        throw new Error('injected lost sync');
      },
    };
    const open = async (store: VaultStore): Promise<VaultReadRepository> => {
      const opened = await openVaultReadRepository({
        store,
        slots: kit.port,
        signal: new AbortController().signal,
        clock: storeFixtureClock,
        holdPut: async () => {
          const { fail, park } = target;
          target.fail = null;
          target.park = null;
          if (fail === 'hold') throw new Error('disk full');
          if (fail === 'sync') lostSync = true;
          await park;
        },
        holdDelete: async () => {
          const { park } = target;
          target.park = null;
          await park;
        },
      });
      if (opened.kind !== 'opened') throw new Error('Initialization refused');
      return opened.vault;
    };
    const store = await dir.opened(faults);
    const reader = await open(store);
    const target: Recovery = {
      dir,
      store,
      reader,
      writer: reader.writer(FAMILY),
      fail: null,
      park: null,
      async reopen(edit) {
        target.reader.dispose();
        target.store.close();
        if (edit) {
          const db = new DatabaseSync(join(dir.folder, VAULT_STORE_FILE));
          try {
            edit(db);
          } finally {
            db.close();
          }
        }
        target.store = await dir.opened(faults);
        target.reader = await open(target.store);
        target.writer = target.reader.writer(FAMILY);
      },
      dispose() {
        target.reader.dispose();
        target.store.close();
        dir.remove();
      },
    };
    return target;
  }

  const material = (text: string): Uint8Array => Buffer.from(text);
  const create = (
    target: Recovery,
    key: string,
    text: string,
  ): Promise<VaultPutOutcome> =>
    target.writer.put({
      entryId: null,
      expectedRevision: null,
      family: FAMILY,
      label: 'Recovery',
      material: material(text),
      expiresAt: null,
      idempotencyKey: key,
    });
  const replace = (
    target: Recovery,
    ref: { vaultId: string; entryId: string },
    expectedRevision: number,
    key: string,
    text: string,
  ): Promise<VaultPutOutcome> =>
    target.writer.put({
      ref,
      expectedRevision,
      label: 'Recovery',
      material: material(text),
      expiresAt: null,
      idempotencyKey: key,
    });
  async function committed(
    outcome: Promise<VaultPutOutcome>,
  ): Promise<VaultSecretPin> {
    const result = await outcome;
    if (result.kind !== 'committed')
      throw new Error(`Not committed: ${JSON.stringify(result)}`);
    return result.pin;
  }
  async function text(
    target: Recovery,
    ref: { vaultId: string; entryId: string },
  ): Promise<string> {
    const got = await target.reader.repository.get(ref);
    return got.kind === 'available'
      ? Buffer.from(got.material).toString()
      : got.kind;
  }

  it.each([false, true])(
    'serves the last committed row after a replace fails at its hold point, and admits the successor put (reopened: %s)',
    async (reopened) => {
      const target = await recovery();
      try {
        const first = await committed(create(target, 'create', 'one'));
        await committed(replace(target, first.ref, 0, 'second', 'two'));
        target.fail = 'hold';
        await expect(
          replace(target, first.ref, 1, 'failed', 'three'),
        ).resolves.toMatchObject({ kind: 'unavailable', step: 'hold' });
        if (reopened) await target.reopen();
        await expect(text(target, first.ref)).resolves.toBe('unconfirmed');
        const read = await target.writer.readLastCommitted(first.ref);
        expect(read).toMatchObject({
          kind: 'available',
          pin: { ref: first.ref, revision: 1 },
          pendingIntent: 'failed',
        });
        if (read.kind === 'available')
          expect(Buffer.from(read.material).toString()).toBe('two');
        const next = await committed(
          replace(target, first.ref, 1, 'successor', 'four'),
        );
        expect(next).toEqual({ ref: first.ref, revision: 2 });
        await expect(
          target.writer.readLastCommitted(first.ref),
        ).resolves.toEqual({ kind: 'open' });
        await expect(text(target, first.ref)).resolves.toBe('four');
        await target.reopen();
        await expect(text(target, first.ref)).resolves.toBe('four');
      } finally {
        target.dispose();
      }
    },
  );

  it.each([false, true])(
    'reads a failed create as empty, and the successor replaces its placeholder on the same ref (reopened: %s)',
    async (reopened) => {
      const target = await recovery();
      try {
        target.fail = 'hold';
        const failed = await create(target, 'create', 'one');
        if (failed.kind !== 'unavailable') throw new Error(failed.kind);
        const { ref } = failed;
        if (reopened) await target.reopen();
        await expect(target.writer.readLastCommitted(ref)).resolves.toEqual({
          kind: 'empty',
          ref,
          pendingIntent: 'create',
        });
        target.fail = 'hold';
        await expect(
          replace(target, ref, 0, 'placeholder', 'two'),
        ).resolves.toMatchObject({ kind: 'unavailable' });
        if (reopened) await target.reopen();
        await expect(target.writer.readLastCommitted(ref)).resolves.toEqual({
          kind: 'empty',
          ref,
          pendingIntent: 'placeholder',
        });
        await expect(
          committed(replace(target, ref, 0, 'successor', 'three')),
        ).resolves.toEqual({ ref, revision: 1 });
        await expect(text(target, ref)).resolves.toBe('three');
        expect(
          (await target.reader.repository.list()).map((entry) => entry.state),
        ).toEqual(['available']);
        await target.reopen();
        await expect(text(target, ref)).resolves.toBe('three');
      } finally {
        target.dispose();
      }
    },
  );

  it('stays unconfirmed for a put in flight or of unknown outcome and for a pending delete, and answers only its own family', async () => {
    const target = await recovery();
    try {
      const first = await committed(create(target, 'create', 'one'));
      await expect(target.writer.readLastCommitted(first.ref)).resolves.toEqual(
        {
          kind: 'open',
        },
      );
      await expect(
        target.writer.readLastCommitted({ ...first.ref, entryId: 'absent' }),
      ).resolves.toEqual({ kind: 'not_found', reason: 'absent' });
      await expect(
        target.reader.writer('test.other').readLastCommitted(first.ref),
      ).resolves.toEqual({ kind: 'refused', reason: 'managed_family' });

      let release = (): void => undefined;
      target.park = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inFlight = replace(target, first.ref, 0, 'parked', 'two');
      await new Promise((resolve) => setImmediate(resolve));
      await expect(target.writer.readLastCommitted(first.ref)).resolves.toEqual(
        {
          kind: 'unconfirmed',
        },
      );
      release();
      await committed(inFlight);

      target.fail = 'sync';
      await expect(
        replace(target, first.ref, 1, 'unknown', 'three'),
      ).resolves.toMatchObject({ kind: 'outcome_unknown' });
      await expect(target.writer.readLastCommitted(first.ref)).resolves.toEqual(
        {
          kind: 'unconfirmed',
        },
      );
      await target.reopen();

      const second = await committed(create(target, 'other', 'other'));
      target.park = new Promise<void>((resolve) => {
        release = resolve;
      });
      const deleting = target.writer.delete({
        ref: second.ref,
        expectedRevision: 0,
        idempotencyKey: 'delete',
      });
      await new Promise((resolve) => setImmediate(resolve));
      await expect(
        target.writer.readLastCommitted(second.ref),
      ).resolves.toEqual({ kind: 'unconfirmed' });
      release();
      await expect(deleting).resolves.toMatchObject({ kind: 'committed' });
    } finally {
      target.dispose();
    }
  });

  it('keeps a row rolled back behind its committed puts unconfirmed, even under an older pending put that expected it', async () => {
    const target = await recovery();
    try {
      const first = await committed(create(target, 'create', 'one'));
      let rolledBack: Record<string, unknown> | undefined;
      await target.reopen((db) => {
        rolledBack = db.prepare('SELECT * FROM vault_entries').get();
      });
      target.fail = 'hold';
      await expect(
        replace(target, first.ref, 0, 'failed', 'two'),
      ).resolves.toMatchObject({ kind: 'unavailable' });
      await committed(replace(target, first.ref, 0, 'successor', 'three'));
      await target.reopen((db) => {
        const row = rolledBack ?? {};
        const columns = Object.keys(row);
        db.exec('DELETE FROM vault_entries');
        db.prepare(
          `INSERT INTO vault_entries (${columns.join(', ')}) VALUES (${columns
            .map(() => '?')
            .join(', ')})`,
        ).run(
          ...columns.map((column) => {
            const value = row[column];
            return value instanceof Uint8Array ||
              typeof value === 'string' ||
              typeof value === 'number' ||
              value === null
              ? value
              : null;
          }),
        );
      });
      await expect(text(target, first.ref)).resolves.toBe('unconfirmed');
      await expect(target.writer.readLastCommitted(first.ref)).resolves.toEqual(
        { kind: 'unconfirmed' },
      );
    } finally {
      target.dispose();
    }
  });
});

registerModelGatewayCustodySuite();
registerGatewayBrokerSuite();
registerGatewayRouteAuthoritySuite();
registerMcpOAuthTokenFamilySuite();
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
      await expect(
        target.vault.familyJournal('linear-token.owned'),
      ).resolves.toMatchObject({ family: 'linear-token.owned' });
    } finally {
      await target.vault.dispose();
      target.dir.remove();
    }
  });

  it('issues the composed Copilot account its own deletion journal, beside its migration journal', async () => {
    const refused = { payload: { code: 'core.vault.entry.writerRefused' } };
    const dirs: StoreFolder[] = [];
    const make = (
      selectedFamilies?: readonly 'copilot-account'[],
      rows?: readonly DaemonVaultFamilyRow[],
    ): ReturnType<typeof createDaemonVault> => {
      const dir = storeFolder();
      dirs.push(dir);
      return createDaemonVault({
        secureDataRoot: dir.root,
        platform: { os: 'darwin', secureFiles: dir.secureFiles },
        slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
        ...(selectedFamilies && { selectedFamilies }),
        ...(rows && { rows }),
      });
    };
    try {
      for (const unselected of [
        make(),
        make(
          ['copilot-account'],
          [{ ...COPILOT_ACCOUNT_FAMILY_ROW, state: 'reserved' }],
        ),
      ])
        try {
          await expect(
            unselected.legacyDeletionJournal('copilot-account'),
          ).rejects.toMatchObject(refused);
        } finally {
          await unselected.dispose();
        }
      const vault = make(['copilot-account']);
      const [dir] = dirs.slice(-1);
      if (!dir) throw new Error('Expected a store folder.');
      try {
        const journal = await vault.legacyDeletionJournal('copilot-account');
        expect(journal.slot).toBe('copilot-account-deletion');
        await expect(
          vault.legacyDeletionJournal('copilot-account'),
        ).rejects.toMatchObject(refused);
        const state = await vault.copilotPilotState({
          kind: 'initialize-unused',
          hostFence: 'absent',
        });
        const migration = JSON.stringify(state.migration.read());
        const file = join(dir.root, 'copilot-account.enc');
        writeFileSync(file, 'legacy');
        const deletion = createLegacyCredentialDeletion({
          journal: () => Promise.resolve(journal),
          paths: [file],
          syncDirectory: (directory) =>
            dir.secureFiles.syncDirectory(directory),
        });
        await expect(
          deletion.remove({ kind: 'import', generation: generation('other') }),
        ).resolves.toEqual({ kind: 'changed' });
        expect(readFileSync(file, 'utf8')).toBe('legacy');
        const done = await deletion.remove({
          kind: 'import',
          generation: generation('legacy'),
        });
        expect(done).toMatchObject({
          kind: 'completed',
          generation: generation('legacy'),
        });
        expect(existsSync(file)).toBe(false);
        const stored = journal.readStored();
        if (stored === null) throw new Error('Expected a deletion record.');
        expect(decodeLegacyDeletionRecord(stored)).toMatchObject({
          trigger: 'import',
          phase: 'completed',
          generations: [generation('legacy')],
        });
        writeFileSync(file, 'leftover');
        await expect(
          deletion.remove({ kind: 'supersede' }),
        ).resolves.toMatchObject({
          kind: 'completed',
          generation: generation('leftover'),
        });
        expect(existsSync(file)).toBe(false);
        expect(JSON.stringify(state.migration.read())).toBe(migration);
      } finally {
        await vault.dispose();
      }
    } finally {
      for (const dir of dirs) dir.remove();
    }
  });

  it('deletes every path only when every existing one matches, and journals each step', async () => {
    const target = await composed();
    const [first, second] = target.paths;
    try {
      const deletion = createLegacyCredentialDeletion({
        journal: () => Promise.resolve(target.journal),
        paths: [first, second, join(second, '..', 'linear-token.enc')],
        syncDirectory: (directory) =>
          target.dir.secureFiles.syncDirectory(directory),
      });
      const flushedBefore = target.dir.secureFiles.synced.length;
      await expect(deletion.remove({ kind: 'supersede' })).resolves.toEqual({
        kind: 'absent',
      });
      expect(target.journal.readStored()).toBeNull();
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await expect(
        deletion.remove({ kind: 'import', generation: generation('two') }),
      ).resolves.toEqual({ kind: 'changed' });
      expect(target.journal.readStored()).toBeNull();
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
      expect(target.dir.secureFiles.synced.slice(flushedBefore).sort()).toEqual(
        [target.dir.root, join(target.dir.root, 'data', 'secure')],
      );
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
      writeFileSync(first, 'one');
      writeFileSync(second, 'two');
      await expect(
        helper(target.paths, {
          unlink: (path) =>
            path === second ? Promise.reject(ioError()) : unlink(path),
        }).remove({ kind: 'supersede' }),
      ).resolves.toEqual({ kind: 'outcome_unknown' });
      expect(existsSync(first)).toBe(false);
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
