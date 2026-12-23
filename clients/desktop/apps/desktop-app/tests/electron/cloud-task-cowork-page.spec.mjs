import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { stubSaveDialog } from './helpers/nativeStubBridge.mjs';
import { startCloudChatsWebCore } from './fixtures/cloudChatsWebCore.mjs';
import {
  agentTaskRow,
  BACKGROUND_AGENT,
  SEEDED_CATALOG,
  SEEDED_CLOUD_CHATS,
} from './fixtures/cloudChatsWorld.js';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';
import { sharedSkillCreates } from './mock-server/routes/cloud.mjs';

// CAN-6333: the seeded cloud task (CAN-6280) on the cowork page, where
// every cloud task opens since CAN-6175 R2b. Opening the task shows the chat
// panel with both of the task's chats, the root chat's transcript and its
// pending question, read through the desktop chat store's web core backend.
// CAN-6334: when that read fails, the page says why and offers Try again.
// CAN-6363: an idle chat's newest reply is settled, though the web core
// writes no turn timer rows. CAN-6367: a refused answer shows only the
// question card's own error. R2b: a chat's background agents and shells,
// from the web core's agent task rows, in the tray, with the subagent's row
// nested in its card.
// Answering the question from the composer and sending a message then reach
// the web core once each, and the reply comes back as chat events (CAN-6353).
// CAN-6543: a sleeping sandbox's File explorer says so and lists again once a
// turn wakes it.

const SENT = 'Book Studio B for Thursday at 3pm.';

/**
 * Launches the app against the seeded world, runs `body` with the window and
 * the fake web core, and closes both. `setup` changes the world before the
 * app first reads it.
 */
async function withSeededCoworkPage(body, setup = () => {}) {
  const cloud = await startCloudChatsWebCore();
  setup(cloud);
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'cloud-task-cowork-page-'),
  );
  const { electronApp } = await launchCanopy({
    userDataDir,
    env: {
      CANOPY_E2E_CLOUD_BASE_URL: cloud.baseUrl,
      CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
        'canopy-desktop-cloud-chats': true,
      }),
    },
  });
  // Main's own report of an IPC handler that threw, such as a local read
  // given a cloud id (CAN-6395).
  const handlerErrors = [];
  electronApp.on('console', (message) => {
    const text = message.text();
    if (text.includes('Error occurred in handler for'))
      handlerErrors.push(text);
  });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await connectMockCloudAccount(window, 'csk_cloud_chats');
    await body(window, cloud, handlerErrors, electronApp);
  } finally {
    await closeCanopy(electronApp, userDataDir);
    await cloud.close();
  }
}

/** Opens the seeded task, running `beforeOpen` once its row is listed. */
async function openSeededTask(window, beforeOpen = () => {}) {
  const task = window.locator(
    `[data-worktree-id="web-core:${SEEDED_CLOUD_CHATS.taskId}"]`,
  );
  await expect(task.first()).toBeVisible({ timeout: 30_000 });
  beforeOpen();
  await task.first().click();
  await expect(window.getByTestId('cowork-top-workspace-name')).toHaveText(
    SEEDED_CLOUD_CHATS.workspaceName,
  );
}

/** The wrapping label names the button and shares its action. */
function chatFileLink(window, name) {
  return window
    .getByTestId('chat-local-file-link')
    .and(window.getByRole('button', { name, exact: true }))
    .last();
}

/** Sends `text` from the shown chat's composer. */
async function send(window, text) {
  const composer = window
    .getByTestId('chat-panel')
    .first()
    .getByRole('textbox')
    .last();
  await composer.click();
  await composer.fill(text);
  await window.keyboard.press('Enter');
}

async function expectBothChats(window) {
  await expect(window.getByTestId('chat-panel')).toBeVisible();
  for (const chatId of [
    SEEDED_CLOUD_CHATS.rootChatId,
    SEEDED_CLOUD_CHATS.secondChatId,
  ])
    await expect(
      window.getByTestId(`panel-tab-panel-chat-web-core:${chatId}`),
    ).toBeVisible();
}

test('a seeded cloud task on the cowork page shows both chats, answers its question and sends', async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    await openSeededTask(window);
    await expect(window.getByTestId('cloud-chat-page')).toHaveCount(0);
    await expectBothChats(window);
    await expect(
      window.getByText('What do we still need before the launch?'),
    ).toBeVisible();
    await expect(
      window.getByText('Which room should I book for the demo?'),
    ).toBeVisible();

    // The pending question takes the composer's place; a single-choice
    // option answers it.
    await window.getByText('Studio B', { exact: true }).first().click();
    await expect
      .poll(() => cloud.world.state.answers.length, { timeout: 15_000 })
      .toBe(1);
    expect(cloud.world.state.answers[0]).toMatchObject({
      chatId: SEEDED_CLOUD_CHATS.rootChatId,
      questionId: SEEDED_CLOUD_CHATS.questionId,
      answers: { room: { selectedOptions: ['Studio B'] } },
    });
    await expect(window.getByTestId('chat-question-option-1')).toHaveCount(0);
    // The answered turn runs on to its reply. Core records no result for the
    // question's call, yet the call shows the question with its answer, not
    // an interruption, and the chat leaves running (CAN-6394).
    await expect(window.getByText('Studio B it is.')).toBeVisible();
    const answered = window.getByTestId('answered-question');
    await expect(answered).toBeVisible();
    await expect(answered.getByText('Studio B', { exact: true })).toBeVisible();
    await expect(window.getByText(/Interrupted/)).toHaveCount(0);
    await expect(window.getByTestId('chat-stop-generation')).toHaveCount(0);

    await send(window, SENT);
    await expect(window.getByText(`Seeded reply: ${SENT}`)).toBeVisible();
    expect(cloud.world.state.sends).toHaveLength(1);
    expect(cloud.world.state.sends[0]).toMatchObject({
      chatId: SEEDED_CLOUD_CHATS.rootChatId,
      text: SENT,
    });
    // The batch that commits the reply still reads Core's session as
    // streaming, with no turn: the turn is over (CAN-6396).
    await expect(window.getByTestId('chat-stop-generation')).toHaveCount(0);
  });
});

