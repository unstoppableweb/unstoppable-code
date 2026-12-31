import 'server-only';
import { randomUUID } from 'node:crypto';
import { resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { createDiscordAdapter } from '@/lib/messaging-channels/adapters/discord/adapter';
import type { DiscordCopyContext } from '@/lib/messaging-channels/adapters/discord/copy';
import type { DiscordCredential } from '@/lib/messaging-channels/adapters/discord/egress';
import type { DiscordFetch } from '@/lib/messaging-channels/adapters/discord/rest';
import {
  createChannelWorkers,
  type ChannelWorkerDeps,
  type ChannelWorkers,
} from '@/lib/messaging-channels/core/channel-workers';
import {
  resolveLinkTarget,
  signedInChannelGate,
} from '@/lib/messaging-channels/core/link-evaluation';
import {
  channelOrchestratorRoute,
  openChannelOrchestratorSession,
} from '@/lib/messaging-channels/core/orchestrator-session';
import { dispatchActionToolNames } from '@/lib/messaging-channels/core/turn-reading';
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
import { readDiscordConfig, type DiscordConfig } from './config';
import { DISCORD_FIRST_PARTY_CLIENT_ID } from './first-party-client';
import {
  PRISMA_DISCORD_GUILD_INSTALL_STORE,
  type DiscordGuildInstallStore,
} from './guild-installs';
import {
  PRISMA_DISCORD_INTERACTION_TOKEN_STORE,
  type DiscordInteractionTokenStore,
} from './interaction-tokens';
import {
  publishDiscordDispatchJob,
  publishDiscordReplyJob,
} from './job-publisher';

export const DISCORD_BOT_BRAND_ID = 'unstoppable-code';

export function resolveDiscordBotCopyContext(
  env: NodeJS.ProcessEnv = process.env,
): DiscordCopyContext | null {
  const brand = resolveBrandById(DISCORD_BOT_BRAND_ID);
  if (brand === null) return null;
  let origin = canonicalOriginFor(DISCORD_BOT_BRAND_ID, env);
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

function toolNames(): ReadonlySet<string> {
  const brand = resolveBrandById(DISCORD_BOT_BRAND_ID);
  return brand === null
    ? new Set(['DispatchAction'])
    : dispatchActionToolNames(brand);
}

export interface DiscordWorkersOptions {
  readonly pool: () => HostedSessionPool;
  readonly fetch?: DiscordFetch;
  readonly config?: () => DiscordConfig | null;
  readonly installs?: DiscordGuildInstallStore;
  readonly tokens?: DiscordInteractionTokenStore;
  readonly copy?: DiscordCopyContext;
}

export async function isDiscordRealmEnabled(
  realm: string,
  config: DiscordConfig | null,
  installs: DiscordGuildInstallStore = PRISMA_DISCORD_GUILD_INSTALL_STORE,
): Promise<boolean> {
  if (config === null) return false;
  return installs.isInstalled(config.applicationId, realm);
}

export function createDiscordWorkers(
  options: DiscordWorkersOptions,
): ChannelWorkers | null {
  const readConfig = options.config ?? (() => readDiscordConfig());
  const copy = options.copy ?? resolveDiscordBotCopyContext();
  if (readConfig() === null || copy === null) return null;
  const installs = options.installs ?? PRISMA_DISCORD_GUILD_INSTALL_STORE;
  const tokens = options.tokens ?? PRISMA_DISCORD_INTERACTION_TOKEN_STORE;
  const fetchImpl: DiscordFetch =
    options.fetch ?? ((input, init) => fetch(input, init));
  const adapter = createDiscordAdapter({ fetch: fetchImpl, copy });
  const route = channelOrchestratorRoute('discord');
  const deps: ChannelWorkerDeps<DiscordCredential, ChannelEventRow> = {
    stores: {
      events: PRISMA_CHANNEL_EVENT_STORE,
      dispatchEvents: PRISMA_CHANNEL_DISPATCH_EVENT_STORE,
      dispatches: PRISMA_CHANNEL_DISPATCH_STORE,
      notices: PRISMA_CHANNEL_SETUP_NOTICE_STORE,
      followUps: PRISMA_CHANNEL_FOLLOW_UP_STORE,
      replies: PRISMA_CHANNEL_REPLY_STORE,
    },
    resolve: async (row) => {
      const config = readConfig();
      if (config === null) return { ok: false, reason: 'not_enabled' };
      const link = await PRISMA_CHANNEL_LINK_STORE.loadActiveLink({
        channel: 'discord',
        realm: config.applicationId,
        externalUserId: row.senderId,
      });
      return resolveLinkTarget(link, {
        firstPartyClientId: DISCORD_FIRST_PARTY_CLIENT_ID,
        deps: {
          isGateOnFor: signedInChannelGate,
          readPresence: async (userId, timeoutMs) => {
            try {
              const { readComputerPresence } =
                await import('@/lib/mcp-server/remotes/direct/presence');
              return await readComputerPresence(userId, { timeoutMs });
            } catch {
              return [];
            }
          },
        },
      });
    },
    credential: async (realm) => {
      const config = readConfig();
      if (config === null) return null;
      if (!(await installs.isInstalled(config.applicationId, realm)))
        return null;
      return {
        botToken: config.botToken,
        applicationId: config.applicationId,
        botUserId: config.applicationId,
        interactionToken: (interactionId) =>
          tokens.read(config.applicationId, interactionId, new Date()),
        claimOriginal: (interactionId, key) =>
          tokens.claim(config.applicationId, interactionId, key),
      };
    },
    isIngressEnabled: (realm) =>
      isDiscordRealmEnabled(realm, readConfig(), installs),
    openSession: (input) =>
      openChannelOrchestratorSession(input, route, {
        loadUser: loadHostedAdmissionUser,
        pool: () => options.pool(),
      }),
    publishDispatch: publishDiscordDispatchJob,
    publishReply: publishDiscordReplyJob,
    markConnectionUsed: (connectionId) => touchConnectionLastUsed(connectionId),
    dispatchActionToolNames: toolNames(),
    logger: loggerFor('discord/worker'),
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: () => randomUUID(),
  };
  return createChannelWorkers(adapter, deps);
}
