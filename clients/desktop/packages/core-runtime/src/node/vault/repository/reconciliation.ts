import type { VaultStore } from './store';
import type { VaultStoredIntent } from './store-records';

export const VAULT_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export function pruneExpiredTombstones(
  store: VaultStore,
  now: Date,
): readonly string[] {
  const cutoff = now.getTime() - VAULT_TOMBSTONE_RETENTION_MS;
  const expired = store
    .listTombstones()
    .filter((tombstone) => Date.parse(tombstone.committedAt) <= cutoff)
    .map((tombstone) => tombstone.entryId);
  if (expired.length > 0) store.pruneTombstones(expired);
  return expired;
}

export function isSupersededCommit(
  put: VaultStoredIntent,
  intents: readonly VaultStoredIntent[],
): boolean {
  const { outcomeRevision } = put;
  return (
    put.kind === 'put' &&
    outcomeRevision !== null &&
    intents.some(
      (intent) =>
        intent.kind === 'delete' &&
        intent.entryId === put.entryId &&
        intent.sequence > put.sequence &&
        intent.expectedRevision !== null &&
        intent.expectedRevision < outcomeRevision,
    )
  );
}
