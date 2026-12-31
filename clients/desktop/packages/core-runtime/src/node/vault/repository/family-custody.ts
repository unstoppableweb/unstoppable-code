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

export type VaultFamilyCustody = 'mirror' | 'owned';

export interface VaultFamilyCustodyFence {
  readonly source: { readonly brandId: string; readonly build: string };
  readonly pin: VaultSecretPin;
  readonly legacyGeneration: string;
}

export interface VaultFamilyCustodyRecord {
  readonly version: 1;
  readonly vaultId: string;
  readonly family: string;
  readonly revision: number;
  readonly custody: VaultFamilyCustody;
  readonly fence: VaultFamilyCustodyFence;
  readonly intent: string;
  readonly by: VaultFamilyCustodyWriter;
}

export type VaultFamilyCustodyWriter = 'seed' | 'set';

export const VAULT_FAMILY_CLEARED = 'cleared';

export type VaultFamilyJournalRead =
  | {
      readonly kind: 'read';
      readonly stored: string | null;
      readonly record: VaultFamilyCustodyRecord | null;
    }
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
  | { readonly kind: 'delete'; readonly expected: string | null };

export const VAULT_FAMILY_OWNED_PUT_GENERATION = 'owned-put';

export interface VaultFamilyJournal {
  readonly family: string;
  read(): VaultFamilyJournalRead;
  decode(stored: string | null): VaultFamilyJournalRead;
  readStored(): string | null;
  markCleared(expected: string | null): boolean;
  bind<T>(
    idempotencyKey: string,
    binding: VaultFamilyJournalBinding,
    write: () => Promise<T>,
  ): Promise<T>;
  bindIntent(
    this: void,
    draft: VaultIntentDraft,
  ): VaultMigrationUpdate | undefined;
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
  function snapshot(): string | null {
    if (store.state === 'faulted') store.reopen();
    return store.readMigrationSnapshot(family);
  }
  function decode(stored: string | null): VaultFamilyJournalRead {
    if (stored === null || stored === VAULT_FAMILY_CLEARED)
      return { kind: 'read', stored, record: null };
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
