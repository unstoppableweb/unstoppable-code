import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { closeCanopy } from './launchCanopy.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import {
  collectLeaves,
  countLeaves,
  DEFAULT_GROUP_IDS,
  DEFAULT_PANEL_IDS,
  getLayout,
  seedPanelWorktree,
  spawnPanelTerminal,
  splitViaApi,
} from './panelHarness.mjs';

async function mainLayoutPanelIds(window) {
  const layout = await getLayout(window);
  return collectLeaves(layout.root).flatMap((leaf) =>
    leaf.panels.map((panel) => panel.panelId),
  );
}

const XTERM_PROBE = 'canopy-noremount-probe';

function readIdentityMarkers(page) {
  return page.evaluate(() => {
    const host = document.querySelector(
      '[data-panel-content-host="panel-terminal"]',
    );
    const surface = host?.querySelector(
      '[data-testid="terminal-panel-surface"]',
    );
    const xterm = document.querySelector('.xterm');
    return {
      containerMarker: host?.getAttribute('data-e2e-identity') ?? null,
      surfaceMarker: surface?.getAttribute('data-e2e-identity') ?? null,
      xtermExpando: xterm?.__canopyIdentityMarker ?? null,
    };
  });
}

const EXPECTED_IDENTITY = {
  containerMarker: 'terminal-container',
  surfaceMarker: 'terminal-panel-surface',
  xtermExpando: 'no-remount',
};

function normalizeTerminalText(text) {
  return text.replace(/\s+/g, '');
}

async function restoreMainOverrides(electronApp, key) {
  try {
    await electronApp.evaluate((_electron, restoreKey) => {
      const registry = globalThis.__canopyPanelsPullOutRestores;
      const restore = registry?.[restoreKey];
      if (typeof restore === 'function') {
        delete registry[restoreKey];
        restore();
      }
    }, key);
  } catch {}
}

