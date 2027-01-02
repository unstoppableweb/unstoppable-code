#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKTREE_LIST_WRITE } from './retained-worktrees.mjs';
import { percentile, roundMetric } from './statistics.mjs';
import { judgeScenarioMetrics, requiredSamplesPerSide } from './verdicts.mjs';
import {
  evaluateWorkRatchet,
  readWorkRatchetInputs,
  summarizeWorkDeterminism,
} from './work-ratchet.mjs';

export const GATE_CONFIG_PATH = fileURLToPath(
  new URL('./retained-worktrees-gate.json', import.meta.url),
);
export const CPU_GATES = Object.freeze(['report', 'fail']);
const PHASES = Object.freeze(['idle', 'stale', 'focus']);
const RATCHET_FAILURES = new Set([
  'exceeded',
  'missing',
  'not-run',
  'incompatible',
]);

export const MATCHED_GATES = Object.freeze(['block', 'report']);
const MATCHED_SIDES = Object.freeze(['baseline', 'candidate']);

export const MATCHED_SIGNALS = Object.freeze({
  mainCpuIdlePercent: (idle) => idle.mainCpuPercentOfCore,
  w5MetadataReadsAndCapturesPerSecond: (idle) =>
    roundMetric(idle.metadataReadsPerSecond + idle.metadataCapturesPerSecond),
  worktreeListCommitsPerMinute: (idle) =>
    roundMetric(
      (Math.round((idle.w5PerSecond[WORKTREE_LIST_WRITE] ?? 0) * idle.seconds) /
        idle.seconds) *
        60,
      2,
    ),
});
const SIGNAL_IDS = Object.keys(MATCHED_SIGNALS);

