import { percentile } from './statistics.mjs';

export const VERDICT_DEFAULTS = Object.freeze({
  alpha: 0.05,
  minEffectPercent: 5,
  minEffectMs: 20,
  intervalLevel: 0.95,
});

export const EXACT_TEST_MAX_SAMPLES = 60;

const sum = (values) => values.reduce((total, value) => total + value, 0);

export function midranks(values) {
  const order = values
    .map((value, index) => ({ value, index }))
    .sort((left, right) => left.value - right.value);
  const ranks = new Array(values.length);
  for (let start = 0; start < order.length;) {
    let end = start;
    while (
      end + 1 < order.length &&
      order[end + 1].value === order[start].value
    )
      end += 1;
    const rank = (start + end) / 2 + 1;
    for (let index = start; index <= end; index += 1)
      ranks[order[index].index] = rank;
    start = end + 1;
  }
  return ranks;
}

function subsetSumCounts(weights, size) {
  const total = sum(weights);
  const ways = Array.from(
    { length: size + 1 },
    () => new Float64Array(total + 1),
  );
  ways[0][0] = 1;
  let reach = 0;
  for (const [index, weight] of weights.entries()) {
    reach += weight;
    for (let chosen = Math.min(size, index + 1); chosen >= 1; chosen -= 1) {
      const row = ways[chosen];
      const previous = ways[chosen - 1];
      for (let value = reach; value >= weight; value -= 1)
        row[value] += previous[value - weight];
    }
  }
  return ways[size];
}

function binomial(n, k) {
  let result = 1;
  for (let index = 1; index <= k; index += 1)
    result = (result * (n - k + index)) / index;
  return result;
}

function normalCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    t *
      (0.254829592 +
        t *
          (-0.284496736 +
            t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
      Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

function normalQuantile(probability) {
  let low = -10;
  let high = 10;
  for (let step = 0; step < 100; step += 1) {
    const middle = (low + high) / 2;
    if (normalCdf(middle) < probability) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

export function minimumTwoSidedPValue(baselineCount, candidateCount) {
  if (baselineCount < 1 || candidateCount < 1) return 1;
  return Math.min(
    1,
    2 / binomial(baselineCount + candidateCount, candidateCount),
  );
}

export function requiredSamplesPerSide(alpha, tests) {
  const threshold = alpha / Math.max(1, tests);
  for (let samples = 2; samples <= 1_000; samples += 1) {
    if (minimumTwoSidedPValue(samples, samples) <= threshold) return samples;
  }
  return null;
}

export function rankSumTest(baseline, candidate) {
  const baselineCount = baseline.length;
  const candidateCount = candidate.length;
  if (baselineCount === 0 || candidateCount === 0) return null;
  const pooledCount = baselineCount + candidateCount;
  const doubled = midranks([...baseline, ...candidate]).map((rank) =>
    Math.round(rank * 2),
  );
  const observed = sum(doubled.slice(baselineCount));
  const expected = candidateCount * (pooledCount + 1);
  const u = observed / 2 - (candidateCount * (candidateCount + 1)) / 2;
  const distance = Math.abs(observed - expected);
  if (pooledCount <= EXACT_TEST_MAX_SAMPLES) {
    const counts = subsetSumCounts(doubled, candidateCount);
    let total = 0;
    let tail = 0;
    for (const [value, count] of counts.entries()) {
      if (count === 0) continue;
      total += count;
      if (Math.abs(value - expected) >= distance - 1e-9) tail += count;
    }
    return { u, pValue: Math.min(1, tail / total), method: 'exact' };
  }
  const ties = new Map();
  for (const rank of doubled) ties.set(rank, (ties.get(rank) ?? 0) + 1);
  const tieTerm = sum([...ties.values()].map((size) => size ** 3 - size));
  const variance =
    ((4 * baselineCount * candidateCount) / 12) *
    (pooledCount + 1 - tieTerm / (pooledCount * (pooledCount - 1)));
  if (variance <= 0) return { u, pValue: 1, method: 'normal' };
  const z = Math.max(0, distance - 1) / Math.sqrt(variance);
  return {
    u,
    pValue: Math.min(1, 2 * (1 - normalCdf(z))),
    method: 'normal',
  };
}

function lowerCriticalU(baselineCount, candidateCount, tailProbability) {
  const pooledCount = baselineCount + candidateCount;
  if (pooledCount > EXACT_TEST_MAX_SAMPLES) {
    const pairs = baselineCount * candidateCount;
    const deviation = Math.sqrt((pairs * (pooledCount + 1)) / 12);
    return Math.floor(pairs / 2 + normalQuantile(tailProbability) * deviation);
  }
  const counts = subsetSumCounts(
    Array.from({ length: pooledCount }, (_, index) => 2 * (index + 1)),
    candidateCount,
  );
  const total = sum(counts);
  const offset = candidateCount * (candidateCount + 1);
  let cumulative = 0;
  let critical = -1;
  for (let u = 0; u <= baselineCount * candidateCount; u += 1) {
    cumulative += counts[offset + 2 * u];
    if (cumulative / total > tailProbability) break;
    critical = u;
  }
  return critical;
}

export function hodgesLehmannShift(baseline, candidate, level) {
  const differences = [];
  for (const candidateValue of candidate)
    for (const baselineValue of baseline)
      differences.push(candidateValue - baselineValue);
  differences.sort((left, right) => left - right);
  if (differences.length === 0)
    return { estimate: null, lower: null, upper: null, level };
  const critical = lowerCriticalU(
    baseline.length,
    candidate.length,
    (1 - level) / 2,
  );
  return {
    estimate: percentile(differences, 0.5),
    lower: critical < 0 ? null : differences[critical],
    upper: critical < 0 ? null : differences[differences.length - 1 - critical],
    level,
  };
}

export function holmAdjust(pValues) {
  const ranked = pValues
    .map((pValue, index) => ({ pValue, index }))
    .filter((entry) => Number.isFinite(entry.pValue))
    .sort((left, right) => left.pValue - right.pValue);
  const adjusted = pValues.map(() => null);
  let running = 0;
  for (const [rank, entry] of ranked.entries()) {
    running = Math.max(
      running,
      Math.min(1, (ranked.length - rank) * entry.pValue),
    );
    adjusted[entry.index] = running;
  }
  return adjusted;
}

export function sampleQuantiles(values) {
  if (values.length === 0)
    return { count: 0, p50: null, p75: null, p95: null, max: null };
  return {
    count: values.length,
    p50: percentile(values, 0.5),
    p75: percentile(values, 0.75),
    p95: percentile(values, 0.95),
    max: Math.max(...values),
  };
}

export function effectFloor(metric, reference, options = VERDICT_DEFAULTS) {
  const absolute = Number.isFinite(metric.minRegressionAbsolute)
    ? metric.minRegressionAbsolute
    : metric.unit === 'ms'
      ? options.minEffectMs
      : 0;
  return Math.max(
    absolute,
    (options.minEffectPercent / 100) * Math.abs(reference ?? 0),
  );
}

function percentChange(delta, reference) {
  return reference === 0 || !Number.isFinite(reference)
    ? null
    : (delta / Math.abs(reference)) * 100;
}

function measureMetric(input, options) {
  const baseline = input.baseline?.filter(Number.isFinite) ?? null;
  const candidate = input.candidate?.filter(Number.isFinite) ?? null;
  const record = {
    key: input.key,
    unit: input.unit,
    direction: input.direction ?? 'lower',
    baseline: sampleQuantiles(baseline ?? []),
    candidate: sampleQuantiles(candidate ?? []),
    delta: null,
    floors: null,
    shift: null,
    test: null,
    verdict: 'inconclusive',
    reason: null,
  };
  if (!baseline || !candidate) {
    record.reason = !baseline ? 'missing-baseline' : 'missing-candidate';
    return record;
  }
  if (baseline.length === 0 || candidate.length === 0) {
    record.reason = 'no-comparable-samples';
    return record;
  }
  const p50 = record.candidate.p50 - record.baseline.p50;
  const p75 = record.candidate.p75 - record.baseline.p75;
  record.delta = {
    p50,
    p75,
    p50Percent: percentChange(p50, record.baseline.p50),
    p75Percent: percentChange(p75, record.baseline.p75),
  };
  record.floors = {
    p50: effectFloor(input, record.baseline.p50, options),
    p75: effectFloor(input, record.baseline.p75, options),
  };
  record.shift = hodgesLehmannShift(baseline, candidate, options.intervalLevel);
  const pooled = [...baseline, ...candidate];
  if (pooled.every((value) => value === pooled[0])) {
    record.reason = 'identical';
    return record;
  }
  record.test = {
    ...rankSumTest(baseline, candidate),
    minimumPValue: minimumTwoSidedPValue(baseline.length, candidate.length),
    adjustedPValue: null,
  };
  return record;
}

function flooredDirection(record) {
  const worse = record.direction === 'higher' ? -1 : 1;
  const p50 = worse * record.delta.p50;
  const p75 = worse * record.delta.p75;
  if (p50 > record.floors.p50 && p75 > record.floors.p75) return 1;
  if (p50 < -record.floors.p50 && p75 < -record.floors.p75) return -1;
  return 0;
}

function assignVerdict(record, tests, options) {
  const direction = flooredDirection(record);
  if (record.test.adjustedPValue <= options.alpha) {
    record.verdict =
      direction === 0
        ? 'inconclusive'
        : direction > 0
          ? 'regressed'
          : 'improved';
    record.reason = direction === 0 ? 'below-effect-floor' : 'significant';
  } else {
    record.reason =
      record.test.minimumPValue * tests > options.alpha
        ? 'underpowered'
        : 'not-significant';
  }
  record.suggestive = record.verdict === 'inconclusive' && direction !== 0;
}

export function judgeScenarioMetrics(inputs, overrides = {}) {
  const options = { ...VERDICT_DEFAULTS, ...overrides };
  const metrics = inputs.map((input) => measureMetric(input, options));
  const tested = metrics.filter((record) => record.test);
  const adjusted = holmAdjust(tested.map((record) => record.test.pValue));
  for (const [index, record] of tested.entries())
    record.test.adjustedPValue = adjusted[index];
  const tests = tested.length;
  for (const record of tested) assignVerdict(record, tests, options);
  const count = (verdict) =>
    metrics.filter((record) => record.verdict === verdict).length;
  const counts = {
    improved: count('improved'),
    regressed: count('regressed'),
    inconclusive: count('inconclusive'),
  };
  const sampleCounts = tested.map((record) =>
    Math.min(record.baseline.count, record.candidate.count),
  );
  return {
    verdict:
      counts.regressed > 0
        ? 'regressed'
        : counts.improved > 0
          ? 'improved'
          : 'inconclusive',
    tests,
    counts,
    underpowered:
      tests > 0 && tested.every((record) => record.reason === 'underpowered'),
    samplesPerSide: sampleCounts.length > 0 ? Math.min(...sampleCounts) : 0,
    requiredSamplesPerSide:
      tests > 0 ? requiredSamplesPerSide(options.alpha, tests) : null,
    metrics,
  };
}

export function scenarioRerunGuidance(scenario, overrides = {}) {
  const options = { ...VERDICT_DEFAULTS, ...overrides };
  if (scenario.verdict !== 'inconclusive') return [];
  const lines = [];
  const excluded = scenario.excludedSamples ?? { baseline: 0, candidate: 0 };
  if (excluded.baseline > 0 || excluded.candidate > 0) {
    lines.push(
      `${excluded.baseline} baseline and ${excluded.candidate} candidate sample(s) failed and were left out; fix the failure and rerun.`,
    );
  }
  const missing = scenario.metrics.filter((record) =>
    ['missing-baseline', 'missing-candidate'].includes(record.reason),
  );
  if (missing.length > 0) {
    lines.push(
      `${missing.length} timing metric(s) were reported by one side only (${missing
        .slice(0, 3)
        .map((record) => record.key)
        .join(
          ', ',
        )}${missing.length > 3 ? ', …' : ''}); check both builds ran the same scenario.`,
    );
  }
  if (scenario.tests === 0) {
    lines.push('No timing metric could be tested; rerun with more samples.');
    return lines;
  }
  if (scenario.underpowered) {
    lines.push(
      `Underpowered: with ${scenario.samplesPerSide} sample(s) per side the test cannot reach α=${options.alpha} across ${scenario.tests} timing metrics. Rerun with --repeat ${scenario.requiredSamplesPerSide} or more.`,
    );
    return lines;
  }
  const suggestive = scenario.metrics
    .filter((record) => record.suggestive)
    .sort(
      (left, right) =>
        Math.abs(right.delta.p50Percent ?? 0) -
        Math.abs(left.delta.p50Percent ?? 0),
    );
  if (suggestive.length > 0) {
    lines.push(
      `${suggestive.length} metric(s) moved past the effect floor without reaching significance (largest: ${suggestive[0].key}, p50 ${formatSigned(suggestive[0].delta.p50Percent, '%')}). Rerun with --repeat ${Math.max(2 * scenario.samplesPerSide, scenario.requiredSamplesPerSide ?? 0)} on a quieter host to decide it.`,
    );
  } else {
    lines.push(
      `No timing moved past its effect floor (${options.minEffectPercent}% or ${options.minEffectMs} ms). Rerun only to resolve a smaller effect: raise --repeat or lower --min-effect-percent.`,
    );
  }
  return lines;
}

function formatSigned(value, suffix = '') {
  if (!Number.isFinite(value)) return 'n/a';
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}${suffix}`;
}

export function isJourneyMetric(key, unit) {
  if (unit !== 'ms') return false;
  const rest = key.slice(key.indexOf('.') + 1);
  return (
    rest === 'wall_ms' ||
    rest.startsWith('launch.') ||
    rest.startsWith('timing.') ||
    /^task\.[^.]+\.p50_ms$/.test(rest) ||
    /^typing\.[^.]+\.p50_ms$/.test(rest)
  );
}

export function geometricMean(values) {
  const positive = values.filter(
    (value) => Number.isFinite(value) && value > 0,
  );
  if (positive.length === 0) return null;
  return Math.exp(
    sum(positive.map((value) => Math.log(value))) / positive.length,
  );
}

export function geometricMeanHeadline(scenarios) {
  const perScenario = [];
  for (const scenario of scenarios) {
    const ratios = scenario.metrics
      .filter(
        (record) =>
          isJourneyMetric(record.key, record.unit) &&
          record.baseline.p50 > 0 &&
          record.candidate.p50 > 0,
      )
      .map((record) => record.candidate.p50 / record.baseline.p50);
    const ratio = geometricMean(ratios);
    if (ratio !== null)
      perScenario.push({ name: scenario.name, ratio, metrics: ratios.length });
  }
  const ratio = geometricMean(perScenario.map((entry) => entry.ratio));
  return {
    ratio,
    percent: ratio === null ? null : (ratio - 1) * 100,
    scenarios: perScenario,
  };
}
