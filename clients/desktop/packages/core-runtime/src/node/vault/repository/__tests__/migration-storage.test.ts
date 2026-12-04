import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import {
  type MigrationAttempt,
  decodeMigrationJournal,
  encodeMigrationJournal,
} from '../migration-codec';
import { withVaultSubkey, disposeVaultSubkeys } from '../vault-keys';
import {
  VAULT_STORE_SCHEMA,
  VAULT_STORE_SCHEMA_VERSION,
} from '../store-schema';
import { VAULT_STORE_FILE } from '../store';
import { sealVaultSecret } from '../sealed-secret';
import {
  pruneExpiredTombstones,
  VAULT_TOMBSTONE_RETENTION_MS,
} from '../reconciliation';
import type { VaultStore, VaultStoreFaults } from '../store';
import type { VaultIntentDraft } from '../store-records';
import type { MigrationImportOutcome } from '../migration-storage';
import type { VaultPutRequest } from '../../../../vault/contracts';
import {
  storeFolder,
  writeTestHeader,
  type StoreFolder,
} from './store-fixtures';
import {
  COPY_SLOT,
  copyIdentity,
  copyImportRequest,
  copySlotFixture,
  type CopySlotFixture,
  importRequest,
  migrationFixture,
  type MigrationFixture,
  migrationIdentity,
} from './migration-fixtures';

let dir: StoreFolder;
let store: VaultStore;
beforeEach(async () => {
  dir = storeFolder();
  store = await dir.opened();
  writeTestHeader(store);
});
afterEach(() => {
  store.close();
  dir.remove();
});
async function reopened(faults?: VaultStoreFaults): Promise<MigrationFixture> {
  store.close();
  store = await dir.opened(faults);
  return migrationFixture(store);
}
async function imported(): Promise<
  MigrationFixture & {
    readonly attempt: MigrationAttempt;
    readonly resolved: Extract<
      ReturnType<MigrationFixture['migration']['resolve']>,
      { kind: 'committed' }
    >;
  }
> {
  const fixture = migrationFixture(store);
  const attempt = fixture.migration.prepare(migrationIdentity, 1);
  const put = await fixture.writer.put(
    importRequest(fixture.migration.importKey(attempt.id)),
  );
  expect(put.kind).toBe('committed');
  const resolved = fixture.migration.reconcile(attempt.id, 1);
  if (resolved.kind !== 'committed') throw new Error('Import not resolved.');
  return { ...fixture, attempt, resolved };
}
function editDatabase(edit: (db: DatabaseSync) => void): void {
  store.close();
  const db = new DatabaseSync(join(dir.folder, VAULT_STORE_FILE));
  try {
    edit(db);
  } finally {
    db.close();
  }
}