function fail(message) {
  throw new Error(message);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDate = (value) =>
  typeof value === 'string' &&
  ISO_DATE.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const FOLLOW_UP_TICKET = /^[A-Z][A-Z0-9]*-\d+$/;
const PLACEHOLDER = /[<>]|^(tbd|todo|none|unknown|n\/a|-)$/i;
const isNamed = (value) =>
  typeof value === 'string' &&
  value.trim() !== '' &&
  !PLACEHOLDER.test(value.trim());
const isControl = (character) => {
  const code = character.codePointAt(0);
  return code < 0x20 || code === 0x7f;
};
const hasControl = (value) => Array.from(value).some(isControl);

function validateAcceptedRegression(entry, index) {
  const label = `matched.acceptedRegressions[${index}]`;
  if (!Number.isInteger(entry?.pr) || entry.pr < 1)
    fail(`${label} needs the PR number it applies to`);
  if (
    !Array.isArray(entry.signals) ||
    entry.signals.length === 0 ||
    entry.signals.some((id) => !SIGNAL_IDS.includes(id))
  )
    fail(`${label} needs the accepted signals, from ${SIGNAL_IDS.join(', ')}`);
  if (!isNamed(entry.approver)) fail(`${label} needs a named approver`);
  if (!isIsoDate(entry.approvedOn))
    fail(`${label} needs approvedOn as YYYY-MM-DD`);
  if (!FOLLOW_UP_TICKET.test(entry.followUp?.ticket ?? ''))
    fail(`${label} needs a follow-up ticket, such as CAN-1234`);
  if (!isIsoDate(entry.followUp.due) || entry.followUp.due < entry.approvedOn)
    fail(
      `${label} needs a follow-up due date, YYYY-MM-DD, on or after approvedOn`,
    );
  if (!isNamed(entry.reason)) fail(`${label} needs a reason`);
}

const isCommit = (value) => /^[0-9a-f]{40}$/.test(value ?? '');
const isRunId = (value) =>
  typeof value === 'string' && /^[1-9]\d*$/.test(value);

function validateDevelopBaseline(baseline) {
  if (baseline === null) return;
  const label = 'matched.baseline';
  if (!isIsoDate(baseline?.recordedOn))
    fail(`${label} needs recordedOn as YYYY-MM-DD`);
  if (!isCommit(baseline.commit))
    fail(`${label} needs the develop commit it measured`);
  if (baseline.side !== undefined) {
    if (!MATCHED_SIDES.includes(baseline.side))
      fail(`${label}.side must be one of ${MATCHED_SIDES.join(', ')}`);
    if (!isCommit(baseline.pairedCommit))
      fail(`${label} needs pairedCommit, the other side's commit`);
    if (!isRunId(baseline.run))
      fail(`${label} needs run, the run's numeric id as a string`);
    if (!isIsoDate(baseline.measuredOn))
      fail(`${label} needs measuredOn as YYYY-MM-DD`);
    if (!isNamed(baseline.note)) fail(`${label} needs a note`);
  }
  if (!Number.isInteger(baseline.samplesPerSide))
    fail(`${label} needs samplesPerSide`);
  for (const id of SIGNAL_IDS)
    for (const side of ['baseline', 'candidate'])
      if (!Number.isFinite(baseline.signals?.[id]?.[side]?.p50))
        fail(`${label} needs the ${side} p50 of ${id}`);
}

function validateMatched(matched) {
  if (typeof matched !== 'object' || matched === null)
    fail('The gate config needs a matched section');
  if (!MATCHED_GATES.includes(matched.gate))
    fail(`matched.gate must be one of ${MATCHED_GATES.join(', ')}`);
  for (const field of ['pathsFile', 'profile'])
    if (typeof matched[field] !== 'string' || matched[field] === '')
      fail(`matched.${field} must be a non-empty string`);
  if (
    !Number.isInteger(matched.retainedWorktrees) ||
    matched.retainedWorktrees < 1
  )
    fail('matched.retainedWorktrees must be a positive integer');
  if (!Number.isInteger(matched.warmup) || matched.warmup < 0)
    fail('matched.warmup must be a non-negative integer');
  if (!(matched.alpha > 0 && matched.alpha < 1))
    fail('matched.alpha must be between 0 and 1');
  if (!(matched.minEffectPercent >= 0))
    fail('matched.minEffectPercent must be non-negative');
  const ids = (matched.signals ?? []).map((signal) => signal?.id);
  if (
    !Array.isArray(matched.signals) ||
    ids.length !== SIGNAL_IDS.length ||
    SIGNAL_IDS.some((id) => !ids.includes(id))
  )
    fail(`matched.signals must list exactly ${SIGNAL_IDS.join(', ')}`);
  for (const signal of matched.signals) {
    if (!isNamed(signal.label) || !isNamed(signal.unit))
      fail(`matched signal ${signal.id} needs a label and a unit`);
    if ([signal.id, signal.label, signal.unit].some(hasControl))
      fail(
        `matched signal ${JSON.stringify(signal.id)} id, label and unit must not hold control characters`,
      );
    if (!(signal.minEffectAbsolute > 0))
      fail(`matched signal ${signal.id} needs a positive minEffectAbsolute`);
  }
  const required = requiredSamplesPerSide(matched.alpha, SIGNAL_IDS.length);
  if (!Number.isInteger(matched.repeat) || matched.repeat < required)
    fail(
      `matched.repeat must be at least ${required}: with fewer samples per side no regression can be significant`,
    );
  validateDevelopBaseline(matched.baseline);
  if (!Array.isArray(matched.acceptedRegressions))
    fail('matched.acceptedRegressions must be a list');
  matched.acceptedRegressions.forEach(validateAcceptedRegression);
}

export function validateGateConfig(config) {
  if (config?.version !== 1) fail('The gate config must be version 1');
  if (typeof config.scenario !== 'string') fail('The gate needs a scenario');
  for (const field of ['countRuns', 'cpuRuns']) {
    if (!Number.isInteger(config[field]) || config[field] < 2)
      fail(`${field} must be an integer of at least 2`);
  }
  if (!CPU_GATES.includes(config.cpuGate))
    fail(`cpuGate must be one of ${CPU_GATES.join(', ')}`);
  if (!PHASES.includes(config.cpuPhase))
    fail(`cpuPhase must be one of ${PHASES.join(', ')}`);
  if (!(config.cpuThresholdPercent > 0))
    fail('cpuThresholdPercent must be positive');
  const { normMs, slowMarginPercent } = config.calibration ?? {};
  if (normMs !== null && !(normMs > 0))
    fail('calibration.normMs must be positive or null');
  if (!(slowMarginPercent >= 0))
    fail('calibration.slowMarginPercent must be non-negative');
  if (!Array.isArray(config.flags)) fail('flags must be a list');
  for (const flag of config.flags) {
    if (typeof flag?.metric !== 'string' || flag.metric === '')
      fail('Each flag needs a metric');
    if (!Number.isFinite(flag.above))
      fail(`Flag ${flag.metric} needs a numeric 'above'`);
    if (typeof flag.reason !== 'string' || flag.reason === '')
      fail(`Flag ${flag.metric} needs a reason`);
  }
  validateMatched(config.matched);
  return config;
}

export function readGateConfig(path = GATE_CONFIG_PATH) {
  return validateGateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

export function runCalibration({ rounds = 5 } = {}) {
  const block = Buffer.alloc(1 << 20, 7);
  const text = JSON.stringify(
    Array.from({ length: 20_000 }, (_, index) => ({
      index,
      name: `row-${index}`,
      tags: ['a', 'b'],
    })),
  );
  const samplesMs = [];
  for (let round = 0; round < rounds; round += 1) {
    const started = performance.now();
    let digest = block;
    for (let pass = 0; pass < 256; pass += 1)
      digest = createHash('sha256').update(block).update(digest).digest();
    for (let pass = 0; pass < 5; pass += 1) JSON.parse(text);
    samplesMs.push(roundMetric(performance.now() - started));
  }
  return { medianMs: roundMetric(percentile(samplesMs, 0.5)), samplesMs };
}

function scenarioOf(result, name) {
  return (result?.scenarios ?? []).find((scenario) => scenario.name === name);
}

function spread(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return null;
  return {
    median: roundMetric(percentile(finite, 0.5)),
    min: Math.min(...finite),
    max: Math.max(...finite),
    values,
  };
}

function mixedCodexPluginSettings(results) {
  const settings = results
    .filter(Boolean)
    .map((result) => result.environment?.codexPluginsDisabled);
  return new Set(settings).size > 1;
}

function runErrors(results, name, expected, label) {
  const errors = [];
  if (results.length !== expected)
    errors.push(`${label}: ${results.length} run(s), expected ${expected}`);
  if (mixedCodexPluginSettings(results))
    errors.push(`${label}: runs differ in codexPluginsDisabled`);
  for (const [index, result] of results.entries()) {
    const scenario = scenarioOf(result, name);
    if (!scenario)
      errors.push(`${label} run ${index + 1}: ${name} did not run`);
    else if (scenario.status === 'error')
      errors.push(
        `${label} run ${index + 1}: ${name} failed: ${scenario.error ?? 'error'}`,
      );
  }
  return errors;
}

export function judgeCounts(results, { config, inputs }) {
  const name = config.scenario;
  const errors = runErrors(results, name, config.countRuns, 'counts');
  for (const [index, result] of results.entries()) {
    const scenario = scenarioOf(result, name);
    if (scenario && scenario.status !== 'error' && !scenario.work?.retained)
      errors.push(
        `counts run ${index + 1}: ${name} emitted no retained counts`,
      );
  }
  if (errors.length > 0) return { errors, rows: [], failures: [] };
  const determinism = summarizeWorkDeterminism(results, { scenarios: [name] });
  const median = {
    ...results[0],
    metrics: { ...results[0].metrics },
  };
  for (const row of determinism.rows)
    median.metrics[row.key] = {
      ...median.metrics[row.key],
      value: row.median,
    };
  const verdict = evaluateWorkRatchet(median, inputs);
  const entries = new Map(
    verdict.entries
      .filter((entry) => entry.key.startsWith(`${name}.`))
      .map((entry) => [entry.key, entry]),
  );
  const rows = determinism.rows
    .filter((row) => row.source === 'retained')
    .map((row) => {
      const entry = entries.get(row.key);
      return {
        key: row.key,
        status: inputs.registry.metrics[row.key]?.status ?? 'unregistered',
        median: row.median,
        min: row.min,
        max: row.max,
        varies: row.min !== row.max,
        ceiling: entry?.ceiling ?? null,
        outcome: entry?.outcome ?? 'no-ceiling',
      };
    });
  const failures = [
    ...[...entries.values()]
      .filter(
        (entry) =>
          entry.status === 'gating' && RATCHET_FAILURES.has(entry.outcome),
      )
      .map((entry) => `${entry.key}: ${entry.outcome}`),
    ...rows
      .filter((row) => row.status === 'gating' && row.varies)
      .map(
        (row) =>
          `${row.key}: nondeterministic (${row.min} to ${row.max}), so it cannot gate`,
      ),
  ];
  return {
    errors: [],
    platform: verdict.platform,
    ceilingsRecorded: verdict.ceilingsRecorded,
    incompatibilities: verdict.incompatibilities,
    rows,
    failures,
  };
}

export function judgeCpu(results, { config, calibration }) {
  if (results.length === 0)
    return { outcome: 'not-run', failed: false, phases: {} };
  const name = config.scenario;
  const errors = runErrors(results, name, config.cpuRuns, 'cpu');
  for (const [index, result] of results.entries()) {
    const scenario = scenarioOf(result, name);
    if (!scenario || scenario.status === 'error') continue;
    const missing = PHASES.filter(
      (phase) =>
        !Number.isFinite(scenario.counters?.[phase]?.mainCpuPercentOfCore),
    );
    if (missing.length)
      errors.push(
        `cpu run ${index + 1}: ${name} (${scenario.status}) measured no CPU for ${missing.join(', ')}`,
      );
  }
  const phases = {};
  if (!mixedCodexPluginSettings(results)) {
    for (const phase of PHASES) {
      phases[phase] = spread(
        results.map(
          (result) =>
            scenarioOf(result, name)?.counters?.[phase]?.mainCpuPercentOfCore,
        ),
      );
    }
  }
  const { normMs, slowMarginPercent } = config.calibration;
  let calibrationState = 'ok';
  if (!calibration) calibrationState = 'not-measured';
  else if (normMs === null) calibrationState = 'no-norm';
  else if (calibration.medianMs > normMs * (1 + slowMarginPercent / 100))
    calibrationState = 'slow';
  const judged = phases[config.cpuPhase];
  let outcome;
  if (errors.length > 0 || !judged) outcome = 'inconclusive';
  else if (calibrationState !== 'ok') outcome = 'inconclusive';
  else outcome = judged.median > config.cpuThresholdPercent ? 'over' : 'under';
  return {
    gate: config.cpuGate,
    phase: config.cpuPhase,
    thresholdPercent: config.cpuThresholdPercent,
    calibration: calibration ?? null,
    calibrationState,
    errors,
    phases,
    outcome,
    failed: config.cpuGate === 'fail' && outcome === 'over',
  };
}

export function judgeFlags(rows, { config }) {
  const medians = new Map(rows.map((row) => [row.key, row.median]));
  return config.flags.map((flag) => {
    const median =
      medians.get(`${config.scenario}.work.retained.${flag.metric}`) ?? null;
    let outcome = 'missing';
    if (median !== null) outcome = median > flag.above ? 'flagged' : 'ok';
    return { ...flag, median, outcome };
  });
}

const prefixed = (prefix, values) =>
  Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [
      `${prefix}${key}`,
      value,
    ]),
  );