test('history recovery exposes saved sessions without reloading or reopening closed tabs', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const { id: worktreeId } = seededWorktreeIdentity(
      userDataDir,
      'demo-ts-pnpm-vite',
      'demo-main',
    );
    await electronApp.evaluate(({ ipcMain }, worktreeId) => {
      const loadChannel = 'terminal:load-worktree-state';
      const attachChannel = 'terminal:attach';
      const restores = [];
      const overrideInvoke = (channel, wrapper) => {
        const original = ipcMain._invokeHandlers?.get(channel);
        if (typeof original !== 'function') {
          throw new Error('Expected the terminal history handlers');
        }
        const wrapped = (event, ...args) => wrapper(original, event, ...args);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, wrapped);
        const installed = ipcMain._invokeHandlers?.get(channel);
        let restored = false;
        return () => {
          if (restored) return;
          restored = true;
          if (ipcMain._invokeHandlers?.get(channel) === installed) {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, original);
          }
        };
      };
      const registry = (globalThis.__canopyPanelsPullOutRestores ??= {});
      registry.historyRecovery?.();
      const fixture = {
        available: false,
        ids: ['recovered-first', 'recovered-second'],
        unavailableLoads: 0,
        recoveredLoads: 0,
      };
      const session = (id) => ({
        id,
        projectId: 'demo-ts-pnpm-vite',
        worktreeId,
        shell: '/bin/zsh',
        shellBasename: 'zsh',
        cwd: '/',
        createdAt: 1,
        title: id,
      });
      try {
        restores.push(
          overrideInvoke(loadChannel, async (forward, event, request) => {
            const original = await forward(event, request);
            if (
              request.projectId !== 'demo-ts-pnpm-vite' ||
              request.worktreeId !== worktreeId
            )
              return original;
            const history = fixture.available
              ? { status: 'available' }
              : { status: 'unavailable', reason: 'background_service' };
            if (request.historyStatusOnly)
              return { ...original, history, historyRefreshSupported: true };
            if (!fixture.available) {
              fixture.unavailableLoads += 1;
              return { ...original, history };
            }
            fixture.recoveredLoads += 1;
            return {
              ...original,
              history,
              groups: fixture.ids.map((id) => ({
                id: `legacy-${id}`,
                terminalIds: [id],
                focusedTerminalId: id,
                splitSizes: [1],
              })),
              terminals: fixture.ids.map((id) => ({
                session: session(id),
                scrollbackLines: [`saved-${id}`],
                exitCode: 0,
                signal: null,
              })),
              liveTerminalIds: [],
            };
          }),
        );
        restores.push(
          overrideInvoke(attachChannel, (forward, event, request) => {
            if (!fixture.ids.includes(request.terminalId))
              return forward(event, request);
            const replay = new TextEncoder().encode(
              `saved-${request.terminalId}\r\n`,
            );
            return {
              session: session(request.terminalId),
              replay,
              seq: replay.length,
            };
          }),
        );
      } catch (error) {
        for (const restore of restores.reverse()) {
          try {
            restore();
          } catch {}
        }
        throw error;
      }
      globalThis.__terminalHistoryRecovery = fixture;
      let restoredAll = false;
      registry.historyRecovery = () => {
        if (restoredAll) return;
        restoredAll = true;
        for (const restore of [...restores].reverse()) {
          restore();
        }
        if (globalThis.__terminalHistoryRecovery === fixture) {
          delete globalThis.__terminalHistoryRecovery;
        }
      };
    }, worktreeId);
    await window.evaluate(() => {
      window.__canopyPanelTestApi.collapseGroup('group-terminal', false);
      document
        .querySelector('[data-panel-content-host="panel-terminal"]')
        ?.setAttribute('data-recovery-host', 'same-host');
    });
    await expect(
      window.getByRole('button', { name: 'Start terminal', exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        electronApp.evaluate(
          () => globalThis.__terminalHistoryRecovery.unavailableLoads,
        ),
      )
      .toBeGreaterThan(0);
    const before = await getLayout(window);
    expect(
      collectLeaves(before.root)
        .flatMap((leaf) => leaf.panels)
        .filter((panel) => panel.kind === 'terminal')
        .map((panel) => panel.instance?.terminalId),
    ).toEqual([undefined]);

    await electronApp.evaluate(() => {
      globalThis.__terminalHistoryRecovery.available = true;
    });
    const first = window.locator('[data-panel-content-host="panel-terminal"]');
    await expect(first.getByTestId('terminal-pane')).toBeVisible({
      timeout: 20_000,
    });
    await expect(first).toHaveAttribute('data-recovery-host', 'same-host');
    await expect
      .poll(() => first.innerText().then(normalizeTerminalText))
      .toContain('saved-recovered-first');
    await expect(
      window.getByTestId('panel-tab-panel-terminal-recovered-second'),
    ).toBeVisible();
    const recovered = await getLayout(window);
    const recoveredTabs = collectLeaves(recovered.root)
      .flatMap((leaf) => leaf.panels)
      .filter((panel) => panel.kind === 'terminal');
    expect(recoveredTabs.map((panel) => panel.instance?.terminalId)).toEqual([
      'recovered-first',
      'recovered-second',
    ]);
    expect(recoveredTabs[0].panelId).toBe(DEFAULT_PANEL_IDS.terminal);
    await first.locator('.xterm').evaluate((node) => {
      node.__recoveryIdentity = 'same-xterm';
    });
    await first.getByTestId('terminal-panel-surface').evaluate((node) => {
      node.__recoveryIdentity = 'same-surface';
    });

    await window
      .getByTestId('panel-tab-panel-terminal-recovered-second')
      .hover();
    await window
      .getByTestId('panel-tab-close-panel-terminal-recovered-second')
      .click();
    await expect(
      window.getByTestId('panel-tab-panel-terminal-recovered-second'),
    ).toHaveCount(0);
    await electronApp.evaluate(() => {
      globalThis.__terminalHistoryRecovery.available = false;
    });
    await expect(
      first.getByTestId('terminal-history-unavailable-notice'),
    ).toBeVisible({ timeout: 20_000 });
    await electronApp.evaluate(() => {
      globalThis.__terminalHistoryRecovery.ids.push('recovered-third');
      globalThis.__terminalHistoryRecovery.available = true;
    });
    await expect(
      window.getByTestId('panel-tab-panel-terminal-recovered-third'),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      first.getByTestId('terminal-history-unavailable-notice'),
    ).toHaveCount(0);
    await expect(
      window.getByTestId('panel-tab-panel-terminal-recovered-second'),
    ).toHaveCount(0);
    expect(
      await first.locator('.xterm').evaluate((node) => node.__recoveryIdentity),
    ).toBe('same-xterm');
    expect(
      await first
        .getByTestId('terminal-panel-surface')
        .evaluate((node) => node.__recoveryIdentity),
    ).toBe('same-surface');
    await expect
      .poll(() => first.innerText().then(normalizeTerminalText))
      .toContain('saved-recovered-first');
    await window
      .getByTestId('panel-tab-panel-terminal-recovered-third')
      .click();
    await expect
      .poll(() =>
        window
          .locator('[data-panel-content-host="panel-terminal-recovered-third"]')
          .innerText()
          .then(normalizeTerminalText),
      )
      .toContain('saved-recovered-third');
  } finally {
    await restoreMainOverrides(electronApp, 'historyRecovery');
    await closeCanopy(electronApp, userDataDir);
  }
});

