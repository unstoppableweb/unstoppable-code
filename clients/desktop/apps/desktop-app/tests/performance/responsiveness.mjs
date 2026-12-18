/**
 * No scenario's frame-delay liveness budget may exceed this. A renderer that
 * holds a frame for a second is hung whatever the scenario, so its samples
 * stay unresponsive.
 */
export const SCENARIO_FRAME_DELAY_CEILING_MS = 1_000;

/**
 * No scenario's long-task liveness budget may exceed this. The bound is fixed
 * and tighter than the frame-delay ceiling, so no scenario can turn the
 * long-task check off: a renderer task above it is unresponsive in every
 * scenario.
 */
export const SCENARIO_LONG_TASK_CEILING_MS = 250;

/**
 * The checks a scenario may relax, each with its hard ceiling. A scenario
 * budget is the worst measured baseline sample plus 50% headroom, rounded up
 * to the next 10 ms. These are liveness gates, not performance budgets.
 */
const SCENARIO_BUDGET_CEILINGS_MS = Object.freeze({
  rendererFrameDelayMaxMs: SCENARIO_FRAME_DELAY_CEILING_MS,
  rendererLongTaskMaxMs: SCENARIO_LONG_TASK_CEILING_MS,
});

const SCENARIO_BUDGET_LABELS = Object.freeze({
  rendererFrameDelayMaxMs: 'frame-delay',
  rendererLongTaskMaxMs: 'long-task',
});

/** Liveness budgets of the scenarios that measured above the default. */
export const SCENARIO_RESPONSIVENESS_THRESHOLDS = Object.freeze({
  // Measured on the hosted macOS runner in two matched E2E-build pairs, 28
  // samples (runs 43580874538 and 43582613105). Every sample's worst frame
  // delay sat between 115.9 and 251.5 ms, with a median of 166.6 ms (ten
  // 60 Hz frames), on unchanged and changed builds alike. The budget is the
  // worst sample plus 50% headroom (377 ms), rounded up to the next 10 ms (380 ms).
  'cloud-cowork-first-open': Object.freeze({ rendererFrameDelayMaxMs: 380 }),
});

/**
 * The liveness thresholds for one scenario's samples: the profile's defaults,
 * with the scenario's own frame-delay and long-task budgets on E2E builds when
 * it has them.
 */
export function scenarioResponsivenessThresholds(
  name,
  defaults,
  { releaseLike = false, overrides = SCENARIO_RESPONSIVENESS_THRESHOLDS } = {},
) {
  const scenario = overrides[name];
  if (releaseLike || !scenario) return defaults;
  const keys = Object.keys(scenario);
  if (
    keys.length === 0 ||
    keys.some((key) => !Object.hasOwn(SCENARIO_BUDGET_CEILINGS_MS, key))
  )
    throw new Error(
      `${name}: a scenario may set only the frame-delay and long-task liveness budgets`,
    );
  const budgets = {};
  for (const key of keys) {
    const label = SCENARIO_BUDGET_LABELS[key];
    const ceilingMs = SCENARIO_BUDGET_CEILINGS_MS[key];
    const budgetMs = scenario[key];
    if (!Number.isFinite(budgetMs))
      throw new Error(
        `${name}: ${label} budget ${budgetMs} is not a finite number`,
      );
    if (budgetMs < defaults[key])
      throw new Error(
        `${name}: ${label} budget ${budgetMs} ms is below the default`,
      );
    if (budgetMs > ceilingMs)
      throw new Error(
        `${name}: ${label} budget ${budgetMs} ms is past the ${ceilingMs} ms ceiling`,
      );
    budgets[key] = budgetMs;
  }
  return Object.freeze({ ...defaults, ...budgets });
}

function violation(metric, value, budgetMs, description, toleranceMs = 0) {
  if (!Number.isFinite(value) || value <= budgetMs + toleranceMs) return null;
  return { metric, value, budgetMs, unit: 'ms', description };
}

function countViolation(metric, value, description) {
  if (!Number.isInteger(value) || value <= 0) return null;
  return { metric, value, budgetMs: 0, unit: 'count', description };
}

function taskViolations(tasks) {
  return tasks
    .filter(
      (task) =>
        Number.isFinite(task.responsivenessBudgetMs) &&
        task.durationMs > task.responsivenessBudgetMs,
    )
    .map((task) => ({
      metric: `task.${task.kind}.duration_ms`,
      value: task.durationMs,
      budgetMs: task.responsivenessBudgetMs,
      unit: 'ms',
      description: `${task.kind} exceeded its responsiveness liveness budget`,
    }));
}

export function assessResponsiveness(summary, thresholds, tasks = []) {
  const candidates = [
    violation(
      'renderer.frame_delay.max_ms',
      summary.rendererFrameDelayMs?.max,
      thresholds.rendererFrameDelayMaxMs,
      'Worst animation-frame delay indicates a visible freeze',
      // Renderer performance timestamps are exposed at 0.1 ms resolution.
      // Subtracting the fractional 60 Hz frame interval can therefore turn a
      // displayed 100.0 ms delay into 100.033 ms. Half a timestamp quantum
      // prevents that arithmetic artifact from flipping the verdict while a
      // measurable 100.1 ms delay still fails.
      0.05,
    ),
    violation(
      'renderer.key_to_paint_confirmation.p95_ms',
      summary.rendererKeyToPaintConfirmationMs?.p95,
      thresholds.rendererKeyToPaintConfirmationP95Ms,
      'Key-to-paint-confirmation p95 indicates delayed typing feedback',
    ),
    violation(
      'renderer.key_to_paint_confirmation.max_ms',
      summary.rendererKeyToPaintConfirmationMs?.max,
      thresholds.rendererKeyToPaintConfirmationMaxMs,
      'Worst key-to-paint-confirmation delay indicates an input freeze',
    ),
    violation(
      'renderer.long_tasks.max_ms',
      summary.longTasks?.max,
      thresholds.rendererLongTaskMaxMs,
      'Worst renderer long task exceeds the responsiveness ceiling',
    ),
    violation(
      'ipc.outer.max_ms',
      summary.ipcOuterMs?.max,
      thresholds.ipcOuterMaxMs,
      'Worst renderer-to-main heartbeat indicates main/renderer contention',
    ),
    countViolation(
      'ipc.error_count',
      summary.ipcErrorCount,
      'A renderer-to-main heartbeat failed',
    ),
    countViolation(
      'ipc.samples_missing',
      Number(summary.ipcSamplesMissing === true),
      'No renderer-to-main heartbeat was recorded',
    ),
    ...taskViolations(tasks),
  ].filter(Boolean);

  return {
    passed: candidates.length === 0,
    thresholds,
    violations: candidates,
  };
}
