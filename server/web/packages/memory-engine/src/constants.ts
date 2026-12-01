export const MEMORY_CONSTANTS = {
  EMBEDDING_MODEL_ID: 'openai/text-embedding-3-small',
  EMBEDDING_DIMS: 1536,
  RERANKER_MODEL_ID: 'voyage/rerank-2.5',
  LANE_LIMIT: 40,
  TRIGRAM_SIMILARITY_FLOOR: 0.15,
  HNSW_EF_SEARCH: 80,
  RRF_K: 60,
  RERANK_CANDIDATES: 25,
  RERANK_TIMEOUT_MS: 800,
  GATEWAY_EMBED_TIMEOUT_MS: 15_000,
  GATEWAY_LLM_TIMEOUT_MS: 60_000,
  MAX_INJECTED_FACTS: 8,
  MAX_INJECTED_CHARS: 6000,
  MAX_FACT_TEXT_CHARS: 500,
  MAX_EVIDENCE_QUOTE_CHARS: 300,
  JUDGE_CANDIDATES: 10,
  // Bound graph extraction noise and entity-resolution work for each fact.
  MAX_ENTITIES_PER_FACT: 5,
  // Resolve very strong entity-vector matches without an LLM call.
  ENTITY_AUTO_MATCH_COSINE: 0.9,
  // Ask the LLM to break ties for moderately strong vector matches.
  ENTITY_TIEBREAK_COSINE: 0.75,
  // Ask the LLM to break ties for moderately strong lexical matches.
  ENTITY_TIEBREAK_TRIGRAM: 0.45,
  // Limit the existing entities shown to the entity-resolution judge.
  ENTITY_RESOLVE_CANDIDATES: 5,
  // Limit query-matched entities that seed the graph retrieval lane.
  GRAPH_ENTITY_MATCH_LIMIT: 5,
  // Ignore weak vector entity matches when seeding graph retrieval.
  GRAPH_ENTITY_COSINE_FLOOR: 0.5,
  // Ignore weak lexical entity matches when seeding graph retrieval.
  GRAPH_ENTITY_TRIGRAM_FLOOR: 0.4,
  // Discount facts reached through one co-mention hop.
  GRAPH_HOP_DECAY: 0.5,
  // Bound each entity-backfill extraction and resolution batch.
  ENTITY_BACKFILL_BATCH: 50,
  // Mirrors the distill prompt's "at most 5 facts per transcript" budget.
  // Distillation runs once per chunk, so a multi-chunk episode could
  // otherwise accumulate more candidates than the prompt promises; ingestion
  // enforces the transcript-wide cap deterministically after cross-chunk
  // filtering/dedup, keeping the first candidates in distill emission order.
  MAX_FACTS_PER_EPISODE: 5,
  // Intra-batch token-Jaccard ceiling: a distilled candidate whose similarity
  // to an already-accepted candidate in the same batch exceeds this is
  // flagged as a near-duplicate (advisory only — the flagged batch-mate is
  // guaranteed a judge-pool slot so the judge issues the terminal verdict).
  // Measured calibration lives in test/__tests__/similarity.test.ts (close
  // rewordings ≈ 0.79; distinct facts about the same component ≤ 0.58).
  NEAR_DUPLICATE_JACCARD: 0.7,
  TOOL_RESULT_TRUNCATE_CHARS: 2000,
  TOOL_USE_TRUNCATE_CHARS: 300,
  TRIAGE_TURN_EXCERPT_CHARS: 500,
  DISTILL_CHUNK_MAX_CHARS: 600_000,
  LLM_MAX_CONCURRENCY: 4,
  LLM_RETRIES: 3,
  EMBED_BATCH_SIZE: 64,
  JOB_DEBOUNCE_MS: 10 * 60_000,
  WORKER_POLL_MS: 30_000,
  HEARTBEAT_MS: 30_000,
  STALE_RUNNING_MS: 5 * 60_000,
  MAX_JOB_ATTEMPTS: 5,
  SEARCH_RATE_LIMIT_PER_MIN: 30,
  // Facts whose net feedback reaches this threshold are excluded from
  // retrieval candidates org-wide. Each user contributes at most one
  // effective vote per fact (their latest rated submission), so the
  // threshold requires net dislikes from distinct members — one user
  // clicking dislike repeatedly cannot suppress a fact alone. Rows stay
  // live in the store (not expired/invalidated) so curation can review or
  // revive them; suppression is a read-path filter only.
  FEEDBACK_SUPPRESS_NET_DISLIKES: 3,
  SEARCH_DEFAULT_LIMIT: 8,
  SEARCH_LOG_TTL_DAYS: 90,
} as const;
