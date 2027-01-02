import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  captureFixtureCatalog,
  createBoundaryRecorder,
  reportOwnedSetupFailure,
} from './browser-profile-test-lifecycle.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { seedWorktreeChat } from './seeders/seedWorktreeChat.mjs';
import { closeCanopy, getMainWindow, launchCanopy } from './launchCanopy.mjs';

export const DEFAULT_GROUP_IDS = {
  chat: 'group-chat',
  terminal: 'group-terminal',
};

export const SEEDED_CHAT_TAB_ID = 'seed-chat';

export const DEFAULT_PANEL_IDS = {
  chat: `panel-chat-${SEEDED_CHAT_TAB_ID}`,
  terminal: 'panel-terminal',
};

function createDefaultPanelSetupBoundary(launchOptions, ownsFreshSetup) {
  const directory = process.env.CANOPY_WINDOWS_BOUNDARY_DIAGNOSTICS_DIR?.trim();
  if (!ownsFreshSetup || !directory) return undefined;
  try {
    mkdirSync(directory, { recursive: true });
    const base = path.resolve(
      directory,
      `default-panel-setup-${process.pid}-${randomUUID()}`,
    );
    const record = createBoundaryRecorder(`${base}-fixture.jsonl`);
    const explicitDiagnosticEnv = Object.hasOwn(
      launchOptions.env ?? {},
      'CANOPY_E2E_WINDOWS_BOUNDARY_DIAGNOSTICS',
    );
    const mainIdentityStream = explicitDiagnosticEnv
      ? 'unavailable-explicit-diagnostic-env'
      : `${base}-main.jsonl`;
    const env = { ...(launchOptions.env ?? {}) };
    if (!explicitDiagnosticEnv) {
      env.CANOPY_E2E_WINDOWS_BOUNDARY_DIAGNOSTICS = JSON.stringify({
        file: mainIdentityStream,
        mode: 'setup',
      });
    }
    return {
      explicitDiagnosticEnv,
      launchOptions: { ...launchOptions, env },
      mainIdentityStream,
      record,
    };
  } catch {
    return undefined;
  }
}

function boundedEvidenceString(value, maximumJsonBytes) {
  const text = String(value);
  if (Buffer.byteLength(JSON.stringify(text)) <= maximumJsonBytes) return text;
  let low = 0,
    high = Math.min(text.length, maximumJsonBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(JSON.stringify(text.slice(0, middle))) <=
      maximumJsonBytes
    )
      low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low);
}

function captureDefaultFixtureCatalog(userDataDir, workspaceIds) {
  try {
    return {
      status: 'available',
      catalog: captureFixtureCatalog(userDataDir, workspaceIds),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      userDataDir: boundedEvidenceString(userDataDir, 1_024),
      error: boundedEvidenceString(error?.message ?? error, 2_048),
    };
  }
}

function projectDefaultIdentities(identities) {
  let truncated = identities.length > 8;
  const projected = identities.slice(0, 8).map((identity) =>
    Object.fromEntries(
      ['id', 'kind', 'type', 'workspaceId', 'worktreeId', 'branchName'].flatMap(
        (key) => {
          if (typeof identity?.[key] !== 'string') return [];
          const value = boundedEvidenceString(identity[key], 128);
          if (value !== identity[key]) truncated = true;
          return [[key, value]];
        },
      ),
    ),
  );
  return { projected, truncated };
}

function recordDefaultFixtureCatalog(record, phase, capture) {
  if (capture.status === 'unavailable') {
    record('default-panel-setup-catalog', {
      phase,
      status: capture.status,
      userDataDir: capture.userDataDir,
      error: capture.error,
      fileCount: 0,
      recordedFileCount: 0,
      truncated: false,
    });
    return;
  }
  const { catalog } = capture;
  const header = {
    phase,
    status: capture.status,
    userDataDir: boundedEvidenceString(catalog.userDataDir, 1_024),
    indexPath: boundedEvidenceString(catalog.indexPath, 1_024),
    fileCount: catalog.files.length,
    recordedFileCount: 0,
    truncated: false,
  };
  const lineBytes = (stage, details) =>
    Buffer.byteLength(JSON.stringify({ stage, ...details })) + 256;
  const rows = [];
  let bytes = lineBytes('default-panel-setup-catalog', header) + 1_024;
  for (const [index, file] of catalog.files.slice(0, 17).entries()) {
    const identities = projectDefaultIdentities(file.identities ?? []);
    const row = {
      phase,
      index,
      path: boundedEvidenceString(file.path, 1_024),
      status: boundedEvidenceString(file.status, 128),
      code:
        file.code === undefined
          ? undefined
          : boundedEvidenceString(file.code, 128),
      sizeBytes: file.sizeBytes,
      sha256:
        file.sha256 === undefined
          ? undefined
          : boundedEvidenceString(file.sha256, 128),
      version: file.version,
      identities: identities.projected,
      truncated: Boolean(file.truncated) || identities.truncated,
    };
    const size = lineBytes('default-panel-setup-catalog-file', row);
    if (bytes + size > 16 * 1_024) break;
    bytes += size;
    rows.push(row);
  }
  header.recordedFileCount = rows.length;
  header.truncated = rows.length < catalog.files.length;
  record('default-panel-setup-catalog', header);
  for (const row of rows) record('default-panel-setup-catalog-file', row);
  record('default-panel-setup-catalog-summary', {
    phase,
    fileCount: catalog.files.length,
    recordedFileCount: rows.length,
    omittedFileCount: catalog.files.length - rows.length,
    truncated: header.truncated,
  });
}

