import { createHmac, timingSafeEqual } from 'node:crypto';
import { VaultSecretPinSchema } from '@canopy/protocol/canopy-core';
import type { VaultSecretPin } from '../../../vault/contracts';
import { isWellFormedText } from './canonical-encoding';
import {
  vaultMigrationSnapshotRecord,
  type VaultMigrationUpdate,
  type VaultStore,
} from './store';
import type { VaultIntentDraft, VaultStoredIntent } from './store-records';
import {
  isVaultSubkeysHeld,
  withVaultSubkey,
  type VaultSubkeys,
} from './vault-keys';

/*
 * A family's custody record (CAN-10265 CF-0b, r6 §6 C′, q-15 "a"): one CAS'd
 * record per family in its `slot_migration_v1:<family>` journal row (CAN-8407),
 * committed in the same store transaction as the family's put or delete
 * intent. It holds the custody, its fence, and the put intent that wrote it
 * (the only one whose entry commit it admits) and whether a seed or a set
 * made that put. A delete or clear where there is no record leaves a fixed
 * marker instead ({@link VAULT_FAMILY_CLEARED}). It keeps no use receipt: q-16
 * "b" drops the use check for every family, whose custody-switch leg
 * (CAN-4736 for the PAT) deletes the legacy file, with no backup, once its
 * migration works. A deletion state would be a new codec version, which this
 * build reads as unavailable.
 */

export type VaultFamilyCustody = 'mirror' | 'owned';

export interface VaultFamilyCustodyFence {
  readonly source: { readonly brandId: string; readonly build: string };
  /** The entry revision the bound put commits. */
  readonly pin: VaultSecretPin;
  readonly legacyGeneration: string;
}

export interface VaultFamilyCustodyRecord {
  readonly version: 1;
  readonly vaultId: string;
  readonly family: string;
  /** One past the record it replaced; the first record is 1. */
  readonly revision: number;
  readonly custody: VaultFamilyCustody;
  readonly fence: VaultFamilyCustodyFence;
  /**
   * The idempotency key of the put whose intent wrote this record: only that
   * intent commits the pin, so a retried older intent at the same revision
   * never does.
   */
  readonly intent: string;
  /**
   * Which write wrote it: a seed may replace only a seed's own failed
   * create, never the placeholder a failed set left.
   */
  readonly by: VaultFamilyCustodyWriter;
}

export type VaultFamilyCustodyWriter = 'seed' | 'set';

/**
 * What a clear or delete leaves where there was no record (q-6): never a
 * custody record, so it authorizes nothing and reads as no record. It only
 * tells a create-only seed the family was cleared; forging it can block a
 * seed, as deleting the entry already could.
 */
export const VAULT_FAMILY_CLEARED = 'cleared';

export type VaultFamilyJournalRead =
  /** `stored` is the raw record, the value every bound write CASes on. */
  | {
      readonly kind: 'read';
      readonly stored: string | null;
      readonly record: VaultFamilyCustodyRecord | null;
    }
  /** A record exists, but the vault key is not held to verify it. */
  | { readonly kind: 'locked'; readonly stored: string };

export type VaultFamilyJournalBinding =
  | {
      readonly kind: 'put';
      readonly expected: string | null;
      readonly custody: VaultFamilyCustody;
      readonly source: VaultFamilyCustodyFence['source'];
      readonly legacyGeneration: string;
      readonly by: VaultFamilyCustodyWriter;
    }
  /**
   * A delete fences on the CAS itself and keeps the record, or writes the
   * cleared marker where there was none, so the family never reads unwritten.
   */
  | { readonly kind: 'delete'; readonly expected: string | null };

/**
 * The `legacyGeneration` an owned family's own save binds (CAN-10610): never
 * hex, so it never equals a legacy file's SHA-256 generation. Stable.
 */
export const VAULT_FAMILY_OWNED_PUT_GENERATION = 'owned-put';

