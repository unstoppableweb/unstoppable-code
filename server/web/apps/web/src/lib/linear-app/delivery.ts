// ---------------------------------------------------------------------------
// Delivery admission for Linear trigger events (CAN-10230, CAN-10220 R6),
// checked on every pass, not only at ingest:
//
// - The workspace's install must still be enabled, or the identity's queue
//   is dropped `uninstalled` (an ingest that raced the revoke lands here).
// - The account must still hold an active `linear` link for the identity,
//   or the queue is dropped `unlinked`. Relinking to another computer keeps
//   the queue: the link read now names the computer to send to.
// - The link must pass `evaluateChannelLink` (flag, account, connection,
//   pairing). An inactive account drops the queue `inactive`; anything else
//   (flag off, paused connection, unpaired computer) keeps it waiting.
//
// Also the production composition: the receivers' wakes and the sweep all
// run `deliverBotTriggers` with these deps, admitting each identity by its
// source (a Bot's webhook URL, CAN-10218: `admitWebhookTriggerDelivery`).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  createBotTriggerReconnectWake,
  deliverBotTriggersOnWake,
  sweepBotTriggerOutbox,
  type BotTriggerAdmission,
  type BotTriggerDeliveryDeps,
  type BotTriggerIdentity,
  type BotTriggerSweepTotals,
} from '@/lib/bot-triggers/delivery';
import { CHANNEL_LINK_FIRST_PARTY_CLIENTS } from '@/lib/messaging-channels/first-party-clients';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  CHANNEL_PRESENCE_TIMEOUT_MS,
  evaluateChannelLink,
  type ChannelLinkEvaluation,
} from '@/lib/messaging-channels/core/link-evaluation';
import { readLinearAppConfig, type LinearAppConfig } from './config';
import {
  PRISMA_LINEAR_APP_INSTALL_STORE,
  hasEnabledLinearInstall,
  type LinearAppInstallStore,
} from './installs';

export interface LinearDeliveryAdmissionDeps {
  config(): LinearAppConfig | null;
  readonly installs: LinearAppInstallStore;
  /**
   * The account's active `linear` link for the identity through
   * `evaluateChannelLink`, or null when there is none.
   */
  evaluateLink(
    userId: number,
    organizationId: string,
    linearUserId: string,
  ): Promise<ChannelLinkEvaluation | null>;
}

/** R6 for one Linear identity's queue; see the file comment. */
export async function admitLinearTriggerDelivery(
  deps: LinearDeliveryAdmissionDeps,
  userId: number,
  identity: BotTriggerIdentity,
): Promise<BotTriggerAdmission> {
  if (identity.source !== 'linear') return { kind: 'wait', reason: 'source' };
  const config = deps.config();
  if (config === null) return { kind: 'wait', reason: 'unconfigured' };
  const { realm, externalUserId } = identity;
  if (!(await hasEnabledLinearInstall(deps.installs, realm, config.clientId)))
    return { kind: 'drop', reason: 'uninstalled' };
  const evaluation = await deps.evaluateLink(userId, realm, externalUserId);
  if (evaluation === null) return { kind: 'drop', reason: 'unlinked' };
  if (evaluation.ok)
    return { kind: 'send', relayDeviceId: evaluation.desktop.relayDeviceId };
  return evaluation.reason === 'account_inactive'
    ? { kind: 'drop', reason: 'inactive' }
    : { kind: 'wait', reason: evaluation.reason };
}

