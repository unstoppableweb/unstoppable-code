// ---------------------------------------------------------------------------
// Cloud worktree purge store (REG-3022 C4). Server-only persistence
// primitives of a tombstoned worktree's purge, beside the worktree store
// (`cloud-worktree-store.ts`), whose lock order and helpers they share:
// project lock, then worktree lock, no lock across Core or GitHub I/O.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  parseCloudProvisioningClaim,
  readSandboxClaimRevision,
  readWorktreeGitSessionClaimKey,
} from './cloud-provisioning-claim';
import {
  parseCloudWorktreeArchiveProgress,
  parseCloudWorktreeRecoveryProgress,
  parseWorktreeExecutionClaims,
  recoverySourceReceipt,
  toStoredWorktreeExecutionClaims,
  type CloudWorktreeRecoveryProgressV1,
  type StoredWorktreeExecutionClaim,
} from './cloud-worktree-jobs';
import {
  parseCloudWorktreeCheckpointReceipt,
  worktreeSandboxName,
} from './cloud-worktree-spec';
import {
  assertTtl,
  claimsJson,
  lockCloudWorktree,
  pendingWorktreeSandboxClaims,
  readWorktreeWorkspaceId,
  withAdded,
} from './cloud-worktree-store';

// The Core purge of a worktree starts only after its irreversible tombstone
// (`purgedAt`, C1). From then on nothing publishes into the row or adopts an
// id back from its retired lists: every job guard, the git-session
// publication and the recovery cutover re-check `purgedAt` under the same
// worktree lock. So what the purge reads under that lock is everything the
// row owns, and a resource found later (a stale worker's late create) can
// only be added to it, never taken out. The purge records each barrier's
// outcome here before it deletes, holds no lock across Core or GitHub I/O,
// and fences every acknowledgement by its own purge lease and the lifecycle
// revision it claimed.

/**
 * How long after a worktree's tombstone the purge may take a barrier's
 * absence as its outcome (R71). Every worktree intent is recorded under a
 * `purgedAt: null` guard and dispatched only after the job guard is checked
 * again, so once tombstoned no new create or session start can be sent; one
 * already sent lands within a job lease (`WORKTREE_JOB_LEASE_MS`, 60 s) plus
 * the longest Core client timeout (`CORE_FETCH_DEFAULT_TIMEOUT_MS`, 60 s).
 * Five minutes leaves a wide margin over both (the R71 pin in
 * `cloud-trash.integration.ts` checks it against both constants).
 */
export const WORKTREE_PURGE_QUIET_WINDOW_MS = 5 * 60_000;

/**
 * The purge lease of the trash sweep's claims, every kind (committed before
 * any I/O; `core_purge_lease_expires_at`), and of each renewal a worktree
 * purge pass takes before its GitHub calls: one length for both.
 */
export const CLOUD_TRASH_PURGE_LEASE_MS = 60_000;

/** One repository of a purged worktree, for its checkpoint-ref journal. */
export interface WorktreePurgeRepository {
  readonly id: number;
  /** The repository's immutable GitHub id; never its owner/name. */
  readonly providerRepoId: string;
  /**
   * Every sandbox whose checkpoint ref may exist in this repository: every
   * stored receipt's source (the repository's last receipt and a running
   * rebuild's frozen ones), the current sandbox and every retired one.
   */
  readonly refSandboxIds: readonly string[];
  readonly checkpointRefCleanup: Prisma.JsonValue | null;
}

