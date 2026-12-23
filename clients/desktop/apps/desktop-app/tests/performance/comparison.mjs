import {
  assessSmokeComparison,
  usesLocalSmokePolicy,
} from './smoke-acceptance.mjs';
import {
  assertHeadlessStudyMetadata,
  assertHeadlessWindowEvidence,
} from './browser-profiles-evidence.mjs';
import {
  COMPARABLE_SAMPLE_STATUSES,
  collectedWorkScopes,
  delegationSampleSucceeded,
  isRepeatedResult,
  sampleIsComparable,
  scenarioWorkloadVersion,
  workMetricScope,
} from './results.mjs';
import { refreshRateMismatch } from './monitor.mjs';
import { percentile } from './statistics.mjs';
import {
  VERDICT_DEFAULTS,
  hodgesLehmannShift,
  rankSumTest,
  geometricMeanHeadline,
  judgeScenarioMetrics,
  scenarioRerunGuidance,
} from './verdicts.mjs';

// Artifacts written before metric kinds existed contain only timings.
const metricKind = (entry) => entry?.kind ?? 'time';

function metricsOfKind(metrics, kind) {
  return Object.fromEntries(
    Object.entries(metrics).filter(([, entry]) => metricKind(entry) === kind),
  );
}

/** Every work scope a run collected in full, across its scenarios. */
function runWorkScopes(result) {
  return new Set(
    (result.scenarios ?? []).flatMap((scenario) => [
      ...collectedWorkScopes(scenario),
    ]),
  );
}

/** A scenario-wide counter, as opposed to one summed over a task kind. */
function isWindowWorkCounter(key) {
  const [scenario] = key.split('.');
  return (
    key.startsWith(`${scenario}.work.`) &&
    !key.startsWith(`${scenario}.work.task.`)
  );
}

/** Both runs' wall time for a counter's scenario, which carries its routes. */
function scenarioWallTimes(baseline, current, key) {
  const wallKey = `${key.split('.')[0]}.wall_ms`;
  return [baseline.metrics?.[wallKey], current.metrics?.[wallKey]];
}

/**
 * A scenario that changed what it measures records a `workloadVersion`: in
 * its counters when it completes, and on the record itself when it stops at
 * a paint timeout. A comparable sample without one comes from before
 * versions existed and measured version 1, even one that timed out before
 * recording any task or counter. Runs of the same scenario at different
 * versions measured different work under the same keys: not comparable.
 * Returns the scenarios whose versions differ.
 */
function workloadVersionMismatches(baseline, current) {
  const versions = (result) => {
    const byScenario = new Map();
    for (const scenario of result.scenarios ?? []) {
      if (!COMPARABLE_SAMPLE_STATUSES.includes(scenario.status)) continue;
      const version = scenarioWorkloadVersion(scenario);
      const seen = byScenario.get(scenario.name) ?? new Set();
      seen.add(version);
      byScenario.set(scenario.name, seen);
    }
    return byScenario;
  };
  const baselineVersions = versions(baseline);
  const currentVersions = versions(current);
  const mismatched = new Set();
  for (const [name, baselineSeen] of baselineVersions) {
    const currentSeen = currentVersions.get(name);
    if (currentSeen === undefined) continue;
    if (new Set([...baselineSeen, ...currentSeen]).size > 1)
      mismatched.add(name);
  }
  return mismatched;
}

/**
 * Work counters are compared exactly and reported, never judged by the
 * timing thresholds: until a counter is admitted, its verdict belongs to the
 * work-counter ratchet (`work-ratchet.mjs`). An absent counter is zero only
 * where both runs collected its scope in full: its source's window, or every
 * task of its kind. Other scopes are unavailable.
 */
