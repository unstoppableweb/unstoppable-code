// ---------------------------------------------------------------------------
// The personal webhook on the channel core (CAN-9006): the adapter, the
// channel-table Prisma stores, the token resolver, the post port as the
// realm's credential and the shared channel job publishers. The send
// endpoint uses its trusted record-once path; the channel consumers in the
// Slack worker (`worker/channel-consumers.ts`) run its dispatch and reply
// workers over the worker's session pool.
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import { WEB_BRANDS } from '@canopy/brand/web';
import { resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { createWebhookAdapter } from '../adapters/webhook/adapter';
import { createWebhookCopy } from '../adapters/webhook/copy';
import {
  createChannelWorkers,
  type ChannelWorkers,
} from '../core/channel-workers';
import {
  channelOrchestratorRoute,
  openChannelOrchestratorSession,
} from '../core/orchestrator-session';
import { dispatchActionToolNames } from '../core/turn-reading';
import {
  PRISMA_CHANNEL_DISPATCH_EVENT_STORE,
  PRISMA_CHANNEL_DISPATCH_STORE,
  PRISMA_CHANNEL_EVENT_STORE,
  PRISMA_CHANNEL_FOLLOW_UP_STORE,
  PRISMA_CHANNEL_REPLY_STORE,
  PRISMA_CHANNEL_SETUP_NOTICE_STORE,
} from '../stores/prisma-channel-stores';
import {
  publishChannelDispatchJob,
  publishChannelReplyJob,
} from '../runtime/jobs';
import { createWebhookPostPort } from './post-store';
import {
  evaluateWebhookToken,
  loadWebhookTokenByRealm,
  markWebhookTokenUsed,
  readWebhookPresence,
  resolveWebhookTarget,
} from './tokens';

/** The brand the webhook's copy names; the worker has no request host. */
const WEBHOOK_BRAND_ID = 'unstoppable-code';

/** Resolves after `ms`, or at once when `signal` fires. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The webhook's workers. `pool` is the channel worker's own session pool;
 * the web process passes none and only records messages.
 */
export function createWebhookChannelWorkers(options: {
  readonly pool: (() => HostedSessionPool) | null;
}): ChannelWorkers {
  const product = resolveBrandById(WEBHOOK_BRAND_ID)?.displayName ?? 'the app';
  const adapter = createWebhookAdapter(createWebhookCopy({ product }));
  const toolNames = new Set(
    WEB_BRANDS.flatMap((brand) => [...dispatchActionToolNames(brand)]),
  );
  return createChannelWorkers(adapter, {
    stores: {
      events: PRISMA_CHANNEL_EVENT_STORE,
      dispatchEvents: PRISMA_CHANNEL_DISPATCH_EVENT_STORE,
      dispatches: PRISMA_CHANNEL_DISPATCH_STORE,
      notices: PRISMA_CHANNEL_SETUP_NOTICE_STORE,
      followUps: PRISMA_CHANNEL_FOLLOW_UP_STORE,
      replies: PRISMA_CHANNEL_REPLY_STORE,
    },
    resolve: async (row) =>
      resolveWebhookTarget(await loadWebhookTokenByRealm(row.realm), {
        readPresence: readWebhookPresence,
      }),
    // A revoked or unknown token has no credential, so nothing is posted.
    credential: async (realm) => {
      const token = await loadWebhookTokenByRealm(realm);
      if (token === null || token.revokedAt !== null) return null;
      return { posts: createWebhookPostPort(token, () => new Date()) };
    },
    isIngressEnabled: async (realm) => {
      const evaluation = await evaluateWebhookToken(
        await loadWebhookTokenByRealm(realm),
      );
      return (
        evaluation.ok ||
        (evaluation.reason !== 'not_linked' &&
          evaluation.reason !== 'not_enabled' &&
          evaluation.reason !== 'account_inactive')
      );
    },
    openSession: async (input) => {
      const pool = options.pool;
      if (pool === null) return { ok: false, code: 'host_unreachable' };
      return openChannelOrchestratorSession(
        input,
        channelOrchestratorRoute('webhook'),
        { loadUser: loadHostedAdmissionUser, pool },
      );
    },
    publishDispatch: publishChannelDispatchJob,
    publishReply: publishChannelReplyJob,
    // The token stands in for the connection: its last use is stamped.
    markConnectionUsed: (tokenId) => markWebhookTokenUsed(tokenId, new Date()),
    dispatchActionToolNames: toolNames,
    logger: loggerFor('messaging-channels/webhook'),
    now: () => new Date(),
    sleep: abortableSleep,
    newToken: randomUUID,
  });
}

let webWorkers: ChannelWorkers | undefined;

/** The web process's webhook workers: recording only, no sessions. */
export function webhookIngressWorkers(): ChannelWorkers {
  webWorkers ??= createWebhookChannelWorkers({ pool: null });
  return webWorkers;
}
