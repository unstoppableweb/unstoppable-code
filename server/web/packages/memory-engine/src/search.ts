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
  const lexicalText = lexicalQueryText(query);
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
      limit: MEMORY_CONSTANTS.GRAPH_ENTITY_MATCH_LIMIT * 4,
    }),
  ).catch((error: unknown): GraphEntitySeed[] => {
    failLane('graph-seeds', error);
    return [];
  });
  const suppressedPromise = timed('suppression', () =>
    deps.store.listSuppressedFactIds(query.organizationId),
  ).catch((error: unknown): null => {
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
    if (isCancellation(error, deps.signal)) throw error;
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
  const graphPromise: Promise<RankedFact[]> = embedFailed
    ? graphSeedsPromise.then((): RankedFact[] => [])
    : graphSeedsPromise
        .then((lexicalSeeds) =>
          timed('graph', () =>
            deps.store.graphSearch({
              organizationId: query.organizationId,
              embedding: embedding ?? [],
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
  const suppressed = new Set(suppressedIds ?? []);
  const merged =
    suppressedIds === null
      ? []
      : rrfMerge(lanes)
          .filter((item) => !suppressed.has(item.fact.id))
          .slice(0, MEMORY_CONSTANTS.RERANK_CANDIDATES);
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
  const cosineTau = rerankSkipped
    ? deps.config.tauCosine
    : (deps.config.tauCosineOutage ?? deps.config.tauCosine);
  const tau = rerankUsed ? deps.config.tauRerank : cosineTau;
  const eligible =
    tau === null
      ? []
      : retrieval.postRerank.filter((candidate) => {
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
  const postRerank = retrieval.postRerank;
  return {
    block,
    diagnostics,
    postRerank,
  };
}