function compareWorkCounters(
  baseline,
  current,
  baselineCounts,
  currentCounts,
  workloadMismatches = new Set(),
) {
  const baselineScopes = runWorkScopes(baseline);
  const currentScopes = runWorkScopes(current);
  const comparisons = [];
  const unavailable = new Set();
  let mismatch = false;
  const keys = new Set([
    ...Object.keys(baselineCounts),
    ...Object.keys(currentCounts),
  ]);
  for (const key of [...keys].sort()) {
    const baselineMetric = baselineCounts[key];
    const currentMetric = currentCounts[key];
    const scope = workMetricScope(key);
    // A scenario recorded at another workload version did different work:
    // its counters, like its timings, are not compared.
    if (workloadMismatches.has(key.split('.')[0])) {
      unavailable.add(`${key.split('.')[0]}.work (different workload)`);
      continue;
    }
    // A whole-window counter spans the route-specific probes too, like the
    // scenario's wall time: across runs that took different routes it
    // compares different work, so it is unavailable.
    if (
      isWindowWorkCounter(key) &&
      !sameRoutes(...scenarioWallTimes(baseline, current, key))
    ) {
      unavailable.add(`${key.split('.')[0]}.work (different routes)`);
      continue;
    }
    if (!scope) {
      if (!baselineMetric || !currentMetric) {
        mismatch = true;
        continue;
      }
    } else if (!baselineScopes.has(scope) || !currentScopes.has(scope)) {
      unavailable.add(scope);
      continue;
    }
    if (
      baselineMetric &&
      currentMetric &&
      baselineMetric.unit !== currentMetric.unit
    ) {
      mismatch = true;
      continue;
    }
    // An absent counter is zero; a present one without a value (a repeated
    // artifact with no comparable sample) is unmeasured and is skipped.
    const baselineValue = baselineMetric ? baselineMetric.value : 0;
    const currentValue = currentMetric ? currentMetric.value : 0;
    if (!Number.isFinite(baselineValue) || !Number.isFinite(currentValue)) {
      continue;
    }
    const delta = currentValue - baselineValue;
    comparisons.push({
      key,
      unit: (baselineMetric ?? currentMetric).unit,
      baseline: baselineValue,
      current: currentValue,
      delta,
      percent:
        baselineValue === 0 ? null : (delta / Math.abs(baselineValue)) * 100,
    });
  }
  return { comparisons, unavailable: [...unavailable].sort(), mismatch };
}

// Treatment arms (CAN-4607, `daemon-treatment-admission.mjs`). Arms of one
// artifact may differ only by the treatment itself; one arm across builds
// only by the artifact (and historical Labs context, whose hash includes the
// app version). Build-default metadata never claims a Labs choice. Kept here so the comparator's study closure gains no file.
const TREATMENT_ARMS = ['off', 'on'];
const ARM_DIFFERENCES = ['arm', 'enabled', 'choice'];
const BUILD_DIFFERENCES = ['artifactSha256', 'contextIdentity'];
const SHA256 = /^[a-f0-9]{64}$/;

/** Treatment metadata never lives in workload `config`. */
function treatmentMismatches(baseline, current) {
  const mismatches = [];
  if (
    baseline.config?.treatment !== undefined ||
    current.config?.treatment !== undefined
  )
    mismatches.push('treatmentInConfig');
  const left = baseline.treatment;
  const right = current.treatment;
  if (left === undefined && right === undefined) return mismatches;
  if (!left || !right) return [...mismatches, 'treatment'];
  for (const side of [left, right]) {
    const buildDefault = side.routeSelection === 'build-default';
    if (
      (side.routeSelection !== undefined && !buildDefault) ||
      (buildDefault &&
        [
          'enabled',
          'choice',
          'experimentId',
          'source',
          'contextIdentity',
          'availability',
        ].some((key) => side[key] !== undefined))
    )
      return [...mismatches, 'treatment.selection'];
    if (
      !TREATMENT_ARMS.includes(side.arm) ||
      (!buildDefault &&
        (side.enabled !== (side.arm === 'on') || side.choice !== side.enabled))
    )
      return [...mismatches, 'treatment.arm'];
    if (
      !SHA256.test(side.artifactSha256 ?? '') ||
      typeof side.brand !== 'string' ||
      !side.brand
    )
      return [...mismatches, 'treatment.artifact'];
  }
  if (left.routeSelection !== right.routeSelection)
    return [...mismatches, 'treatment.selection'];
  // One build compares one Labs context: a context change needs a new artifact.
  const allowed =
    left.arm !== right.arm
      ? ARM_DIFFERENCES
      : left.artifactSha256 !== right.artifactSha256
        ? BUILD_DIFFERENCES
        : [];
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
    if (
      !allowed.includes(key) &&
      JSON.stringify(left[key]) !== JSON.stringify(right[key])
    )
      mismatches.push(`treatment.${key}`);
  return mismatches;
}

function requiresStudyValidation(result) {
  const environment = result.environment;
  return (
    environment?.studyWindowMode !== undefined ||
    (environment?.studyViewportPreset !== undefined &&
      environment.studyViewportPreset !== 'headed-native-1000x640') ||
    result.scenarios?.some((scenario) => scenario.windowEvidence)
  );
}

