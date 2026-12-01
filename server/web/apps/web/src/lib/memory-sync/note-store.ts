import {
  MEMORY_NOTE_FOLDERS,
  MEMORY_SYNC_LIMITS,
  isMemoryNoteFileKey,
  memoryNoteBodyMaxBytes,
  type MemoryNote,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import type {
  MemoryNoteClosedReason as DbMemoryNoteClosedReason,
  MemoryNoteRemovalReason as DbMemoryNoteRemovalReason,
  Prisma,
} from '../../../generated/client';
import {
  memoryContentDigest,
  sealMemoryNote,
  sha256Hex,
  type SealedMemoryNote,
} from './crypto';
import { memoryNoteMeta } from './note-records';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import {
  appendMemoryChange,
  memoryScopeCursor,
  oldestPendingAt,
  withLockedMemoryScope,
  type LockedMemoryScope,
} from './scope-store';

/*
 * Notes (CAN-5183, contract section 10). A note is stored once per scope and
 * ULID: a replay with the same content returns what the first push returned,
 * and the same ULID with other content is divergent. An import note carries
 * a whole document, so its body may reach the document limit; other notes keep
 * the note limit. Origin policy, quotas and the secret scan are the push
 * service's checks (PR 5); they run before these primitives.
 */

const MARKDOWN_EXTENSION = '.md';
const RENAME_SUFFIX_LENGTHS = [10, 26] as const;

export interface AppendedMemoryNote {
  readonly ok: true;
  readonly noteId: string;
  /** The file key the note is stored under. */
  readonly fileKey: string;
  /** Whether that file key differs from the one the device sent. */
  readonly renamed: boolean;
  /** Whether the note was already stored; nothing changed. */
  readonly replayed: boolean;
  readonly cursor: string;
}

export type AppendMemoryNoteResult = AppendedMemoryNote | MemorySyncFailure;

export interface AppendMemoryNoteInput {
  readonly scope: MemoryScopeAddress;
  readonly note: MemoryNote;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}

/**
 * `<stem>-<last N of the ULID, lower case>.md` in the note's folder, with the
 * stem shortened so the name stays within the file name limit.
 */
export function renamedMemoryNoteFileKey(
  note: Pick<MemoryNote, 'fileKey' | 'kind' | 'noteId'>,
  suffixLength: number,
): string {
  const folder = MEMORY_NOTE_FOLDERS[note.kind];
  const stem = note.fileKey.slice(folder.length, -MARKDOWN_EXTENSION.length);
  const suffix = `-${note.noteId.slice(-suffixLength).toLowerCase()}`;
  const stemBytes =
    MEMORY_SYNC_LIMITS.fileNameMaxBytes -
    MARKDOWN_EXTENSION.length -
    suffix.length;
  return `${folder}${stem.slice(0, stemBytes)}${suffix}${MARKDOWN_EXTENSION}`;
}

async function pendingFileKeyTaken(
  tx: Prisma.TransactionClient,
  scopeId: number,
  fileKey: string,
): Promise<boolean> {
  const holder = await tx.memoryNote.findFirst({
    where: {
      memoryScopeId: scopeId,
      state: 'PENDING',
      fileKeyIdentity: fileKey.toLowerCase(),
    },
    select: { id: true },
  });
  return holder !== null;
}

async function availableFileKey(
  tx: Prisma.TransactionClient,
  scopeId: number,
  note: MemoryNote,
): Promise<string> {
  const candidates = [
    note.fileKey,
    ...RENAME_SUFFIX_LENGTHS.map((length) =>
      renamedMemoryNoteFileKey(note, length),
    ),
  ];
  for (const candidate of candidates) {
    if (
      isMemoryNoteFileKey(candidate, note.kind) &&
      !(await pendingFileKeyTaken(tx, scopeId, candidate))
    ) {
      return candidate;
    }
  }
  throw new Error('No free file key for a memory note');
}

export function sealMemoryNoteFor(
  scopeId: string,
  note: MemoryNote,
  env?: EncryptionEnv,
): SealedMemoryNote {
  return sealMemoryNote(
    {
      scopeId,
      noteId: note.noteId,
      body: note.body,
      meta: memoryNoteMeta(note),
      contentHash: note.contentHash,
      importOriginKey: note.importSource?.originKey ?? null,
    },
    env,
  );
}

/**
 * Stores a note in a scope the caller has locked. `sealed` must come from
 * {@link sealMemoryNoteFor} for this scope and note.
 */
export async function appendMemoryNoteLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  note: MemoryNote,
  sealed: SealedMemoryNote,
  options: { readonly now: Date; readonly env?: EncryptionEnv },
): Promise<AppendMemoryNoteResult> {
  if (scope.syncState === 'SUSPENDED') {
    return memorySyncFailure('memory_scope_suspended');
  }
  if (sealed.bodyBytes > memoryNoteBodyMaxBytes(note)) {
    return memorySyncFailure('memory_invalid_request');
  }
  const stored = await tx.memoryNote.findUnique({
    where: {
      memoryScopeId_externalId: {
        memoryScopeId: scope.id,
        externalId: note.noteId,
      },
    },
    select: { fileKey: true, contentDigest: true, digestKeyVersion: true },
  });
  if (stored !== null) {
    const digest = memoryContentDigest(
      note.contentHash,
      stored.digestKeyVersion,
      options.env,
    );
    if (digest !== stored.contentDigest) {
      return memorySyncFailure('memory_note_divergent');
    }
    return {
      ok: true,
      noteId: note.noteId,
      fileKey: stored.fileKey,
      renamed: stored.fileKey !== note.fileKey,
      replayed: true,
      cursor: memoryScopeCursor(
        scope.externalId,
        scope.feedGeneration,
        scope.changeSeq,
      ),
    };
  }
  const fileKey = await availableFileKey(tx, scope.id, note);
  const created = await tx.memoryNote.create({
    data: {
      externalId: note.noteId,
      memoryScopeId: scope.id,
      kind: note.kind === 'import' ? 'IMPORT' : 'INBOX',
      fileKey,
      fileKeyIdentity: fileKey.toLowerCase(),
      bodyEncrypted: sealed.body,
      metaEncrypted: sealed.meta,
      keyVersion: sealed.keyVersion,
      contentDigest: sealed.contentDigest,
      digestKeyVersion: sealed.keyVersion,
      importOriginDigest: sealed.importOriginDigest,
      bodyBytes: sealed.bodyBytes,
      deviceId: note.device.deviceId,
      deviceLabel: note.device.label,
      originProjectId: note.origin.projectId,
      originOrganizationId: note.origin.organizationId,
      supersedesExternalId: note.supersedes ?? null,
      noteCreatedAt: new Date(note.createdAt),
      noteModifiedAt: new Date(note.modifiedAt),
      receivedAt: options.now,
    },
    select: { id: true },
  });
  await tx.memoryScope.update({
    where: { id: scope.id },
    data: {
      storedBytes: { increment: sealed.bodyBytes },
      oldestPendingAt: scope.oldestPendingAt ?? options.now,
    },
  });
  const change = await appendMemoryChange(tx, scope, {
    kind: 'NOTE_PUT',
    at: options.now,
    memoryNoteId: created.id,
  });
  return {
    ok: true,
    noteId: note.noteId,
    fileKey,
    renamed: fileKey !== note.fileKey,
    replayed: false,
    cursor: memoryScopeCursor(
      scope.externalId,
      change.feedGeneration,
      change.seq,
    ),
  };
}

