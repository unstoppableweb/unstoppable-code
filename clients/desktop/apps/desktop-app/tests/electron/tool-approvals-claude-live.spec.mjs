import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { readChatStorageTabs } from './readChatStorage.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import {
  registerScenario,
  seedWorktreeChat,
  DEFAULT_MOCK_BASE_URL,
} from './seeders/index.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { stripHookErrorPrefix } from '../../../../packages/ui-shared/src/components/chat/tool-denial.ts';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const WORKTREE_BRANCH = 'demo-main';
const WORKSPACE_NAME = 'TypeScript pnpm Vite';

function readTabSessionApprovalRules(
  userDataDir,
  workspaceId,
  worktreeId,
  tabId,
) {
  let file;
  try {
    file = readChatStorageTabs(
      path.join(userDataDir, 'workspaces', workspaceId),
      worktreeId,
    );
  } catch {
    return undefined;
  }
  return file.tabs?.find((t) => t.id === tabId)?.sessionApprovalRules;
}

function readCompletedTurnTimer(userDataDir, workspaceId, worktreeId, tabId) {
  let file;
  try {
    file = readChatStorageTabs(
      path.join(userDataDir, 'workspaces', workspaceId),
      worktreeId,
    );
  } catch {
    return undefined;
  }
  const tab = file.tabs?.find((candidate) => candidate.id === tabId);
  return tab?.messages
    ?.flatMap((message) => message.blocks ?? [])
    .find((block) => block.type === 'turn_timer' && block.completedAt !== null);
}

function persistedToolResults(userDataDir) {
  const tabs = readChatStorageTabs(
    path.join(userDataDir, 'workspaces', WORKSPACE_ID),
    WORKTREE_ID,
  ).tabs;
  return (
    tabs
      ?.find((tab) => tab.id === 't1')
      ?.messages?.flatMap((message) => message.blocks ?? [])
      .filter((block) => block.type === 'tool_result') ?? []
  );
}

function rawPersistedErrorOutputs(userDataDir) {
  return persistedToolResults(userDataDir)
    .filter((block) => block.isError)
    .map((block) => block.output);
}

function persistedErrorOutputs(userDataDir) {
  return rawPersistedErrorOutputs(userDataDir).map(stripHookErrorPrefix);
}

async function watchForApprovalCard(window) {
  await window.evaluate(() => {
    const seen = { card: false };
    Reflect.set(window, '__can4811ApprovalCardSeen', seen);
    const check = () => {
      if (document.querySelector('[data-testid="tool-approval-card"]')) {
        seen.card = true;
      }
    };
    new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (
            added instanceof Element &&
            (added.matches('[data-testid="tool-approval-card"]') ||
              added.querySelector('[data-testid="tool-approval-card"]'))
          )
            seen.card = true;
        }
      }
      check();
    }).observe(document.body, {
      childList: true,
      subtree: true,
    });
    check();
  });
}

function approvalCardSeen(window) {
  return window.evaluate(
    () => Reflect.get(window, '__can4811ApprovalCardSeen')?.card,
  );
}

