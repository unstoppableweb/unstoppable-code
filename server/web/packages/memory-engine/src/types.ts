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

export interface RankedFact {
  fact: FactRow;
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
  /**
   * The short human-typed portion of the query. `text` is an enriched
   * multi-line string (first line `repo — worktree — userMessage`, then
   * "Earlier requests: ..." and "Task: ..." lines) that semantic stages
   * (embedder, reranker) benefit from, but per-row lexical scoring must only
   * ever see short text — see `lexicalQueryText`.
   */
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
  /**
   * True when the reranker call was skipped because the strongest cosine
   * candidate already cleared `tauCosine + rerankSkipCosineMargin`; gating
   * then takes the cosine path (`rerankUsed` stays false).
   */
  rerankSkipped?: boolean;
  topRerankScore: number | null;
  topCosineScore: number | null;
  gatePassed: boolean;
  latencyMs: number;
  /** Wall-clock duration of each retrieval stage; parallel stages do not sum to total. */
  stageTimingsMs?: Record<string, number>;
  injectedFactIds: string[];
  topScores: { rerank: number[]; cosine: number[]; rrf: number[] };
  /**
   * Names of retrieval lanes that failed and were degraded to empty results
   * for this request instead of failing the whole retrieval. Order is
   * deterministic: 'lexical', 'graph-seeds', 'vector', 'graph',
   * 'suppression', 'embed'. An embedder failure is recorded as 'embed' alone
   * (the vector and graph lanes are never attempted without an embedding, so
   * they are not additionally recorded). Omitted when every lane succeeded.
   */
  laneErrors?: string[];
  /** Closed class name and code per failed lane; never the error message. */
  laneErrorClasses?: { lane: string; errorName: string; code?: string }[];
  /** Why the reranker failed (class name and code only); omitted when it ran or was skipped. */
  rerankError?: { errorName: string; code?: string };
  /**
   * Shadow simulation of the cosine fallback path, computed only when the
   * reranker actually ran (`rerankUsed === true`) and `tauCosine` is
   * configured. It mirrors the real fallback semantics on the same
   * candidates — per-fact `vectorCosine >= tauCosine` (lexical-only
   * candidates ineligible), gate on the strongest cosine, same maxFacts
   * cap, candidates in RRF/preRerank order — without any additional network
   * or DB calls. Omitted when the reranker did not run or `tauCosine` is
   * null.
   */
  cosineShadow?: {
    /** Shadow gate decision equals the actual `gatePassed`. */
    gateAgrees: boolean;
    /**
     * Set equality between the actual injected fact ids and the ids the
     * cosine path would have injected (two empty sets are equal).
     */
    injectedSetEqual: boolean;
    /** Number of facts the cosine path would have injected. */
    cosineInjectedCount: number;
  };
}

export interface RetrievalCandidate {
  fact: FactRow;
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
  /**
   * When finite (and `tauCosine` is set), retrieval skips the reranker
   * network round trip entirely whenever the strongest cosine candidate
   * scores at least `tauCosine + rerankSkipCosineMargin`, falling back to the
   * existing cosine-gating path. Absent/null keeps current behavior (never
   * skip).
   */
  rerankSkipCosineMargin?: number | null;
  /**
   * Cosine gate used when the reranker FAILED (rerank not used and not
   * deliberately skipped). During an outage the weaker scorer (raw cosine)
   * should demand MORE confidence than the deliberate-skip path, not equal —
   * a wrong injection is worse than none — so this is typically set stricter
   * than `tauCosine`. Absent/null falls back to `tauCosine`.
   */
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
