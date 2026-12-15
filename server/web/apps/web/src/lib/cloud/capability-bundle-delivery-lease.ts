import { randomUUID } from 'node:crypto';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

const logger = loggerFor('capability-bundle-delivery-lease');

export const CAPABILITY_BUNDLE_DELIVERY_LEASE_MS = 5 * 60_000;

// Core must stop owning the request comfortably before another sender can
// recover this lease. Keeping this below the lease TTL means a request that is
// still awaiting Core can never overlap a successor's handoff.
export const CAPABILITY_BUNDLE_CORE_HANDOFF_TIMEOUT_MS = 4 * 60_000;

export interface CapabilityBundleDeliveryLease {
  readonly leaseId: string;
  readonly chatExternalId: string;
  readonly stagedDigest: string;
  readonly stateVersion: number;
}

export type CapabilityBundleDeliveryResolution = 'accepted' | 'not-accepted';

export interface ResolvedCapabilityBundleDelivery {
  readonly outcome: CapabilityBundleDeliveryResolution;
  readonly leaseId: string;
  readonly chatExternalId: string;
  readonly stagedDigest: string;
  readonly deliveredDigest: string;
  readonly acceptanceUnknownAt: Date;
  readonly acceptanceUnknownReason: string;
  readonly stateVersion: number;
  readonly activeDigest: string | null;
  readonly pendingDigest: string | null;
}

export class CapabilityBundleDeliveryResolutionError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'CapabilityBundleDeliveryResolutionError';
  }
}

/**
 * One live owner per chat: an existing lease is replaced only once it has
 * expired outside the acceptance window, for crash recovery.
 */
const TAKE_OVER_EXPIRED_LEASE = Prisma.sql`
    ON CONFLICT (chat_id) DO UPDATE
    SET lease_id = EXCLUDED.lease_id,
        staged_digest = EXCLUDED.staged_digest,
        state_version = EXCLUDED.state_version,
        expires_at = EXCLUDED.expires_at,
        delivered_digest = NULL,
        client_request_id = NULL,
        source_kind = NULL,
        source_retry_pending = NULL,
        acceptance_unknown_at = NULL,
        acceptance_unknown_reason = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE cloud_capability_bundle_delivery_leases.acceptance_unknown_at IS NULL
      AND cloud_capability_bundle_delivery_leases.expires_at <= CURRENT_TIMESTAMP
    RETURNING lease_id AS "leaseId"`;

function leaseExpiry(): Date {
  return new Date(Date.now() + CAPABILITY_BUNDLE_DELIVERY_LEASE_MS);
}

/**
 * Claims the exact staged capability state read by the caller. One chat can
 * have one live owner; an expired row is replaced atomically for crash
 * recovery. A stale state snapshot cannot claim a newly staged bundle.
 */
export async function claimCapabilityBundleDelivery(
  chatExternalId: string,
  stagedDigest: string,
  stateVersion: number,
): Promise<CapabilityBundleDeliveryLease | null> {
  const leaseId = randomUUID();
  const rows = await prisma.$queryRaw<Array<{ leaseId: string }>>(Prisma.sql`
    INSERT INTO cloud_capability_bundle_delivery_leases (
      chat_id,
      lease_id,
      staged_digest,
      state_version,
      expires_at
    )
    SELECT
      chat.id,
      ${leaseId}::uuid,
      ${stagedDigest},
      ${stateVersion},
      ${leaseExpiry()}
    FROM cloud_chats AS chat
    WHERE chat.external_id = ${chatExternalId}::uuid
      AND chat.capability_bundle_state_version = ${stateVersion}
      AND COALESCE(
        chat.pending_capability_bundle_digest,
        chat.retry_capability_bundle_digest
      ) = ${stagedDigest}
    ${TAKE_OVER_EXPIRED_LEASE}
  `);
  if (rows[0]?.leaseId !== leaseId) return null;
  return { leaseId, chatExternalId, stagedDigest, stateVersion };
}

/**
 * Claims the chat's delivery for a turn that hands Core no bundle but must
 * run on the one it read (CAN-10104): granted only while the chat still holds
 * `stateVersion` with nothing staged and `activeDigest` active, so no other
 * handoff can reach Core until it is released. It never enters a handoff, so
 * an expired one is replaced as any other.
 */
