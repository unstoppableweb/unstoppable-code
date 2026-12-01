import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { Prisma } from '../../../generated/client';
import type { CloudWorktreeFirstMessageOrigin } from './cloud-worktree-server-create';

export type CloudTurnProvenanceKind = 'CREATE' | 'FOLLOW_UP';

export interface CloudTurnProvenanceInput {
  readonly chatExternalId: string;
  readonly clientRequestId: string;
  readonly kind: CloudTurnProvenanceKind;
  readonly coreSessionId: string;
  readonly origin: CloudWorktreeFirstMessageOrigin;
}

type CloudTurnProvenanceDatabase = Pick<
  Prisma.TransactionClient,
  'cloudChat' | 'agentCloudTurnProvenance'
>;

const MAX_PROVENANCE_REQUEST_ID_LENGTH = 128;

async function findCloudChatId(
  database: CloudTurnProvenanceDatabase,
  chatExternalId: string,
): Promise<number> {
  const chat = await database.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    select: { id: true },
  });
  if (chat === null) throw new Error('This chat was not found.');
  return chat.id;
}

/**
 * Records an external agent's intent before dispatch and returns the row as
 * stored. A retry keeps the first session and sender recorded for this key.
 */
export async function upsertCloudTurnProvenance(
  database: CloudTurnProvenanceDatabase,
  input: CloudTurnProvenanceInput,
): Promise<{
  readonly coreSessionId: string;
  readonly sender: ExternalAgentSender;
}> {
  const cloudChatId = await findCloudChatId(database, input.chatExternalId);
  const requestId =
    input.origin.requestId.length <= MAX_PROVENANCE_REQUEST_ID_LENGTH
      ? input.origin.requestId
      : input.clientRequestId;
  const row = await database.agentCloudTurnProvenance.upsert({
    where: {
      cloudChatId_clientRequestId: {
        cloudChatId,
        clientRequestId: input.clientRequestId,
      },
    },
    create: {
      cloudChatId,
      clientRequestId: input.clientRequestId,
      kind: input.kind,
      connectionExternalId: input.origin.connectionExternalId,
      userId: input.origin.userId,
      clientName: input.origin.clientName,
      clientVerified: input.origin.clientVerified,
      coreSessionId: input.coreSessionId,
      requestId,
    },
    select: {
      coreSessionId: true,
      connectionExternalId: true,
      clientName: true,
      clientVerified: true,
      user: { select: { externalId: true } },
    },
    update: {},
  });
  return {
    coreSessionId: row.coreSessionId,
    sender: {
      kind: 'external_agent',
      connectionId: row.connectionExternalId,
      clientName: row.clientName,
      verified: row.clientVerified,
      userId: row.user.externalId,
    },
  };
}

/**
 * Moves a durable turn intent only from its currently pinned session (or
 * idempotently when it already names the requested destination).
 */
export async function moveCloudTurnProvenanceSession(
  database: CloudTurnProvenanceDatabase,
  input: {
    readonly chatExternalId: string;
    readonly clientRequestId: string;
    readonly fromSessionId: string;
    readonly toSessionId: string;
  },
): Promise<void> {
  const cloudChatId = await findCloudChatId(database, input.chatExternalId);
  const moved = await database.agentCloudTurnProvenance.updateMany({
    where: {
      cloudChatId,
      clientRequestId: input.clientRequestId,
      coreSessionId: { in: [input.fromSessionId, input.toSessionId] },
    },
    data: { coreSessionId: input.toSessionId },
  });
  if (moved.count !== 1) {
    throw new Error('The turn request no longer matches this session.');
  }
}

/** Records Core's accepted turn id after a successful V2 post or replay. */
export async function markCloudTurnProvenanceAccepted(
  database: CloudTurnProvenanceDatabase,
  input: {
    readonly chatExternalId: string;
    readonly clientRequestId: string;
    readonly coreTurnId: string;
  },
): Promise<void> {
  const cloudChatId = await findCloudChatId(database, input.chatExternalId);
  await database.agentCloudTurnProvenance.update({
    where: {
      cloudChatId_clientRequestId: {
        cloudChatId,
        clientRequestId: input.clientRequestId,
      },
    },
    data: { coreTurnId: input.coreTurnId },
  });
}