function captureCachedPageField(window, field) {
  if (!window) return { status: 'unavailable', reason: 'page-not-produced' };
  try {
    const value = window[field]();
    if (typeof value !== 'string' && typeof value !== 'boolean')
      return { status: 'unavailable', reason: 'unexpected-cached-value-type' };
    return {
      status: 'available',
      value:
        typeof value === 'string' ? boundedEvidenceString(value, 2_048) : value,
    };
  } catch (error) {
    return {
      status: 'unavailable',
      reason: boundedEvidenceString(error?.message ?? error, 2_048),
    };
  }
}

function captureDefaultPanelSetupEvidence(context, boundary, workspaceIds) {
  const { error, userDataDir, window, app } = context;
  boundary.record('default-panel-setup-failure', {
    error: {
      name: boundedEvidenceString(error?.name ?? 'Error', 128),
      message: boundedEvidenceString(error?.message ?? error, 2_048),
    },
    mainIdentityStream: boundedEvidenceString(
      boundary.mainIdentityStream,
      1_024,
    ),
    setupValues: {
      window: window === undefined ? 'not-produced' : 'produced',
      app: app === undefined ? 'not-produced' : 'produced',
    },
  });
  if (boundary.explicitDiagnosticEnv)
    boundary.record('default-panel-setup-diagnostic-env-collision', {
      mainIdentityStream: 'unavailable-explicit-diagnostic-env',
    });
  recordDefaultFixtureCatalog(
    boundary.record,
    'prelaunch',
    boundary.prelaunchCatalog,
  );
  recordDefaultFixtureCatalog(
    boundary.record,
    'failure',
    captureDefaultFixtureCatalog(userDataDir, workspaceIds),
  );
  boundary.record('default-panel-setup-page', {
    url: captureCachedPageField(window, 'url'),
    isClosed: captureCachedPageField(window, 'isClosed'),
    domRows: {
      status: 'unavailable',
      reason: 'live-renderer-transport-omitted-to-preserve-bounded-cleanup',
    },
  });
}