/** Stores one note, or answers what its first push stored. */
export async function appendMemoryNote(
  input: AppendMemoryNoteInput,
): Promise<AppendMemoryNoteResult> {
  if (sha256Hex(input.note.body) !== input.note.contentHash) {
    return memorySyncFailure('memory_invalid_request');
  }
  const sealed = sealMemoryNoteFor(input.scope.scopeId, input.note, input.env);
  const now = input.now ?? new Date();
  return withLockedMemoryScope(input.scope, (tx, scope) =>
    appendMemoryNoteLocked(tx, scope, input.note, sealed, {
      now,
      env: input.env,
    }),
  );
}

export type MemoryNoteCloseReason = 'tombstoned' | 'superseded' | 'withheld';

const CLOSE_STATE: Readonly<
  Record<
    MemoryNoteCloseReason,
    {
      readonly state: 'TOMBSTONED' | 'WITHHELD';
      readonly closedReason: DbMemoryNoteClosedReason;
      readonly removedReason: DbMemoryNoteRemovalReason;
    }
  >
> = {
  tombstoned: {
    state: 'TOMBSTONED',
    closedReason: 'TOMBSTONED',
    removedReason: 'TOMBSTONED',
  },
  superseded: {
    state: 'TOMBSTONED',
    closedReason: 'SUPERSEDED',
    removedReason: 'SUPERSEDED',
  },
  withheld: {
    state: 'WITHHELD',
    closedReason: 'WITHHELD',
    removedReason: 'WITHHELD',
  },
};