async function productionDeps(): Promise<BotTriggerDeliveryDeps> {
  const [
    { prisma },
    { loggerFor },
    { isBotTriggersEnabledFor },
    { readComputerPresence },
    { loadHostedAdmissionUser },
    { getHostedRemoteRuntime },
    { PRISMA_BOT_TRIGGER_DELIVERY_STORE },
    { createBotTriggerConnector },
  ] = await Promise.all([
    import('@/lib/prisma'),
    import('@/lib/logger'),
    import('@/lib/feature-flags/bot-triggers'),
    import('@/lib/mcp-server/remotes/direct/presence'),
    import('@/lib/mcp-server/remotes/direct/admission-user'),
    import('@/lib/mcp-server/remotes/direct/runtime'),
    import('@/lib/bot-triggers/delivery-store'),
    import('@/lib/bot-triggers/computer'),
  ]);
  const logger = loggerFor('bot-trigger-delivery');
  const admission: LinearDeliveryAdmissionDeps = {
    config: () => readLinearAppConfig(),
    installs: PRISMA_LINEAR_APP_INSTALL_STORE,
    evaluateLink: async (userId, realm, externalUserId) => {
      const link = await prisma.channelAccountLink.findFirst({
        where: {
          userId,
          channel: 'linear',
          realm,
          externalUserId,
          unlinkedAt: null,
        },
        select: CHANNEL_LINK_EVALUATION_SELECT,
      });
      return link === null
        ? null
        : evaluateChannelLink(link, {
            firstPartyClientId:
              CHANNEL_LINK_FIRST_PARTY_CLIENTS.linear.clientId,
            deps: { isGateOnFor: isBotTriggersEnabledFor },
          });
    },
  };
  return {
    store: PRISMA_BOT_TRIGGER_DELIVERY_STORE,
    admit: async (userId, identity) => {
      if (identity.source !== 'webhook')
        return admitLinearTriggerDelivery(admission, userId, identity);
      const [webhook, { PRISMA_BOT_WEBHOOK_STORE }] = await Promise.all([
        import('@/lib/bot-triggers/webhook'),
        import('@/lib/bot-triggers/webhook-http'),
      ]);
      return webhook.admitWebhookTriggerDelivery(
        {
          store: PRISMA_BOT_WEBHOOK_STORE,
          isEnabledFor: isBotTriggersEnabledFor,
        },
        userId,
        identity,
      );
    },
    isOnline: async (userId, relayDeviceId) => {
      const peers = await readComputerPresence(userId, {
        timeoutMs: CHANNEL_PRESENCE_TIMEOUT_MS,
      });
      return peers.some((peer) => peer.deviceId === relayDeviceId);
    },
    connector: createBotTriggerConnector({
      loadUser: loadHostedAdmissionUser,
      pool: () => getHostedRemoteRuntime().pool,
    }),
    now: () => new Date(),
    log: (event, fields) => logger.info(event, fields),
  };
}

/** A delivery pass for one account, as the receivers' wakes run it. */
export async function deliverQueuedBotTriggers(userId: number): Promise<void> {
  await deliverBotTriggersOnWake(await productionDeps(), userId);
}

let reconnectWake: ((userIds: readonly number[]) => Promise<void>) | null =
  null;

/**
 * The passes a relay computer-connected notice asks for (CAN-10425), as its
 * route runs them after answering. One queue per process.
 */
export async function wakeBotTriggersOnReconnect(
  userIds: readonly number[],
): Promise<void> {
  if (reconnectWake === null) {
    const [
      { loggerFor },
      { forgetObservedComputers },
      { PRISMA_BOT_TRIGGER_DELIVERY_STORE },
    ] = await Promise.all([
      import('@/lib/logger'),
      import('@/lib/mcp-server/remotes/direct/runtime'),
      import('@/lib/bot-triggers/delivery-store'),
    ]);
    const logger = loggerFor('bot-trigger-delivery');
    reconnectWake ??= createBotTriggerReconnectWake({
      store: PRISMA_BOT_TRIGGER_DELIVERY_STORE,
      forgetPresence: forgetObservedComputers,
      run: deliverQueuedBotTriggers,
      log: (event, fields) => logger.info(event, fields),
    });
  }
  await reconnectWake(userIds);
}

/**
 * How long one sweep keeps starting account passes. A pass started just
 * before it may still take the presence read, a session open and the
 * 20-second call: inside the job's 50 seconds.
 */
export const BOT_TRIGGER_SWEEP_BUDGET_MS = 20_000;

/** The sweep, as the `bot-trigger-sweep` job and its route run it. */
export async function runBotTriggerOutboxSweep(): Promise<BotTriggerSweepTotals> {
  return sweepBotTriggerOutbox(
    await productionDeps(),
    new Date(Date.now() + BOT_TRIGGER_SWEEP_BUDGET_MS),
  );
}
