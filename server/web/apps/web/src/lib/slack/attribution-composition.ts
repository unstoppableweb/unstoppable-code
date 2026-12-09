// ---------------------------------------------------------------------------
// The attribution resolver's production wiring (CAN-9800): `users.info` for
// the owner's Slack name and the owner's own `User.image` (never an
// organization member's override). The dispatch and reply consumers share
// one resolver per worker process, so they share its cache.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  createSlackAttributionResolver,
  type SlackAttributionResolver,
} from './attribution';
import { SLACK_API_DEFAULT_TIMEOUT_MS, userInfo } from './web-api';

let shared: SlackAttributionResolver | null = null;

/** The worker's one attribution resolver. */
export function slackAttributionResolver(): SlackAttributionResolver {
  shared ??= createSlackAttributionResolver({
    userInfo: (token, user) =>
      userInfo(token, user, { timeoutMs: SLACK_API_DEFAULT_TIMEOUT_MS }),
    ownerImage: async (userId) => {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { image: true },
      });
      return user?.image ?? null;
    },
    now: () => new Date(),
    logger: loggerFor('slack/attribution'),
  });
  return shared;
}
