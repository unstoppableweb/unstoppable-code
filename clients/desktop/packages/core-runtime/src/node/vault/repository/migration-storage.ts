import { verifyCommittedReceipt } from './committed-receipt';
import { randomUUID } from 'node:crypto';
import type { VaultSecretPin } from '../../../vault/contracts';
import {
  COPILOT_MIGRATION_SLOT,
  migrationImportPrefix,
  decodeMigrationJournal,
  encodeMigrationJournal,
  invalidMigration,
  migrationIdentity,
  migrationUse,
  type MigrationAttempt,
  type MigrationIdentity,
  type MigrationJournal,
  type MigrationUseReceipt,
} from './migration-codec';
import { verifyVaultSecret } from './sealed-secret';
import { isLiveMigrationIntent } from './migration-intent';
import type { VaultMigrationUpdate, VaultStore } from './store';
import type { VaultIntentDraft } from './store-records';
import { assertVaultSubkeysHeld, type VaultSubkeys } from './vault-keys';

export type MigrationImportOutcome =
  | { readonly kind: 'not_accepted' }
  | { readonly kind: 'not_committed'; readonly entryId: string }
  | { readonly kind: 'retired' }
  | { readonly kind: 'unresolved' }
  | {
      readonly kind: 'committed';
      readonly pin: VaultSecretPin;
      readonly successorKeys: readonly string[];
    };

export interface MigrationStorage {
  read(): MigrationJournal;
  importKey(id: string): string;
  prepare(identity: MigrationIdentity, epoch: number): MigrationAttempt;
  bindIntent(
    this: void,
    draft: VaultIntentDraft,
  ): VaultMigrationUpdate | undefined;
  resolve(id: string): MigrationImportOutcome;
  /** Repository history remains accessible after cancellation retires selection eligibility. */
  resolveExact(id: string): MigrationImportOutcome;
  reconcile(id: string, epoch: number): MigrationImportOutcome;
  select(id: string, epoch: number): void;
  recordUse(id: string, epoch: number, receipt: MigrationUseReceipt): void;
  authorizeDeletion(id: string, epoch: number, operationId: string): void;
  deletionReceipt(
    id: string,
    epoch: number,
    operationId: string,
    generation: string,
    completionId: string | null,
  ): void;
  /** Trusted retirement owner only; never admits a late ordinary deletion response. */
  retiredDeletionReceipt(
    id: string,
    epoch: number,
    operationId: string,
    generation: string,
    completionId: string,
  ): void;
  supersede(epoch: number, reason: string): void;
  /** The slot family's committed entry, which a copy slot's next generation replaces. */
  entryPin(): VaultSecretPin | null;
}

/** The slot a storage journals; `copy` marks an ADR 7 copy slot. */
export interface MigrationStorageSlot {
  readonly id: string;
  readonly copy: boolean;
  /** Tells the live write path a superseded import can never land. */
  readonly forgetImport?: (family: string, idempotencyKey: string) => void;
}
const COPILOT: MigrationStorageSlot = {
  id: COPILOT_MIGRATION_SLOT,
  copy: false,
};

