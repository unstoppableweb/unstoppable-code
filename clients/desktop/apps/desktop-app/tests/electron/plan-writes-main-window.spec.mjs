import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { closeCanopy } from './launchCanopy.mjs';
import { SEEDED_CHAT_TAB_ID } from './panelHarness.mjs';
import {
  buildPanelPlan,
  PLAN_PANEL_WORKSPACE_ID,
  PLAN_PANEL_WORKTREE_ID,
  openPlansListTab,
  planDocumentPanel,
  planGroupOf,
  seedPlanPanelWorktree,
} from './planPanelHarness.mjs';

const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';
const DETECTED_FILE = 'e2e/plan.md';
const DETECTED_CONTENT =
  '# Detected E2E plan\n\nA plan an agent wrote in the chat.\n\n## Phase 1\n\n- Track it.\n';

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function savedTrackedPlans(userDataDir) {
  return (
    readJson(
      path.join(
        userDataDir,
        'workspaces',
        PLAN_PANEL_WORKSPACE_ID,
        'plans',
        `${PLAN_PANEL_WORKTREE_ID}.json`,
      ),
    )?.plans ?? []
  );
}

function detectedPlansPath(userDataDir) {
  return path.join(
    userDataDir,
    'workspaces',
    PLAN_PANEL_WORKSPACE_ID,
    'detected-plans',
    `${PLAN_PANEL_WORKTREE_ID}.json`,
  );
}

function savedDetectedPlans(userDataDir) {
  return readJson(detectedPlansPath(userDataDir))?.entries ?? [];
}

function seedDetectedPlan(userDataDir, id) {
  const filePath = detectedPlansPath(userDataDir);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id,
          sourceRepoId: WORKSPACE_ROOT_REPO_ID,
          sourceFilePath: DETECTED_FILE,
          status: 'detected',
          bannerSeen: false,
          detectedInChatId: SEEDED_CHAT_TAB_ID,
          detectedAt: '2026-11-25T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  );
}

function launchWithDetectedPlan(id) {
  return seedPlanPanelWorktree({
    plans: [],
    onBeforeLaunch: ({ userDataDir }) => {
      seedDetectedPlan(userDataDir, id);
      const planPath = path.join(
        userDataDir,
        'workspaces',
        PLAN_PANEL_WORKSPACE_ID,
        'worktrees',
        PLAN_PANEL_WORKTREE_ID,
        DETECTED_FILE,
      );
      mkdirSync(path.dirname(planPath), { recursive: true });
      writeFileSync(planPath, DETECTED_CONTENT, 'utf8');
    },
  });
}