/**
 * Why two runs cannot be compared. A repeated comparison compares the set of
 * scenario names rather than the records (one per sample) and judges failed
 * samples itself instead of refusing the pair.
 */
function compatibleBaseline(baseline, current, { repeated = false } = {}) {
  const mismatches = [];
  if (baseline.schemaVersion !== current.schemaVersion) {
    mismatches.push('schemaVersion');
  }
  if (baseline.suite !== current.suite) mismatches.push('suite');
  if (baseline.benchmarkKind !== current.benchmarkKind) {
    mismatches.push('benchmarkKind');
  }
  if (baseline.profile !== current.profile) mismatches.push('profile');
  if (baseline.acceptancePolicy !== current.acceptancePolicy)
    mismatches.push('acceptancePolicy');
  const scenarioNames = (result) => {
    const names = (result.scenarios ?? []).map(({ name }) => name);
    return (repeated ? [...new Set(names)] : names).sort();
  };
  const baselineScenarios = scenarioNames(baseline);
  const currentScenarios = scenarioNames(current);
  if (JSON.stringify(baselineScenarios) !== JSON.stringify(currentScenarios)) {
    mismatches.push('scenarios');
  }
  if (JSON.stringify(baseline.config) !== JSON.stringify(current.config)) {
    mismatches.push('config');
  }
  mismatches.push(...treatmentMismatches(baseline, current));
  const environmentKeys = [
    'electronVersion',
    'playwrightVersion',
    'nodeVersion',
    'platform',
    'osRelease',
    'architecture',
    'cpuModel',
    'logicalCpuCount',
    'totalMemoryMb',
    'viewport',
    'windowVisible',
    'studyWindowMode',
    'studyViewportPreset',
  ];
  const environmentSnapshot = (result) =>
    Object.fromEntries(
      environmentKeys.map((key) => [key, result.environment?.[key]]),
    );
  if (
    JSON.stringify(environmentSnapshot(baseline)) !==
    JSON.stringify(environmentSnapshot(current))
  ) {
    mismatches.push('environment');
  }
  if (refreshRateMismatches(baseline, current).length > 0)
    mismatches.push('refreshRate');
  if (
    !repeated &&
    [...(baseline.scenarios ?? []), ...(current.scenarios ?? [])].some(
      (scenario) => scenario.status !== 'ok',
    )
  ) {
    mismatches.push('scenarioStatus');
  }
  for (const result of repeated ? [] : [baseline, current]) {
    if (requiresStudyValidation(result)) {
      try {
        assertHeadlessStudyMetadata(result.environment);
        if (
          result.scenarios?.length !== 1 ||
          result.scenarios[0].name !== 'browser-panels'
        )
          throw new Error('Hidden study requires one browser-panels scenario');
        for (const scenario of result.scenarios ?? []) {
          assertHeadlessWindowEvidence(scenario.windowEvidence);
          if (scenario.diagnostics?.replay)
            assertHeadlessWindowEvidence(
              scenario.diagnostics.replay.windowEvidence,
            );
        }
      } catch {
        if (!mismatches.includes('studyWindowEvidence'))
          mismatches.push('studyWindowEvidence');
      }
    }
  }
  return mismatches;
}

/**
 * Scenarios whose runs rendered at different refresh rates. Input-to-frame
 * and frame-interval timings follow the refresh rate (a 60 Hz run waits up to
 * twice as long for its next frame), so a pair at different rates measures
 * the environment, not the change. Every sample of a scenario, on both sides,
 * must match that scenario's first baseline sample.
 */
export function refreshRateMismatches(baseline, current) {
  const reference = new Map();
  for (const scenario of baseline.scenarios ?? []) {
    if (!reference.has(scenario.name))
      reference.set(scenario.name, scenario.frameBudgets?.refresh ?? null);
  }
  const mismatches = [];
  for (const scenario of [
    ...(baseline.scenarios ?? []),
    ...(current.scenarios ?? []),
  ]) {
    if (!reference.has(scenario.name)) continue;
    const reason = refreshRateMismatch(
      reference.get(scenario.name),
      scenario.frameBudgets?.refresh ?? null,
    );
    if (reason) mismatches.push({ scenario: scenario.name, reason });
  }
  return mismatches;
}

