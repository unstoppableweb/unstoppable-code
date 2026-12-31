import type { BrowserWindow } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ScheduleTaskBranchNamingRequest } from '@canopy/desktop-shared/types';
import type {
  CoreWorktreeBranchNamingRunParams,
  CoreWorktreeBranchNamingRunResult,
  CoreWorktreeBranchPrefixMode,
} from '@canopy/protocol/canopy-core';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { runWorktreeBranchNamingInDaemon } from '../canopy-runtime/electron-daemon-branch-naming-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { recordWorktreeBranchChange } from './worktree-branch-watcher';

/*
 * `worktree:schedule-task-branch-naming` desktop route to core-daemon
 * (CAN-9912 L6).
 *
 * Routes automatic task branch naming through `core.worktree.branchNaming.run`
 * on macOS, Linux, and Windows (`win32: true`) with no in-process fallback when
 * the daemon is unavailable. When the daemon renames the checkout(s), main
 * announces the branch change to the renderer window via
 * `recordWorktreeBranchChange`.
 *
 * The chat-turn scheduler has a separately bound work owner and is unchanged.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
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

export function selectDaemonBranchNaming(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_BRANCH_NAMING_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

export interface RouteBranchNamingOptions {
  readonly request: ScheduleTaskBranchNamingRequest;
  readonly model?: string;
  readonly thinkingLevel?: StandardThinkingLevel;
  readonly instructions?: string;
  readonly branchNamePrefixMode?: CoreWorktreeBranchPrefixMode;
  readonly branchNameCustomPrefix?: string;
  readonly localMemoryEnabled?: boolean;
  readonly workOwner?: WorkOwner | null;
  readonly getWindow?: () => BrowserWindow | null;
  readonly signal?: AbortSignal;
}

/** Routes `worktree:schedule-task-branch-naming` to `core.worktree.branchNaming.run`. */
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
    ...(options.request.chatId !== undefined && {
      chatId: options.request.chatId,
    }),
    ...(options.request.selectedRepoId !== undefined && {
      selectedRepoId: options.request.selectedRepoId,
    }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.thinkingLevel !== undefined && {
      thinkingLevel: options.thinkingLevel,
    }),
    ...(options.instructions !== undefined && {
      instructions: options.instructions,
    }),
    ...(options.branchNamePrefixMode !== undefined && {
      branchNamePrefixMode: options.branchNamePrefixMode,
    }),
    ...(options.branchNameCustomPrefix !== undefined && {
      branchNameCustomPrefix: options.branchNameCustomPrefix,
    }),
    ...(options.localMemoryEnabled !== undefined && {
      localMemoryEnabled: options.localMemoryEnabled,
    }),
    ...(options.workOwner !== undefined && {
      workOwner: options.workOwner,
    }),
  };
  const result = await runWorktreeBranchNamingInDaemon(params, options.signal);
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