test('history recovery repaints a shown terminal in place (CAN-8024)', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const { id: worktreeId } = seededWorktreeIdentity(
      userDataDir,
      'demo-ts-pnpm-vite',
      'demo-main',
    );
    await electronApp.evaluate(({ ipcMain }, worktreeId) => {
      const loadChannel = 'terminal:load-worktree-state';
      const attachChannel = 'terminal:attach';
      const restores = [];
      const overrideInvoke = (channel, wrapper) => {
        const original = ipcMain._invokeHandlers?.get(channel);
        if (typeof original !== 'function') {
          throw new Error('Expected the terminal history handlers');
        }
        const wrapped = (event, ...args) => wrapper(original, event, ...args);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, wrapped);
        const installed = ipcMain._invokeHandlers?.get(channel);
        let restored = false;
        return () => {
          if (restored) return;
          restored = true;
          if (ipcMain._invokeHandlers?.get(channel) === installed) {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, original);
          }
        };
      };
      const registry = (globalThis.__canopyPanelsPullOutRestores ??= {});
      registry.historyRepaint?.();
      const fixture = { phase: 'down', confirmations: 0, attaches: [] };
      const id = 'repainted';
      const session = {
        id,
        projectId: 'demo-ts-pnpm-vite',
        worktreeId,
        shell: '/bin/zsh',
        shellBasename: 'zsh',
        cwd: '/',
        createdAt: 1,
        title: id,
      };
      const AVAILABLE = { status: 'available' };
      const UNAVAILABLE = {
        status: 'unavailable',
        reason: 'background_service',
      };
      try {
        restores.push(
          overrideInvoke(loadChannel, async (forward, event, request) => {
            const original = await forward(event, request);
            if (
              request.projectId !== 'demo-ts-pnpm-vite' ||
              request.worktreeId !== worktreeId
            )
              return original;
            if (request.historyStatusOnly)
              return {
                ...original,
                history: fixture.phase === 'down' ? UNAVAILABLE : AVAILABLE,
                historyRefreshSupported: true,
              };
            const history = fixture.phase === 'up' ? AVAILABLE : UNAVAILABLE;
            if (request.historyConfirmationOnly) {
              fixture.confirmations += 1;
              return { ...original, history, historyRefreshSupported: true };
            }
            return {
              ...original,
              history,
              historyRefreshSupported: true,
              groups: [
                {
                  id: `legacy-${id}`,
                  terminalIds: [id],
                  focusedTerminalId: id,
                  splitSizes: [1],
                },
              ],
              terminals: [
                {
                  session,
                  scrollbackLines:
                    fixture.phase === 'up'
                      ? ['saved-history-line', 'held-tail-line']
                      : ['held-tail-line'],
                  exitCode: 0,
                  signal: null,
                },
              ],
              liveTerminalIds: [],
            };
          }),
        );
        restores.push(
          overrideInvoke(attachChannel, (forward, event, request) => {
            if (request.terminalId !== id) return forward(event, request);
            const up = fixture.phase === 'up';
            fixture.attaches.push(up ? 'available' : 'unavailable');
            const replay = new TextEncoder().encode(
              up
                ? 'saved-history-line\r\nheld-tail-line\r\n'
                : 'held-tail-line\r\n',
            );
            return {
              session,
              replay,
              seq: replay.length,
              history: up ? AVAILABLE : UNAVAILABLE,
            };
          }),
        );
      } catch (error) {
        for (const restore of restores.reverse()) {
          try {
            restore();
          } catch {}
        }
        throw error;
      }
      globalThis.__terminalHistoryRepaint = fixture;
      let restoredAll = false;
      registry.historyRepaint = () => {
        if (restoredAll) return;
        restoredAll = true;
        for (const restore of [...restores].reverse()) {
          restore();
        }
        if (globalThis.__terminalHistoryRepaint === fixture) {
          delete globalThis.__terminalHistoryRepaint;
        }
      };
    }, worktreeId);
    await window.evaluate(() => {
      window.__canopyPanelTestApi.collapseGroup('group-terminal', false);
    });
    await expect
      .poll(() =>
        electronApp.evaluate(
          () => globalThis.__terminalHistoryRepaint.confirmations,
        ),
      )
      .toBeGreaterThan(0);
    await electronApp.evaluate(() => {
      globalThis.__terminalHistoryRepaint.phase = 'partial';
    });
    const pane = window.locator('[data-panel-content-host="panel-terminal"]');
    await expect(pane.getByTestId('terminal-pane')).toBeVisible({
      timeout: 20_000,
    });
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText))
      .toContain('held-tail-line');
    await expect(
      pane.getByTestId('terminal-history-unavailable-notice'),
    ).toBeVisible();
    expect(await pane.innerText().then(normalizeTerminalText)).not.toContain(
      'saved-history-line',
    );
    await pane.locator('.xterm').evaluate((node) => {
      node.__repaintIdentity = 'same-xterm';
    });

    await electronApp.evaluate(() => {
      globalThis.__terminalHistoryRepaint.phase = 'up';
    });
    await expect(
      pane.getByTestId('terminal-history-unavailable-notice'),
    ).toHaveCount(0, { timeout: 40_000 });
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText))
      .toContain('saved-history-lineheld-tail-line');
    const text = normalizeTerminalText(await pane.innerText());
    expect(text.split('held-tail-line')).toHaveLength(2);
    expect(
      await pane.locator('.xterm').evaluate((node) => node.__repaintIdentity),
    ).toBe('same-xterm');
    expect(
      await electronApp.evaluate(
        () => globalThis.__terminalHistoryRepaint.attaches,
      ),
    ).toContain('available');
  } finally {
    await restoreMainOverrides(electronApp, 'historyRepaint');
    await closeCanopy(electronApp, userDataDir);
  }
});

