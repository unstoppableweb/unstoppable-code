import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { workflowPhaseNodeId } from '../../../../packages/agent-transcript/src/lib/subagent-tree/index.ts';
import {
  maskReplayAttribute,
  recordReplayText,
} from '../../../../packages/desktop-instrumentation/src/client/posthog-replay-masking.ts';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  cleanupDemoWorkspaces,
  seedDemoWorkspaces,
} from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import { seedWorktreeChat } from './seeders/index.mjs';

const PROJECT_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const RUN_ID = 'wf_mask1';
const TITLES = {
  chat: 'Zq chat Vellum',
  run: 'Zq run Ostrava',
  phase: 'Zq phase Kestrel',
  agent: 'Zq agent Marlow',
  failedAgent: 'Zq agent Corvin',
  outerAgent: 'Zq agent Wren',
  nestedAgent: 'Zq agent Plover',
};
const SECRETS = Object.values(TITLES).flatMap((title) =>
  [
    title,
    encodeURIComponent(title),
    title.replaceAll(' ', '-'),
    title.replaceAll(' ', '+'),
  ].map((spelling) => spelling.toLowerCase()),
);
SECRETS.push(
  `:${workflowPhaseNodeId(RUN_ID, TITLES.phase).split(':').pop()}`.toLowerCase(),
);

function taskBlocks(toolUseId, description) {
  return [
    {
      type: 'tool_use',
      toolName: 'Task',
      toolUseId,
      input: JSON.stringify({
        description,
        prompt: 'Check the build.',
        subagent_type: 'general-purpose',
      }),
    },
    {
      type: 'tool_result',
      toolUseId,
      toolName: 'Task',
      isError: false,
      output: 'Done.',
    },
  ];
}

