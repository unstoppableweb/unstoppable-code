import {
  MEMORY_INDEX_PATH,
  MEMORY_SYNC_LIMITS,
  MEMORY_SYNC_QUOTAS,
  memoryDocumentIdentity,
  memorySyncJsonBytes,
  type MemoryCommitRequest,
  type MemoryDocumentChange,
  type MemoryHolder,
  type MemoryRevisionKind,
  type MemoryRevisionRecord,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import type { Prisma } from '../../../generated/client';
import {
  recordMemoryCloudCharge,
  type MemoryCloudChargeInput,
} from './cloud-charge-store';
import { lockedCloudCommitRefusal } from './cloud-consent';
import { cloudIneligibleNoteIds } from './cloud-note-eligibility';
import {
  memoryCommitRequestDigest,
  memoryContentDigest,
  openMemoryDocument,
  sealMemoryDocument,
  sha256Hex,
  type MemoryRequestDigest,
  type SealedMemoryDocument,
} from './crypto';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocumentsAtRevision,
  type MemoryDocumentVersionRow,
} from './document-store';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import {
  DB_REVISION_KIND,
  MEMORY_REVISION_RECORD_SELECT,
  memoryHolderColumns,
  memoryRevisionRecord,
  type MemoryHolderColumns,
} from './revision-records';
import {
  appendMemoryChange,
  memoryScopeCursor,
  oldestPendingAt,
  withLockedMemoryScope,
  type LockedMemoryScope,
} from './scope-store';
import { usedMemoryDocumentPaths } from './usage-store';
import { appendConsolidationState } from './consolidation-state';

/*
 * Commits (CAN-5183, contract sections 11.1, 12.2, 13 and 14.1). One
 * transaction under the scope lock checks, in order: a replay of the commit
 * ID, the lease fence for leased kinds, that the person still allows a Cloud
 * lease's commit (sync on, not kept on devices, consent to server
 * consolidation, CAN-5187), the expected base revision, that every consumed
 * note is still pending, that every note a Cloud run read is still one it may
 * consolidate and that no topic the commit prunes was used since (CAN-5187),
 * the topic limit, and that the versions the revision adds keep the scope
 * within its stored-byte quota (a replay answers its stored result whatever
 * the quota now); then it writes the document versions, closes the consumed
 * notes, records the revision, appends its feed entry and records what a
 * Cloud run owes (CAN-5187). The size, path and secret checks on content are
 * the commit service's (PR 5), except that a revision's document changes and
 * consumed note IDs must fit a commit request (at most `commitChangesMax`
 * changes, which a full restore always fits, within `commitRequestMaxBytes`),
 * so its feed entry fits one changes page.
 */

const LEASED_KINDS: ReadonlySet<MemoryRevisionKind> = new Set([
  'consolidation',
  'import',
  'merge',
]);

type CommitMetadata = MemoryCommitRequest['metadata'];

const NO_METADATA: CommitMetadata = {
  model: null,
  promptVersion: null,
  consolidationPackageVersion: null,
  inputHash: null,
};

export interface CommittedMemoryRevision {
  readonly ok: true;
  /** Whether the commit ID had already landed; nothing changed. */
  readonly replayed: boolean;
  readonly revision: MemoryRevisionRecord;
  readonly cursor: string;
}

export type CommitMemoryRevisionResult =
  | CommittedMemoryRevision
  | MemorySyncFailure;

interface PlannedPut {
  readonly path: string;
  readonly pathIdentity: string;
  readonly sealed: SealedMemoryDocument;
  readonly replacesVersionId: bigint | null;
}

interface PlannedDelete {
  readonly path: string;
  readonly versionId: bigint;
}

interface CommitPlan {
  readonly commitId: string;
  readonly kind: MemoryRevisionKind;
  readonly digest: MemoryRequestDigest;
  readonly holder: MemoryHolderColumns;
  readonly metadata: CommitMetadata;
  readonly puts: readonly PlannedPut[];
  readonly deletes: readonly PlannedDelete[];
  readonly consumedNoteIds: readonly string[];
  readonly restoredFromRevision: number | null;
  readonly now: Date;
}

