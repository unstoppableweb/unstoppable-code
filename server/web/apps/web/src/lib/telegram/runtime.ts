import 'server-only';
import { randomUUID } from 'node:crypto';
import { WEB_BRANDS } from '@canopy/brand/web';
import { resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { createTelegramAdapter } from '@/lib/messaging-channels/adapters/telegram/adapter';
import {
  createTelegramBotApi,
  type TelegramBotApi,
  type TelegramCredential,
} from '@/lib/messaging-channels/adapters/telegram/bot-api';
import type { TelegramCopyContext } from '@/lib/messaging-channels/adapters/telegram/copy';
import {
  createChannelWorkers,
  type ChannelWorkers,
} from '@/lib/messaging-channels/core/channel-workers';
import type { ChannelAdapter } from '@/lib/messaging-channels/core/contract';
import type { ChannelIngressDeps } from '@/lib/messaging-channels/core/ingress';
import {
  resolveLinkTarget,
  signedInChannelGate,
  type ChannelLinkTarget,
} from '@/lib/messaging-channels/core/link-evaluation';
import {
  channelOrchestratorRoute,
  openChannelOrchestratorSession,
} from '@/lib/messaging-channels/core/orchestrator-session';
import { dispatchActionToolNames } from '@/lib/messaging-channels/core/turn-reading';
import { CHANNEL_LINK_FIRST_PARTY_CLIENTS } from '@/lib/messaging-channels/first-party-clients';
import {
  publishChannelDispatchJob,
  publishChannelReplyJob,
} from '@/lib/messaging-channels/runtime/jobs';
import {
  PRISMA_CHANNEL_DISPATCH_EVENT_STORE,
  PRISMA_CHANNEL_DISPATCH_STORE,
  PRISMA_CHANNEL_EVENT_STORE,
  PRISMA_CHANNEL_FOLLOW_UP_STORE,
  PRISMA_CHANNEL_LINK_STORE,
  PRISMA_CHANNEL_REPLY_STORE,
  PRISMA_CHANNEL_SETUP_NOTICE_STORE,
  type ChannelEventRow,
} from '@/lib/messaging-channels/stores/prisma-channel-stores';
import { touchConnectionLastUsed } from '@/lib/oauth-server/bearer';
import { canonicalOriginFor } from '@/lib/oauth-server/issuer';
import { abortableSleep } from '@/lib/slack/worker-composition';
import {
  readTelegramConfig,
  TELEGRAM_API_BASE_URL,
  TELEGRAM_BOT_BRAND_ID,
  type TelegramConfig,
} from './config';

const log = loggerFor('telegram/worker');

let botApi: TelegramBotApi | undefined;

export function telegramBotApi(): TelegramBotApi {
  botApi ??= createTelegramBotApi({
    fetch: (input, init) => fetch(input, init),
    baseUrl: TELEGRAM_API_BASE_URL,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  return botApi;
}

export function telegramCredentialOf(
  config: TelegramConfig,
): TelegramCredential {
  return {
    token: config.token,
    botId: config.botId,
    username: config.username,
  };
}

export function resolveTelegramCopyContext(
  env: NodeJS.ProcessEnv = process.env,
): TelegramCopyContext | null {
  const brand = resolveBrandById(TELEGRAM_BOT_BRAND_ID);
  if (brand === null) return null;
  let origin = canonicalOriginFor(TELEGRAM_BOT_BRAND_ID, env);
  if (origin === null) {
    const authUrl = env.BETTER_AUTH_URL?.trim();
    if (authUrl) {
      try {
        origin = new URL(authUrl).origin;
      } catch {
        origin = null;
      }
    }
  }
  if (origin === null) return null;
  return { product: brand.displayName, origin: origin.replace(/\/+$/, '') };
}

export function telegramAdapterFor(
  config: TelegramConfig,
  copy: TelegramCopyContext,
): ChannelAdapter<TelegramCredential> {
  return createTelegramAdapter({
    bot: { botId: config.botId, username: config.username },
    webhookSecret: config.webhookSecret,
    copy,
    api: telegramBotApi(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

function isIngressEnabledFor(
  config: TelegramConfig,
  realm: string,
): Promise<boolean> {
  return Promise.resolve(realm === config.botId);
}

export function telegramIngressDeps(
  config: TelegramConfig,
): ChannelIngressDeps {
  return {
    store: PRISMA_CHANNEL_EVENT_STORE,
    publishDispatch: publishChannelDispatchJob,
    isEnabled: (message) => isIngressEnabledFor(config, message.address.realm),
    now: () => new Date(),
    onStampFailed: (key) =>
      log.warn('telegram_ingress.stamp_failed', {
        realm: key.realm,
        eventKey: key.eventKey,
      }),
    onIngressFailed: (key, error) =>
      log.error('telegram_ingress.failed', {
        realm: key.realm,
        eventKey: key.eventKey,
        error: error instanceof Error ? error.name : 'unknown',
      }),
  };
}

async function readPresence(
  userId: number,
  timeoutMs: number,
): Promise<readonly { readonly deviceId: string; readonly name: string }[]> {
  try {
    const { readComputerPresence } =
      await import('@/lib/mcp-server/remotes/direct/presence');
    return await readComputerPresence(userId, { timeoutMs });
  } catch {
    return [];
  }
}

export async function resolveTelegramSender(
  row: Pick<ChannelEventRow, 'realm' | 'senderId'>,
  config: TelegramConfig,
): Promise<ChannelLinkTarget> {
  if (row.realm !== config.botId) return { ok: false, reason: 'not_enabled' };
  const link = await PRISMA_CHANNEL_LINK_STORE.loadActiveLink({
    channel: 'telegram',
    realm: row.realm,
    externalUserId: row.senderId,
  });
  return resolveLinkTarget(link, {
    firstPartyClientId: CHANNEL_LINK_FIRST_PARTY_CLIENTS.telegram.clientId,
    deps: { isGateOnFor: signedInChannelGate, readPresence },
  });
}

export function createTelegramWorkers(
  pool: HostedSessionPool,
  env: NodeJS.ProcessEnv = process.env,
): ChannelWorkers | null {
  const config = readTelegramConfig(env);
  const copy = resolveTelegramCopyContext(env);
  if (config === null || copy === null) return null;
  const toolNames = new Set(
    WEB_BRANDS.flatMap((brand) => [...dispatchActionToolNames(brand)]),
  );
  return createChannelWorkers(telegramAdapterFor(config, copy), {
    stores: {
      events: PRISMA_CHANNEL_EVENT_STORE,
      dispatchEvents: PRISMA_CHANNEL_DISPATCH_EVENT_STORE,
      dispatches: PRISMA_CHANNEL_DISPATCH_STORE,
      notices: PRISMA_CHANNEL_SETUP_NOTICE_STORE,
      followUps: PRISMA_CHANNEL_FOLLOW_UP_STORE,
      replies: PRISMA_CHANNEL_REPLY_STORE,
    },
    resolve: (row) => resolveTelegramSender(row, config),
    credential: (realm) =>
      Promise.resolve(
        realm === config.botId ? telegramCredentialOf(config) : null,
      ),
    isIngressEnabled: (realm) => isIngressEnabledFor(config, realm),
    openSession: (input) =>
      openChannelOrchestratorSession(
        input,
        channelOrchestratorRoute('telegram'),
        {
          loadUser: loadHostedAdmissionUser,
          pool: () => pool,
        },
      ),
    publishDispatch: publishChannelDispatchJob,
    publishReply: publishChannelReplyJob,
    markConnectionUsed: (connectionId) => touchConnectionLastUsed(connectionId),
    dispatchActionToolNames: toolNames,
    logger: log,
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: randomUUID,
  });
}