test('Stop ends a running cloud turn, and a turn the web core no longer knows settles quietly (CAN-6393)', async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    const pageErrors = [];
    window.on('pageerror', (error) => pageErrors.push(String(error)));
    cloud.world.state.questions = [];
    cloud.world.state.replyDelayMs = 120_000;
    // Core takes a while to start the turn, with none reported meanwhile.
    cloud.world.state.startDelayMs = 3_000;
    await openSeededTask(window);
    await expectBothChats(window);
    await send(window, 'Count to a thousand.');
    const stop = window.getByTestId('chat-stop-generation');
    // Stop can be pressed as soon as the message is sent, and stays while
    // Core starts the turn (CAN-6592).
    await expect(stop).toBeEnabled({ timeout: 2_000 });
    await expect.poll(() => cloud.world.state.sends.length).toBe(1);
    await window.waitForTimeout(1_500);
    expect(cloud.world.state.activeTurns).toEqual({});
    await expect(stop).toBeEnabled({ timeout: 100 });
    await expect
      .poll(() => Object.keys(cloud.world.state.activeTurns).length, {
        timeout: 15_000,
      })
      .toBe(1);

    // As the web core answered Stop before #8885: Core knows no such turn.
    const refused = [];
    cloud.world.state.extraAnswers.set('core.chat.turn.cancel', (params) => {
      refused.push(params);
      return {
        error: {
          kind: 'not_found',
          message:
            'agentic-core request failed with 404: Agent session turn not found',
          retry: { kind: 'never' },
        },
      };
    });
    const readsBefore = cloud.world.state.snapshotReads;
    await stop.click();
    await expect.poll(() => refused.length, { timeout: 15_000 }).toBe(1);
    // The chat is read again: nothing is left unhandled, and cloud chats
    // stay online.
    await expect
      .poll(() => cloud.world.state.snapshotReads, { timeout: 15_000 })
      .toBeGreaterThan(readsBefore);
    await window.waitForTimeout(1_000);
    expect(pageErrors.filter((error) => /turn not found/.test(error))).toEqual(
      [],
    );
    await expect(window.getByText('Cloud chats are offline')).toHaveCount(0);

    // The web core stops the turn by the id the receipt named.
    cloud.world.state.extraAnswers.delete('core.chat.turn.cancel');
    await stop.click();
    await expect(window.getByText('Stopped.')).toBeVisible();
    await expect(stop).toHaveCount(0);
    expect(cloud.world.state.cancels.at(-1)).toMatchObject({
      chatId: SEEDED_CLOUD_CHATS.rootChatId,
      turnId: `turn-${cloud.world.state.sends[0].commandId}`,
      reason: 'user',
    });
  });
});

test('Stop pressed while a cloud send is still in flight cancels its turn once, by the receipt (CAN-6592)', async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    cloud.world.state.questions = [];
    cloud.world.state.replyDelayMs = 120_000;
    // The web core answers the send late: its turn has no id to stop by yet.
    cloud.world.state.sendDelayMs = 3_000;
    await openSeededTask(window);
    await expectBothChats(window);
    await send(window, 'Count to a million.');
    const stop = window.getByTestId('chat-stop-generation');
    await expect(stop).toBeEnabled({ timeout: 2_000 });
    await expect.poll(() => cloud.world.state.sends.length).toBe(1);
    await stop.click();
    // Nothing names the turn until the send answers.
    expect(cloud.world.state.cancels).toEqual([]);
    await expect
      .poll(() => cloud.world.state.cancels.length, { timeout: 15_000 })
      .toBe(1);
    expect(cloud.world.state.cancels[0]).toMatchObject({
      chatId: SEEDED_CLOUD_CHATS.rootChatId,
      turnId: `turn-${cloud.world.state.sends[0].commandId}`,
      reason: 'user',
    });
    await expect(window.getByText('Stopped.')).toBeVisible({ timeout: 15_000 });
    await expect(stop).toHaveCount(0);
    // One press, one cancel, and the turn never ran its reply.
    expect(cloud.world.state.cancels).toHaveLength(1);
    await expect(
      window.getByText('Seeded reply: Count to a million.'),
    ).toHaveCount(0);
  });
});

test('a gateway that loses one cloud request leaves cloud chats online (CAN-6394)', async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    cloud.world.state.questions = [];
    await openSeededTask(window);
    await expectBothChats(window);
    // The sidebar's next re-read of the task meets a deploy closing its pod.
    cloud.failWithGateway('core.chat.task.list');
    await send(window, 'Ping.');
    await expect(window.getByText('Seeded reply: Ping.')).toBeVisible();
    await window.waitForTimeout(3_000);
    await expect(window.getByText('Cloud chats are offline')).toHaveCount(0);
    await expect(window.getByTestId('chat-panel')).toBeVisible();
    await send(window, 'Pong.');
    await expect(window.getByText('Seeded reply: Pong.')).toBeVisible();
  });
});

test("a running cloud turn's subagent card nests the subagent's own reply before the turn's reply commits", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    const chatId = SEEDED_CLOUD_CHATS.secondChatId;
    // The spawn call is in the running turn's live reply; the subagent's
    // own row is already in the transcript (55ea4e2123a).
    cloud.world.startBackgroundAgent(chatId, { replyCommitted: false });
    await openSeededTask(window);
    await expectBothChats(window);
    await window.getByTestId(`panel-tab-panel-chat-web-core:${chatId}`).click();
    const card = window.getByText('Explore agent (background)').first();
    await expect(card).toBeVisible();
    await expect(window.getByText('I see three config files.')).toHaveCount(0);
    await card.click();
    await expect(window.getByText('I see three config files.')).toBeVisible();
  });
});