function seed() {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-mask-'));
  let demoSeed;
  try {
    demoSeed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const now = Date.now();
    const session = path.join(
      userDataDir,
      'provider-state/claude/projects/demo/session-mask',
    );
    const transcriptDir = path.join(session, 'subagents/workflows', RUN_ID);
    mkdirSync(transcriptDir, { recursive: true });
    mkdirSync(path.join(session, 'workflows'), { recursive: true });
    writeFileSync(
      path.join(transcriptDir, 'agent-amask.jsonl'),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: new Date(now - 60_000).toISOString(),
        message: {
          role: 'user',
          content: 'Check the build.\n\n![Build chart](//zq.invalid/chart.png)',
        },
      })}\n`,
    );
    writeFileSync(
      path.join(session, 'workflows', `${RUN_ID}.json`),
      JSON.stringify({
        runId: RUN_ID,
        taskId: 'tmask1',
        status: 'completed',
        workflowName: TITLES.run,
        startTime: now - 120_000,
        phases: [{ title: TITLES.phase }],
        workflowProgress: [
          {
            type: 'workflow_agent',
            index: 0,
            label: TITLES.agent,
            phaseIndex: 1,
            phaseTitle: TITLES.phase,
            agentId: 'amask',
            agentType: 'general-purpose',
            state: 'done',
            startedAt: now - 110_000,
            durationMs: 40_000,
          },
          {
            type: 'workflow_agent',
            index: 1,
            label: TITLES.failedAgent,
            phaseIndex: 1,
            phaseTitle: TITLES.phase,
            agentId: 'amask2',
            agentType: 'general-purpose',
            state: 'error',
            startedAt: now - 100_000,
            durationMs: 20_000,
          },
        ],
      }),
    );
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [
        {
          id: 'mask-chat',
          title: TITLES.chat,
          interfaceMode: 'canopy',
          model: 'sonnet',
          messages: [
            {
              id: 'u1',
              role: 'user',
              timestamp: now - 130_000,
              blocks: [{ type: 'text', text: 'Run the checks' }],
            },
            {
              id: 'a1',
              role: 'assistant',
              timestamp: now - 125_000,
              blocks: [
                {
                  type: 'tool_use',
                  toolName: 'Workflow',
                  toolUseId: 'toolu_mask1',
                  input: JSON.stringify({
                    script: `export const meta = { name: '${TITLES.run}' }`,
                  }),
                },
                {
                  type: 'tool_result',
                  toolUseId: 'toolu_mask1',
                  toolName: 'Workflow',
                  isError: false,
                  output: `Workflow launched in background.\nTask ID: tmask1\nRun ID: ${RUN_ID}\nTranscript dir: ${transcriptDir}`,
                },
                ...taskBlocks('toolu_outer', TITLES.outerAgent),
              ],
            },
            {
              id: 'a2',
              role: 'assistant',
              timestamp: now - 120_000,
              parentToolUseId: 'toolu_outer',
              blocks: taskBlocks('toolu_inner', TITLES.nestedAgent),
            },
          ],
        },
      ],
      activeTabId: 'mask-chat',
    });
    return { userDataDir, demoSeed };
  } catch (error) {
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
}

const carriesSecret = (value) =>
  SECRETS.some((secret) => value.toLowerCase().includes(secret));

async function unmaskedTitles(window) {
  const candidates = await window.evaluate((secrets) => {
    const found = [];
    const named = (value) =>
      secrets.some((secret) => value.toLowerCase().includes(secret));
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      if (element.closest('.ph-no-capture')) continue;
      if (element.tagName === 'SCRIPT' || element.tagName === 'STYLE') continue;
      const masked = element.closest('.ph-mask') !== null;
      const where = `<${element.tagName.toLowerCase()} in ${element.closest('[data-testid]')?.getAttribute('data-testid') ?? '?'}>`;
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.name === 'class' || attribute.name === 'style') continue;
        if (named(attribute.value))
          found.push({
            where,
            name: attribute.name,
            value: attribute.value,
            masked,
          });
      }
      for (const child of Array.from(element.childNodes)) {
        const text = child.textContent ?? '';
        if (child.nodeType === Node.TEXT_NODE && named(text))
          found.push({ where, value: text, masked });
      }
    }
    return found;
  }, SECRETS);
  return candidates
    .filter(({ name, value, masked }) => {
      const element = { closest: () => (masked ? {} : null) };
      return carriesSecret(
        name === undefined
          ? recordReplayText(value, element)
          : maskReplayAttribute(name, value, element),
      );
    })
    .map(({ where, name, value }) =>
      name === undefined
        ? `${where} text "${value}"`
        : `${where} ${name}="${value}"`,
    );
}

async function expectMasked(window, where) {
  await test.step(`no unmasked title: ${where}`, async () => {
    expect(await unmaskedTitles(window)).toEqual([]);
  });
}

test('Subagents keeps chat, workflow, phase and agent titles out of session replay', async () => {
  test.setTimeout(180_000);
  const { userDataDir, demoSeed } = seed();
  let electronApp;
  try {
    ({ electronApp } = await launchCanopy({ userDataDir }));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_ID);
    await expect(window.getByTestId('panel-grid-root')).toBeVisible();
    await expect(window.getByText('Run the checks').first()).toBeVisible({
      timeout: 30_000,
    });

    await window
      .locator('[data-testid^="panel-add-tab-"]')
      .first()
      .click({ button: 'right' });
    await window.getByRole('menuitem', { name: /^Subagents$/ }).click();
    const panel = window
      .getByTestId('subagents-panel')
      .filter({ visible: true });
    const subagentsTab = window
      .locator('[data-testid^="panel-tab-"]')
      .filter({ hasText: /^Subagents$/ })
      .first();
    await expect(async () => {
      if (!(await panel.isVisible())) {
        await window.keyboard.press('Escape');
        await subagentsTab.click({ timeout: 2_000 });
      }
      await panel.getByText('Tree', { exact: true }).first().click({
        timeout: 2_000,
      });
      await expect(panel.getByTestId('subagents-tree')).toBeVisible({
        timeout: 2_000,
      });
    }).toPass({ timeout: 30_000 });
    await expect(panel).toContainText(TITLES.run, { timeout: 30_000 });
    await expect(panel).toContainText('1 phase', { timeout: 30_000 });
    await expectMasked(window, 'Tree view');

    await panel
      .getByTestId('subagents-tree')
      .locator('.react-flow__node')
      .filter({ hasText: TITLES.run })
      .first()
      .dblclick();
    const focusBar = panel.getByTestId('subagents-focus-bar');
    await expect(focusBar).toBeVisible();
    await expectMasked(window, 'Tree view, run focused');
    await focusBar.getByRole('button', { name: /^Up to Zq / }).hover();
    await expect(
      window.getByText(/^Up to Zq /).filter({ visible: true }),
    ).toBeVisible();
    await expectMasked(window, 'the focus bar Up tooltip');
    await focusBar.getByRole('button', { name: 'Show all' }).click();
    await expect(focusBar).toBeHidden();

    await panel.getByTestId('subagents-filter-attention').click();
    await expect(panel.getByText(/^via Zq /).first()).toBeVisible();
    await expectMasked(window, 'Tree view, Needs attention edge label');
    await panel.getByTestId('subagents-root-picker').click();
    await expect(window.getByTestId('subagents-root-menu')).toBeVisible();
    await expectMasked(window, 'the root picker menu');
    await window.keyboard.press('Escape');
    await panel.getByTestId('subagents-filter-all').click();

    await panel.getByText('List', { exact: true }).first().click();
    const runRow = panel
      .locator('[data-testid^="subagents-list-row-"]')
      .filter({ hasText: TITLES.run })
      .first();
    await expect(runRow).toBeVisible();
    await runRow.locator('button').first().click();
    const agentRow = panel
      .locator('[data-testid^="subagents-list-row-"]')
      .filter({ hasText: TITLES.agent })
      .first();
    await expect(agentRow).toBeVisible();
    await expectMasked(window, 'List view');

    await panel
      .locator('[data-testid^="subagents-list-row-"]')
      .filter({ hasText: TITLES.outerAgent })
      .first()
      .locator('[data-testid^="subagents-list-select-"]')
      .click();
    await expect(
      window.getByText(TITLES.nestedAgent, { exact: true }).first(),
    ).toBeVisible();
    await expectMasked(window, 'the inspector Started field');

    await window.evaluate(() => {
      const mountsImage = (node) =>
        node instanceof Element &&
        (node.matches('img[src*="zq.invalid"]') ||
          node.querySelector('img[src*="zq.invalid"]') !== null);
      window.__zqImageMounted = false;
      new MutationObserver((records) => {
        if (records.some((r) => [...r.addedNodes].some(mountsImage))) {
          window.__zqImageMounted = true;
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await agentRow.locator('[data-testid^="subagents-list-open-"]').click();
    const chatPanel = window
      .getByTestId('subagent-chat-panel')
      .filter({ visible: true });
    await expect(chatPanel).toBeVisible();
    await expect(chatPanel).toContainText(/Task from Zq /, { timeout: 30_000 });
    await expect(
      chatPanel.getByTestId('markdown-image-unavailable'),
    ).toBeVisible();
    expect(await window.evaluate(() => window.__zqImageMounted)).toBe(false);
    await chatPanel.getByTestId('subagent-composer-to').click();
    await expect(
      window
        .locator('[data-testid^="subagent-composer-to-option-"]')
        .filter({ hasText: /Zq / })
        .first(),
    ).toBeVisible();
    await expectMasked(window, "the agent's chat tab, panel and recipients");
    await window
      .locator('[data-testid^="subagent-composer-to-option-"]')
      .filter({ hasText: TITLES.chat })
      .first()
      .click();
    await chatPanel.getByTestId('subagent-composer-input').fill('Draft');
    await chatPanel.getByTestId('subagent-composer-send').hover();
    await expect(
      window.getByText(/^Send and open Zq /).filter({ visible: true }),
    ).toBeVisible();
    await expectMasked(window, "Send's tooltip");
    await chatPanel.getByTestId('subagent-composer-input').fill('');

    await window.keyboard.press('Escape');
    await subagentsTab.click();
    await expect(panel).toBeVisible();
    await panel.getByTestId('subagents-filter-attention').click();
    await expect(panel.getByText(/^via Zq /).first()).toBeVisible();
    await expectMasked(window, 'List view, Needs attention lineage');
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

const LEFT_OUT = '.ph-no-capture';
const OTHER_CHAT_CARD = 'panel-chat-card-chat-b';

function seedNotes() {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-cards-'));
  let demoSeed;
  try {
    demoSeed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const filePath = path.join(
      demoSeed.workspaces[0].worktreePath,
      'card-notes.md',
    );
    writeFileSync(filePath, '# Notes\n\nFirst\n\nSecond\n');
    const chat = (id, title) => ({
      id,
      title,
      blocks: [{ type: 'text', text: title }],
    });
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [
        chat('card-chat-a', 'Card chat A'),
        chat('card-chat-b', 'Card chat B'),
        {
          id: 'card-notes',
          title: 'card-notes.md',
          kind: 'file',
          filePath,
          fileViewMode: 'preview',
        },
      ],
      activeTabId: 'card-notes',
      lastActiveEditableChatId: 'card-chat-a',
    });
    const worktreeData = path.join(
      userDataDir,
      'workspaces',
      PROJECT_ID,
      'worktree-data',
      WORKTREE_ID,
    );
    mkdirSync(worktreeData, { recursive: true });
    writeFileSync(
      path.join(worktreeData, 'panel-layout-mode.json'),
      JSON.stringify({ version: 1, mode: 'advanced' }),
    );
    return { userDataDir, demoSeed, filePath };
  } catch (error) {
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
}

async function addNotesComment(window, request) {
  await window.evaluate(async ({ projectId, worktreeId, filePath }) => {
    const { fileAnnotations } = window.api;
    const document = await fileAnnotations.get({
      projectId,
      worktreeId,
      filePath,
    });
    const createdAt = '2026-12-26T09:00:00.000Z';
    await fileAnnotations.save({
      projectId,
      worktreeId,
      document: {
        ...document,
        commentThreads: [
          {
            id: 'card-thread',
            status: 'open',
            createdAt,
            anchor: {
              source: 'code',
              side: 'new',
              quote: '',
              lineStart: 3,
              lineEnd: 3,
            },
            anchorState: 'matched',
            comments: [
              {
                id: 'card-comment',
                author: 'user',
                body: 'Is this the first one?',
                createdAt,
                staged: true,
              },
            ],
          },
        ],
      },
      baseCommentThreadIds: [],
      expectedRevision: document.revision,
    });
  }, request);
}

async function recordNewLayers(window) {
  await window.evaluate((leftOut) => {
    window.__newLayers = {};
    new MutationObserver((records) => {
      for (const node of records.flatMap((each) => [...each.addedNodes])) {
        if (node instanceof Element && node.getAttribute('role') === 'tooltip')
          window.__newLayers[node.id] = node.matches(leftOut);
      }
    }).observe(document.body, { childList: true });
  }, LEFT_OUT);
}

async function hoverLayer(window, trigger, layer) {
  await window.mouse.move(0, 0);
  await trigger.hover();
  await expect(layer).toBeVisible();
  const area = await trigger.evaluate(
    (element, leftOut) => element.closest(leftOut) !== null,
    LEFT_OUT,
  );
  const card = await layer.evaluate(
    (element, leftOut) => ({
      whenDrawn: window.__newLayers[element.id],
      whenShown: element.matches(leftOut),
    }),
    LEFT_OUT,
  );
  return { area, ...card };
}

const allOf = (leftOut) => ({
  area: leftOut,
  whenDrawn: leftOut,
  whenShown: leftOut,
});

test.describe('hover cards and tooltips of a left-out area', () => {
  let seeded;
  let electronApp;
  let window;
  let drawer;

  const tooltip = (text) =>
    window.getByRole('tooltip').filter({ hasText: text });

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    seeded = seedNotes();
    const { userDataDir, filePath } = seeded;
    ({ electronApp } = await launchCanopy({ userDataDir }));
    window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_ID);
    await window.getByTestId('panel-tab-panel-file-card-notes').click();
    await expect(
      window.getByTestId('file-viewer').filter({ visible: true }),
    ).toContainText('Second', { timeout: 30_000 });
    const { id } = seededWorktreeIdentity(userDataDir, PROJECT_ID, WORKTREE_ID);
    await addNotesComment(window, {
      projectId: PROJECT_ID,
      worktreeId: id,
      filePath,
    });
    drawer = window
      .getByTestId('file-comments-drawer')
      .filter({ visible: true });
    await expect(drawer).toContainText('Is this the first one?');
    await recordNewLayers(window);
  });

  test.afterAll(async () => {
    if (!seeded) return;
    if (electronApp) await closeCanopy(electronApp, seeded.userDataDir);
    cleanupDemoWorkspaces(seeded.demoSeed);
    rmSync(seeded.userDataDir, { recursive: true, force: true });
  });

  test('a hover card that opens from a left-out area is left out too', async () => {
    const reference = drawer.getByRole('button', { name: /^Reveal Line 3/ });
    expect(
      await hoverLayer(window, reference, tooltip('Reveal Line 3')),
    ).toEqual(allOf(true));
  });

  test('a tooltip that opens from a left-out area is left out too', async () => {
    const edit = drawer.getByTestId('review-comment-edit-draft');
    expect(
      await hoverLayer(window, edit, tooltip('Edit unsubmitted comment')),
    ).toEqual(allOf(true));
  });

  test('control: a card and a tooltip that open elsewhere stay in', async () => {
    const card = await hoverLayer(
      window,
      window.getByTestId(`panel-tab-${OTHER_CHAT_CARD}`),
      window.getByTestId(`panel-tab-hover-card-${OTHER_CHAT_CARD}`),
    );
    expect(card).toEqual(allOf(false));
    const addTab = window.locator('[data-testid^="panel-add-tab-"]').first();
    const name = await addTab.getAttribute('aria-label');
    expect(name).toBeTruthy();
    expect(await hoverLayer(window, addTab, tooltip(name))).toEqual(
      allOf(false),
    );
  });

  test('the tooltip of the mark beside a rendered document is left out too', async () => {
    const mark = window
      .getByTestId('file-annotation-markers')
      .getByRole('button', { name: 'File comment thread', exact: true });
    expect(
      await hoverLayer(window, mark, tooltip('File comment thread')),
    ).toEqual(allOf(true));
  });
});
