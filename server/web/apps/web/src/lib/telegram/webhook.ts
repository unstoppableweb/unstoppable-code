// ---------------------------------------------------------------------------
// `POST /api/v1/telegram/webhook` (CAN-9005): the hosted bot's one webhook.
//
// 1. No bot configured: not found, and nothing is read.
// 2. The secret header is checked in constant time before the body is read;
//    a request without the exact secret is refused (401) and touches
//    nothing. Only then is the body read, through a reader that stops at
//    1 MB whatever `Content-Length` says.
// 3. `/start <token>` in a private chat is the deep-link handshake, handled
//    only while the bot takes messages: the link flow consumes the token
//    once and the bot answers in that chat.
// 4. Every other update goes to the channel core's generic endpoint, which
//    records a message once per update id, its text encrypted, and announces
//    it with an IDs-only job; the core answers what Telegram should see.
// ---------------------------------------------------------------------------

import 'server-only';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import {
  commitChannelLinkInTx,
  CHANNEL_LINK_TRANSACTION,
  findChannelLinkComputer,
} from '@/lib/messaging-channels/channel-links';
import { receiveChannelWebhook } from '@/lib/messaging-channels/core/ingress';
import { ensureMessagingFirstPartyClient } from '@/lib/messaging-channels/first-party-clients';
import { escapeTelegramHtml } from '@/lib/messaging-channels/adapters/telegram/format';
import { TELEGRAM_CONNECTIONS_PATH } from '@/lib/messaging-channels/adapters/telegram/copy';
import {
  parseTelegramStart,
  verifyTelegramSecret,
  type TelegramStart,
} from '@/lib/messaging-channels/adapters/telegram/update';
import { PRISMA_CHANNEL_LINK_ATTEMPT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';
import { loggerFor } from '@/lib/logger';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';
import {
  isTelegramIngressEnabled,
  isTelegramRequestsEnabledFor,
} from '@/lib/feature-flags/telegram-requests';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import {
  readTelegramConfig,
  TELEGRAM_BOT_BRAND_ID,
  type TelegramConfig,
} from './config';
import {
  completeTelegramLink,
  maskTelegramAccountEmail,
  type TelegramLinkCompleteDeps,
  type TelegramLinkOutcome,
} from './link';
import {
  resolveTelegramCopyContext,
  telegramAdapterFor,
  telegramBotApi,
  telegramCredentialOf,
  telegramIngressDeps,
} from './runtime';

const log = loggerFor('telegram/webhook');

/** Telegram's own updates are small; anything larger isn't one. */
export const TELEGRAM_WEBHOOK_BODY_MAX = 1_000_000;

const UNNAMED_COMPUTER = 'your computer';

/** What the bot answers a `/start` with. */
export function telegramLinkReplyText(
  outcome: TelegramLinkOutcome,
  context: { readonly product: string; readonly origin: string },
): string {
  const product = escapeTelegramHtml(context.product);
  const settings = `<a href="${escapeTelegramHtml(`${context.origin}${TELEGRAM_CONNECTIONS_PATH}`)}">Settings → Connections</a>`;
  const computer = (name: string): string =>
    `<b>${escapeTelegramHtml(name)}</b>`;
  switch (outcome.kind) {
    case 'linked':
    case 'already_linked':
      return `Connected${outcome.accountLabel === '' ? '' : ` to ${escapeTelegramHtml(outcome.accountLabel)}`}. Messages you send here now start work on ${computer(outcome.computerName)}. To pause or disconnect, go to ${settings} in ${product}.`;
    case 'linked_elsewhere':
      return `This Telegram account is already connected to another ${product} account. To connect it here, first disconnect it in ${settings} on that account, then try again.`;
    case 'hello':
      return outcome.computerName === null
        ? `This Telegram account isn't connected to a computer yet. In ${product}, go to ${settings} and select Connect next to Telegram.`
        : `You're connected. Messages you send here start work on ${computer(outcome.computerName)}.`;
    case 'expired':
      return `This link has expired or was already used. In ${product}, go to ${settings} and select Connect next to Telegram to get a new one.`;
    case 'unavailable':
      return "Telegram requests aren't available for your account yet.";
    case 'computer_unpaired':
      return `That computer isn't set up for agents anymore. In ${product}, go to ${settings} and connect Telegram again.`;
    case 'failed':
      return `Couldn't connect Telegram just now. Try again from ${settings}.`;
  }
}

async function computerName(agentRemoteIdentityId: number): Promise<string> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.agentRemoteIdentity.findUnique({
    where: { id: agentRemoteIdentityId },
    select: { hostedDeviceName: true },
  });
  return row?.hostedDeviceName ?? UNNAMED_COMPUTER;
}