test('history recovery repaints a live shell restored without its history (CAN-8024)', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const { id: worktreeId } = seededWorktreeIdentity(
      userDataDir,
      'demo-ts-pnpm-vite',
      'demo-main',
    );
    await electronApp.evaluate(({ ipcMain, webContents }, worktreeId) => {
      const loadChannel = 'terminal:load-worktree-state';
      const spawnChannel = 'terminal:spawn';
      const attachChannel = 'terminal:attach';
      const restores = [];
      const overrideInvoke = (channel, wrapper) => {
        const original = ipcMain._invokeHandlers?.get(channel);
        if (typeof original !== 'function') {
          throw new Error('Expected the terminal history handlers');
        }
        const wrapped = (event, ...args) => wrapper(original, event, ...args);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, wrapped);
        const installed = ipcMain._invokeHandlers?.get(channel);
        let restored = false;
        return () => {
          if (restored) return;
          restored = true;
          if (ipcMain._invokeHandlers?.get(channel) === installed) {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, original);
          }
        };
      };
      const registry = (globalThis.__canopyPanelsPullOutRestores ??= {});
      registry.liveRepaint?.();
      const fixture = {
        available: false,
        shellId: null,
        laggingReplies: 1,
        unavailableLoads: 0,
        attaches: [],
      };
      const inScope = (request) =>
        request.projectId === 'demo-ts-pnpm-vite' &&
        request.worktreeId === worktreeId;
      const AVAILABLE = { status: 'available' };
      const UNAVAILABLE = {
        status: 'unavailable',
        reason: 'background_service',
      };
      try {
        restores.push(
          overrideInvoke(loadChannel, async (forward, event, request) => {
            const original = await forward(event, request);
            if (!inScope(request)) return original;
            const history = fixture.available ? AVAILABLE : UNAVAILABLE;
            if (request.historyStatusOnly)
              return { ...original, history, historyRefreshSupported: true };
            if (!fixture.available) fixture.unavailableLoads += 1;
            return { ...original, history };
          }),
        );
        restores.push(
          overrideInvoke(spawnChannel, async (forward, event, request) => {
            const first = inScope(request) && fixture.shellId === null;
            const nonWindowId =
              webContents
                .getAllWebContents()
                .reduce((max, wc) => Math.max(max, wc.id), 999_998) + 1;
            const session = await forward(
              first ? { sender: { id: nonWindowId } } : event,
              request,
            );
            if (first) fixture.shellId = session.id;
            return session;
          }),
        );
        restores.push(
          overrideInvoke(attachChannel, async (forward, event, request) => {
            const reply = await forward(event, request);
            if (request.terminalId !== fixture.shellId) return reply;
            if (reply.seq > 0 && reply.replay.length === 0)
              throw new Error('Expected an in-process shell');
            if (!fixture.available || fixture.laggingReplies > 0) {
              if (fixture.available) fixture.laggingReplies -= 1;
              fixture.attaches.push(
                fixture.available ? 'lagging' : 'unavailable',
              );
              return { ...reply, history: UNAVAILABLE };
            }
            fixture.attaches.push('available');
            const history = new TextEncoder().encode('saved-history-line\r\n');
            const replay = new Uint8Array(history.length + reply.replay.length);
            replay.set(history);
            replay.set(reply.replay, history.length);
            return { ...reply, replay, history: AVAILABLE };
          }),
        );
      } catch (error) {
        for (const restore of restores.reverse()) {
          try {
            restore();
          } catch {}
        }
        throw error;
      }
      globalThis.__terminalLiveRepaint = fixture;
      let restoredAll = false;
      registry.liveRepaint = () => {
        if (restoredAll) return;
        restoredAll = true;
        for (const restore of [...restores].reverse()) {
          restore();
        }
        if (globalThis.__terminalLiveRepaint === fixture) {
          delete globalThis.__terminalLiveRepaint;
        }
      };
    }, worktreeId);
    const pane = await spawnPanelTerminal(window);
    await expect
      .poll(() =>
        electronApp.evaluate(
          () => globalThis.__terminalLiveRepaint.unavailableLoads,
        ),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        electronApp.evaluate(() => globalThis.__terminalLiveRepaint.attaches),
      )
      .toContain('unavailable');
    await pane.click();
    await window.keyboard.type("printf '%s%s\\n' 'before-' 'repaint'\n");
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('before-repaint');
    expect(await pane.innerText().then(normalizeTerminalText)).not.toContain(
      'saved-history-line',
    );
    await pane.locator('.xterm').evaluate((node) => {
      node.__repaintIdentity = 'same-xterm';
    });

    await electronApp.evaluate(() => {
      globalThis.__terminalLiveRepaint.available = true;
    });
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 40_000,
      })
      .toContain('saved-history-line');
    const repainted = normalizeTerminalText(await pane.innerText());
    expect(repainted.indexOf('saved-history-line')).toBeLessThan(
      repainted.indexOf('before-repaint'),
    );
    expect(repainted.split('saved-history-line')).toHaveLength(2);
    expect(repainted.split('before-repaint')).toHaveLength(2);
    expect(
      await electronApp.evaluate(
        () => globalThis.__terminalLiveRepaint.attaches,
      ),
    ).toEqual(expect.arrayContaining(['unavailable', 'lagging', 'available']));
    expect(
      await pane.locator('.xterm').evaluate((node) => node.__repaintIdentity),
    ).toBe('same-xterm');

    await pane.click();
    await window.keyboard.type("printf '%s%s\\n' 'after-' 'repaint'\n");
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('after-repaint');
    const continued = normalizeTerminalText(await pane.innerText());
    expect(continued.indexOf('before-repaint')).toBeLessThan(
      continued.indexOf('after-repaint'),
    );
    expect(continued.split('saved-history-line')).toHaveLength(2);

    await window.reload();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.selectWorktree('demo-main');
    const reopened = window.locator(
      '[data-panel-content-host="panel-terminal"] [data-testid="terminal-pane"]',
    );
    await expect(reopened).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => reopened.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('after-repaint');
    const shownAgain = normalizeTerminalText(await reopened.innerText());
    expect(shownAgain.split('saved-history-line')).toHaveLength(2);
    expect(shownAgain.indexOf('saved-history-line')).toBeLessThan(
      shownAgain.indexOf('before-repaint'),
    );
  } finally {
    await restoreMainOverrides(electronApp, 'liveRepaint');
    await closeCanopy(electronApp, userDataDir);
  }
});