function canonicalCommitRequest(
  kind: MemoryRevisionKind,
  baseRevision: number,
  changes: readonly MemoryDocumentChange[],
  consumedNoteIds: readonly string[],
  metadata: CommitMetadata,
  restoredFromRevision: number | null,
  prunedTopicPaths: readonly string[],
): string {
  const pruned = [
    ...new Set(prunedTopicPaths.map(memoryDocumentIdentity)),
  ].sort();
  return JSON.stringify([
    kind,
    baseRevision,
    changes.map((change) =>
      change.op === 'put'
        ? ['put', change.path, change.contentHash]
        : ['delete', change.path],
    ),
    consumedNoteIds,
    [
      metadata.model?.modelId ?? null,
      metadata.model?.provider ?? null,
      metadata.model?.thinkingLevel ?? null,
      metadata.promptVersion,
      metadata.consolidationPackageVersion,
      metadata.inputHash,
    ],
    restoredFromRevision,
    // Left out when nothing is pruned, so earlier commits' digests still match.
    ...(pruned.length === 0 ? [] : [pruned]),
    // Preserve earlier request digests when an older client has no metrics.
    ...(metadata.consolidation === undefined
      ? []
      : [
          [
            metadata.consolidation.result,
            metadata.consolidation.metrics.indexBytes,
            metadata.consolidation.metrics.topicCount,
            metadata.consolidation.metrics.topicBytes,
            metadata.consolidation.metrics.inputBytes,
            metadata.consolidation.metrics.growthBytes,
            metadata.consolidation.metrics.growthRatio,
            metadata.consolidation.metrics.brokenLinkCount,
            metadata.consolidation.metrics.orphanTopicCount,
            metadata.consolidation.metrics.repairedLinkCount,
          ],
        ]),
  ]);
}

async function replayedCommit(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  commitId: string,
  canonicalRequest: string,
  env: EncryptionEnv | undefined,
): Promise<CommitMemoryRevisionResult | null> {
  const landed = await tx.memoryRevision.findUnique({
    where: {
      memoryScopeId_commitExternalId: {
        memoryScopeId: scope.id,
        commitExternalId: commitId,
      },
    },
    select: {
      ...MEMORY_REVISION_RECORD_SELECT,
      requestDigest: true,
      requestDigestKeyVersion: true,
      changes: { select: { seq: true, feedGeneration: true }, take: 1 },
    },
  });
  if (landed === null) return null;
  const digest = memoryCommitRequestDigest(
    canonicalRequest,
    env,
    landed.requestDigestKeyVersion,
  );
  if (digest.digest !== landed.requestDigest) {
    return memorySyncFailure('memory_idempotency_conflict');
  }
  const change = landed.changes.at(0);
  return {
    ok: true,
    replayed: true,
    revision: memoryRevisionRecord(landed),
    cursor: memoryScopeCursor(
      scope.externalId,
      change?.feedGeneration ?? scope.feedGeneration,
      change?.seq ?? scope.changeSeq,
    ),
  };
}

/**
 * The holder a leased commit records: its current ACTIVE lease's, provided
 * the fence names that grant and its hard cap has not passed.
 */
async function leaseHolder(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  fence: MemoryCommitRequest['lease'],
  now: Date,
): Promise<MemoryHolderColumns | MemorySyncFailure> {
  if (fence === null) return memorySyncFailure('memory_lease_required');
  const lease = await tx.memoryLease.findUnique({
    where: { memoryScopeId: scope.id },
    select: {
      externalId: true,
      epoch: true,
      state: true,
      maxUntil: true,
      holderKind: true,
      holderDeviceId: true,
      holderLabel: true,
      holderWorkerId: true,
    },
  });
  if (
    lease === null ||
    lease.state !== 'ACTIVE' ||
    lease.externalId !== fence.leaseId ||
    lease.epoch !== fence.epoch ||
    lease.epoch !== scope.leaseEpoch ||
    now.getTime() >= lease.maxUntil.getTime()
  ) {
    return memorySyncFailure('memory_lease_lost');
  }
  return {
    holderKind: lease.holderKind,
    holderDeviceId: lease.holderDeviceId,
    holderLabel: lease.holderLabel,
    holderWorkerId: lease.holderWorkerId,
  };
}

