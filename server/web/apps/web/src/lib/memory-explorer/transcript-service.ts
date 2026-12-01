import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { TelemetryEnv } from '@/lib/telemetry/secret-encryption';
import { projectTranscriptTurns } from '@/lib/telemetry/transcript-projection';
import { TeamServiceError } from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import type {
  ExplorerFactSource,
  ExplorerSourceTranscript,
  ExplorerTranscriptMessage,
} from './types';

const logger = loggerFor('memory-explorer-transcript');

function sourceView(source: {
  id: string;
  referenceTime: Date;
  actorUser: {
    externalId: string;
    name: string | null;
    email: string;
  } | null;
  transcriptTurn: { externalId: string } | null;
}): ExplorerFactSource {
  return {
    id: source.id,
    transcriptTurnId: source.transcriptTurn?.externalId ?? null,
    referenceTime: source.referenceTime.toISOString(),
    actor:
      source.actorUser === null
        ? null
        : {
            id: source.actorUser.externalId,
            name: source.actorUser.name,
            email: source.actorUser.email,
          },
  };
}

export async function getFactSourceTranscript(
  organizationId: number,
  factId: string,
  sourceId: string,
  env: TelemetryEnv = process.env,
): Promise<ExplorerSourceTranscript> {
  if (!isUuid(factId) || !isUuid(sourceId)) {
    throw new TeamServiceError(404, 'Memory source not found');
  }

  const source = await prisma.memoryFactSource.findFirst({
    where: {
      id: sourceId,
      factId,
      fact: { organizationId },
    },
    select: {
      id: true,
      referenceTime: true,
      fact: { select: { evidenceQuote: true } },
      actorUser: {
        select: {
          externalId: true,
          name: true,
          email: true,
        },
      },
      transcriptTurn: {
        select: {
          externalId: true,
          encryptedBody: true,
          bodyArchiveKey: true,
          bodyArchivedAt: true,
          bodyPlaintextBytes: true,
          keyVersion: true,
          provider: true,
          status: true,
          ownerType: true,
          ownerUserId: true,
          ownerOrganizationTeamId: true,
          ownerOrganizationId: true,
        },
      },
    },
  });
  if (source === null) {
    throw new TeamServiceError(404, 'Memory source not found');
  }

  const sourceMetadata = sourceView(source);
  const turn = source.transcriptTurn;
  if (
    turn === null ||
    turn.ownerType !== 'ORGANIZATION' ||
    turn.ownerOrganizationId !== organizationId
  ) {
    return {
      restricted: true,
      evidenceQuote: source.fact.evidenceQuote,
      source: sourceMetadata,
      messages: [],
    };
  }

  const [projected] = await projectTranscriptTurns([turn], {
    chatId: turn.externalId,
    env,
    log: {
      logger,
      decryptFailed: 'Failed to decrypt memory source transcript',
      projectFailed: 'Failed to parse memory source transcript',
    },
  });
  if (!projected) throw new Error('Transcript body row disappeared.');

  const messages: ExplorerTranscriptMessage[] = projected.messages.map(
    (message) => ({
      scope: 'worktree',
      localChatId: message.chatId,
      localMessageId: message.messageId,
      role: message.role,
      status: message.status,
      content: message.text,
      occurredAt: new Date(message.createdAtMs).toISOString(),
      ...(message.parts === undefined ? {} : { parts: message.parts }),
    }),
  );

  return {
    restricted: false,
    evidenceQuote: source.fact.evidenceQuote,
    source: sourceMetadata,
    messages,
  };
}