export type CloseMemoryNoteResult = ClosedMemoryNote | MemorySyncFailure;

interface ClosedMemoryNote {
  readonly ok: true;
  readonly changed: boolean;
  readonly cursor: string;
  /** The locked scope as the close left it, for later writes under the lock. */
  readonly scope: LockedMemoryScope;
}

/** A close a client asks for, which a suspended scope refuses. */
export type MemoryNoteClientCloseReason = Exclude<
  MemoryNoteCloseReason,
  'withheld'
>;

async function closePendingMemoryNoteLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  noteId: string,
  reason: MemoryNoteCloseReason,
  now: Date,
): Promise<ClosedMemoryNote> {
  const unchanged = {
    ok: true,
    changed: false,
    cursor: memoryScopeCursor(
      scope.externalId,
      scope.feedGeneration,
      scope.changeSeq,
    ),
    scope,
  } as const;
  const note = await tx.memoryNote.findUnique({
    where: {
      memoryScopeId_externalId: { memoryScopeId: scope.id, externalId: noteId },
    },
    select: { id: true, state: true },
  });
  if (note === null || note.state !== 'PENDING') return unchanged;
  const closing = CLOSE_STATE[reason];
  await tx.memoryNote.update({
    where: { id: note.id },
    data: {
      state: closing.state,
      closedAt: now,
      closedReason: closing.closedReason,
    },
  });
  const pendingSince = await oldestPendingAt(tx, scope.id);
  await tx.memoryScope.update({
    where: { id: scope.id },
    data: { oldestPendingAt: pendingSince },
  });
  const change = await appendMemoryChange(tx, scope, {
    kind: 'NOTE_REMOVED',
    at: now,
    memoryNoteId: note.id,
    removedReason: closing.removedReason,
  });
  return {
    ok: true,
    changed: true,
    cursor: memoryScopeCursor(
      scope.externalId,
      change.feedGeneration,
      change.seq,
    ),
    scope: {
      ...scope,
      oldestPendingAt: pendingSince,
      changeSeq: change.seq,
      feedGeneration: change.feedGeneration,
    },
  };
}

/**
 * Closes a pending note at a client's request, without a revision: a
 * tombstone or a supersede. A suspended scope refuses it. A note the scope
 * never stored, or one already closed, changes nothing.
 */
export async function closeMemoryNoteLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  noteId: string,
  reason: MemoryNoteClientCloseReason,
  now: Date,
): Promise<CloseMemoryNoteResult> {
  if (scope.syncState === 'SUSPENDED') {
    return memorySyncFailure('memory_scope_suspended');
  }
  return closePendingMemoryNoteLocked(tx, scope, noteId, reason, now);
}

/**
 * Withholds a pending note under the D17 origin policy (contract section
 * 10.4). The policy applies in a suspended scope too: suspension refuses
 * clients' writes, and its snapshots must still stop serving the note.
 */
export async function withholdMemoryNoteLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  noteId: string,
  now: Date,
): Promise<ClosedMemoryNote> {
  return closePendingMemoryNoteLocked(tx, scope, noteId, 'withheld', now);
}

export async function closeMemoryNote(input: {
  readonly scope: MemoryScopeAddress;
  readonly noteId: string;
  readonly reason: MemoryNoteClientCloseReason;
  readonly now?: Date;
}): Promise<CloseMemoryNoteResult> {
  const now = input.now ?? new Date();
  return withLockedMemoryScope(input.scope, (tx, scope) =>
    closeMemoryNoteLocked(tx, scope, input.noteId, input.reason, now),
  );
}
