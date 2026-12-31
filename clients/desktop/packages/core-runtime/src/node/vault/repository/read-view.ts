import {
  VaultEntryMetadataSchema,
  VaultFamilySchema,
  VaultLabelSchema,
  VaultSecretRefSchema,
} from '@canopy/protocol/canopy-core';

import {
  readVaultSealedFields,
  type VaultSealedFields,
} from './authenticated-data';
import { isWellFormedText } from './canonical-encoding';
import { isSupersededCommit } from './reconciliation';
import type { VaultStore } from './store';
import type { VaultStoredEntry, VaultStoredIntent } from './store-records';

export type VaultEntryClosure = 'open' | 'put_pending' | 'delete_pending';

export interface VaultViewEntry {
  readonly entryId: string;
  readonly family: string;
  readonly revision: number;
  readonly label: string;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly record: VaultStoredEntry | null;
  readonly listed: boolean;
  closure: VaultEntryClosure;
  verification: 'verified' | 'corrupt' | null;
}

export interface VaultReadView {
  readonly vaultId: string;
  readonly entries: Map<string, VaultViewEntry>;
  readonly deleted: Set<string>;
  readonly intents: readonly VaultStoredIntent[];
}

export const VAULT_UNLABELED_ENTRY = 'Unlabeled entry';
const UNKNOWN_TIME = new Date(0).toISOString();
const EntryIdSchema = VaultSecretRefSchema.shape.entryId;
const TimestampSchema = VaultEntryMetadataSchema.shape.createdAt;
const ExpiresAtSchema = VaultEntryMetadataSchema.shape.expiresAt;

function isAddressable(entryId: string): boolean {
  return isWellFormedText(entryId) && EntryIdSchema.safeParse(entryId).success;
}

function isListable(family: string): boolean {
  return VaultFamilySchema.safeParse(family).success;
}

function timestamp(value: string): string {
  return TimestampSchema.safeParse(value).success ? value : UNKNOWN_TIME;
}

export function sealedFields(
  vaultId: string,
  record: VaultStoredEntry,
): VaultSealedFields {
  const { entryId, family, revision, expiresAt, label } = record;
  return { vaultId, entryId, family, revision, expiresAt, label };
}

export function committedEntry(
  vaultId: string,
  record: VaultStoredEntry,
): VaultViewEntry {
  const inBounds = readVaultSealedFields(sealedFields(vaultId, record));
  const label =
    isWellFormedText(record.label) &&
    VaultLabelSchema.safeParse(record.label).success
      ? record.label
      : VAULT_UNLABELED_ENTRY;
  return {
    entryId: record.entryId,
    family: record.family,
    revision: record.revision,
    label,
    expiresAt: ExpiresAtSchema.safeParse(record.expiresAt).success
      ? record.expiresAt
      : null,
    createdAt: timestamp(record.createdAt),
    updatedAt: timestamp(record.updatedAt),
    record,
    listed: isListable(record.family),
    closure: 'open',
    verification: inBounds === null ? 'corrupt' : null,
  };
}

function intentEntry(intent: VaultStoredIntent): VaultViewEntry {
  return {
    entryId: intent.entryId,
    family: intent.family,
    revision: intent.expectedRevision ?? 0,
    label: VAULT_UNLABELED_ENTRY,
    expiresAt: null,
    createdAt: timestamp(intent.recordedAt),
    updatedAt: timestamp(intent.recordedAt),
    record: null,
    listed: isListable(intent.family),
    closure: 'open',
    verification: null,
  };
}

function removedEntryIds(
  deleted: ReadonlySet<string>,
  intents: readonly VaultStoredIntent[],
): Set<string> {
  const removed = new Set(deleted);
  for (const intent of intents)
    if (intent.kind === 'delete' && intent.state === 'committed')
      removed.add(intent.entryId);
  return removed;
}

interface VouchedRevisions {
  readonly revisions: Set<number>;
  highest: number;
  consistent: boolean;
}

