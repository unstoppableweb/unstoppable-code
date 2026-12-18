// ---------------------------------------------------------------------------
// Route bodies and the Postgres store for a Bot's webhook URL (CAN-10218);
// the rules are in `webhook.ts`.
//
// - `/api/v1/webhook/bots/{token}` (POST): the public call, authenticated
//   only by the token in its path. No session, API key or origin applies.
// - `/api/v1/settings/bot-webhooks` (POST rotate, GET read, DELETE revoke):
//   the signed-in person's own, from a Bot's Triggers tab. Read and Remove
//   work with Bot triggers off, so a person can always stop a URL. Agents
//   never call these (agent-actions allowlist).
// ---------------------------------------------------------------------------

import 'server-only';
import { after } from 'next/server';
import {
  BOT_WEBHOOK_BODY_MAX_BYTES,
  accountBotWebhookReadInputSchema,
  accountBotWebhookRevokeInputSchema,
  accountBotWebhookRotateInputSchema,
} from '@canopy/protocol/settings/account-bot-webhooks';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import {
  createLinearDeliveryWake,
  createLinearOrganizationRate,
} from '@/lib/linear-app/receiver';
import { loggerFor } from '@/lib/logger';
import { WEBHOOK_TOKEN_EVALUATION_SELECT } from '@/lib/messaging-channels/webhook/tokens';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import {
  RequestBodyTooLargeError,
  contentLengthExceeds,
  readRequestBodyWithLimit,
} from '@/lib/uploads/request-body-limit';
import { PRISMA_BOT_TRIGGER_OUTBOX_STORE } from './outbox';
import {
  BOT_WEBHOOK_RATE,
  readBotWebhook,
  receiveBotWebhookCall,
  rotateBotWebhook,
  type BotWebhookBody,
  type BotWebhookDeps,
  type BotWebhookStore,
} from './webhook';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;

const TOKEN_SELECT = {
  ...WEBHOOK_TOKEN_EVALUATION_SELECT,
  botId: true,
  secretEnc: true,
  secretKeyVersion: true,
} as const;

export const PRISMA_BOT_WEBHOOK_STORE: BotWebhookStore = {
  loadByHash: async (tokenHash) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.channelWebhookToken.findUnique({
      where: { tokenHash, purpose: 'bot' },
      select: TOKEN_SELECT,
    });
  },
  loadByExternalId: async (externalId) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.channelWebhookToken.findUnique({
      where: { externalId, purpose: 'bot' },
      select: TOKEN_SELECT,
    });
  },
  rotate: async ({ userId, botId, deviceId, now, max, token }) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.$transaction(async (tx) => {
      // One rotation at a time per account: the last one wins, and two
      // can't pass the cap together.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`bot-webhooks:${userId}`}, 0))`;
      const identity = await tx.agentRemoteIdentity.findFirst({
        where: {
          userId,
          relayDeviceId: deviceId,
          hostedPairedAt: { not: null },
          hostedRemovalRequestedAt: null,
          hostedHostPublicKey: { not: null },
        },
        select: { id: true },
      });
      if (identity === null) return 'computer_not_paired' as const;
      // Other Bots' URLs only: this Bot's are replaced below.
      const others = await tx.channelWebhookToken.count({
        where: { userId, purpose: 'bot', revokedAt: null, NOT: { botId } },
      });
      if (others >= max) return 'too_many_webhooks' as const;
      await tx.channelWebhookToken.updateMany({
        where: { userId, botId, purpose: 'bot', revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.channelWebhookToken.create({
        data: {
          ...token,
          userId,
          botId,
          purpose: 'bot',
          name: 'Bot webhook',
          agentRemoteIdentityId: identity.id,
        },
      });
      return 'created' as const;
    });
  },
  revokeBot: async (userId, botId, now) => {
    const { prisma } = await import('@/lib/prisma');
    await prisma.channelWebhookToken.updateMany({
      where: { userId, botId, purpose: 'bot', revokedAt: null },
      data: { revokedAt: now },
    });
  },
};

const withinRate = createLinearOrganizationRate(BOT_WEBHOOK_RATE);

const wake = createLinearDeliveryWake(
  after,
  async (userId) => {
    try {
      const delivery = await import('@/lib/linear-app/delivery');
      await delivery.deliverQueuedBotTriggers(userId);
    } catch (error) {
      loggerFor('bot-webhook').warn('Bot webhook wake failed', {
        userId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  },
  (userId) =>
    loggerFor('bot-webhook').warn('Bot webhook wake unscheduled', { userId }),
);

export const DEFAULT_BOT_WEBHOOK_DEPS: BotWebhookDeps = {
  store: PRISMA_BOT_WEBHOOK_STORE,
  outbox: PRISMA_BOT_TRIGGER_OUTBOX_STORE,
  isEnabledFor: isBotTriggersEnabledFor,
  withinRate,
  wake,
  now: () => new Date(),
};

async function readCallBody(request: Request): Promise<BotWebhookBody> {
  if (
    contentLengthExceeds(
      request.headers.get('content-length'),
      BOT_WEBHOOK_BODY_MAX_BYTES,
    )
  )
    return { kind: 'too_large' };
  try {
    const bytes = await readRequestBodyWithLimit(
      request,
      BOT_WEBHOOK_BODY_MAX_BYTES,
    );
    // Text, whatever its type: the event shows it as data.
    return { kind: 'text', text: new TextDecoder().decode(bytes) };
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return { kind: 'too_large' };
    throw error;
  }
}

/** `POST /api/v1/webhook/bots/{token}`. */
export async function handleBotWebhookCall(
  request: Request,
  secret: string,
): Promise<Response> {
  const answer = await receiveBotWebhookCall(DEFAULT_BOT_WEBHOOK_DEPS, {
    secret,
    idempotencyKey: request.headers.get('idempotency-key'),
    readBody: () => readCallBody(request),
  });
  return Response.json(answer.body, {
    status: answer.status,
    headers: { ...NO_STORE, ...answer.headers },
  });
}

async function signedIn(request: Request) {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth;
  return {
    ok: true as const,
    user: { ...auth.user, isAnonymous: auth.user.isAnonymous === true },
  };
}

/** `account.webhook.bots.rotate`: Create URL and Regenerate. */
export async function handleBotWebhookRotate(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountBotWebhookRotateInputSchema.safeParse(body.body);
  if (!input.success)
    return jsonError(400, 'Send the Bot and the computer it runs on.');
  return Response.json(
    await rotateBotWebhook(DEFAULT_BOT_WEBHOOK_DEPS, auth.user, input.data),
    { headers: NO_STORE },
  );
}

/** `account.webhook.bots.read`. */
export async function handleBotWebhookRead(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const input = accountBotWebhookReadInputSchema.safeParse({
    webhookId: new URL(request.url).searchParams.get('webhookId'),
  });
  if (!input.success) return jsonError(400, 'Send a webhook id.');
  return Response.json(
    await readBotWebhook(
      PRISMA_BOT_WEBHOOK_STORE,
      auth.user.id,
      input.data.webhookId,
    ),
    { headers: NO_STORE },
  );
}

/** `account.webhook.bots.revoke`: Remove. */
export async function handleBotWebhookRevoke(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const input = accountBotWebhookRevokeInputSchema.safeParse({
    botId: new URL(request.url).searchParams.get('botId'),
  });
  if (!input.success) return jsonError(400, 'Send a Bot id.');
  await PRISMA_BOT_WEBHOOK_STORE.revokeBot(
    auth.user.id,
    input.data.botId,
    new Date(),
  );
  return Response.json({ ok: true }, { headers: NO_STORE });
}
