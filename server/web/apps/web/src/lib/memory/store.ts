import { randomUUID } from 'node:crypto';
import type {
  EntityRow,
  EntityType,
  EvidenceType,
  FactRow,
  GraphEntitySeed,
  LaneResults,
  MemoryStore,
  ProvenanceInput,
  RankedEntity,
  RankedFact,
} from '@canopy/memory-engine';
import { MEMORY_CONSTANTS, selectiveTerms } from '@canopy/memory-engine';
import { Prisma } from '../../../generated/client';
import { prisma, type RootPrismaClient } from '@/lib/prisma';

type DatabaseClient = RootPrismaClient | Prisma.TransactionClient;

interface RawFact {
  id: string;
  organization_id: number;
  fact_text: string;
  evidence_type: string;
  evidence_quote: string | null;
  embedding: string | null;
  embedding_model: string;
  valid_at: Date | null;
  invalid_at: Date | null;
  created_at: Date;
  expired_at: Date | null;
  invalidated_by_id: string | null;
  content_hash: string;
  source_turn_ids: string[];
}

interface RawRankedFact extends RawFact {
  score: number;
}

interface RawEntity {
  id: string;
  organization_id: number;
  canonical_name: string;
  normalized_name: string;
  entity_type: string;
  aliases: string[];
  embedding: string | null;
  embedding_model: string;
  created_at: Date;
}

interface RawRankedEntity extends RawEntity {
  cosine: number | null;
  trigram: number | null;
}

const FACT_COLUMNS = Prisma.sql`
  f.id,
  f.organization_id,
  f.fact_text,
  f.evidence_type,
  f.evidence_quote,
  f.embedding::text AS embedding,
  f.embedding_model,
  f.valid_at,
  f.invalid_at,
  f.created_at,
  f.expired_at,
  f.invalidated_by_id,
  f.content_hash,
  (SELECT COALESCE(array_agg(s.transcript_turn_id::text), '{}')
   FROM memory_fact_sources s
   WHERE s.fact_id = f.id AND s.transcript_turn_id IS NOT NULL) AS source_turn_ids
`;

const ENTITY_COLUMNS = Prisma.sql`
  e.id,
  e.organization_id,
  e.canonical_name,
  e.normalized_name,
  e.entity_type,
  e.aliases,
  e.embedding::text AS embedding,
  e.embedding_model,
  e.created_at
`;

function evidenceType(value: string): EvidenceType {
  if (value === 'OBSERVED' || value === 'ASSERTED' || value === 'INFERRED') {
    return value;
  }
  throw new Error(`Unexpected memory evidence type: ${value}`);
}

function parseVector(value: string | null): number[] | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error('Invalid vector returned by PostgreSQL');
  }
  if (trimmed === '[]') return [];
  return trimmed
    .slice(1, -1)
    .split(',')
    .map((part) => Number(part));
}

function entityType(value: string): EntityType {
  if (value === 'SERVICE' || value === 'CODE' || value === 'TOOL') {
    return value;
  }
  throw new Error(`Unexpected memory entity type: ${value}`);
}

function mapFact(row: RawFact): FactRow {
  return {
    id: row.id,
    organizationId: row.organization_id,
    factText: row.fact_text,
    evidenceType: evidenceType(row.evidence_type),
    evidenceQuote: row.evidence_quote,
    embedding: parseVector(row.embedding),
    embeddingModel: row.embedding_model,
    validAt: row.valid_at,
    invalidAt: row.invalid_at,
    createdAt: row.created_at,
    expiredAt: row.expired_at,
    invalidatedById: row.invalidated_by_id,
    contentHash: row.content_hash,
    sourceTurnIds: row.source_turn_ids,
  };
}

function mapRanked(rows: RawRankedFact[]): RankedFact[] {
  return rows.map((row) => ({ fact: mapFact(row), score: row.score }));
}

function mapEntity(row: RawEntity): EntityRow {
  return {
    id: row.id,
    organizationId: row.organization_id,
    canonicalName: row.canonical_name,
    normalizedName: row.normalized_name,
    entityType: entityType(row.entity_type),
    aliases: row.aliases,
    embedding: parseVector(row.embedding),
    embeddingModel: row.embedding_model,
    createdAt: row.created_at,
  };
}

function mapRankedEntities(rows: RawRankedEntity[]): RankedEntity[] {
  return rows.map((row) => ({
    entity: mapEntity(row),
    cosine: row.cosine,
    trigram: row.trigram,
  }));
}

