import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { spawnPanelTerminal } from './panelHarness.mjs';

const WORKTREE_BRANCH = 'demo-main';

test.describe('integrated terminal modified-key support (CAN-338)', () => {
  test.setTimeout(120_000);

  test('Ctrl+R opens reverse-i-search and Ctrl+U clears the pending line', async ({}, testInfo) => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-electron-terminal-keys-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });

    const { electronApp } = await launchCanopy({ userDataDir });

    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);

      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();

      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('panel-content-chat')).toBeVisible();

      const pane = await spawnPanelTerminal(window);

      await pane.click();
      const paneText = () => pane.innerText();

      await window.keyboard.type('echo canopy-shell-ready');
      await window.keyboard.press('Enter');
      await expect
        .poll(paneText, { timeout: 20_000 })
        .toContain('canopy-shell-ready');

      await window.keyboard.type('bash --norc --noprofile');
      await window.keyboard.press('Enter');
      await window.keyboard.type('echo canopy-history-probe');
      await window.keyboard.press('Enter');
      await expect
        .poll(paneText, { timeout: 20_000 })
        .toContain('canopy-history-probe');

      await window.keyboard.press('Control+r');
      await expect
        .poll(paneText, { timeout: 10_000 })
        .toContain('reverse-i-search');

      await window.keyboard.type('history-probe');
      await expect
        .poll(paneText, { timeout: 10_000 })
        .toContain('echo canopy-history-probe');

      await window.keyboard.press('Enter');
      await expect
        .poll(
          async () => {
            const text = await paneText();
            return text.split('canopy-history-probe').length - 1;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(2);

      await window.keyboard.type('echo CANOPY-SHOULD-NOT-RUN');
      await expect.poll(paneText).toContain('CANOPY-SHOULD-NOT-RUN');
      await window.keyboard.press('Control+u');
      await expect
        .poll(paneText, { timeout: 10_000 })
        .not.toContain('CANOPY-SHOULD-NOT-RUN');

      await window.keyboard.type('echo canopy-ctrl-u-ok');
      await window.keyboard.press('Enter');
      await expect
        .poll(paneText, { timeout: 10_000 })
        .toContain('canopy-ctrl-u-ok');

      const editLine = async (keys, letter, expected) => {
        await window.keyboard.type('echo abc');
        for (const key of keys) await window.keyboard.press(key);
        await window.keyboard.type(letter);
        await window.keyboard.press('Enter');
        await expect
          .poll(
            async () =>
              (await paneText())
                .split('\n')
                .some((line) => line.trim() === expected),
            { timeout: 10_000 },
          )
          .toBe(true);
      };
      await editLine(['ArrowLeft', 'ArrowLeft'], 'X', 'aXbc');
      await editLine(['Control+b', 'Control+b'], 'Y', 'aYbc');
      await editLine(['ArrowLeft', 'ArrowLeft', 'ArrowRight'], 'Z', 'abZc');

      await window.screenshot({
        path: testInfo.outputPath('terminal-keys.png'),
      });
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('Shift+Enter preserves keyup handling and emits modified Enter', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-electron-terminal-shift-enter-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });

    const { electronApp } = await launchCanopy({ userDataDir });

    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);

      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      await expect(window.getByTestId('panel-content-chat')).toBeVisible();

      const pane = await spawnPanelTerminal(window);
      await pane.click();
      const paneText = () => pane.innerText();

      const keyupWasNotCanceled = await pane
        .locator('.xterm-helper-textarea')
        .evaluate((textarea) =>
          textarea.dispatchEvent(
            new KeyboardEvent('keyup', {
              key: 'Enter',
              code: 'Enter',
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
      expect(keyupWasNotCanceled).toBe(true);

      await window.keyboard.type(
        "stty raw -echo; printf '\\r\\nSHIFT_ENTER_RAW_%s\\r\\n' READY; dd bs=1 count=2 2>/dev/null | od -An -t x1; stty sane",
      );
      await window.keyboard.press('Enter');
      await expect
        .poll(paneText, { timeout: 10_000 })
        .toContain('SHIFT_ENTER_RAW_READY');
      await window.keyboard.press('Shift+Enter');
      await expect.poll(paneText, { timeout: 10_000 }).toMatch(/1b\s+0d/);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });
});