async function installSpawnRecoveryRace(electronApp, worktreeId) {
  await electronApp.evaluate(({ ipcMain }, worktreeId) => {
    const loadChannel = 'terminal:load-worktree-state';
    const spawnChannel = 'terminal:spawn';
    const killChannel = 'terminal:kill';
    const restores = [];
    const overrideInvoke = (channel, wrapper) => {
      const original = ipcMain._invokeHandlers?.get(channel);
      if (typeof original !== 'function') {
        throw new Error('Expected the terminal spawn and history handlers');
      }
      const wrapped = (event, ...args) => wrapper(original, event, ...args);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, wrapped);
      const installed = ipcMain._invokeHandlers?.get(channel);
      let restored = false;
      return () => {
        if (restored) return;
        restored = true;
        if (ipcMain._invokeHandlers?.get(channel) === installed) {
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, original);
        }
      };
    };
    const registry = (globalThis.__canopyPanelsPullOutRestores ??= {});
    registry.spawnRecoveryRace?.();
    const fixture = {
      available: false,
      spawned: null,
      unavailableLoads: 0,
      releaseSpawn: false,
      releasedByTest: false,
      killed: [],
    };
    const inScope = (request) =>
      request.projectId === 'demo-ts-pnpm-vite' &&
      request.worktreeId === worktreeId;
    try {
      restores.push(
        overrideInvoke(loadChannel, async (forward, event, request) => {
          const original = await forward(event, request);
          if (!inScope(request)) return original;
          const history = fixture.available
            ? { status: 'available' }
            : { status: 'unavailable', reason: 'background_service' };
          if (request.historyStatusOnly)
            return { ...original, history, historyRefreshSupported: true };
          if (!fixture.available) {
            fixture.unavailableLoads += 1;
            return { ...original, history };
          }
          const shell = fixture.spawned;
          if (shell === null) return { ...original, history };
          const listed = original.terminals.some(
            (terminal) => terminal.session.id === shell.id,
          );
          const grouped = original.groups.some((group) =>
            group.terminalIds.includes(shell.id),
          );
          return {
            ...original,
            history,
            groups: grouped
              ? original.groups
              : [
                  ...original.groups,
                  {
                    id: 'recovery-race-group',
                    terminalIds: [shell.id],
                    focusedTerminalId: shell.id,
                    splitSizes: [1],
                  },
                ],
            terminals: listed
              ? original.terminals
              : [
                  ...original.terminals,
                  {
                    session: shell,
                    scrollbackLines: [],
                    exitCode: null,
                    signal: null,
                  },
                ],
            liveTerminalIds: [
              ...original.liveTerminalIds.filter((id) => id !== shell.id),
              shell.id,
            ],
          };
        }),
      );
      restores.push(
        overrideInvoke(spawnChannel, async (forward, event, request) => {
          const session = await forward(event, request);
          if (!inScope(request) || fixture.spawned !== null) return session;
          fixture.spawned = session;
          fixture.available = true;
          const deadline = Date.now() + 30_000;
          while (!fixture.releaseSpawn && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 50));
          fixture.releasedByTest = fixture.releaseSpawn;
          return session;
        }),
      );
      restores.push(
        overrideInvoke(killChannel, (forward, event, request) => {
          fixture.killed.push(request.terminalId);
          return forward(event, request);
        }),
      );
    } catch (error) {
      for (const restore of restores.reverse()) {
        try {
          restore();
        } catch {}
      }
      throw error;
    }
    globalThis.__terminalAddRecoveryRace = fixture;
    let restoredAll = false;
    registry.spawnRecoveryRace = () => {
      if (restoredAll) return;
      restoredAll = true;
      fixture.releaseSpawn = true;
      for (const restore of [...restores].reverse()) {
        restore();
      }
      if (globalThis.__terminalAddRecoveryRace === fixture) {
        delete globalThis.__terminalAddRecoveryRace;
      }
    };
  }, worktreeId);
}

async function releaseSpawnAfterRendererRecovery(electronApp, window) {
  const spawnedId = () =>
    electronApp.evaluate(
      () => globalThis.__terminalAddRecoveryRace.spawned?.id ?? null,
    );
  await expect.poll(spawnedId, { timeout: 20_000 }).not.toBeNull();
  const shellId = await spawnedId();
  await expect
    .poll(
      () =>
        window.evaluate(
          () =>
            window.__canopyPanelTestApi.getTerminalPlacementState().sessionIds,
        ),
      { timeout: 20_000 },
    )
    .toContain(shellId);
  const held = await window.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return window.__canopyPanelTestApi.getTerminalPlacementState();
  });
  expect(held.bindings.map((binding) => binding.terminalId)).not.toContain(
    shellId,
  );
  await electronApp.evaluate(() => {
    globalThis.__terminalAddRecoveryRace.releaseSpawn = true;
  });
  return shellId;
}

async function expectBoundOnceInMainLayout(window, shellId, worktreeId) {
  const { bindings } = await window.evaluate(() =>
    window.__canopyPanelTestApi.getTerminalPlacementState(),
  );
  expect(
    bindings
      .filter((binding) => binding.terminalId === shellId)
      .map((binding) => binding.layoutKey),
  ).toEqual([`demo-ts-pnpm-vite/${worktreeId}`]);
}

