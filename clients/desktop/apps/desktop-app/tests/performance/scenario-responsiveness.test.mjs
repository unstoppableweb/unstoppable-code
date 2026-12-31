import assert from 'node:assert/strict';
import test from 'node:test';
import { RESPONSIVENESS_THRESHOLDS } from './profiles.mjs';
import {
  assessResponsiveness,
  SCENARIO_FRAME_DELAY_CEILING_MS,
  SCENARIO_LONG_TASK_CEILING_MS,
  SCENARIO_RESPONSIVENESS_THRESHOLDS,
  scenarioResponsivenessThresholds,
} from './responsiveness.mjs';

const SCENARIO = 'cloud-cowork-first-open';

// Worst animation-frame delay of every measured sample of the scenario, both
// sides, from the matched E2E-build pairs on the hosted macOS runner.
const MEASURED_FRAME_DELAY_MAX_MS = Object.freeze([
  // Pair 1, run 43580874538: baseline, then candidate.
  166.6, 180.6, 149.0, 116.7, 167.9, 250.0, 166.6, 165.4, 216.6, 151.2, 216.5,
  236.2, 166.6, 150.0,
  // Pair 2, run 43582613105: baseline, then candidate.
  150.1, 151.8, 133.7, 132.5, 233.3, 133.1, 233.3, 115.9, 233.7, 167.3, 184.9,
  251.5, 133.2, 236.5,
]);

function frameDelayOnly(maxMs) {
  return { rendererFrameDelayMs: { max: maxMs } };
}

function frameDelayVerdict(maxMs, thresholds) {
  return assessResponsiveness(frameDelayOnly(maxMs), thresholds);
}

test('measured first-open samples fail the default frame-delay budget', () => {
  for (const maxMs of MEASURED_FRAME_DELAY_MAX_MS)
    assert.equal(
      frameDelayVerdict(maxMs, RESPONSIVENESS_THRESHOLDS).passed,
      false,
      `${maxMs} ms`,
    );
});

test('measured first-open samples pass the scenario frame-delay budget', () => {
  const thresholds = scenarioResponsivenessThresholds(
    SCENARIO,
    RESPONSIVENESS_THRESHOLDS,
  );
  for (const maxMs of MEASURED_FRAME_DELAY_MAX_MS)
    assert.equal(
      frameDelayVerdict(maxMs, thresholds).passed,
      true,
      `${maxMs} ms`,
    );
});

test('a first-open frame stall past the scenario budget is unresponsive', () => {
  const thresholds = scenarioResponsivenessThresholds(
    SCENARIO,
    RESPONSIVENESS_THRESHOLDS,
  );
  const overBudget = frameDelayVerdict(
    thresholds.rendererFrameDelayMaxMs + 1,
    thresholds,
  );
  assert.equal(overBudget.passed, false);
  assert.deepEqual(
    overBudget.violations.map((violation) => violation.metric),
    ['renderer.frame_delay.max_ms'],
  );
  const hung = frameDelayVerdict(
    SCENARIO_FRAME_DELAY_CEILING_MS + 200,
    thresholds,
  );
  assert.equal(hung.passed, false);
});

test('the scenario budget relaxes only the frame delay', () => {
  const thresholds = scenarioResponsivenessThresholds(
    SCENARIO,
    RESPONSIVENESS_THRESHOLDS,
  );
  for (const [key, value] of Object.entries(RESPONSIVENESS_THRESHOLDS))
    if (key !== 'rendererFrameDelayMaxMs')
      assert.equal(thresholds[key], value, key);
  assert.ok(
    thresholds.rendererFrameDelayMaxMs <= SCENARIO_FRAME_DELAY_CEILING_MS,
  );
});

test('every other scenario, and a release-like run, keep the defaults', () => {
  assert.deepEqual(Object.keys(SCENARIO_RESPONSIVENESS_THRESHOLDS), [SCENARIO]);
  for (const name of ['startup-settle', 'sidebar-reorder', 'chat-switch'])
    assert.equal(
      scenarioResponsivenessThresholds(name, RESPONSIVENESS_THRESHOLDS),
      RESPONSIVENESS_THRESHOLDS,
      name,
    );
  assert.equal(
    scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
      releaseLike: true,
    }),
    RESPONSIVENESS_THRESHOLDS,
  );
});

test('a scenario budget past the hard ceiling or for another check is refused', () => {
  assert.throws(
    () =>
      scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
        overrides: {
          [SCENARIO]: {
            rendererFrameDelayMaxMs: SCENARIO_FRAME_DELAY_CEILING_MS + 1,
          },
        },
      }),
    /ceiling/,
  );
  assert.throws(
    () =>
      scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
        overrides: { [SCENARIO]: { ipcOuterMaxMs: 300 } },
      }),
    /only the frame-delay and long-task/,
  );
  assert.throws(
    () =>
      scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
        overrides: {
          [SCENARIO]: { rendererFrameDelayMaxMs: 380, ipcOuterMaxMs: 300 },
        },
      }),
    /only the frame-delay and long-task/,
  );
  assert.throws(
    () =>
      scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
        overrides: { [SCENARIO]: {} },
      }),
    /only the frame-delay and long-task/,
  );
  assert.throws(
    () =>
      scenarioResponsivenessThresholds(SCENARIO, RESPONSIVENESS_THRESHOLDS, {
        overrides: { [SCENARIO]: { rendererFrameDelayMaxMs: 50 } },
      }),
    /below the default/,
  );
});

