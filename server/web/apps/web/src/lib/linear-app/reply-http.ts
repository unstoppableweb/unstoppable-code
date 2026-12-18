// ---------------------------------------------------------------------------
// `POST /api/v1/linear/replies` (CAN-10221, S6c-1): a member's computer
// posts a Bot's answer to a Linear trigger back as one comment by the app
// (`reply.ts`). Authenticated by a desktop's own key (`OAUTH_DESKTOP`) only,
// as messaging desktop setup authenticates; any other key, and a guest,
// service or inactive account, is refused. Not
// found unless Bot triggers are on for the account and this deployment has
// the Linear app. An agent never calls it (agent-actions `not-agent`): the
// computer's own trigger delivery does.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  BotTriggerReplyRequestSchema,
  botIconAvatarPath,
  type BotTriggerReplyOutcome,
  type BotTriggerReplyResult,
} from '@canopy/protocol/bots/bot-trigger-reply';
import { botIconAvatarPng } from '@/lib/bots/bot-icon-avatar';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import { jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { getLinearAppToken } from './app-token';
import { linearAppWebOrigin, readLinearAppConfig } from './config';
import { postLinearReply, type LinearReplyDeps } from './reply';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;

/** A 10,000-character text in UTF-8, with the envelope around it. */
const MAX_BODY_BYTES = 48 * 1024;

/** The most reply calls one account makes per minute (per process). */
export const LINEAR_REPLY_CALLS_PER_MINUTE = 30;

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

const PRISMA_REPLY_DEPS: LinearReplyDeps = {
  findRow: async (userId, dedupeKey) =>
    (await loadPrisma()).botTriggerOutboxEvent.findUnique({
      where: { userId_dedupeKey: { userId, dedupeKey } },
      select: {
        source: true,
        state: true,
        realm: true,
        externalUserId: true,
        itemKey: true,
      },
    }),
  hasActiveLink: async (userId, realm, externalUserId) =>
    (await (
      await loadPrisma()
    ).channelAccountLink.findFirst({
      where: {
        userId,
        channel: 'linear',
        realm,
        externalUserId,
        unlinkedAt: null,
      },
      select: { id: true },
    })) !== null,
  token: (organizationId) => getLinearAppToken(organizationId),
  // The picture the route serves for the pair, drawn here first so a URL
  // goes out only for one that draws.
  iconUrl: async (icon) => {
    const origin = linearAppWebOrigin();
    if (origin === null) return null;
    await botIconAvatarPng(icon);
    return `${origin}${botIconAvatarPath(icon)}`;
  },
  fetch: (input, init) => fetch(input, init),
};

/**
 * A per-account backstop on reply calls, in this process (pod) only: a cost
 * bound, not a security control.
 */
export function createLinearReplyRateLimit(
  now: () => number = Date.now,
): (userId: number) => boolean {
  const calls = new Map<number, number[]>();
  return (userId) => {
    const at = now();
    const recent = (calls.get(userId) ?? []).filter(
      (time) => at - time < 60_000,
    );
    if (recent.length >= LINEAR_REPLY_CALLS_PER_MINUTE) {
      calls.set(userId, recent);
      return false;
    }
    calls.set(userId, [...recent, at]);
    // Accounts with no recent call are forgotten, so the map stays small.
    if (calls.size > 10_000)
      for (const [key, times] of calls)
        if (times.every((time) => at - time >= 60_000)) calls.delete(key);
    return true;
  };
}

const replyCallAllowed = createLinearReplyRateLimit();

function answer(outcome: BotTriggerReplyOutcome): Response {
  const result: BotTriggerReplyResult = { schemaVersion: 1, outcome };
  return Response.json(result, { headers: NO_STORE });
}

export async function handleLinearReplyPost(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const user = auth.user;
  if (
    user.apiKeySource !== 'OAUTH_DESKTOP' ||
    isGuestPrincipal(user) ||
    user.isServiceAccount ||
    user.status !== 'ACTIVE'
  )
    return jsonError(403, 'Forbidden');
  if (readLinearAppConfig() === null || !(await isBotTriggersEnabledFor(user)))
    return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  if (!body.ok) return body.response;
  const input = BotTriggerReplyRequestSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send one reply.');
  if (!replyCallAllowed(user.id)) return answer('too_many_requests');
  return answer(await postLinearReply(user, input.data, PRISMA_REPLY_DEPS));
}