async function unavailableNotes(
  tx: Prisma.TransactionClient,
  scopeId: number,
  noteIds: readonly string[],
): Promise<MemorySyncFailure | null> {
  if (noteIds.length === 0) return null;
  const pending = await tx.memoryNote.findMany({
    where: {
      memoryScopeId: scopeId,
      externalId: { in: [...noteIds] },
      state: 'PENDING',
    },
    select: { externalId: true },
  });
  const pendingIds = new Set(pending.map((note) => note.externalId));
  const changed = noteIds.filter((noteId) => !pendingIds.has(noteId));
  return changed.length === 0
    ? null
    : { ok: false, code: 'memory_notes_changed', noteIds: changed };
}

async function currentVersions(
  tx: Prisma.TransactionClient,
  scopeId: number,
  pathIdentities?: readonly string[],
): Promise<Map<string, MemoryDocumentVersionRow>> {
  const versions = await tx.memoryDocumentVersion.findMany({
    where: {
      memoryScopeId: scopeId,
      revisionRemoved: null,
      ...(pathIdentities === undefined
        ? {}
        : { pathIdentity: { in: [...pathIdentities] } }),
    },
    select: MEMORY_DOCUMENT_VERSION_SELECT,
  });
  return new Map(versions.map((version) => [version.pathIdentity, version]));
}

function isUnchanged(
  current: MemoryDocumentVersionRow | undefined,
  path: string,
  contentHash: string,
  env: EncryptionEnv | undefined,
): boolean {
  return (
    current !== undefined &&
    current.path === path &&
    current.contentDigest ===
      memoryContentDigest(contentHash, current.keyVersion, env)
  );
}

async function topicLimitExceeded(
  tx: Prisma.TransactionClient,
  scopeId: number,
  puts: readonly PlannedPut[],
  deletes: readonly PlannedDelete[],
): Promise<boolean> {
  const added = puts.filter(
    (put) =>
      put.replacesVersionId === null && put.pathIdentity !== MEMORY_INDEX_PATH,
  ).length;
  const removed = deletes.filter(
    (deletion) => memoryDocumentIdentity(deletion.path) !== MEMORY_INDEX_PATH,
  ).length;
  if (added <= removed) return false;
  const topics = await tx.memoryDocumentVersion.count({
    where: {
      memoryScopeId: scopeId,
      revisionRemoved: null,
      pathIdentity: { not: MEMORY_INDEX_PATH },
    },
  });
  return (
    topics + added - removed > MEMORY_SYNC_LIMITS.topicDocumentsPerScopeMax
  );
}

interface PlannedChanges {
  readonly puts: readonly PlannedPut[];
  readonly deletes: readonly PlannedDelete[];
}

async function planChanges(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  changes: readonly MemoryDocumentChange[],
  sealed: ReadonlyMap<string, SealedMemoryDocument>,
  env: EncryptionEnv | undefined,
): Promise<PlannedChanges | MemorySyncFailure> {
  const current = await currentVersions(
    tx,
    scope.id,
    changes.map((change) => memoryDocumentIdentity(change.path)),
  );
  const puts: PlannedPut[] = [];
  const deletes: PlannedDelete[] = [];
  for (const change of changes) {
    const pathIdentity = memoryDocumentIdentity(change.path);
    const existing = current.get(pathIdentity);
    if (change.op === 'delete') {
      if (existing === undefined) {
        return memorySyncFailure('memory_invalid_request');
      }
      deletes.push({ path: existing.path, versionId: existing.id });
      continue;
    }
    if (isUnchanged(existing, change.path, change.contentHash, env)) continue;
    const content = sealed.get(pathIdentity);
    if (content === undefined) throw new Error('A put was not sealed');
    puts.push({
      path: change.path,
      pathIdentity,
      sealed: content,
      replacesVersionId: existing?.id ?? null,
    });
  }
  if (await topicLimitExceeded(tx, scope.id, puts, deletes)) {
    return memorySyncFailure('memory_quota_exceeded');
  }
  return { puts, deletes };
}