/** What a purged worktree owns in Core, and what still holds its purge open. */
export interface WorktreePurgeInventory {
  readonly worktreeId: number;
  readonly externalId: string;
  readonly workspaceId: number;
  readonly lifecycleRevision: number;
  readonly purgedAt: Date;
  readonly corePurgedAt: Date | null;
  readonly coreContextAccountId: string;
  readonly ownerUserId: number;
  /** Current, retired and a running rebuild's candidate. */
  readonly sandboxIds: readonly string[];
  /**
   * The git control session, retired ones, a rebuild's maintenance session
   * and the one an archive attempt recorded. Chat sessions are the chat and
   * history queues' own.
   */
  readonly sessionIds: readonly string[];
  /** Pending sandbox mints; `revision` null for an unreadable token. */
  readonly sandboxClaims: readonly {
    readonly token: string;
    readonly revision: number | null;
  }[];
  /** Pending worktree-owned session starts, by their Core idempotency key. */
  readonly sessionIntents: readonly {
    readonly token: string;
    readonly key: string;
  }[];
  /** Unsettled admitted operations; null when they do not parse. */
  readonly executionClaims: readonly StoredWorktreeExecutionClaim[] | null;
  /** Chats bound to it whose session or history purge is not complete. */
  readonly chatsPending: number;
  /** A job progress that does not parse may name a resource: keep waiting. */
  readonly unreadableProgress: boolean;
  readonly repositories: readonly WorktreePurgeRepository[];
}

/**
 * The barriers a purged worktree's `core_provisioning_claims` hold, read by
 * kind (never by the array's length): sandbox mints with the revision whose
 * deterministic name they may have created (null for an unreadable token,
 * which counts as a mint), and worktree-owned session starts by key.
 */
function pendingPurgeClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): {
  readonly sandboxClaims: readonly {
    readonly token: string;
    readonly revision: number | null;
  }[];
  readonly sessionIntents: readonly {
    readonly token: string;
    readonly key: string;
  }[];
} {
  return {
    sandboxClaims: pendingWorktreeSandboxClaims(row).map((token) => ({
      token,
      revision: readSandboxClaimRevision(token),
    })),
    sessionIntents: row.coreProvisioningClaims.flatMap((token) => {
      const key = readWorktreeGitSessionClaimKey(token);
      return key === null ? [] : [{ token, key }];
    }),
  };
}

/** Whether any mint or session start still holds the purge open. */
function hasPendingPurgeClaims(row: {
  readonly coreProvisioningClaims: readonly string[];
}): boolean {
  const pending = pendingPurgeClaims(row);
  return pending.sandboxClaims.length > 0 || pending.sessionIntents.length > 0;
}

interface PurgeOwnedRow {
  readonly coreSandboxId: string | null;
  readonly retiredCoreSandboxIds: readonly string[];
  readonly gitCoreSessionId: string | null;
  readonly retiredCoreSessionIds: readonly string[];
  readonly recoveryProgress: Prisma.JsonValue | null;
  readonly archiveProgress: Prisma.JsonValue | null;
}

/** Every Core resource the row names, and whether a progress hid some. */
function purgeOwnedResources(row: PurgeOwnedRow): {
  readonly sandboxIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly recovery: CloudWorktreeRecoveryProgressV1 | null;
  readonly unreadableProgress: boolean;
} {
  const recovery =
    row.recoveryProgress === null
      ? null
      : parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  const archive =
    row.archiveProgress === null
      ? null
      : parseCloudWorktreeArchiveProgress(row.archiveProgress);
  return {
    sandboxIds: withAdded(
      [],
      [
        row.coreSandboxId,
        ...row.retiredCoreSandboxIds,
        recovery?.candidate.sandboxId,
      ],
    ),
    sessionIds: withAdded(
      [],
      [
        row.gitCoreSessionId,
        ...row.retiredCoreSessionIds,
        recovery?.candidate.maintenanceSessionId,
        archive?.gitSessionId,
      ],
    ),
    recovery,
    unreadableProgress:
      (row.recoveryProgress !== null && recovery === null) ||
      (row.archiveProgress !== null && archive === null),
  };
}

/**
 * The inventory of a purged worktree, read under the project lock and then
 * the worktree lock; null unless the row exists and is tombstoned. A plain
 * read: it never calls Core and writes nothing.
 */
