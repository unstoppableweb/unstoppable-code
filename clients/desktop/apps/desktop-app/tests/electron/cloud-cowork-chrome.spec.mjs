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

// CAN-6175 R14: the cowork page's chrome follows each task's scope in the
// running app. A local cowork task and the seeded cloud task (CAN-6280) open
// side by side in one window: the local task's top bar offers Open in and its
// add menu offers the sections this computer serves; the cloud task's top bar
// has no Open in, since a cloud project has no folder here, and its add menu
// offers the sections the web core feeds, including MCP servers from the
// chat's catalog (CAN-6608). No IPC handler on main is given a cloud id.

/** The activity cards the open add menu offers, by section id. */
async function offeredCards(window) {
  await window.locator('[data-testid^="panel-add-tab-"]').first().click();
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

function openIn(window) {
  return window
    .getByTestId('cowork-top-bar')
    .locator('[data-testid^="worktree-open"]');
}

/**
 * Installs the main-process IPC channel spy for cloud ids.
 *
 * On B2 builds (`globalThis.__CANOPY_E2E_B2_OVERRIDE__` present), B2 manifest
 * invoke channels are intercepted through `overrideInvoke` so the real B2 shell
 * proxy remains registered on `ipcMain._invokeHandlers`, survives B2
 * crash-restart and proxy reinstall, and preserves push-before-reply ordering
 * via `forward(event, ...args)`. Non-manifest shell-local invoke channels (such
 * as `canopy-core:relay`) and legacy builds wrap `ipcMain._invokeHandlers`
 * directly. One-way sends and sync calls are observed via `ipcMain.emit`.
 * `globalThis.__cloudIdChannelsTeardown()` restores every override and patch.
 */
function installCloudIdChannelSpy({ ipcMain }, ids) {
  const B2_OVERRIDE_KEY = '__CANOPY_E2E_B2_OVERRIDE__';
  const NON_MANIFEST_ERROR_PREFIX =
    'Cannot override non-manifest B2 invoke channel ';

  if (typeof globalThis.__cloudIdChannelsTeardown === 'function') {
    globalThis.__cloudIdChannelsTeardown();
  }

  const handlers = ipcMain._invokeHandlers;
  if (!handlers || typeof handlers.entries !== 'function') {
    throw new Error('Expected ipcMain._invokeHandlers Map in Electron main.');
  }

  const reached = new Set();
  const restores = [];
  const b2OverriddenChannels = new Set();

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

  const isNonManifestChannelError = (error) =>
    error instanceof Error &&
    error.message.startsWith(NON_MANIFEST_ERROR_PREFIX);

  const teardown = () => {
    while (restores.length > 0) {
      const restore = restores.pop();
      try {
        restore();
      } catch {
        // Continue restoring remaining overrides and ipcMain hooks.
      }
    }
    if (globalThis.__cloudIdChannelsTeardown === teardown) {
      delete globalThis.__cloudIdChannelsTeardown;
    }
    if (globalThis.__cloudIdChannels === reached) {
      delete globalThis.__cloudIdChannels;
    }
  };

  const tryOverrideViaB2 = (channel) => {
    if (b2OverriddenChannels.has(channel)) {
      return { handled: true, rollback: null };
    }
    const b2Override = globalThis[B2_OVERRIDE_KEY];
    if (!b2Override || typeof b2Override.overrideInvoke !== 'function') {
      return { handled: false, rollback: null };
    }
    try {
      const restore = b2Override.overrideInvoke(
        channel,
        (forward, event, ...args) => {
          note(channel, args);
          return forward(event, ...args);
        },
      );
      b2OverriddenChannels.add(channel);
      let undone = false;
      const undo = () => {
        if (undone) return;
        undone = true;
        b2OverriddenChannels.delete(channel);
        restore();
      };
      restores.push(undo);
      return { handled: true, rollback: undo };
    } catch (error) {
      if (isNonManifestChannelError(error)) {
        return { handled: false, rollback: null };
      }
      throw error;
    }
  };

  try {
    const initialB2Override = globalThis[B2_OVERRIDE_KEY];
    const hasB2Override = Boolean(
      initialB2Override &&
      typeof initialB2Override.overrideInvoke === 'function',
    );
    let b2Overridden = 0;
    let shellWrapped = 0;

    for (const [channel, handler] of [...handlers.entries()]) {
      if (tryOverrideViaB2(channel).handled) {
        b2Overridden += 1;
        continue;
      }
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
      const b2Result = tryOverrideViaB2(channel);
      if (b2Result.handled) {
        try {
          return originalHandle.call(ipcMain, channel, handler);
        } catch (error) {
          b2Result.rollback?.();
          throw error;
        }
      }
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

    // A renderer's send / sendSync reaches its ipcMain.on listeners through emit.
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
      hasB2Override,
      b2Overridden,
      shellWrapped,
      totalWatched: b2Overridden + shellWrapped,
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

test("the cowork top bar and activity rail follow each task's scope, local and cloud", async () => {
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
    // Every IPC channel a cloud id reaches, invoked or sent. Only the web core
    // relay may take one; a local handler's refusal of a cloud id need not
    // name it, so the calls themselves are recorded rather than main's error
    // reports (CAN-6395).
    const spyInstall = await electronApp.evaluate(installCloudIdChannelSpy, [
      'web-core:',
      SEEDED_CLOUD_CHATS.taskId,
      SEEDED_CLOUD_CHATS.workspaceId,
    ]);
    spyInstalled = true;
    expect(spyInstall.totalWatched).toBeGreaterThan(0);
    if (spyInstall.hasB2Override) {
      expect(spyInstall.b2Overridden).toBeGreaterThan(0);
    }

    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await connectMockCloudAccount(window, 'csk_cloud_chats');

    // A local cowork task: Open in, and the sections this computer serves.
    await expandCoworkWorkspace(window, WORKSPACE_ID);
    await window.getByTestId(`sidebar-work-entry-${ENTRY_ID}`).click();
    await expect(window.getByTestId('cowork-top-bar')).toBeVisible({
      timeout: 30_000,
    });
    await expect(openIn(window).first()).toBeVisible();
    const local = await offeredCards(window);
    expect(local).toEqual(expect.arrayContaining(['summary', 'notes']));

    // The cloud task in the same window: no Open in. The add menu offers the
    // web core's sections, including MCP servers (CAN-6608).
    const task = window.locator(
      `[data-worktree-id="web-core:${SEEDED_CLOUD_CHATS.taskId}"]`,
    );
    await expect(task.first()).toBeVisible({ timeout: 30_000 });
    await task.first().click();
    await expect(window.getByTestId('cowork-top-workspace-name')).toHaveText(
      SEEDED_CLOUD_CHATS.workspaceName,
    );
    await expect(window.getByTestId('cowork-top-bar')).toBeVisible();
    await expect(openIn(window)).toHaveCount(0);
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

    // Back to the local task: its chrome comes back with it.
    await expandCoworkWorkspace(window, WORKSPACE_ID);
    await window.getByTestId(`sidebar-work-entry-${ENTRY_ID}`).click();
    await expect(openIn(window).first()).toBeVisible();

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