function addedBytes(puts: readonly PlannedPut[]): number {
  return puts.reduce((total, put) => total + put.sealed.contentBytes, 0);
}

function storedBytesFailure(
  scope: LockedMemoryScope,
  puts: readonly PlannedPut[],
): MemorySyncFailure | null {
  return scope.storedBytes + BigInt(addedBytes(puts)) >
    BigInt(MEMORY_SYNC_QUOTAS.scopeStoredBytesMax)
    ? memorySyncFailure('memory_quota_exceeded')
    : null;
}

async function applyCommit(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  plan: CommitPlan,
): Promise<CommittedMemoryRevision> {
  const revision = scope.revision + 1;
  const removedVersionIds = [
    ...plan.puts.flatMap((put) =>
      put.replacesVersionId === null ? [] : [put.replacesVersionId],
    ),
    ...plan.deletes.map((deletion) => deletion.versionId),
  ];
  if (removedVersionIds.length > 0) {
    await tx.memoryDocumentVersion.updateMany({
      where: { id: { in: removedVersionIds } },
      data: { revisionRemoved: revision },
    });
  }
  if (plan.puts.length > 0) {
    await tx.memoryDocumentVersion.createMany({
      data: plan.puts.map((put) => ({
        memoryScopeId: scope.id,
        path: put.path,
        pathIdentity: put.pathIdentity,
        contentEncrypted: put.sealed.envelope,
        keyVersion: put.sealed.keyVersion,
        contentDigest: put.sealed.contentDigest,
        contentBytes: put.sealed.contentBytes,
        revisionAdded: revision,
      })),
    });
  }
  if (plan.consumedNoteIds.length > 0) {
    await tx.memoryNote.updateMany({
      where: {
        memoryScopeId: scope.id,
        externalId: { in: [...plan.consumedNoteIds] },
        state: 'PENDING',
      },
      data: {
        state: 'CONSOLIDATED',
        consumedInRevision: revision,
        closedAt: plan.now,
        closedReason: 'CONSOLIDATED',
      },
    });
  }
  const created = await tx.memoryRevision.create({
    data: {
      memoryScopeId: scope.id,
      revision,
      baseRevision: scope.revision,
      commitExternalId: plan.commitId,
      requestDigest: plan.digest.digest,
      requestDigestKeyVersion: plan.digest.keyVersion,
      kind: DB_REVISION_KIND[plan.kind],
      holderKind: plan.holder.holderKind,
      holderDeviceId: plan.holder.holderDeviceId,
      holderLabel: plan.holder.holderLabel,
      holderWorkerId: plan.holder.holderWorkerId,
      modelId: plan.metadata.model?.modelId ?? null,
      modelProvider: plan.metadata.model?.provider ?? null,
      thinkingLevel: plan.metadata.model?.thinkingLevel ?? null,
      promptVersion: plan.metadata.promptVersion,
      packageVersion: plan.metadata.consolidationPackageVersion,
      inputHash: plan.metadata.inputHash,
      restoredFromRevision: plan.restoredFromRevision,
      consumedNoteCount: plan.consumedNoteIds.length,
      changedPaths: [
        ...plan.puts.map((put) => put.path),
        ...plan.deletes.map((deletion) => deletion.path),
      ],
      committedAt: plan.now,
    },
    select: MEMORY_REVISION_RECORD_SELECT,
  });
  await tx.memoryScope.update({
    where: { id: scope.id },
    data: {
      revision,
      storedBytes: { increment: addedBytes(plan.puts) },
      ...(LEASED_KINDS.has(plan.kind) ? { lastConsolidatedAt: plan.now } : {}),
      ...(plan.kind === 'consolidation' || plan.kind === 'merge'
        ? {
            consolidationState: appendConsolidationState(
              scope.consolidationState,
              plan.now,
              plan.metadata.consolidation,
            ),
          }
        : {}),
      ...(LEASED_KINDS.has(plan.kind) && plan.consumedNoteIds.length > 0
        ? { cloudAttempts: 0, nextCloudAttemptAt: null }
        : {}),
      ...(plan.consumedNoteIds.length > 0
        ? { oldestPendingAt: await oldestPendingAt(tx, scope.id) }
        : {}),
    },
  });
  const change = await appendMemoryChange(tx, scope, {
    kind: 'REVISION',
    at: plan.now,
    memoryRevisionId: created.id,
  });
  return {
    ok: true,
    replayed: false,
    revision: memoryRevisionRecord(created),
    cursor: memoryScopeCursor(
      scope.externalId,
      change.feedGeneration,
      change.seq,
    ),
  };
}