export async function seedPanelWorktree(options = {}) {
  const {
    apps = ['ts-pnpm-vite'],
    branch = 'demo-main',
    onSelectWorktreeFailure,
    onBeforeLaunch,
    onSetupFailure,
    providerType = 'claude',
    ...launchOptions
  } = options;
  const ownsFreshSetup =
    launchOptions.userDataDir === undefined &&
    onSetupFailure === undefined &&
    onSelectWorktreeFailure === undefined;
  const defaultBoundary = createDefaultPanelSetupBoundary(
    launchOptions,
    ownsFreshSetup,
  );
  const effectiveLaunchOptions =
    defaultBoundary?.launchOptions ?? launchOptions;

  let launched;
  if (launchOptions.userDataDir === undefined) {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-panels-'));
    const demoSeed = seedDemoWorkspaces({ userDataDir, apps });
    seedWorktreeChat({
      userDataDir,
      workspaceId: `demo-${apps[0]}`,
      worktreeId: branch,
      providerType,
      tabs: [{ id: SEEDED_CHAT_TAB_ID, title: 'Chat' }],
    });
    const worktreeDataDir = path.join(
      userDataDir,
      'workspaces',
      `demo-${apps[0]}`,
      'worktree-data',
      branch,
    );
    mkdirSync(worktreeDataDir, { recursive: true });
    writeFileSync(
      path.join(worktreeDataDir, 'panel-layout-mode.json'),
      JSON.stringify({ version: 1, mode: 'advanced' }),
      'utf8',
    );
    const workspaceIds = apps.map((id) => `demo-${id}`);
    if (defaultBoundary) {
      defaultBoundary.prelaunchCatalog = captureDefaultFixtureCatalog(
        userDataDir,
        workspaceIds,
      );
    }
    try {
      onBeforeLaunch?.({
        userDataDir,
        workspaceIds,
      });
    } catch {}
    launched = {
      ...(await launchCanopy({
        userDataDir,
        ...effectiveLaunchOptions,
      })),
    };
    launched.demoSeed = demoSeed;
  } else {
    launched = await launchCanopy({
      seedDemoWorkspaces: true,
      demoWorkspaceApps: apps,
      ...effectiveLaunchOptions,
    });
  }

  let window, app;
  try {
    window = await getMainWindow(launched.electronApp);
    app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    try {
      await app.selectWorktree(branch);
    } catch (error) {
      if (typeof onSelectWorktreeFailure === 'function') {
        try {
          await onSelectWorktreeFailure({
            ...launched,
            window,
            app,
            branch,
            error,
          });
        } catch (diagnosticError) {
          console.error(
            'Failed to capture worktree selection diagnostics:',
            diagnosticError,
          );
        }
      }
      throw error;
    }

    await expect(window.getByTestId('panel-grid-root')).toBeVisible();
    await expect
      .poll(() => window.evaluate(() => Boolean(window.__canopyPanelTestApi)), {
        timeout: 15_000,
      })
      .toBe(true);

    if (launchOptions.userDataDir === undefined) {
      await expect
        .poll(
          async () => {
            const layout = await getLayout(window);
            if (!layout) {
              return false;
            }
            return collectLeaves(layout.root).some((leaf) =>
              leaf.panels.some(
                (panel) => panel.instance?.chatTabId === SEEDED_CHAT_TAB_ID,
              ),
            );
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    }

    return { ...launched, window, app };
  } catch (error) {
    const context = { ...launched, window, app, branch, error };
    if (onSetupFailure) {
      try {
        await onSetupFailure(context);
      } catch {}
    } else if (ownsFreshSetup) {
      const workspaceIds = apps.map((id) => `demo-${id}`);
      await reportOwnedSetupFailure(context, error, {
        capture: defaultBoundary
          ? () =>
              captureDefaultPanelSetupEvidence(
                context,
                defaultBoundary,
                workspaceIds,
              )
          : undefined,
        close: (electronApp, userDataDir) =>
          closeCanopy(electronApp, userDataDir, {
            boundaryRecord: defaultBoundary?.record,
          }),
        record: defaultBoundary?.record,
      });
    }
    throw error;
  }
}

export function chatPanelLocator(page, chatTabId = null) {
  if (chatTabId !== null) {
    return page.locator(
      `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatTabId}"]`,
    );
  }
  return page.locator('[data-testid="panel-content-chat"]:visible');
}

export function getLayout(page) {
  return page.evaluate(
    () => window.__canopyPanelTestApi?.getSerializedLayout() ?? null,
  );
}

export function collectLeaves(node) {
  if (!node) {
    return [];
  }
  if (node.type === 'leaf') {
    return [node];
  }
  return node.children.flatMap((child) => collectLeaves(child));
}

export async function countLeaves(page) {
  const layout = await getLayout(page);
  return layout ? collectLeaves(layout.root).length : 0;
}

export function getActiveGroupId(page) {
  return page.evaluate(
    () => window.__canopyPanelTestApi?.getActiveGroupId() ?? null,
  );
}

export function splitViaApi(page, groupId, direction) {
  return page.evaluate(
    ([id, dir]) => {
      const api = window.__canopyPanelTestApi;
      if (!api) {
        throw new Error('__canopyPanelTestApi is not installed');
      }
      return api.splitPanel(id, dir);
    },
    [groupId, direction],
  );
}

export function movePanelViaApi(page, panelId, targetGroupId, edge) {
  return page.evaluate(
    ([id, target, dropEdge]) => {
      const api = window.__canopyPanelTestApi;
      if (!api) {
        throw new Error('__canopyPanelTestApi is not installed');
      }
      api.movePanel(id, target, dropEdge);
    },
    [panelId, targetGroupId, edge],
  );
}

export async function spawnPanelTerminal(window, { timeout = 20_000 } = {}) {
  await window
    .locator(
      '[data-testid="workspace-layout-terminal-toggle"][aria-pressed="false"]:visible, ' +
        `[data-testid="panel-group-expand-${DEFAULT_GROUP_IDS.terminal}"]:visible, ` +
        `[data-testid="panel-branch-expand-${DEFAULT_GROUP_IDS.terminal}"]:visible, ` +
        `[data-testid="panel-tab-${DEFAULT_PANEL_IDS.terminal}"]:visible`,
    )
    .first()
    .click();

  const surface = window.getByTestId('terminal-panel-surface');
  await expect(surface).toBeVisible();
  const pane = window.getByTestId('terminal-pane');
  await expect(pane).toBeVisible({ timeout });
  return pane;
}
