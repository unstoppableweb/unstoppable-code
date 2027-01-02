import type { BrowserWindow } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ScheduleTaskBranchNamingRequest } from '@canopy/desktop-shared/types';
import type {
  CoreWorktreeBranchNamingRunParams,
  CoreWorktreeBranchNamingRunResult,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { runWorktreeBranchNamingInDaemon } from '../canopy-runtime/electron-daemon-branch-naming-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { recordWorktreeBranchChange } from './worktree-branch-watcher';

export const DAEMON_BRANCH_NAMING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonBranchNaming(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_BRANCH_NAMING_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

export interface RouteBranchNamingOptions {
  readonly request: ScheduleTaskBranchNamingRequest;
  readonly workOwner: WorkOwner | undefined;
  readonly getWindow?: () => BrowserWindow | null;
}

export async function routeBranchNamingToDaemon(
  options: RouteBranchNamingOptions,
): Promise<CoreWorktreeBranchNamingRunResult> {
  if (!selectDaemonBranchNaming()) {
    throw new Error('Task branch naming is not routed to core-daemon here.');
  }
  const params: CoreWorktreeBranchNamingRunParams = {
    workspaceId: options.request.projectId,
    worktreeId: options.request.worktreeId,
    text: options.request.text,
    workOwner: options.workOwner ?? null,
    ...(options.request.chatId !== undefined && {
      chatId: options.request.chatId,
    }),
    ...(options.request.selectedRepoId !== undefined && {
      selectedRepoId: options.request.selectedRepoId,
    }),
  };
  const result = await runWorktreeBranchNamingInDaemon(params);
  if (result.status === 'renamed' && result.branchName) {
    const getWindow = options.getWindow ?? ((): BrowserWindow | null => null);
    const repoIds: ReadonlyArray<string | undefined> =
      result.renamedRepoIds && result.renamedRepoIds.length > 0
        ? result.renamedRepoIds
        : [undefined];
    for (const repoId of repoIds) {
      await recordWorktreeBranchChange(
        {
          projectId: options.request.projectId,
          worktreeId: options.request.worktreeId,
          branchName: result.branchName,
          ...(repoId !== undefined && { repoId }),
        },
        getWindow,
      ).catch(() => undefined);
    }
  }
  return result;
}
