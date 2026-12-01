import { getMemoryEngine } from '@/lib/memory/engine';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import type {
  ExplorerEvidenceType,
  ExplorerFact,
  ExplorerFactDetail,
  ExplorerFactLiveness,
  ExplorerRankedFact,
  ExplorerRetrievalPreview,
  ExplorerSupersessionFact,
} from './types';

const DEFAULT_FACT_LIMIT = 30;
const MAX_FACT_LIMIT = 100;
const MAX_SEARCH_LIMIT = 50;
const MAX_CHAIN_LENGTH = 50;
const MAX_PREVIEW_CANDIDATES = 25;
// Matches the graph view's per-selection fact cap (MAX_FACT_IDS_PER_EDGE and
// the client-side selection slice) so one batch request covers one selection.
export const MAX_FACT_DETAIL_BATCH = 25;

export interface ListFactsOptions {
  evidenceType?: ExplorerEvidenceType;
  liveness?: 'live' | 'superseded' | 'all';
  actorUserId?: number;
  from?: Date;
  to?: Date;
  cursor?: string;
  limit?: number;
}

const FACT_SELECT = {
  id: true,
  factText: true,
  evidenceType: true,
  evidenceQuote: true,
  validAt: true,
  invalidAt: true,
  createdAt: true,
  expiredAt: true,
  invalidatedById: true,
  entities: {
    select: {
      entity: {
        select: {
          id: true,
          canonicalName: true,
          entityType: true,
        },
      },
    },
  },
} satisfies Prisma.MemoryFactSelect;

type FactRow = Prisma.MemoryFactGetPayload<{ select: typeof FACT_SELECT }>;

function livenessOf(row: {
  expiredAt: Date | null;
  invalidAt: Date | null;
}): ExplorerFactLiveness {
  return row.expiredAt === null && row.invalidAt === null
    ? 'live'
    : 'superseded';
}

function toExplorerFact(row: FactRow): ExplorerFact {
  return {
    id: row.id,
    factText: row.factText,
    evidenceType: row.evidenceType,
    evidenceQuote: row.evidenceQuote,
    validAt: row.validAt?.toISOString() ?? null,
    invalidAt: row.invalidAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    expiredAt: row.expiredAt?.toISOString() ?? null,
    invalidatedById: row.invalidatedById,
    liveness: livenessOf(row),
    entities: row.entities.map((link) => ({
      id: link.entity.id,
      canonicalName: link.entity.canonicalName,
      entityType: link.entity.entityType,
    })),
  };
}

// Shared filter set for the paged list, text search, and the entity graph's
// link scan, so UI filter controls apply identically in every mode (cursor
// handling stays list-only).
export function factFilters(
  organizationId: number,
  opts: ListFactsOptions,
): Prisma.MemoryFactWhereInput[] {
  const filters: Prisma.MemoryFactWhereInput[] = [{ organizationId }];
  if (opts.evidenceType !== undefined) {
    filters.push({ evidenceType: opts.evidenceType });
  }
  if (opts.liveness === 'live' || opts.liveness === undefined) {
    filters.push({ expiredAt: null, invalidAt: null });
  } else if (opts.liveness === 'superseded') {
    filters.push({
      OR: [{ expiredAt: { not: null } }, { invalidAt: { not: null } }],
    });
  }
  if (opts.actorUserId !== undefined) {
    filters.push({ sources: { some: { actorUserId: opts.actorUserId } } });
  }
  if (opts.from !== undefined || opts.to !== undefined) {
    filters.push({
      createdAt: {
        ...(opts.from !== undefined ? { gte: opts.from } : {}),
        ...(opts.to !== undefined ? { lte: opts.to } : {}),
      },
    });
  }
  return filters;
}

