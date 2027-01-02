import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { startExternalOpenCapture } from './fixtures/external-open-capture.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import {
  collectLeaves,
  DEFAULT_PANEL_IDS,
  getLayout,
  spawnPanelTerminal,
} from './panelHarness.mjs';

async function startPageServer() {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url ?? '');
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>terminal page</title><p>ok</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Page server did not bind a TCP port.');
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeFakeOpeners(dir, record) {
  mkdirSync(dir, { recursive: true });
  const body = `#!/bin/sh\nprintf '%s|%s|%s\\n' "$1" "$(pwd -P)" "\${BROWSER-unset}" >> '${record}'\n`;
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(path.join(dir, name), body);
    chmodSync(path.join(dir, name), 0o755);
  }
}

function browserPanelIds(layout) {
  if (!layout) return [];
  return collectLeaves(layout.root)
    .flatMap((leaf) => leaf.panels)
    .filter((panel) => panel.kind === 'browser')
    .map((panel) => panel.panelId);
}

function worktreeRow(window, projectId) {
  return window.locator(
    `[data-sidebar-workspace-id="${projectId}"] [data-testid="worktree-row"]`,
  );
}

function selectedWorktreeRow(window, projectId) {
  return window.locator(
    `[data-sidebar-workspace-id="${projectId}"] [data-sidebar-selected-item] [data-testid="worktree-row"]`,
  );
}

async function selectProjectWorktree(window, projectId) {
  const row = worktreeRow(window, projectId).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.evaluate((element) => {
    if (!(element instanceof HTMLElement)) throw new Error('Expected a row');
    element.click();
  });
  await expect(selectedWorktreeRow(window, projectId)).toHaveCount(1);
  await expect(window.getByTestId('panel-grid-root')).toBeVisible();
}

function visiblePane(window) {
  return window.locator('[data-testid="terminal-pane"]:visible').first();
}

async function terminalPane(window) {
  const pane = visiblePane(window);
  if ((await pane.count()) === 0) {
    await window.getByTestId(`panel-tab-${DEFAULT_PANEL_IDS.terminal}`).click();
  }
  await expect(pane).toBeVisible();
  return pane;
}

async function runInTerminal(window, command) {
  const pane = await terminalPane(window);
  await pane.click();
  await window.keyboard.type(command);
  await window.keyboard.press('Enter');
}

async function waitForShell(window, marker) {
  await expect(async () => {
    await runInTerminal(window, `echo ${marker}-ready`);
    await expect
      .poll(() => visiblePane(window).innerText(), { timeout: 5_000 })
      .toMatch(new RegExp(`^${marker}-ready$`, 'm'));
  }).toPass({ timeout: 30_000 });
}

