import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';

/*
 * The workflow Designer over a large workflow (CAN-4224).
 *
 * Opt-in. One user workflow of `workflowDesignerJobs` jobs in a chain, each
 * of WORKFLOW_DESIGNER_STEPS_PER_JOB steps: 400 steps at smoke size, and at
 * baseline 4,000, the most the Designer projects before it shows a workflow
 * as one "too large" group. The
 * workflow opens on its Definition tab and switches to YAML outside the
 * measured window. The window then switches back to the Designer and ends
 * when every step is drawn:
 *
 * - `workflow-designer-tree` draws the canvas (one card per step), the
 *   Designer's default view. Builds from before the Tree | List toggle draw
 *   the same canvas, so a baseline and a candidate time the same work.
 * - `workflow-designer-list` draws the List outline (one row per step). It
 *   picks List before the window, so it needs a build with the toggle.
 *
 * The harness's own monitor reports frames, long tasks and memory for the
 * window; this scenario adds the open task, a settle task that waits for
 * the Designer to stop changing, and a `switching` frame window.
 * Seeding writes the workflow store's on-disk files, not either build's API.
 */

export const WORKFLOW_DESIGNER_STEPS_PER_JOB = 10;
const WORKFLOW_ID = 'perfwfd0-0000-4000-8000-000000000001';
const WORKFLOW_NAME = 'Perf designer';
const STAMP = '2026-11-30T00:00:00.000Z';
const OPEN_TIMEOUT_MS = 180_000;
const SETTLE_QUIET_MS = 600;
// Phase 04's stored Designer view choice (renderer localStorage).
const DESIGNER_VIEW_STORAGE_PREFIX = 'canopy.workflows.designerView.v1:';
// A Definition pane of about 880 px fits either view. It is under Tree's
// 1000 px drill-in boundary and over List's 760 px boundary.
const DESIGNER_VIEWPORT = Object.freeze({ width: 1900, height: 900 });
const SETTLE_TIMEOUT_MS = 60_000;
const CARD = '[data-testid="workflow-designer-card"]';
const OUTLINE_STEP_ROW = '[data-testid^="workflow-designer-outline-row-card-"]';
const LIBRARY_ROW = `[data-testid="workflows-library-row"][data-row-key="pipeline:user:${WORKFLOW_ID}"]`;

function jobKey(index) {
  // Job IDs allow letters, digits and underscores only.
  return `job_${String(index).padStart(3, '0')}`;
}