export interface VaultFamilyJournal {
  readonly family: string;
  /**
   * Throws {@link VaultFamilyCustodyError} when the record or its format
   * marker is missing, unknown or malformed, or the record fails its MAC.
   */
  read(): VaultFamilyJournalRead;
  /** {@link read} of a value {@link readStored} returned, so both name one record. */
  decode(stored: string | null): VaultFamilyJournalRead;
  /**
   * The raw rows as a CAS value, unverified: a delete's CAS needs no key, and
   * a malformed marker still yields one, so clear and set can replace it.
   */
  readStored(): string | null;
  /**
   * A clear with nothing left to delete: true only while the rows are still
   * `expected`, writing {@link VAULT_FAMILY_CLEARED} where they were absent;
   * false when a write moved them first. Needs no key.
   */
  markCleared(expected: string | null): boolean;
  /**
   * Binds the put or delete `write` makes under `idempotencyKey`: its intent
   * commits only while the record is still `binding.expected`, and a put's
   * commits the record naming its pin in the same transaction.
   */
  bind<T>(
    idempotencyKey: string,
    binding: VaultFamilyJournalBinding,
    write: () => Promise<T>,
  ): Promise<T>;
  /**
   * The write path's seam, called synchronously inside put and delete. Every
   * write of the family must be bound; an unbound one throws, so it is
   * refused before acceptance.
   */
  bindIntent(
    this: void,
    draft: VaultIntentDraft,
  ): VaultMigrationUpdate | undefined;
  /**
   * The commit seam, run inside each entry commit's transaction: a put of
   * this family commits only the pin its record names, under the intent that
   * wrote it. Any other family's commit is admitted.
   */
  admitsCommit(
    this: void,
    intent: VaultStoredIntent,
    revision: number,
  ): boolean;
}

export class VaultFamilyCustodyError extends Error {
  constructor() {
    super('Family custody metadata is unavailable.');
  }
}

function invalid(): never {
  throw new VaultFamilyCustodyError();
}
function object(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.prototype.hasOwnProperty.call(value, key))
  )
    return invalid();
  return Object.fromEntries(Object.entries(value));
}
function text(value: unknown, max = 4096): string {
  if (!isWellFormedText(value) || !value.trim() || value.length > max)
    return invalid();
  return value;
}

/** Validates a record for one vault and family; anything else is invalid. */
export function vaultFamilyCustodyRecord(
  value: unknown,
  vaultId: string,
  family: string,
): VaultFamilyCustodyRecord {
  const row = object(value, [
    'version',
    'vaultId',
    'family',
    'revision',
    'custody',
    'fence',
    'intent',
    'by',
  ]);
  const fence = object(row.fence, ['source', 'pin', 'legacyGeneration']);
  const source = object(fence.source, ['brandId', 'build']);
  const pin = VaultSecretPinSchema.safeParse(fence.pin);
  const intent = row.intent;
  if (
    // The put path's idempotency key bounds.
    !isWellFormedText(intent) ||
    intent.length < 1 ||
    intent.length > 512 ||
    row.version !== 1 ||
    row.vaultId !== vaultId ||
    row.family !== family ||
    typeof row.revision !== 'number' ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    (row.custody !== 'mirror' && row.custody !== 'owned') ||
    (row.by !== 'seed' && row.by !== 'set') ||
    !pin.success ||
    pin.data.ref.vaultId !== vaultId
  )
    return invalid();
  return {
    version: 1,
    vaultId,
    family,
    revision: row.revision,
    custody: row.custody,
    by: row.by,
    fence: {
      source: {
        brandId: text(source.brandId, 256),
        build: text(source.build, 256),
      },
      pin: pin.data,
      legacyGeneration: text(fence.legacyGeneration),
    },
    intent,
  };
}

function mac(keys: VaultSubkeys, payload: string, family: string): Buffer {
  // Its own domain: a custody record never authenticates as a migration journal.
  const domain = `canopy/vault/family-custody/v1\0${family}\0`;
  return withVaultSubkey(keys, 'receipt', (key) =>
    createHmac('sha256', key).update(domain).update(payload, 'utf8').digest(),
  );
}

export function encodeVaultFamilyCustody(
  keys: VaultSubkeys,
  record: VaultFamilyCustodyRecord,
): string {
  const payload = JSON.stringify(
    vaultFamilyCustodyRecord(record, keys.vaultId, record.family),
  );
  return JSON.stringify({
    payload,
    mac: mac(keys, payload, record.family).toString('hex'),
  });
}

export function decodeVaultFamilyCustody(
  keys: VaultSubkeys,
  stored: string,
  family: string,
): VaultFamilyCustodyRecord {
  if (stored.length > 65_536) return invalid();
  try {
    const envelope = object(JSON.parse(stored), ['payload', 'mac']);
    if (
      typeof envelope.payload !== 'string' ||
      typeof envelope.mac !== 'string' ||
      !/^[0-9a-f]{64}$/.test(envelope.mac) ||
      !timingSafeEqual(
        mac(keys, envelope.payload, family),
        Buffer.from(envelope.mac, 'hex'),
      )
    )
      return invalid();
    return vaultFamilyCustodyRecord(
      JSON.parse(envelope.payload),
      keys.vaultId,
      family,
    );
  } catch {
    return invalid();
  }
}