function normalizeLegacyLongTaskMetrics(metrics) {
  const normalized = { ...metrics };
  const countSuffix = '.renderer.long_tasks.count';
  for (const [key, entry] of Object.entries(metrics)) {
    if (!key.endsWith(countSuffix) || entry?.value !== 0) continue;
    const prefix = key.slice(0, -countSuffix.length);
    const maxKey = `${prefix}.renderer.long_tasks.max_ms`;
    if (normalized[maxKey]) continue;
    normalized[maxKey] = {
      value: 0,
      unit: 'ms',
      direction: 'lower',
      description: 'Renderer longest long task',
    };
  }
  return normalized;
}

/**
 * A timing that spans route-specific probes, such as a scenario's wall time
 * (see results.mjs), is judged only between runs that took the same routes.
 */
function sameRoutes(baselineEntry, candidateEntry) {
  // Repeats that took different routes leave the aggregate mixed (see
  // aggregateSampleMetrics), which matches nothing.
  if (
    baselineEntry?.routesMixed === true ||
    candidateEntry?.routesMixed === true
  )
    return false;
  return (baselineEntry?.routes ?? '') === (candidateEntry?.routes ?? '');
}

export function comparePerformanceResults(
  baseline,
  current,
  { maxRegressionPercent = 15, minRegressionMs = 20 } = {},
) {
  const incompatibilities = compatibleBaseline(baseline, current);
  const study = [baseline, current].some((result) =>
    requiresStudyValidation(result),
  );
  const studyMetadata = study
    ? {
        studyWindowMode: current.environment?.studyWindowMode ?? null,
        studyViewportPreset: current.environment?.studyViewportPreset ?? null,
        viewport: current.environment?.viewport ?? null,
        windowVisible: current.environment?.windowVisible ?? null,
      }
    : {};
  if (study && incompatibilities.length)
    return {
      ...studyMetadata,
      compatible: false,
      incompatibilities,
      thresholds: { maxRegressionPercent, minRegressionMs },
      comparisons: [],
      regressions: [],
      workComparisons: [],
      workUnavailable: [],
      regressedScenarios: [],
      passed: false,
    };
  const comparisons = [];
  // A scenario recorded at another workload version measured different work
  // under the same keys: its timings are not scored, only the incompatibility
  // is reported.
  const workloadMismatches = workloadVersionMismatches(baseline, current);
  const scoredScenario = (key) => !workloadMismatches.has(key.split('.')[0]);
  const regressions = [];
  const baselineMetrics = normalizeLegacyLongTaskMetrics(
    baseline.metrics ?? {},
  );
  const currentMetrics = normalizeLegacyLongTaskMetrics(current.metrics ?? {});
  // A metric that changes kind, or has a kind this comparator does not know,
  // cannot be compared.
  let metricMismatch = [baselineMetrics, currentMetrics].some((metrics) =>
    Object.entries(metrics).some(
      ([key, entry]) =>
        !['time', 'count'].includes(metricKind(entry)) ||
        (baselineMetrics[key] &&
          currentMetrics[key] &&
          metricKind(baselineMetrics[key]) !== metricKind(currentMetrics[key])),
    ),
  );
  // Timings keep the strict key-set rule; work counters may appear or vanish
  // with the work itself and are compared separately below. A diagnostic
  // timing (a path only some builds take, see results.mjs) is compared when
  // both runs have it and is otherwise left out of the key set.
  const baselineTimings = metricsOfKind(baselineMetrics, 'time');
  const currentTimings = metricsOfKind(currentMetrics, 'time');
  // A timing one run lacks is allowed only when the run that has it marks it
  // diagnostic; a timing both runs have is compared whatever its flag, since
  // runs from different harness revisions may flag it differently.
  for (const [key, currentMetric] of Object.entries(currentTimings)) {
    if (!scoredScenario(key)) continue;
    if (!baselineTimings[key] && currentMetric.diagnostic !== true)
      metricMismatch = true;
  }

  for (const [key, baselineMetric] of Object.entries(baselineTimings)) {
    if (!scoredScenario(key)) continue;
    const currentMetric = currentTimings[key];
    if (!currentMetric && baselineMetric.diagnostic === true) continue;
    if (currentMetric && !sameRoutes(baselineMetric, currentMetric)) continue;
    if (!currentMetric || baselineMetric.unit !== currentMetric.unit) {
      metricMismatch = true;
      continue;
    }
    const baselineValue = baselineMetric.value;
    const currentValue = currentMetric.value;
    if (!Number.isFinite(baselineValue) || !Number.isFinite(currentValue))
      continue;
    const delta = currentValue - baselineValue;
    const percent =
      baselineValue === 0 ? null : (delta / Math.abs(baselineValue)) * 100;
    const absoluteFloor = Number.isFinite(baselineMetric.minRegressionAbsolute)
      ? baselineMetric.minRegressionAbsolute
      : baselineMetric.unit === 'ms'
        ? minRegressionMs
        : 0;
    const regression =
      delta > absoluteFloor &&
      (percent === null
        ? currentValue > absoluteFloor
        : percent > maxRegressionPercent);
    const entry = {
      key,
      unit: baselineMetric.unit,
      baseline: baselineValue,
      current: currentValue,
      delta,
      percent,
      regression,
    };
    comparisons.push(entry);
    if (regression) regressions.push(entry);
  }
  const work = compareWorkCounters(
    baseline,
    current,
    metricsOfKind(baselineMetrics, 'count'),
    metricsOfKind(currentMetrics, 'count'),
    workloadMismatches,
  );
  if (work.mismatch) metricMismatch = true;
  if (metricMismatch) incompatibilities.push('metrics');
  if (workloadMismatches.size > 0) incompatibilities.push('workload');

  return {
    ...studyMetadata,
    compatible: incompatibilities.length === 0,
    incompatibilities,
    thresholds: { maxRegressionPercent, minRegressionMs },
    comparisons,
    regressions,
    workComparisons: work.comparisons,
    workUnavailable: work.unavailable,
    regressedScenarios: [
      ...new Set(regressions.map((entry) => entry.key.split('.')[0])),
    ],
    passed: incompatibilities.length === 0 && regressions.length === 0,
  };
}

