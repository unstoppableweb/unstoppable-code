import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  ENTRY_ID,
  expandCoworkWorkspace,
  seedDeliveryCoworkWorkspace,
  WORKSPACE_ID,
} from './coworkWorkEntryDoneFixture.mjs';
import { startCloudChatsWebCore } from './fixtures/cloudChatsWebCore.mjs';
import { SEEDED_CLOUD_CHATS } from './fixtures/cloudChatsWorld.js';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';

async function offeredCards(window) {
  await window
    .locator('[data-testid^="panel-add-tab-"]')
    .first()
    .click({ button: 'right' });
  const items = window.locator(
    '[data-testid^="panel-add-menu-item-activity-card-"]',
  );
  await expect(items.first()).toBeVisible();
  const ids = await items.evaluateAll((nodes) =>
    nodes.map((node) =>
      (node.getAttribute('data-testid') ?? '').replace(
        'panel-add-menu-item-activity-card-',
        '',
      ),
    ),
  );
  await window.keyboard.press('Escape');
  return ids;
}

async function openActivity(window) {
  const page = window.getByTestId('page-chat');
  const toggle = page
    .getByTestId('panel-group-title-group-chat')
    .getByTestId('worktree-activity-card-toggle');
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true')
    await toggle.click();
  const card = page.getByTestId('activity-card-content');
  const environment = card.getByTestId('activity-card-row-environment');
  if ((await environment.getAttribute('aria-expanded')) !== 'true')
    await environment.click();
  return card;
}

async function expectLocalOpenIn(window) {
  const card = await openActivity(window);
  const actions = card.getByTestId('activity-card-row-actions');
  if ((await actions.getAttribute('aria-expanded')) !== 'true')
    await actions.click();
  await expect(card.getByTestId('worktree-open-trigger')).toBeVisible();
  await window
    .getByTestId('page-chat')
    .getByTestId('worktree-activity-card-toggle')
    .click();
}

function installCloudIdChannelSpy({ ipcMain }, ids) {
  if (typeof globalThis.__cloudIdChannelsTeardown === 'function') {
    globalThis.__cloudIdChannelsTeardown();
  }

  const handlers = ipcMain._invokeHandlers;
  if (!handlers || typeof handlers.entries !== 'function') {
    throw new Error('Expected ipcMain._invokeHandlers Map in Electron main.');
  }

  const reached = new Set();
  const restores = [];

  const note = (channel, args) => {
    let text = '';
    try {
      text = JSON.stringify(args) ?? '';
    } catch {
      text = '';
    }
    if (ids.some((id) => text.includes(id))) reached.add(channel);
  };

  const watch =
    (channel, handler) =>
    (event, ...args) => {
      note(channel, args);
      return handler(event, ...args);
    };

  const teardown = () => {
    while (restores.length > 0) {
      const restore = restores.pop();
      try {
        restore();
      } catch {}
    }
    if (globalThis.__cloudIdChannelsTeardown === teardown) {
      delete globalThis.__cloudIdChannelsTeardown;
    }
    if (globalThis.__cloudIdChannels === reached) {
      delete globalThis.__cloudIdChannels;
    }
  };

  try {
    let shellWrapped = 0;

    for (const [channel, handler] of [...handlers.entries()]) {
      const wrapped = watch(channel, handler);
      handlers.set(channel, wrapped);
      shellWrapped += 1;
      restores.push(() => {
        if (handlers.get(channel) === wrapped) {
          handlers.set(channel, handler);
        }
      });
    }

    const hadOwnHandle = Object.prototype.hasOwnProperty.call(
      ipcMain,
      'handle',
    );
    const originalHandleDescriptor = hadOwnHandle
      ? Object.getOwnPropertyDescriptor(ipcMain, 'handle')
      : undefined;
    const originalHandle = ipcMain.handle;
    const patchedHandle = (channel, handler) => {
      const wrapped = watch(channel, handler);
      const result = originalHandle.call(ipcMain, channel, wrapped);
      restores.push(() => {
        if (handlers.get(channel) === wrapped) {
          handlers.set(channel, handler);
        }
      });
      return result;
    };
    ipcMain.handle = patchedHandle;
    restores.push(() => {
      if (ipcMain.handle !== patchedHandle) return;
      if (hadOwnHandle) {
        if (originalHandleDescriptor?.configurable) {
          Object.defineProperty(ipcMain, 'handle', originalHandleDescriptor);
        } else {
          ipcMain.handle = originalHandle;
        }
      } else {
        delete ipcMain.handle;
      }
    });

    const hadOwnEmit = Object.prototype.hasOwnProperty.call(ipcMain, 'emit');
    const originalEmitDescriptor = hadOwnEmit
      ? Object.getOwnPropertyDescriptor(ipcMain, 'emit')
      : undefined;
    const originalEmit = ipcMain.emit;
    const patchedEmit = (channel, event, ...args) => {
      if (typeof channel === 'string') note(channel, args);
      return originalEmit.call(ipcMain, channel, event, ...args);
    };
    ipcMain.emit = patchedEmit;
    restores.push(() => {
      if (ipcMain.emit !== patchedEmit) return;
      if (hadOwnEmit) {
        if (originalEmitDescriptor?.configurable) {
          Object.defineProperty(ipcMain, 'emit', originalEmitDescriptor);
        } else {
          ipcMain.emit = originalEmit;
        }
      } else {
        delete ipcMain.emit;
      }
    });

    globalThis.__cloudIdChannels = reached;
    globalThis.__cloudIdChannelsTeardown = teardown;

    return {
      shellWrapped,
      totalWatched: shellWrapped,
    };
  } catch (error) {
    teardown();
    throw error;
  }
}

