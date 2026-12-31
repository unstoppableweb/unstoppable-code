export type EvidenceType = 'OBSERVED' | 'ASSERTED' | 'INFERRED';
export type EntityType = 'SERVICE' | 'CODE' | 'TOOL';

export interface EpisodeSourceTurn {
  transcriptTurnId: string;
  actorUserId: number | null;
  referenceTime: Date;
  summaryText: string | null;
  bodyText: string | null;
}

export interface Episode {
  organizationId: number;
  worktreeId: string;
  episodeDiscriminator: string;
  worktreeName: string | null;
  repoName: string | null;
  turns: EpisodeSourceTurn[];
}

export interface CandidateFact {
  factText: string;
  evidenceType: EvidenceType;
  evidenceQuote: string;
  validAt: Date | null;
  sourceTurnIds: string[];
  entities: CandidateEntity[];
}

export interface CandidateEntity {
  name: string;
  entityType: EntityType;
}

export interface FactRow {
  id: string;
  organizationId: number;
  factText: string;
  evidenceType: EvidenceType;
  evidenceQuote: string | null;
  embedding: number[] | null;
  embeddingModel: string;
  validAt: Date | null;
  invalidAt: Date | null;
  createdAt: Date;
  expiredAt: Date | null;
  invalidatedById: string | null;
  contentHash: string;
  sourceTurnIds: string[];
}

export type RetrievedFact = Omit<FactRow, 'embedding'>;

export interface RankedFact {
  fact: RetrievedFact;
  score: number;
}

export interface EntityRow {
  id: string;
  organizationId: number;
  canonicalName: string;
  normalizedName: string;
  entityType: EntityType;
  aliases: string[];
  embedding: number[] | null;
  embeddingModel: string;
  createdAt: Date;
}

export interface RankedEntity {
  entity: EntityRow;
  cosine: number | null;
  trigram: number | null;
}

export interface LaneResults {
  vector: RankedFact[];
  fts: RankedFact[];
  trigram: RankedFact[];
  graph?: RankedFact[];
}

export interface Query {
  organizationId: number;
  text: string;
  lexicalText?: string;
  maxFacts?: number;
}

export interface InjectionFact {
  factId: string;
  factText: string;
  validAt: string | null;
  sourceTurnIds: string[];
}
export interface InjectionBlock {
  header: string;
  facts: InjectionFact[];
  truncated: boolean;
  renderedText: string;
}

export interface SearchDiagnostics {
  laneCounts: { vector: number; fts: number; trigram: number; graph: number };
  rerankUsed: boolean;
  rerankSkipped?: boolean;
  topRerankScore: number | null;
  topCosineScore: number | null;
  gatePassed: boolean;
  latencyMs: number;
  stageTimingsMs?: Record<string, number>;
  injectedFactIds: string[];
  topScores: { rerank: number[]; cosine: number[]; rrf: number[] };
  laneErrors?: string[];
  laneErrorClasses?: { lane: string; errorName: string; code?: string }[];
  rerankError?: { errorName: string; code?: string };
  cosineShadow?: {
    gateAgrees: boolean;
    injectedSetEqual: boolean;
    cosineInjectedCount: number;
  };
}

export interface RetrievalCandidate {
  fact: RetrievedFact;
  factId: string;
  factText: string;
  rrfScore: number;
  vectorCosine: number | null;
  rerankScore: number | null;
}

export interface RetrievalResult {
  preRerank: RetrievalCandidate[];
  postRerank: RetrievalCandidate[];
  diagnostics: Omit<SearchDiagnostics, 'gatePassed'>;
}

export interface MemoryEvalPairInput {
  slice: string;
  queryText: string;
  expectedFactIds: string[];
}

export interface MemoryEvalSliceMetrics {
  pairs: number;
  recallAt20: number;
  precisionAt8: number;
  mrr: number;
}

export interface MemoryEvalResult {
  slices: Record<string, MemoryEvalSliceMetrics>;
}

export interface MemoryConfigSnapshot {
  embedderId: string;
  rerankerId: string;
  tauRerank: number | null;
  tauCosine: number | null;
  rerankSkipCosineMargin?: number | null;
  tauCosineOutage?: number | null;
  efSearch: number;
  triageModel: string;
  distillModel: string;
  judgeModel: string;
}

export interface IngestResult {
  triagedIn: boolean;
  candidates: number;
  committed: {
    new: number;
    duplicate: number;
    updated: number;
    contradicted: number;
  };
  entities: { linked: number; created: number; aliased: number };
  tokens: { input: number; output: number };
}
