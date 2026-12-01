import { createHash } from 'node:crypto';
import {
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACE_VERSION_HEADER,
  parseClientSurfaceHeader,
  parseClientVersionHeader,
} from '@canopy/protocol/client-surface';
import {
  ProductActivityEventType,
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../generated/client';
import { recordCloudLatency } from '@/lib/cloud/cloud-latency';
import {
  organizationMemberships,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { CloudRequestClient } from './client-surface';

const logger = loggerFor('product-activity');

export interface ProductActivityEventRow {
  readonly occurredAt: Date;
  readonly eventType: ProductActivityEventType;
  readonly surface: ProductActivitySurface;
  readonly surfaceSource: ProductActivitySurfaceSource;
  readonly clientVersion: string | null;
  readonly userId: number | null;
  readonly organizationId: number | null;
  readonly actorIsOwner: boolean;
  readonly actorIsGuest: boolean;
  readonly sourceExternalId: string;
  readonly eventExternalId: string;
}

export function productActivityDedupeKey(
  eventType: ProductActivityEventType,
  sourceExternalId: string,
  eventExternalId: string,
): string {
  return createHash('sha256')
    .update(`${eventType}\n${sourceExternalId}\n${eventExternalId}`, 'utf8')
    .digest('hex');
}

export function productActivityTurnKey(clientTurnId: string): string {
  return createHash('sha256').update(clientTurnId, 'utf8').digest('hex');
}

export async function recordProductActivityEvents(
  rows: readonly ProductActivityEventRow[],
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await prisma.productActivityEvent.createMany({
      data: rows.map(({ sourceExternalId, eventExternalId, ...row }) => ({
        ...row,
        dedupeKey: productActivityDedupeKey(
          row.eventType,
          sourceExternalId,
          eventExternalId,
        ),
      })),
      skipDuplicates: true,
    });
  } catch (error) {
    logger.warn('product activity persistence failed', {
      rowCount: rows.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface CloudChatTurnActivityInput {
  readonly chatExternalId: string;
  readonly coreAgentSessionId: string;
  readonly acceptedMessageId: string;
  readonly replayed: boolean;
  readonly senderUserId: number;
  readonly organizationId: number | null;
  readonly actorIsOwner: boolean;
  readonly actorIsGuest: boolean;
  readonly client: CloudRequestClient;
}

export interface CloudChatTurnActivityOptions {
  readonly after?: (callback: () => Promise<void>) => void;
}

export interface DesktopChatTurnActivityInput {
  readonly turnKey: string;
  readonly organizationExternalId?: string;
  readonly user: Pick<
    CurrentCanopyApiUser,
    'id' | 'isAnonymous' | 'organizationIds' | 'organizationExternalIds'
  >;
  readonly headers: Headers;
}

export async function recordDesktopChatTurnActivity(
  input: DesktopChatTurnActivityInput,
  options: CloudChatTurnActivityOptions = {},
): Promise<void> {
  const declaredSurface = parseClientSurfaceHeader(
    input.headers.get(CLIENT_SURFACE_HEADER),
  );
  const isDeclaredDesktop = declaredSurface === 'desktop';
  const organizationId =
    input.organizationExternalId === undefined
      ? null
      : (organizationMemberships(input.user).find(
          (membership) =>
            membership.externalId === input.organizationExternalId,
        )?.id ?? null);
  const row: ProductActivityEventRow = {
    occurredAt: new Date(),
    eventType: ProductActivityEventType.DESKTOP_CHAT_TURN,
    surface: ProductActivitySurface.DESKTOP,
    surfaceSource: isDeclaredDesktop
      ? ProductActivitySurfaceSource.HEADER
      : ProductActivitySurfaceSource.INFERRED,
    clientVersion: isDeclaredDesktop
      ? parseClientVersionHeader(
          input.headers.get(CLIENT_SURFACE_VERSION_HEADER),
        )
      : null,
    userId: input.user.id,
    organizationId,
    actorIsOwner: true,
    actorIsGuest: input.user.isAnonymous,
    sourceExternalId: input.turnKey,
    eventExternalId: input.turnKey,
  };
  const insert = (): Promise<void> => recordProductActivityEvents([row]);
  if (options.after === undefined) {
    await insert();
    return;
  }
  try {
    options.after(async () => {
      try {
        await insert();
      } catch (error) {
        logger.warn('scheduled product activity insertion failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  } catch (error) {
    logger.warn('product activity scheduling failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function recordCloudChatTurnActivity(
  input: CloudChatTurnActivityInput,
  options: CloudChatTurnActivityOptions = {},
): Promise<void> {
  try {
    recordCloudLatency('turn_accepted', {
      chatId: input.chatExternalId,
      agentSessionId: input.coreAgentSessionId,
      acceptedMessageId: input.acceptedMessageId,
      userId: input.senderUserId,
      organizationId: input.organizationId ?? undefined,
      clientSurface: input.client.surface,
      clientSurfaceSource: input.client.surfaceSource,
      clientVersion: input.client.clientVersion ?? undefined,
      replayed: input.replayed,
      actorIsOwner: input.actorIsOwner,
      actorIsGuest: input.actorIsGuest,
    });
  } catch (error) {
    logger.warn('product activity milestone failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const row: ProductActivityEventRow = {
    occurredAt: new Date(),
    eventType: ProductActivityEventType.CLOUD_CHAT_TURN,
    surface: input.client.surface,
    surfaceSource: input.client.surfaceSource,
    clientVersion: input.client.clientVersion,
    userId: input.senderUserId,
    organizationId: input.organizationId,
    actorIsOwner: input.actorIsOwner,
    actorIsGuest: input.actorIsGuest,
    sourceExternalId: input.chatExternalId,
    eventExternalId: input.acceptedMessageId,
  };
  const insert = (): Promise<void> => recordProductActivityEvents([row]);
  if (options.after === undefined) {
    try {
      await insert();
    } catch (error) {
      logger.warn('product activity insertion failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  try {
    options.after(async () => {
      try {
        await insert();
      } catch (error) {
        logger.warn('scheduled product activity insertion failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  } catch (error) {
    logger.warn('product activity scheduling failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
