import type {
  EntityRow,
  FactRow,
  LaneResults,
  RankedEntity,
  RankedFact,
} from './types';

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
  lexicalSearch(q: {
    organizationId: number;
    text: string;
    laneLimit: number;
  }): Promise<{ fts: RankedFact[]; trigram: RankedFact[] }>;
  vectorSearch(q: {
    organizationId: number;
    embedding: number[];
    laneLimit: number;
    efSearch: number;
  }): Promise<RankedFact[]>;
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
  graphSearch(q: {
    organizationId: number;
    embedding: number[];
    text: string;
    laneLimit: number;
    lexicalSeeds?: GraphEntitySeed[];
  }): Promise<RankedFact[]>;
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
  embed(
    texts: string[],
    embedderId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<number[][]>;
}
export interface Reranker {
  readonly id: string;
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