export async function listFacts(
  organizationId: number,
  opts: ListFactsOptions = {},
): Promise<{ facts: ExplorerFact[]; nextCursor: string | null }> {
  const limit = clampPageLimit(opts.limit, DEFAULT_FACT_LIMIT, MAX_FACT_LIMIT);
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const filters = factFilters(organizationId, opts);
  if (cursor !== null) {
    filters.push({
      OR: [
        { createdAt: { lt: new Date(cursor.ts) } },
        {
          createdAt: new Date(cursor.ts),
          id: { lt: cursor.id },
        },
      ],
    });
  }

  const rows = await prisma.memoryFact.findMany({
    where: { AND: filters },
    select: FACT_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    facts: page.map(toExplorerFact),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeKeysetCursor({
            ts: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
  };
}

export async function searchFacts(
  organizationId: number,
  query: string,
  opts: Omit<ListFactsOptions, 'cursor'> = {},
): Promise<ExplorerRankedFact[]> {
  const normalized = query.trim();
  if (normalized.length === 0) {
    return [];
  }
  const cappedLimit = clampPageLimit(opts.limit, 20, MAX_SEARCH_LIMIT);
  const result = await getMemoryEngine().retrieve({
    organizationId,
    text: normalized,
    maxFacts: cappedLimit,
  });
  const candidates = result.postRerank.slice(0, cappedLimit);
  const ids = candidates.map((candidate) => candidate.factId);
  // Apply the same UI filters as listFacts to the hydrated rows. Retrieval
  // only spans live facts, so a 'superseded' liveness filter honestly yields
  // nothing rather than silently returning live facts.
  const rows =
    ids.length === 0
      ? []
      : await prisma.memoryFact.findMany({
          where: {
            AND: [...factFilters(organizationId, opts), { id: { in: ids } }],
          },
          select: FACT_SELECT,
        });
  const factsById = new Map(rows.map((row) => [row.id, toExplorerFact(row)]));

  return candidates.flatMap((candidate) => {
    const fact = factsById.get(candidate.factId);
    if (fact === undefined) {
      return [];
    }
    return [
      {
        ...fact,
        score: candidate.rerankScore ?? candidate.rrfScore,
        rrfScore: candidate.rrfScore,
        vectorCosine: candidate.vectorCosine,
        rerankScore: candidate.rerankScore,
      },
    ];
  });
}

function roundScore(value: number): number {
  return Number(value.toFixed(4));
}

// Runs the exact agent-turn pipeline — calibration gate, injection cap, and
// rendered block — via engine.search(), unlike searchFacts which surfaces
// ungated retrieve() candidates. Injected facts are hydrated back through the
// explorer fact projection (in injection order) so the UI can reuse FactCard.
export async function previewSearch(
  organizationId: number,
  query: string,
): Promise<ExplorerRetrievalPreview> {
  const result = await getMemoryEngine().search({
    organizationId,
    text: query.trim(),
  });
  const { diagnostics } = result;
  const ids = diagnostics.injectedFactIds;
  const injected = new Set(ids);
  // Non-injected candidates are hydrated lightly (id + entity links only) so
  // the graph view can spotlight what retrieval considered but did not inject.
  const candidates = result.postRerank
    .filter((candidate) => !injected.has(candidate.factId))
    .slice(0, MAX_PREVIEW_CANDIDATES);
  const [rows, candidateRows] = await Promise.all([
    ids.length === 0
      ? []
      : prisma.memoryFact.findMany({
          where: { organizationId, id: { in: ids } },
          select: FACT_SELECT,
        }),
    candidates.length === 0
      ? []
      : prisma.memoryFact.findMany({
          where: {
            organizationId,
            id: { in: candidates.map((candidate) => candidate.factId) },
          },
          select: { id: true, entities: { select: { entityId: true } } },
        }),
  ]);
  const factsById = new Map(rows.map((row) => [row.id, toExplorerFact(row)]));
  const candidateEntityIds = new Map(
    candidateRows.map((row) => [
      row.id,
      row.entities.map((link) => link.entityId),
    ]),
  );
  return {
    gatePassed: diagnostics.gatePassed,
    candidateCount: diagnostics.topScores.rrf.length,
    facts: ids.flatMap((id) => {
      const fact = factsById.get(id);
      return fact === undefined ? [] : [fact];
    }),
    candidates: candidates.map((candidate) => ({
      factId: candidate.factId,
      score: roundScore(candidate.rerankScore ?? candidate.rrfScore),
      entityIds: candidateEntityIds.get(candidate.factId) ?? [],
    })),
    renderedBlock: result.block?.renderedText ?? null,
    truncated: result.block?.truncated ?? false,
    diagnostics: {
      laneCounts: diagnostics.laneCounts,
      rerankUsed: diagnostics.rerankUsed,
      topRerankScore:
        diagnostics.topRerankScore === null
          ? null
          : roundScore(diagnostics.topRerankScore),
      topCosineScore:
        diagnostics.topCosineScore === null
          ? null
          : roundScore(diagnostics.topCosineScore),
      latencyMs: diagnostics.latencyMs,
      topScores: {
        rerank: diagnostics.topScores.rerank.map(roundScore),
        cosine: diagnostics.topScores.cosine.map(roundScore),
        rrf: diagnostics.topScores.rrf.map(roundScore),
      },
    },
  };
}

interface ChainRow {
  id: string;
  factText: string;
  createdAt: Date;
  expiredAt: Date | null;
  invalidAt: Date | null;
  invalidatedById: string | null;
}

interface RawChainRow {
  root_id: string;
  id: string;
  fact_text: string;
  created_at: Date;
  expired_at: Date | null;
  invalid_at: Date | null;
  invalidated_by_id: string | null;
}

function chainRowFromRaw(row: RawChainRow): ChainRow {
  return {
    id: row.id,
    factText: row.fact_text,
    createdAt: row.created_at,
    expiredAt: row.expired_at,
    invalidAt: row.invalid_at,
    invalidatedById: row.invalidated_by_id,
  };
}

function toChainFact(row: ChainRow): ExplorerSupersessionFact {
  return {
    id: row.id,
    factText: row.factText,
    createdAt: row.createdAt.toISOString(),
    liveness: livenessOf(row),
  };
}

// Both directions previously issued up to MAX_CHAIN_LENGTH sequential
// findFirst calls each (≤100 round-trips per fact). The recursive CTEs below
// walk each direction for EVERY requested start fact in one query apiece
// (root_id keys each start's walk) while preserving the original semantics:
// each backward step follows the most recently created not-yet-visited fact
// invalidated by the cursor, the forward walk follows invalidatedById
// pointers, and both stop at MAX_CHAIN_LENGTH hops or on a cycle.
async function loadSupersessionChains(
  organizationId: number,
  starts: ChainRow[],
): Promise<Map<string, ExplorerSupersessionFact[]>> {
  if (starts.length === 0) {
    return new Map();
  }
  const rootIds = starts.map((start) => start.id);
  const beforeRows = await prisma.$queryRaw<RawChainRow[]>(Prisma.sql`
    WITH RECURSIVE before_chain AS (
      SELECT r.root_id, f.id, f.fact_text, f.created_at, f.expired_at,
             f.invalid_at, f.invalidated_by_id, 1 AS depth,
             ARRAY[r.root_id, f.id] AS path
      FROM unnest(ARRAY[${Prisma.join(rootIds)}]::uuid[]) AS r(root_id)
      JOIN LATERAL (
        SELECT f.id, f.fact_text, f.created_at, f.expired_at, f.invalid_at,
               f.invalidated_by_id
        FROM memory_facts f
        WHERE f.organization_id = ${organizationId}
          AND f.invalidated_by_id = r.root_id
          AND f.id <> r.root_id
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT 1
      ) f ON TRUE
      UNION ALL
      SELECT c.root_id, p.id, p.fact_text, p.created_at, p.expired_at,
             p.invalid_at, p.invalidated_by_id, c.depth + 1, c.path || p.id
      FROM before_chain c
      JOIN LATERAL (
        SELECT f.id, f.fact_text, f.created_at, f.expired_at, f.invalid_at,
               f.invalidated_by_id
        FROM memory_facts f
        WHERE f.organization_id = ${organizationId}
          AND f.invalidated_by_id = c.id
          AND f.id <> ALL (c.path)
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT 1
      ) p ON TRUE
      WHERE c.depth < ${MAX_CHAIN_LENGTH}
    )
    SELECT root_id, id, fact_text, created_at, expired_at, invalid_at,
           invalidated_by_id
    FROM before_chain
    ORDER BY root_id, depth DESC
  `);
  // Deepest predecessor first per root, matching the previous
  // unshift-per-step order.
  const beforeByRoot = new Map<string, ChainRow[]>();
  for (const row of beforeRows) {
    const rows = beforeByRoot.get(row.root_id) ?? [];
    rows.push(chainRowFromRaw(row));
    beforeByRoot.set(row.root_id, rows);
  }

  const seeds: Array<{ root_id: string; next_id: string; seen: string[] }> = [];
  for (const start of starts) {
    const seen = new Set<string>([
      start.id,
      ...(beforeByRoot.get(start.id) ?? []).map((row) => row.id),
    ]);
    const nextId = start.invalidatedById;
    if (nextId !== null && !seen.has(nextId)) {
      seeds.push({ root_id: start.id, next_id: nextId, seen: [...seen] });
    }
  }

  const afterByRoot = new Map<string, ChainRow[]>();
  if (seeds.length > 0) {
    const afterRows = await prisma.$queryRaw<RawChainRow[]>(Prisma.sql`
      WITH RECURSIVE seed AS (
        SELECT (elem->>'root_id')::uuid AS root_id,
               (elem->>'next_id')::uuid AS next_id,
               ARRAY(SELECT jsonb_array_elements_text(elem->'seen'))::uuid[]
                 AS seen
        FROM jsonb_array_elements(${JSON.stringify(seeds)}::jsonb) elem
      ),
      after_chain AS (
        SELECT s.root_id, f.id, f.fact_text, f.created_at, f.expired_at,
               f.invalid_at, f.invalidated_by_id, 1 AS depth,
               s.seen || f.id AS path
        FROM seed s
        JOIN memory_facts f
          ON f.organization_id = ${organizationId}
         AND f.id = s.next_id
        UNION ALL
        SELECT c.root_id, n.id, n.fact_text, n.created_at, n.expired_at,
               n.invalid_at, n.invalidated_by_id, c.depth + 1, c.path || n.id
        FROM after_chain c
        JOIN memory_facts n
          ON n.organization_id = ${organizationId}
         AND n.id = c.invalidated_by_id
        WHERE c.depth < ${MAX_CHAIN_LENGTH}
          AND NOT (n.id = ANY (c.path))
      )
      SELECT root_id, id, fact_text, created_at, expired_at, invalid_at,
             invalidated_by_id
      FROM after_chain
      ORDER BY root_id, depth ASC
    `);
    for (const row of afterRows) {
      const rows = afterByRoot.get(row.root_id) ?? [];
      rows.push(chainRowFromRaw(row));
      afterByRoot.set(row.root_id, rows);
    }
  }

  return new Map(
    starts.map((start) => [
      start.id,
      [
        ...(beforeByRoot.get(start.id) ?? []),
        start,
        ...(afterByRoot.get(start.id) ?? []),
      ].map(toChainFact),
    ]),
  );
}

const FACT_DETAIL_SELECT = {
  ...FACT_SELECT,
  sources: {
    select: {
      id: true,
      transcriptTurn: { select: { externalId: true } },
      referenceTime: true,
      actorUser: {
        select: {
          externalId: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: { referenceTime: 'desc' },
  },
} satisfies Prisma.MemoryFactSelect;

type FactDetailRow = Prisma.MemoryFactGetPayload<{
  select: typeof FACT_DETAIL_SELECT;
}>;

function toFactDetail(
  fact: FactDetailRow,
  supersessionChain: ExplorerSupersessionFact[],
): ExplorerFactDetail {
  return {
    ...toExplorerFact(fact),
    sources: fact.sources.map((source) => ({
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
    })),
    supersessionChain,
  };
}

export async function getFactDetail(
  organizationId: number,
  factId: string,
): Promise<ExplorerFactDetail> {
  if (!isUuid(factId)) {
    throw new TeamServiceError(404, 'Memory fact not found');
  }

  const fact = await prisma.memoryFact.findFirst({
    where: { organizationId, id: factId },
    select: FACT_DETAIL_SELECT,
  });
  if (fact === null) {
    throw new TeamServiceError(404, 'Memory fact not found');
  }

  const chains = await loadSupersessionChains(organizationId, [fact]);
  return toFactDetail(fact, chains.get(fact.id) ?? [toChainFact(fact)]);
}

// One request replaces the graph view's fan-out of per-fact detail fetches.
// Unknown, non-UUID, and duplicate ids are skipped rather than failing the
// batch; the response preserves the requested order for the ids it found.
export async function getFactDetails(
  organizationId: number,
  factIds: string[],
): Promise<ExplorerFactDetail[]> {
  const requested: string[] = [];
  const requestedSet = new Set<string>();
  for (const factId of factIds) {
    if (!isUuid(factId) || requestedSet.has(factId)) {
      continue;
    }
    requestedSet.add(factId);
    requested.push(factId);
    if (requested.length === MAX_FACT_DETAIL_BATCH) {
      break;
    }
  }
  if (requested.length === 0) {
    return [];
  }

  const rows = await prisma.memoryFact.findMany({
    where: { organizationId, id: { in: requested } },
    select: FACT_DETAIL_SELECT,
  });
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const ordered = requested.flatMap((factId) => {
    const row = rowsById.get(factId);
    return row === undefined ? [] : [row];
  });
  const chains = await loadSupersessionChains(organizationId, ordered);
  return ordered.map((row) =>
    toFactDetail(row, chains.get(row.id) ?? [toChainFact(row)]),
  );
}
