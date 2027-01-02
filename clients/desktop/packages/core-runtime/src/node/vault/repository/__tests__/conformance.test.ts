import { createHash, randomBytes } from 'node:crypto';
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
import {
  createDefaultEnvironmentConfig,
  defaultEnvironmentNames,
} from '../../../../user-environment';
import type {
  VaultFamilyWriter,
  VaultPutOutcome,
  VaultRepository,
  VaultSecretPin,
} from '../../../../vault/contracts';
import { runVaultRepositoryConformance } from '../../../../vault/testing';
import { registerGatewayBrokerSuite } from '../../../model-broker/__tests__/gateway-broker-suite';
import { registerGatewayRouteAuthoritySuite } from '../../../model-broker/__tests__/gateway-route-authority-suite';
import { encodeWorkflowRecordKeyDocument } from '../../../workflow/sealed-records';
import { createDaemonVault, type DaemonVaultOptions } from '../../daemon-vault';
import {
  COPILOT_ACCOUNT_FAMILY_ROW,
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  ACCOUNT_PROXY_KEYS_PURPOSE,
  daemonVaultFamilyRowForKind,
  GITHUB_PAT_OWNED_FAMILY_ROW,
  LINEAR_TOKEN_FAMILY_ROW,
  LINEAR_TOKEN_OWNED_FAMILY_ROW,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
  USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
  WORKFLOW_VAULT_KEYS_FAMILY_ROW,
  type DaemonVaultFamilyRow,
} from '../../families';
import {
  createVaultFamilyAuthority,
  type VaultFamilyAuthority,
  type VaultFamilyAuthorityOptions,
} from '../../github-credential-authority';
import {
  createLegacyCredentialDeletion,
  decodeLegacyDeletionRecord,
  type LegacyCredentialDeletion,
  type LegacyCredentialDeletionOptions,
} from '../../legacy-credential-deletion';
import {
  createAccountProxyKeysVault,
  encodeAccountProxyKeys,
} from '../../account-proxy-keys';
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
import {
  createUserEnvironmentVault,
  type UserEnvironmentVault,
} from '../../user-environment-copy';
import { encodeUserEnvironmentDocument } from '../../user-environment-document';
import {
  VAULT_FAMILY_CLEARED,
  VAULT_FAMILY_OWNED_PUT_GENERATION,
  type VaultFamilyJournal,
} from '../family-custody';
import {
  openVaultReadRepository,
  type VaultReadRepository,
  type VaultReadRepositoryOptions,
} from '../read-repository';
import {
  VAULT_STORE_FILE,
  type VaultMigrationUpdate,
  type VaultStore,
} from '../store';
import { createDurableVaultSubject } from './durable-subject';
import { registerMcpOAuthTokenFamilySuite } from './mcp-oauth-token-family-suite';
import { registerModelGatewayCustodySuite } from './model-gateway-custody-suite';
import {
  putIntent,
  storeFixtureClock,
  storeFolder,
  writeTestHeader,
  type StoreFolder,
} from './store-fixtures';
import type { GitHubCredentialMutation } from '../../github-credential-authority';

runVaultRepositoryConformance({ describe, it }, createDurableVaultSubject);
registerModelGatewayCustodySuite();
registerGatewayBrokerSuite();
registerGatewayRouteAuthoritySuite();
registerMcpOAuthTokenFamilySuite();