export async function claimCapabilityBundleFence(
  chatExternalId: string,
  activeDigest: string | null,
  stateVersion: number,
): Promise<CapabilityBundleDeliveryLease | null> {
  const leaseId = randomUUID();
  const stagedDigest = activeDigest ?? '';
  const rows = await prisma.$queryRaw<Array<{ leaseId: string }>>(Prisma.sql`
    INSERT INTO cloud_capability_bundle_delivery_leases (
      chat_id,
      lease_id,
      staged_digest,
      state_version,
      expires_at
    )
    SELECT chat.id, ${leaseId}::uuid, ${stagedDigest}, ${stateVersion},
           ${leaseExpiry()}
    FROM cloud_chats AS chat
    WHERE chat.external_id = ${chatExternalId}::uuid
      AND chat.capability_bundle_state_version = ${stateVersion}
      AND chat.pending_capability_bundle_digest IS NULL
      AND chat.retry_capability_bundle_digest IS NULL
      AND chat.active_capability_bundle_digest IS NOT DISTINCT FROM ${activeDigest}::text
    ${TAKE_OVER_EXPIRED_LEASE}
  `);
  if (rows[0]?.leaseId !== leaseId) return null;
  return { leaseId, chatExternalId, stagedDigest, stateVersion };
}

/** Renews and fences ownership immediately before the Core handoff. */
export async function renewCapabilityBundleDelivery(
  lease: CapabilityBundleDeliveryLease,
): Promise<boolean> {
  const updated = await prisma.cloudCapabilityBundleDeliveryLease.updateMany({
    where: {
      leaseId: lease.leaseId,
      stagedDigest: lease.stagedDigest,
      stateVersion: lease.stateVersion,
      expiresAt: { gt: new Date() },
      acceptanceUnknownAt: null,
    },
    data: { expiresAt: leaseExpiry() },
  });
  return updated.count === 1;
}

/** Releases only the caller's lease; a recovered successor is never deleted. */
export async function releaseCapabilityBundleDelivery(
  lease: CapabilityBundleDeliveryLease,
): Promise<void> {
  await prisma.cloudCapabilityBundleDeliveryLease.deleteMany({
    where: { leaseId: lease.leaseId, acceptanceUnknownAt: null },
  });
}

/** Remove any lease that never crossed into the durable acceptance window. */
export async function clearUnacceptedCapabilityBundleDelivery(
  chatExternalId: string,
): Promise<void> {
  await prisma.cloudCapabilityBundleDeliveryLease.deleteMany({
    where: {
      chat: { externalId: chatExternalId },
      acceptanceUnknownAt: null,
    },
  });
}

/**
 * Makes the Core acceptance window durable before network I/O begins. Once
 * this succeeds, expiry cannot authorize a successor: only an exact accepted
 * or not-accepted resolution can remove the row.
 */