/** The production dependencies of `completeTelegramLink`. */
export const PRISMA_TELEGRAM_LINK_DEPS: TelegramLinkCompleteDeps = {
  config: () => readTelegramConfig(),
  attempts: PRISMA_CHANNEL_LINK_ATTEMPT_STORE,
  loadAccount: async (userId) => {
    const { prisma } = await import('@/lib/prisma');
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        externalId: true,
        email: true,
        status: true,
        isAnonymous: true,
        isServiceAccount: true,
      },
    });
    if (user === null) return null;
    return {
      externalId: user.externalId,
      active:
        user.status === 'ACTIVE' && !user.isAnonymous && !user.isServiceAccount,
      label: maskTelegramAccountEmail(user.email),
    };
  },
  gateEnabledFor: async (userId) => {
    const { prisma } = await import('@/lib/prisma');
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        externalId: true,
        email: true,
        name: true,
        role: true,
        isAnonymous: true,
        // personal-org-memberships: authorization -- the Telegram gate targets flags with the same membership projection API authentication uses.
        organizationUsers: {
          orderBy: { organizationId: 'asc' },
          include: {
            organization: {
              select: { externalId: true, personalOwnerUserId: true },
            },
          },
        },
        organizationTeamUsers: {
          include: {
            organizationTeam: {
              select: { id: true, organizationId: true, externalId: true },
            },
          },
        },
      },
    });
    if (user === null) return false;
    return isTelegramRequestsEnabledFor({
      id: user.id,
      externalId: user.externalId,
      email: user.email,
      name: user.name,
      role: user.role,
      isAnonymous: user.isAnonymous,
      ...projectUserOrganizationContext(user),
    });
  },
  findComputer: findChannelLinkComputer,
  computerName,
  activeLink: async (botId, senderId) => {
    const { prisma } = await import('@/lib/prisma');
    const link = await prisma.channelAccountLink.findFirst({
      where: {
        channel: 'telegram',
        realm: botId,
        externalUserId: senderId,
        unlinkedAt: null,
      },
      select: {
        userId: true,
        linkedAt: true,
        agentRemoteIdentity: { select: { hostedDeviceName: true } },
      },
    });
    if (link === null) return null;
    return {
      userId: link.userId,
      linkedAt: link.linkedAt,
      computerName:
        link.agentRemoteIdentity.hostedDeviceName ?? UNNAMED_COMPUTER,
    };
  },
  consumedAttempt: async (stateHash) => {
    const { prisma } = await import('@/lib/prisma');
    const attempt = await prisma.channelLinkAttempt.findUnique({
      where: { stateHash },
      select: { channel: true, userId: true, consumedAt: true },
    });
    if (
      attempt === null ||
      attempt.channel !== 'telegram' ||
      attempt.consumedAt === null
    )
      return null;
    return { userId: attempt.userId, consumedAt: attempt.consumedAt };
  },
  identity: () => oauthServerIdentityFor(TELEGRAM_BOT_BRAND_ID),
  catalog: MCP_POLICY_CATALOG,
  ensureClient: async () => {
    const { prisma } = await import('@/lib/prisma');
    await ensureMessagingFirstPartyClient(prisma, 'telegram');
  },
  commit: async (commit) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.$transaction(
      (tx) => commitChannelLinkInTx(tx, commit),
      CHANNEL_LINK_TRANSACTION,
    );
  },
};

/** Completes a `/start` and answers it in the person's private chat. */
async function handleStart(
  start: TelegramStart,
  config: TelegramConfig,
): Promise<void> {
  // Nothing is linked or answered while the bot takes no messages; a token
  // is then checked against its own account's flag as well.
  if (!(await isTelegramIngressEnabled(config.botId))) return;
  const outcome = await completeTelegramLink(start, PRISMA_TELEGRAM_LINK_DEPS);
  const context = resolveTelegramCopyContext();
  if (context === null) return;
  const sent = await telegramBotApi().sendMessage(
    telegramCredentialOf(config),
    { chatId: start.chatId, group: false },
    telegramLinkReplyText(outcome, context),
    null,
  );
  if (!sent.ok)
    log.warn('telegram_link.reply_failed', {
      outcome: outcome.kind,
      error: sent.error,
    });
}

/**
 * The body as UTF-8 text, or null once it passes `max` bytes: read chunk by
 * chunk and cancelled at the cap, so neither a missing nor a false
 * `Content-Length` lets a large body be buffered.
 */
export async function readBoundedBody(
  request: Request,
  max: number = TELEGRAM_WEBHOOK_BODY_MAX,
): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > max) return null;
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleTelegramWebhook(
  request: Request,
): Promise<Response> {
  const config = readTelegramConfig();
  if (config === null) return new Response(null, { status: 404 });
  // The secret is a header: check it before reading a byte of the body.
  const verified = verifyTelegramSecret(request.headers, config.webhookSecret);
  if (!verified.ok) {
    log.warn('telegram_webhook.unauthorized', { reason: verified.reason });
    return new Response(null, { status: 401 });
  }
  const rawBody = await readBoundedBody(request);
  if (rawBody === null) return new Response(null, { status: 413 });
  const start = parseTelegramStart(rawBody);
  if (start !== null) {
    await handleStart(start, config);
    return new Response(null, { status: 200 });
  }
  const copy = resolveTelegramCopyContext();
  if (copy === null) return new Response(null, { status: 200 });
  const adapter = telegramAdapterFor(config, copy);
  if (adapter.ingress === undefined) return new Response(null, { status: 200 });
  const result = await receiveChannelWebhook(
    'telegram',
    adapter.ingress,
    request.headers,
    rawBody,
    telegramIngressDeps(config),
  );
  if (result.status !== 200 || result.outcome.startsWith('ignored:'))
    log.info('telegram_webhook.outcome', { outcome: result.outcome });
  return new Response(result.body === '' ? null : result.body, {
    status: result.status,
  });
}
