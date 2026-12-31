import { assertValidMonitoring } from './monitor.mjs';
import { DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION } from './profiles.mjs';
import {
  assessSmokeRun,
  smokeWorkloadCompleted,
  usesLocalSmokePolicy,
} from './smoke-acceptance.mjs';
import {
  SCALING_WORK_SOURCE,
  applyScalingRatios,
  scalingRatioMetrics,
} from './scaling-ratios.mjs';
import {
  percentile,
  roundMetric,
  roundSummary,
  summarize,
} from './statistics.mjs';

export const WORK_METRIC_SOURCES = Object.freeze([
  'transcript',
  'chromium',
  'ipc',
  'chatStorage',
  'provider',
  'react',
  'disk',
  'codeGraph',
  'retained',
  SCALING_WORK_SOURCE,
]);

const APP_WORK_SOURCE_LABELS = Object.freeze({
  ipc: 'IPC',
  chatStorage: 'Chat storage',
  provider: 'Provider',
  react: 'React',
  disk: 'Disk I/O',
  codeGraph: 'Code graph',
  retained: 'Retained worktrees',
});

const COUNT_METRIC_UNITS = new Set(['count', 'bytes', 'ratio']);

function metric(
  value,
  unit,
  description,
  minRegressionAbsolute,
  kind = 'time',
) {
  if (!Number.isFinite(value)) return null;
  if (kind === 'count' && !COUNT_METRIC_UNITS.has(unit)) {
    throw new Error(`Count metrics use the count or bytes unit, not ${unit}`);
  }
  return {
    value: roundMetric(value),
    unit,
    kind,
    direction: 'lower',
    description,
    ...(Number.isFinite(minRegressionAbsolute)
      ? { minRegressionAbsolute }
      : {}),
  };
}

export function parseWorkMetricKey(key) {
  const [scenario, namespace, ...rest] = String(key).split('.');
  if (!scenario || namespace !== 'work') return null;
  const taskKind = rest[0] === 'task' ? (rest[1] ?? null) : null;
  const [source, ...counter] = taskKind ? rest.slice(2) : rest;
  if (!WORK_METRIC_SOURCES.includes(source) || counter.length === 0) {
    return null;
  }
  return { scenario, taskKind, source, counter: counter.join('.') };
}

export function workMetricScope(key) {
  const parsed = parseWorkMetricKey(key);
  if (!parsed) return null;
  return parsed.taskKind === null
    ? `${parsed.scenario}.work.${parsed.source}`
    : `${parsed.scenario}.work.task.${parsed.taskKind}.${parsed.source}`;
}

function completedTasks(scenario) {
  return (scenario.tasks ?? []).filter((task) => task.status !== 'error');
}

export function collectedWorkScopes(scenario) {
  const scopes = new Set();
  if (!scenario?.work) return scopes;
  const completed = completedTasks(scenario);
  const kinds = new Set(completed.map((task) => task.kind));
  for (const source of WORK_METRIC_SOURCES) {
    if (!scenario.work[source]) continue;
    scopes.add(`${scenario.name}.work.${source}`);
    for (const kind of kinds) {
      const tasks = completed.filter((task) => task.kind === kind);
      if (tasks.every((task) => task.work?.[source])) {
        scopes.add(`${scenario.name}.work.task.${kind}.${source}`);
      }
    }
  }
  return scopes;
}

function workUnit(counter) {
  return /bytes$/i.test(counter) ? 'bytes' : 'count';
}

function describeWorkCounter(source, counter, scope) {
  if (source === 'chromium') return `Chromium ${counter} change ${scope}`;
  if (Object.hasOwn(APP_WORK_SOURCE_LABELS, source)) {
    return `${APP_WORK_SOURCE_LABELS[source]} ${counter} ${scope}`;
  }
  const [head, ...tail] = counter.split('.');
  if (head === 'counters') {
    return `Transcript counter ${tail.join('.')} change ${scope}`;
  }
  if (tail.length === 1 && tail[0] === 'count') {
    return `Transcript ${head} stage runs ${scope}`;
  }
  return `Transcript ${head} ${tail.slice(1).join('.')} work units ${scope}`;
}