function vectorLiteral(vector: number[]): string {
  if (vector.some((value) => !Number.isFinite(value))) {
    throw new Error('Embedding contains a non-finite value');
  }
  return `[${vector.join(',')}]`;
}

function transcriptTurnId(value: string): number {
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    String(parsed) !== value
  ) {
    throw new Error(`Invalid transcript turn id: ${value}`);
  }
  return parsed;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function finiteNumber(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function textArray(values: string[]): Prisma.Sql {
  if (values.length === 0) return Prisma.sql`ARRAY[]::text[]`;
  return Prisma.sql`ARRAY[${Prisma.join(values)}]::text[]`;
}

// Defensive re-filter for terms interpolated into to_tsquery()/= ANY(...):
// selectiveTerms() already guarantees this charset, but the store re-checks so
// a future engine-side change cannot silently widen what reaches the SQL.
const SAFE_TERM_PATTERN = /^[a-z0-9_][a-z0-9_.-]*$/;

function safeTerms(text: string): string[] {
  return selectiveTerms(text).filter((term) => SAFE_TERM_PATTERN.test(term));
}

// pgvector supports the hnsw.iterative_scan GUC from 0.8.0 onward. Probe the
// installed extension version rather than pg_settings: the GUC appears there
// only after a backend session has loaded pgvector, so a pooled cold connection
// could otherwise cache a false negative for the process lifetime.
let iterativeScanProbe: Promise<boolean> | null = null;

function supportsIterativeScan(db: DatabaseClient): Promise<boolean> {
  if (iterativeScanProbe === null) {
    iterativeScanProbe = db
      .$queryRaw<{ supported: number }[]>(
        Prisma.sql`
          SELECT 1 AS supported
          FROM pg_extension
          WHERE extname = 'vector'
            AND string_to_array(extversion, '.')::int[] >= ARRAY[0, 8, 0]
        `,
      )
      .then((rows) => rows.length > 0)
      .catch((): boolean => {
        // A failed probe (e.g. transient connection error) must not disable
        // iterative scans for the process lifetime; retry on the next call.
        iterativeScanProbe = null;
        return false;
      });
  }
  return iterativeScanProbe;
}

export class PrismaMemoryStore implements MemoryStore {
  constructor(
    private readonly db: DatabaseClient = prisma,
    private readonly transactionRoot: RootPrismaClient | null = prisma,
  ) {}

  async hybridSearch(query: {
    organizationId: number;
    embedding: number[];
    text: string;
    laneLimit: number;
    efSearch: number;
  }): Promise<LaneResults> {
    // Composition of the two halves so ingest keeps one call while the read
    // path can schedule them independently. The halves no longer share a
    // transaction: nothing here reads its own writes, and the only reason a
    // transaction existed was to scope the `SET LOCAL` GUCs, which each half
    // now scopes for itself.
    const vectorArgs = {
      organizationId: query.organizationId,
      embedding: query.embedding,
      laneLimit: query.laneLimit,
      efSearch: query.efSearch,
    };
    const lexicalArgs = {
      organizationId: query.organizationId,
      text: query.text,
      laneLimit: query.laneLimit,
    };
    // Already inside an interactive transaction (`transactionRoot` is null on a
    // tx-scoped store): that client owns a single connection and cannot serve
    // two queries at once, so the halves stay sequential there. Only the
    // pooled, non-transactional caller — the read path — runs them together.
    if (this.transactionRoot === null) {
      const vectorInTx = await this.vectorSearch(vectorArgs);
      const lexicalInTx = await this.lexicalSearch(lexicalArgs);
      return {
        vector: vectorInTx,
        fts: lexicalInTx.fts,
        trigram: lexicalInTx.trigram,
      };
    }
    const [vector, lexical] = await Promise.all([
      this.vectorSearch(vectorArgs),
      this.lexicalSearch(lexicalArgs),
    ]);
    return { vector, fts: lexical.fts, trigram: lexical.trigram };
  }

  async vectorSearch(query: {
    organizationId: number;
    embedding: number[];
    laneLimit: number;
    efSearch: number;
  }): Promise<RankedFact[]> {
    if (this.transactionRoot !== null) {
      return this.transactionRoot.$transaction(async (tx) =>
        new PrismaMemoryStore(tx, null).vectorSearch(query),
      );
    }
    const efSearch = positiveInteger(query.efSearch, 'efSearch');
    const laneLimit = positiveInteger(query.laneLimit, 'laneLimit');
    const embedding = vectorLiteral(query.embedding);
    await this.db.$executeRaw(
      Prisma.sql`SET LOCAL hnsw.ef_search = ${Prisma.raw(String(efSearch))}`,
    );
    // The org/expired/invalid predicates are applied by pgvector's HNSW scan
    // as post-filtering. With hnsw.iterative_scan = relaxed_order (pgvector
    // 0.8+), the scan keeps pulling further index candidates until the filter
    // has produced enough rows instead of stopping at the first ef_search
    // batch, so a target org whose live facts are a small fraction of the
    // shared index still fills laneLimit. The GUC is probed once per process
    // and skipped on pre-0.8 servers, which then keep the old bounded
    // post-filter behavior. At much larger scale the next step remains a
    // per-org partial/partitioned HNSW index so each scan touches only the
    // org's own vectors.
    if (await supportsIterativeScan(this.db)) {
      await this.db.$executeRaw(
        Prisma.sql`SET LOCAL hnsw.iterative_scan = relaxed_order`,
      );
    }
    const vector = await this.db.$queryRaw<RawRankedFact[]>(Prisma.sql`
      SELECT ${FACT_COLUMNS}, 1 - (f.embedding <=> ${embedding}::vector) AS score
      FROM memory_facts f
      WHERE f.organization_id = ${query.organizationId}
        AND f.expired_at IS NULL
        AND f.invalid_at IS NULL
        AND f.embedding IS NOT NULL
      ORDER BY f.embedding <=> ${embedding}::vector
      LIMIT ${laneLimit}
    `);
    return mapRanked(vector);
  }

  async lexicalSearch(query: {
    organizationId: number;
    text: string;
    laneLimit: number;
  }): Promise<{ fts: RankedFact[]; trigram: RankedFact[] }> {
    if (query.text.trim() === '') return { fts: [], trigram: [] };
    if (this.transactionRoot !== null) {
      return this.transactionRoot.$transaction(async (tx) =>
        new PrismaMemoryStore(tx, null).lexicalSearch(query),
      );
    }
    const laneLimit = positiveInteger(query.laneLimit, 'laneLimit');
    // OR-of-selective-terms FTS. The previous websearch_to_tsquery('simple', …)
    // shape ANDed every word of the query, and the 'simple' dictionary has no
    // stopwords, so any real multi-word query demanded a fact containing every
    // word and returned 0 rows — the lane was dead. Selective identifier-ish
    // terms joined with ' | ' keep the query GIN-servable while actually
    // matching facts that mention any of the query's distinctive tokens.
    // The engine guarantees `text` is short (lexicalQueryText), and terms are
    // sanitized to a to_tsquery-safe charset (defensively re-checked here).
    const ftsTerms = safeTerms(query.text);
    const fts =
      ftsTerms.length === 0
        ? []
        : await this.db.$queryRaw<RawRankedFact[]>(Prisma.sql`
            SELECT ${FACT_COLUMNS}, ts_rank_cd(f.fact_tsv, q) AS score
            FROM memory_facts f, to_tsquery('simple', ${ftsTerms.join(' | ')}) q
            WHERE f.organization_id = ${query.organizationId}
              AND f.expired_at IS NULL
              AND f.invalid_at IS NULL
              AND f.fact_tsv @@ q
            ORDER BY score DESC
            LIMIT ${laneLimit}
          `);
    // Use the indexable `%` operator (backed by gin_trgm_ops) instead of a
    // `similarity(...) > floor` predicate, which the planner cannot serve from
    // the trigram GIN index. The threshold is applied via the transaction-local
    // pg_trgm.similarity_threshold GUC that `%` consults.
    const trigramFloor = finiteNumber(
      MEMORY_CONSTANTS.TRIGRAM_SIMILARITY_FLOOR,
      'trigramFloor',
    );
    await this.db.$executeRaw(
      Prisma.sql`SET LOCAL pg_trgm.similarity_threshold = ${Prisma.raw(
        String(trigramFloor),
      )}`,
    );
    const trigram = await this.db.$queryRaw<RawRankedFact[]>(Prisma.sql`
      SELECT ${FACT_COLUMNS}, similarity(f.fact_text, ${query.text}) AS score
      FROM memory_facts f
      WHERE f.organization_id = ${query.organizationId}
        AND f.expired_at IS NULL
        AND f.invalid_at IS NULL
        AND f.fact_text % ${query.text}
      ORDER BY score DESC
      LIMIT ${laneLimit}
    `);
    return { fts: mapRanked(fts), trigram: mapRanked(trigram) };
  }

  async matchGraphEntitiesByText(query: {
    organizationId: number;
    text: string;
    limit: number;
  }): Promise<GraphEntitySeed[]> {
    if (query.text.trim() === '') return [];
    const limit = positiveInteger(query.limit, 'limit');
    const trigramFloor = finiteNumber(
      MEMORY_CONSTANTS.GRAPH_ENTITY_TRIGRAM_FLOOR,
      'graphEntityTrigramFloor',
    );
    // Two bounded branches, deduped by entity id keeping the MAX score:
    // (a) exact name/alias hits on the query's selective identifier-ish terms
    //     (score 1.0) — served by the unique (organization_id, normalized_name)
    //     btree and the GIN index on aliases;
    // (b) the fuzzy word_similarity scan against the query text with the
    //     existing floor — cheap because the engine guarantees `text` is the
    //     short lexical query (lexicalQueryText), not the enriched multi-line
    //     prompt.
    const terms = safeTerms(query.text);
    const exactBranch =
      terms.length === 0
        ? Prisma.sql`SELECT NULL::uuid AS id, 0::double precision AS score WHERE false`
        : Prisma.sql`
            SELECT e.id, 1.0::double precision AS score
            FROM memory_entities e
            WHERE e.organization_id = ${query.organizationId}
              AND (
                e.normalized_name = ANY(${textArray(terms)})
                OR e.aliases && ${textArray(terms)}
              )
          `;
    const rows = await this.db.$queryRaw<{ id: string; score: number }[]>(
      Prisma.sql`
        SELECT branch.id, MAX(branch.score) AS score
        FROM (
          ${exactBranch}
          UNION ALL
          SELECT e.id,
                 word_similarity(e.normalized_name, ${query.text})::double precision AS score
          FROM memory_entities e
          WHERE e.organization_id = ${query.organizationId}
            AND word_similarity(e.normalized_name, ${query.text}) >= ${trigramFloor}
        ) branch
        GROUP BY branch.id
        ORDER BY score DESC
        LIMIT ${limit}
      `,
    );
    return rows.map((row) => ({
      entityId: row.id,
      score: finiteNumber(Number(row.score), 'graphEntitySeedScore'),
    }));
  }

  async findEntityByName(
    organizationId: number,
    normalizedName: string,
  ): Promise<EntityRow | null> {
    const rows = await this.db.$queryRaw<RawEntity[]>(Prisma.sql`
      SELECT ${ENTITY_COLUMNS}
      FROM memory_entities e
      WHERE e.organization_id = ${organizationId}
        AND (
          e.normalized_name = ${normalizedName}
          OR e.aliases @> ARRAY[${normalizedName}]::text[]
        )
      LIMIT 1
    `);
    const row = rows[0];
    return row === undefined ? null : mapEntity(row);
  }

  async searchEntities(query: {
    organizationId: number;
    embedding: number[];
    name: string;
    limit: number;
  }): Promise<RankedEntity[]> {
    const limit = positiveInteger(query.limit, 'limit');
    const embedding = vectorLiteral(query.embedding);
    const rows = await this.db.$queryRaw<RawRankedEntity[]>(Prisma.sql`
      WITH vector_candidates AS (
        SELECT id
        FROM memory_entities
        WHERE organization_id = ${query.organizationId}
          AND embedding IS NOT NULL
        ORDER BY embedding <=> ${embedding}::vector
        LIMIT ${limit}
      ),
      name_candidates AS (
        SELECT id
        FROM memory_entities
        WHERE organization_id = ${query.organizationId}
        ORDER BY word_similarity(normalized_name, ${query.name}) DESC
        LIMIT ${limit}
      ),
      candidates AS (
        SELECT id FROM vector_candidates
        UNION
        SELECT id FROM name_candidates
      )
      SELECT ${ENTITY_COLUMNS},
             CASE WHEN e.embedding IS NULL THEN NULL
                  ELSE 1 - (e.embedding <=> ${embedding}::vector)
             END AS cosine,
             word_similarity(e.normalized_name, ${query.name}) AS trigram
      FROM memory_entities e
      JOIN candidates c ON c.id = e.id
      ORDER BY GREATEST(
        COALESCE(1 - (e.embedding <=> ${embedding}::vector), -1),
        word_similarity(e.normalized_name, ${query.name})
      ) DESC,
      e.created_at DESC,
      e.id ASC
      LIMIT ${limit}
    `);
    return mapRankedEntities(rows);
  }

  async insertEntity(
    entity: Omit<EntityRow, 'id' | 'createdAt'>,
  ): Promise<string> {
    const embedding =
      entity.embedding === null ? null : vectorLiteral(entity.embedding);
    const rows = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO memory_entities (
        id,
        organization_id,
        canonical_name,
        normalized_name,
        entity_type,
        aliases,
        embedding,
        embedding_model,
        created_at,
        updated_at
      )
      VALUES (
        gen_random_uuid(),
        ${entity.organizationId},
        ${entity.canonicalName},
        ${entity.normalizedName},
        ${entity.entityType}::"MemoryEntityType",
        ${textArray(entity.aliases)},
        ${embedding}::vector,
        ${entity.embeddingModel},
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      RETURNING id
    `);
    const created = rows[0];
    if (created === undefined) {
      throw new Error('Memory entity insert returned no id');
    }
    return created.id;
  }

  async addEntityAlias(entityId: string, alias: string): Promise<void> {
    await this.db.$executeRaw(Prisma.sql`
      UPDATE memory_entities
      SET aliases = array_append(aliases, ${alias}),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${entityId}::uuid
        AND NOT (${alias} = ANY(aliases))
    `);
  }

  async linkFactEntities(factId: string, entityIds: string[]): Promise<void> {
    if (entityIds.length === 0) return;
    const values = entityIds.map((entityId) => Prisma.sql`(${entityId}::uuid)`);
    await this.db.$executeRaw(Prisma.sql`
      INSERT INTO memory_fact_entities (fact_id, entity_id)
      SELECT ${factId}::uuid, input.entity_id
      FROM (VALUES ${Prisma.join(values)}) AS input(entity_id)
      ON CONFLICT (fact_id, entity_id) DO NOTHING
    `);
  }

  async graphSearch(query: {
    organizationId: number;
    embedding: number[];
    text: string;
    laneLimit: number;
    lexicalSeeds?: GraphEntitySeed[];
  }): Promise<RankedFact[]> {
    const laneLimit = positiveInteger(query.laneLimit, 'laneLimit');
    const entityLimit = positiveInteger(
      MEMORY_CONSTANTS.GRAPH_ENTITY_MATCH_LIMIT,
      'graphEntityMatchLimit',
    );
    const cosineFloor = finiteNumber(
      MEMORY_CONSTANTS.GRAPH_ENTITY_COSINE_FLOOR,
      'graphEntityCosineFloor',
    );
    const trigramFloor = finiteNumber(
      MEMORY_CONSTANTS.GRAPH_ENTITY_TRIGRAM_FLOOR,
      'graphEntityTrigramFloor',
    );
    const hopDecay = finiteNumber(
      MEMORY_CONSTANTS.GRAPH_HOP_DECAY,
      'graphHopDecay',
    );
    const embedding = vectorLiteral(query.embedding);
    // The lexical half of the entity match is the dominant cost of this lane —
    // a `word_similarity` scan over every entity in the org — and it never
    // depended on the embedding. When the caller has already run it
    // concurrently with the embed round trip, its result arrives as
    // `lexicalSeeds` and only the (cheap, index-served) vector half is
    // evaluated here. Callers without seeds keep the original single-query
    // behavior. Both shapes score an entity as the max of its two branch
    // scores and keep the same floors, so the resulting seed set is the same.
    const lexicalBranch =
      query.lexicalSeeds === undefined
        ? Prisma.sql`
            SELECT e.id,
                   word_similarity(e.normalized_name, ${query.text}) AS score
            FROM memory_entities e
            WHERE e.organization_id = ${query.organizationId}
              AND word_similarity(e.normalized_name, ${query.text}) >= ${trigramFloor}
          `
        : query.lexicalSeeds.length === 0
          ? Prisma.sql`SELECT NULL::uuid AS id, 0::double precision AS score WHERE false`
          : Prisma.sql`
              SELECT seed.id, seed.score
              FROM (VALUES ${Prisma.join(
                query.lexicalSeeds.map(
                  (seed) =>
                    Prisma.sql`(${seed.entityId}::uuid, ${seed.score}::double precision)`,
                ),
              )}) AS seed(id, score)
            `;
    const rows = await this.db.$queryRaw<RawRankedFact[]>(Prisma.sql`
      WITH matched AS (
        -- An entity reached by both branches keeps the better of the two
        -- scores, which is what the previous single-expression GREATEST(...)
        -- computed; pg_trgm extracts trigrams case-insensitively, so raw-case
        -- query text matches the lowercased normalized_name.
        SELECT branch.id, MAX(branch.score) AS score
        FROM (
          SELECT e.id, 1 - (e.embedding <=> ${embedding}::vector) AS score
          FROM memory_entities e
          WHERE e.organization_id = ${query.organizationId}
            AND e.embedding IS NOT NULL
            AND 1 - (e.embedding <=> ${embedding}::vector) >= ${cosineFloor}
          UNION ALL
          ${lexicalBranch}
        ) branch
        GROUP BY branch.id
        ORDER BY score DESC
        LIMIT ${entityLimit}
      ),
      -- Every hop is bounded so a hub entity (a repository entity can link to
      -- thousands of facts) cannot blow up intermediate cardinality on the
      -- synchronous read path: hop0 keeps only the laneLimit best facts before
      -- any expansion, and hop1 walks at most laneLimit newest facts per
      -- co-mentioned entity via a LATERAL limit. Worst case is therefore
      -- laneLimit x entities-per-fact x laneLimit rows, independent of how many
      -- facts a hub entity accumulates.
      hop0 AS (
        SELECT links.fact_id, MAX(matched.score) AS score
        FROM matched
        JOIN memory_fact_entities links ON links.entity_id = matched.id
        JOIN memory_facts live ON live.id = links.fact_id
        WHERE live.organization_id = ${query.organizationId}
          AND live.expired_at IS NULL
          AND live.invalid_at IS NULL
        GROUP BY links.fact_id
        ORDER BY MAX(matched.score) DESC
        LIMIT ${laneLimit}
      ),
      hop0_entities AS (
        SELECT links.entity_id, MAX(hop0.score) AS score
        FROM hop0
        JOIN memory_fact_entities links ON links.fact_id = hop0.fact_id
        GROUP BY links.entity_id
      ),
      hop1 AS (
        SELECT expanded.fact_id, MAX(hop0_entities.score * ${hopDecay}) AS score
        FROM hop0_entities
        CROSS JOIN LATERAL (
          SELECT destination.fact_id
          FROM memory_fact_entities destination
          JOIN memory_facts live ON live.id = destination.fact_id
          WHERE destination.entity_id = hop0_entities.entity_id
            AND live.organization_id = ${query.organizationId}
            AND live.expired_at IS NULL
            AND live.invalid_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM hop0 WHERE hop0.fact_id = destination.fact_id
            )
          ORDER BY live.created_at DESC
          LIMIT ${laneLimit}
        ) expanded
        GROUP BY expanded.fact_id
      ),
      combined AS (
        SELECT fact_id, score FROM hop0
        UNION ALL
        SELECT fact_id, score FROM hop1
      ),
      fact_scores AS (
        SELECT fact_id, MAX(score) AS score
        FROM combined
        GROUP BY fact_id
        ORDER BY score DESC
        LIMIT ${laneLimit}
      )
      SELECT ${FACT_COLUMNS}, fact_scores.score
      FROM fact_scores
      JOIN memory_facts f ON f.id = fact_scores.fact_id
      ORDER BY fact_scores.score DESC, f.created_at DESC, f.id ASC
    `);
    return mapRanked(rows);
  }

  async insertFact(
    fact: Omit<FactRow, 'id' | 'createdAt' | 'sourceTurnIds'>,
    provenance: ProvenanceInput[],
  ): Promise<string> {
    if (this.transactionRoot !== null) {
      return this.transactionRoot.$transaction(async (tx) =>
        new PrismaMemoryStore(tx, null).insertFact(fact, provenance),
      );
    }
    // One statement writes the fact and vector. The old create + UPDATE
    // added a round trip for every fact inside the atomic ingestion batch.
    const id = randomUUID();
    const embedding =
      fact.embedding === null ? null : vectorLiteral(fact.embedding);
    const [created] = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO memory_facts (
        id, organization_id, fact_text, evidence_type, evidence_quote,
        embedding, embedding_model, valid_at, invalid_at, expired_at,
        invalidated_by_id, content_hash
      ) VALUES (
        ${id}::uuid, ${fact.organizationId}, ${fact.factText},
        ${fact.evidenceType}::"MemoryEvidenceType", ${fact.evidenceQuote},
        ${embedding}::vector, ${fact.embeddingModel}, ${fact.validAt},
        ${fact.invalidAt}, ${fact.expiredAt}, ${fact.invalidatedById}::uuid,
        ${fact.contentHash}
      ) ON CONFLICT (organization_id, content_hash) DO NOTHING
      RETURNING id
    `);
    if (created === undefined) {
      // Keep the existing Prisma create contract for idempotent-ingest callers.
      throw new Prisma.PrismaClientKnownRequestError(
        'Memory fact already exists',
        {
          code: 'P2002',
          clientVersion: Prisma.prismaVersion.client,
          meta: {
            modelName: 'MemoryFact',
            target: ['organization_id', 'content_hash'],
          },
        },
      );
    }
    await this.appendProvenance(created.id, provenance);
    return created.id;
  }

  async appendProvenance(
    factId: string,
    provenance: ProvenanceInput[],
  ): Promise<void> {
    if (provenance.length === 0) return;
    await this.db.memoryFactSource.createMany({
      data: provenance.map((source) => ({
        factId,
        transcriptTurnId: transcriptTurnId(source.transcriptTurnId),
        actorUserId: source.actorUserId,
        referenceTime: source.referenceTime,
      })),
      skipDuplicates: true,
    });
  }

  async invalidateFact(input: {
    factId: string;
    invalidAt: Date | null;
    invalidatedById: string;
  }): Promise<void> {
    await this.db.memoryFact.update({
      where: { id: input.factId },
      data: {
        invalidAt: input.invalidAt,
        invalidatedById: input.invalidatedById,
      },
    });
  }

  async listSuppressedFactIds(organizationId: number): Promise<string[]> {
    // Feedback rows are append-only, so each user's stance is their LATEST
    // rated row per fact (DISTINCT ON ... ORDER BY created_at DESC, id DESC).
    // Collapsing to one effective vote per (fact, user) before the threshold
    // sum means repeated clicks cannot inflate one member's weight and a
    // later like supersedes an earlier dislike — suppression requires net
    // dislikes from distinct users. Comment-only rows (rating IS NULL) carry
    // no vote; the unknown 'DISLIKE'/'LIKE' literals coerce to the
    // MemoryFeedbackRating enum.
    const rows = await this.db.$queryRaw<{ fact_id: string }[]>(Prisma.sql`
      WITH latest_vote AS (
        SELECT DISTINCT ON (feedback.fact_id, feedback.user_id)
          feedback.fact_id, feedback.rating
        FROM memory_fact_feedback feedback
        WHERE feedback.organization_id = ${organizationId}
          AND feedback.rating IS NOT NULL
        ORDER BY feedback.fact_id, feedback.user_id,
          feedback.created_at DESC, feedback.id DESC
      )
      SELECT latest_vote.fact_id
      FROM latest_vote
      GROUP BY latest_vote.fact_id
      HAVING SUM(CASE WHEN latest_vote.rating = 'DISLIKE' THEN 1 ELSE -1 END)
        >= ${MEMORY_CONSTANTS.FEEDBACK_SUPPRESS_NET_DISLIKES}
    `);
    return rows.map((row) => row.fact_id);
  }

  async findByContentHash(
    organizationId: number,
    contentHash: string,
  ): Promise<FactRow | null> {
    const rows = await this.db.$queryRaw<RawFact[]>(Prisma.sql`
      SELECT ${FACT_COLUMNS}
      FROM memory_facts f
      WHERE f.organization_id = ${organizationId}
        AND f.content_hash = ${contentHash}
      LIMIT 1
    `);
    const row = rows[0];
    return row === undefined ? null : mapFact(row);
  }

  async runInTransaction<T>(
    fn: (transaction: MemoryStore) => Promise<T>,
  ): Promise<T> {
    if (this.transactionRoot === null) return fn(this);
    // Up to five facts plus provenance/invalidation writes form one atomic
    // batch. Production commits exceeded Prisma's default 5s under load.
    // Bound the complete batch and each statement; never hold it indefinitely.
    return this.transactionRoot.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        return fn(new PrismaMemoryStore(tx, null));
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
  }

  countLiveFacts(organizationId?: number): Promise<number> {
    return this.db.memoryFact.count({
      where: {
        expiredAt: null,
        invalidAt: null,
        organizationId,
      },
    });
  }

  async *streamFactsForReembed(batchSize: number): AsyncIterable<FactRow[]> {
    const limit = positiveInteger(batchSize, 'batchSize');
    // Page on the native uuid primary key (seeded with the zero UUID) so the
    // range predicate and sort both use the id index instead of recomputing and
    // sorting id::text per batch.
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await this.db.$queryRaw<RawFact[]>(Prisma.sql`
        SELECT ${FACT_COLUMNS}
        FROM memory_facts f
        WHERE f.expired_at IS NULL
          AND f.invalid_at IS NULL
          AND f.id > ${cursor}::uuid
        ORDER BY f.id
        LIMIT ${limit}
      `);
      if (rows.length === 0) return;
      yield rows.map(mapFact);
      const last = rows.at(-1);
      if (last === undefined) return;
      cursor = last.id;
    }
  }

  async *streamFactsWithoutEntities(
    organizationId: number,
    batchSize: number,
  ): AsyncIterable<FactRow[]> {
    const limit = positiveInteger(batchSize, 'batchSize');
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await this.db.$queryRaw<RawFact[]>(Prisma.sql`
        SELECT ${FACT_COLUMNS}
        FROM memory_facts f
        WHERE f.organization_id = ${organizationId}
          AND f.expired_at IS NULL
          AND f.invalid_at IS NULL
          AND f.id > ${cursor}::uuid
          AND NOT EXISTS (
            SELECT 1
            FROM memory_fact_entities links
            WHERE links.fact_id = f.id
          )
        ORDER BY f.id
        LIMIT ${limit}
      `);
      if (rows.length === 0) return;
      yield rows.map(mapFact);
      const last = rows.at(-1);
      if (last === undefined) return;
      cursor = last.id;
    }
  }

  async updateEmbeddings(
    rows: { id: string; embedding: number[] }[],
    embeddingModel: string,
  ): Promise<void> {
    if (this.transactionRoot !== null) {
      await this.transactionRoot.$transaction(async (tx) =>
        new PrismaMemoryStore(tx, null).updateEmbeddings(rows, embeddingModel),
      );
      return;
    }
    for (const row of rows) {
      const embedding = vectorLiteral(row.embedding);
      await this.db.$executeRaw`
        UPDATE memory_facts
        SET embedding = ${embedding}::vector, embedding_model = ${embeddingModel}
        WHERE id = ${row.id}::uuid
      `;
    }
  }

  // CONCURRENTLY keeps the shared HNSW index available to every org's search
  // during the coordinated re-embed rebuild; it cannot run inside a
  // transaction, so these must be invoked outside any interactive tx.
  async dropVectorIndex(): Promise<void> {
    await this.db
      .$executeRaw`DROP INDEX CONCURRENTLY IF EXISTS memory_facts_embedding_hnsw`;
  }

  async createVectorIndex(): Promise<void> {
    await this.db.$executeRaw`
      CREATE INDEX CONCURRENTLY memory_facts_embedding_hnsw ON memory_facts
      USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)
    `;
  }

  /**
   * WARNING: global, all-tenant operation. `memory_facts.embedding` is a single
   * shared column, so this rewrites the type for every organization and nulls
   * every fact's vector (USING NULL), degrading all orgs to lexical-only search
   * until a system-wide re-embed completes. Run only as coordinated maintenance
   * (drop the HNSW index, alter dims, re-embed all facts, recreate the index),
   * never as a per-org action.
   */
  async alterEmbeddingDims(dims: number): Promise<void> {
    const validated = positiveInteger(dims, 'dims');
    await this.db.$executeRaw(
      Prisma.sql`ALTER TABLE memory_facts ALTER COLUMN embedding TYPE vector(${Prisma.raw(
        String(validated),
      )}) USING NULL`,
    );
  }

  async expireOrphanFacts(): Promise<number> {
    return this.db.$executeRaw`
      UPDATE memory_facts f SET expired_at = now()
      WHERE f.expired_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM memory_fact_sources s
          WHERE s.fact_id = f.id AND s.transcript_turn_id IS NOT NULL
        )
    `;
  }

  async deleteOldSearchLogs(): Promise<number> {
    // Retention window is a compliance-relevant knob, so source it from the
    // shared MEMORY_CONSTANTS instead of hardcoding it in the query.
    return this.db.$executeRaw`
      DELETE FROM memory_search_logs
      WHERE created_at < now() - make_interval(days => ${MEMORY_CONSTANTS.SEARCH_LOG_TTL_DAYS})
    `;
  }
}
