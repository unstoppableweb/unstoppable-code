import {
  MemoryImportSourceSchema,
  MemoryNoteSourceSchema,
  type MemoryNote,
  type MemoryNoteRecord,
} from '@canopy/protocol/memory-sync';
import { z } from 'zod';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import type {
  MemoryNoteState as DbMemoryNoteState,
  Prisma,
} from '../../../generated/client';
import { openMemoryNote, sha256Hex } from './crypto';

/*
 * The note record a feed or snapshot returns, rebuilt from the stored row:
 * the body and metadata are decrypted and the content hash recomputed, so
 * the record matches what the device sent.
 */

const NoteMetaSchema = z.strictObject({
  source: MemoryNoteSourceSchema.nullable(),
  importSource: MemoryImportSourceSchema.nullable(),
});

export function memoryNoteMeta(
  note: Pick<MemoryNote, 'source' | 'importSource'>,
): string {
  return JSON.stringify({
    source: note.source,
    importSource: note.importSource ?? null,
  });
}

export const MEMORY_NOTE_RECORD_SELECT = {
  externalId: true,
  kind: true,
  state: true,
  fileKey: true,
  bodyEncrypted: true,
  metaEncrypted: true,
  keyVersion: true,
  deviceId: true,
  deviceLabel: true,
  originProjectId: true,
  originOrganizationId: true,
  supersedesExternalId: true,
  noteCreatedAt: true,
  noteModifiedAt: true,
  receivedAt: true,
  consumedInRevision: true,
  closedAt: true,
} satisfies Prisma.MemoryNoteSelect;

export type MemoryNoteRecordRow = Prisma.MemoryNoteGetPayload<{
  select: typeof MEMORY_NOTE_RECORD_SELECT;
}>;

const WIRE_NOTE_STATE: Readonly<
  Record<DbMemoryNoteState, MemoryNoteRecord['state']>
> = {
  PENDING: 'pending',
  CONSOLIDATED: 'consolidated',
  WITHHELD: 'withheld',
  TOMBSTONED: 'tombstoned',
};

export function memoryNoteRecord(
  scopeId: string,
  row: MemoryNoteRecordRow,
  env?: EncryptionEnv,
): MemoryNoteRecord {
  const opened = openMemoryNote(
    {
      scopeId,
      noteId: row.externalId,
      bodyEncrypted: row.bodyEncrypted,
      metaEncrypted: row.metaEncrypted,
      keyVersion: row.keyVersion,
    },
    env,
  );
  const meta = NoteMetaSchema.parse(JSON.parse(opened.meta));
  return {
    noteId: row.externalId,
    kind: row.kind === 'IMPORT' ? 'import' : 'inbox',
    fileKey: row.fileKey,
    body: opened.body,
    contentHash: sha256Hex(opened.body),
    createdAt: row.noteCreatedAt.toISOString(),
    modifiedAt: row.noteModifiedAt.toISOString(),
    device: { deviceId: row.deviceId, label: row.deviceLabel },
    source: meta.source,
    origin: {
      projectId: row.originProjectId,
      organizationId: row.originOrganizationId,
    },
    ...(meta.importSource === null ? {} : { importSource: meta.importSource }),
    ...(row.supersedesExternalId === null
      ? {}
      : { supersedes: row.supersedesExternalId }),
    state: WIRE_NOTE_STATE[row.state],
    receivedAt: row.receivedAt.toISOString(),
    consumedInRevision: row.consumedInRevision,
    closedAt: row.closedAt?.toISOString() ?? null,
  };
}
