import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  captureDaemonDryRunEvidence,
  closeCanopy,
  launchCanopy,
} from './launchCanopy.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';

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

    const orchestrator = page
      .getByTestId('sidebar-bots-section')
      .getByTestId('sidebar-bot-app_advisor');
    await orchestrator.click();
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

    const strip = advisor.getByTestId('panel-group-title-group-chat');
    await expect(
      strip.getByRole('group', { name: 'Workspace controls' }),
    ).toBeVisible();
    await expect(strip.locator('[data-panel-grip]')).toHaveCount(0);
    await strip.press('Enter');
    await expect(
      advisor.getByTestId('panel-group-split-group-chat-right'),
    ).toBeVisible();
    // The docked strip and its placement overlay live in the advisor renderer.
    await advisor.keyboard.press('Escape');
    await expect(advisor.getByTestId('panel-placement')).toHaveCount(0);
    await expect(strip).toBeFocused();
    await expect(
      strip.getByTestId('worktree-activity-card-toggle'),
    ).toBeVisible();
    await expect(
      strip.getByTestId('workspace-layout-side-panel-toggle'),
    ).toBeVisible();
    await expect(strip.getByTestId('panel-group-menu-group-chat')).toHaveCount(
      0,
    );
    await expect(page.getByTestId('app-advisor-dock-title')).toHaveCount(0);

    // Go back closes the docked page, even from the first history entry.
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
 * On the docked Orchestrator page a conversation's tab only leaves the strip:
 * its X and ⌘W never close its chat through the layout, which archives one
 * with history and deletes one without. The chat stays in the strip's ⌄ list,
 * and picking it there opens its tab again.
 */
