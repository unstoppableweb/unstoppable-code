// CAN-9507: no chat, workflow, phase or agent title reaches a session
// recording from the Subagents panels. The built app opens a chat's seeded
// Claude Code workflow run in Subagents (Tree and List view) and its agent's
// chat tab. Every text node and attribute outside a replay block
// (`ph-no-capture`) goes through the recorder's own masking, and what it would
// record must not carry a seeded title or a phase title's hash. The scan is
// generic, so a new surface that shows these titles unmasked fails here too.
// Run after the coordinated E2E build:
// pnpm run test:electron:built subagents-replay-masking.spec.mjs --reporter=line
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
// Matched case-insensitively, also as the URL-encoded, slug and form-encoded
// spellings that ids and attributes tend to carry.
const SECRETS = Object.values(TITLES).flatMap((title) =>
  [
    title,
    encodeURIComponent(title),
    title.replaceAll(' ', '-'),
    title.replaceAll(' ', '+'),
  ].map((spelling) => spelling.toLowerCase()),
);
// A phase id ends in a hash of the title, which a guessed title reproduces.
SECRETS.push(
  `:${workflowPhaseNodeId(RUN_ID, TITLES.phase).split(':').pop()}`.toLowerCase(),
);

/** A finished Claude Code Task call and its result. */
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
    // CLAUDE_CONFIG_DIR is the suite's provider-state/claude.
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
        // Its image's network-path source is one the chat's image rule
        // refuses, as it refuses a paired computer's plain-HTTP one.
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
          // A failed agent shows under Needs attention with its lineage.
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
                // A Task that started another, so the inspector's Started
                // field lists a child title.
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

/**
 * Every text node and attribute that names a title in the DOM, outside a
 * replay block, whose recorded value (through the recorder's own masking)
 * still names it.
 */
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
      // The recorder's own callbacks; the stand-in element answers its
      // masked-ancestor lookup with what the page found.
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
    // The seeded chat takes the active tab when it finishes restoring, so
    // let it render before adding Subagents beside it.
    await expect(window.getByText('Run the checks').first()).toBeVisible({
      timeout: 30_000,
    });

    await window
      .locator('[data-testid^="panel-add-tab-"]')
      .first()
      .click({ button: 'right' });
    await window.getByRole('menuitem', { name: /^Subagents$/ }).click();
    // On a loaded host a late restore can still take the tab back, so bring
    // Subagents forward until its Tree view shows.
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
    // The run's agents and phases come from the run state on disk.
    await expect(panel).toContainText(TITLES.run, { timeout: 30_000 });
    await expect(panel).toContainText('1 phase', { timeout: 30_000 });
    await expectMasked(window, 'Tree view');

    // Focusing the run mounts the focus bar, which names its parent chat.
    await panel
      .getByTestId('subagents-tree')
      .locator('.react-flow__node')
      .filter({ hasText: TITLES.run })
      .first()
      .dblclick();
    const focusBar = panel.getByTestId('subagents-focus-bar');
    await expect(focusBar).toBeVisible();
    await expectMasked(window, 'Tree view, run focused');
    // The Up button's tooltip names the parent too.
    await focusBar.getByRole('button', { name: /^Up to Zq / }).hover();
    await expect(
      window.getByText(/^Up to Zq /).filter({ visible: true }),
    ).toBeVisible();
    await expectMasked(window, 'the focus bar Up tooltip');
    await focusBar.getByRole('button', { name: 'Show all' }).click();
    await expect(focusBar).toBeHidden();

    // Needs attention draws the failed agent's lineage as an edge label,
    // outside the node wrappers.
    await panel.getByTestId('subagents-filter-attention').click();
    await expect(panel.getByText(/^via Zq /).first()).toBeVisible();
    await expectMasked(window, 'Tree view, Needs attention edge label');
    // The root picker lists chat titles.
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

    // The inspector's Started field lists the selected task's children.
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

    // The agent's prompt shows in its task bubble, which must never mount
    // an image the chat's image rule refuses (CAN-9485).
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
    // The task header loads with the transcript; the recipient options mount
    // only while the picker is open.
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
    // Another recipient is named in Send's tooltip, which opens in a portal.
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

    // Needs attention lists the failed agent with its lineage ("via …").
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
