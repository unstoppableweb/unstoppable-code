// ---------------------------------------------------------------------------
// The Bot trigger delivery store over Postgres (CAN-10230). `claim` runs in
// one transaction that first takes `pg_advisory_xact_lock` on the account,
// so the lease check-and-take is decided by one holder at a time across web
// pods and the sweep, and released at commit.
// Every settle and drop matches `state = 'queued'`, and a settle also the
// claim's own `leaseUntil`, so a row another pass re-leased, delivered or
// dropped is never changed by a late settle.
// ---------------------------------------------------------------------------

import 'server-only';
import { BOT_TRIGGER_CLOUD_SOURCES } from '@canopy/protocol/bots/bot-trigger-delivery';
import { prisma } from '@/lib/prisma';
import type { BotTriggerDeliveryStore, BotTriggerIdentity } from './delivery';

function dropped(reason: string) {
  return {
    state: 'dropped',
    dropReason: reason,
    envelopeEnc: null,
    keyVersion: null,
    leaseUntil: null,
  };
}

function queuedOf(userId: number, identity: BotTriggerIdentity) {
  return {
    userId,
    state: 'queued',
    source: identity.source,
    realm: identity.realm,
    externalUserId: identity.externalUserId,
  };
}

const CLAIM_SELECT = {
  id: true,
  externalId: true,
  kind: true,
  dedupeKey: true,
  itemKey: true,
  occurredAt: true,
  envelopeEnc: true,
  keyVersion: true,
} as const;

/** Overflow rows dropped per pass; the rest go on the next one. */
const OVERFLOW_BATCH = 1_000;

export const PRISMA_BOT_TRIGGER_DELIVERY_STORE: BotTriggerDeliveryStore = {
  async queuedIdentities(userId) {
    const groups = await prisma.botTriggerOutboxEvent.groupBy({
      by: ['source', 'realm', 'externalUserId'],
      where: { userId, state: 'queued' },
    });
    const identities: BotTriggerIdentity[] = [];
    for (const group of groups) {
      const source = BOT_TRIGGER_CLOUD_SOURCES.find(
        (known) => known === group.source,
      );
      if (source !== undefined)
        identities.push({
          source,
          realm: group.realm,
          externalUserId: group.externalUserId,
        });
    }
    return identities;
  },
  async drop(userId, identity, reason) {
    const { count } = await prisma.botTriggerOutboxEvent.updateMany({
      where: queuedOf(userId, identity),
      data: dropped(reason),
    });
    return count;
  },
  async capQueued(userId, cap) {
    const overflow = await prisma.botTriggerOutboxEvent.findMany({
      where: { userId, state: 'queued' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: cap,
      take: OVERFLOW_BATCH,
      select: { id: true },
    });
    if (overflow.length === 0) return 0;
    const { count } = await prisma.botTriggerOutboxEvent.updateMany({
      where: { id: { in: overflow.map((row) => row.id) }, state: 'queued' },
      data: dropped('overflow'),
    });
    return count;
  },
  async claim(input) {
    const { userId, identity } = input;
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`bot-trigger-account:${userId}`}, 0))`;
        const queued = queuedOf(userId, identity);
        const live = await tx.botTriggerOutboxEvent.findFirst({
          where: { ...queued, leaseUntil: { gt: input.now } },
          select: { id: true },
        });
        if (live !== null) return null;
        const rows = await tx.botTriggerOutboxEvent.findMany({
          where: { ...queued, createdAt: { gt: input.recordedAfter } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: input.limit,
          select: CLAIM_SELECT,
        });
        if (rows.length > 0)
          await tx.botTriggerOutboxEvent.updateMany({
            where: { id: { in: rows.map((row) => row.id) } },
            data: { leaseUntil: input.leaseUntil, sendCount: { increment: 1 } },
          });
        return { userId, identity, leaseUntil: input.leaseUntil, rows };
      },
      { timeout: 15_000, maxWait: 10_000 },
    );
  },
  async settle(claim, settlement) {
    const held = (ids: readonly number[]) => ({
      id: { in: [...ids] },
      userId: claim.userId,
      state: 'queued',
      leaseUntil: claim.leaseUntil,
    });
    const writes = [];
    if (settlement.delivered.length > 0)
      writes.push(
        prisma.botTriggerOutboxEvent.updateMany({
          where: held(settlement.delivered),
          data: {
            state: 'delivered',
            envelopeEnc: null,
            keyVersion: null,
            leaseUntil: null,
          },
        }),
      );
    if (settlement.invalid.length > 0)
      writes.push(
        prisma.botTriggerOutboxEvent.updateMany({
          where: held(settlement.invalid),
          data: dropped('invalid'),
        }),
      );
    if (settlement.retry.length > 0)
      writes.push(
        prisma.botTriggerOutboxEvent.updateMany({
          where: held(settlement.retry),
          data: { leaseUntil: settlement.retryAt },
        }),
      );
    if (writes.length > 0) await prisma.$transaction(writes);
  },
  async expire(before) {
    const { count } = await prisma.botTriggerOutboxEvent.updateMany({
      where: { state: 'queued', createdAt: { lt: before } },
      data: dropped('expired'),
    });
    return count;
  },
  async deleteSettled(before) {
    const { count } = await prisma.botTriggerOutboxEvent.deleteMany({
      where: {
        state: { in: ['delivered', 'dropped'] },
        createdAt: { lt: before },
      },
    });
    return count;
  },
  async accountsWithQueued(after, limit) {
    const rows = await prisma.$queryRaw<{ user_id: number }[]>`
      SELECT DISTINCT user_id FROM bot_trigger_outbox_events
      WHERE state = 'queued' AND user_id > ${after}
      ORDER BY user_id LIMIT ${limit}`;
    return rows.map((row) => row.user_id);
  },
  async accountsWithQueuedAmong(userIds) {
    if (userIds.length === 0) return [];
    const rows = await prisma.$queryRaw<{ user_id: number }[]>`
      SELECT DISTINCT user_id FROM bot_trigger_outbox_events
      WHERE state = 'queued' AND user_id = ANY(${[...userIds]}::int[])
      ORDER BY user_id`;
    return rows.map((row) => row.user_id);
  },
};