test("a cloud task never hands its ids to this computer's worktree or file tree IPC (CAN-6395)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, _cloud, handlerErrors) => {
    await openSeededTask(window);
    await expectBothChats(window);
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.secondChatId}`,
      )
      .click();
    // A File explorer tab watches nothing on this computer.
    await window
      .getByTestId('panel-add-tab-group-chat')
      .click({ button: 'right' });
    await window.getByTestId('panel-add-menu-item-file-explorer').click();
    await expect(window.getByText('README.md').first()).toBeVisible({
      timeout: 15_000,
    });
    await window.waitForTimeout(1_000);
    expect(
      handlerErrors.filter((error) =>
        /worktree:get-path|file-tree:watch/.test(error),
      ),
    ).toEqual([]);
  });
});

test("a sleeping cloud sandbox's File explorer says so, lists once a turn wakes it, and drops a deleted row (CAN-6543)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    cloud.world.state.questions = [];
    cloud.world.state.sandboxAsleep = true;
    await openSeededTask(window);
    await expectBothChats(window);
    await window
      .getByTestId('panel-add-tab-group-chat')
      .click({ button: 'right' });
    await window.getByTestId('panel-add-menu-item-file-explorer').click();
    // The web core's reason crosses main's relay and the preload.
    await expect(window.getByTestId('files-tree-sandbox-sleeping')).toHaveText(
      'Project is sleeping. Send a message to wake it.',
      { timeout: 15_000 },
    );
    await expect(window.getByTestId('files-tree-folder-error')).toHaveCount(0);
    await expect(window.getByTestId('files-tree-sandbox-wake')).toHaveCount(0);

    // A sent turn wakes the sandbox; the explorer lists it with no refresh.
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.rootChatId}`,
      )
      .click();
    await send(window, 'Wake up.');
    await expect(window.getByText('Seeded reply: Wake up.')).toBeVisible();
    await window
      .locator('[role="tab"][data-panel-kind="file-explorer"]')
      .first()
      .click();
    const notes = window.locator('[data-file-tree-id$=":notes"]:visible');
    await expect(notes.first()).toBeVisible({ timeout: 15_000 });
    await expect(window.getByTestId('files-tree-sandbox-sleeping')).toHaveCount(
      0,
    );

    // A deleted folder's row leaves as the delete lands.
    await notes.first().click({ button: 'right' });
    await window.getByTestId('files-tree-action-delete').click();
    await window.getByTestId('files-tree-delete-confirm-button').click();
    await expect
      .poll(() => cloud.world.state.deletes.length, { timeout: 15_000 })
      .toBe(1);
    await expect(notes).toHaveCount(0);
    await expect(window.getByText('README.md').first()).toBeVisible();
  });
});

test("a cloud task whose chats don't load says why, and Try again loads them", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    // Refused once the sidebar has listed the task, so only the page's read
    // of the task fails, not the connection.
    const refusal = 'The chat list could not be read.';
    await openSeededTask(window, () =>
      cloud.world.state.extraAnswers.set('core.chat.list', () => ({
        error: {
          kind: 'internal',
          message: refusal,
          retry: { kind: 'never' },
        },
      })),
    );

    const notice = window.getByTestId('standalone-chat-load-error');
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(notice).toContainText('Couldn’t load this task’s chats');
    // The refusal rides behind Copy details, never in the copy.
    await expect(notice).not.toContainText(refusal);
    await expect(
      window.getByTestId('standalone-chat-load-copy-details'),
    ).toBeVisible();
    await expect(window.getByTestId('chat-panel')).toHaveCount(0);

    cloud.world.state.extraAnswers.delete('core.chat.list');
    await window.getByTestId('standalone-chat-load-retry').click();
    await expect(notice).toHaveCount(0);
    await expectBothChats(window);
  });
});

test("an idle cloud chat's newest reply is settled, with no question left preparing or Stop", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    // The question was answered elsewhere: the reply that asked it is idle.
    cloud.world.state.questions = [];
    // Just after a turn ends, the snapshot still reads Core's session as
    // streaming, with no turn (staging, 11 Nov 2026): nothing runs (CAN-6396).
    cloud.world.state.runtime[SEEDED_CLOUD_CHATS.rootChatId] = 'streaming';
    await openSeededTask(window);
    await expectBothChats(window);
    await expect(
      window.getByText('Before I book it, which room should I use?'),
    ).toBeVisible();
    // Both of the root chat's turns are settled and offer Copy.
    await expect(window.getByTestId('turn-copy-message')).toHaveCount(2);
    await expect(window.getByTestId('chat-stop-generation')).toHaveCount(0);
    await expect(window.getByTestId('ask-user-question-preparing')).toHaveCount(
      0,
    );
  });
});

test("a refused cloud question answer shows only the card's own error", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    cloud.world.state.extraAnswers.set('core.chat.question.respond', () => ({
      error: {
        kind: 'failed_precondition',
        message: 'The question is no longer open.',
        retry: { kind: 'never' },
      },
    }));
    await openSeededTask(window);
    await expectBothChats(window);
    await window.getByText('Studio B', { exact: true }).click();
    await expect(window.getByText("Couldn't send your answer")).toBeVisible();
    await expect(
      window.getByTestId('chat-state-command-failed-notice'),
    ).toHaveCount(0);
  });
});

/** The turn whose header this is. A head turn's header is portaled into the sticky prompt. */
async function turnOfHeader(panel, header) {
  const turnId = await header.evaluate((button) => {
    const sticky = button.closest('[data-sticky-user-message-id]');
    if (sticky) return sticky.getAttribute('data-sticky-user-message-id');
    const group = button.closest('[data-chat-turn-group]');
    return group ? group.getAttribute('data-chat-turn-group') : null;
  });
  if (!turnId) throw new Error('Opened turn header is not tied to a turn.');
  return panel.locator(
    `[data-chat-turn-group="${turnId.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"]`,
  );
}

/**
 * Compact detail folds a finished turn under its Worked header and keeps a
 * run as one closed line. Open that turn in the active chat, then the
 * "Ran 1 agent" line, so the spawn card's description is on screen.
 * PR #14099. A collapsed turn unmounts its steps. This spawn's line is
 * already on screen under a plain "Worked" header, which is not a fold
 * button, so either control is enough to start.
 */
