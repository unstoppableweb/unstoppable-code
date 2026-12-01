import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { agentSentFromCoreSender } from '@/lib/cloud/cloud-agent-sender';
import { createSseEventDataRewrite } from '@/lib/cloud/core-sse-event-rewrite';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

const logger = loggerFor('cloud/turn-provenance-senders');

/**
 * The external agents that sent a chat's turns, by canonical client request
 * id, from the provenance rows `cloud_task_create` and `cloud_task_send` write
 * before dispatch (`agent_cloud_turn_provenance`). The server derived every
 * field from the authenticated connection, so no request can supply one.
 */
export async function cloudTurnProvenanceSenders(
  chatExternalId: string,
  clientRequestIds: readonly string[],
): Promise<ReadonlyMap<string, ExternalAgentSender>> {
  const requested = [
    ...new Set(clientRequestIds.filter(isUuid).map(canonicalizeUuid)),
  ];
  if (requested.length === 0) return new Map();
  const rows = await prisma.agentCloudTurnProvenance.findMany({
    where: {
      cloudChat: { externalId: chatExternalId },
      clientRequestId: { in: requested },
    },
    select: {
      clientRequestId: true,
      connectionExternalId: true,
      clientName: true,
      clientVerified: true,
      user: { select: { externalId: true } },
    },
  });
  return new Map(
    rows.map((row) => [
      canonicalizeUuid(row.clientRequestId),
      {
        kind: 'external_agent',
        connectionId: row.connectionExternalId,
        clientName: row.clientName,
        verified: row.clientVerified,
        userId: row.user.externalId,
      },
    ]),
  );
}

interface SenderBearingMessage {
  readonly role: string;
  readonly clientRequestId?: string;
  readonly sender?: unknown;
}

/**
 * The messages with the external agent that sent each user message, where
 * Core stored no sender of its own: a Core without `message-sender`, or a turn
 * sent before it had one. A sender Core returned is kept as it is.
 */
export async function withCloudTurnProvenanceSenders<
  T extends SenderBearingMessage,
>(chatExternalId: string, messages: readonly T[]): Promise<T[]> {
  const unattributed = messages.filter(
    (message) =>
      message.role === 'USER' &&
      message.clientRequestId !== undefined &&
      agentSentFromCoreSender(message.sender) === undefined,
  );
  const senders = await cloudTurnProvenanceSenders(
    chatExternalId,
    unattributed.flatMap((message) =>
      message.clientRequestId === undefined ? [] : [message.clientRequestId],
    ),
  );
  if (senders.size === 0) return [...messages];
  return messages.map((message) => {
    if (!unattributed.includes(message)) return message;
    const sender =
      message.clientRequestId === undefined
        ? undefined
        : senders.get(canonicalizeUuid(message.clientRequestId));
    return sender === undefined ? message : { ...message, sender };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A user message a change upserts with no sender Canopy can read. */
function unattributedUpsert(
  change: unknown,
): { readonly message: Record<string, unknown>; readonly id: string } | null {
  if (!isRecord(change) || change.type !== 'message.upsert') return null;
  const message = change.message;
  if (
    !isRecord(message) ||
    message.role !== 'USER' ||
    typeof message.clientRequestId !== 'string' ||
    !isUuid(message.clientRequestId) ||
    agentSentFromCoreSender(message.sender) !== undefined
  ) {
    return null;
  }
  return { message, id: canonicalizeUuid(message.clientRequestId) };
}

/**
 * For one chat's live event stream: the `conversation.changed` payload with
 * the external agent that sent each user message it upserts, as
 * {@link withCloudTurnProvenanceSenders} gives the snapshot. Only user
 * messages with a request id and no sender of Core's are looked up, one query
 * per event for the ids this stream has not looked up yet; the rows are
 * written before the turn is sent, so an id without one never gains one.
 * Anything else, or a payload with nothing to attribute, comes back as it is.
 */
export function createCloudTurnSenderAttribution(
  chatExternalId: string,
): (payload: unknown) => Promise<unknown> {
  const known = new Map<string, ExternalAgentSender | null>();
  return async (payload) => {
    if (!isRecord(payload) || !Array.isArray(payload.changes)) return payload;
    const changes: readonly unknown[] = payload.changes;
    const upserts = changes.map(unattributedUpsert);
    const unknownIds = upserts.flatMap((upsert) =>
      upsert === null || known.has(upsert.id) ? [] : [upsert.id],
    );
    if (unknownIds.length > 0) {
      const senders = await cloudTurnProvenanceSenders(
        chatExternalId,
        unknownIds,
      );
      for (const id of unknownIds) known.set(id, senders.get(id) ?? null);
    }
    let attributed = false;
    const next = changes.map((change, index) => {
      const upsert = upserts[index];
      const sender = upsert === null ? null : (known.get(upsert.id) ?? null);
      if (!isRecord(change) || upsert === null || sender === null) {
        return change;
      }
      attributed = true;
      return { ...change, message: { ...upsert.message, sender } };
    });
    return attributed ? { ...payload, changes: next } : payload;
  };
}

/**
 * The bytes of a chat's Core event stream with each `conversation.changed`
 * attributed by {@link createCloudTurnSenderAttribution}, so a message an MCP
 * agent sends while the chat is open shows its sender as it arrives. Every
 * other event, and a change that cannot be attributed, passes through as it
 * came; a failed lookup is logged and never breaks the stream.
 */
export function createCloudTurnSenderStreamTransform(
  chatExternalId: string,
): TransformStream<Uint8Array, Uint8Array> {
  const attribute = createCloudTurnSenderAttribution(chatExternalId);
  return createSseEventDataRewrite('conversation.changed', async (data) => {
    // Only a change that upserts a message can need a sender.
    if (!data.includes('"message.upsert"')) return data;
    try {
      const payload: unknown = JSON.parse(data);
      const attributed = await attribute(payload);
      return attributed === payload ? data : JSON.stringify(attributed);
    } catch (error) {
      logger.warn('cloud stream sender attribution failed', {
        chatExternalId,
        error: error instanceof Error ? error.message : String(error),
      });
      return data;
    }
  });
}
