// ---------------------------------------------------------------------------
// Webhook retention (CAN-9006). What the core posted for a message (its
// answer's text) is deleted 24 hours after the message was sent, as the
// channel core clears a message's own text after a day; the status endpoint
// answers `410 expired` after that. The message row itself is kept for the
// channel event's 7 days, so an idempotency key reused within a week answers
// the first request and starts no second turn.
// ---------------------------------------------------------------------------

import 'server-only';
import { prisma } from '@/lib/prisma';
import {
  CHANNEL_EVENT_ROW_RETENTION_MS,
  CHANNEL_EVENT_TEXT_RETENTION_MS,
} from '../core/sweep';

/** How long a message's answer is kept and readable. */
export const WEBHOOK_ANSWER_RETENTION_MS = CHANNEL_EVENT_TEXT_RETENTION_MS;

const PRUNE_BATCH = 500;
/** Batches per table per pass: up to 5,000 rows each, every few seconds. */
const PRUNE_MAX_BATCHES = 10;

/** Deletes batches until one comes back short, or the per-pass cap. */
async function pruneBatch(
  select: () => Promise<readonly { readonly id: bigint }[]>,
  remove: (ids: bigint[]) => Promise<{ readonly count: number }>,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
    const rows = await select();
    if (rows.length === 0) break;
    const { count } = await remove(rows.map((row) => row.id));
    total += count;
    if (rows.length < PRUNE_BATCH) break;
  }
  return total;
}

/**
 * Deletes expired answers, then expired messages (their remaining posts
 * cascade), in batches. Returns how many rows went.
 */
export async function pruneWebhookMessages(now: Date): Promise<number> {
  const posts = await pruneBatch(
    () =>
      prisma.channelWebhookPost.findMany({
        where: {
          createdAt: {
            lt: new Date(now.getTime() - WEBHOOK_ANSWER_RETENTION_MS),
          },
        },
        select: { id: true },
        take: PRUNE_BATCH,
      }),
    (ids) =>
      prisma.channelWebhookPost.deleteMany({ where: { id: { in: ids } } }),
  );
  const messages = await pruneBatch(
    () =>
      prisma.channelWebhookMessage.findMany({
        where: {
          createdAt: {
            lt: new Date(now.getTime() - CHANNEL_EVENT_ROW_RETENTION_MS),
          },
        },
        select: { id: true },
        take: PRUNE_BATCH,
      }),
    (ids) =>
      prisma.channelWebhookMessage.deleteMany({ where: { id: { in: ids } } }),
  );
  return posts + messages;
}