export interface CommitMemoryRevisionInput {
  readonly scope: MemoryScopeAddress;
  readonly request: MemoryCommitRequest;
  /** Who commits an unleased kind; a leased commit records its lease's holder. */
  readonly holder: MemoryHolder;
  /**
   * Every note a Cloud run read as input, consumed or not: each must still
   * be one the Cloud may consolidate, else `memory_notes_changed`.
   */
  readonly inputNoteIds?: readonly string[];
  /**
   * Topics the commit deletes because the holder judged them unused: each
   * must still have no use counted, else `memory_notes_changed`.
   */
  readonly prunedTopicPaths?: readonly string[];
  /**
   * A Cloud run's model cost, recorded with its commit so a crash before
   * the debit cannot lose it; see `cloud-charge-store.ts`.
   */
  readonly cloudCharge?: MemoryCloudChargeInput;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}

function sealPuts(
  scopeId: string,
  revisionAdded: number,
  changes: readonly MemoryDocumentChange[],
  env: EncryptionEnv | undefined,
): Map<string, SealedMemoryDocument> | null {
  const sealed = new Map<string, SealedMemoryDocument>();
  for (const change of changes) {
    if (change.op !== 'put') continue;
    if (sha256Hex(change.content) !== change.contentHash) return null;
    const pathIdentity = memoryDocumentIdentity(change.path);
    sealed.set(
      pathIdentity,
      sealMemoryDocument(
        scopeId,
        pathIdentity,
        revisionAdded,
        change.content,
        env,
      ),
    );
  }
  return sealed;
}

/**
 * Records a consolidation, import, merge or manual edit as the scope's next
 * revision, or answers the revision a replay of its commit ID recorded.
 */
