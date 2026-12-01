import { safeErrorMeta } from '@canopy/backend-logging';
import { isMemoryCancellation } from './cancellation';
import type {
  RetrievalCandidate,
  RetrievalResult,
} from '@canopy/memory-engine';
import { decryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { COSINE_TAU_GRID, RERANK_TAU_GRID } from './calibration';
import {
  clearMemoryConfigCache,
  getMemoryConfig,
  isMemoryAutoCalibrationApplyEnabled,
  isMemoryAutoCalibrationEnabled,
} from './config';
import { getMemoryEngine } from './engine';
import { gatewayHttpStatus } from './gateway';
import {
  judgeCandidateWithVotes,
  MEMORY_JUDGE_RUBRIC_VERSION,
  type InjectionJudgeLlm,
} from './injection-judge';
import { GatewayLlmJson } from './llm';
import { messageOf } from './log-safe';
import { MEMORY_RETRIEVAL_REGIME } from './retrieval-regime';

/**
 * Recommend-only judged auto-calibration (CAN-1968).
 *
 * This module optimizes a deliberately DIFFERENT objective from
 * `calibration.ts`'s expected-set `sweepCalibration`: that sweep replays gold
 * eval pairs and scores injections against a known expected-fact list, while
 * these curves are built from per-candidate LLM relevance judgments of real
 * production queries — judged relevance, not gold-list matching. The two
 * views are complementary and neither replaces the other.
 *
 * Recommend-by-default: the loop records recommendations and drift alerts in
 * `memory_calibration_runs` and writes `memory_config` only when the separate
 * `MEMORY_AUTO_CALIBRATION_APPLY` flag opts the environment in — and then only
 * once per worker pass as a bounded step: at most
 * {@link AUTO_APPLY_MAX_STEP} toward the median feasible recommendation from
 * organizations inheriting the global threshold, clamped to the sweep grid,
 * targeting the GLOBAL config row (id 0). Writing an org-override row instead
 * would silently shadow non-null defaulted columns such as judgeModel. Every
 * applied step is audited via logger.warn and is visible to the next pass.
 */

const logger = loggerFor('memory-auto-calibration');

/** Search logs sampled per org per run (split across gate outcomes). */
export const INJECTION_SAMPLE_MAX_LOGS = 30;
/** Sampling window for search logs judged in one run. */
export const INJECTION_SAMPLE_WINDOW_MS = 24 * 60 * 60_000;
/** Top retrieval candidates judged per query for each score family. */
export const INJECTION_JUDGE_CANDIDATES = 12;
/** Judgment window the calibration curves are built over. */
export const JUDGMENT_CURVE_WINDOW_DAYS = 14;
/** Minimum spacing between calibration runs for one org. */
export const AUTO_CALIBRATION_MIN_RUN_SPACING_MS = 24 * 60 * 60_000;
/** Feasible recommendations at least this far from the configured tau warn. */
export const TAU_DRIFT_ALERT_THRESHOLD = 0.03;
/** Largest configured-tau movement one auto-apply worker pass may make. */
export const AUTO_APPLY_MAX_STEP = 0.05;

/**
 * The bounded value auto-apply would write: the configured tau moved at most
 * {@link AUTO_APPLY_MAX_STEP} toward `selected`, clamped into the sweep grid's
 * range. Returns null when the result would not move the configured tau — the
 * caller skips the write entirely in that case.
 */
export function boundedAppliedTau(
  selected: number,
  configured: number,
  grid: readonly number[],
): number | null {
  const low = grid[0];
  const high = grid[grid.length - 1];
  if (low === undefined || high === undefined) return null;
  const stepped = Math.min(
    Math.max(selected, configured - AUTO_APPLY_MAX_STEP),
    configured + AUTO_APPLY_MAX_STEP,
  );
  const clamped = Math.min(Math.max(stepped, low), high);
  // Round to the grid's hundredth step so applied values stay comparable to
  // sweep points and repeated runs converge instead of oscillating on float
  // noise.
  const rounded = Math.round(clamped * 100) / 100;
  return Math.abs(rounded - configured) < 1e-9 ? null : rounded;
}

export { COSINE_TAU_GRID, RERANK_TAU_GRID };

/** One judged (query, candidate) pair projected for curve building. */
export interface JudgedInjection {
  /** Groups candidates of one search; distinct keys = distinct queries. */
  queryKey: string;
  rerankScore: number | null;
  vectorCosine: number | null;
  /** Judge label; only `'relevant'` is meaningful to the curves. */
  label: string;
}

interface CandidateForJudging {
  candidate: RetrievalCandidate;
  rerankScore: number | null;
  vectorCosine: number | null;
}

/**
 * Select the populations each production gate operates on, while judging a
 * fact only once when it appears in both. Rerank calibration sees only the
 * top post-rerank population; cosine calibration sees only the top pre-rerank
 * population used during reranker outages. A score stays null when the fact
 * was not selected for that family so the curve builder cannot accidentally
 * train one threshold on the other's population.
 */
function candidatesForJudging(
  retrieval: RetrievalResult,
): CandidateForJudging[] {
  const selected = new Map<string, CandidateForJudging>();
  for (const candidate of retrieval.postRerank.slice(
    0,
    INJECTION_JUDGE_CANDIDATES,
  )) {
    selected.set(candidate.factId, {
      candidate,
      rerankScore: candidate.rerankScore,
      vectorCosine: null,
    });
  }
  for (const candidate of retrieval.preRerank.slice(
    0,
    INJECTION_JUDGE_CANDIDATES,
  )) {
    const existing = selected.get(candidate.factId);
    if (existing === undefined) {
      selected.set(candidate.factId, {
        candidate,
        rerankScore: null,
        vectorCosine: candidate.vectorCosine,
      });
    } else {
      existing.vectorCosine = candidate.vectorCosine;
    }
  }
  return [...selected.values()];
}

/**
 * Plain type alias (not an interface) so the array satisfies Prisma's JSON
 * input type structurally when a curve is persisted on MemoryCalibrationRun.
 */
export type RelevanceCurvePoint = {
  tau: number;
  /** Labeled pairs whose score in this family clears tau. */
  judged: number;
  /** relevant / all-labeled with score >= tau (0 when none clear tau). */
  precision: number;
  /** Pairs clearing tau per distinct query scored in this family. */
  openedPerQuery: number;
  /**
   * Among NEGATIVE queries (zero candidates judged relevant), the fraction
   * with no candidate scoring >= tau. 0 when the window has no negative
   * queries — the conservative convention `sweepCalibration` also uses, so a
   * window without negative evidence reads as unable to prove silence rather
   * than as vacuously silent.
   */
  silence: number;
};

export interface RelevanceCurves {
  rerank: RelevanceCurvePoint[];
  cosine: RelevanceCurvePoint[];
}

interface ScoredJudgment {
  queryKey: string;
  score: number;
  relevant: boolean;
}

function buildCurveForFamily(
  judgments: JudgedInjection[],
  score: (judgment: JudgedInjection) => number | null,
  taus: readonly number[],
): RelevanceCurvePoint[] {
  // Only pairs carrying a score in this family participate: a candidate with
  // no rerank score can never clear a rerank tau, so counting it anywhere
  // (denominators included) would describe a gate that does not exist.
  const scored: ScoredJudgment[] = [];
  for (const judgment of judgments) {
    const value = score(judgment);
    if (value === null) continue;
    scored.push({
      queryKey: judgment.queryKey,
      score: value,
      relevant: judgment.label === 'relevant',
    });
  }
  const queries = new Map<string, { top: number; anyRelevant: boolean }>();
  for (const entry of scored) {
    const query = queries.get(entry.queryKey);
    if (query === undefined) {
      queries.set(entry.queryKey, {
        top: entry.score,
        anyRelevant: entry.relevant,
      });
    } else {
      query.top = Math.max(query.top, entry.score);
      query.anyRelevant = query.anyRelevant || entry.relevant;
    }
  }
  const negatives = [...queries.values()].filter((query) => !query.anyRelevant);
  return taus.map((tau) => {
    const cleared = scored.filter((entry) => entry.score >= tau);
    const relevantCleared = cleared.filter((entry) => entry.relevant).length;
    const silentNegatives = negatives.filter((query) => query.top < tau).length;
    return {
      tau,
      judged: cleared.length,
      precision: cleared.length === 0 ? 0 : relevantCleared / cleared.length,
      openedPerQuery: queries.size === 0 ? 0 : cleared.length / queries.size,
      silence: negatives.length === 0 ? 0 : silentNegatives / negatives.length,
    };
  });
}

/**
 * Judged-relevance curves for both score families over their tau grids. Each
 * point reports how the injection gate WOULD have behaved at that tau against
 * the labeled pairs: volume (`judged`, `openedPerQuery`), quality
 * (`precision`), and restraint on negative queries (`silence`).
 */
export function buildRelevanceCurves(
  judgments: JudgedInjection[],
  taus: {
    rerank: readonly number[];
    cosine: readonly number[];
  } = { rerank: RERANK_TAU_GRID, cosine: COSINE_TAU_GRID },
): RelevanceCurves {
  return {
    rerank: buildCurveForFamily(
      judgments,
      (judgment) => judgment.rerankScore,
      taus.rerank,
    ),
    cosine: buildCurveForFamily(
      judgments,
      (judgment) => judgment.vectorCosine,
      taus.cosine,
    ),
  };
}

export interface TauSelectionOptions {
  /** Total labeled pairs in the window backing the curve (all taus). */
  totalJudged: number;
  /** Minimum precision a qualifying point must carry. Default 0.95. */
  precisionFloor?: number;
  /** Minimum negative-query silence a qualifying point must carry. Default 0.9. */
  silenceFloor?: number;
  /** Minimum total labeled pairs before any tau is recommendable. Default 150. */
  minJudgedTotal?: number;
  /** Minimum judged-at-tau count for a point to qualify at all. Default 25. */
  minJudgedAtTau?: number;
}

export interface TauRecommendation {
  tau: number | null;
  /** Names the binding constraint when infeasible (see calibration.ts). */
  reason: string;
}

function formatTau(value: number): string {
  return value.toFixed(2);
}

/**
 * Feasibility-guarded tau selection over a judged-relevance curve, in the
 * same spirit as `selectCalibrationTau` in calibration.ts: a recommendation
 * exists only when it is statistically plausible, and an infeasible curve
 * names the constraint that blocked it instead of shipping noise. Guards:
 * the window must hold at least `minJudgedTotal` labeled pairs, a point
 * qualifies only when at least `minJudgedAtTau` pairs clear its tau, and
 * among qualifying points meeting both the precision and silence floors the
 * LOWEST tau wins — maximize injection volume subject to quality.
 */
export function selectRecommendedTau(
  curve: RelevanceCurvePoint[],
  options: TauSelectionOptions,
): TauRecommendation {
  const precisionFloor = options.precisionFloor ?? 0.95;
  const silenceFloor = options.silenceFloor ?? 0.9;
  const minJudgedTotal = options.minJudgedTotal ?? 150;
  const minJudgedAtTau = options.minJudgedAtTau ?? 25;

  if (options.totalJudged < minJudgedTotal) {
    return {
      tau: null,
      reason: `infeasible: only ${options.totalJudged} labeled pairs in the window; need >= ${minJudgedTotal}`,
    };
  }
  if (curve.length === 0) {
    return { tau: null, reason: 'infeasible: empty calibration curve' };
  }
  const qualifying = curve.filter((point) => point.judged >= minJudgedAtTau);
  if (qualifying.length === 0) {
    const best = curve.reduce((max, point) =>
      point.judged > max.judged ? point : max,
    );
    return {
      tau: null,
      reason: `infeasible: judged-at-tau never reaches ${minJudgedAtTau} at any grid point (max ${best.judged} @ ${formatTau(best.tau)})`,
    };
  }
  const selected = qualifying.reduce<RelevanceCurvePoint | null>(
    (lowest, point) => {
      if (point.precision < precisionFloor || point.silence < silenceFloor) {
        return lowest;
      }
      return lowest === null || point.tau < lowest.tau ? point : lowest;
    },
    null,
  );
  if (selected !== null) {
    return {
      tau: selected.tau,
      reason: `feasible: precision ${selected.precision.toFixed(2)}, silence ${selected.silence.toFixed(2)}, judged ${selected.judged} at tau ${formatTau(selected.tau)}`,
    };
  }
  // Neither floor pair is satisfiable at a qualifying point; name whichever
  // floor blocked everything, silence first — an un-silent tau is a policy
  // failure wherever its precision sits.
  const silent = qualifying.filter((point) => point.silence >= silenceFloor);
  if (silent.length === 0) {
    const best = qualifying.reduce((max, point) =>
      point.silence > max.silence ? point : max,
    );
    return {
      tau: null,
      reason: `infeasible: silence never reaches ${silenceFloor.toFixed(2)} at any sufficiently-judged tau (max ${best.silence.toFixed(2)} @ ${formatTau(best.tau)})`,
    };
  }
  const best = silent.reduce((max, point) =>
    point.precision > max.precision ? point : max,
  );
  return {
    tau: null,
    reason: `infeasible: precision never reaches ${precisionFloor.toFixed(2)} at any silent, sufficiently-judged tau (max ${best.precision.toFixed(2)} @ ${formatTau(best.tau)})`,
  };
}

/**
 * The retrieval surface judged queries are replayed through. Matches
 * `MemoryEngine.retrieve`; injected so tests can script candidates.
 */
export interface InjectionJudgingRetriever {
  retrieve(
    query: {
      organizationId: number;
      text: string;
    },
    options?: { signal?: AbortSignal },
  ): Promise<RetrievalResult>;
}

export interface RunInjectionJudgingOptions {
  signal?: AbortSignal;
  /** Injected for tests; defaults to the shared AI Gateway JSON client. */
  llm?: InjectionJudgeLlm;
  /** Injected for tests; defaults to the singleton memory engine. */
  retriever?: InjectionJudgingRetriever;
  /** Injected for tests; defaults to the wall clock. */
  now?: () => Date;
}

export interface InjectionJudgingAndCalibrationResult {
  skipped: 'disabled' | 'recent-run' | 'no-configured-tau' | null;
  sampledLogs: number;
  judgedCandidates: number;
  runId: number | null;
  feasible: boolean;
  selectedTauRerank: number | null;
  selectedTauCosine: number | null;
  driftAlerted: boolean;
  /** Whether this org inherits the corresponding global threshold. */
  inheritsGlobalTauRerank: boolean;
  inheritsGlobalTauCosine: boolean;
}

function skippedResult(
  skipped: 'disabled' | 'recent-run' | 'no-configured-tau',
): InjectionJudgingAndCalibrationResult {
  return {
    skipped,
    sampledLogs: 0,
    judgedCandidates: 0,
    runId: null,
    feasible: false,
    selectedTauRerank: null,
    selectedTauCosine: null,
    driftAlerted: false,
    inheritsGlobalTauRerank: false,
    inheritsGlobalTauCosine: false,
  };
}

interface SampledSearchLog {
  id: string;
  queryTextEncrypted: string;
  queryKeyVersion: number;
  userId: number;
}

const SAMPLED_LOG_SELECT = {
  id: true,
  queryTextEncrypted: true,
  queryKeyVersion: true,
  userId: true,
} as const;

/**
 * One recommend-only judging + calibration pass for an organization: sample
 * recent search logs (mixed gate outcomes, never re-judging a log under the
 * current rubric), replay
 * each query through retrieval, judge the top candidates, then rebuild both
 * judged-relevance curves over the 14-day current-regime window and record a
 * MemoryCalibrationRun with the guarded tau recommendations. A feasible
 * rerank recommendation at least {@link TAU_DRIFT_ALERT_THRESHOLD} from the
 * configured tau logs a drift warning and marks the run. The run row doubles
 * as the once-per-24h cadence marker. `memory_config` is never written.
 */
export async function runInjectionJudgingAndCalibration(
  organizationId: number,
  options: RunInjectionJudgingOptions = {},
): Promise<InjectionJudgingAndCalibrationResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  // Hard gate, read per run: judging spends judge-model tokens, so the loop
  // is OFF unless the environment explicitly opts in.
  if (!isMemoryAutoCalibrationEnabled()) {
    return skippedResult('disabled');
  }
  const now = options.now ?? ((): Date => new Date());
  signal?.throwIfAborted();
  const lastRun = await prisma.memoryCalibrationRun.findFirst({
    where: { organizationId, regime: MEMORY_RETRIEVAL_REGIME },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (
    lastRun !== null &&
    now().getTime() - lastRun.createdAt.getTime() <
      AUTO_CALIBRATION_MIN_RUN_SPACING_MS
  ) {
    return skippedResult('recent-run');
  }
  signal?.throwIfAborted();
  const config = await getMemoryConfig(organizationId);
  signal?.throwIfAborted();
  const organizationConfig = await prisma.memoryConfig.findUnique({
    where: { id: organizationId },
    select: { tauRerank: true, tauCosine: true },
  });
  const inheritsGlobalTauRerank = organizationConfig?.tauRerank == null;
  const inheritsGlobalTauCosine = organizationConfig?.tauCosine == null;
  if (config.tauRerank === null) {
    // MemoryCalibrationRun.configuredTauRerank is non-nullable and drift is
    // meaningless without a configured gate; skip before spending any tokens.
    logger.warn('Skipping injection judging: org has no configured tauRerank', {
      organizationId,
    });
    return skippedResult('no-configured-tau');
  }
  const llm = options.llm ?? new GatewayLlmJson();
  const retriever = options.retriever ?? getMemoryEngine();

  // Sample both gate outcomes so the curves see the whole score range:
  // gate-passed logs populate the region above the configured tau and
  // gate-failed logs the region below it. Logs with a current-rubric,
  // current-regime judgment are excluded; a rubric or regime bump
  // deliberately makes older logs eligible again, matching the
  // (rubricVersion, regime) scoping the curve query filters on.
  const sampleSince = new Date(now().getTime() - INJECTION_SAMPLE_WINDOW_MS);
  const perGateOutcome = INJECTION_SAMPLE_MAX_LOGS / 2;
  signal?.throwIfAborted();
  const passedLogs: SampledSearchLog[] = await prisma.memorySearchLog.findMany({
    where: {
      organizationId,
      createdAt: { gte: sampleSince },
      gatePassed: true,
      judgments: {
        none: {
          rubricVersion: MEMORY_JUDGE_RUBRIC_VERSION,
          regime: MEMORY_RETRIEVAL_REGIME,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: perGateOutcome,
    select: SAMPLED_LOG_SELECT,
  });
  signal?.throwIfAborted();
  const failedLogs: SampledSearchLog[] = await prisma.memorySearchLog.findMany({
    where: {
      organizationId,
      createdAt: { gte: sampleSince },
      gatePassed: false,
      judgments: {
        none: {
          rubricVersion: MEMORY_JUDGE_RUBRIC_VERSION,
          regime: MEMORY_RETRIEVAL_REGIME,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: perGateOutcome,
    select: SAMPLED_LOG_SELECT,
  });

  const sampledLogs = [...passedLogs, ...failedLogs];
  let judgedCandidates = 0;
  for (const log of sampledLogs) {
    signal?.throwIfAborted();
    let queryText: string;
    try {
      queryText = decryptSecret(
        log.queryTextEncrypted,
        `v${log.queryKeyVersion}`,
        `memory-search-log:v1:${organizationId}:${log.userId}`,
      );
    } catch (error) {
      if (isMemoryCancellation(error, signal)) throw error;
      logger.warn('Skipping injection judging log: query decryption failed', {
        organizationId,
        searchLogId: log.id,
        error: messageOf(error),
      });
      continue;
    }
    signal?.throwIfAborted();
    const retrieval = await retriever.retrieve(
      {
        organizationId,
        text: queryText,
      },
      signal ? { signal } : undefined,
    );
    signal?.throwIfAborted();
    const candidates = candidatesForJudging(retrieval);
    const rows: {
      organizationId: number;
      searchLogId: string;
      factId: string;
      rerankScore: number | null;
      vectorCosine: number | null;
      label: string;
      judgeModel: string;
      rubricVersion: string;
      regime: string;
      votes: number;
    }[] = [];
    for (const { candidate, rerankScore, vectorCosine } of candidates) {
      signal?.throwIfAborted();
      try {
        signal?.throwIfAborted();
        const verdict = await judgeCandidateWithVotes(
          llm,
          config.judgeModel,
          queryText,
          candidate.factText,
          rerankScore,
          config.tauRerank,
          signal,
        );
        signal?.throwIfAborted();
        rows.push({
          organizationId,
          searchLogId: log.id,
          factId: candidate.factId,
          rerankScore,
          vectorCosine,
          label: verdict.label,
          judgeModel: config.judgeModel,
          rubricVersion: MEMORY_JUDGE_RUBRIC_VERSION,
          regime: MEMORY_RETRIEVAL_REGIME,
          votes: verdict.votes,
        });
      } catch (error) {
        if (isMemoryCancellation(error, signal)) throw error;
        // A label that failed to parse (even after the LlmJson repair pass)
        // is never inserted; the rest of the query's candidates still are.
        // The verdict failure can be a JSON.parse error quoting model output;
        // keep the log message-free. The gateway HTTP status (if any) is an
        // allowlisted number, so a 401 is distinguishable from an exhausted 429.
        const gatewayStatus = gatewayHttpStatus(error);
        logger.warn('Skipping injection judgment: judge verdict failed', {
          organizationId,
          searchLogId: log.id,
          factId: candidate.factId,
          ...(gatewayStatus === undefined ? {} : { gatewayStatus }),
          ...safeErrorMeta(error),
        });
      }
    }
    if (rows.length > 0) {
      signal?.throwIfAborted();
      await prisma.memoryInjectionJudgment.createMany({ data: rows });
      judgedCandidates += rows.length;
    }
  }

  // Curves are rebuilt over the FULL current-regime window, not just this
  // pass's judgments, so one run's sample only ever shifts the estimate
  // incrementally. Judgments whose search log already aged out (searchLogId
  // SetNull) are excluded because the log id is the distinct-query key.
  const windowSince = new Date(
    now().getTime() - JUDGMENT_CURVE_WINDOW_DAYS * 24 * 60 * 60_000,
  );
  signal?.throwIfAborted();
  const windowJudgments = await prisma.memoryInjectionJudgment.findMany({
    where: {
      organizationId,
      regime: MEMORY_RETRIEVAL_REGIME,
      rubricVersion: MEMORY_JUDGE_RUBRIC_VERSION,
      createdAt: { gte: windowSince },
      searchLogId: { not: null },
    },
    select: {
      searchLogId: true,
      rerankScore: true,
      vectorCosine: true,
      label: true,
    },
  });
  const judgments: JudgedInjection[] = [];
  for (const judgment of windowJudgments) {
    signal?.throwIfAborted();
    if (judgment.searchLogId === null) continue;
    judgments.push({
      queryKey: judgment.searchLogId,
      rerankScore: judgment.rerankScore,
      vectorCosine: judgment.vectorCosine,
      label: judgment.label,
    });
  }
  const curves = buildRelevanceCurves(judgments);
  const rerankJudged = judgments.filter(
    (judgment) => judgment.rerankScore !== null,
  ).length;
  const cosineJudged = judgments.filter(
    (judgment) => judgment.vectorCosine !== null,
  ).length;
  const rerankSelection = selectRecommendedTau(curves.rerank, {
    totalJudged: rerankJudged,
  });
  const cosineSelection = selectRecommendedTau(curves.cosine, {
    totalJudged: cosineJudged,
  });
  const feasible = rerankSelection.tau !== null;
  const driftAlerted =
    rerankSelection.tau !== null &&
    Math.abs(rerankSelection.tau - config.tauRerank) >=
      TAU_DRIFT_ALERT_THRESHOLD;
  signal?.throwIfAborted();
  const run = await prisma.memoryCalibrationRun.create({
    data: {
      organizationId,
      regime: MEMORY_RETRIEVAL_REGIME,
      judgedPairs: judgments.length,
      rerankCurve: curves.rerank,
      cosineCurve: curves.cosine,
      selectedTauRerank: rerankSelection.tau,
      selectedTauCosine: cosineSelection.tau,
      feasible,
      configuredTauRerank: config.tauRerank,
      configuredTauCosine: config.tauCosine,
      driftAlerted,
    },
    select: { id: true },
  });
  logger.info('memory.calibration.run_recorded', {
    organizationId,
    runId: run.id,
    regime: MEMORY_RETRIEVAL_REGIME,
    judgedPairs: judgments.length,
    sampledLogs: sampledLogs.length,
    judgedCandidates,
    feasible,
    selectedTauRerank: rerankSelection.tau,
    selectedTauCosine: cosineSelection.tau,
    rerankReason: rerankSelection.reason,
    cosineReason: cosineSelection.reason,
  });
  if (driftAlerted) {
    logger.warn('memory-calibration drift', {
      organizationId,
      runId: run.id,
      regime: MEMORY_RETRIEVAL_REGIME,
      selectedTauRerank: rerankSelection.tau,
      configuredTauRerank: config.tauRerank,
      selectedTauCosine: cosineSelection.tau,
      configuredTauCosine: config.tauCosine,
    });
  }
  return {
    skipped: null,
    sampledLogs: sampledLogs.length,
    judgedCandidates,
    runId: run.id,
    feasible,
    selectedTauRerank: rerankSelection.tau,
    selectedTauCosine: cosineSelection.tau,
    driftAlerted,
    inheritsGlobalTauRerank,
    inheritsGlobalTauCosine,
  };
}

export interface OrganizationCalibrationRecommendation {
  organizationId: number;
  result: InjectionJudgingAndCalibrationResult;
}

export interface AutoCalibrationApplyResult {
  appliedTauRerank: number | null;
  appliedTauCosine: number | null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) return null;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[middle - 1];
  return lower === undefined
    ? upper
    : Math.round(((lower + upper) / 2) * 100) / 100;
}

/**
 * Applies at most one global configuration update after an entire worker pass.
 * Only recommendations from organizations inheriting a threshold participate,
 * so a tenant override can never steer the shared default. The median keeps a
 * single outlier organization from determining the global step.
 */
export async function applyAutoCalibrationRecommendations(
  recommendations: OrganizationCalibrationRecommendation[],
  options: { signal?: AbortSignal } = {},
): Promise<AutoCalibrationApplyResult> {
  options.signal?.throwIfAborted();
  const noneApplied: AutoCalibrationApplyResult = {
    appliedTauRerank: null,
    appliedTauCosine: null,
  };
  if (!isMemoryAutoCalibrationApplyEnabled()) return noneApplied;

  const completed = recommendations.filter(
    ({ result }) => result.skipped === null,
  );
  const selectedTauRerank = median(
    completed.flatMap(({ result }) =>
      result.inheritsGlobalTauRerank && result.selectedTauRerank !== null
        ? [result.selectedTauRerank]
        : [],
    ),
  );
  const selectedTauCosine = median(
    completed.flatMap(({ result }) =>
      result.inheritsGlobalTauCosine && result.selectedTauCosine !== null
        ? [result.selectedTauCosine]
        : [],
    ),
  );
  if (selectedTauRerank === null && selectedTauCosine === null) {
    return noneApplied;
  }

  const globalConfig = await prisma.memoryConfig.findUnique({
    where: { id: 0 },
    select: { tauRerank: true, tauCosine: true },
  });
  if (globalConfig === null) {
    throw new Error('Global memory configuration row is missing');
  }
  const appliedTauRerank =
    selectedTauRerank === null || globalConfig.tauRerank === null
      ? null
      : boundedAppliedTau(
          selectedTauRerank,
          globalConfig.tauRerank,
          RERANK_TAU_GRID,
        );
  const appliedTauCosine =
    selectedTauCosine === null || globalConfig.tauCosine === null
      ? null
      : boundedAppliedTau(
          selectedTauCosine,
          globalConfig.tauCosine,
          COSINE_TAU_GRID,
        );
  if (appliedTauRerank === null && appliedTauCosine === null) {
    return noneApplied;
  }

  options.signal?.throwIfAborted();
  await prisma.memoryConfig.update({
    where: { id: 0 },
    data: {
      ...(appliedTauRerank !== null ? { tauRerank: appliedTauRerank } : {}),
      ...(appliedTauCosine !== null ? { tauCosine: appliedTauCosine } : {}),
    },
  });
  clearMemoryConfigCache();
  logger.warn('memory-calibration auto-apply', {
    regime: MEMORY_RETRIEVAL_REGIME,
    organizationIds: completed.map(({ organizationId }) => organizationId),
    runIds: completed.flatMap(({ result }) =>
      result.runId === null ? [] : [result.runId],
    ),
    appliedTauRerank,
    previousTauRerank: globalConfig.tauRerank,
    selectedTauRerank,
    appliedTauCosine,
    previousTauCosine: globalConfig.tauCosine,
    selectedTauCosine,
  });
  return { appliedTauRerank, appliedTauCosine };
}