test('closing a conversation tab on the docked Orchestrator page keeps the conversation', async () => {
  test.setTimeout(180_000);
  const { electronApp, userDataDir } = await launchCanopy({
    env: BOTS_ON_ENV,
  });
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();
    await page.getByTestId('sidebar-bot-app_advisor').click();
    await expect(page.getByTestId('app-advisor-dock-slot')).toBeVisible({
      timeout: 30_000,
    });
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
    const strip = advisor.getByTestId('panel-group-title-group-chat');
    await expect(strip).toBeVisible({ timeout: 30_000 });
    const chatTabIds = () =>
      strip
        .locator('[data-testid^="panel-tab-panel-chat-"]')
        .evaluateAll((nodes) =>
          nodes
            .map((node) => node.getAttribute('data-testid') ?? '')
            .map((id) => id.replace('panel-tab-panel-chat-', '')),
        );
    await expect
      .poll(async () => (await chatTabIds()).length, { timeout: 30_000 })
      .toBeGreaterThan(0);

    // A new chat beside the Primary chat, shown as its own tab.
    const before = new Set(await chatTabIds());
    await advisor.getByTestId('panel-add-tab-group-chat').click();
    await advisor.getByTestId('panel-add-menu-item-new-chat').click();
    let chatId = null;
    await expect
      .poll(async () => {
        chatId = (await chatTabIds()).find((id) => !before.has(id)) ?? null;
        return chatId;
      })
      .not.toBeNull();
    const tab = strip.getByTestId(`panel-tab-panel-chat-${chatId}`);
    const listRow = advisor.getByTestId(`bot-conversations-row-chat-${chatId}`);
    const expectStillListed = async () => {
      await advisor.getByTestId('bot-conversations-menu').click();
      await expect(listRow).toBeVisible({ timeout: 15_000 });
    };

    // Its X takes it off the strip; the ⌄ still lists it.
    await tab.hover();
    await strip.getByTestId(`panel-tab-close-panel-chat-${chatId}`).click();
    await expect(tab).toHaveCount(0, { timeout: 15_000 });
    await expectStillListed();

    // Picking it in the list shows its tab again.
    await listRow.click();
    await expect(tab).toBeVisible({ timeout: 15_000 });

    // ⌘W takes it off the strip the same way.
    await tab.click();
    await advisor.keyboard.press(
      process.platform === 'darwin' ? 'Meta+w' : 'Control+w',
    );
    await expect(tab).toHaveCount(0, { timeout: 15_000 });
    await expectStillListed();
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

/**
 * Records, from the Orchestrator page's first DOM on, each distinct state its
 * chat passes through: the Bot's empty-state card, the prompt, the starting
 * status and the live work header. Hooked in main before the page exists, so
 * a cold open is seen from its start.
 */
function recordOrchestratorFrames(electronApp, prompt) {
  return electronApp.evaluate(({ app }, text) => {
    app.on('web-contents-created', (_event, contents) => {
      contents.on('dom-ready', () => {
        if (!contents.getURL().includes('app-advisor')) return;
        void contents.executeJavaScript(`(() => {
          const prompt = ${JSON.stringify(text)};
          const states = (window.__orchestratorFrames = []);
          const read = () => ({
            card: !!document.querySelector('[data-testid="bot-empty-state"]'),
            prompt: document.body.innerText.includes(prompt),
            starting: !!document.querySelector('[data-testid="turn-starting-status"]'),
            // "Working for 0s" while the turn runs, "Worked for 1s" once done.
            header: (document.querySelector('[data-testid="turn-work-header"]')
              ?.textContent ?? '').trim().split(' ')[0],
          });
          const note = () => {
            const state = read();
            const last = states[states.length - 1];
            if (!last || JSON.stringify(last) !== JSON.stringify(state)) states.push(state);
          };
          new MutationObserver(note).observe(document, {
            subtree: true, childList: true, characterData: true, attributes: true,
          });
          note();
        })()`);
      });
    });
  }, prompt);
}

/**
 * A quick prompt, as the end of onboarding sends the first job (CAN-10444),
 * opens the Orchestrator docked on a new chat that shows the prompt from its
 * first frame: never the Bot's empty-state card while the tab commits, and a
 * starting turn that only moves forward, never back from Working to
 * Starting….
 */
test('a quick prompt opens the docked Orchestrator on its prompt, without a flicker', async () => {
  test.setTimeout(180_000);
  const { electronApp, userDataDir } = await withBundledBinaryOverridesScrubbed(
    () => launchCanopy({ env: BOTS_ON_ENV }),
  );
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();

    const prompt = 'What is 5 + 3?';
    await recordOrchestratorFrames(electronApp, prompt);
    await page.evaluate(
      (text) =>
        window.api.appAdvisor.openWindow({
          botId: 'app_advisor',
          layout: 'docked',
          focus: true,
          focusComposer: true,
          quickPrompt: text,
          quickPromptChatId: crypto.randomUUID(),
          quickPromptUserMessageId: crypto.randomUUID(),
        }),
      prompt,
    );

    let advisor;
    await expect
      .poll(
        () => {
          advisor = electronApp
            .windows()
            .find((window) => window.url().includes('app-advisor'));
          return advisor !== undefined;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const readFrames = () =>
      advisor.evaluate(() => window.__orchestratorFrames ?? null);
    // The turn runs against the suite's mock model and finishes: the flicker
    // this guards happens between the open and the turn's first output.
    await expect
      .poll(
        async () => {
          const seen = (await readFrames()) ?? [];
          return seen.some((frame) => frame.header === 'Worked');
        },
        { timeout: 120_000 },
      )
      .toBe(true);

    const frames = await readFrames();
    // The sequence, for a failure's report.
    console.log(`Orchestrator frames: ${JSON.stringify(frames)}`);
    expect(frames.some((frame) => frame.prompt)).toBe(true);
    // The new chat never paints as an empty Bot chat.
    expect(frames.filter((frame) => frame.card)).toEqual([]);
    // Once the turn shows as working, it never goes back to Starting….
    const working = frames.findIndex((frame) => frame.header === 'Working');
    expect(working).toBeGreaterThanOrEqual(0);
    expect(frames.slice(working).filter((frame) => frame.starting)).toEqual([]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

/**
 * Quit after a layout change in the Orchestrator's page exits at once
 * (CAN-10658). The page lives in a view, not in its window's own page, which
 * never loads: the quit-time panel-layout flush must ask the view, so it
 * confirms the change instead of waiting out a page that never answers and
 * holding Quit behind the unsaved-layout prompt. The change itself reaches
 * disk before the app exits.
 */
test('Quit after a layout change in the Orchestrator page exits without a prompt', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir } = await launchCanopy({
    env: BOTS_ON_ENV,
  });
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();
    await page.getByTestId('sidebar-bot-app_advisor').click();
    await expect(page.getByTestId('app-advisor-dock-slot')).toBeVisible({
      timeout: 30_000,
    });
    let advisor;
    await expect
      .poll(
        () => {
          advisor = electronApp
            .windows()
            .find((window) => window.url().includes('app-advisor'));
          return advisor !== undefined;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // A normal layout change: a new chat tab beside the Primary chat.
    const chatTabIds = () =>
      advisor
        .locator('[data-testid^="panel-tab-panel-chat-"]')
        .evaluateAll((nodes) =>
          nodes
            .map((node) => node.getAttribute('data-testid') ?? '')
            .filter((id) => !id.includes('panel-tab-close'))
            .map((id) => id.replace('panel-tab-panel-chat-', '')),
        );
    await expect
      .poll(async () => (await chatTabIds()).length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    const before = new Set(await chatTabIds());
    await advisor.getByTestId('panel-add-tab-group-chat').click();
    await advisor.getByTestId('panel-add-menu-item-new-chat').click();
    let created = null;
    await expect
      .poll(async () => {
        created = (await chatTabIds()).find((id) => !before.has(id)) ?? null;
        return created;
      })
      .not.toBeNull();

    // Any message box from here on is the quit prompt: record it and leave
    // it unanswered, as a person who walked away would.
    await electronApp.evaluate(({ dialog }) => {
      globalThis.__quitPrompts = [];
      const record = (...args) => {
        const options = args[args.length - 1];
        globalThis.__quitPrompts.push(String(options?.message ?? ''));
        return new Promise(() => undefined);
      };
      dialog.showMessageBox = record;
    });
    // This spec ends the app itself, so it records the daemon evidence first.
    await captureDaemonDryRunEvidence(electronApp);
    const exited = new Promise((resolve) => {
      electronApp.once('close', () => resolve('exited'));
    });
    await electronApp
      .evaluate(({ app }) => {
        app.quit();
      })
      .catch(() => undefined);
    let settled = false;
    const prompted = (async () => {
      while (!settled) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const prompts = await electronApp
          .evaluate(() => globalThis.__quitPrompts ?? [])
          .catch(() => []);
        if (prompts.length > 0) return `prompted: ${prompts.join(' | ')}`;
      }
      return 'settled';
    })();
    let stillRunningTimer;
    const stillRunning = new Promise((resolve) => {
      stillRunningTimer = setTimeout(() => resolve('still running'), 60_000);
    });
    const outcome = await Promise.race([exited, prompted, stillRunning]);
    settled = true;
    clearTimeout(stillRunningTimer);
    expect(outcome).toBe('exited');

    // The default Bot's Primary chat layout: core-daemon writes it under the
    // app-managed container, `<data>/app-workspaces/<workspace>/worktree-data/
    // <worktree>/panel-layout.json` (buildWorktreeTarget in
    // packages/core-runtime/src/node/panels/daemon-panel-layout.ts).
    const layoutPath = path.join(
      userDataDir,
      'app-workspaces',
      'app-advisor',
      'worktree-data',
      'home',
      'panel-layout.json',
    );
    expect(existsSync(layoutPath)).toBe(true);
    expect(readFileSync(layoutPath, 'utf8')).toContain(created);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});