export async function commitMemoryRevision(
  input: CommitMemoryRevisionInput,
): Promise<CommitMemoryRevisionResult> {
  const { request } = input;
  const now = input.now ?? new Date();
  if (request.kind === 'manual_edit' && request.consumedNoteIds.length > 0) {
    return memorySyncFailure('memory_invalid_request');
  }
  const oversize = revisionSizeFailure(
    request.changes,
    request.consumedNoteIds,
  );
  if (oversize !== null) return oversize;
  const sealed = sealPuts(
    input.scope.scopeId,
    request.baseRevision + 1,
    request.changes,
    input.env,
  );
  if (sealed === null) return memorySyncFailure('memory_invalid_request');
  const canonical = canonicalCommitRequest(
    request.kind,
    request.baseRevision,
    request.changes,
    request.consumedNoteIds,
    request.metadata,
    null,
    input.prunedTopicPaths ?? [],
  );
  const digest = memoryCommitRequestDigest(canonical, input.env);
  return withLockedMemoryScope(input.scope, async (tx, scope) => {
    if (scope.syncState === 'SUSPENDED') {
      return memorySyncFailure('memory_scope_suspended');
    }
    const replay = await replayedCommit(
      tx,
      scope,
      request.commitId,
      canonical,
      input.env,
    );
    if (replay !== null) return replay;
    const leased = LEASED_KINDS.has(request.kind);
    const holder = leased
      ? await leaseHolder(tx, scope, request.lease, now)
      : memoryHolderColumns(input.holder);
    if ('ok' in holder) return holder;
    const cloudLeased = leased && holder.holderKind === 'CLOUD';
    if (cloudLeased) {
      const withdrawn = await lockedCloudCommitRefusal(tx, scope);
      if (withdrawn !== null) return withdrawn;
    }
    if (request.baseRevision !== scope.revision) {
      return {
        ok: false,
        code: 'memory_revision_conflict',
        headRevision: scope.revision,
      };
    }
    const notesChanged = await unavailableNotes(
      tx,
      scope.id,
      request.consumedNoteIds,
    );
    if (notesChanged !== null) return notesChanged;
    const inputChanged = await cloudIneligibleNoteIds(
      tx,
      scope,
      input.inputNoteIds ?? [],
    );
    if (inputChanged.length > 0) {
      return { ok: false, code: 'memory_notes_changed', noteIds: inputChanged };
    }
    const usedSince = await usedMemoryDocumentPaths(
      tx,
      scope.id,
      input.prunedTopicPaths ?? [],
    );
    if (usedSince.length > 0) {
      return { ok: false, code: 'memory_notes_changed', noteIds: [] };
    }
    const changes = await planChanges(
      tx,
      scope,
      request.changes,
      sealed,
      input.env,
    );
    if ('ok' in changes) return changes;
    const overQuota = storedBytesFailure(scope, changes.puts);
    if (overQuota !== null) return overQuota;
    const committed = await applyCommit(tx, scope, {
      commitId: request.commitId,
      kind: request.kind,
      digest,
      holder,
      metadata: request.metadata,
      ...changes,
      consumedNoteIds: request.consumedNoteIds,
      restoredFromRevision: null,
      now,
    });
    if (cloudLeased && input.cloudCharge !== undefined) {
      await recordMemoryCloudCharge(tx, scope.id, input.cloudCharge, now);
    }
    return committed;
  });
}

/**
 * Writes one document as a manual edit, provided the scope is still at
 * `expectedRevision`; otherwise answers `memory_revision_conflict`.
 */
export async function writeMemoryDocument(input: {
  readonly scope: MemoryScopeAddress;
  readonly commitId: string;
  readonly expectedRevision: number;
  readonly change: MemoryDocumentChange;
  readonly holder: MemoryHolder;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}): Promise<CommitMemoryRevisionResult> {
  return commitMemoryRevision({
    scope: input.scope,
    holder: input.holder,
    now: input.now,
    env: input.env,
    request: {
      commitId: input.commitId,
      kind: 'manual_edit',
      baseRevision: input.expectedRevision,
      lease: null,
      changes: [input.change],
      consumedNoteIds: [],
      metadata: NO_METADATA,
    },
  });
}

function revisionSizeFailure(
  changes: readonly MemoryDocumentChange[],
  consumedNoteIds: readonly string[],
): MemorySyncFailure | null {
  if (changes.length > MEMORY_SYNC_LIMITS.commitChangesMax) {
    return memorySyncFailure('memory_invalid_request');
  }
  const bytes =
    memorySyncJsonBytes(changes) + memorySyncJsonBytes(consumedNoteIds);
  return bytes <= MEMORY_SYNC_LIMITS.commitRequestMaxBytes
    ? null
    : memorySyncFailure('memory_request_too_large');
}

