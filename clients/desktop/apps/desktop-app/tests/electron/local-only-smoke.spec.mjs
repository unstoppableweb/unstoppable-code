import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  NO_PROXY_VALUE,
  startRefusingProxy,
} from './browser-agent-phase0/provider/claude/refusing-proxy.mjs';
import { worktreeCheckoutRootName } from './seeders/fsHelpers.mjs';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  createTempRoots,
  isProductionLocalOnlyBuild,
  launchLocalOnlyApp,
  removeTempRoots,
} from './local-only/launcher.mjs';
import { startMockProvider } from './local-only/mock-provider.mjs';
import {
  IMPORT_FIXTURE_GIT_PROJECT,
  externalProjectCandidateIdFor,
  seedExternalProjectImportFixture,
} from './seeders/seedExternalProjectImportFixture.mjs';

const EGRESS_LOG = 'local-only-egress.jsonl';
const MAIN_CANARY_HOST = 'canary-main.local-only-smoke.invalid';
const RENDERER_CANARY_HOST = 'canary-renderer.local-only-smoke.invalid';
const CONVERSATION_MARKER = 'Canopy-CLOCALONLY';
const ASSISTANT_REPLY = 'Answered by the loopback mock in a local-only build';
const WORKSPACE_ID = 'local-smoke';
const WORKTREE_BRANCH = 'local-smoke-branch';
const STARTUP_TASK_IDLE_MS = 6_500;
const STARTUP_TASK_SETTLE_MS = 2_000;
const FIRST_SEND_MARKER = 'Canopy-C7628FIRSTSEND';
const FIRST_SEND_REPLY = 'Claude first send reached the loopback mock';
const CANARY_TIMEOUT_MS = 5_000;

test.describe.configure({ retries: 0 });

