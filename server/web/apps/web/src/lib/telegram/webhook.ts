import 'server-only';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import {
  commitChannelLinkInTx,
  CHANNEL_LINK_TRANSACTION,
  findChannelLinkComputer,
} from '@/lib/messaging-channels/channel-links';
import { receiveChannelWebhook } from '@/lib/messaging-channels/core/ingress';
import { ensureChannelLinkFirstPartyClient } from '@/lib/messaging-channels/first-party-clients';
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

export const TELEGRAM_WEBHOOK_BODY_MAX = 1_000_000;

const UNNAMED_COMPUTER = 'your computer';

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
      select: { isAnonymous: true },
    });
    return user !== null && !user.isAnonymous;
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
    await ensureChannelLinkFirstPartyClient(prisma, 'telegram');
  },
  commit: async (commit) => {
    const { prisma } = await import('@/lib/prisma');
    return prisma.$transaction(
      (tx) => commitChannelLinkInTx(tx, commit),
      CHANNEL_LINK_TRANSACTION,
    );
  },
};

async function handleStart(
  start: TelegramStart,
  config: TelegramConfig,
): Promise<void> {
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