export async function readWorktreePurgeInventory(
  worktreeId: number,
): Promise<WorktreePurgeInventory | null> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return null;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      include: {
        cloudWorkspace: {
          select: {
            account: { select: { userId: true, coreContextAccountId: true } },
          },
        },
        repositories: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            externalId: true,
            lastCheckpointReceipt: true,
            checkpointRefCleanup: true,
            cloudWorkspaceRepository: { select: { providerRepoId: true } },
          },
        },
      },
    });
    if (row === null || row.purgedAt === null) return null;
    const owned = purgeOwnedResources(row);
    const chatsPending = await tx.cloudChat.count({
      where: {
        cloudWorktreeId: row.id,
        OR: [
          { corePurgedAt: null },
          { coreSessionHistory: { some: { corePurgedAt: null } } },
        ],
      },
    });
    const frozen = owned.recovery?.source;
    return {
      worktreeId: row.id,
      externalId: row.externalId,
      workspaceId: row.cloudWorkspaceId,
      lifecycleRevision: row.lifecycleRevision,
      purgedAt: row.purgedAt,
      corePurgedAt: row.corePurgedAt,
      coreContextAccountId: row.cloudWorkspace.account.coreContextAccountId,
      ownerUserId: row.cloudWorkspace.account.userId,
      sandboxIds: owned.sandboxIds,
      sessionIds: owned.sessionIds,
      ...pendingPurgeClaims(row),
      executionClaims: parseWorktreeExecutionClaims(row.executionClaims),
      chatsPending,
      unreadableProgress: owned.unreadableProgress,
      repositories: row.repositories.map((repository) => ({
        id: repository.id,
        providerRepoId: repository.cloudWorkspaceRepository.providerRepoId,
        refSandboxIds: withAdded(
          [],
          [
            parseCloudWorktreeCheckpointReceipt(
              repository.lastCheckpointReceipt,
            )?.sourceSandboxId,
            frozen === undefined
              ? undefined
              : recoverySourceReceipt(frozen, repository.externalId)
                  ?.sourceSandboxId,
            ...owned.sandboxIds,
          ],
        ),
        checkpointRefCleanup: repository.checkpointRefCleanup,
      })),
    };
  });
}

/** What the purge learned about a purged worktree's barriers from Core. */
export interface WorktreePurgeResolution {
  /** Sandboxes found under the worktree's own name: the row now owns them. */
  readonly retireSandboxIds: readonly string[];
  /** Sessions found under a recorded intent's key. */
  readonly retireSessionIds: readonly string[];
  /** Barriers whose outcome Core showed (a sandbox listed, a session found). */
  readonly settleClaims: readonly string[];
  /**
   * Barriers this pass found no trace of after the quiet window (R71): a
   * typed session-not-found, a deterministic name the full sandbox list does
   * not carry, or an unreadable mint with no live sandbox under the
   * worktree's name. Settled only under the fence (`judgement`).
   */
  readonly absentClaims: readonly string[];
}

/** Why a barrier was settled without Core showing its resource. */
export const PURGE_BARRIER_ABSENT_OUTCOME = 'absent-after-quiet-window';

/** One barrier settled as absent, kept on the row (`purgeBarriers`). */
export interface WorktreePurgeBarrierRecordV1 {
  /**
   * `sandbox` and `session`: the worktree's own mints and session starts;
   * `chat-session`: a start of one of its chats (R77); `unreadable`: a token
   * that names nothing.
   */
  readonly kind: 'sandbox' | 'session' | 'chat-session' | 'unreadable';
  /** The deterministic sandbox name or the session key; null if unreadable. */
  readonly name: string | null;
  readonly outcome: typeof PURGE_BARRIER_ABSENT_OUTCOME;
  readonly settledAt: string;
}

/** The most absent-barrier records a row keeps (the latest ones). */
const MAX_PURGE_BARRIER_RECORDS = 64;