test.describe('live tool-approval round trip (Claude)', () => {
  test('an Ask-mode force-push is denied by a safety rule with a visible notice and no approval card', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE-SAFETY';
    const FOLLOW_UP_REPLY = 'The force-push was blocked by a safety rule';
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-safety-'),
    );
    const markerPath = path.join(userDataDir, 'safety-denied-ran');
    const command = `touch ${markerPath}; git push --force origin HEAD`;
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'ask' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [{ name: 'Bash', input: { command } }],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    let { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await window.evaluate(() =>
        window.api.savePreferences({ chatDetail: 'detailed' }),
      );
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('approval-mode-picker')).toHaveAttribute(
        'aria-label',
        'Tool approval mode, current mode Ask',
        { timeout: 15_000 },
      );

      await watchForApprovalCard(window);

      const panel = window.getByTestId('panel-content-chat');
      const composer = window.getByRole('textbox').first();
      await composer.fill(`[${CONVERSATION_MARKER}] Force-push this branch.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const notice = panel.getByTestId('approval-safety-denied-notice');
      await expect(notice).toBeVisible({ timeout: 60_000 });
      await expect(notice).toHaveAttribute('data-safety-reason', 'force-push');
      await expect(notice).toContainText(
        'Force-push blocked by a safety rule.',
      );
      await expect(notice).toContainText(
        'This call cannot be approved from a prompt.',
      );
      await expect(notice).toContainText('git push --force origin HEAD');
      await expect(notice).toHaveCount(1);

      const reply = panel.getByText(FOLLOW_UP_REPLY).first();
      await expect(reply).toBeVisible({ timeout: 90_000 });
      await expect
        .poll(() =>
          readCompletedTurnTimer(userDataDir, WORKSPACE_ID, WORKTREE_ID, 't1'),
        )
        .toBeTruthy();

      const noticeBeforeReply = await notice.evaluate((element, text) => {
        const walker = document.createTreeWalker(
          document.body,
          NodeFilter.SHOW_TEXT,
        );
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent?.includes(text)) {
            return Boolean(
              element.compareDocumentPosition(node) &
              Node.DOCUMENT_POSITION_FOLLOWING,
            );
          }
        }
        return false;
      }, FOLLOW_UP_REPLY);
      expect(noticeBeforeReply).toBe(true);
      const steps = panel.getByRole('button', { name: /^Agent steps/ }).first();
      if ((await steps.getAttribute('aria-expanded')) !== 'true')
        await steps.click();
      const blockedRow = panel
        .locator('[data-tool-name="Bash"][data-tool-status="blocked"]')
        .first();
      await expect(blockedRow).toBeVisible();
      await blockedRow.locator('button').first().click();
      await expect(blockedRow).toContainText(/blocked by safety rule/i);
      await expect(blockedRow).not.toContainText('user denied');
      await expect(blockedRow).not.toContainText('PreToolUse:');
      expect(
        await blockedRow.evaluate((row) => {
          const notice = document.querySelector(
            '[data-testid="approval-safety-denied-notice"]',
          );
          return (
            notice !== null &&
            Boolean(
              row.compareDocumentPosition(notice) &
              Node.DOCUMENT_POSITION_FOLLOWING,
            )
          );
        }),
      ).toBe(true);
      if ((await steps.getAttribute('aria-expanded')) === 'true')
        await steps.click();
      await expect(steps).toHaveAttribute('aria-expanded', 'false');
      await expect(notice).toBeVisible();

      expect(await approvalCardSeen(window)).toBe(false);
      expect(existsSync(markerPath)).toBe(false);
      const safetyMessage =
        'Blocked by a safety rule (force-push). This call cannot be approved from a prompt. Do not retry or repackage the blocked operation. Choose a safe alternative or explain the block to the user.';
      await expect
        .poll(() => persistedErrorOutputs(userDataDir))
        .toContainEqual(expect.stringContaining(safetyMessage));
      await test.info().attach('safety-denial-persisted-output.json', {
        body: JSON.stringify(rawPersistedErrorOutputs(userDataDir), null, 2),
        contentType: 'application/json',
      });

      const receipts = () =>
        readChatStorageTabs(
          path.join(userDataDir, 'workspaces', WORKSPACE_ID),
          WORKTREE_ID,
        )
          .tabs?.find((tab) => tab.id === 't1')
          ?.messages?.flatMap((message) => message.blocks ?? [])
          .filter((block) => block.type === 'approval_safety_denied_info') ??
        [];
      await expect.poll(() => receipts().length).toBe(1);
      expect(receipts()[0]).toEqual(
        expect.objectContaining({ reason: 'force-push', mode: 'ask' }),
      );

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      ({ electronApp } = await withBundledBinaryOverridesScrubbed(() =>
        launchCanopy({ userDataDir }),
      ));
      const restoredWindow = await electronApp.firstWindow();
      const restoredApp = new CanopyAppDriver(restoredWindow);
      await restoredApp.waitForShell({ timeout: 30_000 });
      await restoredApp.openMainPage();
      await restoredApp.selectWorktree(WORKTREE_BRANCH);
      await expect(
        restoredWindow.getByTestId('approval-safety-denied-notice'),
      ).toHaveCount(1, { timeout: 30_000 });
      expect(receipts()).toHaveLength(1);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('a live Bash tool call in Ask mode renders the approval card, pauses the turn timer, and Allow once completes the turn', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE1';
    const FOLLOW_UP_REPLY = 'Finished running the approved command';

    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-'),
    );
    const markerPath = '/tmp/canopy-approval-live-once-marker';
    rmSync(markerPath, { force: true });
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'ask' }],
    });

    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [
              {
                name: 'Bash',
                input: {
                  command: 'touch /tmp/canopy-approval-live-once-marker',
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);

      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await expect(
        window.getByRole('button', {
          name: `Collapse ${WORKSPACE_NAME}`,
        }),
      ).toBeVisible();
      await app.selectWorktree(WORKTREE_BRANCH);

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible();

      await expect(window.getByTestId('approval-mode-picker')).toHaveAttribute(
        'aria-label',
        'Tool approval mode, current mode Ask',
        { timeout: 15_000 },
      );

      const userMessage = `[${CONVERSATION_MARKER}] Run the approval-gated command.`;
      const composer = window.getByRole('textbox').first();
      await expect(composer).toBeVisible();
      await composer.click();
      await composer.fill(userMessage);
      await window.getByRole('button', { name: 'Send message' }).click();

      await expect(panel.getByText(userMessage).first()).toBeVisible({
        timeout: 30_000,
      });

      const card = window.getByTestId('tool-approval-card');
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(card).toContainText(
        'touch /tmp/canopy-approval-live-once-marker',
      );

      await window.evaluate(() =>
        window.api.savePreferences({ chatDetail: 'detailed' }),
      );
      const waitingCall = panel
        .locator('[data-tool-name="Bash"]')
        .filter({ hasText: 'canopy-approval-live-once-marker' });
      await expect(waitingCall).toHaveAttribute('data-tool-status', 'pending');
      await expect(waitingCall).toHaveAttribute(
        'data-tool-approval',
        'waiting',
      );
      await expect(waitingCall).toContainText('Waiting for approval');
      await expect(
        waitingCall.locator('[class*="canopy-text-shimmer"]'),
      ).toHaveCount(0);

      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(card).toBeVisible({ timeout: 30_000 });
      await expect(card).toContainText(
        'touch /tmp/canopy-approval-live-once-marker',
      );

      const timer = window.getByTestId('turn-timer');
      await expect(timer).toHaveAttribute('data-state', 'paused');

      await window.waitForTimeout(250);

      expect(existsSync(markerPath)).toBe(false);
      await window.getByTestId('tool-approval-allow').click();

      await expect(window.getByTestId('tool-approval-card')).toHaveCount(0);

      await expect(timer).not.toHaveAttribute('data-state', 'paused');
      await expect(panel.getByText(FOLLOW_UP_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });

      expect(existsSync(markerPath)).toBe(true);
      const steps = panel
        .getByTestId('turn-work-header')
        .getByRole('button', { name: /^Agent steps/ })
        .last();
      await expect(steps).toHaveAttribute('aria-expanded', 'false');
      await steps.click();
      await expect(waitingCall).toHaveAttribute('data-tool-status', 'success');
      await expect(waitingCall).not.toHaveAttribute(
        'data-tool-approval',
        'waiting',
      );

      await expect
        .poll(() =>
          readCompletedTurnTimer(userDataDir, WORKSPACE_ID, WORKTREE_ID, 't1'),
        )
        .toEqual(
          expect.objectContaining({
            accumulatedPausedDurationMs: expect.any(Number),
          }),
        );
      expect(
        readCompletedTurnTimer(userDataDir, WORKSPACE_ID, WORKTREE_ID, 't1')
          ?.accumulatedPausedDurationMs,
      ).toBeGreaterThanOrEqual(200);
    } finally {
      await closeCanopy(electronApp, userDataDir);
      rmSync(markerPath, { force: true });
    }
  });

  test('a live "Allow for this chat" decision persists a real sessionApprovalRules entry', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE2';
    const FOLLOW_UP_REPLY = 'Finished with a remembered rule';
    const UNASKED_REPLY = 'Ran the same command without asking';
    const TAB_ID = 'session-scope-live';

    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-session-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      activeTabId: TAB_ID,
      tabs: [{ id: TAB_ID, title: 'Session Scope Live', approvalMode: 'ask' }],
    });

    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [
              {
                name: 'Bash',
                input: {
                  command: 'touch /tmp/canopy-approval-live-session-marker',
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
          {
            toolCalls: [
              {
                name: 'Bash',
                input: {
                  command: 'touch /tmp/canopy-approval-live-session-marker',
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: UNASKED_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);

      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible();

      const userMessage = `[${CONVERSATION_MARKER}] Run the remembered command.`;
      const composer = window.getByRole('textbox').first();
      await expect(composer).toBeVisible();
      await composer.click();
      await composer.fill(userMessage);
      await window.getByRole('button', { name: 'Send message' }).click();

      await expect(panel.getByText(userMessage).first()).toBeVisible({
        timeout: 30_000,
      });

      const card = window.getByTestId('tool-approval-card');
      await expect(card).toBeVisible({ timeout: 60_000 });

      await window.getByLabel('More allow options').click();
      await window
        .getByRole('menuitem', { name: /Allow for this chat/ })
        .click();

      await expect(window.getByTestId('tool-approval-card')).toHaveCount(0);
      await expect(panel.getByText(FOLLOW_UP_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });

      await expect
        .poll(() =>
          readTabSessionApprovalRules(
            userDataDir,
            WORKSPACE_ID,
            WORKTREE_ID,
            TAB_ID,
          ),
        )
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ behavior: 'allow', origin: 'prompt' }),
          ]),
        );

      await watchForApprovalCard(window);
      await composer.click();
      await composer.fill(`[${CONVERSATION_MARKER}] Run it again.`);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(panel.getByText(UNASKED_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });
      expect(await approvalCardSeen(window)).toBe(false);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('Accept edits runs an in-worktree Read then Edit with no approval card', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE-READ-AUTO';
    const FOLLOW_UP_REPLY = 'Read and edited the notes file';
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-read-auto-'),
    );
    const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const target = path.join(
      seeded.workspaces[0].worktreePath,
      'can-4998-notes.md',
    );
    writeFileSync(target, 'line one\n');
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'auto' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [{ name: 'Read', input: { file_path: target } }],
            stopReason: 'tool_use',
          },
          {
            toolCalls: [
              {
                name: 'Edit',
                input: {
                  file_path: target,
                  old_string: 'line one',
                  new_string: 'line two',
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await window.evaluate(() =>
        window.api.savePreferences({ chatDetail: 'detailed' }),
      );
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('approval-mode-picker')).toHaveAttribute(
        'aria-label',
        'Tool approval mode, current mode Accept edits',
        { timeout: 15_000 },
      );

      await watchForApprovalCard(window);

      const panel = window.getByTestId('panel-content-chat');
      const composer = window.getByRole('textbox').first();
      await composer.fill(
        `[${CONVERSATION_MARKER}] Read the notes file, then edit it.`,
      );
      await window.getByRole('button', { name: 'Send message' }).click();

      await expect(panel.getByText(FOLLOW_UP_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });
      expect(await approvalCardSeen(window)).toBe(false);
      expect(readFileSync(target, 'utf8')).toContain('line two');
      await expect(
        panel.locator(
          '[data-tool-name="Read"][data-tool-status="pending"], [data-tool-name="Edit"][data-tool-status="pending"]',
        ),
      ).toHaveCount(0);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('an Ask-mode Read card names its file and Allow once reads it', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE-READ-ASK';
    const FOLLOW_UP_REPLY = 'Read the approved notes file';
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-read-ask-'),
    );
    const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const target = path.join(
      seeded.workspaces[0].worktreePath,
      'can-4998-notes.md',
    );
    writeFileSync(target, 'line one\n');
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'ask' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [{ name: 'Read', input: { file_path: target } }],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('approval-mode-picker')).toHaveAttribute(
        'aria-label',
        'Tool approval mode, current mode Ask',
        { timeout: 15_000 },
      );

      const panel = window.getByTestId('panel-content-chat');
      const composer = window.getByRole('textbox').first();
      await composer.fill(`[${CONVERSATION_MARKER}] Read the notes file.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const card = window.getByTestId('tool-approval-card');
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(
        card.getByTestId('tool-approval-relative-file-target'),
      ).toHaveText('can-4998-notes.md');

      await window.getByTestId('tool-approval-allow').click();
      await expect(window.getByTestId('tool-approval-card')).toHaveCount(0);
      await expect(panel.getByText(FOLLOW_UP_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });
      expect(readFileSync(target, 'utf8')).toBe('line one\n');
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('Accept edits still asks before a Read outside the worktree', async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CAPPROVELIVE-READ-AUTO-OUTSIDE';
    const FOLLOW_UP_REPLY = 'Read the approved outside file';
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-approval-live-read-outside-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const outside = path.join(
      mkdtempSync(path.join(os.tmpdir(), 'canopy-approval-outside-')),
      'can-4998-outside.md',
    );
    writeFileSync(outside, 'outside\n');
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'auto' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [{ name: 'Read', input: { file_path: outside } }],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('approval-mode-picker')).toHaveAttribute(
        'aria-label',
        'Tool approval mode, current mode Accept edits',
        { timeout: 15_000 },
      );

      const panel = window.getByTestId('panel-content-chat');
      const composer = window.getByRole('textbox').first();
      await composer.fill(`[${CONVERSATION_MARKER}] Read the outside file.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const card = window.getByTestId('tool-approval-card');
      await expect(card).toBeVisible({ timeout: 60_000 });
      await card.getByTestId('tool-approval-file-target').click();
      await expect(
        card.getByTestId('tool-approval-file-target-full'),
      ).toHaveText(outside);

      await window.getByTestId('tool-approval-allow').click();
      await expect(window.getByTestId('tool-approval-card')).toHaveCount(0);
      await expect(panel.getByText(FOLLOW_UP_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test("with shorter command output on, the project's file read rules apply to Bash commands", async () => {
    test.setTimeout(180_000);
    const CONVERSATION_MARKER = 'Canopy-CREADRULES';
    const RULE_REPLY = 'The project does not allow reading that file';
    const NOTES_REPLY = 'Read the project notes';
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-read-rules-live-'),
    );
    const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const { worktreePath } = seeded.workspaces[0];
    const settings = path.join(worktreePath, '.claude', 'settings.json');
    const rtkHistory = path.join(userDataDir, 'rtk', 'history.db');
    writeFileSync(path.join(worktreePath, '.env'), 'VALUE=env-file-line\n');
    const notes = path.join(worktreePath, 'notes.txt');
    writeFileSync(notes, 'notes-file-line\n');
    mkdirSync(path.join(worktreePath, 'nested', '.git'), { recursive: true });
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({ permissions: { deny: ['Read(./.env)'] } }),
    );
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', approvalMode: 'full-access' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [
          {
            toolCalls: [{ name: 'Bash', input: { command: 'cd nested' } }],
            stopReason: 'tool_use',
          },
          {
            toolCalls: [{ name: 'Bash', input: { command: 'cat ../.env' } }],
            stopReason: 'tool_use',
          },
          { text: RULE_REPLY, stopReason: 'end_turn' },
          {
            toolCalls: [{ name: 'Bash', input: { command: `cat "${notes}"` } }],
            stopReason: 'tool_use',
          },
          { text: NOTES_REPLY, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await window.evaluate(() =>
        window.api.savePreferences({ rtkEnabled: true }),
      );
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);

      const panel = window.getByTestId('panel-content-chat');
      const send = async (text, reply) => {
        await window
          .getByRole('textbox')
          .first()
          .fill(`[${CONVERSATION_MARKER}] ${text}`);
        await window.getByRole('button', { name: 'Send message' }).click();
        await expect(panel.getByText(reply).first()).toBeVisible({
          timeout: 90_000,
        });
        await expect(
          window.getByRole('button', { name: 'Stop generation', exact: true }),
        ).toHaveCount(0, { timeout: 30_000 });
      };

      await send('Show the env file.', RULE_REPLY);
      await expect
        .poll(() =>
          persistedToolResults(userDataDir).map((block) =>
            Boolean(block.isError),
          ),
        )
        .toEqual([false, true]);
      expect(JSON.stringify(persistedToolResults(userDataDir))).not.toContain(
        'env-file-line',
      );
      expect(existsSync(rtkHistory)).toBe(false);

      rmSync(settings);
      await send('Show the notes.', NOTES_REPLY);
      await expect
        .poll(() => JSON.stringify(persistedToolResults(userDataDir)))
        .toContain('notes-file-line');
      expect(existsSync(rtkHistory)).toBe(true);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });
});
