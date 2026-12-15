// Started Linear installs (CAN-10228) in `channel_link_attempts`, as
// `channel='linear'`, `flow='install'`, the realm the Linear organization id.

import 'server-only';
import { z } from 'zod';
import { isLinearId } from './config';
import type { LinearInstallAttemptStore } from './install-flow';

const LINEAR_CHANNEL = 'linear';
const INSTALL_FLOW = 'install';

const ConsumedRowsSchema = z.array(
  z.object({
    user_id: z.number().int(),
    realm: z.string().nullable(),
    redirect_uri: z.string().nullable(),
  }),
);

export const PRISMA_LINEAR_INSTALL_ATTEMPT_STORE: LinearInstallAttemptStore = {
  countPending: async (userId, now) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.channelLinkAttempt.count({
      where: {
        userId,
        channel: LINEAR_CHANNEL,
        consumedAt: null,
        expiresAt: { gt: now },
      },
    });
  },
  create: async (attempt, now) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.$transaction([
      prisma.channelLinkAttempt.deleteMany({
        where: {
          userId: attempt.userId,
          channel: LINEAR_CHANNEL,
          OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: now } }],
        },
      }),
      prisma.channelLinkAttempt.create({
        data: {
          channel: LINEAR_CHANNEL,
          flow: INSTALL_FLOW,
          stateHash: attempt.stateHash,
          userId: attempt.userId,
          realm: attempt.organizationId,
          expiresAt: attempt.expiresAt,
          redirectUri: attempt.redirectUri,
        },
      }),
    ]);
  },
  consume: async (stateHash, now) => {
    const { prisma } = await import('@/lib/prisma');
    const { Prisma } = await import('../../../generated/client');
    // One conditional update spends the attempt at most once and returns it.
    const rows = ConsumedRowsSchema.parse(
      await prisma.$queryRaw(Prisma.sql`
        UPDATE "channel_link_attempts"
           SET "consumed_at" = ${now},
               "updated_at" = ${now}
         WHERE "channel" = ${LINEAR_CHANNEL}
           AND "flow" = ${INSTALL_FLOW}
           AND "state_hash" = ${stateHash}
           AND "consumed_at" IS NULL
           AND "expires_at" > ${now}
        RETURNING "user_id", "realm", "redirect_uri"
      `),
    );
    const row = rows[0];
    if (
      row === undefined ||
      !isLinearId(row.realm) ||
      row.redirect_uri === null
    )
      return null;
    return {
      userId: row.user_id,
      organizationId: row.realm,
      redirectUri: row.redirect_uri,
    };
  },
};