function barrierRecord(
  token: string,
  worktreeExternalId: string,
  now: Date,
): WorktreePurgeBarrierRecordV1 {
  const claim = parseCloudProvisioningClaim(token);
  const common = {
    outcome: PURGE_BARRIER_ABSENT_OUTCOME,
    settledAt: now.toISOString(),
  } as const;
  if (claim?.kind === 'worktree-git-session') {
    return { kind: 'session', name: claim.key, ...common };
  }
  if (claim?.kind === 'sandbox' && claim.revision !== undefined) {
    return {
      kind: 'sandbox',
      name: worktreeSandboxName(worktreeExternalId, claim.revision),
      ...common,
    };
  }
  return { kind: 'unreadable', name: null, ...common };
}

/**
 * The row's `provisioning_progress` with `records` appended to its
 * `purgeBarriers` (the purge's own durable record, beside the other cleanup
 * records kept there); every other key is kept as it is.
 */
function withPurgeBarrierRecords(
  progress: Prisma.JsonValue | null,
  records: readonly WorktreePurgeBarrierRecordV1[],
): Prisma.InputJsonObject {
  const object: Prisma.JsonObject =
    typeof progress === 'object' &&
    progress !== null &&
    !Array.isArray(progress)
      ? progress
      : {};
  const kept = object.purgeBarriers;
  const previous: Prisma.JsonArray = Array.isArray(kept) ? kept : [];
  const appended: (Prisma.InputJsonValue | null)[] = [
    ...previous,
    ...records.map(
      (record): Prisma.InputJsonObject => ({
        kind: record.kind,
        name: record.name,
        outcome: record.outcome,
        settledAt: record.settledAt,
      }),
    ),
  ].slice(-MAX_PURGE_BARRIER_RECORDS);
  return { ...object, purgeBarriers: appended };
}

/**
 * Records what the purge resolved, under the project lock and then the
 * worktree lock, for a tombstoned worktree whose Core purge is still open:
 * the found resources join the retired lists (never the ids the row holds as
 * current) and their barriers settle, in one write, so a resource is always
 * owned before its barrier goes. Those are facts about Core and are recorded
 * whoever holds the purge lease. Settling a barrier as absent is a judgement
 * of this pass, fenced by `judgement`: only for a token still on the row,
 * only past the quiet window measured from the row's own `purgedAt`, and
 * recorded with why (`purgeBarriers`). Returns whether anything was written
 * and which barriers settled as absent.
 */
export async function recordWorktreePurgeResolution(
  worktreeId: number,
  resolution: WorktreePurgeResolution,
  judgement: { readonly fence: WorktreePurgeFence; readonly now: Date },
): Promise<{
  readonly recorded: boolean;
  readonly settledAbsent: readonly string[];
}> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return { recorded: false, settledAbsent: [] };
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
    });
    if (row === null || row.purgedAt === null || row.corePurgedAt !== null) {
      return { recorded: false, settledAbsent: [] };
    }
    // The absence is this pass's own judgement: only while its purge lease
    // and the revision it claimed still hold, and past the quiet window
    // measured from the row's own tombstone.
    const judged =
      row.corePurgeLeaseExpiresAt?.getTime() ===
        judgement.fence.lease.getTime() &&
      row.lifecycleRevision === judgement.fence.lifecycleRevision &&
      judgement.now.getTime() - row.purgedAt.getTime() >
        WORKTREE_PURGE_QUIET_WINDOW_MS;
    const settledAbsent = judged
      ? resolution.absentClaims.filter((token) =>
          row.coreProvisioningClaims.includes(token),
        )
      : [];
    const settled = new Set([...resolution.settleClaims, ...settledAbsent]);
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId, purgedAt: { not: null }, corePurgedAt: null },
      data: {
        retiredCoreSandboxIds: withAdded(
          row.retiredCoreSandboxIds,
          resolution.retireSandboxIds.filter((id) => id !== row.coreSandboxId),
        ),
        retiredCoreSessionIds: withAdded(
          row.retiredCoreSessionIds,
          resolution.retireSessionIds.filter(
            (id) => id !== row.gitCoreSessionId,
          ),
        ),
        coreProvisioningClaims: row.coreProvisioningClaims.filter(
          (claim) => !settled.has(claim),
        ),
        ...(settledAbsent.length === 0
          ? {}
          : {
              provisioningProgress: withPurgeBarrierRecords(
                row.provisioningProgress,
                settledAbsent.map((token) =>
                  barrierRecord(token, row.externalId, judgement.now),
                ),
              ),
            }),
      },
    });
    const recorded = updated.count === 1;
    return { recorded, settledAbsent: recorded ? settledAbsent : [] };
  });
}

