import { expect } from '@playwright/test';
import {
  openActivitySectionTab,
  WORKFLOW_RUNS_SECTION_ID,
} from './workflowRunsSection.mjs';

export { pipelineRunsSection } from './workflowRunsSection.mjs';

export function openWorkflowRunsTab(window) {
  return openActivitySectionTab(window, WORKFLOW_RUNS_SECTION_ID);
}

export async function expectPipelineRunPanel(
  window,
  executionId,
  { timeout = 15_000 } = {},
) {
  const panel = window.locator(
    `[data-testid="pipeline-execution-panel"][data-execution-id="${executionId}"]`,
  );
  await expect(panel).toBeVisible({ timeout });
  await expect(panel).toHaveAttribute('data-detail-state', 'active', {
    timeout,
  });
  return panel;
}

export async function showPipelineJobList(scope, { timeout = 15_000 } = {}) {
  const nav = scope
    .getByTestId('pipeline-details-nav')
    .filter({ visible: true })
    .first();
  const toggle = scope
    .getByTestId('pipeline-panel-nav-toggle')
    .filter({ visible: true })
    .first();
  await expect(nav.or(toggle).first()).toBeVisible({ timeout });
  if (
    (await toggle.count()) > 0 &&
    (await toggle.getAttribute('data-nav-state')) !== 'expanded'
  ) {
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-nav-state', 'expanded');
  }
  await expect(nav).toBeVisible({ timeout });
  return nav;
}

export async function closePipelineRunPanels(window) {
  const closeButtons = window.locator(
    '[data-testid^="panel-tab-close-panel-pipeline-"]',
  );
  for (let remaining = await closeButtons.count(); remaining > 0;) {
    await closeButtons.first().click({ force: true });
    remaining -= 1;
    await expect(closeButtons).toHaveCount(remaining);
  }
  await expect(window.getByTestId('pipeline-execution-panel')).toHaveCount(0);
  await expect(window.getByTestId('pipeline-details-nav')).toHaveCount(0);
}

export async function reopenCompletedStep(window, runCard, jobId, stepId) {
  await runCard.click({ position: { x: 10, y: 10 } });
  const executionId = (await runCard.getAttribute('data-testid')).replace(
    'pipeline-run-card-',
    '',
  );
  const panel = await expectPipelineRunPanel(window, executionId);
  const nav = await showPipelineJobList(panel);
  await nav.getByTestId(`pipeline-details-nav-job-${jobId}`).click();
  const stepDetail = window.getByTestId(`pipeline-step-detail-${stepId}`);
  if (!(await stepDetail.isVisible().catch(() => false))) {
    await window.getByTestId(`pipeline-step-${stepId}`).click();
  }
  await expect(stepDetail).toBeVisible();
  return stepDetail;
}