async function openRanAgentLine(panel) {
  const header = panel
    .getByTestId('turn-work-header')
    .getByRole('button', { name: /^Agent steps/ })
    .last();
  const runInPanel = panel
    .getByTestId('chat-tool-step-group')
    .getByRole('button', { name: /^Ran 1 agent$/ });
  // A folded turn mounts the Agent steps button and unmounts its steps.
  // This spawn is a final "Ran 1 agent" line under a plain "Worked" header,
  // which is not that button. Wait until one of those controls is present.
  await expect
    .poll(
      async () =>
        (await header.isVisible()) || (await runInPanel.first().isVisible()),
      { timeout: 15_000 },
    )
    .toBe(true);
  const turn = (await header.isVisible())
    ? await turnOfHeader(panel, header)
    : panel;
  if (await header.isVisible()) {
    if ((await header.getAttribute('aria-expanded')) === 'false') {
      await header.click();
    }
    await expect(header).toHaveAttribute('aria-expanded', 'true');
  }
  const run = turn
    .getByTestId('chat-tool-step-group')
    .getByRole('button', { name: /^Ran 1 agent$/ });
  await expect(run).toBeVisible();
  if ((await run.getAttribute('aria-expanded')) === 'false') {
    await run.click();
  }
  await expect(run).toHaveAttribute('aria-expanded', 'true');
}

test("a cloud chat's background work shows in the tray and follows the web core's task rows", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    const chatId = SEEDED_CLOUD_CHATS.secondChatId;
    cloud.world.startBackgroundAgent(chatId);
    await openSeededTask(window);
    await expectBothChats(window);
    await window.getByTestId(`panel-tab-panel-chat-web-core:${chatId}`).click();
    // The subagent's own row nests in its spawn call's card, inside the
    // closed "Ran 1 agent" line.
    const panel = window.locator(
      `[data-testid="panel-content-chat"][data-panel-id="panel-chat-web-core:${chatId}"]`,
    );
    await openRanAgentLine(panel);
    await expect(
      window.getByText(BACKGROUND_AGENT.description).first(),
    ).toBeVisible();
    await expect(window.getByText('I see three config files.')).toHaveCount(0);
    const pill = window.getByTestId('composer-work-pill');
    await expect(pill).toHaveText(/Running\s*2/);
    await pill.click();
    // A running row also draws its label in two aria-hidden shimmer copies.
    await expect(
      window
        .getByTestId('composer-work-drawer-list')
        .getByText(BACKGROUND_AGENT.shellDescription)
        .first(),
    ).toBeVisible();

    // Core reports the subagent done: only the shell still runs.
    cloud.world.replaceAgentTasks(chatId, [
      agentTaskRow({
        taskId: 'e2e-task-survey',
        stateVersion: '2',
        spawnToolCallId: BACKGROUND_AGENT.spawnToolCallId,
        description: BACKGROUND_AGENT.description,
        background: true,
        status: 'completed',
        summary: 'Found three config files.',
        completedAtMs: Date.now(),
      }),
      agentTaskRow({
        taskId: 'e2e-task-shell',
        kind: 'background_shell',
        description: BACKGROUND_AGENT.shellDescription,
        native: { toolName: 'Bash' },
        background: true,
      }),
    ]);
    await expect(pill).toHaveText(/Running\s*1/);
    // The subagent's card, opened, shows how its task ended.
    await window.getByText('Explore agent (background)').first().click();
    await expect(window.getByText('I see three config files.')).toBeVisible();
    await window.getByText('Show result').first().click();
    await expect(
      window.getByText('Found three config files.').first(),
    ).toBeVisible();

    // A failed subagent shows its error on its card.
    cloud.world.replaceAgentTasks(chatId, [
      agentTaskRow({
        taskId: 'e2e-task-survey',
        stateVersion: '3',
        spawnToolCallId: BACKGROUND_AGENT.spawnToolCallId,
        description: BACKGROUND_AGENT.description,
        background: true,
        status: 'failed',
        error: { code: 'crashed', message: 'Subagent crashed' },
        completedAtMs: Date.now(),
      }),
      agentTaskRow({
        taskId: 'e2e-task-shell',
        kind: 'background_shell',
        description: BACKGROUND_AGENT.shellDescription,
        native: { toolName: 'Bash' },
        background: true,
      }),
    ]);
    await expect(window.getByText('Subagent crashed').first()).toBeVisible();
    await expect(pill).toHaveText(/Running\s*1/);

    // The task's Activity offers the background work it has data for, and
    // nothing that reads this computer (CAN-6430, CAN-6431).
    await window
      .locator('[data-testid^="panel-add-tab-"]')
      .first()
      .click({ button: 'right' });
    await expect(
      window.getByTestId(
        'panel-add-menu-item-activity-card-background-processes',
      ),
    ).toBeVisible();
    await expect(
      window.getByTestId('panel-add-menu-item-activity-card-cost'),
    ).toHaveCount(0);
    await expect(
      window.getByTestId('panel-add-menu-item-activity-card-summary'),
    ).toHaveCount(0);
    await window
      .getByTestId('panel-add-menu-item-activity-card-background-processes')
      .click();
    await expect(
      window
        .getByTestId('activity-card-section-background-processes')
        .getByText(BACKGROUND_AGENT.shellDescription)
        .first(),
    ).toBeVisible();

    // Core reports no background work, the shell included: the tray empties.
    cloud.world.replaceAgentTasks(chatId, []);
    await expect(pill).toHaveCount(0);
  });
});