/**
 * One side's comparable samples of a metric in sample order: an entry's
 * `samples` for a repeated artifact, its `value` for a single-sample one.
 * Samples whose scenario launch failed are left out.
 */
function comparableSamples(result, key, entry) {
  const scenarioName = key.split('.')[0];
  const values =
    isRepeatedResult(result) && Array.isArray(entry.samples)
      ? entry.samples
      : [entry.value];
  return values.filter(
    (value, index) =>
      Number.isFinite(value) && sampleIsComparable(result, scenarioName, index),
  );
}

function scenarioSampleStatuses(result, scenarioName) {
  const statuses = {};
  for (const scenario of result.scenarios ?? []) {
    if (scenario.name !== scenarioName) continue;
    statuses[scenario.status] = (statuses[scenario.status] ?? 0) + 1;
  }
  return statuses;
}

function excludedSampleCount(statuses) {
  return Object.entries(statuses)
    .filter(([status]) => status !== 'ok' && status !== 'unresponsive')
    .reduce((total, [, count]) => total + count, 0);
}

/**
 * The samples of one side whose scenario launch was not `ok`, in artifact
 * order: each one's scenario, sample index and status.
 */
function nonOkSamples(result) {
  return (result.scenarios ?? [])
    .filter((scenario) => scenario.status !== 'ok')
    .map((scenario) => ({
      scenario: scenario.name,
      sample: scenario.sample ?? 0,
      status: scenario.status,
      ...(result.benchmarkKind === 'release-like' &&
      result.repeat?.interleaved &&
      scenario.name === 'delegation-heavy-history' &&
      delegationSampleSucceeded(scenario)
        ? { advisory: true }
        : {}),
    }));
}

function sampleLoadRange(result) {
  const loads = (result.repeat?.samples ?? [])
    .map((sample) => sample.loadAverage?.[0])
    .filter(Number.isFinite);
  return loads.length === 0
    ? null
    : { min: Math.min(...loads), max: Math.max(...loads) };
}

function scenarioOrder(baseline, candidate) {
  return [
    ...new Set(
      [...(baseline.scenarios ?? []), ...(candidate.scenarios ?? [])].map(
        ({ name }) => name,
      ),
    ),
  ];
}

/**
 * The noise-aware three-way comparison of repeated timing samples (R4); see
 * `verdicts.mjs` for the method. Each scenario is `improved`, `regressed` or
 * `inconclusive`, and so is the comparison: `regressed` if any scenario
 * regressed, `improved` if any improved and none regressed. Work counters keep
 * the exact-count report of the single-sample comparison, over each side's
 * median, and never decide a verdict. The p95 and max of the samples are
 * reported for diagnosis only. The comparison fails, whatever its verdict, when
 * either side has a sample whose launch failed or was unresponsive; the verdict
 * itself leaves failed samples out and counts unresponsive ones, and
 * `nonOkSamples` names them. Marked local smoke pairs instead apply the
 * workload, host-evidence, and relative-regression gates after retaining these
 * raw observations. Clean unresponsive delegation pairs also keep observations.
 */