async function waitForHistoryOutage(electronApp) {
  await expect
    .poll(
      () =>
        electronApp.evaluate(
          () => globalThis.__terminalAddRecoveryRace.unavailableLoads,
        ),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
}

async function expectSpawnSurvived(electronApp, shellId) {
  const race = await electronApp.evaluate(
    () => globalThis.__terminalAddRecoveryRace,
  );
  expect(race.releasedByTest).toBe(true);
  expect(race.killed).not.toContain(shellId);
}

test('Add Terminal keeps its shell when history recovery publishes it first', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    await installSpawnRecoveryRace(
      electronApp,
      seededWorktreeIdentity(userDataDir, 'demo-ts-pnpm-vite', 'demo-main').id,
    );
    await window.evaluate(() => {
      window.__canopyPanelTestApi.collapseGroup('group-terminal', false);
    });
    await expect(
      window.getByRole('button', { name: 'Start terminal', exact: true }),
    ).toBeVisible();
    await waitForHistoryOutage(electronApp);

    await window
      .getByTestId(`panel-add-tab-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    await expect(window.getByTestId('panel-add-menu')).toBeVisible();
    await window.getByTestId('panel-add-menu-terminal-submenu').click();
    await window.getByTestId('panel-add-menu-item-terminal').click();

    const shellId = await releaseSpawnAfterRendererRecovery(
      electronApp,
      window,
    );
    const tab = window.getByTestId(`panel-tab-panel-terminal-${shellId}`);
    await expect(tab).toBeVisible({ timeout: 30_000 });
    await expectSpawnSurvived(electronApp, shellId);
    await expect(window.getByText("Couldn't open the terminal")).toHaveCount(0);
    const layout = await getLayout(window);
    const bindings = collectLeaves(layout.root).flatMap((leaf) =>
      leaf.panels
        .filter((panel) => panel.instance?.terminalId === shellId)
        .map(() => leaf.groupId),
    );
    expect(bindings).toEqual([DEFAULT_GROUP_IDS.terminal]);
    await expectBoundOnceInMainLayout(
      window,
      shellId,
      seededWorktreeIdentity(userDataDir, 'demo-ts-pnpm-vite', 'demo-main').id,
    );
    await tab.click();
    const pane = window.locator(
      `[data-panel-content-host="panel-terminal-${shellId}"] [data-testid="terminal-pane"]`,
    );
    await expect(pane).toBeVisible({ timeout: 20_000 });
    await pane.click();
    await window.keyboard.type(
      "printf '%s%s\\n' 'canopy-add-' 'terminal-survived'\n",
    );
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('canopy-add-terminal-survived');
  } finally {
    await restoreMainOverrides(electronApp, 'spawnRecoveryRace');
    await closeCanopy(electronApp, userDataDir);
  }
});

test('composer command stays in the source layout when history recovery publishes its shell first', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    await spawnPanelTerminal(window);
    const auxWindowPromise = electronApp.waitForEvent('window');
    await window
      .getByTestId(`panel-group-title-${DEFAULT_GROUP_IDS.terminal}`)
      .press('Enter');
    await window
      .getByTestId(`panel-group-pop-out-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('terminal-pane')).toHaveCount(1);
    await expect(window.getByTestId('terminal-pane')).toHaveCount(0);

    await installSpawnRecoveryRace(
      electronApp,
      seededWorktreeIdentity(userDataDir, 'demo-ts-pnpm-vite', 'demo-main').id,
    );
    await waitForHistoryOutage(electronApp);

    const chatPanel = window.locator(
      '[data-testid="panel-content-chat"]:visible',
    );
    await chatPanel
      .locator('[data-chat-textarea][contenteditable="true"]')
      .fill("!printf '%s%s\\n' 'canopy-composer-' 'recovery-race'");
    await chatPanel
      .getByRole('button', { name: 'Run terminal command', exact: true })
      .click();

    const shellId = await releaseSpawnAfterRendererRecovery(
      electronApp,
      window,
    );
    const mainTerminal = window.locator(
      `[data-panel-content-host="panel-terminal-${shellId}"] [data-testid="terminal-pane"]`,
    );
    await expect(mainTerminal).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => mainTerminal.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('canopy-composer-recovery-race');
    await expect(aux.getByTestId('terminal-pane')).toHaveCount(1);
    await expectSpawnSurvived(electronApp, shellId);
    await expectBoundOnceInMainLayout(
      window,
      shellId,
      seededWorktreeIdentity(userDataDir, 'demo-ts-pnpm-vite', 'demo-main').id,
    );
  } finally {
    await restoreMainOverrides(electronApp, 'spawnRecoveryRace');
    await closeCanopy(electronApp, userDataDir);
  }
});

