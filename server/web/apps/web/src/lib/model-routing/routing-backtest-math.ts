import {
  canonicalModelRoutingModelId,
  priceModelRoutingUsage,
  shouldKeepCurrentModelForCache,
  isModelRoutingContextWarm,
  type ModelRoutingCurrentContext,
  type ModelRoutingUsage,
  type ModelRoutingBacktestModelShareV1,
  type ModelRoutingBacktestSeriesPointV1,
  type ModelRoutingBacktestShiftV1,
} from '@canopy/protocol/model-routing';

/**
 * Pure math for automatic model routing backtests. No I/O: the service feeds
 * it transcript-turn numbers and Jev answers, and it returns costs, the cache
 * simulation, and stratified extrapolation with a confidence interval.
 */

/** z for a two-sided 95% interval. */
const Z_95 = 1.96;

function round12(value: number): number {
  return Number(value.toFixed(12));
}

/** `provider:canonical-model`, the stratum a turn is sampled and scaled in. */
export function backtestStratumKey(
  provider: string,
  model: string | null,
): string {
  return `${provider}:${model === null ? 'unknown' : canonicalModelRoutingModelId(model)}`;
}

/**
 * The turn's real cost repriced with the same rate table as the Auto side, so
 * both sides share one snapshot. Unpriced models fall back to the recorded
 * cost, and then to zero.
 */
export function backtestBaselineCostUsd(
  model: string | null,
  usage: ModelRoutingUsage,
  recordedCostUsd: number | null,
): number {
  if (model !== null) {
    const priced = priceModelRoutingUsage(model, usage);
    if (priced.status === 'priced') return priced.costUsd;
  }
  return recordedCostUsd ?? 0;
}

/**
 * Usage for a model Auto switched to away from a warm conversation: the
 * context the old model read from cache is written to the new model's cache
 * instead. The inverse of `benchmarkModelRoutingUsage`.
 */
export function switchedModelRoutingUsage(
  usage: ModelRoutingUsage,
  cacheMissContextTokens: number,
): ModelRoutingUsage {
  const moved = Math.min(
    Math.max(0, cacheMissContextTokens),
    Math.max(0, usage.cacheReadInput),
  );
  if (moved === 0) return usage;
  return {
    ...usage,
    cacheReadInput: usage.cacheReadInput - moved,
    cacheCreationInput: usage.cacheCreationInput + moved,
  };
}

/** Auto's simulated state within one chat, carried turn to turn. */
export interface BacktestChatState {
  /** The model Auto would have been running after the previous turn. */
  currentModelId?: string;
  /** Context tokens of that previous turn (input plus output). */
  contextTokens: number;
  /** When the previous turn last had model activity, epoch ms. */
  lastActivityMs?: number;
}

export function initialBacktestChatState(): BacktestChatState {
  return { contextTokens: 0 };
}

/**
 * State before the first replayed turn of a chat fragment. A sampled fragment
 * usually starts mid-chat, and a range can start mid-chat too, so a leading
 * turn that read from cache proves a warm prompt cache on its actual model.
 * Starting cold instead would let Auto switch away with no cache-miss cost
 * while the baseline kept its cache reads, overstating savings.
 */
export function leadingBacktestChatState(input: {
  actualModelId: string;
  usage: ModelRoutingUsage;
  turnStartedAtMs: number;
}): BacktestChatState {
  const cached = Math.max(0, input.usage.cacheReadInput);
  if (cached === 0) return initialBacktestChatState();
  return {
    currentModelId: input.actualModelId,
    contextTokens: cached,
    lastActivityMs: input.turnStartedAtMs,
  };
}

export interface BacktestTurnDecision {
  autoModelId: string;
  keptForCache: boolean;
  /** Context the Auto model re-read uncached because it switched. */
  cacheMissContextTokens: number;
}

/**
 * Apply live Auto's cache override to Jev's pick for one turn, given the
 * simulated state before the turn.
 */
