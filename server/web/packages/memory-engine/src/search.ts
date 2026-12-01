import { isCancellation } from './cancellation';
import { errorClass, type ErrorClass } from './error-class';
import { MEMORY_CONSTANTS } from './constants';
import { buildInjectionBlock } from './inject';
import { lexicalQueryText } from './lexical';
import type { Embedder, GraphEntitySeed, MemoryStore, Reranker } from './ports';
import { rrfMerge } from './rrf';
import type {
  InjectionBlock,
  MemoryConfigSnapshot,
  Query,
  RankedFact,
  RetrievalCandidate,
  RetrievalResult,
  SearchDiagnostics,
} from './types';

/**
 * The deterministic order lane failures are reported in
 * `diagnostics.laneErrors`, regardless of which lane settled first.
 */
const LANE_ERROR_ORDER = [
  'lexical',
  'graph-seeds',
  'vector',
  'graph',
  'suppression',
  'embed',
] as const;
type RetrievalLane = (typeof LANE_ERROR_ORDER)[number];

export interface SearchDependencies {
  signal?: AbortSignal;
  store: MemoryStore;
  embedder: Embedder;
  reranker: Reranker;
  config: MemoryConfigSnapshot;
  now?: () => number;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('Reranker timed out')),
      timeoutMs,
    );
  });
  // Race rather than re-wrap so the reranker's own rejection reaches the caller
  // untouched: cancellation is recognised by identity with `signal.reason`.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function retrieveMemory(
  deps: SearchDependencies,
  query: Query,
): Promise<RetrievalResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const stageTimingsMs: Record<string, number> = {};
  const timed = async <T>(
    stage: string,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const start = now();
    try {
      return await operation();
    } finally {
      stageTimingsMs[stage] = now() - start;
    }
  };
  // Lexical lanes only ever score SHORT text: per-row trigram/word_similarity
  // scoring is O(corpus × query length), so the enriched multi-line query
  // (context lines for the embedder/reranker) must never reach them. The
  // embedder and reranker keep receiving the full `query.text`.
  const lexicalText = lexicalQueryText(query);
  // Everything that does not need the embedding starts before the embed round
  // trip rather than after it. The lexical fact lanes and the graph lane's
  // entity match are sequential scans over the org's corpus, so leaving them
  // behind the embed put a growing, corpus-proportional cost on the critical
  // path; run concurrently they hide inside the embed round trip entirely and
  // only the embedding-dependent remainder is left to wait for.
  // Per-lane fault isolation: ordinary retrieval-lane failures degrade to an
  // empty result for that lane (recorded in `diagnostics.laneErrors`) instead
  // of failing the whole retrieval. Suppression is the deliberate exception:
  // an unknown suppression state fails the final candidate set closed. The
  // `.catch` handlers are attached synchronously at creation, so these
  // early-started promises can never surface an unhandled rejection no matter
  // which lane or the embed settles (or fails) first — this subsumes the
  // previous void-catch guards.
  const failedLanes = new Set<RetrievalLane>();
  const laneErrorDetails = new Map<RetrievalLane, ErrorClass>();
  const failLane = (lane: RetrievalLane, error: unknown): void => {
    failedLanes.add(lane);
    laneErrorDetails.set(lane, errorClass(error));
  };
  const lexicalPromise = timed('lexical', () =>
    deps.store.lexicalSearch({
      organizationId: query.organizationId,
      text: lexicalText,
      laneLimit: MEMORY_CONSTANTS.LANE_LIMIT,
    }),
  ).catch((error: unknown): { fts: RankedFact[]; trigram: RankedFact[] } => {
    failLane('lexical', error);
    return { fts: [], trigram: [] };
  });
  const graphSeedsPromise = timed('graphSeeds', () =>
    deps.store.matchGraphEntitiesByText({
      organizationId: query.organizationId,
      text: lexicalText,
      // Over-fetch relative to the final seed budget so an entity that only
      // reaches the top seeds once its vector score is taken into account is
      // still a candidate when the two branches are merged in `graphSearch`.
      limit: MEMORY_CONSTANTS.GRAPH_ENTITY_MATCH_LIMIT * 4,
    }),
  ).catch((error: unknown): GraphEntitySeed[] => {
    // The graph lane still runs with empty seeds (its vector branch still
    // contributes) whenever the embedding is available.
    failLane('graph-seeds', error);
    return [];
  });
  const suppressedPromise = timed('suppression', () =>
    deps.store.listSuppressedFactIds(query.organizationId),
  ).catch((error: unknown): null => {
    // Suppression is a mandatory content-control filter. Preserve the lane
    // diagnostic, but use null to distinguish "unknown" from a successful
    // lookup that found no suppressed facts.
    failLane('suppression', error);
    return null;
  });
  let embedding: number[] | undefined;
  try {
    const [first] = await timed('embed', () =>
      deps.embedder.embed([query.text], deps.config.embedderId, {
        signal: deps.signal,
      }),
    );
    embedding = first;
  } catch (error) {
    // Cancellation is not an outage: propagate it so a shutting-down caller
    // does not pay for a lexical-only retrieval and rerank nobody will read.
    if (isCancellation(error, deps.signal)) throw error;
    // Without an embedding the vector and graph lanes cannot run at all
    // (their SQL cannot take an empty vector), so they stay empty; the
    // lexical lanes and suppression still serve, and the reranker still runs
    // over the lexical candidates so tauRerank quality gating is preserved.
    // 'embed' alone describes this — 'vector'/'graph' are not also recorded.
    failLane('embed', error);
  }
  const embedFailed = failedLanes.has('embed');
  const vectorPromise: Promise<RankedFact[]> = embedFailed
    ? Promise.resolve([])
    : timed('vector', () =>
        deps.store.vectorSearch({
          organizationId: query.organizationId,
          embedding: embedding ?? [],
          laneLimit: MEMORY_CONSTANTS.LANE_LIMIT,
          efSearch: deps.config.efSearch,
        }),
      ).catch((error: unknown): RankedFact[] => {
        failLane('vector', error);
        return [];
      });
  // `graphSeedsPromise` never rejects (its catch is attached above), so the
  // trailing catch here records only `graphSearch` failures. The embed-failed
  // branch still awaits the seeds so a late seed failure is recorded
  // deterministically before diagnostics are built.
  const graphPromise: Promise<RankedFact[]> = embedFailed
    ? graphSeedsPromise.then((): RankedFact[] => [])
    : graphSeedsPromise
        .then((lexicalSeeds) =>
          timed('graph', () =>
            deps.store.graphSearch({
              organizationId: query.organizationId,
              embedding: embedding ?? [],
              // `text` only backs the store's lexical fallback branch (unused
              // here because seeds are precomputed), so it too must stay short.
              text: lexicalText,
              laneLimit: MEMORY_CONSTANTS.LANE_LIMIT,
              lexicalSeeds,
            }),
          ),
        )
        .catch((error: unknown): RankedFact[] => {
          failLane('graph', error);
          return [];
        });
  const [lexical, vector, graph, suppressedIds] = await Promise.all([
    lexicalPromise,
    vectorPromise,
    graphPromise,
    suppressedPromise,
  ]);
  const laneErrors = LANE_ERROR_ORDER.filter((lane) => failedLanes.has(lane));
  const laneErrorClasses = laneErrors.flatMap((lane) => {
    const detail = laneErrorDetails.get(lane);
    return detail === undefined ? [] : [{ lane, ...detail }];
  });
  const lanes = { vector, fts: lexical.fts, trigram: lexical.trigram, graph };
  // Suppression happens after the RRF merge but before the rerank slice, so a
  // suppressed fact neither consumes a reranker slot nor pushes an eligible
  // fact out of the candidate window.
  const suppressed = new Set(suppressedIds ?? []);
  const merged =
    suppressedIds === null
      ? []
      : rrfMerge(lanes)
          .filter((item) => !suppressed.has(item.fact.id))
          .slice(0, MEMORY_CONSTANTS.RERANK_CANDIDATES);
  // vectorCosine is only populated for facts surfaced by the vector lane. Gate on
  // the strongest vector match in the candidate set rather than strictly the
  // RRF-top item, so a strong vector hit is not discarded just because a
  // lexical-only match happens to rank first under RRF.
  const topCosineScore = merged.reduce<number | null>((max, item) => {
    if (item.vectorCosine === null) return max;
    return max === null ? item.vectorCosine : Math.max(max, item.vectorCosine);
  }, null);
  const makeCandidate = (
    item: (typeof merged)[number],
    rerankScore: number | null,
  ): RetrievalCandidate => ({
    fact: item.fact,
    factId: item.fact.id,
    factText: item.fact.factText,
    rrfScore: item.score,
    vectorCosine: item.vectorCosine,
    rerankScore,
  });
  const preRerank = merged.map((item) => makeCandidate(item, null));
  let postRerank = preRerank;
  let rerankScores: number[] = [];
  let rerankUsed = false;
  let rerankError: ErrorClass | undefined;
  let topRerankScore: number | null = null;
  // Skip the reranker's ~350ms network round trip entirely when the strongest
  // cosine candidate already clears the cosine gate with margin to spare — the
  // decision lives here, where the merged candidates and their cosines exist,
  // so the reranker call is never made. Gating then takes the existing
  // cosine path (`rerankUsed` stays false). Config default (absent/null
  // margin) keeps current behavior.
  const skipMargin = deps.config.rerankSkipCosineMargin;
  const rerankSkipped =
    typeof skipMargin === 'number' &&
    Number.isFinite(skipMargin) &&
    skipMargin > 0 &&
    deps.config.tauCosine !== null &&
    topCosineScore !== null &&
    topCosineScore >= deps.config.tauCosine + skipMargin;

  if (merged.length > 0 && !rerankSkipped) {
    try {
      const scores = await timed('rerank', () =>
        withTimeout(
          deps.reranker.rank(
            query.text,
            merged.map((item) => item.fact.factText),
            deps.config.rerankerId,
            { signal: deps.signal },
          ),
          MEMORY_CONSTANTS.RERANK_TIMEOUT_MS,
        ),
      );
      if (scores.length !== merged.length) {
        throw new Error('Reranker returned the wrong number of scores');
      }
      postRerank = merged
        .map((item, index) => ({ item, score: scores[index] ?? 0, index }))
        .sort(
          (left, right) => right.score - left.score || left.index - right.index,
        )
        .map(({ item, score }) => makeCandidate(item, score));
      rerankUsed = true;
      rerankScores = scores;
      topRerankScore = Math.max(...scores);
    } catch (error) {
      if (isCancellation(error, deps.signal)) throw error;
      rerankError = errorClass(error);
      // The specified read-path degradation is RRF order plus cosine gating.
    }
  }

  const topScores = {
    rerank: rerankScores,
    cosine: merged.flatMap((item) =>
      item.vectorCosine === null ? [] : [item.vectorCosine],
    ),
    rrf: merged.map((item) => item.score),
  };
  return {
    preRerank,
    postRerank,
    diagnostics: {
      laneCounts: {
        vector: lanes.vector.length,
        fts: lanes.fts.length,
        trigram: lanes.trigram.length,
        graph: lanes.graph.length,
      },
      rerankUsed,
      rerankSkipped,
      topRerankScore,
      topCosineScore,
      latencyMs: now() - startedAt,
      stageTimingsMs,
      injectedFactIds: [],
      topScores,
      // Omit the field entirely when every lane succeeded.
      ...(laneErrors.length > 0 ? { laneErrors, laneErrorClasses } : {}),
      ...(rerankError === undefined ? {} : { rerankError }),
    },
  };
}

