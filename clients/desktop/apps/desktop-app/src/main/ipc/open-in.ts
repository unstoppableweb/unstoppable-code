import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { hasUnsafeDesktopArgument } from '../lib/linux-desktop-exec';
import { spawn } from 'node:child_process';
import {
  getEnhancedEnv,
  getLoginShellPath,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  APP_LAUNCH_NO_LONGER_AVAILABLE_MESSAGE,
  IPC_CHANNELS,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import type {
  OpenInAppRequest,
  GetWorktreePathRequest,
  ListWorktreeRepoEntriesRequest,
  WorktreeRepoEntryData,
} from '@canopy/desktop-shared/types';
import { createRequire } from 'node:module';
import { listWorktreeRepoEntriesInDaemon } from '../canopy-runtime/daemon-worktree-repo-entries-route';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { join } from 'node:path';
import type * as AppDetectionModule from '../lib/app-detection';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  resolveWorkspaceMemberCheckoutDir,
  resolveWorktreeCwd,
} from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import { listWorkspaceWorktreeRepoEntries } from '../lib/worktree-repo-entries';
import { registerIpcHandler } from './register';
import { guardBotEntry } from '../bots/bot-entry-guard';

function launchVisibleApp(
  command: string,
  args: string[],
  cwd?: string,
  shell?: boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const os = hostOperatingSystem();
    if (
      os === 'linux' &&
      (shell === true || [command, ...args].some(hasUnsafeDesktopArgument))
    ) {
      reject(new Error(APP_LAUNCH_NO_LONGER_AVAILABLE_MESSAGE));
      return;
    }
    const child = spawn(command, args, {
      ...(cwd ? { cwd } : {}),
      ...(os === 'linux'
        ? {
            env: {
              ...getEnhancedEnv({
                includeCanopySecrets: false,
                environment: false,
              }),
              PATH: getLoginShellPath(),
            },
          }
        : {}),
      detached: os === 'win32' || os === 'linux',
      shell: shell === true,
      stdio: 'ignore',
      windowsHide: false,
    });

    function settleOnce(): boolean {
      if (settled) {
        return false;
      }
      settled = true;
      return true;
    }

    child.once('spawn', () => {
      if (!settleOnce()) {
        return;
      }
      child.unref();
      resolve();
    });
    child.once('error', (error) => {
      if (!settleOnce()) {
        return;
      }
      reject(error);
    });
  });
}

export function getWorktreePathForCaller(
  request: GetWorktreePathRequest,
): ReturnType<typeof resolveWorktreeCwd> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (request.repoId && request.repoId !== WORKSPACE_ROOT_REPO_ID) {
    validateId(request.repoId, 'repoId');
    return resolveWorkspaceMemberCheckoutDir(
      request.projectId,
      request.worktreeId,
      request.repoId,
    );
  }
  return resolveWorktreeCwd(request.projectId, request.worktreeId);
}

async function listWorktreeRepoEntriesInProcess(
  request: ListWorktreeRepoEntriesRequest,
): Promise<WorktreeRepoEntryData[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const worktreePath = resolveWorktreeCwd(
    request.projectId,
    request.worktreeId,
  );
  return listWorkspaceWorktreeRepoEntries(request.projectId, worktreePath);
}

export function registerOpenInHandlers(): void {
  registerIpcHandler(IPC_CHANNELS.worktreeDetectApps, async () => {
    const { detectInstalledApps } = createRequire(__filename)(
      join(__dirname, 'app-detection'),
    ) as typeof AppDetectionModule;
    return detectInstalledApps();
  });

  registerIpcHandler(IPC_CHANNELS.worktreeRefreshDetectedApps, async () => {
    const { refreshDetectedApps } = createRequire(__filename)(
      join(__dirname, 'app-detection'),
    ) as typeof AppDetectionModule;
    return refreshDetectedApps();
  });

  registerIpcHandler(
    IPC_CHANNELS.worktreeOpenIn,
    async (_event, request: OpenInAppRequest) => {
      const { detectInstalledApps, getDetectedAppLaunchSpec } = createRequire(
        __filename,
      )(join(__dirname, 'app-detection')) as typeof AppDetectionModule;
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      assertWritableScope(request.projectId);

      await guardBotEntry(request.projectId);
      const cwd = resolveWorktreeCwd(request.projectId, request.worktreeId);

      const installedApps = await detectInstalledApps();
      if (!installedApps.some((app) => app.id === request.appId)) {
        throw new Error(APP_LAUNCH_NO_LONGER_AVAILABLE_MESSAGE);
      }

      const launchSpec = await getDetectedAppLaunchSpec(request.appId, cwd);
      if (!launchSpec) {
        throw new Error(APP_LAUNCH_NO_LONGER_AVAILABLE_MESSAGE);
      }

      await launchVisibleApp(
        launchSpec.command,
        launchSpec.args,
        launchSpec.cwd,
        launchSpec.shell,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeGetPath,
    (_event, request: GetWorktreePathRequest) =>
      getWorktreePathForCaller(request),
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeListRepoEntries,
    async (
      event,
      request: ListWorktreeRepoEntriesRequest,
    ): Promise<WorktreeRepoEntryData[]> => {
      if (!isRemoteBridgeSender(event.sender)) {
        return listWorktreeRepoEntriesInDaemon(request, () =>
          listWorktreeRepoEntriesInProcess(request),
        );
      }
      return listWorktreeRepoEntriesInProcess(request);
    },
  );
}
