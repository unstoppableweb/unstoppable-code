import { randomUUID } from 'node:crypto';
import {
  MEMORY_SYNC_TIMINGS,
  type MemoryLease,
  type MemoryLeaseFence,
} from '@canopy/protocol/memory-sync';
import type {
  MemoryLeaseReason as DbMemoryLeaseReason,
  MemoryLeaseReleaseOutcome as DbMemoryLeaseReleaseOutcome,
  Prisma,
} from '../../../generated/client';
import { resolveMemorySyncDeviceSession } from './device-store';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import { memoryHolder, type MemoryHolderColumns } from './revision-records';
import { withLockedMemoryScope, type LockedMemoryScope } from './scope-store';

/*
 * Consolidation leases (CAN-5183, contract section 11.1). One holder per
 * scope: a grant takes the scope's next epoch and lasts 90 seconds, renewable
 * up to a 40-minute hard cap from the grant. The epoch fences commits; expiry
 * alone never does. A desktop's acquire extends its own session's live
 * lease; a Cloud holder never extends one by acquiring, so each Cloud run
 * holds a grant of its own (its holder's live lease answers
 * `memory_lease_held`, a lapsed one is replaced under the next epoch). Who
 * may acquire when (D4a, consent) is the lease service's check: the Cloud
 * holder's in cloud-consolidation.ts (PR 8).
 */

type LeaseReason = MemoryLease['reason'];
type LeaseOutcome = 'committed' | 'clean' | 'abandoned' | 'failed';

const DB_LEASE_REASON: Readonly<Record<LeaseReason, DbMemoryLeaseReason>> = {
  scheduled: 'SCHEDULED',
  manual: 'MANUAL',
  rebuild: 'REBUILD',
  first_enable: 'FIRST_ENABLE',
};

const WIRE_LEASE_REASON: Readonly<Record<DbMemoryLeaseReason, LeaseReason>> = {
  SCHEDULED: 'scheduled',
  MANUAL: 'manual',
  REBUILD: 'rebuild',
  FIRST_ENABLE: 'first_enable',
};

const DB_RELEASE_OUTCOME: Readonly<
  Record<LeaseOutcome, DbMemoryLeaseReleaseOutcome>
> = {
  committed: 'COMMITTED',
  clean: 'CLEAN',
  abandoned: 'ABANDONED',
  failed: 'FAILED',
};

const LEASE_SELECT = {
  externalId: true,
  epoch: true,
  holderKind: true,
  holderSessionId: true,
  holderDeviceId: true,
  holderLabel: true,
  holderWorkerId: true,
  reason: true,
  state: true,
  grantedAt: true,
  expiresAt: true,
  maxUntil: true,
  baseRevision: true,
} satisfies Prisma.MemoryLeaseSelect;

type LeaseRow = Prisma.MemoryLeaseGetPayload<{ select: typeof LEASE_SELECT }>;

function memoryLease(row: LeaseRow): MemoryLease {
  return {
    leaseId: row.externalId,
    epoch: row.epoch,
    holder: memoryHolder(row),
    reason: WIRE_LEASE_REASON[row.reason],
    grantedAt: row.grantedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    maxUntil: row.maxUntil.toISOString(),
    baseRevision: row.baseRevision,
  };
}

function renewedExpiry(now: Date, maxUntil: Date): Date {
  return new Date(
    Math.min(
      now.getTime() + MEMORY_SYNC_TIMINGS.leaseTtlMs,
      maxUntil.getTime(),
    ),
  );
}

/** A desktop holds a lease through its current device session. */
export type MemoryLeaseHolderInput =
  | { readonly kind: 'desktop'; readonly sessionId: string }
  | { readonly kind: 'cloud'; readonly workerId: string };

interface HolderIdentity extends MemoryHolderColumns {
  readonly holderSessionId: string | null;
}

