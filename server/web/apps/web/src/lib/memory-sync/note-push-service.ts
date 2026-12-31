import {
  createMemorySecretScanBudget,
  scanMemoryContentForSecrets,
  type MemorySecretScanBudget,
} from '@canopy/memory-consolidation/redaction';
import {
  MEMORY_SYNC_LIMITS,
  MEMORY_SYNC_QUOTAS,
  compareMemoryChangeSeq,
  parseMemoryChangeCursor,
  type MemoryNote,
  type MemoryNoteOp,
  type MemoryNoteOpResult,
  type MemoryNotesPushRequest,
  type MemoryNotesPushResponse,
  type MemorySyncErrorCode,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import type {
  MemoryNoteState as DbMemoryNoteState,
  Prisma,
} from '../../../generated/client';
import {
  memoryContentDigest,
  memoryImportOriginDigest,
  sha256Hex,
} from './crypto';
import type { MemorySyncDeviceSession } from './device-store';
import { memorySyncError } from './errors';
import {
  appendMemoryNoteLocked,
  closeMemoryNote,
  closeMemoryNoteLocked,
  sealMemoryNoteFor,
  type AppendedMemoryNote,
} from './note-store';
import { publishMemoryScopeSignal } from './realtime';
import { memorySyncFailure, type MemorySyncFailure } from './results';
import type { MemoryScopeContext } from './scope-service';
import {
  memoryScopeCursor,
  withLockedMemoryScope,
  type LockedMemoryScope,
} from './scope-store';
import { isMemoryOriginBlocked } from './settings-service';

const logger = loggerFor('memory-sync-push');

const DROPPED_REFUSALS: ReadonlySet<MemorySyncErrorCode> = new Set([
  'memory_invalid_request',
]);

const SCOPE_REFUSALS: ReadonlySet<MemorySyncErrorCode> = new Set([
  'memory_scope_not_found',
  'memory_scope_suspended',
]);

interface OpOutcome {
  readonly result: MemoryNoteOpResult;
  readonly cursor: string | null;
}

function rejected(noteId: string, code: MemorySyncErrorCode): OpOutcome {
  return {
    result: {
      noteId,
      outcome: 'rejected',
      code,
      keepLocal: !DROPPED_REFUSALS.has(code),
    },
    cursor: null,
  };
}

async function noteState(
  tx: Prisma.TransactionClient,
  scopeRowId: number,
  noteId: string,
): Promise<DbMemoryNoteState | null> {
  const note = await tx.memoryNote.findUnique({
    where: {
      memoryScopeId_externalId: {
        memoryScopeId: scopeRowId,
        externalId: noteId,
      },
    },
    select: { state: true },
  });
  return note?.state ?? null;
}

async function quotaFailure(
  tx: Prisma.TransactionClient,
  scopeRowId: number,
  noteId: string,
  replaces: string | null,
  bodyBytes: number,
): Promise<MemorySyncFailure | null> {
  if ((await noteState(tx, scopeRowId, noteId)) !== null) return null;
  const pending = await tx.memoryNote.count({
    where: { memoryScopeId: scopeRowId, state: 'PENDING' },
  });
  const closing =
    replaces !== null &&
    (await noteState(tx, scopeRowId, replaces)) === 'PENDING'
      ? 1
      : 0;
  if (pending - closing >= MEMORY_SYNC_LIMITS.pendingNotesPerScopeMax) {
    return memorySyncFailure('memory_quota_exceeded');
  }
  const scope = await tx.memoryScope.findUniqueOrThrow({
    where: { id: scopeRowId },
    select: { storedBytes: true },
  });
  if (
    scope.storedBytes + BigInt(bodyBytes) >
    BigInt(MEMORY_SYNC_QUOTAS.scopeStoredBytesMax)
  ) {
    return memorySyncFailure('memory_quota_exceeded');
  }
  return null;
}

interface DeduplicatedImport {
  readonly ok: true;
  readonly deduplicatedInto: string;
  readonly cursor: string | null;
}

interface ImportDigests {
  readonly digestKeyVersion: string;
  readonly importOriginDigest: string;
  readonly contentDigest: string;
}

function importDigestsUnder(
  originKey: string,
  contentHash: string,
  keyVersion: string,
  env: EncryptionEnv | undefined,
): ImportDigests | null {
  try {
    return {
      digestKeyVersion: keyVersion,
      importOriginDigest: memoryImportOriginDigest(originKey, keyVersion, env),
      contentDigest: memoryContentDigest(contentHash, keyVersion, env),
    };
  } catch {
    return null;
  }
}

async function liveTwinImport(
  tx: Prisma.TransactionClient,
  scopeRowId: number,
  note: MemoryNote,
  excluded: readonly string[],
  env: EncryptionEnv | undefined,
): Promise<string | null> {
  const originKey = note.importSource?.originKey;
  if (originKey === undefined) return null;
  const live = {
    memoryScopeId: scopeRowId,
    externalId: { notIn: [...excluded] },
    kind: 'IMPORT',
    state: { in: ['PENDING', 'CONSOLIDATED'] },
  } satisfies Prisma.MemoryNoteWhereInput;
  const versions = await tx.memoryNote.findMany({
    where: live,
    distinct: ['digestKeyVersion'],
    select: { digestKeyVersion: true },
  });
  const digests = versions.flatMap(({ digestKeyVersion }) => {
    const under = importDigestsUnder(
      originKey,
      note.contentHash,
      digestKeyVersion,
      env,
    );
    return under === null ? [] : [under];
  });
  if (digests.length === 0) return null;
  const twin = await tx.memoryNote.findFirst({
    where: { ...live, OR: digests },
    orderBy: { id: 'asc' },
    select: { externalId: true },
  });
  return twin?.externalId ?? null;
}

async function deduplicated(
  tx: Prisma.TransactionClient,
  locked: LockedMemoryScope,
  twin: string,
  replaces: string | null,
  now: Date,
): Promise<DeduplicatedImport | MemorySyncFailure> {
  if (replaces === null) {
    return { ok: true, deduplicatedInto: twin, cursor: null };
  }
  const closed = await closeMemoryNoteLocked(
    tx,
    locked,
    replaces,
    'superseded',
    now,
  );
  if (!closed.ok) return closed;
  return {
    ok: true,
    deduplicatedInto: twin,
    cursor: closed.changed ? closed.cursor : null,
  };
}

export interface MemoryNoteEditExpectation {
  readonly noteId: string;
  readonly fileKey: string;
  readonly contentHash: string;
}

async function staleEdit(
  tx: Prisma.TransactionClient,
  locked: LockedMemoryScope,
  expected: MemoryNoteEditExpectation,
  env: EncryptionEnv | undefined,
): Promise<MemorySyncFailure | null> {
  const row = await tx.memoryNote.findUnique({
    where: {
      memoryScopeId_externalId: {
        memoryScopeId: locked.id,
        externalId: expected.noteId,
      },
    },
    select: {
      kind: true,
      state: true,
      fileKeyIdentity: true,
      contentDigest: true,
      digestKeyVersion: true,
    },
  });
  const current =
    row !== null &&
    row.kind === 'INBOX' &&
    row.state === 'PENDING' &&
    row.fileKeyIdentity === expected.fileKey.toLowerCase() &&
    row.contentDigest ===
      memoryContentDigest(expected.contentHash, row.digestKeyVersion, env);
  return current
    ? null
    : {
        ok: false,
        code: 'memory_revision_conflict',
        headRevision: locked.revision,
      };
}

class RolledBackReplace extends Error {
  constructor(readonly failure: MemorySyncFailure) {
    super(failure.code);
  }
}

interface PushContext {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly session: MemorySyncDeviceSession;
  readonly now: Date;
  readonly env?: EncryptionEnv;
  readonly blockedOrigins: Map<string, Promise<boolean>>;
  readonly scanBudget: MemorySecretScanBudget;
  readonly beforeWrite?: NoteOpsInput['beforeWrite'];
}

function originBlocked(
  context: PushContext,
  organizationId: string | null,
): Promise<boolean> {
  if (organizationId === null || context.scope.kind !== 'USER') {
    return Promise.resolve(false);
  }
  const known = context.blockedOrigins.get(organizationId);
  if (known !== undefined) return known;
  const lookup = isMemoryOriginBlocked(organizationId);
  context.blockedOrigins.set(organizationId, lookup);
  return lookup;
}

async function putNote(
  context: PushContext,
  op: Extract<MemoryNoteOp, { op: 'put' | 'replace' }>,
  expected: MemoryNoteEditExpectation | null,
): Promise<OpOutcome> {
  const note: MemoryNote = op.note;
  if (note.device.deviceId !== context.session.deviceId) {
    return rejected(note.noteId, 'memory_invalid_request');
  }
  if (sha256Hex(note.body) !== note.contentHash) {
    return rejected(note.noteId, 'memory_invalid_request');
  }
  if (await originBlocked(context, note.origin.organizationId)) {
    return rejected(note.noteId, 'memory_origin_blocked');
  }
  const scan = scanMemoryContentForSecrets(note.body, context.scanBudget);
  if (scan === 'secret') {
    return rejected(note.noteId, 'memory_secret_detected');
  }
  if (scan === 'incomplete') {
    return rejected(note.noteId, 'memory_invalid_request');
  }
  const sealed = sealMemoryNoteFor(context.scope.externalId, note, context.env);
  const replaces =
    op.op === 'replace' && note.supersedes !== undefined
      ? note.supersedes
      : null;
  const outcome = await withLockedMemoryScope<
    AppendedMemoryNote | DeduplicatedImport
  >(
    { userId: context.userId, scopeId: context.scope.externalId },
    async (tx, locked) => {
      await context.beforeWrite?.(tx, locked);
      if (expected !== null) {
        const stale = await staleEdit(tx, locked, expected, context.env);
        if (stale !== null) return stale;
      }
      const twin = await liveTwinImport(
        tx,
        locked.id,
        note,
        replaces === null ? [note.noteId] : [note.noteId, replaces],
        context.env,
      );
      if (twin !== null) {
        return deduplicated(tx, locked, twin, replaces, context.now);
      }
      const quota = await quotaFailure(
        tx,
        locked.id,
        note.noteId,
        replaces,
        sealed.bodyBytes,
      );
      if (quota !== null) return quota;
      const superseding =
        replaces === null
          ? null
          : await closeMemoryNoteLocked(
              tx,
              locked,
              replaces,
              'superseded',
              context.now,
            );
      if (superseding !== null && !superseding.ok) return superseding;
      const appended = await appendMemoryNoteLocked(
        tx,
        superseding?.scope ?? locked,
        note,
        sealed,
        { now: context.now, env: context.env },
      );
      if (!appended.ok && superseding?.changed === true) {
        throw new RolledBackReplace(appended);
      }
      return appended;
    },
  ).catch((error: unknown) => {
    if (error instanceof RolledBackReplace) return error.failure;
    throw error;
  });
  if (!outcome.ok) {
    if (SCOPE_REFUSALS.has(outcome.code)) throw memorySyncError(outcome.code);
    return rejected(note.noteId, outcome.code);
  }
  if ('deduplicatedInto' in outcome) {
    return {
      result: {
        noteId: note.noteId,
        outcome: 'deduplicated',
        canonicalNoteId: outcome.deduplicatedInto,
      },
      cursor: outcome.cursor,
    };
  }
  const result: MemoryNoteOpResult = outcome.renamed
    ? { noteId: note.noteId, outcome: 'renamed', fileKey: outcome.fileKey }
    : outcome.replayed
      ? { noteId: note.noteId, outcome: 'replayed' }
      : { noteId: note.noteId, outcome: 'applied' };
  return { result, cursor: outcome.replayed ? null : outcome.cursor };
}

async function tombstoneNote(
  context: PushContext,
  op: Extract<MemoryNoteOp, { op: 'tombstone' }>,
  expected: MemoryNoteEditExpectation | null,
): Promise<OpOutcome> {
  const closed =
    expected === null
      ? await closeMemoryNote({
          scope: { userId: context.userId, scopeId: context.scope.externalId },
          noteId: op.noteId,
          reason: 'tombstoned',
          now: context.now,
        })
      : await withLockedMemoryScope(
          { userId: context.userId, scopeId: context.scope.externalId },
          async (tx, locked) =>
            (await staleEdit(tx, locked, expected, context.env)) ??
            closeMemoryNoteLocked(
              tx,
              locked,
              op.noteId,
              'tombstoned',
              context.now,
            ),
        );
  if (!closed.ok) {
    if (SCOPE_REFUSALS.has(closed.code)) throw memorySyncError(closed.code);
    return rejected(op.noteId, closed.code);
  }
  return {
    result: { noteId: op.noteId, outcome: 'applied' },
    cursor: closed.changed ? closed.cursor : null,
  };
}

function laterCursor(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  const a = parseMemoryChangeCursor(left);
  const b = parseMemoryChangeCursor(right);
  if (a === null || b === null) return left;
  return compareMemoryChangeSeq(a.seq, b.seq) >= 0 ? left : right;
}

function logPush(
  results: readonly MemoryNoteOpResult[],
  startedAt: number,
): void {
  const outcomes: Record<string, number> = {};
  for (const result of results) {
    const key =
      result.outcome === 'rejected'
        ? `rejected:${result.code}`
        : result.outcome;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  logger.info('memory_sync.push.ops', {
    outcomes,
    latencyMs: Date.now() - startedAt,
  });
}

interface NoteOpsInput {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly session: MemorySyncDeviceSession;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
  readonly beforeWrite?: (
    tx: Prisma.TransactionClient,
    scope: LockedMemoryScope,
  ) => Promise<void>;
}

interface ExpectedOp {
  readonly op: MemoryNoteOp;
  readonly expected: MemoryNoteEditExpectation | null;
}

export async function pushMemoryNotes(
  input: NoteOpsInput & { readonly request: MemoryNotesPushRequest },
): Promise<MemoryNotesPushResponse> {
  return runNoteOps(
    input,
    input.request.ops.map((op) => ({ op, expected: null })),
  );
}

export async function editMemoryNote(
  input: NoteOpsInput & {
    readonly op: Extract<MemoryNoteOp, { op: 'replace' | 'tombstone' }>;
    readonly expected: MemoryNoteEditExpectation;
  },
): Promise<MemoryNotesPushResponse> {
  return runNoteOps(input, [{ op: input.op, expected: input.expected }]);
}

async function runNoteOps(
  input: NoteOpsInput,
  ops: readonly ExpectedOp[],
): Promise<MemoryNotesPushResponse> {
  const startedAt = Date.now();
  const context: PushContext = {
    userId: input.userId,
    scope: input.scope,
    session: input.session,
    now: input.now ?? new Date(),
    env: input.env,
    blockedOrigins: new Map(),
    scanBudget: createMemorySecretScanBudget(),
    beforeWrite: input.beforeWrite,
  };
  const results: MemoryNoteOpResult[] = [];
  let changedCursor: string | null = null;
  for (const { op, expected } of ops) {
    const outcome =
      op.op === 'tombstone'
        ? await tombstoneNote(context, op, expected)
        : await putNote(context, op, expected);
    results.push(outcome.result);
    changedCursor = laterCursor(changedCursor, outcome.cursor);
  }
  logPush(results, startedAt);
  const cursor =
    changedCursor ??
    memoryScopeCursor(
      input.scope.externalId,
      input.scope.feedGeneration,
      input.scope.changeSeq,
    );
  if (changedCursor !== null) {
    const parsed = parseMemoryChangeCursor(changedCursor);
    if (parsed !== null) {
      await publishMemoryScopeSignal({
        userId: input.userId,
        scopeId: input.scope.externalId,
        seq: parsed.seq,
        reason: 'changed',
      });
    }
  }
  return { results, cursor };
}
