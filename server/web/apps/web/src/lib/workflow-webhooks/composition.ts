// ---------------------------------------------------------------------------
// The production workflow webhook dependencies: the Prisma store, envelope
// encryption, the flags and deployment gate, the relay presence read, the
// wake publisher, and sessions to computers over a hosted session pool (the
// worker's own pool, or the web pod's for settings calls).
// ---------------------------------------------------------------------------

import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { CHANNEL_PRESENCE_TIMEOUT_MS } from '@/lib/messaging-channels/core/link-evaluation';
import { publishWorkflowWebhookWake } from '@/lib/messaging-channels/runtime/jobs';
import {
  pairedWebhookComputers,
  readWebhookPresence,
  sealWebhookCallbackKey,
} from '@/lib/messaging-channels/webhook/tokens';
import { createSessionComputerConnector } from './computer';
import { ENVELOPE_CODEC } from './crypto';
import { newUuid, type WorkflowWebhookDeps } from './deps';
import { DEFAULT_WORKFLOW_WEBHOOK_GATE } from './gate';
import { PRISMA_WORKFLOW_WEBHOOK_STORE } from './prisma-store';
import type { WorkflowWebhookSettingsDeps } from './bindings';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The production deps over `pool` (the web pod's runtime pool when absent). */
export function productionWorkflowWebhookDeps(
  pool?: HostedSessionPool,
): WorkflowWebhookDeps {
  const logger = loggerFor('workflow-webhooks');
  return {
    store: PRISMA_WORKFLOW_WEBHOOK_STORE,
    codec: ENVELOPE_CODEC,
    gate: DEFAULT_WORKFLOW_WEBHOOK_GATE,
    connector: createSessionComputerConnector({
      loadUser: loadHostedAdmissionUser,
      pool: () => pool ?? getHostedRemoteRuntime().pool,
    }),
    isOnline: async (userId, relayDeviceId) => {
      const peers = await readWebhookPresence(
        userId,
        CHANNEL_PRESENCE_TIMEOUT_MS,
      );
      return peers.some((peer) => peer.deviceId === relayDeviceId);
    },
    wake: async (bindingExternalId) => {
      await publishWorkflowWebhookWake(bindingExternalId).catch(
        (error: unknown) => {
          logger.warn('workflow_webhook.wake_failed', safeErrorMeta(error));
        },
      );
    },
    now: () => new Date(),
    newId: newUuid,
    // Metadata only: ids, states, reasons and counts.
    log: (event, fields) => logger.info(event, fields),
  };
}

/** The settings deps for one web request. */
export function productionWorkflowWebhookSettingsDeps(): WorkflowWebhookSettingsDeps {
  return {
    ...productionWorkflowWebhookDeps(),
    listComputers: pairedWebhookComputers,
    findComputer: async (userId, remoteId) => {
      if (!UUID_PATTERN.test(remoteId)) return null;
      const identity = await prisma.agentRemoteIdentity.findFirst({
        where: {
          userId,
          externalId: remoteId,
          hostedPairedAt: { not: null },
          hostedRemovalRequestedAt: null,
          relayDeviceId: { not: null },
          hostedHostPublicKey: { not: null },
        },
        select: { id: true, externalId: true, relayDeviceId: true },
      });
      if (identity === null || identity.relayDeviceId === null) return null;
      return {
        identityId: identity.id,
        remoteId: identity.externalId,
        relayDeviceId: identity.relayDeviceId,
      };
    },
    sealCallbackKey: sealWebhookCallbackKey,
  };
}