export function decideBacktestTurn(input: {
  state: BacktestChatState;
  evaluatedModelId: string;
  candidateModelIds: readonly string[];
  turnStartedAtMs: number;
}): BacktestTurnDecision {
  const { state, evaluatedModelId } = input;
  const currentContext: ModelRoutingCurrentContext | undefined =
    state.currentModelId !== undefined && state.lastActivityMs !== undefined
      ? {
          tokens: state.contextTokens,
          idleMs: Math.max(0, input.turnStartedAtMs - state.lastActivityMs),
        }
      : undefined;
  const currentModelId = state.currentModelId;
  const keptForCache =
    currentModelId !== undefined &&
    input.candidateModelIds.includes(currentModelId) &&
    shouldKeepCurrentModelForCache({
      currentModelId,
      selectedModelId: evaluatedModelId,
      ...(currentContext ? { currentContext } : {}),
    });
  const autoModelId =
    keptForCache && currentModelId !== undefined
      ? currentModelId
      : evaluatedModelId;
  const switched =
    currentModelId !== undefined &&
    canonicalModelRoutingModelId(currentModelId) !==
      canonicalModelRoutingModelId(autoModelId);
  const cacheMissContextTokens =
    switched && isModelRoutingContextWarm(currentContext)
      ? currentContext.tokens
      : 0;
  return { autoModelId, keptForCache, cacheMissContextTokens };
}

export function advanceBacktestChatState(input: {
  autoModelId: string;
  usage: ModelRoutingUsage;
  turnStartedAtMs: number;
  turnCompletedAtMs: number | null;
}): BacktestChatState {
  return {
    currentModelId: input.autoModelId,
    contextTokens:
      Math.max(0, input.usage.input) + Math.max(0, input.usage.output),
    lastActivityMs: input.turnCompletedAtMs ?? input.turnStartedAtMs,
  };
}

/**
 * The turn's execution cost at Auto's model, excluding the routing call.
 * An unpriced Auto model (never expected for a catalog candidate) keeps the
 * baseline, so it can't manufacture savings.
 */
export function backtestAutoExecutionCostUsd(input: {
  autoModelId: string;
  usage: ModelRoutingUsage;
  cacheMissContextTokens: number;
  baselineCostUsd: number;
}): number {
  const priced = priceModelRoutingUsage(
    input.autoModelId,
    switchedModelRoutingUsage(input.usage, input.cacheMissContextTokens),
  );
  return priced.status === 'priced' ? priced.costUsd : input.baselineCostUsd;
}

/** One replayed turn, as stored. Costs in USD. */
export interface BacktestReplayedTurn {
  stratum: string;
  actualModelId: string;
  autoModelId: string;
  baselineCostUsd: number;
  autoExecutionCostUsd: number;
  routingCostUsd: number;
  keptForCache: boolean;
  subscriptionLane: boolean;
}

/** Population totals for one stratum over the whole range. */
export interface BacktestStratumPopulation {
  stratum: string;
  /** Representative model id for the stratum (canonical). */
  modelId: string;
  turnCount: number;
  baselineCostUsd: number;
}

export interface BacktestStratumRatio {
  /** Auto cost (routing included) per dollar of baseline. */
  ratio: number;
  /** Variance of `ratio`. */
  variance: number;
  sampledTurns: number;
}

/**
 * Per-stratum ratio estimates. Strata with no replayed turns or no baseline
 * spend get ratio 1 (no claimed savings) and zero variance.
 */
export function estimateStratumRatios(
  turns: readonly BacktestReplayedTurn[],
  populationTurnCounts: ReadonlyMap<string, number>,
): Map<string, BacktestStratumRatio> {
  const grouped = new Map<string, BacktestReplayedTurn[]>();
  for (const turn of turns) {
    const list = grouped.get(turn.stratum) ?? [];
    list.push(turn);
    grouped.set(turn.stratum, list);
  }
  const ratios = new Map<string, BacktestStratumRatio>();
  for (const [stratum, list] of grouped) {
    const n = list.length;
    const baseline = list.reduce((sum, t) => sum + t.baselineCostUsd, 0);
    const auto = list.reduce(
      (sum, t) => sum + t.autoExecutionCostUsd + t.routingCostUsd,
      0,
    );
    if (baseline <= 0) {
      ratios.set(stratum, { ratio: 1, variance: 0, sampledTurns: n });
      continue;
    }
    const ratio = auto / baseline;
    let variance: number;
    if (n < 2) {
      // One observation says nothing about spread: report a wide interval.
      variance = (ratio * 0.5) ** 2;
    } else {
      const meanBaseline = baseline / n;
      const residuals = list.reduce((sum, t) => {
        const residual =
          t.autoExecutionCostUsd + t.routingCostUsd - ratio * t.baselineCostUsd;
        return sum + residual * residual;
      }, 0);
      const population = Math.max(n, populationTurnCounts.get(stratum) ?? n);
      const finitePopulation = Math.max(0, 1 - n / population);
      variance =
        (finitePopulation * residuals) /
        ((n - 1) * n * meanBaseline * meanBaseline);
    }
    ratios.set(stratum, { ratio, variance, sampledTurns: n });
  }
  return ratios;
}