function git(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function initRepo(repoPath) {
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-q', '-b', 'main']);
  writeFileSync(path.join(repoPath, 'README.md'), '# local-only smoke\n');
  git(repoPath, ['add', 'README.md']);
  git(repoPath, ['commit', '-q', '-m', 'init']);
  return repoPath;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function indexIds(dataDir) {
  const file = path.join(dataDir, 'workspaces', 'index.json');
  return existsSync(file)
    ? readJson(file).workspaces.map((entry) => entry.id)
    : [];
}

function worktreeRows(dataDir, workspaceId) {
  const file = path.join(dataDir, 'workspaces', workspaceId, 'worktrees.json');
  return existsSync(file) ? readJson(file).worktrees : [];
}

function readEgressLog(dataDir) {
  const file = path.join(dataDir, EGRESS_LOG);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function crashpadString(text) {
  const bytes = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(4 + bytes.length + 1);
  out.writeUInt32LE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

function mainProcessMinidump(executablePath) {
  const directory = 32;
  const moduleList = directory + 24;
  const crashpadInfo = moduleList + 4 + 108;
  const annotations = crashpadInfo + 52;
  const key = annotations + 12;
  const keyBytes = crashpadString('ptype');
  const value = key + keyBytes.length;
  const valueBytes = crashpadString('browser');
  const name = value + valueBytes.length;
  const nameText = Buffer.from(executablePath, 'utf16le');
  const out = Buffer.alloc(name + 4 + nameText.length);
  out.writeUInt32LE(0x504d444d, 0);
  out.writeUInt32LE(0xa793, 4);
  out.writeUInt32LE(2, 8);
  out.writeUInt32LE(directory, 12);
  out.writeUInt32LE(4, directory);
  out.writeUInt32LE(4 + 108, directory + 4);
  out.writeUInt32LE(moduleList, directory + 8);
  out.writeUInt32LE(0x43500001, directory + 12);
  out.writeUInt32LE(52, directory + 16);
  out.writeUInt32LE(crashpadInfo, directory + 20);
  out.writeUInt32LE(1, moduleList);
  out.writeUInt32LE(name, moduleList + 4 + 20);
  out.writeUInt32LE(1, crashpadInfo);
  out.writeUInt32LE(12, crashpadInfo + 36);
  out.writeUInt32LE(annotations, crashpadInfo + 40);
  out.writeUInt32LE(1, annotations);
  out.writeUInt32LE(key, annotations + 4);
  out.writeUInt32LE(value, annotations + 8);
  keyBytes.copy(out, key);
  valueBytes.copy(out, value);
  out.writeUInt32LE(nameText.length, name);
  nameText.copy(out, name + 4);
  return out;
}

test('a local-only build reaches no host but loopback through workspace, worktree and chat', async ({}, testInfo) => {
  test.setTimeout(120_000);

  let mock;
  let proxy;
  let roots;
  let app;
  try {
    mock = await startMockProvider();
    proxy = await startRefusingProxy();
    roots = createTempRoots();

    app = await launchLocalOnlyApp({
      roots,
      proxyUrl: proxy.url,
      noProxy: NO_PROXY_VALUE,
      extraEnv: {
        ANTHROPIC_BASE_URL: mock.baseUrl,
        ANTHROPIC_API_KEY: 'local-only-smoke-not-a-real-key',
      },
    });
    const { electronApp, window } = app;
    const driver = new CanopyAppDriver(window);
    await driver.waitForShell({ timeout: 30_000 });

    await driver.openSettings();
    await driver.openSettingsSection('legal');
    await expect(
      window.getByTestId('settings-local-only-badge'),
      'The build under test is not local-only: Settings has no local-only badge. Build with CANOPY_LOCAL_ONLY=true, or use an E2E build (CANOPY_E2E_LOCAL_ONLY=1 is set by the launcher).',
    ).toBeVisible();
    await expect(window.getByTestId('settings-local-only-build')).toBeVisible();
    expect(await window.evaluate(() => window.api.localOnlyBuild)).toBe(true);
    expect(await window.evaluate(() => window.api.selfHostBuild)).toBe(false);
    await driver.closeSettings();
    await expect(window.getByTestId('cloud-sign-in-gate')).toHaveCount(0);
    await expect(window.getByTestId('guest-upgrade-nudge')).toHaveCount(0);

    const mainCanary = await electronApp.evaluate(
      async (_electron, { url, timeoutMs }) => {
        try {
          const response = await fetch(url, {
            signal: AbortSignal.timeout(timeoutMs),
          });
          return { ok: true, status: response.status };
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          return {
            ok: false,
            code:
              cause && typeof cause === 'object' && 'code' in cause
                ? String(cause.code)
                : null,
          };
        }
      },
      {
        url: `https://${MAIN_CANARY_HOST}/`,
        timeoutMs: CANARY_TIMEOUT_MS,
      },
    );
    expect(mainCanary).toEqual({
      ok: false,
      code: 'CANOPY_LOCAL_ONLY_EGRESS_BLOCKED',
    });
    const rendererCanary = await window.evaluate(async (url) => {
      try {
        await fetch(url, { cache: 'no-store' });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }, `https://${RENDERER_CANARY_HOST}/`);
    expect(rendererCanary).toEqual({ ok: false });
    const expectedCanaries = [
      `node ${MAIN_CANARY_HOST}`,
      `renderer ${RENDERER_CANARY_HOST}`,
    ].sort();
    await expect
      .poll(() =>
        readEgressLog(roots.data)
          .map(({ host, source }) => `${source} ${host}`)
          .sort(),
      )
      .toEqual(expect.arrayContaining(expectedCanaries));

    expect(
      await window.evaluate(() =>
        window.api.observability.getPostHogAnonymousId(),
      ),
    ).toBeNull();

    const crashPaths = await electronApp.evaluate(({ app: electron }) => ({
      crashDumps: electron.getPath('crashDumps'),
      exe: electron.getPath('exe'),
    }));
    const crashId = '0f0e0d0c-0b0a-4908-8706-050403020100.dmp';
    mkdirSync(path.join(crashPaths.crashDumps, 'pending'), { recursive: true });
    writeFileSync(
      path.join(crashPaths.crashDumps, 'pending', crashId),
      mainProcessMinidump(crashPaths.exe),
    );
    expect(
      await window.evaluate(() => window.api.crashReports.pending()),
    ).toEqual({ crashes: [] });
    expect(
      await window.evaluate(
        (id) => window.api.crashReports.decide([id], 'send'),
        crashId,
      ),
    ).toMatchObject({ ok: false, reason: 'local-only-build' });
    expect(
      await window.evaluate(() => window.api.feedbackCrashReportAvailability()),
    ).toBeNull();
    await expect(window.getByTestId('crash-report-prompt')).toHaveCount(0);
    expect(
      existsSync(
        path.join(crashPaths.crashDumps, 'crash-report-decisions.json'),
      ),
    ).toBe(false);

    await mock.registerScenario(CONVERSATION_MARKER, {
      llm: { steps: [{ text: ASSISTANT_REPLY, stopReason: 'end_turn' }] },
    });

    const repoPath = initRepo(path.join(roots.fixtures, WORKSPACE_ID));
    const workspace = await window.evaluate(
      (request) => window.api.addWorkspaceFromFolder(request),
      { repoPath },
    );
    expect(workspace).toMatchObject({
      id: WORKSPACE_ID,
      type: 'single-repo',
      repoPath,
    });
    await expect
      .poll(() => indexIds(roots.data), { timeout: 30_000 })
      .toContain(WORKSPACE_ID);
    const worktree = await window.evaluate(
      (request) => window.api.createWorktree(request),
      {
        projectId: WORKSPACE_ID,
        repoPath,
        existingWorktreeIds: [],
        branchName: WORKTREE_BRANCH,
      },
    );
    await expect
      .poll(
        () =>
          worktreeRows(roots.data, WORKSPACE_ID).find(
            (row) => row.uuid === worktree.id,
          )?.setupPhase,
        { timeout: 30_000 },
      )
      .toBe('git-ready');
    expect(worktreeCheckoutRootName(roots.data, WORKSPACE_ID)).toBe(
      process.platform === 'darwin' ? 'worktrees.noindex' : 'worktrees',
    );
    const checkout = path.join(
      roots.data,
      'workspaces',
      WORKSPACE_ID,
      worktreeCheckoutRootName(roots.data, WORKSPACE_ID),
      worktree.displayName,
    );
    expect(existsSync(path.join(checkout, 'README.md'))).toBe(true);
    expect(git(checkout, ['symbolic-ref', '--short', 'HEAD'])).toBe(
      WORKTREE_BRANCH,
    );

    await window.reload();
    await driver.waitForShell({ timeout: 30_000 });
    await driver.openMainPage();
    await driver.selectWorktree(WORKTREE_BRANCH);
    const panel = window.getByTestId('panel-content-chat');
    await expect(panel).toBeVisible();
    if (!process.env.CANOPY_E2E_LANE_RUNTIME_ROOT) {
      await driver.openSettings();
      await driver.openSettingsSection('account');
      await expect(
        window.getByTestId('settings-provider-claude'),
      ).toContainText('Claude is not authenticated.', { timeout: 45_000 });
      expect(
        await window.evaluate(async () => {
          const status = await window.api.getClaudeAuthStatus();
          return status.authenticated === false && !status.probeFailed;
        }),
      ).toBe(true);
      await driver.closeSettings();
      await expect(panel).toBeVisible();
    } else {
      const unreachable = window.getByTestId('standing-conditions-toast');
      await expect(unreachable).toContainText("Couldn't connect to Claude.", {
        timeout: 30_000,
      });
      await expect(unreachable).toContainText('1 more issue');
      await unreachable.getByTestId('toast-dismiss').click();
      await expect(unreachable).toHaveCount(0);
    }
    const picker = panel.getByTestId('chat-model-picker');
    await picker.click();
    await selectModelOption(window, 'sonnet');
    const userMessage = `[${CONVERSATION_MARKER}] Say hello.`;
    const composer = panel.getByRole('textbox').first();
    try {
      await composer.click({ timeout: 15_000 });
    } catch (error) {
      const recovery = window.getByTestId('model-recovery-native-only');
      const connect = window.getByTestId('model-recovery-sign-in');
      if (
        (await recovery.isVisible()) &&
        (await connect.isVisible()) &&
        (await connect.innerText()).trim() === 'Connect Claude'
      ) {
        throw new Error('Sonnet selection opened Connect Claude', {
          cause: error,
        });
      }
      throw error;
    }
    await composer.fill(userMessage);
    await window.getByRole('button', { name: 'Send message' }).click();
    await expect(panel.getByText(userMessage).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      panel.getByText(ASSISTANT_REPLY).first(),
      `No mock reply. Mock output:\n${mock.output()}`,
    ).toBeVisible({ timeout: 60_000 });
    await expect(
      window.getByRole('button', { name: 'Stop generation', exact: true }),
    ).toHaveCount(0, { timeout: 30_000 });

    await picker.click();
    await expect(
      window.getByTestId('chat-model-option-sonnet'),
    ).toHaveAttribute('aria-checked', 'true');
    await window.keyboard.press('Escape');
    await driver.openSettings();
    await driver.openSettingsSection('legal');
    await expect(window.getByTestId('settings-local-only-badge')).toBeVisible();
    await driver.closeSettings();

    await window.waitForTimeout(STARTUP_TASK_IDLE_MS + STARTUP_TASK_SETTLE_MS);
    await app.close();

    expect(
      readEgressLog(roots.data)
        .map(({ host, source }) => `${source} ${host}`)
        .sort(),
      'Electron tried to reach a host other than the expected canaries; see the attached egress log.',
    ).toEqual(expectedCanaries);
    expect(
      Object.keys(proxy.summary().byHost).sort(),
      `Child processes tried to reach hosts through the proxy: ${JSON.stringify(proxy.summary())}`,
    ).toEqual([]);
  } finally {
    try {
      await app?.close();
    } catch {}
    const log = roots ? path.join(roots.data, EGRESS_LOG) : null;
    if (log && existsSync(log)) {
      const copy = testInfo.outputPath(EGRESS_LOG);
      copyFileSync(log, copy);
      await testInfo.attach(EGRESS_LOG, {
        path: copy,
        contentType: 'application/jsonl',
      });
    } else {
      await testInfo.attach(EGRESS_LOG, {
        body: '(no egress log was written)\n',
        contentType: 'text/plain',
      });
    }
    await mock?.stop();
    await proxy?.close();
    removeTempRoots(roots);
  }
});

test('a fresh local-only profile without Codex imports a Claude project and completes the first Home send', async ({}, testInfo) => {
  test.skip(
    isProductionLocalOnlyBuild(),
    'Production discovery excludes temp-dir projects and has no E2E import seam.',
  );
  test.setTimeout(120_000);

  let mock;
  let proxy;
  let roots;
  let app;
  const cleanupErrors = [];
  try {
    mock = await startMockProvider();
    proxy = await startRefusingProxy();
    roots = createTempRoots();
    const fixture = seedExternalProjectImportFixture({
      claudeDir: roots.claude,
      fixturesParent: roots.fixtures,
    });
    await mock.registerScenario(FIRST_SEND_MARKER, {
      llm: { steps: [{ text: FIRST_SEND_REPLY, stopReason: 'end_turn' }] },
    });

    app = await launchLocalOnlyApp({
      roots,
      proxyUrl: proxy.url,
      noProxy: NO_PROXY_VALUE,
      freshFirstRun: true,
      extraEnv: {
        ANTHROPIC_BASE_URL: mock.baseUrl,
        ANTHROPIC_API_KEY: 'local-only-smoke-not-a-real-key',
        ...fixture.env,
      },
    });
    const { electronApp, window } = app;

    const expectedCodexExecutable = path.join(
      roots.providerHome,
      'uninstalled-codex',
    );
    const installAndVerifyCodexSpawnProbe = async () => {
      const { ChildProcess, spawn } =
        process.getBuiltinModule('node:child_process');
      const { existsSync } = process.getBuiltinModule('node:fs');
      const codexExecutable = process.env.CODEX_EXECUTABLE;
      if (!globalThis.__localOnlyCodexSpawnProbeInstalled) {
        const original = ChildProcess.prototype.spawn;
        const attempts = [];
        globalThis.__localOnlyCodexSpawnAttempts = attempts;
        globalThis.__localOnlyCodexSpawnProbeInstalled = true;
        ChildProcess.prototype.spawn = function spawnPatched(options) {
          if (options?.file === process.env.CODEX_EXECUTABLE) {
            attempts.push(new Error('Codex spawn attempt').stack);
          }
          return original.call(this, options);
        };
      }
      const attempts = globalThis.__localOnlyCodexSpawnAttempts;
      const before = attempts.length;
      let observed = 0;
      if (typeof codexExecutable === 'string' && codexExecutable.length > 0) {
        if (existsSync(codexExecutable)) {
          throw new Error(
            `Codex spawn canary expects a missing binary, but found: ${codexExecutable}`,
          );
        }
        let child;
        try {
          child = spawn(codexExecutable, [], { stdio: 'ignore' });
        } catch {}
        observed = attempts.length - before;
        attempts.splice(before, observed);
        if (child) {
          await new Promise((resolve, reject) => {
            const onSettle = () => {
              clearTimeout(timer);
              child.off('error', onSettle);
              child.off('exit', onSettle);
              resolve();
            };
            const timer = setTimeout(() => {
              child.off('error', onSettle);
              child.off('exit', onSettle);
              reject(
                new Error(
                  `Codex spawn canary did not settle within 5000ms for ${codexExecutable}`,
                ),
              );
            }, 5_000);
            child.once('error', onSettle);
            child.once('exit', onSettle);
          });
        }
      }
      return { codexExecutable, observed };
    };
    expect(
      await electronApp.evaluate(installAndVerifyCodexSpawnProbe),
      'Shell Codex spawn probe must be live.',
    ).toEqual({
      codexExecutable: expectedCodexExecutable,
      observed: 1,
    });
    const driver = new CanopyAppDriver(window);
    await expect(window.getByTestId('legal-consent-gate')).toBeVisible({
      timeout: 30_000,
    });
    await expect(window.getByTestId('legal-consent-data-choices')).toHaveCount(
      0,
    );
    await driver.acceptLegalConsent();
    await driver.waitForShell({ timeout: 30_000 });
    const row = window.getByTestId(
      `first-run-import-row-${externalProjectCandidateIdFor(fixture.gitApp)}`,
    );
    await expect(row.getByRole('checkbox')).toBeVisible({ timeout: 30_000 });
    await row.getByRole('checkbox').check();
    await window.getByTestId('first-run-import-submit').click();

    const editor = window
      .getByTestId('home-composer-editor')
      .locator('visible=true');
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => indexIds(roots.data), { timeout: 30_000 })
      .toContain(IMPORT_FIXTURE_GIT_PROJECT);

    const prompt = `[${FIRST_SEND_MARKER}] Reply to this request`;
    await editor.fill(prompt);
    await expect(
      window.getByTestId('home-send-button').locator('visible=true'),
    ).toBeEnabled();
    await editor.press('Enter');
    await expect(
      window.getByText(prompt, { exact: true }).locator('visible=true').first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      window
        .getByText(FIRST_SEND_REPLY, { exact: true })
        .locator('visible=true')
        .first(),
      `No mock reply. Mock output:\n${mock.output()}`,
    ).toBeVisible({ timeout: 60_000 });
    await expect(
      window.getByRole('button', { name: 'Stop generation', exact: true }),
    ).toHaveCount(0, { timeout: 30_000 });
    await expect(window.getByText(/ENOENT/)).toHaveCount(0);

    const reads = await window.evaluate(async () => ({
      inventory: await window.invocableInventory.list({
        providerType: 'claude',
      }),
      status: await window.installedItems.listStatus(),
    }));
    expect(reads.inventory.success).toBe(true);
    expect(reads.inventory.data.entries.length).toBeGreaterThan(0);
    expect(
      reads.inventory.data.entries.filter(
        (entry) => entry.provider !== 'claude',
      ),
    ).toEqual([]);
    const claudeSkill = reads.inventory.data.entries.find(
      (entry) => entry.name === 'canopy-config' && entry.kind === 'skill',
    );
    expect(claudeSkill?.enableRef).toEqual({
      kind: 'skill',
      sourceId: 'builtin:app',
      skillName: 'canopy-config',
    });
    expect(reads.status.items).toContainEqual(
      expect.objectContaining({
        target: claudeSkill.enableRef,
        status: 'available',
      }),
    );

    expect(
      await electronApp.evaluate(
        () => globalThis.__localOnlyCodexSpawnAttempts,
      ),
      'Shell tried to start the missing Codex executable.',
    ).toEqual([]);
    await app.close();
    expect(
      readEgressLog(roots.data),
      'Electron tried to reach a non-loopback host; see the attached egress log.',
    ).toEqual([]);
    expect(
      Object.keys(proxy.summary().byHost),
      `Child processes tried to reach hosts through the proxy: ${JSON.stringify(proxy.summary())}`,
    ).toEqual([]);
  } finally {
    for (const cleanup of [
      () => app?.close(),
      async () => {
        const log = roots ? path.join(roots.data, EGRESS_LOG) : null;
        if (!log || !existsSync(log)) return;
        const copy = testInfo.outputPath(EGRESS_LOG);
        copyFileSync(log, copy);
        await testInfo.attach(EGRESS_LOG, {
          path: copy,
          contentType: 'application/jsonl',
        });
      },
      () => mock?.stop(),
      () => proxy?.close(),
      () => removeTempRoots(roots),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'Local-only smoke cleanup failed');
  }
});

async function selectModelOption(window, modelId) {
  const menu = window.getByTestId('chat-model-menu');
  await expect(menu).toBeVisible();
  const allTab = menu.getByTestId('chat-model-harness-tab-all');
  if ((await allTab.count()) > 0) await allTab.click();
  const option = window
    .locator(`[data-testid="chat-model-option-${modelId}"]:visible`)
    .first();
  if (!(await option.isVisible().catch(() => false))) {
    const triggers = await menu
      .locator('[data-testid^="chat-model-more-"]:visible')
      .evaluateAll((nodes) =>
        nodes
          .map((node) => node.getAttribute('data-testid') ?? '')
          .filter((testId) => !testId.startsWith('chat-model-more-group-')),
      );
    for (const testId of triggers) {
      await menu.locator(`[data-testid="${testId}"]:visible`).first().click();
      if (await option.isVisible().catch(() => false)) break;
    }
  }
  await option.click();
}
