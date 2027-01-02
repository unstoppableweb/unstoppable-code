import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  captureDaemonDryRunEvidence,
  closeCanopy,
  launchCanopy,
} from './launchCanopy.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import {
  clearScenario,
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from './seeders/registerScenario.mjs';

const BOTS_ON_ENV = {
  CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
    'canopy-desktop-labs-bots': 'on',
  }),
};

function dockedViewPlacement(electronApp) {
  return electronApp.evaluate(({ BrowserWindow, webContents }) => {
    const contents = webContents
      .getAllWebContents()
      .find((candidate) => candidate.getURL().includes('app-advisor'));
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

function dragsWindowAt(target, points) {
  return target.evaluate((_root, wanted) => {
    const boxes = [...document.querySelectorAll('*')]
      .map((element) => ({
        mode: getComputedStyle(element).getPropertyValue('-webkit-app-region'),
        rect: element.getBoundingClientRect(),
        element,
      }))
      .filter(
        ({ mode, rect, element }) =>
          (mode === 'drag' || mode === 'no-drag') &&
          rect.width > 0 &&
          rect.height > 0 &&
          element.checkVisibility({ visibilityProperty: true }),
      );
    return wanted.map(
      ({ x, y }) =>
        boxes.findLast(
          ({ rect }) =>
            x >= rect.left &&
            x < rect.right &&
            y >= rect.top &&
            y < rect.bottom,
        )?.mode === 'drag',
    );
  }, points);
}

async function controlsUnderDragRegion(page, advisor, strip) {
  const slot = await page.getByTestId('app-advisor-dock-slot').boundingBox();
  const controls = await strip
    .locator('button:visible, [role="tab"]:visible')
    .evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          name:
            element.getAttribute('aria-label') ??
            element.getAttribute('data-testid') ??
            '',
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      }),
    );
  expect(controls.length).toBeGreaterThan(0);
  const inDock = await dragsWindowAt(advisor.locator('html'), controls);
  const inWindow = await dragsWindowAt(
    page.locator('html'),
    controls.map(({ x, y }) => ({ x: x + slot.x, y: y + slot.y })),
  );
  return controls
    .filter((_control, index) => inDock[index] || inWindow[index])
    .map(({ name }) => name);
}

const LIVE_SHARE_GRANT_ID = '6a1f3c52-8a0e-4d1c-9f43-2b7f0c1d9e11';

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
    expect(await controlsUnderDragRegion(page, advisor, strip)).toEqual([]);

    const back = page.getByTestId('nav-history-back');
    await expect(back).toBeEnabled();
    await back.click();
    await expect(slot).toHaveCount(0, { timeout: 15_000 });
    expect(
      (await page.evaluate(() => window.api.appAdvisor.getWindowState())).open,
    ).toBe(false);

    const forward = page.getByTestId('nav-history-forward');
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(slot).toBeVisible({ timeout: 30_000 });
    await expect(forward).toBeDisabled();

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

    const before = new Set(await chatTabIds());
    await advisor.getByTestId('panel-add-tab-group-chat').click();
    let chatId = null;
    await expect
      .poll(async () => {
        chatId = (await chatTabIds()).find((id) => !before.has(id)) ?? null;
        return chatId;
      })
      .not.toBeNull();
    const tab = strip.getByTestId(`panel-tab-panel-chat-${chatId}`);
    await expect(strip.getByTestId('bot-conversations-menu')).toHaveCount(0);
    await expect(strip.getByTestId('panel-tab-list-group-chat')).toBeHidden();
    const reopenChat = async () => {
      await page
        .getByTestId('sidebar-bot-app_advisor')
        .click({ button: 'right' });
      await page.getByTestId('sidebar-bot-app_advisor-search-history').click();
      await page.getByTestId('command-palette-input').fill('New Chat');
      await page
        .getByTestId('command-palette-results')
        .locator(`[data-palette-kind="chat"][id$="${chatId}"]`)
        .click();
      await expect(tab).toHaveAttribute('aria-selected', 'true', {
        timeout: 15_000,
      });
    };

    await tab.hover();
    await strip.getByTestId(`panel-tab-close-panel-chat-${chatId}`).click();
    await expect(tab).toHaveCount(0, { timeout: 15_000 });
    await reopenChat();

    await tab.click();
    await advisor.keyboard.press(
      process.platform === 'darwin' ? 'Meta+w' : 'Control+w',
    );
    await expect(tab).toHaveCount(0, { timeout: 15_000 });
    await reopenChat();
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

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

    await page.getByText('Shared task', { exact: true }).click();
    await expect(share).toBeVisible();
    await page
      .getByTestId('app-sidebar')
      .getByRole('button', { name: 'Workflows' })
      .first()
      .click();
    await expect(share).toHaveCount(0, { timeout: 15_000 });
    await expect(slot).toHaveCount(0, { timeout: 15_000 });

    await page.getByText('Shared task', { exact: true }).click();
    await expect(share).toBeVisible();
    await page.getByTestId('sidebar-bot-app_advisor').click();
    await expect(share).toHaveCount(0, { timeout: 15_000 });
    await expect(slot).toBeVisible({ timeout: 30_000 });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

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

async function finishReply(key) {
  const response = await fetch(`${DEFAULT_MOCK_BASE_URL}/__mock/barrier`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, name: 'finish' }),
  });
  expect(response.ok).toBe(true);
}

test('a quick prompt opens the docked Orchestrator on its prompt, without a flicker', async () => {
  test.setTimeout(180_000);
  const marker = `Canopy-Cdocked-${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      steps: [
        {
          text: 'The answer is 8.',
          chunkChars: 10,
          waitAfterText: 'finish',
          barrierTimeoutMs: 150_000,
          stopReason: 'end_turn',
        },
      ],
    },
  });
  const { electronApp, userDataDir } = await withBundledBinaryOverridesScrubbed(
    () => launchCanopy({ env: BOTS_ON_ENV }),
  );
  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();

    const prompt = `What is 5 + 3? [${marker}]`;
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
    const expectHeader = (header, timeout) =>
      expect
        .poll(
          async () => {
            const seen = (await readFrames()) ?? [];
            return seen.some((frame) => frame.header === header);
          },
          { timeout },
        )
        .toBe(true);
    await expectHeader('Working', 90_000);
    await finishReply(marker);
    await expectHeader('Worked', 30_000);

    const frames = await readFrames();
    console.log(`Orchestrator frames: ${JSON.stringify(frames)}`);
    expect(frames.some((frame) => frame.prompt)).toBe(true);
    expect(frames.filter((frame) => frame.card)).toEqual([]);
    const working = frames.findIndex((frame) => frame.header === 'Working');
    expect(working).toBeGreaterThanOrEqual(0);
    expect(frames.slice(working).filter((frame) => frame.starting)).toEqual([]);
  } finally {
    try {
      await closeCanopy(electronApp, userDataDir);
    } finally {
      await clearScenario(DEFAULT_MOCK_BASE_URL, marker);
    }
  }
});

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
    let created = null;
    await expect
      .poll(async () => {
        created = (await chatTabIds()).find((id) => !before.has(id)) ?? null;
        return created;
      })
      .not.toBeNull();

    await electronApp.evaluate(({ dialog }) => {
      globalThis.__quitPrompts = [];
      const record = (...args) => {
        const options = args[args.length - 1];
        globalThis.__quitPrompts.push(String(options?.message ?? ''));
        return new Promise(() => undefined);
      };
      dialog.showMessageBox = record;
    });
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