test.describe('Main-window plan writes (CAN-4165)', () => {
  test('Hide hides a plan, and opening a pending plan creates it', async () => {
    const pendingPlanId = 'e2e-pending-plan';
    const hiddenPlanId = 'e2e-hide-plan';
    const { electronApp, userDataDir, window } = await seedPlanPanelWorktree({
      plans: [
        buildPanelPlan({
          id: hiddenPlanId,
          title: 'E2E plan to hide',
          updatedAt: '2026-11-25T00:00:00.000Z',
        }),
      ],
      chatTab: {
        planMode: true,
        pendingPlanExit: {
          plan: '# E2E pending plan\n\nA plan waiting for review.',
          source: 'claude',
        },
        pendingPlanExitRequestId: 'e2e-plan-request',
        trackedPlanId: pendingPlanId,
      },
    });
    try {
      const plansTab = await openPlansListTab(window);
      const primaryList = plansTab.getByTestId('plans-primary-list');
      await expect(
        primaryList.getByTestId(`activity-plan-row-${hiddenPlanId}`),
      ).toBeVisible();
      await plansTab
        .getByTestId(`activity-plan-toggle-hidden-${hiddenPlanId}`)
        .click();
      await expect
        .poll(() =>
          savedTrackedPlans(userDataDir)
            .filter((plan) => plan.id === hiddenPlanId)
            .map((plan) => plan.hidden === true),
        )
        .toEqual([true]);
      await expect(
        primaryList.getByTestId(`activity-plan-row-${hiddenPlanId}`),
      ).toHaveCount(0);
      await expect(plansTab.getByTestId('activity-plans-hidden')).toContainText(
        '1 hidden',
      );

      await expect(window.getByTestId('chat-plan-approval')).toBeVisible();
      await window.getByTestId('chat-plan-explore').click();
      await expect
        .poll(() =>
          savedTrackedPlans(userDataDir)
            .filter((plan) => plan.id === pendingPlanId)
            .map((plan) => plan.reviewStatus),
        )
        .toEqual(['pending']);
      await expect
        .poll(() => planGroupOf(electronApp, window, pendingPlanId))
        .not.toBeNull();
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('Track plan imports a detected plan and marks it imported', async () => {
    const detectedId = 'e2e-detected-track';
    const { electronApp, userDataDir, window } =
      await launchWithDetectedPlan(detectedId);
    try {
      const banner = window.getByTestId('plan-detection-banner');
      await expect(banner).toContainText('Track plan.md as a plan?');
      await window.getByTestId('plan-detection-banner-import').click();

      await expect.poll(() => savedTrackedPlans(userDataDir).length).toBe(1);
      const [plan] = savedTrackedPlans(userDataDir);
      expect({
        source: plan.source,
        sourceFilePath: plan.sourceFilePath,
        content: plan.content,
      }).toEqual({
        source: 'imported',
        sourceFilePath: DETECTED_FILE,
        content: DETECTED_CONTENT,
      });
      await expect
        .poll(() =>
          savedDetectedPlans(userDataDir).map((entry) => ({
            id: entry.id,
            status: entry.status,
            importedPlanId: entry.importedPlanId,
          })),
        )
        .toEqual([
          { id: detectedId, status: 'imported', importedPlanId: plan.id },
        ]);
      await expect(banner).toHaveCount(0);
      await expect
        .poll(() => planGroupOf(electronApp, window, plan.id))
        .not.toBeNull();
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test("the banner's dismiss marks a detected plan seen", async () => {
    const detectedId = 'e2e-detected-dismiss';
    const { electronApp, userDataDir, window } =
      await launchWithDetectedPlan(detectedId);
    try {
      const banner = window.getByTestId('plan-detection-banner');
      await expect(banner).toBeVisible();
      await window.getByTestId('plan-detection-banner-dismiss').click();

      await expect
        .poll(() =>
          savedDetectedPlans(userDataDir).map((entry) => ({
            id: entry.id,
            status: entry.status,
            bannerSeen: entry.bannerSeen,
          })),
        )
        .toEqual([{ id: detectedId, status: 'detected', bannerSeen: true }]);
      await expect(banner).toHaveCount(0);
      expect(savedTrackedPlans(userDataDir)).toEqual([]);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });
});

const UNSENT_PLAN = 'e2e-unsent-plan';
const UNSENT = 'e2e-unsent-comment';
const OLD_WORDS = 'Which step is first?';
const NEW_WORDS = 'Which step is the last one?';

async function withUnsentComment(work) {
  const plan = {
    ...buildPanelPlan({
      id: UNSENT_PLAN,
      title: 'E2E unsent plan',
      updatedAt: '2026-11-25T00:00:00.000Z',
    }),
    commentThreads: [
      {
        id: 'e2e-unsent-thread',
        status: 'open',
        createdAt: '2026-11-25T00:00:00.000Z',
        anchor: { quote: '', unanchored: true },
        anchorState: 'matched',
        comments: [
          {
            id: UNSENT,
            author: 'user',
            body: OLD_WORDS,
            createdAt: '2026-11-25T00:00:00.000Z',
            staged: true,
          },
        ],
      },
    ],
  };
  const { electronApp, userDataDir, window } = await seedPlanPanelWorktree({
    plans: [plan],
    chatTab: {
      planMode: true,
      pendingPlanExit: { plan: plan.content, source: 'claude' },
      pendingPlanExitRequestId: 'e2e-unsent-request',
      trackedPlanId: UNSENT_PLAN,
    },
  });
  try {
    await window.getByTestId('chat-plan-explore').click();
    const panel = planDocumentPanel(window, UNSENT_PLAN);
    await expect(panel).toContainText(OLD_WORDS);
    await electronApp.evaluate(({ ipcMain }) => {
      const channel = 'chat:send-message';
      globalThis.__sentPlanComments = [];
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, request) => {
        globalThis.__sentPlanComments.push(request.text);
      });
    });
    await work({
      window,
      panel,
      sentWords: () =>
        electronApp.evaluate(
          (_electron, words) =>
            globalThis.__sentPlanComments.map((text) =>
              words.filter((each) => text.includes(each)),
            ),
          [OLD_WORDS, NEW_WORDS],
        ),
      savedWords: () =>
        savedTrackedPlans(userDataDir)[0]?.commentThreads?.[0]?.comments[0]
          ?.body,
    });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
}

test.describe('A submit of plan comments (CAN-4165)', () => {
  for (const [place, submitTestId, boxTestId] of [
    ['the plan', 'plan-comments-submit', 'plan-explore-comments-tray'],
    ['the approval box', 'chat-plan-send-comments', 'chat-plan-approval'],
  ])
    test(`a submit from ${place} sends nothing while an edit is open, and then the new text`, () =>
      withUnsentComment(async ({ window, panel, sentWords, savedWords }) => {
        const submit = window.getByTestId(submitTestId);
        const reason = window
          .getByTestId(boxTestId)
          .getByText('Save or cancel your edit first.');
        const editBox = panel.getByTestId(`plan-comment-edit-input-${UNSENT}`);
        await panel.getByTestId(`plan-comment-edit-${UNSENT}`).click();
        await editBox.fill(NEW_WORDS);

        await expect(reason).toBeVisible();
        await expect(submit).toBeDisabled();
        await submit.click({ force: true });
        expect(await sentWords()).toEqual([]);
        await expect(editBox).toHaveValue(NEW_WORDS);

        await panel.getByTestId(`plan-comment-edit-save-${UNSENT}`).click();
        await expect.poll(savedWords).toBe(NEW_WORDS);
        await expect(reason).toHaveCount(0);
        await submit.click();
        await expect.poll(sentWords).toEqual([[NEW_WORDS]]);
      }));

  test('a press from the approval box that was taken while its button was on sends nothing when an edit is open by then', () =>
    withUnsentComment(async ({ window, panel, sentWords, savedWords }) => {
      const send = window.getByTestId('chat-plan-send-comments');
      await expect(send).toBeEnabled();
      await send.evaluate((button) => {
        const props = Object.keys(button).find((key) =>
          key.startsWith('__reactProps$'),
        );
        globalThis.__pressTakenEarlier = button[props].onClick;
      });
      await panel.getByTestId(`plan-comment-edit-${UNSENT}`).click();
      await panel
        .getByTestId(`plan-comment-edit-input-${UNSENT}`)
        .fill(NEW_WORDS);
      await expect(send).toBeDisabled();

      await window.evaluate(() => globalThis.__pressTakenEarlier());

      await panel.getByTestId(`plan-comment-edit-save-${UNSENT}`).click();
      await expect.poll(savedWords).toBe(NEW_WORDS);
      expect(await sentWords()).toEqual([]);
      await send.click();
      await expect.poll(sentWords).toEqual([[NEW_WORDS]]);
    }));

  test('the other choices of the approval box stay on while an edit is open', () =>
    withUnsentComment(async ({ window, panel }) => {
      const box = window.getByTestId('chat-plan-approval');
      const send = box.getByTestId('chat-plan-send-comments');
      const others = () =>
        box.evaluate((root) =>
          [...root.querySelectorAll('[role="group"] button')]
            .filter(
              ({ dataset }) => dataset.testid !== 'chat-plan-send-comments',
            )
            .map((button) => [button.dataset.testid, button.disabled]),
        );
      await expect(send).toBeEnabled();
      const before = await others();
      expect(before).toContainEqual(['chat-plan-implement', false]);

      await panel.getByTestId(`plan-comment-edit-${UNSENT}`).click();
      await expect(send).toBeDisabled();
      expect(await others()).toEqual(before);

      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(send).toBeEnabled();
    }));

  test('control: a submit without an open edit sends the comment', () =>
    withUnsentComment(async ({ panel, sentWords }) => {
      const submit = panel.getByTestId('plan-comments-submit');
      await submit.click();
      await expect.poll(sentWords).toEqual([[OLD_WORDS]]);
      await expect(submit).toHaveCount(0);
    }));
});
