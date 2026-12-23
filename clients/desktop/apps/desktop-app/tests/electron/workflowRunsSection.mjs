// Activity section tabs, and locators for the Workflow runs section tab,
// shared by the Electron specs, the app driver and the performance scenarios.
// It imports no harness module: canopyApp.mjs imports it, pipelineUi.mjs
// imports canopyApp.mjs, and the frozen performance studies install this
// file's current bytes in both stages (see REVIEWED_WORKFLOW_RUNS_HELPERS).
//
// The chat's Activity card pre-renders hidden and keeps the Workflow runs
// body mounted (#11388), so the Dispatch button and every run card can appear
// twice in the DOM, with the hidden copy first. Scope to the section tab;
// `.first()` would land on the hidden copy.

import { expect } from '@playwright/test';

export const WORKFLOW_RUNS_SECTION_ID = 'pipeline-runs';
export const WORKFLOW_RUNS_SECTION_TEST_ID = `activity-card-section-${WORKFLOW_RUNS_SECTION_ID}`;

const ACTIVITY_CARD_PANEL_TEST_ID = 'activity-card-panel';
const RUN_CARD_TEST_ID_PREFIX = 'pipeline-run-card-';

/**
 * Opens one Activity section as its own panel tab, the way a user adds it
 * from a group's Add menu, and returns the tab's content. Activity is the
 * card in the chat, and a worktree layout holds no stacked Activity panel,
 * so a spec or scenario that drives a section opens it here. The tab goes
 * into a new group split to the right of the chat's group, so the chat stays
 * on screen. A section tab that is already open (restored after a relaunch,
 * or behind another tab) is brought to the front instead of opened twice.
 *
 * Only the app's own controls are used, never the E2E panel test API, so
 * release-like performance runs can call it too.
 */
export async function openActivitySectionTab(page, sectionId) {
  const content = page.getByTestId(`activity-card-section-${sectionId}`);
  const chatTab = page.locator('[role="tab"][data-panel-kind="chat"]').first();
  await expect(chatTab).toBeVisible({ timeout: 30_000 });
  if (await content.isVisible()) return content;
  for (const tab of await page
    .locator('[role="tab"][data-panel-kind="activity-card"]')
    .all()) {
    await tab.click();
    if (await content.isVisible()) return content;
  }

  const chatGroupId = await chatTab.evaluate((node) =>
    node
      .closest('[data-testid^="panel-group-title-"]')
      .getAttribute('data-testid')
      .slice('panel-group-title-'.length),
  );
  const addTabIds = () =>
    page
      .locator('[data-testid^="panel-add-tab-"]')
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('data-testid')),
      );
  const existing = new Set(await addTabIds());
  await page.getByTestId(`panel-group-title-${chatGroupId}`).press('Enter');
  await page.getByTestId(`panel-group-split-${chatGroupId}-right`).click();
  let addTabId = null;
  await expect
    .poll(async () => {
      addTabId = (await addTabIds()).find((id) => !existing.has(id)) ?? null;
      return addTabId;
    })
    .not.toBeNull();
  const addTab = page.getByTestId(addTabId);
  const item = page.getByTestId(
    `panel-add-menu-item-activity-card-${sectionId}`,
  );
  // While any plan is listed, Plans is a submenu led by its All plans row.
  // The row turns into that submenu when the plans load, which can happen
  // while the menu is open, so each attempt reads the menu afresh.
  const plansSubmenu = page.getByTestId('panel-add-menu-plans-submenu');
  await expect(async () => {
    if (!(await item.isVisible()) && !(await plansSubmenu.isVisible())) {
      await addTab.click({ timeout: 2_000 });
    }
    if (
      sectionId === 'plans' &&
      !(await item.isVisible()) &&
      (await plansSubmenu.isVisible())
    ) {
      await plansSubmenu.click({ timeout: 2_000 });
    }
    await item.click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(content).toBeVisible();
  return content;
}

/** The Workflow runs section tab. */
function workflowRunsSection(page) {
  return page.getByTestId(WORKFLOW_RUNS_SECTION_TEST_ID);
}

/**
 * The section tab when it is mounted now. Otherwise a scope that excludes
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
