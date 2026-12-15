// ---------------------------------------------------------------------------
// The attribution resolver's production wiring (CAN-9800): `users.info` for
// the owner's Slack name, the owner's own `User.image` (never an
// organization member's override), and which public URLs are the owner's Bot
// pictures (their keys in the public store). The dispatch and reply consumers
// share one resolver per worker process, so they share its cache.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { getObjectStore } from '@/lib/object-storage';
import { prisma } from '@/lib/prisma';
import { isOwnBotAvatarKey } from '@/lib/uploads/gcs-config';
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
    ownerBotImages: async (userId) => {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { externalId: true },
      });
      if (user === null) return null;
      const store = await getObjectStore('public');
      return (url) => {
        const key = store.keyFromPublicUrl(url);
        return key !== null && isOwnBotAvatarKey(key, user.externalId);
      };
    },
    now: () => new Date(),
    logger: loggerFor('slack/attribution'),
  });
  return shared;
}
