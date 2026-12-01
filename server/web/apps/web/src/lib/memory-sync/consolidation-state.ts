import {
  MemoryConsolidationHistoryEntrySchema,
  MemoryConsolidationMetricsSchema,
  type MemoryConsolidationMeasurement,
  type MemoryConsolidationMetrics,
} from '@canopy/protocol/local-memory/metrics';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { withLockedMemoryScope } from './scope-store';
import type { MemoryScopeAddress } from './results';

/** Called under the existing scope lock, in the document commit transaction. */
export function appendConsolidationState(
  previous: unknown,
  at: Date,
  measurement: MemoryConsolidationMeasurement | undefined,
): Prisma.InputJsonObject {
  const candidates =
    typeof previous === 'object' &&
    previous !== null &&
    'history' in previous &&
    Array.isArray(previous.history)
      ? previous.history.slice(-29)
      : [];
  const history = candidates.flatMap((entry) => {
    const parsed = MemoryConsolidationHistoryEntrySchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return {
    version: 1,
    history: [
      ...history,
      {
        at: at.toISOString(),
        result: measurement?.result ?? 'success',
        metrics: measurement?.metrics ?? null,
      },
    ].map((entry) => ({
      at: entry.at,
      result: entry.result,
      metrics: entry.metrics === null ? null : { ...entry.metrics },
    })),
  };
}

/** A run with no document commit still records its unchanged-tree sample. */
export async function recordUncommittedConsolidation(
  scope: MemoryScopeAddress,
  revision: number,
  measurement: MemoryConsolidationMeasurement,
  at: Date,
): Promise<void> {
  await withLockedMemoryScope(scope, async (tx, locked) => {
    if (locked.revision !== revision) return;
    await tx.memoryScope.update({
      where: { id: locked.id },
      data: {
        consolidationState: appendConsolidationState(
          locked.consolidationState,
          at,
          measurement,
        ),
      },
    });
  });
}

/**
 * Read only recorded history: no topic rows, decrypted bodies or Markdown.
 * The database aggregates one latest numeric snapshot per scope, returning
 * a fixed-size result regardless of the number or size of topic documents.
 * Until every nonempty scope has a measurement, account health is unknown.
 */
export async function readRecordedMemoryMetrics(
  userId: number,
): Promise<MemoryConsolidationMetrics | null> {
  const rows = await prisma.$queryRaw<{ metrics: unknown }[]>(Prisma.sql`
    SELECT CASE WHEN COUNT(*) = 0 OR COUNT(metrics) <> COUNT(*) THEN NULL
      ELSE jsonb_build_object(
        'indexBytes', SUM((metrics->>'indexBytes')::bigint),
        'topicCount', SUM((metrics->>'topicCount')::bigint),
        'topicBytes', SUM((metrics->>'topicBytes')::bigint),
        'inputBytes', SUM((metrics->>'inputBytes')::bigint),
        'growthBytes', SUM((metrics->>'growthBytes')::bigint),
        'growthRatio', CASE WHEN SUM((metrics->>'inputBytes')::bigint) = 0
          THEN NULL ELSE SUM((metrics->>'growthBytes')::numeric) /
            SUM((metrics->>'inputBytes')::numeric) END,
        'brokenLinkCount', SUM((metrics->>'brokenLinkCount')::bigint),
        'orphanTopicCount', SUM((metrics->>'orphanTopicCount')::bigint),
        'repairedLinkCount', SUM((metrics->>'repairedLinkCount')::bigint)
      ) END AS metrics
    FROM (
      SELECT NULLIF(consolidation_state->'history'->-1->'metrics', 'null'::jsonb) AS metrics
      FROM memory_sync_scopes WHERE user_id = ${userId}
        AND (revision > 0 OR consolidation_state IS NOT NULL)
    ) AS recorded
  `);
  const parsed = MemoryConsolidationMetricsSchema.safeParse(rows[0]?.metrics);
  return parsed.success ? parsed.data : null;
}