function w5PerEvent(phase) {
  const count = phase?.events?.count;
  if (!(count > 0) || !phase.w5PerSecond) return {};
  return Object.fromEntries(
    Object.entries(phase.w5PerSecond).map(([key, rate]) => [
      key,
      roundMetric((rate * phase.seconds) / count),
    ]),
  );
}

export function breakdown(results, name) {
  if (mixedCodexPluginSettings(results)) return {};
  const sources = {
    'stale per signal': (counters) => ({
      ...w5PerEvent(counters?.stale),
      ...counters?.stale?.events?.perEvent?.metadata,
      ...counters?.stale?.events?.perEvent?.ipc,
      ...prefixed('stale.', counters?.stale?.events?.perEvent?.stale),
    }),
    'focus per event': (counters) => ({
      ...w5PerEvent(counters?.focus),
      ...counters?.focus?.events?.perEvent?.metadata,
      ...prefixed('stale.', counters?.focus?.events?.perEvent?.stale),
    }),
    'chat per provider event': (counters) => ({
      ...w5PerEvent(counters?.chat),
      ...counters?.chat?.events?.perEvent?.metadata,
      ...prefixed('stale.', counters?.chat?.events?.perEvent?.stale),
    }),
    'idle W5 per second': (counters) => counters?.idle?.w5PerSecond,
    'idle stale signal per second': (counters) =>
      counters?.idle?.stalePerSecond,
  };
  return Object.fromEntries(
    Object.entries(sources).map(([label, pick]) => {
      const perRun = results.map(
        (result) => pick(scenarioOf(result, name)?.counters) ?? {},
      );
      const keys = [
        ...new Set(perRun.flatMap((values) => Object.keys(values))),
      ];
      const rows = keys
        .map((key) => ({
          key,
          ...spread(perRun.map((values) => values[key] ?? 0)),
        }))
        .filter((row) => row.max > 0)
        .sort((left, right) => right.median - left.median);
      return [label, rows];
    }),
  );
}

export function judgeGate({
  counts,
  cpu = [],
  calibration,
  config,
  inputs,
  commitRange = null,
}) {
  const countVerdict = judgeCounts(counts, { config, inputs });
  const cpuVerdict = judgeCpu(cpu, { config, calibration });
  const errors = [...countVerdict.errors, ...(cpuVerdict.errors ?? [])];
  const failures = [
    ...countVerdict.failures,
    ...(cpuVerdict.failed
      ? [
          `main CPU ${cpuVerdict.phase} ${cpuVerdict.phases[cpuVerdict.phase].median}% > ${cpuVerdict.thresholdPercent}%`,
        ]
      : []),
  ];
  return {
    scenario: config.scenario,
    commitRange,
    passed: errors.length === 0 && failures.length === 0,
    errors,
    failures,
    counts: countVerdict,
    flags: judgeFlags(countVerdict.rows, { config }),
    cpu: cpuVerdict,
    breakdown: breakdown(counts, config.scenario),
  };
}

const measuredCommit = (result) =>
  result?.source?.measuredBuild?.commit ?? result?.source?.commit ?? null;