export async function beginCapabilityBundleDeliveryHandoff(
  lease: CapabilityBundleDeliveryLease,
  deliveredDigest: string,
  clientRequestId?: string,
): Promise<boolean> {
  return await prisma.$transaction(async (tx) => {
    const initial = await tx.cloudCapabilityBundleDeliveryLease.findUnique({
      where: { leaseId: lease.leaseId },
      select: { chatId: true },
    });
    if (initial === null) return false;
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM cloud_chats WHERE id = ${initial.chatId} FOR UPDATE
    `);
    await tx.$queryRaw(Prisma.sql`
      SELECT chat_id
      FROM cloud_capability_bundle_delivery_leases
      WHERE lease_id = ${lease.leaseId}::uuid
      FOR UPDATE
    `);
    const delivery = await tx.cloudCapabilityBundleDeliveryLease.findUnique({
      where: { leaseId: lease.leaseId },
      include: {
        chat: {
          select: {
            externalId: true,
            pendingCapabilityBundleDigest: true,
            retryCapabilityBundleDigest: true,
            pendingCapabilityBundleRetry: true,
            capabilityBundleStateVersion: true,
          },
        },
      },
    });
    if (
      delivery === null ||
      delivery.stagedDigest !== lease.stagedDigest ||
      delivery.stateVersion !== lease.stateVersion ||
      delivery.expiresAt <= new Date() ||
      delivery.acceptanceUnknownAt !== null ||
      delivery.chat.externalId !== lease.chatExternalId ||
      delivery.chat.capabilityBundleStateVersion !== lease.stateVersion
    ) {
      return false;
    }
    const sourceKind =
      delivery.chat.pendingCapabilityBundleDigest === lease.stagedDigest
        ? 'pending'
        : delivery.chat.pendingCapabilityBundleDigest === null &&
            delivery.chat.retryCapabilityBundleDigest === lease.stagedDigest
          ? 'retry'
          : null;
    if (sourceKind === null) return false;

    const hidden = await tx.cloudChat.updateMany({
      where: {
        id: delivery.chatId,
        capabilityBundleStateVersion: lease.stateVersion,
        ...(sourceKind === 'pending'
          ? { pendingCapabilityBundleDigest: lease.stagedDigest }
          : {
              pendingCapabilityBundleDigest: null,
              retryCapabilityBundleDigest: lease.stagedDigest,
            }),
      },
      data: {
        pendingCapabilityBundleDigest: null,
        retryCapabilityBundleDigest: null,
        pendingCapabilityBundleRetry: false,
        capabilityRetryWriterEpoch: { increment: 1 },
        capabilityBundleStateVersion: { increment: 1 },
      },
    });
    if (hidden.count !== 1) return false;
    const marked = await tx.cloudCapabilityBundleDeliveryLease.updateMany({
      where: {
        leaseId: lease.leaseId,
        stagedDigest: lease.stagedDigest,
        stateVersion: lease.stateVersion,
        acceptanceUnknownAt: null,
      },
      data: {
        deliveredDigest,
        clientRequestId: clientRequestId ?? null,
        sourceKind,
        sourceRetryPending: delivery.chat.pendingCapabilityBundleRetry,
        acceptanceUnknownAt: new Date(),
        acceptanceUnknownReason: 'handoff_in_progress',
      },
    });
    if (marked.count !== 1) {
      throw new Error(
        'capability delivery evidence changed while hiding state',
      );
    }
    return true;
  });
}

/** Records why the already-durable unknown handoff did not return a result. */
export async function markCapabilityBundleDeliveryAcceptanceUnknown(
  lease: CapabilityBundleDeliveryLease,
  deliveredDigest: string,
  reason: 'client_timeout' | 'core_request_failed',
): Promise<boolean> {
  const updated = await prisma.cloudCapabilityBundleDeliveryLease.updateMany({
    where: {
      leaseId: lease.leaseId,
      stagedDigest: lease.stagedDigest,
      deliveredDigest,
      stateVersion: lease.stateVersion,
      acceptanceUnknownAt: { not: null },
    },
    data: { acceptanceUnknownReason: reason },
  });
  return updated.count === 1;
}

/**
 * Resolves one uncertain Core handoff. The accepted branch promotes exactly
 * the delivered digest only while the chat still matches the immutable source
 * anchor captured by the lease. Both branches fence on all recorded evidence.
 */
export async function resolveCapabilityBundleDelivery(
  leaseId: string,
  deliveredDigest: string,
  outcome: CapabilityBundleDeliveryResolution,
  adminId?: number,
): Promise<ResolvedCapabilityBundleDelivery> {
  const resolved = await prisma.$transaction(async (tx) => {
    const initial = await tx.cloudCapabilityBundleDeliveryLease.findUnique({
      where: { leaseId },
      select: { chatId: true },
    });
    if (initial === null) {
      throw new CapabilityBundleDeliveryResolutionError(
        404,
        'Capability bundle delivery was not found',
      );
    }

    // Every capability-state mutation takes the chat row before the delivery
    // row, so admin reconciliation cannot invert another writer's lock order.
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM cloud_chats WHERE id = ${initial.chatId} FOR UPDATE
    `);
    await tx.$queryRaw(Prisma.sql`
      SELECT chat_id
      FROM cloud_capability_bundle_delivery_leases
      WHERE lease_id = ${leaseId}::uuid
      FOR UPDATE
    `);

    const delivery = await tx.cloudCapabilityBundleDeliveryLease.findUnique({
      where: { leaseId },
      include: {
        chat: {
          select: {
            externalId: true,
            activeCapabilityBundleDigest: true,
            pendingCapabilityBundleDigest: true,
            retryCapabilityBundleDigest: true,
            pendingCapabilityBundleRetry: true,
            capabilityBundleStateVersion: true,
          },
        },
      },
    });
    if (delivery === null) {
      throw new CapabilityBundleDeliveryResolutionError(
        404,
        'Capability bundle delivery was not found',
      );
    }
    if (
      delivery.acceptanceUnknownAt === null ||
      delivery.acceptanceUnknownReason === null ||
      (delivery.sourceKind !== 'pending' && delivery.sourceKind !== 'retry') ||
      delivery.sourceRetryPending === null ||
      delivery.deliveredDigest !== deliveredDigest
    ) {
      throw new CapabilityBundleDeliveryResolutionError(
        409,
        'Capability bundle delivery evidence does not match',
      );
    }
    if (
      delivery.chat.capabilityBundleStateVersion !==
        delivery.stateVersion + 1 ||
      delivery.chat.pendingCapabilityBundleDigest !== null ||
      delivery.chat.retryCapabilityBundleDigest !== null
    ) {
      throw new CapabilityBundleDeliveryResolutionError(
        409,
        'Chat capability state no longer matches the delivery anchor',
      );
    }

    const evidence = {
      outcome,
      leaseId,
      chatExternalId: delivery.chat.externalId,
      stagedDigest: delivery.stagedDigest,
      deliveredDigest,
      acceptanceUnknownAt: delivery.acceptanceUnknownAt,
      acceptanceUnknownReason: delivery.acceptanceUnknownReason,
    } as const;

    if (outcome === 'not-accepted') {
      const deleted = await tx.cloudCapabilityBundleDeliveryLease.deleteMany({
        where: {
          leaseId,
          deliveredDigest,
          acceptanceUnknownAt: { not: null },
        },
      });
      if (deleted.count !== 1) {
        throw new CapabilityBundleDeliveryResolutionError(
          409,
          'Capability bundle delivery changed during resolution',
        );
      }
      const restored = await tx.cloudChat.updateMany({
        where: {
          id: delivery.chatId,
          capabilityBundleStateVersion: delivery.stateVersion + 1,
          pendingCapabilityBundleDigest: null,
          retryCapabilityBundleDigest: null,
        },
        data: {
          pendingCapabilityBundleDigest:
            delivery.sourceKind === 'pending' ? delivery.stagedDigest : null,
          retryCapabilityBundleDigest:
            delivery.sourceKind === 'retry' ? delivery.stagedDigest : null,
          pendingCapabilityBundleRetry: delivery.sourceRetryPending,
          capabilityRetryWriterEpoch: { increment: 1 },
          capabilityBundleStateVersion: { increment: 1 },
        },
      });
      if (restored.count !== 1) {
        throw new CapabilityBundleDeliveryResolutionError(
          409,
          'Chat capability state changed during resolution',
        );
      }
      return {
        ...evidence,
        stateVersion: delivery.stateVersion + 2,
        activeDigest: delivery.chat.activeCapabilityBundleDigest,
        pendingDigest:
          delivery.sourceKind === 'pending' ? delivery.stagedDigest : null,
      };
    }

    const retryPending =
      delivery.sourceKind === 'pending' &&
      deliveredDigest !== delivery.stagedDigest &&
      !delivery.sourceRetryPending;
    if (delivery.clientRequestId !== null) {
      // `clientRequestId` is client-chosen, so a reused one must not raise a
      // unique violation here: that would abort this transaction and strand
      // the lease in acceptance-unknown, wedging the chat. Receipts are
      // immutable and the first one recorded the fingerprint Core used, so a
      // repeat is a no-op rather than an overwrite.
      await tx.cloudCapabilityBundleReplayReceipt.upsert({
        where: {
          chatExternalId_clientRequestId: {
            chatExternalId: delivery.chat.externalId,
            clientRequestId: delivery.clientRequestId,
          },
        },
        create: {
          chatExternalId: delivery.chat.externalId,
          clientRequestId: delivery.clientRequestId,
          deliveredDigest,
        },
        update: {},
      });
    }
    const deleted = await tx.cloudCapabilityBundleDeliveryLease.deleteMany({
      where: {
        leaseId,
        deliveredDigest,
        acceptanceUnknownAt: { not: null },
      },
    });
    if (deleted.count !== 1) {
      throw new CapabilityBundleDeliveryResolutionError(
        409,
        'Capability bundle delivery changed during resolution',
      );
    }
    const updated = await tx.cloudChat.updateMany({
      where: {
        id: delivery.chatId,
        capabilityBundleStateVersion: delivery.stateVersion + 1,
        pendingCapabilityBundleDigest: null,
        retryCapabilityBundleDigest: null,
      },
      data: {
        activeCapabilityBundleDigest: deliveredDigest,
        pendingCapabilityBundleDigest: null,
        retryCapabilityBundleDigest: retryPending
          ? delivery.stagedDigest
          : null,
        pendingCapabilityBundleRetry: retryPending,
        capabilityRetryWriterEpoch: { increment: 1 },
        capabilityBundleStateVersion: { increment: 1 },
      },
    });
    if (updated.count !== 1) {
      throw new CapabilityBundleDeliveryResolutionError(
        409,
        'Chat capability state changed during resolution',
      );
    }
    return {
      ...evidence,
      stateVersion: delivery.stateVersion + 2,
      activeDigest: deliveredDigest,
      pendingDigest: null,
    };
  });

  logger.info('Capability bundle delivery acceptance resolved', {
    adminId: adminId ?? null,
    ...resolved,
  });
  return resolved;
}

export async function getCapabilityBundleReplayDigest(
  chatExternalId: string,
  clientRequestId: string,
): Promise<string | undefined> {
  const receipt = await prisma.cloudCapabilityBundleReplayReceipt.findUnique({
    where: {
      chatExternalId_clientRequestId: { chatExternalId, clientRequestId },
    },
    select: { deliveredDigest: true },
  });
  return receipt?.deliveredDigest;
}
