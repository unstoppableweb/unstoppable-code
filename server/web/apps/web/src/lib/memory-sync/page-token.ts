import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { z } from 'zod';
import { memorySyncError } from './errors';

/*
 * Opaque page tokens for snapshot, export and revision document pages
 * (CAN-5184, contract section 9.3). A token pins what its first page read
 * (the revision, and for a snapshot the feed position) and where the next
 * page starts: a path identity in the documents phase, a note row ID in the
 * notes phase. It only ever addresses the caller's own scope, which the
 * route resolves from the path, so it is encoded, not signed.
 */

const RevisionSchema = z.int().min(0).max(2_147_483_647);
const SeqSchema = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const PhaseSchema = z.enum(['documents', 'notes']);
const AfterSchema = z.string().max(256).nullable();
const NOTE_ROW_ID = /^[1-9][0-9]{0,17}$/;

function notesPhaseAfterIsNoteRowId(token: {
  readonly phase: 'documents' | 'notes';
  readonly after: string | null;
}): boolean {
  return (
    token.phase === 'documents' ||
    token.after === null ||
    NOTE_ROW_ID.test(token.after)
  );
}

export const MemorySnapshotTokenSchema = z
  .strictObject({
    v: z.literal(1),
    kind: z.literal('snapshot'),
    scopeId: z.uuid(),
    revision: RevisionSchema,
    generation: z.int().min(1),
    seq: SeqSchema,
    phase: PhaseSchema,
    after: AfterSchema,
  })
  .refine(notesPhaseAfterIsNoteRowId);
export type MemorySnapshotToken = z.output<typeof MemorySnapshotTokenSchema>;

export const MemoryExportTokenSchema = z
  .strictObject({
    v: z.literal(1),
    kind: z.literal('export'),
    scopeId: z.uuid(),
    revision: RevisionSchema,
    phase: PhaseSchema,
    after: AfterSchema,
  })
  .refine(notesPhaseAfterIsNoteRowId);
export type MemoryExportToken = z.output<typeof MemoryExportTokenSchema>;

export const MemoryRevisionTokenSchema = z.strictObject({
  v: z.literal(1),
  kind: z.literal('revision'),
  scopeId: z.uuid(),
  revision: RevisionSchema,
  after: AfterSchema,
});
export type MemoryRevisionToken = z.output<typeof MemoryRevisionTokenSchema>;

type MemoryPageToken =
  | MemorySnapshotToken
  | MemoryExportToken
  | MemoryRevisionToken;

export function encodeMemoryPageToken(token: MemoryPageToken): string {
  const encoded = Buffer.from(JSON.stringify(token), 'utf8').toString(
    'base64url',
  );
  if (encoded.length > MEMORY_SYNC_LIMITS.pageTokenMaxLength) {
    throw new Error('A memory page token is over its length limit');
  }
  return encoded;
}

function invalidToken(): Error {
  return memorySyncError('memory_invalid_request', {
    message: 'The page token is not valid.',
  });
}

/** Decodes a token of the schema's kind for the scope, or refuses it. */
export function decodeMemoryPageToken<
  Schema extends z.ZodType<{ readonly scopeId: string }>,
>(schema: Schema, value: string, scopeId: string): z.output<Schema> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalidToken();
  }
  const token = schema.safeParse(parsed);
  if (!token.success || token.data.scopeId !== scopeId) throw invalidToken();
  return token.data;
}