test("a cloud task archives from its own tab's menu or its sidebar row, and a refusal stays in the dialog (CAN-6511)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud, handlerErrors) => {
    await openSeededTask(window);
    await expectBothChats(window);
    const row = window.locator(
      `[data-testid="worktree-row"][data-worktree-id="web-core:${SEEDED_CLOUD_CHATS.taskId}"]`,
    );

    // The task's own chat tab can't close; its menu archives the task.
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.rootChatId}`,
      )
      .click({ button: 'right' });
    await window.getByTestId('panel-tab-context-archive').click();
    const confirm = window.getByTestId('cloud-task-archive-confirm');
    await expect(confirm).toBeVisible();

    // A refusal keeps the dialog open and says so; the task stays.
    cloud.world.state.extraAnswers.set('core.chat.archive', () => ({
      error: {
        kind: 'unavailable',
        message: 'The web core is restarting.',
        retry: { kind: 'never' },
      },
    }));
    await window.getByTestId('cloud-task-archive-confirm-button').click();
    await expect(
      confirm.getByText("Couldn't archive the task. Try again."),
    ).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(row.first()).toBeVisible();

    // The sidebar row's Archive asks first, then archives once it's served.
    cloud.world.state.extraAnswers.delete('core.chat.archive');
    await row.first().click({ button: 'right' });
    await window.getByTestId('worktree-actions-menu-archive').first().click();
    const rowConfirm = window.getByTestId(
      'remote-control-delete-worktree-confirm',
    );
    await expect(rowConfirm).toBeVisible();
    await rowConfirm.getByRole('button', { name: /^Archive/ }).click();
    await expect(rowConfirm).toHaveCount(0);
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    expect(cloud.world.state.archived.has(SEEDED_CLOUD_CHATS.taskId)).toBe(
      true,
    );
    // The open task is left for home, and nothing local is asked about it.
    await expect(
      window.getByTestId('page-home').getByTestId('home-surface'),
    ).toBeVisible();
    await expect(window.getByTestId('cowork-top-workspace-name')).toHaveCount(
      0,
    );
    expect(
      handlerErrors.filter((error) =>
        error.includes(SEEDED_CLOUD_CHATS.taskId),
      ),
    ).toEqual([]);
  });
});

/** A manifest that lists `core.chat.delete` as served (CAN-7052). */
const SERVES_TASK_DELETE = () => ({
  result: {
    runtime: {
      runtimeId: 'web-core',
      hostId: 'web',
      authorityId: null,
      profile: 'core',
      daemonEpoch: 'e1',
      protocolVersions: [1],
      state: 'ready',
    },
    operations: [
      {
        name: 'core.chat.delete',
        kind: 'instruction',
        version: 1,
        placement: 'core-only',
        requiredGrants: ['core.chat.write'],
        available: true,
      },
    ],
    generatedAt: '2026-11-11T09:00:00.000Z',
  },
});

test('a cloud task offers Delete only where the web core serves it, and deletes it to the Trash after the same confirmation as the web (CAN-7052)', async () => {
  test.setTimeout(240_000);
  // Without a manifest that lists the delete, the row archives only.
  await withSeededCoworkPage(async (window, cloud) => {
    const row = window.locator(
      `[data-testid="worktree-row"][data-worktree-id="web-core:${SEEDED_CLOUD_CHATS.taskId}"]`,
    );
    await expect(row.first()).toBeVisible({ timeout: 30_000 });
    await row.first().click({ button: 'right' });
    await expect(
      window.getByTestId('worktree-actions-menu-archive').first(),
    ).toBeVisible();
    await expect(
      window.getByTestId('worktree-actions-menu-delete'),
    ).toHaveCount(0);
    await window.keyboard.press('Escape');
    expect(cloud.world.state.taskDeletes).toEqual([]);
  });

  await withSeededCoworkPage(
    async (window, cloud, handlerErrors) => {
      const taskId = SEEDED_CLOUD_CHATS.taskId;
      const row = window.locator(
        `[data-testid="worktree-row"][data-worktree-id="web-core:${taskId}"]`,
      );
      await expect(row.first()).toBeVisible({ timeout: 30_000 });
      await row.first().click({ button: 'right' });
      await expect(
        window.getByTestId('worktree-actions-menu-archive').first(),
      ).toBeVisible();
      await window.getByTestId('worktree-actions-menu-delete').first().click();

      // The web's own confirmation: what it removes and for how long.
      const confirm = window.getByTestId(
        'remote-control-delete-worktree-confirm',
      );
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText(
        'Deleted chats are kept for 7 days, then removed. You can restore it from Archived and deleted.',
      );

      // A refusal keeps the dialog open and says so; the task stays.
      cloud.world.state.extraAnswers.set('core.chat.delete', () => ({
        error: {
          kind: 'unavailable',
          message: 'The web core is restarting.',
          retry: { kind: 'never' },
        },
      }));
      await confirm.getByRole('button', { name: /^Delete/ }).click();
      await expect(
        confirm.getByText("Couldn't delete the task. Try again."),
      ).toBeVisible();
      await expect(row.first()).toBeVisible();

      // Tried again once it's served, the task goes to the Trash, once.
      cloud.world.state.extraAnswers.delete('core.chat.delete');
      await confirm.getByRole('button', { name: /^Delete/ }).click();
      await expect(confirm).toHaveCount(0);
      await expect(row).toHaveCount(0, { timeout: 15_000 });
      expect(cloud.world.state.trashed.has(taskId)).toBe(true);
      expect(cloud.world.state.taskDeletes).toEqual([
        expect.objectContaining({
          projectId: SEEDED_CLOUD_CHATS.workspaceId,
          worktreeId: taskId,
          action: { type: 'chat.close_tab', tabId: taskId, mode: 'discard' },
        }),
      ]);

      // It waits on the project's More page as deleted, and restores in place.
      const project = `web-core:${SEEDED_CLOUD_CHATS.workspaceId}`;
      await window
        .getByTestId(`sidebar-project-${project}-archived-link`)
        .click();
      const restore = window.getByTestId(
        `cloud-more-tasks-restore-work-entry:${taskId}`,
      );
      await expect(restore).toBeVisible({ timeout: 15_000 });
      await restore.click();
      await expect(row.first()).toBeVisible({ timeout: 15_000 });
      expect(cloud.world.state.trashed.has(taskId)).toBe(false);
      expect(handlerErrors.filter((error) => error.includes(taskId))).toEqual(
        [],
      );
    },
    (cloud) => {
      cloud.world.state.extraAnswers.set(
        'core.runtime.manifest.get',
        SERVES_TASK_DELETE,
      );
    },
  );
});

test("an archived cloud task waits on its project's More page, and Restore brings it back to the sidebar (CAN-6511)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud, handlerErrors) => {
    const taskId = SEEDED_CLOUD_CHATS.taskId;
    const project = `web-core:${SEEDED_CLOUD_CHATS.workspaceId}`;
    const row = window.locator(
      `[data-testid="worktree-row"][data-worktree-id="web-core:${taskId}"]`,
    );
    // Archived from the sidebar without opening it, the project is left with
    // no chat: its More page must stay over the cowork page's cold start.
    await expect(row.first()).toBeVisible({ timeout: 30_000 });
    await row.first().click({ button: 'right' });
    await window.getByTestId('worktree-actions-menu-archive').first().click();
    const rowConfirm = window.getByTestId(
      'remote-control-delete-worktree-confirm',
    );
    await rowConfirm.getByRole('button', { name: /^Archive/ }).click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });

    // The project's More row counts the archived task and opens its page.
    const more = window.getByTestId(`sidebar-project-${project}-archived-link`);
    await expect(more).toBeVisible({ timeout: 15_000 });
    await expect(more).toContainText('1');
    await more.click();
    const restore = window.getByTestId(
      `cloud-more-tasks-restore-work-entry:${taskId}`,
    );
    await expect(restore).toBeVisible({ timeout: 15_000 });
    await expect(
      window.getByTestId(`cloud-more-tasks-item-work-entry:${taskId}`),
    ).toContainText(SEEDED_CLOUD_CHATS.taskTitle);
    // It stays: a project with no chat left doesn't swap it for the cold
    // start.
    await window.waitForTimeout(1_500);
    await expect(restore).toBeVisible();

    // Restore brings the task back in place, and the page lets it go.
    await restore.click();
    await expect(row.first()).toBeVisible({ timeout: 15_000 });
    await expect(restore).toHaveCount(0);
    expect(cloud.world.state.restores).toEqual([
      expect.objectContaining({
        archiveId: `work-entry:${taskId}`,
        destinationScope: { workspaceId: SEEDED_CLOUD_CHATS.workspaceId },
        conflictPolicy: 'fail',
      }),
    ]);
    expect(cloud.world.state.archived.has(taskId)).toBe(false);
    // Nothing local is asked about the cloud project's archive.
    expect(
      handlerErrors.filter(
        (error) =>
          error.includes(SEEDED_CLOUD_CHATS.workspaceId) ||
          error.includes(taskId),
      ),
    ).toEqual([]);
  });
});

test("a cloud task's Activity lists its project's workspace files, adds and removes one, and shows no Summary (CAN-6568, CAN-7008)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    cloud.world.addWorkspaceFile({ name: 'ericeira_weather_next_5_days.csv' });
    await openSeededTask(window);
    await expectBothChats(window);

    // A task with files but no todos or background work shows its files in
    // the Activity card, never "No activity yet".
    await window.getByTestId('worktree-activity-card-toggle').click();
    const activity = window.locator('[data-testid="activity-card"]:visible');
    await expect(
      activity.getByTestId('activity-card-item-workspace-files'),
    ).toBeVisible({ timeout: 15_000 });
    await expect(activity.getByTestId('activity-card-empty')).toHaveCount(0);
    await window.getByTestId('worktree-activity-card-toggle').click();
    await window
      .locator('[data-testid^="panel-add-tab-"]')
      .first()
      .click({ button: 'right' });
    await expect(
      window.getByTestId('panel-add-menu-item-activity-card-summary'),
    ).toHaveCount(0);
    await window
      .getByTestId('panel-add-menu-item-activity-card-workspace-files')
      .click();
    const files = window.getByTestId('remote-control-workspace-files').first();
    await expect(
      files
        .getByTestId('workspace-file-row')
        .getByText('ericeira_weather_next_5_days.csv'),
    ).toBeVisible({ timeout: 15_000 });

    // Adding a file uploads its bytes through main in one keyed upload, and
    // the list shows it once the web core stores it (CAN-7008).
    await files.getByTestId('workspace-files-input').setInputFiles({
      name: 'studio_brief.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Book Studio B for Thursday.'),
    });
    await expect(
      files.getByTestId('workspace-file-row').getByText('studio_brief.txt'),
    ).toBeVisible({ timeout: 15_000 });
    const uploads = cloud.world.state.workspaceFileUploads;
    expect(uploads.map((call) => call.method)).toEqual([
      'worker.artifact.upload.open',
      'worker.artifact.upload.write',
      'worker.artifact.upload.commit',
    ]);
    expect(uploads[0].params).toMatchObject({
      artifactId: 'workspace-file:',
      name: 'studio_brief.txt',
      sizeBytes: 27,
    });

    // Replacing it uploads a new version that names the version it replaces,
    // read from the list at revision 2.
    const brief = cloud.world.state.workspaceFiles.find(
      (row) => row.name === 'studio_brief.txt',
    );
    const briefRow = files
      .getByTestId('workspace-file-row')
      .filter({ hasText: 'studio_brief.txt' });
    await briefRow.hover();
    await briefRow.getByTestId('workspace-file-replace').click();
    await files.getByTestId('workspace-files-input').setInputFiles({
      name: 'studio_brief.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Book Studio B for Friday instead.'),
    });
    await expect.poll(() => uploads.length, { timeout: 15_000 }).toBe(6);
    expect(uploads[3].params).toMatchObject({
      artifactId: `workspace-file:${brief.id}`,
      expectedVersionId: brief.versionId,
    });
    expect(
      cloud.world.state.workspaceFiles.find((row) => row.id === brief.id)
        .versionId,
    ).not.toBe(brief.versionId);

    // Removing one asks first, then removes it over the relay.
    const weather = files
      .getByTestId('workspace-file-row')
      .filter({ hasText: 'ericeira_weather_next_5_days.csv' });
    await weather.hover();
    await weather.getByTestId('workspace-file-remove').click();
    await files.getByTestId('workspace-file-remove-confirm').click();
    await expect(weather).toHaveCount(0, { timeout: 15_000 });
    expect(cloud.world.state.workspaceFiles.map((row) => row.name)).toEqual([
      'studio_brief.txt',
    ]);
  });
});

test('a cloud task with no workspace files adds its first one from Add, and again after removing it (CAN-7008)', async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    await openSeededTask(window);
    await expectBothChats(window);
    await window
      .locator('[data-testid^="panel-add-tab-"]')
      .first()
      .click({ button: 'right' });
    await window
      .getByTestId('panel-add-menu-item-activity-card-workspace-files')
      .click();
    const files = window.getByTestId('remote-control-workspace-files').first();
    await expect(files.getByText('No shared files yet.')).toBeVisible({
      timeout: 15_000,
    });

    // Add opens the picker even with no files; the pick uploads through main.
    const addFirst = async (name) => {
      const chooser = window.waitForEvent('filechooser');
      await window.getByTestId('workspace-files-header-add').first().click();
      await (
        await chooser
      ).setFiles({
        name,
        mimeType: 'text/plain',
        buffer: Buffer.from(`${name} body`),
      });
      await expect(
        files.getByTestId('workspace-file-row').filter({ hasText: name }),
      ).toBeVisible({ timeout: 15_000 });
    };
    await addFirst('first_brief.txt');

    // Removing the last file keeps the card and its Add.
    const row = files.getByTestId('workspace-file-row');
    await row.hover();
    await row.getByTestId('workspace-file-remove').click();
    await files.getByTestId('workspace-file-remove-confirm').click();
    await expect(files.getByText('No shared files yet.')).toBeVisible({
      timeout: 15_000,
    });
    expect(cloud.world.state.workspaceFiles).toEqual([]);
    await addFirst('second_brief.txt');
    expect(cloud.world.state.workspaceFiles.map((file) => file.name)).toEqual([
      'second_brief.txt',
    ]);
  });
});

test("a cloud chat's Plugins picker names each source and lists a curated skill once (CAN-6397)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window) => {
    await openSeededTask(window);
    await expectBothChats(window);
    // The second chat has no pending question, so its composer shows.
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.secondChatId}`,
      )
      .click();
    await window.getByTestId('chat-input-plus-button').last().click();
    await window.getByTestId('chat-plugins-button').click();
    const table = window.getByTestId('unified-table');
    await expect(
      table.getByText(SEEDED_CATALOG.marketplacePluginName, { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    // Source reads the web core's label, never a raw marketplace or
    // curated id.
    await expect(
      table.getByText(SEEDED_CATALOG.marketplaceLabel, { exact: true }),
    ).toBeVisible();
    await expect(
      table.locator('td', { hasText: /marketplace:|cloud-curated/ }),
    ).toHaveCount(0);
    // The curated skill is listed once, as its curated plugin.
    await expect(
      table.getByText(SEEDED_CATALOG.curatedName, { exact: true }),
    ).toHaveCount(1);
    // No row carries a date, so there is no column of dashes.
    await expect(
      table.getByRole('columnheader', { name: 'Last updated' }),
    ).toHaveCount(0);
  });
});

