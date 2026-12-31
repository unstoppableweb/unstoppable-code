import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { closePanelTab } from './canopyApp.mjs';
import { stubOpenDialog as stubElectronOpenDialog } from './helpers/nativeStubBridge.mjs';
import { closeCanopy } from './launchCanopy.mjs';
import {
  collectLeaves,
  getLayout,
  SEEDED_CHAT_TAB_ID,
  seedPanelWorktree,
} from './panelHarness.mjs';
import { openActivitySectionTab } from './workflowRunsSection.mjs';
import {
  buildTrackedPlan,
  dataModelDiffFor,
  logicDiffFor,
  readyDiagramArtifacts,
  seedTrackedPlans,
  sequenceGraphFor,
} from './seeders/index.mjs';

export const PLAN_PANEL_WORKSPACE_ID = 'demo-ts-pnpm-vite';
export const PLAN_PANEL_WORKTREE_ID = 'demo-main';
export const PLAN_PANEL_OTHER_WORKSPACE_ID = 'demo-ts-npm-next';

export function recordTrackedPlanUpdates(page) {
  return page.evaluate(() => {
    window.__planUpdateEvents = [];
    window.api.activity.onTrackedPlansUpdated((event) => {
      window.__planUpdateEvents.push(event);
    });
  });
}

export function recordedTrackedPlanUpdates(page) {
  return page.evaluate(() => window.__planUpdateEvents ?? []);
}

export function planPanelId(planId) {
  return `panel-plan-${planId}`;
}

export function buildPanelPlan({
  id,
  title,
  updatedAt,
  hidden,
  withDiagrams = false,
  projectId = PLAN_PANEL_WORKSPACE_ID,
  latestRevisionNumber = 1,
  linkedExecutionIds = [],
  summary = `Plan body for ${title}.`,
}) {
  const sections = [
    {
      id: `${id}-phase-1`,
      title: 'Phase 1: Prepare',
      tasks: [
        { id: `${id}-task-1-1`, title: 'Seed the fixtures.' },
        { id: `${id}-task-1-2`, title: 'Record the baseline.' },
      ],
    },
    {
      id: `${id}-phase-2`,
      title: 'Phase 2: Ship',
      tasks: [{ id: `${id}-task-2-1`, title: 'Open the plan as a panel.' }],
    },
  ];
  const content = [
    `# ${title}`,
    '',
    summary,
    '',
    ...sections.flatMap((section) => [
      `## ${section.title}`,
      '',
      ...section.tasks.map((task) => `- ${task.title}`),
      '',
    ]),
  ]
    .join('\n')
    .trimEnd();
  return buildTrackedPlan({
    id,
    projectId,
    worktreeId: PLAN_PANEL_WORKTREE_ID,
    title,
    content,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt,
    latestRevisionNumber,
    linkedExecutionIds,
    ...(hidden === undefined ? {} : { hidden }),
    ...(withDiagrams
      ? {
          diagrams: readyDiagramArtifacts({
            revision: latestRevisionNumber,
            generatedAt: updatedAt,
            sequence: sequenceGraphFor(sections, { planTitle: title }),
            logicDiff: logicDiffFor(sections),
            dataModelDiff: dataModelDiffFor([sections[0].id]),
          }),
        }
      : {}),
  });
}

function patchSeededChatTab(userDataDir, fields) {
  const filePath = path.join(
    userDataDir,
    'workspaces',
    PLAN_PANEL_WORKSPACE_ID,
    'chats',
    `${PLAN_PANEL_WORKTREE_ID}.json`,
  );
  const file = JSON.parse(readFileSync(filePath, 'utf8'));
  file.tabs = file.tabs.map((tab) =>
    tab.id === SEEDED_CHAT_TAB_ID ? { ...tab, ...fields } : tab,
  );
  writeFileSync(filePath, JSON.stringify(file, null, 2), 'utf8');
}

function writeDemoLayoutMode(userDataDir, mode) {
  const worktreeDataDir = path.join(
    userDataDir,
    'workspaces',
    PLAN_PANEL_WORKSPACE_ID,
    'worktree-data',
    PLAN_PANEL_WORKTREE_ID,
  );
  mkdirSync(worktreeDataDir, { recursive: true });
  writeFileSync(
    path.join(worktreeDataDir, 'panel-layout-mode.json'),
    JSON.stringify({ version: 1, mode }),
    'utf8',
  );
}

