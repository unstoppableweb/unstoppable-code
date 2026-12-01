import type {
  MemoryHolder,
  MemoryRevisionKind,
  MemoryRevisionRecord,
} from '@canopy/protocol/memory-sync';
import type {
  MemoryHolderKind as DbMemoryHolderKind,
  MemoryRevisionKind as DbMemoryRevisionKind,
  Prisma,
} from '../../../generated/client';

export const MEMORY_REVISION_RECORD_SELECT = {
  id: true,
  revision: true,
  commitExternalId: true,
  kind: true,
  holderKind: true,
  holderDeviceId: true,
  holderLabel: true,
  holderWorkerId: true,
  modelId: true,
  modelProvider: true,
  thinkingLevel: true,
  promptVersion: true,
  packageVersion: true,
  inputHash: true,
  restoredFromRevision: true,
  consumedNoteCount: true,
  changedPaths: true,
  committedAt: true,
} satisfies Prisma.MemoryRevisionSelect;

export type MemoryRevisionRecordRow = Prisma.MemoryRevisionGetPayload<{
  select: typeof MEMORY_REVISION_RECORD_SELECT;
}>;

export const DB_REVISION_KIND: Readonly<
  Record<MemoryRevisionKind, DbMemoryRevisionKind>
> = {
  consolidation: 'CONSOLIDATION',
  manual_edit: 'MANUAL_EDIT',
  restore: 'RESTORE',
  import: 'IMPORT',
  merge: 'MERGE',
  migration: 'MIGRATION',
};

const WIRE_REVISION_KIND: Readonly<
  Record<DbMemoryRevisionKind, MemoryRevisionKind>
> = {
  CONSOLIDATION: 'consolidation',
  MANUAL_EDIT: 'manual_edit',
  RESTORE: 'restore',
  IMPORT: 'import',
  MERGE: 'merge',
  MIGRATION: 'migration',
};

/** The holder columns a revision or lease row stores. */
export interface MemoryHolderColumns {
  readonly holderKind: DbMemoryHolderKind;
  readonly holderDeviceId: string | null;
  readonly holderLabel: string | null;
  readonly holderWorkerId: string | null;
}

export function memoryHolderColumns(holder: MemoryHolder): MemoryHolderColumns {
  switch (holder.kind) {
    case 'desktop':
      return {
        holderKind: 'DESKTOP',
        holderDeviceId: holder.deviceId,
        holderLabel: holder.deviceLabel,
        holderWorkerId: null,
      };
    case 'cloud':
      return {
        holderKind: 'CLOUD',
        holderDeviceId: null,
        holderLabel: null,
        holderWorkerId: holder.workerId,
      };
    case 'web':
      return {
        holderKind: 'WEB',
        holderDeviceId: null,
        holderLabel: null,
        holderWorkerId: null,
      };
  }
}

export function memoryHolder(columns: MemoryHolderColumns): MemoryHolder {
  switch (columns.holderKind) {
    case 'DESKTOP':
      if (columns.holderDeviceId === null || columns.holderLabel === null) {
        throw new Error('A desktop holder row has no device');
      }
      return {
        kind: 'desktop',
        deviceId: columns.holderDeviceId,
        deviceLabel: columns.holderLabel,
      };
    case 'CLOUD':
      if (columns.holderWorkerId === null) {
        throw new Error('A cloud holder row has no worker');
      }
      return { kind: 'cloud', workerId: columns.holderWorkerId };
    case 'WEB':
      return { kind: 'web' };
  }
}

export function memoryRevisionRecord(
  row: MemoryRevisionRecordRow,
): MemoryRevisionRecord {
  return {
    revision: row.revision,
    parentRevision: row.revision - 1,
    commitId: row.commitExternalId,
    kind: WIRE_REVISION_KIND[row.kind],
    committedAt: row.committedAt.toISOString(),
    holder: memoryHolder(row),
    model:
      row.modelId === null
        ? null
        : {
            modelId: row.modelId,
            ...(row.modelProvider === null
              ? {}
              : { provider: row.modelProvider }),
            ...(row.thinkingLevel === null
              ? {}
              : { thinkingLevel: row.thinkingLevel }),
          },
    promptVersion: row.promptVersion,
    consolidationPackageVersion: row.packageVersion,
    inputHash: row.inputHash,
    changedPaths: row.changedPaths,
    consumedNoteCount: row.consumedNoteCount,
    restoredFromRevision: row.restoredFromRevision,
  };
}