describe('Copilot P1 durable migration persistence contract (inert)', () => {
  it('fresh and reopened recovery advances only committed lineage/use/delete receipts, preserving GitHub', async () => {
    const github = await migrationFixture(store).github.put({
      ...importRequest('copilot-migration:unrelated-github-key'),
      family: 'github-pat',
    });
    expect(github.kind).toBe('committed');
    const before = store
      .listEntries()
      .filter((entry) => entry.family === 'github-pat');
    const { attempt, resolved } = await imported();
    expect(store.readMigrationJournal()).not.toContain('credential-sentinel');
    let { migration } = await reopened();
    expect(migration.read().attempts[0]?.state).toBe('imported_unverified');
    migration.select(attempt.id, 1);
    migration.recordUse(attempt.id, 1, {
      id: 'use',
      pin: resolved.pin,
      successorKeys: [],
    });
    migration = (await reopened()).migration;
    expect(migration.read().attempts[0]?.state).toBe('verified');
    migration.authorizeDeletion(attempt.id, 1, 'delete');
    migration.deletionReceipt(
      attempt.id,
      1,
      'delete',
      migrationIdentity.generation,
      null,
    );
    migration = (await reopened()).migration;
    expect(migration.read().attempts[0]?.deletion?.phase).toBe('submitted');
    migration.deletionReceipt(
      attempt.id,
      1,
      'delete',
      migrationIdentity.generation,
      'durable-source-completion',
    );
    migration = (await reopened()).migration;
    expect(migration.read().attempts[0]?.state).toBe('legacy_deleted');
    expect(migration.resolve(attempt.id)).toEqual(resolved);
    expect(
      store.listEntries().filter((entry) => entry.family === 'github-pat'),
    ).toEqual(before);
    migration.supersede(2, 'sign-out');
    expect(() => migration.prepare(migrationIdentity, 2)).toThrow();
    expect(() => migration.select(attempt.id, 1)).toThrow();
  });

  it.each([
    'prepare',
    'intent',
    'entry',
    'progress',
    'selection',
    'use',
    'authorization',
    'submission',
    'completion',
  ])(
    'recovers an actual process death after %s COMMIT without a close/checkpoint or caller result',
    async (boundary) => {
      store.close();
      const child = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--import',
          'tsx',
          join(__dirname, 'migration-crash.fixture.ts'),
          dir.folder,
          boundary,
        ],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect(child.stderr).toBe('');
      expect(child.signal).toBe('SIGKILL');
      store = await dir.opened();
      const { migration } = migrationFixture(store);
      const attempt = migration.read().attempts[0];
      if (!attempt) throw new Error('Attempt was lost.');
      const result = migration.resolve(attempt.id);
      expect(result.kind).toBe(
        boundary === 'prepare'
          ? 'not_accepted'
          : boundary === 'intent'
            ? 'not_committed'
            : 'committed',
      );
      expect(migration.read().head.authority).toBe(
        ['prepare', 'intent', 'entry', 'progress'].includes(boundary)
          ? 'fenced'
          : 'vault',
      );
      expect(attempt.state).toBe(
        ['prepare', 'intent', 'entry'].includes(boundary)
          ? 'not_started'
          : ['progress', 'selection'].includes(boundary)
            ? 'imported_unverified'
            : boundary === 'completion'
              ? 'legacy_deleted'
              : 'verified',
      );
      migration.reconcile(attempt.id, 1);
      if (!['prepare', 'intent'].includes(boundary))
        expect(migration.read().attempts[0]?.destination?.entryId).toBe(
          store.listEntries()[0]?.entryId,
        );
    },
    70_000,
  );

  it.each(['beforeWrite', 'beforeSync', 'sync-before', 'sync-after'])(
    'never falsely advances at every write under %s faults',
    async (fault) => {
      for (let boundary = 1; boundary <= 9; boundary += 1) {
        // Each case uses its own generation/store, including intent and receipt uncertainty.
        store.close();
        dir.remove();
        dir = storeFolder();
        store = await dir.opened();
        writeTestHeader(store);
        let writes = 0;
        const fail = (): never => {
          throw new Error('injected crash');
        };
        const faults: VaultStoreFaults =
          fault === 'beforeWrite'
            ? {
                beforeWrite() {
                  if (++writes === boundary) fail();
                },
              }
            : fault === 'beforeSync'
              ? {
                  beforeSync() {
                    if (++writes === boundary) fail();
                  },
                }
              : {
                  sync(commit) {
                    const target = ++writes === boundary;
                    if (target && fault === 'sync-before') fail();
                    commit();
                    if (target) fail();
                  },
                };
        const fixture = await reopened(faults);
        let id: string | undefined;
        try {
          id = fixture.migration.prepare(migrationIdentity, 1).id;
          await fixture.writer.put(
            importRequest(fixture.migration.importKey(id)),
          );
          const result = fixture.migration.reconcile(id, 1);
          if (result.kind !== 'committed') throw new Error('No commit.');
          fixture.migration.select(id, 1);
          fixture.migration.recordUse(id, 1, {
            id: 'use',
            pin: result.pin,
            successorKeys: [],
          });
          fixture.migration.authorizeDeletion(id, 1, 'delete');
          fixture.migration.deletionReceipt(
            id,
            1,
            'delete',
            migrationIdentity.generation,
            null,
          );
          fixture.migration.deletionReceipt(
            id,
            1,
            'delete',
            migrationIdentity.generation,
            'completion',
          );
        } catch {
          /* The reopened records, not the lost result, decide recovery. */
        }
        const recovered = await reopened();
        const record = recovered.migration.read().attempts[0];
        if (!record) {
          expect(boundary).toBe(1);
          expect(store.listIntents()).toHaveLength(0);
          continue;
        }
        const result = recovered.migration.resolve(record.id);
        const landed = fault === 'sync-after' ? boundary : boundary - 1;
        expect(record.state).toBe(
          landed < 4
            ? 'not_started'
            : landed < 6
              ? 'imported_unverified'
              : landed < 9
                ? 'verified'
                : 'legacy_deleted',
        );
        expect(result.kind).toBe(
          landed < 2
            ? 'not_accepted'
            : landed < 3
              ? 'not_committed'
              : 'committed',
        );
      }
    },
  );

  it('retries only the accepted intent and recovers the minted ref without another create', async () => {
    let hold = true;
    const fixture = migrationFixture(store, {
      holdPut: () =>
        hold
          ? Promise.reject(new Error('crash after intent'))
          : Promise.resolve(),
    });
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    await fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    const pending = fixture.migration.resolve(attempt.id);
    expect(pending.kind).toBe('not_committed');
    const recovered = await reopened();
    hold = false;
    const put = await recovered.writer.put(
      importRequest(recovered.migration.importKey(attempt.id)),
    );
    expect(put.kind).toBe('committed');
    const resolved = recovered.migration.reconcile(attempt.id, 1);
    if (resolved.kind !== 'committed' || pending.kind !== 'not_committed')
      throw new Error('Wrong outcome.');
    expect(resolved.pin.ref.entryId).toBe(pending.entryId);
    expect(store.listIntents()).toHaveLength(1);
  });

  it('keeps a reopened pending-intent retry unresolved until that retry settles', async () => {
    const fixture = migrationFixture(store, {
      holdPut: () => Promise.reject(new Error('interrupted')),
    });
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    await fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    await reopened();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retry = migrationFixture(store, { holdPut: () => held });
    expect(retry.migration.resolve(attempt.id).kind).toBe('not_committed');
    const pending = retry.writer.put(
      importRequest(retry.migration.importKey(attempt.id)),
    );
    expect(retry.migration.resolve(attempt.id)).toEqual({ kind: 'unresolved' });
    release();
    await pending;
    expect(retry.migration.reconcile(attempt.id, 1).kind).toBe('committed');
    expect(store.listIntents()).toHaveLength(1);
  });

  it.each(
    ['original', 'fresh', 'reopened', 'pruned-reopened'].flatMap((reader) =>
      ['create', 'replace'].flatMap((operation) => [
        { reader, operation, interruptedDelete: false },
        { reader, operation, interruptedDelete: true },
      ]),
    ),
  )(
    'admits a new generation after committed retirement ($reader, $operation, interruptedDelete=$interruptedDelete)',
    async ({ reader, operation, interruptedDelete }) => {
      let interruptPut = operation === 'create';
      let interruptDelete = interruptedDelete;
      const fixture = migrationFixture(store, {
        holdPut: () =>
          interruptPut
            ? Promise.reject(new Error('interrupted import'))
            : Promise.resolve(),
        holdDelete: () =>
          interruptDelete
            ? Promise.reject(new Error('interrupted delete'))
            : Promise.resolve(),
      });
      const attempt = fixture.migration.prepare(migrationIdentity, 1);
      const create = importRequest(fixture.migration.importKey(attempt.id));
      const imported = await fixture.writer.put(create);
      const ref =
        imported.kind === 'committed'
          ? imported.pin.ref
          : imported.kind === 'unavailable'
            ? imported.ref
            : null;
      if (ref === null) throw new Error('No accepted import.');
      const request =
        operation === 'create'
          ? create
          : {
              ref,
              expectedRevision: 0,
              idempotencyKey: 'interrupted-replacement',
              label: 'Copilot replacement',
              expiresAt: null,
              material: new TextEncoder().encode('replacement-sentinel'),
            };
      if (operation === 'replace') {
        expect(fixture.migration.reconcile(attempt.id, 1).kind).toBe(
          'committed',
        );
        interruptPut = true;
        expect((await fixture.writer.put(request)).kind).toBe('unavailable');
      } else expect(imported.kind).toBe('unavailable');
      const pendingIntent = store.findIntent(
        'copilot-account',
        request.idempotencyKey,
      );
      if (pendingIntent?.state !== 'pending')
        throw new Error('No stopped put.');
      const fields = {
        entryId: ref.entryId,
        family: 'copilot-account',
        revision: operation === 'create' ? 0 : 1,
        label: request.label,
        expiresAt: request.expiresAt,
      };
      const draft = {
        ...fields,
        sealed: sealVaultSecret(
          fixture.keys,
          { vaultId: ref.vaultId, ...fields },
          request.material,
        ),
      };
      const deletion = {
        ref,
        expectedRevision: 0,
        idempotencyKey: 'retire-import',
      };
      if (interruptedDelete) {
        expect((await fixture.writer.delete(deletion)).kind).toBe(
          'unavailable',
        );
        interruptDelete = false;
      }
      expect(
        (
          await fixture.writer.delete({
            ...deletion,
            idempotencyKey: 'committed-delete',
          })
        ).kind,
      ).toBe('committed');
      fixture.migration.supersede(2, 'user-clear');
      const retiredIntents = store.listIntents();
      expect(
        retiredIntents.filter((item) => item.state === 'pending'),
      ).toHaveLength(interruptedDelete ? 2 : 1);
      if (reader === 'pruned-reopened') {
        const tombstone = store.readTombstone(ref.entryId);
        if (!tombstone) throw new Error('No committed tombstone.');
        const expiry =
          Date.parse(tombstone.committedAt) + VAULT_TOMBSTONE_RETENTION_MS;
        expect(pruneExpiredTombstones(store, new Date(expiry - 1))).toEqual([]);
        expect(store.readTombstone(ref.entryId)).toEqual(tombstone);
        expect(store.commitEntry(pendingIntent.sequence, draft).kind).toBe(
          'not_written',
        );
        expect(pruneExpiredTombstones(store, new Date(expiry))).toEqual([
          ref.entryId,
        ]);
        expect(store.listTombstones()).toHaveLength(0);
        expect(store.listIntents()).toEqual(retiredIntents);
      }
      interruptPut = false;
      const recovered = reader.includes('reopened')
        ? await reopened()
        : reader === 'fresh'
          ? migrationFixture(store)
          : fixture;
      expect(store.listEntries()).toHaveLength(0);
      // Exercise the store guard too: keyed replay must not be the only fence.
      expect(store.commitEntry(pendingIntent.sequence, draft).kind).toBe(
        'not_written',
      );
      expect(await recovered.writer.put(request)).toEqual({
        kind: 'superseded',
        ref,
      });
      expect(
        (
          await recovered.writer.delete({
            ...deletion,
            idempotencyKey: 'committed-delete',
          })
        ).kind,
      ).toBe('committed');
      if (interruptedDelete) {
        expect((await recovered.writer.delete(deletion)).kind).toBe(
          'superseded',
        );
        const pendingDelete = store.findIntent(
          'copilot-account',
          deletion.idempotencyKey,
        );
        if (pendingDelete?.state !== 'pending')
          throw new Error('No stopped delete.');
        expect(store.commitTombstone(pendingDelete.sequence, 1).kind).toBe(
          'not_written',
        );
      }
      expect(store.listEntries()).toHaveLength(0);
      const next = recovered.migration.prepare(
        { ...migrationIdentity, generation: 'generation-2' },
        2,
      );
      const put = await recovered.writer.put(
        importRequest(recovered.migration.importKey(next.id)),
      );
      expect(put.kind).toBe('committed');
      expect(recovered.migration.reconcile(next.id, 2).kind).toBe('committed');
      expect(recovered.migration.resolve(attempt.id)).toEqual({
        kind: 'retired',
      });
      expect(await recovered.writer.put(request)).toEqual({
        kind: 'superseded',
        ref: deletion.ref,
      });
      expect(store.listIntents().slice(0, retiredIntents.length)).toEqual(
        retiredIntents,
      );
      expect((await reopened()).migration.reconcile(next.id, 2).kind).toBe(
        'committed',
      );
    },
  );

  it.each(['create', 'replace'] as const)(
    'cannot revive a retired %s through a stopped stale writer after retention',
    async (operation) => {
      let interrupted = operation === 'create';
      const cached = migrationFixture(store, {
        holdPut: () =>
          interrupted
            ? Promise.reject(new Error('interrupted put'))
            : Promise.resolve(),
      });
      const attempt = cached.migration.prepare(migrationIdentity, 1);
      const create = importRequest(cached.migration.importKey(attempt.id));
      const imported = await cached.writer.put(create);
      const ref =
        imported.kind === 'committed'
          ? imported.pin.ref
          : imported.kind === 'unavailable'
            ? imported.ref
            : null;
      if (ref === null) throw new Error('No accepted import.');
      const request =
        operation === 'create'
          ? create
          : {
              ref,
              expectedRevision: 0,
              idempotencyKey: 'stopped-replacement',
              label: 'Copilot',
              expiresAt: null,
              material: new TextEncoder().encode('replacement-sentinel'),
            };
      if (operation === 'replace') {
        interrupted = true;
        expect((await cached.writer.put(request)).kind).toBe('unavailable');
      } else expect(imported.kind).toBe('unavailable');
      const fresh = migrationFixture(store);
      expect(
        (
          await fresh.writer.delete({
            ref,
            expectedRevision: 0,
            idempotencyKey: 'retire-stale-writer',
          })
        ).kind,
      ).toBe('committed');
      const tombstone = store.readTombstone(ref.entryId);
      if (!tombstone) throw new Error('No tombstone.');
      const retiredIntents = store.listIntents();
      const expiry =
        Date.parse(tombstone.committedAt) + VAULT_TOMBSTONE_RETENTION_MS;
      expect(pruneExpiredTombstones(store, new Date(expiry))).toEqual([
        ref.entryId,
      ]);
      cached.migration.supersede(2, 'user-clear');
      interrupted = false;
      // This writer never observed the delete; retry reaches commitEntry.
      expect(await cached.writer.put(request)).toEqual({
        kind: 'unavailable',
        ref,
      });
      expect(store.listEntries()).toHaveLength(0);
      const next = fresh.migration.prepare(
        { ...migrationIdentity, generation: 'generation-2' },
        2,
      );
      expect(
        (
          await fresh.writer.put(
            importRequest(fresh.migration.importKey(next.id)),
          )
        ).kind,
      ).toBe('committed');
      expect(await cached.writer.put(request)).toEqual({
        kind: 'unavailable',
        ref,
      });
      expect(store.readEntry(ref.entryId)).toBeNull();
      expect(store.listIntents().slice(0, retiredIntents.length)).toEqual(
        retiredIntents,
      );
      const recovered = await reopened();
      expect(await recovered.writer.put(request)).toEqual({
        kind: 'superseded',
        ref,
      });
      expect(recovered.migration.reconcile(next.id, 2).kind).toBe('committed');
    },
  );

  it('keeps a retired import fenced until its running writer stops', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = migrationFixture(store, { holdPut: () => held });
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    const pending = fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    const intent = store.listIntents()[0];
    if (!intent) throw new Error('No intent.');
    try {
      expect(
        (
          await fixture.writer.delete({
            ref: { vaultId: fixture.keys.vaultId, entryId: intent.entryId },
            expectedRevision: 0,
            idempotencyKey: 'retire-running-import',
          })
        ).kind,
      ).toBe('committed');
      fixture.migration.supersede(2, 'user-clear');
      expect(store.listEntries()).toHaveLength(0);
      for (const migration of [
        fixture.migration,
        migrationFixture(store).migration,
      ]) {
        expect(() =>
          migration.prepare(
            { ...migrationIdentity, generation: 'generation-2' },
            2,
          ),
        ).toThrow('Migration destination is not empty.');
      }
    } finally {
      release();
      expect((await pending).kind).toBe('superseded');
    }
    const recovered = migrationFixture(store);
    const next = recovered.migration.prepare(
      { ...migrationIdentity, generation: 'generation-2' },
      2,
    );
    expect(
      (
        await recovered.writer.put(
          importRequest(recovered.migration.importKey(next.id)),
        )
      ).kind,
    ).toBe('committed');
  });

  it.each(
    (['put', 'delete'] as const).flatMap((kind) => [
      { kind, retiredEntry: false },
      { kind, retiredEntry: true },
    ]),
  )(
    'keeps a stopped pending $kind fenced at both admission seams (retiredEntry=$retiredEntry)',
    async ({ kind, retiredEntry }) => {
      if (retiredEntry) {
        const previous = migrationFixture(store, {
          holdPut: () => Promise.reject(new Error('interrupted import')),
        });
        const attempt = previous.migration.prepare(migrationIdentity, 1);
        const pending = await previous.writer.put(
          importRequest(previous.migration.importKey(attempt.id)),
        );
        if (pending.kind !== 'unavailable')
          throw new Error('No stopped import.');
        expect(
          (
            await previous.writer.delete({
              ref: pending.ref,
              expectedRevision: 0,
              idempotencyKey: 'retire-other-entry',
            })
          ).kind,
        ).toBe('committed');
        previous.migration.supersede(2, 'user-clear');
      }
      const fixture = migrationFixture(store);
      const epoch = retiredEntry ? 2 : 1;
      const attempt = fixture.migration.prepare(
        { ...migrationIdentity, generation: 'admission-generation' },
        epoch,
      );
      // Retirement of one entry must never clear another entry's live fence.
      const before = store.listIntents();
      // A durable intent accepted between prepare and import, with no committed row.
      const pending = store.recordIntent({
        kind,
        family: 'copilot-account',
        entryId: 'unresolved-entry',
        idempotencyKey: 'unresolved-key',
        expectedRevision: kind === 'put' ? null : 0,
        receipt: new Uint8Array(32),
      });
      expect(pending.kind).toBe('written');
      const journal = store.readMigrationJournal();
      const put = await fixture.writer.put(
        importRequest(fixture.migration.importKey(attempt.id)),
      );
      expect(put.kind).toBe('refused');
      expect(store.readMigrationJournal()).toBe(journal);
      expect(store.listIntents()).toHaveLength(before.length + 1);
      fixture.migration.supersede(epoch + 1, 'user-clear');
      for (const migration of [
        fixture.migration,
        migrationFixture(store).migration,
      ]) {
        expect(() =>
          migration.prepare(
            { ...migrationIdentity, generation: 'blocked-generation' },
            epoch + 1,
          ),
        ).toThrow('Migration destination is not empty.');
      }
      const recovered = await reopened();
      expect(() =>
        recovered.migration.prepare(
          { ...migrationIdentity, generation: 'blocked-generation' },
          epoch + 1,
        ),
      ).toThrow('Migration destination is not empty.');
    },
  );

  it('atomically refuses import while a retired put is still running', async () => {
    const fixture = migrationFixture(store);
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const other = migrationFixture(store, { holdPut: () => held });
    const pending = other.writer.put(importRequest('concurrent-create'));
    const intent = store.listIntents()[0];
    if (!intent) throw new Error('No concurrent intent.');
    try {
      expect(
        (
          await other.writer.delete({
            ref: { vaultId: fixture.keys.vaultId, entryId: intent.entryId },
            expectedRevision: 0,
            idempotencyKey: 'retire-concurrent-create',
          })
        ).kind,
      ).toBe('committed');
      const journal = store.readMigrationJournal();
      expect(
        (
          await fixture.writer.put(
            importRequest(fixture.migration.importKey(attempt.id)),
          )
        ).kind,
      ).toBe('refused');
      expect(store.readMigrationJournal()).toBe(journal);
      expect(store.listIntents()).toHaveLength(2);
    } finally {
      release();
      expect((await pending).kind).toBe('superseded');
    }
    expect(
      (
        await fixture.writer.put(
          importRequest(fixture.migration.importKey(attempt.id)),
        )
      ).kind,
    ).toBe('committed');
  });

  it('keeps concurrent retries fenced until every runner of the same intent stops', async () => {
    let interrupt: () => void = () => undefined;
    let release: () => void = () => undefined;
    const interrupted = new Promise<void>((_resolve, reject) => {
      interrupt = (): void => reject(new Error('interrupted runner'));
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = migrationFixture(store, { holdPut: () => interrupted });
    const attempt = first.migration.prepare(migrationIdentity, 1);
    const key = first.migration.importKey(attempt.id);
    const pending1 = first.writer.put(importRequest(key));
    const second = migrationFixture(store, { holdPut: () => held });
    const pending2 = second.writer.put(importRequest(key));
    try {
      interrupt();
      await pending1;
      expect(first.migration.resolve(attempt.id)).toEqual({
        kind: 'unresolved',
      });
      expect(first.migration.reconcile(attempt.id, 1)).toEqual({
        kind: 'unresolved',
      });
    } finally {
      release();
      await pending2;
    }
    expect(first.migration.reconcile(attempt.id, 1).kind).toBe('committed');
    expect(store.listIntents()).toHaveLength(1);
    expect((await reopened()).migration.resolve(attempt.id).kind).toBe(
      'committed',
    );
  });

  it.each([0, 1])(
    'recovers a committed replacement past an unavailable intent at revision %s, fresh and reopened',
    async (baseRevision) => {
      const { migration, writer, attempt, resolved } = await imported();
      const successorKeys: string[] = [];
      const request = {
        ref: resolved.pin.ref,
        expectedRevision: baseRevision,
        idempotencyKey: 'unavailable-A',
        material: new Uint8Array([8]),
        label: 'Copilot',
        expiresAt: null,
      };
      if (baseRevision === 1) {
        expect(
          (
            await writer.put({
              ...request,
              expectedRevision: 0,
              idempotencyKey: 'first-rotation',
            })
          ).kind,
        ).toBe('committed');
        successorKeys.push('first-rotation');
      }
      let interrupt = true;
      const replacements = migrationFixture(store, {
        holdPut: () => {
          if (!interrupt) return Promise.resolve();
          interrupt = false;
          return Promise.reject(new Error('interrupted replacement'));
        },
      });
      expect((await replacements.writer.put(request)).kind).toBe('unavailable');
      expect(migration.resolve(attempt.id)).toEqual({ kind: 'unresolved' });
      const replacement = await replacements.writer.put({
        ...request,
        idempotencyKey: 'committed-B',
      });
      if (replacement.kind !== 'committed')
        throw new Error('Replacement not committed.');
      successorKeys.push('committed-B');
      const expected = {
        kind: 'committed',
        pin: replacement.pin,
        successorKeys,
      };
      expect(migration.resolve(attempt.id)).toEqual(expected);
      expect(migrationFixture(store).migration.resolve(attempt.id)).toEqual(
        expected,
      );
      expect(await replacements.writer.put(request)).toEqual({
        kind: 'revision_conflict',
        currentRevision: baseRevision + 1,
      });
      const recovered = await reopened();
      expect(recovered.migration.resolve(attempt.id)).toEqual(expected);
      expect(await recovered.writer.put(request)).toEqual({
        kind: 'revision_conflict',
        currentRevision: baseRevision + 1,
      });
      expect(recovered.migration.reconcile(attempt.id, 1)).toEqual(expected);
      recovered.migration.select(attempt.id, 1);
      recovered.migration.recordUse(attempt.id, 1, {
        id: 'replacement-use',
        pin: replacement.pin,
        successorKeys,
      });
      recovered.migration.authorizeDeletion(attempt.id, 1, 'delete');
      expect(
        (await reopened()).migration.read().attempts[0]?.deletion?.phase,
      ).toBe('authorized');
    },
  );

  it('does not let a superseded intent hide a newer pending replacement', async () => {
    const { migration, attempt, resolved } = await imported();
    migration.select(attempt.id, 1);
    let interrupt = true;
    const replacements = migrationFixture(store, {
      holdPut: () =>
        interrupt
          ? Promise.reject(new Error('interrupted replacement'))
          : Promise.resolve(),
    });
    const request = {
      ref: resolved.pin.ref,
      expectedRevision: 0,
      idempotencyKey: 'unavailable-A',
      material: new Uint8Array([8]),
      label: 'Copilot',
      expiresAt: null,
    };
    expect((await replacements.writer.put(request)).kind).toBe('unavailable');
    interrupt = false;
    const committed = await replacements.writer.put({
      ...request,
      idempotencyKey: 'committed-B',
    });
    if (committed.kind !== 'committed') throw new Error('No replacement.');
    interrupt = true;
    const pending = {
      ...request,
      expectedRevision: 1,
      idempotencyKey: 'unavailable-C',
    };
    expect((await replacements.writer.put(pending)).kind).toBe('unavailable');
    expect(migration.resolve(attempt.id)).toEqual({ kind: 'unresolved' });
    expect(migrationFixture(store).migration.resolve(attempt.id)).toEqual({
      kind: 'unresolved',
    });
    const recovered = await reopened();
    expect(recovered.migration.resolve(attempt.id)).toEqual({
      kind: 'unresolved',
    });
    expect(() =>
      recovered.migration.recordUse(attempt.id, 1, {
        id: 'premature-use',
        pin: committed.pin,
        successorKeys: ['committed-B'],
      }),
    ).toThrow();
    const retry = await recovered.writer.put(pending);
    if (retry.kind !== 'committed') throw new Error('Retry not committed.');
    expect((await reopened()).migration.resolve(attempt.id)).toEqual({
      kind: 'committed',
      pin: retry.pin,
      successorKeys: ['committed-B', 'unavailable-C'],
    });
  });

  it.each(
    [
      'missing-edge',
      'wrong-base',
      'wrong-outcome',
      'wrong-family',
      'bad-ciphertext',
    ].flatMap((damage) => [
      { damage, verified: false },
      { damage, verified: true },
    ]),
  )(
    'refuses supersession with $damage (verified=$verified)',
    async ({ damage, verified }) => {
      const { migration, attempt, resolved, writer } = await imported();
      migration.select(attempt.id, 1);
      const request = {
        ref: resolved.pin.ref,
        expectedRevision: 0,
        idempotencyKey: 'unavailable-A',
        material: new Uint8Array([8]),
        label: 'Copilot',
        expiresAt: null,
      };
      expect(
        (
          await migrationFixture(store, {
            holdPut: () => Promise.reject(new Error('interrupted')),
          }).writer.put(request)
        ).kind,
      ).toBe('unavailable');
      const committed = await writer.put({
        ...request,
        idempotencyKey: 'committed-B',
      });
      if (committed.kind !== 'committed') throw new Error('No replacement.');
      const use = {
        id: 'committed-use',
        pin: committed.pin,
        successorKeys: ['committed-B'],
      };
      if (verified) migration.recordUse(attempt.id, 1, use);
      editDatabase((db) => {
        const key = Buffer.from('committed-B');
        if (damage === 'missing-edge')
          db.prepare('DELETE FROM vault_intents WHERE idempotency_key = ?').run(
            key,
          );
        if (damage === 'wrong-base')
          db.prepare(
            'UPDATE vault_intents SET expected_revision = 1 WHERE idempotency_key = ?',
          ).run(key);
        if (damage === 'wrong-outcome')
          db.prepare(
            'UPDATE vault_intents SET outcome_revision = 2 WHERE idempotency_key = ?',
          ).run(key);
        if (damage === 'wrong-family')
          db.prepare(
            "UPDATE vault_intents SET family = 'github-pat' WHERE idempotency_key = ?",
          ).run(key);
        if (damage === 'bad-ciphertext')
          db.exec('UPDATE vault_entries SET tag = zeroblob(16)');
      });
      const recovered = await reopened();
      expect(() => recovered.migration.resolve(attempt.id)).toThrow();
      if (verified) {
        expect(() =>
          recovered.migration.authorizeDeletion(attempt.id, 1, 'delete'),
        ).toThrow();
      } else {
        expect(() =>
          recovered.migration.recordUse(attempt.id, 1, use),
        ).toThrow();
      }
      expect(recovered.migration.read().attempts[0]?.deletion).toBeNull();
      expect(recovered.migration.read().attempts[0]?.state).toBe(
        verified ? 'verified' : 'imported_unverified',
      );
    },
  );

  it('keeps a superseded replacement fenced while its runner can still settle', async () => {
    const { migration, writer, attempt, resolved } = await imported();
    let interrupt: () => void = () => undefined;
    const held = new Promise<void>((_resolve, reject) => {
      interrupt = (): void => reject(new Error('interrupted replacement'));
    });
    const request = {
      ref: resolved.pin.ref,
      expectedRevision: 0,
      idempotencyKey: 'running-A',
      material: new Uint8Array([8]),
      label: 'Copilot',
      expiresAt: null,
    };
    const running = migrationFixture(store, { holdPut: () => held }).writer.put(
      request,
    );
    try {
      expect(
        (await writer.put({ ...request, idempotencyKey: 'committed-B' })).kind,
      ).toBe('committed');
      expect(migration.resolve(attempt.id)).toEqual({ kind: 'unresolved' });
      expect(migrationFixture(store).migration.resolve(attempt.id)).toEqual({
        kind: 'unresolved',
      });
    } finally {
      interrupt();
      expect((await running).kind).toBe('unavailable');
    }
    const expected = {
      kind: 'committed',
      pin: { ref: resolved.pin.ref, revision: 1 },
      successorKeys: ['committed-B'],
    };
    expect(migration.resolve(attempt.id)).toEqual(expected);
    expect((await reopened()).migration.resolve(attempt.id)).toEqual(expected);
  });

  it('requires successor provenance, rejects unsaved successors and never treats receipt failure as verification', async () => {
    const { migration, writer, attempt, resolved } = await imported();
    migration.select(attempt.id, 1);
    const put = await writer.put({
      ref: resolved.pin.ref,
      expectedRevision: 0,
      idempotencyKey: 'rotation',
      material: new TextEncoder().encode('successor-sentinel'),
      label: 'Copilot',
      expiresAt: null,
    });
    expect(put.kind).toBe('committed');
    const current = migration.resolve(attempt.id);
    if (current.kind !== 'committed') throw new Error('Missing successor.');
    expect(() =>
      migration.recordUse(attempt.id, 1, {
        id: 'old-use',
        pin: resolved.pin,
        successorKeys: [],
      }),
    ).toThrow();
    expect(() =>
      migration.recordUse(attempt.id, 1, {
        id: 'bad-use',
        pin: current.pin,
        successorKeys: [],
      }),
    ).toThrow();
    migration.recordUse(attempt.id, 1, {
      id: 'new-use',
      pin: current.pin,
      successorKeys: ['rotation'],
    });
    expect(migration.read().attempts[0]?.state).toBe('verified');
  });

  it('keeps cancelled late import/use/delete results from a newer account epoch', async () => {
    const { migration, attempt, resolved } = await imported();
    migration.select(attempt.id, 1);
    migration.recordUse(attempt.id, 1, {
      id: 'use',
      pin: resolved.pin,
      successorKeys: [],
    });
    migration.authorizeDeletion(attempt.id, 1, 'delete');
    migration.deletionReceipt(
      attempt.id,
      1,
      'delete',
      migrationIdentity.generation,
      null,
    );
    migration.supersede(2, 'user-clear');
    const recovered = (await reopened()).migration;
    expect(recovered.resolve(attempt.id)).toEqual({ kind: 'retired' });
    expect(() => recovered.select(attempt.id, 1)).toThrow();
    expect(() =>
      recovered.deletionReceipt(
        attempt.id,
        1,
        'delete',
        migrationIdentity.generation,
        'late',
      ),
    ).toThrow();
    expect(recovered.read().head).toEqual({
      epoch: 2,
      attemptId: null,
      authority: 'cleared',
    });
  });

  it.each([
    'missing-journal',
    'missing-marker',
    'missing-both',
    'bad-mac',
    'wrong-format',
    'wrong-vault',
    'extra-field',
    'bad-state',
  ])(
    'refuses %s rather than resetting or adopting an entry',
    async (damage) => {
      const { keys } = await imported();
      editDatabase((db) => {
        if (damage.startsWith('missing')) {
          const keys =
            damage === 'missing-journal'
              ? ['copilot_migration_v1']
              : damage === 'missing-marker'
                ? ['copilot_migration_format']
                : ['copilot_migration_v1', 'copilot_migration_format'];
          for (const key of keys)
            db.prepare('DELETE FROM vault_meta WHERE key = ?').run(key);
        } else {
          const row = db
            .prepare(
              "SELECT value FROM vault_meta WHERE key = 'copilot_migration_v1'",
            )
            .get();
          if (typeof row?.value !== 'string')
            throw new Error('Missing journal.');
          const journal = decodeMigrationJournal(keys, row.value);
          const payload = JSON.stringify({
            ...journal,
            ...(damage === 'wrong-format' ? { version: 2 } : {}),
            ...(damage === 'wrong-vault' ? { vaultId: 'foreign-vault' } : {}),
            ...(damage === 'extra-field' ? { secret: 'must-be-refused' } : {}),
            ...(damage === 'bad-state'
              ? {
                  attempts: journal.attempts.map((item) => ({
                    ...item,
                    state: 'verified',
                  })),
                }
              : {}),
          });
          const mac =
            damage === 'bad-mac'
              ? '0'.repeat(64)
              : withVaultSubkey(keys, 'receipt', (key) =>
                  createHmac('sha256', key)
                    .update('canopy/vault/copilot-migration/v1\0')
                    .update(payload)
                    .digest('hex'),
                );
          const envelope = { payload, mac };
          db.prepare(
            "UPDATE vault_meta SET value = ? WHERE key = 'copilot_migration_v1'",
          ).run(JSON.stringify(envelope));
        }
      });
      store = await dir.opened();
      expect(() => migrationFixture(store).migration.read()).toThrow();
      expect(store.listEntries()).toHaveLength(1);
    },
  );

  it('rejects duplicate/unrelated family entries and cannot adopt them by account label', async () => {
    const fixture = migrationFixture(store);
    await fixture.writer.put(importRequest('unrelated'));
    expect(() => fixture.migration.prepare(migrationIdentity, 1)).toThrow();
    expect(store.listEntries()).toHaveLength(1);
  });

  it('atomically refuses import when an unrelated family entry wins after prepare', async () => {
    const fixture = migrationFixture(store);
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    const unrelated = await fixture.writer.put(importRequest('later-connect'));
    expect(unrelated.kind).toBe('committed');
    const before = store.listEntries();
    const denied = await fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    expect(denied.kind).toBe('refused');
    expect(fixture.migration.resolve(attempt.id)).toEqual({
      kind: 'not_accepted',
    });
    expect(fixture.migration.read().attempts[0]?.destination).toBeNull();
    expect(store.listEntries()).toEqual(before);
  });

  it('refuses migration metadata without a vault header instead of initializing over it', async () => {
    editDatabase((db) => db.exec('DELETE FROM vault_header'));
    store = await dir.opened();
    // An empty former header alone is not migration state; persist the marker out of band.
    editDatabase((db) =>
      db.exec(
        "INSERT INTO vault_meta (key,value) VALUES ('copilot_migration_format','1')",
      ),
    );
    expect(await dir.open()).toEqual({
      kind: 'store_unavailable',
      step: 'init_state',
    });
  });

  it('refuses contradictory pending-intent metadata rather than claiming definite non-commit', async () => {
    const fixture = migrationFixture(store);
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    await fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    editDatabase((db) =>
      db.exec(
        "UPDATE vault_intents SET state = 'pending', outcome_revision = NULL",
      ),
    );
    store = await dir.opened();
    expect(() =>
      migrationFixture(store).migration.resolve(attempt.id),
    ).toThrow();
    expect(store.listEntries()).toHaveLength(1);
  });

  it('does not report a pending import or retry as definitely absent while it can still commit', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = migrationFixture(store, { holdPut: () => held });
    const attempt = fixture.migration.prepare(migrationIdentity, 1);
    const pending = fixture.writer.put(
      importRequest(fixture.migration.importKey(attempt.id)),
    );
    expect(fixture.migration.resolve(attempt.id)).toEqual({
      kind: 'unresolved',
    });
    expect(fixture.migration.reconcile(attempt.id, 1)).toEqual({
      kind: 'unresolved',
    });
    release();
    await pending;
    expect(fixture.migration.reconcile(attempt.id, 1).kind).toBe('committed');
  });

  it('rejects duplicate families, stale journal CAS and a late source-generation deletion receipt', async () => {
    const { migration, attempt, resolved, writer } = await imported();
    const old = store.readMigrationJournal();
    migration.select(attempt.id, 1);
    expect(
      store.writeMigrationJournal({ expected: old, next: old ?? '' }).kind,
    ).toBe('not_written');
    expect(() =>
      migration.recordUse(attempt.id, 1, {
        id: '',
        pin: resolved.pin,
        successorKeys: [],
      }),
    ).toThrow();
    expect(() =>
      migration.authorizeDeletion(attempt.id, 1, 'delete'),
    ).toThrow();
    migration.recordUse(attempt.id, 1, {
      id: 'use',
      pin: resolved.pin,
      successorKeys: [],
    });
    migration.authorizeDeletion(attempt.id, 1, 'delete');
    expect(() =>
      migration.deletionReceipt(
        attempt.id,
        1,
        'delete',
        'replacement-generation',
        'completion',
      ),
    ).toThrow();
    expect(() =>
      migration.deletionReceipt(
        attempt.id,
        1,
        'delete',
        migrationIdentity.generation,
        'completion-without-submission',
      ),
    ).toThrow();
    await writer.put(importRequest('duplicate-family'));
    expect(() => migration.resolve(attempt.id)).toThrow();
    expect(store.listEntries()).toHaveLength(2);
  });

  it('retains the fence when a successor is owned but not saved (D27 storage edge)', async () => {
    const { migration, attempt, resolved } = await imported();
    migration.select(attempt.id, 1);
    const fixture = migrationFixture(store, {
      holdPut: () => Promise.reject(new Error('unsaved successor')),
    });
    const put = await fixture.writer.put({
      ref: resolved.pin.ref,
      expectedRevision: 0,
      idempotencyKey: 'unsaved-successor',
      material: new Uint8Array([8]),
      label: 'Copilot',
      expiresAt: null,
    });
    expect(put.kind).toBe('unavailable');
    expect(migration.resolve(attempt.id)).toEqual({ kind: 'unresolved' });
    expect(migrationFixture(store).migration.resolve(attempt.id)).toEqual({
      kind: 'unresolved',
    });
    expect(() =>
      migration.recordUse(attempt.id, 1, {
        id: 'stale-use',
        pin: resolved.pin,
        successorKeys: [],
      }),
    ).toThrow();
    expect((await reopened()).migration.resolve(attempt.id)).toEqual({
      kind: 'unresolved',
    });
  });

  it.each(['version', 'trigger', 'table', 'constraint'])(
    'refuses foreign %s without upgrading or recreating the vault',
    async (damage) => {
      await imported();
      editDatabase((db) => {
        if (damage === 'version')
          db.exec(
            "UPDATE vault_meta SET value = '2' WHERE key = 'schema_version'",
          );
        if (damage === 'trigger')
          db.exec(
            'CREATE TRIGGER foreign_trigger AFTER INSERT ON vault_meta BEGIN SELECT 1; END',
          );
        if (damage === 'table') db.exec('CREATE TABLE foreign_table (id TEXT)');
        if (damage === 'constraint')
          db.exec('ALTER TABLE vault_entries ADD COLUMN extra TEXT');
      });
      expect(await dir.open()).toEqual({
        kind: 'store_unavailable',
        step: 'schema',
      });
    },
  );

  it('pins exact v1 SQL schema without DDL', async () => {
    const { keys, migration } = await imported();
    const encoded = encodeMigrationJournal(keys, migration.read());
    expect(decodeMigrationJournal(keys, encoded)).toEqual(migration.read());
    disposeVaultSubkeys(keys);
    expect(() => decodeMigrationJournal(keys, encoded)).toThrow();
    editDatabase((db) => {
      const reference = new DatabaseSync(':memory:');
      try {
        VAULT_STORE_SCHEMA.forEach((statement) => reference.exec(statement));
        const sql =
          'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name';
        expect(db.prepare(sql).all()).toEqual(reference.prepare(sql).all());
        expect(
          db
            .prepare(
              "SELECT value FROM vault_meta WHERE key = 'schema_version'",
            )
            .get()?.value,
        ).toBe(String(VAULT_STORE_SCHEMA_VERSION));
      } finally {
        reference.close();
      }
      db.exec('CREATE TABLE forbidden_migration_table (id TEXT)');
    });
    expect(await dir.open()).toEqual({
      kind: 'store_unavailable',
      step: 'schema',
    });
  });
});