test('terminal command stays in the source layout when another terminal is popped out', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    await spawnPanelTerminal(window);
    const auxWindowPromise = electronApp.waitForEvent('window');
    await window
      .getByTestId(`panel-group-title-${DEFAULT_GROUP_IDS.terminal}`)
      .press('Enter');
    await window
      .getByTestId(`panel-group-pop-out-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('terminal-pane')).toBeVisible();
    await expect(window.getByTestId('terminal-pane')).toHaveCount(0);

    const chatPanel = window.locator(
      '[data-testid="panel-content-chat"]:visible',
    );
    const composer = chatPanel.locator(
      '[data-chat-textarea][contenteditable="true"]',
    );
    await composer.fill('!echo canopy-main-terminal-command');
    await chatPanel
      .getByRole('button', { name: 'Run terminal command', exact: true })
      .click();

    const mainTerminal = window.getByTestId('terminal-pane');
    await expect(mainTerminal).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => mainTerminal.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain('canopy-main-terminal-command');
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('new terminal from an aux window stays in that window when main also has one', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    await spawnPanelTerminal(window);
    const auxWindowPromise = electronApp.waitForEvent('window');
    await window
      .getByTestId(`panel-group-title-${DEFAULT_GROUP_IDS.terminal}`)
      .press('Enter');
    await window
      .getByTestId(`panel-group-pop-out-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('terminal-pane')).toHaveCount(1);

    const chatPanel = window.locator(
      '[data-testid="panel-content-chat"]:visible',
    );
    await chatPanel
      .locator('[data-chat-textarea][contenteditable="true"]')
      .fill('!echo canopy-main-terminal-ready');
    await chatPanel
      .getByRole('button', { name: 'Run terminal command', exact: true })
      .click();
    await expect(window.getByTestId('terminal-pane')).toBeVisible({
      timeout: 20_000,
    });

    await aux.getByTestId(`panel-tab-${DEFAULT_PANEL_IDS.terminal}`).focus();
    await aux.keyboard.press(
      process.platform === 'darwin' ? 'Meta+t' : 'Control+t',
    );

    await expect(aux.getByTestId('terminal-pane')).toHaveCount(2, {
      timeout: 20_000,
    });
    await expect(window.getByTestId('terminal-pane')).toHaveCount(1);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('rapid new-terminal shortcuts are serialized without dropping a request', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const firstPane = await spawnPanelTerminal(window);
    await firstPane.click();

    await window.evaluate((isMac) => {
      const shortcut = () =>
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 't',
            code: 'KeyT',
            metaKey: isMac,
            ctrlKey: !isMac,
            bubbles: true,
          }),
        );
      shortcut();
      shortcut();
    }, process.platform === 'darwin');

    await expect(window.getByTestId('terminal-pane')).toHaveCount(3, {
      timeout: 20_000,
    });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('pull out the terminal group, split inside the aux window, merge back', async () => {
  test.setTimeout(120_000);
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    expect(await countLeaves(window)).toBe(2);

    const pane = await spawnPanelTerminal(window);
    await pane.click();
    await expect
      .poll(() => pane.innerText(), { timeout: 20_000 })
      .toMatch(/[$%>#]/);
    await window.keyboard.type(`echo ${XTERM_PROBE}`, { delay: 25 });
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 10_000,
      })
      .toContain(`echo${XTERM_PROBE}`);
    await window.keyboard.press('Enter');
    await expect
      .poll(() => pane.innerText().then(normalizeTerminalText), {
        timeout: 20_000,
      })
      .toContain(XTERM_PROBE);

    await window.evaluate(() => {
      const host = document.querySelector(
        '[data-panel-content-host="panel-terminal"]',
      );
      if (!host) {
        throw new Error('terminal content container not found');
      }
      const surface = host.querySelector(
        '[data-testid="terminal-panel-surface"]',
      );
      const xterm = host.querySelector('.xterm');
      if (!surface || !xterm) {
        throw new Error('terminal surface / xterm root not found');
      }
      host.setAttribute('data-e2e-identity', 'terminal-container');
      surface.setAttribute('data-e2e-identity', 'terminal-panel-surface');
      xterm.__canopyIdentityMarker = 'no-remount';
    });

    const auxWindowPromise = electronApp.waitForEvent('window');
    await window
      .getByTestId(`panel-group-title-${DEFAULT_GROUP_IDS.terminal}`)
      .press('Enter');
    await window
      .getByTestId(`panel-group-pop-out-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    const aux = await auxWindowPromise;

    const auxRoot = aux.getByTestId('panel-aux-window-root');
    await expect(auxRoot).toBeVisible();
    await expect(auxRoot).toHaveAttribute(
      'data-source-group-id',
      DEFAULT_GROUP_IDS.terminal,
    );
    await expect(aux.getByTestId('panel-grid-root')).toHaveAttribute(
      'data-window',
      'aux',
    );
    await expect(aux.getByTestId('panel-content-terminal')).toBeVisible();

    await window.evaluate(() => {
      document.documentElement.dataset.scrollbarBehavior = 'scroll';
    });
    await expect
      .poll(() =>
        aux.evaluate(
          () => document.documentElement.dataset.scrollbarBehavior ?? null,
        ),
      )
      .toBe('scroll');
    const auxNativeScroller = aux.locator('.xterm-viewport').first();
    await expect(auxNativeScroller).toBeVisible();
    await auxNativeScroller.evaluate((element) => {
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(auxNativeScroller).toHaveAttribute(
      'data-native-scrollbar-scrolling',
      'true',
    );

    expect(await aux.evaluate(() => typeof window.api)).toBe('undefined');
    expect(
      await aux.evaluate(
        () =>
          document.querySelector('meta[http-equiv="Content-Security-Policy"]')
            ?.content ?? null,
      ),
    ).toBe("script-src 'none'");

    await expect
      .poll(() =>
        aux.evaluate(() => {
          const el = document.activeElement;
          if (!el) {
            return null;
          }
          return el.getAttribute('role') === 'tab'
            ? 'tab'
            : (el.getAttribute('data-testid') ?? el.tagName.toLowerCase());
        }),
      )
      .toMatch(/^(tab|panel-aux-window-merge-back)$/);

    await expect.poll(() => countLeaves(window)).toBe(1);
    const mainLayout = await getLayout(window);
    expect(collectLeaves(mainLayout.root).map((leaf) => leaf.groupId)).toEqual([
      DEFAULT_GROUP_IDS.chat,
    ]);

    await expect
      .poll(() => readIdentityMarkers(aux))
      .toEqual(EXPECTED_IDENTITY);
    expect(
      await window.evaluate(
        () =>
          document.querySelector(
            '[data-panel-content-host="panel-terminal"]',
          ) !== null,
      ),
    ).toBe(false);
    await expect(aux.getByTestId('terminal-pane')).toHaveCount(1);
    await expect
      .poll(() =>
        aux
          .getByTestId('terminal-pane')
          .innerText()
          .then(normalizeTerminalText),
      )
      .toContain(XTERM_PROBE);

    await aux
      .getByTestId(`panel-group-menu-${DEFAULT_GROUP_IDS.terminal}`)
      .click();
    await aux
      .getByTestId(`panel-group-split-${DEFAULT_GROUP_IDS.terminal}-right`)
      .click();
    await expect(
      aux.locator('[data-testid^="panel-group-title-"]'),
    ).toHaveCount(2);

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
      .poll(() => mainLayoutPanelIds(window))
      .toContain(DEFAULT_PANEL_IDS.terminal);
    expect(await countLeaves(window)).toBe(2);
    const layoutAfter = await getLayout(window);
    expect(collectLeaves(layoutAfter.root).map((leaf) => leaf.groupId)).toEqual(
      [DEFAULT_GROUP_IDS.chat, DEFAULT_GROUP_IDS.terminal],
    );
    const terminalTabs = collectLeaves(layoutAfter.root)
      .flatMap((leaf) => leaf.panels)
      .filter((panel) => panel.kind === 'terminal');
    expect(terminalTabs).toHaveLength(1);
    await expect(window.getByTestId('panel-content-terminal')).toHaveCount(1);

    await expect
      .poll(() => readIdentityMarkers(window))
      .toEqual(EXPECTED_IDENTITY);
    await expect(window.locator('.xterm')).toHaveCount(1);
    await expect
      .poll(() =>
        window.locator('.xterm').innerText().then(normalizeTerminalText),
      )
      .toContain(XTERM_PROBE);

    await expect
      .poll(() =>
        window.evaluate(() => {
          const el = document.activeElement;
          return el && el.closest('[data-testid^="panel-group-"]')
            ? (el.getAttribute('role') ?? el.tagName.toLowerCase())
            : null;
        }),
      )
      .toBe('tab');
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('pop-out is rejected for a group containing a window-bound browser tab', async () => {
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const browserGroupId = await splitViaApi(
      window,
      DEFAULT_GROUP_IDS.chat,
      'right',
    );
    await window.getByTestId(`panel-add-tab-${browserGroupId}`).click();
    await expect(window.getByTestId('panel-add-menu')).toBeVisible();
    await window.getByTestId('panel-add-menu-item-browser').click();
    await expect
      .poll(async () => {
        const layout = await getLayout(window);
        const browserLeaf = collectLeaves(layout.root).find(
          (leaf) => leaf.groupId === browserGroupId,
        );
        return browserLeaf?.panels.map((panel) => panel.kind) ?? [];
      })
      .toContain('browser');

    await window
      .getByTestId(`panel-group-title-${browserGroupId}`)
      .press('Enter');
    await expect(
      window.getByTestId(`panel-group-pop-out-${browserGroupId}`),
    ).toHaveCount(0);
    await window.keyboard.press('Escape');
    await spawnPanelTerminal(window);
    await window
      .getByTestId(`panel-group-title-${DEFAULT_GROUP_IDS.terminal}`)
      .press('Enter');
    await expect(
      window.getByTestId(`panel-group-pop-out-${DEFAULT_GROUP_IDS.terminal}`),
    ).toBeVisible();
    await window.keyboard.press('Escape');

    const windowsBefore = electronApp.windows().length;
    const rejection = await window.evaluate(async (groupId) => {
      try {
        await window.__canopyPanelTestApi.popOutPanel(groupId);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }, browserGroupId);
    expect(rejection).toContain('rejected');
    expect(electronApp.windows().length).toBe(windowsBefore);
    expect(await countLeaves(window)).toBe(3);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('closing the aux OS window directly merges the tabs back', async () => {
  const { electronApp, userDataDir, window } = await seedPanelWorktree();

  try {
    const auxWindowPromise = electronApp.waitForEvent('window');
    const auxWindowId = await window.evaluate(
      (groupId) => window.__canopyPanelTestApi.popOutPanel(groupId),
      DEFAULT_GROUP_IDS.terminal,
    );
    expect(auxWindowId).toBeTruthy();
    const aux = await auxWindowPromise;
    await expect(aux.getByTestId('panel-aux-window-root')).toBeVisible();
    await expect.poll(() => countLeaves(window)).toBe(1);

    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.webContents.getURL() === 'about:blank') {
          win.close();
        }
      }
    });
    await expect.poll(() => aux.isClosed()).toBe(true);

    await expect
      .poll(() => mainLayoutPanelIds(window), { timeout: 10_000 })
      .toContain(DEFAULT_PANEL_IDS.terminal);
    await expect(window.getByTestId('panel-content-terminal')).toBeVisible();
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});
