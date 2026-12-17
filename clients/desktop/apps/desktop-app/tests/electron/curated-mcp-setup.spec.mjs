import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  closeCanopy,
  launchCanopy,
  removeTestDataDir,
} from './launchCanopy.mjs';
import {
  CURATED_KEY,
  CURATED_NAME,
  TOOL_NAME,
  callbackListenerIsOpen,
  startCuratedMcpFixture,
} from './fixtures/curatedMcpFixture.mjs';

test.describe.configure({ retries: 0, timeout: 60_000 });

test('curated device install can be cancelled in detail and reconnected from Customize', async ({}, testInfo) => {
  const fixture = await startCuratedMcpFixture();
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-curated-mcp-'),
  );
  let electronApp;
  try {
    fixture.seed(userDataDir);
    ({ electronApp } = await launchCanopy({ userDataDir, env: fixture.env }));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell();
    await app.openPluginsPage();
    // Not installed yet, so it is listed on Available.
    await window
      .getByTestId('customize-mode-tabs')
      .getByRole('tab', { name: 'Available' })
      .click();
    await window.getByTestId('plugins-search').fill(CURATED_NAME);
    await window
      .getByTestId(`plugins-entry-mcp-catalog:${CURATED_KEY}`)
      .click();
    const detail = window.getByTestId('plugins-entry-detail-page');
    const install = detail.getByTestId('mcp-browse-detail-add');
    const cancel = detail.getByTestId('mcp-browse-detail-sign-in-cancel');
    await expect(detail).toBeVisible();
    const savedConfiguration = () =>
      window.evaluate(async (key) => {
        const index = await window.mcpServers.loadIndex();
        const rows = index.servers.filter((row) => row.curatedKey === key);
        return Promise.all(
          rows.map(async (row) => {
            const { server } = await window.mcpServers.loadServer(row.id);
            return {
              serverId: server.definition.id,
              url: server.definition.url,
              handler: server.definition.httpAuthHandler,
              oauth: {
                usePkce: server.definition.oauth?.usePkce,
                callbackPort: server.definition.oauth?.callbackPort,
                vendorRegisteredRedirect:
                  server.definition.oauth?.vendorRegisteredRedirect,
              },
              configs: server.configs.map(({ id, name, enabled }) => ({
                id,
                name,
                enabled,
              })),
            };
          }),
        );
      }, CURATED_KEY);

    await install.click();
    await expect.poll(async () => (await savedConfiguration()).length).toBe(1);
    const saved = await savedConfiguration();
    expect(saved).toEqual([
      {
        serverId: expect.any(String),
        url: `${fixture.origin}/mcp`,
        handler: 'canopy',
        oauth: {
          usePkce: true,
          callbackPort: fixture.callbackPort,
          vendorRegisteredRedirect: true,
        },
        configs: [{ id: expect.any(String), name: 'Default', enabled: true }],
      },
    ]);
    const {
      serverId,
      configs: [{ id: configId }],
    } = saved[0];
    await expect.poll(() => fixture.authorizationCount).toBe(1);
    await expect(
      detail.getByText('Waiting for login', { exact: true }),
    ).toBeVisible();
    await expect(cancel).toBeEnabled();
    expect(await callbackListenerIsOpen(fixture.callbackPort)).toBe(true);
    // Browser-only sign-in (CAN-8500): the system browser fetched every
    // authorization page, and no in-app web contents loaded the provider.
    const embeddedAuthorizationViews = () =>
      electronApp.evaluate(
        ({ webContents }, origin) =>
          webContents
            .getAllWebContents()
            .filter((contents) => contents.getURL().startsWith(origin)).length,
        fixture.origin,
      );
    expect(fixture.systemBrowserOpens).toBe(fixture.authorizationCount);
    expect(await embeddedAuthorizationViews()).toBe(0);
    expect(fixture.authorizationAttempts).toBe(1);
    await cancel.click();
    await expect(
      detail.getByRole('button', {
        name: `Connect ${CURATED_NAME}`,
        exact: true,
      }),
    ).toBeEnabled();
    await expect(cancel).toBeHidden();
    await expect
      .poll(() => callbackListenerIsOpen(fixture.callbackPort))
      .toBe(false);
    expect(fixture.exchanges).toBe(0);
    expect(await savedConfiguration()).toEqual(saved);

    await window.getByTestId('plugins-entry-detail-breadcrumb-root').click();
    await app.openPluginsTab('installed');
    const row = window.getByTestId(
      `customize-installed-row-mcp-catalog:${CURATED_KEY}`,
    );
    const signIn = row.getByRole('button', { name: /^(Log in|Connect)\b/i });
    await expect(row).toBeVisible();
    await signIn.click();
    await expect.poll(() => fixture.authorizationCount).toBe(2);
    expect(fixture.systemBrowserOpens).toBe(2);
    expect(await embeddedAuthorizationViews()).toBe(0);
    expect(fixture.authorizationAttempts).toBe(2);
    expect(await savedConfiguration()).toEqual(saved);
    expect(await fixture.consent()).toBe(200);
    await expect.poll(() => fixture.authenticatedToolLists).toBeGreaterThan(0);
    expect(fixture.exchanges).toBe(1);
    // The cache is visible before the final credential check. Wait for the
    // connected health result published with that same discovery timestamp.
    await expect
      .poll(() =>
        window.evaluate(
          async ({ serverId, configId }) => {
            const tools = await window.mcpServers.getTools(serverId, configId);
            if (!tools) return null;
            const statuses = await window.mcpServers.listStatus();
            const status = statuses.find((item) => item.serverId === serverId);
            return {
              tools: tools.tools,
              connection: status?.connectionStatus,
              sameProbe: status?.lastCheckedAt === tools.discoveredAt,
            };
          },
          { serverId, configId },
        ),
      )
      .toEqual({
        tools: [TOOL_NAME],
        connection: 'connected',
        sameProbe: true,
      });
    // The row keeps Test connection disabled until its action finishes.
    // Inspect the menu without starting a second row probe.
    const menu = row.getByTestId(
      `customize-row-menu-mcp-catalog:${CURATED_KEY}`,
    );
    await menu.click();
    await expect(
      window.getByRole('menuitem', { name: 'Test connection', exact: true }),
    ).toBeEnabled();
    await window.keyboard.press('Escape');
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(signIn).toBeHidden();
    // Opening the detail starts another verification for this config. Finish
    // the explicit check first because a newer probe cancels the previous one.
    expect(
      await window.evaluate(
        ({ serverId, configId }) => {
          const { mcpServers } = window;
          return mcpServers.verifyOAuthConnection({
            verificationId: crypto.randomUUID(),
            serverId,
            configId,
            expectedAccountId: null,
            deadlineMs: Date.now() + 20_000,
          });
        },
        { serverId, configId },
      ),
    ).toMatchObject({ status: 'ready', tools: [TOOL_NAME] });
    await row.getByText(/^Golden notes$/i).click();
    await expect(detail).toBeVisible();
    await expect(window.getByTestId('detail-primary-cta')).toHaveAttribute(
      'data-state',
      'try',
    );
    await expect(window.getByTestId('detail-primary-cta')).toBeEnabled();
    expect(await savedConfiguration()).toEqual(saved);
  } finally {
    await testInfo.attach('fixture-http-stages', {
      body: JSON.stringify(fixture.diagnostics),
      contentType: 'application/json',
    });
    try {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
      else await removeTestDataDir(userDataDir);
    } finally {
      await fixture.close();
    }
  }
});