export interface BacktestExtrapolation {
  baselineCostUsd: number;
  autoCostUsd: number;
  savingsUsd: number;
  savingsLowUsd: number;
  savingsHighUsd: number;
}

/** Scale each stratum's sampled ratio to its full-range spend. */
export function extrapolateBacktest(
  population: readonly BacktestStratumPopulation[],
  ratios: ReadonlyMap<string, BacktestStratumRatio>,
): BacktestExtrapolation {
  let baselineCostUsd = 0;
  let autoCostUsd = 0;
  let variance = 0;
  for (const stratum of population) {
    const estimate = ratios.get(stratum.stratum);
    const ratio = estimate?.ratio ?? 1;
    baselineCostUsd += stratum.baselineCostUsd;
    autoCostUsd += stratum.baselineCostUsd * ratio;
    variance += stratum.baselineCostUsd ** 2 * (estimate?.variance ?? 0);
  }
  const savingsUsd = baselineCostUsd - autoCostUsd;
  const halfWidth = Z_95 * Math.sqrt(variance);
  return {
    baselineCostUsd: round12(baselineCostUsd),
    autoCostUsd: round12(autoCostUsd),
    savingsUsd: round12(savingsUsd),
    savingsLowUsd: round12(savingsUsd - halfWidth),
    savingsHighUsd: round12(savingsUsd + halfWidth),
  };
}

/** Day buckets for ranges under three weeks, week buckets otherwise. */
export function backtestBucketGranularity(
  rangeStart: Date,
  rangeEnd: Date,
): 'day' | 'week' {
  return rangeEnd.getTime() - rangeStart.getTime() < 21 * 24 * 60 * 60_000
    ? 'day'
    : 'week';
}

export interface BacktestBucketStratumCost {
  bucketStartIso: string;
  stratum: string;
  baselineCostUsd: number;
}

/** Actual vs. Auto spend per bucket; the lines sum to the headline totals. */
export function backtestSeries(
  buckets: readonly BacktestBucketStratumCost[],
  ratios: ReadonlyMap<string, BacktestStratumRatio>,
): ModelRoutingBacktestSeriesPointV1[] {
  const byBucket = new Map<string, { actual: number; auto: number }>();
  for (const bucket of buckets) {
    const ratio = ratios.get(bucket.stratum)?.ratio ?? 1;
    const point = byBucket.get(bucket.bucketStartIso) ?? {
      actual: 0,
      auto: 0,
    };
    point.actual += bucket.baselineCostUsd;
    point.auto += bucket.baselineCostUsd * ratio;
    byBucket.set(bucket.bucketStartIso, point);
  }
  return [...byBucket.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([bucketStartIso, point]) => ({
      bucketStartIso,
      actualCostUsd: round12(point.actual),
      autoCostUsd: round12(point.auto),
    }));
}

/**
 * Which models answered, weighted by stratum so the sample doesn't skew the
 * mix. Unsampled strata count on both sides unchanged. Sorted by actual share,
 * then Auto share.
 */
