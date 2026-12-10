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

  // INSTALLED includes the anonymous desktop-handoff beacon and is forgeable.
  // Keep collecting it for funnel analysis, but do not display or sort on it
  // until the write path is gated to authenticated, server-side installs.
  const counterColumn = Prisma.raw(
    input.eventType === 'VIEWED' ? 'view_count' : 'install_count',
  );

  // Raw atomic increments deliberately bypass Prisma's `@updatedAt` handling.
  // Counter traffic must not change the default Recent ordering, especially
  // because INSTALLED includes the forgeable anonymous desktop-handoff beacon.
  // A missing share remains a zero-row no-op. Human-view filtering is applied
  // by the lander before this service is called. A view adds one synchronous
  // write and can contend on a hot share row. At current scale that is accepted.
  // If it becomes material, share_events remains the source for a periodic
  // rollup. Views are intentionally refresh-inflatable because there is no
  // per-visitor dedupe.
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
    // Bot links and share events carry the Bot's id, not the share row's.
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
    // Shared artifacts keep their view counters on `shared_artifacts`
    // (CAN-8015); there is no public-share counter table to bump here.
    case 'SHARED_ARTIFACT':
      return;
  }
}

/**
 * Best-effort product analytics. This function deliberately never rejects, so
 * callers may fire-and-forget (`void`) it off the critical path of a share
 * operation. On short-lived serverless runtimes a void-fired insert can be cut
 * off when the response flushes before it settles; losing such events is an
 * accepted trade-off for keeping share operations unblockable by analytics.
 */
export async function recordShareEvent(
  input: RecordShareEventInput,
): Promise<void> {
  try {
    await prisma.shareEvent.create({ data: input });
    await bumpPublicShareCounter(input);
  } catch (error) {
    // The external id is a bearer secret for some kinds: a public Bot's id is
    // its redeemable "Anyone with the link" path segment, and other public
    // share links carry their entity's id the same way. Log only a short,
    // non-reversible hash of it, and only message-free error fields: a Prisma
    // or driver message can echo the query arguments, the id included.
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