function addWorkMetrics(metrics, prefix, source, counters, scope) {
  for (const counter of Object.keys(counters).sort()) {
    addMetric(
      metrics,
      `${prefix}.${source}.${counter}`,
      metric(
        counters[counter],
        workUnit(counter),
        describeWorkCounter(source, counter, scope),
        undefined,
        'count',
      ),
    );
  }
}

function workMetrics(scenario, metrics) {
  const work = scenario.work;
  if (!work) return;
  const prefix = `${scenario.name}.work`;
  const scopes = collectedWorkScopes(scenario);
  const completed = completedTasks(scenario);
  const kinds = [...new Set(completed.map((task) => task.kind))].sort();
  for (const source of WORK_METRIC_SOURCES) {
    if (source === SCALING_WORK_SOURCE || !work[source]) continue;
    addWorkMetrics(
      metrics,
      prefix,
      source,
      work[source],
      'over the measured window',
    );
    for (const kind of kinds) {
      if (!scopes.has(`${prefix}.task.${kind}.${source}`)) continue;
      const tasks = completed.filter((task) => task.kind === kind);
      const totals = Object.fromEntries(
        Object.keys(work[source]).map((counter) => [counter, 0]),
      );
      for (const task of tasks) {
        for (const [counter, value] of Object.entries(task.work[source])) {
          totals[counter] = (totals[counter] ?? 0) + value;
        }
      }
      addWorkMetrics(
        metrics,
        `${prefix}.task.${kind}`,
        source,
        totals,
        `summed over completed ${kind} tasks`,
      );
    }
  }
}

function addMetric(target, key, entry) {
  if (entry) target[key] = entry;
}

function diagnosticMetric(entry) {
  return entry ? { ...entry, diagnostic: true } : entry;
}

function taskMetrics(scenario, metrics) {
  const byKind = new Map();
  const diagnosticKinds = new Set();
  for (const task of scenario.tasks ?? []) {
    if (task.status !== 'ok') continue;
    const existing = byKind.get(task.kind) ?? [];
    existing.push(task.durationMs);
    byKind.set(task.kind, existing);
    if (task.diagnostic === true) diagnosticKinds.add(task.kind);
  }
  for (const [kind, durations] of byKind) {
    const summary = summarize(durations);
    const prefix = `${scenario.name}.task.${kind}`;
    const mark = diagnosticKinds.has(kind)
      ? diagnosticMetric
      : (entry) => entry;
    addMetric(
      metrics,
      `${prefix}.p50_ms`,
      mark(metric(summary.p50, 'ms', `${kind} median duration`)),
    );
    addMetric(
      metrics,
      `${prefix}.p95_ms`,
      mark(metric(summary.p95, 'ms', `${kind} p95 duration`)),
    );
    addMetric(
      metrics,
      `${prefix}.max_ms`,
      mark(metric(summary.max, 'ms', `${kind} maximum duration`)),
    );
  }

  const typingTimings = [
    ['keyboardDispatchMs', 'keyboard_dispatch', 'Keyboard dispatch burst', 20],
    ['textCommitMs', 'text_commit', 'Text-observed burst', 20],
    [
      'typingBurstMs',
      'burst_to_paint_confirmation',
      'Typing burst through paint confirmation',
      20,
    ],
    [
      'typingBurstMsPerCharacter',
      'burst_per_character',
      'Typing burst per character',
      0.5,
    ],
  ];
  for (const [
    field,
    suffix,
    description,
    minRegressionAbsolute,
  ] of typingTimings) {
    const values = (scenario.tasks ?? [])
      .filter((task) => task.status === 'ok')
      .map((task) => task[field])
      .filter(Number.isFinite);
    const summary = summarize(values);
    const unit = field.endsWith('PerCharacter') ? 'ms/character' : 'ms';
    addMetric(
      metrics,
      `${scenario.name}.typing.${suffix}.p50_${unit === 'ms' ? 'ms' : 'ms_per_character'}`,
      metric(summary.p50, unit, `${description} median`, minRegressionAbsolute),
    );
    addMetric(
      metrics,
      `${scenario.name}.typing.${suffix}.p95_${unit === 'ms' ? 'ms' : 'ms_per_character'}`,
      metric(summary.p95, unit, `${description} p95`, minRegressionAbsolute),
    );
    addMetric(
      metrics,
      `${scenario.name}.typing.${suffix}.max_${unit === 'ms' ? 'ms' : 'ms_per_character'}`,
      metric(
        summary.max,
        unit,
        `${description} maximum`,
        minRegressionAbsolute,
      ),
    );
  }
}