function teardownCloudIdChannelSpy() {
  const teardown = globalThis.__cloudIdChannelsTeardown;
  if (typeof teardown === 'function') {
    teardown();
  } else {
    delete globalThis.__cloudIdChannelsTeardown;
    delete globalThis.__cloudIdChannels;
  }
}

test("the Cowork tab strip and Activity follow each task's scope, local and cloud", async () => {
  test.setTimeout(180_000);
  const cloud = await startCloudChatsWebCore();
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'cloud-cowork-chrome-'),
  );
  let electronApp;
  let spyInstalled = false;
  try {
    seedDeliveryCoworkWorkspace(userDataDir);
    ({ electronApp } = await launchCanopy({
      userDataDir,
      env: {
        CANOPY_E2E_CLOUD_BASE_URL: cloud.baseUrl,
        CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
          'canopy-desktop-cloud-chats': true,
        }),
      },
    }));
    const spyInstall = await electronApp.evaluate(installCloudIdChannelSpy, [
      'web-core:',
      SEEDED_CLOUD_CHATS.taskId,
      SEEDED_CLOUD_CHATS.workspaceId,
    ]);
    spyInstalled = true;
    expect(spyInstall.totalWatched).toBeGreaterThan(0);

    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await connectMockCloudAccount(window, 'csk_cloud_chats');

    await expandCoworkWorkspace(window, WORKSPACE_ID);
    await window.getByTestId(`sidebar-work-entry-${ENTRY_ID}`).click();
    await expectLocalOpenIn(window);
    const local = await offeredCards(window);
    expect(local).toEqual(expect.arrayContaining(['summary', 'notes']));

    const task = window.locator(
      `[data-worktree-id="web-core:${SEEDED_CLOUD_CHATS.taskId}"]`,
    );
    await expect(task.first()).toBeVisible({ timeout: 30_000 });
    await task.first().click();
    await expect(window.getByTestId('page-chat')).toHaveAccessibleName(
      SEEDED_CLOUD_CHATS.workspaceName,
    );
    const card = await openActivity(window);
    await expect(card.getByTestId('cowork-workspace-name')).toHaveText(
      SEEDED_CLOUD_CHATS.workspaceName,
    );
    await expect(card.getByTestId('worktree-open-trigger')).toHaveCount(0);
    await window
      .getByTestId('page-chat')
      .getByTestId('worktree-activity-card-toggle')
      .click();
    const cloudCards = await offeredCards(window);
    expect(cloudCards).toEqual(
      expect.arrayContaining(['todo', 'background-processes', 'mcp-servers']),
    );
    for (const local of [
      'summary',
      'notes',
      'cost',
      'memory',
      'prompts',
      'scripts',
      'hooks',
    ])
      expect(cloudCards).not.toContain(local);

    await expandCoworkWorkspace(window, WORKSPACE_ID);
    await window.getByTestId(`sidebar-work-entry-${ENTRY_ID}`).click();
    await expectLocalOpenIn(window);

    await window.waitForTimeout(1_000);
    const reached = await electronApp.evaluate(() => [
      ...globalThis.__cloudIdChannels,
    ]);
    expect(reached).toContain('canopy-core:relay');
    expect(
      reached.filter((channel) => channel !== 'canopy-core:relay'),
    ).toEqual([]);
  } finally {
    try {
      if (electronApp && spyInstalled) {
        await electronApp
          .evaluate(teardownCloudIdChannelSpy)
          .catch(() => undefined);
      }
      if (electronApp) {
        await closeCanopy(electronApp, userDataDir);
      }
    } finally {
      await cloud.close();
    }
  }
});