/** Inert trusted repository seam. No session, recipient, source writer or production composition. */
export function createMigrationStorage(
  store: VaultStore,
  keys: VaultSubkeys,
  slot: MigrationStorageSlot = COPILOT,
): MigrationStorage {
  const family = slot.id;
  const copilot = family === COPILOT_MIGRATION_SLOT;
  if (copilot && slot.copy) throw new Error('Copilot is not a copy slot.');
  const prefix = migrationImportPrefix(family);
  // Copilot's journal row and update shape stay exactly as before.
  const row = copilot ? undefined : family;
  const copyFlag = slot.copy ? ({ copy: true } as const) : {};
  function load(): {
    readonly stored: string | null;
    readonly journal: MigrationJournal;
  } {
    assertVaultSubkeysHeld(keys);
    if (store.header?.vaultId !== keys.vaultId) return invalidMigration();
    const stored = store.readMigrationJournal(row);
    const journal: MigrationJournal =
      stored === null
        ? {
            version: 1,
            vaultId: keys.vaultId,
            revision: 0,
            head: { epoch: 0, attemptId: null, authority: 'cleared' },
            attempts: [],
          }
        : decodeMigrationJournal(keys, stored, family);
    const intents = store.listIntents();
    for (const intent of intents) {
      // The store reserves an import prefix only within its own family, so
      // another family's ordinary put may reuse it; it never binds here.
      if (intent.family !== family || !intent.idempotencyKey.startsWith(prefix))
        continue;
      const attempt = journal.attempts.find(
        (item) => importKey(item.id) === intent.idempotencyKey,
      );
      if (
        !attempt ||
        intent.kind !== 'put' ||
        (intent.expectedRevision !== null && !slot.copy) ||
        intent.entryId !== attempt.destination?.entryId
      )
        return invalidMigration();
    }
    for (const attempt of journal.attempts) {
      if (attempt.destination === null) continue;
      const intent = intents.find(
        (item) =>
          item.family === family &&
          item.idempotencyKey === importKey(attempt.id),
      );
      if (
        (!intent && !retiredCopy(attempt)) ||
        (intent &&
          attempt.destination.importRevision !== null &&
          (intent.state !== 'committed' ||
            intent.outcomeRevision !== attempt.destination.importRevision ||
            attempt.destination.importRevision !== importRevision(intent)))
      )
        return invalidMigration();
    }
    return { stored, journal };
  }
  function importKey(id: string): string {
    return `${prefix}${id}`;
  }
  /** The revision an import commits at: a create at 0, a copy replace one past its base. */
  function importRevision(intent: {
    readonly expectedRevision: number | null;
  }): number {
    return intent.expectedRevision === null ? 0 : intent.expectedRevision + 1;
  }
  /** A copy generation superseded before its import landed; prepare removed its intent. */
  function retiredCopy(attempt: MigrationAttempt): boolean {
    return (
      slot.copy &&
      attempt.disposition === 'cancelled' &&
      attempt.destination?.importRevision === null
    );
  }
  function update(
    stored: string | null,
    journal: MigrationJournal,
    retire?: number,
  ): VaultMigrationUpdate {
    return {
      expected: stored,
      next: encodeMigrationJournal(
        keys,
        { ...journal, revision: journal.revision + 1 },
        family,
      ),
      ...(row === undefined ? {} : { slot: row }),
      ...copyFlag,
      ...(retire === undefined ? {} : { retire }),
    };
  }
  function write(
    stored: string | null,
    journal: MigrationJournal,
    retire?: number,
  ): void {
    const result = store.writeMigrationJournal(update(stored, journal, retire));
    if (result.kind !== 'written')
      throw new Error(`Migration write ${result.kind}. Reopen and reconcile.`);
  }
  function current(
    journal: MigrationJournal,
    id: string,
    epoch: number,
  ): MigrationAttempt {
    const attempt = journal.attempts.find((item) => item.id === id);
    if (
      !attempt ||
      attempt.epoch !== epoch ||
      journal.head.epoch !== epoch ||
      journal.head.attemptId !== id ||
      attempt.disposition === 'cancelled'
    )
      throw new Error('Migration attempt is not current.');
    return attempt;
  }
  function replace(
    journal: MigrationJournal,
    attempt: MigrationAttempt,
  ): MigrationJournal {
    return {
      ...journal,
      attempts: journal.attempts.map((item) =>
        item.id === attempt.id ? attempt : item,
      ),
    };
  }
  function outcome(
    attempt: MigrationAttempt,
    exact = false,
  ): MigrationImportOutcome {
    if (!exact && attempt.disposition === 'cancelled')
      return { kind: 'retired' };
    if (attempt.destination === null) return { kind: 'not_accepted' };
    const intent = store.findIntent(family, importKey(attempt.id));
    if (!intent && retiredCopy(attempt)) return { kind: 'retired' };
    if (!intent || intent.entryId !== attempt.destination.entryId)
      return invalidMigration();
    if (store.isIntentRunning(intent.sequence)) return { kind: 'unresolved' };
    const lineage = store
      .listIntents()
      .filter((item) => item.entryId === intent.entryId);
    if (lineage.some((item) => item.kind === 'delete'))
      return { kind: 'retired' };
    if (intent.state === 'pending') {
      const entry = store.readEntry(intent.entryId);
      // A copy replace that never landed leaves the entry at its base revision.
      if (
        entry !== null &&
        (intent.expectedRevision === null ||
          entry.family !== family ||
          entry.revision !== intent.expectedRevision)
      )
        return invalidMigration();
      return { kind: 'not_committed', entryId: intent.entryId };
    }
    const imported = importRevision(intent);
    if (intent.outcomeRevision !== imported) return invalidMigration();
    if (lineage.some((item) => store.isIntentRunning(item.sequence)))
      return { kind: 'unresolved' };
    const entries = store
      .listEntries()
      .filter((item) => item.family === family);
    if (entries.length !== 1 || entries[0]?.entryId !== intent.entryId)
      return invalidMigration();
    const entry = entries[0];
    const pin = {
      ref: { vaultId: keys.vaultId, entryId: entry.entryId },
      revision: entry.revision,
    };
    if (
      verifyVaultSecret(keys, { ...entry, vaultId: keys.vaultId }, entry.sealed)
        .kind !== 'verified'
    )
      return invalidMigration();
    const successors = lineage
      .filter(
        (item) => item.state === 'committed' && item.sequence > intent.sequence,
      )
      .sort((a, b) => a.sequence - b.sequence);
    let revision = imported;
    for (const successor of successors) {
      if (
        successor.family !== family ||
        successor.kind !== 'put' ||
        successor.expectedRevision !== revision ||
        successor.outcomeRevision !== revision + 1
      )
        return invalidMigration();
      revision += 1;
    }
    if (revision !== entry.revision) return invalidMigration();
    if (
      exact &&
      !verifyCommittedReceipt(
        keys,
        entry,
        successors[successors.length - 1] ?? intent,
      )
    )
      return invalidMigration();
    if (
      lineage.some((item) =>
        isLiveMigrationIntent(
          item,
          lineage,
          (sequence) => store.isIntentRunning(sequence),
          {
            entryId: intent.entryId,
            importSequence: intent.sequence,
            revision,
          },
        ),
      )
    )
      return { kind: 'unresolved' };
    return {
      kind: 'committed',
      pin,
      successorKeys: successors.map((item) => item.idempotencyKey),
    };
  }
  function entryPin(): VaultSecretPin | null {
    const entries = store
      .listEntries()
      .filter((item) => item.family === family);
    if (entries.length > 1) return invalidMigration();
    const entry = entries[0];
    return entry
      ? {
          ref: { vaultId: keys.vaultId, entryId: entry.entryId },
          revision: entry.revision,
        }
      : null;
  }
  /** The entry's current bytes are this slot's own committed import or replace. */
  function ownsCurrent(
    journal: MigrationJournal,
    entry: { readonly entryId: string; readonly revision: number },
  ): boolean {
    const latest = store
      .listIntents()
      .filter(
        (item) =>
          item.entryId === entry.entryId &&
          item.kind === 'put' &&
          item.state === 'committed',
      )
      .sort((a, b) => b.sequence - a.sequence)[0];
    return (
      latest !== undefined &&
      latest.family === family &&
      latest.outcomeRevision === entry.revision &&
      journal.attempts.some(
        (item) =>
          importKey(item.id) === latest.idempotencyKey &&
          item.destination?.entryId === entry.entryId,
      )
    );
  }
  function committedImportRevision(attempt: MigrationAttempt): number {
    const intent = store.findIntent(family, importKey(attempt.id));
    if (!intent) return invalidMigration();
    return importRevision(intent);
  }
  return {
    read(): MigrationJournal {
      return load().journal;
    },
    importKey,
    prepare(identityInput: MigrationIdentity, epoch: number): MigrationAttempt {
      const identity = migrationIdentity(identityInput, family);
      const { stored, journal } = load();
      // A copy slot's new source generation supersedes the current attempt in
      // the same epoch, once that attempt has settled (ADR 7).
      const previous = journal.attempts.find(
        (item) => item.id === journal.head.attemptId,
      );
      const supersedes =
        slot.copy &&
        previous !== undefined &&
        previous.epoch === epoch &&
        previous.disposition !== 'accepted';
      if (
        !Number.isSafeInteger(epoch) ||
        epoch < journal.head.epoch ||
        (journal.head.attemptId !== null && !supersedes) ||
        journal.attempts.some(
          (item) => JSON.stringify(item.identity) === JSON.stringify(identity),
        )
      )
        throw new Error('Migration generation is not eligible.');
      const entries = store
        .listEntries()
        .filter((item) => item.family === family);
      // Only an entry whose current bytes this slot wrote may stay behind,
      // even when the latest superseded generation never imported.
      const replaceable =
        supersedes &&
        entries.length === 1 &&
        entries[0] !== undefined &&
        ownsCurrent(journal, entries[0]);
      // The superseded generation's stopped import is removed in the same
      // write, so it can never land over this one.
      const stopped =
        supersedes && previous?.destination
          ? store.findIntent(family, importKey(previous.id))
          : null;
      const retire =
        stopped?.state === 'pending' && !store.isIntentRunning(stopped.sequence)
          ? stopped.sequence
          : undefined;
      if (
        (entries.length > 0 && !replaceable) ||
        store
          .listIntents()
          .some(
            (item, _index, intents) =>
              item.family === family &&
              item.sequence !== retire &&
              isLiveMigrationIntent(item, intents, (sequence) =>
                store.isIntentRunning(sequence),
              ),
          )
      )
        throw new Error('Migration destination is not empty.');
      const attempt: MigrationAttempt = {
        id: randomUUID(),
        identity,
        epoch,
        state: 'not_started',
        disposition: 'prepared',
        destination: null,
        use: null,
        deletion: null,
        cancellationReason: null,
      };
      write(
        stored,
        {
          ...journal,
          head: { epoch, attemptId: attempt.id, authority: 'fenced' },
          attempts: [
            ...journal.attempts.map((item) =>
              supersedes && item.id === previous?.id
                ? {
                    ...item,
                    disposition: 'cancelled' as const,
                    // build-superseded only for another build's attempt that
                    // never committed (CAN-9055 Q9); a new generation over a
                    // committed copy is a generation supersede.
                    cancellationReason:
                      item.identity.build !== identity.build &&
                      item.state === 'not_started'
                        ? 'build-superseded'
                        : 'generation-superseded',
                  }
                : item,
            ),
            attempt,
          ],
        },
        retire,
      );
      // Retired here, or its intent never landed (then its bind rolled back
      // too); a lost intent is never rewritten, so that put can never land.
      if (supersedes && previous && (retire !== undefined || stopped === null))
        slot.forgetImport?.(family, importKey(previous.id));
      return attempt;
    },
    /** Called only at the repository's mint/intent seam, before any await. */
    bindIntent(draft: VaultIntentDraft): VaultMigrationUpdate | undefined {
      if (draft.family !== family || !draft.idempotencyKey.startsWith(prefix))
        return undefined;
      const { stored, journal } = load();
      const attempt = current(
        journal,
        draft.idempotencyKey.slice(prefix.length),
        journal.head.epoch,
      );
      // A copy replace names the family's one entry at its current revision,
      // and only when this slot wrote that revision's bytes.
      const pin = slot.copy ? entryPin() : null;
      const admissible =
        draft.expectedRevision === null
          ? pin === null
          : pin !== null &&
            draft.entryId === pin.ref.entryId &&
            draft.expectedRevision === pin.revision &&
            ownsCurrent(journal, {
              entryId: pin.ref.entryId,
              revision: pin.revision,
            });
      if (
        draft.kind !== 'put' ||
        draft.family !== family ||
        !admissible ||
        attempt.disposition !== 'prepared' ||
        journal.head.authority !== 'fenced'
      )
        throw new Error('Migration import is not admissible.');
      return update(
        stored,
        replace(journal, {
          ...attempt,
          disposition: 'accepted',
          destination: { entryId: draft.entryId, importRevision: null },
        }),
      );
    },
    resolve(id: string): MigrationImportOutcome {
      const { journal } = load();
      const attempt = journal.attempts.find((item) => item.id === id);
      return attempt ? outcome(attempt) : invalidMigration();
    },
    resolveExact(id: string): MigrationImportOutcome {
      const attempt = load().journal.attempts.find((item) => item.id === id);
      return attempt ? outcome(attempt, true) : invalidMigration();
    },
    reconcile(id: string, epoch: number): MigrationImportOutcome {
      const { stored, journal } = load();
      const attempt = current(journal, id, epoch);
      const result = outcome(attempt);
      if (result.kind === 'committed' && attempt.state === 'not_started') {
        write(
          stored,
          replace(journal, {
            ...attempt,
            disposition: 'committed',
            state: 'imported_unverified',
            destination: {
              entryId: result.pin.ref.entryId,
              importRevision: committedImportRevision(attempt),
            },
          }),
        );
      } else if (
        result.kind === 'not_committed' &&
        attempt.disposition === 'accepted'
      ) {
        write(
          stored,
          replace(journal, { ...attempt, disposition: 'not_committed' }),
        );
      }
      return result;
    },
    select(id: string, epoch: number): void {
      const { stored, journal } = load();
      const attempt = current(journal, id, epoch);
      if (
        attempt.state === 'not_started' ||
        outcome(attempt).kind !== 'committed'
      )
        throw new Error('Migration import is not committed.');
      // Recovery runs on every start; a done slot's journal stays as it is.
      if (journal.head.authority === 'vault') return;
      write(stored, {
        ...journal,
        head: { ...journal.head, authority: 'vault' },
      });
    },
    recordUse(id: string, epoch: number, input: MigrationUseReceipt): void {
      const receipt = migrationUse(input);
      const { stored, journal } = load();
      const attempt = current(journal, id, epoch);
      const result = outcome(attempt);
      if (
        journal.head.authority !== 'vault' ||
        attempt.state !== 'imported_unverified' ||
        result.kind !== 'committed' ||
        JSON.stringify(receipt.pin) !== JSON.stringify(result.pin) ||
        JSON.stringify(receipt.successorKeys) !==
          JSON.stringify(result.successorKeys)
      )
        throw new Error('Migration use is not committed-lineage evidence.');
      write(
        stored,
        replace(journal, { ...attempt, state: 'verified', use: receipt }),
      );
    },
    authorizeDeletion(id: string, epoch: number, operationId: string): void {
      // A copy slot's legacy source stays in use; it is never deleted (ADR 7).
      if (slot.copy) throw new Error('Migration deletion is not authorized.');
      const { stored, journal } = load();
      const attempt = current(journal, id, epoch);
      if (
        attempt.state !== 'verified' ||
        attempt.deletion !== null ||
        journal.head.authority !== 'vault' ||
        outcome(attempt).kind !== 'committed'
      )
        throw new Error('Migration deletion is not authorized.');
      write(
        stored,
        replace(journal, {
          ...attempt,
          deletion: {
            id: operationId,
            generation: attempt.identity.generation,
            phase: 'authorized',
            completionId: null,
          },
        }),
      );
    },
    deletionReceipt(
      id: string,
      epoch: number,
      operationId: string,
      generation: string,
      completionId: string | null,
    ): void {
      const { stored, journal } = load();
      const attempt = current(journal, id, epoch);
      const deletion = attempt.deletion;
      if (
        !deletion ||
        deletion.id !== operationId ||
        deletion.generation !== generation ||
        attempt.state !== 'verified' ||
        (completionId !== null && deletion.phase !== 'submitted')
      )
        throw new Error('Migration deletion receipt does not match.');
      write(
        stored,
        replace(journal, {
          ...attempt,
          state: completionId === null ? 'verified' : 'legacy_deleted',
          deletion: {
            ...deletion,
            phase: completionId === null ? 'submitted' : 'completed',
            completionId,
          },
        }),
      );
    },
    retiredDeletionReceipt(
      id,
      epoch,
      operationId,
      generation,
      completionId,
    ): void {
      const { stored, journal } = load();
      const attempt = journal.attempts.find(
        (a) => a.id === id && a.epoch === epoch,
      );
      const deletion = attempt?.deletion;
      if (
        !attempt ||
        attempt.disposition !== 'cancelled' ||
        !completionId ||
        journal.head.epoch <= epoch ||
        !deletion ||
        deletion.id !== operationId ||
        deletion.generation !== generation ||
        deletion.phase !== 'submitted' ||
        attempt.state !== 'verified'
      )
        throw new Error('Retired cleanup receipt does not match.');
      write(
        stored,
        replace(journal, {
          ...attempt,
          state: 'legacy_deleted',
          deletion: { ...deletion, phase: 'completed', completionId },
        }),
      );
    },
    entryPin,
    supersede(epoch: number, reason: string): void {
      const { stored, journal } = load();
      if (!Number.isSafeInteger(epoch) || epoch <= journal.head.epoch)
        throw new Error('Migration epoch must advance.');
      write(stored, {
        ...journal,
        head: { epoch, attemptId: null, authority: 'cleared' },
        attempts: journal.attempts.map((item) =>
          item.id === journal.head.attemptId && item.state !== 'legacy_deleted'
            ? { ...item, disposition: 'cancelled', cancellationReason: reason }
            : item,
        ),
      });
    },
  };
}