// A scenario that sets a long-task budget; the long-task rows use it through
// the overrides option, so they do not depend on the measured scenarios.
const LONG_TASK_SCENARIO = 'long-task-probe';

function longTaskThresholds(budget) {
  return scenarioResponsivenessThresholds(
    LONG_TASK_SCENARIO,
    RESPONSIVENESS_THRESHOLDS,
    { overrides: { [LONG_TASK_SCENARIO]: budget } },
  );
}

function longTaskVerdict(maxMs, thresholds) {
  return assessResponsiveness({ longTasks: { max: maxMs } }, thresholds);
}

test('a scenario long-task budget relaxes only the long task', () => {
  const thresholds = longTaskThresholds({ rendererLongTaskMaxMs: 240 });
  assert.equal(thresholds.rendererLongTaskMaxMs, 240);
  for (const [key, value] of Object.entries(RESPONSIVENESS_THRESHOLDS))
    if (key !== 'rendererLongTaskMaxMs')
      assert.equal(thresholds[key], value, key);
  assert.equal(longTaskVerdict(240, thresholds).passed, true);
  const overBudget = longTaskVerdict(241, thresholds);
  assert.equal(overBudget.passed, false);
  assert.deepEqual(
    overBudget.violations.map((violation) => violation.metric),
    ['renderer.long_tasks.max_ms'],
  );
  assert.equal(
    longTaskVerdict(241, RESPONSIVENESS_THRESHOLDS).passed,
    false,
    'the default still fails the same task',
  );
});

test('a scenario may set both budgets, each under its own ceiling', () => {
  const thresholds = longTaskThresholds({
    rendererFrameDelayMaxMs: 250,
    rendererLongTaskMaxMs: 240,
  });
  assert.equal(thresholds.rendererFrameDelayMaxMs, 250);
  assert.equal(thresholds.rendererLongTaskMaxMs, 240);
  assert.deepEqual(
    assessResponsiveness(
      { rendererFrameDelayMs: { max: 251 }, longTasks: { max: 241 } },
      thresholds,
    ).violations.map((violation) => violation.metric),
    ['renderer.frame_delay.max_ms', 'renderer.long_tasks.max_ms'],
  );
});

test('no scenario long-task budget can pass the fixed 250 ms ceiling', () => {
  assert.equal(SCENARIO_LONG_TASK_CEILING_MS, 250);
  const atCeiling = longTaskThresholds({
    rendererLongTaskMaxMs: SCENARIO_LONG_TASK_CEILING_MS,
  });
  assert.equal(
    longTaskVerdict(SCENARIO_LONG_TASK_CEILING_MS, atCeiling).passed,
    true,
  );
  assert.equal(
    longTaskVerdict(SCENARIO_LONG_TASK_CEILING_MS + 1, atCeiling).passed,
    false,
  );
  assert.throws(
    () =>
      longTaskThresholds({
        rendererLongTaskMaxMs: SCENARIO_LONG_TASK_CEILING_MS + 1,
      }),
    /long-task budget 251 ms is past the 250 ms ceiling/,
  );
  // A high frame-delay budget does not lift the long-task ceiling.
  assert.throws(
    () =>
      longTaskThresholds({
        rendererFrameDelayMaxMs: SCENARIO_FRAME_DELAY_CEILING_MS,
        rendererLongTaskMaxMs: SCENARIO_LONG_TASK_CEILING_MS + 1,
      }),
    /long-task budget 251 ms is past the 250 ms ceiling/,
  );
  assert.throws(
    () =>
      longTaskThresholds({ rendererLongTaskMaxMs: Number.POSITIVE_INFINITY }),
    /long-task budget Infinity is not a finite number/,
  );
});

test('a scenario long-task budget below the default or not a number is refused', () => {
  assert.throws(
    () => longTaskThresholds({ rendererLongTaskMaxMs: 50 }),
    /long-task budget 50 ms is below the default/,
  );
  for (const budgetMs of [Number.NaN, '240', null])
    assert.throws(
      () => longTaskThresholds({ rendererLongTaskMaxMs: budgetMs }),
      /long-task budget .* is not a finite number/,
      String(budgetMs),
    );
});

test('a release-like run keeps the default long-task budget', () => {
  assert.equal(
    scenarioResponsivenessThresholds(
      LONG_TASK_SCENARIO,
      RESPONSIVENESS_THRESHOLDS,
      {
        releaseLike: true,
        overrides: { [LONG_TASK_SCENARIO]: { rendererLongTaskMaxMs: 240 } },
      },
    ),
    RESPONSIVENESS_THRESHOLDS,
  );
});