test.describe('terminal browser opens', () => {
  test.skip(
    process.platform === 'win32',
    'The terminal browser shim is installed on macOS and Linux only.',
  );
  test.setTimeout(300_000);

  test('routes a terminal page to its own worktree and falls back safely', async () => {
    const outer = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ctb-')));
    writeFileSync(path.join(outer, 'package.json'), '{"type":"module"}');
    const userDataDir = path.join(outer, 'd');
    mkdirSync(userDataDir);
    const seed = seedDemoWorkspaces({
      userDataDir,
      apps: ['ts-pnpm-vite', 'ts-npm-next'],
    });
    const [projectA, projectB] = seed.workspaces.map(
      (workspace) => workspace.id,
    );

    const fakeBin = path.join(outer, 'fakebin');
    const record = path.join(outer, 'opened.txt');
    writeFakeOpeners(fakeBin, record);
    const fakePath = `PATH="${fakeBin}:$PATH"`;
    const recorded = () =>
      existsSync(record)
        ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean)
        : [];
    const callerDir = path.join(outer, 'caller');
    mkdirSync(path.join(callerDir, 'sub'), { recursive: true });
    writeFileSync(path.join(callerDir, 'sub', 'page.html'), '<p>local</p>');
    writeFileSync(path.join(outer, 'page.html'), '<p>file</p>');

    const pages = await startPageServer();
    const externalOpen = await startExternalOpenCapture();
    let launched = await launchCanopy({ userDataDir, env: externalOpen.env });
    let keepData = false;

    try {
      let window = await launched.electronApp.firstWindow();
      let app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();

      await selectProjectWorktree(window, projectA);
      await spawnPanelTerminal(window);
      await waitForShell(window, 'a');
      const goSignal = path.join(outer, 'go');
      await runInTerminal(
        window,
        `until [ -e '${goSignal}' ]; do sleep 0.2; done; ${fakePath} "$BROWSER" --new-tab ${pages.origin}/from-a?code=secret`,
      );
      await selectProjectWorktree(window, projectB);
      writeFileSync(goSignal, '');

      await expect
        .poll(() => pages.hits, { timeout: 30_000 })
        .toContain('/from-a?code=secret');
      const show = window.getByTestId('terminal-page-show');
      await expect(show).toBeVisible({ timeout: 15_000 });
      expect(browserPanelIds(await getLayout(window))).toEqual([]);

      await app.openSettings();
      await show.click();
      await expect(window.getByTestId('settings-overlay')).toBeHidden();
      await expect(selectedWorktreeRow(window, projectA)).toHaveCount(1);
      await expect
        .poll(async () => browserPanelIds(await getLayout(window)).length, {
          timeout: 15_000,
        })
        .toBe(1);
      const [pagePanelId] = browserPanelIds(await getLayout(window));
      expect(
        collectLeaves((await getLayout(window)).root).some(
          (leaf) => leaf.activePanelId === pagePanelId,
        ),
      ).toBe(true);
      await expect(
        window.getByTestId(`panel-tab-${pagePanelId}`),
      ).toBeVisible();
      const pane = await terminalPane(window);
      const openedLine = async () =>
        (await pane.innerText())
          .split('\n')
          .find((line) => line.includes('built-in browser')) ?? '';
      await expect
        .poll(openedLine, { timeout: 10_000 })
        .toContain(`Opened ${pages.origin} in`);
      expect(await openedLine()).not.toContain('secret');

      const fileTarget = `file://${path.join(outer, 'page.html')}`;
      await runInTerminal(window, `${fakePath} "$BROWSER" ${fileTarget}`);
      await expect
        .poll(recorded, { timeout: 15_000 })
        .toContainEqual(expect.stringMatching(new RegExp(`^${fileTarget}\\|`)));
      await runInTerminal(
        window,
        `(cd '${callerDir}' && ${fakePath} "$BROWSER" sub/page.html)`,
      );
      await expect
        .poll(recorded, { timeout: 15_000 })
        .toContain(`sub/page.html|${callerDir}|unset`);
      expect(recorded().find((line) => line.startsWith(fileTarget))).toMatch(
        /\|unset$/,
      );
      expect(browserPanelIds(await getLayout(window)).length).toBe(1);
      expect(externalOpen.opened).toEqual([]);

      await selectProjectWorktree(window, projectB);
      await spawnPanelTerminal(window);
      await waitForShell(window, 'b');
      await runInTerminal(window, 'echo "[${BROWSER-unset}]"');
      await expect
        .poll(() => visiblePane(window).innerText(), { timeout: 15_000 })
        .toMatch(/^\[\/\S+\]$/m);

      keepData = true;
      await launched.killAbruptly();
      await closeCanopy(launched.electronApp, userDataDir, {
        keepUserData: true,
      });
      launched = await launchCanopy({ userDataDir, env: externalOpen.env });
      keepData = false;
      window = await launched.electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await selectProjectWorktree(window, projectA);
      await spawnPanelTerminal(window);
      const restart = window.getByTestId('terminal-restart-button');
      if (
        await restart
          .waitFor({ state: 'visible', timeout: 10_000 })
          .then(() => true)
          .catch(() => false)
      ) {
        await restart.click();
      }
      await waitForShell(window, 'relaunched');
      await runInTerminal(
        window,
        `${fakePath} "$BROWSER" ${pages.origin}/after-relaunch`,
      );
      await expect
        .poll(() => pages.hits, { timeout: 30_000 })
        .toContain('/after-relaunch');
      expect(recorded().some((line) => line.includes('after-relaunch'))).toBe(
        false,
      );
      expect(externalOpen.opened).toEqual([]);
    } finally {
      if (!keepData) {
        await closeCanopy(launched.electronApp, userDataDir);
      }
      await pages.close();
      await externalOpen.close();
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
