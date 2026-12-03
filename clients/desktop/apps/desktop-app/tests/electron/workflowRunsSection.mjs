// Locators for the Activity panel's Workflow runs section, shared by the
// Electron specs, the app driver and the performance scenarios. It imports
// nothing: canopyApp.mjs imports it, and pipelineUi.mjs imports canopyApp.mjs.
//
// The chat's Activity card pre-renders hidden and keeps the Workflow runs
// body mounted (#11388), so the Dispatch button and every run card can appear
// twice in the DOM, with the hidden copy first. Scope to the panel's section;
// `.first()` would land on the hidden copy.

export const WORKFLOW_RUNS_SECTION_TEST_ID = 'activity-section-pipeline-runs';

const ACTIVITY_CARD_PANEL_TEST_ID = 'activity-card-panel';
const RUN_CARD_TEST_ID_PREFIX = 'pipeline-run-card-';

/** The Activity panel's Workflow runs section. */
function workflowRunsSection(page) {
  return page.getByTestId(WORKFLOW_RUNS_SECTION_TEST_ID);
}

/**
 * The panel section when it is mounted now. Otherwise a scope that excludes
 * copies inside the Activity card, never `.first()`.
 */
export async function pipelineRunsSection(page) {
  const section = workflowRunsSection(page);
  if ((await section.count()) > 0) return section;
  return excludingActivityCard(page);
}

function excludingActivityCard(page) {
  return {
    locator(selector, options) {
      return outsideActivityCard(page.locator(selector, options));
    },
    getByTestId(testId, options) {
      return outsideActivityCard(page.getByTestId(testId, options));
    },
  };
}

function outsideActivityCard(locator) {
  return locator.locator(
    `xpath=self::*[not(ancestor::*[@data-testid="${ACTIVITY_CARD_PANEL_TEST_ID}"])]`,
  );
}

/** The section's Dispatch button, which opens the run trigger modal. */
export function pipelineDispatchButton(page) {
  return workflowRunsSection(page).getByTestId('pipeline-dispatch-open');
}

/** The section's run cards whose text names `pipelineName`. */
export function pipelineRunCards(page, pipelineName) {
  return workflowRunsSection(page)
    .locator(`[data-testid^="${RUN_CARD_TEST_ID_PREFIX}"]`)
    .filter({ hasText: pipelineName });
}

/** The execution id a run card's test id names. */
export function pipelineRunExecutionId(testId) {
  if (!testId?.startsWith(RUN_CARD_TEST_ID_PREFIX))
    throw new Error(`Not a pipeline run card test id: ${testId}`);
  return testId.slice(RUN_CARD_TEST_ID_PREFIX.length);
}
