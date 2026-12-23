import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { emitIpcMain } from './helpers/ipcEmit.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { buildPrStatusData, injectGithubPrStatus } from './seeders/index.mjs';
import { writeLoggingGitShim } from './seeders/gitCommandLog.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_NAME = 'demo-main';
const INVOKE_OVERRIDE_REGISTRY_KEY =
  'canopy.e2e.gitSyncOfflineOrigin.invokeOverrides.v1';
const INVOKE_OVERRIDE_READY_TIMEOUT_MS = 15_000;
const INVOKE_OVERRIDE_POLL_INTERVAL_MS = 50;
let nextOverrideInstallId = 1;
const GIT_IDENTITY = [
  '-c',
  'user.name=E2E',
  '-c',
  'user.email=e2e@example.test',
];

const git = (args) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();

/**
 * A seeded worktree tracking a file-path origin. `prepare` runs while the
 * origin is still online; the origin then goes offline, so every fetch, pull
 * and push the app runs fails.
 */
function seedOfflineOrigin(userDataDir, prepare) {
  const seed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const workspace = seed.workspaces.find((entry) => entry.id === WORKSPACE_ID);
  expect(workspace, 'seeded workspace').toBeTruthy();
  const { repoPath, worktreePath } = workspace;
  const branch = git(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const origin = path.join(userDataDir, 'origin.git');
  git(['init', '--bare', origin]);
  git(['-C', repoPath, 'remote', 'add', 'origin', origin]);
  git(['-C', worktreePath, 'push', '-u', 'origin', 'HEAD']);
  prepare?.({ origin, branch, worktreePath });
  renameSync(origin, path.join(userDataDir, 'origin-offline.git'));
  return { branch, worktreePath };
}

/**
 * Installs the spec's `github:get-repo-slug` and `preferences:load` invoke
 * overrides in the Electron shell process via `ipcMain._invokeHandlers`.
 * Returns an idempotent `restore()` that removes both overrides cleanly.
 */
async function installGitSyncInvokeOverrides(electronApp) {
  const token = `git-sync-override-${nextOverrideInstallId}`;
  nextOverrideInstallId += 1;
  const deadline = Date.now() + INVOKE_OVERRIDE_READY_TIMEOUT_MS;

  while (true) {
    const result = await electronApp.evaluate(
      ({ ipcMain }, payload) => {
        const invokeHandlers = ipcMain._invokeHandlers;
        if (
          !invokeHandlers ||
          typeof invokeHandlers.get !== 'function' ||
          typeof invokeHandlers.get('preferences:load') !== 'function'
        ) {
          return { status: 'wait-legacy' };
        }

        const restores = [];
        const rollback = () => {
          for (let i = restores.length - 1; i >= 0; i -= 1) {
            try {
              restores[i]();
            } catch {
              // Best-effort rollback of already-installed overrides.
            }
          }
        };

        try {
          const replaceLegacy = (channel, handler) => {
            const previous = ipcMain._invokeHandlers.get(channel);
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, handler);
            const installed = ipcMain._invokeHandlers.get(channel);
            let restored = false;
            return () => {
              if (restored) return;
              restored = true;
              if (ipcMain._invokeHandlers.get(channel) === installed) {
                ipcMain.removeHandler(channel);
                if (typeof previous === 'function') {
                  ipcMain.handle(channel, previous);
                }
              }
            };
          };
          // Deterministic GitHub metadata, rather than treating any origin as GitHub.
          restores.push(
            replaceLegacy('github:get-repo-slug', () => ({
              owner: 'acme',
              repo: 'app',
            })),
          );
          // Commit straight away, without the commit-message review step.
          const load = ipcMain._invokeHandlers.get('preferences:load');
          if (typeof load !== 'function') {
            throw new Error("Missing ipcMain handler for 'preferences:load'");
          }
          restores.push(
            replaceLegacy('preferences:load', async (event, ...args) => ({
              ...(await load(event, ...args)),
              reviewCommitMessage: false,
            })),
          );
        } catch (error) {
          rollback();
          throw error;
        }

        const registrySymbol = Symbol.for(payload.registryKey);
        let registry = globalThis[registrySymbol];
        if (!(registry instanceof Map)) {
          registry = new Map();
          globalThis[registrySymbol] = registry;
        }
        let pendingRestores = [...restores];
        registry.set(payload.token, () => {
          let firstError;
          const failed = [];
          for (let i = pendingRestores.length - 1; i >= 0; i -= 1) {
            try {
              pendingRestores[i]();
            } catch (error) {
              firstError ??= error;
              failed.unshift(pendingRestores[i]);
            }
          }
          pendingRestores = failed;
          if (firstError !== undefined) throw firstError;
        });

        return { status: 'installed' };
      },
      { registryKey: INVOKE_OVERRIDE_REGISTRY_KEY, token },
    );

    if (result?.status === 'installed') {
      let restored = false;
      const restore = async () => {
        if (restored) return;
        await electronApp.evaluate(
          (_electron, payload) => {
            const registrySymbol = Symbol.for(payload.registryKey);
            const registry = globalThis[registrySymbol];
            if (!(registry instanceof Map)) return;
            const restoreEntry = registry.get(payload.token);
            if (typeof restoreEntry !== 'function') return;
            try {
              restoreEntry();
              registry.delete(payload.token);
            } finally {
              if (registry.size === 0) {
                Reflect.deleteProperty(globalThis, registrySymbol);
              }
            }
          },
          { registryKey: INVOKE_OVERRIDE_REGISTRY_KEY, token },
        );
        restored = true;
      };
      return { restore };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(INVOKE_OVERRIDE_POLL_INTERVAL_MS, remainingMs),
      ),
    );
  }

  throw new Error(
    `Legacy ipcMain handler for 'preferences:load' did not become available within ${INVOKE_OVERRIDE_READY_TIMEOUT_MS}ms`,
  );
}

