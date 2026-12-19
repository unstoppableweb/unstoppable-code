import { expect, test } from '@playwright/test';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';

/**
 * The E2E override snapshot hides Bots, and the suite defaults do not pin
 * it. These specs open the Orchestrator from the Bots-section row, so each
 * launch turns it on. Caller flags merge over the suite defaults.
 */
const BOTS_ON_ENV = {
  CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
    'canopy-desktop-labs-bots': 'on',
  }),
};

/**
 * The Orchestrator opens from its row in the sidebar's Bots section as a page
 * in the main window, in the normal chat layout:
 * the main window reports its content area over
 * `app-advisor:window-set-dock` (IPC_CHANNELS.appAdvisorWindowSetDock), and
 * the Orchestrator's own page is placed there, docked. Go back closes the
 * docked page (CAN-9059): it sends a dock-only close over
 * `app-advisor:window-close` (IPC_CHANNELS.appAdvisorWindowClose), which main
 * honors only while the page is docked. Choosing another sidebar destination
 * also leaves the page.
 */
/** Where main placed the Orchestrator's own page in the main window. */
function dockedViewPlacement(electronApp) {
  return electronApp.evaluate(({ BrowserWindow, webContents }) => {
    const contents = webContents
      .getAllWebContents()
      .find((candidate) => candidate.getURL().includes('app-advisor'));
    // The main window: the one whose own page is the app, not the
    // Orchestrator's (blank) shell window.
    const main = BrowserWindow.getAllWindows().find((window) =>
      window.webContents.getURL().includes('index.html'),
    );
    if (!contents || !main) return null;
    const view = main.contentView.children.find(
      (child) => child.webContents?.id === contents.id,
    );
    if (!view) return null;
    const zoom = main.webContents.getZoomFactor();
    const bounds = view.getBounds();
    return {
      x: Math.round(bounds.x / zoom),
      y: Math.round(bounds.y / zoom),
      width: Math.round(bounds.width / zoom),
      visible: view.getVisible(),
    };
  });
}

const LIVE_SHARE_GRANT_ID = '6a1f3c52-8a0e-4d1c-9f43-2b7f0c1d9e11';

/**
 * Shows one share in "Shared with you", with main's viewer service answered
 * here so the share stays connecting: no relay, no owner.
 */
async function offerLiveShare(electronApp) {
  await electronApp.evaluate(({ BrowserWindow, ipcMain }, grantId) => {
    ipcMain.removeHandler('live-share:viewer');
    ipcMain.handle('live-share:viewer', (_event, request) =>
      request?.type === 'list'
        ? { ok: true, value: [] }
        : { ok: true, value: null },
    );
    const main = BrowserWindow.getAllWindows().find((window) =>
      window.webContents.getURL().includes('index.html'),
    );
    main?.webContents.send('live-share:event', {
      type: 'sharedWithMe',
      shares: [
        {
          grantId,
          shareId: 'share-1',
          kind: 'worktree',
          title: 'Shared task',
          ownerName: 'Sam Rivera',
          ownerImage: null,
          sharedAt: new Date().toISOString(),
          ownerOnline: true,
        },
      ],
    });
  }, LIVE_SHARE_GRANT_ID);
}

test('the Orchestrator opens as a page docked in the main window', async () => {
  const { electronApp, userDataDir } = await launchCanopy({
    env: BOTS_ON_ENV,
  });
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();

    await page.getByTestId('sidebar-bot-app_advisor').click();
    const slot = page.getByTestId('app-advisor-dock-slot');
    await expect(slot).toBeVisible({ timeout: 30_000 });

    let advisor;
    await expect
      .poll(
        async () => {
          advisor = electronApp
            .windows()
            .find((window) => window.url().includes('app-advisor'));
          return advisor
            ? await advisor
                .getByTestId('app-advisor-workspace-surface')
                .getAttribute('data-layout')
                .catch(() => null)
            : null;
        },
        { timeout: 30_000 },
      )
      .toBe('docked');

    // The Orchestrator's page sits over the slot, in the main window.
    const box = await slot.boundingBox();
    await expect
      .poll(() => dockedViewPlacement(electronApp), { timeout: 15_000 })
      .toEqual({
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        visible: true,
      });
    await expect(advisor.getByTestId('app-advisor-nav')).toHaveCount(0);

    // Opening the page was a history step: Go back closes it.
    const back = page.getByTestId('nav-history-back');
    await expect(back).toBeEnabled();
    await back.click();
    await expect(slot).toHaveCount(0, { timeout: 15_000 });
    expect(
      (await page.evaluate(() => window.api.appAdvisor.getWindowState())).open,
    ).toBe(false);

    // The page is a history step: Go forward opens it again.
    const forward = page.getByTestId('nav-history-forward');
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(slot).toBeVisible({ timeout: 30_000 });
    await expect(forward).toBeDisabled();

    // Another destination leaves the page.
    await page
      .getByTestId('app-sidebar')
      .getByRole('button', { name: 'Workflows' })
      .first()
      .click();
    await expect(slot).toHaveCount(0, { timeout: 15_000 });
    expect(
      (await page.evaluate(() => window.api.appAdvisor.getWindowState())).open,
    ).toBe(false);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

/**
 * An open live share replaces the page in the content area (CAN-10474), the
 * docked Orchestrator page included: the pages under it stay mounted but are
 * hidden and inert, so nothing in them takes the pointer, focus or keys, and
 * main hides the Orchestrator's own page. Closing the share shows them again;
 * opening the Orchestrator page or another destination leaves the share.
 */
test('an open live share replaces the page, the Orchestrator page included', async () => {
  const { electronApp, userDataDir } = await launchCanopy({
    env: BOTS_ON_ENV,
  });
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();

    await page.getByTestId('sidebar-bot-app_advisor').click();
    const slot = page.getByTestId('app-advisor-dock-slot');
    await expect(slot).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await dockedViewPlacement(electronApp))?.visible, {
        timeout: 30_000,
      })
      .toBe(true);

    await offerLiveShare(electronApp);
    await page.getByText('Shared task', { exact: true }).click();
    const share = page.getByTestId('live-share-page');
    await expect(share).toBeVisible();
    const pages = page.getByTestId('app-pages-under-live-share');
    await expect(pages).toBeHidden();
    await expect(pages).toHaveAttribute('inert', '');
    await expect(slot).toBeHidden();
    // Main hides the Orchestrator's page: it would draw over the share.
    await expect
      .poll(async () => (await dockedViewPlacement(electronApp))?.visible, {
        timeout: 15_000,
      })
      .toBe(false);

    await share.getByRole('button', { name: 'Close' }).click();
    await expect(share).toHaveCount(0);
    await expect(slot).toBeVisible();
    await expect
      .poll(async () => (await dockedViewPlacement(electronApp))?.visible, {
        timeout: 15_000,
      })
      .toBe(true);

    // Another destination leaves the share and the Orchestrator page.
    await page.getByText('Shared task', { exact: true }).click();
    await expect(share).toBeVisible();
    await page
      .getByTestId('app-sidebar')
      .getByRole('button', { name: 'Workflows' })
      .first()
      .click();
    await expect(share).toHaveCount(0, { timeout: 15_000 });
    await expect(slot).toHaveCount(0, { timeout: 15_000 });

    // Opening the Orchestrator page leaves the share.
    await page.getByText('Shared task', { exact: true }).click();
    await expect(share).toBeVisible();
    await page.getByTestId('sidebar-bot-app_advisor').click();
    await expect(share).toHaveCount(0, { timeout: 15_000 });
    await expect(slot).toBeVisible({ timeout: 30_000 });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});
