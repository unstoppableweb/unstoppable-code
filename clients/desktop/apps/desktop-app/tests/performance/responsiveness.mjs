export const SCENARIO_FRAME_DELAY_CEILING_MS = 1_000;

export const SCENARIO_LONG_TASK_CEILING_MS = 250;

const SCENARIO_BUDGET_CEILINGS_MS = Object.freeze({
  rendererFrameDelayMaxMs: SCENARIO_FRAME_DELAY_CEILING_MS,
  rendererLongTaskMaxMs: SCENARIO_LONG_TASK_CEILING_MS,
});

const SCENARIO_BUDGET_LABELS = Object.freeze({
  rendererFrameDelayMaxMs: 'frame-delay',
  rendererLongTaskMaxMs: 'long-task',
});

export const SCENARIO_RESPONSIVENESS_THRESHOLDS = Object.freeze({
  'cloud-cowork-first-open': Object.freeze({ rendererFrameDelayMaxMs: 380 }),
});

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