function matchedSide(result, side, { config }) {
  const { matched, scenario: name } = config;
  const values = Object.fromEntries(SIGNAL_IDS.map((id) => [id, []]));
  const errors = [];
  const notes = [];
  if (!result) return { values, errors: [`${side}: no result`], notes };
  if (result.profile !== matched.profile)
    errors.push(
      `${side}: profile ${result.profile ?? 'missing'}, expected ${matched.profile}`,
    );
  if (result.config?.retainedWorktrees !== matched.retainedWorktrees)
    errors.push(
      `${side}: ${result.config?.retainedWorktrees ?? 'no'} retained worktrees, expected ${matched.retainedWorktrees}`,
    );
  const samples = (result.scenarios ?? []).filter(
    (scenario) => scenario.name === name,
  );
  if (samples.length < matched.repeat)
    errors.push(
      `${side}: ${samples.length} sample(s) of ${name}, expected at least ${matched.repeat}`,
    );
  for (const [index, scenario] of samples.entries()) {
    const label = `${side} sample ${(scenario.sample ?? index) + 1}`;
    if (scenario.status === 'error') {
      errors.push(`${label}: ${name} failed: ${scenario.error ?? 'error'}`);
      continue;
    }
    const idle = scenario.counters?.idle;
    if (!idle?.w5PerSecond || !idle.metadataPerSecond) {
      errors.push(`${label}: no idle work counters`);
      continue;
    }
    const sample = SIGNAL_IDS.map((id) => [id, MATCHED_SIGNALS[id](idle)]);
    const unmeasured = sample.filter(([, value]) => !Number.isFinite(value));
    if (unmeasured.length > 0) {
      errors.push(
        `${label}: measured no ${unmeasured.map(([id]) => id).join(', ')}`,
      );
      continue;
    }
    for (const [id, value] of sample) values[id].push(value);
    if (scenario.status !== 'ok') notes.push(`${label}: ${scenario.status}`);
    if (scenario.counters.retained?.listQuiet?.timedOut)
      notes.push(
        `${label}: worktree list writes were not quiet before the idle window`,
      );
  }
  return { values, errors, notes };
}

function acceptanceFor(config, pr, signal) {
  if (pr === null) return null;
  return (
    config.matched.acceptedRegressions.find(
      (entry) => entry.pr === pr && entry.signals.includes(signal),
    ) ?? null
  );
}

export function judgeMatched({ baseline, candidate, config, pr = null }) {
  const { matched } = config;
  const sides = {
    baseline: matchedSide(baseline, 'baseline', { config }),
    candidate: matchedSide(candidate, 'candidate', { config }),
  };
  const errors = MATCHED_SIDES.flatMap((side) => sides[side].errors);
  if (mixedCodexPluginSettings([baseline, candidate]))
    errors.push('baseline and candidate differ in codexPluginsDisabled');
  const notes = MATCHED_SIDES.flatMap((side) => sides[side].notes);
  const runIds = [baseline, candidate].map(
    (result) => result?.repeat?.interleaved?.runId ?? null,
  );
  if (baseline && candidate && (!runIds[0] || runIds[0] !== runIds[1]))
    errors.push(
      'baseline and candidate are not the two sides of one interleaved run',
    );
  const report = {
    kind: 'matched',
    scenario: config.scenario,
    gate: matched.gate,
    profile: matched.profile,
    retainedWorktrees: matched.retainedWorktrees,
    pr,
    builds: {
      baseline: measuredCommit(baseline),
      candidate: measuredCommit(candidate),
    },
    samples: Object.fromEntries(
      MATCHED_SIDES.map((side) => [
        side,
        sides[side].values[SIGNAL_IDS[0]].length,
      ]),
    ),
    developBaseline: matched.baseline,
    errors,
    notes,
    verdict: null,
    signals: [],
    failures: [],
    accepted: [],
  };
  if (errors.length > 0) {
    report.passed = matched.gate === 'report';
    return report;
  }
  const judged = judgeScenarioMetrics(
    matched.signals.map((signal) => ({
      key: signal.id,
      unit: signal.unit,
      direction: 'lower',
      minRegressionAbsolute: signal.minEffectAbsolute,
      baseline: sides.baseline.values[signal.id],
      candidate: sides.candidate.values[signal.id],
    })),
    { alpha: matched.alpha, minEffectPercent: matched.minEffectPercent },
  );
  report.verdict = judged.verdict;
  report.requiredSamplesPerSide = judged.requiredSamplesPerSide;
  for (const signal of matched.signals) {
    const record = judged.metrics.find((entry) => entry.key === signal.id);
    const accepted =
      record.verdict === 'regressed'
        ? acceptanceFor(config, pr, signal.id)
        : null;
    report.signals.push({
      id: signal.id,
      label: signal.label,
      unit: signal.unit,
      verdict: record.verdict,
      reason: record.reason,
      baseline: record.baseline,
      candidate: record.candidate,
      delta: record.delta,
      floors: record.floors,
      adjustedPValue: record.test?.adjustedPValue ?? null,
      accepted,
    });
    if (record.verdict !== 'regressed') continue;
    if (accepted) report.accepted.push(signal.id);
    else report.failures.push(signal.id);
  }
  report.passed = matched.gate === 'report' || report.failures.length === 0;
  return report;
}

const isClean = (result) =>
  (result?.source?.measuredBuild?.dirty ?? result?.source?.dirty) === false &&
  (result.source.bundleIdentity?.status ?? 'verified') === 'verified';

function refuseRegressedAA(report) {
  if (report.verdict === 'regressed')
    fail(
      `Identical builds came out REGRESSED in ${report.signals
        .filter((signal) => signal.verdict === 'regressed')
        .map((signal) => signal.id)
        .join(', ')}: review the floors before recording a baseline`,
    );
}

