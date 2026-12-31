import type { VaultStoredIntent } from './store-records';

interface AuthenticatedMigrationLineage {
  readonly entryId: string;
  readonly importSequence: number;
  readonly revision: number;
}

export function isLiveMigrationIntent(
  intent: VaultStoredIntent,
  intents: readonly VaultStoredIntent[],
  isRunning: (sequence: number) => boolean,
  lineage?: AuthenticatedMigrationLineage,
): boolean {
  if (isRunning(intent.sequence)) return true;
  if (intent.state !== 'pending') return false;
  if (
    intents.some(
      (item) =>
        item.entryId === intent.entryId &&
        item.kind === 'delete' &&
        item.state === 'committed',
    )
  )
    return false;
  return (
    lineage === undefined ||
    lineage.entryId !== intent.entryId ||
    intent.family !== 'copilot-account' ||
    intent.kind !== 'put' ||
    intent.sequence <= lineage.importSequence ||
    intent.expectedRevision === null ||
    intent.expectedRevision >= lineage.revision
  );
}