export function backtestModelShare(
  turns: readonly BacktestReplayedTurn[],
  population: readonly BacktestStratumPopulation[],
): ModelRoutingBacktestModelShareV1[] {
  const sampledCounts = new Map<string, number>();
  const sampledBaseline = new Map<string, number>();
  for (const turn of turns) {
    sampledCounts.set(turn.stratum, (sampledCounts.get(turn.stratum) ?? 0) + 1);
    sampledBaseline.set(
      turn.stratum,
      (sampledBaseline.get(turn.stratum) ?? 0) + turn.baselineCostUsd,
    );
  }
  const populationByStratum = new Map(
    population.map((stratum) => [stratum.stratum, stratum]),
  );
  const shares = new Map<
    string,
    {
      actualTurns: number;
      autoTurns: number;
      actualCost: number;
      autoCost: number;
    }
  >();
  const entry = (modelId: string) => {
    const canonical = canonicalModelRoutingModelId(modelId);
    let value = shares.get(canonical);
    if (!value) {
      value = { actualTurns: 0, autoTurns: 0, actualCost: 0, autoCost: 0 };
      shares.set(canonical, value);
    }
    return value;
  };
  for (const turn of turns) {
    const stratum = populationByStratum.get(turn.stratum);
    const sampled = sampledCounts.get(turn.stratum) ?? 1;
    const turnWeight = (stratum?.turnCount ?? sampled) / sampled;
    const baselineTotal = sampledBaseline.get(turn.stratum) ?? 0;
    const costWeight =
      stratum !== undefined && baselineTotal > 0
        ? stratum.baselineCostUsd / baselineTotal
        : 1;
    const actual = entry(turn.actualModelId);
    actual.actualTurns += turnWeight;
    actual.actualCost += turn.baselineCostUsd * costWeight;
    const auto = entry(turn.autoModelId);
    auto.autoTurns += turnWeight;
    auto.autoCost += turn.autoExecutionCostUsd * costWeight;
  }
  for (const stratum of population) {
    if (sampledCounts.has(stratum.stratum)) continue;
    const value = entry(stratum.modelId);
    value.actualTurns += stratum.turnCount;
    value.autoTurns += stratum.turnCount;
    value.actualCost += stratum.baselineCostUsd;
    value.autoCost += stratum.baselineCostUsd;
  }
  const totals = [...shares.values()].reduce(
    (sum, value) => ({
      actualTurns: sum.actualTurns + value.actualTurns,
      autoTurns: sum.autoTurns + value.autoTurns,
      actualCost: sum.actualCost + value.actualCost,
      autoCost: sum.autoCost + value.autoCost,
    }),
    { actualTurns: 0, autoTurns: 0, actualCost: 0, autoCost: 0 },
  );
  const share = (value: number, total: number): number =>
    total > 0 ? round12(value / total) : 0;
  return [...shares.entries()]
    .map(([modelId, value]) => ({
      modelId,
      actualTurnShare: share(value.actualTurns, totals.actualTurns),
      autoTurnShare: share(value.autoTurns, totals.autoTurns),
      actualCostShare: share(value.actualCost, totals.actualCost),
      autoCostShare: share(value.autoCost, totals.autoCost),
    }))
    .sort(
      (left, right) =>
        right.actualTurnShare - left.actualTurnShare ||
        right.autoTurnShare - left.autoTurnShare ||
        left.modelId.localeCompare(right.modelId),
    );
}

/** Actual → Auto moves among replayed turns, largest baseline cost first. */
export function backtestShifts(
  turns: readonly BacktestReplayedTurn[],
  limit = 20,
): ModelRoutingBacktestShiftV1[] {
  const shifts = new Map<string, ModelRoutingBacktestShiftV1>();
  for (const turn of turns) {
    const fromModelId = canonicalModelRoutingModelId(turn.actualModelId);
    const toModelId = canonicalModelRoutingModelId(turn.autoModelId);
    if (fromModelId === toModelId) continue;
    const key = `${fromModelId}\u0000${toModelId}`;
    const shift = shifts.get(key) ?? {
      fromModelId,
      toModelId,
      turnCount: 0,
      baselineCostUsd: 0,
    };
    shift.turnCount += 1;
    shift.baselineCostUsd = round12(
      shift.baselineCostUsd + turn.baselineCostUsd,
    );
    shifts.set(key, shift);
  }
  return [...shifts.values()]
    .sort((left, right) => right.baselineCostUsd - left.baselineCostUsd)
    .slice(0, limit);
}

/**
 * Proportional per-stratum sample quotas summing to about `target`, with a
 * floor so small strata still get replayed. Never exceeds a stratum's size.
 */
export function allocateBacktestSample(
  strata: ReadonlyMap<string, number>,
  target: number,
  minimumPerStratum = 20,
): Map<string, number> {
  const total = [...strata.values()].reduce((sum, count) => sum + count, 0);
  const quotas = new Map<string, number>();
  if (total === 0) return quotas;
  for (const [stratum, count] of strata) {
    const proportional = Math.round((target * count) / total);
    quotas.set(
      stratum,
      Math.min(count, Math.max(minimumPerStratum, proportional)),
    );
  }
  return quotas;
}
