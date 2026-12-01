import { clampPageLimit } from '@/lib/pagination/page-limit';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { factFilters } from './facts-service';
import type {
  ExplorerEntityGraph,
  ExplorerGraphEdge,
  ExplorerGraphNode,
} from './types';

const DEFAULT_ENTITY_LIMIT = 400;
// The client renders a canvas force graph (react-force-graph-2d) that stays
// interactive at a few hundred nodes; cap entities to keep the payload and
// server-side edge accumulation bounded.
const MAX_ENTITY_LIMIT = 400;
// Bound server-side graph construction while reserving one row to detect truncation.
const MAX_LINK_ROWS = 20000;
// Dense co-occurrence produces O(n²) pairs per fact; cap the payload to the
// heaviest edges, which are the ones the force layout can legibly render.
const MAX_EDGES = 2000;
const MAX_FACT_IDS_PER_EDGE = 25;
const MAX_FACT_IDS_PER_NODE = 100;
// Bound the name-match id list handed to the link scan's IN clause.
const MAX_NAME_MATCHES = 2000;

export interface EntityGraphOptions {
  limit?: number;
  liveness?: 'live' | 'superseded' | 'all';
  from?: Date;
  to?: Date;
  q?: string;
}

interface EdgeAccumulator {
  source: string;
  target: string;
  factIds: string[];
  seenFactIds: Set<string>;
}

// Escape LIKE/ILIKE wildcards in user-supplied text so a query containing `%`
// or `_` matches those characters literally.
function likePattern(q: string): string {
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

// Aliases are a text[] column, so per-element case-insensitive contains needs
// raw SQL — Prisma's array filters only support exact element matches.
async function matchEntityIds(
  organizationId: number,
  q: string,
): Promise<{ ids: string[]; truncated: boolean }> {
  const pattern = likePattern(q);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id
    FROM memory_entities
    WHERE organization_id = ${organizationId}
      AND (canonical_name ILIKE ${pattern}
        OR normalized_name ILIKE ${pattern}
        OR EXISTS (
          SELECT 1 FROM unnest(aliases) AS alias
          WHERE alias ILIKE ${pattern}
        ))
    ORDER BY canonical_name ASC, id ASC
    LIMIT ${MAX_NAME_MATCHES + 1}
  `);
  return {
    ids: rows.slice(0, MAX_NAME_MATCHES).map((row) => row.id),
    truncated: rows.length > MAX_NAME_MATCHES,
  };
}

// Pairwise co-occurrence: every fact contributes one weight unit to each
// unordered entity pair it links.
function accumulateEdges(
  factEntities: Map<string, Set<string>>,
): Map<string, EdgeAccumulator> {
  const accumulated = new Map<string, EdgeAccumulator>();
  for (const [factId, linkedSet] of factEntities) {
    const linked = [...linkedSet].sort();
    for (let left = 0; left < linked.length; left += 1) {
      for (let right = left + 1; right < linked.length; right += 1) {
        const source = linked[left];
        const target = linked[right];
        if (source === undefined || target === undefined) {
          continue;
        }
        const key = `${source}:${target}`;
        const edge = accumulated.get(key) ?? {
          source,
          target,
          factIds: [],
          seenFactIds: new Set<string>(),
        };
        if (!edge.seenFactIds.has(factId)) {
          edge.seenFactIds.add(factId);
          if (edge.factIds.length < MAX_FACT_IDS_PER_EDGE) {
            edge.factIds.push(factId);
          }
        }
        accumulated.set(key, edge);
      }
    }
  }
  return accumulated;
}

export async function getEntityGraph(
  organizationId: number,
  opts: EntityGraphOptions = {},
): Promise<ExplorerEntityGraph> {
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_ENTITY_LIMIT,
    MAX_ENTITY_LIMIT,
  );
  const query = opts.q?.trim() ?? '';
  let matchedEntityIds: string[] | null = null;
  let truncated = false;
  if (query.length > 0) {
    const match = await matchEntityIds(organizationId, query);
    if (match.ids.length === 0) {
      return { nodes: [], edges: [], truncated: false };
    }
    matchedEntityIds = match.ids;
    truncated = match.truncated;
  }

  const links = await prisma.memoryFactEntity.findMany({
    where: {
      ...(matchedEntityIds === null
        ? {}
        : { entityId: { in: matchedEntityIds } }),
      fact: {
        AND: factFilters(organizationId, {
          liveness: opts.liveness,
          from: opts.from,
          to: opts.to,
        }),
      },
    },
    select: { factId: true, entityId: true },
    orderBy: [
      { fact: { createdAt: 'desc' } },
      { factId: 'asc' },
      { entityId: 'asc' },
    ],
    take: MAX_LINK_ROWS + 1,
  });
  truncated = truncated || links.length > MAX_LINK_ROWS;
  const scanned = links.slice(0, MAX_LINK_ROWS);

  // Distinct filtered facts per entity, kept in scan (createdAt desc) order so
  // node factIds surface the most recent facts first.
  const entityFactIds = new Map<string, Set<string>>();
  for (const link of scanned) {
    const ids = entityFactIds.get(link.entityId) ?? new Set<string>();
    ids.add(link.factId);
    entityFactIds.set(link.entityId, ids);
  }
  if (entityFactIds.size === 0) {
    return { nodes: [], edges: [], truncated };
  }

  // The node set follows the filters: top entities by filtered fact count
  // (from the link scan), not by global relation count.
  const selectedIds = [...entityFactIds.entries()]
    .sort(
      (left, right) =>
        right[1].size - left[1].size || left[0].localeCompare(right[0]),
    )
    .slice(0, limit)
    .map(([entityId]) => entityId);
  const selected = new Set(selectedIds);

  const factEntities = new Map<string, Set<string>>();
  for (const link of scanned) {
    if (!selected.has(link.entityId)) {
      continue;
    }
    const linked = factEntities.get(link.factId) ?? new Set<string>();
    linked.add(link.entityId);
    factEntities.set(link.factId, linked);
  }
  const accumulated = accumulateEdges(factEntities);

  const entities = await prisma.memoryEntity.findMany({
    where: { organizationId, id: { in: selectedIds } },
    select: { id: true, canonicalName: true, entityType: true },
  });
  const nodes: ExplorerGraphNode[] = entities
    .map((entity) => {
      const factIds = [...(entityFactIds.get(entity.id) ?? [])];
      return {
        id: entity.id,
        canonicalName: entity.canonicalName,
        entityType: entity.entityType,
        factCount: factIds.length,
        factIds: factIds.slice(0, MAX_FACT_IDS_PER_NODE),
      };
    })
    .sort(
      (left, right) =>
        right.factCount - left.factCount ||
        left.canonicalName.localeCompare(right.canonicalName),
    );
  const rankedEdges: ExplorerGraphEdge[] = [...accumulated.values()]
    .map((edge) => ({
      source: edge.source,
      target: edge.target,
      weight: edge.seenFactIds.size,
      factIds: edge.factIds,
    }))
    .sort(
      (left, right) =>
        right.weight - left.weight ||
        left.source.localeCompare(right.source) ||
        left.target.localeCompare(right.target),
    );
  truncated = truncated || rankedEdges.length > MAX_EDGES;
  return { nodes, edges: rankedEdges.slice(0, MAX_EDGES), truncated };
}