/**
 * Settles, as absent, a purged worktree chat's own session starts that Core
 * answered with a typed session not-found in this pass (R77). The chat's
 * claims live on its project (`cloud_workspaces.core_provisioning_claims`),
 * so under the project lock and then its worktree's lock it re-checks that
 * the chat is still purged and bound to that worktree, that the quiet window
 * has passed since the chat's own tombstone (no start can be sent for a
 * purged chat, `beginCloudProvisioning`; one sent before lands within the
 * window), and that each token is still on the project and names this chat.
 * Each settle is recorded on the chat's worktree row, whose purge waits for
 * the chat (`provisioning_progress.purgeBarriers`, kind `chat-session`).
 * Returns the tokens settled. Never used for a Cowork chat.
 */
export async function settleAbsentWorktreeChatClaims(input: {
  readonly chatId: number;
  readonly tokens: readonly string[];
  readonly now: Date;
}): Promise<readonly string[]> {
  if (input.tokens.length === 0) return [];
  const target = await prisma.cloudChat.findUnique({
    where: { id: input.chatId },
    select: { workspaceId: true, cloudWorktreeId: true },
  });
  const worktreeId = target?.cloudWorktreeId ?? null;
  if (target === null || worktreeId === null) return [];
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, target.workspaceId);
    await lockCloudWorktree(tx, worktreeId, target.workspaceId);
    const chat = await tx.cloudChat.findUnique({
      where: { id: input.chatId },
      select: {
        id: true,
        workspaceId: true,
        cloudWorktreeId: true,
        purgedAt: true,
      },
    });
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: target.workspaceId },
      select: { coreProvisioningClaims: true },
    });
    const worktree = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { provisioningProgress: true },
    });
    if (
      chat === null ||
      workspace === null ||
      worktree === null ||
      chat.cloudWorktreeId !== worktreeId ||
      chat.purgedAt === null ||
      input.now.getTime() - chat.purgedAt.getTime() <=
        WORKTREE_PURGE_QUIET_WINDOW_MS
    ) {
      return [];
    }
    const settled = input.tokens.filter((token) => {
      const claim = parseCloudProvisioningClaim(token);
      return (
        workspace.coreProvisioningClaims.includes(token) &&
        claim?.kind === 'session' &&
        claim.chatId === chat.id
      );
    });
    if (settled.length === 0) return [];
    await tx.cloudWorkspace.update({
      where: { id: target.workspaceId },
      data: {
        coreProvisioningClaims: workspace.coreProvisioningClaims.filter(
          (token) => !settled.includes(token),
        ),
      },
    });
    await tx.cloudWorktree.update({
      where: { id: worktreeId },
      data: {
        provisioningProgress: withPurgeBarrierRecords(
          worktree.provisioningProgress,
          settled.map(
            (token): WorktreePurgeBarrierRecordV1 => ({
              kind: 'chat-session',
              name: readSessionClaimKey(token),
              outcome: PURGE_BARRIER_ABSENT_OUTCOME,
              settledAt: input.now.toISOString(),
            }),
          ),
        ),
      },
    });
    return settled;
  });
}

function readSessionClaimKey(token: string): string | null {
  const claim = parseCloudProvisioningClaim(token);
  return claim?.kind === 'session' ? claim.key : null;
}