export function compareRepeatedPerformanceResults(
  baseline,
  candidate,
  overrides = {},
) {
  const options = { ...VERDICT_DEFAULTS, ...overrides };
  const incompatibilities = compatibleBaseline(baseline, candidate, {
    repeated: true,
  });
  // The hidden browser-profile study has its own single-run protocol.
  if ([baseline, candidate].some((result) => requiresStudyValidation(result)))
    incompatibilities.push('study');
  const baselineMetrics = normalizeLegacyLongTaskMetrics(
    baseline.metrics ?? {},
  );
  const candidateMetrics = normalizeLegacyLongTaskMetrics(
    candidate.metrics ?? {},
  );
  // A metric that changes kind or unit, or has an unknown kind, cannot be
  // compared. A shared timing one side lacks is missing evidence for its own
  // scenario, judged below, so the other scenarios are still reported.
  const metricMismatch = [baselineMetrics, candidateMetrics].some((metrics) =>
    Object.entries(metrics).some(([key, entry]) => {
      const other =
        metrics === baselineMetrics
          ? candidateMetrics[key]
          : baselineMetrics[key];
      return (
        !['time', 'count'].includes(metricKind(entry)) ||
        (other !== undefined &&
          (metricKind(other) !== metricKind(entry) ||
            (metricKind(entry) === 'time' && other.unit !== entry.unit)))
      );
    }),
  );
  const baselineTimings = metricsOfKind(baselineMetrics, 'time');
  const candidateTimings = metricsOfKind(candidateMetrics, 'time');
  const workloadMismatches = workloadVersionMismatches(baseline, candidate);
  const work = compareWorkCounters(
    baseline,
    candidate,
    metricsOfKind(baselineMetrics, 'count'),
    metricsOfKind(candidateMetrics, 'count'),
    workloadMismatches,
  );
  if (metricMismatch || work.mismatch) incompatibilities.push('metrics');
  if (workloadMismatches.size > 0) incompatibilities.push('workload');
  const compatible = incompatibilities.length === 0;

  const scenarios = [];
  for (const name of compatible ? scenarioOrder(baseline, candidate) : []) {
    const keys = [
      ...new Set([
        ...Object.keys(baselineTimings),
        ...Object.keys(candidateTimings),
      ]),
    ].filter(
      (key) =>
        key.split('.')[0] === name &&
        // A diagnostic timing (a path only some builds take, see
        // results.mjs) is judged when both runs have it. One run alone is no
        // missing evidence: it stays in the artifacts and the report.
        !(
          (baselineTimings[key] === undefined ||
            candidateTimings[key] === undefined) &&
          (baselineTimings[key] ?? candidateTimings[key])?.diagnostic === true
        ) &&
        // Routes are compared only when both runs have the timing: a shared
        // timing one run lacks stays in so it counts as missing evidence.
        (baselineTimings[key] === undefined ||
          candidateTimings[key] === undefined ||
          sameRoutes(baselineTimings[key], candidateTimings[key])),
    );
    const inputs = keys.map((key) => {
      const baselineEntry = baselineTimings[key];
      const candidateEntry = candidateTimings[key];
      const template = baselineEntry ?? candidateEntry;
      return {
        key,
        unit: template.unit,
        direction: template.direction,
        minRegressionAbsolute: template.minRegressionAbsolute,
        baseline: baselineEntry
          ? comparableSamples(baseline, key, baselineEntry)
          : null,
        candidate: candidateEntry
          ? comparableSamples(candidate, key, candidateEntry)
          : null,
      };
    });
    const sampleStatuses = {
      baseline: scenarioSampleStatuses(baseline, name),
      candidate: scenarioSampleStatuses(candidate, name),
    };
    const scenario = {
      name,
      ...judgeScenarioMetrics(inputs, options),
      sampleStatuses,
      excludedSamples: {
        baseline: excludedSampleCount(sampleStatuses.baseline),
        candidate: excludedSampleCount(sampleStatuses.candidate),
      },
    };
    // A shared timing one build lacks (a diagnostic one is filtered out
    // above) leaves this scenario without evidence: it fails the comparison
    // and its guidance names the missing timings. A regression another
    // timing confirmed still stands; any other verdict reads inconclusive.
    scenario.missingEvidence = scenario.metrics.some((record) =>
      ['missing-baseline', 'missing-candidate'].includes(record.reason),
    );
    if (scenario.missingEvidence && scenario.verdict !== 'regressed')
      scenario.verdict = 'inconclusive';
    scenario.guidance = scenarioRerunGuidance(scenario, options);
    scenarios.push(scenario);
  }
  const withVerdict = (verdict) =>
    scenarios
      .filter((scenario) => scenario.verdict === verdict)
      .map((scenario) => scenario.name);
  const regressedScenarios = withVerdict('regressed');
  const improvedScenarios = withVerdict('improved');
  const result = {
    mode: 'repeated',
    compatible,
    incompatibilities,
    method: {
      test: 'mann-whitney-u',
      correction: 'holm-per-scenario',
      gate: ['p50', 'p75'],
      diagnostic: ['p95', 'max'],
      ...options,
    },
    samples: {
      baseline: baseline.repeat?.count ?? 1,
      candidate: candidate.repeat?.count ?? 1,
    },
    hostLoad: {
      baseline: sampleLoadRange(baseline),
      candidate: sampleLoadRange(candidate),
    },
    headline: geometricMeanHeadline(scenarios),
    scenarios,
    workComparisons: work.comparisons,
    workUnavailable: work.unavailable,
    nonOkSamples: {
      baseline: nonOkSamples(baseline),
      candidate: nonOkSamples(candidate),
    },
    regressedScenarios,
    improvedScenarios,
    inconclusiveScenarios: withVerdict('inconclusive'),
    verdict:
      regressedScenarios.length > 0
        ? 'regressed'
        : improvedScenarios.length > 0
          ? 'improved'
          : 'inconclusive',
    passed:
      compatible &&
      regressedScenarios.length === 0 &&
      nonOkSamples(baseline).every((row) => row.advisory) &&
      nonOkSamples(candidate).every((row) => row.advisory),
  };
  if (usesLocalSmokePolicy(baseline) && usesLocalSmokePolicy(candidate)) {
    result.acceptance = assessSmokeComparison(baseline, candidate, result);
    result.passed = result.acceptance.verdict === 'pass';
    if (result.acceptance.measurement !== 'valid') {
      result.statisticalVerdict = result.verdict;
      result.verdict = 'inconclusive';
    }
  }
  result.missingEvidenceScenarios = scenarios
    .filter((scenario) => scenario.missingEvidence)
    .map((scenario) => scenario.name);
  if (result.missingEvidenceScenarios.length > 0) result.passed = false;
  return result;
}

