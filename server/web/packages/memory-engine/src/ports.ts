import type {
  EntityRow,
  FactRow,
  LaneResults,
  RankedEntity,
  RankedFact,
} from './types';

/**
 * An entity seed seen by the graph lane, carrying the lexical score it was
 * matched with. Kept separate from `RankedEntity` because the graph lane only
 * needs the id and score, not the whole row.
 */
export interface GraphEntitySeed {
  entityId: string;
  score: number;
}

export interface MemoryStore {
  hybridSearch(q: {
    organizationId: number;
    embedding: number[];
    text: string;
    laneLimit: number;
    efSearch: number;
  }): Promise<LaneResults>;
  /**
   * The embedding-independent half of `hybridSearch`. Split out so the read
   * path can run it concurrently with the embed round trip instead of behind
   * it — these lanes are sequential scans whose cost grows with the corpus, so
   * keeping them off the critical path is what stops corpus growth from
   * eating the caller's latency budget.
   */
  lexicalSearch(q: {
    organizationId: number;
    text: string;
    laneLimit: number;
  }): Promise<{ fts: RankedFact[]; trigram: RankedFact[] }>;
  /** The embedding-dependent half of `hybridSearch`. */
  vectorSearch(q: {
    organizationId: number;
    embedding: number[];
    laneLimit: number;
    efSearch: number;
  }): Promise<RankedFact[]>;
  /**
   * Lexical entity seeds for the graph lane. This is the graph lane's dominant
   * cost (a `word_similarity` scan over every entity in the org) and it never
   * needed the embedding, so it runs concurrently with the embed and its
   * result is handed back to `graphSearch`.
   */
  matchGraphEntitiesByText(q: {
    organizationId: number;
    text: string;
    limit: number;
  }): Promise<GraphEntitySeed[]>;
  findEntityByName(
    organizationId: number,
    normalizedName: string,
  ): Promise<EntityRow | null>;
  searchEntities(q: {
    organizationId: number;
    embedding: number[];
    name: string;
    limit: number;
  }): Promise<RankedEntity[]>;
  insertEntity(e: Omit<EntityRow, 'id' | 'createdAt'>): Promise<string>;
  addEntityAlias(entityId: string, alias: string): Promise<void>;
  linkFactEntities(factId: string, entityIds: string[]): Promise<void>;
  /**
   * `lexicalSeeds` carries the result of `matchGraphEntitiesByText` so the
   * entity match is not recomputed here. `text` remains accepted for callers
   * that have no precomputed seeds (they get the original single-query
   * behavior).
   */
  graphSearch(q: {
    organizationId: number;
    embedding: number[];
    text: string;
    laneLimit: number;
    lexicalSeeds?: GraphEntitySeed[];
  }): Promise<RankedFact[]>;
  /**
   * Fact ids whose net feedback (dislikes minus likes, counting each user's
   * latest vote once) has reached
   * `MEMORY_CONSTANTS.FEEDBACK_SUPPRESS_NET_DISLIKES`. Retrieval drops these
   * candidates before reranking; the facts themselves stay live in the store.
   */
  listSuppressedFactIds(organizationId: number): Promise<string[]>;
  insertFact(
    f: Omit<FactRow, 'id' | 'createdAt' | 'sourceTurnIds'>,
    provenance: ProvenanceInput[],
  ): Promise<string>;
  appendProvenance(
    factId: string,
    provenance: ProvenanceInput[],
  ): Promise<void>;
  invalidateFact(p: {
    factId: string;
    invalidAt: Date | null;
    invalidatedById: string;
  }): Promise<void>;
  findByContentHash(
    organizationId: number,
    contentHash: string,
  ): Promise<FactRow | null>;
  runInTransaction<T>(fn: (tx: MemoryStore) => Promise<T>): Promise<T>;
  countLiveFacts(organizationId?: number): Promise<number>;
  streamFactsForReembed(batchSize: number): AsyncIterable<FactRow[]>;
  streamFactsWithoutEntities(
    organizationId: number,
    batchSize: number,
  ): AsyncIterable<FactRow[]>;
  updateEmbeddings(
    rows: { id: string; embedding: number[] }[],
    embeddingModel: string,
  ): Promise<void>;
  dropVectorIndex(): Promise<void>;
  createVectorIndex(): Promise<void>;
}

export interface ProvenanceInput {
  transcriptTurnId: string;
  actorUserId: number | null;
  referenceTime: Date;
}

export interface Embedder {
  readonly id: string;
  readonly dims: number;
  // embedderId is the resolved per-org/global MemoryConfigSnapshot.embedderId.
  // When provided it overrides the embedder's default model so config changes
  // take effect without rebuilding the (singleton) engine; omitted callers keep
  // the embedder's constructed default.
  embed(
    texts: string[],
    embedderId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<number[][]>;
}
export interface Reranker {
  readonly id: string;
  // rerankerId is the resolved per-org/global MemoryConfigSnapshot.rerankerId.
  // When provided it overrides the reranker's default model so config changes
  // take effect without rebuilding the (singleton) engine; omitted callers keep
  // the reranker's constructed default.
  rank(
    query: string,
    docs: string[],
    rerankerId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<number[]>;
}
export interface LlmJson {
  complete<T>(p: {
    signal?: AbortSignal;
    model: string;
    system: string;
    user: string;
    schema: object;
    maxTokens?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
  }): Promise<{ value: T; inputTokens: number; outputTokens: number }>;
}
export interface Redactor {
  anonymize(text: string): string;
}