test("a cloud chat's tool approval shows in its composer, and Allow answers the web core (CAN-6515)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    await openSeededTask(window);
    await expectBothChats(window);
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.secondChatId}`,
      )
      .click();
    // Let the chat's approval stream open before Core asks.
    await window.waitForTimeout(1_000);
    cloud.world.raiseApproval(SEEDED_CLOUD_CHATS.secondChatId, {
      toolName: 'Bash',
      toolCallId: 'toolu_e2e_ls',
      command: 'ls -la notes',
    });
    const card = window.getByTestId('tool-approval-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('ls -la notes')).toBeVisible();
    // Cloud chats keep no approval rules: Allow once and Deny only.
    await expect(
      card.getByRole('button', { name: 'More allow options' }),
    ).toHaveCount(0);
    await window.getByTestId('tool-approval-allow').click();
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    expect(cloud.world.state.approvalAnswers).toEqual([
      expect.objectContaining({ decision: 'allow', stopTurn: false }),
    ]);
  });
});

test("a cloud chat's file link opens in the viewer, one outside the task folder is refused, and its Files panel renames and reopens a file (CAN-6587)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud) => {
    await openSeededTask(window);
    await expectBothChats(window);
    // The first chat waits on a question; the second takes a message.
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.secondChatId}`,
      )
      .click();
    await send(
      window,
      'See [the checklist](/vercel/sandbox/workspace/notes/checklist.md) and [the hosts file](/etc/hosts).',
    );
    const checklist = chatFileLink(window, 'the checklist');
    await expect(checklist).toBeVisible({ timeout: 15_000 });

    // A link into the task folder opens the file in the viewer, read over the
    // web core; one outside it is refused and opens nothing.
    await checklist.click();
    await expect(
      window.getByText('Write the announcement').first(),
    ).toBeVisible({ timeout: 15_000 });
    await chatFileLink(window, 'the hosts file').click();
    await expect(
      window.getByText("This file isn't in the task's folder").first(),
    ).toBeVisible();

    // The Files panel browses the task folder, renames a file there, and
    // opens it under its new name.
    await window
      .getByTestId('panel-add-tab-group-chat')
      .click({ button: 'right' });
    await window.getByTestId('panel-add-menu-item-file-explorer').click();
    const readme = window.getByText('README.md', { exact: true }).first();
    await expect(readme).toBeVisible({ timeout: 15_000 });
    await readme.click({ button: 'right' });
    await window.getByRole('menuitem', { name: 'Rename' }).click();
    const editor = window.getByTestId('files-tree-inline-editor');
    await editor.fill('LAUNCH.md');
    await editor.press('Enter');
    const renamed = window.getByText('LAUNCH.md', { exact: true }).first();
    await expect(renamed).toBeVisible({ timeout: 15_000 });
    expect(Object.keys(cloud.world.state.files)).toContain('LAUNCH.md');
    await renamed.click();
    await expect(
      window.getByText('Ship the cloud chats beta on Friday.').first(),
    ).toBeVisible({ timeout: 15_000 });
  });
});

