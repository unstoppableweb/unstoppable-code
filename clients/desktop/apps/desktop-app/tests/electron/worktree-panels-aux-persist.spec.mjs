import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { closeCanopy } from './launchCanopy.mjs';
import {
  collectLeaves,
  countLeaves,
  DEFAULT_GROUP_IDS,
  DEFAULT_PANEL_IDS,
  getLayout,
  seedPanelWorktree,
} from './panelHarness.mjs';

async function mainLayoutPanelIds(window) {
  const layout = await getLayout(window);
  return collectLeaves(layout.root).flatMap((leaf) =>
    leaf.panels.map((panel) => panel.panelId),
  );
}

async function waitForAuxPage(electronApp, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const aux = electronApp
      .windows()
      .find((page) => page.url() === 'about:blank');
    if (aux) {
      return aux;
    }
    if (Date.now() > deadline) {
      throw new Error('auxiliary panel window did not open');
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function hasAuxPage(electronApp) {
  return electronApp.windows().some((page) => page.url() === 'about:blank');
}

test('a popped-out window (with an inner split) is re-created on relaunch', async () => {
  test.setTimeout(240_000);

  const first = await seedPanelWorktree();
  const { userDataDir } = first;

  try {
    const auxWindowPromise = first.electronApp.waitForEvent('window');
    await first.window.evaluate(
      (groupId) => window.__canopyPanelTestApi.popOutPanel(groupId),
      DEFAULT_GROUP_IDS.terminal,
    );
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('panel-aux-window-root')).toBeVisible();
    await expect.poll(() => countLeaves(first.window)).toBe(1);

    await aux
      .getByTestId(`panel-group-menu-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    await aux
      .getByTestId(`panel-group-split-${DEFAULT_GROUP_IDS.terminal}-right`)
      .click();
    await expect(
      aux.locator('[data-testid^="panel-group-title-"]'),
    ).toHaveCount(2);

    await first.window.waitForTimeout(1500);
  } finally {
    await closeCanopy(first.electronApp, userDataDir, { keepUserData: true });
  }

  const second = await seedPanelWorktree({
    userDataDir,
    seedDemoWorkspaces: false,
  });

  try {
    const aux = await waitForAuxPage(second.electronApp);

    const auxRoot = aux.getByTestId('panel-aux-window-root');
    await expect(auxRoot).toBeVisible();
    await expect(auxRoot).toHaveAttribute(
      'data-source-group-id',
      DEFAULT_GROUP_IDS.terminal,
    );
    const nativeFrame = process.platform === 'linux';
    const header = aux.getByTestId('panel-aux-window-top-bar');
    await expect(header).toHaveCSS(
      '-webkit-app-region',
      nativeFrame ? 'no-drag' : 'drag',
    );
    if (nativeFrame) await expect(header).toHaveCSS('padding-left', '8px');
    await expect(aux.getByTestId('panel-aux-window-source')).toBeVisible();
    await expect(aux.getByTestId('panel-aux-window-merge-back')).toBeVisible();

    await expect(
      aux.locator('[data-testid^="panel-group-title-"]'),
    ).toHaveCount(2);
    await expect(aux.getByTestId('panel-content-terminal')).toHaveCount(1);

    await expect.poll(() => countLeaves(second.window)).toBe(1);
    const mainLayout = await getLayout(second.window);
    expect(collectLeaves(mainLayout.root).map((leaf) => leaf.groupId)).toEqual([
      DEFAULT_GROUP_IDS.chat,
    ]);
    expect(await mainLayoutPanelIds(second.window)).not.toContain(
      DEFAULT_PANEL_IDS.terminal,
    );

    await aux
      .getByTestId('panel-aux-window-merge-back')
      .click()
      .catch((error) => {
        if (!String(error).includes('has been closed')) {
          throw error;
        }
      });
    await expect.poll(() => aux.isClosed()).toBe(true);
    await expect
      .poll(() => mainLayoutPanelIds(second.window))
      .toContain(DEFAULT_PANEL_IDS.terminal);
  } finally {
    await closeCanopy(second.electronApp, userDataDir);
  }
});

test('bounds-only main and aux window resizes persist without any layout mutation', async () => {
  test.setTimeout(240_000);

  const RESIZED_BOUNDS = { x: 60, y: 60, width: 700, height: 500 };
  let MAIN_SIZE;
  const TOLERANCE_PX = 40;

  const first = await seedPanelWorktree({ viewportSize: null });
  const { userDataDir } = first;
  let nativeAuxBounds;
  const layoutPath = path.join(
    userDataDir,
    'workspaces',
    'demo-ts-pnpm-vite',
    'worktree-data',
    'demo-main',
    'panel-layout.json',
  );
  const savedAuxBounds = () =>
    JSON.parse(readFileSync(layoutPath, 'utf8')).poppedOut?.[0]?.bounds;

  try {
    const auxWindowPromise = first.electronApp.waitForEvent('window');
    await first.window.evaluate(
      (groupId) => window.__canopyPanelTestApi.popOutPanel(groupId),
      DEFAULT_GROUP_IDS.terminal,
    );
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('panel-aux-window-root')).toBeVisible();
    await expect.poll(() => countLeaves(first.window)).toBe(1);
    await first.window.waitForTimeout(1500);

    await first.electronApp.evaluate(({ BrowserWindow }, bounds) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.webContents.getURL() === 'about:blank') {
          win.setBounds(bounds);
        }
      }
    }, RESIZED_BOUNDS);
    const mainWindow = await first.electronApp.browserWindow(first.window);
    const mainWorkArea = await first.electronApp.evaluate(
      ({ screen }) => screen.getPrimaryDisplay().workArea,
    );
    MAIN_SIZE = await mainWindow.evaluate((win, workArea) => {
      const [minWidth, minHeight] = win.getMinimumSize();
      return {
        width: Math.max(minWidth, Math.min(1100, workArea.width - 60)),
        height: Math.max(minHeight, Math.min(720, workArea.height - 60)),
      };
    }, mainWorkArea);
    await mainWindow.evaluate(
      (win, { size, workArea }) =>
        win.setBounds({ x: workArea.x + 60, y: workArea.y + 60, ...size }),
      { size: MAIN_SIZE, workArea: mainWorkArea },
    );
    await expect
      .poll(() =>
        mainWindow.evaluate((win) => {
          const { width, height } = win.getNormalBounds();
          return { width, height };
        }),
      )
      .toEqual(MAIN_SIZE);
    await first.window.waitForTimeout(2500);
    const auxWindow = await first.electronApp.browserWindow(aux);
    nativeAuxBounds = await auxWindow.evaluate((win) => win.getNormalBounds());
    if (process.platform === 'linux') {
      await expect.poll(savedAuxBounds).toEqual(nativeAuxBounds);
    }
  } finally {
    await closeCanopy(first.electronApp, userDataDir, { keepUserData: true });
  }

  const second = await seedPanelWorktree({
    userDataDir,
    seedDemoWorkspaces: false,
    viewportSize: null,
  });

  try {
    const aux = await waitForAuxPage(second.electronApp);
    await expect(aux.getByTestId('panel-aux-window-root')).toBeVisible();

    const bounds = await second.electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.webContents.getURL() === 'about:blank',
      );
      return win ? win.getNormalBounds() : null;
    });
    expect(bounds).not.toBeNull();
    if (process.platform === 'linux') {
      expect(bounds.width).toBe(nativeAuxBounds.width);
      expect(bounds.height).toBe(nativeAuxBounds.height);
      await second.window.waitForTimeout(1500);
      await expect.poll(savedAuxBounds).toEqual(bounds);
    }
    if (process.platform !== 'linux') {
      expect(Math.abs(bounds.x - RESIZED_BOUNDS.x)).toBeLessThanOrEqual(
        TOLERANCE_PX,
      );
      expect(Math.abs(bounds.y - RESIZED_BOUNDS.y)).toBeLessThanOrEqual(
        TOLERANCE_PX,
      );
    }
    expect(Math.abs(bounds.width - RESIZED_BOUNDS.width)).toBeLessThanOrEqual(
      TOLERANCE_PX,
    );
    expect(Math.abs(bounds.height - RESIZED_BOUNDS.height)).toBeLessThanOrEqual(
      TOLERANCE_PX,
    );

    const mainWindow = await second.electronApp.browserWindow(second.window);
    const mainBounds = await mainWindow.evaluate((win) =>
      win.getNormalBounds(),
    );
    expect(Math.abs(mainBounds.width - MAIN_SIZE.width)).toBeLessThanOrEqual(
      TOLERANCE_PX,
    );
    expect(Math.abs(mainBounds.height - MAIN_SIZE.height)).toBeLessThanOrEqual(
      TOLERANCE_PX,
    );
  } finally {
    await closeCanopy(second.electronApp, userDataDir);
  }
});

test('closing the popped-out window persists the merge-back: no aux window on relaunch', async () => {
  test.setTimeout(240_000);

  const first = await seedPanelWorktree();
  const { userDataDir } = first;

  try {
    const auxWindowPromise = first.electronApp.waitForEvent('window');
    await first.window.evaluate(
      (groupId) => window.__canopyPanelTestApi.popOutPanel(groupId),
      DEFAULT_GROUP_IDS.terminal,
    );
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('panel-aux-window-root')).toBeVisible();
    await expect.poll(() => countLeaves(first.window)).toBe(1);
    await first.window.waitForTimeout(1500);

    await first.electronApp.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.webContents.getURL() === 'about:blank') {
          win.close();
        }
      }
    });
    await expect.poll(() => aux.isClosed()).toBe(true);
    await expect
      .poll(() => mainLayoutPanelIds(first.window), { timeout: 10_000 })
      .toContain(DEFAULT_PANEL_IDS.terminal);

    await first.window.waitForTimeout(1500);
  } finally {
    await closeCanopy(first.electronApp, userDataDir, { keepUserData: true });
  }

  const second = await seedPanelWorktree({
    userDataDir,
    seedDemoWorkspaces: false,
  });

  try {
    await expect
      .poll(() => mainLayoutPanelIds(second.window))
      .toContain(DEFAULT_PANEL_IDS.terminal);
    await expect.poll(() => countLeaves(second.window)).toBe(2);
    const mainLayout = await getLayout(second.window);
    expect(collectLeaves(mainLayout.root).map((leaf) => leaf.groupId)).toEqual([
      DEFAULT_GROUP_IDS.chat,
      DEFAULT_GROUP_IDS.terminal,
    ]);
    await expect(
      second.window.getByTestId('panel-content-terminal'),
    ).toBeVisible();

    await second.window.waitForTimeout(2000);
    expect(hasAuxPage(second.electronApp)).toBe(false);
  } finally {
    await closeCanopy(second.electronApp, userDataDir);
  }
});
