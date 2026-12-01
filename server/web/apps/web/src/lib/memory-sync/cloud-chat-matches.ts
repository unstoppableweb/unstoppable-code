import 'server-only';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { openReadToken, sealReadToken } from './cloud-read-tokens';

// Closed, bounded metadata only. Never persist query, snippet or transcript bytes.
const Locator = z.strictObject({
  binding: z.string().length(64),
  chatId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  messageId: z.string().max(512),
  cursor: z.string().max(4096).optional(),
  digest: z.string().length(64),
  position: z
    .number()
    .int()
    .min(0)
    .max(64 * 1024),
  expires: z.number().int(),
});
export type ChatMatch = z.infer<typeof Locator>;
const CAPACITY = 512;
const MAX_SEALED_LENGTH = 65536; // Includes worst-case JSON escaping of Core cursors.
const owner = (userId: number, id: string): string =>
  `chat-match:${userId}:${id}`;

export async function rememberChatMatches(
  userId: number,
  callingChatExternalId: string,
  matches: readonly ChatMatch[],
): Promise<string[]> {
  if (matches.length === 0) return [];
  if (matches.length > 10) throw new Error('Chat match budget exceeded');
  const data = matches.map((match) => {
    const externalId = randomUUID();
    return {
      externalId,
      userId,
      callingChatExternalId,
      sourceChatExternalId: match.chatId,
      bindingHash: match.binding,
      expiresAt: new Date(match.expires),
      sealedLocator: sealReadToken(
        Locator.parse(match),
        owner(userId, externalId),
      ),
    };
  });
  await prisma.$transaction(async (tx) => {
    // Serialize the per-owner cap across healthy replicas, including first use.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    await tx.cloudChatHistoryMatch.deleteMany({
      where: { userId, expiresAt: { lte: new Date(Date.now()) } },
    });
    const evicted = await tx.cloudChatHistoryMatch.findMany({
      where: { userId },
      orderBy: [{ expiresAt: 'desc' }, { id: 'desc' }],
      skip: CAPACITY - data.length,
      select: { id: true },
    });
    await tx.cloudChatHistoryMatch.deleteMany({
      where: { id: { in: evicted.map(({ id }) => id) } },
    });
    await tx.cloudChatHistoryMatch.createMany({ data });
  });
  return data.map(({ externalId }) => externalId);
}

export async function readChatMatch(
  userId: number,
  bindingHash: string,
  id: string,
): Promise<ChatMatch | null> {
  if (!isUuid(id)) return null;
  const row = await prisma.cloudChatHistoryMatch.findFirst({
    where: {
      externalId: id,
      userId,
      bindingHash,
      expiresAt: { gt: new Date(Date.now()) },
    },
    select: { sealedLocator: true },
  });
  if (row === null) return null;
  try {
    return openReadToken(
      Locator,
      row.sealedLocator,
      owner(userId, id),
      MAX_SEALED_LENGTH,
    );
  } catch {
    return null; // Malformed, expired, substituted or retired-key locator.
  }
}

/** Existing hourly external-agent sweep; at most 5000 rows per pass. */
export async function purgeExpiredChatMatches(now: Date): Promise<number> {
  let count = 0;
  for (let batch = 0; batch < 10; batch += 1) {
    const rows = await prisma.cloudChatHistoryMatch.findMany({
      where: { expiresAt: { lte: now } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: 500,
      select: { id: true },
    });
    if (rows.length === 0) break;
    const deleted = await prisma.cloudChatHistoryMatch.deleteMany({
      where: { id: { in: rows.map(({ id }) => id) }, expiresAt: { lte: now } },
    });
    count += deleted.count;
  }
  return count;
}