test("a cloud chat's deliverable saves through main's save dialog, and opens from its saved copy while the sandbox sleeps (CAN-6587)", async () => {
  test.setTimeout(180_000);
  await withSeededCoworkPage(async (window, cloud, _errors, electronApp) => {
    const chatId = SEEDED_CLOUD_CHATS.secondChatId;
    const deliverableId = cloud.world.addDeliverable(chatId, {
      session: 'session-1',
      name: 'weather.csv',
      content: 'day,swell\nMonday,surfable\n',
    });
    await openSeededTask(window);
    await expectBothChats(window);
    await window.getByTestId(`panel-tab-panel-chat-web-core:${chatId}`).click();
    await send(
      window,
      'Saved [the forecast](/vercel/sandbox/workspace/deliverables/session-1/weather.csv).',
    );
    const link = chatFileLink(window, 'the forecast');
    await expect(link).toBeVisible({ timeout: 15_000 });
    await link.click();
    await expect(window.getByText(/surfable/).first()).toBeVisible({
      timeout: 15_000,
    });

    // Download asks main for a path; the renderer never names one, and main
    // writes there what it read over its own web core connection.
    const saveDir = mkdtempSync(path.join(os.tmpdir(), 'cloud-download-'));
    const chosen = path.join(saveDir, 'forecast.csv');
    let saveDialog;
    try {
      saveDialog = await stubSaveDialog(electronApp, {
        filePath: chosen,
      });
      // Download sits behind the file viewer header's ⋯ (CAN-8480).
      await window.getByTestId('file-viewer-more').first().click();
      await window
        .getByTestId('file-viewer-more-menu')
        .getByTestId('file-viewer-cloud-download')
        .click();
      await expect
        .poll(
          () => (existsSync(chosen) ? readFileSync(chosen, 'utf8') : null),
          {
            timeout: 15_000,
          },
        )
        .toBe('day,swell\nMonday,surfable\n');
      const saveCalls = await saveDialog.calls();
      expect(saveCalls).toHaveLength(1);
      expect(path.basename(saveCalls[0]?.defaultPath ?? '')).toBe(
        'weather.csv',
      );
      expect(cloud.world.state.artifactReads).toContainEqual(
        expect.objectContaining({
          artifactId: `deliverable:${deliverableId}`,
          scope: { chatId },
        }),
      );
    } finally {
      await saveDialog?.restore().catch(() => undefined);
      rmSync(saveDir, { recursive: true, force: true });
    }

    // Asleep, the sandbox serves no file, but a link to a deliverable the
    // viewer never opened reads its saved copy.
    const tidesId = cloud.world.addDeliverable(chatId, {
      session: 'session-1',
      name: 'tides.csv',
      content: 'time,tide\n06:00,flooding\n',
    });
    await window.getByTestId(`panel-tab-panel-chat-web-core:${chatId}`).click();
    await send(
      window,
      'And [the tides](/vercel/sandbox/workspace/deliverables/session-1/tides.csv).',
    );
    // The user's link can render before the mock turn starts, and that turn
    // wakes the sandbox. Wait until the turn has finished, then sleep it, so
    // the click reads the saved copy.
    await expect(
      window.getByText('Seeded reply: And the tides.').first(),
    ).toBeVisible({ timeout: 15_000 });
    const tides = chatFileLink(window, 'the tides');
    await expect(tides).toBeVisible({ timeout: 15_000 });
    cloud.world.state.sandboxAsleep = true;
    await tides.click();
    await expect(window.getByText(/flooding/).first()).toBeVisible({
      timeout: 15_000,
    });
    expect(cloud.world.state.artifactReads).toContainEqual(
      expect.objectContaining({
        artifactId: `deliverable:${tidesId}`,
        scope: { chatId },
      }),
    );
  });
});

