import type { TaskOrigin } from '@canopy/protocol/portable-tasks';
import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  markCloudTurnProvenanceAccepted as markCloudTurnProvenanceAcceptedInDb,
  moveCloudTurnProvenanceSession as moveCloudTurnProvenanceSessionInDb,
  upsertCloudTurnProvenance,
  type CloudTurnProvenanceKind,
} from '@/lib/cloud/cloud-turn-provenance';
import { prisma } from '@/lib/prisma';
import type { CloudWorktreeFirstMessageOrigin } from '@/lib/cloud/cloud-worktree-server-create';
import type { ServerAuthorizedToolContext } from '../../types';
import { boundedExternalAgentName } from '../../sender-name';

type CloudTaskCreationOrigin = Extract<TaskOrigin, { kind: 'external_agent' }>;

type CloudTurnProvenanceInput = {
  chatExternalId: string;
  clientRequestId: string;
  kind: CloudTurnProvenanceKind;
  coreSessionId: string;
};

function database(context?: ServerAuthorizedToolContext) {
  return context?.db ?? prisma;
}

/**
 * Records the intent before dispatch and answers the row as stored: a retry
 * keeps the session and the sender the first attempt recorded, so it sends
 * Core the same turn.
 */
export async function recordCloudTurnProvenance(
  context: ServerAuthorizedToolContext,
  input: CloudTurnProvenanceInput,
): Promise<{ coreSessionId: string; sender: ExternalAgentSender }> {
  const runtimeRequestId =
    'requestId' in context && typeof context.requestId === 'string'
      ? context.requestId
      : input.clientRequestId;
  const origin: CloudWorktreeFirstMessageOrigin = Object.freeze({
    kind: 'external_agent',
    connectionExternalId: context.connection.externalId,
    userId: context.user.id,
    clientName: boundedExternalAgentName(context.connection),
    clientVerified: context.connection.verified,
    requestId: runtimeRequestId,
  });
  return upsertCloudTurnProvenance(database(context), { ...input, origin });
}

/**
 * Moves an intent from a session that ended before accepting its request to
 * that session's continuation, so keyed retries follow the turn there. Refuses
 * when the intent names any other session.
 */
export async function moveCloudTurnProvenanceSession(
  context: ServerAuthorizedToolContext,
  input: {
    chatExternalId: string;
    clientRequestId: string;
    fromSessionId: string;
    toSessionId: string;
  },
): Promise<void> {
  await moveCloudTurnProvenanceSessionInDb(database(context), input);
}

export async function markCloudTurnProvenanceAccepted(
  context: ServerAuthorizedToolContext,
  input: {
    chatExternalId: string;
    clientRequestId: string;
    coreTurnId: string;
  },
): Promise<void> {
  await markCloudTurnProvenanceAcceptedInDb(database(context), input);
}

export async function readCloudTaskCreationOrigin(
  chatExternalIds: readonly string[],
  context?: ServerAuthorizedToolContext,
): Promise<Map<string, CloudTaskCreationOrigin>> {
  const origins = new Map<string, CloudTaskCreationOrigin>();
  if (chatExternalIds.length === 0) return origins;

  const rows = await database(context).agentCloudTurnProvenance.findMany({
    where: {
      cloudChat: { externalId: { in: [...chatExternalIds] } },
      kind: 'CREATE',
    },
    select: {
      cloudChat: { select: { externalId: true } },
      kind: true,
      connectionExternalId: true,
      clientName: true,
      clientVerified: true,
      user: { select: { externalId: true } },
    },
  });

  for (const row of rows) {
    if (row.kind !== 'CREATE') continue;
    origins.set(row.cloudChat.externalId, {
      kind: 'external_agent',
      connectionId: row.connectionExternalId,
      clientName: row.clientName,
      verified: row.clientVerified,
      userId: row.user.externalId,
    });
  }

  return origins;
}