export function developBaselineRecord(
  report,
  sides,
  { note = null, side = null, run = null } = {},
) {
  if (report.errors.length > 0)
    fail(`Not a clean run: ${report.errors.join('; ')}`);
  let measured;
  if (side === null) {
    if (
      !report.builds.baseline ||
      report.builds.baseline !== report.builds.candidate ||
      !MATCHED_SIDES.every((name) => isClean(sides[name]))
    )
      fail(
        'A develop baseline compares one clean develop commit with itself (--baseline-root and --candidate-root on the same checkout), or records one side with --side',
      );
    refuseRegressedAA(report);
    measured = sides.candidate;
  } else {
    if (!MATCHED_SIDES.includes(side))
      fail(`--side must be one of ${MATCHED_SIDES.join(', ')}`);
    if (!isRunId(run))
      fail('--side needs --run, the numeric id of the run it came from');
    if (!isNamed(note))
      fail('--side needs --note, the host and why this run was used');
    if (!isCommit(report.builds[side]) || !isClean(sides[side]))
      fail(`The ${side} side did not measure one clean commit`);
    if (!isIsoDate(sides[side].completedAt?.slice(0, 10)))
      fail(`The ${side} side has no completedAt date`);
    if (report.builds.baseline === report.builds.candidate)
      refuseRegressedAA(report);
    measured = sides[side];
  }
  const other = MATCHED_SIDES.find((name) => name !== side);
  const environment = measured.environment ?? {};
  const measuredOn = measured.completedAt?.slice(0, 10);
  const record = {
    recordedOn: new Date().toISOString().slice(0, 10),
    ...(isIsoDate(measuredOn) ? { measuredOn } : {}),
    commit: report.builds[side ?? 'candidate'],
    ...(side === null ? {} : { side, pairedCommit: report.builds[other], run }),
    host: `${environment.platform}-${environment.architecture} ${environment.cpuModel ?? 'unknown CPU'}`,
    ...(isNamed(note) ? { note: note.trim() } : {}),
    samplesPerSide: Math.min(report.samples.baseline, report.samples.candidate),
    verdict: report.verdict,
    signals: Object.fromEntries(
      report.signals.map((signal) => [
        signal.id,
        Object.fromEntries(
          MATCHED_SIDES.map((name) => [
            name,
            {
              p50: roundMetric(signal[name].p50),
              p75: roundMetric(signal[name].p75),
              max: roundMetric(signal[name].max),
            },
          ]),
        ),
      ]),
    ),
  };
  validateDevelopBaseline(record);
  return record;
}

const flagText = (flag, commitRange) =>
  `${flag.metric} is ${flag.median}, above ${flag.above}: ${flag.reason}${commitRange ? ` Commits in this run's window: ${commitRange}.` : ''}`;

const cell = (value) => (value === null || value === undefined ? '-' : value);

const shown = (value) =>
  Number.isFinite(value) ? String(roundMetric(value)) : '-';
const shownP = (value) => (Number.isFinite(value) ? value.toPrecision(2) : '-');

function oneLine(value) {
  let line = '';
  let inControl = false;
  for (const character of String(value)) {
    if (!isControl(character)) line += character;
    else if (!inControl) line += ' ';
    inControl = isControl(character);
  }
  return line;
}

export const logLine = (value) =>
  oneLine(value)
    .replace(/:(?=:)/g, ': ')
    .replaceAll('##[', '# #[');
export const commandData = (value) =>
  String(value)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
export const commandProperty = (value) =>
  commandData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
const COMMANDS = new Set(['error', 'warning', 'notice']);
export function workflowCommand(name, properties, message) {
  if (!COMMANDS.has(name)) throw new Error(`Unknown workflow command ${name}`);
  const props = Object.entries(properties)
    .map(([key, value]) => {
      if (!/^[a-z]+$/.test(key)) throw new Error(`Bad property ${key}`);
      return `${key}=${commandProperty(value)}`;
    })
    .join(',');
  return `::${name}${props ? ` ${props}` : ''}::${commandData(message)}`;
}

export const logSink = {
  write: (stream, line) =>
    stream === 'err' ? console.error(line) : console.log(line),
  out(text) {
    this.write('out', logLine(text));
  },
  err(text) {
    this.write('err', logLine(text));
  },
  command(name, properties, message) {
    this.write('out', workflowCommand(name, properties, message));
  },
};

const MAX_VALUE_LENGTH = 128 * 1024;
const cutAt = (text, length) =>
  /[\uD800-\uDBFF]/.test(text[length - 1]) &&
  /[\uDC00-\uDFFF]/.test(text[length])
    ? length - 1
    : length;
