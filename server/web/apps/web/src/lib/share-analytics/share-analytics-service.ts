import { createHash } from 'node:crypto';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  Prisma,
  type ShareEventAudience,
  type ShareEventEntityType,
  type ShareEventSurface,
  type ShareEventType,
} from '../../../generated/client';

const logger = loggerFor('share-analytics-service');

interface RecordShareEventInput {
  entityType: ShareEventEntityType;
  eventType: ShareEventType;
  surface: ShareEventSurface;
  audience: ShareEventAudience;
  entityExternalId: string;
  skillId?: number;
  pipelineId?: number;
  sharedPluginId?: number;
  automationId?: number;
  sharedContainerId?: number;
  actorUserId?: number | null;
  targetUserId?: number | null;
}

async function bumpPublicShareCounter(
  input: RecordShareEventInput,
): Promise<void> {
  if (
    input.audience !== 'PUBLIC' ||
    (input.eventType !== 'VIEWED' && input.eventType !== 'INSTALLED')
  ) {
    return;
  }

  const counterColumn = Prisma.raw(
    input.eventType === 'VIEWED' ? 'view_count' : 'install_count',
  );

  switch (input.entityType) {
    case 'SKILL':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE custom_skill_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        FROM custom_skills AS entity
        WHERE share.skill_id = entity.id
          AND entity.external_id = ${input.entityExternalId}
      `);
      return;
    case 'PIPELINE':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE pipeline_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        FROM pipelines AS entity
        WHERE share.pipeline_id = entity.id
          AND entity.external_id = ${input.entityExternalId}
      `);
      return;
    case 'PLUGIN':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE shared_plugin_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        FROM shared_plugins AS entity
        WHERE share.shared_plugin_id = entity.id
          AND entity.external_id = ${input.entityExternalId}
      `);
      return;
    case 'AGENT':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE custom_agent_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        WHERE share.external_id = ${input.entityExternalId}
      `);
      return;
    case 'BOT':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE custom_bot_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        FROM custom_bots AS entity
        WHERE share.bot_id = entity.id
          AND entity.external_id = ${input.entityExternalId}
      `);
      return;
    case 'WORKSPACE_TEMPLATE':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE workspace_template_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        WHERE share.external_id = ${input.entityExternalId}
      `);
      return;
    case 'AUTOMATION':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE automation_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        WHERE share.external_id = ${input.entityExternalId}
      `);
      return;
    case 'COLLECTION':
      await prisma.$executeRaw(Prisma.sql`
        UPDATE skill_collection_public_shares AS share
        SET ${counterColumn} = share.${counterColumn} + 1
        FROM skill_collections AS entity
        WHERE share.collection_id = entity.id
          AND entity.external_id = ${input.entityExternalId}
      `);
      return;
    case 'SHARED_CONTAINER':
      return;
    case 'SHARED_ARTIFACT':
      return;
  }
}

export async function recordShareEvent(
  input: RecordShareEventInput,
): Promise<void> {
  try {
    await prisma.shareEvent.create({ data: input });
    await bumpPublicShareCounter(input);
  } catch (error) {
    const { entityExternalId, ...fields } = input;
    logger.error('Failed to record share event', {
      ...safeErrorMeta(error),
      ...fields,
      entityExternalIdHash: shortHash(entityExternalId),
    });
  }
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