async function planRestore(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  targetRevision: number,
  env: EncryptionEnv | undefined,
): Promise<{
  planned: PlannedChanges;
  oversize: MemorySyncFailure | null;
}> {
  const revision = scope.revision + 1;
  const current = await currentVersions(tx, scope.id);
  const target = await tx.memoryDocumentVersion.findMany({
    where: memoryDocumentsAtRevision(scope.id, targetRevision),
    select: MEMORY_DOCUMENT_VERSION_SELECT,
  });
  const targetIdentities = new Set(
    target.map((version) => version.pathIdentity),
  );
  const puts: PlannedPut[] = [];
  const wire: MemoryDocumentChange[] = [];
  for (const version of target) {
    const existing = current.get(version.pathIdentity);
    if (existing?.id === version.id) continue;
    const content = openMemoryDocument(
      { ...version, scopeId: scope.externalId },
      env,
    );
    wire.push({
      op: 'put',
      path: version.path,
      content,
      contentHash: sha256Hex(content),
    });
    puts.push({
      path: version.path,
      pathIdentity: version.pathIdentity,
      sealed: sealMemoryDocument(
        scope.externalId,
        version.pathIdentity,
        revision,
        content,
        env,
      ),
      replacesVersionId: existing?.id ?? null,
    });
  }
  const deletes = [...current.values()]
    .filter((version) => !targetIdentities.has(version.pathIdentity))
    .map((version) => ({ path: version.path, versionId: version.id }));
  wire.push(
    ...deletes.map(
      (removed): MemoryDocumentChange => ({ op: 'delete', path: removed.path }),
    ),
  );
  return {
    planned: { puts, deletes },
    oversize: revisionSizeFailure(wire, []),
  };
}

/**
 * Restores the documents of a retained revision as the scope's next
 * revision (kind `restore`), provided the scope is still at `baseRevision`.
 */
export async function restoreMemoryRevision(input: {
  readonly scope: MemoryScopeAddress;
  readonly commitId: string;
  readonly targetRevision: number;
  readonly baseRevision: number;
  readonly holder: MemoryHolder;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}): Promise<CommitMemoryRevisionResult> {
  const now = input.now ?? new Date();
  if (input.targetRevision < 1 || input.targetRevision >= input.baseRevision) {
    return memorySyncFailure('memory_invalid_request');
  }
  const canonical = canonicalCommitRequest(
    'restore',
    input.baseRevision,
    [],
    [],
    NO_METADATA,
    input.targetRevision,
    [],
  );
  const digest = memoryCommitRequestDigest(canonical, input.env);
  return withLockedMemoryScope(input.scope, async (tx, scope) => {
    if (scope.syncState === 'SUSPENDED') {
      return memorySyncFailure('memory_scope_suspended');
    }
    const replay = await replayedCommit(
      tx,
      scope,
      input.commitId,
      canonical,
      input.env,
    );
    if (replay !== null) return replay;
    if (input.baseRevision !== scope.revision) {
      return {
        ok: false,
        code: 'memory_revision_conflict',
        headRevision: scope.revision,
      };
    }
    const kept = await tx.memoryRevision.findUnique({
      where: {
        memoryScopeId_revision: {
          memoryScopeId: scope.id,
          revision: input.targetRevision,
        },
      },
      select: { id: true },
    });
    if (kept === null) return memorySyncFailure('memory_history_unavailable');
    const { planned: changes, oversize } = await planRestore(
      tx,
      scope,
      input.targetRevision,
      input.env,
    );
    if (oversize !== null) return oversize;
    const overQuota = storedBytesFailure(scope, changes.puts);
    if (overQuota !== null) return overQuota;
    return applyCommit(tx, scope, {
      commitId: input.commitId,
      kind: 'restore',
      digest,
      holder: memoryHolderColumns(input.holder),
      metadata: NO_METADATA,
      ...changes,
      consumedNoteIds: [],
      restoredFromRevision: input.targetRevision,
      now,
    });
  });
}