const FRAME_AREA_MEASURES = Object.freeze({
  frameWorkP95Ms: (area) => area.frameWorkMs?.p95,
  frameWorkP99Ms: (area) => area.frameWorkMs?.p99,
  overBudgetPercent: (area) =>
    area.frames > 0 ? (area.framesOverWorkBudget / area.frames) * 100 : null,
  droppedFramePercent: (area) => area.droppedFramePercent,
  longTasks: (area) => area.longTasks,
  inputToNextFrameP95Ms: (area) => area.inputToNextFrameMs?.p95,
});

/**
 * Advisory 120 Hz comparison of two runs' focus areas and frame windows,
 * per scenario: each measure's per-sample values on both sides, their
 * medians, the Hodges-Lehmann shift and a rank-sum p-value. Frame budgets
 * stay out of the flat metrics and the verdicts, so this never gates; it
 * gives a change its matched frame numbers. Refuses runs that rendered at
 * different refresh rates.
 */
export function compareFrameAreas(baseline, candidate) {
  const refreshMismatches = refreshRateMismatches(baseline, candidate);
  if (refreshMismatches.length > 0)
    return { compatible: false, refreshMismatches, scenarios: {} };
  const collect = (result) => {
    const byScenario = new Map();
    for (const scenario of result.scenarios ?? []) {
      const budgets = scenario.frameBudgets;
      if (!budgets?.areas) continue;
      const entry = byScenario.get(scenario.name) ?? {
        areas: new Map(),
        windows: new Map(),
      };
      for (const [name, area] of Object.entries(budgets.areas)) {
        const list = entry.areas.get(name) ?? [];
        list.push(area);
        entry.areas.set(name, list);
      }
      for (const window of budgets.windows ?? []) {
        const key = `${window.area}/${window.label}`;
        const list = entry.windows.get(key) ?? [];
        list.push(window);
        entry.windows.set(key, list);
      }
      byScenario.set(scenario.name, entry);
    }
    return byScenario;
  };
  const left = collect(baseline);
  const right = collect(candidate);
  const compareValues = (baselineValues, candidateValues) => {
    const finite = (values) => values.filter(Number.isFinite);
    const b = finite(baselineValues);
    const c = finite(candidateValues);
    const median = (values) =>
      values.length > 0 ? percentile(values, 0.5) : null;
    const test = rankSumTest(b, c);
    return {
      baseline: b,
      candidate: c,
      baselineMedian: median(b),
      candidateMedian: median(c),
      shift: hodgesLehmannShift(b, c, 0.9).estimate,
      pValue: test?.pValue ?? null,
    };
  };
  const scenarios = {};
  for (const [name, baselineEntry] of left) {
    const candidateEntry = right.get(name);
    if (!candidateEntry) continue;
    const areas = {};
    for (const [area, baselineAreas] of baselineEntry.areas) {
      const candidateAreas = candidateEntry.areas.get(area) ?? [];
      areas[area] = Object.fromEntries(
        Object.entries(FRAME_AREA_MEASURES).map(([measure, read]) => [
          measure,
          compareValues(baselineAreas.map(read), candidateAreas.map(read)),
        ]),
      );
      areas[area].holds120Hz = {
        baseline: baselineAreas.filter((a) => a.holds120Hz).length,
        candidate: candidateAreas.filter((a) => a.holds120Hz).length,
        samples: [baselineAreas.length, candidateAreas.length],
      };
    }
    const windows = {};
    for (const [key, baselineWindows] of baselineEntry.windows) {
      const candidateWindows = candidateEntry.windows.get(key) ?? [];
      windows[key] = {
        frameWorkP95Ms: compareValues(
          baselineWindows.map((w) => w.frameWorkMs?.p95),
          candidateWindows.map((w) => w.frameWorkMs?.p95),
        ),
        framesOverWorkBudget: compareValues(
          baselineWindows.map((w) => w.framesOverWorkBudget),
          candidateWindows.map((w) => w.framesOverWorkBudget),
        ),
      };
    }
    scenarios[name] = { areas, windows };
  }
  return { compatible: true, refreshMismatches: [], scenarios };
}

