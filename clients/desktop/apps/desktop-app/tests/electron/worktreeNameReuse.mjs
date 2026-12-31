import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { chatPanelLocator, spawnPanelTerminal } from './panelHarness.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
  writeJson,
} from './seeders/index.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKSPACE_NAME = 'TypeScript pnpm Vite';
const ORIGINAL_REPLY = 'Original conversation before animal reuse';
const RESUMED_REPLY = 'Original provider conversation continued after reuse';
const TERMINAL_OUTPUT = 'CANOPY_WORKTREE_NAME_REUSE_TERMINAL_OUTPUT';
const SENTINEL_PREFIX = 'CANOPY_WORKTREE_NAME_REUSE';

function workspaceDirectory(userDataDir) {
  return path.join(userDataDir, 'workspaces', WORKSPACE_ID);
}

function persistedWorktrees(userDataDir) {
  const text = readIfPresent(
    path.join(workspaceDirectory(userDataDir), 'worktrees.json'),
  );
  return text ? JSON.parse(text).worktrees : [];
}

function writeJsonFile(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function filesBelow(root) {
  if (!existsSync(root)) return [];
  const info = lstatSync(root);
  if (info.isFile()) return [root];
  if (!info.isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    filesBelow(path.join(root, entry.name)),
  );
}

function identityStorageFiles(userDataDir, worktreeUuid) {
  const workspace = workspaceDirectory(userDataDir);
  return [
    path.join(workspace, 'worktree-data', worktreeUuid),
    path.join(workspace, 'chat-storage-v2', worktreeUuid),
    path.join(workspace, 'chat-storage-manifests', `${worktreeUuid}.json`),
    path.join(workspace, 'chats', `${worktreeUuid}.json`),
    path.join(workspace, 'chat-archives', `${worktreeUuid}.json`),
    path.join(workspace, 'chat-journals', `${worktreeUuid}.jsonl`),
    path.join(workspace, 'chat-history', worktreeUuid),
    path.join(workspace, 'plans', `${worktreeUuid}.json`),
    path.join(workspace, 'detected-plans', `${worktreeUuid}.json`),
    path.join(workspace, 'summaries', `${worktreeUuid}.json`),
  ].flatMap(filesBelow);
}

function seedUuidStorageSentinels(userDataDir, worktree) {
  const workspace = workspaceDirectory(userDataDir);
  const createdAt = new Date().toISOString();
  const sentinels = {
    conversation: ORIGINAL_REPLY,
    plan: `${SENTINEL_PREFIX}_PLAN_${worktree.uuid}`,
    summary: `${SENTINEL_PREFIX}_SUMMARY_${worktree.uuid}`,
    panelLayout: `${SENTINEL_PREFIX}_PANEL_LAYOUT_${worktree.uuid}`,
  };
  const planPath = path.join(workspace, 'plans', `${worktree.uuid}.json`);
  writeJsonFile(planPath, {
    version: 1,
    plans: [
      {
        id: `name-reuse-${worktree.uuid}`,
        projectId: WORKSPACE_ID,
        worktreeId: worktree.uuid,
        source: 'claude',
        title: sentinels.plan,
        content: sentinels.plan,
        reviewStatus: 'pending',
        createdAt,
        updatedAt: createdAt,
        latestRevisionNumber: 1,
        revisions: [
          {
            revisionNumber: 1,
            content: sentinels.plan,
            source: 'claude',
            reviewStatus: 'pending',
            createdAt,
          },
        ],
        linkedExecutionIds: [],
      },
    ],
  });

  const summary = {
    title: sentinels.summary,
    description: sentinels.summary,
    highlights: [sentinels.summary],
    generatedAt: createdAt,
    turnCountAtGeneration: 1,
    lastFullRefreshAt: createdAt,
    lastFullRefreshTurnCount: 1,
  };
  writeJsonFile(path.join(workspace, 'summaries', `${worktree.uuid}.json`), {
    version: 2,
    summary,
    history: [{ snapshotId: randomUUID(), summary }],
  });

  const worktreeData = path.join(workspace, 'worktree-data', worktree.uuid);
  writeJsonFile(path.join(worktreeData, 'panel-layout-reuse-sentinel.json'), {
    sentinel: sentinels.panelLayout,
  });
  return sentinels;
}

function readIfPresent(filePath) {
  try {
    return readFileSync(filePath).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function expectStorageHasNoSentinels(userDataDir, worktreeUuid, sentinels) {
  for (const filePath of identityStorageFiles(userDataDir, worktreeUuid)) {
    const contents = readIfPresent(filePath);
    for (const sentinel of Object.values(sentinels)) {
      expect(contents, `${filePath} contains ${sentinel}`).not.toContain(
        sentinel,
      );
    }
  }
}

function chatTabIds(window) {
  return window
    .locator('[data-testid^="panel-tab-panel-chat-"]')
    .evaluateAll((nodes) =>
      nodes
        .map((node) => node.getAttribute('data-testid'))
        .filter((id) => id && !id.includes('panel-tab-close'))
        .map((id) => id.replace('panel-tab-panel-chat-', '')),
    );
}

async function sendTurn(window, marker, reply) {
  const panel = chatPanelLocator(window);
  await expect(panel).toBeVisible();
  const composer = panel.getByRole('textbox').first();
  const prompt = `[${marker}] Continue this conversation.`;
  await composer.fill(prompt);
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByText(reply, { exact: true }).first()).toBeVisible({
    timeout: 45_000,
  });
  await expect(panel.getByTestId('chat-stop-generation')).toBeHidden();
  await expect(composer).toBeEditable();
  return prompt;
}

async function withFirstAnimalName(electronApp, window, action) {
  const stub = () => {
    globalThis.__worktreeNameReuseRandom = Math.random;
    Math.random = () => 0;
  };
  const restore = () => {
    Math.random = globalThis.__worktreeNameReuseRandom;
    delete globalThis.__worktreeNameReuseRandom;
  };
  await electronApp.evaluate(stub);
  await window.evaluate(stub);
  try {
    return await action();
  } finally {
    await window.evaluate(restore);
    await electronApp.evaluate(restore);
  }
}

async function workspaceCreateButton(page) {
  const sidebar = page.getByTestId('app-sidebar');
  const header = sidebar
    .getByRole('button', {
      name: new RegExp(`^(?:Expand|Collapse) ${WORKSPACE_NAME}$`),
    })
    .first();
  await expect(header).toBeVisible();
  if (
    (await header.getAttribute('aria-label')) === `Expand ${WORKSPACE_NAME}`
  ) {
    await header.click();
  }
  await header.hover();
  const create = sidebar.getByRole('button', {
    name: `Create worktree for ${WORKSPACE_NAME}`,
  });
  await expect(create).toBeVisible();
  return create;
}

async function createWorktree({ electronApp, userDataDir, window, rows, row }) {
  const beforeRecords = persistedWorktrees(userDataDir);
  const isNew = (record) =>
    !beforeRecords.some((prior) =>
      prior.uuid === undefined
        ? prior.id === (record.storageKey ?? record.id)
        : prior.uuid === record.uuid,
    );
  const priorCount = await rows.count();
  await withFirstAnimalName(electronApp, window, async () => {
    let button;
    await expect(async () => {
      button = await workspaceCreateButton(window);
      await button.focus();
      await expect(button).toBeFocused({ timeout: 1_500 });
      await button.click({ trial: true, timeout: 1_500 });
    }).toPass({ timeout: 15_000 });
    await button.click({ timeout: 5_000 });
    await expect(rows).toHaveCount(priorCount + 1, { timeout: 60_000 });
  });
  await expect
    .poll(() => persistedWorktrees(userDataDir).some(isNew), {
      timeout: 60_000,
    })
    .toBe(true);
  const created = persistedWorktrees(userDataDir).find(isNew);
  expect(created?.uuid).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  await expect
    .poll(
      () => {
        const record = persistedWorktrees(userDataDir).find(
          (item) => item.uuid === created.uuid,
        );
        return (
          record !== undefined &&
          record.setupPhase !== 'git-pending' &&
          record.creation?.state !== 'pending'
        );
      },
      { timeout: 120_000 },
    )
    .toBe(true);
  const createdRow = row(created.uuid);
  await expect(createdRow).toBeVisible({ timeout: 60_000 });
  await expect(createdRow).toHaveAttribute(
    'data-worktree-name',
    created.displayName,
  );
  await createdRow.click();
  await expect(
    chatPanelLocator(window).getByRole('textbox').first(),
  ).toBeVisible({ timeout: 60_000 });
  return created;
}

function makeRows(window) {
  const rows = window.locator(
    `[data-testid="worktree-row"][data-project-id="${WORKSPACE_ID}"]`,
  );
  const row = (worktreeUuid) =>
    window.locator(
      `[data-testid="worktree-row"][data-project-id="${WORKSPACE_ID}"][data-worktree-id="${worktreeUuid}"]`,
    );
  return { rows, row };
}

async function waitForRemovalToSettle(userDataDir, worktree) {
  const checkout = path.join(
    workspaceDirectory(userDataDir),
    'worktrees',
    worktree.displayName,
  );
  const journals = path.join(userDataDir, 'w5', 'destructive-lifecycles');
  await expect
    .poll(
      () => {
        if (existsSync(checkout)) return false;
        if (!existsSync(journals)) return true;
        return readdirSync(journals)
          .filter((name) => name.endsWith('.json'))
          .every((name) => {
            const record = JSON.parse(
              readIfPresent(path.join(journals, name)) || '{}',
            );
            return (
              record.workspaceId !== WORKSPACE_ID ||
              (record.state === 'completed' && !record.cleanupRequired)
            );
          });
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}

async function archiveWorktree(window, userDataDir, worktree) {
  const { row } = makeRows(window);
  const placement = row(worktree.uuid);
  await placement.hover();
  await placement.getByTestId('worktree-actions-menu-button').click();
  await window.getByTestId('worktree-actions-menu-archive').click();
  const confirmation = window.getByRole('dialog', {
    name: /^Archive worktree/,
  });
  await expect(confirmation).toBeVisible({ timeout: 20_000 });
  await confirmation.getByTestId('worktree-removal-preserve-branch').click();
  await expect(placement).toHaveCount(0, { timeout: 60_000 });
  await expect
    .poll(
      () =>
        persistedWorktrees(userDataDir).some(
          (item) => item.uuid === worktree.uuid,
        ),
      { timeout: 60_000 },
    )
    .toBe(false);
  await waitForRemovalToSettle(userDataDir, worktree);
  await expectLateChatReadCreatesNoStore(window, userDataDir, worktree);
}

function listedPlanIds(window, worktreeUuid) {
  return window.evaluate(
    async ({ projectId, worktreeId }) =>
      (await window.api.activity.plans.list({ projectId, worktreeId })).map(
        (plan) => plan.id,
      ),
    { projectId: WORKSPACE_ID, worktreeId: worktreeUuid },
  );
}

async function expectLateChatReadCreatesNoStore(window, userDataDir, worktree) {
  const state = await window.evaluate(
    ({ projectId, worktreeId }) =>
      window.api.chat.getState({ projectId, worktreeId }),
    { projectId: WORKSPACE_ID, worktreeId: worktree.uuid },
  );
  expect(state.tabsFile.tabs).toEqual([]);
  const workspace = workspaceDirectory(userDataDir);
  expect(
    existsSync(path.join(workspace, 'chat-storage-v2', worktree.uuid)),
  ).toBe(false);
  expect(
    existsSync(
      path.join(workspace, 'chat-storage-manifests', `${worktree.uuid}.json`),
    ),
  ).toBe(false);
}

async function deleteWorktreePermanently(window, app, userDataDir, worktree) {
  const { row } = makeRows(window);
  const placement = row(worktree.uuid);
  await placement.hover();
  await placement.getByTestId('worktree-actions-menu-button').click();
  await window.getByTestId('worktree-actions-menu-delete').click();
  const confirmation = window.getByRole('dialog', {
    name: /^Delete worktree/,
  });
  await expect
    .poll(
      async () =>
        (await confirmation.isVisible()) || (await placement.count()) === 0,
      { timeout: 20_000 },
    )
    .toBe(true);
  if (await confirmation.isVisible())
    await confirmation.getByTestId('worktree-removal-preserve-branch').click();
  await expect(placement).toHaveCount(0, { timeout: 60_000 });
  await expect
    .poll(
      () =>
        persistedWorktrees(userDataDir).some(
          (item) => item.uuid === worktree.uuid,
        ),
      { timeout: 60_000 },
    )
    .toBe(false);

  const { viewer, archivedItems } = await openArchivedViewer(window);
  await pressHeaderAction(viewer.getByTestId('archived-delete-permanently'));
  await pressHeaderAction(
    viewer.getByRole('button', { name: 'Delete?', exact: true }),
  );
  await expect(archivedItems).toHaveCount(0, { timeout: 60_000 });

  const viewerClose = viewer.getByTestId('archived-container-view-close');
  if (await viewerClose.count()) await pressHeaderAction(viewerClose);
  await app.openMainPage();
  await app.selectWorktree('demo-main');
  await waitForRemovalToSettle(userDataDir, worktree);
}

async function expectReplacementIsEmpty({
  window,
  userDataDir,
  original,
  replacement,
  originalPrompt,
  originalChatIds,
  sentinels,
}) {
  expect(replacement.displayName).toBe(original.displayName);
  expect(replacement.uuid).not.toBe(original.uuid);
  expect(replacement.storageKey).toBeUndefined();
  expectStorageHasNoSentinels(userDataDir, replacement.uuid, sentinels);
  const { row } = makeRows(window);
  await expect(row(replacement.uuid)).toHaveAttribute(
    'data-worktree-name',
    original.displayName,
  );
  const replacementChat = chatPanelLocator(window);
  await expect(
    replacementChat.getByText(ORIGINAL_REPLY, { exact: true }),
  ).toHaveCount(0);
  await expect(
    replacementChat.getByText(originalPrompt, { exact: true }),
  ).toHaveCount(0);
  const replacementChatIds = await chatTabIds(window);
  expect(replacementChatIds.some((id) => originalChatIds.includes(id))).toBe(
    false,
  );
  expect(await listedPlanIds(window, replacement.uuid)).not.toContain(
    `name-reuse-${original.uuid}`,
  );
}

async function pressHeaderAction(action) {
  await expect(action).toBeAttached({ timeout: 30_000 });
  await action.dispatchEvent('click');
}

async function openArchivedViewer(window) {
  const archivedLink = window.getByTestId(
    `sidebar-project-${WORKSPACE_ID}-archived-link`,
  );
  await expect(archivedLink).toBeVisible({ timeout: 30_000 });
  await archivedLink.click();
  const page = window.getByTestId('more-worktrees-page');
  await expect(page).toBeVisible();
  const archivedItems = page.locator(
    ['archived', 'deleted']
      .map(
        (state) =>
          `[data-testid="more-worktrees-section-${state}"] [data-testid^="more-worktrees-actions-"]`,
      )
      .join(', '),
  );
  await expect(archivedItems).toHaveCount(1, { timeout: 30_000 });
  await archivedItems.first().click();
  await window
    .locator('[data-testid^="more-worktrees-open-action-"]')
    .first()
    .click();
  const viewer = window.getByTestId('archived-container-view');
  await expect(viewer).toBeVisible();
  return { viewer, archivedItems };
}

async function openArchivedConversation(window) {
  const { viewer } = await openArchivedViewer(window);
  const archivedChat = viewer.locator('[data-testid^="archived-chat-row-"]');
  await expect(archivedChat.first()).toBeVisible({ timeout: 30_000 });
  await archivedChat.first().click();
  await expect(
    viewer.getByText(ORIGINAL_REPLY, { exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  return viewer;
}

async function restoreOriginal(window, userDataDir, original, originalChatId) {
  const viewer = await openArchivedConversation(window);
  await pressHeaderAction(viewer.getByTestId('archived-restore'));
  await expect(viewer).toHaveCount(0, { timeout: 90_000 });
  const { row } = makeRows(window);
  await expect(row(original.uuid)).toBeVisible({ timeout: 60_000 });
  const restored = persistedWorktrees(userDataDir).find(
    (record) => record.uuid === original.uuid,
  );
  expect(restored).toBeTruthy();
  expect(restored.displayName).not.toBe(original.displayName);
  expect(restored.createdAt).not.toBe(original.createdAt);
  await row(original.uuid).click();
  const originalTab = window.getByTestId(
    `panel-tab-panel-chat-${originalChatId}`,
  );
  const emptyGroupAdd = window
    .locator('[data-testid^="panel-empty-group-add-"]')
    .first();
  await expect(originalTab.or(emptyGroupAdd)).toBeVisible({ timeout: 60_000 });
  await expect(async () => {
    if (!(await originalTab.isVisible())) {
      await window.keyboard.press('Escape');
      await emptyGroupAdd.click({ timeout: 2_000 });
      await window
        .getByTestId(`panel-add-menu-item-chat-${originalChatId}`)
        .click({ timeout: 2_000 });
    }
    await expect(originalTab).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  await originalTab.click();
  expect(await listedPlanIds(window, original.uuid)).toContain(
    `name-reuse-${original.uuid}`,
  );
  await expect(
    chatPanelLocator(window).getByText(ORIGINAL_REPLY, { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
}

export async function exerciseWorktreeNameReuse({ mode }) {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), `canopy-worktree-name-reuse-${mode}-`),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  writeJson(path.join(userDataDir, 'preferences.json'), {
    version: 1,
    preferences: {
      onboardingCompleted: ['v1'],
      defaultWorktreeProvider: 'claude',
      defaultChatProvider: 'claude',
      canopyBackgroundProcessesMode: 'canopy',
      mcpProxyPort: 20000 + Math.floor(Math.random() * 15000),
    },
  });
  const marker = `Canopy-CNAME_REUSE_${mode.toUpperCase().replaceAll('-', '_')}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      steps: [ORIGINAL_REPLY, RESUMED_REPLY].map((text) => ({
        text,
        stopReason: 'end_turn',
      })),
    },
  });

  let electronApp;
  try {
    ({ electronApp } = await launchCanopy({
      userDataDir,
      sharesClaudeFolderWithCoreDaemon: true,
    }));
    let window = await electronApp.firstWindow();
    let app = new CanopyAppDriver(window);
    await app.waitForShell();
    await app.openMainPage();
    await app.selectWorktree('demo-main');
    await expect(
      chatPanelLocator(window).getByRole('textbox').first(),
    ).toBeVisible({ timeout: 60_000 });
    let { rows, row } = makeRows(window);

    const original = await createWorktree({
      electronApp,
      userDataDir,
      window,
      rows,
      row,
    });
    expect(original.displayName).toBeTruthy();
    expect(original.createdAt).toBeTruthy();
    const originalPrompt = await sendTurn(window, marker, ORIGINAL_REPLY);
    await expect(row(original.uuid)).toHaveAttribute(
      'data-branch',
      /canopy\/mock-branch$/,
      { timeout: 60_000 },
    );
    const originalChatIds = await chatTabIds(window);
    expect(originalChatIds).toHaveLength(1);
    const originalChatId = originalChatIds[0];

    const terminal = await spawnPanelTerminal(window);
    await terminal.click();
    await window.keyboard.type(`echo ${TERMINAL_OUTPUT}`);
    await window.keyboard.press('Enter');
    await expect
      .poll(() => terminal.innerText(), { timeout: 20_000 })
      .toContain(TERMINAL_OUTPUT);

    const sentinels = seedUuidStorageSentinels(userDataDir, original);
    await expect
      .poll(() => listedPlanIds(window, original.uuid), { timeout: 30_000 })
      .toContain(`name-reuse-${original.uuid}`);
    for (const sentinel of Object.values(sentinels)) {
      await expect
        .poll(
          () =>
            identityStorageFiles(userDataDir, original.uuid).some((filePath) =>
              readIfPresent(filePath).includes(sentinel),
            ),
          { timeout: 30_000 },
        )
        .toBe(true);
    }

    if (mode === 'permanent-delete') {
      await deleteWorktreePermanently(window, app, userDataDir, original);
    } else {
      await archiveWorktree(window, userDataDir, original);
    }

    const replacement = await createWorktree({
      electronApp,
      userDataDir,
      window,
      rows,
      row,
    });
    await expectReplacementIsEmpty({
      window,
      userDataDir,
      original,
      replacement,
      originalPrompt,
      originalChatIds,
      sentinels,
    });

    if (mode === 'restart') {
      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      electronApp = undefined;
      ({ electronApp } = await launchCanopy({
        userDataDir,
        sharesClaudeFolderWithCoreDaemon: true,
      }));
      window = await electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell();
      await app.openMainPage();
      ({ rows, row } = makeRows(window));
      await expect(row(replacement.uuid)).toBeVisible({ timeout: 60_000 });
      await row(replacement.uuid).click();
      await expect(
        chatPanelLocator(window).getByRole('textbox').first(),
      ).toBeVisible({ timeout: 60_000 });
      await expectReplacementIsEmpty({
        window,
        userDataDir,
        original,
        replacement,
        originalPrompt,
        originalChatIds,
        sentinels,
      });
    }

    if (mode === 'archive-restore' || mode === 'restart') {
      await restoreOriginal(window, userDataDir, original, originalChatId);
      if (mode === 'archive-restore') {
        await sendTurn(window, 'Canopy-CNAME_REUSE_RESUME', RESUMED_REPLY);
      }
    }
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
  }
}