/** Trusted composition only: the family's custody journal over the store. */
export function createVaultFamilyJournal(
  store: VaultStore,
  family: string,
  keys: () => VaultSubkeys | null,
): VaultFamilyJournal {
  const bindings = new Map<string, VaultFamilyJournalBinding>();
  function heldKeys(): VaultSubkeys | null {
    const held = keys();
    return held !== null &&
      isVaultSubkeysHeld(held) &&
      held.vaultId === store.header?.vaultId
      ? held
      : null;
  }
  /**
   * Reopens a store an uncertain commit faulted first, as the write path's
   * own recovery would, so set and clear are not refused until a restart.
   */
  function snapshot(): string | null {
    if (store.state === 'faulted') store.reopen();
    return store.readMigrationSnapshot(family);
  }
  function decode(stored: string | null): VaultFamilyJournalRead {
    if (stored === null || stored === VAULT_FAMILY_CLEARED)
      return { kind: 'read', stored, record: null };
    // A malformed or unknown format marker is unavailable, key or not.
    const record = vaultMigrationSnapshotRecord(stored);
    if (record === null) return invalid();
    const held = heldKeys();
    if (held === null) return { kind: 'locked', stored };
    return {
      kind: 'read',
      stored,
      record: decodeVaultFamilyCustody(held, record, family),
    };
  }
  return {
    family,
    read: () => decode(snapshot()),
    decode,
    readStored: snapshot,
    // An unchanged record is only compared: a no-op transaction can still
    // fail on a busy or faulting store and refuse a clear that changed nothing.
    markCleared: (expected) =>
      expected === null
        ? store.writeMigrationJournal({
            expected,
            next: VAULT_FAMILY_CLEARED,
            slot: family,
            custody: true,
          }).kind === 'written'
        : snapshot() === expected,
    async bind(idempotencyKey, binding, write) {
      if (bindings.has(idempotencyKey))
        throw new Error('A custody binding is already staged for this key.');
      bindings.set(idempotencyKey, binding);
      try {
        return await write();
      } finally {
        bindings.delete(idempotencyKey);
      }
    },
    bindIntent(draft) {
      if (draft.family !== family) return undefined;
      const binding = bindings.get(draft.idempotencyKey);
      if (binding === undefined || binding.kind !== draft.kind)
        return invalid();
      const stored = store.readMigrationSnapshot(family);
      if (stored !== binding.expected) return invalid();
      if (binding.kind === 'delete')
        return {
          expected: stored,
          next: stored ?? VAULT_FAMILY_CLEARED,
          slot: family,
          custody: true,
        };
      const held = heldKeys();
      if (held === null) return invalid();
      // The authority decides whether to replace a record it can't read; the
      // raw-bytes CAS still fences it, and the count restarts.
      let previous: VaultFamilyCustodyRecord | null = null;
      const record =
        stored === null ? null : vaultMigrationSnapshotRecord(stored);
      if (record !== null)
        try {
          previous = decodeVaultFamilyCustody(held, record, family);
        } catch (error) {
          if (!(error instanceof VaultFamilyCustodyError)) throw error;
        }
      const next = encodeVaultFamilyCustody(held, {
        version: 1,
        vaultId: held.vaultId,
        family,
        revision: (previous?.revision ?? 0) + 1,
        custody: binding.custody,
        by: binding.by,
        fence: {
          source: {
            brandId: binding.source.brandId,
            build: binding.source.build,
          },
          pin: {
            ref: { vaultId: held.vaultId, entryId: draft.entryId },
            revision:
              draft.expectedRevision === null ? 0 : draft.expectedRevision + 1,
          },
          legacyGeneration: binding.legacyGeneration,
        },
        intent: draft.idempotencyKey,
      });
      return { expected: stored, next, slot: family, custody: true };
    },
    admitsCommit(intent, revision) {
      if (intent.family !== family) return true;
      const held = heldKeys();
      const stored = store.readMigrationSnapshot(family);
      const record =
        stored === null ? null : vaultMigrationSnapshotRecord(stored);
      if (held === null || record === null) return false;
      try {
        const named = decodeVaultFamilyCustody(held, record, family);
        return (
          named.intent === intent.idempotencyKey &&
          named.fence.pin.ref.entryId === intent.entryId &&
          named.fence.pin.revision === revision
        );
      } catch {
        return false;
      }
    },
  };
}