async function launchWithPlans({
  planSets,
  chatTab,
  layoutMode = 'advanced',
  onBeforeLaunch,
  ...options
}) {
  let seedError;
  const launched = await seedPanelWorktree({
    ...options,
    onBeforeLaunch: (context) => {
      try {
        for (const { workspaceId, plans } of planSets) {
          seedTrackedPlans({
            userDataDir: context.userDataDir,
            workspaceId,
            worktreeId: PLAN_PANEL_WORKTREE_ID,
            plans,
          });
        }
        if (chatTab !== undefined) {
          patchSeededChatTab(context.userDataDir, chatTab);
        }
        if (layoutMode === 'minimal') {
          writeDemoLayoutMode(context.userDataDir, 'minimal');
        }
        onBeforeLaunch?.(context);
      } catch (error) {
        seedError = error;
      }
    },
  });
  if (seedError !== undefined) {
    await closeCanopy(launched.electronApp, launched.userDataDir);
    throw seedError;
  }
  return launched;
}

export function seedPlanPanelWorktree({ plans, ...options }) {
  return launchWithPlans({
    ...options,
    planSets: [{ workspaceId: PLAN_PANEL_WORKSPACE_ID, plans }],
  });
}

export async function planGroupOf(electronApp, window, planId, kind = 'plan') {
  const panels = await familyPlanPanels(electronApp, window);
  return (
    panels.find((panel) => panel.kind === kind && panel.planId === planId)
      ?.groupId ?? null
  );
}

export function stubOpenDialog(electronApp, filePaths) {
  return stubElectronOpenDialog(electronApp, { filePaths, once: true });
}

export function planDocumentPanel(page, planId) {
  return page.locator(
    `[data-testid="panel-content-plan"][data-panel-id="${planPanelId(planId)}"]`,
  );
}

export async function openAddPanelMenu(page, groupId) {
  const button = page.getByTestId(`panel-add-tab-${groupId}`);
  await button.click({
    button:
      (await button.getAttribute('aria-haspopup')) === 'menu'
        ? 'left'
        : 'right',
  });
  const menu = page.getByTestId('panel-add-menu');
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute('data-group-id', groupId);
  return menu;
}

export function openPlansListTab(page) {
  return openActivitySectionTab(page, 'plans');
}

export async function openPlansSubmenu(page, groupId) {
  await openAddPanelMenu(page, groupId);
  await page.getByTestId('panel-add-menu-plans-submenu').click();
  const submenu = page.getByTestId('panel-add-menu-plans-group');
  await expect(submenu).toBeVisible();
  return submenu;
}

export async function choosePlanFromMenu(page, groupId, planId) {
  await openPlansSubmenu(page, groupId);
  await page.getByTestId(`panel-add-menu-item-plan-${planId}`).click();
  await expect(page.getByTestId('panel-add-menu')).toHaveCount(0);
}

export function closePlanTab(page, panelId) {
  return closePanelTab(page, panelId);
}

export function auxPages(electronApp) {
  return electronApp.windows().filter((page) => page.url() === 'about:blank');
}

export function auxWindowIdOf(aux) {
  return aux
    .getByTestId('panel-aux-window-root')
    .getAttribute('data-aux-window-id');
}

function toPanelRecords(where, root) {
  return collectLeaves(root).flatMap((leaf) =>
    leaf.panels.map((panel) => ({
      where,
      groupId: leaf.groupId,
      panelId: panel.panelId,
      kind: panel.kind,
      planId: panel.instance?.planId,
      active: leaf.activePanelId === panel.panelId,
      maximized: leaf.maximized === true,
    })),
  );
}

export async function familyPanels(electronApp, window) {
  const main = await getLayout(window);
  const records = main ? toPanelRecords('main', main.root) : [];
  for (const aux of auxPages(electronApp)) {
    const auxWindowId = await auxWindowIdOf(aux);
    if (auxWindowId === null) continue;
    const file = await window.evaluate(
      (id) => window.__canopyPanelTestApi.getAuxSerializedLayout(id),
      auxWindowId,
    );
    records.push(...toPanelRecords(auxWindowId, file.grid.root));
  }
  return records;
}

export async function familyPlanPanels(electronApp, window) {
  return (await familyPanels(electronApp, window)).filter(
    (panel) => panel.kind === 'plan' || panel.kind === 'plan-diagram',
  );
}