function timingMetrics(scenario, metrics) {
  for (const [group, values] of Object.entries(scenario.timings ?? {})) {
    for (const [name, value] of Object.entries(values ?? {})) {
      const unit = name.endsWith('_ms')
        ? 'ms'
        : name.endsWith('_mb')
          ? 'mb'
          : null;
      if (unit === null) continue;
      addMetric(
        metrics,
        `${scenario.name}.timing.${group}.${name}`,
        metric(value, unit, `${group} ${name.slice(0, -3).replace(/_/g, ' ')}`),
      );
    }
  }
}

export function scenarioRoutes(scenario) {
  return [
    ...new Set(
      (scenario.tasks ?? [])
        .filter((task) => task.diagnostic === true)
        .map((task) => task.kind),
    ),
  ]
    .sort()
    .join(',');
}

export function buildScenarioMetrics(scenario) {
  const metrics = {};
  const prefix = scenario.name;
  const routes = scenarioRoutes(scenario);
  const routed = (entry) =>
    entry && routes !== '' ? { ...entry, routes } : entry;
  addMetric(
    metrics,
    `${prefix}.wall_ms`,
    routed(metric(scenario.durationMs, 'ms', 'Complete scenario wall time')),
  );
  addMetric(
    metrics,
    `${prefix}.launch.first_window_ms`,
    metric(
      scenario.launch?.firstWindowMs,
      'ms',
      'Electron launch to first BrowserWindow',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.launch.shell_ms`,
    metric(
      scenario.launch?.shellReadyMs,
      'ms',
      'Electron launch to usable shell',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.launch.dom_content_loaded_ms`,
    metric(
      scenario.launch?.domContentLoadedMs,
      'ms',
      'Electron launch to renderer DOMContentLoaded',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.launch.composer_ready_ms`,
    metric(
      scenario.launch?.composerReadyMs,
      'ms',
      'Electron launch to the first visible startup composer',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.launch.first_input_ms`,
    metric(
      scenario.launch?.firstInputMs,
      'ms',
      'Electron launch to the first startup composer key dispatch',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.launch.shell_to_first_input_ms`,
    metric(
      scenario.launch?.firstInputRelativeToShellMs,
      'ms',
      'Usable shell to the first startup composer key dispatch',
    ),
  );
  addMetric(
    metrics,
    `${prefix}.quit.exit_ms`,
    routed(
      metric(
        scenario.quit?.exitMs,
        'ms',
        'App quit request to Electron main process exit',
      ),
    ),
  );
  taskMetrics(scenario, metrics);
  workMetrics(scenario, metrics);
  Object.assign(metrics, scalingRatioMetrics(scenario));
  timingMetrics(scenario, metrics);

  const summary = scenario.monitoring?.summary;
  if (!summary) return metrics;

  const summaryMetrics = [
    ['ipc.outer.p95_ms', summary.ipcOuterMs?.p95, 'ms', 'IPC heartbeat p95'],
    [
      'ipc.outer.max_ms',
      summary.ipcOuterMs?.max,
      'ms',
      'IPC heartbeat maximum',
    ],
    [
      'ipc.handler.p95_ms',
      summary.ipcHandlerMs?.p95,
      'ms',
      'Renderer-observed IPC handler p95',
    ],
    [
      'renderer.interval_delay.p95_ms',
      summary.rendererIntervalDelayMs?.p95,
      'ms',
      'Renderer timer delay p95',
    ],
    [
      'renderer.interval_delay.p99_ms',
      summary.rendererIntervalDelayMs?.p99,
      'ms',
      'Renderer timer delay p99',
    ],
    [
      'renderer.interval_delay.max_ms',
      summary.rendererIntervalDelayMs?.max,
      'ms',
      'Renderer timer delay maximum',
    ],
    [
      'renderer.frame_delay.p95_ms',
      summary.rendererFrameDelayMs?.p95,
      'ms',
      'Animation-frame delay p95',
    ],
    [
      'renderer.frame_delay.max_ms',
      summary.rendererFrameDelayMs?.max,
      'ms',
      'Animation-frame delay maximum',
    ],
    [
      'renderer.key_event_handler.p95_ms',
      summary.rendererKeyEventHandlerMs?.p95,
      'ms',
      'Keydown-through-keyup event sequence p95',
      1,
    ],
    [
      'renderer.key_event_handler.max_ms',
      summary.rendererKeyEventHandlerMs?.max,
      'ms',
      'Keydown-through-keyup event sequence maximum',
      1,
    ],
    [
      'renderer.key_to_next_frame.p95_ms',
      summary.rendererKeyToNextFrameMs?.p95,
      'ms',
      'Key event to next animation frame p95',
      5,
    ],
    [
      'renderer.key_to_next_frame.max_ms',
      summary.rendererKeyToNextFrameMs?.max,
      'ms',
      'Key event to next animation frame maximum',
      5,
    ],
    [
      'renderer.key_to_paint_confirmation.p95_ms',
      summary.rendererKeyToPaintConfirmationMs?.p95,
      'ms',
      'Key event to second-frame paint confirmation p95',
      5,
    ],
    [
      'renderer.key_to_paint_confirmation.max_ms',
      summary.rendererKeyToPaintConfirmationMs?.max,
      'ms',
      'Key event to second-frame paint confirmation maximum',
      5,
    ],
    [
      'renderer.long_tasks.count',
      summary.longTasks?.count,
      'count',
      'Renderer long-task count',
    ],
    [
      'renderer.long_tasks.max_ms',
      summary.longTasks?.max ?? 0,
      'ms',
      'Renderer longest long task',
    ],
    [
      'renderer.long_tasks.total_ms',
      summary.longTaskTotalMs,
      'ms',
      'Renderer total long-task time',
    ],
    [
      'renderer.js_heap.max_mb',
      summary.jsHeapUsedMb?.max,
      'mb',
      'Renderer maximum used JS heap',
    ],
    [
      'resources.working_set.max_mb',
      summary.totalWorkingSetMb?.max,
      'mb',
      'Maximum summed Electron process working set',
    ],
    [
      'resources.working_set.delta_mb',
      Math.max(0, summary.totalWorkingSetDeltaMb ?? 0),
      'mb',
      'Positive Electron process working-set delta',
    ],
    [
      'resources.cpu.p95_percent',
      summary.totalCpuPercent?.p95,
      'percent',
      'Summed Electron process CPU p95',
    ],
    [
      'resources.cpu.max_percent',
      summary.totalCpuPercent?.max,
      'percent',
      'Summed Electron process CPU maximum',
    ],
    [
      'resources.processes.max_count',
      summary.processCount?.max,
      'count',
      'Maximum Electron-associated process count',
    ],
  ];
  for (const [
    suffix,
    value,
    unit,
    description,
    minRegressionAbsolute,
  ] of summaryMetrics) {
    const entry = metric(value, unit, description, minRegressionAbsolute);
    addMetric(
      metrics,
      `${prefix}.${suffix}`,
      suffix.startsWith('renderer.key_') ? entry : routed(entry),
    );
  }
  return metrics;
}

export const INTERLEAVED_PAIR_CHILD_ENV = 'CANOPY_PERF_INTERLEAVED_PAIR_CHILD';

export function delegationSampleSucceeded(scenario) {
  if (
    scenario.error != null ||
    scenario.cleanupError != null ||
    scenario.cleanupConfirmed !== true ||
    scenario.counters?.workloadVersion !==
      DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION
  )
    return false;
  if (scenario.status === 'ok') return scenario.responsiveness?.passed === true;
  if (scenario.status !== 'unresponsive') return false;
  const { passed, violations } = scenario.responsiveness ?? {};
  if (passed !== false || !Array.isArray(violations)) return false;
  const summary = scenario.monitoring?.summary;
  const timing = scenario.timings?.delegation_history;
  try {
    assertValidMonitoring(summary);
    return (
      violations.length > 0 &&
      Number.isFinite(scenario.launch?.shellReadyMs) &&
      Number.isFinite(timing?.repair_completed_ms) &&
      Number.isFinite(timing?.repair_pass_ms) &&
      summary.ipcSamplesMissing === false &&
      summary.ipcErrorCount === 0 &&
      summary.ipcTimeoutCount === 0 &&
      smokeWorkloadCompleted(scenario) &&
      scenario.responsiveness.violations.every((entry) => entry.unit === 'ms')
    );
  } catch {
    return false;
  }
}

export function performanceRunSucceeded(
  result,
  { allowUnresponsiveDelegation = false } = {},
) {
  if (usesLocalSmokePolicy(result))
    return assessSmokeRun(result).localCheckPassed;
  const delegationTimingOnly =
    allowUnresponsiveDelegation === true &&
    result.scenarios?.length === 1 &&
    result.benchmarkKind === 'release-like' &&
    result.environment?.platform === 'linux' &&
    result.environment?.windowVisible === false;
  return (
    (result.scenarios ?? []).every((scenario) =>
      delegationTimingOnly && scenario.name === 'delegation-heavy-history'
        ? delegationSampleSucceeded(scenario)
        : scenario.status === 'ok',
    ) && result.workRatchet?.passed !== false
  );
}

export const COMPARABLE_SAMPLE_STATUSES = Object.freeze(['ok', 'unresponsive']);

export function scenarioWorkloadVersion(scenario) {
  return scenario.workloadVersion ?? scenario.counters?.workloadVersion ?? 1;
}

export function scenarioWorkloadIdentity(scenario) {
  const routes = scenarioRoutes(scenario);
  return `v${scenarioWorkloadVersion(scenario)}${routes === '' ? '' : `+${routes}`}`;
}

export function isRepeatedResult(result) {
  return Number.isInteger(result?.repeat?.count) && result.repeat.count > 1;
}

export function sampleIsComparable(result, scenarioName, sampleIndex) {
  const records = (result.scenarios ?? []).filter(
    (scenario) =>
      scenario.name === scenarioName && (scenario.sample ?? 0) === sampleIndex,
  );
  return (
    records.length > 0 &&
    records.every((scenario) =>
      COMPARABLE_SAMPLE_STATUSES.includes(scenario.status),
    )
  );
}

export function aggregateSampleMetrics(result, sampleMetrics) {
  const count = result.repeat?.count ?? sampleMetrics.length;
  const keys = new Set(
    sampleMetrics.flatMap((metrics) => Object.keys(metrics ?? {})),
  );
  const aggregated = {};
  for (const key of keys) {
    const entries = Array.from(
      { length: count },
      (_, index) => sampleMetrics[index]?.[key] ?? null,
    );
    const samples = entries.map((entry) =>
      Number.isFinite(entry?.value) ? entry.value : null,
    );
    const scenarioName = key.split('.')[0];
    const comparable = samples.filter(
      (value, index) =>
        value !== null && sampleIsComparable(result, scenarioName, index),
    );
    if (samples.every((value) => value === null)) continue;
    const comparableEntries = entries.filter(
      (entry, index) =>
        Number.isFinite(entry?.value) &&
        sampleIsComparable(result, scenarioName, index),
    );
    const { routes: firstRoutes, ...template } = entries.find(Boolean);
    const routeSet = new Set(
      comparableEntries.map((entry) => entry.routes ?? ''),
    );
    const routes = routeSet.size === 1 ? [...routeSet][0] : (firstRoutes ?? '');
    aggregated[key] = {
      ...template,
      ...(routeSet.size > 1
        ? { routesMixed: true }
        : routes !== ''
          ? { routes }
          : {}),
      value:
        comparable.length > 0 ? roundMetric(percentile(comparable, 0.5)) : null,
      samples,
    };
  }
  return aggregated;
}

function applyTaskPressSplit(scenario) {
  delete scenario.taskPressSplit;
  const renderer = scenario.monitoring?.raw?.renderer;
  if (!Array.isArray(renderer?.inputEvents)) return;
  if (
    Number.isFinite(renderer.inputEventsDropped) &&
    renderer.inputEventsDropped > 0
  )
    return;
  const pointerDowns = renderer.inputEvents
    .filter((e) => e?.type === 'pointerdown' && Number.isFinite(e.eventAtMs))
    .map((e) => e.eventAtMs)
    .sort((left, right) => left - right);
  if (pointerDowns.length === 0) return;
  const byKind = new Map();
  for (const task of scenario.tasks ?? []) {
    const start = task.rendererStart?.atMs;
    const end = task.rendererEnd?.atMs;
    if (
      task.status !== 'ok' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end < start
    )
      continue;
    const origins = [
      renderer.timeOrigin,
      task.rendererStart?.timeOrigin,
      task.rendererEnd?.timeOrigin,
    ].filter(Number.isFinite);
    if (new Set(origins).size > 1) continue;
    if (!byKind.has(task.kind)) {
      byKind.set(task.kind, { pre: [], post: [], zero: 0, multiple: 0 });
    }
    const bucket = byKind.get(task.kind);
    const presses = pointerDowns.filter((at) => at >= start && at <= end);
    if (presses.length === 0) bucket.zero += 1;
    else {
      bucket.pre.push(presses[0] - start);
      bucket.post.push(end - presses[0]);
      if (presses.length > 1) bucket.multiple += 1;
    }
  }
  const split = {};
  for (const [kind, bucket] of byKind) {
    if (bucket.pre.length === 0) continue;
    const [pre_press, post_press] = [bucket.pre, bucket.post].map((values) => {
      const { p50, p95, max } = summarize(values);
      return {
        p50_ms: roundMetric(p50),
        p95_ms: roundMetric(p95),
        max_ms: roundMetric(max),
      };
    });
    split[kind] = {
      pre_press,
      post_press,
      zero_press_windows: bucket.zero,
      multiple_press_windows: bucket.multiple,
    };
  }
  if (Object.keys(split).length > 0) scenario.taskPressSplit = split;
}

export function finalizeResult(result) {
  const repeated = isRepeatedResult(result);
  const metrics = {};
  const sampleMetrics = [];
  for (const scenario of result.scenarios) {
    applyScalingRatios(scenario);
    applyTaskPressSplit(scenario);
    const scenarioMetrics = buildScenarioMetrics(scenario);
    if (repeated) {
      const index = scenario.sample ?? 0;
      sampleMetrics[index] = Object.assign(
        sampleMetrics[index] ?? {},
        scenarioMetrics,
      );
    } else {
      Object.assign(metrics, scenarioMetrics);
    }
    if (scenario.monitoring?.summary) {
      scenario.monitoring.summary = Object.fromEntries(
        Object.entries(scenario.monitoring.summary).map(([key, value]) => [
          key,
          value && typeof value === 'object' && 'count' in value
            ? roundSummary(value)
            : typeof value === 'number'
              ? roundMetric(value)
              : value,
        ]),
      );
    }
    scenario.durationMs = roundMetric(scenario.durationMs);
    for (const task of scenario.tasks ?? []) {
      task.durationMs = roundMetric(task.durationMs);
    }
  }
  result.metrics = repeated
    ? aggregateSampleMetrics(result, sampleMetrics)
    : metrics;
  if (usesLocalSmokePolicy(result)) result.acceptance = assessSmokeRun(result);
  return result;
}
