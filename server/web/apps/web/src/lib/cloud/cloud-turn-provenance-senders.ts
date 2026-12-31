import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { agentSentFromCoreSender } from '@/lib/cloud/cloud-agent-sender';
import { createSseEventDataRewrite } from '@/lib/cloud/core-sse-event-rewrite';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

const logger = loggerFor('cloud/turn-provenance-senders');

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

export function createCloudTurnSenderStreamTransform(
  chatExternalId: string,
): TransformStream<Uint8Array, Uint8Array> {
  const attribute = createCloudTurnSenderAttribution(chatExternalId);
  return createSseEventDataRewrite('conversation.changed', async (data) => {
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