/** Console lines for `compareFrameAreas`. */
export function formatFrameAreaComparisonLines(comparison) {
  if (!comparison.compatible)
    return [
      'Frame areas: incompatible refresh rates',
      ...comparison.refreshMismatches.map(
        ({ scenario, reason }) => `  ${scenario}: ${reason}`,
      ),
    ];
  const value = (number, unit = '') =>
    Number.isFinite(number) ? `${number.toFixed(2)}${unit}` : 'n/a';
  const lines = [];
  for (const [scenario, { areas }] of Object.entries(comparison.scenarios)) {
    const names = Object.keys(areas);
    if (names.length === 0) continue;
    lines.push(
      `120 Hz frame areas (${scenario}), median baseline -> candidate:`,
    );
    for (const area of names) {
      const measures = areas[area];
      lines.push(
        `  ${area}: frame work p95 ${value(measures.frameWorkP95Ms.baselineMedian, 'ms')} -> ${value(measures.frameWorkP95Ms.candidateMedian, 'ms')}, ` +
          `p99 ${value(measures.frameWorkP99Ms.baselineMedian, 'ms')} -> ${value(measures.frameWorkP99Ms.candidateMedian, 'ms')}, ` +
          `over 8.33ms ${value(measures.overBudgetPercent.baselineMedian, '%')} -> ${value(measures.overBudgetPercent.candidateMedian, '%')}, ` +
          `dropped ${value(measures.droppedFramePercent.baselineMedian, '%')} -> ${value(measures.droppedFramePercent.candidateMedian, '%')}, ` +
          `long tasks ${value(measures.longTasks.baselineMedian)} -> ${value(measures.longTasks.candidateMedian)}` +
          (Number.isFinite(measures.frameWorkP95Ms.pValue)
            ? ` (p95 p=${measures.frameWorkP95Ms.pValue.toFixed(3)})`
            : ''),
      );
    }
  }
  return lines;
}
