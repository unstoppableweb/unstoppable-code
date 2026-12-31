import 'server-only';
import { prisma } from '@/lib/prisma';
import {
  CHANNEL_EVENT_ROW_RETENTION_MS,
  CHANNEL_EVENT_TEXT_RETENTION_MS,
} from '../core/sweep';

export const WEBHOOK_ANSWER_RETENTION_MS = CHANNEL_EVENT_TEXT_RETENTION_MS;

const PRUNE_BATCH = 500;
const PRUNE_MAX_BATCHES = 10;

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