describe('credential vault', () => {
  type Keychain = ReturnType<typeof createFakeSecretProtection>;
  type Entry = Awaited<ReturnType<VaultRepository['list']>>[number];
  type Ref = Entry['ref'];
  const signal = new AbortController().signal;
  const identity = { brandId: 'canopy', build: 'development' };
  const PAT = GITHUB_PAT_OWNED_FAMILY_ROW;
  const LINEAR = LINEAR_TOKEN_OWNED_FAMILY_ROW;
  const WORKFLOW = WORKFLOW_VAULT_KEYS_FAMILY_ROW;
  const ENVIRONMENTS = USER_ENVIRONMENT_SECRETS_FAMILY_ROW;
  const writerRefused = { payload: { code: 'core.vault.entry.writerRefused' } };
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const generation = (value: string): string =>
    createHash('sha256').update(value).digest('hex');
  const yields = (work: Promise<unknown>, expected: unknown): Promise<void> =>
    expect(work).resolves.toEqual(expected);
  const refuses = (work: Promise<unknown>, expected: object): Promise<void> =>
    expect(work).rejects.toMatchObject(expected);
  const turn = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const keychain = (): Keychain =>
    createFakeSecretProtection({ backend: 'macos_keychain' });
  const newFolder = (): StoreFolder => {
    const dir = storeFolder();
    cleanups.push(() => dir.remove());
    return dir;
  };
  function daemon(
    options: Partial<DaemonVaultOptions> = {},
    dir = newFolder(),
  ): ReturnType<typeof createDaemonVault> {
    const vault = createDaemonVault({
      secureDataRoot: dir.root,
      platform: { os: 'darwin', secureFiles: dir.secureFiles },
      slots: keychain().port,
      ...options,
    });
    cleanups.push(() => vault.dispose());
    return vault;
  }
  function sql<T>(dir: StoreFolder, run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(dir.folder, VAULT_STORE_FILE));
    try {
      return run(db);
    } finally {
      db.close();
    }
  }
  async function reading(
    store: VaultStore,
    kit: Keychain,
    hooks: Partial<VaultReadRepositoryOptions> = {},
  ): Promise<VaultReadRepository> {
    const opened = await openVaultReadRepository({
      store,
      slots: kit.port,
      signal,
      clock: storeFixtureClock,
      ...hooks,
    });
    if (opened.kind !== 'opened') throw new Error('Initialization refused');
    return opened.vault;
  }

  interface Opened {
    readonly dir: StoreFolder;
    readonly kit: Keychain;
    store: VaultStore;
    reader: VaultReadRepository;
    readonly fail: (at: 'write' | 'commit' | 'sync' | null) => void;
    readonly list: () => Promise<readonly Entry[]>;
    readonly close: () => void;
    reopen: (edit?: (db: DatabaseSync) => void) => Promise<void>;
  }
  async function opened(
    hooks?: Partial<VaultReadRepositoryOptions>,
  ): Promise<Opened> {
    const dir = newFolder();
    const kit = keychain();
    let failing: Parameters<Opened['fail']>[0] = null;
    let writes = 0;
    const connect = async (): Promise<Pick<Opened, 'store' | 'reader'>> => {
      const store = await dir.opened({
        beforeWrite: () => {
          writes += 1;
          if (failing !== 'write' && !(failing === 'commit' && writes === 2))
            return;
          if (failing === 'commit') failing = null;
          throw new Error('injected write');
        },
        sync: (commit) => {
          if (failing !== 'sync') return commit();
          failing = null;
          throw new Error('injected lost sync');
        },
      });
      return { store, reader: await reading(store, kit, hooks) };
    };
    const target: Opened = {
      dir,
      kit,
      ...(await connect()),
      fail: (at) => {
        failing = at;
        writes = 0;
      },
      list: () => target.reader.repository.list(),
      close: () => {
        target.reader.dispose();
        target.store.close();
      },
      reopen: async (edit) => {
        target.close();
        if (edit) sql(dir, edit);
        Object.assign(target, await connect());
      },
    };
    cleanups.push(target.close);
    return target;
  }

  describe('store file', () => {
    it.each(['older', 'newer', 'same-version-modified'] as const)(
      'refuses a vault with an %s schema and leaves it as it was',
      async (damage) => {
        const { dir, kit, close } = await opened();
        close();
        const dump = (db: DatabaseSync): unknown[] =>
          [
            'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
            'SELECT * FROM vault_meta ORDER BY key',
            'SELECT * FROM vault_header',
          ].map((query) => db.prepare(query).all());
        const before = sql(dir, (db) => {
          db.exec(
            damage === 'same-version-modified'
              ? 'ALTER TABLE vault_entries ADD COLUMN foreign_column TEXT'
              : `UPDATE vault_meta SET value = '${damage === 'older' ? 0 : 2}' WHERE key = 'schema_version'`,
          );
          return dump(db);
        });
        const write = jest.spyOn(kit.port, 'writeKeySlot');
        await yields(dir.open(), { kind: 'store_unavailable', step: 'schema' });
        const vault = daemon({ slots: kit.port }, dir);
        await vault.service.start?.(signal);
        expect(vault.status().protection.state).toBe('unavailable');
        expect(write).not.toHaveBeenCalled();
        expect(sql(dir, dump)).toEqual(before);
      },
    );

    it('gives up on a keychain that never answers', async () => {
      const kit = keychain();
      kit.inject({ kind: 'abort' });
      const write = jest.spyOn(kit.port, 'writeKeySlot');
      const vault = daemon({
        slots: kit.port,
        migrationSlots: ['remote-control-device-key'],
        readTimeoutMs: 50,
      });
      await expect(
        vault.migrationSlot('remote-control-device-key'),
      ).rejects.toThrow();
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[2].signal.aborted).toBe(true);
    });

    it('cannot use a vault copied from another computer, and makes no new key for it', async () => {
      const source = await opened();
      const { header } = source.store;
      source.close();
      const copy = newFolder();
      mkdirSync(copy.folder, { mode: 0o700 });
      copyFileSync(
        join(source.dir.folder, VAULT_STORE_FILE),
        join(copy.folder, VAULT_STORE_FILE),
      );
      const store = await copy.opened();
      cleanups.push(() => store.close());
      const kit = keychain();
      const write = jest.spyOn(kit.port, 'writeKeySlot');
      const reader = await reading(store, kit);
      cleanups.push(() => reader.dispose());
      expect(reader.repository.status().protection.state).toBe('key_missing');
      expect(store.header).toEqual(header);
      expect(write).not.toHaveBeenCalled();
    });

    const SLOT = 'test.family';
    const custody = (
      expected: string | null,
      next: string,
      slot = SLOT,
    ): VaultMigrationUpdate => ({ expected, next, slot, custody: true });
    const rows = (store: VaultStore): unknown[] => [
      ...store.listIntents().map((intent) => intent.idempotencyKey),
      ...[store.readMigrationJournal(SLOT) ?? []].flat(),
    ];
    const notWritten = { kind: 'not_written', step: 'precondition' };

    it('writes a record and its intent together, and neither over a record that moved', async () => {
      const store = await newFolder().opened();
      cleanups.push(() => store.close());
      writeTestHeader(store);
      const written = { kind: 'written' };
      const remove = {
        ...putIntent('c', 'entry-a'),
        kind: 'delete' as const,
        expectedRevision: 0,
      };
      expect(
        store.recordIntent(putIntent('a'), custody(null, 'one')),
      ).toMatchObject(written);
      expect(store.recordIntent(putIntent('b'), custody(null, 'two'))).toEqual(
        notWritten,
      );
      expect(store.recordIntent(remove, custody('stale', 'stale'))).toEqual(
        notWritten,
      );
      expect(rows(store)).toEqual(['a', 'one']);
      expect(store.recordIntent(remove, custody('one', 'one'))).toMatchObject(
        written,
      );
      expect(rows(store)).toEqual(['a', 'c', 'one']);
      for (const [update, key] of [
        [custody(null, 'x', 'other.family')],
        [custody(null, 'x', 'copilot-account')],
        [{ ...custody('one', 'x'), copy: true as const }],
        [{ ...custody('one', 'x'), retire: 1 }],
        [custody('one', 'x'), `migration:${SLOT}:k`],
      ] satisfies [VaultMigrationUpdate, string?][])
        expect(store.recordIntent(putIntent(key ?? 'k'), update)).toEqual(
          notWritten,
        );
      expect(rows(store)).toEqual(['a', 'c', 'one']);
      expect(store.readMigrationJournal('other.family')).toBeNull();
    });

    it.each(['before the sync', 'in a lost sync', 'after it landed'])(
      'keeps both the record and its intent, or neither, when the disk fails %s',
      async (when) => {
        let armed = false;
        const store = await newFolder().opened({
          beforeSync: () => {
            if (armed && when === 'before the sync') throw new Error('disk');
          },
          sync: (commit) => {
            if (!armed || when === 'after it landed') commit();
            if (armed) throw new Error('disk');
          },
        });
        cleanups.push(() => store.close());
        writeTestHeader(store);
        armed = true;
        const { kind } = store.recordIntent(
          putIntent('a'),
          custody(null, 'one'),
        );
        armed = false;
        const early = when === 'before the sync';
        expect(kind).toBe(early ? 'not_written' : 'uncertain');
        if (!early) expect(store.reopen()).toBe(true);
        expect(rows(store)).toEqual(
          when === 'after it landed' ? ['a', 'one'] : [],
        );
      },
    );
  });

  type Authority = ReturnType<typeof createVaultFamilyAuthority>;
  type Mutation = Awaited<ReturnType<Authority['set']>>;
  type Input = Parameters<Authority['set']>[0];
  interface Family {
    readonly journal: VaultFamilyJournal;
    readonly writer: VaultFamilyWriter;
    readonly authority: Authority;
  }
  interface Subject extends Opened, Family {
    legacy: string | null;
    readonly over: (
      options?: Partial<VaultFamilyAuthorityOptions>,
    ) => Authority;
    readonly stored: () => Promise<string | null>;
  }
  const committed = { kind: 'committed' } as const;
  const unchanged = { kind: 'unchanged' } as const;
  const conflict = { kind: 'conflict' } as const;
  const missing = { kind: 'absent', reason: 'absent' } as const;
  const stale = { kind: 'absent', reason: 'stale' } as const;
  const denied = { kind: 'blocked', reason: 'denied' } as const;
  const keyless = { kind: 'blocked', reason: 'locked' } as const;
  const unconfirmed = { kind: 'blocked', reason: 'unconfirmed' } as const;
  const unavailable = { kind: 'blocked', reason: 'unavailable' } as const;
  const unparsed = {
    ...unavailable,
    fenceReadFailure: 'parse_failed',
  } as const;
  const unbound = { kind: 'refused', reason: 'closure_unrecorded' };

  async function subject(
    row = PAT,
    hooks?: Partial<VaultReadRepositoryOptions>,
  ): Promise<Subject> {
    const vault = await opened(hooks);
    const { reopen } = vault;
    const over: Subject['over'] = (options) =>
      createVaultFamilyAuthority({
        row,
        identity,
        repository: () => Promise.resolve(target.reader.repository),
        probeKeyIfDue: () => target.reader.probeKeyIfDue(),
        writer: () => Promise.resolve(target.writer),
        journal: () => Promise.resolve(target.journal),
        legacyGeneration: () =>
          Promise.resolve(target.legacy && generation(target.legacy)),
        ...options,
      });
    const family = (): Family => {
      const journal = vault.reader.openFamilyJournal(row.family);
      if (!journal) throw new Error('No custody journal');
      return {
        journal,
        writer: vault.reader.writer(row.family),
        authority: over(),
      };
    };
    const target: Subject = Object.assign(vault, family(), {
      legacy: 'ciphertext one',
      over,
      stored: async () => {
        const read = await target.authority.resolve(row.readPurposes[0] ?? '');
        return read.kind === 'available'
          ? Buffer.from(read.material).toString()
          : null;
      },
      reopen: async (edit?: (db: DatabaseSync) => void) => {
        await reopen(edit);
        Object.assign(target, family());
      },
    });
    return target;
  }
  const input = (
    secret: string,
    legacy: string | null = 'ciphertext one',
  ): Input => ({
    source: identity,
    legacyGeneration: legacy === null ? 'gone' : generation(legacy),
    material: Buffer.from(secret),
  });
  const save = (target: Subject, secret: string): Promise<Mutation> =>
    target.authority.set(input(secret, target.legacy));
  const seed = (target: Subject, secret: string): Promise<Mutation> =>
    target.authority.importIfAbsent(input(secret, target.legacy));
  const racing = (
    target: Subject,
    race: () => Promise<unknown>,
    readFirst = true,
  ): Authority => {
    const { repository } = target.reader;
    let pending: typeof race | null = race;
    return target.over({
      repository: () =>
        Promise.resolve({
          get: (ref) => repository.get(ref),
          admit: (pin) => repository.admit(pin),
          status: () => repository.status(),
          list: async () => {
            const listed = await repository.list();
            const run = pending;
            pending = null;
            await run?.();
            return readFirst ? listed : repository.list();
          },
        }),
    });
  };
  const putOf = (
    key: string,
    entry?: Entry,
  ): Parameters<VaultFamilyWriter['put']>[0] => ({
    ...(entry
      ? { ref: entry.ref, expectedRevision: entry.revision }
      : { entryId: null, expectedRevision: null, family: PAT.family }),
    label: 'GitHub',
    material: Buffer.from(key),
    expiresAt: null,
    idempotencyKey: key,
  });
  const bound = (
    target: Subject,
    key: string,
    entry?: Entry,
  ): Promise<VaultPutOutcome> =>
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
      () => target.writer.put(putOf(key, entry)),
    );
  const overwriteRecord = (target: Subject, next: string): void => {
    expect(
      target.store.writeMigrationJournal({
        expected: target.journal.readStored(),
        next,
        slot: target.journal.family,
      }).kind,
    ).toBe('written');
  };
  const keyDocument = (): string =>
    encodeWorkflowRecordKeyDocument({
      transcript: randomBytes(32),
      attachment: randomBytes(32),
      metadata: randomBytes(32),
    });

  describe('stored credential', () => {
    const MIRROR: DaemonVaultFamilyRow = {
      ...PAT,
      state: 'active',
      custody: 'mirror',
      seed: 'converge',
    };
    const INSTALL_ONCE: DaemonVaultFamilyRow = {
      ...PAT,
      state: 'active',
      seed: 'install-once',
    };
    type Expected = Mutation | string;
    type Outcomes = readonly [resolve: Expected, set: Mutation, seed: Mutation];
    type Setup = (
      target: Subject,
      row: DaemonVaultFamilyRow,
    ) => Promise<unknown>;
    const fails = async (
      target: Subject,
      run: () => Promise<Mutation>,
    ): Promise<void> => {
      target.fail('commit');
      await expect(run()).resolves.toMatchObject(unavailable);
    };
    const held: Setup = (target) => yields(save(target, 'held'), committed);
    const cleared = (target: Subject): Promise<void> =>
      yields(target.authority.clear(), committed);

    it.each<[string, Setup, Outcomes, Outcomes?, Mutation?]>([
      [
        'never written',
        (): Promise<void> => Promise.resolve(),
        [missing, committed, committed],
      ],
      [
        'cleared',
        async (target): Promise<void> => {
          await save(target, 'old');
          await cleared(target);
        },
        [missing, committed, stale],
        [missing, committed, committed],
      ],
      [
        'cleared before it was ever written',
        async (target): Promise<void> => {
          await cleared(target);
          expect(target.journal.readStored()).toBe(VAULT_FAMILY_CLEARED);
        },
        [missing, committed, stale],
        [missing, committed, committed],
      ],
      [
        'saved',
        held,
        ['held', committed, unchanged],
        ['held', committed, unchanged],
        conflict,
      ],
      [
        'saved, and the old file changed',
        async (target, row): Promise<void> => {
          await held(target, row);
          target.legacy = 'ciphertext two';
        },
        ['held', committed, unchanged],
        [stale, committed, committed],
        conflict,
      ],
      [
        'half imported',
        (target): Promise<void> => fails(target, () => seed(target, 'lost')),
        [unconfirmed, committed, committed],
      ],
      [
        'half imported twice',
        async (target): Promise<void> => {
          await fails(target, () => seed(target, 'lost'));
          await fails(target, () => seed(target, 'lost'));
        },
        [unconfirmed, committed, committed],
        [stale, committed, committed],
      ],
      [
        'imported, then half saved',
        async (target): Promise<void> => {
          await yields(seed(target, 'old'), committed);
          await fails(target, () => save(target, 'lost'));
        },
        [unconfirmed, committed, unconfirmed],
        [stale, committed, committed],
      ],
      [
        'cleared, then half saved',
        async (target): Promise<void> => {
          await seed(target, 'old');
          await cleared(target);
          await fails(target, () => save(target, 'lost'));
        },
        [unconfirmed, committed, unconfirmed],
        [unconfirmed, committed, committed],
      ],
      [
        'saved, then half saved',
        async (target, row): Promise<void> => {
          await held(target, row);
          await fails(target, () => save(target, 'lost'));
        },
        [unconfirmed, committed, unconfirmed],
        [stale, committed, committed],
      ],
      [
        'corrupt',
        async (target, row): Promise<void> => {
          await held(target, row);
          await target.reopen((db) =>
            db.exec('UPDATE vault_entries SET tag = zeroblob(16)'),
          );
        },
        [unavailable, unavailable, unavailable],
      ],
      [
        'stored twice',
        async (target, row): Promise<void> => {
          await held(target, row);
          target.close();
          const store = await target.dir.opened();
          const reader = await reading(store, target.kit);
          await reader.writer(PAT.family).put(putOf('second'));
          reader.dispose();
          store.close();
          await target.reopen();
        },
        [unconfirmed, unconfirmed, unconfirmed],
      ],
      [
        'saved under a record this build cannot read',
        async (target, row): Promise<void> => {
          await held(target, row);
          overwriteRecord(target, 'a record this build cannot read');
        },
        [unparsed, committed, unparsed],
      ],
      [
        'saved under other custody',
        (target, row): Promise<void> =>
          yields(
            target
              .over({ row: row.custody === 'owned' ? MIRROR : PAT })
              .set(input('held')),
            committed,
          ),
        [unparsed, committed, unparsed],
      ],
      [
        'locked',
        async (target, row): Promise<void> => {
          await held(target, row);
          target.kit.inject({ kind: 'locked' });
          await target.reopen();
        },
        [keyless, keyless, keyless],
      ],
    ])(
      'reads, saves, imports and clears a credential that is %s',
      async (_case, setup, owned, mirror = owned, onceSeed = owned[2]) => {
        for (const [row, [read, set, imported]] of [
          [PAT, owned],
          [MIRROR, mirror],
          [INSTALL_ONCE, [owned[0], owned[1], onceSeed]],
        ] as const) {
          const resolve = async (target: Subject): Promise<Expected> => {
            const got = await target.authority.resolve('git-push');
            return got.kind === 'available'
              ? Buffer.from(got.material).toString()
              : got;
          };
          for (const [act, expected, after] of [
            [resolve, read, read === stale ? missing : read],
            [
              (target): Promise<GitHubCredentialMutation> =>
                save(target, 'typed'),
              set,
              'typed',
            ],
            [
              (target): Promise<GitHubCredentialMutation> =>
                seed(target, 'legacy'),
              imported,
              'legacy',
            ],
            [
              (target): Promise<GitHubCredentialMutation> =>
                target.authority.clear(),
              committed,
              missing,
            ],
          ] satisfies [
            (target: Subject) => Promise<Expected>,
            Expected,
            Expected,
          ][]) {
            const target = await subject(row);
            await setup(target, row);
            await yields(act(target), expected);
            await yields(
              resolve(target),
              act === resolve || expected === committed ? after : read,
            );
          }
        }
      },
    );

    const unavailableKind = { kind: 'unavailable' };
    it('reads as soon as the keychain is unlocked', async () => {
      const target = await subject(PAT, { minProbeIntervalMs: 0 });
      await held(target, PAT);
      target.kit.inject({ kind: 'locked' });
      await target.reopen();
      expect(await target.list()).toMatchObject([{ state: 'locked' }]);
      target.kit.clearFaults();
      expect(await target.stored()).toBe('held');
    });

    it.each([
      ['nothing was stored', false, false, true],
      ['it was already cleared', false, true, true],
      ['the older one was listed', true, false, true],
      ['another clear won first', true, true, true],
      ['before the older one was listed', true, false, false],
    ])(
      'never clears a credential saved while clearing: %s',
      async (_case, written, clearedFirst, readFirst) => {
        for (const row of [PAT, LINEAR_TOKEN_FAMILY_ROW]) {
          const target = await subject(row);
          if (written) await save(target, 'old');
          if (clearedFirst && !written) await cleared(target);
          const clearing = racing(
            target,
            async () => {
              if (clearedFirst && written) await cleared(target);
              await yields(save(target, 'saved'), committed);
            },
            readFirst,
          );
          await yields(clearing.clear(), unconfirmed);
          expect(await target.stored()).toBe('saved');
          await yields(clearing.clear(), committed);
          expect(await target.list()).toEqual([]);
          await yields(seed(target, 'legacy'), row === PAT ? stale : committed);
        }
      },
    );

    it('never clears a credential whose record a newer build wrote meanwhile', async () => {
      const target = await subject();
      await save(target, 'saved');
      const next = 'a record a write committed meanwhile';
      const clearing = racing(
        target,
        () => Promise.resolve(overwriteRecord(target, next)),
        false,
      );
      await yields(clearing.clear(), unconfirmed);
      expect(await target.list()).toMatchObject([{ state: 'available' }]);
      await cleared(target);
      expect(await target.list()).toEqual([]);
      expect(target.journal.readStored()).toBe(next);
    });

    it('stays cleared after clearing one that no record names', async () => {
      const target = await subject();
      await fails(target, () => seed(target, 'lost'));
      await target.reopen((db) =>
        db.exec("DELETE FROM vault_meta WHERE key LIKE 'slot_migration_%'"),
      );
      await fails(target, () => target.authority.clear());
      expect(target.journal.readStored()).toBe(VAULT_FAMILY_CLEARED);
      await yields(target.authority.resolve('git-push'), unconfirmed);
      await yields(seed(target, 'legacy'), unconfirmed);
      await cleared(target);
      expect(await target.list()).toEqual([]);
      target.fail('write');
      await cleared(target);
      target.fail(null);
      await yields(seed(target, 'legacy'), stale);
      await yields(save(target, 'typed'), committed);
      expect(await target.stored()).toBe('typed');
    });

    it('accepts no write or delete that its record does not name', async () => {
      const target = await subject();
      await yields(target.writer.put(putOf('unbound')), unbound);
      expect(await target.list()).toEqual([]);
      expect(target.journal.readStored()).toBeNull();
      await save(target, 'bound');
      const [entry] = await target.list();
      await yields(
        target.writer.delete({
          ref: entry.ref,
          expectedRevision: entry.revision,
          idempotencyKey: 'unbound-delete',
        }),
        unbound,
      );
      const stored = target.journal.readStored();
      await yields(bound(target, 'second-create'), unbound);
      expect(target.journal.readStored()).toBe(stored);
      expect(await target.list()).toEqual([entry]);
      expect(await target.stored()).toBe('bound');
    });

    it.each(['set', 'importIfAbsent'] as const)(
      'stores one credential when two first writes race (later: %s)',
      async (operation) => {
        const target = await subject();
        const later = racing(target, () =>
          yields(save(target, 'first'), committed),
        );
        await yields(later[operation](input('second')), unconfirmed);
        expect(await target.stored()).toBe('first');
        const saves = operation === 'set';
        await yields(
          later[operation](input('second')),
          saves ? committed : unchanged,
        );
        expect(await target.stored()).toBe(saves ? 'second' : 'first');
        expect(await target.list()).toHaveLength(1);
      },
    );

    it('never lets a retried older save land over a newer one', async () => {
      const target = await subject();
      await save(target, 'first');
      const [entry] = await target.list();
      const retry = (key: string): Promise<VaultPutOutcome> =>
        target.writer.put(putOf(key, entry));
      for (const key of ['older', 'newer']) {
        target.fail('commit');
        expect(await bound(target, key, entry)).toMatchObject(unavailableKind);
      }
      expect(await retry('older')).toMatchObject(unavailableKind);
      await target.reopen();
      expect(await retry('older')).toMatchObject(unavailableKind);
      await yields(target.authority.resolve('git-push'), unconfirmed);
      expect(await target.list()).toMatchObject([{ revision: 0 }]);
      expect(await retry('newer')).toMatchObject(committed);
      expect(await target.stored()).toBe('newer');
      await yields(retry('older'), {
        kind: 'revision_conflict',
        currentRevision: 1,
      });
      expect(await target.stored()).toBe('newer');
    });

    it.each([
      [
        "a newer build's marker",
        "UPDATE vault_meta SET value = '2' WHERE key = 'slot_migration_format:github-pat.owned'",
      ],
      [
        'no marker',
        "DELETE FROM vault_meta WHERE key = 'slot_migration_format:github-pat.owned'",
      ],
      [
        'no record',
        "DELETE FROM vault_meta WHERE key = 'slot_migration_v1:github-pat.owned'",
      ],
    ])(
      'recovers from %s by saving or clearing, never by reading or importing',
      async (_case, damage) => {
        const target = await subject();
        await save(target, 'first');
        await target.reopen((db) => db.exec(damage));
        await yields(target.authority.resolve('git-push'), unparsed);
        await yields(seed(target, 'seed'), unparsed);
        await yields(save(target, 'saved'), committed);
        expect(await target.stored()).toBe('saved');
        await target.reopen((db) => db.exec(damage));
        const damaged = target.journal.readStored();
        await cleared(target);
        expect(await target.list()).toEqual([]);
        expect(target.journal.readStored()).toBe(damaged);
        await yields(save(target, 'again'), committed);
        expect(await target.stored()).toBe('again');
      },
    );

    it.each<[DaemonVaultFamilyRow, readonly string[], boolean, Mutation]>([
      [PAT, ['git-push', 'execution-secret'], true, unchanged],
      [LINEAR, ['execution-secret'], true, unchanged],
      [LINEAR_TOKEN_FAMILY_ROW, ['execution-secret'], true, unchanged],
      [ENVIRONMENTS, ['execution-secret'], false, unchanged],
      [REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW, [], false, unchanged],
      [
        ACCOUNT_PROXY_KEYS_FAMILY_ROW,
        [ACCOUNT_PROXY_KEYS_PURPOSE],
        false,
        unchanged,
      ],
      [WORKFLOW, ['workflow-seal'], false, conflict],
    ])(
      'gives $family only to its own readers, within its size, and follows its file only when it mirrors one',
      async (row, readers, clearable, again) => {
        const target = await subject(row);
        const content = async (): Promise<string | null> => {
          const [entry, ...more] = await target.list();
          if (!entry || more.length > 0) return null;
          const got = await target.reader.repository.get(entry.ref);
          return got.kind === 'available'
            ? Buffer.from(got.material).toString()
            : got.kind;
        };
        await yields(
          target.authority.importIfAbsent({
            ...input('other build'),
            source: { ...identity, build: 'release' },
          }),
          denied,
        );
        await yields(seed(target, 'x'.repeat(row.maxBytes + 1)), denied);
        const largest = 'y'.repeat(row.maxBytes);
        await yields(seed(target, largest), committed);
        const checkEntry = async (
          revision: number,
          by: 'seed' | 'set',
        ): Promise<void> => {
          const [entry] = await target.list();
          const labels: Record<string, string> = {
            'github-pat.owned': 'GitHub',
            'linear-token.owned': 'Linear',
            'linear-token': 'Linear',
            'user-environment-secrets': 'Environments',
            'remote-control-device-key.mirror': 'Remote Control device key',
            'account-proxy-keys': 'Account proxy keys',
            'workflow-vault-keys': 'Workflow data keys',
          };
          expect(entry).toMatchObject({
            family: row.family,
            label: labels[row.family],
            revision,
          });
          expect(target.journal.read()).toMatchObject({
            kind: 'read',
            record: {
              version: 1,
              family: row.family,
              revision: revision + 1,
              custody: [PAT, LINEAR, WORKFLOW].includes(row)
                ? 'owned'
                : 'mirror',
              by,
              fence: {
                source: identity,
                pin: { ref: entry?.ref, revision },
                legacyGeneration: generation('ciphertext one'),
              },
            },
          });
        };
        await checkEntry(0, 'seed');
        await yields(seed(target, largest), unchanged);
        await yields(seed(target, 'z'.repeat(row.maxBytes)), again);
        for (const purpose of [
          'git-push',
          'execution-secret',
          'workflow-seal',
          ACCOUNT_PROXY_KEYS_PURPOSE,
          '',
        ])
          expect(await target.authority.resolve(purpose)).toMatchObject(
            readers.includes(purpose) ? { kind: 'available' } : denied,
          );
        if (!clearable) await yields(target.authority.clear(), denied);
        target.legacy = 'ciphertext two';
        for (const operation of ['set', 'importIfAbsent'] as const)
          await yields(target.authority[operation](input('late')), stale);
        expect((await content()) === largest).toBe(true);
        const mirrors = row.custody === 'mirror';
        if (mirrors && readers.length > 0) {
          await yields(target.authority.resolve(readers[0] ?? ''), stale);
          expect(await target.list()).toEqual([]);
        }
        await yields(seed(target, 'moved'), mirrors ? committed : again);
        expect((await content()) === (mirrors ? 'moved' : largest)).toBe(true);
        target.legacy = null;
        await yields(seed(target, 'gone'), stale);
        if (!mirrors) expect((await target.stored()) === largest).toBe(true);
        if (row === PAT) {
          target.legacy = 'ciphertext one';
          await yields(save(target, 'updated'), committed);
          await checkEntry(1, 'set');
          expect(await target.stored()).toBe('updated');
        }
      },
    );

    it('reinstalls workflow data keys deleted outside the app, but no cleared credential', async () => {
      const planted = keyDocument();
      const real = keyDocument();
      const lose = (target: Subject): Promise<void> =>
        target.reopen((db) => db.exec('DELETE FROM vault_entries'));
      const target = await subject(WORKFLOW);
      await yields(seed(target, planted), committed);
      await yields(seed(target, real), conflict);
      await lose(target);
      expect(await target.stored()).toBeNull();
      await yields(seed(target, real), committed);
      await yields(seed(target, planted), conflict);
      expect(await target.stored()).toBe(real);
      const owned = await subject();
      await seed(owned, 'held');
      await lose(owned);
      await yields(seed(owned, 'legacy'), stale);
      expect(await owned.list()).toEqual([]);
    });

    it.each([
      ['locked', { kind: 'blocked', reason: 'locked' }, keyless],
      [
        'unconfirmed',
        { kind: 'unconfirmed', state: 'unconfirmed' },
        unconfirmed,
      ],
      ['missing', { kind: 'not_found', reason: 'deleted' }, unconfirmed],
      ['at another revision', 'moved', unconfirmed],
    ] as const)(
      'installs no workflow data keys over ones it cannot compare: %s',
      async (_case, read, expected) => {
        const target = await subject(WORKFLOW);
        const keys = keyDocument();
        await yields(seed(target, keys), committed);
        const before = [await target.list(), target.journal.readStored()];
        const { repository } = target.reader;
        const comparing = target.over({
          repository: () =>
            Promise.resolve({
              list: () => repository.list(),
              admit: (pin) => repository.admit(pin),
              status: () => repository.status(),
              get: async (ref) => {
                if (read !== 'moved') return read;
                const got = await repository.get(ref);
                return got.kind === 'available'
                  ? { ...got, pin: { ...got.pin, revision: 9 } }
                  : got;
              },
            }),
        });
        for (const material of [keys, `${keys} `])
          await yields(comparing.importIfAbsent(input(material)), expected);
        expect([await target.list(), target.journal.readStored()]).toEqual(
          before,
        );
      },
    );

    it('carries on after another credential lost its save', async () => {
      const target = await subject();
      const other = target.reader.writer('linear-token');
      const lose = async (key: string): Promise<void> => {
        target.fail('sync');
        const lost = other.put({
          ...putOf(key),
          entryId: null,
          expectedRevision: null,
          family: 'linear-token',
        });
        expect(await lost).toMatchObject({ kind: 'outcome_unknown' });
        expect(target.store.state).toBe('faulted');
      };
      await save(target, 'first');
      await lose('one');
      await yields(save(target, 'saved'), committed);
      expect(await target.stored()).toBe('saved');
      await lose('two');
      await cleared(target);
      expect(
        (await target.list()).filter(({ family }) => family === PAT.family),
      ).toEqual([]);
    });

    it('accepts a record only for its own credential and format', async () => {
      const target = await subject();
      await save(target, 'pat');
      const stored = target.journal.readStored() ?? '';
      const { reader, store } = target;
      for (const slot of ['linear-token', 'remote-control-device-key'])
        store.writeMigrationJournal({ expected: null, next: stored, slot });
      const linear = reader.openFamilyJournal('linear-token');
      expect(() => linear?.read()).toThrow('metadata is unavailable');
      const copy = reader.openMigrationSlot('remote-control-device-key');
      expect(() => copy?.read()).toThrow('metadata is unavailable');
      for (const taken of [
        'github-pat.owned',
        'copilot-account',
        'remote-control-device-key',
      ])
        expect(reader.openFamilyJournal(taken)).toBeNull();
      expect(reader.openMigrationSlot(PAT.family)).toBeNull();
      const fields = (text: string): Record<string, unknown> => {
        const parsed: unknown = JSON.parse(text);
        return { ...(typeof parsed === 'object' && parsed) };
      };
      const { payload } = fields(stored);
      overwriteRecord(
        target,
        JSON.stringify({
          payload: JSON.stringify({
            ...fields(String(payload)),
            version: 2,
          }),
          mac: '0'.repeat(64),
        }),
      );
      await yields(target.authority.resolve('git-push'), unparsed);
    });

    it('leaves a vault cleared while locked readable by older versions', async () => {
      const target = await subject();
      target.kit.inject({ kind: 'locked' });
      await target.reopen();
      await cleared(target);
      target.close();
      const read = (query: string): unknown[] =>
        sql(target.dir, (db) => db.prepare(query).all());
      expect(
        read(
          "SELECT key, value FROM vault_meta WHERE key LIKE 'slot_migration_%' ORDER BY key",
        ),
      ).toEqual([
        { key: 'slot_migration_format:github-pat.owned', value: '1' },
        {
          key: 'slot_migration_v1:github-pat.owned',
          value: VAULT_FAMILY_CLEARED,
        },
      ]);
      expect(read('SELECT * FROM vault_intents')).toEqual([]);
      expect(
        read("SELECT seq FROM sqlite_sequence WHERE name = 'vault_intents'"),
      ).toEqual([{ seq: 0 }]);
    });

    it('tells whether a credential is stored without reading it', async () => {
      const target = await subject(LINEAR);
      const presence = (expected: string, of = target): Promise<void> =>
        yields(of.authority.presence(), expected);
      await presence('absent');
      await seed(target, 'imported');
      await presence('stored');
      await cleared(target);
      await presence('absent');
      await save(target, 'again');
      overwriteRecord(target, 'a record this build cannot read');
      await presence('unreadable');
      const mirror = await subject(LINEAR_TOKEN_FAMILY_ROW);
      await seed(mirror, 'seeded');
      await presence('stored', mirror);
      mirror.legacy = 'ciphertext two';
      await presence('absent', mirror);
      expect(await mirror.list()).toEqual([]);
      const locked = await subject();
      await save(locked, 'pat');
      locked.kit.inject({ kind: 'locked' });
      await locked.reopen();
      await presence('unreadable', locked);
    });

    it('names an older file as needing the app until the vault holds that copy or was cleared', async () => {
      const linear = await subject(LINEAR);
      const environments = await subject(ENVIRONMENTS);
      const sourceOf = (
        slot: LegacySecretSource['slot'],
        target: Subject,
      ): LegacySecretSource => ({
        slot,
        generation: () =>
          Promise.resolve(target.legacy && generation(target.legacy)),
        held: (value) => target.authority.legacyHeld(value),
      });
      const both = ['linear-token', 'user-environment-secrets'];
      const reports = (
        needsAppOnce: string[],
        unchecked: string[] = [],
        vaultUsable = true,
      ): Promise<void> =>
        yields(
          readLegacySecretReport(
            [
              sourceOf('linear-token', linear),
              sourceOf('user-environment-secrets', environments),
            ],
            vaultUsable,
          ),
          { needsAppOnce, unchecked },
        );
      await reports(both);
      await reports([], both, false);
      await yields(seed(linear, 'imported'), committed);
      await yields(seed(environments, 'one'), committed);
      await reports([]);
      const held = await environments.list();
      environments.legacy = 'ciphertext two';
      await reports(['user-environment-secrets']);
      expect(await environments.list()).toEqual(held);
      environments.legacy = null;
      await reports([]);
      const other = await subject(LINEAR);
      const source = sourceOf('linear-token', other);
      await yields(legacySecretNeedsApp(source), true);
      await yields(other.authority.clear(), committed);
      await yields(legacySecretNeedsApp(source), false);
    });

    it('gives the account proxy the keys of a connection, or the reason it has none', async () => {
      const target = await subject(ACCOUNT_PROXY_KEYS_FAMILY_ROW);
      const vaultOf = (
        options?: Partial<VaultFamilyAuthorityOptions>,
      ): ReturnType<typeof createAccountProxyKeysVault> =>
        createAccountProxyKeysVault({
          authority: target.over(options),
          legacyGeneration: () => Promise.resolve(null),
        });
      const refused = (
        reason: string,
        connection = 'connection',
        vault = vaultOf(),
      ): Promise<void> =>
        yields(vault.reader.read(connection), { kind: 'refused', reason });
      const keys = {
        managementKey: 'management',
        clientKey: 'client',
        keyRejection: { code: 'blocked' as const, at: 5 },
      };
      const document = encodeAccountProxyKeys(new Map([['connection', keys]]));
      const { authority } = vaultOf().family;
      await refused('not_copied');
      for (const unreadable of [
        '{not json',
        '{"version":2,"records":{}}',
        '{"version":1,"records":{"connection":{"managementKey":""}}}',
      ])
        await yields(authority.importIfAbsent(input(unreadable)), denied);
      await yields(authority.set(input(document)), denied);
      expect(await target.list()).toEqual([]);
      await yields(authority.importIfAbsent(input(document)), committed);
      const available = { kind: 'available', keys };
      await yields(vaultOf().reader.read('connection'), available);
      await refused('no_keys_for_connection', 'another');
      await refused(
        'vault_unavailable',
        'connection',
        vaultOf({ repository: () => Promise.reject(new Error('No vault.')) }),
      );
      target.kit.inject({ kind: 'locked' });
      await target.reopen();
      await refused('vault_locked');
      target.kit.clearFaults();
      await target.reopen();
      await yields(vaultOf().reader.read('connection'), available);
      target.legacy = 'ciphertext two';
      await refused('out_of_date');
    });

    it('serves the Linear key from its new home, or its old one until that is active', () => {
      const find = (
        rows?: readonly DaemonVaultFamilyRow[],
      ): DaemonVaultFamilyRow | null =>
        daemonVaultFamilyRowForKind('linear.apiToken', rows);
      expect(find()).toBe(LINEAR);
      expect(
        find([{ ...LINEAR, state: 'reserved' }, LINEAR_TOKEN_FAMILY_ROW]),
      ).toBe(LINEAR_TOKEN_FAMILY_ROW);
    });

    it.each([
      ['save', 'queued behind'],
      ['clear', 'queued behind'],
      ['save', 'ahead of'],
      ['clear', 'ahead of'],
    ] as const)(
      'never lets an import undo a %s that runs %s it',
      async (action, order) => {
        const target = await subject(LINEAR);
        const atPut = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const importing = target.over({
          writer: () => {
            atPut.resolve();
            return release.promise.then(() => target.writer);
          },
        });
        const act = (by: Authority): Promise<Mutation> =>
          action === 'save' ? by.set(input('saved')) : by.clear();
        const imported = importing.importIfAbsent(input('legacy'));
        await atPut.promise;
        const queued = order === 'queued behind';
        let settled = false;
        const acted = act(queued ? importing : target.authority).finally(() => {
          settled = true;
        });
        if (queued) {
          await turn();
          expect(settled).toBe(false);
        } else await yields(acted, committed);
        release.resolve();
        await yields(imported, queued ? committed : unconfirmed);
        await yields(acted, committed);
        const saved = action === 'save';
        expect(await target.stored()).toBe(saved ? 'saved' : null);
        await yields(seed(target, 'legacy'), saved ? unchanged : stale);
        expect(await target.stored()).toBe(saved ? 'saved' : null);
      },
    );

    it('counts a Linear key as imported only while it still is that import', async () => {
      const typed = (secret: string): Input => ({
        ...input(secret),
        legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
      });
      const target = await subject(LINEAR);
      const one = generation('ciphertext one');
      const imported = (expected: boolean, from = one): Promise<void> =>
        yields(target.authority.importedFrom(from), expected);
      for (const legacy of [null, 'ciphertext one']) {
        target.legacy = legacy;
        await yields(target.authority.importIfAbsent(typed('legacy')), stale);
      }
      await imported(false);
      await yields(seed(target, 'imported'), committed);
      await yields(seed(target, 'imported'), unchanged);
      await imported(true);
      await imported(false, generation('ciphertext two'));
      await imported(false, '');
      target.legacy = null;
      await yields(target.authority.set(typed('owned')), committed);
      target.legacy = 'ciphertext one';
      await yields(seed(target, 'imported'), unchanged);
      expect(await target.stored()).toBe('owned');
      await imported(false);
      await imported(false, VAULT_FAMILY_OWNED_PUT_GENERATION);
      await cleared(target);
      await imported(false);
      for (const row of [PAT, WORKFLOW, LINEAR_TOKEN_FAMILY_ROW]) {
        const other = await subject(row);
        for (const operation of ['set', 'importIfAbsent'] as const)
          await yields(other.authority[operation](typed('typed')), stale);
        expect(await other.list()).toEqual([]);
      }
    });
  });

  describe('environment secrets', () => {
    const names = defaultEnvironmentNames('Canopy');
    const documentWith = (value: string): string => {
      const config = createDefaultEnvironmentConfig(
        '2026-12-16T00:00:00.000Z',
        names,
      );
      const [first, ...rest] = config.environments;
      const variables = [{ key: 'K', value, secret: true }];
      return encodeUserEnvironmentDocument({
        ...config,
        environments: [{ ...first, variables }, ...rest],
      });
    };
    interface Environments {
      readonly target: Subject;
      readonly vault: UserEnvironmentVault;
      readonly store: (legacy: string, value: string) => Promise<void>;
      resolving: {
        readonly before?: () => void;
        readonly after?: () => void;
      } | null;
      answers: ((value: string | null) => void)[] | null;
    }
    async function environments(): Promise<Environments> {
      const target = await subject(ENVIRONMENTS);
      const { authority } = target;
      const raced: VaultFamilyAuthority = {
        ...authority,
        resolve: async (purpose) => {
          const hook = made.resolving;
          made.resolving = null;
          hook?.before?.();
          const got = await authority.resolve(purpose);
          hook?.after?.();
          return got;
        },
      };
      const vault = createUserEnvironmentVault({
        authority: raced,
        identity,
        legacyGeneration: () =>
          made.answers
            ? new Promise((answer) => made.answers?.push(answer))
            : Promise.resolve(target.legacy && generation(target.legacy)),
        names,
      });
      const made: Environments = {
        target,
        vault,
        resolving: null,
        answers: null,
        store: async (legacy, value) => {
          target.legacy = legacy;
          await yields(
            vault.family.authority.importIfAbsent(
              input(documentWith(value), legacy),
            ),
            committed,
          );
        },
      };
      return made;
    }
    const isStale = { reason: 'stale' };

    it('never serves a copy of a file that changed while it was read', async () => {
      const made = await environments();
      const { target, vault, store } = made;
      const { injector } = vault;
      await store('ciphertext B', 'from-B');
      target.legacy = 'ciphertext A';
      made.resolving = {
        before: (): undefined => void (target.legacy = 'ciphertext B'),
        after: (): undefined => void (target.legacy = 'ciphertext A'),
      };
      await refuses(injector.prime(), isStale);
      await refuses(
        Promise.resolve().then(() => injector.inject()),
        isStale,
      );
      for (const material of ['{not json', '{"version":2}', '[]'])
        await yields(
          vault.family.authority.importIfAbsent(
            input(material, 'ciphertext A'),
          ),
          denied,
        );
      expect(await target.list()).toHaveLength(1);
      await store('ciphertext A', 'from-A');
      await injector.prime();
      expect(injector.inject()).toEqual({ K: 'from-A' });
    });

    it('never goes back to an older copy when reads finish out of order', async () => {
      const made = await environments();
      const { injector } = made.vault;
      await made.store('ciphertext A', 'from-A');
      await injector.prime();
      const settle = async (): Promise<void> => {
        for (let index = 0; index < 5; index++) await turn();
      };
      const answers: ((value: string | null) => void)[] = [];
      made.answers = answers;
      const first = injector.prime();
      await settle();
      const both = Promise.allSettled([first, injector.prime()]);
      await settle();
      made.answers = null;
      made.target.legacy = 'ciphertext B';
      answers.at(-1)?.(generation('ciphertext A'));
      await settle();
      answers[0]?.(generation('ciphertext B'));
      expect(await both).toMatchObject([
        { status: 'fulfilled' },
        { status: 'rejected', reason: isStale },
      ]);
      await refuses(
        Promise.resolve().then(() => injector.inject()),
        isStale,
      );
    });

    it('deletes the copy once the file is gone', async () => {
      const made = await environments();
      const { target, vault, store } = made;
      const { injector, executionSource } = vault;
      await store('ciphertext B', 'from-B');
      await injector.prime();
      target.legacy = null;
      await yields(executionSource.values(signal), new Map());
      expect(await target.list()).toEqual([]);
      await store('ciphertext C', 'from-C');
      await injector.prime();
      target.legacy = null;
      await injector.prime();
      expect(injector.inject()).toEqual({});
      expect(await target.list()).toEqual([]);
      await store('ciphertext D', 'from-D');
      await injector.prime();
      target.legacy = 'ciphertext E';
      await yields(
        target.authority.importIfAbsent(
          input(documentWith('from-E'), 'ciphertext E'),
        ),
        committed,
      );
      made.resolving = { after: (): undefined => void (target.legacy = null) };
      await injector.prime();
      expect(injector.inject()).toEqual({});
      await injector.prime();
      expect(await target.list()).toEqual([]);
    });
  });

  describe('MCP server secrets', () => {
    const family = 'mcp-server';
    const doc = (
      value: string,
      destination = '["http","https://mcp.example.test",null,null]',
      count = 1,
    ): McpServerSecretsDocument => ({
      version: 1,
      servers: {
        abc: Object.fromEntries(
          Array.from({ length: count }, (_, index) => [
            `config/c1/envVars/KEY_${index}`,
            { value, destination },
          ]),
        ),
      },
    });
    const secrets = (
      vault: ReturnType<typeof createDaemonVault>,
    ): ReturnType<typeof createMcpServerSecretsVault> =>
      createMcpServerSecretsVault({
        row: MCP_SERVER_SECRETS_FAMILY_ROW,
        identity,
        repository: () => vault.repository(),
        probeKeyIfDue: () => vault.probeKeyIfDue(),
        writer: () => vault.writer(family),
        journal: () => vault.familyJournal(family),
      });

    it('can be written by one owner, and only where the app asked for them', async () => {
      const plain = daemon({ selectedFamilies: [WORKFLOW.family] });
      await refuses(plain.writer(family), writerRefused);
      await refuses(plain.familyJournal(family), writerRefused);
      const vault = daemon({ selectedFamilies: [family] });
      expect(await vault.writer(family)).toMatchObject({ family });
      expect(await vault.familyJournal(family)).toMatchObject({ family });
      await expect(vault.writer(family)).rejects.toBeDefined();
      await expect(vault.familyJournal(family)).rejects.toBeDefined();
      await refuses(vault.legacyDeletionJournal(family), writerRefused);
    });

    it('are replaced whole, and kept when the new ones are too large', async () => {
      const vault = daemon({ selectedFamilies: [family] });
      const store = secrets(vault);
      await yields(store.read(), null);
      for (const value of ['Bearer one', 'Bearer two']) {
        await store.write(doc(value));
        await yields(store.read(), doc(value));
      }
      for (const oversized of [
        doc('x'.repeat(MCP_SERVER_SECRETS_FAMILY_ROW.maxBytes)),
        doc('v', 'd'.repeat(1_000_000), 1024),
      ])
        await expect(store.write(oversized)).rejects.toBeInstanceOf(
          McpServerSecretsOverflowError,
        );
      await yields(store.read(), doc('Bearer two'));
      expect(await (await vault.repository()).list()).toHaveLength(1);
    });

    it('fail closed without a keychain', async () => {
      const store = secrets(
        daemon({ slots: null, selectedFamilies: [family] }),
      );
      const failure = await store.read().then(
        (): null => null,
        (error: unknown): unknown => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain('Bearer');
      await expect(store.write(doc('Bearer one'))).rejects.toThrow(
        'MCP server secrets could not be written.',
      );
    });
  });

  describe('recovery of the last committed value', () => {
    const FAMILY = 'test.recovery';
    interface Recovery extends Opened {
      hold: (() => Promise<void> | void) | null;
      readonly writer: () => ReturnType<VaultReadRepository['writer']>;
    }
    async function recovery(): Promise<Recovery> {
      const held = async (): Promise<void> => {
        const run = target.hold;
        target.hold = null;
        await run?.();
      };
      const vault = await opened({ holdPut: held, holdDelete: held });
      let owner: VaultReadRepository | undefined;
      let writer: ReturnType<Recovery['writer']> | undefined;
      const target: Recovery = Object.assign(vault, {
        hold: null,
        writer: (): ReturnType<Recovery['writer']> => {
          if (!writer || owner !== vault.reader) {
            owner = vault.reader;
            writer = owner.writer(FAMILY);
          }
          return writer;
        },
      });
      return target;
    }
    const put = (
      target: Recovery,
      key: string,
      at?: { ref: Ref; revision: number },
    ): Promise<VaultPutOutcome> =>
      target.writer().put({
        label: 'Recovery',
        material: Buffer.from(key),
        expiresAt: null,
        idempotencyKey: key,
        ...(at
          ? { ref: at.ref, expectedRevision: at.revision }
          : { entryId: null, expectedRevision: null, family: FAMILY }),
      });
    const lands = async (
      outcome: Promise<VaultPutOutcome>,
    ): Promise<VaultSecretPin> => {
      const result = await outcome;
      if (result.kind !== 'committed') throw new Error(result.kind);
      return result.pin;
    };
    const diskFull = (): never => {
      throw new Error('disk full');
    };
    const text = async (target: Recovery, ref: Ref): Promise<string> => {
      const got = await target.reader.repository.get(ref);
      return got.kind === 'available'
        ? Buffer.from(got.material).toString()
        : got.kind;
    };
    const last = (target: Recovery, ref: Ref): Promise<unknown> =>
      target.writer().readLastCommitted(ref);

    it.each([false, true])(
      'keeps the last saved value after a failed save, and takes the next one (restarted: %s)',
      async (restarted) => {
        const target = await recovery();
        const first = await lands(put(target, 'one'));
        const two = await lands(put(target, 'two', first));
        target.hold = diskFull;
        expect(await put(target, 'three', two)).toMatchObject({
          kind: 'unavailable',
          step: 'hold',
        });
        if (restarted) await target.reopen();
        expect(await text(target, first.ref)).toBe('unconfirmed');
        const kept = await target.writer().readLastCommitted(first.ref);
        expect(kept).toMatchObject({ pin: two, pendingIntent: 'three' });
        expect(
          kept.kind === 'available' && Buffer.from(kept.material).toString(),
        ).toBe('two');
        await yields(lands(put(target, 'four', two)), {
          ref: first.ref,
          revision: 2,
        });
        await yields(last(target, first.ref), { kind: 'open' });
        await target.reopen();
        expect(await text(target, first.ref)).toBe('four');
      },
    );

    it.each([false, true])(
      'fills in a first save that failed, under the same name (restarted: %s)',
      async (restarted) => {
        const target = await recovery();
        target.hold = diskFull;
        const failed = await put(target, 'one');
        if (failed.kind !== 'unavailable') throw new Error(failed.kind);
        const at = { ref: failed.ref, revision: 0 };
        const empty = async (pendingIntent: string): Promise<void> => {
          if (restarted) await target.reopen();
          await yields(last(target, at.ref), {
            kind: 'empty',
            ref: at.ref,
            pendingIntent,
          });
        };
        await empty('one');
        target.hold = diskFull;
        expect(await put(target, 'two', at)).toMatchObject({
          kind: 'unavailable',
        });
        await empty('two');
        await yields(lands(put(target, 'three', at)), { ...at, revision: 1 });
        await target.reopen();
        expect(await text(target, at.ref)).toBe('three');
        expect(await target.list()).toMatchObject([{ state: 'available' }]);
      },
    );

    it('waits for a save or delete whose outcome is unknown, and answers only its own family', async () => {
      const target = await recovery();
      const pending = { kind: 'unconfirmed' };
      const first = await lands(put(target, 'one'));
      await yields(last(target, first.ref), { kind: 'open' });
      await yields(last(target, { ...first.ref, entryId: 'absent' }), {
        kind: 'not_found',
        reason: 'absent',
      });
      await yields(
        target.reader.writer('test.other').readLastCommitted(first.ref),
        { kind: 'refused', reason: 'managed_family' },
      );
      const parked = async <T>(ref: Ref, run: () => Promise<T>): Promise<T> => {
        const release = Promise.withResolvers<void>();
        target.hold = (): Promise<void> => release.promise;
        const running = run();
        await turn();
        await yields(last(target, ref), pending);
        release.resolve();
        return running;
      };
      const two = await parked(first.ref, () =>
        lands(put(target, 'two', first)),
      );
      target.hold = (): void => target.fail('sync');
      expect(await put(target, 'three', two)).toMatchObject({
        kind: 'outcome_unknown',
      });
      await yields(last(target, first.ref), pending);
      await target.reopen();
      const { ref } = await lands(put(target, 'other'));
      expect(
        await parked(ref, () =>
          target
            .writer()
            .delete({ ref, expectedRevision: 0, idempotencyKey: 'delete' }),
        ),
      ).toMatchObject(committed);
    });

    it('never trusts a row rolled back behind its own saves', async () => {
      const target = await recovery();
      const first = await lands(put(target, 'one'));
      const kept = `ATTACH '${join(target.dir.root, 'kept.db')}' AS kept;`;
      await target.reopen((db) =>
        db.exec(`${kept} CREATE TABLE kept.old AS SELECT * FROM vault_entries`),
      );
      target.hold = diskFull;
      await put(target, 'two', first);
      await lands(put(target, 'three', first));
      await target.reopen((db) =>
        db.exec(
          `${kept} DELETE FROM vault_entries; INSERT INTO vault_entries SELECT * FROM kept.old`,
        ),
      );
      expect(await text(target, first.ref)).toBe('unconfirmed');
      await yields(last(target, first.ref), { kind: 'unconfirmed' });
    });
  });

  describe('deleting an old credential file', () => {
    type Deleting = Partial<LegacyCredentialDeletionOptions>;
    interface Files {
      readonly dir: StoreFolder;
      readonly first: string;
      readonly second: string;
      readonly fill: (one: string, two: string) => void;
      readonly gone: () => boolean;
      readonly phase: () => string | undefined;
      readonly deletion: (options?: Deleting) => LegacyCredentialDeletion;
      readonly journal: Awaited<
        ReturnType<
          ReturnType<typeof createDaemonVault>['legacyDeletionJournal']
        >
      >;
    }
    const io = (): Promise<never> =>
      Promise.reject(Object.assign(new Error('io'), { code: 'EIO' }));
    const supersede = { kind: 'supersede' } as const;
    const importing = (value: string) =>
      ({ kind: 'import', generation: generation(value) }) as const;
    const unknown = { kind: 'outcome_unknown' };
    const changed = { kind: 'changed' };
    const completed = { kind: 'completed' };

    async function files(): Promise<Files> {
      const dir = newFolder();
      const first = join(dir.root, 'linear-token.enc');
      const second = join(dir.root, 'data', 'secure', 'linear-token.enc');
      mkdirSync(dirname(second), { recursive: true });
      const vault = daemon({ rows: [{ ...LINEAR, state: 'active' }] }, dir);
      const journal = await vault.legacyDeletionJournal(LINEAR.family);
      await refuses(vault.legacyDeletionJournal(LINEAR.family), writerRefused);
      return {
        dir,
        first,
        second,
        journal,
        fill: (one, two) => {
          writeFileSync(first, one);
          writeFileSync(second, two);
        },
        gone: () => !existsSync(first) && !existsSync(second),
        phase: () => {
          const stored = journal.readStored();
          return stored === null
            ? undefined
            : decodeLegacyDeletionRecord(stored).phase;
        },
        deletion: (options) =>
          createLegacyCredentialDeletion({
            journal: () => Promise.resolve(journal),
            paths: [first, second],
            syncDirectory: (path) => dir.secureFiles.syncDirectory(path),
            ...options,
          }),
      };
    }

    it('is possible only for a credential the vault now owns', async () => {
      const vault = daemon({
        rows: [
          { ...LINEAR, state: 'reserved' },
          LINEAR_TOKEN_FAMILY_ROW,
          { ...MCP_SERVER_SECRETS_FAMILY_ROW, state: 'active' },
        ],
      });
      for (const family of [
        'linear-token.owned',
        'linear-token',
        'mcp-server',
      ] as const)
        await refuses(vault.legacyDeletionJournal(family), writerRefused);
      const copilot = COPILOT_ACCOUNT_FAMILY_ROW;
      for (const unselected of [
        daemon(),
        daemon({
          selectedFamilies: ['copilot-account'],
          rows: [{ ...copilot, state: 'reserved' }],
        }),
      ])
        await refuses(
          unselected.legacyDeletionJournal('copilot-account'),
          writerRefused,
        );
    });

    it('leaves the Copilot migration record alone', async () => {
      const dir = newFolder();
      const vault = daemon({ selectedFamilies: ['copilot-account'] }, dir);
      const journal = await vault.legacyDeletionJournal('copilot-account');
      await refuses(
        vault.legacyDeletionJournal('copilot-account'),
        writerRefused,
      );
      const { migration } = await vault.copilotPilotState({
        kind: 'initialize-unused',
        hostFence: 'absent',
      });
      const before = JSON.stringify(migration.read());
      const file = join(dir.root, 'copilot-account.enc');
      const deletion = createLegacyCredentialDeletion({
        journal: () => Promise.resolve(journal),
        paths: [file],
        syncDirectory: (path) => dir.secureFiles.syncDirectory(path),
      });
      writeFileSync(file, 'legacy');
      await yields(deletion.remove(importing('other')), changed);
      expect(readFileSync(file, 'utf8')).toBe('legacy');
      for (const trigger of [importing('legacy'), supersede]) {
        writeFileSync(file, 'legacy');
        expect(await deletion.remove(trigger)).toMatchObject(completed);
        expect(existsSync(file)).toBe(false);
      }
      expect(JSON.stringify(migration.read())).toBe(before);
    });

    it('deletes every copy only while each is the one that was imported', async () => {
      const target = await files();
      const { dir, first, second, journal, fill } = target;
      const deletion = target.deletion({
        paths: [first, second, join(second, '..', 'linear-token.enc')],
      });
      await yields(deletion.remove(supersede), { kind: 'absent' });
      fill('one', 'two');
      await yields(deletion.remove(importing('two')), changed);
      expect(journal.readStored()).toBeNull();
      dir.secureFiles.synced.length = 0;
      const done = await deletion.remove(importing('one'));
      expect(done).toMatchObject({
        ...completed,
        generation: generation('one'),
      });
      expect(target.gone()).toBe(true);
      expect(dir.secureFiles.synced.sort()).toEqual(
        [dirname(first), dirname(second)].sort(),
      );
      expect(decodeLegacyDeletionRecord(journal.readStored() ?? '')).toEqual({
        version: 1,
        id: done.kind === 'completed' && done.operationId,
        trigger: 'import',
        phase: 'completed',
        completionId: done.kind === 'completed' && done.completionId,
        pathsDigest: generation(JSON.stringify([first, second])),
        generations: [generation('one'), generation('two')],
      });
      fill('three', 'four');
      let reads = 0;
      const raced = target.deletion({
        readFile: (path) => {
          if (path === second && ++reads === 2) writeFileSync(second, 'five');
          return Promise.resolve(readFileSync(path));
        },
      });
      await yields(raced.remove(supersede), changed);
      expect(readFileSync(first, 'utf8')).toBe('three');
      expect(readFileSync(second, 'utf8')).toBe('five');
      expect(target.phase()).toBe('abandoned');
    });

    it('finishes after a crash, but keeps a file written since', async () => {
      const target = await files();
      const { first, second, fill } = target;
      const crash = (): Promise<void> =>
        yields(target.deletion({ unlink: io }).remove(supersede), unknown);
      fill('one', 'two');
      await crash();
      expect(target.phase()).toBe('submitted');
      await yields(target.deletion({ readFile: io }).reconcile(), unknown);
      expect(target.phase()).toBe('submitted');
      const startup = target.deletion();
      const reconciled = startup.reconcile();
      expect(startup.reconcile()).toBe(reconciled);
      expect(await reconciled).toMatchObject(completed);
      expect(target.gone()).toBe(true);
      await yields(target.deletion().reconcile(), null);
      fill('three', 'four');
      await crash();
      writeFileSync(first, 'saved');
      await yields(target.deletion().reconcile(), changed);
      expect(readFileSync(first, 'utf8')).toBe('saved');
      expect(existsSync(second)).toBe(false);
      expect(target.phase()).toBe('abandoned');
      fill('five', 'six');
      await yields(
        target
          .deletion({
            unlink: (path) => (path === second ? io() : unlink(path)),
          })
          .remove(supersede),
        unknown,
      );
      expect(await target.deletion().reconcile()).toMatchObject(completed);
      expect(target.gone()).toBe(true);
    });

    it('deletes nothing when the files it was told to delete have moved', async () => {
      const target = await files();
      const { dir, first, second, fill } = target;
      const moved = join(dir.root, 'moved.enc');
      fill('three', 'four');
      writeFileSync(moved, 'four');
      await target.deletion({ unlink: io }).remove(supersede);
      await yields(
        target.deletion({ paths: [first, moved] }).reconcile(),
        changed,
      );
      expect(target.phase()).toBe('abandoned');
      expect([first, second, moved].every((path) => existsSync(path))).toBe(
        true,
      );
    });

    it('does not claim a deletion it could not record', async () => {
      const target = await files();
      target.fill('one', 'two');
      await target.deletion({ unlink: io }).remove(supersede);
      let broken = false;
      const flaky = target.deletion({
        journal: () =>
          Promise.resolve({
            slot: target.journal.slot,
            readStored: () => {
              if (broken) throw new Error('io');
              return target.journal.readStored();
            },
            write: () => {
              broken = true;
              throw new Error('io');
            },
          }),
      });
      await yields(flaky.remove(supersede), unknown);
      expect(target.gone()).toBe(true);
      expect(target.phase()).toBe('submitted');
    });
  });
});