async function teardownWorktree(
  electronApp,
  userDataDir,
  restoreOverrides,
  { suppressRestoreError = false } = {},
) {
  try {
    await restoreOverrides?.();
  } catch (error) {
    if (!suppressRestoreError) throw error;
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
}

/**
 * Launches with a logging Git shim and opens Activity in the worktree.
 * An open PR keeps live PR polling from replacing the branch-sync action.
 */
async function openWorktree({ userDataDir, branch, commandLogPath }) {
  const shimPath = writeLoggingGitShim({
    userDataDir,
    fileName: 'offline-origin-git.sh',
  });
  const { electronApp } = await launchCanopy({
    userDataDir,
    env: {
      CANOPY_E2E_GIT_COMMAND_LOG: commandLogPath,
      CANOPY_GIT_EXECUTABLE: shimPath,
    },
  });
  let restoreOverrides;
  try {
    ({ restore: restoreOverrides } =
      await installGitSyncInvokeOverrides(electronApp));
    const window = await finishOpenWorktree(electronApp, {
      userDataDir,
      branch,
    });
    return { electronApp, window, restoreOverrides };
  } catch (error) {
    try {
      await teardownWorktree(electronApp, userDataDir, restoreOverrides, {
        suppressRestoreError: true,
      });
    } catch {
      // Preserve the original setup error.
    }
    throw error;
  }
}

async function finishOpenWorktree(electronApp, { userDataDir, branch }) {
  const window = await electronApp.firstWindow();
  const app = new CanopyAppDriver(window);
  await app.waitForShell({ timeout: 30_000 });
  await app.openMainPage();
  await app.selectWorktree(WORKTREE_NAME);
  // PR status is keyed by the worktree's ID, its row UUID.
  const { id: worktreeId } = seededWorktreeIdentity(
    userDataDir,
    WORKSPACE_ID,
    WORKTREE_NAME,
  );
  if (
    (await emitIpcMain(
      electronApp,
      'github:e2e-suspend-pr-status-tracking',
      {},
      { projectId: WORKSPACE_ID, worktreeId },
    )) !== true
  ) {
    throw new Error('Failed to suspend PR-status tracking');
  }
  await injectGithubPrStatus(electronApp, {
    projectId: WORKSPACE_ID,
    worktreeId,
    status: {
      lastCheckedAt: new Date().toISOString(),
      repos: [
        {
          repoId: '__single_repo__',
          repoName: 'app',
          prLookupAvailable: true,
          status: buildPrStatusData({ prNumber: 4108, headBranch: branch }),
        },
      ],
    },
  });
  const activity = window.getByTestId('worktree-activity-card-toggle');
  if ((await activity.getAttribute('aria-expanded')) !== 'true') {
    await activity.click();
  }
  await expect(window.getByTestId('activity-card-row-actions')).toBeVisible();
  return window;
}

function loggedCommands(commandLogPath) {
  return readFileSync(commandLogPath, 'utf8').split('\n');
}

/** Logged argv whose Git subcommand, after any `-c`/`-C` options, is one of `names`. */
function subcommands(commands, names) {
  const pattern = new RegExp(
    `^(?:-[cC] \\S+ )*(?:${names.join('|')})(?:\\s|$)`,
  );
  return commands.filter((command) => pattern.test(command));
}

/**
 * CAN-4108 PR0: Pull's preflight fetch must surface its failure. The worktree
 * is behind its origin, so Actions offers Pull, and then the origin goes
 * offline. Before the fix the failed fetch was swallowed and Pull went on from
 * the stale origin/* refs (pulling, or reporting nothing to pull); now the
 * repository fails on the fetch and nothing is pulled from stale refs.
 */
test('Pull with an offline origin reports the failed fetch and pulls nothing', async () => {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-pull-offline-origin-'),
  );
  const commandLogPath = path.join(userDataDir, 'git-commands.log');
  writeFileSync(commandLogPath, '');
  // An origin one commit ahead, already fetched: the stats show Pull.
  const { branch, worktreePath } = seedOfflineOrigin(
    userDataDir,
    ({ origin, branch: tracked, worktreePath: checkout }) => {
      const upstream = path.join(userDataDir, 'upstream-clone');
      git(['clone', '--branch', tracked, origin, upstream]);
      writeFileSync(path.join(upstream, 'UPSTREAM.md'), 'Landed upstream\n');
      git(['-C', upstream, 'add', 'UPSTREAM.md']);
      git(['-C', upstream, ...GIT_IDENTITY, 'commit', '-m', 'Upstream change']);
      git(['-C', upstream, 'push', 'origin', tracked]);
      git(['-C', checkout, 'fetch', 'origin']);
    },
  );
  const head = git(['-C', worktreePath, 'rev-parse', 'HEAD']);

  const { electronApp, window, restoreOverrides } = await openWorktree({
    userDataDir,
    branch,
    commandLogPath,
  });
  let testError;
  try {
    const pull = window
      .getByTestId('pr-status-bar-branch-sync')
      .filter({ hasText: /^Pull$/ });
    await expect(pull).toBeVisible({ timeout: 30_000 });
    writeFileSync(commandLogPath, '');
    await pull.click();

    await expect(
      window.getByText(/Pull failed for 1 repo/).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(window.getByText(/No repos needed to pull/)).toHaveCount(0);
    await expect(window.getByText(/branch is up to date/)).toHaveCount(0);
    const commands = loggedCommands(commandLogPath);
    expect(
      subcommands(commands, ['fetch']).some((command) =>
        command.includes('fetch --prune origin'),
      ),
      'the preflight fetch ran',
    ).toBe(true);
    expect(
      subcommands(commands, ['pull', 'merge', 'rebase']),
      'no pull ran from the stale origin refs',
    ).toEqual([]);
    expect(git(['-C', worktreePath, 'rev-parse', 'HEAD'])).toBe(head);
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    await teardownWorktree(electronApp, userDataDir, restoreOverrides, {
      suppressRestoreError: Boolean(testError),
    });
  }
});

/**
 * CAN-4108 PR0: Commit & push fetches before committing. With the origin
 * offline the swallowed fetch let the commit land and only the push failed;
 * now the repository fails on the fetch and the changes stay uncommitted.
 */
test('Commit & push with an offline origin fails before committing', async () => {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-commit-push-offline-origin-'),
  );
  const commandLogPath = path.join(userDataDir, 'git-commands.log');
  writeFileSync(commandLogPath, '');
  const { branch, worktreePath } = seedOfflineOrigin(userDataDir);
  writeFileSync(path.join(worktreePath, 'can-4108.txt'), 'Pending work\n');
  const head = git(['-C', worktreePath, 'rev-parse', 'HEAD']);

  const { electronApp, window, restoreOverrides } = await openWorktree({
    userDataDir,
    branch,
    commandLogPath,
  });
  let testError;
  try {
    const commitAndPush = window
      .getByTestId('pr-status-bar-branch-sync')
      .filter({ hasText: /^Commit & push$/ });
    await expect(commitAndPush).toBeVisible({ timeout: 30_000 });
    writeFileSync(commandLogPath, '');
    await commitAndPush.click();
    const branchWarning = window.getByRole('button', {
      name: 'Continue anyway',
    });
    if (await branchWarning.isVisible()) await branchWarning.click();

    await expect(window.getByText(/failed for 1 repo/).first()).toBeVisible({
      timeout: 60_000,
    });
    const commands = loggedCommands(commandLogPath);
    expect(
      subcommands(commands, ['fetch']).some((command) =>
        command.includes('fetch origin'),
      ),
      'the pre-commit fetch ran',
    ).toBe(true);
    expect(
      subcommands(commands, ['commit', 'push']),
      'nothing was committed or pushed after the failed fetch',
    ).toEqual([]);
    expect(git(['-C', worktreePath, 'rev-parse', 'HEAD'])).toBe(head);
    expect(git(['-C', worktreePath, 'status', '--porcelain'])).toContain(
      'can-4108.txt',
    );
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    await teardownWorktree(electronApp, userDataDir, restoreOverrides, {
      suppressRestoreError: Boolean(testError),
    });
  }
});