function workflowYaml(jobs) {
  const lines = [`name: ${WORKFLOW_NAME}`, 'on: dispatch', 'jobs:'];
  for (let job = 0; job < jobs; job += 1) {
    lines.push(`  ${jobKey(job)}:`, `    name: Stage ${String(job + 1)}`);
    if (job > 0) lines.push(`    needs: [${jobKey(job - 1)}]`);
    lines.push('    steps:');
    for (let step = 0; step < WORKFLOW_DESIGNER_STEPS_PER_JOB; step += 1) {
      lines.push(
        `      - id: s${String(step + 1)}`,
        `        name: Stage ${String(job + 1)} step ${String(step + 1)}`,
        `        run: echo ${String(job + 1)}-${String(step + 1)}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** One user workflow: its YAML document and `pipelines/index.json` entry. */
export function prepareWorkflowDesigner(userDataDir, config) {
  const jobs = config.workflowDesignerJobs;
  // 400 jobs is the Designer's cap; past it the stack is one group.
  if (!Number.isInteger(jobs) || jobs <= 0 || jobs > 400)
    throw new Error(
      `workflowDesignerJobs must be an integer from 1 to 400, got ${jobs}`,
    );
  const steps = jobs * WORKFLOW_DESIGNER_STEPS_PER_JOB;
  const pipelinesDir = path.join(userDataDir, 'pipelines');
  mkdirSync(pipelinesDir, { recursive: true });
  const filename = `${WORKFLOW_ID}.yaml`;
  writeFileSync(path.join(pipelinesDir, filename), workflowYaml(jobs), 'utf8');
  writeJson(path.join(pipelinesDir, 'index.json'), {
    version: 1,
    pipelines: [
      {
        id: WORKFLOW_ID,
        name: WORKFLOW_NAME,
        filename,
        description: '',
        icon: '',
        createdAt: STAMP,
        updatedAt: STAMP,
        revision: 1,
        triggerTypes: ['dispatch'],
        stepCount: steps,
        scopes: ['global'],
      },
    ],
  });
  writeJson(path.join(userDataDir, 'preferences.json'), {
    version: 1,
    preferences: { onboardingCompleted: ['v1'] },
  });
  return { jobs, steps };
}

/**
 * Not timed: the workflow open on its Definition tab, in the given Designer
 * view, then switched to YAML so the measured switch draws the Designer anew.
 */
/**
 * Stores a Designer view choice for the fixture workflow, so it opens in that
 * view whatever the pane width. Builds before phase 04 ignore it.
 */
function seedDesignerView(page, view) {
  return page.evaluate(
    ({ key, value }) => window.localStorage.setItem(key, value),
    {
      key: `${DESIGNER_VIEW_STORAGE_PREFIX}user:${WORKFLOW_ID}`,
      value: JSON.stringify({ version: 1, view }),
    },
  );
}

async function openWorkflowInYaml(page, openPipelinesPage, view, steps) {
  await page.setViewportSize(DESIGNER_VIEWPORT);
  // A List picked in an earlier sample is remembered per workflow; seeding
  // Tree keeps the same Tree-first warm-up on every sample and build.
  await seedDesignerView(page, 'tree');
  await openPipelinesPage(page);
  const row = page.locator(
    `[data-testid="workflows-library-row"][data-row-key="pipeline:user:${WORKFLOW_ID}"]`,
  );
  await row.waitFor({ state: 'visible', timeout: 30_000 });
  await row.getByTestId('workflows-library-name').click();
  const shell = page.getByTestId('workflow-edit-shell');
  await shell.waitFor({ state: 'visible', timeout: 30_000 });
  const designer = shell.getByTestId('pipeline-mode-designer');
  if ((await designer.getAttribute('aria-pressed')) !== 'true')
    await designer.click();
  await expect(shell.locator(CARD)).toHaveCount(steps, {
    timeout: OPEN_TIMEOUT_MS,
  });
  if (view === 'list') {
    const list = shell.getByTestId('workflow-designer-view-list');
    if ((await list.count()) === 0)
      throw new Error(
        'workflow-designer-list needs a build with the Designer Tree | List toggle',
      );
    await list.click();
    await expect(shell.locator(OUTLINE_STEP_ROW)).toHaveCount(steps, {
      timeout: OPEN_TIMEOUT_MS,
    });
  }
  await shell.getByTestId('pipeline-mode-raw').click();
  await expect(shell.locator(`${CARD}, ${OUTLINE_STEP_ROW}`)).toHaveCount(0, {
    timeout: 30_000,
  });
}

/** Resolves once the edit shell has gone SETTLE_QUIET_MS without a change. */
function waitUntilQuiet(page) {
  return page.evaluate(
    ({ quietMs, timeoutMs }) =>
      new Promise((resolve, reject) => {
        const shell = document.querySelector(
          '[data-testid="workflow-edit-shell"]',
        );
        if (!shell) {
          reject(new Error('workflow-designer: the edit shell went away'));
          return;
        }
        let quiet;
        const done = (error) => {
          observer.disconnect();
          clearTimeout(quiet);
          clearTimeout(limit);
          if (error) reject(error);
          else resolve();
        };
        const observer = new MutationObserver(() => {
          clearTimeout(quiet);
          quiet = setTimeout(() => done(), quietMs);
        });
        observer.observe(shell, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        quiet = setTimeout(() => done(), quietMs);
        const limit = setTimeout(
          () =>
            done(new Error('workflow-designer: the Designer never settled')),
          timeoutMs,
        );
      }),
    { quietMs: SETTLE_QUIET_MS, timeoutMs: SETTLE_TIMEOUT_MS },
  );
}

/**
 * Definitions with the harness helpers injected, so this file never imports
 * `scenarios.mjs`, which imports it.
 */
export function workflowDesignerScenarios({
  recordTask,
  recordFrameWindow,
  openPipelinesPage,
}) {
  const directScenario = (view) => ({
    prepare: prepareWorkflowDesigner,
    beforeCapture: async ({ page }) => {
      await page.setViewportSize(DESIGNER_VIEWPORT);
      await seedDesignerView(page, view);
      await openPipelinesPage(page);
      await page
        .locator(LIBRARY_ROW)
        .waitFor({ state: 'visible', timeout: 30_000 });
    },
    run: async ({ page, tasks, fixture }) => {
      const shell = page.getByTestId('workflow-edit-shell');
      const drawn = shell.locator(view === 'list' ? OUTLINE_STEP_ROW : CARD);
      const kind = `workflow_designer_open_direct_${view}`;
      await recordFrameWindow(
        tasks,
        'switching',
        `designer-direct-${view}`,
        () =>
          recordTask(tasks, kind, async () => {
            await page
              .locator(LIBRARY_ROW)
              .getByTestId('workflows-library-name')
              .click();
            await expect(drawn).toHaveCount(fixture.steps, {
              timeout: OPEN_TIMEOUT_MS,
            });
          }),
      );
      await recordTask(tasks, `workflow_designer_direct_settle_${view}`, () =>
        waitUntilQuiet(page),
      );
      return {
        workflowDesignerJobs: fixture.jobs,
        workflowDesignerSteps: fixture.steps,
      };
    },
  });
  const scenario = (view) => ({
    prepare: prepareWorkflowDesigner,
    beforeCapture: ({ page, fixture }) =>
      openWorkflowInYaml(page, openPipelinesPage, view, fixture.steps),
    run: async ({ page, tasks, fixture }) => {
      const shell = page.getByTestId('workflow-edit-shell');
      const drawn = shell.locator(view === 'list' ? OUTLINE_STEP_ROW : CARD);
      const kind = `workflow_designer_open_${view}`;
      await recordFrameWindow(tasks, 'switching', `designer-${view}`, () =>
        recordTask(tasks, kind, async () => {
          await shell.getByTestId('pipeline-mode-designer').click();
          await expect(drawn).toHaveCount(fixture.steps, {
            timeout: OPEN_TIMEOUT_MS,
          });
        }),
      );
      // Inside the measured window, so work after the last row lands in it
      // and the resource monitor samples a short open at least twice.
      await recordTask(tasks, `workflow_designer_settle_${view}`, () =>
        waitUntilQuiet(page),
      );
      const opened = tasks.findLast((task) => task.kind === kind);
      return {
        workflowDesignerJobs: fixture.jobs,
        workflowDesignerSteps: fixture.steps,
        workflowDesignerOpenMs: Math.round(opened?.durationMs ?? 0),
      };
    },
  });
  return {
    'workflow-designer-tree': scenario('tree'),
    'workflow-designer-list': scenario('list'),
    // Phase 04 acceptance arms: the stored view choice is seeded, so each
    // opens the workflow from the Library straight into its view, with the
    // same warm-up. Builds without the stored choice ignore the seed.
    'workflow-designer-tree-direct': directScenario('tree'),
    'workflow-designer-list-direct': directScenario('list'),
    // Opening a step at a pane too narrow for the panel beside the canvas:
    // builds before phase 03 squeeze the panel beside it, later builds drill
    // in. Closing it returns to the canvas, which drill-in has to redraw.
    'workflow-designer-step-open': {
      prepare: prepareWorkflowDesigner,
      beforeCapture: async ({ page, fixture }) => {
        await page.setViewportSize(DESIGNER_VIEWPORT);
        await openWorkflowInYaml(
          page,
          openPipelinesPage,
          'tree',
          fixture.steps,
        );
        const shell = page.getByTestId('workflow-edit-shell');
        await shell.getByTestId('pipeline-mode-designer').click();
        await expect(shell.locator(CARD)).toHaveCount(fixture.steps, {
          timeout: OPEN_TIMEOUT_MS,
        });
        await waitUntilQuiet(page);
      },
      run: async ({ page, tasks, fixture }) => {
        const shell = page.getByTestId('workflow-edit-shell');
        const panel = shell.getByTestId('workflow-details-panel');
        await recordFrameWindow(tasks, 'switching', 'designer-step-open', () =>
          recordTask(tasks, 'workflow_designer_step_open', async () => {
            await shell.locator(CARD).first().click();
            await panel.waitFor({ state: 'visible', timeout: OPEN_TIMEOUT_MS });
          }),
        );
        await recordTask(tasks, 'workflow_designer_step_open_settle', () =>
          waitUntilQuiet(page),
        );
        // Builds before phase 03 have no step layout; never wait for one.
        const layout = shell.getByTestId('workflow-designer-step-layout');
        const placement =
          (await layout.count()) > 0
            ? ((await layout.getAttribute('data-placement')) ?? 'beside')
            : 'beside';
        await recordFrameWindow(tasks, 'switching', 'designer-step-close', () =>
          recordTask(tasks, 'workflow_designer_step_close', async () => {
            await panel.focus();
            await page.keyboard.press('Escape');
            await expect(panel).toHaveCount(0, { timeout: OPEN_TIMEOUT_MS });
            await expect(shell.locator(CARD)).toHaveCount(fixture.steps, {
              timeout: OPEN_TIMEOUT_MS,
            });
          }),
        );
        await recordTask(tasks, 'workflow_designer_step_close_settle', () =>
          waitUntilQuiet(page),
        );
        return {
          workflowDesignerJobs: fixture.jobs,
          workflowDesignerSteps: fixture.steps,
          workflowDesignerStepPlacement: placement,
        };
      },
    },
  };
}