function committedPutRevisions(
  intents: readonly VaultStoredIntent[],
): Map<string, VouchedRevisions> {
  const vouched = new Map<string, VouchedRevisions>();
  for (const intent of intents) {
    const { outcomeRevision, expectedRevision } = intent;
    if (intent.kind !== 'put' || outcomeRevision === null) continue;
    const seen = vouched.get(intent.entryId) ?? {
      revisions: new Set<number>(),
      highest: outcomeRevision,
      consistent: true,
    };
    const successor = expectedRevision === null ? 0 : expectedRevision + 1;
    if (outcomeRevision !== successor || seen.revisions.has(outcomeRevision))
      seen.consistent = false;
    seen.revisions.add(outcomeRevision);
    seen.highest = Math.max(seen.highest, outcomeRevision);
    vouched.set(intent.entryId, seen);
  }
  return vouched;
}

function isBehindItsIntents(
  record: VaultStoredEntry,
  vouched: VouchedRevisions | undefined,
): boolean {
  return (
    vouched !== undefined &&
    (!vouched.consistent || record.revision < vouched.highest)
  );
}

export function isVaultEntryBehindItsIntents(
  entryId: string,
  record: VaultStoredEntry | null,
  intents: readonly VaultStoredIntent[],
): boolean {
  const vouched = committedPutRevisions(
    intents.filter((intent) => intent.entryId === entryId),
  ).get(entryId);
  return record === null
    ? vouched !== undefined
    : isBehindItsIntents(record, vouched);
}

function isSuperseded(
  intent: VaultStoredIntent,
  entry: VaultViewEntry | undefined,
  committed: VouchedRevisions | undefined,
): boolean {
  const revision = entry?.record?.revision;
  return (
    intent.kind === 'put' &&
    revision !== undefined &&
    committed?.revisions.has(revision) === true &&
    (intent.expectedRevision === null || revision > intent.expectedRevision)
  );
}

function withheldRevision(
  entry: VaultViewEntry,
  intent: VaultStoredIntent,
  intents: readonly VaultStoredIntent[],
): VaultViewEntry {
  const revision = entry.record?.revision;
  const { expectedRevision } = intent;
  if (
    intent.kind !== 'delete' ||
    expectedRevision === null ||
    revision === undefined ||
    revision <= expectedRevision
  )
    return entry;
  const superseded = intents.some(
    (put) =>
      put.entryId === intent.entryId &&
      put.outcomeRevision === revision &&
      isSupersededCommit(put, [intent]),
  );
  return superseded ? { ...entry, revision: expectedRevision } : entry;
}

function closeFor(entry: VaultViewEntry, intent: VaultStoredIntent): void {
  if (intent.kind === 'delete' || entry.closure === 'delete_pending')
    entry.closure = 'delete_pending';
  else entry.closure = 'put_pending';
}

export function replayVaultStore(
  store: VaultStore,
  vaultId: string,
): VaultReadView {
  const intents = store.listIntents();
  const deleted = new Set(
    store.listTombstones().map((tombstone) => tombstone.entryId),
  );
  const removed = removedEntryIds(deleted, intents);
  const committedRevisions = committedPutRevisions(intents);
  const entries = new Map<string, VaultViewEntry>();
  for (const record of store.listEntries()) {
    if (removed.has(record.entryId) || !isAddressable(record.entryId)) continue;
    const entry = committedEntry(vaultId, record);
    if (isBehindItsIntents(record, committedRevisions.get(record.entryId)))
      entry.closure = 'put_pending';
    entries.set(record.entryId, entry);
  }
  for (const intent of intents) {
    if (intent.state !== 'pending' || removed.has(intent.entryId)) continue;
    if (!isAddressable(intent.entryId)) continue;
    const committed = entries.get(intent.entryId);
    if (isSuperseded(intent, committed, committedRevisions.get(intent.entryId)))
      continue;
    const entry = withheldRevision(
      committed ?? intentEntry(intent),
      intent,
      intents,
    );
    closeFor(entry, intent);
    entries.set(intent.entryId, entry);
  }
  return { vaultId, entries, deleted, intents };
}
