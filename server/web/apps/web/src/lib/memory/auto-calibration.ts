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
import { gatewayHttpStatus } from '@/lib/ai-gateway/gateway';
import {
  judgeCandidateWithVotes,
  MEMORY_JUDGE_RUBRIC_VERSION,
  type InjectionJudgeLlm,
} from './injection-judge';
import { GatewayLlmJson } from '@/lib/ai-gateway/llm';
import { messageOf } from './log-safe';
import { MEMORY_RETRIEVAL_REGIME } from './retrieval-regime';

const logger = loggerFor('memory-auto-calibration');

export const INJECTION_SAMPLE_MAX_LOGS = 30;
export const INJECTION_SAMPLE_WINDOW_MS = 24 * 60 * 60_000;
export const INJECTION_JUDGE_CANDIDATES = 12;
export const JUDGMENT_CURVE_WINDOW_DAYS = 14;
export const AUTO_CALIBRATION_MIN_RUN_SPACING_MS = 24 * 60 * 60_000;
export const TAU_DRIFT_ALERT_THRESHOLD = 0.03;
export const AUTO_APPLY_MAX_STEP = 0.05;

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
  const rounded = Math.round(clamped * 100) / 100;
  return Math.abs(rounded - configured) < 1e-9 ? null : rounded;
}

export { COSINE_TAU_GRID, RERANK_TAU_GRID };

export interface JudgedInjection {
  queryKey: string;
  rerankScore: number | null;
  vectorCosine: number | null;
  label: string;
}

interface CandidateForJudging {
  candidate: RetrievalCandidate;
  rerankScore: number | null;
  vectorCosine: number | null;
}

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

export type RelevanceCurvePoint = {
  tau: number;
  judged: number;
  precision: number;
  openedPerQuery: number;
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
  totalJudged: number;
  precisionFloor?: number;
  silenceFloor?: number;
  minJudgedTotal?: number;
  minJudgedAtTau?: number;
}

export interface TauRecommendation {
  tau: number | null;
  reason: string;
}

function formatTau(value: number): string {
  return value.toFixed(2);
}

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
  llm?: InjectionJudgeLlm;
  retriever?: InjectionJudgingRetriever;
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

export async function runInjectionJudgingAndCalibration(
  organizationId: number,
  options: RunInjectionJudgingOptions = {},
): Promise<InjectionJudgingAndCalibrationResult> {
  const { signal } = options;
  signal?.throwIfAborted();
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
    logger.warn('Skipping injection judging: org has no configured tauRerank', {
      organizationId,
    });
    return skippedResult('no-configured-tau');
  }
  const llm = options.llm ?? new GatewayLlmJson();
  const retriever = options.retriever ?? getMemoryEngine();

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