async function holderIdentity(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  holder: MemoryLeaseHolderInput,
): Promise<HolderIdentity | MemorySyncFailure> {
  if (holder.kind === 'cloud') {
    return {
      holderKind: 'CLOUD',
      holderSessionId: null,
      holderDeviceId: null,
      holderLabel: null,
      holderWorkerId: holder.workerId,
    };
  }
  const session = await resolveMemorySyncDeviceSession(
    tx,
    scope.userId,
    holder.sessionId,
  );
  if (!session.ok) return session;
  return {
    holderKind: 'DESKTOP',
    holderSessionId: session.session.sessionId,
    holderDeviceId: session.session.deviceId,
    holderLabel: session.session.label,
    holderWorkerId: null,
  };
}

/** Whether an acquire extends the live lease instead of granting anew. */
function extendsOwnLease(row: LeaseRow, holder: HolderIdentity): boolean {
  return (
    holder.holderKind === 'DESKTOP' &&
    row.holderKind === 'DESKTOP' &&
    row.holderSessionId === holder.holderSessionId
  );
}

export type AcquireMemoryLeaseResult =
  | {
      readonly ok: true;
      readonly lease: MemoryLease;
      readonly pendingNoteCount: number;
      /** False when the holder's live lease was extended instead. */
      readonly granted: boolean;
    }
  | MemorySyncFailure;

/** Grants or extends the lease of a scope the caller has locked. */
export async function acquireMemoryLeaseLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  holderInput: MemoryLeaseHolderInput,
  reason: LeaseReason,
  now: Date,
): Promise<AcquireMemoryLeaseResult> {
  if (scope.syncState === 'SUSPENDED') {
    return memorySyncFailure('memory_scope_suspended');
  }
  const holder = await holderIdentity(tx, scope, holderInput);
  if ('ok' in holder) return holder;
  const current = await tx.memoryLease.findUnique({
    where: { memoryScopeId: scope.id },
    select: LEASE_SELECT,
  });
  const pendingNoteCount = await tx.memoryNote.count({
    where: { memoryScopeId: scope.id, state: 'PENDING' },
  });
  const active =
    current !== null &&
    current.state === 'ACTIVE' &&
    current.epoch === scope.leaseEpoch &&
    now.getTime() < current.maxUntil.getTime();
  if (active && extendsOwnLease(current, holder)) {
    const extended = await tx.memoryLease.update({
      where: { memoryScopeId: scope.id },
      data: { expiresAt: renewedExpiry(now, current.maxUntil) },
      select: LEASE_SELECT,
    });
    return {
      ok: true,
      lease: memoryLease(extended),
      pendingNoteCount,
      granted: false,
    };
  }
  if (active && now.getTime() < current.expiresAt.getTime()) {
    return {
      ok: false,
      code: 'memory_lease_held',
      holderKind: current.holderKind === 'CLOUD' ? 'cloud' : 'desktop',
      expiresAt: current.expiresAt,
    };
  }
  const { leaseEpoch: epoch } = await tx.memoryScope.update({
    where: { id: scope.id },
    data: { leaseEpoch: { increment: 1 } },
    select: { leaseEpoch: true },
  });
  const grant = {
    externalId: randomUUID(),
    epoch,
    holderKind: holder.holderKind,
    holderSessionId: holder.holderSessionId,
    holderDeviceId: holder.holderDeviceId,
    holderLabel: holder.holderLabel,
    holderWorkerId: holder.holderWorkerId,
    reason: DB_LEASE_REASON[reason],
    state: 'ACTIVE' as const,
    grantedAt: now,
    expiresAt: new Date(now.getTime() + MEMORY_SYNC_TIMINGS.leaseTtlMs),
    maxUntil: new Date(now.getTime() + MEMORY_SYNC_TIMINGS.leaseMaxHoldMs),
    baseRevision: scope.revision,
    releasedAt: null,
    releaseOutcome: null,
  };
  const granted = await tx.memoryLease.upsert({
    where: { memoryScopeId: scope.id },
    create: { memoryScopeId: scope.id, ...grant },
    update: grant,
    select: LEASE_SELECT,
  });
  return {
    ok: true,
    lease: memoryLease(granted),
    pendingNoteCount,
    granted: true,
  };
}