describe('Per-slot migration journals and copy-slot replace (CAN-8407, inert)', () => {
  const COPY_ROW = `slot_migration_v1:${COPY_SLOT.id}`;
  const COPY_MARKER = `slot_migration_format:${COPY_SLOT.id}`;
  // develop 486d941fd1c's hasRecords(), verbatim.
  const PRE_3A_HAS_RECORDS = `SELECT (EXISTS (SELECT 1 FROM vault_entries)
        OR EXISTS (SELECT 1 FROM vault_intents)
        OR EXISTS (SELECT 1 FROM vault_tombstones)
        OR EXISTS (SELECT 1 FROM vault_meta WHERE key IN ('copilot_migration_v1', 'copilot_migration_format', 'copilot_authority_v1', 'copilot_authority_format'))
        OR EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'vault_intents')) AS n`;
  /** Raw vault_meta values, read with the store closed, then reopened. */
  async function rawMeta(): Promise<Record<string, string>> {
    const rows: Record<string, string> = {};
    editDatabase((db) => {
      for (const row of db
        .prepare('SELECT key, value FROM vault_meta ORDER BY key')
        .all()) {
        rows[String(row.key)] = String(row.value);
      }
    });
    store = await dir.opened();
    return rows;
  }
  /** The copy slot opens an attempt in its own journal, beside Copilot's. */
  function prepareCopy(
    storage: ReturnType<typeof copySlotFixture>['copy'],
    identity:
      | typeof copyIdentity
      | { readonly generation: string } = copyIdentity,
  ): MigrationAttempt {
    let attempt: MigrationAttempt | undefined;
    expect(() => {
      attempt = storage.prepare({ ...copyIdentity, ...identity }, 1);
    }).not.toThrow();
    if (!attempt) throw new Error('unreachable');
    return attempt;
  }
  function draft(
    family: string,
    key: string,
    expectedRevision: number | null,
    entryId = 'entry',
  ): VaultIntentDraft {
    return {
      kind: 'put',
      family,
      idempotencyKey: key,
      entryId,
      expectedRevision,
      receipt: new Uint8Array(32),
    } as const;
  }

  it("keeps Copilot's journal row byte for byte while a copy slot migrates", async () => {
    const { attempt } = await imported();
    const before = await rawMeta();
    const f = copySlotFixture(store);
    const copyAttempt = prepareCopy(f.copy);
    const put = await f.copyWriter.put(
      copyImportRequest(f.copy.importKey(copyAttempt.id), 'key-generation-1'),
    );
    expect(put.kind).toBe('committed');
    expect(f.copy.reconcile(copyAttempt.id, 1).kind).toBe('committed');
    const after = await rawMeta();
    expect(after.copilot_migration_v1).toBe(before.copilot_migration_v1);
    expect(after.copilot_migration_format).toBe(
      before.copilot_migration_format,
    );
    expect(
      Object.keys(after).filter((key) => key.includes(COPY_SLOT.id)),
    ).toEqual([COPY_MARKER, COPY_ROW]);
    expect(after[COPY_ROW]).not.toContain('key-generation-1');
    const reopened = copySlotFixture(store);
    expect(reopened.copilot.read().attempts.map((a) => a.id)).toEqual([
      attempt.id,
    ]);
    expect(reopened.copy.read().attempts.map((a) => a.id)).toEqual([
      copyAttempt.id,
    ]);
  });

  it('refuses a replace intent on Copilot', () => {
    const f = copySlotFixture(store);
    const attempt = f.copilot.prepare(migrationIdentity, 1);
    expect(() =>
      f.copilot.bindIntent(
        draft('copilot-account', f.copilot.importKey(attempt.id), 0),
      ),
    ).toThrow('Migration import is not admissible.');
    expect(f.copilot.read().attempts[0]?.disposition).toBe('prepared');
  });

  it("binds only its own family's intents and ignores another family's use of its prefix", async () => {
    const f = copySlotFixture(store);
    const copilotAttempt = f.copilot.prepare(migrationIdentity, 1);
    const copyAttempt = prepareCopy(f.copy);
    expect(f.copilot.importKey('x')).toBe('copilot-migration:x');
    expect(f.copy.importKey('x')).not.toBe('copilot-migration:x');
    expect(
      f.copy.bindIntent(
        draft('copilot-account', f.copilot.importKey(copilotAttempt.id), null),
      ),
    ).toBeUndefined();
    expect(
      f.copilot.bindIntent(
        draft(COPY_SLOT.id, f.copy.importKey(copyAttempt.id), null),
      ),
    ).toBeUndefined();
    // An ordinary put in another family may use this slot's key prefix.
    const foreign = await f.copilotWriter.put({
      ...importRequest(f.copy.importKey(copyAttempt.id)),
      label: 'Ordinary Copilot entry',
    });
    if (foreign.kind !== 'committed') throw new Error('No ordinary put.');
    store.close();
    store = await dir.opened();
    const g = copySlotFixture(store);
    expect(g.copy.read().attempts.map((a) => a.id)).toEqual([copyAttempt.id]);
    expect(
      (
        await g.copyWriter.put(
          copyImportRequest(g.copy.importKey(copyAttempt.id), 'key-1'),
        )
      ).kind,
    ).toBe('committed');
    const landed = g.copy.reconcile(copyAttempt.id, 1);
    if (landed.kind !== 'committed') throw new Error('Import not resolved.');
    // The slot bound its own family's import, never the foreign intent.
    expect(landed.pin.ref.entryId).not.toBe(foreign.pin.ref.entryId);
    expect(store.readEntry(foreign.pin.ref.entryId)?.family).toBe(
      'copilot-account',
    );
  });

  it("keeps Copilot's journal MAC domain and binds every other slot's MAC to its slot", async () => {
    const f = copySlotFixture(store);
    const empty = {
      version: 1,
      vaultId: f.keys.vaultId,
      revision: 0,
      head: { epoch: 0, attemptId: null, authority: 'cleared' },
      attempts: [],
    } as const;
    const macOf = (domain: string, payload: string): string =>
      withVaultSubkey(f.keys, 'receipt', (key) =>
        createHmac('sha256', key)
          .update(domain)
          .update(payload, 'utf8')
          .digest('hex'),
      );
    const envelope = (stored: string): { payload: string; mac: string } => {
      const value: unknown = JSON.parse(stored);
      if (
        typeof value !== 'object' ||
        value === null ||
        !('payload' in value) ||
        !('mac' in value) ||
        typeof value.payload !== 'string' ||
        typeof value.mac !== 'string'
      )
        throw new Error('Not a journal envelope.');
      return { payload: value.payload, mac: value.mac };
    };
    const copilotRow = envelope(encodeMigrationJournal(f.keys, empty));
    expect(copilotRow.mac).toBe(
      macOf('canopy/vault/copilot-migration/v1\0', copilotRow.payload),
    );
    const slotEncoded = encodeMigrationJournal(f.keys, empty, COPY_SLOT.id);
    const slotRow = envelope(slotEncoded);
    expect(slotRow.mac).toBe(
      macOf(
        `canopy/vault/slot-migration/v1\0${COPY_SLOT.id}\0`,
        slotRow.payload,
      ),
    );
    // Same payload bytes, so only the slot-bound domain tells them apart.
    expect(slotRow.payload).toBe(copilotRow.payload);
    expect(() => decodeMigrationJournal(f.keys, slotEncoded)).toThrow();
    expect(() =>
      decodeMigrationJournal(
        f.keys,
        encodeMigrationJournal(f.keys, empty),
        COPY_SLOT.id,
      ),
    ).toThrow();
    // A copy-slot row moved into Copilot's key does not authenticate there.
    prepareCopy(f.copy);
    const copied = (await rawMeta())[COPY_ROW];
    editDatabase((db) => {
      db.prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?)').run(
        'copilot_migration_v1',
        copied,
      );
      db.prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?)').run(
        'copilot_migration_format',
        '1',
      );
    });
    store = await dir.opened();
    expect(() => copySlotFixture(store).copilot.read()).toThrow(
      'Migration metadata is unavailable.',
    );
  });

  it("fails closed when a copy-slot journal's import revision disagrees with its intent", async () => {
    const { attempt } = await imported();
    const f = copySlotFixture(store);
    const copyAttempt = prepareCopy(f.copy);
    const put = await f.copyWriter.put(
      copyImportRequest(f.copy.importKey(copyAttempt.id), 'key-generation-1'),
    );
    expect(put.kind).toBe('committed');
    expect(f.copy.reconcile(copyAttempt.id, 1).kind).toBe('committed');
    // A validly authenticated journal that claims the import landed at revision 1.
    const journal = decodeMigrationJournal(
      f.keys,
      (await rawMeta())[COPY_ROW] ?? '',
      COPY_SLOT.id,
    );
    const tampered = encodeMigrationJournal(
      f.keys,
      {
        ...journal,
        attempts: journal.attempts.map((item) =>
          item.destination
            ? {
                ...item,
                destination: { ...item.destination, importRevision: 1 },
              }
            : item,
        ),
      },
      COPY_SLOT.id,
    );
    editDatabase((db) =>
      db
        .prepare('UPDATE vault_meta SET value = ? WHERE key = ?')
        .run(tampered, COPY_ROW),
    );
    store = await dir.opened();
    const reopened = copySlotFixture(store);
    expect(() => reopened.copy.read()).toThrow(
      'Migration metadata is unavailable.',
    );
    expect(reopened.copilot.read().attempts.map((a) => a.id)).toEqual([
      attempt.id,
    ]);
  });

  it('refuses to initialize a header over a store holding only a copy-slot journal', async () => {
    editDatabase((db) => db.exec('DELETE FROM vault_header'));
    store = await dir.opened();
    editDatabase((db) =>
      db
        .prepare('INSERT INTO vault_meta (key, value) VALUES (?, ?)')
        .run(COPY_MARKER, '1'),
    );
    expect(await dir.open()).toEqual({
      kind: 'store_unavailable',
      step: 'init_state',
    });
  });

  // Each case starts from a valid journal and marker and breaks only one.
  it.each([
    [
      'payload',
      (db: DatabaseSync): void => {
        db.prepare('UPDATE vault_meta SET value = ? WHERE key = ?').run(
          'not-a-journal',
          COPY_ROW,
        );
      },
    ],
    [
      'format marker',
      (db: DatabaseSync): void => {
        db.prepare('DELETE FROM vault_meta WHERE key = ?').run(COPY_MARKER);
      },
    ],
  ])(
    "fails closed on a corrupt copy-slot %s without touching Copilot's",
    async (_case, corrupt) => {
      const { attempt } = await imported();
      prepareCopy(copySlotFixture(store).copy);
      const before = await rawMeta();
      editDatabase(corrupt);
      store = await dir.opened();
      const f = copySlotFixture(store);
      expect(() => f.copy.read()).toThrow();
      expect(() => f.copy.prepare(copyIdentity, 1)).toThrow();
      expect(f.copilot.read().attempts.map((a) => a.id)).toEqual([attempt.id]);
      const after = await rawMeta();
      expect(after.copilot_migration_v1).toBe(before.copilot_migration_v1);
      expect(after.copilot_migration_format).toBe(
        before.copilot_migration_format,
      );
    },
  );

  it('replaces a copy-slot generation only at its expected revision, and never deletes', async () => {
    const f = copySlotFixture(store);
    const first = prepareCopy(f.copy);
    const created = await f.copyWriter.put(
      copyImportRequest(f.copy.importKey(first.id), 'key-generation-1'),
    );
    expect(created.kind).toBe('committed');
    const one = f.copy.reconcile(first.id, 1);
    if (one.kind !== 'committed') throw new Error('Import not resolved.');
    f.copy.select(first.id, 1);
    f.copy.recordUse(first.id, 1, {
      id: 'use-1',
      pin: one.pin,
      successorKeys: [],
    });
    expect(f.copy.read().attempts[0]?.state).toBe('verified');
    expect(() => f.copy.authorizeDeletion(first.id, 1, 'delete')).toThrow();
    // The same generation never opens a second attempt.
    expect(() => f.copy.prepare(copyIdentity, 1)).toThrow();
    // A new generation supersedes the verified one in the same epoch.
    const second = prepareCopy(f.copy, { generation: 'device-id-2' });
    expect(
      f.copy.read().attempts.find((a) => a.id === first.id)?.disposition,
    ).toBe('cancelled');
    expect(() =>
      f.copy.bindIntent(
        // The entry matches, so the stale revision is the only bad input.
        draft(
          COPY_SLOT.id,
          f.copy.importKey(second.id),
          one.pin.revision + 5,
          one.pin.ref.entryId,
        ),
      ),
    ).toThrow('Migration import is not admissible.');
    const replaced = await f.copyWriter.put(
      copyImportRequest(f.copy.importKey(second.id), 'key-generation-2', {
        ref: one.pin.ref,
        expectedRevision: one.pin.revision,
      }),
    );
    expect(replaced.kind).toBe('committed');
    expect(f.copy.reconcile(second.id, 1)).toMatchObject({
      kind: 'committed',
      pin: { ref: one.pin.ref, revision: one.pin.revision + 1 },
    });
    store.close();
    store = await dir.opened();
    expect(
      copySlotFixture(store)
        .copy.read()
        .attempts.map((a) => [a.id, a.state, a.disposition]),
    ).toEqual([
      [first.id, 'verified', 'cancelled'],
      [second.id, 'imported_unverified', 'committed'],
    ]);
  });

  it('lets a new generation replace the entry after a superseded one never imported', async () => {
    // Provenance bound: an entry no attempt in this slot committed is refused.
    const other = storeFolder();
    const otherStore = await other.opened();
    try {
      writeTestHeader(otherStore);
      const g = copySlotFixture(otherStore);
      prepareCopy(g.copy);
      expect(
        (
          await g.copyWriter.put(
            copyImportRequest('user-entry-1', 'user-bytes'),
          )
        ).kind,
      ).toBe('committed');
      expect(() =>
        g.copy.prepare({ ...copyIdentity, generation: 'device-id-2' }, 1),
      ).toThrow('Migration destination is not empty.');
    } finally {
      otherStore.close();
      other.remove();
    }
    const f = copySlotFixture(store);
    const first = prepareCopy(f.copy);
    expect(
      (
        await f.copyWriter.put(
          copyImportRequest(f.copy.importKey(first.id), 'key-generation-1'),
        )
      ).kind,
    ).toBe('committed');
    const one = f.copy.reconcile(first.id, 1);
    if (one.kind !== 'committed') throw new Error('Import not resolved.');
    // The launcher restarts after preparing generation 2, before its put.
    prepareCopy(f.copy, { generation: 'device-id-2' });
    const third = prepareCopy(f.copy, { generation: 'device-id-3' });
    const replaced = await f.copyWriter.put(
      copyImportRequest(f.copy.importKey(third.id), 'key-generation-3', {
        ref: one.pin.ref,
        expectedRevision: one.pin.revision,
      }),
    );
    expect(replaced.kind).toBe('committed');
    expect(f.copy.reconcile(third.id, 1)).toMatchObject({
      kind: 'committed',
      pin: { ref: one.pin.ref, revision: one.pin.revision + 1 },
    });
  });

  it("leaves a pre-3a reader's records check and Copilot key set unchanged", async () => {
    const { attempt } = await imported();
    const before = await rawMeta();
    const f = copySlotFixture(store);
    const copyAttempt = prepareCopy(f.copy);
    expect(
      (
        await f.copyWriter.put(
          copyImportRequest(f.copy.importKey(copyAttempt.id), 'key-gen-1'),
        )
      ).kind,
    ).toBe('committed');
    // develop 486d941fd1c's journal read, verbatim.
    const PRE_3A_JOURNAL =
      'SELECT key, value FROM vault_meta WHERE key IN (?, ?)';
    let records: unknown;
    let journal: unknown;
    editDatabase((db) => {
      records = db.prepare(PRE_3A_HAS_RECORDS).get()?.n;
      journal = db
        .prepare(PRE_3A_JOURNAL)
        .all('copilot_migration_v1', 'copilot_migration_format');
    });
    store = await dir.opened();
    expect(records).toBe(1);
    expect(journal).toEqual([
      {
        key: 'copilot_migration_format',
        value: before.copilot_migration_format,
      },
      { key: 'copilot_migration_v1', value: before.copilot_migration_v1 },
    ]);
    expect(store.header).not.toBeNull();
    expect(
      migrationFixture(store)
        .migration.read()
        .attempts.map((a) => [a.id, a.state]),
    ).toEqual([[attempt.id, 'imported_unverified']]);
  });

  /** Commits generation 1, so the next generation's import is a replace. */
  async function committedCopy(
    f: CopySlotFixture,
  ): Promise<Extract<MigrationImportOutcome, { kind: 'committed' }>> {
    const first = prepareCopy(f.copy);
    expect(
      (
        await f.copyWriter.put(
          copyImportRequest(f.copy.importKey(first.id), 'key-generation-1'),
        )
      ).kind,
    ).toBe('committed');
    const one = f.copy.reconcile(first.id, 1);
    if (one.kind !== 'committed') throw new Error('Import not resolved.');
    return one;
  }

  it('recovers a copy replace whose commit failed: the same generation re-sends, then a new one imports', async () => {
    let interrupted = false;
    const f = copySlotFixture(store, {
      holdPut: () =>
        interrupted
          ? Promise.reject(new Error('interrupted replace'))
          : Promise.resolve(),
    });
    const one = await committedCopy(f);
    const second = prepareCopy(f.copy, { generation: 'device-id-2' });
    const resend = (): VaultPutRequest =>
      copyImportRequest(f.copy.importKey(second.id), 'key-generation-2', {
        ref: one.pin.ref,
        expectedRevision: one.pin.revision,
      });
    interrupted = true;
    expect((await f.copyWriter.put(resend())).kind).toBe('unavailable');
    interrupted = false;
    store.close();
    store = await dir.opened();
    const g = copySlotFixture(store);
    // The entry still sits at the replace's base revision: not committed.
    expect(g.copy.reconcile(second.id, 1)).toEqual({
      kind: 'not_committed',
      entryId: one.pin.ref.entryId,
    });
    expect((await g.copyWriter.put(resend())).kind).toBe('committed');
    const two = g.copy.reconcile(second.id, 1);
    expect(two).toMatchObject({
      kind: 'committed',
      pin: { ref: one.pin.ref, revision: one.pin.revision + 1 },
    });
    if (two.kind !== 'committed') throw new Error('Replace not resolved.');
    const third = prepareCopy(g.copy, { generation: 'device-id-3' });
    expect(
      (
        await g.copyWriter.put(
          copyImportRequest(g.copy.importKey(third.id), 'key-generation-3', {
            ref: two.pin.ref,
            expectedRevision: two.pin.revision,
          }),
        )
      ).kind,
    ).toBe('committed');
    expect(g.copy.reconcile(third.id, 1)).toMatchObject({
      kind: 'committed',
      pin: { ref: one.pin.ref, revision: one.pin.revision + 2 },
    });
  });

  it.each(['create', 'replace'] as const)(
    'retires a failed %s when a new generation supersedes it, so it never replays',
    async (operation) => {
      let interrupted = false;
      const f = copySlotFixture(store, {
        holdPut: () =>
          interrupted
            ? Promise.reject(new Error('interrupted import'))
            : Promise.resolve(),
      });
      const base = operation === 'replace' ? await committedCopy(f) : null;
      const stale = prepareCopy(f.copy, { generation: 'device-id-2' });
      const staleRequest = (): VaultPutRequest =>
        copyImportRequest(
          f.copy.importKey(stale.id),
          'stale-key',
          base
            ? { ref: base.pin.ref, expectedRevision: base.pin.revision }
            : undefined,
        );
      interrupted = true;
      expect((await f.copyWriter.put(staleRequest())).kind).toBe('unavailable');
      interrupted = false;
      expect(f.copy.reconcile(stale.id, 1).kind).toBe('not_committed');
      const next = prepareCopy(f.copy, { generation: 'device-id-3' });
      expect(store.findIntent(COPY_SLOT.id, f.copy.importKey(stale.id))).toBe(
        null,
      );
      expect(
        (
          await f.copyWriter.put(
            copyImportRequest(
              f.copy.importKey(next.id),
              'key-generation-3',
              base
                ? { ref: base.pin.ref, expectedRevision: base.pin.revision }
                : undefined,
            ),
          )
        ).kind,
      ).toBe('committed');
      const landed = f.copy.reconcile(next.id, 1);
      if (landed.kind !== 'committed') throw new Error('Import not resolved.');
      // This process's readers see only the new generation's entry, open.
      const live = [...f.view.entries.values()].filter(
        (entry) => entry.family === COPY_SLOT.id,
      );
      expect(live.map((entry) => [entry.entryId, entry.closure])).toEqual([
        [landed.pin.ref.entryId, 'open'],
      ]);
      // The retired generation never lands: not in this process, not after a reopen.
      expect((await f.copyWriter.put(staleRequest())).kind).not.toBe(
        'committed',
      );
      store.close();
      store = await dir.opened();
      const g = copySlotFixture(store);
      expect((await g.copyWriter.put(staleRequest())).kind).not.toBe(
        'committed',
      );
      expect(
        store.listEntries().filter((e) => e.family === COPY_SLOT.id),
      ).toHaveLength(1);
      expect(g.copy.resolve(stale.id)).toEqual({ kind: 'retired' });
      expect(g.copy.reconcile(next.id, 1)).toEqual(landed);
    },
  );

  it('never replaces family bytes the slot did not write, even on a same-generation retry', async () => {
    const f = copySlotFixture(store);
    const one = await committedCopy(f);
    const second = prepareCopy(f.copy, { generation: 'device-id-2' });
    // An ordinary put lands after prepare, before the generation's import.
    const foreign = await f.copyWriter.put(
      copyImportRequest('ordinary-replace', 'foreign-bytes', {
        ref: one.pin.ref,
        expectedRevision: one.pin.revision,
      }),
    );
    if (foreign.kind !== 'committed') throw new Error('No ordinary put.');
    expect(() =>
      f.copy.bindIntent(
        draft(
          COPY_SLOT.id,
          f.copy.importKey(second.id),
          foreign.pin.revision,
          one.pin.ref.entryId,
        ),
      ),
    ).toThrow('Migration import is not admissible.');
    expect(
      (
        await f.copyWriter.put(
          copyImportRequest(f.copy.importKey(second.id), 'key-generation-2', {
            ref: foreign.pin.ref,
            expectedRevision: foreign.pin.revision,
          }),
        )
      ).kind,
    ).not.toBe('committed');
    expect(store.readEntry(one.pin.ref.entryId)?.revision).toBe(
      foreign.pin.revision,
    );
    expect(() =>
      f.copy.prepare({ ...copyIdentity, generation: 'device-id-3' }, 1),
    ).toThrow('Migration destination is not empty.');
  });

  it('forgets a retired replace whose commit was uncertain, so the next one lands in the same process', async () => {
    // Counts the commits to let through; at 0 the next commit's sync fails.
    let commitsBeforeFault = -1;
    store.close();
    store = await dir.opened({
      sync: (commit) => {
        if (commitsBeforeFault === 0) {
          commitsBeforeFault = -1;
          throw new Error('sync fault');
        }
        if (commitsBeforeFault > 0) commitsBeforeFault -= 1;
        commit();
      },
    });
    const f = copySlotFixture(store);
    const one = await committedCopy(f);
    const replace = (key: string, bytes: string): VaultPutRequest =>
      copyImportRequest(key, bytes, {
        ref: one.pin.ref,
        expectedRevision: one.pin.revision,
      });
    const stale = prepareCopy(f.copy, { generation: 'device-id-2' });
    // The intent lands; the entry commit after it is uncertain.
    commitsBeforeFault = 1;
    expect(
      (await f.copyWriter.put(replace(f.copy.importKey(stale.id), 'stale')))
        .kind,
    ).toBe('outcome_unknown');
    expect(store.reopen()).toBe(true);
    expect(f.copy.reconcile(stale.id, 1)).toEqual({
      kind: 'not_committed',
      entryId: one.pin.ref.entryId,
    });
    const next = prepareCopy(f.copy, { generation: 'device-id-3' });
    expect(
      (
        await f.copyWriter.put(
          replace(f.copy.importKey(next.id), 'key-generation-3'),
        )
      ).kind,
    ).toBe('committed');
    expect(f.copy.reconcile(next.id, 1)).toMatchObject({
      kind: 'committed',
      pin: { ref: one.pin.ref, revision: one.pin.revision + 1 },
    });
  });

  /** The copy family's entries in this process's live view. */
  function liveCopies(
    f: CopySlotFixture,
  ): (readonly [string, string, number])[] {
    return [...f.view.entries.values()]
      .filter((entry) => entry.family === COPY_SLOT.id)
      .map((entry) => [entry.entryId, entry.closure, entry.revision] as const);
  }

  it.each(['create', 'replace'] as const)(
    'drops a failed %s from the live view when a new generation retires it after a restart',
    async (operation) => {
      let interrupted = false;
      const f = copySlotFixture(store, {
        holdPut: () =>
          interrupted
            ? Promise.reject(new Error('interrupted import'))
            : Promise.resolve(),
      });
      const base = operation === 'replace' ? await committedCopy(f) : null;
      const stale = prepareCopy(f.copy, { generation: 'device-id-2' });
      interrupted = true;
      expect(
        (
          await f.copyWriter.put(
            copyImportRequest(
              f.copy.importKey(stale.id),
              'stale-key',
              base
                ? { ref: base.pin.ref, expectedRevision: base.pin.revision }
                : undefined,
            ),
          )
        ).kind,
      ).toBe('unavailable');
      store.close();
      store = await dir.opened();
      const g = copySlotFixture(store);
      expect(g.copy.reconcile(stale.id, 1).kind).toBe('not_committed');
      prepareCopy(g.copy, { generation: 'device-id-3' });
      // Only the committed entry is left, open, at its committed revision.
      expect(liveCopies(g)).toEqual(
        base ? [[base.pin.ref.entryId, 'open', base.pin.revision]] : [],
      );
    },
  );

  it.each([
    ['landed', true, 'not_committed'],
    ['was lost', false, 'not_accepted'],
  ] as const)(
    'drops a copy create whose uncertain intent write %s once a new generation retires it',
    async (_case, lands, settled) => {
      let fault = false;
      store.close();
      store = await dir.opened({
        sync: (commit) => {
          if (!fault) return commit();
          fault = false;
          if (lands) commit();
          throw new Error('sync fault');
        },
      });
      const f = copySlotFixture(store);
      const stale = prepareCopy(f.copy, { generation: 'device-id-2' });
      fault = true;
      expect(
        (
          await f.copyWriter.put(
            copyImportRequest(f.copy.importKey(stale.id), 'stale-key'),
          )
        ).kind,
      ).toBe('outcome_unknown');
      expect(store.reopen()).toBe(true);
      expect(f.copy.reconcile(stale.id, 1).kind).toBe(settled);
      prepareCopy(f.copy, { generation: 'device-id-3' });
      expect(liveCopies(f)).toEqual([]);
    },
  );

  it('lets the next replace land after a reopen and reconcile when the retiring write was uncertain', async () => {
    // At 0 the next commit's sync fails; `lands` says whether it applied first.
    let commitsBeforeFault = -1;
    let lands = false;
    store.close();
    store = await dir.opened({
      sync: (commit) => {
        if (commitsBeforeFault === 0) {
          commitsBeforeFault = -1;
          if (lands) commit();
          throw new Error('sync fault');
        }
        if (commitsBeforeFault > 0) commitsBeforeFault -= 1;
        commit();
      },
    });
    const f = copySlotFixture(store);
    const base = await committedCopy(f);
    const replace = (key: string, bytes: string): VaultPutRequest =>
      copyImportRequest(key, bytes, {
        ref: base.pin.ref,
        expectedRevision: base.pin.revision,
      });
    const stale = prepareCopy(f.copy, { generation: 'device-id-2' });
    // The intent lands; the entry commit after it is uncertain and lost.
    commitsBeforeFault = 1;
    expect(
      (await f.copyWriter.put(replace(f.copy.importKey(stale.id), 'stale')))
        .kind,
    ).toBe('outcome_unknown');
    expect(store.reopen()).toBe(true);
    expect(f.copy.reconcile(stale.id, 1).kind).toBe('not_committed');
    // The retiring journal write lands, but its result is uncertain.
    commitsBeforeFault = 0;
    lands = true;
    expect(() =>
      f.copy.prepare({ ...copyIdentity, generation: 'device-id-3' }, 1),
    ).toThrow();
    expect(store.reopen()).toBe(true);
    f.reconcile();
    const head = f.copy.read().head.attemptId;
    if (head === null || head === stale.id) throw new Error('Not superseded.');
    expect(
      (await f.copyWriter.put(replace(f.copy.importKey(head), 'key-3'))).kind,
    ).toBe('committed');
  });

  it('leaves an ordinary stopped put alone on reconcile while its intent row remains', async () => {
    const f = copySlotFixture(store, {
      holdPut: () => Promise.reject(new Error('interrupted put')),
    });
    const request = copyImportRequest('ordinary-key', 'ordinary-bytes');
    expect((await f.copyWriter.put(request)).kind).toBe('unavailable');
    expect(store.findIntent(COPY_SLOT.id, 'ordinary-key')).not.toBeNull();
    f.reconcile();
    expect(liveCopies(f).map(([, closure]) => closure)).toEqual([
      'put_pending',
    ]);
  });

  /** sqlite_sequence's row for vault_intents, read with the store closed. */
  async function intentSequenceRow(): Promise<unknown[]> {
    let rows: unknown[] = [];
    editDatabase((db) => {
      rows = db
        .prepare(
          "SELECT name, seq FROM sqlite_sequence WHERE name = 'vault_intents'",
        )
        .all();
    });
    store = await dir.opened();
    return rows;
  }

  it("marks a copy-slot journal for a pre-3a reader, without moving the intent sequence or Copilot's path", async () => {
    // Copilot's journal alone leaves sqlite_sequence as it was.
    migrationFixture(store).migration.prepare(migrationIdentity, 1);
    expect(await intentSequenceRow()).toEqual([]);
    const copilot = await rawMeta();
    const f = copySlotFixture(store);
    prepareCopy(f.copy);
    // A second journal write leaves one marker.
    const second = prepareCopy(f.copy, { generation: 'device-id-2' });
    expect(await intentSequenceRow()).toEqual([
      { name: 'vault_intents', seq: 0 },
    ]);
    let records: unknown;
    editDatabase((db) => {
      records = db.prepare(PRE_3A_HAS_RECORDS).get()?.n;
    });
    store = await dir.opened();
    expect(records).toBe(1);
    const after = await rawMeta();
    expect(after.copilot_migration_v1).toBe(copilot.copilot_migration_v1);
    expect(after.copilot_migration_format).toBe(
      copilot.copilot_migration_format,
    );
    // The first intent still takes sequence 1, as on a store without the marker.
    const g = copySlotFixture(store);
    expect(
      (
        await g.copyWriter.put(
          copyImportRequest(g.copy.importKey(second.id), 'key-generation-2'),
        )
      ).kind,
    ).toBe('committed');
    expect(store.listIntents().map((intent) => intent.sequence)).toEqual([1]);
  });
});