test("a desktop skill shows in a cloud chat's Plugins picker and reaches the cloud account only once Add is pressed (CAN-6176)", async () => {
  test.setTimeout(240_000);
  sharedSkillCreates.length = 0;
  await withSeededCoworkPage(async (window) => {
    // A custom skill on this computer, made as the Skills page makes one.
    const saved = await window.evaluate(() =>
      window.canopyCore.invoke({
        kind: 'request',
        method: 'core.catalog.skill.custom.save',
        params: {
          name: 'release-notes',
          originalName: null,
          description: 'Writes the release notes.',
          body: '# Release notes\n\nList what changed since the last tag.\n',
          extraMetadata: null,
          preservedMetadata: null,
          files: null,
          _meta: { idempotencyKey: crypto.randomUUID() },
        },
      }),
    );
    expect(saved.ok).toBe(true);

    await openSeededTask(window);
    await expectBothChats(window);
    await window
      .getByTestId(
        `panel-tab-panel-chat-web-core:${SEEDED_CLOUD_CHATS.secondChatId}`,
      )
      .click();
    const openPicker = async () => {
      await window.getByTestId('chat-input-plus-button').last().click();
      await window.getByTestId('chat-plugins-button').click();
    };
    await openPicker();
    const item = window
      .getByTestId('remote-control-plugins-local-item')
      .filter({ hasText: 'release-notes' });
    await expect(item).toBeVisible({ timeout: 15_000 });
    await expect(item).toContainText('Add to cloud');

    // Add opens the consent, which lists what goes; Cancel sends nothing.
    await item.getByTestId('remote-control-plugins-local-add').click();
    const consent = window.getByTestId('cloud-copy-consent');
    await expect(consent).toBeVisible({ timeout: 15_000 });
    await expect(consent.getByTestId('cloud-copy-consent-sent')).toContainText(
      'SKILL.md',
      { timeout: 15_000 },
    );
    await consent.getByRole('button', { name: 'Cancel' }).click();
    await expect(consent).toHaveCount(0);
    expect(sharedSkillCreates).toHaveLength(0);

    // Add again, then Add in the consent: the skill goes once, privately.
    await item.getByTestId('remote-control-plugins-local-add').click();
    await expect(consent).toBeVisible({ timeout: 15_000 });
    const add = consent.getByTestId('cloud-copy-consent-add');
    await expect(add).toBeEnabled({ timeout: 15_000 });
    await add.click();
    await expect.poll(() => sharedSkillCreates.length).toBe(1);
    expect(sharedSkillCreates[0]).toMatchObject({ shareScope: 'private' });
    expect(sharedSkillCreates[0].rawSkill).toContain('release-notes');
    await expect(consent).toHaveCount(0, { timeout: 15_000 });
    // Nothing more goes after the dialog closes.
    await window.waitForTimeout(1_000);
    expect(sharedSkillCreates).toHaveLength(1);
  });
});