function summaryLine(value) {
  const text = String(value);
  return oneLine(
    text.length > MAX_VALUE_LENGTH
      ? `${text.slice(0, cutAt(text, MAX_VALUE_LENGTH)).toWellFormed()}… (value truncated)`
      : text,
  );
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const escapeText = (text) =>
  text
    .replace(
      /[&<>\\|`[\]()!*_~]/g,
      (character) => HTML_ESCAPES[character] ?? `\\${character}`,
    )
    .replace(/@+/g, '`$&`');
const URL_LIKE =
  /(?<![^\s|[\]()<>])[^\s|[\]()<>]*(?::\/\/|www\.)[^\s|[\]()<>]*/gi;
export const summaryText = (value) => {
  const text = summaryLine(value);
  let markdown = '';
  let from = 0;
  for (const match of text.matchAll(URL_LIKE)) {
    markdown += escapeText(text.slice(from, match.index));
    markdown += codeSpans(match[0], { tableCell: false });
    from = match.index + match[0].length;
  }
  return markdown + escapeText(text.slice(from));
};

class Markdown {
  constructor(text) {
    this.text = text;
  }
}
const markdownValue = (value) =>
  value instanceof Markdown ? value.text : summaryText(value);
export const summaryMd = (strings, ...values) =>
  new Markdown(
    strings.reduce(
      (text, part, index) =>
        `${text}${markdownValue(values[index - 1])}${part}`,
    ),
  );
function longestBacktickRun(text) {
  let longest = 0;
  let run = 0;
  for (let index = 0; index < text.length; index += 1) {
    run = text[index] === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

export const MAX_CODE_FENCE = 16;

function codeSpan(text, { tableCell }) {
  const fence = '`'.repeat(longestBacktickRun(text) + 1);
  let inner = text;
  if (
    inner.startsWith('`') ||
    inner.endsWith('`') ||
    (inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner))
  )
    inner = ` ${inner} `;
  if (tableCell) inner = inner.replaceAll('|', '\\|');
  return `${fence}${inner}${fence}`;
}

function codeSpans(text, { tableCell }) {
  let markdown = '';
  let from = 0;
  const flush = (to) => {
    if (to > from) markdown += codeSpan(text.slice(from, to), { tableCell });
  };
  const wide = longestBacktickRun(text) + 1 > MAX_CODE_FENCE;
  for (let index = 0; index < text.length; index += 1) {
    if (wide && text[index] === '`') {
      flush(index);
      markdown += '\\`';
      from = index + 1;
    } else if (tableCell && text[index] === '\\' && text[index + 1] === '|') {
      flush(index);
      markdown += '&#92;';
      from = index + 1;
    }
  }
  flush(text.length);
  return markdown;
}

export function mdCode(value, { tableCell = false } = {}) {
  const text = summaryLine(value);
  if (text === '') return summaryMd`-`;
  return new Markdown(codeSpans(text, { tableCell }));
}
const BLANK = summaryMd``;
const SUMMARY_LIMIT = 1024 * 1024;
const SUMMARY_NOTICE = '\nSummary truncated to fit the 1 MiB step limit.\n';
function summaryDocument(lines, { used = 0 } = {}) {
  const texts = lines.map((line) => {
    if (!(line instanceof Markdown))
      throw new TypeError('A step-summary line must be built with summaryMd');
    return `${line.text}\n`;
  });
  const budget = SUMMARY_LIMIT - used;
  const whole = texts.join('');
  if (Buffer.byteLength(whole) <= budget) return whole;
  let summary = '';
  let size = Buffer.byteLength(SUMMARY_NOTICE);
  for (const text of texts) {
    size += Buffer.byteLength(text);
    if (size > budget) break;
    summary += text;
  }
  if (summary !== '') return summary + SUMMARY_NOTICE;
  return texts.length && Buffer.byteLength(texts[0]) <= budget ? texts[0] : '';
}
function summaryFileState(summaryPath) {
  let size;
  try {
    size = statSync(summaryPath).size;
  } catch (error) {
    if (error?.code === 'ENOENT') return { used: 0, separator: '' };
    return null;
  }
  if (size === 0) return { used: 0, separator: '' };
  const last = Buffer.alloc(1);
  let fd;
  try {
    try {
      fd = openSync(summaryPath, 'r');
      if (readSync(fd, last, 0, 1, size - 1) !== 1) return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  } catch {
    return null;
  }
  return last[0] === 0x0a
    ? { used: size, separator: '' }
    : { used: size + 1, separator: '\n' };
}
const printSummary = (summary) => {
  for (const line of summary.replace(/\n$/, '').split('\n')) logSink.out(line);
};
const summaryWarning = (message) =>
  logSink.write(
    'err',
    workflowCommand(
      'warning',
      { title: 'Retained-worktrees step summary' },
      message,
    ),
  );
function writeSummary(summaryPath, render) {
  if (!summaryPath) return printSummary(render({ used: 0 }));
  const state = summaryFileState(summaryPath);
  const summary = state ? render({ used: state.used }) : '';
  if (summary === '') {
    summaryWarning(
      state
        ? `The step summary ${summaryPath} is full (${state.used - state.separator.length} bytes); the verdict is in the log instead`
        : `Could not read the step summary ${summaryPath} to size the append; the verdict is in the log instead`,
    );
    return printSummary(render({ used: 0 }).split('\n', 1)[0]);
  }
  try {
    appendFileSync(summaryPath, state.separator + summary);
  } catch (error) {
    summaryWarning(
      `Could not append the step summary to ${summaryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    printSummary(render({ used: 0 }));
  }
}

export function formatGateSummary(report, { used = 0 } = {}) {
  const lines = [
    summaryMd`## Retained-worktrees gate: ${report.passed ? 'pass' : 'FAIL'}`,
    BLANK,
  ];
  const flagged = report.flags.filter((flag) => flag.outcome === 'flagged');
  for (const error of report.errors) lines.push(summaryMd`- Error: ${error}`);
  for (const failure of report.failures)
    lines.push(summaryMd`- Failed: ${failure}`);
  for (const flag of flagged)
    lines.push(summaryMd`- Warning: ${flagText(flag, report.commitRange)}`);
  if (report.errors.length || report.failures.length || flagged.length)
    lines.push(BLANK);
  const { counts, cpu } = report;
  lines.push(summaryMd`### Counts (counters profile, median of runs)`, BLANK);
  if (counts.ceilingsRecorded === false)
    lines.push(
      summaryMd`No ceilings recorded for ${counts.platform}; nothing gates.`,
      BLANK,
    );
  if (counts.incompatibilities?.length)
    lines.push(
      summaryMd`Ceilings were recorded with a different ${counts.incompatibilities.join(', ')}.`,
      BLANK,
    );
  lines.push(
    summaryMd`| Counter | Status | Median | Min | Max | Ceiling | Outcome |`,
    summaryMd`| --- | --- | --- | --- | --- | --- | --- |`,
  );
  const registered = counts.rows.filter((row) => row.status !== 'unregistered');
  for (const row of registered)
    lines.push(
      summaryMd`| ${mdCode(row.key.replace(`${report.scenario}.work.retained.`, ''), { tableCell: true })} | ${row.status} | ${row.median} | ${row.min} | ${row.max} | ${cell(row.ceiling)} | ${row.varies ? 'nondeterministic' : row.outcome} |`,
    );
  const unregistered = counts.rows.length - registered.length;
  if (unregistered > 0)
    lines.push(
      BLANK,
      summaryMd`${unregistered} more counts, such as the stale signal by source, are reported, never judged; see the breakdown.`,
    );
  if (report.flags.length) {
    lines.push(
      BLANK,
      summaryMd`### Watched counts`,
      BLANK,
      summaryMd`| Count | Median | Warns above | Outcome | Why |`,
      summaryMd`| --- | --- | --- | --- | --- |`,
    );
    for (const flag of report.flags)
      lines.push(
        summaryMd`| ${mdCode(flag.metric, { tableCell: true })} | ${cell(flag.median)} | ${flag.above} | ${flag.outcome} | ${flag.reason} |`,
      );
  }
  lines.push(
    BLANK,
    summaryMd`### Main CPU (baseline profile, % of one core)`,
    BLANK,
  );
  if (cpu.outcome === 'not-run')
    lines.push(summaryMd`Not measured in this run.`);
  else {
    lines.push(
      summaryMd`Gate: ${cpu.gate}. Judged phase: ${cpu.phase}, threshold ${cpu.thresholdPercent}%. Outcome: ${cpu.outcome}. Calibration: ${cpu.calibrationState}${cpu.calibration ? summaryMd` (${cpu.calibration.medianMs} ms)` : BLANK}.`,
      BLANK,
      summaryMd`| Phase | Median | Min | Max |`,
      summaryMd`| --- | --- | --- | --- |`,
    );
    for (const [phase, values] of Object.entries(cpu.phases))
      lines.push(
        summaryMd`| ${phase} | ${cell(values?.median)} | ${cell(values?.min)} | ${cell(values?.max)} |`,
      );
    for (const error of cpu.errors)
      lines.push(BLANK, summaryMd`- CPU run error: ${error}`);
  }
  lines.push(BLANK, summaryMd`### Breakdown (median over count runs)`);
  for (const [label, rows] of Object.entries(report.breakdown)) {
    lines.push(BLANK, summaryMd`#### ${label}`, BLANK);
    if (rows.length === 0) {
      lines.push(summaryMd`Nothing counted.`);
      continue;
    }
    lines.push(
      summaryMd`| Source | Median | Min | Max |`,
      summaryMd`| --- | --- | --- | --- |`,
    );
    for (const row of rows.slice(0, 15))
      lines.push(
        summaryMd`| ${mdCode(row.key, { tableCell: true })} | ${row.median} | ${row.min} | ${row.max} |`,
      );
  }
  return summaryDocument(lines, { used });
}

function matchedVerdict(report) {
  const lines = [
    `Retained worktrees matched gate: ${report.passed ? 'PASS' : 'FAIL'}${report.gate === 'report' ? ' (report only)' : ''}`,
  ];
  for (const error of report.errors) lines.push(`  Error: ${error}`);
  for (const signal of report.signals)
    lines.push(
      `  ${signal.id} ${signal.verdict.toUpperCase()}${signal.accepted ? ' (accepted)' : ''} | p50 ${shown(signal.baseline.p50)} -> ${shown(signal.candidate.p50)} ${signal.unit} | adjusted p ${shownP(signal.adjustedPValue)}`,
    );
  const annotation =
    !report.passed && report.failures.length > 0
      ? {
          name: 'error',
          properties: { title: 'Retained worktrees matched gate' },
          message: `Regressed signals: ${report.failures.join(', ')}`,
        }
      : null;
  return { lines, annotation };
}

export function matchedVerdictLines(report) {
  const { lines, annotation } = matchedVerdict(report);
  return [
    ...lines.map(logLine),
    ...(annotation
      ? [
          workflowCommand(
            annotation.name,
            annotation.properties,
            annotation.message,
          ),
        ]
      : []),
  ];
}

function printMatchedVerdict(report) {
  const { lines, annotation } = matchedVerdict(report);
  for (const line of lines) logSink.out(line);
  if (annotation)
    logSink.command(annotation.name, annotation.properties, annotation.message);
}

export function formatMatchedSummary(
  report,
  { repositoryUrl = null, used = 0 } = {},
) {
  const outcome = report.passed
    ? report.gate === 'report' &&
      (report.failures.length > 0 || report.errors.length > 0)
      ? summaryMd`pass (report only)`
      : 'pass'
    : 'FAIL';
  const lines = [
    summaryMd`## Retained-worktrees matched gate: ${outcome}`,
    BLANK,
  ];
  lines.push(
    summaryMd`${mdCode(report.scenario)}, profile ${report.profile} (${report.retainedWorktrees} retained worktrees), idle window. Baseline ${report.builds.baseline?.slice(0, 11) ?? '-'}, candidate ${report.builds.candidate?.slice(0, 11) ?? '-'}; ${report.samples.baseline} and ${report.samples.candidate} interleaved sample(s). Gate: ${report.gate}. A signal fails only when REGRESSED; inconclusive passes.`,
    BLANK,
  );
  for (const error of report.errors) lines.push(summaryMd`- Error: ${error}`);
  for (const signal of report.signals) {
    if (signal.verdict !== 'regressed') continue;
    const change = summaryMd`p50 ${shown(signal.baseline.p50)} -> ${shown(signal.candidate.p50)} ${signal.unit}`;
    if (signal.accepted) {
      const { approver, approvedOn, followUp } = signal.accepted;
      lines.push(
        summaryMd`- Accepted: ${signal.label} REGRESSED (${change}), accepted for PR #${report.pr} by ${approver} on ${approvedOn}; follow-up ${followUp.ticket} due ${followUp.due}.`,
      );
    } else
      lines.push(
        summaryMd`- ${report.gate === 'block' ? 'Failed' : 'Reported'}: ${signal.label} REGRESSED (${change}). To merge anyway, add an accepted regression${report.pr ? summaryMd` for PR #${report.pr}` : BLANK} with a named approver and a dated follow-up to retained-worktrees-gate.json.`,
      );
  }
  for (const note of report.notes) lines.push(summaryMd`- Note: ${note}`);
  if (
    report.errors.length ||
    report.signals.some((s) => s.verdict === 'regressed') ||
    report.notes.length
  )
    lines.push(BLANK);
  if (report.signals.length > 0) {
    lines.push(
      summaryMd`| Signal | Verdict | Baseline p50 | Candidate p50 | Baseline p75 | Candidate p75 | Floor (p50) | Adjusted p | Why |`,
      summaryMd`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
    );
    for (const signal of report.signals)
      lines.push(
        summaryMd`| ${signal.label} (${signal.unit}) | ${signal.verdict === 'inconclusive' ? 'inconclusive' : signal.verdict.toUpperCase()} | ${shown(signal.baseline.p50)} | ${shown(signal.candidate.p50)} | ${shown(signal.baseline.p75)} | ${shown(signal.candidate.p75)} | ${shown(signal.floors?.p50)} | ${shownP(signal.adjustedPValue)} | ${signal.reason ?? '-'} |`,
      );
    lines.push(BLANK);
  }
  const develop = report.developBaseline;
  const runId = String(develop?.run ?? '');
  const run =
    develop?.side && repositoryUrl && /^\d+$/.test(runId)
      ? new Markdown(
          `[run ${runId}](${encodeURI(`${repositoryUrl}/actions/runs/${runId}`).replace(/[()]/g, encodeURIComponent)})`,
        )
      : summaryMd`run ${develop?.run}`;
  const from = develop?.side
    ? summaryMd`the ${develop.side} side of ${run} against ${develop.pairedCommit.slice(0, 11)}`
    : summaryMd`A/A`;
  lines.push(
    develop
      ? summaryMd`Develop baseline: ${develop.commit.slice(0, 11)} on ${develop.measuredOn ?? develop.recordedOn} (${develop.host}${develop.note ? summaryMd`; ${develop.note}` : BLANK}), ${from}, ${develop.samplesPerSide} samples per side, ${develop.verdict}; main CPU at idle p50 ${develop.signals.mainCpuIdlePercent[develop.side ?? 'candidate'].p50}%.`
      : summaryMd`Develop baseline: not recorded yet.`,
  );
  return summaryDocument(lines, { used });
}
function parseArgs(argv) {
  const options = { counts: [], cpu: [] };
  let list = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--counts' || arg === '--cpu') list = options[arg.slice(2)];
    else if (arg === '--record-baseline') {
      options.recordBaseline = true;
      list = null;
    } else if (
      [
        '--calibration',
        '--summary',
        '--output',
        '--config',
        '--commit-range',
        '--dir',
        '--pr',
        '--note',
        '--side',
        '--run',
      ].includes(arg)
    ) {
      const value = argv[++index];
      if (!value) fail(`${arg} needs a value`);
      options[arg.slice(2)] = value;
      list = null;
    } else if (list && !arg.startsWith('--')) list.push(arg);
    else fail(`Unknown argument: ${arg}`);
  }
  return options;
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const readRun = (path) => (existsSync(path) ? readJson(path) : null);
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function matchedDriverArgs(config) {
  const { matched } = config;
  return [
    '--profile',
    matched.profile,
    '--scenarios',
    config.scenario,
    '--repeat',
    String(matched.repeat),
    '--warmup',
    String(matched.warmup),
    '--order',
    'abba',
  ];
}

export function validateMatchedOptions(options) {
  if (!options.dir) fail('matched needs --dir <interleaved output dir>');
  for (const flag of ['note', 'side', 'run'])
    if (options[flag] !== undefined && !options.recordBaseline)
      fail(`--${flag} describes a recorded baseline; add --record-baseline`);
  if (options.run !== undefined && options.side === undefined)
    fail('--run names the run behind --side; add --side');
  if (options.side !== undefined) {
    if (!MATCHED_SIDES.includes(options.side))
      fail(`--side must be one of ${MATCHED_SIDES.join(', ')}`);
    if (!isRunId(options.run))
      fail('--side needs --run, the numeric id of the run it came from');
    if (options.note === undefined)
      fail('--side needs --note, the host and why this run was used');
  }
  if (options.note !== undefined) {
    if (!isNamed(options.note))
      fail(
        '--note needs the host and why this run was used, not a placeholder',
      );
    if (hasControl(options.note))
      fail('--note must not hold control characters');
  }
  let pr = null;
  if (options.pr !== undefined) {
    pr = Number(options.pr);
    if (!Number.isInteger(pr) || pr < 1) fail('--pr needs a PR number');
  }
  return { pr };
}

function mainMatched(options) {
  const { pr } = validateMatchedOptions(options);
  const configPath = options.config ?? GATE_CONFIG_PATH;
  const config = readGateConfig(configPath);
  const sides = Object.fromEntries(
    MATCHED_SIDES.map((side) => [
      side,
      readRun(path.join(options.dir, `${side}.json`)),
    ]),
  );
  const report = judgeMatched({ ...sides, config, pr });
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository } =
    process.env;
  const repositoryUrl = server && repository ? `${server}/${repository}` : null;
  if (!options.recordBaseline) printMatchedVerdict(report);
  writeSummary(options.summary, ({ used }) =>
    formatMatchedSummary(report, { repositoryUrl, used }),
  );
  if (options.output) writeJson(options.output, report);
  if (options.recordBaseline) {
    const raw = readJson(configPath);
    raw.matched.baseline = developBaselineRecord(report, sides, {
      note: options.note,
      side: options.side ?? null,
      run: options.run ?? null,
    });
    writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`);
    logSink.out(
      `[perf] recorded the develop baseline in ${configPath}; run pnpm run format:dirty:fix`,
    );
    return 0;
  }
  return report.passed ? 0 : 1;
}

export function main(argv) {
  const [command, ...rest] = argv;
  const options = parseArgs(rest);
  if (command === 'calibrate') {
    if (!options.output) fail('calibrate needs --output');
    const calibration = runCalibration();
    writeFileSync(options.output, `${JSON.stringify(calibration, null, 2)}\n`);
    logSink.out(`[perf] calibration: ${calibration.medianMs} ms`);
    return 0;
  }
  if (command === 'matched') return mainMatched(options);
  if (command === 'matched-args') {
    for (const arg of matchedDriverArgs(readGateConfig(options.config)))
      logSink.out(arg);
    return 0;
  }
  if (command !== 'judge')
    fail('Usage: retained-worktrees-gate.mjs calibrate|judge|matched ...');
  const config = readGateConfig(options.config);
  const report = judgeGate({
    counts: options.counts.map(readRun),
    cpu: options.cpu.map(readRun),
    calibration: options.calibration ? readRun(options.calibration) : null,
    config,
    inputs: readWorkRatchetInputs(),
    commitRange: options['commit-range'] ?? null,
  });
  writeSummary(options.summary, ({ used }) =>
    formatGateSummary(report, { used }),
  );
  const flagged = report.flags.filter((flag) => flag.outcome === 'flagged');
  for (const flag of flagged)
    logSink.command(
      'warning',
      { title: 'Retained-worktrees watched count' },
      flagText(flag, report.commitRange),
    );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `flagged=${flagged.length > 0}\n`,
    );
  if (options.output) writeJson(options.output, report);
  return report.passed ? 0 : 1;
}

export function runCli(argv) {
  try {
    return main(argv);
  } catch (error) {
    logSink.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = runCli(process.argv.slice(2));