/**
 * Reaps the execution claims of a purged worktree that a handler abandoned:
 * every claim admitted at least `ttlMs` before `now` (the archive fence's own
 * bound, past any request's Core timeouts). A live handler settles its own;
 * no new claim is admitted on a purged row. Returns how many remain, or null
 * when the row is not purged or its claims do not parse (they keep the purge
 * open).
 */
export async function reapPurgedWorktreeExecutionClaims(
  worktreeId: number,
  input: { readonly now: Date; readonly ttlMs: number },
): Promise<{ readonly remaining: number } | null> {
  assertTtl(input.ttlMs);
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: { purgedAt: true, executionClaims: true },
    });
    if (row === null || row.purgedAt === null) return null;
    const claims = parseWorktreeExecutionClaims(row.executionClaims);
    if (claims === null) return null;
    const cutoff = input.now.getTime() - input.ttlMs;
    const kept = claims.filter(
      (claim) => Date.parse(claim.admittedAt) > cutoff,
    );
    if (kept.length !== claims.length) {
      await tx.cloudWorktree.updateMany({
        where: { id: worktreeId, purgedAt: { not: null } },
        data: {
          executionClaims: claimsJson(toStoredWorktreeExecutionClaims(kept)),
        },
      });
    }
    return { remaining: kept.length };
  });
}

/** The purge lease a worker committed before any I/O, and what it claimed. */
export interface WorktreePurgeFence {
  readonly worktreeId: number;
  readonly lease: Date;
  /** The lifecycle revision the claim read; a tombstoned row keeps it. */
  readonly lifecycleRevision: number;
}

/** One acknowledgement of a purge pass. */
export interface WorktreePurgePassRecord {
  /**
   * Every resource the pass confirmed deleted. Marks the Core purge complete
   * (`corePurgedAt`) only when, re-read under the lock, the row owns nothing
   * else and no barrier or admitted operation remains.
   */
  readonly completed?: {
    readonly sandboxIds: readonly string[];
    readonly sessionIds: readonly string[];
  };
  /** The first accepted Core delete; an earlier one is kept. */
  readonly coreDeleteRequestedAt?: Date;
  /** Checkpoint-ref journals to store, by worktree repository id. */
  readonly refJournals?: ReadonlyMap<number, Prisma.InputJsonObject>;
  /** When the row is next due; null when nothing is scheduled. */
  readonly nextAttemptAt: Date | null;
  /** Ends this worker's purge lease (its last write of the pass). */
  readonly release: boolean;
  /**
   * Extends this worker's purge lease to this time (when it is not
   * released): the pass goes on to its GitHub calls under the new lease.
   */
  readonly renewLeaseUntil?: Date;
}

/**
 * Whether, re-read under the lock, the row owns nothing the pass did not
 * confirm deleted, and no barrier or admitted operation is left.
 */
function completionHolds(
  row: PurgeOwnedRow & {
    readonly coreProvisioningClaims: readonly string[];
    readonly executionClaims: Prisma.JsonValue | null;
  },
  completed: NonNullable<WorktreePurgePassRecord['completed']>,
): boolean {
  const owned = purgeOwnedResources(row);
  const claims = parseWorktreeExecutionClaims(row.executionClaims);
  return (
    !owned.unreadableProgress &&
    !hasPendingPurgeClaims(row) &&
    claims !== null &&
    claims.length === 0 &&
    owned.sandboxIds.every((id) => completed.sandboxIds.includes(id)) &&
    owned.sessionIds.every((id) => completed.sessionIds.includes(id))
  );
}

/** The purge lease column a pass record writes: released, renewed or kept. */
function leaseWrite(record: WorktreePurgePassRecord): {
  readonly corePurgeLeaseExpiresAt?: Date | null;
} {
  if (record.release) return { corePurgeLeaseExpiresAt: null };
  return record.renewLeaseUntil === undefined
    ? {}
    : { corePurgeLeaseExpiresAt: record.renewLeaseUntil };
}