/**
 * Grants the scope's lease to a holder, or extends a desktop session's own
 * live lease. Another holder's live lease, or a Cloud holder's own, answers
 * `memory_lease_held`.
 */
export async function acquireMemoryLease(input: {
  readonly scope: MemoryScopeAddress;
  readonly holder: MemoryLeaseHolderInput;
  readonly reason: LeaseReason;
  readonly now?: Date;
}): Promise<AcquireMemoryLeaseResult> {
  const now = input.now ?? new Date();
  return withLockedMemoryScope(input.scope, (tx, scope) =>
    acquireMemoryLeaseLocked(tx, scope, input.holder, input.reason, now),
  );
}

function isCurrentGrant(
  row: LeaseRow | null,
  scope: LockedMemoryScope,
  fence: MemoryLeaseFence,
): row is LeaseRow {
  return (
    row !== null &&
    row.state === 'ACTIVE' &&
    row.externalId === fence.leaseId &&
    row.epoch === fence.epoch &&
    row.epoch === scope.leaseEpoch
  );
}

export interface RenewedMemoryLease {
  readonly ok: true;
  readonly lease: MemoryLease;
}

export type RenewMemoryLeaseResult = RenewedMemoryLease | MemorySyncFailure;

/**
 * Extends the current grant by the lease TTL, never past its hard cap, in a
 * scope the caller has locked. A lapsed lease renews while no one else took
 * the scope; a superseded, released or capped one answers
 * `memory_lease_lost`, and a suspended scope renews nothing.
 */
export async function renewMemoryLeaseLocked(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
  fence: MemoryLeaseFence,
  now: Date,
): Promise<RenewMemoryLeaseResult> {
  if (scope.syncState === 'SUSPENDED') {
    return memorySyncFailure('memory_scope_suspended');
  }
  const current = await tx.memoryLease.findUnique({
    where: { memoryScopeId: scope.id },
    select: LEASE_SELECT,
  });
  if (
    !isCurrentGrant(current, scope, fence) ||
    now.getTime() >= current.maxUntil.getTime()
  ) {
    return memorySyncFailure('memory_lease_lost');
  }
  const renewed = await tx.memoryLease.update({
    where: { memoryScopeId: scope.id },
    data: { expiresAt: renewedExpiry(now, current.maxUntil) },
    select: LEASE_SELECT,
  });
  return { ok: true, lease: memoryLease(renewed) };
}

export async function renewMemoryLease(input: {
  readonly scope: MemoryScopeAddress;
  readonly fence: MemoryLeaseFence;
  readonly now?: Date;
}): Promise<RenewMemoryLeaseResult> {
  const now = input.now ?? new Date();
  return withLockedMemoryScope(input.scope, (tx, scope) =>
    renewMemoryLeaseLocked(tx, scope, input.fence, now),
  );
}

export type ReleaseMemoryLeaseResult =
  | { readonly ok: true; readonly released: boolean }
  | MemorySyncFailure;

/** Releases the current grant; a stale or repeated release changes nothing. */
export async function releaseMemoryLease(input: {
  readonly scope: MemoryScopeAddress;
  readonly fence: MemoryLeaseFence;
  readonly outcome: LeaseOutcome;
  readonly now?: Date;
}): Promise<ReleaseMemoryLeaseResult> {
  const now = input.now ?? new Date();
  return withLockedMemoryScope(input.scope, async (tx, scope) => {
    const current = await tx.memoryLease.findUnique({
      where: { memoryScopeId: scope.id },
      select: LEASE_SELECT,
    });
    if (!isCurrentGrant(current, scope, input.fence)) {
      return { ok: true, released: false };
    }
    await tx.memoryLease.update({
      where: { memoryScopeId: scope.id },
      data: {
        state: 'RELEASED',
        releasedAt: now,
        releaseOutcome: DB_RELEASE_OUTCOME[input.outcome],
        expiresAt: new Date(
          Math.min(now.getTime(), current.maxUntil.getTime()),
        ),
      },
    });
    return { ok: true, released: true };
  });
}
