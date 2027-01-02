import { expect } from '@playwright/test';

export const WORKFLOW_RUNS_SECTION_ID = 'pipeline-runs';
export const WORKFLOW_RUNS_SECTION_TEST_ID = `activity-card-section-${WORKFLOW_RUNS_SECTION_ID}`;

const ACTIVITY_CARD_PANEL_TEST_ID = 'activity-card-panel';
const RUN_CARD_TEST_ID_PREFIX = 'pipeline-run-card-';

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
  const plansSubmenu = page.getByTestId('panel-add-menu-plans-submenu');
  const addMenu = page.getByTestId('panel-add-menu');
  await expect(async () => {
    if (await content.isVisible()) {
      if (await addMenu.isVisible())
        await addMenu.press('Escape', { timeout: 2_000 });
      return;
    }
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

function workflowRunsSection(page) {
  return page.getByTestId(WORKFLOW_RUNS_SECTION_TEST_ID);
}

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

export function pipelineDispatchButton(page) {
  return workflowRunsSection(page).getByTestId('pipeline-dispatch-open');
}

export function pipelineRunCards(page, pipelineName) {
  return workflowRunsSection(page)
    .locator(`[data-testid^="${RUN_CARD_TEST_ID_PREFIX}"]`)
    .filter({ hasText: pipelineName });
}

export function pipelineRunExecutionId(testId) {
  if (!testId?.startsWith(RUN_CARD_TEST_ID_PREFIX))
    throw new Error(`Not a pipeline run card test id: ${testId}`);
  return testId.slice(RUN_CARD_TEST_ID_PREFIX.length);
}