/**
 * Acknowledges one purge pass under the project lock and then the worktree
 * lock, only for the worker whose purge lease still holds, on the tombstoned
 * row at the lifecycle revision it claimed. Unlike the chat and project
 * acknowledgement, the completion is decided again under the lock: a
 * resource recorded since the pass read its inventory keeps the purge open.
 */
export async function recordWorktreePurgePass(
  fence: WorktreePurgeFence,
  record: WorktreePurgePassRecord,
  now: Date,
): Promise<{
  readonly recorded: boolean;
  readonly purged: boolean;
  /** The lease this worker now holds; null once released or lost. */
  readonly lease: Date | null;
}> {
  const lost = { recorded: false, purged: false, lease: null } as const;
  const workspaceId = await readWorktreeWorkspaceId(fence.worktreeId);
  if (workspaceId === null) return lost;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, fence.worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: fence.worktreeId },
    });
    if (
      row === null ||
      row.purgedAt === null ||
      row.lifecycleRevision !== fence.lifecycleRevision ||
      row.corePurgeLeaseExpiresAt?.getTime() !== fence.lease.getTime()
    ) {
      return lost;
    }
    const purged =
      record.completed !== undefined &&
      row.corePurgedAt === null &&
      completionHolds(row, record.completed);
    for (const [repositoryId, journal] of record.refJournals ?? []) {
      await tx.cloudWorktreeRepository.updateMany({
        where: { id: repositoryId, cloudWorktreeId: fence.worktreeId },
        data: { checkpointRefCleanup: journal },
      });
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: {
        id: fence.worktreeId,
        purgedAt: { not: null },
        lifecycleRevision: fence.lifecycleRevision,
        corePurgeLeaseExpiresAt: fence.lease,
      },
      data: {
        ...(purged ? { corePurgedAt: now } : {}),
        ...(record.coreDeleteRequestedAt !== undefined &&
        row.coreDeleteRequestedAt === null
          ? { coreDeleteRequestedAt: record.coreDeleteRequestedAt }
          : {}),
        // A completion refused under the lock is due again at once.
        corePurgeNextAttemptAt:
          record.completed !== undefined && !purged && row.corePurgedAt === null
            ? null
            : record.nextAttemptAt,
        ...leaseWrite(record),
      },
    });
    if (updated.count !== 1) return lost;
    return {
      recorded: true,
      purged,
      lease: record.release ? null : (record.renewLeaseUntil ?? fence.lease),
    };
  });
}

/**
 * Durably records a resource a worker had to delete itself because no row
 * could own it any more (its retain or retire answered false), and whose
 * delete then failed: it joins the purged worktree's retired lists and, when
 * the Core purge was already marked complete, reopens it (`corePurgedAt`
 * and the purge lease cleared, due now), so the purge deletes it and the
 * failure cannot hide behind `corePurgedAt`. False when no row exists (the
 * caller logs).
 */
export async function recordLateWorktreeResourceForPurge(
  worktreeId: number,
  resource: { readonly sandboxId: string } | { readonly sessionId: string },
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return false;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
    });
    if (row === null) return false;
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        ...('sandboxId' in resource
          ? {
              retiredCoreSandboxIds: withAdded(row.retiredCoreSandboxIds, [
                resource.sandboxId,
              ]),
            }
          : {
              retiredCoreSessionIds: withAdded(row.retiredCoreSessionIds, [
                resource.sessionId,
              ]),
            }),
        // Reopened: due now, and a pass still holding the old lease (a
        // ref-only one) can acknowledge nothing more.
        ...(row.corePurgedAt === null
          ? {}
          : {
              corePurgedAt: null,
              corePurgeNextAttemptAt: null,
              corePurgeLeaseExpiresAt: null,
            }),
      },
    });
    return updated.count === 1;
  });
}