export async function searchMemory(
  deps: SearchDependencies,
  query: Query,
): Promise<{
  block: InjectionBlock | null;
  diagnostics: SearchDiagnostics;
  postRerank: RetrievalCandidate[];
}> {
  const retrieval = await retrieveMemory(deps, query);
  const rerankUsed = retrieval.diagnostics.rerankUsed;
  const rerankSkipped = retrieval.diagnostics.rerankSkipped === true;
  const gateScore = rerankUsed
    ? (retrieval.diagnostics.topRerankScore ?? 0)
    : (retrieval.diagnostics.topCosineScore ?? 0);
  // Cosine operating point: a deliberate skip already proved the strongest
  // cosine cleared tauCosine plus a margin, so it keeps tauCosine. A reranker
  // FAILURE is different — during an outage the weaker scorer should demand
  // MORE confidence, not equal: a wrong injection is worse than none, so the
  // outage path gates on tauCosineOutage when configured.
  const cosineTau = rerankSkipped
    ? deps.config.tauCosine
    : (deps.config.tauCosineOutage ?? deps.config.tauCosine);
  const tau = rerankUsed ? deps.config.tauRerank : cosineTau;
  const eligible =
    tau === null
      ? []
      : retrieval.postRerank.filter((candidate) => {
          // Graph-only facts deliberately remain ineligible when reranking
          // degrades and cosine gating is the only available confidence signal.
          const score = rerankUsed
            ? candidate.rerankScore
            : candidate.vectorCosine;
          return score !== null && score >= tau;
        });
  const gatePassed = tau !== null && eligible.length > 0 && gateScore >= tau;
  const requestedMaxFacts =
    query.maxFacts ?? MEMORY_CONSTANTS.MAX_INJECTED_FACTS;
  const maxFacts = Math.min(
    MEMORY_CONSTANTS.MAX_INJECTED_FACTS,
    Math.max(1, Math.trunc(requestedMaxFacts)),
  );
  const selected = gatePassed ? eligible.slice(0, maxFacts) : [];
  const block = gatePassed
    ? buildInjectionBlock(selected.map((item) => item.fact))
    : null;
  const injectedFactIds =
    block === null
      ? []
      : selected.slice(0, block.facts.length).map((item) => item.fact.id);
  // Shadow the cosine fallback path when the reranker actually ran and
  // a cosine outage operating point is available, so operators can measure
  // how often the real outage fallback would agree with the reranker without
  // any extra network or DB calls. Per-fact vectorCosine must clear the outage
  // override (or normal tauCosine fallback), lexical-only candidates remain
  // ineligible, and the gate uses the strongest cosine with the same maxFacts
  // cap and RRF/preRerank order.
  let cosineShadow: NonNullable<SearchDiagnostics['cosineShadow']> | undefined;
  const tauCosine = deps.config.tauCosineOutage ?? deps.config.tauCosine;
  if (rerankUsed && tauCosine !== null) {
    const shadowEligible = retrieval.preRerank.filter(
      (candidate) =>
        candidate.vectorCosine !== null && candidate.vectorCosine >= tauCosine,
    );
    const shadowGateScore = retrieval.diagnostics.topCosineScore ?? 0;
    const shadowGatePassed =
      shadowEligible.length > 0 && shadowGateScore >= tauCosine;
    const shadowInjectedIds = shadowGatePassed
      ? shadowEligible.slice(0, maxFacts).map((item) => item.fact.id)
      : [];
    const actualIds = new Set(injectedFactIds);
    cosineShadow = {
      gateAgrees: shadowGatePassed === gatePassed,
      injectedSetEqual:
        shadowInjectedIds.length === actualIds.size &&
        shadowInjectedIds.every((id) => actualIds.has(id)),
      cosineInjectedCount: shadowInjectedIds.length,
    };
  }
  const diagnostics = {
    ...retrieval.diagnostics,
    gatePassed,
    injectedFactIds,
    ...(cosineShadow === undefined ? {} : { cosineShadow }),
  };
  // Candidates ride on the return value, not diagnostics, so the engine's
  // search log and the v1 route's diagnostics projection stay unchanged.
  const postRerank = retrieval.postRerank;
  return {
    block,
    diagnostics,
    postRerank,
  };
}
